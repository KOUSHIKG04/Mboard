#!/usr/bin/env node
// Local web app: serves the UI, a JSON API backed by the scraper, a
// Server-Sent Events stream that pushes result changes, and an admin panel
// for presentation settings (result numbers always come from the source).
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MatkaClient } from './src/client.js';
import { Store, marketDay, lastDayBefore, isCarried } from './src/store.js';
import { computeStats } from './src/stats.js';
import { publicSchedule } from './src/markets.js';
import { SettingsStore, presentMarkets } from './src/settings.js';
import { AdminAuth, COOKIE, readCookie } from './src/auth.js';
import { createServerlessHandler } from './src/serverless.js';

// Serverless hosts (Vercel) can't keep a poller running or write to disk, so
// there the app runs in on-demand mode instead: see src/serverless.js.
const SERVERLESS = Boolean(process.env.VERCEL) || /^(1|true|yes)$/i.test(process.env.SERVERLESS ?? '');
const serverlessHandler = SERVERLESS ? createServerlessHandler() : null;
export default serverlessHandler;

const { values: opts } = parseArgs({
  options: {
    port: { type: 'string', default: process.env.PORT ?? '5173' },
    host: { type: 'string', default: process.env.HOST ?? '127.0.0.1' },
    interval: { type: 'string', default: process.env.POLL_SECONDS },
    data: { type: 'string', default: process.env.DATA_DIR ?? 'data' },
  },
});

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.resolve(ROOT, opts.data);
const CHART_MAX_AGE_H = 24;
const REFRESH_COOLDOWN_MS = 15_000;

const MAX_BACKOFF_MS = 10 * 60_000; // when the source keeps failing, slow down to at most every 10 min
const CHART_RESYNC_AFTER_H = 20; // nightly maintenance re-downloads charts older than this
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY ?? '');

const client = new MatkaClient({
  log: (m) => console.log(`[fetch] ${m}`),
  ...(process.env.SOURCE_USER_AGENT && { userAgent: process.env.SOURCE_USER_AGENT }),
  ...(process.env.SOURCE_URL && { baseUrl: process.env.SOURCE_URL }),
});
const store = new Store(DATA, { cacheCharts: true });
const settings = new SettingsStore(DATA);
const auth = new AdminAuth(DATA);

let latest = null; // last raw results payload (all markets)
let lastError = null;
const poller = { timer: null, running: null, nextAt: null, count: 0, failures: 0, lastSuccessAt: null, startedAt: new Date().toISOString() };
let shuttingDown = false;
const maint = { running: false, timer: null, lastRunAt: null, nextRunAt: null, lastSummary: null };
const sseClients = new Set();
const chartFetches = new Map(); // slug -> in-flight promise

// ---------- polling ----------

function schedulePoll(ms = pollDelayMs()) {
  clearTimeout(poller.timer);
  poller.nextAt = new Date(Date.now() + ms).toISOString();
  poller.timer = setTimeout(poll, ms);
}

/** Normal interval, or exponential backoff while the source is failing. */
function pollDelayMs() {
  const base = settings.value.pollSeconds * 1000;
  return poller.failures ? Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(poller.failures, 8)) : base;
}

