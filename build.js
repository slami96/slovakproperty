#!/usr/bin/env node
/**
 * build.js — turns the collector's memory into the small files the page reads.
 *
 * public/data/listings.json keeps every listing from every portal with its
 * history — the collector needs all of that to spot what's new, changed or
 * gone. The page doesn't. This writes public/data/all.json and a small
 * public/data/inbox.json (the last two weeks, for the Nové tab):
 *
 *   - one card per property: the same chata on Nehnuteľnosti, Býval and
 *     Bazoš becomes ONE card with all three links
 *   - only the fields the page shows
 *   - auctions, ownership shares, wanted ads, rentals, mobile homes and
 *     commercial plots already gone
 *   - prices cleaned (per-m² prices multiplied out, "1 €" = on request)
 *   - listings from okresy outside your areas flagged, not shown
 *
 * Runs at the end of every collection. `node build.js` rebuilds it from the
 * stored data without fetching anything.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { AREAS, foldKey } from './lib/okresy.js';
import { locate } from './lib/places.js';
import { townFrom } from './sources/bazos.js';

const fold = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

// ------------------------------------------------------------------ junk

// ownership shares, auctions, foreclosures, rentals, wanted ads, mobile homes
const JUNK_TITLE = /(spoluvlastn|\bpodiel\b|\bpodielu\b|dra[žz]b|aukci|exek[uú]ci|mobiln[ýy]\s+dom|mobilhome|mobil\s*home|maring|\bprenaj[ií]m|\bpren[aá]jom\b|\bk[uú]pim\b|\bh[lľ]ad[aá]m\b|\bv[ýy]kup\b|vyk[uú]pim|\bvymen[ií]m\b)/i;
// Bazoš "buyer's agent" ads: "Máte dom na Liptove? Hľadám pre klienta…"
const JUNK_TEXT = /(h[lľ]ad[aá]m\s+pre\s+(?:svojho\s+|m[oô]jho\s+)?klient|pre\s+(?:svojho\s+|m[oô]jho\s+)?klienta\s+h[lľ]ad|vyk[uú]pim|v[ýy]kup\s+nehnute|dopyt)/i;

export const isJunk = (r) =>
  JUNK_TITLE.test(`${r.title || ''} ${r.subType || ''}`) ||
  (r.source === 'bazos' && JUNK_TEXT.test(r.text || '')) ||
  /komer[cč]n|priemysel/i.test(r.subType || '');

// ----------------------------------------------------------------- price

/**
 * The price worth showing, or null for "on request".
 *  - houses and chaty under 5 000 € are placeholders ("1 €")
 *  - a Bazoš/Býval plot "for 45 €" with a known area is 45 € per m²
 */
export function cleanPrice(r) {
  const p = r.price;
  if (p == null || !Number.isFinite(p) || p <= 1) return null;
  if (r.kind === 'dum') return p < 5000 ? null : p;
  // Nehnuteľnosti always gives the total; free-text portals sometimes the €/m²
  if (p < 400 && r.source !== 'nehnutelnosti') return r.landArea ? Math.round(p * r.landArea) : null;
  return Math.round(p);
}

// ------------------------------------------------------------- what is it

const COTTAGE = /\bchat[aykuo]?\b|chatk|chalup|dreven|\bzrub|rekrea[cč]n[ýáé]\s+(?:dom|objekt)/i;

const isCottage = (r) =>
  r.category === 'rekreacne-nehnutelnosti' || r.subType === 'Chata' ||
  /chat|chalup|dreven|zrub/i.test(r.subType || '') ||
  (r.source !== 'nehnutelnosti' && r.kind === 'dum' && COTTAGE.test(r.title || ''));

const BUILDING_PLOT = /stavebn|na\s+v[ýy]stavb|pre\s+rodinn|\bIBV\b|rekrea[cč]n|na\s+stavbu|stav\.\s*povol/i;

const isBuildingPlot = (r) =>
  /rodinn[ée]\s+domy|rekrea[cč]n|bytov/i.test(r.subType || '') ||
  (r.source !== 'nehnutelnosti' && BUILDING_PLOT.test(r.title || ''));

export function kindOf(r) {
  if (r.kind === 'dum') return isCottage(r) ? 'chaty' : 'domy';
  return isBuildingPlot(r) ? 'stav' : 'puda';
}

