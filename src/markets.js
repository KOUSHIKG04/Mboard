// The markets this board shows, in this order, with these timings.
// `source` is the market's slug on the source site, or null when the source
// has no such market (it is then listed with its timings but has no results).
// Only these markets are listed, polled for charts, or offered anywhere.

export const SCHEDULE = [
  { name: 'WORLI MORNING', open: '12:15', close: '13:15', source: null },
  { name: 'CB', open: '14:15', close: '15:15', source: null },
  { name: 'MILAN DAY', open: '15:05', close: '17:05', source: 'milan-day' },
  { name: 'KALYAN-BK', open: '15:45', close: '17:45', source: 'kalyan', featured: true },
  { name: 'WORLI NIGHT', open: '20:15', close: '21:15', source: null },
  { name: 'MILAN NIGHT', open: '21:05', close: '23:05', source: 'milan-night' },
  { name: 'WORLI MUMBAI NIGHT', open: '21:45', close: '23:45', source: null },
  { name: 'MAIN BAZAR', open: '22:00', close: '00:10', source: 'main-bazar', featured: true },
  { name: 'SRILAXMI', open: '11:20', close: '12:20', source: null },
  { name: 'SRIDEVI', open: '11:35', close: '12:35', source: 'sridevi', featured: true },
  { name: 'JANTA MORNING', open: '13:15', close: '14:15', source: null },
  { name: 'CENTRAL BOMBAY', open: '15:00', close: '16:00', source: null },
  { name: 'SRIDEVI NIGHT', open: '19:15', close: '20:15', source: 'sridevi-night', featured: true },
  { name: 'WORLI MUMBAI', open: '21:15', close: '23:15', source: null },
  { name: 'TIME BAZAR', open: '13:00', close: '14:00', source: 'time-bazar', featured: true },
  { name: 'KALYAN NIGHT', open: '21:40', close: '23:40', source: 'kalyan-night', featured: true },
];

const BY_SOURCE = new Map(SCHEDULE.filter((s) => s.source).map((s, i) => [s.source, { ...s, rank: i }]));

/** Keep only scheduled markets, in schedule order, with the schedule's names and timings. */
export function applySchedule(home) {
  const markets = home.markets
    .filter((m) => BY_SOURCE.has(m.slug))
    .map((m) => {
      const s = BY_SOURCE.get(m.slug);
      return { ...m, name: s.name, openTime: s.open, closeTime: s.close, featured: Boolean(s.featured), rank: s.rank };
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ rank, ...m }) => m);
  const liveUpdates = (home.liveUpdates ?? [])
    .filter((l) => BY_SOURCE.has(l.slug))
    .map((l) => ({ ...l, name: BY_SOURCE.get(l.slug).name }));
  return { ...home, markets, liveUpdates };
}

/** The timings table shown on the board: every scheduled market, with or without a source. */
export const publicSchedule = () =>
  SCHEDULE.map((s) => ({ name: s.name, openTime: s.open, closeTime: s.close, slug: s.source, featured: Boolean(s.featured) }));
