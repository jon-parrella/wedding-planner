# Let's Get Married – DigitalOcean App Platform + Managed PostgreSQL

Seating chart and budget/payments planner. Your plan is stored in a **DigitalOcean Managed PostgreSQL** database, so it survives deploys, restarts and redeploys.

## How saving works
- The page loads the plan from `GET /api/data` and saves each change with `PUT /api/data` about half a second after you stop editing.
- Saves are **compare-and-set on a revision number** in the database. If the plan is open on two devices, the second to save is warned instead of silently overwriting the first.
- The server keeps a safety snapshot of the previous version at most every 5 minutes (newest 200 kept) in the `planner_snapshots` table. A managed cluster also takes its own daily backups.
- The first start creates the tables and loads `seed/lets_get_married.json`; after that the seed is ignored.
- The site is password-protected (HTTP Basic auth over HTTPS), because it holds guest names.
- Export JSON, Import JSON/CSV and Print still work.

## Deploy (about 15 minutes)

**1. Put the code on GitHub (private repo).** App Platform deploys from GitHub/GitLab.
```bash
cd wedding-planner
git init && git add . && git commit -m "Wedding planner"
# create an empty PRIVATE repo on GitHub, then:
git remote add origin git@github.com:YOUR_USER/lets-get-married.git && git push -u origin main
```
`seed/lets_get_married.json` is committed. Before pushing, replace it with your real data only if the repo is private, or leave the sample data and use **Import JSON** once the app is live.

**2. Create the database.** Control panel → *Databases* → *Create* → **PostgreSQL**, same region as the app (the spec uses `nyc`), name it `lets-get-married-db`. A managed cluster is recommended over the cheaper "dev database": it has daily backups and can be resized.

**3. Create the app.** *Apps* → *Create App* → pick your GitHub repo → it detects the `Dockerfile`. Then either:
- **Edit App Spec** and paste `.do/app.yaml` (edit `repo:` first), or
- Add the database under *Resources → Add → Database*, and set these environment variables on the `web` component:

| Variable | Value |
|---|---|
| `DATABASE_URL` | `${db.DATABASE_URL}` (use your database component's name instead of `db`) |
| `DATABASE_CA_CERT` | `${db.CA_CERT}` |
| `APP_PASSWORD` | a long passphrase (mark it **Encrypt**) |
| `APP_USER` | `wedding` (or anything) |
| `NODE_ENV` | `production` |

Set HTTP port `3000` and health check path `/healthz`.

**4. Deploy**, open the `*.ondigitalocean.app` URL, and sign in. HTTPS is provided by App Platform. To use your own domain: *Settings → Domains*.

**5. Lock the database down.** Cluster → *Settings → Trusted Sources* → allow only your app.

## Alternative: host on a Droplet (Docker + Caddy)
1. Create a Droplet with the **Docker on Ubuntu** Marketplace image. Turn on **Droplet Backups**. Optionally attach a **Volume** and note its mount path.
2. Add an `A` record pointing your domain at the Droplet's IP.
3. Copy the folder over and start it:
   ```bash
   scp -r wedding-planner root@DROPLET_IP:/opt/ && ssh root@DROPLET_IP
   cd /opt/wedding-planner && cp .env.example .env && nano .env   # APP_PASSWORD, DOMAIN, (DATA_PATH)
   mkdir -p data && chown 1000:1000 data                           # use your DATA_PATH if you set one
   docker compose up -d --build
   ```
4. Open `https://your-domain`. Caddy gets the HTTPS certificate automatically (ports 80 and 443 must be open).
Your data is then in `data/planner.json` (with backups in `data/backups/`). To use a Managed PostgreSQL cluster instead of the file, fill in `DATABASE_URL` and `DATABASE_CA_CERT` in `.env`.
Update with `docker compose up -d --build`; logs with `docker compose logs -f app`.

## Installing it as an app (PWA)
Once it's deployed over HTTPS:
- **iPhone/iPad (Safari):** Share → *Add to Home Screen*.
- **Android (Chrome):** menu → *Install app*.
- **Desktop (Chrome/Edge):** install icon in the address bar.

It opens full-screen with the heart icon. A service worker keeps the app itself available offline, but **data is always loaded live from the server** and is never cached by the service worker. Offline you'll see the last copy saved in that browser; don't make big edits offline, because the next time you're online the server's version wins.
The manifest, icons and `sw.js` are served without a login (browsers fetch them without credentials). They contain nothing private. After changing the app, bump `VERSION` in `public/sw.js` so installed copies refresh.

## Day-to-day
| Task | How |
|---|---|
| Update the app | `git push` (auto-deploys) |
| View logs | App → *Runtime Logs* |
| Back up | in-app **Export JSON**, plus the cluster's automatic daily backups |
| Roll back a bad edit | run `SELECT id, rev, created_at FROM planner_snapshots ORDER BY id DESC;` and copy that row's `data` into `planner_doc` (ask me for a helper script if you want one) |
| Change the password | edit `APP_PASSWORD` in the app's environment settings |

## Run locally
```bash
APP_PASSWORD=test node server.js              # file mode: saves to ./data/planner.json, no install needed
npm install && DATABASE_URL=postgresql://user:pass@localhost:5432/db APP_PASSWORD=test node server.js   # Postgres mode
```
Open http://localhost:3000 (user `wedding`).

## Notes
- **Storage is chosen by `DATABASE_URL`**: set → PostgreSQL; unset → a JSON file in `DATA_DIR`. App Platform's disk is wiped on each deploy, so always set `DATABASE_URL` there. The server prints `storage=postgres` at startup so you can confirm.
- TLS to the database is verified with `DATABASE_CA_CERT`. If it's missing, the connection is still encrypted but the certificate is not verified, and a warning is logged.

## Files
`server.js` (HTTP, auth, API) · `store.js` (PostgreSQL and file storage) · `public/` (the planner, `manifest.webmanifest`, `sw.js`, icons) · `seed/` · `Dockerfile` · `.do/app.yaml` · `docker-compose.yml` + `Caddyfile` (Droplet alternative)
