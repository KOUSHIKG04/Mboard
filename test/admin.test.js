import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SETTINGS, applyUpdate, presentMarkets, SettingsStore } from '../src/settings.js';
import { AdminAuth } from '../src/auth.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'matka-admin-'));

test('applyUpdate validates and merges', () => {
  const s = applyUpdate(DEFAULT_SETTINGS, {
    site: { title: '  My Board ' },
    announcement: { enabled: true, text: 'Closed for Diwali', tone: 'warning' },
    pollSeconds: 120,
  });
  assert.equal(s.site.title, 'My Board');
  assert.equal(s.site.footer, DEFAULT_SETTINGS.site.footer); // untouched
  assert.equal(s.announcement.tone, 'warning');
  assert.equal(s.pollSeconds, 120);

  assert.throws(() => applyUpdate(DEFAULT_SETTINGS, { pollSeconds: 5 }), /30–3600/);
  assert.throws(() => applyUpdate(DEFAULT_SETTINGS, { site: { title: '' } }), /empty/);
  assert.throws(() => applyUpdate(DEFAULT_SETTINGS, { site: { title: 'x'.repeat(61) } }), /60/);
  assert.throws(() => applyUpdate(DEFAULT_SETTINGS, { announcement: { tone: 'red' } }), /Tone/);
  assert.throws(() => applyUpdate(DEFAULT_SETTINGS, { announcement: { enabled: true } }), /empty/);
  assert.throws(() => applyUpdate(DEFAULT_SETTINGS, { markets: { hidden: ['../etc'] } }), /slugs/);
});

test('settings have no way to change result values', () => {
  const s = applyUpdate(DEFAULT_SETTINGS, { results: { kalyan: '111-11-111' }, markets: { results: 1 } });
  assert.equal(s.results, undefined);
  assert.equal(s.markets.results, undefined);
});

test('presentMarkets hides, overrides featured, reorders, keeps results', () => {
  const markets = ['a', 'b', 'c', 'd'].map((slug) => ({ slug, featured: slug === 'a', result: { raw: `${slug}-raw` } }));
  const settings = applyUpdate(DEFAULT_SETTINGS, {
    markets: { hidden: ['b'], featured: { a: false, c: true }, order: ['d', 'c'] },
  });
  const out = presentMarkets(markets, settings);
  assert.deepEqual(out.map((m) => m.slug), ['d', 'c', 'a']);
  assert.deepEqual(out.map((m) => m.position), [0, 1, 2]);
  assert.equal(out.find((m) => m.slug === 'a').featured, false);
  assert.equal(out.find((m) => m.slug === 'c').featured, true);
  assert.equal(out.find((m) => m.slug === 'd').result.raw, 'd-raw');
  assert.equal(presentMarkets(markets, settings, { includeHidden: true }).length, 4);
});

test('SettingsStore persists and re-validates on load', async () => {
  const dir = tmp();
  const a = new SettingsStore(dir);
  await a.load();
  await a.update({ site: { title: 'Saved' } });
  const b = new SettingsStore(dir);
  await b.load();
  assert.equal(b.value.site.title, 'Saved');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ pollSeconds: 1 }));
  const c = new SettingsStore(dir);
  await c.load(); // invalid file is ignored, defaults kept
  assert.equal(c.value.pollSeconds, 60);
  fs.rmSync(dir, { recursive: true });
});

test('AdminAuth: first run, login, lockout, password change', async () => {
  const dir = tmp();
  delete process.env.ADMIN_PASSWORD;
  const auth = new AdminAuth(dir);
  const pw = await auth.init();
  assert.ok(pw && pw.length >= 12);
  assert.equal(fs.readFileSync(auth.initialFile, 'utf8').trim(), pw);
  assert.ok(!fs.readFileSync(auth.file, 'utf8').includes(pw)); // only the hash is stored

  const ok = auth.login('1.1.1.1', pw);
  assert.ok(ok.ok && auth.check(ok.token));
  assert.ok(!auth.check('nope'));

  for (let i = 0; i < 5; i++) assert.equal(auth.login('2.2.2.2', 'wrong').ok, false);
  const locked = auth.login('2.2.2.2', pw); // right password, but locked out
  assert.equal(locked.status, 429);

  await assert.rejects(auth.changePassword('wrong', 'a-new-password'), /Current password/);
  await assert.rejects(auth.changePassword(pw, 'short'), /10 characters/);
  await auth.changePassword(pw, 'a-new-password');
  assert.ok(!auth.check(ok.token)); // sessions cleared
  assert.ok(!fs.existsSync(auth.initialFile));
  assert.ok(auth.login('1.1.1.1', 'a-new-password').ok);

  // a second init keeps the existing password
  assert.equal(await new AdminAuth(dir).init(), null);
  fs.rmSync(dir, { recursive: true });
});
