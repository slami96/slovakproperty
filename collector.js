#!/usr/bin/env node
/**
 * collector.js — orchestrator
 *
 * Runs each source in sources/ (Nehnuteľnosti.sk, Bazoš.sk, Býval.sk), merges
 * the results against what we stored last time, and works out what is new,
 * what changed price, and what is gone.
 * Then build.js turns the result into the two small files the page reads
 * (public/data/inbox.json and all.json).
 *
 * Per-source isolation: if one source fails — or suddenly returns far fewer
 * listings than usual — its stored listings are left completely untouched
 * and the other sources still update. Without this, a Bazoš outage would
 * mark every Bazoš listing as "withdrawn".
 *
 * No npm dependencies. Needs Node 18+ (built-in fetch).
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as nehnutelnosti from './sources/nehnutelnosti.js';
import * as bazos from './sources/bazos.js';
import * as byval from './sources/byval.js';
import { writeView } from './build.js';

export const SOURCES = { nehnutelnosti, bazos, byval };

const IN_DIR = process.env.IN_DIR || './public/data';
const OUT_DIR = process.env.OUT_DIR || IN_DIR;
const KEEP_GONE_DAYS = 60;
// A source returning less than this share of what it had last time is
// treated as broken (markup change, partial outage), not as a sell-off.
const MIN_SHARE = 0.6;
// A listing we see for the first time but whose portal dates it older than
// this isn't new to the market — we just hadn't been able to see it
// (e.g. pages beyond an old page limit). It goes in quietly.
const BACKFILL_DAYS = 7;
// A portal that gives no dates but numbers its listings in order would go
// here (a listing numbered below ones we know is an old one resurfacing).
const SEQUENTIAL_IDS = new Set([]);
const numId = (id) => Number(String(id).replace(/\D+/g, '')) || 0;

const today = () => new Date().toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000);

async function loadJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { return fallback; }
}

async function saveJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 0));
}

/**
 * Pure merge step, kept separate so it can be tested without the network.
 *   previous     — stored listings by id
 *   collected    — this run's listings from the sources that worked
 *   ok           — Set of source names that worked
 *   classify     — (source, record) => 'removed' | 'aged' for listings not seen
 *   baselineDate — the first collection day ("older than our records")
 *   runAt        — this run's timestamp, stored on listings first seen now so
 *                  the page can tell two runs on the same day apart
 */
export function mergeRun({ previous, collected, ok, day, isFirstRun, classify, baselineDate, runAt }) {
  const next = {};
  const stats = {};
  const bump = (src, key) => {
    stats[src] ??= { active: 0, new: 0, priceChanges: 0, removed: 0, missing: 0, aged: 0, backfilled: 0 };
    stats[src][key]++;
  };

  const highest = {};
  for (const [id, r] of Object.entries(previous)) {
    if (SEQUENTIAL_IDS.has(r.source) && numId(id) > (highest[r.source] || 0)) highest[r.source] = numId(id);
  }

  for (const item of collected) {
    const old = previous[item.id];
    bump(item.source, 'active');

    if (!old) {
      const datedOld = item.postedOn && daysBetween(item.postedOn, day) > BACKFILL_DAYS;
      const numberedOld = !datedOld && highest[item.source] && numId(item.id) <= highest[item.source];
      const backfill = !isFirstRun && (datedOld || numberedOld);
      next[item.id] = {
        ...item,
        firstSeen: !backfill ? day : datedOld ? item.postedOn : (baselineDate || day),
        ...(runAt && !backfill ? { firstRun: runAt } : {}),
        lastSeen: day, status: 'active',
        priceHistory: [{ date: day, price: item.price }],
      };
      if (backfill) bump(item.source, 'backfilled');
      else if (!isFirstRun) bump(item.source, 'new');
      continue;
    }

    // A rewritten parser reading a different price is a parser change, not
    // the seller changing the price — restart the history instead.
    const reparsed = (old.pv ?? 1) !== (item.pv ?? 1);
    const changed = item.price != null && old.price !== item.price;
    let priceHistory = old.priceHistory ?? [{ date: old.firstSeen ?? day, price: old.price }];
    if (changed && reparsed) {
      priceHistory = [{ date: old.firstSeen ?? day, price: item.price }];
    } else if (changed) {
      priceHistory = [...priceHistory, { date: day, price: item.price }];
      bump(item.source, 'priceChanges');
    }

    next[item.id] = {
      ...item,
      firstSeen: old.firstSeen ?? day,
      lastSeen: day,
      status: 'active',
      priceHistory,
    };
  }

  // ---- stored but not seen this run ------------------------------------
  for (const [id, old] of Object.entries(previous)) {
    if (next[id]) continue;

    // A source that failed tells us nothing about its listings — keep them.
    const src = old.source || 'unknown';
    if (!ok.has(src)) { next[id] = old; continue; }

    if (old.status === 'removed' || old.status === 'aged') {
      if (daysBetween(old.removedOn ?? old.lastSeen, day) > KEEP_GONE_DAYS) continue;
      next[id] = old;
      continue;
    }

    const verdict = classify(src, old);
    if (verdict === 'aged') {
      next[id] = { ...old, status: 'aged', removedOn: day };
      bump(src, 'aged');
      continue;
    }
    // Portals' lists flicker, so one miss isn't proof.
    // Gone = missing on two different days.
    if (!old.missingSince) {
      next[id] = { ...old, missingSince: day };
      bump(src, 'missing');
    } else if (old.missingSince === day) {
      next[id] = old;
    } else {
      const { missingSince, ...rest } = old;
      next[id] = { ...rest, status: 'removed', removedOn: day };
      bump(src, 'removed');
    }
  }

  return { next, stats };
}

