// Run: node server.js   (Node 22.13+ or 24, no npm install needed)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const DATA = process.env.DATA_DIR || __dirname;
const db = new DatabaseSync(path.join(DATA, 'inventory.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT UNIQUE,pass TEXT,role TEXT,active INT DEFAULT 1,can_add INT DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user INT,expires INT);
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY,type TEXT,name TEXT,cat INT,active INT DEFAULT 1);
CREATE TABLE IF NOT EXISTS stock(brand INT,size INT,qty INT CHECK(qty>=0),at TEXT,by TEXT,PRIMARY KEY(brand,size));
CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY,at TEXT,admin TEXT,action TEXT,brand TEXT,size TEXT,prev INT,added INT,subtracted INT,remaining INT);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);`);
const q = (s, ...a) => db.prepare(s).all(...a), one = (s, ...a) => db.prepare(s).get(...a), run = (s, ...a) => db.prepare(s).run(...a);
const now = () => new Date().toISOString();

if (!one('SELECT 1 x FROM items')) {
  const add = (t, n, c = null) => Number(run('INSERT INTO items(type,name,cat) VALUES(?,?,?)', t, n, c).lastInsertRowid);
  ['Aquatuff','Super','Simplex','Orient','TRICON','Diagon','Rolex','Other'].forEach(n => add('brand', n));
  const tiles = add('cat', 'Tiles'), jali = add('cat', 'Jali');
  ['10 × 10','12 × 12','15 × 15','18 × 18','21 × 21','24 × 24','28 × 28','18 × 24'].forEach(n => add('size', n, tiles));
  ['10 × 10','12 × 12','18 × 18','30 × 30'].forEach(n => add('size', 'Jali ' + n, jali));
  run("INSERT INTO settings VALUES('title','Stock Manager'),('low','20')");
}

const hash = (p, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(p, salt, 64).toString('hex');
const check = (p, h) => crypto.timingSafeEqual(Buffer.from(hash(p, h.split(':')[0])), Buffer.from(h));
const SETUP = crypto.randomBytes(4).toString('hex'), fails = {};
const err = (m, code = 400) => { throw Object.assign(new Error(m), { code }); };
const text = (v, min = 1) => { v = String(v ?? '').trim(); if (v.length < min || v.length > 60) err(`Enter ${min} to 60 characters`); return v; };
const log = (u, action, brand = '', size = '', prev = null, added = null, sub = null, rem = null) =>
  run('INSERT INTO history(at,admin,action,brand,size,prev,added,subtracted,remaining) VALUES(?,?,?,?,?,?,?,?,?)', now(), u.name, action, brand, size, prev, added, sub, rem);

function session(res, id) {
  const t = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO sessions VALUES(?,?,?)', t, id, Date.now() + 12 * 36e5);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${process.env.HTTPS ? '; Secure' : ''}`);
  return { ok: true };
}

