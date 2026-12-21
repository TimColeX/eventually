/* Eventually — backend client (the data seam).
 *
 * Talks to the Supabase backend when window.EVENTUALLY_CONFIG is filled in;
 * otherwise stays dormant. The globe starts EMPTY with a "Loading live events…"
 * hint and fills when the events arrive. If the backend is empty or unreachable,
 * the app says so and keeps retrying (app.js) — there is no demo data to fall back
 * on any more: it presented made-up events as real, and was removed 2026-09-10.
 *
 * Read path uses Supabase's auto-generated PostgREST RPC endpoints
 * (events_in_view / search_events) with the public anon key. No secret keys
 * live here — the Ticketmaster key stays server-side in the ingestion function.
 */
(function (global) {
  'use strict';

  const D = global.EventuallyData;
  const cfg = global.EVENTUALLY_CONFIG || {};
  const BASE = (cfg.supabaseUrl || '').replace(/\/+$/, '') || null;
  const ANON = cfg.supabaseAnonKey || null;
  const REMOTE = !!(BASE && ANON);

  const listeners = [];
  function onData(cb) { if (typeof cb === 'function') listeners.push(cb); }
  function emit(events) { listeners.forEach(function (cb) { try { cb(events); } catch (e) { console.error(e); } }); }

  function headers() {
    return { 'apikey': ANON, 'Authorization': 'Bearer ' + ANON, 'Content-Type': 'application/json' };
  }

  const CATS = D.CATEGORIES;
  const SRC = D.SOURCES;

  function dayOffsetFrom(date, today) {
    // Local calendar days (matches data.js TODAY + typeForDate).
    const a = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const b = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    return Math.round((a - b) / 86400000);
  }

  // Canonical API event (see SETUP.md §schema) -> the internal shape app.js renders.
  function toEvent(a) {
    const date = new Date(a.start_time);
    const cat = CATS[a.category] ? a.category : 'Community';
    const pop = (a.popularity != null) ? Number(a.popularity) : 0.3;
    // Globe ranking only. This number used to be SHOWN as the like count (and ×0.4 as
    // "going", ×3 as clicks), so every listing displayed invented engagement — a test
    // event read "♥ 800 · ✓ 320". It is now a private ranking weight that keeps the
    // globe's glow exactly as it was; real counts come from event_counts() (78).
    const rank = Math.round(Math.max(0.05, Math.min(1, pop)) * 2000);
    /* THE SOURCE ARRAY IS REBUILT HERE, NOT SHIPPED.
     *
     * `events_in_view` used to send a `sources` array per event — 0.89 MB of a
     * 3.91 MB worldwide payload, on the call that is the app's initial load and
     * was being cancelled by the gateway when cold. 124 replaced it with three
     * flat fields, because the array could never have earned its weight:
     *
     *   • every event has exactly ONE source (3,000 of 3,000, checked live);
     *   • app.js reads `.sources` in three places — cheapest price, and whether
     *     anything is priced — and never lists sellers;
     *   • only `url`, `price` and `source` are used anywhere. `badge`,
     *     `organizer`, `last_updated`, `source_id` and `currency` were shipped
     *     3,000 times and read zero times.
     *
     * Rebuilding the same shape here means app.js and dedup.js are untouched.
     * `a.sources` is still honoured first so an older cached response, or any
     * other caller that still sends the array, keeps working. */
    const rawSources = (a.sources && a.sources.length) ? a.sources
      : (a.ticket_url != null || a.has_ticket || a.ticket_price != null || a.ticket_source)
        ? [{ source_id: null, source: a.ticket_source || a.display_source,
             url: a.ticket_url || null, price: a.ticket_price,
             currency: null, organizer: '', badge: '', last_updated: null }]
        : [];
    const sources = rawSources.map(function (s) {
      const lbl = SRC[s.source] ? SRC[s.source].label : s.source;
      const price = s.price == null ? null : Number(s.price);
      return {
        source_id: s.source_id, source: s.source, sourceLabel: lbl, badge: s.badge || '',
        url: s.url, price: price,
        priceLabel: price == null ? 'Register' : (price === 0 ? 'Free' : '$' + price),
        organizer: s.organizer || '', last_updated: s.last_updated ? new Date(s.last_updated).getTime() : Date.now(),
        title: a.title, city: a.city, lat: a.lat, lon: a.lon, startMs: date.getTime(),
        description: a.description || '', category: cat, _evid: a.event_id
      };
    });
    const ds = a.display_source || (sources[0] && sources[0].source) || 'ticketmaster';
    return {
      // `country` rides along because the clusterer needs it: grouping by city NAME
      // alone would put London (GB) and London (CA) on one dot. It is already in
      // every events_in_view row and was simply being dropped here.
      id: a.event_id, name: a.title, city: a.city, country: a.country || null,
      lat: a.lat, lon: a.lon,
      date: date, dayOffset: dayOffsetFrom(date, D.TODAY),
      category: cat, categoryColor: CATS[cat],
      source: ds, sourceLabel: SRC[ds] ? SRC[ds].label : ds, sourceColor: SRC[ds] ? SRC[ds].color : '#CB5A3C',
      banner: [CATS[cat], '#211A15'],
      /* NULL WHEN THE SOURCE GAVE US NOTHING — no invented sentence.
         This used to fall back to "<title> in <city> — pulled live onto the Eventually
         globe." Measured 2026-10-03: **55% of Ticketmaster events (and 81% of the
         library feed) carry no description**, so that line was the single most common
         thing on a card — and it READ like content while containing none.
         A card with four true facts and no paragraph looks deliberate; a sentence
         describing our own plumbing looks broken. Every consumer already guards with
         `|| ''` or `|| null`; the two renderers now simply omit the element. */
      description: a.description || null,
      ticketUrl: (sources[0] && sources[0].url) || null,
      /* DOES A BOOKING LINK EXIST? The URL itself is no longer in the globe payload
         — it was 307 kB of 2.09 MB (15%), and after 133 the payload is what decides
         whether the worldwide call survives the statement timeout (≈950 ms per MB).
         So the payload carries this flag instead and the URL is fetched when an event
         is OPENED, exactly as 126 does for `description`.
         🔑 The CTA never needed the URL anyway: it goes through /go, which resolves
         `events.ticket_url` server-side. The raw URL is only used to NAME the
         destination ("You'll be taken to …"), which falls back to the source label
         until mountTicketDest() fills it in. */
      hasTicket: !!(a.has_ticket || (sources[0] && sources[0].url)),
      likes: 0, attending: 0, clicks: 0, _rank: rank,      // real counts load when the event opens
      sponsored: !!a.sponsored,
      // Real minutes until it starts (was an invented number between 5 and 240).
      startsInMin: Math.round((date.getTime() - Date.now()) / 60000),
      userLiked: false, userAttending: false,
      sources: sources, sourceCount: a.source_count || sources.length || 1,
      is_native: !!a.is_native, topScore: 1,
      collectRegistrations: !!a.collect_registrations,
      // The venue's own zone. NULL for listings we couldn't place, in which case
      // the UI falls back to the reader's clock as it always did.
      timezone: a.timezone || null, venue: a.venue || null, address: a.address || null,
      endsAt: a.end_time ? new Date(a.end_time) : null,
      cheapestId: a.cheapest_source_id || null, displaySource: ds,
      // True when the payload carried only a snippet (126). The detail panel
      // fetches the rest on open; a card never needs it.
      descTruncated: !!a.desc_truncated,
      /* The source gave a DATE and no time, and the importer used midday so the
         event could not drift onto the wrong day (185). Only an explicit true means
         unknown: a row imported before the flag existed sends nothing, and "we have
         not asked yet" must not be shown to a reader as "the time is unknown". */
      timeTbc: a.time_tbc === true,
      /* How many sittings of this event the one entry stands for (127). A
         recurring drop-in session was previously one row, one dot and one slot
         in the 3,000 PER SITTING — 1,000 Saskatoon rows held only 90 distinct
         titles. 1 means exactly what it says: a single occurrence. */
      occurrences: Math.max(1, +a.occurrences || 1)
    };
  }

  // Admin-tunable look-ahead for the globe (days). Default 60; set via setWindowDays from
  // app_config.windowDays. Controls how far ahead an event can be and still show as a marker.
  let windowDays = 60;
  function setWindowDays(n) { const v = Number(n); if (Number.isFinite(v) && v > 0) windowDays = Math.min(365, Math.max(1, Math.round(v))); }

  /* ---------------------------------------------------------------------------
   * THE STATIC GLOBE SNAPSHOT
   *
   * 🔑 WHY: this one call was the single biggest thing we ship. 3,000 rows, 1,127 KB of
   * JSON, **313 KB gzipped — per visitor, on every boot** — and the same bytes for
   * everyone. Measured 2026-10-18 at ~185 MB a day, which was essentially the whole of
   * the Supabase free-plan egress overage (5.94 GB against a 5 GB quota).
   *
   * The city-pages build now writes that payload to `/events/globe.json` three times a
   * day (see tools/build-city-pages.js → writeGlobeSnapshot). GitHub Pages serves it,
   * where egress is free, so Supabase answers this question three times a day instead of
   * once per visit.
   *
   * ⚠️ THE FALLBACK IS THE WHOLE SAFETY MARGIN. Missing file, bad JSON, no rows, or a
   * snapshot older than the guard → the live RPC runs exactly as before. That is also
   * why this shipped before the first build existed: until CI writes the file, every
   * visitor simply takes the old path.
   * ℹ️ The service worker already refuses to cache anything under `/events/`, so the
   * file is never served stale from the app shell — it is the CDN's copy or nothing.
   * --------------------------------------------------------------------------- */
  const SNAPSHOT_URL = '/events/globe.json';
  // How many upcoming events exist worldwide, per the snapshot. Null = unknown.
  let worldTotal = null;
  /* 26 hours: comfortably more than the 8-hour build cadence plus GitHub's queueing
     (runs have landed 5–6 hours late), and comfortably less than "nobody noticed CI has
     been broken for a week". Past this the file is ignored and the RPC takes over, so a
     dead build degrades to the old cost rather than to a frozen globe. */
  const SNAPSHOT_MAX_AGE_MS = 26 * 3600 * 1000;

  function fetchSnapshot() {
    return fetch(SNAPSHOT_URL, { cache: 'no-cache' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (snap) {
        if (!snap || !Array.isArray(snap.rows) || !snap.rows.length) return null;
        const age = Date.now() - Date.parse(snap.generated || '');
        if (!Number.isFinite(age) || age < 0 || age > SNAPSHOT_MAX_AGE_MS) return null;
        return snap;
      })
      .catch(function () { return null; });
  }

  // GET events for a viewport (defaults to the whole globe + the admin window, default 60 days).
  function fetchEvents(opts) {
    if (!REMOTE) return Promise.resolve(null);
    const o = opts || {};
    /* ONLY THE WHOLE-WORLD REQUEST may be served from the file — that is the one the
       snapshot was built for and the only one the app makes on boot. A bounded or
       category-filtered call is somebody asking a different question, and it still goes
       to the database. */
    const wholeWorld = o.minLat == null && o.minLon == null && o.maxLat == null &&
                       o.maxLon == null && !o.categories;
    if (wholeWorld && !o._noSnapshot) {
      return fetchSnapshot().then(function (snap) {
        if (!snap) return fetchEvents({ _noSnapshot: true });
        /* RESPECT THE ADMIN'S WINDOW EVEN IF THE FILE IS WIDER. The builder reads the
           same `windowDays`, but the two can disagree across a config change, and the
           server used to enforce this for us. Dropping anything beyond the window here
           keeps the file honest without rebuilding it. */
        const cutoff = Date.now() + windowDays * 86400000;
        const rows = snap.rows.filter(function (a) {
          const t = Date.parse(a.start_time);
          return !Number.isFinite(t) || t <= cutoff;
        });
        /* The one number the client cannot work out for itself: the payload is capped
             at 3,000, so counting what arrived says nothing about how many exist. The
             builder puts the real figure in the file; absent, it stays null and the
             header simply omits the stat rather than quoting the cap. */
        if (typeof snap.total === 'number' && snap.total > 0) worldTotal = snap.total;
        return rows.map(toEvent);
      });
    }
    const body = {
      min_lat: o.minLat != null ? o.minLat : -90,
      min_lon: o.minLon != null ? o.minLon : -180,
      max_lat: o.maxLat != null ? o.maxLat : 90,
      max_lon: o.maxLon != null ? o.maxLon : 180,
      to_ts: new Date(Date.now() + windowDays * 86400000).toISOString(),   // admin-tunable window
      cats: o.categories || null
    };
    return fetch(BASE + '/rest/v1/rpc/events_in_view', {
      method: 'POST', headers: headers(), body: JSON.stringify(body)
    }).then(function (r) {
      if (!r.ok) throw new Error('events_in_view ' + r.status);
      return r.json();
    }).then(function (rows) { return (rows || []).map(toEvent); });
  }

  // Initial load. Resolves false on any failure; the caller shows that and retries.
  //
  // It waits (briefly) for the admin config first. Loading straight away used the
  // built-in 60-day window; the config then arrived with 120 and app.js re-fetched the
  // whole world with it — two of the heaviest calls the app makes, per visitor, the
  // first thrown away. That doubled load is part of what pushed events_in_view into its
  // statement timeout. Now there is one call, with the window the server has cached.
  function boot() {
    if (!REMOTE) return Promise.resolve(false);
    const cfgReady = getConfig().then(function (cfg) {
      if (cfg && typeof cfg.windowDays === 'number' && cfg.windowDays > 0) setWindowDays(cfg.windowDays);
    });
    // Never let a slow config hold the globe hostage: after 1.5 s, load with what we have.
    const waitCfg = Promise.race([cfgReady, new Promise(function (r) { setTimeout(r, 1500); })]);
    return waitCfg.then(function () {
      const used = windowDays;
      return loadOnce().then(function (ok) {
        // Config landed after the timeout, with a different window → load once more
        // with the right one. Rare; the common path makes exactly one call.
        cfgReady.then(function () {
          if (ok && windowDays !== used) fetchEvents({}).then(function (evs) { if (evs && evs.length) emit(evs); }).catch(function () {});
        });
        return ok;
      });
    });
  }
  // One retry on failure. The timeouts were intermittent — the same call succeeded a
  // second later — so a single retry turns most of them into a short delay instead of
  // an error message.
  function loadOnce() {
    return fetchEvents({}).catch(function (e) {
      console.warn('[EventuallyAPI] live load failed, retrying once:', e.message);
      return new Promise(function (r) { setTimeout(r, 1200); }).then(function () { return fetchEvents({}); });
    }).then(function (events) {
      if (events && events.length) { emit(events); return true; }
      console.warn('[EventuallyAPI] backend reachable but returned 0 events — will retry.');
      return false;
    }).catch(function (e) {
      console.warn('[EventuallyAPI] live load failed, will retry:', e.message);
      return false;
    });
  }

  // Admin-configured AI Host sponsors (Admin → AI Host Script → Sponsors). Public read
  // (RLS allows select; writes are admin-only). Resolves [] when none are configured, so
  // the Host simply never mentions a sponsor. Same table the spoken briefing uses.
  function getSponsors() {
    if (!REMOTE) return Promise.resolve([]);
    return fetch(BASE + '/rest/v1/briefing_sponsors?select=scope,message,weight,enabled,active_from,active_to&enabled=is.true', { headers: headers() })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) { return rows || []; })
      .catch(function () { return []; });
  }

  /* The FULL description for one opened event. The globe payload carries a 200
     character snippet (126) because descriptions were 47% of it — 1,667 kB of
     3.48 MB — and a card clamps to about two lines, so entire Ticketmaster
     blurbs were being shipped 3,000 at a time to show the first hundred
     characters of each.

     One event, on open, like fetchImages and event_counts. Resolves null on any
     failure, so a detail panel keeps the snippet rather than going blank. */
  function fetchDescription(id) {
    if (!REMOTE || !id) return Promise.resolve(null);
    return fetch(BASE + '/rest/v1/events?select=description&event_id=eq.' + encodeURIComponent(id),
      { headers: headers() })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (rows) { return (rows && rows[0] && rows[0].description) || null; })
      .catch(function () { return null; });
  }

  /* ONE EVENT BY ITS ID, for a shared link whose event isn't among those loaded (owner,
     2026-12-21: a shared link opened the city list instead of the event). The same
     public read as everything else here — RLS returns only published events — shaped
     by toEvent like any globe row. Resolves null if it's gone or anything fails. */
  function fetchEventById(id) {
    if (!REMOTE || !id) return Promise.resolve(null);
    return fetch(BASE + '/rest/v1/events?select=event_id,title,description,category,start_time,end_time,city,country,lat,lon,display_source,is_native,sponsored,popularity,source_count,cheapest_source_id,ticket_url,collect_registrations,timezone,venue,address,time_tbc&event_id=eq.' + encodeURIComponent(id) + '&limit=1',
      { headers: headers() })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (rows) { return rows && rows[0] ? toEvent(rows[0]) : null; })
      .catch(function () { return null; });
  }

  /* The booking URL for ONE opened event. Same shape and the same reason as
     fetchDescription above: the globe payload carries a flag, not 3,000 URLs.
     Read from `events.ticket_url` — the column /go itself resolves — rather than
     from event_sources, so the link named here and the link the button follows can
     never disagree. Measured on 2026-10-02: populated for 55,741 of 55,801 upcoming
     events, and identical to event_sources.url wherever both exist. */
  function fetchTicketUrl(id) {
    if (!REMOTE || !id) return Promise.resolve(null);
    return fetch(BASE + '/rest/v1/events?select=ticket_url&event_id=eq.' + encodeURIComponent(id),
      { headers: headers() })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (rows) { return (rows && rows[0] && rows[0].ticket_url) || null; })
      .catch(function () { return null; });
  }

  // Event images for the cards / detail panel, by event id → url (or null when the
  // event has none). They are deliberately NOT in the globe payload: 74 dropped
  // image_url to cut ~40% off every visitor's download, and putting a URL on all 3,000
  // events would add it straight back. Fetching only what's on screen keeps the globe
  // small — one request per opened city list. Resolves {} on any failure (no images,
  // never a broken list).
  function fetchImages(ids) {
    if (!REMOTE || !ids || !ids.length) return Promise.resolve({});
    const q = ids.slice(0, 80).map(encodeURIComponent).join(',');
    return fetch(BASE + '/rest/v1/events?select=event_id,image_url&event_id=in.(' + q + ')', { headers: headers() })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        const m = {};
        (rows || []).forEach(function (r) { m[r.event_id] = r.image_url || null; });
        return m;
      })
      .catch(function () { return {}; });
  }

  /* THE FACTS FOR A CARD'S SUMMARY (owner, 2026-12-21). About two thirds of Ticketmaster
     events come with no description. Their performers and genre are known, but they are
     not in the globe payload (every byte there is paid by every visitor), so they are
     fetched here for the cards actually opened: one request per feed, like fetchImages.
     Resolves {} on any failure — the summary then uses what the card already knows. */
  function fetchFacts(ids) {
    if (!REMOTE || !ids || !ids.length) return Promise.resolve({});
    const q = ids.slice(0, 80).map(encodeURIComponent).join(',');
    return fetch(BASE + '/rest/v1/events?select=event_id,venue,performers,src_segment,src_genre,src_subgenre&event_id=in.(' + q + ')', { headers: headers() })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        const m = {};
        (rows || []).forEach(function (r) {
          m[r.event_id] = { venue: r.venue || null, performers: Array.isArray(r.performers) ? r.performers : [], segment: r.src_segment || null, genre: r.src_genre || null, subgenre: r.src_subgenre || null };
        });
        return m;
      })
      .catch(function () { return {}; });
  }

  // Remote app config (admin-tunable). Resolves null if unavailable → code defaults.
  // One request shared by every caller: boot() and app.js both need it at start-up.
  let configP = null;
  function getConfig() {
    if (!REMOTE) return Promise.resolve(null);
    if (!configP) {
      configP = fetch(BASE + '/rest/v1/app_config?select=config&limit=1', { headers: headers() })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (rows) { return (rows && rows[0] && rows[0].config) || null; })
        .catch(function () { return null; });
    }
    return configP;
  }

  // Full-database search (any approved upcoming event, not just the loaded globe).
  function search(q) {
    if (!REMOTE || !q) return Promise.resolve([]);
    return fetch(BASE + '/rest/v1/rpc/search_events', {
      method: 'POST', headers: headers(), body: JSON.stringify({ q: q })
    }).then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) { return rows || []; })
      .catch(function () { return []; });
  }

  /* ONE fixed spoken line, cached server-side per (voice, language) — currently only
     `location`, the host asking where you are.
     ⚠️ FETCHED WITH THE ANON KEY ON PURPOSE. `hostvoice.getStinger` cannot be reused:
     it calls `accessToken()` and resolves null when signed out — and a listener with no
     home area set is overwhelmingly a signed-out one, which is exactly who this is for.
     Resolves null on any failure, so the host simply falls back to its usual opener. */
  function askClip(kind, lang) {
    if (!REMOTE || !kind) return Promise.resolve(null);
    return fetch(BASE + '/functions/v1/briefing', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ ask: kind, lang: (lang || 'en').slice(0, 2) })
    }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { return (j && j.url) ? { url: j.url, text: j.text || '' } : null; })
      .catch(function () { return null; });
  }

  /* The CITY rows of the dropdown, with a real count (SQL 153).
   *
   * These used to be derived by grouping whatever `search_events` returned — but that
   * ends in `limit 80`, so "Chicago — 49 events" meant "49 of the 80 rows I happened
   * to return are in Chicago". A truncation artefact presented as a count; the true
   * figure was 298.
   *
   * Resolves [] on ANY failure, including the function not existing yet, so the
   * caller falls back to the old grouping and the dropdown never goes blank. */
  function searchCities(q) {
    if (!REMOTE || !q) return Promise.resolve([]);
    return fetch(BASE + '/rest/v1/rpc/search_cities', {
      method: 'POST', headers: headers(), body: JSON.stringify({ q: q })
    }).then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) { return Array.isArray(rows) ? rows : []; })
      .catch(function () { return []; });
  }

  // Free "Today's briefing" — LLM-authored spoken script SHARED per cluster cell,
  // delivered by the device's own voice. The briefing is keyed server-side by the
  // grid cell of {lat,lon} (not the geocoded city), so everyone in an area hears
  // one script and cost stays ~one call per cell/day. Resolves { text } or null so
  // the caller can fall back to a locally-built briefing. opts: {city,lat,lon,lang,day}
  // (city is display-only; day is the caller's LOCAL date YYYY-MM-DD).
  function dailyBriefing(opts) {
    if (!REMOTE) return Promise.resolve(null);
    const o = opts || {};
    return fetch(BASE + '/functions/v1/briefing', {           // unified provider (free = text)
      method: 'POST', headers: headers(),
      body: JSON.stringify({
        city: o.city || null, lat: (o.lat != null ? o.lat : null), lon: (o.lon != null ? o.lon : null),
        lang: o.lang || 'en', day: o.day || null,
        // Home cell → the server serves a short "city headline" when exploring
        // (cheaper Claude generation as well as cheaper audio).
        home_lat: (o.homeLat != null ? o.homeLat : null),
        home_lon: (o.homeLon != null ? o.homeLon : null)
      })
    }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { return (d && d.text) ? d : null; })
      .catch(function () { return null; });
  }

  global.EventuallyAPI = {
    config: { remote: REMOTE, baseUrl: BASE },
    boot: boot,
    onData: onData,
    worldTotal: function () { return worldTotal; },
    fetchEvents: fetchEvents,
    setWindowDays: setWindowDays,
    toEvent: toEvent,
    getConfig: getConfig,
    fetchImages: fetchImages,
    fetchFacts: fetchFacts,
    fetchEventById: fetchEventById,
    fetchDescription: fetchDescription,
    fetchTicketUrl: fetchTicketUrl,
    getSponsors: getSponsors,
    search: search,
    searchCities: searchCities,
    askClip: askClip,
    dailyBriefing: dailyBriefing
  };
})(window);
