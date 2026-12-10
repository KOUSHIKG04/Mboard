import { BASE_URL, parseHome, parsePanelChart, parseJodiChart, slugify } from './parse.js';
import { applySchedule } from './markets.js';

const DEFAULT_UA = 'matka-client/0.1 (+results reader)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Small HTTP client that is gentle with the site:
 * - requests are serialised and spaced by `minIntervalMs`
 * - timeouts and retries with backoff on network errors / 5xx / 429
 */
export class MatkaClient {
  constructor({
    baseUrl = BASE_URL,
    userAgent = DEFAULT_UA,
    minIntervalMs = 2000,
    timeoutMs = 20000,
    retries = 2,
    log = () => {},
  } = {}) {
    Object.assign(this, { baseUrl, userAgent, minIntervalMs, timeoutMs, retries, log });
    this._last = 0;
    this._queue = Promise.resolve();
    this._marketCache = null;
  }

  fetchHtml(pathOrUrl) {
    const url = new URL(pathOrUrl, this.baseUrl).toString();
    // serialise all requests through one queue
    const job = this._queue.then(() => this._fetchWithRetry(url));
    this._queue = job.catch(() => {});
    return job;
  }

  async _fetchWithRetry(url) {
    let lastErr;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const wait = this._last + this.minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      this._last = Date.now();
      try {
        this.log(`GET ${url}`);
        const res = await fetch(url, {
          headers: { 'user-agent': this.userAgent, accept: 'text/html' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.status === 429 || res.status >= 500) {
          throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { retryable: true });
        }
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return await res.text();
      } catch (err) {
        lastErr = err;
        const retryable = err.retryable || err.name === 'TimeoutError' || err.name === 'TypeError';
        if (!retryable || attempt === this.retries) break;
        await sleep(2000 * 2 ** attempt);
      }
    }
    throw lastErr;
  }

  /** Today's results for every market listed on the home page. */
  async getResults() {
    const home = applySchedule(parseHome(await this.fetchHtml('/')));
    this._marketCache = home.markets;
    return { fetchedAt: new Date().toISOString(), ...home };
  }

  async getMarkets() {
    if (!this._marketCache) await this.getResults();
    return this._marketCache;
  }

  /** Resolve a market by slug, name, or unique partial match. */
  async findMarket(query) {
    const markets = await this.getMarkets();
    const q = slugify(query);
    const exact = markets.find((m) => m.slug === q);
    if (exact) return exact;
    const partial = markets.filter((m) => m.slug.includes(q));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      throw new Error(`"${query}" is ambiguous: ${partial.map((m) => m.slug).join(', ')}`);
    }
    throw new Error(`no market matches "${query}"`);
  }

  /** Full dated history (from the panel chart). */
  async getPanelChart(query) {
    const market = await this.findMarket(query);
    const chart = parsePanelChart(await this.fetchHtml(market.panelChartUrl));
    return { market: market.name, slug: market.slug, source: market.panelChartUrl, fetchedAt: new Date().toISOString(), ...chart };
  }

  /** Jodi-only weekly grid (no dates). */
  async getJodiChart(query) {
    const market = await this.findMarket(query);
    const chart = parseJodiChart(await this.fetchHtml(market.jodiChartUrl));
    return { market: market.name, slug: market.slug, source: market.jodiChartUrl, fetchedAt: new Date().toISOString(), ...chart };
  }
}
