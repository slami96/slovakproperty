/**
 * sources/byval.js
 *
 * Býval.sk — a search engine that reads ~85 000 listings off agency websites
 * (TUreality, HALO reality, RE/MAX, 38rk, Osiris…) and Bazoš. We use it for
 * the agencies that publish on their own site but skip Nehnuteľnosti.sk.
 * Its links go straight to the agency's own page.
 *
 * How Býval shapes this file:
 *  - Each search page (/nehnutelnosti/{type}/predaj/okres-{Okres}/najnovsie)
 *    is rendered on the server with its data embedded as JSON in
 *    <script id="ng-state">: the 20 newest listings and the total count.
 *  - Its JSON API is closed to robots (api.byval.sk/robots.txt), the pages
 *    are not (byval.sk/robots.txt allows everything) — so we read the pages.
 *  - Only the newest 20 per okres and type are on the page. Read daily that
 *    is plenty to catch new listings, but a listing that drops out of those
 *    20 has merely aged out of the window — see classifyMissing().
 *  - Listings Býval took from Bazoš or Nehnuteľnosti are skipped: we read
 *    those portals directly.
 */

import { fetchHtml, sleep } from '../lib/http.js';
import { targetOkresy } from '../lib/okresy.js';

export const PARSER_VERSION = 1;

const BASE = 'https://byval.sk';
const DELAY_MS = 3000;

const TYPES = [
  { path: 'domy', kind: 'dum', subType: 'Dom' },
  { path: 'rekreacne', kind: 'dum', subType: 'Chata' },
  { path: 'pozemky', kind: 'pozemek', subType: 'Pozemok' },
];

// portals we already read ourselves
const SKIP_HOSTS = /(^|\.)(bazos\.sk|nehnutelnosti\.sk)$/i;

// "Liptovský Mikuláš" -> "okres-Liptovsky-Mikulas"
const okresSlug = (o) => 'okres-' + o.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-');

function stateOf(html) {
  const m = html.match(/<script id="ng-state" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

export function parsePage(html, ctx) {
  const st = stateOf(html);
  if (!st) return { items: [], total: null, skipped: 0 };
  let list = null;
  let total = null;
  for (const v of Object.values(st)) {
    const b = v && typeof v === 'object' ? v.b : null;
    if (!b || typeof b.count !== 'number') continue;
    total = b.count;
    if (Array.isArray(b.items) && b.items.length) list = b.items;
  }
  const items = [];
  let skipped = 0;
  for (const it of list || []) {
    if (!it || !it.id || !it.URL) continue;
    let host = '';
    try { host = new URL(it.URL).hostname; } catch { continue; }
    if (SKIP_HOSTS.test(host)) { skipped++; continue; }
    const price = Number.isFinite(it.computedPrice) && it.computedPrice > 0 ? Math.round(it.computedPrice) : null;
    const sqm = Number.isFinite(it.computedSqmPrice) && it.computedSqmPrice > 0 ? it.computedSqmPrice : null;
    const area = price && sqm ? Math.round(price / sqm) : null;
    const thumbs = Array.isArray(it.thumbnails) ? it.thumbnails : String(it.thumbnails || '').split(',');
    const isLand = ctx.kind === 'pozemek';
    items.push({
      id: `byval-${it.id}`,
      source: 'byval',
      pv: PARSER_VERSION,
      url: it.URL,
      host: host.replace(/^www\./, ''),
      title: String(it.title || '').slice(0, 160),
      price,
      kind: ctx.kind,
      subType: ctx.subType,
      buildingArea: isLand ? null : area,
      landArea: isLand ? area : null,
      city: (Array.isArray(it.cityNames) ? it.cityNames[0] : it.cityNames) || null,
      part: it.districtName || null,            // Býval's "districtName" is the part of town
      hint: ctx.okres,                          // the okres page that found it
      image: thumbs.map((s) => s.trim()).find(Boolean) || null,
      postedOn: String(it.created || '').slice(0, 10) || null,
      section: ctx.path,
    });
  }
  return { items, total, skipped };
}

// ------------------------------------------------------- what went missing

// "okres|type" -> oldest date on the page, or null when the page held the whole list
let windows = new Map();

export function classifyMissing(rec) {
  const key = `${rec.hint}|${rec.section}`;
  if (!windows.has(key)) return 'aged';
  const boundary = windows.get(key);
  if (boundary === null) return 'removed';
  const date = rec.postedOn || rec.firstSeen;
  return date && date > boundary ? 'removed' : 'aged';
}

// ------------------------------------------------------------------ main

export async function collect() {
  windows = new Map();
  const all = new Map();
  for (const okres of targetOkresy()) {
    for (const type of TYPES) {
      const url = `${BASE}/nehnutelnosti/${type.path}/predaj/${okresSlug(okres)}/najnovsie`;
      const html = await fetchHtml(url, { name: 'byval', delay: DELAY_MS });
      const { items, total, skipped } = html ? parsePage(html, { ...type, okres }) : { items: [], total: null, skipped: 0 };
      if (html && total == null) throw new Error(`no data block on ${url} — the page layout may have changed`);
      const shown = items.length + skipped;
      const oldest = items.map((i) => i.postedOn).filter(Boolean).sort()[0] || null;
      windows.set(`${okres}|${type.path}`, total != null && shown >= total ? null : oldest);
      for (const it of items) if (!all.has(it.id)) all.set(it.id, it);
      console.log(`  byval ${type.path} / ${okres}: ${items.length} kept, ${skipped} from Bazoš/Nehnuteľnosti, ${total ?? '?'} in total`);
      await sleep(DELAY_MS);
    }
  }
  return [...all.values()];
}
