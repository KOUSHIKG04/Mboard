import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseHome, parsePanelChart, parseJodiChart, parseResult, ankOf, to24h } from '../src/parse.js';
import { Store, isSpecial, marketDay, isCarried } from '../src/store.js';

const fx = (f) => fs.readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');

test('parseResult handles full, open-only and pending', () => {
  const full = parseResult('368-78-288');
  assert.equal(full.status, 'closed');
  assert.equal(full.jodi, '78');
  assert.equal(full.valid, true);

  const open = parseResult('150-6');
  assert.equal(open.status, 'open');
  assert.equal(open.openAnk, 6);
  assert.equal(open.jodi, null);
  assert.equal(open.valid, true);

  assert.equal(parseResult('').status, 'pending');
  assert.equal(parseResult('***-**-***').status, 'pending');
  assert.equal(parseResult('368-79-339').valid, false);
});

test('ankOf and to24h', () => {
  assert.equal(ankOf('368'), 7);
  assert.equal(ankOf('12'), null);
  assert.equal(to24h('09:40 AM'), '09:40');
  assert.equal(to24h('12:05 AM'), '00:05');
  assert.equal(to24h('12:15 PM'), '12:15');
  assert.equal(to24h('09:35 PM'), '21:35');
});

test('parseHome finds every market, including featured (.result-gold) ones', () => {
  const { markets, lucky } = parseHome(fx('home.html'));
  assert.equal(markets.length, 51);
  const kalyan = markets.find((m) => m.slug === 'kalyan');
  assert.ok(kalyan.featured);
  assert.equal(kalyan.result.raw, '150-6');
  assert.equal(kalyan.panelChartUrl, 'https://sattamatkajodi.com/record/kalyan-penal-chart.php');
  assert.equal(kalyan.openTime, '15:45');
  assert.ok(markets.every((m) => m.jodiChartUrl && m.panelChartUrl));
  assert.match(lucky.text, /Final Ank/);
});

test('parsePanelChart yields dated days', () => {
  const { dayNames, days } = parsePanelChart(fx('kalyan-panel.html'));
  assert.deepEqual(dayNames, ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']);
  assert.deepEqual(
    { date: days[0].date, raw: days[0].result.raw },
    { date: '2012-12-31', raw: '799-51-155' },
  );
  const lastDay = days.at(-1);
  assert.equal(lastDay.date, '2026-12-08');
  assert.equal(lastDay.result.status, 'open');
  assert.ok(days.some((d) => d.holiday));
  // source labels this week "7/1/18 to 12/1/18" (typo for 2019)
  const fixed = days.find((d) => d.sourceRange === '7/1/18 to 12/1/18');
  assert.equal(fixed.date, '2019-01-07');
  assert.equal(fixed.dateFixed, true);
  // dates strictly increasing
  for (let i = 1; i < days.length; i++) assert.ok(days[i].date > days[i - 1].date, days[i].date);
});

test('parseJodiChart yields weekly rows', () => {
  const { weeks } = parseJodiChart(fx('kalyan-jodi.html'));
  assert.equal(weeks.length, 718);
  assert.equal(weeks[0][0].jodi, '51');
  assert.equal(weeks[0][2].special, true);
});

test('isSpecial and marketDay', () => {
  assert.ok(isSpecial('33'));
  assert.ok(isSpecial('50'));
  assert.ok(!isSpecial('78'));
  // 00:30 IST on Dec 9 still counts as Dec 8
  assert.equal(marketDay(new Date('2026-12-08T19:00:00Z')), '2026-12-08');
  assert.equal(marketDay(new Date('2026-12-08T22:00:00Z')), '2026-12-09');
});

test('Store.mergeResults upserts today into a stored chart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matka-'));
  const store = new Store(dir);
  await store.saveChart({ slug: 'kalyan', days: [{ date: '2026-12-07', result: parseResult('148-31-344') }] });
  const results = {
    fetchedAt: '2026-12-08T12:00:00Z',
    markets: [{ slug: 'kalyan', result: parseResult('150-6') }],
  };
  assert.deepEqual(await store.mergeResults(results), ['kalyan']);
  assert.deepEqual(await store.mergeResults(results), []); // no change second time
  results.markets[0].result = parseResult('150-66-123');
  await store.mergeResults(results);
  const chart = await store.loadChart('kalyan');
  assert.equal(chart.days.length, 2);
  assert.equal(chart.days[1].result.raw, '150-66-123');
  assert.equal(chart.days[1].special, true);
  fs.rmSync(dir, { recursive: true });
});

