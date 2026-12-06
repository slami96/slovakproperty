/**
 * sources/bazos.js
 *
 * reality.bazos.sk — classifieds, mostly private sellers. This is where
 * village houses and chaty that never reach an agency turn up.
 *
 * How Bazoš shapes this file:
 *  - It searches by POSTCODE + RADIUS, not by okres, so we search the circles
 *    in config.bazosCircles. Each ad names its okres ("Kežmarok"); build.js
 *    keeps only ads from your okresy — the circles spill into Spišská Nová
 *    Ves, Čadca and so on.
 *  - Lists are newest first, 20 per page, offset in the path (/dom/20/).
 *    Every ad shows its date ("[6.12. 2026]", refreshed when topped).
 *  - Deep pagination triggers their rate limiting, so we only read the
 *    newest MAX_PAGES pages of each circle/section. That window is the
 *    reason for classifyMissing() below: an ad that drops out of the window
 *    because it got old is NOT the same as an ad the seller deleted.
 *
 * Listings are free text, so area and town are often absent. We keep those
 * rather than dropping them — a village house with a vague title is exactly
 * the kind of listing worth seeing.
 */

import { okresInfo } from '../lib/okresy.js';
import { isPlace } from '../lib/places.js';
import { fetchHtml as getPage, sleep, decode, text, toInt } from '../lib/http.js';

export const PARSER_VERSION = 2;

const BASE = 'https://reality.bazos.sk';
const PER_PAGE = 20;
const DELAY_MS = 4000;      // Bazoš.sk 429s after ~200 pages at 3 s
const MAX_PAGES = 12;       // 240 newest per circle/section — see note above
const RETRIES = 4;


// the bazos sections we read
const SECTIONS = ['dom', 'chata', 'pozemok'];

const fetchHtml = (url) => getPage(url, { name: 'bazos', delay: DELAY_MS, retries: RETRIES });
const fold = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

// ---- areas ----------------------------------------------------------------
// "180 m²", "58m2", "2.012 m²", "31 487 m²", "297㎡"
// (?<![\d+]) keeps "5+1 150 m2" from reading as 1 150 m².
const AREA_RE = /(?<![\d+])(\d{1,3}(?:[  .]\d{3})+|\d+)(?:,\d+)?\s*(?:m2|m²|㎡|m\^2)(?![\p{L}\d])/giu;
const PLOT_CONTEXT = /(pozem|parcel|z[aá]hrad|výměr|vymer|výmer|plocha pozemku|celkov[áé] plo|rozloh)/i;

/**
 * Every area mentioned, with whether the words just before it talk about the
 * plot ("pozemok 553 m2", "na pozemku s výmerou 790 m²") or the building.
 * Only the words since the previous area count, so in "pozemok 553 m2,
 * chata 80 m2" the 80 is the chata, not the plot.
 */
export function areaMentions(s) {
  s = String(s || '');
  const out = [];
  let prevEnd = 0;
  for (const m of s.matchAll(AREA_RE)) {
    const value = toInt(m[1]);
    const before = s.slice(Math.max(prevEnd, m.index - 32), m.index);
    prevEnd = m.index + m[0].length;
    if (value) out.push({ value, plot: PLOT_CONTEXT.test(before) });
  }
  return out;
}

export function areasFor(title, desc, isLand) {
  const t = areaMentions(title);
  const d = areaMentions(desc);
  const okLand = (v) => v >= 50 && v <= 2000000;
  const okBuilding = (v) => v >= 15 && v <= 3000;

  if (isLand) {
    const v = [...t, ...d].map((a) => a.value).find(okLand) ?? null;
    return { landArea: v, buildingArea: null };
  }
  const landArea = [...t, ...d].filter((a) => a.plot).map((a) => a.value).find(okLand) ?? null;
  const buildingArea = [...t, ...d].filter((a) => !a.plot && a.value !== landArea)
    .map((a) => a.value).find(okBuilding) ?? null;
  return { landArea, buildingArea };
}

// ---- town -------------------------------------------------------------------
// Bazoš only gives the okres. Titles and descriptions usually name the
// village: "Predaj chaty, Liptovský Ján", "k.ú. Mengusovce", "v obci Lendak",
// "Obec: Spišská Belá". Anything uncertain stays null — the okres still shows.
const UP = 'A-ZÁÄČĎÉÍĹĽŇÓÔŔŠŤÚÝŽ';
const LO = 'a-záäčďéíĺľňóôŕšťúýž';
const WORD = `[${UP}][${LO}]+`;
const TOWN = `${WORD}(?:(?:-|\\s)${WORD}|\\s(?:pri|nad|pod|na|v|vo)\\s${WORD})*`;
const TOWN_AT_START = new RegExp(`^(${TOWN})`);
const KU_RE = new RegExp(`k\\.\\s?ú\\.\\s*(${TOWN})`);
const OBEC_RE = new RegExp(`(?:\\bv\\s(?:tichej\\s(?:časti\\s)?|pokojnej\\s(?:časti\\s)?)?obci\\s|\\bObec:\\s*|\\bLokalita:\\s*)(${TOWN})`);



