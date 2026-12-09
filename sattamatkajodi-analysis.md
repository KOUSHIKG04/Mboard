# sattamatkajodi.com: how the site works

Analysed 2026-12-08 using plain HTTP fetches of public pages (no login, no JS execution needed).

## Architecture

| Layer | Finding |
|---|---|
| Hosting | Cloudflare in front (`server: cloudflare`, `cf-cache-status: HIT`, POP `BOM`). Origin is PHP (`*.php` routes). |
| Rendering | **100% server-rendered HTML.** The pages have no app JavaScript, no XHR/fetch, and no JSON API. The only scripts are a JSON-LD block and Cloudflare's email-obfuscation helper. |
| "Live" updates | There are none on the client. Every "Refresh" button is `<a href="/" onclick="window.location.reload()">`, so it just reloads the page. Cloudflare caches the HTML for a few seconds (`Age: 3`, `Cache-Control: no-cache, must-revalidate`). |
| Styling | One stylesheet: `/assets/css/smj-core.css?v=20261126g` (~32 KB). Results use mostly inline `style="color:…"`. |
| Crawling | `robots.txt` allows everything. Sitemap: `/sitemap_index.xml`. |
| SEO | JSON-LD `WebSite` + `Organization` + `CollectionPage`. Its `alternateName` lists other brands: "DPBoss", "Madhur Matka". |

## Routes

- `/` is the home page: lucky number, 3 "live" cards, the full results list of about 50 markets, weekly panna/jodi/open tables, guessing tables, FAQ.
- Each market has a jodi chart and a panel chart. The slugs are hand-written and inconsistent:
  - with or without a `/record/` prefix (`/record/kalyan-chart.php` vs `/karnataka-day-chart.php`)
  - `panel` vs the misspelling `penal` (`/record/kalyan-penal-chart.php`)
  - one mismatch: KARODPATI links its panel to `/record/amar-jyoti-penal-chart.php`
  - so a route can't be built from the market name. Take the `href`s from the home page instead.

## Home-page result markup (the part you'd scrape)

```html
<div class="result-list" id="home-results">
  <div class="result-row">
    <span style="color:green;">RAJA-RANI MORNING</span><br>
    <span style="color:black;">368-78-288</span><br>
    <div class="jodi-side"><a href="/record/raja-rani-morning-chart.php">Jodi</a></div>
    <div class="panel-side"><a href="/record/raja-rani-morning-panel-chart.php">Panel</a></div>
    <span class="result-time">(09:40 AM - 10:40 AM)</span>
  </div>
  ...
```

Selector recipe for each `.result-row`:
- name: first `span`
- result: second `span`
- jodi/panel URLs: `.jodi-side a` and `.panel-side a`
- open–close window: `.result-time`

## Result format (the data model)

`OPEN_PANNA-JODI-CLOSE_PANNA`, e.g. `368-78-288`

- A panna is 3 digits. Its ank is (sum of digits) mod 10.
  - 3+6+8 = 17, so the open ank is **7**
  - 2+8+8 = 18, so the close ank is **8**
- The jodi is open ank followed by close ank: **78**. This matches the published result.
- Partial states:
  - `150-6` means only the open is declared (open panna + open ank)
  - the full string appears once the close is declared
- `***` / `**` in the charts mean no result (holiday or closed).

## Chart pages

- **Jodi chart** (`table.chat7`): one `<tr>` per week, 6 or 7 `<td>` (Mon–Sat/Sun), each holding a 2-digit jodi. About 718 rows (2013 onward for Kalyan).
- **Panel chart** (`table.pchart`): the first `<th>` is the date range (`31/12/12 to 5/1/13`). Then each day is a triplet:
  - `<th>` open panna, digits separated by `<br>`
  - `<td>` jodi
  - `<th>` close panna
- `class="text-red"` marks a "special" jodi: both digits equal (33, 99), or digits that differ by 5 (50, 16, 94, 83).

## Other content

- Weekly panna/jodi tables, "guessing" values, and the "lucky number" are static text inside the same PHP page. No endpoint serves them.
- External links:
  - `boss777.mobi`, a real-money betting app (the "Play Online Matka" banner)
  - `sattamatkax.net`
  - I did not follow either.

## Implications for a client

- **No hidden API.** The only way to get the data is to fetch the HTML and parse it.
- Poll `/` gently: Cloudflare caches it anyway. Parse it with any HTML parser (e.g. `cheerio` in Node).
- Load chart history once, then add to it from the home page, instead of re-downloading the 180–360 KB chart pages.
