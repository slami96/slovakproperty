/**
 * sources/nehnutelnosti.js
 *
 * Nehnuteľnosti.sk — Slovakia's biggest property portal. Agencies post here
 * once and the same admin also publishes to TopReality.sk and Reality.sk
 * (all three belong to the same group), and Bezrealitky.sk and bezmaklerov.sk
 * mirror their listings here too. So this one source stands in for five sites.
 *
 * How the site shapes this file:
 *  - Search pages are /vysledky/{category}/okres-{okres}/predaj, 30 listings
 *    a page, ?page=N, ?priceTo= works. A page past the end answers 404.
 *  - The page is a Next.js app. The listings travel inside the page as a
 *    React Server Components stream (self.__next_f.push([1,"..."])). We join
 *    those chunks and read three JSON blocks out of them:
 *      "items":[{"advertisement":{…}}]   title, area, address, photo, type
 *      "advertisementGtmItems":[…]       okres, town, price as a number
 *      the schema.org ItemList           validFrom (when it was published)
 *  - robots.txt allows /vysledky/ (it only disallows ?order= sorting, so we
 *    read pages in the default order and go through all of them).
 */

import { fetchHtml, sleep, toInt, jsonAt } from '../lib/http.js';
import { targetOkresy, slug } from '../lib/okresy.js';

export const PARSER_VERSION = 1;

const BASE = 'https://www.nehnutelnosti.sk';
const DELAY_MS = 2000;
const MAX_PAGES = 40;       // 1 200 listings per okres and category — far above what exists

// our kind -> the site's category slugs
const CATEGORIES = [
  { path: 'domy', kind: 'dum' },
  { path: 'rekreacne-nehnutelnosti', kind: 'dum' },
  { path: 'pozemky', kind: 'pozemek' },
];

// ------------------------------------------------------------- parsing

/** the RSC stream as one string */
export function rscOf(html) {
  let out = '';
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) {
    try { out += JSON.parse(`"${m[1]}"`); } catch { /* skip a broken chunk */ }
  }
  return out;
}

/** every JSON array that follows `"key":[` in the stream, concatenated */
function arraysAfter(s, key) {
  const out = [];
  const needle = `"${key}":[`;
  let i = s.indexOf(needle);
  while (i >= 0) {
    const v = jsonAt(s, i + needle.length - 1);
    if (Array.isArray(v)) out.push(...v);
    i = s.indexOf(needle, i + needle.length);
  }
  return out;
}

const undef = (v) => (v === '$undefined' ? null : v);

/**
 * "Hlavná, Stará Lesná, okres Kežmarok" -> { town: 'Stará Lesná', okres: 'Kežmarok' }
 * The town is the part just before the okres; a street may come first.
 */
export function splitLocation(loc) {
  const parts = String(loc || '').split(',').map((s) => s.trim()).filter(Boolean);
  const okresPart = parts.findIndex((p) => /^okres\s/i.test(p));
  const okres = okresPart >= 0 ? parts[okresPart].replace(/^okres\s+/i, '') : null;
  const before = okresPart >= 0 ? parts.slice(0, okresPart) : parts;
  return { town: before.length ? before[before.length - 1] : null, okres };
}

export function parsePage(html, ctx) {
  const s = rscOf(html);
  const total = toInt(s.match(/"totalCount":(\d+)/)?.[1]);

  const gtm = new Map();
  for (const g of arraysAfter(s, 'advertisementGtmItems')) if (g && g.id) gtm.set(g.id, g);
  const published = new Map();
  for (const m of s.matchAll(/"@id":"https:\/\/www\.nehnutelnosti\.sk\/#\/schema\/Product\/([^"]+)","name"[\s\S]*?"validFrom":"(\d{4}-\d\d-\d\d)/g)) {
    if (!published.has(m[1])) published.set(m[1], m[2]);
  }

  const items = [];
  for (const row of arraysAfter(s, 'items')) {
    const a = row?.advertisement;
    if (!a || !a.id || a.isDevProject) continue;
    if (a.transaction && a.transaction !== 'Predaj') continue;
    const g = gtm.get(a.id) || {};
    const where = splitLocation(a.address?.location);
    const okres = (g.location?.district || '').replace(/^okres\s+/i, '') || where.okres;
    const town = g.location?.city || where.town;

    let price = g.price?.priceNum ?? null;
    if (price == null) {
      const t = String(a.price?.price || '');
      price = /€/.test(t) && !/m²|m2/.test(t) ? toInt(t.replace(/€.*/, '')) : null;
    }
    const area = Number.isFinite(a.area) && a.area > 0 ? a.area : null;
    const isLand = ctx.kind === 'pozemek';
    const photo = undef(a.photos?.previewPhotoUrl) || undef(a.photos?.previewPhotoSmallUrl) || null;

    items.push({
      id: `nehn-${a.id}`,
      source: 'nehnutelnosti',
      pv: PARSER_VERSION,
      url: `${BASE}/detail/${a.id}/${undef(a.slug) || 'inzerat'}`,
      title: String(a.title || '').slice(0, 160),
      price: price && price > 0 ? Math.round(price) : null,
      kind: ctx.kind,
      category: ctx.path,
      subType: a.subcategory || null,
      buildingArea: isLand ? null : area,
      landArea: isLand ? area : null,
      city: town || null,
      district: okres || null,
      image: photo,
      postedOn: published.get(a.id) || null,
    });
  }
  return { items, total };
}

// ------------------------------------------------------------------ main

async function collectList(okres, cat, cfg) {
  const found = [];
  const seen = new Set();
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const params = new URLSearchParams();
    if (cfg.priceTo) params.set('priceTo', String(cfg.priceTo));
    if (page > 1) params.set('page', String(page));
    const url = `${BASE}/vysledky/${cat.path}/okres-${slug(okres)}/predaj?${params}`;
    const html = await fetchHtml(url, { name: 'nehnutelnosti', delay: DELAY_MS });
    if (html === null) break;                       // past the last page
    const { items, total: t } = parsePage(html, { kind: cat.kind, path: cat.path });
    if (page === 1) total = t;
    if (page === 1 && !items.length && t !== 0) {
      throw new Error(`parsed 0 listings on ${url} — the page layout may have changed`);
    }
    const fresh = items.filter((it) => !seen.has(it.id));
    if (!fresh.length) break;
    fresh.forEach((it) => seen.add(it.id));
    found.push(...fresh);
    if (total != null && found.length >= total) break;
    await sleep(DELAY_MS);
  }
  return { found, total };
}

export async function collect(cfg) {
  const all = new Map();
  for (const okres of targetOkresy()) {
    for (const cat of CATEGORIES) {
      const { found, total } = await collectList(okres, cat, cfg);
      for (const it of found) if (!all.has(it.id)) all.set(it.id, it);
      console.log(`  nehnutelnosti ${cat.path} / ${okres}: ${found.length} of ${total ?? '?'}`);
      await sleep(DELAY_MS);
    }
  }
  return [...all.values()];
}
