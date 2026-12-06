/**
 * lib/places.js — where a listing really is.
 *
 * Bazoš searches by circle and spills into neighbouring okresy; Býval and
 * Nehnuteľnosti file listings under the okres page that found them. This
 * works out the okres (and so your area) from the listing itself:
 *
 *   1. the okres the listing names (Nehnuteľnosti always, Bazoš always)
 *   2. its town, looked up among Slovakia's municipalities — accepted only
 *      when the name points to a single okres (there are e.g. three
 *      "Lehota"s), or to a single one of the okresy the portal hinted at
 *   3. failing that, the okres whose search page found it (Býval)
 *
 * Municipalities: github.com/gunsoft/obce-okresy-kraje-slovenska (GPL-2.0),
 * reduced to name -> okres in obce.json.
 */

import { readFileSync } from 'node:fs';
import { okresInfo } from './okresy.js';

const OBCE = JSON.parse(readFileSync(new URL('./obce.json', import.meta.url), 'utf8'));

export const foldTown = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim();

/** is this a Slovak municipality or a named part of one? */
export const isPlace = (name) => !!OBCE.towns[foldTown(name)];

/** town -> { okres, kraj, area } when the name is unambiguous (or the hint settles it) */
export function okresOfTown(town, hint) {
  const codes = OBCE.towns[foldTown(town)];
  if (!codes) return null;
  let found = codes.map((c) => okresInfo(OBCE.codes[c])).filter(Boolean);
  if (found.length > 1 && hint) {
    const h = okresInfo(hint);
    if (h) found = found.filter((x) => x.okres === h.okres);
  }
  return found.length === 1 ? found[0] : null;
}

/**
 * { okres, town, hint } -> { okres, kraj, area, how }
 * how: 'named' | 'town' | 'search' | 'unknown'
 */
export function locate({ okres, town, hint }) {
  const named = okres ? okresInfo(okres) : null;
  if (named) return { ...named, how: 'named' };

  if (town) {
    // "Liptovský Ján - Starojánska", "Vysoké Tatry Tatranská Lomnica": whole name, then shorter
    const words = String(town).split(/[\s,]+/).filter(Boolean);
    for (let n = words.length; n >= 1; n--) {
      const hit = okresOfTown(words.slice(0, n).join(' '), hint);
      if (hit) return { ...hit, how: 'town' };
    }
  }
  const h = hint ? okresInfo(hint) : null;
  if (h) return { ...h, how: 'search' };
  return { okres: null, kraj: null, area: null, how: 'unknown' };
}
