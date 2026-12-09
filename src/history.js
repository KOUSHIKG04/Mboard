// Recent results per market, for hosts without a disk (serverless + Redis).
//
// The full server keeps every market's chart on disk and uses it to tell a
// result declared today from one the source is still showing from an earlier
// day ("carried"). Here we keep only the last few results per market, built
// from what we see on the home page and corrected from the market's chart
// whenever one is downloaded.
import { isCarried, lastDayBefore, clockMinutes, marketMinutes, isOpenOnly } from './store.js';

export const KEEP = 8; // results kept per market

/** History entries ([{ date, raw }], oldest first) in the shape the chart helpers expect. */
export const asChart = (list) => ({ days: (list ?? []).map((h) => ({ date: h.date, holiday: false, result: { raw: h.raw } })) });

const prevDate = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);

function put(list, date, raw) {
  return (list ?? [])
    .filter((h) => h.date !== date)
    .concat({ date, raw })
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-KEEP);
}

/** carried / previous for one market's current result. */
export function classify(list, day, raw) {
  if (!list?.length) return { known: false, carried: false, previous: null };
  const chart = asChart(list);
  const prev = lastDayBefore(chart, day);
  return {
    known: true,
    carried: isCarried(chart, day, raw),
    previous: prev ? { date: prev.date, raw: prev.result.raw } : null,
  };
}

/**
 * Fold a home-page sighting into a market's history.
 * Returns { list } when it changed, { needsSeed: true } when the history is
 * empty and the clock can't tell whose result it is, or {} for no change.
 */
export function observe(list, { day, raw, status, openTime, now = new Date() }) {
  if (!raw || status === 'pending') return {};
  const open = clockMinutes(openTime);
  const beforeOpen = open != null && marketMinutes(now) < open;

  if (!list?.length) {
    // Nothing known yet. Before today's open it can only be an earlier result;
    // after it, it could be today's or one left over from an idle spell.
    return beforeOpen ? { list: put(null, prevDate(day), raw) } : { needsSeed: true };
  }
  // a night market's close, declared after midnight, completes yesterday's open-only entry
  const prior = list.filter((h) => h.date < day).at(-1);
  if (prior && isOpenOnly(prior.raw) && raw.length > prior.raw.length && raw.startsWith(prior.raw)) {
    return { list: put(list, prior.date, raw) };
  }
  if (isCarried(asChart(list), day, raw)) return {};
  const today = list.find((h) => h.date === day)?.raw;
  // same result, or an older open-only copy ("150-6") of today's full one ("150-67-377")
  if (today && today.startsWith(raw)) return {};

  // A result we haven't stored. Normally today's (the source often publishes
  // before the listed time). But if we missed yesterday entirely and today's
  // open hasn't come yet, it's yesterday's result that we never saw.
  const last = list.at(-1).date;
  const missedYesterday = last < prevDate(day);
  const date = beforeOpen && missedYesterday ? prevDate(day) : day;
  return { list: put(list, date, raw) };
}

/** History from a downloaded chart, merged with what we have (the chart wins for its dates). */
export function fromChart(list, chart) {
  const chartDays = chart.days.filter((d) => d.date && !d.holiday && d.result?.raw).slice(-KEEP);
  let out = (list ?? []).filter((h) => !chartDays.some((d) => d.date === h.date));
  for (const d of chartDays) out = put(out, d.date, d.result.raw);
  return out;
}