/** Run one poll now; concurrent callers share the in-flight one. */
function poll() {
  if (poller.running) return poller.running;
  clearTimeout(poller.timer);
  poller.nextAt = null;
  poller.running = (async () => {
    try {
      const res = await client.getResults();
      const prev = new Map(latest?.markets.map((m) => [m.slug, m.result.raw]) ?? []);
      const changes = latest
        ? res.markets
            .filter((m) => prev.get(m.slug) !== m.result.raw)
            .map((m) => ({ slug: m.slug, name: m.name, from: prev.get(m.slug) ?? '', to: m.result.raw, status: m.result.status }))
        : [];
      latest = { ...res, day: marketDay(new Date(res.fetchedAt)) };
      lastError = null;
      if (poller.failures) console.log(`[poll] source reachable again after ${poller.failures} failed check(s)`);
      poller.failures = 0;
      poller.count++;
      poller.lastSuccessAt = res.fetchedAt;

      for (const c of changes) {
        await store.appendEvent({ at: res.fetchedAt, day: latest.day, ...c });
        console.log(`[change] ${c.name}: ${c.from || '---'} -> ${c.to}`);
      }
      await store.mergeResults(res);
      await annotate(latest);
      broadcastResults(changes);
    } catch (err) {
      poller.failures++;
      lastError = { message: err.message, at: new Date().toISOString(), failures: poller.failures };
      console.error(`[poll] ${err.message} (failure ${poller.failures}, next try in ${Math.round(pollDelayMs() / 1000)}s)`);
      broadcast('status', { error: lastError });
    } finally {
      poller.running = null;
      if (!shuttingDown) schedulePoll();
    }
  })();
  return poller.running;
}

/**
 * Mark results that are really the previous day's (still shown before today's
 * open is declared), using the stored chart when we have one.
 */
async function annotate(payload) {
  const live = new Set((payload.liveUpdates ?? []).map((l) => l.slug));
  for (const m of payload.markets) {
    const chart = await store.loadChart(m.slug).catch(() => null);
    const prev = chart ? lastDayBefore(chart, payload.day) : null;
    m.previous = prev?.result ? { date: prev.date, raw: prev.result.raw } : null;
    // Status comes from the data: the source often publishes before its listed times.
    m.carried = Boolean(chart && isCarried(chart, payload.day, m.result.raw));
    m.sourceLive = live.has(m.slug);
    m.hasChart = Boolean(chart);
    m.chartDays = chart?.days.length ?? 0;
  }
}

/** The payload the public page sees: settings applied, hidden markets removed. */
function publicResults() {
  return {
    fetchedAt: latest.fetchedAt,
    day: latest.day,
    lucky: latest.lucky,
    liveUpdates: (latest.liveUpdates ?? []).filter((l) => !settings.value.markets.hidden.includes(l.slug)),
    markets: presentMarkets(latest.markets, settings.value),
    site: settings.publicSite(),
    error: lastError,
    pollSeconds: settings.value.pollSeconds,
    schedule: publicSchedule(),
  };
}

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(msg);
}

function broadcastResults(changes = []) {
  if (!latest) return;
  const hidden = new Set(settings.value.markets.hidden);
  broadcast('results', { ...publicResults(), changes: changes.filter((c) => !hidden.has(c.slug)) });
}

// ---------- charts ----------

function assertVisible(slug, { admin = false } = {}) {
  const market = latest?.markets.find((m) => m.slug === slug);
  if (!market || (!admin && settings.value.markets.hidden.includes(slug))) {
    throw Object.assign(new Error(`unknown market "${slug}"`), { status: 404 });
  }
}

async function getChart(slug, { refresh = false } = {}) {
  assertVisible(slug);
  const cached = await store.loadChart(slug);
  const age = await store.chartAgeHours(slug);
  if (cached && !refresh) {
    if (age > CHART_MAX_AGE_H) refreshChart(slug).catch(() => {}); // stale-while-revalidate
    return cached;
  }
  return refreshChart(slug);
}

function refreshChart(slug) {
  if (!chartFetches.has(slug)) {
    const p = client
      .getPanelChart(slug)
      .then(async (chart) => {
        await store.saveChart(chart);
        if (latest) {
          await store.mergeResults(latest);
          await annotate(latest);
        }
        return (await store.loadChart(slug)) ?? chart;
      })
      .finally(() => chartFetches.delete(slug));
    chartFetches.set(slug, p);
  }
  return chartFetches.get(slug);
}

// ---------- chart maintenance ----------
// Keeps every market's history present and fresh without manual syncs:
// downloads charts that are missing (e.g. on a brand-new server) shortly after
// start, then re-downloads stale ones every night at 03:30 India time.

