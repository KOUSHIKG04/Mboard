// Descriptive statistics over a market's stored history.

function pannaType(p) {
  if (!/^\d{3}$/.test(p ?? '')) return null;
  const n = new Set(p).size;
  return n === 3 ? 'single' : n === 2 ? 'double' : 'triple';
}

/**
 * @param chart  stored panel chart ({ days: [...] })
 * @param windowDays  only count the last N calendar days (null = all)
 */
export function computeStats(chart, windowDays = 365) {
  const all = chart.days.filter((d) => d.result && !d.holiday && d.date);
  const lastDate = all.at(-1)?.date;
  const cutoff =
    windowDays && lastDate
      ? new Date(Date.parse(lastDate) - windowDays * 86400000).toISOString().slice(0, 10)
      : null;
  const days = cutoff ? all.filter((d) => d.date > cutoff) : all;

  const openAnk = Array(10).fill(0);
  const closeAnk = Array(10).fill(0);
  const jodi = Array.from({ length: 10 }, () => Array(10).fill(0));
  const pannaTypes = { single: 0, double: 0, triple: 0 };
  const lastSeenAnk = Array(10).fill(null); // date an ank last appeared (open or close)
  let declared = 0;
  let special = 0;
  let invalid = 0;

  for (const d of days) {
    const r = d.result;
    if (r.openAnk != null) {
      openAnk[r.openAnk]++;
      lastSeenAnk[r.openAnk] = d.date;
    }
    if (r.closeAnk != null) {
      closeAnk[r.closeAnk]++;
      lastSeenAnk[r.closeAnk] = d.date;
    }
    if (r.jodi?.length === 2) {
      declared++;
      jodi[r.jodi[0]][r.jodi[1]]++;
      if (d.special) special++;
    }
    for (const p of [r.openPanna, r.closePanna]) {
      const t = pannaType(p);
      if (t) pannaTypes[t]++;
    }
    if (r.valid === false) invalid++;
  }

  const holidays = chart.days.filter((d) => d.holiday && (!cutoff || d.date > cutoff)).length;

  return {
    slug: chart.slug,
    market: chart.market,
    from: days[0]?.date ?? null,
    to: lastDate ?? null,
    windowDays,
    draws: days.length,
    declared,
    holidays,
    special,
    invalid,
    openAnk,
    closeAnk,
    jodi,
    pannaTypes,
    lastSeenAnk,
    historyFrom: all[0]?.date ?? null,
    totalDraws: all.length,
  };
}