const LAND_TYPES = [
  [/les/i, 'Les'], [/l[uú]k|pasien/i, 'Lúka'], [/orn[aá]|pole|po[lľ]nohosp/i, 'Pôda'],
  [/z[aá]hrad/i, 'Záhrada'], [/\bsad|vinic|chmel/i, 'Sad, vinica'], [/vodn/i, 'Vodná plocha'],
];

export function typeLabel(r, k) {
  const hay = `${r.subType || ''} ${r.source === 'nehnutelnosti' ? '' : r.title || ''}`;
  if (k === 'chaty') {
    if (/dreven/i.test(hay)) return 'Drevenica';
    if (/\bzrub/i.test(hay)) return 'Zrub';
    if (/chalup/i.test(hay)) return 'Chalupa';
    return 'Chata';
  }
  if (k === 'domy') {
    if (/\bvil[auy]?\b/i.test(hay)) return 'Vila';
    if (/usadlos/i.test(hay)) return 'Usadlosť';
    if (/vidieck/i.test(hay)) return 'Vidiecky dom';
    return 'Dom';
  }
  if (k === 'stav') return /rekrea[cč]n/i.test(hay) ? 'Rekreačný pozemok' : 'Stavebný pozemok';
  const hit = LAND_TYPES.find(([re]) => re.test(hay));
  return hit ? hit[1] : 'Pozemok';
}

// ----------------------------------------------------------------- where

function placeOf(r) {
  let town = r.city || null;
  if (r.source === 'bazos' && !town) town = townFrom(r.title || '', r.text || '');
  if (town) town = town.replace(/\s+/g, ' ').trim();
  const where = locate({ okres: r.district || null, town, hint: r.hint || null });
  return { town, okres: where.okres, area: where.area, how: where.how };
}

// how sure we are about a listing's place, best first
const HOW = { named: 0, town: 1, search: 2, unknown: 3 };

// ------------------------------------------------------ same house, many sites

const SKIP_WORDS = new Set(['nad', 'pod', 'pri', 'okres', 'kraj', 'mesto', 'cast', 'obec', 'na', 'vo']);
const wordsOf = (s) => new Set(fold(s).split(/[^a-z]+/).filter((w) => w.length >= 3 && !SKIP_WORDS.has(w)));

const agree = (a, b, tol) => (a && b ? Math.abs(a - b) / Math.max(a, b) <= tol : null);

/**
 * Two listings from different portals with the identical price: are they the
 * same property? Any hard contradiction (areas differ, different towns) says
 * no. Then we need the same town, or at least the same okres backed by
 * matching areas or an unusual exact price.
 */
export function sameProperty(x, y) {
  const land = agree(x.la, y.la, 0.03);
  const bldg = agree(x.ba, y.ba, 0.06);
  if (land === false || bldg === false) return false;

  const bothTowns = x.tw.size > 0 && y.tw.size > 0;
  const townOverlap = bothTowns && [...x.tw].some((w) => y.tw.has(w));
  if (bothTowns && !townOverlap) return false;
  if (townOverlap) return true;

  const sameOkres = x.ok && x.ok === y.ok;
  if (sameOkres) return land === true || bldg === true || x.price % 5000 !== 0;
  return false;
}

