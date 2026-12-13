# Food Token System

Mobile-first web app to stop anyone eating twice. Volunteers type a token number, pick the meal, and the
server says **valid** or **already used**. Admins get a dashboard, settings and volunteer accounts.

**The rule:** each token works **once per meal (breakfast / lunch / dinner) per day**.
The rule is enforced by a database `UNIQUE (token, day, meal)` constraint, so two phones checking the same
token at the same instant can never both succeed (this is covered by an automated test).

## Features
- Volunteer screen: meal buttons (auto-picked by time of day), big token box, green / red result, vibration + beep.
- Admin dashboard: any date, breakfast / lunch / dinner counts, unique people, tokens left in range, hourly chart,
  last 7 days, searchable list, undo a mistake, repeat attempts blocked, CSV export.
- Admin settings: valid token range, pause the counter, open or close each meal, optional event first/last day.
- People: admin adds volunteers (own username + password), deactivates them (signs them out immediately), resets passwords.
- "Today" and the meal times come from the **server clock** in your time zone, so a wrong phone clock can't cause trouble.
- Automatic database backups every 6 hours (last 14 kept) plus a "Download backup" button.

## Quick start — Docker (about 3 minutes)
Requires Docker with the Compose plugin.

```bash
cp .env.example .env
nano .env                 # set ADMIN_PASSWORD (10+ characters) and APP_TIMEZONE
docker compose up -d --build
```

Open `http://<server-ip>:3000`, sign in as the admin, go to **Settings** to set the token range,
and **People** to create volunteer accounts. Give each volunteer their username and password.

Check it is healthy: `docker compose ps` (status should say `healthy`) and `docker compose logs -f app`.

## Deploy to Cloudflare (Workers + D1, serverless)

Run the full app on Cloudflare's edge with **Cloudflare Workers + D1** (SQLite) and zero servers to manage.

1. Install dependencies and sign in to Cloudflare:
   ```bash
   npm install
   npx wrangler login
   ```
2. Deploy to Cloudflare (Wrangler automatically creates the `food-iism-db` D1 database on first deploy, and the Worker initializes the schema automatically on first sign-in):
   ```bash
   npm run cf:deploy
   ```
   Or create/migrate the D1 database manually before deploying:
   ```bash
   npx wrangler d1 create food-iism-db
   npm run cf:migrate:remote
   ```
3. Set the admin password secret (10+ characters) and optionally adjust `APP_TIMEZONE` / `ADMIN_USERNAME` in `wrangler.jsonc`:
   ```bash
   npx wrangler secret put ADMIN_PASSWORD
   ```
   Open the `https://food-iism.<your-subdomain>.workers.dev` URL printed by Wrangler and sign in as `admin` with the `ADMIN_PASSWORD` you set.

### Cloudflare local development (`wrangler dev`)
```bash
cp .dev.vars.example .dev.vars   # set ADMIN_PASSWORD (10+ chars)
npm run cf:migrate:local
npm run cf:dev                   # http://localhost:8787
```

### Cloudflare notes & backups
- **Backups:** Clicking **Download backup** in Settings downloads a `.sql` dump (`food-token-YYYY-MM-DD.sql`). Restore it into D1 with:
  ```bash
  npx wrangler d1 execute DB --remote --file=./food-token-YYYY-MM-DD.sql
  ```
  Cloudflare D1 also supports point-in-time recovery (`npx wrangler d1 time-travel --help`).
- **Password reset:** Run `npx wrangler secret put ADMIN_PASSWORD`, set `"ADMIN_PASSWORD_RESET": "true"` in `wrangler.jsonc`, deploy (`npm run cf:deploy`), sign in once, then set `"ADMIN_PASSWORD_RESET": "false"` and redeploy.
- **Traffic & plan limits:** Each open tab polls `/api/state` every 4 seconds. Small setups (~10 tabs for ~6 hours ≈ 54k requests/day) fit in the Workers Free tier (100k requests/day); larger volunteer teams or full-day events should use the Workers Paid plan.

## HTTPS (Docker on your own server)
Phones on a trusted LAN can use plain `http`. Anything reachable from the internet should use HTTPS
(passwords are sent at login). The bundled Caddy gets and renews a free certificate automatically.

1. Point a DNS name (e.g. `tokens.example.com`) at your server and open ports 80 and 443.
2. In `.env` set:
   ```
   DOMAIN=tokens.example.com
   COOKIE_SECURE=true
   TRUST_PROXY=uniquelocal
   APP_BIND=127.0.0.1
   ```
3. `docker compose --profile https up -d --build`

`COOKIE_SECURE=true` must only be used with `https://`; with plain `http` the login cookie is rejected and
sign-in will appear to do nothing.

## Configuration (`.env`)
| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / required | Admin account created on first start (password 10+ chars). |
| `ADMIN_PASSWORD_RESET` | `false` | Set `true` for one restart to reset the admin's password to `ADMIN_PASSWORD`. |
| `APP_TIMEZONE` | `Asia/Kolkata` | IANA zone used for "today" and meal suggestions. |
| `APP_PORT` / `APP_BIND` | `3000` / `0.0.0.0` | Published port / interface. |
| `COOKIE_SECURE` | `false` | `true` only behind HTTPS. |
| `TRUST_PROXY` | empty | `uniquelocal` behind the bundled Caddy (so rate limits see real client IPs). |
| `SESSION_HOURS` | `12` | Login lifetime. |
| `BACKUP_EVERY_HOURS` / `BACKUP_KEEP` | `6` / `14` | Automatic backups (0 disables). |

## Backups and restore
Data lives in the Docker volume `food-token-data` (SQLite, WAL mode). Backups are written inside it at `/data/backups`.

```bash
# copy the automatic backups to the host
docker cp food-token:/data/backups ./backups

# restore a backup (stop the app first)
docker compose stop app
docker volume ls | grep food-token-data            # note the exact volume name
docker run --rm -v <volume-name>:/data -v "$PWD/backups":/b alpine sh -c \
  'cp /b/<backup-file>.db /data/food-token.db && rm -f /data/food-token.db-wal /data/food-token.db-shm && chown 1000:1000 /data/food-token.db'
docker compose start app
```

## Updating
Replace the project files (keep your `.env`) and run `docker compose up -d --build`. The data volume is untouched.

## Security notes
- Passwords are hashed with scrypt. Sessions are random 256-bit tokens (only a hash is stored), `HttpOnly`, `SameSite=Strict`.
- Login attempts are rate limited per IP; cross-site writes are rejected; strict Content-Security-Policy and other headers via Helmet.
- Container runs as a non-root user with a read-only filesystem, all Linux capabilities dropped and `no-new-privileges`.
- CSV export neutralises spreadsheet formula injection.
- Volunteers cannot see the dashboard, other people's names, or undo anything; those are admin-only on the server, not just hidden in the UI.

## Limits
- One app instance with SQLite is the intended setup and comfortably handles thousands of checks per hour.
  Don't run several replicas against the same volume.
- Screens refresh every 4 seconds (polling), not instantly.

## Development
```bash
npm install
npm test                                   # 12 tests (Node/SQLite + Cloudflare Worker/D1 via Miniflare)
ADMIN_PASSWORD=some-long-password DATA_DIR=./data PORT=3000 npm start
```
Project layout: `src/` (`server.js`/`app.js`/`store.js` for Node/Docker, `worker.mjs`/`d1-store.js` for Cloudflare Workers + D1, shared `util.js`), `migrations/` (D1 SQL schema), `public/` (front end, no build step), `test/`.
