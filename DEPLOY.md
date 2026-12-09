# Deploying Matka Board

Matka Board is a **long-running Node.js server**. It is not a static site.

- While the process runs, it reads the source every `POLL_SECONDS` (default 60).
- It saves new results into the charts and pushes them to every open browser.

So the host has to do three things:

1. Keep one process running all the time and restart it if it crashes or the machine reboots.
2. Give the process a **persistent disk** for `data/`, which holds the charts, settings and admin password.
3. Allow outgoing HTTPS (to read the source) and long-lived responses (for the live updates stream, `/api/events`).

**Hosts that work:**

- a VPS such as Hetzner, DigitalOcean, Lightsail or Oracle Cloud (about $4–6/month is enough)
- Render, Railway or Fly.io with a persistent volume

**Vercel works in a lighter serverless mode** (Option D below): all markets, results, charts and stats, with the page checking for new results every 30 seconds, but no admin panel and less accurate statuses.

**Hosts that don't work:** Netlify static hosting, Cloudflare Pages and GitHub Pages serve files only, and Matka Board needs code running on the server.

## Option A: VPS with Docker (recommended)

This uses `docker-compose.yml` (the app plus Caddy for automatic HTTPS).

1. Point your domain's DNS **A record** at the server's IP.
2. Copy the project to the server. You can leave out `data/` for a fresh start, or copy it along to keep the history you already have.
3. Edit `deploy/Caddyfile` and replace `your-domain.example` with your domain.
4. Edit `docker-compose.yml` and set `ADMIN_PASSWORD` to a long password. It is only used on the very first start.
5. Start it:

   ```sh
   docker compose up -d --build
   docker compose logs -f app      # watch it start
   ```

6. Open `https://your-domain/admin`, sign in, and change the password under **Security**. After that you can remove `ADMIN_PASSWORD` from the compose file.

What happens on a fresh start:

- The live board works within a minute.
- In the background, the server downloads the full chart history for every market: 51 charts, about 2 s apart, a few minutes in total.
- Each market page also fetches its own chart the first time someone opens it.

Data lives in the `matka-data` Docker volume, so it survives restarts and rebuilds.

- **Back it up:** `docker run --rm -v matka-board_matka-data:/d -v "$PWD":/b alpine tar czf /b/matka-data.tgz -C /d .`
- **Update the app:** copy the new code, then run `docker compose up -d --build`.

## Option B: VPS without Docker (pm2 or systemd, plus nginx)

1. Install Node 20 or newer, then in the project folder run `npm ci --omit=dev`.
2. Choose a process manager.

   **pm2:**

   ```sh
   npm i -g pm2
   ADMIN_PASSWORD='a-long-password' pm2 start deploy/ecosystem.config.cjs
   pm2 save && pm2 startup     # restart on reboot
   ```

   **systemd:**

   - Copy `deploy/matka-board.service` to `/etc/systemd/system/`.
   - Edit its `User` and `WorkingDirectory`.
   - Run `sudo systemctl enable --now matka-board`.

3. Set up nginx:

   - Copy `deploy/nginx.conf` into `/etc/nginx/sites-available/`.
   - Set `server_name` to your domain and enable the site.
   - Run `sudo certbot --nginx` for HTTPS.

   The config already turns off buffering for `/api/events`. Without that, live updates arrive late or not at all.

The app listens on `127.0.0.1:5173`, so only nginx can reach it.

## Option C: Render / Railway / Fly.io

1. Deploy from the `Dockerfile`.
2. **Attach a persistent disk or volume mounted at `/data`.** Without one, the history and the admin password are lost on every deploy.
3. Set these environment variables:
   - `ADMIN_PASSWORD`
   - `TRUST_PROXY=1`
   - `PORT`, if the platform assigns one
4. Set the health check path to `/healthz`.
5. Use an **always-on** instance. Free tiers that sleep when idle stop the polling while they sleep.

## Option D: Vercel (serverless mode)

Vercel runs code only while answering a request and has no writable disk, so on Vercel the app switches itself to **serverless mode** (`src/serverless.js`, routed by `vercel.json`):