function api(route, b, u, res, token, ip) {
  if (route === 'state' && !u) return { setup: !one('SELECT 1 x FROM users') };
  if (route === 'setup') {
    if (one('SELECT 1 x FROM users')) err('Setup is already done', 403);
    if (b.code !== SETUP) err('Wrong setup code. See the server window.');
    const id = run("INSERT INTO users(name,pass,role) VALUES(?,?,'super')", text(b.name, 3), hash(text(b.pass, 8))).lastInsertRowid;
    return session(res, Number(id));
  }
  if (route === 'login') {
    const f = fails[ip + b.name] ||= { n: 0, until: 0 };
    if (f.until > Date.now()) err('Too many attempts. Wait 5 minutes.', 429);
    const x = one('SELECT * FROM users WHERE name=? AND active=1', String(b.name));
    if (!x || !check(String(b.pass), x.pass)) { if (++f.n >= 5) { f.n = 0; f.until = Date.now() + 3e5; } err('Wrong Admin ID or password', 401); }
    delete fails[ip + b.name];
    return session(res, x.id);
  }
  if (!u) err('Please log in', 401);
  const boss = u.role === 'super';
  if (route === 'state') return {
    me: { name: u.name, role: u.role, can_add: u.can_add },
    items: q('SELECT id,type,name,cat FROM items WHERE active=1'),
    stock: q('SELECT * FROM stock'),
    settings: Object.fromEntries(q('SELECT * FROM settings').map(r => [r.k, r.v])),
    users: boss ? q('SELECT id,name,role,active,can_add FROM users') : [],
    history: boss ? q('SELECT * FROM history ORDER BY id DESC') : []
  };
  if (route === 'logout') { run('DELETE FROM sessions WHERE token=?', token); return { ok: true }; }
  if (route === 'stock') {
    const { op } = b, n = Number(b.qty);
    if (!['add', 'sub', 'set', 'del'].includes(op)) err('Unknown action');
    if (!boss && (op !== 'add' || !u.can_add)) err('You do not have permission', 403);
    if (op !== 'del' && (!Number.isSafeInteger(n) || n < (op === 'set' ? 0 : 1) || n > 1e7)) err('Enter a valid whole number');
    const br = one("SELECT * FROM items WHERE id=? AND type='brand' AND active=1", Number(b.brand));
    const sz = one("SELECT * FROM items WHERE id=? AND type='size' AND active=1", Number(b.size));
    if (!br || !sz) err('Brand or size not found');
    // Synchronous, so two updates can never interleave inside this server
    db.exec('BEGIN IMMEDIATE');
    try {
      const prev = one('SELECT qty FROM stock WHERE brand=? AND size=?', br.id, sz.id)?.qty ?? 0;
      if ((op === 'set' || op === 'del') && prev !== b.expected) err('Stock changed on another device. Check and retry.', 409);
      const next = op === 'add' ? prev + n : op === 'sub' ? prev - n : op === 'set' ? n : 0;
      if (next < 0) err(`Only ${prev} pieces available`);
      if (op === 'del') run('DELETE FROM stock WHERE brand=? AND size=?', br.id, sz.id);
      else run('INSERT INTO stock VALUES(?,?,?,?,?) ON CONFLICT(brand,size) DO UPDATE SET qty=excluded.qty,at=excluded.at,by=excluded.by', br.id, sz.id, next, now(), u.name);
      log(u, op, br.name, sz.name, prev, next > prev ? next - prev : 0, prev > next ? prev - next : 0, next);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return { ok: true };
  }
  if (!boss) err('Only the Super Admin can do this', 403);
  if (route === 'item') {
    if (b.remove) run('UPDATE items SET active=0 WHERE id=? OR cat=?', b.id, b.id);
    else if (b.id) run('UPDATE items SET name=? WHERE id=?', text(b.name), b.id);
    else { if (!['brand', 'size', 'cat'].includes(b.type)) err('Unknown type'); run('INSERT INTO items(type,name,cat) VALUES(?,?,?)', b.type, text(b.name), b.cat ?? null); }
    log(u, `${b.remove ? 'removed' : b.id ? 'renamed' : 'added'} ${b.type}: ${b.name}`);
  } else if (route === 'user') {
    if (!b.id) {
      if (one("SELECT COUNT(*) c FROM users WHERE role='stock'").c >= 3) err('All 3 stock admin accounts exist');
      run("INSERT INTO users(name,pass,role) VALUES(?,?,'stock')", text(b.name, 3), hash(text(b.pass, 8)));
    } else {
      const x = one('SELECT * FROM users WHERE id=?', b.id) || err('Admin not found');
      if (b.pass) run('UPDATE users SET pass=? WHERE id=?', hash(text(b.pass, 8)), x.id);
      if (x.role === 'stock') run('UPDATE users SET active=?,can_add=? WHERE id=?', Number(b.active ?? x.active), Number(b.can_add ?? x.can_add), x.id);
      if (b.pass || b.active === 0) run('DELETE FROM sessions WHERE user=? AND token<>?', x.id, token);
    }
    log(u, `changed admin: ${b.name}`);
  } else if (route === 'settings') {
    const low = Number(b.low); if (!Number.isInteger(low) || low < 0) err('Enter a valid number');
    run("UPDATE settings SET v=? WHERE k='title'", text(b.title)); run("UPDATE settings SET v=? WHERE k='low'", String(low));
    log(u, 'changed settings');
  } else err('Not found', 404);
  return { ok: true };
}

function backup(file) { fs.rmSync(file, { force: true }); db.prepare('VACUUM INTO ?').run(file); return file; }
const dir = path.join(DATA, 'backups'); fs.mkdirSync(dir, { recursive: true });
const daily = () => backup(path.join(dir, now().slice(0, 10) + '.db'));
daily(); setInterval(daily, 864e5);

const files = { '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'], '/': ['index.html', 'text/html'], '/manifest.json': ['manifest.json', 'application/manifest+json'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const token = /(?:^|; )sid=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1] || '';
  const u = one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user WHERE s.token=? AND s.expires>? AND u.active=1', token, Date.now());
  if (files[url]) { res.setHeader('Content-Type', files[url][1] + '; charset=utf-8'); return res.end(fs.readFileSync(path.join(__dirname, 'public', files[url][0]))); }
  if (url === '/api/backup' && u?.role === 'super') {
    res.setHeader('Content-Disposition', 'attachment; filename=inventory-backup.db');
    return res.end(fs.readFileSync(backup(path.join(dir, 'download.db'))));
  }
  let body = '';
  req.on('data', d => { body += d; if (body.length > 1e4) req.destroy(); });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.method === 'POST' && req.headers['content-type'] !== 'application/json') err('Bad request');
      const route = url.replace('/api/', '');
      if (route !== 'state' && req.method !== 'POST') err('Not found', 404);
      res.end(JSON.stringify(api(route, body ? JSON.parse(body) : {}, u, res, token, req.socket.remoteAddress)));
    } catch (e) {
      res.statusCode = e.code > 99 ? e.code : 400;
      res.end(JSON.stringify({ error: /UNIQUE/.test(e.message) ? 'That Admin ID is taken' : e.message }));
    }
  });
}).listen(process.env.PORT || 3000, () => {
  console.log('Open http://localhost:' + (process.env.PORT || 3000));
  if (!one('SELECT 1 x FROM users')) console.log('First-time setup code:', SETUP);
});
