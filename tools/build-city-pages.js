#!/usr/bin/env node
/* Eventually — static city page generator.
 *
 * WHY THIS EXISTS: the app draws 15,000 events on a <canvas>, so a crawler fetching
 * eventually-app.com sees ~500 characters of UI chrome and no events at all. That means
 * nothing to index (no search traffic) and nothing for AdSense to match ads against.
 * These generated pages are plain HTML containing the events as real text — a front door
 * for people still on Google, handing them to the globe once they arrive.
 *
 * The app itself is untouched: these are additional files beside index.html.
 *
 * Usage:
 *   node tools/build-city-pages.js --list          # analyse only, print the shortlist
 *   node tools/build-city-pages.js --list --top=80 # longer shortlist
 *   node tools/build-city-pages.js                 # write pages + sitemap
 *   node tools/build-city-pages.js --full          # same, ignoring the row cache (see loadRows)
 *
 * The anon key is the same public key already shipped in the frontend — it grants
 * read-only access to approved events, so it is safe in CI.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const SUPABASE = 'https://gpsetmqivzchlvyrcgld.supabase.co';
const ANON = process.env.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imdwc2V0bXFpdnpjaGx2eXJjZ2xkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI1MDM2NzcsImV4cCI6MjA5ODA3OTY3N30.a0BB-FQDh5NKFvgxeSgJ3YmeN_HYOWGLOJza29wW8KI';

/* The key BAKED INTO the generated pages, for the EventCast player's own fetch.
 *
 * ⚠️ DELIBERATELY NOT `ANON` ABOVE, even though today they hold the same string. `ANON`
 * reads `process.env.SUPABASE_ANON_KEY`, and whatever is in that variable at build time
 * would be written into HTML and committed to a PUBLIC repository. One day someone pastes
 * a service key into that secret to debug an ingest and the leak is permanent and
 * public-facing. A literal cannot be poisoned by a mis-set environment variable.
 *
 * This key is the publishable one already shipped to every browser in config.js: it
 * identifies the project and grants nothing — every table is behind row-level security,
 * and `eventcasts` only exposes rows an organiser approved for publication (167). */
const PUBLIC_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imdwc2V0bXFpdnpjaGx2eXJjZ2xkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI1MDM2NzcsImV4cCI6MjA5ODA3OTY3N30.a0BB-FQDh5NKFvgxeSgJ3YmeN_HYOWGLOJza29wW8KI';

const SITE = 'https://eventually-app.com';
// The "Post live updates" perk in each page's organiser section. Off while live updates
// aren't being promoted (owner, 2026-09-19); flip to put the line back.
const LIVE_UPDATES_PROMO = false;
// Where to write. Two different layouts have to work:
// The repo root IS the deployable site, here and in CI.
//
// This used to write into `Eventually-site/` whenever that folder existed, from the
// era when the site was uploaded from a staging copy. That copy is now gitignored
// and retired, but it still sits in the working tree — so every LOCAL build wrote
// 110 pages into a dead directory and silently changed nothing, while CI (a fresh
// checkout, where the folder does not exist) wrote to the right place. A build that
// reports success and edits nothing is worse than one that fails.
const OUT_ROOT = path.join(__dirname, '..');
const MIN_EVENTS = 10;        // DISTINCT events — see titleKey/qualifies below
const MIN_VENUES = 3;         // distinct locations — guards against one venue faking a "city"
const DAYS_AHEAD = 90;
/* AN ORGANISER'S OWN EVENT GETS ITS PAGE HOWEVER FAR AHEAD IT IS (up to the 365 days the
   publish form allows). DAYS_AHEAD is right for a CITY page — a landing page listing the
   next three months — and was wrong for an event page, which is the organiser's link and
   QR. Found 2026-11-14: Love Jazz was moved to 13 Feb (92 days out), fell out of the
   build, so "Link & QR" said "built a few times a day" about a page that would never be
   built — while the page from its OLD date stayed online saying 5 December. Anyone who
   publishes early, the people most likely to want a link early, got nothing until 90
   days before. These rows make native event pages and native.json only; they are never
   listed on, or counted by, a city page. */
const NATIVE_DAYS_AHEAD = 365;
const MAX_LISTED = 40;        // events shown per page

// ── City name cleanup ────────────────────────────────────────────────────────
// Provider data is messy: the same city appears under several names, some rows carry a
// postal district rather than a city, and non-ASCII names need real transliteration or
// the URLs come out unusable. Left uncorrected these produce duplicate pages competing
// for the same search term — exactly what Google penalises.
const ALIASES = new Map(Object.entries({
  'méxico': 'Mexico City', 'ciudad de méxico': 'Mexico City', 'mexico': 'Mexico City',
  'cdmx': 'Mexico City', 'i̇stanbul': 'Istanbul', 'istanbul': 'Istanbul',
  'københavn': 'Copenhagen', 'kobenhavn': 'Copenhagen', 'copenhague': 'Copenhagen',
  'wien': 'Vienna', 'münchen': 'Munich', 'köln': 'Cologne', 'praha': 'Prague',
  'warszawa': 'Warsaw', 'lisboa': 'Lisbon', 'roma': 'Rome', 'milano': 'Milan',
  'firenze': 'Florence', 'napoli': 'Naples', 'torino': 'Turin', 'genève': 'Geneva',
  'zürich': 'Zurich', 'gothenburg': 'Göteborg', 'den haag': 'The Hague',
  "'s-gravenhage": 'The Hague', 'antwerpen': 'Antwerp', 'bruxelles': 'Brussels',
  'brussel': 'Brussels', 'sevilla': 'Seville', 'a coruña': 'A Coruna',
}));

function cleanCity(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // Drop a trailing postal-district marker — a letter ("København V") or a number
  // ("Praha 9", "Praha 1", "Wien 3"). Without this, one city fragments into several
  // pages that then compete with each other for the same search term.
  s = s.replace(/^(.{4,}?)\s+(?:[A-ZÆØÅÄÖÜ]|\d{1,2})$/u, '$1');
  // Drop a trailing bracketed qualifier: "Dublin (City Centre)"
  s = s.replace(/\s*\([^)]*\)\s*$/, '').trim();
  const alias = ALIASES.get(s.toLowerCase());
  return alias || s;
}

// Country data arrives as both names and 2-letter codes (older ingests used codes), which
// splits one city across two entries and forces a needless country suffix in the URL.
const COUNTRY_NAMES = new Map(Object.entries({
  CA: 'Canada', US: 'United States Of America', GB: 'Great Britain', IE: 'Ireland',
  AU: 'Australia', NZ: 'New Zealand', MX: 'Mexico', DE: 'Germany', ES: 'Spain',
  NL: 'Netherlands', SE: 'Sweden', NO: 'Norway', DK: 'Denmark', FI: 'Finland',
  AT: 'Austria', PL: 'Poland', BE: 'Belgium', CH: 'Switzerland', PT: 'Portugal',
  IT: 'Italy', TR: 'Turkey', CZ: 'Czech Republic', GR: 'Greece', ZA: 'South Africa',
  AE: 'United Arab Emirates', BR: 'Brazil', PE: 'Peru', SA: 'Saudi Arabia',
}));
// Short, stable suffix for disambiguating cities that share a name (London GB vs London CA).
/* ⚠️ KEYED BY COUNTRY NAME, SO IT MUST KNOW EVERY NAME WE STORE.
 *
 * 121 renamed "United States Of America" → "United States" and "Great Britain" →
 * "United Kingdom". This map still held only the old spellings, so both new names
 * missed it and fell through to `slugify(country).slice(0, 3)` — which is **"uni"
 * for both**. Birmingham UK and Birmingham US then wanted the same slug, and one
 * silently overwrote the other: `birmingham-uni` was built containing 20 United
 * States events and no British ones at all. The same collision hit Bristol,
 * Cambridge, Lincoln, London, Oxford, Richmond, York and Washington.
 *
 * Both spellings are kept. The old ones cost nothing and mean a database that has
 * not been normalised yet still gets correct slugs. */
const COUNTRY_SLUGS = new Map(Object.entries({
  'united states': 'us', 'united kingdom': 'uk',      // canonical, post-121
  'canada': 'ca', 'united states of america': 'us', 'great britain': 'uk', 'ireland': 'ie',
  'australia': 'au', 'new zealand': 'nz', 'mexico': 'mx', 'germany': 'de', 'spain': 'es',
  'netherlands': 'nl', 'sweden': 'se', 'norway': 'no', 'denmark': 'dk', 'finland': 'fi',
  'austria': 'at', 'poland': 'pl', 'belgium': 'be', 'switzerland': 'ch', 'portugal': 'pt',
  'italy': 'it', 'turkey': 'tr', 'czech republic': 'cz', 'greece': 'gr', 'south africa': 'za',
}));
function cleanCountry(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return COUNTRY_NAMES.get(s.toUpperCase()) || s;
}