| | Full server (A–C) | Vercel |
|---|---|---|
| All 51 markets with today's results | ✓ | ✓ |
| Panel chart, jodi chart, statistics | ✓ stored on disk | ✓ downloaded when a market page is opened, then cached |
| Live updates | pushed the moment the server sees them (checked every 60 s) | page checks every 30 s (the CDN caches results for 15 s) |
| Today vs carried-over result | exact, from stored history | exact **with Upstash Redis** (below); without it, a few idle or morning markets can show **Live** or **Declared** for an earlier day's result |
| Admin panel | ✓ | ✗ set the site text with environment variables |
| Nightly chart repair, `/healthz` | ✓ | `/healthz` only |

To deploy:

1. Import the GitHub repo in Vercel. Leave **Framework Preset** on *Other*; `vercel.json` sets everything else (static files from `public/`, the API in `api/handler.js`).
2. Optional environment variables (Project → Settings → Environment Variables):

   | Variable | Example |
   |---|---|
   | `SITE_TITLE` | `Matka Board` |
   | `SITE_TAGLINE` | `Today's results` |
   | `SITE_FOOTER` | footer text |
   | `CONTACT_EMAIL` / `CONTACT_PHONE` / `CONTACT_NOTE` | shown on the Contact Us page |
   | `ANNOUNCEMENT` / `ANNOUNCEMENT_TONE` | banner text; `info`, `warning` or `success` |
   | `HIDDEN_MARKETS` | `rr-morning,mini-milan` |
3. Recommended: add storage so status badges are exact. In the Vercel project open **Storage → Create Database → Upstash (Redis)**, pick the free plan and connect it to this project. That sets `KV_REST_API_URL` and `KV_REST_API_TOKEN` (Upstash's own `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` work too). The app keeps the last 8 results per market there; it fills itself over the first few minutes of visits. `/healthz` shows `storage.marketsKnown`.
4. Redeploy after changing variables.

If the board shows "source unreachable", the source's Cloudflare protection is probably refusing Vercel's servers. That can't be fixed from this side; use a VPS instead.

You can try serverless mode locally with `SERVERLESS=1 node server.js`.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `5173` | Port to listen on |
| `HOST` | `127.0.0.1` (Docker: `0.0.0.0`) | Address to listen on |
| `DATA_DIR` | `data` (Docker: `/data`) | Where charts, settings and the admin password are stored |
| `POLL_SECONDS` | `60` | How often to check the source (30–3600). You can also change it in /admin → Updates. |
| `ADMIN_PASSWORD` | none | First admin password (at least 10 characters). Used only when no password is set yet. |
| `TRUST_PROXY` | off | Set to `1` behind nginx, Caddy or a platform proxy, so admin lockouts use the real visitor IP |
| `SOURCE_URL` | `https://sattamatkajodi.com` | Source site address |
| `SOURCE_USER_AGENT` | built-in | User-Agent sent to the source |

## How it keeps running

- **Polling.** The source is checked every `POLL_SECONDS`. When the source fails, the gap doubles, up to 10 minutes, and drops back to normal as soon as the source answers again.
- **Self-repair.**
  - At startup and every night at 03:30 IST, the server re-downloads any chart that is missing or older than 20 hours. This fills gaps from downtime and picks up corrections the source makes.
  - The time of the last run and of the next one is shown in /admin → Updates.
- **Crashes.** On an unexpected error the process exits instead of limping on. Docker, pm2 or systemd then restarts it within seconds. Restarts reload all data from disk.
- **Shutdown.** On deploys and restarts the server closes cleanly: it closes the live streams and finishes the request in progress.

## Monitoring

`GET /healthz` returns:

- **200** when the source was read successfully recently
- **503** when the last good read is older than 5 minutes (or 5 poll intervals, whichever is longer)

Example response:

```json
{"ok":true,"lastSuccessAt":"…","secondsSinceSuccess":13,"failures":0,"lastError":null,"uptimeSeconds":16}
```

You can point a free uptime monitor (UptimeRobot, Better Stack) at `https://your-domain/healthz` to get an email when the source stops responding. The admin status strip shows the same information.

## Before you go public

Check these first:

- **Content ownership.** The results and charts are copied from another site. Publishing them may break that site's terms, and its operator can block your server's IP at any time. If that happens, `/healthz` turns red.
- **Gambling law.** Satta Matka is illegal gambling in most of India, and publishing results may be restricted where you or your visitors are.
  - The board shows results only, with no betting, tips or predictions. Keep it that way.
  - Hosting providers and ad networks may still refuse this content.

Get advice for your own jurisdiction if you're unsure.