const titleCase = (s) => s.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase())
  .replace(/ (Pri|Nad|Pod|Na|V|Vo) /g, (m) => m.toLowerCase());

// A candidate counts only if it is a real Slovak place name, so title words
// like "Rekreačná" or "Atraktívny" never pass. "Spišská Belá Predstavte"
// (two lines run together) is cut back to the longest known name.
function validTown(t) {
  if (!t || t.length < 2) return null;
  const words = String(t).split(/\s+/);
  for (let n = Math.min(words.length, 5); n >= 1; n--) {
    const name = words.slice(0, n).join(' ');
    if (isPlace(name)) return name;
  }
  return null;
}

/** every known place name in a title, longest first ("Veľká Lomnica" over "Lomnica") */
function placesIn(str) {
  const words = String(str).split(/[^\p{L}-]+/u).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (!/^\p{Lu}/u.test(words[i])) continue;
    for (let n = Math.min(5, words.length - i); n >= 1; n--) {
      const cand = words.slice(i, i + n).join(' ');
      if (n > 1 && !/^\p{Lu}/u.test(words[i + n - 1]) && !/^(pri|nad|pod|na|v|vo)$/.test(words[i + n - 1])) continue;
      if (isPlace(cand)) { out.push({ name: cand, n, i }); i += n - 1; break; }
    }
  }
  return out.sort((a, b) => b.n - a.n || a.i - b.i);
}

export function townFrom(title, desc) {
  const ku = title.match(KU_RE) || title.match(OBEC_RE);
  const fromKu = ku && validTown(ku[1]);
  if (fromKu) return fromKu;

  // "Predaj stavebného pozemku 2079 m² Štrba", "Rodinný dom Veľká Lomnica na predaj"
  let t = title;
  if (t === t.toUpperCase()) t = titleCase(t);
  else t = t.replace(/(?<!\p{L})[\p{Lu}-]{3,}(?:\s+[\p{Lu}-]{2,})*(?!\p{L})/gu, (m) => titleCase(m));
  const hit = placesIn(t)[0];
  if (hit) return hit.name;

  const d = String(desc || '');
  const fromDesc = d.match(KU_RE) || d.match(OBEC_RE);
  return (fromDesc && validTown(fromDesc[1])) || null;
}

// ---- one page -----------------------------------------------------------------

/**
 * Each ad is a <div class="inzeraty inzeratyflex"> block with the title link,
 * a date in brackets, the description, a price box and a location box
 * ("Uherské Hradiště<br>687 38"). Returns { items, total }.
 */
export function parsePage(html, ctx) {
  const isLand = ctx.section === 'pozemok';
  const total = toInt(html.match(/inzerátov\s+z\s+([\d\s\u00a0]+)/)?.[1] ?? '');
  const items = [];

  for (const block of html.split('<div class="inzeraty inzeratyflex">').slice(1)) {
    const link = block.match(/<h2 class="?nadpis"?>\s*<a href="((?:https?:\/\/reality\.bazos\.sk)?\/inzerat\/(\d+)\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;
    const [, href, id, rawTitle] = link;
    const title = text(rawTitle);
    if (!title) continue;

    const date = block.match(/\[(\d{1,2})\.(\d{1,2})\.\s*(\d{4})\]/);
    const postedOn = date
      ? `${date[3]}-${date[2].padStart(2, '0')}-${date[1].padStart(2, '0')}`
      : null;

    const desc = text(block.match(/<div class="?popis"?>([\s\S]*?)<\/div>/)?.[1] || '');
    const priceText = text(block.match(/class="inzeratycena">([\s\S]*?)<\/div>/)?.[1] || '');
    const priceMatch = priceText.match(/(\d[\d\s\u00a0\u202f.]*)\s*€/);
    const price = priceMatch ? toInt(priceMatch[1]) : null;      // "Dohodou", "V texte" -> null

    const lok = block.match(/class="inzeratylok">([\s\S]*?)<br\s*\/?>\s*([\s\S]*?)<\/div>/);
    const okresName = lok ? text(lok[1]) : null;
    const info = okresInfo(okresName);

    const img = block.match(/<img src="([^"]+)"[^>]*class="?obrazek/)?.[1] || null;

    const { landArea, buildingArea } = areasFor(title, desc, isLand);

    items.push({
      id: `bazos-${id}`,
      source: 'bazos',
      pv: PARSER_VERSION,
      url: href.startsWith('http') ? href : BASE + href,
      title: title.slice(0, 160),
      text: desc.slice(0, 200),
      price,
      pricePerM2: price && landArea ? Math.round(price / landArea) : null,
      kind: isLand ? 'pozemek' : 'dum',
      subType: ctx.section === 'chata' ? 'Chata' : isLand ? 'Pozemok' : 'Dom',
      subTypeId: null,
      buildingArea,
      landArea,
      city: townFrom(title, desc),
      district: info?.okres ?? okresName ?? null,
      region: info?.kraj ?? null,
      image: img ? decode(img) : null,
      postedOn,
      circle: ctx.circleLabel,
      section: ctx.section,
    });
  }

  return { items, total };
}