function slugify(city) {
  return String(city)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')   // strip accents
    .replace(/ı/g, 'i').replace(/İ/g, 'i')
    .replace(/ø/gi, 'o').replace(/æ/gi, 'ae').replace(/å/gi, 'a')
    .replace(/ß/g, 'ss').replace(/đ/gi, 'd').replace(/ł/gi, 'l')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/* Titles arrive pre-mangled from the providers and it shows on the page:
 *   "Ocean&apos;s Edge"     -> esc() escapes the & again -> "Ocean&amp;apos;s Edge"
 *   "Edge \- Book Talk"     -> an iCal backslash escape that was never unescaped
 * Decode first, then esc() re-escapes correctly exactly once. */
const ENTITIES = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>', nbsp: ' ', ndash: '–', mdash: '—', hellip: '…' };
function cleanTitle(raw) {
  return String(raw == null ? '' : raw)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => (name.toLowerCase() in ENTITIES ? ENTITIES[name.toLowerCase()] : m))
    .replace(/\\([-.,;:'"])/g, '$1')     // stray iCal-style escapes
    .replace(/\s+/g, ' ')
    .trim();
}

/* AN OFFER IS EMITTED ONLY WHEN IT CAN BE COMPLETE AND TRUE.
 *
 * Search Console flagged three non-critical issues — missing `price`,
 * `priceCurrency` and `validFrom` in "offers" — and this is where they came from:
 * an Offer was written whenever there was a ticket LINK, and most event_sources
 * carry no price at all. So the great majority of pages published an Offer whose
 * only field was a url, which is exactly the shape Google complains about.
 *
 * A partial Offer buys nothing: Google's Event rich result does not require
 * offers, so omitting it is strictly better than publishing an incomplete one.
 * The ticket link is still on the page as a real anchor either way.
 *
 * Three rules, each of which was a wrong answer before:
 *
 *  1. NO `|| 'USD'`. The old default was a guess. The build emits 370 USD and 43
 *     CAD offers, so the first Canadian event to carry a price would have been
 *     published in the wrong currency — a factual error about money.
 *  2. PRICE MUST BE > 0. Providers use 0 for "unknown", not "free". In schema.org
 *     a price of 0 states the event costs nothing to attend, so passing that
 *     through would tell a reader a ticketed gig is free entry. Unknown is
 *     unknown: emit nothing.
 *  3. `validFrom` IS OUR LISTING DATE. It is the one thing about this offer we
 *     can state truthfully — when the offer became available here. We do not know
 *     when the seller opened sales, so we do not claim to.
 *
 * Both templates call this, so the two can never drift apart again — they already
 * had two copies of the same broken rule. */
/* WHO TO CREDIT — and why only this one column will do.
 *
 * Search Console asks for schema.org `organizer`. There were two columns that
 * looked like the answer and neither was:
 *
 *   * `event_sources.organizer` on IMPORTED rows is provider junk. The live values
 *     include 'MONDIAL PRICE 1', 'MONDIAL PRICE 2' and 'PROMOTED BY VENUE' — price
 *     tiers and status strings — plus bare venue names. Publishing those would put
 *     nonsense in Google's index to satisfy an optional field.
 *   * The same column on NATIVE rows held the organiser's email USERNAME
 *     ('rotimialade', 'modupeoo'), written by src/auth.js on every publish. Nobody
 *     consented to that being on a public page. 105 cleared it; auth.js stopped
 *     writing it; and it must never be published from here.
 *
 * `events.organiser_name` (106) is different in the only way that matters: an
 * organiser typed it into a field labelled "shown publicly on your event page".
 * That is consent. Null means they left it blank, and then no `organizer` is
 * emitted at all — which is what every page did before this existed. */
function organizerFor(e) {
  const name = String(e.organiser_name || '').trim();
  return name ? { '@type': 'Organization', name } : undefined;
}

function offerFor(e, url) {
  const srcs = Array.isArray(e.event_sources) ? e.event_sources : [];
  const priced = srcs.find((s) => s && s.currency && s.price != null
    && Number.isFinite(Number(s.price)) && Number(s.price) > 0);
  if (!url || !priced) return undefined;
  const offer = {
    '@type': 'Offer',
    url,
    price: String(Number(priced.price)),
    priceCurrency: priced.currency,
    availability: 'https://schema.org/InStock',
  };
  if (e.created_at) offer.validFrom = e.created_at;
  return offer;
}

/* Print the time AT THE VENUE.
 *
 * This used to call toLocaleTimeString with no timeZone, so it formatted in
 * whatever zone the build machine ran in — UTC on the GitHub Action. An Adelaide
 * gig at 19:00 local was published as "9:30", which is worse than no page: a
 * reader who trusts it misses the event. Every event now carries an IANA zone,
 * so use it, and fall back to UTC (labelled) only if one is somehow missing. */
function fmtWhen(iso, zone) {
  const d = new Date(iso);
  const tz = zone || 'UTC';
  try {
    const day = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(d);
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(d);
    return day + ' · ' + time;
  } catch {
    return d.toUTCString().slice(0, 16) + ' · ' + d.toUTCString().slice(17, 22) + ' UTC';
  }
};

// ── Data ─────────────────────────────────────────────────────────────────────
/* THE PAGE CAP — a runaway guard, not a budget.
 *
 * It was 30 pages x 1,000 = 30,000 rows while the 90-day window held 48,485 events, so a
 * build saw 62% of it: the nearest two-thirds by start_time, with no idea the rest existed.
 * City counts were understated, and a city whose events sat near the cut-off appeared and
 * disappeared between builds for no visible reason. Three pages moved on exactly that
 * boundary while the cancelled-event filter was being added, and the filter was blamed first.
 *
 * Raised to 100 (100,000 rows) on 2026-10-02. ⚠️ Measured before raising it, because deep
 * OFFSET paging is usually the thing that falls over: it does not here. Page 0 took 750 ms
 * and page 47 (offset 47,000) took 391 ms — flat, not degrading — so the whole window costs
 * about 20 seconds. If that ever changes, switch to keyset paging on (start_time, event_id)
 * rather than lowering the cap and going back to a partial view.
 *
 * The loop still stops as soon as a short page arrives, so the cap costs nothing in the
 * normal case. It exists only so a broken filter cannot spin forever — and if it is ever
 * reached again, the warning says so out loud instead of quietly truncating. */
const MAX_PAGES = 100;
// What this run pulled from Supabase, printed at the end so the egress saving is visible
// in the Action log rather than inferred. Counts the decoded body, i.e. an upper bound on
// the wire size if the response was compressed.
const fetchStats = { requests: 0, bytes: 0 };
async function fetchAll(select, filter) {
  const out = [];
  let truncated = true;
  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * 1000;
    let r, body = '', err = null;
    /* RETRY A TIMEOUT, NOT A MISTAKE.
       The 06:19 run on 2026-10-07 died on `events fetch 500 {"code":"57014" …
       canceling statement due to statement timeout}` — ONE slow page out of fifty took
       the whole rebuild down, and the 15:42 run then succeeded with no change. The same
       instance variance that makes the globe's cold call cancel.
       ⚠️ ONLY a 5xx or a statement timeout is retried. A 400/42703 is a MISSING COLUMN,
       which fetchWithOptional below must still see immediately — retrying that would
       just be three identical failures and a slower build. */
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((s) => setTimeout(s, 2000 * attempt));   // 2s, then 4s
      r = await fetch(`${SUPABASE}/rest/v1/events?select=${select}&${filter}`, {
        headers: { apikey: ANON, Authorization: 'Bearer ' + ANON, Range: `${from}-${from + 999}`, 'Range-Unit': 'items' },
      });
      if (r.ok) { err = null; break; }
      /* Carry the status and body, because fetchWithOptional has to tell a missing column
         (400 / 42703) from a timeout. It used to catch everything alike. */
      body = await r.text().catch(() => '');
      err = new Error('events fetch ' + r.status + ' ' + body.slice(0, 200));
      err.status = r.status;
      err.pgCode = (body.match(/"code":"([^"]+)"/) || [, ''])[1];
      const transient = r.status >= 500 || err.pgCode === '57014';
      if (!transient) break;
      console.warn(`   page ${page} failed (${r.status} ${err.pgCode}) — retrying`);
    }
    if (err) throw err;
    const text = await r.text();
    fetchStats.requests++;
    fetchStats.bytes += Buffer.byteLength(text);
    const batch = JSON.parse(text);
    out.push(...batch);
    if (batch.length < 1000) { truncated = false; break; }
  }
  if (truncated) {
    console.warn(`⚠️  TRUNCATED at ${out.length} rows (${MAX_PAGES} pages). There are more upcoming ` +
      `events than this build can see, so city counts are understated and marginal cities will ` +
      `flicker between builds. Raise MAX_PAGES to take the whole window.`);
  }
  return out;
}

/* OPTIONAL COLUMNS — ones that arrive with a migration the owner runs by hand.
 *
 * Asking PostgREST for a column that doesn't exist yet is a 400, which would fail
 * the whole rebuild — and this runs on a 4-hourly cron, so a generator pushed
 * before its SQL would take the city pages down until someone noticed. `performers`
 * (80_event_performers.sql) already needed that guard; `organiser_name` (106) is the
 * second, which is what turned it into a list.
 *
 * The old version dropped ALL the optional columns on any failure. With two of them
 * that is wrong: a missing `organiser_name` would also throw away `performers`,
 * silently stripping performer data from 3,152 items until someone ran the SQL. So
 * on failure each column is probed once and only the absent ones are dropped.
 *
 * The probe is a one-row request, and it only happens on the failure path — the
 * normal case is a single fetch, exactly as before. */
async function fetchWithOptional(select, optional, filter) {
  const withAll = optional.length ? select + ',' + optional.join(',') : select;
  try { return await fetchAll(withAll, filter); }
  catch (e) {
    /* ONLY a missing column may take the probe path. This used to be a bare `catch`, so a
       timeout on any one page was read as "a column is missing" — and because the probe
       below dropped a column whenever its one-row request failed for ANY reason, a second
       transient failure would strip `performers` or `organiser_name` from every page and
       the build would still report success. PostgREST is specific about this: an unknown
       column is 400 with code 42703, and nothing else is. Raising MAX_PAGES to cover the
       whole window means ~49 requests instead of 30, so the odds of a transient failure
       went up and this had to stop being a guess. */
    if (e.status !== 400 || e.pgCode !== '42703') throw e;
  }

  const present = [];
  for (const col of optional) {
    const r = await fetch(`${SUPABASE}/rest/v1/events?select=${col}&limit=1`, {
      headers: { apikey: ANON, Authorization: 'Bearer ' + ANON },
    }).catch(() => null);
    if (r && r.ok) { present.push(col); continue; }
    // Absent is 42703. Anything else is a bad moment, not a missing migration — keep the
    // column and let the refetch fail loudly rather than silently publishing without it.
    const body = r ? await r.text().catch(() => '') : '';
    if (r && r.status === 400 && /42703/.test(body)) {
      console.warn(`[build] column "${col}" is not in the database yet — skipping it. Run its migration.`);
    } else {
      console.warn(`[build] could not check column "${col}" (${r ? r.status : 'network'}) — keeping it.`);
      present.push(col);
    }
  }
  return fetchAll(present.length ? select + ',' + present.join(',') : select, filter);
}

/* ---------------------------------------------------------------------------
 * INCREMENTAL FETCH — WHY THE BUILD NO LONGER RE-READS THE WHOLE TABLE
 *
 * 🔑 COST, NOT SPEED. A full read is ~60,000 rows, 15–21 MB a run (see city-pages.yml),
 * and most of the free plan's 5 GB egress. Almost none of it has changed since the
 * previous run eight hours earlier. So the previous run's rows are kept (the Action
 * restores them with actions/cache; locally they sit in .cache/) and this run fetches:
 *
 *   1. IDS ONLY for everything that qualifies now — about 20 bytes a row instead of ~300.
 *      This is what drops a row that was deleted, cancelled, unpublished or has ended:
 *      it simply isn't in the list any more. Nothing else has to detect deletions.
 *   2. FULL ROWS only where `updated_at` moved since the last run, or the row has just
 *      come into the window (start_time beyond the previous run's horizon).
 *   3. FULL ROWS for any listed id still unaccounted for. Should be none; it is the net
 *      that makes the result equal to a full read even if 2 missed something.
 *
 * 🔑 WHY `updated_at` IS TRUSTWORTHY HERE: trg_events_geo stamps it on EVERY update to
 * an event, and every insert/update/delete on event_sources runs sync_event_ticket(),
 * which UPDATEs the parent event — so a price or ticket-link change bumps it too.
 *
 * ⚠️ THE OVERLAP: `updated_at` is the transaction's START time, so a write that began
 * before this run and committed after it would look older than the watermark next time.
 * Each run re-reads the 30 minutes before the previous one started; the ingest takes ~90 s.
 *
 * ⚠️ WHAT LIMITS THE SAVING: the ingest currently rewrites ~6,000 events every four hours
 * whether or not anything changed (measured in the 2026-11-02 dump), and each rewrite
 * bumps `updated_at`. So step 2 still returns ~12,000 rows a run. If the ingest skipped
 * unchanged rows, it would be a few hundred. That fix belongs in the ingest, not here.
 *
 * 🛟 SAFETY: a full read still happens when there is no cache, when the columns or
 * windows changed (SIGNATURE), every FULL_REFRESH_DAYS regardless, on --full, or if the
 * id list comes back empty against a populated cache (a bad moment, not a real wipe).
 * tools/test-incremental-build.js checks that incremental == full on the same data.
 * --------------------------------------------------------------------------- */
const CACHE_FILE = process.env.CITY_PAGES_CACHE || path.join(OUT_ROOT, '.cache', 'city-pages-rows.json');
const FULL_REFRESH_DAYS = 7;
const OVERLAP_MS = 30 * 60000;

// One place for the qualifying filters, so the id list, the delta and a full read can
// never disagree about which rows belong. Same `now` for every query in a run.
function windowFilters(nowMs) {
  const now = new Date(nowMs).toISOString();
  const dayAgo = new Date(nowMs - 86400000).toISOString();
  const to = new Date(nowMs + DAYS_AHEAD * 86400000).toISOString();
  const toNative = new Date(nowMs + NATIVE_DAYS_AHEAD * 86400000).toISOString();
  const base = `moderation=eq.approved&published=not.is.false&or=(status.is.null,status.not.in.(cancelled,canceled))`;
  return {
    to, toNative,
    /* A CANCELLED EVENT MUST NOT KEEP A SEARCH-INDEXED PAGE. 719 upcoming events were
       marked cancelled on 2026-10-01 and every one of them still had a page inviting a
       crawler and a reader to it. `status` has been stored since 81_event_changes.sql.
       🔴 The filter has to be the `or=` form. `status=not.in.(cancelled,canceled)` looks
       equivalent and is not: `status` is NULL for 8,715 upcoming events (the importer only
       writes it for Ticketmaster) and NULL NOT IN (...) is NULL, not true, so the naive
       form silently drops every one of them. Measured: baseline 61,089 rows, correct
       filter 60,370 (= 61,089 − 719), naive filter 51,655 — short by exactly the 8,715
       NULLs. 128_hide_cancelled.sql carries the same trap in SQL.

       🔴 AN EVENT THAT HAS STARTED IS NOT OVER, AND DROPPING IT HERE BREAKS TWO THINGS.
       This used to be a bare `start_time=gte.${now}`, so the moment an event began it
       fell out of the build — and that has two consequences nobody would guess from
       reading this line:
         1. It leaves `events/native.json`, which is the ONLY index `src/share.js` can
            resolve a page URL from. So "Link & QR" answers *"your page is built a few
            times a day"* about a page that is live and returning 200 — the organiser is
            told their page does not exist while they are looking at it.
         2. Its page stops being REGENERATED. The file lingers exactly as it was last
            built, so nothing shipped afterwards reaches it. That is why a Test Event
            page was still showing the EventCast transcript two versions after it was
            removed.
       Both happen precisely when an organiser most wants to share the link: while the
       thing is actually on.
       ⚠️ 24-HOUR BOUND, for the same reason as `176` on the globe: without it every
       month-long exhibition is rebuilt into the index forever. Same rule, same bound —
       keep the two in step. */
    main: base
      + `&or=(start_time.gte.${now},and(end_time.gt.${now},start_time.gte.${dayAgo}))`
      + `&start_time=lte.${to}`,
    /* NATIVE EVENTS BEYOND DAYS_AHEAD — see NATIVE_DAYS_AHEAD. Same approval / published /
       not-cancelled rules as above, so an event never gets a page here that it would be
       refused there. */
    native: base + `&is_native=eq.true&start_time=gt.${to}&start_time=lte.${toNative}`,
  };
}

/* ORDER BY start_time, event_id — not start_time alone. Offset paging over a non-unique
   sort key is allowed to skip or repeat rows across page boundaries (dozens of events
   share a start time), and the incremental merge has to reproduce the full read's order
   exactly or pages would reshuffle — and re-commit — on every run. */
const ORDER = '&order=start_time.asc,event_id.asc';
const byStart = (a, b) =>
  (Date.parse(a.start_time) - Date.parse(b.start_time)) || (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0);

function readCache(signature) {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    return c && c.signature === signature && Array.isArray(c.rows) && Array.isArray(c.later) ? c : null;
  } catch { return null; }
}