async function maintainCharts(reason) {
  if (maint.running || !latest || shuttingDown) return;
  maint.running = true;
  const t0 = Date.now();
  let synced = 0;
  const failed = [];
  try {
    for (const m of latest.markets) {
      if (shuttingDown) break;
      if ((await store.chartAgeHours(m.slug)) < CHART_RESYNC_AFTER_H) continue;
      try {
        await refreshChart(m.slug);
        synced++;
      } catch (err) {
        failed.push(m.slug);
        console.error(`[charts] ${m.slug}: ${err.message}`);
      }
    }
    if (synced || failed.length) await annotate(latest);
  } finally {
    maint.running = false;
    maint.lastRunAt = new Date().toISOString();
    maint.lastSummary = { reason, synced, failed, seconds: Math.round((Date.now() - t0) / 1000) };
    if (synced || failed.length) console.log(`[charts] ${reason}: synced ${synced}, failed ${failed.length} in ${maint.lastSummary.seconds}s`);
  }
}

function scheduleNightlyMaintenance() {
  // next 03:30 IST (= 22:00 UTC)
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 22, 0, 0));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  maint.nextRunAt = next.toISOString();
  clearTimeout(maint.timer);
  maint.timer = setTimeout(async () => {
    await maintainCharts('nightly').catch((e) => console.error(`[charts] ${e.message}`));
    scheduleNightlyMaintenance();
  }, next - now);
}

// ---------- admin helpers ----------

async function audit(req, action, detail = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), ip: clientIp(req), action, ...detail });
  await fs.mkdir(DATA, { recursive: true });
  await fs.appendFile(path.join(DATA, 'admin-audit.jsonl'), line + '\n');
}

/** Last `n` lines of a JSONL file, newest first. */
async function tailJsonl(file, n = 50) {
  const lines = [];
  try {
    const rl = readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      lines.push(line);
      if (lines.length > n) lines.shift();
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return lines.reverse().map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return { raw: l };
    }
  });
}

async function adminState() {
  const markets = latest ? presentMarkets(latest.markets, settings.value, { includeHidden: true }) : [];
  const withAges = await Promise.all(
    markets.map(async (m) => ({
      slug: m.slug,
      name: m.name,
      openTime: m.openTime,
      closeTime: m.closeTime,
      result: m.result.raw,
      status: m.result.status,
      carried: m.carried,
      hasChart: m.hasChart,
      sourceLive: m.sourceLive,
      hidden: m.hidden,
      featured: m.featured,
      sourceFeatured: m.sourceFeatured,
      featuredOverride: settings.value.markets.featured[m.slug] ?? null,
      chartDays: m.chartDays,
      chartAgeHours: Number.isFinite(await store.chartAgeHours(m.slug)) ? +(await store.chartAgeHours(m.slug)).toFixed(1) : null,
      chartRefreshing: chartFetches.has(m.slug),
    })),
  );
  return {
    settings: settings.value,
    poll: {
      ...poller,
      timer: undefined,
      running: Boolean(poller.running),
      lastError,
      fetchedAt: latest?.fetchedAt ?? null,
      day: latest?.day ?? null,
      viewers: sseClients.size,
    },
    maintenance: { ...maint, timer: undefined },
    markets: withAges,
    changes: await tailJsonl(path.join(DATA, 'history.jsonl'), 40),
    audit: await tailJsonl(path.join(DATA, 'admin-audit.jsonl'), 40),
    initialPasswordPending: await fs.access(auth.initialFile).then(() => true, () => false),
  };
}

// ---------- http ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
};

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(JSON.stringify(body));
}

async function sendFile(res, file) {
  const body = await fs.readFile(file);
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache', ...SECURITY_HEADERS });
  res.end(body);
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) return sendJson(res, 403, { error: 'forbidden' });
  try {
    await sendFile(res, file);
  } catch {
    await sendFile(res, path.join(PUBLIC, 'index.html')); // SPA fallback
  }
}

