# Stock Manager

## Start
1. Install Node.js 24 (nodejs.org).
2. In this folder run: `node server.js`
3. Open http://localhost:3000, enter the setup code shown in the server window, and create the Super Admin.
4. Log in, open Admins, and create the 3 stock admins.

## Phones and other computers
Put the app on a host with HTTPS and a permanent disk (for example a small VPS behind Caddy),
and start it with `HTTPS=1 node server.js`. On the phone, open the address and choose
"Add to Home screen". All devices then share one database.
Do not expose it to the internet over plain HTTP, because passwords would be readable.

## Backups
A copy is saved to `backups/` at startup and daily. Super Admin can also download one from Settings.
Keep copies on a second machine. To restore: stop the server, delete inventory.db-wal and
inventory.db-shm, and replace inventory.db with the backup.