// No area filtering here (only Bazoš's own price limit in the URL) —
// build.js applies config.json's limits for the page.

// ------------------------------------------------------- what went missing

// "circle|section" -> oldest date we reached, or null when we saw the whole list
let windows = new Map();

const circleOf = (rec) => rec.circle || String(rec.region || '').replace(/^Okolí\s+/, '') || null;
const sectionOf = (rec) => rec.section
  || (rec.subType === 'Chata' ? 'chata' : rec.kind === 'pozemek' ? 'pozemok' : 'dom');

/**
 * A stored ad that wasn't in today's lists: did the seller delete it, or did
 * it just fall out of the newest-400 window we read?
 *   'removed' — it was newer than the oldest ad we reached, so we would have seen it
 *   'aged'    — older than our window; we simply can't see it any more
 */
export function classifyMissing(rec) {
  const key = `${circleOf(rec)}|${sectionOf(rec)}`;
  if (!windows.has(key)) return 'aged';              // circle no longer searched
  const boundary = windows.get(key);
  if (boundary === null) return 'removed';            // we read the whole list
  const date = rec.postedOn || rec.firstSeen;
  return date && date > boundary ? 'removed' : 'aged';
}

// ------------------------------------------------------------------ main

async function collectCircle(circle, section, cfg) {
  const found = [];
  const seenIds = new Set();
  let total = null;
  let oldest = null;
  let complete = false;
  let limited = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PER_PAGE;
    const params = new URLSearchParams({
      hledat: '',
      hlokalita: String(circle.psc),
      humkreis: String(circle.radius ?? 20),
      cenaod: '',
      cenado: String(cfg.priceTo ?? ''),
      order: '',            // empty = Bazos default sort = newest first
    });
    const url = offset === 0
      ? `${BASE}/predam/${section}/?${params}`
      : `${BASE}/predam/${section}/${offset}/?${params}`;

    let html;
    try {
      html = await fetchHtml(url);
    } catch (err) {
      // Deep in a list, a refusal (usually 429) costs only the older ads:
      // keep what we read and treat the rest as outside the window.
      if (page === 0) throw err;
      console.error(`  ! bazos stopped ${circle.label}/${section} at page ${page + 1}: ${err.message}`);
      limited = true;
      break;
    }
    if (html === null) {
      if (page === 0) throw new Error(`404 on ${url} — the address format may have changed`);
      complete = true;
      break;
    }

    const { items, total: t } = parsePage(html, { section, circleLabel: circle.label });
    if (page === 0) {
      total = t;
      if (!items.length) throw new Error(`parsed 0 listings on ${url} — markup may have changed`);
    }

    const fresh = items.filter((it) => !seenIds.has(it.id));
    if (fresh.length === 0) { complete = true; break; }      // last page repeats
    fresh.forEach((it) => seenIds.add(it.id));
    found.push(...fresh);
    for (const it of fresh) if (it.postedOn && (!oldest || it.postedOn < oldest)) oldest = it.postedOn;

    if (items.length < PER_PAGE || (total != null && found.length >= total)) { complete = true; break; }
    await sleep(DELAY_MS);
  }

  windows.set(`${circle.label}|${section}`, complete ? null : oldest);
  return { found, total, complete, oldest, limited };
}

export async function collect(cfg) {
  const circles = cfg.bazosCircles || [];
  if (!circles.length) throw new Error('no bazosCircles configured');

  windows = new Map();
  const all = [];
  const seen = new Set();
  let failedLists = 0;

  for (const circle of circles) {
    for (const section of SECTIONS) {
      let res;
      try {
        res = await collectCircle(circle, section, cfg);
      } catch (err) {
        // a whole list refused: skip it today (its ads count as aged, not removed)
        console.error(`  ! bazos skipped ${circle.label}/${section}: ${err.message}`);
        failedLists++;
        await sleep(120000);
        continue;
      }
      const { found, total, complete, oldest, limited } = res;
      if (limited) await sleep(120000);       // let Bazoš cool down before the next list
      let added = 0;
      for (const it of found) {
        if (seen.has(it.id)) continue;    // circles overlap
        seen.add(it.id);
        all.push(it);
        added++;
      }
      console.log(`  bazos ${section} / ${circle.label}: ${found.length} of ${total ?? '?'} read` +
        `${complete ? '' : ` (back to ${oldest})`}, ${added} not seen in an earlier circle`);
      await sleep(DELAY_MS);
    }
  }

  if (failedLists > circles.length * SECTIONS.length / 2) {
    throw new Error(`${failedLists} of ${circles.length * SECTIONS.length} lists refused`);
  }
  return all;
}
