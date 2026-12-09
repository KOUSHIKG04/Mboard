// Matka Board admin panel. Controls presentation only: result numbers are
// read-only here and always come from the source site.

const $root = document.getElementById('admin');
const $top = document.getElementById('top-actions');
const S = { data: null, tab: localStorage.getItem('mb.adminTab') || 'markets', busy: new Set(), dirty: false, showAll: localStorage.getItem('mb.adminShowAll') === '1' };

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 0) return `in ${fmtSecs(-s)}`;
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
const fmtSecs = (s) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
function fmt12(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m) return '--';
  const h = +m[1];
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
}
const when = (iso) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/admin/api/login') {
    showLogin('Your session ended. Sign in again.');
    throw new Error('not signed in');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(msg, bad = false) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span style="color:${bad ? 'var(--red)' : 'var(--live)'}">${bad ? '✕' : '✓'}</span><span>${esc(msg)}</span>`;
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), 4000);
}

// ---------- login ----------

function showLogin(message = '') {
  // stop every background timer and forget the signed-in state, so nothing
  // tries to draw the dashboard onto the sign-in screen
  clearInterval(S.timer);
  clearInterval(S.clock);
  S.timer = S.clock = null;
  S.data = null;
  $top.innerHTML = '';
  $root.innerHTML = `
    <form class="login" id="login">
      <h1>Admin sign in</h1>
      <p>Manage what the public board shows. Result numbers can't be edited; they always come from the source.</p>
      <div class="field"><label for="pw">Password</label><input id="pw" type="password" autocomplete="current-password" required autofocus></div>
      <div class="err" id="login-err">${esc(message)}</div>
      <button class="btn primary" style="width:100%;justify-content:center">Sign in</button>
      <p style="margin:16px 0 0;font-size:12px">First run? The password is in <code>data/ADMIN_INITIAL_PASSWORD.txt</code>.
        Forgot it? Run <code>node bin/admin-password.js</code>.</p>
    </form>`;
  document.getElementById('login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try {
      await api('/admin/api/login', { method: 'POST', body: { password: document.getElementById('pw').value } });
      await start();
    } catch (err) {
      document.getElementById('login-err').textContent = err.message;
      btn.disabled = false;
    }
  });
}

// ---------- shell ----------

const TABS = [
  ['markets', 'Markets'],
  ['content', 'Site content'],
  ['settings', 'Updates'],
  ['activity', 'Activity'],
  ['security', 'Security'],
];

function renderShell() {
  $top.innerHTML = `
    <a class="btn ghost small" href="/" target="_blank" rel="noopener">View site ↗</a>
    <button class="btn small" id="logout">Sign out</button>`;
  $root.innerHTML = `
    <div id="banner"></div>
    <div class="status-grid"><div id="status" style="display:contents"></div>
      <div class="stat" style="display:flex;align-items:center;justify-content:center"><button class="btn primary" id="refresh">Check source now</button></div></div>
    <nav class="tabs" id="tabs">${TABS.map(([k, l]) => `<button data-tab="${k}">${l}</button>`).join('')}</nav>
    <div id="tab"></div>`;
  renderTabs();
}

function renderTabs() {
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === S.tab);
}

function renderBanner() {
  const d = S.data;
  document.getElementById('banner').innerHTML = d.initialPasswordPending
    ? `<div class="notice warning">You're using the generated first-run password. <a href="#" data-goto="security" style="text-decoration:underline">Change it now</a>.</div>`
    : '';
}

function renderStatus() {
  const p = S.data.poll;
  const nextIn = p.nextAt ? Math.max(0, Math.round((Date.parse(p.nextAt) - Date.now()) / 1000)) : null;
  document.getElementById('status').innerHTML = `
    <div class="stat"><span>Source</span><b class="${p.lastError ? 'bad' : 'ok'}">${p.lastError ? 'Error' : 'OK'}</b>
      <small>${p.lastError ? esc(p.lastError.message) : `last check ${ago(p.lastSuccessAt)}`}</small></div>
    <div class="stat"><span>Next check</span><b>${p.running ? 'Running…' : nextIn != null ? fmtSecs(nextIn) : '—'}</b>
      <small>every ${S.data.settings.pollSeconds}s · ${p.count} checks since start</small></div>
    <div class="stat"><span>Market day</span><b>${esc(p.day ?? '—')}</b><small>India time, rolls over at 3 AM</small></div>
    <div class="stat"><span>Viewers now</span><b>${p.viewers}</b><small>open live connections</small></div>`;
}

