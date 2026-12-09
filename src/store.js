import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The "market day" in India time. Night markets close after midnight
 * (e.g. MAIN BAZAR at 12:05 AM), so anything before 03:00 IST still
 * belongs to the previous day.
 */
export function marketDay(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600_000 - 3 * 3600_000);
  return ist.toISOString().slice(0, 10);
}

/** "21:35" -> minutes into the market day (00:00–02:59 count as after midnight). */
export function clockMinutes(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m) return null;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  return mins < 180 ? mins + 1440 : mins;
}

/** Current IST time as minutes into the market day. */
export function marketMinutes(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  return clockMinutes(ist.toISOString().slice(11, 16));
}

export class Store {
  constructor(dir = 'data', { cacheCharts = false } = {}) {
    this.dir = dir;
    this._charts = cacheCharts ? new Map() : null;
  }

  async _writeJson(rel, data) {
    const file = path.join(this.dir, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2));
    await fs.rename(tmp, file);
    return file;
  }

  async _readJson(rel) {
    try {
      return JSON.parse(await fs.readFile(path.join(this.dir, rel), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  saveResults(results, day = marketDay(new Date(results.fetchedAt))) {
    return this._writeJson(path.join('results', `${day}.json`), { day, ...results });
  }

  saveChart(chart) {
    this._charts?.set(chart.slug, chart);
    return this._writeJson(path.join('charts', `${chart.slug}.json`), chart);
  }

  async loadChart(slug) {
    if (this._charts?.has(slug)) return this._charts.get(slug);
    const chart = await this._readJson(path.join('charts', `${slug}.json`));
    if (chart) this._charts?.set(slug, chart);
    return chart;
  }

  async chartAgeHours(slug) {
    try {
      const st = await fs.stat(path.join(this.dir, 'charts', `${slug}.json`));
      return (Date.now() - st.mtimeMs) / 3600_000;
    } catch {
      return Infinity;
    }
  }

  async appendEvent(event) {
    const file = path.join(this.dir, 'history.jsonl');
    await fs.mkdir(this.dir, { recursive: true });
    await fs.appendFile(file, JSON.stringify(event) + '\n');
  }

  /**
   * Upsert today's home-page results into stored panel charts, so history
   * stays current without re-downloading the large chart pages.
   * Returns the slugs that changed.
   */
  async mergeResults(results, day = marketDay(new Date(results.fetchedAt))) {
    const changed = [];
    for (const m of results.markets) {
      if (m.result.status === 'pending') continue;
      // The source often publishes well before a market's listed time, so the
      // clock can't tell today's result from yesterday's. The data can: a
      // result matching a recent stored day is still the previous one.
      const chart = await this.loadChart(m.slug);
      if (!chart) continue;
      const existing = chart.days.find((d) => d.date === day);
      // A night market's close declared after midnight completes the open-only
      // row we stored for it yesterday (only our own merged rows, never the source's).
      const last = lastDayBefore(chart, day);
      if (last?.merged && isOpenOnly(last.result?.raw) && m.result.raw.length > last.result.raw.length && m.result.raw.startsWith(last.result.raw)) {
        last.result = m.result;
        last.special = isSpecial(m.result.jodi);
        await this.saveChart(chart);
        changed.push(m.slug);
        continue;
      }
      if (isCarried(chart, day, m.result.raw)) {
        // Self-heal: an older build could have saved a carried result as today's.
        // Only touch rows this merge wrote, never rows from the source's chart.
        if (existing?.merged && existing.result?.raw === m.result.raw) {
          chart.days.splice(chart.days.indexOf(existing), 1);
          await this.saveChart(chart);
          changed.push(m.slug);
        }
        continue;
      }
      if (existing && existing.result?.raw === m.result.raw) continue;
      const entry = {
        date: day,
        day: new Date(`${day}T00:00:00Z`).toUTCString().slice(0, 3).toUpperCase(),
        holiday: false,
        special: isSpecial(m.result.jodi),
        merged: true,
        result: m.result,
      };
      if (existing) Object.assign(existing, entry);
      else chart.days.push(entry);
      chart.days.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
      chart.mergedAt = results.fetchedAt;
      await this.saveChart(chart);
      changed.push(m.slug);
    }
    return changed;
  }
}

/**
 * True when `raw` is a result already stored for one of the last few days
 * before `day`, i.e. the source is still showing an earlier result. (A few
 * days, not just one, so holidays and gaps don't break the check.)
 */
export function isCarried(chart, day, raw, lookback = 3) {
  if (!raw) return false;
  let seen = 0;
  for (let i = chart.days.length - 1; i >= 0 && seen < lookback; i--) {
    const d = chart.days[i];
    if (!d.date || d.date >= day) continue;
    if (d.holiday || !d.result) continue;
    if (d.result.raw === raw) return true;
    // an open-only snapshot that later completed: "150-6" vs "150-67-377"
    if (raw.length < d.result.raw.length && d.result.raw.startsWith(raw)) return true;
    // the other way round: the last day was stored while only its open was out
    // ("468-8"), and its close came after midnight ("468-83-256")
    if (seen === 0 && isOpenOnly(d.result.raw) && raw.length > d.result.raw.length && raw.startsWith(d.result.raw)) return true;
    seen++;
  }
  return false;
}

/** "150-6": open declared, close still to come. */
export const isOpenOnly = (raw) => /^\d{3}-\d$/.test(raw ?? '');

/** The last stored day strictly before `day`, scanning from the end. */
export function lastDayBefore(chart, day) {
  for (let i = chart.days.length - 1; i >= 0; i--) {
    const d = chart.days[i];
    if (d.date && d.date < day && d.result && !d.holiday) return d;
  }
  return null;
}

/** Red jodis on the site: both digits equal, or differing by 5. */
export function isSpecial(jodi) {
  if (!jodi || jodi.length !== 2) return false;
  const [a, b] = [Number(jodi[0]), Number(jodi[1])];
  return a === b || Math.abs(a - b) === 5;
}