function groupDuplicates(recs) {
  const parent = recs.map((_, i) => i);
  const sources = recs.map((r) => new Set([r.source]));
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    for (const s of sources[ra]) if (sources[rb].has(s)) return;   // never two listings from one portal
    parent[ra] = rb;
    for (const s of sources[ra]) sources[rb].add(s);
  };

  const buckets = new Map();
  recs.forEach((r, i) => {
    if (!r.price) return;
    const k = `${r.kind}|${r.price}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(i);
  });
  for (const ids of buckets.values()) {
    if (ids.length < 2 || ids.length > 400) continue;
    for (let a = 0; a < ids.length; a++) {
      for (let b = a + 1; b < ids.length; b++) {
        const x = recs[ids[a]], y = recs[ids[b]];
        if (x.source !== y.source && sameProperty(x, y)) union(ids[a], ids[b]);
      }
    }
  }

  const groups = new Map();
  recs.forEach((r, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  });
  return [...groups.values()];
}

// ------------------------------------------------------- links & pictures
// Thousands of URLs share the same start, so the file stores "n:JubnNBbxZll/
// rodinny-dom-…" and the page puts "https://www.nehnutelnosti.sk/detail/"
// back. The page holds the same tables (LINK / IMG in index.html). Býval
// links go to many different agency sites and are stored whole.

const CODE = { nehnutelnosti: 'n', bazos: 'b', byval: 'y' };
const LINK = {
  n: 'https://www.nehnutelnosti.sk/detail/',
  b: 'https://reality.bazos.sk/inzerat/',
};
const IMG = {
  n: 'https://img.unitedclassifieds.sk/foto/',
  b: 'https://www.bazos.sk/img/',
  y: 'https://realitky.blob.core.windows.net/ares-images/',
};

function shorten(url, code, table) {
  if (!url) return null;
  const base = table[code];
  return base && url.startsWith(base) ? `${code}:${url.slice(base.length)}` : url;
}

const linkFor = (r) => shorten(r.url, CODE[r.source], LINK);
// Nehnuteľnosti photo links are signed (?st=…), so they keep their query;
// Bazoš adds a cache-buster that can go.
const imageFor = (r) => {
  if (!r.image) return null;
  const url = r.source === 'bazos' ? r.image.split('?')[0] : r.image;
  return shorten(url, CODE[r.source], IMG);
};

// ------------------------------------------------------------ price moves

/** The latest believable price change: [from, to, date]. Jumps beyond ±40 % are parser/unit noise. */
function lastChange(r) {
  const h = (r.priceHistory || []).filter((p) => p && p.price != null);
  if (h.length < 2) return null;
  const a = cleanPrice({ ...r, price: h[h.length - 2].price });
  const b = cleanPrice({ ...r, price: h[h.length - 1].price });
  if (!a || !b || a === b) return null;
  const ratio = b / a;
  if (ratio < 0.6 || ratio > 1.4) return null;
  return [a, b, h[h.length - 1].date];
}

// ------------------------------------------------------------------ main

const RANK = { nehnutelnosti: 0, byval: 1, bazos: 2 };

export function buildView(store, meta, cfg) {
  const areaNames = Object.keys(AREAS);
  const targets = new Set(areaNames);
  const recs = [];

  for (const raw of Object.values(store)) {
    const r = { ...raw };
    if (!['active', 'removed', 'aged'].includes(r.status)) continue;
    if (isJunk(r)) continue;
    const price = cleanPrice(r);
    if (price != null && cfg.priceTo && price > cfg.priceTo) continue;
    if (r.landArea != null && r.landArea > 0 && (r.landArea < cfg.areaFrom || r.landArea > cfg.areaTo)) continue;

    const { town, okres, area, how } = placeOf(r);
    const k = kindOf(r);
    recs.push({
      r, source: r.source, kind: r.kind, price,
      la: r.landArea || null, ba: r.buildingArea || null,
      town, okres, area, how, k,
      tw: wordsOf(town),
      ok: okres ? foldKey(okres) : null,
      active: r.status === 'active',
    });
  }

  const cards = [];
  const inCard = new Set();
  const placed = { named: 0, town: 0, search: 0, unknown: 0 };

  for (const g of groupDuplicates(recs)) {
    const live = g.filter((x) => x.active).sort((a, b) => (RANK[a.source] ?? 9) - (RANK[b.source] ?? 9));
    if (!live.length) continue;
    const all = [...live, ...g.filter((x) => !x.active)];
    const p = live[0];
    const pick = (f) => all.map(f).find((v) => v != null && v !== '') ?? null;

    // the place comes from whichever listing knows it best
    const where = [...all].sort((a, b) => HOW[a.how] - HOW[b.how])[0];
    const town = pick((x) => x.town);
    const img = live.map((x) => imageFor(x.r)).find(Boolean) || null;
    const change = live.map((x) => lastChange(x.r)).filter(Boolean).sort((a, b) => b[2].localeCompare(a[2]))[0] || null;
    const first = all.map((x) => x.r.firstSeen).filter(Boolean).sort()[0] || null;

    const card = { id: p.r.id, k: p.k, t: typeLabel(p.r, p.k), p: p.price, f: first };
    // free-text areas can be nonsense ("3 m²" from "3-izbový"): drop the implausible
    const ba = pick((x) => (x.ba >= 15 ? Math.round(x.ba) : null)), la = pick((x) => (x.la >= 50 ? Math.round(x.la) : null));
    if (ba) card.ba = ba;
    if (la) card.la = la;
    if (town) card.town = town;
    if (where.okres) card.okres = where.okres;
    if (where.area) card.kr = where.area;
    if (img) card.img = img;
    card.src = live.map((x) => linkFor(x.r));
    if (all.length > 1) card.ids = all.map((x) => x.r.id);
    // run time for today's arrivals, so a second run on the same day still
    // counts as new for someone who already pressed "Mám prečítané"
    const dataDay = (meta.lastRun || '').slice(0, 10);
    if (first === dataDay) {
      const ft = all.map((x) => x.r.firstRun).filter(Boolean).sort()[0];
      if (ft) card.ft = ft;
    }
    if (change) card.d = change;
    if (!where.area || !targets.has(where.area)) card.x = 1;      // outside your areas
    else placed[where.how]++;
    if (p.source !== 'nehnutelnosti') card.ti = p.r.title;          // free-text titles are worth searching
    for (const x of all) inCard.add(x.r.id);
    cards.push(card);
  }

  // Listings that are gone, kept so a saved one can say so:
  //   removed: { "2026-12-08": [ids] } — the seller took it down
  //   aged:    { date: [ids] } — too old for the Bazoš/Býval pages we read; may still be up
  const gone = { removed: {}, aged: {} };
  for (const raw of Object.values(store)) {
    if (raw.status === 'active' || inCard.has(raw.id)) continue;
    if (raw.status !== 'removed' && raw.status !== 'aged') continue;
    const bucket = raw.status === 'aged' ? gone.aged : gone.removed;
    const date = raw.removedOn || raw.lastSeen || '';
    (bucket[date] ||= []).push(raw.id);
  }

  cards.sort((a, b) => (b.f || '').localeCompare(a.f || '') || (a.p ?? 9e15) - (b.p ?? 9e15));

  // cards per area and type, for the page's tiles before all.json arrives
  const counts = {};
  for (const c of cards) {
    if (c.x) continue;
    const kr = c.kr || '?';
    counts[kr] ||= { domy: 0, chaty: 0, stav: 0, puda: 0 };
    counts[kr][c.k]++;
  }

  return {
    v: 1,
    lastRun: meta.lastRun || null,
    dataDate: (meta.lastRun || '').slice(0, 10) || null,
    baselineDate: meta.baselineDate || null,
    failures: meta.failures || [],
    sources: meta.sources || [],
    kraje: areaNames,
    okresy: AREAS,
    limits: { priceTo: cfg.priceTo ?? null, areaFrom: cfg.areaFrom ?? null, areaTo: cfg.areaTo ?? null },
    counts,
    placed,
    cards,
    gone,
  };
}

// --------------------------------------------------------- the two files

// The Nové tab only needs the last couple of weeks. That slice goes in a
// small inbox.json the page loads first; all.json (everything) is fetched
// only when you open Uložené or Všetko.
export const INBOX_DAYS = 14;

const minusDays = (iso, n) => new Date(Date.parse(iso + 'T12:00:00Z') - n * 86400000).toISOString().slice(0, 10);

export function inboxOf(view) {
  const from = view.dataDate ? minusDays(view.dataDate, INBOX_DAYS) : '0000-00-00';
  const recent = (date) => (date || '') > from;
  const keepDates = (byDate) => Object.fromEntries(Object.entries(byDate).filter(([d]) => recent(d)));
  return {
    ...view,
    inboxFrom: from,
    cards: view.cards.filter((c) => recent(c.f) || (c.d && recent(c.d[2]))),
    gone: { removed: keepDates(view.gone.removed), aged: keepDates(view.gone.aged) },
  };
}

export async function writeView(dir, store, meta, cfg) {
  const view = buildView(store, meta, cfg);
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/all.json`, JSON.stringify(view));
  await writeFile(`${dir}/inbox.json`, JSON.stringify(inboxOf(view)));
  return view;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = process.env.OUT_DIR || './public/data';
  const inDir = process.env.IN_DIR || './public/data';
  const cfg = JSON.parse(await readFile('./config.json', 'utf8'));
  const store = JSON.parse(await readFile(`${inDir}/listings.json`, 'utf8'));
  const meta = JSON.parse(await readFile(`${inDir}/meta.json`, 'utf8'));
  const view = await writeView(dir, store, meta, cfg);
  const shown = view.cards.filter((c) => !c.x).length;
  const goneIds = [...Object.values(view.gone.removed), ...Object.values(view.gone.aged)].flat().length;
  console.log(`all.json: ${view.cards.length} cards (${shown} in your areas), ${goneIds} gone ids; ` +
    `inbox.json: ${inboxOf(view).cards.length} cards`);
  console.log('placed by', view.placed);
}