function renderTab(force = false) {
  const el = document.getElementById('tab');
  if (!el) return;
  // don't clobber a form the admin is typing into
  // (form tabs only redraw when opened or saved, never on the background refresh)
  if (!force && (S.tab === 'content' || S.tab === 'settings' || S.tab === 'security')) return;
  ({ markets: renderMarkets, content: renderContent, settings: renderSettings, activity: renderActivity, security: renderSecurity })[S.tab](el);
}

// ---------- markets ----------

const minsOf = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
function istNow() {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  return Number(p.find((x) => x.type === 'hour').value) * 60 + Number(p.find((x) => x.type === 'minute').value);
}

/** Same rule as the public board: today's result, with the open declared or just updated at the source. */
function isLive(m) {
  const o = minsOf(m.openTime);
  const carried = m.hasChart ? m.carried : o != null && istNow() < o && m.status !== 'pending';
  if (carried || m.status === 'pending') return false;
  return m.status === 'open' || Boolean(m.sourceLive);
}

function renderMarkets(el) {
  const all = S.data.markets;
  const hiddenCount = all.filter((m) => m.hidden).length;
  const liveCount = all.filter(isLive).length;
  const ms = S.showAll ? all : all.filter(isLive);
  el.innerHTML = `
    <div class="section">
      <div class="panel-tools">
        <span class="live-title"><i></i>${S.showAll ? 'All markets' : 'Live markets'} <b class="live-count">${S.showAll ? all.length : liveCount}</b></span>
        <span class="muted">${
          S.showAll ? `${liveCount} live · ${hiddenCount} hidden · reorder with the arrows.` : 'Only markets live right now. Turn on “Show all markets” to manage the rest.'
        } Changes go live immediately.</span>
        <span class="tools-right">
          <label class="switch-row"><span class="switch"><input type="checkbox" id="show-all" ${S.showAll ? 'checked' : ''}><span></span></span>Show all markets</label>
          ${S.showAll ? `<button class="btn small" id="reset-order" ${S.data.settings.markets.order.length ? '' : 'disabled'}>Reset to source order</button>` : ''}
        </span>
      </div>
      ${ms.length ? '' : '<div class="notice info">No market is live right now.</div>'}
      <div class="table-wrap" ${ms.length ? '' : 'hidden'}><table class="admin">
        <thead><tr>${S.showAll ? '<th style="width:44px">Order</th>' : ''}<th>Market</th><th class="hide-sm">Today (from source)</th><th>Visible</th><th>Featured</th><th class="hide-sm">History</th></tr></thead>
        <tbody>${ms
          .map(
            (m, i) => `<tr class="${m.hidden ? 'is-hidden' : ''}">
          ${S.showAll ? `<td><span class="order-btns">
            <button data-move="${m.slug}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move up">▲</button>
            <button data-move="${m.slug}" data-dir="1" ${i === ms.length - 1 ? 'disabled' : ''} aria-label="Move down">▼</button></span></td>` : ''}
          <td><b>${esc(m.name)}</b>${isLive(m) ? ' <span class="live-tag"><i></i>LIVE</span>' : ''}<div class="muted">${fmt12(m.openTime)} – ${fmt12(m.closeTime)}</div></td>
          <td class="hide-sm"><span class="mono">${esc(m.result || '—')}</span>
            <div class="muted">${m.carried ? 'previous day, not opened yet' : esc(m.status)}</div></td>
          <td><label class="switch"><input type="checkbox" data-visible="${m.slug}" ${m.hidden ? '' : 'checked'}><span></span></label></td>
          <td><select data-featured="${m.slug}">
            <option value="" ${m.featuredOverride == null ? 'selected' : ''}>Source (${m.sourceFeatured ? 'on' : 'off'})</option>
            <option value="on" ${m.featuredOverride === true ? 'selected' : ''}>On</option>
            <option value="off" ${m.featuredOverride === false ? 'selected' : ''}>Off</option></select></td>
          <td class="hide-sm"><span class="mono">${m.chartDays.toLocaleString('en-IN')}</span> days
            <div class="muted">${m.chartAgeHours == null ? 'not downloaded' : `synced ${m.chartAgeHours < 1 ? '<1' : Math.round(m.chartAgeHours)}h ago`}</div>
            <button class="btn small" data-resync="${m.slug}" ${m.chartRefreshing || S.busy.has(m.slug) ? 'disabled' : ''}>${
              m.chartRefreshing || S.busy.has(m.slug) ? 'Syncing…' : 'Re-sync'
            }</button></td>
        </tr>`,
          )
          .join('')}</tbody>
      </table></div>
    </div>`;
}

