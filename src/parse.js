import * as cheerio from 'cheerio';

export const BASE_URL = 'https://sattamatkajodi.com';

/** Sum of a panna's digits mod 10 (the "ank"). */
export function ankOf(panna) {
  if (!/^\d{3}$/.test(panna)) return null;
  return [...panna].reduce((s, d) => s + Number(d), 0) % 10;
}

/**
 * The visible text of a result cell. The source sometimes injects scripts and
 * temporary promo banners (e.g. "!!सबसे तेज़ सबसे आगे!!" with data-speed-until)
 * into these cells; drop them, then keep only the result itself.
 */
export function resultText($, el) {
  const node = $(el).clone();
  node.find('script, style, noscript, [data-speed-until]').remove();
  const text = node.text().replace(/\s+/g, '');
  // "368-78-288", "150-6", "150-67" (mid-update)
  const m = /\d{3}(?:-\d{1,2}(?:-\d{3})?)?/.exec(text);
  if (m) return m[0];
  // no number yet: keep a short status word such as "Loading..." or "***-**-***"
  const word = /^[A-Za-z*.\-]+/.exec(text);
  return word ? word[0].slice(0, 20) : '';
}

/**
 * Parse a result string like "368-78-288" (full), "150-6" (open only),
 * or "" / "***-**-***" (not declared yet).
 */
export function parseResult(raw) {
  const text = (raw ?? '').replace(/\s+/g, '').trim();
  const out = {
    raw: text,
    status: 'pending',
    openPanna: null,
    openAnk: null,
    closeAnk: null,
    closePanna: null,
    jodi: null,
    valid: null,
  };
  if (!text || !/\d/.test(text)) return out;

  const parts = text.split('-');
  const p = (s) => (s && /^\d+$/.test(s) ? s : null);

  if (parts.length >= 3) {
    out.openPanna = p(parts[0]);
    out.jodi = p(parts[1]);
    out.closePanna = p(parts[2]);
    if (out.jodi?.length === 2) {
      out.openAnk = Number(out.jodi[0]);
      out.closeAnk = Number(out.jodi[1]);
      out.status = out.closePanna ? 'closed' : 'open';
    } else if (out.jodi?.length === 1) {
      out.openAnk = Number(out.jodi);
      out.jodi = null;
      out.status = 'open';
    }
  } else if (parts.length === 2) {
    out.openPanna = p(parts[0]);
    const a = p(parts[1]);
    if (a?.length === 1) {
      out.openAnk = Number(a);
      out.status = 'open';
    } else if (a?.length === 2) {
      out.jodi = a;
      out.openAnk = Number(a[0]);
      out.closeAnk = Number(a[1]);
      out.status = 'closed';
    }
  }

  // Cross-check the anks against the pannas.
  const checks = [];
  if (out.openPanna && out.openAnk != null) checks.push(ankOf(out.openPanna) === out.openAnk);
  if (out.closePanna && out.closeAnk != null) checks.push(ankOf(out.closePanna) === out.closeAnk);
  out.valid = checks.length ? checks.every(Boolean) : null;
  return out;
}

/** "RAJA-RANI MORNING" -> "raja-rani-morning" */
export function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** "09:40 AM" -> "09:40" (24h) */
export function to24h(t) {
  const m = /(\d{1,2}):(\d{2})\s*([AP]M)/i.exec(t ?? '');
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[3].toUpperCase() === 'PM') h += 12;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

const abs = (href) => (href ? new URL(href, BASE_URL).toString() : null);

/** Parse the home page into the market result list (plus the "lucky" block). */
export function parseHome(html) {
  const $ = cheerio.load(html);
  const markets = [];

  // Regular markets are `.result-row`; highlighted ones are `.result-gold`.
  $('.result-list').find('.result-row, .result-gold').each((_, el) => {
    const row = $(el);
    const spans = row.children('span').not('.result-time');
    const name = $(spans[0]).text().trim();
    if (!name) return;
    const result = resultText($, spans[1]);
    const timeText = row.find('.result-time').text().trim();
    const [openTime, closeTime] = timeText.replace(/[()]/g, '').split(/\s+-\s+/);

    markets.push({
      name,
      slug: slugify(name),
      featured: row.hasClass('result-gold'),
      result: parseResult(result),
      openTime: to24h(openTime),
      closeTime: to24h(closeTime),
      jodiChartUrl: abs(row.find('.jodi-side a').attr('href')),
      panelChartUrl: abs(row.find('.panel-side a').attr('href')),
    });
  });

  // de-duplicate (selector union could double-match)
  const seen = new Set();
  const unique = markets.filter((m) => (seen.has(m.slug) ? false : seen.add(m.slug)));

  return {
    markets: unique,
    liveUpdates: parseLiveUpdates($),
    lucky: parseLucky($),
  };
}

/** The source's "LIVE UPDATE" box: the markets it is currently featuring as live. */
function parseLiveUpdates($) {
  return $('#live-update-grid .live-card, .live-grid .live-card')
    .map((_, el) => {
      const name = $(el).find('.live-name').text().trim();
      return name ? { name, slug: slugify(name), raw: resultText($, $(el).find('.live-number')) } : null;
    })
    .get()
    .filter((x, i, a) => x && a.findIndex((y) => y.slug === x.slug) === i);
}