// PostgREST `in.(…)` list, with every id quoted so a comma or bracket in one can't split it.
const inList = (ids) => '(' + ids.map((id) => '"' + String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(',') + ')';

async function loadRows(nowMs, { forceFull = false } = {}) {
  const COLS = 'event_id,title,city,country,start_time,end_time,category,lat,lon,is_native,timezone,venue,address,description,image_url,created_at,event_sources(url,price,currency)';
  const OPTIONAL = ['performers', 'organiser_name'];   // each needs its migration run — see fetchWithOptional
  const signature = JSON.stringify({ v: 1, COLS, OPTIONAL, DAYS_AHEAD, NATIVE_DAYS_AHEAD, ORDER });
  const f = windowFilters(nowMs);
  const startBytes = fetchStats.bytes;
  const cache = forceFull ? null : readCache(signature);

  let rows, later, mode, fullAt;
  // Also distrust a cache from the future (a clock change, a copied file): its watermark
  // would hide every change made between "now" and then.
  const stale = cache && (nowMs - Date.parse(cache.fullAt) > FULL_REFRESH_DAYS * 86400000 ||
    Date.parse(cache.syncedAt) > nowMs);

  if (cache && !stale) {
    const since = new Date(Date.parse(cache.syncedAt) - OVERLAP_MS).toISOString();
    const [idsMain, idsNative] = await Promise.all([
      fetchAll('event_id', f.main + ORDER), fetchAll('event_id', f.native + ORDER),
    ]);
    if (!idsMain.length && cache.rows.length) {   // the 90-day window is never really empty
      console.warn('⚠️  id list came back empty against a populated cache — doing a full read instead.');
    } else {
      const [dMain, dNative] = await Promise.all([
        fetchWithOptional(COLS, OPTIONAL, f.main + `&or=(updated_at.gt.${since},start_time.gt.${cache.to})` + ORDER),
        fetchWithOptional(COLS, OPTIONAL, f.native + `&or=(updated_at.gt.${since},start_time.gt.${cache.toNative})` + ORDER),
      ]);
      // A row can move between the two windows (a native event coming within 90 days), so
      // the cached rows are pooled before being reassigned by the current id lists.
      const known = new Map();
      for (const e of cache.rows.concat(cache.later)) known.set(e.event_id, e);
      for (const e of dMain.concat(dNative)) known.set(e.event_id, e);
      const missing = idsMain.concat(idsNative).map((x) => x.event_id).filter((id) => !known.has(id));
      for (let i = 0; i < missing.length; i += 100) {
        const chunk = missing.slice(i, i + 100);
        const got = await fetchWithOptional(COLS, OPTIONAL, `event_id=in.${encodeURIComponent(inList(chunk))}`);
        for (const e of got) known.set(e.event_id, e);
      }
      // Anything still unknown was deleted between the two queries — drop it, as a full read would.
      const pick = (ids) => ids.map((x) => known.get(x.event_id)).filter(Boolean).sort(byStart);
      rows = pick(idsMain);
      later = pick(idsNative);
      const net = rows.length + later.length - cache.rows.length - cache.later.length;
      mode = `incremental — ${dMain.length + dNative.length} changed or new, ${missing.length} backfilled, ` +
        `${net >= 0 ? '+' : ''}${net} rows since last run`;
      fullAt = cache.fullAt;
    }
  }

  if (!rows) {
    [rows, later] = await Promise.all([
      fetchWithOptional(COLS, OPTIONAL, f.main + ORDER),
      fetchWithOptional(COLS, OPTIONAL, f.native + ORDER),
    ]);
    /* Re-sorted here too, so both paths share ONE ordering. Postgres orders event_id by
       the database collation, which needn't agree with a JS comparison on `-` vs `_` —
       and if the two paths tie-broke differently, pages would flip on every switch
       between a full and an incremental run. The server ORDER only keeps paging stable. */
    rows.sort(byStart);
    later.sort(byStart);
    mode = 'full read' + (forceFull ? ' (--full)' : !cache ? ' (no usable cache)' : stale ? (Date.parse(cache.syncedAt) > nowMs ? ' (cache dated in the future)' : ' (weekly refresh)') : '');
    fullAt = new Date(nowMs).toISOString();
  }

  // Saved BEFORE analyse() touches anything: it rewrites titles and tags rows in place.
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify({
    signature, fullAt, syncedAt: new Date(nowMs).toISOString(), to: f.to, toNative: f.toNative, rows, later,
  }));
  console.log(`Fetched events: ${mode}. ${rows.length + later.length} rows, ` +
    `${((fetchStats.bytes - startBytes) / 1048576).toFixed(1)} MB from Supabase.`);
  return { rows, later };
}

/* ---------------------------------------------------------------------------
 * THE GLOBE'S SNAPSHOT, WRITTEN AS A STATIC FILE
 *
 * 🔑 WHY THIS EXISTS, AND IT IS NOT A PERFORMANCE TWEAK. On 2026-10-18 Supabase
 * emailed that the org had blown its free-plan egress quota (5 GB; 5.94 GB used with a
 * week of the cycle left, ~270 MB/day). Measured: the app asks `events_in_view` for the
 * whole world on EVERY boot — 3,000 rows, 1,127 KB of JSON, **313 KB gzipped on the
 * wire, per visitor**. At the observed rate that is ~185 MB a day: essentially the
 * entire overage, paid again for every single visit, for a payload that is the same for
 * everyone and changes slowly.
 *
 * So the build writes it once, here, and the app loads it from GitHub Pages — where
 * egress is free — falling back to the live RPC whenever the file is missing, stale or
 * unreadable. Supabase then serves this payload THREE TIMES A DAY instead of once per
 * visitor.
 *
 * ⚠️ THE TRADE, stated plainly: the event LIST is up to 8 hours old. Live/past states
 * are NOT stale — the client computes those from each event's own timestamps
 * (`typeForDate`, the live grace), so an older list still renders "on now" correctly.
 * What lags is an event approved since the last build. ℹ️ SEARCH IS UNAFFECTED and
 * still hits the database live, so a brand-new event is findable immediately.
 *
 * ⚠️ IT COSTS REPO SIZE: ~313 KB per version, three times a day, in a repo that IS the
 * website (84 MB today). If that ever becomes uncomfortable, writing it on the 00:30 run
 * only is a one-line change and trades 16 hours of list freshness for two thirds of the
 * growth. Do not instead "optimise" it by dropping fields — `description` is already the
 * 140-char snippet the cards render, and removing it empties them.
 * --------------------------------------------------------------------------- */