test('Store.mergeResults ignores results carried over from the previous day', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matka-'));
  const store = new Store(dir);
  await store.saveChart({ slug: 'main-bazar', days: [{ date: '2026-12-07', result: parseResult('367-61-227') }] });
  const market = { slug: 'main-bazar', openTime: '21:35', result: parseResult('367-61-227') };
  // 16:20 IST, before MAIN BAZAR opens
  assert.deepEqual(await store.mergeResults({ fetchedAt: '2026-12-08T10:50:00Z', markets: [market] }), []);
  // 22:00 IST, after it opens, but still the old string
  assert.deepEqual(await store.mergeResults({ fetchedAt: '2026-12-08T16:30:00Z', markets: [market] }), []);
  // 00:10 IST Dec 9 with a new close: belongs to Dec 8
  market.result = parseResult('128-12-345');
  assert.deepEqual(await store.mergeResults({ fetchedAt: '2026-12-08T18:40:00Z', markets: [market] }), ['main-bazar']);
  assert.equal((await store.loadChart('main-bazar')).days.at(-1).date, '2026-12-08');
  fs.rmSync(dir, { recursive: true });
});

test('parseHome reads the source LIVE UPDATE box', () => {
  const { liveUpdates } = parseHome(fx('home-evening.html'));
  assert.deepEqual(
    liveUpdates.map((l) => l.slug),
    ['madhur-night', 'supreme-night', 'madhuban-mumbai-night', 'prabhat-night', 'maharani-night'],
  );
  assert.equal(liveUpdates[0].raw, '348-50-235');
});

test('Store.mergeResults keeps results published before the listed open time', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matka-'));
  const store = new Store(dir);
  await store.saveChart({ slug: 'madhur-night', days: [{ date: '2026-12-07', result: parseResult('123-66-349') }] });
  // 17:09 IST, MADHUR NIGHT lists 20:35, but the source already shows a new result
  const market = { slug: 'madhur-night', openTime: '20:35', result: parseResult('348-50-235') };
  assert.deepEqual(await store.mergeResults({ fetchedAt: '2026-12-08T11:39:00Z', markets: [market] }), ['madhur-night']);
  assert.equal((await store.loadChart('madhur-night')).days.at(-1).date, '2026-12-08');
  fs.rmSync(dir, { recursive: true });
});

test('isCarried recognises earlier results and their open-only snapshots', () => {
  const chart = {
    days: [
      { date: '2026-12-05', result: parseResult('170-82-589') },
      { date: '2026-12-07', result: parseResult('148-31-344') },
      { date: '2026-12-08', result: parseResult('150-67-377') },
    ],
  };
  assert.equal(isCarried(chart, '2026-12-09', '150-67-377'), true); // yesterday's still showing
  assert.equal(isCarried(chart, '2026-12-09', '150-6'), true); // yesterday's open snapshot
  assert.equal(isCarried(chart, '2026-12-09', '148-31-344'), true); // within lookback
  assert.equal(isCarried(chart, '2026-12-09', '220-4'), false); // new
  assert.equal(isCarried(chart, '2026-12-08', '150-67-377'), false); // today's own entry doesn't count
});

test('Store.mergeResults drops a merged "today" row that turns out to be carried over', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matka-'));
  const store = new Store(dir);
  // market idle since Nov 21; the source home page still shows that result
  await store.saveChart({
    slug: 'bhagya-laxmi',
    days: [
      { date: '2026-11-21', result: parseResult('890-77-368') },
      { date: '2026-11-23', holiday: true, result: null },
      { date: '2026-12-08', merged: true, result: parseResult('890-77-368') },
    ],
  });
  const res = { fetchedAt: '2026-12-08T17:00:00Z', markets: [{ slug: 'bhagya-laxmi', result: parseResult('890-77-368') }] };
  assert.deepEqual(await store.mergeResults(res), ['bhagya-laxmi']);
  assert.equal((await store.loadChart('bhagya-laxmi')).days.at(-1).date, '2026-11-23');
  fs.rmSync(dir, { recursive: true });
});

test('result cells ignore injected scripts and promo banners', async () => {
  const { parseHome } = await import('../src/parse.js');
  const banner = '<span data-speed-until="9999999999">!!सबसे तेज़ सबसे आगे!!</span><script>(function(){if(window.__smjSpeed)return;window.__smjSpeed=1;})();</script>';
  const html = `
    <div id="live-update-grid">
      <div class="live-card"><span class="live-name">SRIDEVI BAZAR</span><span class="live-number">248-4<br>${banner}</span></div>
      <div class="live-card"><span class="live-name">KALYAN</span><span class="live-number">Loading...खबर लाइन चालू है</span></div>
    </div>
    <div class="result-list">
      <div class="result-row"><span>SRIDEVI BAZAR</span><br><span>248-47-890 ${banner}</span><br>
        <span class="result-time">(11:35 AM - 12:35 PM)</span></div>
    </div>`;
  const home = parseHome(html);
  assert.deepEqual(home.liveUpdates.map((l) => l.raw), ['248-4', 'Loading...']);
  assert.equal(home.markets[0].result.raw, '248-47-890');
  assert.equal(home.markets[0].result.status, 'closed');
});