function parseLucky($) {
  const box = $('.lucky-wrap').first();
  if (!box.length) return null;
  const text = box.text().replace(/\s+/g, ' ').trim();
  return { text };
}

/** "31/12/12" -> Date (UTC) */
function parseDmy(s) {
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(s ?? '');
  if (!m) return null;
  let y = Number(m[3]);
  if (y < 100) y += 2000;
  return new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1])));
}

const isoDate = (d) => d.toISOString().slice(0, 10);
const DAY = 86400000;

/**
 * The site's week labels ("7/1/18 to 12/1/18") contain typos: wrong year,
 * Sunday instead of Monday, duplicated weeks. Pick the first plausible
 * candidate: after the previous week, within ~4 months of it, and on a
 * Monday when the chart starts on Monday. Falls back to previous + 7 days.
 */
function resolveWeekStart(range, prev, mondayStart) {
  const [a, b] = range.split(/\s+to\s+/i);
  let s = parseDmy(a);
  let e = parseDmy(b);
  // A single date ("24/12/22") is the week's last day.
  if (!b) [s, e] = [null, s];

  const isStartDay = (d) => d && (!mondayStart || d.getUTCDay() === 1);
  const span = (x, y) => (y - x) / DAY;
  const selfConsistent = s && e && isStartDay(s) && span(s, e) >= 4 && span(s, e) <= 6;

  if (!prev) {
    if (s) return { start: s, fixed: false };
    return { start: e ? new Date(e.getTime() - 5 * DAY) : null, fixed: true };
  }
  // A self-consistent label going forward is trusted, even after a long gap.
  if (selfConsistent && s > prev) return { start: s, fixed: false };

  const withYear = (d, y) => d && new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate()));
  const near = (d) => d && isStartDay(d) && d > prev && d - prev <= 120 * DAY;
  const candidates = [
    s,
    e && withYear(s, e.getUTCFullYear()),
    withYear(s, prev.getUTCFullYear()),
    withYear(s, prev.getUTCFullYear() + 1),
    e && new Date(e.getTime() - 5 * DAY),
    e && new Date(e.getTime() - 6 * DAY),
    e && new Date(e.getTime() - 4 * DAY),
  ];
  const pick = candidates.find(near);
  if (pick) return { start: pick, fixed: pick !== s };
  const next = new Date(prev.getTime() + 7 * DAY);
  return { start: next, fixed: !(s && s.getTime() === next.getTime()) };
}
const cellText = ($, el) =>
  $(el).text().replace(/\s+/g, '').trim();
const isBlank = (s) => !s || /^\*+$/.test(s);

/**
 * Parse a panel chart: one row per week, first cell is the date range,
 * then (open panna, jodi, close panna) per day.
 * Returns one record per day that has data.
 */
export function parsePanelChart(html) {
  const $ = cheerio.load(html);
  const table = $('table.pchart').first();
  if (!table.length) throw new Error('panel chart table (table.pchart) not found');

  const dayNames = table
    .find('tr.chart-days th')
    .slice(1)
    .map((_, th) => $(th).text().trim().toUpperCase())
    .get();

  const days = [];
  const weekStartsMonday = dayNames[0] === 'MON';
  let prevStart = null;
  table.find('tr').not('.chart-days').each((_, tr) => {
    const cells = $(tr).children('th, td').toArray();
    if (cells.length < 4) return;
    const range = $(cells[0]).text().replace(/\s+/g, ' ').trim();
    const { start, fixed } = resolveWeekStart(range, prevStart, weekStartsMonday);
    if (start) prevStart = start;
    const rest = cells.slice(1);

    for (let i = 0; i * 3 + 2 < rest.length; i++) {
      const openPanna = cellText($, rest[i * 3]);
      const jodiCell = rest[i * 3 + 1];
      const jodiText = cellText($, jodiCell);
      const closePanna = cellText($, rest[i * 3 + 2]);
      if (!openPanna && !jodiText && !closePanna) continue;

      const date = start ? new Date(start.getTime() + i * 86400000) : null;
      const holiday = isBlank(openPanna) && isBlank(jodiText) && isBlank(closePanna);
      const raw = holiday
        ? ''
        : [openPanna, jodiText, closePanna].filter((x) => !isBlank(x)).join('-');

      days.push({
        date: date ? isoDate(date) : null,
        day: dayNames[i] ?? null,
        holiday,
        special: $(jodiCell).hasClass('text-red'),
        ...(fixed && { dateFixed: true, sourceRange: range }),
        ...(holiday ? { result: null } : { result: parseResult(raw) }),
      });
    }
  });
  return { dayNames, days };
}

/**
 * Parse a jodi chart: rows of weekly jodis without dates.
 * Returns an array of weeks, each an array of jodi strings (null = no result).
 */
export function parseJodiChart(html) {
  const $ = cheerio.load(html);
  const table = $('table.chat7').first();
  if (!table.length) throw new Error('jodi chart table (table.chat7) not found');
  const weeks = [];
  table.find('tr').each((_, tr) => {
    const cells = $(tr)
      .children('td')
      .map((__, td) => ({ text: cellText($, td), special: $(td).hasClass('text-red') }))
      .get();
    if (!cells.length || cells.every((c) => !c.text)) return;
    weeks.push(
      cells
        .filter((c) => c.text !== '')
        .map((c) => ({ jodi: isBlank(c.text) ? null : c.text, special: c.special })),
    );
  });
  return { weeks };
}