async function readJsonBody(req, limit = 32 * 1024) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
    throw Object.assign(new Error('expected application/json'), { status: 415 });
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 });
  }
}

/** Visitor IP. Behind a reverse proxy (TRUST_PROXY=1) use the forwarded address. */
const clientIp = (req) =>
  (TRUST_PROXY && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';

/** Reject cross-site writes: the Origin (when sent) must match our Host. */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

async function waitForFirstPoll(ms = 15000) {
  const until = Date.now() + ms;
  while (!latest && !lastError && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
}

async function handleAdmin(req, res, p) {
  const method = req.method;
  if (method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'cross-origin request refused' });
  const token = readCookie(req, COOKIE);
  const secure = TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';

  if (p === '/admin/api/login' && method === 'POST') {
    const { password } = await readJsonBody(req);
    const r = auth.login(clientIp(req), password);
    if (!r.ok) {
      await audit(req, 'login-failed');
      return sendJson(res, r.status, { error: r.error });
    }
    await audit(req, 'login');
    return sendJson(res, 200, { ok: true }, {
      'set-cookie': `${COOKIE}=${r.token}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${r.maxAge}${secure}`,
    });
  }
  if (p === '/admin/api/me' && method === 'GET') return sendJson(res, 200, { authenticated: auth.check(token) });

  // everything below needs a session
  if (!auth.check(token)) return sendJson(res, 401, { error: 'not signed in' });

  if (p === '/admin/api/logout' && method === 'POST') {
    auth.logout(token);
    await audit(req, 'logout');
    return sendJson(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0${secure}` });
  }
  if (p === '/admin/api/state' && method === 'GET') {
    await waitForFirstPoll();
    return sendJson(res, 200, await adminState());
  }
  if (p === '/admin/api/settings' && method === 'PUT') {
    const patch = await readJsonBody(req);
    const before = settings.value;
    try {
      await settings.update(patch);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    await audit(req, 'settings', { changed: Object.keys(patch) });
    if (patch.pollSeconds !== undefined && patch.pollSeconds !== before.pollSeconds && !poller.running) schedulePoll();
    broadcastResults();
    return sendJson(res, 200, await adminState());
  }
  if (p === '/admin/api/refresh' && method === 'POST') {
    await audit(req, 'refresh-results');
    await poll();
    return sendJson(res, 200, await adminState());
  }
  let m;
  if ((m = /^\/admin\/api\/charts\/([a-z0-9-]+)\/refresh$/.exec(p)) && method === 'POST') {
    assertVisible(m[1], { admin: true });
    await audit(req, 'refresh-chart', { slug: m[1] });
    const chart = await refreshChart(m[1]);
    broadcastResults();
    return sendJson(res, 200, { ok: true, days: chart.days.length });
  }
  if (p === '/admin/api/password' && method === 'POST') {
    const { current, next } = await readJsonBody(req);
    try {
      await auth.changePassword(current, next);
    } catch (err) {
      await audit(req, 'password-change-failed');
      return sendJson(res, err.status ?? 400, { error: err.message });
    }
    await audit(req, 'password-changed');
    return sendJson(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0${secure}` });
  }
  return sendJson(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/healthz') {
      // For uptime monitors and container health checks: 503 when the source
      // hasn't been read successfully for a while.
      const age = poller.lastSuccessAt ? (Date.now() - Date.parse(poller.lastSuccessAt)) / 1000 : null;
      const healthy = age != null && age < Math.max(300, settings.value.pollSeconds * 5);
      return sendJson(res, healthy ? 200 : 503, {
        ok: healthy,
        lastSuccessAt: poller.lastSuccessAt,
        secondsSinceSuccess: age == null ? null : Math.round(age),
        failures: poller.failures,
        lastError,
        uptimeSeconds: Math.round(process.uptime()),
      });
    }
    if (p === '/admin' || p === '/admin/') return sendFile(res, path.join(PUBLIC, 'admin.html'));
    if (p.startsWith('/admin/api/')) return await handleAdmin(req, res, p);

    if (p === '/api/refresh' && req.method === 'POST') {
      // Visitor-triggered refresh. Shares one cooldown across everyone so the
      // source is never hit more than once per REFRESH_COOLDOWN_MS from here.
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'cross-origin request refused' });
      const fresh = poller.lastSuccessAt && Date.now() - Date.parse(poller.lastSuccessAt) < REFRESH_COOLDOWN_MS;
      if (poller.running) await poller.running;
      else if (!fresh) await poll();
      if (!latest) return sendJson(res, 503, { error: lastError?.message ?? 'results not loaded yet' });
      return sendJson(res, 200, { ...publicResults(), cached: Boolean(fresh) });
    }

    if (p === '/api/results') {
      await waitForFirstPoll();
      if (!latest) return sendJson(res, 503, { error: lastError?.message ?? 'results not loaded yet' });
      return sendJson(res, 200, publicResults());
    }

    let m;
    if ((m = /^\/api\/markets\/([a-z0-9-]+)\/chart$/.exec(p))) {
      await waitForFirstPoll();
      return sendJson(res, 200, await getChart(m[1]));
    }
    if ((m = /^\/api\/markets\/([a-z0-9-]+)\/stats$/.exec(p))) {
      await waitForFirstPoll();
      const chart = await getChart(m[1]);
      const days = url.searchParams.get('days');
      return sendJson(res, 200, computeStats(chart, days === 'all' ? null : Number(days) || 365));
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write(`retry: 5000\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => res.write(`: ping\n\n`), 25000);
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
      });
      return;
    }
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
    return await serveStatic(res, p);
  } catch (err) {
    console.error(`[http] ${p}: ${err.message}`);
    if (!res.headersSent) sendJson(res, err.status ?? 502, { error: err.message });
  }
});

if (SERVERLESS) {
  // Hosts that run this file as a server get the on-demand handler; hosts that
  // import the default export call it directly.
  const port = Number(process.env.PORT ?? opts.port);
  http
    .createServer(serverlessHandler)
    .on('error', (err) => console.error(`[serverless] listen: ${err.message}`))
    .listen(port, process.env.VERCEL ? undefined : opts.host, () => console.log(`Matka Board (serverless mode) on port ${port}`));
} else {
await settings.load();
if (opts.interval) await settings.update({ pollSeconds: Math.max(30, Number(opts.interval)) });
const generated = await auth.init();

server.listen(Number(opts.port), opts.host, () => {
  const base = `http://${opts.host === '127.0.0.1' ? 'localhost' : opts.host}:${opts.port}`;
  console.log(`Matka Board running at ${base} (checking the source every ${settings.value.pollSeconds}s)`);
  console.log(`Admin panel: ${base}/admin`);
  if (generated) {
    console.log('\n  First run: an admin password was generated and saved to');
    console.log(`  ${auth.initialFile}`);
    console.log('  Sign in with it and change it; the file is deleted when you do.\n');
  }
  poll().then(() => {
    // fill in any missing histories shortly after start, then every night
    setTimeout(() => maintainCharts('startup').catch((e) => console.error(`[charts] ${e.message}`)), 30_000);
    scheduleNightlyMaintenance();
  });
});
}

// ---------- process lifecycle ----------

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received, shutting down`);
  clearTimeout(poller.timer);
  clearTimeout(maint.timer);
  for (const res of sseClients) res.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
if (!SERVERLESS) {
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
}
process.on('unhandledRejection', (err) => console.error('[server] unhandled rejection:', err));
if (!SERVERLESS) process.on('uncaughtException', (err) => {
  // let the process manager (Docker / pm2 / systemd) restart us cleanly
  console.error('[server] uncaught exception:', err);
  process.exit(1);
});
