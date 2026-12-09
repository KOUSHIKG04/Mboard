#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { MatkaClient } from '../src/client.js';
import { Store, marketDay } from '../src/store.js';

const HELP = `matka - scraper for sattamatkajodi.com

Usage:
  matka results [--json] [--save]          Today's results for all markets
  matka markets [--json]                   List markets and their chart URLs
  matka chart <market> [--jodi] [--last N] [--json] [--save]
                                           Dated history from the panel chart
                                           (--jodi: undated weekly jodi grid)
  matka sync [--only a,b] [--max-age H]    Download panel charts for all (or some)
                                           markets into data/charts/, skipping
                                           files newer than H hours (default 24)
  matka watch [--interval S] [--merge]     Poll results every S seconds (min 30,
                                           default 60), print changes, log them to
                                           data/history.jsonl; --merge also writes
                                           them into stored charts

Global options:
  --data DIR        Output folder (default: ./data)
  --delay MS        Minimum gap between requests (default 2000)
  --user-agent UA   Override the User-Agent header
  --verbose         Log each request to stderr
`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: 'boolean' },
    save: { type: 'boolean' },
    jodi: { type: 'boolean' },
    merge: { type: 'boolean' },
    last: { type: 'string' },
    only: { type: 'string' },
    'max-age': { type: 'string', default: '24' },
    interval: { type: 'string', default: '60' },
    data: { type: 'string', default: 'data' },
    delay: { type: 'string', default: '2000' },
    'user-agent': { type: 'string' },
    verbose: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const [cmd, ...args] = positionals;
const client = new MatkaClient({
  minIntervalMs: Math.max(500, Number(opts.delay)),
  ...(opts['user-agent'] && { userAgent: opts['user-agent'] }),
  log: opts.verbose ? (m) => console.error(m) : undefined,
});
const store = new Store(opts.data);
const out = (x) => console.log(JSON.stringify(x, null, 2));

function pad(s, n) {
  s = String(s ?? '');
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function printResults(markets) {
  console.log(`${pad('MARKET', 24)}${pad('RESULT', 14)}${pad('STATUS', 9)}TIME`);
  for (const m of markets) {
    const r = m.result;
    const flag = r.valid === false ? ' (!ank mismatch)' : '';
    console.log(
      `${pad(m.name, 24)}${pad(r.raw || '---', 14)}${pad(r.status, 9)}${m.openTime ?? '?'}-${m.closeTime ?? '?'}${flag}`,
    );
  }
}

async function cmdResults() {
  const res = await client.getResults();
  if (opts.save) console.error(`saved ${await store.saveResults(res)}`);
  if (opts.json) return out(res);
  console.log(`Results for market day ${marketDay()} (fetched ${res.fetchedAt})\n`);
  printResults(res.markets);
  if (res.lucky) console.log(`\n${res.lucky.text}`);
}

async function cmdMarkets() {
  const markets = await client.getMarkets();
  if (opts.json) return out(markets.map(({ result, ...m }) => m));
  for (const m of markets) console.log(`${pad(m.slug, 24)}${pad(m.name, 24)}${m.panelChartUrl}`);
}

async function cmdChart() {
  const query = args.join(' ');
  if (!query) throw new Error('usage: matka chart <market>');
  const last = opts.last ? Number(opts.last) : null;

  if (opts.jodi) {
    const chart = await client.getJodiChart(query);
    if (last) chart.weeks = chart.weeks.slice(-last);
    if (opts.json) return out(chart);
    console.log(`${chart.market} jodi chart (${chart.weeks.length} weeks)\n`);
    for (const w of chart.weeks) console.log(w.map((c) => pad(c.jodi ?? '**', 4)).join(''));
    return;
  }

  const chart = await client.getPanelChart(query);
  if (opts.save) console.error(`saved ${await store.saveChart(chart)}`);
  const days = last ? chart.days.slice(-last) : chart.days;
  if (opts.json) return out({ ...chart, days });
  console.log(`${chart.market} panel chart: ${chart.days.length} days, showing ${days.length}\n`);
  for (const d of days) {
    const r = d.result;
    const txt = d.holiday ? '*** holiday ***' : r.raw;
    console.log(`${d.date} ${pad(d.day, 4)}${pad(txt, 16)}${d.special ? '*' : ''}${r?.valid === false ? ' (!ank mismatch)' : ''}`);
  }
}

async function cmdSync() {
  const markets = await client.getMarkets();
  const only = opts.only ? opts.only.split(',').map((s) => s.trim()) : null;
  const maxAge = Number(opts['max-age']);
  let ok = 0;
  let skipped = 0;
  const failed = [];
  for (const m of markets) {
    if (only && !only.some((q) => m.slug.includes(q.toLowerCase()))) continue;
    if ((await store.chartAgeHours(m.slug)) < maxAge) {
      skipped++;
      continue;
    }
    try {
      const chart = await client.getPanelChart(m.slug);
      await store.saveChart(chart);
      console.error(`ok   ${pad(m.slug, 24)} ${chart.days.length} days`);
      ok++;
    } catch (err) {
      console.error(`FAIL ${pad(m.slug, 24)} ${err.message}`);
      failed.push(m.slug);
    }
  }
  console.error(`\nsynced ${ok}, skipped ${skipped} (fresh), failed ${failed.length}`);
  if (failed.length) process.exitCode = 1;
}

async function cmdWatch() {
  const intervalMs = Math.max(30, Number(opts.interval)) * 1000;
  const prev = new Map();
  let stop = false;
  process.on('SIGINT', () => {
    stop = true;
    console.error('\nstopping...');
  });
  console.error(`watching every ${intervalMs / 1000}s, Ctrl+C to stop`);

  while (!stop) {
    try {
      const res = await client.getResults();
      for (const m of res.markets) {
        const before = prev.get(m.slug);
        if (before !== undefined && before !== m.result.raw) {
          const ev = { at: res.fetchedAt, day: marketDay(), market: m.name, slug: m.slug, from: before, to: m.result.raw, status: m.result.status };
          console.log(`${res.fetchedAt}  ${pad(m.name, 24)} ${before || '---'} -> ${m.result.raw} (${m.result.status})`);
          await store.appendEvent(ev);
        }
        prev.set(m.slug, m.result.raw);
      }
      if (opts.merge) {
        const changed = await store.mergeResults(res);
        if (changed.length) console.error(`merged into charts: ${changed.join(', ')}`);
      }
    } catch (err) {
      console.error(`poll failed: ${err.message}`);
    }
    const until = Date.now() + intervalMs;
    while (!stop && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  }
}

const commands = { results: cmdResults, markets: cmdMarkets, chart: cmdChart, sync: cmdSync, watch: cmdWatch };

if (opts.help || !cmd || !commands[cmd]) {
  console.log(HELP);
  process.exitCode = cmd && !commands[cmd] ? 1 : 0;
} else {
  commands[cmd]().catch((err) => {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  });
}