async function saveSettings(patch, okMsg) {
  try {
    S.data = await api('/admin/api/settings', { method: 'PUT', body: patch });
    if (okMsg) toast(okMsg);
    S.dirty = false;
    renderAll(true);
  } catch (err) {
    // keep the form as typed so the mistake can be corrected, not retyped
    if (err.message !== 'not signed in') toast(`Not saved: ${err.message}`, true);
  }
}

// ---------- content ----------

function renderContent(el) {
  const { site, announcement } = S.data.settings;
  el.innerHTML = `
    <div class="two-col section">
      <form id="content-form">
        <h2>Page text</h2>
        <p class="hint">Shown on the public board. Plain text only.</p>
        <div class="field"><label for="title">Site title</label><input id="title" type="text" maxlength="60" value="${esc(site.title)}" required></div>
        <div class="field"><label for="tagline">Headline</label><input id="tagline" type="text" maxlength="160" value="${esc(site.tagline)}"></div>
        <div class="field"><label for="footer">Footer</label><textarea id="footer" maxlength="600">${esc(site.footer)}</textarea></div>
        <h2 style="margin-top:22px">Contact Us page</h2>
        <p class="hint">Shown on the Contact Us page and in the Privacy Policy. Leave a field empty to hide it.</p>
        <div class="field"><label for="c-email">Email</label><input id="c-email" type="email" maxlength="120" value="${esc(site.contactEmail)}" placeholder="support@matkaboard.com"></div>
        <div class="field"><label for="c-phone">Phone / WhatsApp</label><input id="c-phone" type="tel" maxlength="30" value="${esc(site.contactPhone)}" placeholder="+91 98765 43210"></div>
        <div class="field"><label for="c-note">Message on the page</label><textarea id="c-note" maxlength="600">${esc(site.contactNote)}</textarea></div>
        <h2 style="margin-top:22px">Announcement banner</h2>
        <p class="hint">A message shown above the results, e.g. a holiday notice.</p>
        <div class="field" style="flex-direction:row;align-items:center;gap:10px">
          <label class="switch"><input type="checkbox" id="ann-on" ${announcement.enabled ? 'checked' : ''}><span></span></label>
          <label for="ann-on" style="color:var(--text)">Show banner</label>
        </div>
        <div class="field"><label for="ann-tone">Style</label><select id="ann-tone">
          ${['info', 'warning', 'success'].map((t) => `<option ${announcement.tone === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
        <div class="field"><label for="ann-text">Message</label><textarea id="ann-text" maxlength="300">${esc(announcement.text)}</textarea>
          <small><span id="ann-count">${announcement.text.length}</span>/300</small></div>
        <div style="display:flex;gap:10px"><button class="btn primary">Save and publish</button>
          <button class="btn ghost" type="button" id="content-reset">Discard changes</button></div>
      </form>
      <div>
        <h2 style="font-size:16px;margin:0 0 10px">Preview</h2>
        <div class="preview" id="preview"></div>
      </div>
    </div>`;
  updatePreview();
}

function contentValues() {
  return {
    site: {
      title: document.getElementById('title').value,
      tagline: document.getElementById('tagline').value,
      footer: document.getElementById('footer').value,
      contactEmail: document.getElementById('c-email').value,
      contactPhone: document.getElementById('c-phone').value,
      contactNote: document.getElementById('c-note').value,
    },
    announcement: {
      enabled: document.getElementById('ann-on').checked,
      tone: document.getElementById('ann-tone').value,
      text: document.getElementById('ann-text').value,
    },
  };
}

function updatePreview() {
  const el = document.getElementById('preview');
  if (!el) return;
  const v = contentValues();
  document.getElementById('ann-count').textContent = v.announcement.text.length;
  el.innerHTML = `
    ${v.announcement.enabled && v.announcement.text ? `<div class="notice ${esc(v.announcement.tone)}">${esc(v.announcement.text)}</div>` : ''}
    <div class="brand" style="margin-bottom:12px"><img src="/favicon.svg" alt="" width="22" height="22"><span>${esc(v.site.title)}</span></div>
    <h1>${esc(v.site.tagline)}</h1>
    <div class="sub">Tuesday, 8 December 2026 · updated 5s ago</div>
    <footer>${esc(v.site.footer)}</footer>`;
}

// ---------- update settings ----------

function renderSettings(el) {
  el.innerHTML = `
    <form class="section" id="settings-form" style="max-width:520px">
      <h2>Source checks</h2>
      <p class="hint">How often the server reads the source site for new results. Shorter is fresher but sends more requests; the source only refreshes every few seconds anyway.</p>
      <div class="field"><label for="poll">Check every (seconds)</label>
        <input id="poll" type="number" min="30" max="3600" step="1" value="${S.data.settings.pollSeconds}">
        <small>30–3600. Default 60.</small></div>
      <button class="btn primary">Save</button>
      <h2 style="margin-top:28px">Market histories</h2>
      <p class="hint">New results are added to each market's history on every check. Missing histories are downloaded automatically after the server starts,
        and histories older than 20 hours are re-downloaded every night at 3:30 AM India time.</p>
      ${(() => {
        const mt = S.data.maintenance ?? {};
        const sum = mt.lastSummary;
        return `<p class="hint">${mt.running ? '<b>Syncing histories now…</b> · ' : ''}Last run: ${
          mt.lastRunAt ? `${when(mt.lastRunAt)} (${esc(sum?.reason)}: ${sum?.synced ?? 0} synced${sum?.failed?.length ? `, ${sum.failed.length} failed` : ''})` : 'not yet'
        } · Next nightly run: ${mt.nextRunAt ? when(mt.nextRunAt) : '—'}</p>`;
      })()}
      <p class="hint">Re-sync one market from the Markets tab, or everything from the command line: <code>node bin/matka.js sync --max-age 0</code></p>
    </form>`;
}

// ---------- activity ----------

function renderActivity(el) {
  const { changes, audit } = S.data;
  const label = {
    login: 'Signed in', logout: 'Signed out', 'login-failed': 'Failed sign-in', settings: 'Changed settings',
    'refresh-results': 'Checked source now', 'refresh-chart': 'Re-synced history', 'password-changed': 'Changed password',
    'password-change-failed': 'Failed password change',
  };
  el.innerHTML = `
    <div class="two-col section">
      <div class="box">
        <h3>Result changes</h3><p class="hint">Newest first, as read from the source.</p>
        <ul class="log">${
          changes.length
            ? changes.map((c) => `<li><time>${when(c.at)}</time><span><b>${esc(c.name)}</b> <span class="mono">${esc(c.from || '—')} → ${esc(c.to || '—')}</span></span></li>`).join('')
            : '<li><span></span><span class="muted">No changes recorded yet.</span></li>'
        }</ul>
      </div>
      <div class="box">
        <h3>Admin log</h3><p class="hint">Every sign-in and change made here.</p>
        <ul class="log">${
          audit.length
            ? audit
                .map(
                  (a) => `<li><time>${when(a.at)}</time><span>${esc(label[a.action] ?? a.action)}${a.slug ? ` · ${esc(a.slug)}` : ''}${
                    a.changed ? ` · ${esc(a.changed.join(', '))}` : ''
                  } <span class="muted">${esc(a.ip)}</span></span></li>`,
                )
                .join('')
            : '<li><span></span><span class="muted">Nothing yet.</span></li>'
        }</ul>
      </div>
    </div>`;
}

// ---------- security ----------

function renderSecurity(el) {
  el.innerHTML = `
    <form class="section" id="pw-form" style="max-width:420px">
      <h2>Change password</h2>
      <p class="hint">At least 10 characters. You'll be signed out everywhere and asked to sign in again.</p>
      <div class="field"><label for="pw-cur">Current password</label><input id="pw-cur" type="password" autocomplete="current-password" required></div>
      <div class="field"><label for="pw-new">New password</label><input id="pw-new" type="password" autocomplete="new-password" minlength="10" required></div>
      <div class="field"><label for="pw-new2">Repeat new password</label><input id="pw-new2" type="password" autocomplete="new-password" minlength="10" required></div>
      <div class="err" id="pw-err"></div>
      <button class="btn primary">Change password</button>
    </form>`;
}

// ---------- events ----------

document.addEventListener('click', async (e) => {
  const t = e.target;
  const tab = t.closest('[data-tab]') ?? t.closest('[data-goto]');
  if (tab) {
    e.preventDefault();
    S.tab = tab.dataset.tab ?? tab.dataset.goto;
    S.dirty = false;
    localStorage.setItem('mb.adminTab', S.tab);
    renderTabs();
    renderTab(true);
    return;
  }
  if (t.id === 'logout') {
    await api('/admin/api/logout', { method: 'POST', body: {} }).catch(() => {});
    showLogin('Signed out.');
    return;
  }
  if (t.id === 'refresh') {
    t.disabled = true;
    t.textContent = 'Checking…';
    try {
      S.data = await api('/admin/api/refresh', { method: 'POST', body: {} });
      toast(S.data.poll.lastError ? `Source error: ${S.data.poll.lastError.message}` : 'Results checked', Boolean(S.data.poll.lastError));
    } catch (err) {
      toast(err.message, true);
    }
    t.disabled = false;
    t.textContent = 'Check source now';
    renderAll();
    return;
  }
  const mv = t.closest('[data-move]');
  if (mv) {
    const order = S.data.markets.map((m) => m.slug);
    const i = order.indexOf(mv.dataset.move);
    const j = i + Number(mv.dataset.dir);
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    await saveSettings({ markets: { order } });
    return;
  }
  if (t.id === 'reset-order') {
    await saveSettings({ markets: { order: [] } }, 'Order reset to the source');
    return;
  }
  const rs = t.closest('[data-resync]');
  if (rs) {
    const slug = rs.dataset.resync;
    S.busy.add(slug);
    renderTab(true);
    try {
      const r = await api(`/admin/api/charts/${slug}/refresh`, { method: 'POST', body: {} });
      toast(`${slug}: ${r.days.toLocaleString('en-IN')} days synced`);
    } catch (err) {
      toast(err.message, true);
    }
    S.busy.delete(slug);
    await reload();
    return;
  }
  if (t.id === 'content-reset') {
    S.dirty = false;
    renderTab(true);
  }
});

document.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.id === 'show-all') {
    S.showAll = t.checked;
    localStorage.setItem('mb.adminShowAll', t.checked ? '1' : '0');
    renderTab(true);
  } else if (t.dataset.visible) {
    const hidden = new Set(S.data.settings.markets.hidden);
    t.checked ? hidden.delete(t.dataset.visible) : hidden.add(t.dataset.visible);
    await saveSettings({ markets: { hidden: [...hidden] } }, t.checked ? 'Market shown' : 'Market hidden');
  } else if (t.dataset.featured) {
    const featured = { ...S.data.settings.markets.featured };
    if (t.value === '') delete featured[t.dataset.featured];
    else featured[t.dataset.featured] = t.value === 'on';
    await saveSettings({ markets: { featured } }, 'Featured setting saved');
  }
});

document.addEventListener('input', (e) => {
  if (e.target.closest('#content-form, #settings-form, #pw-form')) S.dirty = true;
  if (e.target.closest('#content-form')) updatePreview();
});

document.addEventListener('submit', async (e) => {
  const f = e.target;
  if (f.id === 'content-form') {
    e.preventDefault();
    await saveSettings(contentValues(), 'Site content published');
  } else if (f.id === 'settings-form') {
    e.preventDefault();
    await saveSettings({ pollSeconds: Number(document.getElementById('poll').value) }, 'Check interval saved');
  } else if (f.id === 'pw-form') {
    e.preventDefault();
    const err = document.getElementById('pw-err');
    const cur = document.getElementById('pw-cur').value;
    const a = document.getElementById('pw-new').value;
    const b = document.getElementById('pw-new2').value;
    if (a !== b) return void (err.textContent = "New passwords don't match");
    try {
      await api('/admin/api/password', { method: 'POST', body: { current: cur, next: a } });
      S.dirty = false;
      showLogin('Password changed. Sign in with your new password.');
    } catch (x) {
      err.textContent = x.message;
    }
  }
});

// ---------- lifecycle ----------

function renderAll(force = false) {
  if (!document.getElementById('status')) renderShell();
  renderBanner();
  renderStatus();
  renderTab(force);
}

async function reload() {
  try {
    const data = await api('/admin/api/state');
    if (!S.timer) return; // signed out while this request was in flight
    S.data = data;
    renderAll();
  } catch {
    /* handled in api() */
  }
}

async function start() {
  S.data = await api('/admin/api/state');
  renderShell();
  renderAll(true);
  clearInterval(S.timer);
  S.timer = setInterval(reload, 10000);
  clearInterval(S.clock);
  S.clock = setInterval(() => S.data && document.getElementById('status') && renderStatus(), 1000);
}

(async () => {
  let me;
  try {
    me = await api('/admin/api/me');
  } catch (err) {
    // serverless hosting (Vercel): no storage, so no admin panel
    $top.innerHTML = '';
    $root.innerHTML = `
      <div class="login">
        <h1>Admin panel unavailable</h1>
        <p>${esc(err.message)}</p>
        <p style="margin:0"><a class="btn primary" href="/" style="width:100%;justify-content:center">Back to the board</a></p>
      </div>`;
    return;
  }
  if (me.authenticated) await start();
  else showLogin();
})();