async function writeGlobeSnapshot(eventsDir) {
  const hdr = { apikey: ANON, Authorization: 'Bearer ' + ANON };
  // The app asks for the admin-configured window, so the snapshot has to use the same
  // one or the file answers a different question from the request it replaces.
  let windowDays = 60;
  try {
    const r = await fetch(`${SUPABASE}/rest/v1/app_config?select=config&limit=1`, { headers: hdr });
    const rows = r.ok ? await r.json() : null;
    const n = Number(rows && rows[0] && rows[0].config && rows[0].config.windowDays);
    if (Number.isFinite(n) && n > 0) windowDays = Math.min(365, Math.max(1, Math.round(n)));
  } catch { /* fall through on the default — a wrong window is better than no file */ }

  const body = {
    min_lat: -90, min_lon: -180, max_lat: 90, max_lon: 180,
    to_ts: new Date(Date.now() + windowDays * 86400000).toISOString(),
    cats: null,
  };
  const r = await fetch(`${SUPABASE}/rest/v1/rpc/events_in_view`, {
    method: 'POST', headers: { ...hdr, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('events_in_view ' + r.status + ' ' + (await r.text()).slice(0, 160));
  const rows = await r.json();

  /* HOW MANY EVENTS THERE ACTUALLY ARE, so the header can stop lying.
     The payload is capped at 3,000, and the app was labelling that cap "total" — so it
     read "3,000 total" while search reported 847 in London alone. The honest number is
     this one, and it costs ONE count here (3× a day) instead of anything per visitor.
     🔴 `count=planned`, NOT `count=exact`: the exact count over 60k rows **times out**
     (PostgREST 500, pg 57014 — the same statement timeout the globe query fights).
     Measured: planned answers in 0.54s.
     ⚠️ SO THIS IS AN ESTIMATE, and the client renders it as one — floored to the
     nearest 5,000 with a "+". A planner estimate printed to the unit would claim a
     precision it does not have.
     🪤 A ZERO IS TREATED AS "UNKNOWN", NOT AS ZERO. `Prefer: count=*` has produced
     false zeros on this project before, and a confident "0 events" is far worse than
     no number — the client hides the stat when this is absent. */
  let total = null;
  try {
    const c = await fetch(
      `${SUPABASE}/rest/v1/events?select=event_id&start_time=gte.${new Date().toISOString()}` +
      `&published=not.is.false&moderation=eq.approved&or=(status.is.null,status.not.in.(cancelled,canceled))`,
      { headers: { ...hdr, Range: '0-0', 'Range-Unit': 'items', Prefer: 'count=planned' } });
    const m = (c.headers.get('content-range') || '').match(/\/(\d+)$/);
    const n = m ? Number(m[1]) : 0;
    if (Number.isFinite(n) && n > 0) total = n;
  } catch { /* no total is fine — the header simply omits it */ }
  /* 🔴 NEVER WRITE AN EMPTY SNAPSHOT. The app treats a readable file as authoritative,
     so a file with no rows would blank the globe for everyone until the next build —
     a worse outcome than the egress this exists to save. An empty result means the RPC
     had a bad day; leave yesterday's file in place and let the app use it. */
  if (!Array.isArray(rows) || !rows.length) throw new Error('events_in_view returned 0 rows — keeping the previous snapshot');

  fs.writeFileSync(
    path.join(eventsDir, 'globe.json'),
    JSON.stringify({ generated: new Date().toISOString(), windowDays, total, rows }),
    'utf8'
  );
  return { rows: rows.length, windowDays, total };
}

async function cityProse() {
  // Reuses the AI-written city segments the radio host already caches. This is what turns
  // a bare event list into a page with actual substance — the difference between a real
  // page and a thin one.
  const r = await fetch(`${SUPABASE}/rest/v1/city_content?select=city_key,seg_type,script`, {
    headers: { apikey: ANON, Authorization: 'Bearer ' + ANON },
  });
  if (!r.ok) return new Map();
  const rows = await r.json();
  const m = new Map();
  (rows || []).forEach((x) => {
    if (!['history', 'culture', 'events'].includes(x.seg_type)) return;
    const k = String(x.city_key || '').toLowerCase();
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x.script);
  });
  return m;
}

async function analyse(opts = {}) {
  /* Which rows, and how they are fetched (full or incremental), now live in loadRows() and
     windowFilters() above — including why the filters look the way they do.
     `timezone` is what makes the printed times correct — see fmt() below. description,
     image_url, address and event_sources feed the Event structured data (ldEvent).
     Rows from the native-only window come back as `later`, tagged `_later` and grouped
     with everything else (so they land in the same city and the same sticky slug), then
     split off before any city counts, venues or listings are worked out — a city page
     never sees them. */
  const { rows, later } = await loadRows(Date.now(), opts);
  later.forEach((e) => { e._later = true; });

  const byCity = new Map();
  for (const e of rows.concat(later)) {
    e.title = cleanTitle(e.title);          // normalise once, before anything groups on it
    const city = cleanCity(e.city);
    if (!city) continue;
    const slug = slugify(city);
    if (!slug) continue;
    const country = cleanCountry(e.country);
    const key = slug + '|' + country;
    if (!byCity.has(key)) byCity.set(key, { city, slug, country, events: [], venues: new Set() });
    const c = byCity.get(key);
    c.events.push(e);
    // Distinct rounded coordinates ≈ distinct venues. A genuine city has many; a data
    // artifact (one venue, or an aggregator's default location) has one or two.
    if (!e._later && e.lat != null && e.lon != null) c.venues.add(e.lat.toFixed(2) + ',' + e.lon.toFixed(2));
  }

  // MERGE ROWS WITH A MISSING COUNTRY into the same city's main entry. Sources disagree:
  // Ticketmaster sets a country, the feed importer doesn't — so Regina arrived as TWO
  // entries (9 events with country null + 3 with "Canada") and neither cleared the
  // 10-event bar, even though together it comfortably qualifies. Only genuinely different
  // NAMED countries should stay separate (London GB really is not London CA).
  for (const [key, blank] of [...byCity.entries()]) {
    if (blank.country) continue;                                  // has a country → leave it
    const target = [...byCity.values()]
      .filter((o) => o.slug === blank.slug && o.country)
      .sort((a, b) => b.events.length - a.events.length)[0];      // the biggest named-country twin
    if (!target) continue;                                        // nothing to merge into
    target.events.push(...blank.events);
    blank.venues.forEach((v) => target.venues.add(v));
    byCity.delete(key);
  }

  /* Re-sort after merging. The fetch is ordered by start_time, but the merge above
     APPENDS one city's events to another's, so a merged city (Regina — Ticketmaster
     rows plus the community feeds) came out interleaved: 11 Sept, 15 Sept, 11 Sept.
     The list is chronological or it is noise. */
  for (const c of byCity.values()) {
    c.events.sort((a, b) => new Date(a.start_time) - new Date(b.start_time));
    // Split the far-ahead native events off BEFORE anything counts c.events (see `later`).
    c.later = c.events.filter((e) => e._later);
    c.events = c.events.filter((e) => !e._later);
  }

  const all = [...byCity.values()].map((c) => ({
    ...c,
    n: c.events.length,                                   // occurrences (dates)
    distinctN: new Set(c.events.map((e) => titleKey(e.title)).filter(Boolean)).size,
    venueCount: c.venues.size,
  })).sort((a, b) => b.distinctN - a.distinctN);           // rank by real variety

  /* ───────────────────────────────────────────────────────────────────────────
     STICKY SLUGS — A PUBLISHED URL IS A PROMISE.

     🔴 WHAT THIS REPLACES, AND WHY. The old rule was "if two cities share a base slug,
     suffix BOTH with their country code". It is stable only while the data is: the
     moment a second Manchester crossed the threshold, Manchester UK's slug changed from
     `manchester` to `manchester-uk` and an indexed URL stopped existing. **Search
     Console reported exactly nine "Not found (404)" pages on 2026-10-07 and they were
     exactly those nine renames** — including the three biggest city pages on the site
     (Manchester 269 events, Melbourne 209, Birmingham 205). Worse, it is reversible: if
     the newcomer later drops out, the suffix is removed and the URL breaks a SECOND time.

     🔑 THE RULE NOW: the first city to publish under a base slug KEEPS it for good, and
     later arrivals take the country suffix. Assignments live in `events/_slugs.json`,
     committed by the workflow (`git add events` already covers it), so every run makes
     the same decision.

     ⚠️ SEEDING IS THE DANGEROUS PART, and it is why the registry is seeded from DISK.
     Writing a fresh registry from this build alone would re-decide all 249 live URLs
     from scratch and could break every one of them. Instead, a city whose page ALREADY
     EXISTS on disk is recorded with the slug it already has. The live site is the source
     of truth for what has been promised; the registry only has to remember it.
     ─────────────────────────────────────────────────────────────────────────── */
  /* ℹ️ THE LEADING UNDERSCORE MEANS THIS FILE IS NOT SERVED, AND THAT IS FINE.
     GitHub Pages runs Jekyll (there is no `.nojekyll` here), and Jekyll skips anything
     beginning with `_` — so https://eventually-app.com/events/_slugs.json is a 404 even
     though the file is committed and present. **Nothing reads it over HTTP**: the
     builder reads it from the checkout, which is why the CI run works. Don't go hunting
     when the URL 404s, and don't "fix" it by renaming — it is internal build state and
     keeping it off the public site is the right outcome. */
  const SLUG_REGISTRY = path.join(OUT_ROOT, 'events', '_slugs.json');
  const ccFor = (c) => COUNTRY_SLUGS.get((c.country || '').toLowerCase())
    || slugify(c.country || '').slice(0, 3);
  const cityKey = (c) => slugify(c.city) + '|' + (c.country || '').toLowerCase().trim();

  let registry = {};
  try { registry = JSON.parse(fs.readFileSync(SLUG_REGISTRY, 'utf8')) || {}; }
  catch { /* first run, or unreadable — seeded below */ }
  const registrySizeBefore = Object.keys(registry).length;

  // What the OLD rule would produce for this build. Used only for seeding: for a city
  // whose page is already on disk, that directory IS its published slug.
  const oldCount = new Map();
  all.forEach((c) => oldCount.set(c.slug, (oldCount.get(c.slug) || 0) + 1));
  const legacySlug = (c) => {
    if (oldCount.get(c.slug) <= 1) return c.slug;
    const cc = ccFor(c);
    return cc ? c.slug + '-' + cc : c.slug;
  };

  let seeded = 0;
  all.forEach((c) => {
    const k = cityKey(c);
    if (registry[k]) return;
    const candidate = legacySlug(c);
    // Only adopt it if that page is genuinely published — otherwise this is a new city
    // and it should go through the assignment below like any other.
    if (fs.existsSync(path.join(OUT_ROOT, 'events', candidate, 'index.html'))) {
      registry[k] = candidate; seeded++;
    }
  });
  if (seeded) console.log(`Slug registry: adopted ${seeded} slug(s) from pages already on disk.`);

  /* ⚠️ ONLY CITIES THAT WILL ACTUALLY GET A PAGE ARE GIVEN A SLUG. The first draft
     registered all 1,693 cities in the data, which both bloated the file and let a
     one-event town squat on a bare slug a real city might later deserve. A slug is a
     promise about a published URL, so it is made when the page is published — any city
     already holding one keeps it whether it qualifies today or not. */
  const taken = new Set(Object.values(registry));
  let assigned = 0;
  all.forEach((c) => {
    const k = cityKey(c);
    if (registry[k]) { c.slug = registry[k]; return; }        // sticky: never changes
    if (!qualifies(c)) return;                                 // no page → no promise yet
    let want = c.slug;
    if (taken.has(want)) {                                     // someone else holds the base
      const cc = ccFor(c);
      want = cc ? c.slug + '-' + cc : c.slug;
    }
    // Still clashing (two new cities, same name, same country code) — number it rather
    // than overwrite. Rare, and far better than losing a city silently.
    if (taken.has(want)) { let i = 2; while (taken.has(want + '-' + i)) i++; want = want + '-' + i; }
    registry[k] = want; taken.add(want); c.slug = want; assigned++;
  });
  if (assigned) console.log(`Slug registry: assigned ${assigned} new slug(s).`);

  /* ⚠️ ENTRIES ARE NEVER REMOVED. A city that drops below the bar and returns months
     later gets its original URL back, which is the whole point. The file grows by one
     short line per city, for ever, and that is the cheapest possible price for it. */
  if (seeded || assigned || !registrySizeBefore) {
    fs.mkdirSync(path.dirname(SLUG_REGISTRY), { recursive: true });
    const sorted = Object.fromEntries(Object.keys(registry).sort().map((k) => [k, registry[k]]));
    fs.writeFileSync(SLUG_REGISTRY, JSON.stringify(sorted, null, 1) + '\n');
  }

  /* A SLUG IS A CITY'S IDENTITY. Two cities sharing one is not a cosmetic clash:
     the second simply overwrites the first's page, and a real city vanishes from
     the site with nothing to say it happened. That is exactly what a stale
     COUNTRY_SLUGS map did after 121 — "uni" for both United States and United
     Kingdom — and it went unnoticed until the directory listing was read by hand.
     Fail loudly instead: a build that would lose a city should not finish. */
  /* ⚠️ CHECKED OVER THE CITIES THAT GET A PAGE, not every city in the data. Since slugs
     are only assigned to qualifying cities (above), two non-publishing towns can share a
     base slug harmlessly — nothing is written for either. Checking `all` here would fail
     the build on a collision that cannot overwrite anything. */
  const after = new Map();
  all.filter(qualifies).forEach((c) => { (after.get(c.slug) || after.set(c.slug, []).get(c.slug)).push(c); });
  const clashes = [...after.entries()].filter(([, list]) => list.length > 1);
  if (clashes.length) {
    const detail = clashes.map(([slug, list]) =>
      `  ${slug} <- ${list.map((c) => `${c.city} (${c.country || 'no country'})`).join(' AND ')}`).join('\n');
    throw new Error('Two cities want the same slug, so one would overwrite the other:\n' + detail +
      '\nAdd the missing country to COUNTRY_SLUGS in tools/build-city-pages.js.');
  }

  return { all, total: rows.length };
}

/* One recurring show listed forty times is one event, not forty. Both the publish
   gate and the on-page list key off this, so they can never disagree. */
const titleKey = (t) => String(t || '').trim().toLowerCase().replace(/\s+/g, ' ');

/* Gate on DISTINCT events, not occurrences. Using the raw count let a city with
   42 dates of a single exhibition clear a "10 events" bar with one thing to do —
   exactly the thin page this threshold exists to prevent.
 *
 * The venue test is a PROXY for "a real place with a real scene, rather than one
 * venue's calendar wearing a city's name". Distinct coordinates usually say that
 * well, but they misfire on community feeds: every event from a feed inherits the
 * one campus coordinate in its config, so the University of Saskatchewan's 242
 * distinct public events across two calendars counted as 2 "venues" and Saskatoon
 * was refused a page. Wellington, a capital city, was refused for the same reason.
 *
 * So: three locations as before, OR two locations backed by real volume. That
 * still rejects the case the guard was built for — Merksem (80 events, ONE
 * coordinate, a district of Antwerp that already has its own page) stays out,
 * because a single location is never enough however many events it lists. */
const VOLUME_OVERRIDE = 40;
const qualifies = (c) =>
  c.distinctN >= MIN_EVENTS &&
  (c.venueCount >= MIN_VENUES || (c.venueCount >= 2 && c.distinctN >= VOLUME_OVERRIDE));

// ── Page template (dark, matching about.html; Sora for headings only) ────────
function page(c, prose, adsOn) {
  const title = `Events in ${c.city} — what's on | Eventually`;
  const desc = `${c.n} events happening in ${c.city}${c.country ? ', ' + c.country : ''} over the next ${DAYS_AHEAD} days. Concerts, theatre, markets and more, updated daily.`;
  const url = `${SITE}/events/${c.slug}/`;
  const fmt = fmtWhen;   // shared — see fmtWhen at module scope

  /* Collapse a recurring event into ONE row.
   *
   * A run like "Art for Takayna" appearing fifteen times at fifteen start times is
   * how the Adelaide page came to be mostly the same four words. It reads as
   * spam to a person and as thin/duplicate content to a crawler, and it buries the
   * other events. The list arrives ordered by start_time, so the first occurrence
   * is the earliest — keep that one and count the rest. */
  const collapse = (list) => {
    const byTitle = new Map();
    for (const e of list) {
      const key = titleKey(e.title);
      if (!key) continue;
      const hit = byTitle.get(key);
      if (hit) hit._more++;
      else byTitle.set(key, Object.assign({}, e, { _more: 0 }));
    }
    return Array.from(byTitle.values());
  };

  const distinct = collapse(c.events);
  const events = distinct.slice(0, MAX_LISTED);

  /* Send the city's coordinates with the link. The app can then fly straight there
     instead of geocoding a name — and it removes the "which London?" problem, since
     these pages already disambiguate by country in their slug. */
  const anchor = c.events.find((e) => e.lat != null && e.lon != null);
  const geo = anchor ? `&lat=${anchor.lat}&lon=${anchor.lon}` : '';

  /* JSON-LD so Google can show these as rich event results.
   *
   * Search Console flagged the Event data (2026-09-13) as missing performer, endDate,
   * offers, image and description — it carried only name, start and place. Each field
   * is now filled from what we actually hold, and LEFT OUT when we don't: a guessed end
   * time or a stand-in photo would be worse than a non-critical warning.
   *   description — the event's own text, trimmed; else a plain factual line
   *   image       — the provider's image (≈91% of events)
   *   offers      — the ticket link (every provider listing has one) + price if known
   *   endDate     — only a real end time (≈20% of events)
   *   performer   — the provider's performer names (after 80_event_performers.sql)
   * eventStatus / eventAttendanceMode are Google-recommended and true for every listing
   * here (scheduled, in person). */
  const ldEvent = (e) => {
    const placeName = e.venue || c.city;
    const text = cleanTitle(String(e.description || '').replace(/<[^>]+>/g, ' '));
    const description = text.length >= 20
      ? (text.length > 280 ? text.slice(0, 277).replace(/\s+\S*$/, '') + '…' : text)
      : (placeName !== c.city ? `${e.title} at ${placeName}, ${c.city}.` : `${e.title} in ${c.city}.`);
    const o = {
      '@type': 'Event', name: e.title, startDate: e.start_time, description,
      eventStatus: 'https://schema.org/EventScheduled',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      location: { '@type': 'Place', name: placeName, address: Object.assign({ '@type': 'PostalAddress' },
        e.address ? { streetAddress: e.address } : {}, { addressLocality: c.city, addressCountry: c.country }) },
    };
    if (e.end_time && Date.parse(e.end_time) > Date.parse(e.start_time)) o.endDate = e.end_time;
    if (e.image_url) o.image = [e.image_url];
    // An Offer only when it can be complete and true — see offerFor().
    const srcs = Array.isArray(e.event_sources) ? e.event_sources : [];
    const link = srcs.find((s) => s && s.url);
    const offer = offerFor(e, link && link.url);
    if (offer) o.offers = offer;
    // Only ever from events.organiser_name, never event_sources.organizer — see organizerFor().
    const org = organizerFor(e);
    if (org) o.organizer = org;
    if (Array.isArray(e.performers) && e.performers.length) {
      o.performer = e.performers.map((name) => ({ '@type': 'PerformingGroup', name }));
    }
    return o;
  };
  const ld = {
    '@context': 'https://schema.org', '@type': 'ItemList',
    itemListElement: events.slice(0, 20).map((e, i) => ({
      '@type': 'ListItem', position: i + 1,
      // Built from the DEDUPED list, so the structured data no longer repeats the
      // same event twenty times — which Google reads as duplicate content too.
      item: ldEvent(e),
    })),
  };

  const adUnit = adsOn
    ? '\n  <ins class="adsbygoogle" style="display:block;min-height:250px" data-ad-client="ca-pub-9120618442042757" data-ad-slot="8592986015" data-ad-format="auto" data-full-width-responsive="true"></ins>\n  <script>(adsbygoogle = window.adsbygoogle || []).push({});</script>\n'
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="index,follow">
<link rel="canonical" href="${url}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${url}">
<meta property="og:type" content="website">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Sora:wght@400;600;700&family=Space+Mono:wght@400;700&display=swap">
<style>
  :root {
    color-scheme: dark;
  /* The brand faces. Same two the app uses — Sora for everything you read, Space Mono
     for the small utility text that wants to look measured rather than written. */
  --font: 'Sora', system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
  --mono: 'Space Mono', ui-monospace, 'SFMono-Regular', monospace;
  }
  * { box-sizing: border-box; }
  body { margin:0; background:#14100c; color:#ece5da;
    font:16px/1.65 var(--font); }
  /* Blurred globe: one small static image, no JavaScript — these pages must stay fast. */
  .bg { position:fixed; inset:0; z-index:0; overflow:hidden; pointer-events:none; }
  .bg img { position:absolute; top:50%; left:50%; width:min(120vw,1100px); transform:translate(-50%,-50%);
    filter:blur(20px) saturate(1.05); opacity:.40; }
  .bg::after { content:""; position:absolute; inset:0; background:radial-gradient(ellipse at center, rgba(20,16,12,.30) 0%, rgba(20,16,12,.72) 58%, rgba(20,16,12,.95) 100%); }
  .wrap { position:relative; z-index:1; max-width:760px; margin:0 auto; padding:40px 22px 80px; }
  a { color:#f0a24a; }
  .back { display:inline-block; margin-bottom:18px; }
  h1 { font-family:"Sora",system-ui,sans-serif; font-weight:700; font-size:2rem; margin:0 0 6px; letter-spacing:-.02em; }
  h2 { font-family:"Sora",system-ui,sans-serif; font-weight:600; font-size:1.2rem; margin:34px 0 8px; color:#ffd8a8; }
  p, li { color:#d9cfc2; }
  .lead { font-size:1.1rem; color:#ece5da; }
  .muted { color:#9a8f80; font-size:.9rem; }
  .cta { display:inline-block; margin-top:14px; background:#f0a24a; color:#1a1206; font-weight:700;
    text-decoration:none; padding:11px 20px; border-radius:10px; font-family:"Sora",system-ui,sans-serif; }
  ul.events { list-style:none; padding:0; margin:10px 0 0; }
  ul.events li { display:grid; grid-template-columns:1fr auto; gap:10px 16px; align-items:baseline;
    padding:11px 0; border-bottom:1px solid #2e2820; }
  ul.events li:last-child { border-bottom:0; }
  .ev-name { color:#ece5da; font-weight:600; }
  .ev-when { color:#9a8f80; font-family:var(--mono); font-size:.82rem; white-space:nowrap; font-variant-numeric:tabular-nums; }
  .ev-cat { color:#9a8f80; font-size:.82rem; grid-column:1/-1; margin-top:-4px; }
  .ev-runs { color:#f0a24a; font-size:.8rem; }
  /* The organiser pitch. Set apart from the listings so it reads as addressed to a
     different reader — someone who runs events, not someone looking for one. */
  .organiser { background:#1b1610; border:1px solid #2e2820; border-radius:14px; padding:22px 22px 26px; }
  .organiser h2 { margin-top:0; }
  ul.perks { list-style:none; padding:0; margin:14px 0 4px; }
  ul.perks li { padding:9px 0 9px 26px; position:relative; }
  ul.perks li::before { content:"→"; position:absolute; left:0; color:#f0a24a; }
  ul.perks b { color:#ece5da; }
  .tag { display:inline-block; font-size:.72rem; color:#f0a24a; border:1px solid #4a3a24;
    border-radius:99px; padding:1px 8px; margin-left:6px; vertical-align:middle; }
  hr { border:none; border-top:1px solid #2e2820; margin:30px 0; }
  .nearby a { display:inline-block; margin:0 10px 8px 0; }
  @media (max-width:600px){ ul.events li { grid-template-columns:1fr; } .ev-when{ white-space:normal; } }
</style>
<script type="application/ld+json">${JSON.stringify(ld)}</script>${adsOn ? '\n<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-9120618442042757" crossorigin="anonymous"></script>' : ''}
</head>
<body>
<div class="bg"><img src="/assets/globe-bg.webp" alt="" aria-hidden="true" loading="eager" decoding="async"></div>
<div class="wrap">
  <a class="back" href="/">← Eventually</a>
  <h1>Events in ${esc(c.city)}</h1>
  <p class="lead">${distinct.length} event${distinct.length === 1 ? '' : 's'} happening in ${esc(c.city)}${c.country ? ', ' + esc(c.country) : ''} over the next ${DAYS_AHEAD} days${c.n > distinct.length ? `, across ${c.n} dates` : ''}.</p>
  <p class="muted">Updated daily · ${c.venueCount} venue${c.venueCount === 1 ? '' : 's'}</p>
  <a class="cta" href="/?city=${encodeURIComponent(c.city)}${geo}">Explore ${esc(c.city)} on the globe →</a>
${prose ? '\n  <h2>About ' + esc(c.city) + '</h2>\n' + prose.map((p) => '  <p>' + esc(p) + '</p>').join('\n') + '\n' : ''}
  <h2>What's on</h2>
  <ul class="events">
${events.map((e) => {
    // A collapsed run says so, so "one row" never reads as "one night only".
    const runs = e._more ? ` <span class="ev-runs">+ ${e._more} more date${e._more === 1 ? '' : 's'}</span>` : '';
    const meta = [e.category ? esc(e.category) : '', e.venue ? esc(e.venue) : ''].filter(Boolean).join(' · ');
    // A native event is the only one with a page of its own to link to; everything
    // else lives on its seller's site and already has one.
    const name = e.is_native
      ? `<a href="/events/${c.slug}/${eventSlug(e)}/">${esc(e.title)}</a><span class="tag">On Eventually</span>`
      : esc(e.title);
    return `    <li><span class="ev-name">${name}</span><span class="ev-when">${fmt(e.start_time, e.timezone)}${runs}</span>${meta ? `<span class="ev-cat">${meta}</span>` : ''}</li>`;
  }).join('\n')}
  </ul>
${distinct.length > MAX_LISTED ? `  <p class="muted" style="margin-top:14px">…and ${distinct.length - MAX_LISTED} more. <a href="/?city=${encodeURIComponent(c.city)}">See them all on the globe →</a></p>\n` : ''}${adUnit}
  <hr>
  <section class="organiser">
    <h2>Organising something in ${esc(c.city)}?</h2>
    <p>Publish it here and it appears on the globe alongside everything on this page.
       Your first 10 events a year are free, and we don't take a cut of your ticket sales.</p>
    <ul class="perks">
      <!-- FIRST, and it earns the position. Everything else in this list is a good
           reason to use Eventually; this is the only one nobody else offers at all.
           The pitch here is read by an organiser who already sells on Eventbrite and
           already posts to Instagram, so "another place to list it" is a chore — a
           60-second radio trailer they can take away is not. Deliberately not called
           "EventCast": a made-up product name explains nothing to someone meeting it
           for the first time, same reasoning as publish.html. -->
      <li><b>A 60-second radio promo, free.</b> Our two hosts record a trailer for your
          event, written from the description you already wrote — no extra work, and we
          email it to you when it's ready. Put it on your event page here, and take the
          file anywhere you like.</li>
      <li><b>Take registrations, if you want them.</b> People register in one tap and you
          get a door list with names and emails, downloadable as a spreadsheet. Or just
          link to wherever you already sell tickets — your choice at publish time.</li>
${LIVE_UPDATES_PROMO ? `      <li><b>Post live updates while it's running.</b> Doors open, parking round the back,
          running fifteen minutes late — straight to everyone viewing your event.</li>
` : ''}      <li><b>You keep the relationship.</b> Booking stays with you, and the people who
          register are yours to check in.</li>
    </ul>
    <p class="muted">New listings are checked before they appear, so there's a short
       wait the first time. You'll get an email when it's live.</p>
    <a class="cta" href="/publish.html">Publish an event in ${esc(c.city)} →</a>
  </section>

  <hr>
  <h2>Nearby cities</h2>
  <p class="nearby">__NEARBY__</p>
  <hr>
  <!-- Help is a modal inside the app, not a page of its own, so it needs deep-link
       treatment — see openDeepLink() in src/app.js. Without it someone arriving here
       from a search has no route to Help at all: these pages carry no bottom bar.
       (Publishing no longer needs it: publish.html is a real page and is linked
       directly above, so the CTA skips booting the globe just to redirect.) -->
  <p class="muted">Eventually · <a href="/">Globe</a> · <a href="/browse/">All cities</a> · <a href="/?help=1">Help</a> · <a href="/about.html">About</a> · <a href="/advertise.html">Advertise</a> · <a href="/privacy.html">Privacy</a> · <a href="/terms.html">Terms</a></p>
</div>
</body>
</html>`;
}

function browseIndex(list) {
  const byCountry = new Map();
  list.forEach((c) => {
    const k = c.country || 'Elsewhere';
    if (!byCountry.has(k)) byCountry.set(k, []);
    byCountry.get(k).push(c);
  });
  const sections = [...byCountry.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([country, cities]) =>
    `  <h2>${esc(country)}</h2>\n  <p class="nearby">` +
    cities.sort((a, b) => a.city.localeCompare(b.city))
      .map((c) => `<a href="/events/${c.slug}/">${esc(c.city)} <span class="muted">(${c.n})</span></a>`).join(' ') + '</p>'
  ).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browse events by city | Eventually</title>
<meta name="description" content="Every city with events on Eventually — browse ${list.length} cities and see what's happening near you.">
<meta name="robots" content="index,follow">
<link rel="canonical" href="${SITE}/browse/">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Sora:wght@400;600;700&family=Space+Mono:wght@400;700&display=swap">
<style>
  :root {
    color-scheme: dark;
  /* The brand faces. Same two the app uses — Sora for everything you read, Space Mono
     for the small utility text that wants to look measured rather than written. */
  --font: 'Sora', system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
  --mono: 'Space Mono', ui-monospace, 'SFMono-Regular', monospace;
  }
  * { box-sizing:border-box; }
  body { margin:0; background:#14100c; color:#ece5da; font:16px/1.65 var(--font); }
  .bg { position:fixed; inset:0; z-index:0; overflow:hidden; pointer-events:none; }
  .bg img { position:absolute; top:50%; left:50%; width:min(120vw,1100px); transform:translate(-50%,-50%); filter:blur(20px) saturate(1.05); opacity:.40; }
  .bg::after { content:""; position:absolute; inset:0; background:radial-gradient(ellipse at center, rgba(20,16,12,.30) 0%, rgba(20,16,12,.72) 58%, rgba(20,16,12,.95) 100%); }
  .wrap { position:relative; z-index:1; max-width:860px; margin:0 auto; padding:40px 22px 80px; }
  a { color:#f0a24a; }
  h1 { font-family:"Sora",system-ui,sans-serif; font-weight:700; font-size:2rem; margin:0 0 6px; letter-spacing:-.02em; }
  h2 { font-family:"Sora",system-ui,sans-serif; font-weight:600; font-size:1.05rem; margin:28px 0 6px; color:#ffd8a8; }
  p { color:#d9cfc2; }
  .muted { color:#9a8f80; font-size:.85em; }
  .nearby a { display:inline-block; margin:0 12px 8px 0; }
  hr { border:none; border-top:1px solid #2e2820; margin:30px 0; }
</style>
</head>
<body>
<div class="bg"><img src="/assets/globe-bg.webp" alt="" aria-hidden="true"></div>
<div class="wrap">
  <a href="/">← Eventually</a>
  <h1>Browse events by city</h1>
  <p>${list.length} cities with events on Eventually right now. Updated daily.</p>
${sections}
  <hr>
  <p class="muted">Eventually · <a href="/">Globe</a> · <a href="/?help=1">Help</a> · <a href="/about.html">About</a> · <a href="/advertise.html">Advertise</a> · <a href="/privacy.html">Privacy</a> · <a href="/terms.html">Terms</a></p>
</div>
</body>
</html>`;
}

/* ── ONE PAGE PER NATIVE EVENT ───────────────────────────────────────────────
 * An organiser had nothing of their own to share: the generator made city pages,
 * and the app deep-links a city but never an event. So "here's your event on
 * Eventually" meant sending someone to a list.
 *
 * Static, and deliberately not an in-app `?e=` link. The app gates a signed-out
 * visitor's view behind a sign-in prompt, which is exactly the wrong thing to put
 * in front of someone who just scanned a poster in a bar. A page also carries
 * og:image, so the link unfurls with their artwork in WhatsApp and Instagram DMs,
 * and it can be indexed — which is the SEO promise at event level rather than city.
 *
 * NATIVE EVENTS ONLY. 58,000 Ticketmaster pages is a different conversation about
 * crawl budget, and those events already have a page of their own elsewhere.
 */
/* "Hungarian Cultural & Social Club, 1925 McAra Street, Regina, Saskatchewan. · Regina,
   Canada" — the first draft said Regina twice, because a geocoded address already
   carries its city. Each part is added only if it is not already in what precedes it. */
function whereLine(e) {
  const seen = (s) => bits.join(' ').toLowerCase().indexOf(String(s).toLowerCase()) > -1;
  const bits = [];
  if (e.venue) bits.push(String(e.venue).trim());
  if (e.address) bits.push(String(e.address).trim().replace(/[.,]\s*$/, ''));
  if (e.city && !seen(e.city)) bits.push(String(e.city).trim());
  if (e.country && !seen(e.country)) bits.push(String(e.country).trim());
  return bits.join(', ');
}

function eventSlug(e) {
  const base = slugify(e.title).slice(0, 60) || 'event';
  // Two events can share a title (a residency, a weekly night), so the id's tail
  // keeps the URLs distinct without making them ugly.
  const tail = String(e.event_id).replace(/[^a-z0-9]/gi, '').slice(-6).toLowerCase();
  return base + '-' + tail;
}

function eventPage(e, city, cityPage) {
  // cityPage === false when this city has no index page of its own (too few events
  // to earn one) — see the second pass in the build. Defaults true so the main loop
  // reads exactly as it did.
  if (cityPage === undefined) cityPage = true;
  const cityHref = cityPage ? `/events/${city.slug}/` : `/?city=${encodeURIComponent(e.city || '')}`;
  const url = `${SITE}/events/${city.slug}/${eventSlug(e)}/`;
  const when = fmtWhen(e.start_time, e.timezone);
  const place = [e.venue, e.address].filter(Boolean).join(', ');
  const ticket = (e.event_sources || []).map((s) => s.url).filter(Boolean)[0] || null;
  const offer = offerFor(e, ticket);   // complete Offer, or nothing at all — see offerFor()
  const desc = (e.description || '').trim() ||
    `${e.title} — ${when} at ${e.venue || e.city}. On Eventually.`;
  const summary = desc.length > 155 ? desc.slice(0, 152).replace(/\s+\S*$/, '') + '…' : desc;
  // What the "this has finished" banner compares against. An event with no end time
  // is treated as running four hours, which is long enough for an evening and short
  // enough that the page tells the truth the next morning.
  const ends = e.end_time || new Date(new Date(e.start_time).getTime() + 4 * 3600000).toISOString();

  const ld = {
    '@context': 'https://schema.org', '@type': 'Event',
    name: e.title, startDate: e.start_time, endDate: e.end_time || undefined,
    eventStatus: 'https://schema.org/EventScheduled',
    eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
    description: desc,
    image: e.image_url || undefined,
    url: url,
    location: {
      '@type': 'Place', name: e.venue || e.city,
      address: { '@type': 'PostalAddress', streetAddress: e.address || undefined,
                 addressLocality: e.city || undefined, addressCountry: e.country || undefined },
      geo: (e.lat != null && e.lon != null)
        ? { '@type': 'GeoCoordinates', latitude: e.lat, longitude: e.lon } : undefined,
    },
    // Same rule as the city pages: a complete Offer or none. See the note in
    // ldEvent — an Offer carrying only a url is what Search Console flags, and
    // Google's Event rich result does not require offers at all.
    offers: offer,
    // The credit the organiser typed on the publish form, or nothing — see organizerFor().
    organizer: organizerFor(e),
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(e.title)} — ${esc(e.city)} | Eventually</title>
<meta name="description" content="${esc(summary)}">
<link rel="canonical" href="${url}">
<meta name="robots" content="index,follow">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(e.title)}">
<meta property="og:description" content="${esc(summary)}">
<meta property="og:url" content="${url}">
${e.image_url ? `<meta property="og:image" content="${esc(e.image_url)}">\n<meta name="twitter:card" content="summary_large_image">` : '<meta name="twitter:card" content="summary">'}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Sora:wght@400;600;700&family=Space+Mono:wght@400;700&display=swap">
<style>
  :root {
    color-scheme: dark;
    --font: 'Sora', system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    --mono: 'Space Mono', ui-monospace, 'SFMono-Regular', monospace;
  }
  * { box-sizing: border-box; }
  body { margin:0; background:#14100c; color:#ece5da; font:16px/1.65 var(--font); }
  .wrap { position:relative; z-index:1; max-width:640px; margin:0 auto; padding:34px 20px 70px; }
  a { color:#f0a24a; }
  .home { font-weight:700; letter-spacing:-.02em; text-decoration:none; color:#ece5da; }
  .home span { color:#CB5A3C; }
  h1 { font-size:2rem; margin:18px 0 8px; letter-spacing:-.02em; text-wrap:balance; }
  .poster { width:100%; border-radius:14px; display:block; margin:18px 0 6px; border:1px solid #2e2820; }
  .meta { font-family:var(--mono); font-size:.88rem; color:#ffd8a8; font-variant-numeric:tabular-nums; margin:0 0 4px; }
  .where { color:#c9bfb2; margin:0 0 18px; }
  .tag { display:inline-block; font-family:var(--mono); font-size:.68rem; letter-spacing:.1em;
         text-transform:uppercase; color:#f0a24a; border:1px solid #4a3a24; border-radius:99px; padding:2px 9px; }
  .cta { display:inline-block; background:#CB5A3C; color:#fff; text-decoration:none;
         padding:13px 22px; border-radius:11px; font-weight:700; margin:6px 10px 6px 0; }
  .cta.ghost { background:transparent; color:#f0a24a; border:1px solid #4a3a24; }
  .over { background:#241d16; border:1px solid #4a3a24; border-radius:12px; padding:14px 16px;
          margin:0 0 18px; color:#e2c489; }
  hr { border:none; border-top:1px solid #2e2820; margin:30px 0; }
  .muted { color:#9a8f80; font-size:.9rem; }
  .bg { position:fixed; inset:0; z-index:0; overflow:hidden; pointer-events:none; }
  .bg img { position:absolute; top:50%; left:50%; width:min(120vw,1100px); transform:translate(-50%,-50%);
            filter:blur(22px) saturate(1.05); opacity:.34; }
  .bg::after { content:""; position:absolute; inset:0;
               background:radial-gradient(ellipse at center, rgba(20,16,12,.34) 0%, rgba(20,16,12,.76) 58%, rgba(20,16,12,.96) 100%); }

  /* ── EventCast (stage 1) ──────────────────────────────────────────────────
     Hidden until the fetch finds a READY clip, so a page with no EventCast looks
     deliberate rather than broken — there is no empty player and no spinner. */
  .ec { background:#1d1812; border:1px solid #4a3a24; border-radius:14px;
        padding:16px; margin:18px 0; display:flex; flex-direction:column; gap:13px; }
  .ec-h { display:flex; align-items:center; justify-content:space-between; gap:10px; }
  .ec-k { font-family:var(--mono); font-size:.66rem; font-weight:700; letter-spacing:.14em;
          text-transform:uppercase; color:#f0a24a; }
  .ec-t { font-family:var(--mono); font-size:.72rem; color:#9a8f80; font-variant-numeric:tabular-nums; }
  .ec-row { display:flex; align-items:center; gap:13px; }
  .ec-play { width:52px; height:52px; flex:0 0 auto; border-radius:50%; border:0; background:#CB5A3C;
             color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center;
             padding:0; font-size:1rem; line-height:1; }
  .ec-play:disabled { opacity:.6; cursor:progress; }
  .ec-mid { flex:1; min-width:0; display:flex; flex-direction:column; gap:7px; }
  .ec-bar { height:6px; border-radius:99px; background:#4a3a24; overflow:hidden; }
  .ec-bar i { display:block; height:100%; width:0; background:#CB5A3C; border-radius:99px; }
  .ec-by { margin:0; font-family:var(--mono); font-size:.7rem; color:#9a8f80; }
  .ec-acts { display:flex; gap:14px; flex-wrap:wrap; }
  .ec-link { background:none; border:0; padding:0; cursor:pointer; font-family:var(--mono);
             font-size:.7rem; letter-spacing:.06em; text-transform:uppercase; color:#9a8f80;
             text-decoration:underline; text-underline-offset:3px; }
  .ec-link:hover { color:#f0a24a; }
  /* An archive, not a pitch: once the event is over the clip is still here, but it is
     visibly in the past rather than still selling tickets. */
  .ec.is-past { border-color:#2e2820; }
  .ec.is-past .ec-k { color:#9a8f80; }
  .ec.is-past .ec-play { background:#4a3a24; }
  /* The transition is on a transform-free property set and short on purpose; a progress
     bar that eases looks like it is lying about where the audio is. */
  @media (prefers-reduced-motion: reduce) { .ec-bar i { transition:none; } }
</style>
<script type="application/ld+json">${JSON.stringify(ld)}</script>
</head>
<body>
<div class="bg"><img src="/assets/globe-blur.jpg" alt="" loading="lazy" onerror="this.remove()"></div>
<div class="wrap">
  <a class="home" href="/">eventually<span>.</span></a>

  <!-- Swapped in by the script below once the event has finished. A printed QR code
       outlives its event, so this page has to keep telling the truth without being
       rebuilt — the date is in the page, so it can decide for itself. -->
  <div class="over" id="over" hidden></div>

  <span class="tag">${esc(e.category || 'Event')}</span>
  <h1>${esc(e.title)}</h1>
  <p class="meta">${esc(when)}</p>
  <p class="where">${esc(whereLine(e))}</p>
${e.image_url ? `  <img class="poster" src="${esc(e.image_url)}" alt="${esc(e.title)}">\n` : ''}
  <!-- EVENTCAST — ABOVE the description, by the owner's decision (2026-10-11). It is the
       thing on this page you cannot get from a poster, so it should not be the thing you
       scroll past the prose to find. Hidden until the fetch finds a READY clip; a page
       without one shows nothing here at all, not an empty player.

       Fetched client-side rather than baked in, because these pages are rebuilt by a
       4-hourly cron: baked audio would be invisible for up to four hours after an
       organiser approved it. The share metadata in <head>, which MUST be static, is
       untouched by this. -->
  <section class="ec" id="ec" hidden aria-labelledby="ec-k">
    <div class="ec-h">
      <span class="ec-k" id="ec-k">EventCast</span>
      <span class="ec-t" id="ec-dur"></span>
    </div>
    <div class="ec-row">
      <button type="button" class="ec-play" id="ec-play" aria-label="Play the EventCast">&#9654;</button>
      <div class="ec-mid">
        <div class="ec-bar" role="progressbar" aria-labelledby="ec-k" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="ec-bar"><i id="ec-prog"></i></div>
        <p class="ec-by" id="ec-by">The Eventually hosts</p>
      </div>
    </div>
    <!-- NO TRANSCRIPT AND NO READ-ALONG (owner's decision, 2026-10-11, after seeing it
         live). A clip this short does not need its own wall of text under it, and the
         caption was the worst part of the block: it truncated mid-word and labelled the
         speakers "Host 1 / Host 2". The player is the feature; the words are in it.
         ⚠️ The transcript WAS the page's indexable text for this block, so if the
         EventCast is ever expected to earn search traffic of its own, this is the thing
         to put back — the caption is still stored on the row, so nothing was lost. -->
    <div class="ec-acts">
      <button type="button" class="ec-link" id="ec-share">Share this</button>
    </div>
  </section>
${desc ? '  <p>' + esc(desc) + '</p>\n' : ''}
  <p>
${ticket ? `    <a class="cta" href="${esc(ticket)}" id="cta-tix" rel="noopener">Get tickets</a>\n` : ''}    <a class="cta${ticket ? ' ghost' : ''}" id="cta-globe" href="/?city=${encodeURIComponent(e.city || '')}">See it on the globe</a>
  </p>
  <hr>
  <p class="muted">More of what's on in <a href="${cityHref}">${esc(e.city)}</a> ·
     <a href="/browse/">All cities</a></p>
  <p class="muted">Organising something? <a href="/publish.html">Publish it on Eventually</a> — it appears on the globe
     and gets a page like this one.</p>
</div>
<script>
(function () {
  'use strict';
  var SB   = ${JSON.stringify(SUPABASE)};
  var KEY  = ${JSON.stringify(PUBLIC_ANON)};
  var EVID = ${JSON.stringify(e.event_id)};
  var CITY = ${JSON.stringify(e.city || '')};
  var CTRY = ${JSON.stringify(e.country || '')};
  var CITY_HREF = ${JSON.stringify(cityHref)};
  var ENDS = new Date(${JSON.stringify(ends)});
  // A printed QR code outlives its event, so the page has to keep telling the truth
  // without being rebuilt. The date is IN the page, so it can decide for itself.
  var PAST = !isNaN(ENDS) && ENDS.getTime() <= Date.now();
  var $ = function (id) { return document.getElementById(id); };
  var hdr = { apikey: KEY, Authorization: 'Bearer ' + KEY };

  /* ---- counters ----------------------------------------------------------
     The same anonymous id and the same per-device opt-out as the app, because the
     same person reading an event page and then opening the globe must count once.
     ⚠️ log_usage_event ignores any name not in its allow-list, so these four were
     added to it in 167 in the same change as these calls. */
  function sid() {
    try {
      var s = localStorage.getItem('eventually.sid');
      if (!s) { s = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
                   : (Date.now().toString(36) + Math.random().toString(16).slice(2));
                localStorage.setItem('eventually.sid', s); }
      return s;
    } catch (e) { return null; }
  }
  function track(name) {
    try {
      if (localStorage.getItem('eventually.notrack') === '1') return;
      fetch(SB + '/rest/v1/rpc/log_usage_event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: 'Bearer ' + KEY },
        body: JSON.stringify({ p_event: name, p_sid: sid(), p_city: CITY || null }),
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  /* ---- after the event: a doorway, not a dead end -------------------------
     A dead link teaches people not to tap the next one, so the finished notice
     carries somewhere to go — and, where we can count it, HOW MUCH is there.
     ⚠️ The number is counted by READING THE ROWS. "Prefer: count=exact" has returned
     a false zero twice in this project, and "nothing else is on in Regina" is a far
     worse thing to publish than no number at all. On any doubt it says nothing. */
  var CAP = 60;
  function ended() {
    var o = $('over');
    var plain = 'This event has finished. <a href="' + CITY_HREF + '">See what else is on in '
              + ${JSON.stringify(esc(e.city || 'your area'))} + '</a>.';
    o.innerHTML = plain;
    o.hidden = false;
    var tix = $('cta-tix');                    // the tickets are gone; don't offer them
    if (tix) tix.remove();
    var globe = $('cta-globe');
    if (globe) { globe.classList.remove('ghost'); globe.textContent = "See what's on now"; }
    if (!CITY) return;
    var q = SB + '/rest/v1/events?select=event_id'
          + '&city=eq.' + encodeURIComponent(CITY)
          + (CTRY ? '&country=eq.' + encodeURIComponent(CTRY) : '')
          + '&start_time=gte.' + encodeURIComponent(new Date().toISOString())
          + '&start_time=lt.' + encodeURIComponent(new Date(Date.now() + 7 * 864e5).toISOString())
          + '&published=not.is.false&or=(moderation.is.null,moderation.eq.approved)'
          + '&limit=' + CAP;
    fetch(q, { headers: hdr }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (rows) {
        if (!rows || !rows.length) return;      // no number rather than a wrong one
        var n = rows.length >= CAP ? 'more than ' + CAP : rows.length;
        o.innerHTML = 'This event has finished — but there ' + (rows.length === 1 ? 'is' : 'are') + ' '
          + n + ' other ' + (rows.length === 1 ? 'thing' : 'things') + ' on in '
          + ${JSON.stringify(esc(e.city || ''))} + ' this week. '
          + '<a href="' + CITY_HREF + '">Have a look</a>.';
      }).catch(function () {});
  }
  if (PAST) ended();

  /* ---- the EventCast player ----------------------------------------------
     Segments play back to back: Fish returns the whole two-host conversation as one
     mp3, every other provider returns one clip per turn, and the player must not care
     which. Only status=eq.ready rows are readable at all (167), so anything that
     comes back is something the organiser approved word for word. */
  fetch(SB + '/rest/v1/eventcasts?select=segments,status'
          + '&event_id=eq.' + encodeURIComponent(EVID) + '&status=eq.ready&limit=1',
        { headers: hdr })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (rows) {
      var ec = rows && rows[0];
      var segs = (ec && ec.segments) || [];
      if (!segs.length || !segs[0].url) return;              // nothing approved → no player
      mount(segs);
    })
    .catch(function () { /* no player, never a broken one */ });

  function mount(segs) {
    var box = $('ec'), btn = $('ec-play'), prog = $('ec-prog'), bar = $('ec-bar');
    var dur = $('ec-dur');
    // An EventCast written before the event is in the future tense and points at tickets
    // that are gone, so after the event it is relabelled as what it now is: a record.
    // Kept, because it costs nothing and it is what an organiser shows the next time they
    // publish — but never presented as a live pitch.
    if (PAST) {
      box.classList.add('is-past');
      $('ec-k').textContent = 'The EventCast';
      $('ec-by').textContent = 'From before the event · the Eventually hosts';
    }
    box.hidden = false;
    track('eventcast_view');

    var audio = new Audio();
    audio.preload = 'none';
    var i = 0, played = false, finished = false;

    function paint() {
      // Across the WHOLE clip, not the current segment: a bar that restarts at each turn
      // would read as the audio starting over.
      var each = 100 / segs.length;
      var within = (audio.duration && isFinite(audio.duration)) ? (audio.currentTime / audio.duration) : 0;
      var pct = Math.min(100, Math.round(i * each + within * each));
      prog.style.width = pct + '%';
      bar.setAttribute('aria-valuenow', String(pct));
      if (!finished && pct >= 90) { finished = true; track('eventcast_finish'); }
    }
    function load(n) { i = n; audio.src = segs[n].url; }
    function stop(reset) {
      audio.pause();
      btn.innerHTML = '&#9654;';
      btn.setAttribute('aria-label', 'Play the EventCast');
      if (reset) { i = 0; prog.style.width = '0%'; bar.setAttribute('aria-valuenow', '0'); }
    }

    audio.addEventListener('timeupdate', paint);
    audio.addEventListener('loadedmetadata', function () {
      if (segs.length === 1 && audio.duration && isFinite(audio.duration)) {
        dur.textContent = Math.floor(audio.duration / 60) + ':' + ('0' + Math.round(audio.duration % 60)).slice(-2);
      }
    });
    audio.addEventListener('ended', function () {
      if (i + 1 < segs.length) { load(i + 1); audio.play().catch(function () {}); return; }
      prog.style.width = '100%'; bar.setAttribute('aria-valuenow', '100');
      if (!finished) { finished = true; track('eventcast_finish'); }
      stop(false);
    });
    // A clip that will not load must say so rather than leaving a dead button.
    // A clip that will not load must not leave a dead play button sitting there. With
    // the caption gone, the byline is the only line of text left to say so in.
    audio.addEventListener('error', function () {
      stop(true); btn.disabled = true;
      $('ec-by').textContent = 'This EventCast could not be played.';
    });

    btn.addEventListener('click', function () {
      if (!audio.paused) { stop(false); return; }
      if (!audio.src) load(0);
      btn.innerHTML = '&#10073;&#10073;';
      btn.setAttribute('aria-label', 'Pause the EventCast');
      audio.play().then(function () {
        if (!played) { played = true; track('eventcast_play'); }
      }).catch(function () { stop(false); });
    });

    $('ec-share').addEventListener('click', function () {
      track('eventcast_share');
      var url = location.href;
      if (navigator.share) { navigator.share({ title: document.title, url: url }).catch(function () {}); return; }
      if (navigator.clipboard) {
        navigator.clipboard.writeText(url).then(function () {
          $('ec-share').textContent = 'Link copied';
          setTimeout(function () { $('ec-share').textContent = 'Share this'; }, 2000);
        }).catch(function () {});
      }
    });
  }
})();
</script>
</body>
</html>`;
}

function sitemap(list, eventPages) {
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    { loc: `${SITE}/`, pri: '1.0', freq: 'daily' },
    { loc: `${SITE}/browse/`, pri: '0.8', freq: 'daily' },
    { loc: `${SITE}/about.html`, pri: '0.4', freq: 'monthly' },
    // Businesses searching "advertise events <city>" are a real inbound route, so the
    // page has to be indexable and in the sitemap — not just linked from the app menu.
    { loc: `${SITE}/advertise.html`, pri: '0.4', freq: 'monthly' },
    // "publish my event <city>" is the other inbound search, and this is now a real page
    // rather than a modal, so it can be found directly. Ranked above the legal pages
    // because it is a destination, not small print.
    { loc: `${SITE}/publish.html`, pri: '0.6', freq: 'monthly' },
    { loc: `${SITE}/privacy.html`, pri: '0.2', freq: 'yearly' },
    { loc: `${SITE}/terms.html`, pri: '0.2', freq: 'yearly' },
    ...list.map((c) => ({ loc: `${SITE}/events/${c.slug}/`, pri: '0.7', freq: 'daily' })),
    // One entry per native event page. Priority sits just under a city page: a single
    // event is a narrower answer to a search than "what is on in Regina", but it is a
    // real page with its own content. Weekly, because an event page barely changes
    // once written — the city page above it is the one that churns daily.
    ...(eventPages || []).map((e) => ({ loc: e.loc, pri: '0.6', freq: 'weekly' })),
  ];
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => `  <url><loc>${u.loc}</loc><lastmod>${today}</lastmod><changefreq>${u.freq}</changefreq><priority>${u.pri}</priority></url>`).join('\n') +
    '\n</urlset>\n';
}

module.exports = { loadRows, windowFilters, fetchStats };   // for tools/test-incremental-build.js

// ── Main ─────────────────────────────────────────────────────────────────────
if (require.main === module) (async () => {
  const args = process.argv.slice(2);
  const listOnly = args.includes('--list');
  /* Ads are OFF by default as of 2026-09-09 — AdSense flagged these pages as
     "low value content" (~30 words of original prose each, the rest an aggregated
     Ticketmaster listing repeated across 110 near-identical templates). Opting IN
     with --ads rather than out with --no-ads means the daily rebuild Action cannot
     quietly reintroduce the violation by forgetting a flag. Re-enable only once
     the pages carry real content. */
  const noAds = !args.includes('--ads');
  const topArg = args.find((a) => a.startsWith('--top='));
  /* Publish EVERY city that clears the bar, not an arbitrary top slice.
     The old default of 50 was a blunt quality proxy from when the gate counted
     occurrences rather than distinct events. Now that qualifies() is a real test,
     capping just discards legitimate pages — it was dropping Regina (#64, the home
     market and the only city with native events), New York (#66) and Madrid (#79).
     --top=N still works for testing. */
  const top = topArg ? parseInt(topArg.split('=')[1], 10) : Infinity;

  // --full skips the cache and re-reads every row (also forced weekly — see loadRows).
  const { all, total } = await analyse({ forceFull: args.includes('--full') });
  const good = all.filter(qualifies);
  const rejected = all.filter((c) => c.distinctN >= MIN_EVENTS && !qualifies(c));

  if (listOnly) {
    console.log(`Upcoming events (next ${DAYS_AHEAD} days): ${total}`);
    console.log(`Distinct cities after cleanup: ${all.length}`);
    console.log(`QUALIFYING (>= ${MIN_EVENTS} DISTINCT events AND >= ${MIN_VENUES} venues): ${good.length}\n`);
    console.log(`TOP ${Math.min(top, good.length)} — review before publishing`);
    console.log('  #   city                              country            events  venues  url');
    good.slice(0, top).forEach((c, i) => {
      console.log('  ' + String(i + 1).padStart(3) + ' ' + c.city.padEnd(34) + (c.country || '').padEnd(19) +
        String(c.n).padStart(6) + String(c.venueCount).padStart(8) + '  /events/' + c.slug + '/');
    });
    if (rejected.length) {
      console.log(`\nREJECTED — enough events but too few distinct venues (likely one venue or bad location data):`);
      rejected.slice(0, 15).forEach((c) => {
        console.log('  ✗ ' + (c.city + ', ' + c.country).padEnd(44) + String(c.n).padStart(5) + ' events, only ' + c.venueCount + ' venue(s)');
      });
    }
    return;
  }

  const prose = await cityProse();
  const publish = good.slice(0, top);
  const eventsDir = path.join(OUT_ROOT, 'events');
  fs.mkdirSync(eventsDir, { recursive: true });
  const nativePages = [];        // filled per city below, then handed to the sitemap
  const nativeIndex = {};        // event_id -> its page path, written as events/native.json

  publish.forEach((c) => {
    // Nearby = closest other published cities, so crawlers can walk the whole set.
    const near = publish.filter((o) => o.slug !== c.slug)
      .map((o) => {
        const a = c.events[0], b = o.events[0];
        const d = (a && b && a.lat != null && b.lat != null)
          ? Math.hypot(a.lat - b.lat, (a.lon - b.lon) * Math.cos(a.lat * Math.PI / 180)) : 1e9;
        return { o, d };
      })
      .sort((x, y) => x.d - y.d).slice(0, 6)
      .map(({ o }) => `<a href="/events/${o.slug}/">${esc(o.city)}</a>`).join(' ');

    const dir = path.join(eventsDir, c.slug);
    fs.mkdirSync(dir, { recursive: true });
    const html = page(c, prose.get(c.city.toLowerCase()) || null, !noAds).replace('__NEARBY__', near);
    fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');

    // A page of its own for each native event, so an organiser has something to send.
    // Old pages are never deleted: a printed QR outlives its event, and the page
    // detects that for itself rather than 404ing on someone standing in a venue.
    c.events.concat(c.later || []).filter((e) => e.is_native).forEach((e) => {
      const edir = path.join(dir, eventSlug(e));
      fs.mkdirSync(edir, { recursive: true });
      fs.writeFileSync(path.join(edir, 'index.html'), eventPage(e, c), 'utf8');
      nativePages.push({ loc: `${SITE}/events/${c.slug}/${eventSlug(e)}/`, start: e.start_time });
      // The id → path map the app uses to find an event's page.
      //
      // It exists because the path CANNOT be recomputed elsewhere: a city slug is
      // disambiguated against every other city in the build (London, Canada becomes
      // `london-ca`), so only the generator knows it. A client that guessed would send
      // an organiser's QR code to a 404 for exactly the cities that need the suffix.
      //
      // Being absent from this file is also the honest answer to "is my page live
      // yet?" — a just-published event is not in here until the next rebuild.
      nativeIndex[e.event_id] = `/events/${c.slug}/${eventSlug(e)}/`;
    });
  });

  /* NATIVE EVENTS IN CITIES THAT DON'T HAVE A CITY PAGE.
   *
   * City pages are only built for places with enough events and enough venues to be
   * worth a page — which is right for an SEO landing page and wrong for an
   * organiser. The first real test published into Abuja, which has one event and no
   * city page, so no event page was generated: no link, no QR, nothing to send.
   * Their event became the one thing this feature exists to prevent.
   *
   * An organiser's event gets a page wherever it is. The city index above it may not
   * exist, so `cityPage: false` points the "more in <city>" link at the globe
   * instead of at a 404.
   */
  const covered = new Set(publish.map((c) => c.slug));
  all.forEach((c) => {
    if (covered.has(c.slug)) return;
    c.events.concat(c.later || []).filter((e) => e.is_native).forEach((e) => {
      const edir = path.join(eventsDir, c.slug, eventSlug(e));
      fs.mkdirSync(edir, { recursive: true });
      fs.writeFileSync(path.join(edir, 'index.html'), eventPage(e, c, false), 'utf8');
      nativePages.push({ loc: `${SITE}/events/${c.slug}/${eventSlug(e)}/`, start: e.start_time });
      nativeIndex[e.event_id] = `/events/${c.slug}/${eventSlug(e)}/`;
    });
  });

  /* PRUNE cities that no longer qualify.
   *
   * Without this, a page written once lives forever. A city whose events thin out,
   * or which drops below the bar after a threshold change, keeps its page — absent
   * from the sitemap and unlinked from /browse/, but still live and still crawlable.
   * That is how this build ended up with 114 directories serving 50 real pages: 64
   * orphans, every one of them exactly the thin, unmaintained content AdSense
   * flagged. Unlinked is not the same as gone.
   *
   * Deliberately narrow: only directories directly under events/ that contain
   * nothing but the index.html this script generates. Anything else is left alone. */
  const keep = new Set(publish.map((c) => c.slug));
  let pruned = 0;
  for (const name of fs.readdirSync(eventsDir)) {
    if (keep.has(name)) continue;
    const dir = path.join(eventsDir, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const contents = fs.readdirSync(dir);
    if (contents.length !== 1 || contents[0] !== 'index.html') continue;   // not ours — leave it
    /* A HAND-WRITTEN REDIRECT IS NOT AN ORPHAN. This prune exists to delete city
       pages the build no longer generates; a tombstone left behind when a URL
       moved looks identical from the outside — one directory, one index.html —
       and was being deleted on every run, silently reopening the 404 it was
       written to close. `/events/washington-us/` moved to `/events/washington/`
       when 121 merged the two spellings of United States, and that URL is in
       Google's index. Recognise a redirect by what it does and leave it alone. */
    try {
      const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
      if (/http-equiv=["']refresh["']/i.test(html)) continue;
    } catch { /* unreadable — fall through and treat as ours */ }
    fs.rmSync(dir, { recursive: true, force: true });
    pruned++;
  }

  fs.mkdirSync(path.join(OUT_ROOT, 'browse'), { recursive: true });
  fs.writeFileSync(path.join(OUT_ROOT, 'browse', 'index.html'), browseIndex(publish), 'utf8');
  fs.writeFileSync(path.join(OUT_ROOT, 'sitemap.xml'), sitemap(publish, nativePages), 'utf8');
  // Small on purpose: native events only, which is a handful, not the 58,000 imported ones.
  fs.writeFileSync(path.join(eventsDir, 'native.json'), JSON.stringify(nativeIndex), 'utf8');

  /* The globe's payload, so visitors stop paying for it one at a time — see
     writeGlobeSnapshot. ⚠️ NON-FATAL ON PURPOSE: the city pages are this job's actual
     product, and they are already written by the time we get here. A failed snapshot
     leaves the previous file in place and the app falls back to the live RPC, so the
     worst case is the egress we had yesterday — never a broken build. */
  try {
    const snap = await writeGlobeSnapshot(eventsDir);
    console.log(`Wrote events/globe.json — ${snap.rows} rows, ${snap.windowDays}-day window, ` +
      (snap.total ? `${snap.total.toLocaleString()} events worldwide` : 'worldwide total unavailable'));
  } catch (e) {
    console.warn('⚠️  globe.json NOT written: ' + e.message + ' (app falls back to the live RPC)');
  }
  fs.writeFileSync(path.join(OUT_ROOT, 'robots.txt'),
    `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`, 'utf8');

  console.log(`Wrote ${publish.length} city pages${pruned ? `, pruned ${pruned} that no longer qualify` : ''} + /browse/ + sitemap.xml + robots.txt`);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
