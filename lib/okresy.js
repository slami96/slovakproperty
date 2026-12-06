/**
 * lib/okresy.js — Slovakia's 79 okresy, their kraj, and which of your
 * mountain areas (oblasti) each one counts towards.
 *
 * The portals name the okres in different ways ("okres Poprad", "Poprad",
 * "Košice - okolie", "KOSICE-OKOLIE"); all of them fold to the same key.
 */

import { readFileSync } from 'node:fs';

const KRAJE = {
  'Bratislavský kraj': ['Bratislava I', 'Bratislava II', 'Bratislava III', 'Bratislava IV', 'Bratislava V',
    'Malacky', 'Pezinok', 'Senec'],
  'Trnavský kraj': ['Dunajská Streda', 'Galanta', 'Hlohovec', 'Piešťany', 'Senica', 'Skalica', 'Trnava'],
  'Trenčiansky kraj': ['Bánovce nad Bebravou', 'Ilava', 'Myjava', 'Nové Mesto nad Váhom', 'Partizánske',
    'Považská Bystrica', 'Prievidza', 'Púchov', 'Trenčín'],
  'Nitriansky kraj': ['Komárno', 'Levice', 'Nitra', 'Nové Zámky', 'Šaľa', 'Topoľčany', 'Zlaté Moravce'],
  'Žilinský kraj': ['Bytča', 'Čadca', 'Dolný Kubín', 'Kysucké Nové Mesto', 'Liptovský Mikuláš', 'Martin',
    'Námestovo', 'Ružomberok', 'Turčianske Teplice', 'Tvrdošín', 'Žilina'],
  'Banskobystrický kraj': ['Banská Bystrica', 'Banská Štiavnica', 'Brezno', 'Detva', 'Krupina', 'Lučenec',
    'Poltár', 'Revúca', 'Rimavská Sobota', 'Veľký Krtíš', 'Zvolen', 'Žarnovica', 'Žiar nad Hronom'],
  'Prešovský kraj': ['Bardejov', 'Humenné', 'Kežmarok', 'Levoča', 'Medzilaborce', 'Poprad', 'Prešov',
    'Sabinov', 'Snina', 'Stará Ľubovňa', 'Stropkov', 'Svidník', 'Vranov nad Topľou'],
  'Košický kraj': ['Gelnica', 'Košice I', 'Košice II', 'Košice III', 'Košice IV', 'Košice-okolie',
    'Michalovce', 'Rožňava', 'Sobrance', 'Spišská Nová Ves', 'Trebišov'],
};

/**
 * Your areas, from config.json ("areas"). Each okres belongs to exactly one,
 * so every listing lands in one place on the page. Edit config.json to widen
 * or narrow the search — the scrapers search exactly these okresy.
 */
let cfgAreas = null;
try {
  cfgAreas = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8')).areas;
} catch { /* fall back to the defaults below */ }
export const AREAS = cfgAreas || {
  'Vysoké Tatry': ['Poprad', 'Kežmarok', 'Tvrdošín'],
  'Nízke Tatry': ['Liptovský Mikuláš', 'Ružomberok', 'Brezno', 'Banská Bystrica'],
  'Malá Fatra': ['Žilina', 'Martin', 'Dolný Kubín', 'Turčianske Teplice'],
};

// "okres Liptovský Mikuláš" / "LIPTOVSKY-MIKULAS" / "Košice - okolie" -> "liptovskymikulas"
export const foldKey = (s) => (s || '').toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').replace(/^okres\s+/, '').replace(/[^a-z]/g, '');

const OKRES = new Map();      // foldKey -> { okres, kraj, area }
const AREA_OF = new Map();
for (const [area, list] of Object.entries(AREAS)) for (const o of list) AREA_OF.set(foldKey(o), area);
for (const [kraj, okresy] of Object.entries(KRAJE)) {
  for (const okres of okresy) {
    const k = foldKey(okres);
    OKRES.set(k, { okres, kraj, area: AREA_OF.get(k) || null });
  }
}
// short forms some portals use for the city districts
OKRES.set('bratislava', OKRES.get('bratislavai'));
OKRES.set('kosice', OKRES.get('kosicei'));

/** "okres Poprad" -> { okres: 'Poprad', kraj: 'Prešovský kraj', area: 'Vysoké Tatry' }, or null */
export function okresInfo(name) {
  const k = foldKey(name);
  if (!k) return null;
  return OKRES.get(k) || null;
}

/** all okresy of your areas, e.g. for building search URLs */
export const targetOkresy = () => Object.values(AREAS).flat();

/** "Liptovský Mikuláš" -> "liptovsky-mikulas" (the slug both portals use) */
export const slug = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