async function main() {
  const started = Date.now();
  const day = today();
  const cfg = JSON.parse(await readFile('./config.json', 'utf8'));
  const previous = await loadJson(`${IN_DIR}/listings.json`, {});
  const prevMeta = await loadJson(`${IN_DIR}/meta.json`, {});

  // Two schedules a day for safety; the second does nothing if the first ran.
  if (process.env.GITHUB_EVENT_NAME === 'schedule' && (prevMeta.lastRun || '').slice(0, 10) === day) {
    console.log(`Already collected today (${prevMeta.lastRun}) — nothing to do.`);
    return;
  }

  const enabled = cfg.sources?.length ? cfg.sources : Object.keys(SOURCES);
  console.log(`Run ${day} — sources: ${enabled.join(', ')}`);

  const usual = {};
  for (const l of Object.values(previous)) {
    if (l.status === 'active') usual[l.source] = (usual[l.source] || 0) + 1;
  }

  // ---- run each source independently -----------------------------------
  const collected = [];
  const ok = new Set();
  const failures = [];

  for (const name of enabled) {
    const mod = SOURCES[name];
    if (!mod) { console.error(`  ! unknown source "${name}", skipping`); continue; }

    console.log(`\n[${name}]`);
    try {
      const items = await mod.collect(cfg);
      if (!items.length) throw new Error('returned zero listings');
      const before = usual[name] || 0;
      if (before >= 200 && items.length < before * MIN_SHARE) {
        throw new Error(`only ${items.length} listings, ${before} last time — looks broken, not sold`);
      }
      collected.push(...items);
      ok.add(name);
      console.log(`  ${name}: ${items.length} listings`);
    } catch (err) {
      failures.push(`${name}: ${err.message}`);
      console.error(`  ! ${name} FAILED — ${err.message}`);
      console.error('  ! its stored listings will be left untouched');
    }
  }

  if (ok.size === 0) {
    throw new Error('every source failed — refusing to overwrite stored data');
  }

  // ---- merge against stored state --------------------------------------
  const isFirstRun = Object.keys(previous).length === 0;
  const classify = (src, rec) => SOURCES[src]?.classifyMissing?.(rec) ?? 'removed';
  const runAt = new Date().toISOString();
  const { next, stats } = mergeRun({ previous, collected, ok, day, isFirstRun, classify, baselineDate: prevMeta.baselineDate, runAt });

  // ---- write -----------------------------------------------------------
  const totals = Object.values(stats).reduce((a, s) => {
    for (const k of Object.keys(s)) a[k] = (a[k] || 0) + s[k];
    return a;
  }, {});

  const meta = {
    lastRun: runAt,
    durationSeconds: Math.round((Date.now() - started) / 1000),
    isFirstRun,
    baselineDate: isFirstRun ? day : prevMeta.baselineDate ?? day,
    activeCount: totals.active || 0,
    newCount: totals.new || 0,
    priceChanges: totals.priceChanges || 0,
    removedCount: totals.removed || 0,
    missingCount: totals.missing || 0,
    agedCount: totals.aged || 0,
    backfilledCount: totals.backfilled || 0,
    sources: [...ok],
    failures,
    perSource: stats,
    areas: Object.keys(cfg.areas || {}),
  };

  await saveJson(`${OUT_DIR}/listings.json`, next);
  await saveJson(`${OUT_DIR}/meta.json`, meta);
  const view = await writeView(OUT_DIR, next, meta, cfg);

  console.log('\n' + (isFirstRun
    ? `Baseline set: ${meta.activeCount} listings recorded.`
    : `Done: ${meta.newCount} new, ${meta.priceChanges} price changes, ${meta.removedCount} gone, ` +
      `${meta.missingCount} missing once (gone if missing again tomorrow), ` +
      `${meta.agedCount} aged out of the Bazoš/Býval windows, ${meta.backfilledCount} older ones filled in, ` +
      `${meta.activeCount} active.`));
  for (const [src, s] of Object.entries(stats)) {
    console.log(`  ${src}: ${s.active} active, ${s.new} new, ${s.priceChanges} price, ${s.removed} gone, ` +
      `${s.missing} missing once, ${s.aged} aged, ${s.backfilled} filled in`);
  }
  const shownNew = view.cards.filter((c) => !c.x && c.f === day).length;
  console.log(`  page: ${view.cards.length} cards, ${shownNew} new today after duplicates, junk and limits`);
  const p = view.placed;
  console.log(`  placed by: named okres ${p.named}, town ${p.town}, search page ${p.search}, unknown ${p.unknown}`);
  if (failures.length) console.log(`  failures: ${failures.join('; ')}`);
  console.log(`Took ${meta.durationSeconds}s`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    console.error(`\nFAILED: ${err.message}`);
    console.error('Nothing was written. Stored data is unchanged.');
    process.exit(1);
  });
}
