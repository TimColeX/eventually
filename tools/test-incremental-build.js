#!/usr/bin/env node
/* Checks that the city-page build's INCREMENTAL fetch returns exactly what a FULL read
 * would, row for row and in the same order. See loadRows() in build-city-pages.js.
 *
 *   node tools/test-incremental-build.js
 *
 * No network: `fetch` is replaced by a small in-memory PostgREST that understands the
 * filters the build sends (eq/gt/gte/lt/lte/is/in, not., or=(…), and(…), select with
 * the event_sources embed, order, Range paging), including SQL's NULL rules — the
 * `status not in (…)` trap the build's comments describe is reproduced, not assumed.
 *
 * Each scenario: build once, change the database the ways real life does (edits,
 * cancellations, deletions, unpublishing, new events, moved dates, price changes, a
 * write that commits late, the window sliding forward), build again incrementally, and
 * compare with a full read of the same database at the same moment.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'city-pages-test-'));
process.env.CITY_PAGES_CACHE = path.join(tmp, 'rows.json');
const { loadRows, fetchStats } = require('./build-city-pages.js');

// ── Fake database ────────────────────────────────────────────────────────────
const H = 3600000, D = 24 * H;
const T1 = Date.parse('2026-12-01T00:30:00Z');
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', '+00:00');   // PostgREST's shape
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rnd() * a.length)];

let events = new Map(), sources = [];
function makeEvent(i, at, overrides = {}) {
  // Hour-rounded starts, so many events share a start_time and tie-breaking is exercised.
  const start = Math.round((at - 3 * D + rnd() * 400 * D) / H) * H;
  const long = rnd() < 0.05;
  const e = {
    // Mixed case and punctuation, so a locale-collated ORDER BY disagrees with JS ordering.
    event_id: pick(['tm_', 'feed-', 'Native_', 'Z7r']) + i,
    title: 'Event ' + i, city: pick(['Regina', 'Saskatoon', 'Toronto', 'London']),
    country: pick(['Canada', 'United Kingdom', null]),
    start_time: iso(start), end_time: rnd() < 0.3 ? null : iso(start + (long ? 30 * D : 3 * H)),
    category: pick(['music', 'sports', 'arts']), lat: 50 + rnd(), lon: -104 + rnd(),
    is_native: rnd() < 0.08, timezone: 'America/Regina', venue: 'V' + (i % 40), address: null,
    description: 'x'.repeat(100 + Math.floor(rnd() * 400)), image_url: null,
    created_at: iso(at - 30 * D), updated_at: iso(at - rnd() * 20 * D),
    moderation: rnd() < 0.95 ? 'approved' : 'pending', published: rnd() < 0.98,
    status: pick([null, null, 'onsale', 'offsale', rnd() < 0.2 ? 'cancelled' : 'onsale']),
    performers: null, organiser_name: null,
    ...overrides,
  };
  events.set(e.event_id, e);
  sources.push({ event_id: e.event_id, url: 'https://t/' + i, price: Math.floor(rnd() * 90), currency: 'CAD' });
  return e;
}
function seedDb(n) {
  events = new Map(); sources = []; seed = 42;
  for (let i = 0; i < n; i++) makeEvent(i, T1);
}

// ── Fake PostgREST ───────────────────────────────────────────────────────────
const TIME = new Set(['start_time', 'end_time', 'updated_at', 'created_at']);
function splitTop(s) {                       // split on commas outside () and ""
  const out = []; let depth = 0, q = false, cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { cur += ch; if (ch === '\\') { cur += s[++i]; } else if (ch === '"') q = false; continue; }
    if (ch === '"') { q = true; cur += ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
const unq = (v) => (v.startsWith('"') ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v);
const val = (col, v) => (TIME.has(col) ? Date.parse(v) : v === 'true' ? true : v === 'false' ? false : v);
const field = (row, col) => (row[col] == null ? null : TIME.has(col) ? Date.parse(row[col]) : row[col]);
const not3 = (x) => (x === null ? null : !x);
const and3 = (xs) => (xs.some((x) => x === false) ? false : xs.some((x) => x === null) ? null : true);
const or3 = (xs) => (xs.some((x) => x === true) ? true : xs.some((x) => x === null) ? null : false);

function cond(row, col, expr) {             // expr like "gte.2026…", "not.in.(a,b)", "is.null"
  let neg = false;
  if (expr.startsWith('not.')) { neg = true; expr = expr.slice(4); }
  const dot = expr.indexOf('.');
  const op = expr.slice(0, dot), raw = expr.slice(dot + 1);
  const x = field(row, col);
  let r;
  if (op === 'is') r = raw === 'null' ? x === null : x === (raw === 'true');
  else if (x === null) r = null;
  else if (op === 'in') r = splitTop(raw.slice(1, -1)).map((v) => val(col, unq(v))).includes(x);
  else {
    const v = val(col, raw);
    r = op === 'eq' ? x === v : op === 'gt' ? x > v : op === 'gte' ? x >= v : op === 'lt' ? x < v : op === 'lte' ? x <= v : undefined;
  }
  if (r === undefined) throw new Error('fake PostgREST: unknown op ' + op);
  return neg ? not3(r) : r;
}
function item(row, s) {                      // "col.op.val" | "and(…)" | "or(…)"
  if (s.startsWith('and(')) return and3(splitTop(s.slice(4, -1)).map((x) => item(row, x)));
  if (s.startsWith('or(')) return or3(splitTop(s.slice(3, -1)).map((x) => item(row, x)));
  const dot = s.indexOf('.');
  return cond(row, s.slice(0, dot), s.slice(dot + 1));
}
function project(row, select) {
  const out = {};
  for (const c of splitTop(select)) {
    const m = c.match(/^(\w+)\((.*)\)$/);
    if (m) {
      const cols = m[2].split(',');
      out[m[1]] = sources.filter((s) => s.event_id === row.event_id)
        .map((s) => Object.fromEntries(cols.map((k) => [k, s[k]])));
    } else {
      if (!(c in row)) throw Object.assign(new Error('42703'), { missingColumn: c });
      out[c] = row[c];
    }
  }
  return out;
}
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  const q = u.slice(u.indexOf('?') + 1).split('&').map((p) => {
    const i = p.indexOf('=');
    return [decodeURIComponent(p.slice(0, i)), decodeURIComponent(p.slice(i + 1))];
  });
  assert(u.includes('/rest/v1/events?'), 'unexpected URL ' + u);
  let select = '*', order = null;
  const preds = [];
  for (const [k, v] of q) {
    if (k === 'select') select = v;
    else if (k === 'order') order = v;
    else if (k === 'or') preds.push((r) => item(r, 'or' + v));
    else if (k === 'and') preds.push((r) => item(r, 'and' + v));
    else preds.push((r) => cond(r, k, v));
  }
  let rows = [...events.values()].filter((r) => preds.every((p) => p(r) === true));
  if (order) {
    const keys = order.split(',').map((o) => o.split('.')[0]);
    rows.sort((a, b) => {
      for (const k of keys) {
        const x = field(a, k), y = field(b, k);
        // Text sorts like a Postgres en_US collation (case- and punctuation-insensitive
        // first), NOT like JS — the build must not depend on the two agreeing.
        if (typeof x === 'string') { const c = x.localeCompare(y, 'en', { ignorePunctuation: true, sensitivity: 'base' }); if (c) return c; continue; }
        if (x < y) return -1;
        if (x > y) return 1;
      }
      return 0;
    });
  }
  const range = ((opts.headers || {}).Range || '').match(/^(\d+)-(\d+)$/);
  if (range) rows = rows.slice(+range[1], +range[2] + 1);
  const body = JSON.stringify(rows.map((r) => project(r, select)));
  return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body), headers: new Map() };
};

// ── Helpers ──────────────────────────────────────────────────────────────────
const quiet = async (fn) => {
  const log = console.log, warn = console.warn, lines = [];
  console.log = console.warn = (...a) => lines.push(a.join(' '));
  try { return { out: await fn(), lines }; } finally { console.log = log; console.warn = warn; }
};
async function run(now, opts) {
  const before = fetchStats.bytes;
  const { out, lines } = await quiet(() => loadRows(now, opts));
  return { ...out, bytes: fetchStats.bytes - before, mode: lines.join(' ') };
}
async function fullAt(now) {
  const saved = fs.existsSync(process.env.CITY_PAGES_CACHE) ? fs.readFileSync(process.env.CITY_PAGES_CACHE) : null;
  const r = await run(now, { forceFull: true });
  if (saved) fs.writeFileSync(process.env.CITY_PAGES_CACHE, saved); else fs.unlinkSync(process.env.CITY_PAGES_CACHE);
  return r;
}
const ids = (rs) => rs.map((r) => r.event_id);
function same(inc, full, label) {
  assert.deepStrictEqual(ids(inc.rows), ids(full.rows), label + ': main window ids/order differ');
  assert.deepStrictEqual(ids(inc.later), ids(full.later), label + ': native window ids/order differ');
  assert.deepStrictEqual(inc.rows, full.rows, label + ': main window row contents differ');
  assert.deepStrictEqual(inc.later, full.later, label + ': native window row contents differ');
}
let passed = 0;
async function scenario(name, fn) {
  fs.rmSync(process.env.CITY_PAGES_CACHE, { force: true });   // scenarios must not share a cache
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name + '\n    ' + e.message); process.exitCode = 1; }
}

// ── Scenarios ────────────────────────────────────────────────────────────────
(async () => {
  console.log('incremental city-page fetch:');

  await scenario('first run with no cache is a full read', async () => {
    seedDb(4000);
    const r = await run(T1);
    assert(/full read \(no usable cache\)/.test(r.mode), r.mode);
    assert(r.rows.length > 500 && r.later.length > 10, `implausible fixture: ${r.rows.length}/${r.later.length}`);
  });

  await scenario('8 hours of realistic change: incremental == full', async () => {
    seedDb(4000);
    const first = await run(T1);
    const T2 = T1 + 8 * H, bump = (e, at = T1 + 2 * H) => { e.updated_at = iso(at); };
    const live = () => [...events.values()];
    const inMain = first.rows.map((r) => events.get(r.event_id));

    inMain.slice(0, 50).forEach((e) => { e.title += ' (edited)'; bump(e); });          // edits
    inMain.slice(50, 80).forEach((e) => { e.status = 'cancelled'; bump(e); });         // cancelled
    inMain.slice(80, 90).forEach((e) => { e.published = false; bump(e); });            // unpublished
    inMain.slice(90, 95).forEach((e) => { e.moderation = 'rejected'; bump(e); });      // rejected
    inMain.slice(95, 135).forEach((e) => events.delete(e.event_id));                   // hard deletes
    for (let i = 0; i < 60; i++) makeEvent(100000 + i, T2, { updated_at: iso(T1 + 3 * H) }); // new
    inMain.slice(135, 145).forEach((e, i) => {                                         // moved dates
      e.start_time = iso(Date.parse(e.start_time) + (i % 2 ? 200 : 2) * D); bump(e);
    });
    inMain.slice(145, 165).forEach((e) => {                                            // price change:
      sources.find((s) => s.event_id === e.event_id).price += 5;                       // sync_event_ticket
      bump(e);                                                                         // bumps the event
    });
    // A write that STARTED before run 1 but committed after it — the overlap must catch it.
    inMain[170].title += ' (late commit)'; bump(inMain[170], T1 - 10 * 60000);
    // A pending event approved (old updated_at would hide it without the bump the trigger gives).
    const pend = live().find((e) => e.moderation === 'pending' && Date.parse(e.start_time) > T2 && Date.parse(e.start_time) < T2 + 80 * D);
    pend.moderation = 'approved'; pend.published = true; pend.status = null; bump(pend);

    // Nothing else is touched: events entering the window at the far end, natives crossing
    // from the 365-day window into the 90-day one, and events ending all happen by the clock.
    // Planted explicitly (old updated_at, so only the window logic can find them):
    for (let i = 0; i < 6; i++) {
      const at = Math.round((T1 + 90 * D + (i + 1) * H) / H) * H;      // inside (T1+90d, T2+90d]
      const e = makeEvent(300000 + i, T1, { is_native: i % 2 === 0, moderation: 'approved', published: true, status: null });
      e.start_time = iso(at); e.end_time = iso(at + 3 * H); e.updated_at = iso(T1 - 10 * D);
    }
    for (let i = 0; i < 3; i++) {                                       // ending by the clock
      const e = makeEvent(310000 + i, T1, { moderation: 'approved', published: true, status: null });
      e.start_time = iso(T1 + H); e.end_time = iso(T1 + 2 * H); e.updated_at = iso(T1 - 10 * D);
    }
    const entering = live().filter((e) => {
      const s = Date.parse(e.start_time);
      return s > T1 + 90 * D && s <= T2 + 90 * D;
    });
    assert(entering.length > 0, 'fixture has no event entering the window');

    const inc = await run(T2);
    assert(/incremental/.test(inc.mode), inc.mode);
    const full = await fullAt(T2);
    same(inc, full, 'after changes');
    assert(inc.rows.some((r) => r.title.endsWith('(late commit)')), 'late commit missed');
    // Everything should come from the change query itself; the by-id backfill is only a net.
    assert(/ 0 backfilled/.test(inc.mode), 'window-entry rows needed the backfill: ' + inc.mode);
    assert(inc.bytes < full.bytes * 0.35, `expected a big saving, got ${inc.bytes} vs ${full.bytes} bytes`);
    console.log(`    fetched ${(inc.bytes / 1024).toFixed(0)} KB incremental vs ${(full.bytes / 1024).toFixed(0)} KB full ` +
      `(${(100 - inc.bytes / full.bytes * 100).toFixed(0)}% less) on this fixture`);
  });

  await scenario('a run with nothing changed fetches ids only, and still equals full', async () => {
    seedDb(4000);
    await run(T1);
    const inc = await run(T1 + 8 * H);
    same(inc, await fullAt(T1 + 8 * H), 'no changes');
  });

  await scenario('three runs in a row stay equal to full (state carries forward)', async () => {
    seedDb(3000);
    await run(T1);
    for (let k = 1; k <= 3; k++) {
      const t = T1 + k * 8 * H;
      const victims = [...events.values()].filter((_, i) => i % (37 + k) === 0);
      victims.forEach((e, i) => { if (i % 3 === 0) events.delete(e.event_id); else { e.title += '*'; e.updated_at = iso(t - H); } });
      makeEvent(200000 + k, t, { updated_at: iso(t - H) });
      const inc = await run(t);
      assert(/incremental/.test(inc.mode), inc.mode);
      same(inc, await fullAt(t), 'run ' + k);
    }
  });

  await scenario('a cache dated in the future is not trusted', async () => {
    seedDb(2000);
    await run(T1 + 8 * H);
    const r = await run(T1);
    assert(/full read/.test(r.mode), r.mode);
  });

  await scenario('weekly refresh forces a full read', async () => {
    seedDb(2000);
    await run(T1);
    const r = await run(T1 + 8 * D);
    assert(/weekly refresh/.test(r.mode), r.mode);
  });

  await scenario('--full ignores the cache', async () => {
    seedDb(2000);
    await run(T1);
    const r = await run(T1 + H, { forceFull: true });
    assert(/full read \(--full\)/.test(r.mode), r.mode);
  });

  await scenario('a corrupt or foreign cache file falls back to a full read', async () => {
    seedDb(2000);
    fs.writeFileSync(process.env.CITY_PAGES_CACHE, '{"signature":"something else","rows":[],"later":[]}');
    assert(/no usable cache/.test((await run(T1)).mode));
    fs.writeFileSync(process.env.CITY_PAGES_CACHE, 'not json');
    assert(/no usable cache/.test((await run(T1)).mode));
  });

  await scenario('an empty id list against a full cache is distrusted', async () => {
    seedDb(4000);
    await run(T1);
    const backup = events;
    events = new Map();                      // the database "has a bad moment"
    const r = await run(T1 + 8 * H);
    events = backup;
    assert(/id list came back empty/.test(r.mode) && /full read/.test(r.mode), r.mode);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(process.exitCode ? 'FAILED' : `all ${passed} passed`);
})();
