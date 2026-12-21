/* Eventually — app orchestrator. Wires the globe, timeline, AI host, event card,
 * auth modal and coordinator portal together. Front-end demo (no backend). */
(function () {
  'use strict';

  const D = window.EventuallyData;
  const P = window.EventuallyProfile;
  // Anyone who selected a language before it was gated (or whose saved code no longer
  // exists) would otherwise be stranded on a language the picker can't unset. Fall back to
  // English on load so the Host always has a language it can actually speak well.
  (function normalizeSavedLanguage() {
    const I = window.EventuallyI18n; if (!I || !P) return;
    const saved = (P.get() || {}).language;
    if (!saved || saved === 'en') return;
    const meta = I.LANGS.find(function (l) { return l.code === saved; });
    if (!meta || meta.soon) P.set({ language: 'en' });
  })();
  const M = window.EventuallyMonetize;
  const A = window.EventuallyAuth;
  const S = window.EventuallySubscriptions;   // provider-agnostic subscription/trial service
  /* THE NEW DESIGN, behind its switch (index.html <head>, /test/). null for everyone
     who has not opened /test — and then every `if (CARDS)` below is skipped and the
     app behaves exactly as it did. Wired in initCards() further down. */
  const CARDS = (document.documentElement.classList.contains('ui-cards') && window.EventuallyCards) || null;
  let cardsTapPoint = null;                    // where a spike was tapped — the card grows from there
  let subState = null;                         // last my_subscription() result (null = unknown / RPCs not deployed / anon)
  const authReal = !!(A && A.enabled);
  // With real auth on, signed-in state comes ONLY from a live Supabase session
  // (set in onChange) — never from cached localStorage. This avoids showing a
  // false "signed in / Plus" before (or without) a verified session.
  let user = (!authReal && P.get().name) ? { name: P.get().name, provider: 'saved' } : null;
  let selectedDate = D.TODAY;
  let interestFilterActive = false;     // Plus "advanced filtering"
  const activeTypes = {};               // "Event types" globe filter (all on by default)
  D.categoryNames().forEach(function (c) { activeTypes[c] = true; });
  // Runtime config — admin-tunable via the app_config table; these are the code
  // defaults used until (and if) the remote config loads.
  let RT = { spikes: { priority: 18, fair: 15, sponsored: 12 }, maxClusters: 0, adsEnabled: true, hostEnabled: true,
             hostLines: null, hostVoice: { rate: 0.98, pitch: 1.0 }, twoHost: false,
             // Eventually Plus is PARKED ("coming soon") for now — the subscription infra
             // stays intact; the UI shows a waitlist instead of upgrade/trial CTAs. Admin
             // re-enables Plus later via app_config.config.plus.comingSoon === false.
             plusComingSoon: true,
             // PLUS-ONLY SHOW (Admin → Subscriptions, OFF by default): the full two-host
             // show for Plus + trial only; free hears the short greeting, then music. Only
             // takes effect once Plus is live (plusComingSoon false) — see showLocked().
             plusOnlyShow: false, trialDays: null,
             pinned: [], hiddenCities: [], hiddenEvents: [], _hidEv: {}, _hidCity: {} };
  // Stripe TEST MODE on this device (?billingtest=1, see billing.js): Plus is shown as
  // live HERE ONLY, so the owner can run a sandbox purchase end to end.
  function billingTest() { return !!(window.EventuallyBilling && window.EventuallyBilling.testMode); }
  if (billingTest()) RT.plusComingSoon = false;
  function applyHidden() {
    RT._hidEv = {}; (RT.hiddenEvents || []).forEach(function (id) { RT._hidEv[id] = 1; });
    RT._hidCity = {}; (RT.hiddenCities || []).forEach(function (c) { RT._hidCity[String(c).toLowerCase()] = 1; });
  }
  // "You are here" + nearby-events (within NEAR_KM of the user's chosen location).
  let userLoc = null;
  let freeIntroPlayed = false;          // the free upsell intro plays in full once per session
  let _locationAsked = false;           // the host asks where you are at most once a session
  const NEAR_KM = 50;
  // "Events happening near you today" — live/upcoming within NEAR_KM of the user's
  // location (or all upcoming if no location). Feeds the free intro's spoken count.
  function nearCount() {
    const loc = P.get().location || userLoc;
    const upcoming = D.getEvents().filter(function (e) { const t = D.typeForDate(e, selectedDate); return t === 'live' || t === 'upcoming'; });
    if (!loc) return 0;                 // no location → backend uses a generic (no-number) line
    return upcoming.filter(function (e) { return haversineKm(loc.lat, loc.lon, e.lat, e.lon) <= NEAR_KM; }).length;
  }
  function haversineKm(a1, o1, a2, o2) {
    const R = 6371, d = Math.PI / 180, dLat = (a2 - a1) * d, dLon = (o2 - o1) * d;
    const s = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a1 * d) * Math.cos(a2 * d) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  // Render an admin template ("{event} in {city}") from a line's data dict.
  function renderTemplate(tmpl, data) {
    return String(tmpl).replace(/\{(\w+)\}/g, function (_, k) {
      const v = data ? data[k] : null;
      if (v == null) return '';
      return (typeof v === 'number') ? v.toLocaleString() : String(v);
    }).replace(/\s{2,}/g, ' ').trim();
  }

  // location-popup state (declared early: the timeline fires onChange during
  // construction, which calls rerenderPlace before the popup section runs)
  const place = document.getElementById('place');
  const placeList = place.querySelector('.place-list');
  let activeClusterId = null;
  let focusEventId = null;

  /* ---------- toast ---------- */
  const toastEl = document.getElementById('toast');
  let toastT;
  // `ms` lets a longer message (e.g. the publishing-limit wall, which carries a date and
  // an email address) stay on screen long enough to actually be read.
  /* An optional third argument makes a toast actionable: { label, onTap }.
     ⚠️ `pointer-events: none` on `.toast` means a plain toast can never swallow a tap
     on the globe underneath — so the ACTION variant has to re-enable them (see the CSS)
     and must therefore only be used when there is genuinely something to tap.
     ℹ️ `textContent = msg` also clears any button left by the previous toast; keep that
     assignment first or they accumulate. */
  window.EventuallyToast = function (msg, ms, action) {
    toastEl.textContent = msg;
    toastEl.classList.toggle('has-act', !!(action && action.label));
    if (action && action.label) {
      const b = document.createElement('button');
      b.className = 'toast-act';
      b.textContent = action.label;
      b.addEventListener('click', function () {
        clearTimeout(toastT);
        toastEl.classList.remove('show');
        try { action.onTap(); } catch (e) { console.warn('[toast] action failed', e); }
      });
      toastEl.appendChild(b);
    }
    toastEl.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(function () { toastEl.classList.remove('show'); }, ms || 2600);
  };

  /* ---------- globe ---------- */
  const globe = new window.EventuallyGlobe(document.getElementById('globe'));
  globe.setClusters(D.getClusters());

  // Per location, derive for the selected date: counts, pulse (live/soon), an
  // aggregate popularity, colour, a priority score, continent, and zoom LOD. Then
  // pick the budgeted spike set. Designed to stay clean from 500 to 50,000 events.
  const WEEK_MS = 7 * 86400000;
  // How many events a cluster needs before it may spike without something being live.
  // See the long note at `_eligible` — this must stay reachable for the payload we
  // actually ship, or the globe's spikes become a clock instead of a map.
  const SPIKE_MIN_EVENTS = 2;
  function continentOf(lat, lon) {
    if (lon >= -170 && lon < -30 && lat >= 7) return 'NA';
    if (lon >= -92 && lon < -30 && lat < 7) return 'SA';
    if (lon >= -25 && lon < 45 && lat >= 35) return 'EU';
    if (lon >= -20 && lon < 60 && lat < 35) return 'AF';
    if (lon >= 110 && lat < 0) return 'OC';
    return 'AS';
  }
  function refreshMarkers() {
    const interests = (interestFilterActive && P.get().plus) ? P.effectiveInterests(D.getById) : null;
    const selMs = selectedDate.getTime();
    D.getClusters().forEach(function (c) {
      let vis = 0, live = 0, soon = 0, maxPop = 0, col = null, bestPop = -1, featured = false, editor = false, likeSum = 0, nat = false, natCount = 0;
      const ids = c.eventIds;
      for (let k = 0; k < ids.length; k++) {
        const ev = D.getById(ids[k]);
        if (RT._hidEv[ev.id] || RT._hidCity[(ev.city || '').toLowerCase()]) continue;   // admin-hidden
        if (!activeTypes[ev.category]) continue;
        if (interests && interests.length && interests.indexOf(ev.category) < 0) continue;
        const t = D.typeForDate(ev, selectedDate);
        if (t === 'past') continue;
        vis++;
        if (t === 'live') live++;
        else if (ev.date.getTime() - selMs <= WEEK_MS) soon++;   // starts within 7 days
        if (ev.sponsored) featured = true;
        if (ev.editor) editor = true;
        if (ev.is_native) { nat = true; natCount++; }   // Eventually-published (native) event here
        const p = D.popularity(ev);
        if (p > maxPop) maxPop = p;
        if (p > bestPop) { bestPop = p; col = ev.categoryColor; }
        likeSum += ev._rank != null ? ev._rank : ev.likes;   // ranking weight, never shown
      }
      c._visible = vis;
      c._hasLive = live > 0;
      c._pulse = (live > 0) || (soon > 0);                       // pulse if live now OR soon
      c._pop = Math.min(1, maxPop + 0.035 * Math.min(10, vis));
      c._color = col || '#CB5A3C';
      c._featured = featured; c._editor = editor;
      c._score = live * 3 + maxPop * 4 + (soon > 0 ? 1.5 : 0) + (featured ? 6 : 0) +
        (editor ? 4 : 0) + Math.min(4, vis * 0.05) + Math.min(3, likeSum / 3000);
      c._hasNative = nat;
      // Only pulse a spike when EVERY event under it was published on Eventually. A mixed
      // cluster (1 native among 40 imported) would over-signal and make the marker a lie.
      c._allNative = vis > 0 && natCount === vis;
      /* 🔴 THIS THRESHOLD MUST STAY REACHABLE — it was `vis >= 10` and had become DEAD.
         It was written when the payload concentrated many events into few cities. `139`
         then deliberately spread the 3,000 entries across EVERY city, to stop Europe
         vanishing from the globe — which fixed that, and silently killed this branch.
         Measured 2026-10-07: the largest cluster in the entire payload holds **3**
         events, and **0 of 1,812 clusters reach 10**.
         With the only other route being `live > 0`, eligibility collapsed into a CLOCK:
         at 01:20 UTC — the middle of Europe's night — Europe had 757 clusters, 0 live
         and therefore 0 spikes, while North America had 63. The owner reported the
         globe going dark over Europe twice, and this was why the second time.
         ⚠️ 2 is the faithful translation of the original intent ("more than one thing
         on") against the payload we actually ship: 1,153 of 1,812 clusters qualify,
         against 0 before. If the payload shape changes again, re-check this number. */
      c._eligible = featured || editor || live > 0 || vis >= SPIKE_MIN_EVENTS;
      // Native (Eventually-published) clusters always show their dot, at any zoom.
      c._lodMin = nat ? 0 : ((c._visible >= 14) ? 0.95 : (c._visible >= 5 ? 1.4 : 2.0));
      // Events near the user's location are always revealed.
      c._near = !!(userLoc && vis > 0 && haversineKm(userLoc.lat, userLoc.lon, c.lat, c.lon) <= NEAR_KM);
      if (c._near) c._lodMin = 0;
      if (!c._continent) c._continent = continentOf(c.lat, c.lon);
    });
    selectSpikes();
  }

  // Global spike budget: 18 top-priority + 15 continent-fair + 12 sponsored
  // (max 3 sponsored / continent, rotating). Everything else stays a dot.
  let spikeRotation = 0;
  function selectSpikes() {
    const all = D.getClusters();
    all.forEach(function (c) { c._spike = false; c._spikeKind = null; });
    const pool = all.filter(function (c) { return c._visible > 0 && c._eligible; })
      .sort(function (a, b) { return b._score - a._score; });
    const chosen = {};
    const mark = function (c, kind) { chosen[c.id] = true; c._spike = true; c._spikeKind = kind; c._lodMin = 0; };

    // sponsored — rotate so we never show more than 3 per continent / 12 total
    const spon = {};
    pool.forEach(function (c) { if (c._featured) (spon[c._continent] = spon[c._continent] || []).push(c); });
    let s = 0;
    Object.keys(spon).forEach(function (cont) {
      const list = spon[cont], start = list.length > 3 ? (spikeRotation % list.length) : 0;
      for (let k = 0; k < Math.min(3, list.length) && s < RT.spikes.sponsored; k++) {
        const c = list[(start + k) % list.length];
        if (!chosen[c.id]) { mark(c, 'sponsored'); s++; }
      }
    });
    // global top priority
    let g = 0;
    for (let i = 0; i < pool.length && g < RT.spikes.priority; i++) if (!chosen[pool[i].id]) { mark(pool[i], 'priority'); g++; }
    /* Continent fairness — round-robin so every continent is represented.
       ⚠️ THIS PASS COULD NOT DO ITS JOB, because it drew only from `pool`, which is
       pre-filtered by `_eligible`. A continent where nothing happened to be live had no
       eligible cluster at all, so the pass meant to GUARANTEE representation silently
       skipped it — exactly how Europe went dark at 01:20 UTC.
       So it now falls back to the best-scoring cluster on that continent that has any
       visible event. With the threshold fixed above this rarely fires, and it is the
       reason "every continent is represented" is now true at any hour rather than only
       when the clock is kind. */
    const anyVisible = all.filter(function (c) { return c._visible > 0; })
      .sort(function (a, b) { return b._score - a._score; });
    const conts = ['NA', 'SA', 'EU', 'AF', 'AS', 'OC'];
    let f = 0, progress = true;
    while (f < RT.spikes.fair && progress) {
      progress = false;
      for (let ci = 0; ci < conts.length && f < RT.spikes.fair; ci++) {
        const cont = conts[ci];
        const c = pool.find(function (x) { return x._continent === cont && !chosen[x.id]; })
          || anyVisible.find(function (x) { return x._continent === cont && !chosen[x.id]; });
        if (c) { mark(c, 'fair'); f++; progress = true; }
      }
    }
    // Admin-pinned cities ALWAYS spike, with their chosen type.
    (RT.pinned || []).forEach(function (pin) {
      if (!pin || !pin.city) return;
      const key = String(pin.city).toLowerCase();
      const c = all.find(function (x) { return x._visible > 0 && x.city && x.city.toLowerCase() === key; });
      if (!c) return;
      c._spike = true; c._lodMin = 0;
      c._spikeKind = pin.type === 'sponsored' ? 'sponsored' : 'priority';
      if (pin.type === 'sponsored') c._featured = true;
      if (pin.type === 'editor') c._editor = true;
    });
  }
  function highestPriorityCluster() {
    let best = null, bs = -1;
    D.getClusters().forEach(function (c) { if (c._visible > 0 && c._score > bs) { bs = c._score; best = c; } });
    return best;
  }
  refreshMarkers();
  setInterval(function () { spikeRotation++; selectSpikes(); }, 35000);  // rotate ~ every spike cycle

  // A spike tap is the one place people hop quickly between cities, so it is the one place
  // the host waits to see whether they stay before paying for a new briefing.
  /* TAPPING A SPIKE USED TO SHOW A DIFFERENT NUMBER FROM SEARCHING THE SAME CITY.
   *
   * The worldwide payload caps a city at 10 entries (SQL 139), so a spike only ever
   * held a SAMPLE — Chicago's showed 2. Searching "Chicago" went through
   * goToSearchResult, which fetches that area's own box first, and showed 298. Same
   * city, same panel, two numbers, decided purely by how you got there.
   *
   * So fetch the box here too. The panel opens IMMEDIATELY with what is already
   * loaded — waiting half a second on a tap would be worse than the bug — and fills
   * in when the box lands. */
  globe.onMarkerClick = function (id) {
    if (CARDS) cardsTapPoint = spikePoint(id);
    openPlace(id, null, { dwell: true });
    hydrateCluster(id);
  };
  const _hydrated = {};
  function hydrateCluster(id) {
    const c = clusterById(id);
    if (!c || c.lat == null || c.lon == null) return;
    // Once per city per session: a second tap must not re-fetch.
    const key = String(c.city || '').toLowerCase() + '|' + c.lat.toFixed(1) + ',' + c.lon.toFixed(1);
    if (_hydrated[key]) return;
    _hydrated[key] = true;
    if (!(window.EventuallyAPI && window.EventuallyAPI.config.remote && window.EventuallyAPI.fetchEvents)) return;
    const wantCity = c.city, wantLat = c.lat, wantLon = c.lon;
    window.EventuallyAPI.fetchEvents({ minLat: wantLat - 0.4, maxLat: wantLat + 0.4, minLon: wantLon - 0.6, maxLon: wantLon + 0.6 })
      .then(function (evs) {
        if (!evs || !evs.length) return;
        // Merging rebuilds the clusters, so the id we opened with is now stale —
        // re-resolve by name and proximity, exactly as the search path does.
        if (activeClusterId !== id) return;              // user moved on; leave them alone
        D.mergeEvents(evs); markMine();
        globe.setClusters(D.getClusters()); refreshMarkers(); updateStats();
        if (!place.classList.contains('open') && !(CARDS && CARDS.isOpen())) return;   // panel closed meanwhile
        const near = clusterForSearch({ city: wantCity, lat: wantLat, lon: wantLon });
        if (near && near.cluster && near.km <= NEAR_OPEN_KM) openPlace(near.cluster.id);
      })
      .catch(function () { _hydrated[key] = false; });   // a failed fetch may be retried
  }
  // Hovering only shows the label now. It used to pre-generate the hovered city's briefing
  // (up to 12 a session, desktop only). That was pure speculation: it paid for cities the
  // pointer merely passed over. The popular cities are now made each morning instead
  // (91_briefing_pregen.sql), which serves everyone, including phones.
  globe.onMarkerHover = function (id) {
    const tip = document.getElementById('hovertip');
    tip.style.opacity = id ? 1 : 0;
    if (id) {
      const c = clusterById(id);
      const n = c._visible;
      tip.textContent = (c.city ? c.city + ' · ' : '') + n + ' event' + (n === 1 ? '' : 's');
    }
  };
  function clusterById(id) { return D.getClusters().find(function (c) { return c.id === id; }); }

  /* ---------- "Types" dropdown (right end of the search bar) ---------- */

  /* 🔙 v305 PUT A LIVE COUNT ON EVERY CHIP and dimmed the types with none — Nightlife
     has never held an event, Tech holds a couple of dozen, and since v303 tapping one
     empties the globe. The owner looked at it and asked for it out (v307), so the chips
     are a plain list again and an empty type is tappable like any other. Removed whole
     rather than left half-on: a greyed-out chip with no number is a state nobody can
     read. The counting itself is six lines over the loaded clusters if it is ever
     wanted back — the universe it has to match is `refreshMarkers`, minus activeTypes. */
  const typesBtn = document.getElementById('types-btn');
  const typesMenu = document.getElementById('types-menu');
  function renderTypesMenu() {
    const cats = D.categoryNames();
    const allOn = cats.every(function (c) { return activeTypes[c]; });
    let h = '<button class="topt topt-all' + (allOn ? ' on' : '') + '" data-type="__all">All event types</button>';
    h += cats.map(function (c) {
      return '<button class="topt' + (activeTypes[c] ? ' on' : '') + '" data-type="' + c + '">' +
        '<span class="tdot" style="background:' + D.CATEGORIES[c] + '"></span>' + c +
        '<span class="tcheck">' + (activeTypes[c] ? '✓' : '') + '</span></button>';
    }).join('');
    typesMenu.innerHTML = h;
    const sel = cats.filter(function (c) { return activeTypes[c]; }).length;
    const badge = typesBtn.querySelector('.types-badge');
    if (allOn) { badge.style.display = 'none'; typesBtn.classList.remove('active'); }
    else { badge.style.display = ''; badge.textContent = sel; typesBtn.classList.add('active'); }
  }
  typesBtn.addEventListener('click', function (e) {
    e.stopPropagation(); renderTypesMenu(); typesMenu.classList.toggle('show');
  });
  typesMenu.addEventListener('click', function (e) {
    const b = e.target.closest('[data-type]'); if (!b) return;
    const cats = D.categoryNames();
    if (b.dataset.type === '__all') { cats.forEach(function (c) { activeTypes[c] = true; }); }
    else {
      const c = b.dataset.type;
      if (cats.every(function (x) { return activeTypes[x]; })) cats.forEach(function (x) { activeTypes[x] = (x === c); });
      else { activeTypes[c] = !activeTypes[c]; if (cats.every(function (x) { return !activeTypes[x]; })) cats.forEach(function (x) { activeTypes[x] = true; }); }
    }
    renderTypesMenu(); refreshMarkers(); rerenderPlace();
  });
  document.addEventListener('click', function (e) { if (!e.target.closest('.types-wrap')) typesMenu.classList.remove('show'); });
  renderTypesMenu();

  let _raf;
  function loop() { globe.render(); _raf = requestAnimationFrame(loop); }
  _raf = requestAnimationFrame(loop);
  // debug hooks (let a screenshot tool capture a still frame)
  window.__eventually = {
    globe: globe,
    freeze: function () { cancelAnimationFrame(_raf); globe.render(); },
    resume: function () { _raf = requestAnimationFrame(loop); },
    // AI-Host hook (architecture only, not wired): the current top cluster + pan-to.
    highestPriorityCluster: function () { return highestPriorityCluster(); },
    flyToTopCluster: function () { const c = highestPriorityCluster(); if (c) globe.flyTo(c.lat, c.lon); return c; }
  };

  /* ---------- globe controls (pause spin / zoom) ---------- */
  const spinBtn = document.getElementById('ctl-spin');
  spinBtn.addEventListener('click', function () {
    const paused = globe.togglePaused();
    spinBtn.querySelector('.ic-pause').style.display = paused ? 'none' : '';
    spinBtn.querySelector('.ic-play').style.display = paused ? '' : 'none';
    spinBtn.classList.toggle('active', paused);
    spinBtn.setAttribute('aria-label', paused ? 'Resume spin' : 'Pause spin');
    window.EventuallyToast(paused ? 'Spin paused — tap any marker.' : 'Spin resumed.');
  });
  document.getElementById('ctl-zoom-in').addEventListener('click', function () { globe.zoomBy(1.25); });
  document.getElementById('ctl-zoom-out').addEventListener('click', function () { globe.zoomBy(0.8); });

  /* ---------- timeline ---------- */
  const timeline = new window.EventuallyTimeline(document.getElementById('timeline'), {
    today: D.TODAY,
    onChange: function (date) { selectedDate = date; refreshMarkers(); updateStats(); rerenderPlace(); },
    getDensity: function (off) {
      return D.getEvents().filter(function (e) { return e.dayOffset === off; }).length;
    }
  });
  // The timeline is HIDDEN, not removed (owner's call, 2026-09-18: not enough value to
  // justify the space). It is still built and still drives `selectedDate`, which simply
  // stays on today. To bring it back, set this to true — the CSS under `body.no-timeline`
  // puts the globe controls back above it, and the two pieces of copy that mention it
  // (the empty-place message and its Help Centre question) reappear on their own.
  const SHOW_TIMELINE = false;
  // Live updates stay WORKING (updates.js, event page + My Events) but are not promoted
  // (owner, 2026-09-19). This hides the Help Centre question; coordinator.js and
  // tools/build-city-pages.js carry their own flag of the same name for their mentions.
  const LIVE_UPDATES_PROMO = false;
  document.body.classList.toggle('no-timeline', !SHOW_TIMELINE);

  /* ---------- AI host ("eventually" Host) ---------- */
  // Captions rotate continuously; pressing play speaks them. The narrator pulls
  // from live events + the user's profile, with rate-limited sponsor reads.
  // The location the AI host focuses on — follows the ACTIVE (viewed) location, not
  // just home: set by the location chip (home), by searching, AND by tapping a city
  // cluster. null → not yet set (fall back to home / worldwide).
  let activeBriefingLocation = null;
  const narrator = window.EventuallyNarrator.create({
    data: D, profile: P, monetize: M,
    selectedDate: function () { return selectedDate; },
    // What the live DJ leads with: a searched/tapped city if set, else the user's
    // home. `exploring` is true when that focus is a place other than home.
    getFocus: function () {
      const home = P.get().location || null;
      const loc = activeBriefingLocation || home;
      const city = (loc && loc.city) ? loc.city : null;
      const exploring = !!(activeBriefingLocation && loc && (!home ||
        (loc.city || '').toLowerCase() !== (home.city || '').toLowerCase()));
      return { loc: loc, city: city, exploring: exploring };
    }
  });
  const music = new window.EventuallyMusic();   // duckable bed, swaps to a real file if provided
  // Music mute is a per-user preference (music only — narration always plays).
  /* The music mute preference is IGNORED while the speaker button is hidden (see
     SHOW_MUTE in aihost.js, owner 2026-09-24). Anyone who muted the music before it was
     taken away would otherwise be stuck in permanent silence with no control to undo it —
     and would reasonably report the music as broken. The stored value is left untouched,
     so bringing the button back restores their choice with it. */
  let musicMuted = false;
  try {
    musicMuted = localStorage.getItem('ev_mute_music') === '1' &&
                 !!(window.EventuallyAIHost && window.EventuallyAIHost.SHOW_MUTE);
  } catch (e) {}
  music.setMuted(musicMuted);
  const I18n = window.EventuallyI18n;
  const aiHost = new window.EventuallyAIHost(document.getElementById('ai-host'), {
    getLine: function () {                       // localize the structured line to the user's language
      let line = narrator.next();
      // Skip admin-disabled line types (cap attempts to avoid loops).
      let guard = 0;
      while (RT.hostLines && RT.hostLines[line.kind] && RT.hostLines[line.kind].on === false && guard++ < 8) {
        line = narrator.next();
      }
      const lang = P.get().language || 'en';
      const ov = RT.hostLines && RT.hostLines[line.kind];
      let text;
      // English admin override (skip the greeting's no-recs + exploring forms — the
      // template has no override slot for those).
      if (lang === 'en' && ov && ov.text && !(line.kind === 'greeting' && line.data && (!line.data.hasRecs || line.data.exploring))) {
        text = renderTemplate(ov.text, line.data || {});
      } else {
        text = I18n.format(line, lang);
      }
      return { text: text, kind: line.kind, sponsor: line.sponsor, lang: I18n.bcp(lang), rtl: I18n.isRTL(lang) };
    },
    onPlay: function () { music.start(); narrator.reset(); },   // bed on + lead with the user's area
    onPause: function () { music.stop(); },
    onSpeakStart: function () { music.duck(true); },   // duck under the voice
    onSpeakEnd: function () { music.duck(false); },    // swell between segments
    // Is sound REALLY coming out? Used only to catch a start the browser refused, so the
    // play/pause icon can't claim to be playing over silence (see _verifyAudible).
    audioLive: function () {
      try { return !!(music && music.audioEl && !music.audioEl.paused && !music.audioEl.ended); }
      catch (e) { return false; }
    },
    // Cost-optimized "radio" model: a SHARED, cached ElevenLabs briefing keyed by
    // CLUSTER CELL (Plus only) — a RICHER Claude script than the free tier, same
    // location model. null → the host uses the free browser-voice rotation.
    // opts.peek → only return a briefing that already exists; never create one.
    getBriefing: function (quick, opts) {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.enabled) return Promise.resolve(null);
      const loc = activeBriefingLocation || P.get().location;   // follows the searched/viewed cell
      const home = P.get().location;                            // the user's OWN cell (cost control)
      const city = (loc && loc.city) ? loc.city : null;
      const now = new Date();
      const day = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
      // home_* lets the server detect EXPLORATION (a non-home cell) and serve a short
      // cached "city headline" instead of minting a full briefing. `quick` (a city SWITCH)
      // forces that short headline too, so a switched city synthesizes fast even with no home.
      const base = { city: city, lat: loc && loc.lat, lon: loc && loc.lon, quick: !!quick,
        lang: P.get().language || 'en', day: day, homeLat: home && home.lat, homeLon: home && home.lon,
        peek: !!(opts && opts.peek) };
      // TWO-HOST mode → ONE cached conversation for EVERYONE (free + Plus), fetched
      // with the anon key (no Plus token needed).
      if (RT.twoHost) {
        if (showLocked()) return Promise.resolve(null);       // Plus-only show: belt and braces (aihost.js never asks)
        return window.EventuallyHostVoice.getConversation(base);
      }
      // Single-host mode → Plus only (free tier gets the brief greeting instead).
      if (!P.get().plus) return Promise.resolve(null);
      const interests = (P.effectiveInterests(D.getById) || []).slice(0, 3);
      const saved = (P.get().saved || []).length;
      return window.EventuallyHostVoice.getBriefing(Object.assign({ interests: interests, saved: saved }, base));
    },
    // Premium (Plus) is ElevenLabs from the very first word: a short, cached
    // ElevenLabs stinger plays instantly while the full briefing synthesizes — no
    // browser-voice greeting. (Free is browser voice throughout; Plus is premium
    // throughout.) Returns null for Free → the free browser-voice show runs instead.
    // NO LONGER PLUS-ONLY. A cold city takes ~30s to write and voice, and free listeners
    // spent that time hearing only the music bed — which reads as the Host being broken.
    // This is one clip per (voice, language), cached forever and shared by everyone, so it
    // costs a single synthesis ever rather than anything per listener.
    getStinger: function () {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.enabled) return Promise.resolve(null);
      return window.EventuallyHostVoice.getStinger(P.get().language || 'en');
    },
    /* THE SPOKEN LOCATION ASK — the host's own voice, in place of the stinger, when it
       does not know where the listener is.
       🔑 It is not only a nicety. `exploring` — the cheap-headline cost control — is
       `hasHome && cellKey(here) !== cellKey(home)`, so **with no home set it can never be
       true and the listener gets the FULL-LENGTH briefing for whatever city they land
       on.** Asking closes that and makes the briefing about their own week.
       Once per session and only while there is genuinely no home area: a host that asks
       twice is a host people turn off. */
    /* ⚠️ THE "ONCE" IS SPENT WHEN IT SPEAKS, NOT WHEN IT IS FETCHED — and that
       distinction is the whole reason this works. The host AUTO-STARTS on load, before
       any user gesture, so its first run is routinely blocked by the browser's autoplay
       policy. Burning the flag here meant the one ask was consumed by a run that never
       made a sound, and pressing Play afterwards got null: wired correctly, clip
       resolving, never heard. Setting it in `onLocationAsk` — which fires immediately
       before `_audioSpeak` — ties it to the words actually playing.
       Re-fetching in the meantime is free: the clip is content-hash cached (≈1s). */
    // Synchronous, because `_rotate` checks it on every tick and a promise there would
    // stall a tick each time there was nothing to ask.
    needsLocationAsk: function () { return !_locationAsked && !homeLoc(); },
    getLocationAsk: function () {
      if (_locationAsked || homeLoc()) return Promise.resolve(null);
      const API = window.EventuallyAPI;
      if (!API || !API.askClip) return Promise.resolve(null);
      return API.askClip('location', P.get().language || 'en');
    },
    // Fires as the clip starts. Spends the once-per-session, and draws the eye to the
    // button the host just named — so the hint can't appear without the words.
    onLocationAsk: function () {
      _locationAsked = true;
      track('host_location_ask');
      const b = document.getElementById('nav-location');
      if (!b) return;
      b.classList.add('ask-pulse');
      setTimeout(function () { b.classList.remove('ask-pulse'); }, 12000);
    },
    // FREE: a brief cached ElevenLabs intro (count + upsell first time, short after),
    // then narration stops and the music bed continues. Never the browser voice.
    getFreeGreeting: function () {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.enabled) return Promise.resolve(null);
      if (P.get().plus) return Promise.resolve(null);
      const h = new Date().getHours();
      const part = h < 12 ? 'morning' : (h < 18 ? 'afternoon' : 'evening');
      const full = !freeIntroPlayed; freeIntroPlayed = true;
      return window.EventuallyHostVoice.getFreeGreeting({ part: part, lang: P.get().language || 'en', count: nearCount(), full: full });
    },
    // Plus-only show (Admin switch, off by default): see showLocked().
    isLocked: function () { return showLocked(); },
    onLocked: function (why) { if (why === 'greeting') maybeShowOffer(); },
    // The official "Welcome to Eventually…" opener. The Host plays this FIRST (both
    // tiers) unless the launch splash already spoke it this session — same cached clip,
    // so no extra ElevenLabs cost. Returns null when voice isn't available.
    getWelcome: function () {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.getWelcome) return Promise.resolve(null);
      return window.EventuallyHostVoice.getWelcome(P.get().language || 'en');
    },
    // ONE-TIME host self-introduction (names spoken once per device). `have` is the sig
    // we last played; the server returns changed:false with no synthesis when the hosts
    // are unchanged, so every briefing after the first stays name-free (cost control).
    getIntro: function (opts) {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.getIntro) return Promise.resolve(null);
      return window.EventuallyHostVoice.getIntro({ have: (opts && opts.have) || '', lang: P.get().language || 'en' });
    },
    // Generic cached transition lines, played the instant a city is picked while its
    // briefing loads — the same clips for every city (see hostvoice.getTransitions).
    getTransitions: function () {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.getTransitions) return Promise.resolve(null);
      return window.EventuallyHostVoice.getTransitions(P.get().language || 'en');
    },
    // CITY RADIO FILLER for the CURRENT city — cached modular segments (facts/history/
    // culture/typical events) played after events run out to keep the station going.
    // Same location model as getBriefing; cached per city so it adds no per-play AI cost.
    // `afterEvents` is true when this filler follows a real event briefing — the server
    // then opens with the "bridge" line instead of "it's a little quiet in <city>".
    getCityFiller: function (afterEvents) {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.getCityFiller) return Promise.resolve(null);
      const loc = activeBriefingLocation || P.get().location;
      const city = (loc && loc.city) ? loc.city : null;
      if (!city) return Promise.resolve(null);
      return window.EventuallyHostVoice.getCityFiller({ city: city, lat: loc && loc.lat, lon: loc && loc.lon, lang: P.get().language || 'en', afterEvents: !!afterEvents });
    },
    // WEATHER for the place the host is talking about — one cached line, no city name in
    // it, so the recording is shared by every city with the same sky and temperature.
    // The "stay with us" tag between blocks. No location needed — the words are fixed.
    getBridgeSeg: function (next) {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.getBridgeSeg) return Promise.resolve(null);
      return window.EventuallyHostVoice.getBridgeSeg(next);
    },
    getWeatherSeg: function () {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.getWeatherSeg) return Promise.resolve(null);
      const loc = activeBriefingLocation || P.get().location;
      if (!loc || loc.lat == null) return Promise.resolve(null);
      return window.EventuallyHostVoice.getWeatherSeg({ lat: loc.lat, lon: loc.lon, lang: P.get().language || 'en' });
    },
    // "Still to come" — cached-only; null unless the morning job wrote one for this city.
    getLaterSeg: function () {
      if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.getLaterSeg) return Promise.resolve(null);
      const loc = activeBriefingLocation || P.get().location;
      if (!loc || loc.lat == null) return Promise.resolve(null);
      return window.EventuallyHostVoice.getLaterSeg({ lat: loc.lat, lon: loc.lon, city: loc.city || null, lang: P.get().language || 'en' });
    },
    // Admin-tunable delivery for the free browser voice (rate/pitch).
    getVoiceSettings: function () { return RT.hostVoice || {}; },
    // "Back to my area" — return the Host (and the map) to the user's home location.
    onHomeReset: function () { if (CARDS) cardsHome(); else backToMyArea(); },
    // Mute/unmute the music bed only (narration keeps playing). Persisted.
    initialMuted: musicMuted,
    onMuteToggle: function () {
      musicMuted = !musicMuted; music.setMuted(musicMuted);
      try { localStorage.setItem('ev_mute_music', musicMuted ? '1' : '0'); } catch (e) {}
      return musicMuted;
    },
    // Free "Today's briefing" (device voice): prefer the LLM-authored server
    // script (local-first, worldwide fallback); if unavailable, build one locally
    // from the loaded events so the feature always works.
    getDailyBriefing: function () {
      const loc = activeBriefingLocation || P.get().location;   // brief the location you're viewing
      const city = (loc && loc.city) ? loc.city : null;
      const lang = P.get().language || 'en';
      const localDay = new Date();
      const day = localDay.getFullYear() + '-' +
        String(localDay.getMonth() + 1).padStart(2, '0') + '-' +
        String(localDay.getDate()).padStart(2, '0');
      const fallback = function () { return { text: buildProceduralBriefing(city), lang: I18n.bcp(lang), rtl: I18n.isRTL(lang) }; };
      if (!window.EventuallyAPI || !window.EventuallyAPI.config.remote || !window.EventuallyAPI.dailyBriefing) {
        return Promise.resolve(fallback());
      }
      return window.EventuallyAPI.dailyBriefing({ city: city, lat: loc && loc.lat, lon: loc && loc.lon, lang: lang, day: day })
        .then(function (b) { return (b && b.text) ? { text: b.text, lang: 'en-US' } : fallback(); })
        .catch(fallback);
    }
  });

  // Point the AI host at a location (home OR a searched/navigated city). Relabels
  // the "Today's briefing" button, and if a briefing is already playing, swaps it
  // to the new location on the fly. (Browsers block auto-STARTING audio without a
  // tap, so when idle we just relabel — the next tap plays the new location.)
  // opts.dwell — this came from tapping a spike, so the host may play a briefing that
  // already exists but only writes a new one if the listener stays (aihost.js loadDwell).
  function setActiveBriefingLocation(loc, opts) {
    const prevCity = (activeBriefingLocation && activeBriefingLocation.city) || null;
    activeBriefingLocation = loc || null;
    const city = (loc && loc.city) ? loc.city : null;
    if (M.setSponsorCity) M.setSponsorCity(city);      // city-scoped sponsors follow the Host
    if (aiHost && aiHost.setFocusCity) aiHost.setFocusCity(city);
    if (aiHost && aiHost.setExploring) aiHost.setExploring(isExploringNow(), (homeLoc() || {}).city || null);
    if (!city || city === prevCity || !aiHost) return;
    // Plus-only show, locked listener: a new city gets no briefing (and no "new briefing"
    // cue on Play, which would promise one). A city far from home is a trip → offer Plus.
    if (showLocked()) { maybeTripOffer(loc); return; }
    // "Active" = narrating OR holding on the music bed after a show settled. In BOTH cases
    // flow into the new city's briefing (switchLocation handles the music-hold restart).
    // Only a FULLY stopped/paused Host gets the tap cue — otherwise selecting a city right
    // after a short clip (e.g. a quiet home) left the Host silent.
    const active = aiHost.isActive ? aiHost.isActive() : aiHost.speaking;
    if (active) {
      // Listening → finish the current sentence, play a station ident, then this
      // city's fresh briefing, then continue. One continuous experience.
      if (narrator.announceFocus) narrator.announceFocus(city);   // queue the device-voice ident (free path)
      if (aiHost.switchLocation) aiHost.switchLocation(city, opts);
    } else if (aiHost.setNewBriefingCue) {
      // Stopped → browsers block autostarting audio, so cue a tap instead of playing.
      aiHost.setNewBriefingCue(true, city);
    }
  }
  function homeLoc() { return P.get().location || null; }

  /* ---------- Plus-only show (Admin → Subscriptions, OFF by default) ----------
     When on, the full two-host show is for Plus + trial members. Everyone else hears
     the short cached greeting, then music, and is offered the trial at two moments:
     after pressing Play, and when they look at a city far from home (a trip).
     Search, the globe and event pages are NEVER locked. Only takes effect once Plus is
     live (`plusComingSoon` off) — locking the show while nobody can get Plus would just
     take it away. Client-side gate: the conversation is still fetchable with the anon
     key, which is acceptable because it is cached and shared (no per-user cost). */
  function plusNow() { return !!((subState && subState.is_plus) || (acctEnabled() && P.get().plus)); }
  function showLocked() { return !!(RT.plusOnlyShow && !RT.plusComingSoon && RT.twoHost && !plusNow()); }
  // What to offer: the free trial while it's still available to this person (a signed-out
  // visitor counts — they sign in on the way), else paid Plus once checkout exists, else nothing.
  function plusOfferLabel() {
    if (RT.trialDays && !(subState && subState.trial_used)) return 'Try free for ' + RT.trialDays + ' days';
    return billingEnabled() ? 'Get Plus' : null;
  }
  // After a locked Play: once per session.
  function maybeShowOffer() {
    if (!showLocked()) return;
    const label = plusOfferLabel(); if (!label) return;
    try { if (sessionStorage.getItem('ev_plusOffer') === '1') return; sessionStorage.setItem('ev_plusOffer', '1'); } catch (e) {}
    track('plus_offer_play');
    window.EventuallyToast('The full AI radio show for your area is on Eventually Plus.', 9000,
      { label: label, onTap: function () { track('plus_offer_tap_play'); goPlus(); } });
  }
  // A city at least TRIP_KM from home is a trip. Needs a home to compare with; at most
  // once a day, so hopping round the globe doesn't nag.
  const TRIP_KM = 100;
  function maybeTripOffer(loc) {
    const home = homeLoc();
    if (!loc || !loc.city || !home || home.lat == null || loc.lat == null) return;
    if (haversineKm(home.lat, home.lon, loc.lat, loc.lon) < TRIP_KM) return;
    const label = plusOfferLabel(); if (!label) return;
    const today = new Date().toISOString().slice(0, 10);
    try { if (localStorage.getItem('ev_tripOffer') === today) return; localStorage.setItem('ev_tripOffer', today); } catch (e) {}
    track('plus_offer_trip', loc.city);
    window.EventuallyToast('Planning a trip to ' + loc.city + '? Eventually Plus plays the full AI radio show for it.', 9000,
      { label: label, onTap: function () { track('plus_offer_tap_trip', loc.city); goPlus(); } });
  }
  // Exploring = the Host is focused on a place other than the user's home.
  function isExploringNow() {
    const home = homeLoc(), a = activeBriefingLocation;
    return !!(a && home && (a.city || '').toLowerCase() !== (home.city || '').toLowerCase());
  }
  // Return the Host + globe to the user's home area, clearing the searched focus.
  function backToMyArea() {
    const home = homeLoc();
    if (!home) { window.EventuallyToast('Set your location first to use “my area”.'); return; }
    setActiveBriefingLocation({ city: home.city, lat: home.lat, lon: home.lon });
    globe.flyTo(home.lat, home.lon);
    if (globe.setUserLocation) globe.setUserLocation(home.lat, home.lon);
    window.EventuallyToast('Back in your area — ' + home.city + '.');
  }

  // Compile a short spoken daily briefing locally from the loaded events — the
  // free fallback when the LLM briefing isn't available. Local-first (events in
  // the user's city), else worldwide top by popularity.
  function buildProceduralBriefing(city) {
    const h = new Date().getHours();
    const part = h < 12 ? 'morning' : (h < 18 ? 'afternoon' : 'evening');
    const all = D.getEvents().filter(function (e) {
      const t = D.typeForDate(e, selectedDate); return t === 'live' || t === 'upcoming';
    });
    let pool = all;
    if (city) {
      const local = all.filter(function (e) { return e.city && e.city.toLowerCase() === city.toLowerCase(); });
      if (local.length >= 2) pool = local;
    }
    pool = pool.slice().sort(function (a, b) { return D.popularity(b) - D.popularity(a); });
    const place = (pool === all || !city) ? 'around the world' : city;
    const name = P.get().name;
    if (!pool.length) {
      return 'Good ' + part + (name ? ', ' + name : '') + '. It\'s quiet on the globe right now — spin it to explore what\'s coming up near you.';
    }
    const top = pool.slice(0, 4);
    const localCount = (pool !== all) ? pool.length : 0;
    let s = 'Good ' + part + (name ? ', ' + name : '') + '. Here\'s your Eventually briefing for ' + place + '. ';
    s += localCount ? ('There are ' + localCount + ' events coming up near you. ')
                    : 'There\'s plenty happening around the world. ';
    s += 'Top of the list: ' + top[0].name + (top[0].city ? ' in ' + top[0].city : '') + '. ';
    if (top[1]) s += 'Also worth a look, ' + top[1].name + (top[1].city ? ' in ' + top[1].city : '') + '. ';
    if (top[2]) s += 'And keep an eye on ' + top[2].name + '. ';
    s += 'Spin the globe to explore more.';
    return s.replace(/\s{2,}/g, ' ').trim();
  }

  // Local event reminders (frontend). Reminds about SAVED events that are coming
  // up, gated by the comms.reminders opt-in + Notification permission.
  const Reminders = window.EventuallyReminders;
  if (Reminders) {
    Reminders.configure({
      getById: function (id) { return D.getById(id); },
      savedIds: function () { return P.get().saved || []; },
      commsOn: function () { const c = P.get().comms; return !!(c && c.reminders); }
    });
  }
  function syncReminders() { if (Reminders) Reminders.sync(); }

  /* ---------- publishing has its own page now ---------- */
  /* The publish form used to be a modal stacked on top of the globe: the map kept
     spinning behind it, the host kept talking, and fifteen fields lived inside an 85vh
     scroller. It moved to publish.html — an organiser filling that in is doing work, not
     browsing, and it deserves a URL they can bookmark, share with a colleague and come
     back to after signing in.

     THE FORM ITSELF DID NOT FORK: publish.html mounts the same src/coordinator.js in
     page mode, so there is still exactly one publish form in the codebase — it just
     is not loaded on the globe any more. Everything here that only existed to support
     the modal (the local demo publish, the allowance wall, the live re-fetch after an
     edit, My Events, the feature settlement) went with it; see src/publish.js. */
  function goPublish(tab) { location.href = "publish.html" + (tab ? "?tab=" + tab : ""); }
  // (Profile / Sign-in are opened from the ⋯ menu, wired below.)

  /* ---------- auth ---------- */
  const authEl = document.getElementById('auth');
  const authSubEl = authEl.querySelector('.auth-sub');
  const AUTH_SUB_DEFAULT = authSubEl ? authSubEl.textContent : '';
  // Gate an action behind a real account. If already signed in, run it now;
  // otherwise stash it as pendingAction and open the sign-in modal — the action
  // replays automatically after a successful sign-in (see finishLogin / onChange),
  // so the user's original intent (e.g. "start Plus") is never lost. `reason`
  // optionally swaps the modal subtitle so the prompt reflects why we're asking.
  function requireLogin(action, reason) {
    if (user) { action(); return; }
    pendingAction = action;
    openAuth(reason);
  }
  let pendingAction = null;
  let _askedSaveSignin = false;      // the post-save sign-in nudge fires once a session
  let _askedHomeArea  = false;       // and so does the "make this my area" offer

  function openAuth(reason) {
    if (authSubEl) authSubEl.textContent = reason || AUTH_SUB_DEFAULT;
    authEl.classList.add('open');
  }
  function closeAuth() {
    authEl.classList.remove('open');
    if (authSubEl) authSubEl.textContent = AUTH_SUB_DEFAULT;   // restore default copy
  }

  authEl.querySelector('.auth-close').addEventListener('click', closeAuth);
  authEl.querySelector('.auth-backdrop').addEventListener('click', closeAuth);
  // (A / authReal are declared at the top of the IIFE.)
  authEl.querySelectorAll('[data-sso]').forEach(function (b) {
    b.addEventListener('click', function () {
      const provider = b.dataset.sso;
      if (authReal) {
        if (provider === 'google') {
          A.signInWithGoogle().then(function (r) { if (r && r.error) window.EventuallyToast('Google sign-in failed: ' + r.error.message); });
        } else { window.EventuallyToast('Use the email magic link below.'); }
        return;
      }
      finishLogin('You', provider);   // mock fallback (no backend configured)
    });
  });
  const magicForm = authEl.querySelector('.magic');
  magicForm.addEventListener('submit', function (e) {
    e.preventDefault();
    const v = magicForm.querySelector('input').value.trim();
    if (!v) return;
    if (authReal) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) { window.EventuallyToast('Enter a valid email for the magic link.'); return; }
      A.signInWithEmail(v).then(function (r) {
        // A cooldown refusal is advice, not a failure — it already reads as a full
        // sentence, so prefixing it with "Could not send link" just muddies it.
        if (r && r.error) window.EventuallyToast(r.error.name === 'cooldown' ? r.error.message : 'Could not send link: ' + r.error.message);
        else window.EventuallyToast('Magic link sent to ' + v + ' — check your email.');
      });
      return;
    }
    window.EventuallyToast('Magic link sent to ' + v + ' (demo: logging you in).');
    finishLogin(v.split('@')[0] || 'You', /@/.test(v) ? 'email' : 'phone');
  });

  function finishLogin(name, provider) {
    user = { name: name, provider: provider };
    P.setName(name);
    closeAuth();
    renderMenuTrigger();
    window.EventuallyToast('Signed in via ' + provider + ' — the globe is yours.');
    if (pendingAction) { const a = pendingAction; pendingAction = null; a(); }
  }
  function logout() {
    if (authReal) { A.signOut(); return; }   // onChange(null) clears state + UI
    user = null; P.setName(null); renderMenuTrigger(); window.EventuallyToast('Signed out.');
  }

  // The nav trigger (avatar / ⋯) and its dropdown are wired in the menu section below.

  /* ---------- location popup (scrollable list of events at one place) ---------- */
  // Missing values render as nothing, like every other esc() in the codebase. This one
  // used String(s), so an event with no city printed the word "null" on its card and
  // in its detail view.
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (m) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[m]; }); }

  // Events at a location that match the current timeline date (live or upcoming),
  // live first, then soonest.
  function visibleEvents(cluster) {
    return cluster.eventIds.map(D.getById)
      /* 🔴 THE TYPES FILTER HAS TO APPLY HERE TOO, and it did not.
         `activeTypes` gated the globe's markers (see the cluster build) but never this
         list — so selecting only Family filtered the SPIKES, then tapping one opened a
         panel listing Music, Community and everything else, with a count to match.
         The owner found it on Hasselt: one type selected, thirty-two events shown.
         ⚠️ This function feeds BOTH the list and the "N EVENTS" header, so filtering
         here is what makes the number agree with the rows under it. The panel's own
         dropdown still narrows further, within what the globe filter admits. */
      .filter(function (e) { return activeTypes[e.category] !== false; })
      .filter(function (e) { return D.typeForDate(e, selectedDate) !== 'past'; })
      .sort(function (a, b) {
        if (!!b.sponsored !== !!a.sponsored) return b.sponsored ? 1 : -1;  // featured first
        const ta = D.typeForDate(a, selectedDate) === 'live' ? 0 : 1;
        const tb = D.typeForDate(b, selectedDate) === 'live' ? 0 : 1;
        return ta - tb || a.date - b.date;
      });
  }

  // Live countdown to an event start. Format adapts to how far off it is; under an
  // hour it turns urgent. A single ticker (below) refreshes every second.
  function fmtCountdown(delta) {
    if (delta <= 0) return 'starting now';
    const s = Math.floor(delta / 1000);
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return (d > 0 ? d + 'd ' : '') + p(h) + ':' + p(m) + ':' + p(sec);
  }
  // Countdown chip for the date line — only for still-upcoming events.
  function countdownChip(ev) {
    if (D.typeForDate(ev, selectedDate) !== 'upcoming') return '';
    const ms = ev.date.getTime(), delta = ms - Date.now();
    const urgent = delta > 0 && delta < 3600000 ? ' urgent' : '';
    return ' <span class="ev-cd' + urgent + '" data-start="' + ms + '">⏳ ' + esc(fmtCountdown(delta)) + '</span>';
  }
  // One shared per-second ticker updates every countdown currently in the DOM
  // (cards + detail) — no per-card timers. Only touches elements that exist.
  function tickCountdowns() {
    const now = Date.now();
    document.querySelectorAll('.ev-cd[data-start]').forEach(function (el) {
      const delta = (+el.dataset.start) - now;
      el.textContent = '⏳ ' + fmtCountdown(delta);
      el.classList.toggle('urgent', delta > 0 && delta < 3600000);
      el.classList.toggle('now', delta <= 0);
    });
  }
  setInterval(tickCountdowns, 1000);

  /* EVENT IMAGES (owner's choice, 2026-09-15: a thumbnail beside the text).
   * `ev.image` is undefined until looked up, then a URL or null. The globe payload
   * carries no images (see api.fetchImages), so a card starts as the category colour
   * block and the picture drops in when it arrives — the list never waits on images,
   * and an event without one (university feeds, organiser-published) keeps the block
   * rather than a stand-in photo. Images are loaded straight from the provider's CDN;
   * we don't copy them (their terms, our storage, and they stay current). */
  function thumbHTML(ev) {
    if (ev.image) {
      return '<div class="ev-thumb"><img src="' + esc(ev.image) + '" alt="" loading="lazy" decoding="async"></div>';
    }
    /* NO WORD IN THE EMPTY TILE. It used to print the category, and the card prints
       the category again immediately beside it — so every imageless card read
       "COMMUNITY COMMUNITY" (the Dune screenings were the example that got noticed,
       and about half of all cards have no image). The tile keeps the category's
       colour, which is the part that carries information at a glance; the name is
       one element to the right. aria-hidden because a screen reader was hearing the
       category twice as well. What belongs in this tile is the empty-card design's
       question, not this fix's. */
    return '<div class="ev-thumb is-empty" data-thumb="' + esc(ev.id) + '" style="--cat:' + esc(ev.categoryColor) + '" aria-hidden="true"></div>';
  }
  // Look up images for events on screen, then fill in their thumbnails. Each event is
  // asked about once (null is remembered too), so scrolling or re-rendering is free.
  function ensureImages(list, after) {
    const want = (list || []).filter(function (e) { return e && e.image === undefined; });
    if (!want.length) { if (after) after(); return; }
    want.forEach(function (e) { e.image = null; });       // asked — don't ask again
    const API = window.EventuallyAPI;
    if (!API || !API.fetchImages) { if (after) after(); return; }
    API.fetchImages(want.map(function (e) { return e.id; })).then(function (map) {
      let any = false;
      want.forEach(function (e) { if (map[e.id]) { e.image = map[e.id]; any = true; } });
      if (any) fillThumbs();
      if (after) after();
    });
  }
  // Swap the colour block for the picture, in place — no re-render, no scroll jump.
  function fillThumbs() {
    document.querySelectorAll('.ev-thumb.is-empty[data-thumb]').forEach(function (el) {
      const ev = D.getById(el.getAttribute('data-thumb'));
      if (!ev || !ev.image) return;
      el.classList.remove('is-empty');
      el.removeAttribute('style');
      el.innerHTML = '<img src="' + esc(ev.image) + '" alt="" loading="lazy" decoding="async">';
    });
  }

  /* Fill every forecast slot under `root`. Slots are grouped by ~11 km cell, so a city's
     whole list costs ONE request (and usually none — the answer is cached in the tab and
     on the server). Best-effort throughout: no forecast simply means no chip. */
  function paintWeather(root) {
    const W = window.EventuallyWeather;
    if (!W || !W.enabled || !root) return;
    const slots = root.querySelectorAll ? root.querySelectorAll('.wx-slot[data-lat]') : [];
    if (!slots.length) return;
    const byCell = {};
    slots.forEach(function (el) {
      if (el.dataset.done) return;
      const lat = +el.dataset.lat, lon = +el.dataset.lon;
      if (!isFinite(lat) || !isFinite(lon)) return;
      const key = lat.toFixed(1) + ',' + lon.toFixed(1);
      (byCell[key] = byCell[key] || { lat: lat, lon: lon, els: [] }).els.push(el);
    });
    Object.keys(byCell).forEach(function (k) {
      const g = byCell[k];
      W.get(g.lat, g.lon).then(function (d) {
        if (!d) return;
        g.els.forEach(function (el) {
          const p = W.at(d, +el.dataset.when);
          if (!p) return;
          el.innerHTML = W.chip(p);
          el.dataset.done = '1';
        });
      });
    });
  }

  function eventCardHTML(ev) {
    const type = D.typeForDate(ev, selectedDate);
    // The card's date is the date AT THE VENUE — an 11 p.m. Lagos gig must not
    // slide onto the next day just because the reader is further east.
    const TZc = window.EventuallyTZ;
    const dateLabel = (TZc && ev.timezone)
      ? TZc.format(ev.date, ev.timezone, { weekday: 'short', month: 'short', day: 'numeric' })
      : ev.date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    const badge = type === 'live' ? liveBadge(ev) : '<span class="badge soon">Upcoming</span>';
    const featured = ev.sponsored ? '<span class="badge featured">★ Featured</span>' : '';
    const srcs = ev.sourceCount > 1
      ? '<span class="ev-srcs">◇ Found on ' + ev.sourceCount + ' sources</span>'
      : (ev.is_native ? '<span class="ev-srcs native">On Eventually</span>' : '');
    return '' +
      '<button class="ev' + (ev.sponsored ? ' is-featured' : '') + '" data-open="' + ev.id + '">' +
        '<div class="ev-banner" style="background:' + ev.categoryColor + '"></div>' +
        thumbHTML(ev) +
        '<div class="ev-main">' +
          '<div class="ev-top">' +
            '<span class="ev-cat" style="color:' + ev.categoryColor + '">' + esc(ev.category) + '</span>' +
            featured + badge +
          '</div>' +
          '<h4 class="ev-title">' + esc(ev.name) + '</h4>' +
          // A recurring session is ONE entry now (127); say how many dates it has,
          // so a weekly drop-in never looks like a single afternoon.
          '<p class="ev-date">' + dateLabel + (ev.city ? '  ·  ' + esc(ev.city) : '') + countdownChip(ev) +
            (ev.occurrences > 1 ? '<span class="ev-more-dates">+' + (ev.occurrences - 1) + ' more date' + (ev.occurrences > 2 ? 's' : '') + '</span>' : '') +
            // Filled in by paintWeather() once the forecast for this place arrives — one
            // request covers every card in the list, and a card renders fine without it.
            '<span class="wx-slot" data-when="' + ev.date.getTime() + '"' +
              (ev.lat != null ? ' data-lat="' + ev.lat + '" data-lon="' + ev.lon + '"' : '') + '></span>' +
          '</p>' +
          // Omitted entirely when there is nothing to say — see api.js. The row below
          // carries the source and "View ›", so the card never looks unfinished.
          (ev.description ? '<p class="ev-desc">' + esc(ev.description) + '</p>' : '') +
          '<div class="ev-foot">' + srcs + '<span class="ev-view">View ›</span></div>' +
        '</div>' +
      '</button>';
  }

  // Revenue 4 — a location-based partner suggestion shown in the popup (non-Plus).
  // DISABLED (same reason the demo sponsors were removed): the PARTNERS list is mock data,
  // so this card told real users "Our featured restaurant partner is near <their city>"
  // about businesses we have no relationship with. Rendering nothing until real partners
  // exist. To re-enable, drop the early return and source `partnerFor` from real data.
  function partnerCardHTML(cluster) {
    return '';
    /* eslint-disable no-unreachable */
    if (P.get().plus) return '';
    const pn = M.partnerFor(cluster.lat * 100 + cluster.lon);
    return '<div class="partner"><span class="partner-tag">Partner</span>' +
      '<div class="partner-body"><strong>' + esc(pn.name) + '</strong>' +
      '<span>' + esc(pn.pitch) + ' Our featured ' + pn.type.toLowerCase() +
      ' partner is near ' + esc(cluster.city) + '.</span></div></div>';
    /* eslint-enable no-unreachable */
  }

  // in-card filter + sort state
  let placeCat = 'all', placeSort = 'soon', placeExpanded = false;
  const PLACE_TOP = 8;            // show the top few, then "See all"
  function eventCheapest(ev) {
    let m = Infinity; (ev.sources || []).forEach(function (s) { if (s.price != null && s.price < m) m = s.price; });
    return m === Infinity ? null : m;
  }
  function sortEvents(list, mode) {
    return list.slice().sort(function (a, b) {
      if (mode === 'popular') return D.popularity(b) - D.popularity(a);
      if (mode === 'cheap') { const pa = eventCheapest(a), pb = eventCheapest(b); return (pa == null ? 1e9 : pa) - (pb == null ? 1e9 : pb); }
      if (!!b.sponsored !== !!a.sponsored) return b.sponsored ? 1 : -1;     // soonest (+ featured/live first)
      const ta = D.typeForDate(a, selectedDate) === 'live' ? 0 : 1, tb = D.typeForDate(b, selectedDate) === 'live' ? 0 : 1;
      return ta - tb || a.date - b.date;
    });
  }
  function buildPlaceTools(c) {
    const cats = {}; visibleEvents(c).forEach(function (e) { cats[e.category] = true; });
    let filter = '<select class="pfilter" aria-label="Filter by type"><option value="all"' +
      (placeCat === 'all' ? ' selected' : '') + '>All types</option>';
    filter += Object.keys(cats).map(function (cat) {
      return '<option value="' + cat + '"' + (placeCat === cat ? ' selected' : '') + '>' + cat + '</option>';
    }).join('') + '</select>';
    const sort = '<select class="psort" aria-label="Sort events">' +
      '<option value="soon"' + (placeSort === 'soon' ? ' selected' : '') + '>Soonest</option>' +
      '<option value="popular"' + (placeSort === 'popular' ? ' selected' : '') + '>Popular</option>' +
      '<option value="cheap"' + (placeSort === 'cheap' ? ' selected' : '') + '>Cheapest</option></select>';
    place.querySelector('.place-tools').innerHTML = filter + sort;
  }
  function renderPlaceList() {
    const c = clusterById(activeClusterId); if (!c) return;
    let list = visibleEvents(c);
    if (placeCat !== 'all') list = list.filter(function (e) { return e.category === placeCat; });
    list = sortEvents(list, placeSort);
    let shown = list, more = '';
    if (!placeExpanded && list.length > PLACE_TOP) {
      shown = list.slice(0, PLACE_TOP);
      more = '<button class="see-all" data-seeall="1">See all ' + list.length + ' events ↓</button>';
    }
    // The in-feed slot that used to break up this list every 4 cards is gone.
    // Someone scrolling a city's events is doing the one thing the app is for;
    // interrupting them with a promo nobody paid for was pure cost.
    let cardsHtml = '';
    shown.forEach(function (ev) { cardsHtml += eventCardHTML(ev); });
    placeList.innerHTML = cardsHtml + more + partnerCardHTML(c);
    ensureImages(shown);                      // pictures drop in when they arrive
    paintWeather(placeList);                  // …and so does the forecast
    M.mountAdSense(placeList);
    if (focusEventId) {
      const el = placeList.querySelector('.ev[data-id="' + focusEventId + '"]');
      if (el) { el.classList.add('focus'); el.scrollIntoView({ block: 'center' }); }
      focusEventId = null;
    }
    syncPlaceShade();
  }
  // Header shadow only while the list is scrolled (styles: .place.is-scrolled).
  function syncPlaceShade() { place.classList.toggle('is-scrolled', placeList.scrollTop > 2); }
  placeList.addEventListener('scroll', syncPlaceShade, { passive: true });
  function openPlace(clusterId, focusId, opts) {
    const full = !!(opts && opts.full);
    const c = clusterById(clusterId);
    if (!c) return;
    setActiveBriefingLocation({ city: c.city, lat: c.lat, lon: c.lon }, opts);   // tapping a cluster focuses the Host
    activeClusterId = clusterId; focusEventId = focusId || null;
    placeCat = 'all'; placeSort = 'soon'; placeExpanded = !!focusId;   // expand if jumping to a specific event
    const all = visibleEvents(c), n = all.length;
    if (CARDS) {                               // new design: the swipe-up card instead of the side list
      const origin = cardsTapPoint; cardsTapPoint = null; focusEventId = null;
      CARDS.open({ key: cardsKey(c), events: sortEvents(all, 'soon'), focusId: focusId || null, origin: origin, full: full, shared: full });
      cardsTurnTo(c.lat, c.lon);
      all.forEach(function (e) { e.clicks++; });
      return;
    }
    place.querySelector('.place-city').textContent = c.city;
    place.querySelector('.place-count').textContent =
      n + ' event' + (n === 1 ? '' : 's') + ' · ' +
      selectedDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' onward';
    buildPlaceTools(c);
    renderPlaceList();
    place.classList.add('open');
    all.forEach(function (e) { e.clicks++; });
  }
  // Honest empty state for a searched place with nothing on. Titled with the city the
  // USER searched (not some distant cluster), so the panel can never contradict the
  // "no events" message. The nearest events are offered as an explicit, labelled choice
  // with their real distance — never silently substituted.
  function openEmptyPlace(o, near) {
    const city = o.city || 'This area';
    setActiveBriefingLocation({ city: o.city || null, lat: +o.lat, lon: +o.lon });
    activeClusterId = null; focusEventId = null;
    if (CARDS) {
      cardsTurnTo(+o.lat, +o.lon);
      CARDS.open({ key: 'empty:' + city, events: [], empty:
        '<strong>No events in ' + esc(city) + ' today</strong>' +
        '<span>We don\'t have anything listed here yet. Try somewhere else on the globe.</span>' +
        (near ? '<button type="button" class="cc-near" data-near="' + esc(near.cluster.id) + '">Explore nearest events →' +
          '<em>' + esc(near.cluster.city) + ' · ' + Math.round(near.km).toLocaleString() + ' km away</em></button>' : '') });
      return;
    }
    place.querySelector('.place-city').textContent = city;
    place.querySelector('.place-count').textContent = 'No events today';
    place.querySelector('.place-tools').innerHTML = '';
    let h = '<div class="place-empty"><div class="pe-icon">◌</div>' +
      '<strong>No events in ' + esc(city) + ' today</strong>' +
      '<span>We don\'t have anything listed here yet. ' +
        (SHOW_TIMELINE ? 'Try another date on the timeline, or explore somewhere else on the globe.' : 'Try exploring somewhere else on the globe.') + '</span>';
    if (near) {
      h += '<button class="pe-near" data-near="' + esc(near.cluster.id) + '">Explore nearest events →' +
        '<em>' + esc(near.cluster.city) + ' · ' + Math.round(near.km).toLocaleString() + ' km away</em></button>';
    }
    h += '</div>';
    placeList.innerHTML = h;
    const btn = placeList.querySelector('.pe-near');
    if (btn) btn.addEventListener('click', function () { openPlace(btn.getAttribute('data-near')); });
    syncPlaceShade();
    place.classList.add('open');
  }
  function rerenderPlace() {
    if (CARDS) { if (activeClusterId && CARDS.isOpen()) openPlace(activeClusterId); return; }
    if (activeClusterId && place.classList.contains('open')) { buildPlaceTools(clusterById(activeClusterId)); renderPlaceList(); }
  }
  place.querySelector('.place-tools').addEventListener('change', function (e) {
    if (e.target.classList.contains('pfilter')) { placeCat = e.target.value; placeExpanded = false; renderPlaceList(); }
    else if (e.target.classList.contains('psort')) { placeSort = e.target.value; placeExpanded = false; renderPlaceList(); }
  });

  place.querySelector('.place-close').addEventListener('click', function () {
    place.classList.remove('open'); activeClusterId = null;
  });

  // Tap a compact card → open the full event detail; "See all" expands the list.
  placeList.addEventListener('click', function (e) {
    if (e.target.closest('[data-seeall]')) { placeExpanded = true; renderPlaceList(); return; }
    const card = e.target.closest('[data-open]');
    if (card) openEvent(card.dataset.open);
  });

  /* ---------- full event detail (dedup view: title, desc, "Available on") ---------- */
  const eventEl = document.getElementById('event');
  const eventScroll = eventEl.querySelector('.evd-scroll');
  let activeEventId = null;

  // Outbound ticket redirect. Today every ticketed event is fulfilled by its own
  // provider: "Get Tickets" always goes through the centralized `go` redirect service
  // (which resolves the affiliate link server-side + logs the click). The frontend
  // never holds an affiliate URL — it only ever links to /go?e={eventId}.
  function goBase() {
    const cfg = window.EVENTUALLY_CONFIG || {};
    if (cfg.redirectBase) return cfg.redirectBase;                 // future pretty domain (e.g. eventually.app/go)
    const b = (cfg.supabaseUrl || '').replace(/\/+$/, '');
    return b ? b + '/functions/v1/go' : null;
  }
  function anonSessionId() {
    try {
      let s = localStorage.getItem('eventually.sid');
      if (!s) { s = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(16).slice(2)); localStorage.setItem('eventually.sid', s); }
      return s;
    } catch (e) { return null; }
  }
  /* Fire-and-forget usage ping.
     The admin's counts only include signed-in people, so the visitors who arrive
     from a city page, use the thing, and leave without an account are invisible —
     which means the AI host has no evidence for or against it. This closes that
     gap without adding Google Analytics: it reuses the anonymous id the affiliate
     redirect already sets, so no new cookie and no third party.
     It never awaits and never throws: analytics must not be able to delay a tap
     or break the app, and a blocked request should cost nothing. */
  /* Per-device opt-out, set once by visiting ?notrack=1 (and cleared with ?notrack=0).
     At this stage the owner's own testing is easily the largest source of traffic,
     so without this the panel mostly measures whoever is checking the panel. */
  try {
    const nt = new URLSearchParams(location.search).get('notrack');
    if (nt === '1') { localStorage.setItem('eventually.notrack', '1'); }
    else if (nt === '0') { localStorage.removeItem('eventually.notrack'); }
    if (nt !== null) {
      setTimeout(function () {
        window.EventuallyToast(nt === '1'
          ? 'This device is now excluded from usage stats.'
          : 'This device is counted in usage stats again.', 5000);
      }, 1200);
    }
  } catch (e) {}

  function track(event, city) {
    try {
      if (localStorage.getItem('eventually.notrack') === '1') return;
      const cfg = window.EVENTUALLY_CONFIG || {};
      const base = (cfg.supabaseUrl || '').replace(/\/+$/, '');
      if (!base || !cfg.supabaseAnonKey) return;
      fetch(base + '/rest/v1/rpc/log_usage_event', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: cfg.supabaseAnonKey,
          Authorization: 'Bearer ' + cfg.supabaseAnonKey
        },
        body: JSON.stringify({ p_event: event, p_sid: anonSessionId(), p_city: city || null }),
        keepalive: true          // survives the page being closed mid-request
      }).catch(function () {});
    } catch (e) {}
  }
  // One 'open' per browser session — the denominator every other number is a share of.
  try {
    if (!sessionStorage.getItem('eventually.opened')) {
      sessionStorage.setItem('eventually.opened', '1');
      const _p = P.get();
      track('open', (_p.location && _p.location.city) || null);
    }
  } catch (e) { track('open', null); }

  // The site a booking link actually opens, as people see it in the address bar
  // ("seatgeek.com"). An event's source label says who LISTED it, which is not
  // always who SELLS it — Ticketmaster's feed hands us links to other sites.
  function siteOf(url) {
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) return null;
      return u.hostname.replace(/^www\./i, '') || null;
    } catch (e) { return null; }
  }

  function ticketUrl(ev) {
    const base = goBase();
    if (!base) return ev.ticketUrl || '#';                         // no backend (pure demo) → direct link
    const p = new URLSearchParams(); p.set('e', ev.id);
    const sid = anonSessionId(); if (sid) p.set('s', sid);
    if (user && user.id) p.set('u', user.id);
    const pr = P.get();
    if (pr.location && pr.location.city) p.set('city', pr.location.city);
    if (pr.address && pr.address.country) p.set('c', pr.address.country);
    return base + '?' + p.toString();
  }

  function openEvent(id) {
    const ev = D.getById(id); if (!ev) return;
    activeEventId = id; ev.clicks++;
    /* SIGNED OUT → PREVIEW + SIGN-IN (owner's choice, 2026-09-15). What the event IS
       stays visible (picture, title, when, where); the description, the actions and the
       ticket link are behind one friendly prompt. The event id is remembered before the
       modal opens, because both sign-in routes (Google, emailed link) RELOAD the page —
       see tryPendingEvent(), which reopens it afterwards. */
    const gated = !user;
    // Always an open now. `event_open_anon` keeps the signed-out share visible, so the
    // effect of removing the wall can be measured against the old `event_gate_view`.
    track('event_open', ev.city || null);
    if (gated) track('event_open_anon', ev.city || null);
    ensureImages([ev], function () {          // the poster thumbnail, if this event has a picture
      if (activeEventId !== id || !ev.image) return;
      const t = eventScroll.querySelector('.evd-thumb');
      if (t && !t.querySelector('img')) {
        const im = document.createElement('img');
        im.src = ev.image; im.alt = ''; im.decoding = 'async';
        t.insertBefore(im, t.firstChild);
        t.hidden = false;
      }
    });
    const type = D.typeForDate(ev, selectedDate);
    // Times are shown in the VENUE's zone, not the reader's. A gig in Lagos
    // starts at 7 p.m. in Lagos whoever is looking at it from wherever.
    const TZ = window.EventuallyTZ;
    const zone = ev.timezone || null;
    const inZone = function (d, o) { return (TZ && zone) ? TZ.format(d, zone, o) : d.toLocaleString(undefined, o); };
    const dateLabel = inZone(ev.date, { weekday: 'long', month: 'long', day: 'numeric' });
    /* 185 — DON'T STATE A TIME NOBODY PUBLISHED. When the source gave a date and
       no time, the importer stores midday so the event cannot drift onto the wrong
       day; printing that back reads as "doors at twelve" to someone deciding whether
       to go. The date is still certain, so only the time is withheld. */
    const timeLabel = ev.timeTbc
      ? 'Time TBC'
      : inZone(ev.date, { hour: 'numeric', minute: '2-digit' });
    // Name the zone only when it differs from the reader's, so a local event
    // isn't cluttered with a label that tells them nothing.
    // No zone tag on an unknown time: "Time TBC CST" implies a time we were told.
    const tzTag = (TZ && zone && !ev.timeTbc && !TZ.sameAsLocal(ev.date, zone))
      ? ' <span class="evd-tz" title="' + esc(TZ.label(zone)) + '">' + esc(TZ.abbr(ev.date, zone) || TZ.label(zone)) + '</span>' : '';
    // No "Upcoming" chip here any more (2026-11-13): on an upcoming event the countdown
    // directly below already says it, in more useful terms. Live and Past still need a
    // badge — nothing else on the card states either.
    const badge = type === 'live' ? liveBadge(ev)
      : (type === 'past' ? '<span class="badge past">Past</span>' : '');
    const featured = ev.sponsored ? '<span class="badge featured">★ Featured</span>' : '';
    /* The category as a colour DOT beside readable text, not as coloured text. Several
       category colours are too light to read as type — Comedy's amber is 2.2:1 and
       Community's tan 2.5:1 against the cream card — and the dot keeps the colour code
       without asking anyone to read it. */
    const catLabel = '<span class="evd-catlbl"><i aria-hidden="true" style="background:' + ev.categoryColor + '"></i>' + esc(ev.category) + '</span>';
    const transparency = ev.sourceCount > 1
      ? '<div class="evd-dedup">◇ Found on ' + ev.sourceCount + ' sources · best match ' + Math.round(ev.topScore * 100) + '%' +
        '<small>Listings grouped automatically — every original source is preserved.</small></div>' : '';
    let avail;
    if (ev.is_native) {
      /* Three ways in, chosen by the organiser at publish time.
         The registration block is filled in asynchronously (see mountRegistration)
         because it needs a live count and the viewer's own state — rendering it
         from the cached event object would show a stale "places left". */
      avail = '<div class="evd-section"><div class="evd-sec-h">Published on Eventually</div>' +
        (ev.collectRegistrations
          ? '<div class="reg-box" data-reg="' + esc(ev.id) + '"><div class="reg-loading">Checking places…</div></div>'
          /* Through /go, like every other ticket link, rather than the raw URL.
             The URL is no longer in the globe payload (it was 15% of it), and /go
             resolves `events.ticket_url` server-side — verified present for exactly
             the native events that have a booking link. It also means an organiser's
             click-outs are finally counted in ticket_clicks like everyone else's;
             the raw href bypassed that. */
          : (ev.ticketUrl || ev.hasTicket)
            ? '<a class="native-cta" href="' + esc(ticketUrl(ev)) + '" target="_blank" rel="noopener">' +
                'Book with the organiser ↗</a>' +
              '<p class="evd-note">Booking is handled by the organiser — Eventually doesn\'t sell or hold tickets for this event.</p>'
            : '<p class="evd-note">No booking needed — just turn up. Tap <b>✓</b> above to say you\'re going.</p>') +
        '</div>';
    } else if (ev.ticketUrl || ev.hasTicket) {
      // Single, clean CTA → the official provider via the /go redirect (affiliate
      // resolved server-side). No prices, no "buy through Eventually". The LABEL adapts:
      // "Get Tickets" only for ticketed events (a price, or a known ticket seller); free /
      // community / feed events (e.g. university, library, museum) say "View event" so we
      // never falsely promise a purchase.
      var ticketed = (ev.sources || []).some(function (s) { return s.price != null; }) ||
        /ticketmaster|ticketweb|axs|stubhub|dice/i.test(String(ev.source || '') + ' ' + (ev.sources || []).map(function (s) { return s.source || ''; }).join(' '));
      var cta = ticketed ? 'Get Tickets ↗' : 'View event ↗';
      // Name where the button really goes. /go redirects to the event's stored
      // ticket_url (an affiliate program only wraps it), which is ev.ticketUrl — so
      // the host of that URL is the site the visitor lands on. The source label
      // ("Ticketmaster") is only the fallback: it named Ticketmaster for listings
      // whose booking link opens a different site entirely.
      /* `dest` starts as the SOURCE LABEL ("Ticketmaster") and is upgraded to the
         real host once mountTicketDest() has fetched the URL. The exact host is
         better — it named Ticketmaster for listings whose booking link opens a
         different site entirely — but it is not worth 307 kB on every globe load,
         so it arrives a moment later. `data-dest` is where it lands. */
      var dest = siteOf(ev.ticketUrl) || ev.sourceLabel;
      var note = ticketed
        ? "You'll be taken to <span data-dest=\"" + esc(ev.id) + "\">" + esc(dest || 'the official provider') + "</span> to book."
        : "You'll be taken to <span data-dest=\"" + esc(ev.id) + "\">" + esc(dest || 'the source') + "</span> for details.";
      avail = '<div class="evd-section">' +
        '<a class="evd-tickets" data-tickets="' + esc(ev.id) + '" href="' + esc(ticketUrl(ev)) + '" target="_blank" rel="noopener nofollow">' + cta + '</a>' +
        '<p class="evd-note">' + note + '</p></div>';
    } else {
      avail = '<div class="evd-section"><p class="evd-note">Ticket link coming soon for this event.</p></div>';
    }
    // ‹ Back only when there is a list to go back to (the city panel is open underneath);
    // opened from search or Saved there isn't one, so only ✕ shows. ✕ closes both.
    const fromList = place.classList.contains('open');
    eventScroll.innerHTML =
      '<div class="evd-bar' + (fromList ? '' : ' no-back') + '">' +
        (fromList ? '<button class="evd-back" aria-label="Back to the list">‹ Back</button>' : '') +
        '<span class="evd-bar-title">' + esc(ev.name) + '</span>' +
        '<button class="evd-x" aria-label="Close">✕</button>' +
      '</div>' +
      /* 🔴 NO BANNER (2026-11-13, mockups B + D). The top of this panel was a 120px
         gradient carrying nothing but the category name — on an event with no picture,
         which is about half of them, it was most of the card. A 6px band keeps the
         category colour; the picture, when there is one, becomes the tappable thumbnail
         below, which opens the WHOLE poster (openPoster) instead of the cropped strip
         that hid Love Jazz's date. */
      '<div class="evd-band" aria-hidden="true" style="background:' + ev.categoryColor + '"></div>' +
      '<div class="evd-body' + (fromList ? ' has-back' : '') + '">' +
        '<div class="evd-head">' +
          '<button type="button" class="evd-thumb" aria-label="View the poster"' + (ev.image ? '' : ' hidden') + '>' +
            (ev.image ? '<img src="' + esc(ev.image) + '" alt="" decoding="async">' : '') +
            '<span class="evd-thumb-ic" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"></path></svg></span>' +
          '</button>' +
          '<div class="evd-head-main">' +
            '<div class="evd-badges">' + featured + badge + catLabel + '</div>' +
            '<h2 class="evd-title">' + esc(ev.name) + '</h2>' +
            '<p class="evd-meta">' + esc(dateLabel) + ' · ' + esc(timeLabel) +
              ((ev.endsAt && !ev.timeTbc) ? '–' + esc(inZone(new Date(ev.endsAt), { hour: 'numeric', minute: '2-digit' })) : '') + tzTag +
              // Venue and city are each optional; show whichever exist, on their own line.
              ((ev.venue || ev.city) ? '<br>' + [ev.venue, ev.city].filter(Boolean).map(esc).join(', ') : '') + '</p>' +
          '</div>' +
        '</div>' +
        (ev.address ? '<p class="evd-addr">📍 ' + esc(ev.address) + '</p>' : '') +
        (type === 'upcoming' ? '<div class="evd-cd"><span class="cd-label">Starts in</span><span class="ev-cd" data-start="' + ev.date.getTime() + '">⏳ ' + esc(fmtCountdown(ev.date.getTime() - Date.now())) + '</span></div>' : '') +
        /* THE HOSTS' PLAYER, UP HERE (owner, 2026-11-13). It is the one thing on this
           card no other listing site has, and it used to sit below the whole
           description — on a phone, at the very bottom of the screen with the Like /
           Going / Save row and the ticket button already scrolled out of reach. Empty
           and hidden until a clip is found; only native events are looked up, so this
           costs nothing on the ~138,000 imported rows. */
        '<div class="evd-ec" hidden></div>' +
        // Forecast for when it starts. Empty (and invisible) unless one arrives.
        '<p class="evd-wx" data-when="' + ev.date.getTime() + '"' +
          (ev.lat != null ? ' data-lat="' + ev.lat + '" data-lon="' + ev.lon + '"' : '') + ' hidden></p>' +
        transparency +
        /* 🔴 THE WALL IS GONE (v278). `gated = !user` used to replace the description,
           the actions AND `avail` — the Get Tickets / View event button. **So a
           signed-out visitor could not click through to the source at all**, and the
           gate was blocking the one revenue action on 99.9% of events in order to
           protect a 140-character snippet. Its copy also promised "read the full
           description", which stopped being true the moment imported listings became a
           snippet — 55% of them have no description at all, and a gate that promises
           something that does not exist teaches people the sign-up was not worth it.
           Now: ANYONE MAY SEE AN EVENT. Signing in is asked for when someone tries to
           KEEP one — save, going, ♥ — which is honest (those genuinely need an account)
           and far better timed. ⚠️ `event_open_anon` is tracked separately so this can
           be compared against the old `event_gate_view` rate.
           NATIVE EVENTS GET THEIR ORGANISER'S FULL TEXT; AN IMPORTED ONE GETS A
           SNIPPET. We host and promote a native listing, so reproducing it is the
           point. For an imported listing the job is "what is this, and is it for me?" —
           the rest lives on the source's own page, which the CTA below goes to.
           `.is-external` clamps to three lines as a guard; the snippet is already ~140
           characters cut at a word boundary (143), and mountDescription no longer
           fetches the remainder for these. */
        /* NATIVE TEXT IS FOLDED TO THREE LINES (2026-11-13). Love Jazz's eight lines
           pushed every action on the card below the bottom of a phone screen. The full
           text is one tap away ("Read more", shown only when it actually overflows —
           see foldDescription); imported snippets keep their own 3-line clamp. */
        (ev.description
          ? '<p class="evd-desc ' + (ev.is_native ? 'is-folded' : 'is-external') + '">' + esc(ev.description) + '</p>' +
            (ev.is_native ? '<button type="button" class="evd-more" hidden>Read more</button>' : '')
          : '') +
        /* LABELLED ACTIONS (notes item 10). Three bare symbols left people guessing which
           meant save and which meant going. The symbol and the word live in their own
           spans because the click handler updates them separately — it used to set the
           whole button's textContent, which would wipe a label on the first tap. */
        '<div class="evd-actions">' +
          // Counts are REAL (event_counts, 78) and fill in once the panel is open. Until
          // then — or when there are none — no number is shown, never an invented one.
          '<button class="ev-like evd-act' + (ev.userLiked ? ' on' : '') + '" data-act="like"' +
            ' aria-pressed="' + (ev.userLiked ? 'true' : 'false') + '"' +
            ' aria-label="' + (ev.userLiked ? 'Remove like' : 'Like this event') + '"' +
            ' title="' + (ev.userLiked ? 'Liked' : 'Like') + '"><span class="ic" aria-hidden="true">♥</span><span class="lbl">Like</span><span class="n">' + (ev.likes > 0 ? ev.likes.toLocaleString() : '') + '</span></button>' +
          '<button class="ev-attend evd-act' + (ev.userAttending ? ' on' : '') + '" data-act="attend"' +
            ' aria-pressed="' + (ev.userAttending ? 'true' : 'false') + '"' +
            ' aria-label="' + (ev.userAttending ? "I'm no longer going" : "I'm going") + '"' +
            ' title="' + (ev.userAttending ? 'Going' : "I'm going") + '"><span class="ic" aria-hidden="true">✓</span><span class="lbl">Going</span><span class="n">' + (ev.attending > 0 ? ev.attending.toLocaleString() : '') + '</span></button>' +
          '<button class="ev-save evd-act' + (P.isSaved(ev.id) ? ' on' : '') + '" data-act="save"' +
            ' aria-pressed="' + (P.isSaved(ev.id) ? 'true' : 'false') + '"' +
            ' aria-label="' + (P.isSaved(ev.id) ? 'Remove from saved' : 'Save this event') + '"' +
            ' title="' + (P.isSaved(ev.id) ? 'Saved' : 'Save') + '"><span class="ic" aria-hidden="true">' + BM_IC + '</span><span class="lbl">' + (P.isSaved(ev.id) ? 'Saved' : 'Save') + '</span></button>' +
          // Native events only, and revealed by mountShare() once the page is known to
          // exist — a Share button that leads to a 404 is worse than none.
          (ev.is_native
            ? '<button type="button" class="ev-share evd-act" data-act="share" hidden aria-label="Share this event\'s page"' +
              ' title="Share"><span class="ic" aria-hidden="true">↗</span><span class="lbl">Share</span></button>'
            : '') +
        '</div>' +
        '<div class="live-updates" hidden></div>' +
        avail +
        alsoOnHTML(ev) +
        // The in-app half of the event disclaimer (full text: terms.html#event-disclaimer).
        '<p class="evd-disclaimer">Event details come from ' +
          (ev.is_native ? 'the organiser' : 'the organiser or ticket seller') +
          ', not from Eventually — please check anything important with them before you go. ' +
          '<a href="terms.html#event-disclaimer" target="_blank" rel="noopener">Event disclaimer</a></p>' +
      '</div>';
    // Signed out: none of the below belongs on a preview (live updates, places left and
    // the viewer's own ♥/✓ are all "full details"), and each is a request we needn't make.
    if (!gated) {
      // Live updates from the organiser. Hidden unless the server says the window
      // is open, so a closed or disabled event shows nothing at all.
      if (window.EventuallyUpdates) window.EventuallyUpdates.mount(eventScroll.querySelector('.live-updates'), ev.id);
      mountRegistration(eventScroll.querySelector('.reg-box'));
      mountCounts(ev);
      mountDescription(ev);
      mountTicketDest(ev);
    }
    paintEventWeather(eventScroll);
    mountEventcast(ev, eventScroll);
    mountShare(ev, eventScroll);
    foldDescription();
    M.mountAdSense(eventScroll);
    eventScroll.scrollTop = 0; syncEventShade();
    eventEl.classList.add('open');
  }
  /* ── THE EVENTCAST PLAYER, IN THE DRAWER ───────────────────────────────────────
     A promo nobody can hear is not a promo. Until now it played only on the static
     event page, which is where the ORGANISER was sent to approve it — while every
     visitor browsing the globe got the text and no idea a recording existed.

     🔑 ONLY NATIVE EVENTS ARE LOOKED UP. `is_native` is already on the row, and the
     overwhelming majority of the catalogue is imported, so this adds one small
     request to the few hundred listings that could possibly have a clip and zero to
     the rest. Egress is a live concern on this project (see the snapshot work); a
     fetch per card open across 138,000 events would have been a careless way to undo
     it. RLS only exposes `status = 'ready'` rows (167), so anything that comes back
     is something an organiser approved word for word.

     🔴 ONE VOICE AT A TIME. The radio host may be mid-briefing when someone presses
     this, and two voices over each other is a bug this project has already fixed once
     in `aihost.js`. Pressing play here STOPS the host outright — not ducks it. The
     listener asked for this specific clip; finishing a sentence about something else
     over the top of it is not a kindness. `stop()` takes the music bed with it. */
  /* ── SHARE, FOR EVENTS PUBLISHED ON EVENTUALLY ──────────────────────────────────
     The organiser's event page (/events/<city>/<slug>/) is the thing worth passing on:
     their poster, the hosts' promo, the details, and a link that opens without the app.
     The path is looked up in events/native.json through share.js — the same index
     "Link & QR" uses — because only the page builder knows it (city slugs are
     disambiguated, e.g. london-ca). Not in the index = page not built yet, and the
     button stays hidden rather than sharing a link that 404s. Imported events have no
     page of ours, so they never get the button and never cost the lookup. */
  function mountShare(ev, scroll) {
    const btn = scroll && scroll.querySelector('.ev-share');
    const S = window.EventuallyShare;
    if (!btn || !ev || !ev.is_native || !S || !S.pathFor) return;
    const want = ev.id;
    S.pathFor(ev.id).then(function (p) {
      if (!p || activeEventId !== want || !btn.isConnected) return;
      btn.dataset.url = location.origin + p;
      btn.hidden = false;
      const row = btn.closest('.evd-actions');
      if (row) row.classList.add('has-share');
    }, function () { /* no index → no button; nothing to tell anyone */ });
  }

  function mountEventcast(ev, scroll, isCurrent) {
    const box = scroll && scroll.querySelector('.evd-ec');
    if (!box || !ev || !ev.is_native) return;
    const cfg = window.EVENTUALLY_CONFIG || {};
    const base = (cfg.supabaseUrl || '').replace(/\/+$/, '');
    if (!base || !cfg.supabaseAnonKey) return;
    const want = ev.id;                       // the drawer may be reused before this lands

    fetch(base + '/rest/v1/eventcasts?select=segments&status=eq.ready&limit=1&event_id=eq.' +
          encodeURIComponent(ev.id),
          { headers: { apikey: cfg.supabaseAnonKey, Authorization: 'Bearer ' + cfg.supabaseAnonKey } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (rows) {
        // Someone can open and close three cards while this is in flight. Without this
        // the promo for the FIRST one mounts inside whichever drawer is open now.
        // The swipe-up cards pass their own test (src/cards.js); the panel uses activeEventId.
        if (isCurrent ? !isCurrent() : activeEventId !== want) return;
        const segs = (rows && rows[0] && rows[0].segments) || [];
        if (!segs.length || !segs[0].url) return;      // nothing approved → no player
        paint(segs);
      })
      .catch(function () { /* no player, never a broken one */ });

    function paint(segs) {
      // Mockup D: a big play button first, the words and the bar beside it. The class
      // names below are the ones the player's own code finds (.ecd-play / .ecd-bar /
      // .ecd-prog / .ecd-sub — the error path rewrites .ecd-sub), so they are unchanged.
      // "Under a minute", not "a 60-second listen": sixty is the MAXIMUM a script may
      // run, and the first real one is about thirty-five seconds.
      box.innerHTML =
        '<button type="button" class="ecd-play" aria-label="Play the promo">&#9654;</button>' +
        '<div class="ecd-main">' +
          '<div class="ecd-head"><b>The hosts on this event</b></div>' +
          '<div class="ecd-bar" role="progressbar" aria-label="Promo progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">' +
            '<i class="ecd-prog"></i></div>' +
          '<span class="ecd-sub">Under a minute</span>' +
        '</div>';
      box.hidden = false;
      track('eventcast_view_app', ev.city || null);

      const btn = box.querySelector('.ecd-play');
      const bar = box.querySelector('.ecd-bar');
      const prog = box.querySelector('.ecd-prog');
      const audio = new Audio();
      audio.preload = 'none';
      let i = 0, played = false, finished = false;

      // Across the WHOLE clip, not the current segment: Fish returns one file and the
      // others return one per turn, and a bar that restarted each turn would read as
      // the audio starting over.
      function size() {
        const each = 100 / segs.length;
        const within = (audio.duration && isFinite(audio.duration)) ? (audio.currentTime / audio.duration) : 0;
        const pct = Math.min(100, Math.round(i * each + within * each));
        prog.style.width = pct + '%';
        bar.setAttribute('aria-valuenow', String(pct));
        if (!finished && pct >= 90) { finished = true; track('eventcast_finish_app', ev.city || null); }
      }
      function halt(reset) {
        try { audio.pause(); } catch (e) {}
        btn.innerHTML = '&#9654;';
        btn.setAttribute('aria-label', 'Play the promo');
        if (reset) { i = 0; prog.style.width = '0%'; bar.setAttribute('aria-valuenow', '0'); }
      }
      audio.addEventListener('timeupdate', size);
      audio.addEventListener('ended', function () {
        if (i + 1 < segs.length) { i++; audio.src = segs[i].url; audio.play().catch(function () {}); return; }
        prog.style.width = '100%'; bar.setAttribute('aria-valuenow', '100');
        if (!finished) { finished = true; track('eventcast_finish_app', ev.city || null); }
        halt(false);
      });
      audio.addEventListener('error', function () {
        halt(true); btn.disabled = true;
        box.querySelector('.ecd-sub').textContent = 'this could not be played';
      });
      btn.addEventListener('click', function () {
        if (!audio.paused) { halt(false); return; }
        try { if (aiHost && aiHost.stop) aiHost.stop(); } catch (e) {}   // one voice at a time
        if (!audio.src) audio.src = segs[i].url;
        btn.innerHTML = '&#10073;&#10073;';
        btn.setAttribute('aria-label', 'Pause the promo');
        audio.play().then(function () {
          if (!played) { played = true; track('eventcast_play_app', ev.city || null); }
        }).catch(function () { halt(false); });
      });
      // Closing the drawer must silence it. Without this the promo keeps playing over
      // whatever the listener opens next, with no visible control to stop it.
      box._stop = function () { halt(true); };
    }
  }

  /* The event page says it in words, and credits MET Norway — showing their data is
     licensed on the condition that they are credited wherever it appears. */
  /* "Live today" is the wrong sentence for something that is also on tomorrow and
     for the next three months. `typeForDate` now correctly calls a run that has
     started and not finished 'live' (see data.js), which makes the LABEL the thing
     that has to tell the two apart: one occasion happening today, or a run you can
     still catch. The end date is read in the VENUE's zone, like every other date on
     these cards — a run ending 9 a.m. Sydney must not say 14 Feb to a reader in
     Vancouver. */
  function liveBadge(ev) {
    if (!D.isRun || !D.isRun(ev)) return '<span class="badge live">● Live today</span>';
    const TZr = window.EventuallyTZ;
    let until = '';
    try {
      until = (TZr && ev.timezone)
        ? TZr.format(ev.endsAt, ev.timezone, { month: 'short', day: 'numeric' })
        : ev.endsAt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    } catch (e) { until = ''; }
    return '<span class="badge live">● On now' + (until ? ' · to ' + esc(until) : '') + '</span>';
  }

  /* ── "ALSO ON <DAY> IN <CITY>" (mockup B, owner-chosen 2026-11-13) ─────────────
     An event with nothing to say still leads somewhere. Built from the SAME list the
     city panel shows (visibleEvents of the event's own cluster), so it respects the
     Types filter, never shows a past event, and costs no request — those events are
     already loaded.
     ⚠️ The closing link says "More in <city>", not "All N events on Saturday": the
     city panel lists everything from the selected date onward and has no single-day
     view, and a count computed here could be short when only part of the city has
     loaded. A promise the next screen can't keep is worse than a plainer label. */
  function alsoOnHTML(ev) {
    if (!ev || !ev.city || ev.lat == null) return '';
    const near = clusterForSearch({ city: ev.city, lat: ev.lat, lon: ev.lon });
    if (!near || !near.cluster || near.km > NEAR_OPEN_KM) return '';
    const TZ = window.EventuallyTZ, zone = ev.timezone || null;
    const dayKey = function (d) {
      return (TZ && zone) ? TZ.format(d, zone, { year: 'numeric', month: '2-digit', day: '2-digit' }) : d.toDateString();
    };
    const key = dayKey(ev.date);
    const same = visibleEvents(near.cluster).filter(function (e) {
      return e && e.id !== ev.id && dayKey(e.date) === key && D.typeForDate(e, selectedDate) !== 'past';
    }).sort(function (a, b) { return a.date - b.date; });
    if (!same.length) return '';
    const fmt = function (d, o) { return (TZ && zone) ? TZ.format(d, zone, o) : d.toLocaleString(undefined, o); };
    const heading = dayKey(new Date()) === key
      ? 'Also today in ' + ev.city
      : 'Also on ' + fmt(ev.date, { weekday: 'long' }) + ' in ' + ev.city;
    const rows = same.slice(0, 2).map(function (e) {
      /* Each row in ITS OWN venue's clock, like every other card in the app — not this
         event's. They usually agree, and when they don't the same event must not read
         differently in two places: "A King is Born" (Regina) is stored as
         Canada/Mountain, an hour off Saskatchewan's year-round Central time, and was
         showing 6 PM here against 5 PM on its own card. The zone is a data error to
         fix at the source; this only keeps the app consistent with itself. */
      const ez = e.timezone || zone;
      const when = e.timeTbc ? 'Time TBC'
        : ((TZ && ez) ? TZ.format(e.date, ez, { hour: 'numeric', minute: '2-digit' }) : e.date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
      const tile = e.image
        ? '<span class="evd-also-tile"><img src="' + esc(e.image) + '" alt="" loading="lazy" decoding="async"></span>'
        : '<span class="evd-also-tile" style="background:' + esc(e.categoryColor) + '"></span>';
      return '<button type="button" class="evd-also-row" data-also="' + esc(e.id) + '">' + tile +
        '<span class="evd-also-txt"><span class="evd-also-t">' + esc(e.name) + '</span>' +
        '<span class="evd-also-m">' + esc(when) + (e.venue ? ' · ' + esc(e.venue) : '') + '</span></span>' +
        '<span class="evd-also-go" aria-hidden="true">›</span></button>';
    }).join('');
    return '<section class="evd-also" aria-label="' + esc(heading) + '">' +
      '<h3 class="evd-also-h">' + esc(heading) + '</h3>' + rows +
      '<button type="button" class="evd-also-more" data-also-city="' + esc(near.cluster.id) + '">More in ' + esc(near.cluster.city || ev.city) + ' ›</button>' +
    '</section>';
  }

  /* ── THE POSTER, WHOLE ────────────────────────────────────────────────────────
     The card shows a thumbnail; tapping it shows the entire poster, fitted to the
     screen — the cropped strip it replaces hid information only the poster carries
     (Love Jazz's real date, its street address).
     🔑 NO CUSTOM PINCH-ZOOM, on purpose. Pinching inside a fixed overlay on an iPhone
     tends to zoom the whole page instead, and it is a lot of code to keep working.
     "Open to zoom" puts the image in its own tab, where the phone's ordinary zoom
     works perfectly: the viewport allows it, and posters are stored up to 1600px, so
     zooming shows real detail. Opening it downloads nothing new — it is the file the
     card already loaded. */
  let posterEl = null, posterReturn = null, posterY0 = null;
  function openPoster(src, title, from) {
    if (!posterEl) {
      posterEl = document.createElement('div');
      posterEl.className = 'poster-view';
      posterEl.setAttribute('role', 'dialog');
      posterEl.setAttribute('aria-modal', 'true');
      posterEl.hidden = true;
      posterEl.innerHTML =
        '<button type="button" class="pv-x" aria-label="Close the poster">✕</button>' +
        '<img class="pv-img" alt="">' +
        '<a class="pv-open" target="_blank" rel="noopener">Open to zoom ↗</a>';
      document.body.appendChild(posterEl);
      // Tap the dark surround (not the poster itself) or the ✕ to close.
      posterEl.addEventListener('click', function (e) {
        if (e.target === posterEl || e.target.closest('.pv-x')) closePoster();
      });
      // Swipe down to dismiss, the gesture a phone user reaches for first.
      posterEl.addEventListener('touchstart', function (e) { posterY0 = e.touches.length === 1 ? e.touches[0].clientY : null; }, { passive: true });
      posterEl.addEventListener('touchend', function (e) {
        if (posterY0 == null) return;
        const dy = e.changedTouches[0].clientY - posterY0; posterY0 = null;
        if (dy > 90) closePoster();
      }, { passive: true });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && posterEl && !posterEl.hidden) { e.stopPropagation(); closePoster(); }
      }, true);
    }
    posterEl.setAttribute('aria-label', 'Poster for ' + title);
    const img = posterEl.querySelector('.pv-img');
    img.src = src; img.alt = 'Poster for ' + title;
    posterEl.querySelector('.pv-open').href = src;
    posterReturn = from || document.activeElement;
    posterEl.hidden = false;
    posterEl.querySelector('.pv-x').focus();
  }
  function closePoster() {
    if (!posterEl || posterEl.hidden) return;
    posterEl.hidden = true;
    // Back to where they were — the thumbnail they tapped — not the top of the page.
    if (posterReturn && posterReturn.focus && document.contains(posterReturn)) posterReturn.focus();
    posterReturn = null;
  }

  function paintEventWeather(scroll) {
    const W = window.EventuallyWeather, el = scroll && scroll.querySelector('.evd-wx');
    if (!W || !W.enabled || !el || el.dataset.lat == null) return;
    W.get(+el.dataset.lat, +el.dataset.lon).then(function (d) {
      if (!d) return;
      const p = W.at(d, +el.dataset.when);
      const text = p ? W.line(p) : '';
      if (!text) return;
      const l = W.look(p.sky);
      el.innerHTML = '<span class="evd-wx-ic">' + l.icon + '</span> ' + esc(text) +
        ' <span class="evd-wx-src">forecast · <a href="https://www.met.no/en" target="_blank" rel="noopener">MET Norway</a></span>';
      el.hidden = false;
    });
  }
  function closeEvent() {
    // Silence the promo FIRST: an <audio> created in mountEventcast is not attached to
    // the DOM, so hiding the drawer does not stop it and it would play on over the
    // next card with nothing on screen to pause it.
    try { const b = eventScroll.querySelector('.evd-ec'); if (b && b._stop) b._stop(); } catch (e) {}
    closePoster();                    // a poster left open over a closed card has nothing behind it
    eventEl.classList.remove('open'); activeEventId = null;
    if (window.EventuallyUpdates) window.EventuallyUpdates.unmount();
  }

  /* "Take them straight back to the event they picked." Both sign-in routes leave the
     page (Google redirects; an emailed link opens a new tab), so the event is kept in
     sessionStorage — this visit only, this tab only — and reopened once the visitor is
     signed in AND the events have loaded, whichever happens last. */
  const PENDING_EVENT_KEY = 'eventually.pendingEvent';
  function rememberPendingEvent(id) { try { sessionStorage.setItem(PENDING_EVENT_KEY, id); } catch (e) {} }
  function tryPendingEvent() {
    if (!user) return;
    let id = null;
    try { id = sessionStorage.getItem(PENDING_EVENT_KEY); } catch (e) {}
    if (!id) return;
    if (!D.getById(id)) return;                        // events not loaded yet → try again later
    try { sessionStorage.removeItem(PENDING_EVENT_KEY); } catch (e) {}
    if (CARDS) cardsOpenEvent(id); else openEvent(id);
  }
  // Pinned bar fills in once the 120px banner has scrolled up under it (styles: .evd-bar).
  // 100, not 66: with the banner gone the title sits higher, and the bar's copy of it
  // should appear as the real one leaves the screen, not while it is still in view.
  function syncEventShade() { eventEl.classList.toggle('is-scrolled', eventScroll.scrollTop > 100); }
  eventScroll.addEventListener('scroll', syncEventShade, { passive: true });

  /* The rest of the description, for the event just opened.
     The globe payload carries a 200-character snippet (126) because descriptions
     were 47% of it, and a card clamps to about two lines — so full Ticketmaster
     blurbs were shipped 3,000 at a time to display the first hundred characters
     of each. The detail panel is the only place the whole thing is read, so it
     is fetched for the one event being read.

     Same guard as mountCounts: if the viewer has moved on by the time it lands,
     the answer is dropped rather than written into whatever is on screen now.
     Any failure simply leaves the snippet, which is a complete sentence. */
  function mountDescription(ev) {
    if (!ev || !ev.descTruncated) return;        // nothing was left behind
    // ⚠️ IMPORTED EVENTS NO LONGER HYDRATE. Their panel shows the snippet and sends
    // the reader to the source for the rest, so fetching the full text would be a
    // request per event open for text nobody is shown. Native text IS the page.
    if (!ev.is_native) return;
    const API = window.EventuallyAPI;
    if (!API || !API.fetchDescription) return;
    const id = ev.id;
    API.fetchDescription(id).then(function (full) {
      if (!full || activeEventId !== id) return;
      ev.description = full;
      ev.descTruncated = false;                  // fetched once, kept for the session
      const el = eventScroll.querySelector('.evd-desc');
      if (el) el.textContent = full;             // textContent — a description is never markup
      foldDescription();                          // longer now — it may need its "Read more"
    });
  }

  /* "Read more" only when there IS more. A three-line description folded behind a
     button that reveals nothing is worse than no button. Measured after layout, and
     again by mountDescription once a native event's full text has replaced the
     snippet. */
  function foldDescription() {
    requestAnimationFrame(function () {
      const d = eventScroll.querySelector('.evd-desc.is-folded');
      const b = eventScroll.querySelector('.evd-more');
      if (!d || !b) return;
      b.hidden = !(d.scrollHeight > d.clientHeight + 2);
    });
  }

  /* NAME THE DESTINATION ONCE IT IS KNOWN. The booking URL is not in the globe
     payload any more (307 kB of 2.09 MB), so the note first says the source label
     and this upgrades it to the real host — "ticketweb.co.uk" rather than
     "Ticketmaster" — which is the whole reason the exact URL was ever shown.
     Same guard as mountDescription: if the viewer has moved on, drop it. */
  function mountTicketDest(ev) {
    if (!ev || ev.ticketUrl || !ev.hasTicket) return;   // already known, or nothing to fetch
    const API = window.EventuallyAPI;
    if (!API || !API.fetchTicketUrl) return;
    const id = ev.id;
    API.fetchTicketUrl(id).then(function (url) {
      if (!url || activeEventId !== id) return;
      ev.ticketUrl = url;                               // fetched once, kept for the session
      if (ev.sources && ev.sources[0] && !ev.sources[0].url) ev.sources[0].url = url;
      const host = siteOf(url);
      if (!host) return;
      const el = eventScroll.querySelector('[data-dest="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
      if (el) el.textContent = host;                    // textContent — a hostname is never markup
    });
  }

  /* Real like / "going" counts for the open event (event_counts, 78). Every event used
     to show invented numbers derived from its ranking score (a test event read
     "♥ 800 · ✓ 320"). These are the marks people actually made, plus whether the
     viewer made them, so ♥ and ✓ start in the right state. Through the auth client,
     so a signed-in viewer's own marks are recognised. Before 78 is run, or offline,
     the call fails and the buttons simply show no number. Counts only — never who. */
  function mountCounts(ev) {
    const A = window.EventuallyAuth;
    if (!ev || !A || !A.client) return;
    const id = ev.id;
    A.client.rpc('event_counts', { p_event_id: id }).then(function (r) {
      if (!r || r.error || !r.data || activeEventId !== id) return;   // failed, or the panel moved on
      const c = r.data;
      ev.likes = Math.max(0, +c.likes || 0);
      ev.attending = Math.max(0, +c.going || 0);
      ev.userLiked = !!c.liked;
      ev.userAttending = !!c.going_me;
      const like = eventScroll.querySelector('.ev-like'), att = eventScroll.querySelector('.ev-attend');
      if (like) { like.classList.toggle('on', ev.userLiked); like.querySelector('.n').textContent = ev.likes > 0 ? ev.likes.toLocaleString() : '';
        setToggleLabel(like, ev.userLiked, 'Remove like', 'Like this event', 'Liked', 'Like'); }
      if (att) { att.classList.toggle('on', ev.userAttending); att.querySelector('.n').textContent = ev.attending > 0 ? ev.attending.toLocaleString() : '';
        setToggleLabel(att, ev.userAttending, "I'm no longer going", "I'm going", 'Going', "I'm going"); }
    }, function () {});
  }

  /* ---- Eventually-managed registration -----------------------------------
     For events where the organiser chose "Eventually collects registrations".
     The count comes from the server on every open, because "3 places left" is
     only useful if it's true at the moment someone reads it.

     Registering hands the organiser a name and an email address. That is the
     one place in the app where personal data moves between users, so it is
     stated on the button itself — not buried in the privacy policy that nobody
     opens. An account is required, which is also what makes the promise
     keepable: we can only pass on a name and email we already hold. */
  function mountRegistration(box) {
    if (!box) return;
    const A = window.EventuallyAuth;
    const id = box.getAttribute('data-reg');
    if (!A || !A.enabled) { box.innerHTML = '<p class="evd-note">Registration is unavailable right now.</p>'; return; }

    function paint(st) {
      if (!st || !st.open) { box.innerHTML = '<p class="evd-note">Registration isn\'t open for this event.</p>'; return; }
      const taken = st.taken || 0;
      const left = st.places_left;
      // "Be the first to register" is an INVITATION, so it may only appear where
      // registering is actually possible. Rendering it above "Registration has
      // closed" put two true statements together and made nonsense of both.
      const tally = taken + (taken === 1 ? ' person has registered' : ' people have registered');
      const count = taken === 0 ? 'Be the first to register' : tally;
      const places = (left == null) ? '' :
        (left === 0 ? '<span class="reg-full">Full</span>'
                    : '<span class="reg-left">' + left + ' place' + (left === 1 ? '' : 's') + ' left</span>');

      if (st.closed) {
        box.innerHTML = (taken > 0 ? '<div class="reg-count">' + tally + '</div>' : '') +
          '<p class="evd-note">' + (st.ended
            ? 'This event has finished, so registration is closed.'
            : 'Registration isn\'t open for this event at the moment.') + '</p>';
        return;
      }
      if (st.registered) {
        box.innerHTML = '<div class="reg-count">' + count + '</div>' +
          '<div class="reg-done">✓ You\'re registered</div>' +
          '<p class="evd-note">The organiser has your name and email for the door list. ' +
            '<button class="reg-cancel" type="button">Cancel my registration</button></p>';
        return;
      }
      const full = left === 0;
      box.innerHTML = '<div class="reg-count">' + count + (places ? ' · ' + places : '') + '</div>' +
        '<button class="reg-cta" type="button"' + (full ? ' disabled' : '') + '>' +
          (full ? 'Fully booked' : 'Register') + '</button>' +
        (full ? '<p class="evd-note">Every place has been taken.</p>'
              : '<p class="evd-note">Free to register. Your <b>name and email</b> are shared with the ' +
                'organiser so they can check you in — nobody else sees them. You can cancel any time.</p>');
    }

    function load() { A.registrationState(id).then(paint); }
    load();

    box.addEventListener('click', function (e) {
      if (e.target.closest('.reg-cta')) {
        const btn = e.target.closest('.reg-cta');
        // Signing in mid-flow re-opens nothing by itself, so replay the register.
        requireLogin(function () {
          btn.disabled = true; btn.textContent = 'Registering…';
          A.register(id).then(function (r) {
            if (r && r.ok) { track('register', null); load(); return; }
            const why = r && r.reason;
            // 'full' and 'closed' are real states, not errors — re-read and show
            // the truth rather than a retry prompt for something that won't work.
            if (why === 'full' || why === 'closed' || why === 'not_open') { load(); return; }
            btn.disabled = false; btn.textContent = 'Register';
            const msg = document.createElement('p');
            msg.className = 'evd-note reg-err';
            msg.textContent = "Couldn't register just now — please try again.";
            const old = box.querySelector('.reg-err'); if (old) old.remove();
            box.appendChild(msg);
          });
        }, 'Sign in to register — the organiser needs a name and email for the door list.');
        return;
      }
      if (e.target.closest('.reg-cancel')) {
        A.cancelRegistration(id).then(load);
      }
    });
  }

  eventEl.addEventListener('click', function (e) {
    /* The `.evd-gate-cta` handler lived here. It is gone with the wall (v278) — the
       button is no longer rendered, so this was dead code. Its one good idea survives
       in the post-save nudge below: remember the event first, because signing in
       RELOADS the page and tryPendingEvent() reopens it afterwards. */
    if (e.target.closest('.evd-back')) { closeEvent(); return; }                 // back to the list
    if (e.target.closest('.evd-x')) { closeEvent(); place.classList.remove('open'); activeClusterId = null; return; }
    const thumb = e.target.closest('.evd-thumb');
    if (thumb) {
      const pev = D.getById(activeEventId);
      if (pev && pev.image) openPoster(pev.image, pev.name, thumb);
      return;
    }
    const more = e.target.closest('.evd-more');
    if (more) {
      const d = eventScroll.querySelector('.evd-desc'); if (d) d.classList.remove('is-folded');
      more.hidden = true;
      return;
    }
    // "Also on <day> in <city>": another event that day, or the whole city list.
    const also = e.target.closest('[data-also]');
    if (also) { openEvent(also.getAttribute('data-also')); return; }
    const alsoCity = e.target.closest('[data-also-city]');
    if (alsoCity) { const cid = alsoCity.getAttribute('data-also-city'); closeEvent(); openPlace(cid); return; }
    const tix = e.target.closest('[data-tickets]');
    if (tix) {
      // The anchor navigates to /go (server resolves affiliate + logs the click);
      // we just bump the local counter. Don't preventDefault — let it open.
      const ev = D.getById(activeEventId); if (ev) { ev.clicks++; updateStats(); }
      return;
    }
    const act = e.target.closest('[data-act]'); if (!act) return;
    eventAction(act, D.getById(activeEventId));
  });
  /* Like / Going / Save / Share on ONE event. Shared by the event panel above and the
     new swipe-up cards (src/cards.js), so both behave identically — same sign-in
     prompts, same toasts, same saved list. Moved out of the click handler unchanged. */
  function eventAction(act, ev) {
    if (!ev) return;
    /* SHARE needs no account — passing a link on is the last thing to put a sign-in in
       front of. Phones get the system share sheet (WhatsApp, Messages, copy link …) with
       the page's link; anything without one (most desktops) opens the page itself in a
       new tab, where the address is there to copy. A dismissed sheet rejects with
       AbortError — that is the person changing their mind, not a failure. */
    if (act.dataset.act === 'share') {
      const url = act.dataset.url; if (!url) return;
      if (navigator.share) {
        navigator.share({ title: (ev && ev.name) || 'Eventually', text: ev ? shareMessage(ev) : undefined, url: url }).catch(function (err) {   // app rows call it `name`
          if (err && err.name !== 'AbortError') window.open(url, '_blank', 'noopener');
        });
      } else {
        window.open(url, '_blank', 'noopener');
      }
      return;
    }
    if (act.dataset.act === 'save') {
      const on = P.toggleSaved(ev.id, snapOf(ev)); act.classList.toggle('on', on);
      // The symbol and the word separately — setting the button's textContent (as this
      // used to) would wipe its visible label on the first tap.
      const sIc = act.querySelector('.ic'), sLb = act.querySelector('.lbl');
      if (sIc) { if (!sIc.querySelector('svg')) sIc.textContent = on ? '★' : '☆'; if (sLb) sLb.textContent = on ? 'Saved' : 'Save'; }
      else act.textContent = on ? '★' : '☆';
      setToggleLabel(act, on, 'Remove from saved', 'Save this event', 'Saved', 'Save');
      // A city you saved something in is a city you have been to, as far as the Passport
      // is concerned — and UNSAVING does not take it back, which is the point of keeping
      // this separately from `saved`.
      if (on) P.noteCity(ev.city, ev.country);
      if (acctEnabled()) A.setUserEvent('save', ev.id, snap(ev), on);
      syncReminders(); refreshSaved();
      window.EventuallyToast(on ? 'Saved to your events.' : 'Removed from saved.');
      /* ASK AFTER THE ACTION, NEVER INSTEAD OF IT. Saving works signed out — it is kept
         on this device — so the save above has already happened and this prompt costs
         nothing to dismiss. Once per session, and only on the FIRST save: the moment
         someone keeps an event is when an account becomes worth something to them, and
         it is a far better moment to ask than a wall in front of the event. */
      if (on && !user && !_askedSaveSignin) {
        _askedSaveSignin = true;
        track('save_signin_prompt', ev.city || null);
        // Signing in RELOADS the page; tryPendingEvent() reopens this event afterwards.
        rememberPendingEvent(ev.id);
        openAuth('Saved on this device. Sign in to keep your events across devices and get a reminder before this one starts.');
      }
      return;
    }
    requireLogin(function () {
      if (act.dataset.act === 'like') {
        ev.userLiked = !ev.userLiked; ev.likes = Math.max(0, ev.likes + (ev.userLiked ? 1 : -1));
        act.classList.toggle('on', ev.userLiked); act.querySelector('.n').textContent = ev.likes > 0 ? ev.likes.toLocaleString() : '';
        setToggleLabel(act, ev.userLiked, 'Remove like', 'Like this event', 'Liked', 'Like');
        if (acctEnabled()) A.setUserEvent('like', ev.id, snap(ev), ev.userLiked);
        /* Like ≠ Save (owner, 2026-12-21: a liked event "didn't count" in Calendar & Saved).
           The first like on a device says so once, with a one-tap Save. */
        let likeTip = false;
        if (ev.userLiked && !P.isSaved(ev.id)) { try { likeTip = !localStorage.getItem('eventually.likeTip'); if (likeTip) localStorage.setItem('eventually.likeTip', '1'); } catch (e) {} }
        if (likeTip) {
          window.EventuallyToast('Liked. To add it to your calendar, save it with the bookmark.', 7000, {
            label: 'Save it',
            onTap: function () {
              const sb = act.parentNode && act.parentNode.querySelector('[data-act="save"]');
              if (sb && !P.isSaved(ev.id)) eventAction(sb, ev);
            }
          });
        } else window.EventuallyToast(ev.userLiked ? 'Liked.' : 'Like removed.');
      } else {
        ev.userAttending = !ev.userAttending; ev.attending = Math.max(0, ev.attending + (ev.userAttending ? 1 : -1));
        if (ev.userAttending) { P.markAttended(ev.id); P.noteCity(ev.city, ev.country); }
        act.classList.toggle('on', ev.userAttending); act.querySelector('.n').textContent = ev.attending > 0 ? ev.attending.toLocaleString() : '';
        setToggleLabel(act, ev.userAttending, "I'm no longer going", "I'm going", 'Going', "I'm going");
        if (acctEnabled()) A.setUserEvent('attend', ev.id, snap(ev), ev.userAttending);
        window.EventuallyToast(ev.userAttending ? "Marked as going." : 'No longer going.');
      }
      refreshMarkers();
    });
  }

  /* ---------- the new design's card (behind the switch; see src/cards.js) ----------
     Everything here is reached only through `if (CARDS)`. The card asks this file
     for the facts (dates in the venue's zone, the /go ticket link, the like/save
     buttons) so it can never drift from what the event panel says. */
  function cardsKey(c) {
    return String(c.city || '').toLowerCase() + '|' + (+c.lat).toFixed(1) + ',' + (+c.lon).toFixed(1);
  }
  // Where on screen a spike was tapped, in page pixels — the card grows out of it.
  function spikePoint(id) {
    const c = clusterById(id); if (!c) return null;
    const pt = c._spikeTop || c._screen; if (!pt) return null;
    const r = document.getElementById('globe').getBoundingClientRect();
    return { x: r.left + pt.x, y: r.top + pt.y };
  }
  function cardView(ev) {
    const TZ = window.EventuallyTZ, zone = ev.timezone || null;
    const inZone = function (d, o) { return (TZ && zone) ? TZ.format(d, zone, o) : d.toLocaleString(undefined, o); };
    const type = D.typeForDate(ev, selectedDate);
    let ticket = null;
    if (ev.is_native) {
      if (ev.collectRegistrations) ticket = { label: 'Register', href: null };
      else if (ev.ticketUrl || ev.hasTicket) ticket = { label: 'Book now ↗', href: ticketUrl(ev) };
    } else if (ev.ticketUrl || ev.hasTicket) {
      // Same honesty rule as the event panel: "Get tickets" only where something is sold.
      const ticketed = (ev.sources || []).some(function (s) { return s.price != null; }) ||
        /ticketmaster|ticketweb|axs|stubhub|dice/i.test(String(ev.source || '') + ' ' + (ev.sources || []).map(function (s) { return s.source || ''; }).join(' '));
      ticket = { label: ticketed ? 'Get tickets ↗' : 'View event ↗', href: ticketUrl(ev) };
    }
    const startMs = type === 'upcoming' ? ev.date.getTime() : 0;
    return {
      id: ev.id, name: ev.name, category: ev.category, color: ev.categoryColor, image: ev.image || null,
      shortDate: inZone(ev.date, { weekday: 'short', month: 'short', day: 'numeric' }),
      longDate: inZone(ev.date, { weekday: 'long', month: 'long', day: 'numeric' }),
      time: ev.timeTbc ? 'Time TBC' : inZone(ev.date, { hour: 'numeric', minute: '2-digit' }),
      city: ev.city || '', place: ev.venue || '', address: ev.address || '',
      live: type === 'live', startMs: startMs, cdText: startMs ? '⏳ ' + fmtCountdown(startMs - Date.now()) : '',
      desc: ev.description || factSummary(ev), auto: !ev.description, ticket: ticket,
      lat: (ev.lat != null && isFinite(ev.lat)) ? +ev.lat : null, lon: (ev.lon != null && isFinite(ev.lon)) ? +ev.lon : null,
      whenMs: ev.date.getTime(),
      // For the Details page — the same facts the event panel shows.
      end: (ev.endsAt && !ev.timeTbc) ? inZone(new Date(ev.endsAt), { hour: 'numeric', minute: '2-digit' }) : '',
      // 'Ends 10:00 AM', or with its date when it ends on another day ('Ends Tue, Apr 6 · 10:00 AM').
      endFull: (function () {
        if (!ev.endsAt || ev.timeTbc) return '';
        const e = new Date(ev.endsAt), dk = { year: 'numeric', month: '2-digit', day: '2-digit' };
        const t = inZone(e, { hour: 'numeric', minute: '2-digit' });
        return inZone(e, dk) === inZone(ev.date, dk) ? t : inZone(e, { weekday: 'short', month: 'short', day: 'numeric' }) + ' · ' + t;
      })(),
      tz: (TZ && zone && !ev.timeTbc && !TZ.sameAsLocal(ev.date, zone)) ? (TZ.abbr(ev.date, zone) || TZ.label(zone)) : '',
      featured: !!ev.sponsored,
      status: type === 'live' ? ((D.isRun && D.isRun(ev)) ? 'On now' : 'Live today') : (type === 'past' ? 'Past' : ''),
      sources: ev.sourceCount > 1 ? ev.sourceCount : 0,
      dest: ev.is_native ? '' : (siteOf(ev.ticketUrl) || ev.sourceLabel || ''),
      native: !!ev.is_native, reg: !!(ev.is_native && ev.collectRegistrations)
    };
  }
  // The same four buttons as the event panel, with the same spans eventAction() updates.
  /* Line icons, filled clay when on — the event panel keeps its text glyphs. eventAction()
     leaves an .ic alone when it holds an <svg>, so these survive a tap. */
  const CARD_IC = {
    like: '<svg viewBox="0 0 24 24"><path d="M12 20.3s-7.6-4.6-9.4-9.3C1.3 7.6 3.5 4.3 6.9 4.3c2 0 3.7 1.1 5.1 3 1.4-1.9 3.1-3 5.1-3 3.4 0 5.6 3.3 4.2 6.7-1.8 4.7-9.3 9.3-9.3 9.3z"/></svg>',
    attend: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path class="tick" d="M8.2 12.4l2.6 2.6 5-5.4"/></svg>',
    save: '<svg viewBox="0 0 24 24"><path d="M6.8 3.8h10.4c.6 0 1 .4 1 1v15.6L12 16.3l-6.2 4.1V4.8c0-.6.4-1 1-1z"/></svg>',
    share: '<svg viewBox="0 0 24 24"><path d="M20.6 3.4 10.3 13.7"/><path d="M20.6 3.4l-6.4 17.2-3.9-6.9-6.9-3.9z"/></svg>'
  };
  /* SAVED = THE BOOKMARK, everywhere (owner, 2026-12-21: the card's Save is a bookmark but
     Calendar & Saved still said "tap the ☆" and marked saved days with ★, while the heart
     is Like). One small inline glyph, the same path as the card's Save button. */
  const BM_IC = '<svg class="bm-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.8 3.8h10.4c.6 0 1 .4 1 1v15.6L12 16.3l-6.2 4.1V4.8c0-.6.4-1 1-1z"/></svg>';
  function cardActionsHTML(ev) {
    const saved = P.isSaved(ev.id);
    const n = function (x) { return '<span class="n">' + (x > 0 ? x.toLocaleString() : '') + '</span>'; };
    return '' +
      '<button type="button" class="ev-like cc-act' + (ev.userLiked ? ' on' : '') + '" data-act="like" aria-pressed="' + (ev.userLiked ? 'true' : 'false') + '"' +
        ' aria-label="' + (ev.userLiked ? 'Remove like' : 'Like this event') + '" title="Like"><span class="ic" aria-hidden="true">' + CARD_IC.like + '</span>' + n(ev.likes) + '</button>' +
      '<button type="button" class="ev-attend cc-act' + (ev.userAttending ? ' on' : '') + '" data-act="attend" aria-pressed="' + (ev.userAttending ? 'true' : 'false') + '"' +
        ' aria-label="' + (ev.userAttending ? "I'm no longer going" : "I'm going") + '" title="Going"><span class="ic" aria-hidden="true">' + CARD_IC.attend + '</span>' + n(ev.attending) + '</button>' +
      '<button type="button" class="ev-save cc-act' + (saved ? ' on' : '') + '" data-act="save" aria-pressed="' + (saved ? 'true' : 'false') + '"' +
        ' aria-label="' + (saved ? 'Remove from saved' : 'Save this event') + '" title="Save"><span class="ic" aria-hidden="true">' + CARD_IC.save + '</span></button>';
  }
  // Every event can be shared now (WhatsApp, Messages … via the phone's share sheet). It
  // sits on the RIGHT of the centred Details button, beside the counter, so both halves
  // of the row weigh the same.
  function cardShareHTML() {
    return '<button type="button" class="ev-share cc-act" data-act="cardshare" aria-label="Share this event" title="Share">' +
        '<span class="ic" aria-hidden="true">' + CARD_IC.share + '</span></button>';
  }
  /* The link a shared card carries. A native event with a built page shares that page
     (it has its own picture in the preview); anything else shares a link that opens the
     app ON this event — ?city/lat/lon is the existing deep link, &event= picks the card. */
  /* WHAT A SHARED EVENT SAYS (owner, 2026-12-21): the event at a glance, then the line
     that brings people to the app. The link follows it in every share target. */
  function shareMessage(ev) {
    const TZ = window.EventuallyTZ, zone = ev.timezone || null;
    let when = '';
    try { when = (TZ && zone) ? TZ.format(ev.date, zone, { weekday: 'short', day: 'numeric', month: 'short' }) : ev.date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }); } catch (e) {}
    return [ev.name, when, ev.city].filter(Boolean).join(' · ') + ' — check out this event on eventually-app.com';
  }
  /* A SUMMARY BUILT FROM THE FACTS, for the two thirds of Ticketmaster events that arrive
     with no description (owner, 2026-12-21: "can it not be empty").
     ⚠️ Facts only. 2026-10-03 removed a fallback that described our own plumbing
     ("pulled live onto the Eventually globe") — it read like content and said nothing.
     This says only what the source told us: what kind of event, where, who is on, how
     long it runs, how to get in. It never repeats the header's title, date or time, and
     never invents an adjective. ev._facts (genre, performers) arrive a moment after the
     card opens — see enrichCards — and the summary is rebuilt with them. */
  const DULL = /^(undefined|other|miscellaneous|misc\.?|n\/a|none)$/i;
  // Words of a name, lower-case, without punctuation: "Men's" = "mens".
  const words = function (x) { return String(x || '').toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(function (w) { return w.length > 2; }); };
  // A performer that is really the title or the venue again ("With Phat Cat Comedy Club").
  function sameName(p, other) {
    const pw = words(p), ow = words(other); if (!pw.length || !ow.length) return false;
    const hit = pw.filter(function (w) { return ow.indexOf(w) >= 0; }).length;
    return hit / pw.length >= 0.5;
  }
  function kindOf(f, ev) {
    const ok = function (x) { x = String(x || '').replace(/^miscellaneous\s+/i, '').trim(); return x && !DULL.test(x) ? x : ''; };
    const seg = String(f.segment || ''), genre = ok(f.genre), sub = ok(f.subgenre);
    let k = '';
    if (/music/i.test(seg) && genre) k = /music/i.test(genre) ? genre : genre + ' music';
    else if (/sport/i.test(seg)) k = genre && sub && sub !== genre ? (sub.toLowerCase().indexOf(genre.toLowerCase()) >= 0 ? sub : genre + ' (' + sub + ')') : (genre || sub);
    else if (/theatre|arts/i.test(seg)) k = sub || genre;
    else k = genre || sub;
    if (!k) k = ev.category || 'Event';
    // Labels that are a kind of audience or theme, not an event: "Family" → "Family event".
    if (/^(family|holiday|community(\/civic)?|food & drink|multimedia|special interest|fairs? & festivals|hobby.*|lecture.*|music|sports?|arts?|nightlife|education|outdoors?|wellness|tech|business)$/i.test(k)) k += ' event';
    return k.charAt(0).toUpperCase() + k.slice(1);
  }
  function factSummary(ev) {
    const f = ev._facts || {}, out = [];
    const venue = String(ev.venue || f.venue || '').replace(/\s+,/g, ',').replace(/\s+/g, ' ').trim();
    const city = String(ev.city || '').trim();
    const at = venue && city && venue.toLowerCase().indexOf(city.toLowerCase()) < 0 ? venue + ', ' + city : (venue || city);
    out.push(kindOf(f, ev) + (at ? (venue ? ' at ' : ' in ') + at : '') + '.');
    // Who is on — leaving out names the title or the venue already says.
    const seen = [];
    const others = (f.performers || []).map(function (p) { return String(p || '').trim(); }).filter(function (p) {
      if (!p || sameName(p, ev.name) || (venue && sameName(p, venue))) return false;
      if (seen.indexOf(p.toLowerCase()) >= 0) return false; seen.push(p.toLowerCase()); return true;
    });
    if (others.length) {
      const shown = others.slice(0, 4), more = others.length - shown.length;
      const list = shown.length === 1 ? shown[0] : (more ? shown.join(', ') : shown.slice(0, -1).join(', ') + ' and ' + shown[shown.length - 1]);
      out.push('With ' + list + (more ? ' and ' + more + ' more' : '') + '.');
    }
    const TZ = window.EventuallyTZ, zone = ev.timezone || null;
    const day = function (d, o) { try { return (TZ && zone) ? TZ.format(d, zone, o) : d.toLocaleDateString(undefined, o); } catch (e) { return ''; } };
    // Only a real multi-day run: a show ending after midnight is not 'running until' tomorrow.
    if (ev.endsAt && ev.endsAt - ev.date >= 20 * 3600000) out.push('Runs until ' + day(ev.endsAt, { weekday: 'short', month: 'short', day: 'numeric' }) + '.');
    if (ev.occurrences > 1) out.push('One of ' + ev.occurrences + ' dates.');
    if (ev.timeTbc) out.push('Start time not announced yet.');
    // Where to book is already on the strip right above; only "free" is news here.
    if ((ev.sources || []).some(function (s) { return s.price === 0; })) out.push('Free entry.');
    return out.join(' ');
  }
  /* Genre and performers for the cards just opened, then their summaries are rebuilt.
     Only cards whose summary is built (no description of their own) ask. */
  function enrichCards(feed) {
    const cards = [].slice.call(feed.querySelectorAll('.cc[data-auto]'));
    const want = cards.map(function (c) { return c.dataset.id; }).filter(function (id) { const ev = D.getById(id); return ev && !ev._facts; });
    const paint = function () {
      cards.forEach(function (c) {
        const ev = D.getById(c.dataset.id), t = c.querySelector('.cc-captxt');
        if (ev && t && ev._facts) t.textContent = factSummary(ev);
      });
    };
    const API = window.EventuallyAPI;
    if (!want.length || !API || !API.fetchFacts) { paint(); return Promise.resolve(); }
    return API.fetchFacts(want).then(function (m) {
      want.forEach(function (id) { const ev = D.getById(id); if (ev) ev._facts = m[id] || {}; });
      paint();
    });
  }
  function cardShareUrl(ev, forShare) {
    const base = (window.EVENTUALLY_CONFIG && window.EVENTUALLY_CONFIG.shareBase) || '';
    if (forShare && base) return base.replace(/\/+$/, '') + '/' + encodeURIComponent(ev.id);
    const p = new URLSearchParams();
    p.set('city', ev.city || 'Event'); p.set('lat', (+ev.lat).toFixed(4)); p.set('lon', (+ev.lon).toFixed(4)); p.set('event', ev.id);
    return location.origin + '/?' + p.toString();
  }
  /* ADD TO CALENDAR (owner, 2026-12-21). Android → Google Calendar's own "new event" page
     (its app cannot open a calendar file); everyone else → a standard .ics file, which
     iPhone, Mac and Outlook open as "Add event". Times are UTC instants, so the venue's
     zone is kept; an event with no published time becomes an all-day entry on its date. */
  function addToCalendar(ev) {
    if (!ev) return;
    track('calendar_add', ev.city || null);
    const start = ev.date, end = ev.endsAt ? new Date(ev.endsAt) : new Date(start.getTime() + 2 * 3600000);
    const where = [ev.venue, ev.address, ev.city].filter(Boolean).join(', ');
    const link = cardShareUrl(ev);
    const text = (ev.description ? String(ev.description).slice(0, 600) + '\n\n' : '') + link;
    const utc = function (d) { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); };
    const day = function (d) {
      try { return new Intl.DateTimeFormat('en-CA', { timeZone: ev.timezone || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d).replace(/-/g, ''); }
      catch (e) { return d.toISOString().slice(0, 10).replace(/-/g, ''); }
    };
    const nextDay = function (ymd) {
      const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8) + 1));
      return d.toISOString().slice(0, 10).replace(/-/g, '');
    };
    const allDay = !!ev.timeTbc;
    const dates = allDay ? [day(start), nextDay(day(start))] : [utc(start), utc(end > start ? end : new Date(start.getTime() + 2 * 3600000))];
    if (/Android/i.test(navigator.userAgent)) {
      const p = new URLSearchParams();
      p.set('action', 'TEMPLATE'); p.set('text', ev.name); p.set('dates', dates[0] + '/' + dates[1]);
      if (where) p.set('location', where);
      p.set('details', text);
      window.open('https://calendar.google.com/calendar/render?' + p.toString(), '_blank', 'noopener');
      return;
    }
    const icsEsc = function (v) { return String(v || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); };
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Eventually//Events//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      'BEGIN:VEVENT', 'UID:' + icsEsc(ev.id) + '@eventually-app.com', 'DTSTAMP:' + utc(new Date()),
      allDay ? 'DTSTART;VALUE=DATE:' + dates[0] : 'DTSTART:' + dates[0],
      allDay ? 'DTEND;VALUE=DATE:' + dates[1] : 'DTEND:' + dates[1],
      'SUMMARY:' + icsEsc(ev.name)];
    if (where) lines.push('LOCATION:' + icsEsc(where));
    lines.push('DESCRIPTION:' + icsEsc(text), 'URL:' + link, 'END:VEVENT', 'END:VCALENDAR');
    const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = (String(ev.name || 'event').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'event') + '.ics';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    window.EventuallyToast('Calendar file ready — open it to add the event.');
  }
  function cardShare(btn, ev) {
    if (!ev) return;
    const url = btn.dataset.url || cardShareUrl(ev, true);
    const text = shareMessage(ev);
    track('event_share', ev.city || null);
    if (navigator.share) {
      navigator.share({ title: ev.name, text: text, url: url }).catch(function () {});   // dismissing the sheet is fine
      return;
    }
    // No share sheet (most desktops): copy the message AND the link, ready to paste anywhere.
    const both = text + '\n' + url;
    const done = function () { window.EventuallyToast('Copied — paste it into WhatsApp, Messages or anywhere.'); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(both).then(done, function () { window.prompt('Copy this:', both); });
    else window.prompt('Copy this:', both);
  }
  // Opened from a search for ONE event: show it first, with the rest of its city behind it.
  function cardsOpenEvent(id, opts) {
    const ev = D.getById(id); if (!ev) return;
    const full = !!(opts && opts.full);
    const near = clusterForSearch({ city: ev.city, lat: ev.lat, lon: ev.lon });
    if (near && near.cluster && near.km <= NEAR_OPEN_KM) { openPlace(near.cluster.id, id, full ? { full: true } : undefined); return; }
    setActiveBriefingLocation({ city: ev.city || null, lat: ev.lat, lon: ev.lon });
    CARDS.open({ key: 'ev:' + id, events: [ev], focusId: id, full: full, shared: full });
    cardsTurnTo(ev.lat, ev.lon);
  }
  /* The globe stays centred; it TURNS so the city lands above the half-way card, and
     stops spinning while the card is up so the city stays there (owner, 2026-12-21). */
  function cardsTurnTo(lat, lon) {
    if (lat == null || lon == null || !isFinite(lat) || !isFinite(lon)) return;
    globe.holdSpin = true;
    if (globe.flyToAt) globe.flyToAt(+lat, +lon, CARDS.cityY()); else globe.flyTo(+lat, +lon);
  }
  // The circled house: sinks the card; with no card up, it is the old "back to my area".
  /* One tap does both (owner, 2026-12-21): the card sinks AND, when you are looking at
     somewhere other than your home city, the globe spins back to it as it always has. */
  function cardsHome() {
    if (CARDS.isOpen()) CARDS.close();
    if (isExploringNow()) backToMyArea();
  }
  function initCards() {
    if (!CARDS) return;
    CARDS.init({
      view: cardView,
      actionsHTML: cardActionsHTML,
      shareHTML: cardShareHTML,
      get: function (id) { return D.getById(id); },
      ensureImages: ensureImages,
      onAction: function (btn, id) {
        if (btn.dataset.act === 'cardshare') { cardShare(btn, D.getById(id)); return; }
        eventAction(btn, D.getById(id));
      },
      openDetails: function (id) { openEvent(id); },
      onTicket: function (id) { const ev = D.getById(id); if (ev) { ev.clicks++; updateStats(); } },
      onNear: function (id) { openPlace(id); },
      onClosed: function () { activeClusterId = null; globe.holdSpin = false; },
      // The details slide was opened: its forecast and (native events) the hosts' EventCast.
      // First swipe past the picture: the forecast, and the registration box if it takes sign-ups.
      onDetails: function (card, id) {
        if (!D.getById(id) || !card) return;
        paintEventWeather(card);                  // the map's label card, or Details when there's no map
        mountRegistration(card.querySelector('.reg-box'));
      },
      // The Listen page appears only if this finds an approved clip (native events only).
      onListen: function (slide, id) {
        const ev = D.getById(id); if (!ev || !slide) return;
        mountEventcast(ev, slide, function () { return slide.isConnected && CARDS.isOpen(); });
      },
      // Organiser's live updates; resolves true when the feed is open (shows the chip).
      onLive: function (box, id) {
        return window.EventuallyUpdates ? window.EventuallyUpdates.mount(box, id) : Promise.resolve(false);
      },
      onCalendar: function (id) { addToCalendar(D.getById(id)); },
      enrich: enrichCards,
      // Old cards are about to go: close their live-update sockets.
      beforeClear: function (feed) {
        if (!window.EventuallyUpdates) return;
        feed.querySelectorAll('.cc-updbox').forEach(function (b) { window.EventuallyUpdates.unmount(b); });
      },
      // 'more' on a caption: a native event's text may have been cut for the globe payload.
      fullText: function (id, done) {
        const ev = D.getById(id), API = window.EventuallyAPI;
        if (!ev || !ev.is_native || !ev.descTruncated || !API || !API.fetchDescription) return;
        API.fetchDescription(id).then(function (full) {
          if (!full) return; ev.description = full; ev.descTruncated = false; done(full);
        }, function () {});
      },
      topInset: function () { const t = document.querySelector('.topbar'); return t ? t.getBoundingClientRect().bottom : 70; },
      // Share appears only on native events once their page is known to exist (as in the panel).
      afterRender: function (feed) {
        const Sh = window.EventuallyShare; if (!Sh || !Sh.pathFor) return;
        feed.querySelectorAll('.cc .ev-share').forEach(function (btn) {
          const id = btn.closest('.cc').dataset.id;
          Sh.pathFor(id).then(function (p) {
            if (!p || !btn.isConnected) return;
            btn.dataset.url = location.origin + p;
          }, function () {});
        });
      }
    });
  }

  /* ---------- search ---------- */
  const searchInput = document.getElementById('search');
  const searchResults = document.getElementById('search-results');
  // How close a cluster must be to a SEARCHED place before we open it as "that place".
  // Beyond this we show an honest empty state instead. (Abuja used to open Agrigento,
  // Sicily — 3,200 km away — because the old lookup had no distance limit and compared
  // squared DEGREES, which isn't even a real distance.)
  const NEAR_OPEN_KM = 200;
  // Nearest loaded cluster to a point, with its REAL great-circle distance in km.
  function nearestCluster(lat, lon) {
    let best = null, bd = Infinity;
    D.getClusters().forEach(function (c) {
      const km = haversineKm(lat, lon, c.lat, c.lon);
      if (km < bd) { bd = km; best = c; }
    });
    return best ? { cluster: best, km: bd } : null;
  }
  /* THE CLUSTER FOR A SEARCHED PLACE — by NAME first, then by distance.
   *
   * Searching "Edmonton" opened "San Bernardino". A Ticketmaster row carries
   * city "San Bernardino" with coordinates at 53.54, −113.51 — Edmonton,
   * Alberta, 2,181 km from the real one — so it forms a one-event cluster
   * sitting on top of Edmonton, 1.37 km from the centre against Edmonton's own
   * 1.43 km. Nearest-by-distance duly picked the stray.
   *
   * The bad row is provider data and the ingest's country box cannot catch it:
   * Edmonton really is inside the coarse United States box. But distance was
   * never the right test when we KNOW the name being searched for — "Edmonton"
   * should open the cluster called Edmonton, whatever else happens to be
   * nearby. Distance only decides between clusters of the same name, and
   * remains the whole answer for a map tap or a geocoder hit with no name.
   *
   * Ties on name go to the BIGGEST cluster, so a single stray never outranks a
   * real city. */
  function clusterForSearch(o) {
    const near = nearestCluster(o.lat, o.lon);
    const want = String(o.city || '').trim().toLowerCase();
    if (!want) return near;
    let best = null, bd = Infinity;
    D.getClusters().forEach(function (c) {
      if (String(c.city || '').trim().toLowerCase() !== want) return;
      const km = haversineKm(o.lat, o.lon, c.lat, c.lon);
      if (km > NEAR_OPEN_KM) return;                       // a same-name city elsewhere
      if (!best || c.eventIds.length > best.eventIds.length ||
          (c.eventIds.length === best.eventIds.length && km < bd)) { best = c; bd = km; }
    });
    return best ? { cluster: best, km: bd } : near;
  }
  // Fly to a chosen result. When live, first load that area's events (so cities/
  // events that weren't on the loaded globe appear), then open it.
  /* Deep links from the generated city pages.
   *
   * Those pages have always ended with "Explore Regina on the globe →" pointing at
   * /?city=Regina — and the app read only `notrack`, so the link silently landed
   * people on the default view. The one conversion path off 88 SEO pages went
   * nowhere. The pages now also send lat/lon, which the generator already knows,
   * so there is no geocoding round trip and no guessing which "London" is meant.
   *
   * ?publish=1 opens the publish flow directly, for the organiser call to action.
   * It reuses requireLogin, so signing in first is handled the same way as the
   * in-app button. Runs once, after the first real data has landed. */
  let _deepLinkDone = false;
  function openDeepLink() {
    if (_deepLinkDone) return;
    _deepLinkDone = true;
    let q;
    try { q = new URLSearchParams(location.search); } catch (e) { return; }

    // ?publish=1 is the link the city pages and older emails carry. It now forwards to
    // the organiser's page — and no longer demands a sign-in first: anyone can read what
    // the deal is and fill the form in, and the account is asked for at the publish button.
    if (q.get('publish') === '1') {
      track('publish_open');
      goPublish();
      return;
    }

    // The city pages have no bottom bar, so their footer links here for Help.
    if (q.get('help') === '1') { openHelp(); return; }

    // A direct link to the Advertise form (for example from a marketing email).
    if (q.get('advertise') === '1') { track('advertise_open'); openContact(); return; }

    const city = (q.get('city') || '').trim();
    if (!city) return;
    const lat = parseFloat(q.get('lat')), lon = parseFloat(q.get('lon'));
    track('city_search', city);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      // &event= (a shared card) opens that event itself once its area has loaded.
      goToSearchResult({ lat: lat, lon: lon, city: city, explore: true, eventId: (q.get('event') || '').trim() || undefined, shared: !!q.get('event') });
      return;
    }
    // No coordinates (a hand-typed or older link) — fall back to the geocoder.
    if (window.EventuallyGeo) {
      window.EventuallyGeo.forward(city).then(function (r) {
        if (r) goToSearchResult({ lat: r.lat, lon: r.lon, city: r.city || city, explore: true });
      }).catch(function () {});
    }
  }

  function goToSearchResult(o) {
    searchResults.classList.remove('show'); searchInput.value = '';
    // The AI host now follows the place you navigated to.
    if (o.lat != null && o.lon != null) setActiveBriefingLocation({ city: o.city || null, lat: +o.lat, lon: +o.lon });
    /* OFFER TO MAKE IT YOURS — once, and only when there is no home area at all.
       Searching a city is the clearest statement of interest anyone gives us, and until
       now it set nothing: the chip still read "Set location", the calendar still asked,
       and "For You" had no point to measure from.
       🔑 AN OFFER, NOT AN ASSIGNMENT. Searching Tokyo out of curiosity must not make
       Tokyo your home and start sending you Tokyo reminders — so this asks, and the
       prompt FOLLOWS the navigation instead of interrupting it, the same shape as the
       save → sign-in prompt. Dismissing it costs nothing; it is gone next time either
       way, because a prompt that returns every search is nagging. */
    if (!homeLoc() && o.city && o.lat != null && !_askedHomeArea) {
      _askedHomeArea = true;
      track('home_area_prompt', o.city);
      window.EventuallyToast('Showing ' + o.city + '.', 7000, {
        label: 'Make this my area',
        onTap: function () {
          setLocation({ city: o.city, lat: +o.lat, lon: +o.lon, source: 'manual' });
          window.EventuallyToast(o.city + ' is now your area.');
        }
      });
    }
    function finish() {
      globe.flyTo(o.lat, o.lon);
      globe.setHighlight(o.lat, o.lon, { color: '#ff3b30', id: o.eventId });
      setTimeout(function () {
        if (o.eventId && D.getById(o.eventId)) { if (CARDS) cardsOpenEvent(o.eventId, { full: !!o.shared }); else openEvent(o.eventId); return; }
        /* A shared event that isn't among those loaded (a big city's 400th listing, or
           one beyond the globe's look-ahead): fetch it on its own and open it. If it has
           been taken down, say so rather than silently showing the city instead. */
        if (o.eventId && !o._fetched && window.EventuallyAPI && window.EventuallyAPI.fetchEventById) {
          o._fetched = true;
          window.EventuallyAPI.fetchEventById(o.eventId).then(function (ev) {
            if (ev) { D.mergeEvents([ev]); globe.setClusters(D.getClusters()); refreshMarkers(); }
            else window.EventuallyToast('That event isn’t listed any more — here’s what else is on in ' + (o.city || 'this area') + '.', 6000);
            finish();
          });
          return;
        }
        // By name when we have one — see clusterForSearch().
        const near = clusterForSearch(o);
        // Only treat a cluster as "the place you searched" when it's genuinely close.
        // Otherwise be honest: name the searched city and say there's nothing on today,
        // offering the nearest events as a clearly-labelled, opt-in choice.
        if (near && near.km <= NEAR_OPEN_KM) openPlace(near.cluster.id);
        else openEmptyPlace(o, near);
      }, 650);
    }
    if (window.EventuallyAPI && window.EventuallyAPI.config.remote && window.EventuallyAPI.fetchEvents) {
      window.EventuallyAPI.fetchEvents({ minLat: o.lat - 0.4, maxLat: o.lat + 0.4, minLon: o.lon - 0.6, maxLon: o.lon + 0.6 })
        .then(function (evs) {
          if (evs && evs.length) { D.mergeEvents(evs); markMine(); globe.setClusters(D.getClusters()); refreshMarkers(); updateStats(); }
          else if (o.explore && o.city) window.EventuallyToast('No events in ' + o.city + ' yet — showing the map. Check back soon.');
          finish();
        }).catch(finish);
    } else { finish(); }
  }
  /* THE STATE OR PROVINCE, read out of the address a listing already carries.
   *
   *   "315 SE 3rd Ave, Portland, OR, 97214"        -> OR
   *   "239 Park Avenue, Portland, ME, 04102"       -> ME
   *   "295 Ainslie Street S, Cambridge, ON, N1R…"  -> ON
   *   "Wheeler Street, Cambridge, CB2 3QB"         -> ''   (a postcode, not a region)
   *
   * The token immediately AFTER the city, accepted only when it is two or three
   * letters — which is what keeps a UK postcode out. Returns '' when there is
   * nothing trustworthy, and '' simply groups as before rather than guessing.
   */
  function regionOf(address, city) {
    if (!address || !city) return '';
    const parts = String(address).split(',').map(function (s) { return s.trim(); });
    const ck = String(city).toLowerCase().trim();
    for (let i = 0; i < parts.length - 1; i++) {
      if (parts[i].toLowerCase() === ck) {
        const next = parts[i + 1];
        return /^[A-Za-z]{2,3}$/.test(next) ? next.toUpperCase() : '';
      }
    }
    return '';
  }

  /* Is the visitor filtering by type right now? The dropdown has to know, because its
     two halves get the truth from different places: the event rows are ours to filter,
     the city counts come from the server, which has never heard of the chips. */
  function typesFiltered() {
    const cats = D.categoryNames();
    return !cats.every(function (c) { return activeTypes[c]; });
  }

  function renderSearchResults(cities, events) {
    const filtered = typesFiltered();
    let html = cities.map(function (c) {
      // `explore` cities come from the geocoder (any place on Earth, even with no
      // events yet) — jump there on the globe instead of showing an event count.
      /* AND SAY SO WHEN IT IS THE UNFILTERED TOTAL. `search_cities` counts every
         approved event in the place; it cannot count only the types that are switched
         on, because the chips live in this browser. So with a filter active, "Hasselt,
         Belgium — 32 events" was the honest answer to a question nobody asked, sitting
         one tap away from a panel that correctly says 1. Naming the discrepancy is
         cheaper and truer than hiding the number — and than a round trip to the
         server for a count that changes on every chip tap. */
      const sub = c.explore ? 'Explore on the map'
        : (c.n + ' event' + (c.n === 1 ? '' : 's') + (filtered ? ' · all types' : ''));
      /* WHICH London? There are two in the inventory (United Kingdom and Canada),
         and the same goes for Cambridge, Birmingham, Richmond and Newcastle. The
         name alone was ambiguous AND the two were grouped together, so tapping it
         flew you to whichever one happened to come first. Naming the country is
         the whole fix on this side; the grouping fix is below. */
      const label = esc(c.city)
        + (c.region ? ', ' + esc(c.region) : '')
        + (c.country ? ', ' + esc(c.country) : '');
      return '<button class="sr-city' + (c.explore ? ' sr-explore' : '') + '" data-lat="' + c.lat + '" data-lon="' + c.lon +
        '" data-city="' + esc(c.city) + '"' + (c.explore ? ' data-explore="1"' : '') + '><span class="dot city">📍</span>' +
        label + '<small>' + sub + '</small></button>';
    }).join('');
    html += events.map(function (e) {
      return '<button data-ev="' + esc(e.id) + '" data-lat="' + e.lat + '" data-lon="' + e.lon + '" data-city="' + esc(e.city || '') + '"><span class="dot" style="background:' +
        (e.color || '#CB5A3C') + '"></span>' + esc(e.name) + '<small>' + esc(e.city || '') + '</small></button>';
    }).join('');
    searchResults.innerHTML = html || '<div class="no-hits">No events found.</div>';
    searchResults.classList.add('show');
    searchResults.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        P.addSearch(searchInput.value);
        if (b.dataset.city) track('city_search', b.dataset.city);
        goToSearchResult({ lat: +b.dataset.lat, lon: +b.dataset.lon, eventId: b.dataset.ev, city: b.dataset.city, explore: b.dataset.explore === '1' });
      });
    });
  }
  function localSearch(q) {   // demo / offline: search the loaded set
    const byCity = {};
    D.getClusters().forEach(function (c) {
      if (!c._visible || !c.city || c.city.toLowerCase().indexOf(q) < 0) return;
      const k = c.city.toLowerCase();
      if (!byCity[k] || c._visible > byCity[k].n) byCity[k] = { city: c.city, lat: c.lat, lon: c.lon, n: c._visible };
    });
    const cities = Object.keys(byCity).map(function (k) { return byCity[k]; }).sort(function (a, b) { return b.n - a.n; }).slice(0, 3);
    const events = D.getEvents().filter(function (e) {
      if (RT._hidEv[e.id] || RT._hidCity[(e.city || '').toLowerCase()]) return false;
      if (activeTypes[e.category] === false) return false;    // the chips apply here too
      return (e.name + ' ' + (e.city || '') + ' ' + e.category).toLowerCase().indexOf(q) > -1;
    }).sort(function (a, b) { return D.popularity(b) - D.popularity(a); }).slice(0, 5)
      .map(function (e) { return { id: e.id, name: e.name, city: e.city, lat: e.lat, lon: e.lon, color: e.categoryColor }; });
    renderSearchResults(cities, events);
  }
  let _searchTimer = null;
  searchInput.addEventListener('input', function () {
    const q = searchInput.value.trim();
    if (!q) {
      searchResults.classList.remove('show');
      clearTimeout(_searchTimer);                    // drop any pending search
      if (isExploringNow()) backToMyArea();          // clearing the box snaps back to your area
      return;
    }
    clearTimeout(_searchTimer);
    if (window.EventuallyAPI && window.EventuallyAPI.config.remote && window.EventuallyAPI.search) {
      // Backend search: finds ANY approved event in the database (not just loaded).
      _searchTimer = setTimeout(function () {
        const _cityRows = window.EventuallyAPI.searchCities
          ? window.EventuallyAPI.searchCities(q) : Promise.resolve([]);
        Promise.all([window.EventuallyAPI.search(q), _cityRows]).then(function (both) {
          let rows = both[0];
          /* THE CITY ROWS COME FROM THE SERVER NOW, WITH A TRUE COUNT (SQL 153).
             Grouping the event rows gave a count of whatever fell inside
             `search_events`' `limit 80` — "Chicago, IL — 49 events" when the real
             figure was 298. The server counts over the whole match set, collapses
             repeat dates with the same key the globe uses (so it agrees with the
             card), and derives the region itself, which is what keeps Portland OR
             apart from Portland ME.
             Admin-hidden cities are still filtered here: the server does not know
             about them. An empty result falls through to the old grouping below, so
             the dropdown still works if 153 is not deployed. */
          const served = (both[1] || []).filter(function (c) {
            return !RT._hidCity[String(c.city || '').toLowerCase()];
          }).map(function (c) {
            return { city: c.city, country: c.country || '', region: c.region || '',
                     n: c.n, lat: c.lat, lon: c.lon };
          });
          rows = (rows || []).filter(function (e) { return !RT._hidEv[e.event_id] && !RT._hidCity[(e.city || '').toLowerCase()]; });
          const byCity = {};
          /* ONE ROW PER REAL PLACE — city, REGION and country.
             Keyed on the name alone, London UK and London Ontario were one row with
             a combined count and one pair of coordinates, so the count was wrong and
             the tap went to the wrong continent (140 added `country`). Country is not
             enough on its own: Portland OR and Portland ME are both "United States"
             and 4,081 km apart, and there are three Springfields. `regionOf` reads the
             state from the address (142). An older response without `address` simply
             yields no region and groups as it did before. */
          rows.forEach(function (e) {
            if (!(e.city || '').trim()) return;
            const region = regionOf(e.address, e.city);
            const k = (e.city || '').toLowerCase() + '|' + (e.country || '').toLowerCase() + '|' + region.toLowerCase();
            if (!byCity[k]) byCity[k] = { city: e.city, country: e.country || '', region: region, lats: [], lons: [], n: 0 };
            byCity[k].n++;
            byCity[k].lats.push(e.lat); byCity[k].lons.push(e.lon);
          });
          const mid = function (a) {
            const s = a.slice().sort(function (x, y) { return x - y; });
            return s[Math.floor(s.length / 2)];
          };
          /* FOLD THE REGIONLESS ROWS BACK IN.
             `regionOf` only finds a region when the address writes it as its own
             comma-separated token, and the provider is not consistent about that:

               "1700 Elphinstone Street, Regina, SK, S4P 2Z6"  -> SK
               "2810 Dewdney Avenue, Regina SK"                -> ''   (no comma)

             Keying on the region alone therefore split ONE REAL PLACE INTO TWO ROWS —
             "Regina, SK, Canada" (24) above "Regina, Canada" (29), and the same for
             Toronto and Portland. The region still has to stay in the key, because it
             is what keeps Portland OR apart from Portland ME.

             So merge afterwards, on the evidence that decides it anyway: WHERE THE
             EVENTS ACTUALLY ARE. A regionless group joins the nearest group for the
             same city and country when their median points are within 100 km. Portland's
             five regionless events sit on top of Portland OR and 4,081 km from Portland
             ME, so they land correctly; London UK has no regioned sibling (UK addresses
             carry postcodes) and is left exactly as it was. */
          Object.keys(byCity).forEach(function (k) {
            const c = byCity[k];
            if (c.region) return;                        // only regionless groups move
            const prefix = c.city.toLowerCase() + '|' + c.country.toLowerCase() + '|';
            let best = null, bestKm = Infinity;
            Object.keys(byCity).forEach(function (k2) {
              const o = byCity[k2];
              if (k2 === k || !o.region || k2.indexOf(prefix) !== 0) return;
              const d = haversineKm(mid(c.lats), mid(c.lons), mid(o.lats), mid(o.lons));
              if (d < bestKm) { bestKm = d; best = o; }
            });
            if (!best || bestKm > 100) return;           // too far apart to be one place
            best.n += c.n;
            best.lats = best.lats.concat(c.lats);
            best.lons = best.lons.concat(c.lons);
            delete byCity[k];
          });
          /* The MEDIAN point of the group, not the first event's. One mis-geocoded
             listing — and there are 867 of those — would otherwise drag the whole
             city's pin, which is exactly how "Signing/Spelling Bee" ended up 236 km
             from Abuja (141). */
          Object.keys(byCity).forEach(function (k) {
            const c = byCity[k];
            c.lat = mid(c.lats); c.lon = mid(c.lons);
            delete c.lats; delete c.lons;
          });
          const cities = (served.length ? served
            : Object.keys(byCity).map(function (k) { return byCity[k]; }).sort(function (a, b) { return b.n - a.n; })
          ).slice(0, 4);
          /* The type chips apply to these rows too. Filter BEFORE the slice, or a
             match set that starts with six Music events would leave nothing to show
             the visitor who asked for Family. */
          /* 🔴 COLLAPSE REPEAT SITTINGS, BEFORE THE SLICE TO SIX.
             A standing attraction is one row per DATE in the database, so searching
             "London" returned London Eye three times and London Dungeon twice — five of
             six rows spent on two places. The globe payload already solves this
             (`dedupe_key` → `occurrences`, which is why the city panel says "+83 more
             dates"), but `search_events` returns raw rows and bypassed all of it.
             Same key as the server uses, minus the venue, which search does not return.
             ⚠️ BEFORE the slice: collapsing afterwards would still waste the six.
             ℹ️ No "+N more" here on purpose — this result set is a sample of the
             matches, so any count would describe the sample rather than the event, and
             an invented number is exactly what the city panel got right. */
          const seenEv = {};
          const events = rows.filter(function (e) { return activeTypes[e.category] !== false; })
            .filter(function (e) {
              const k = String(e.title || '').trim().toLowerCase() + '|' + String(e.city || '').trim().toLowerCase();
              if (seenEv[k]) return false;
              seenEv[k] = 1; return true;
            })
            .slice(0, 6)
            .map(function (e) { return { id: e.event_id, name: e.title, city: e.city, lat: e.lat, lon: e.lon, color: D.CATEGORIES[e.category] || '#CB5A3C' }; });
          renderSearchResults(cities, events);
          // Geocoder fallback: when the DB has few/no matches for this query, let the
          // user jump to ANY city on Earth (even with no events yet). Only fires on
          // sparse results to keep Nominatim usage light; guarded against stale input.
          if (cities.length < 3 && window.EventuallyGeo && q.length >= 3) {
            window.EventuallyGeo.search(q, 1).then(function (list) {
              if (searchInput.value.trim() !== q) return;                 // user kept typing
              const g = (list || [])[0]; if (!g || !g.city) return;
              const key = g.city.toLowerCase();
              if (RT._hidCity[key] || cities.some(function (c) { return (c.city || '').toLowerCase() === key; })) return;
              cities.push({ city: g.city, lat: g.lat, lon: g.lon, n: 0, explore: true });
              renderSearchResults(cities, events);
            }).catch(function () { /* geocoder unavailable — keep DB results */ });
          }
        });
      }, 250);
    } else {
      localSearch(q.toLowerCase());
    }
  });
  document.addEventListener('click', function (e) {
    if (!e.target.closest('.search-wrap')) searchResults.classList.remove('show');
  });

  /* ---------- header stats ---------- */
  /* 🔴 "TOTAL" USED TO MEAN "HOW MANY WE HAPPENED TO LOAD", and it read as a claim
     about the catalogue. The payload is capped at 3,000, so it said "3,000 total"
     while search reported 847 in London alone — understating the real inventory by a
     factor of twenty. Worse, it never added up: `live + upcoming` fell 43 short of it,
     because the loaded set also holds events that have ENDED, which the globe filters
     out of the markers. Three numbers that looked like a partition and were not.
     ✅ Now: the two states that are actually PLOTTED, plus the real worldwide figure
     when the snapshot carries one (see writeGlobeSnapshot).
     ⚠️ NO FIGURE RATHER THAN A WRONG ONE — if the total is unknown (old snapshot, or
     the live-RPC path) the stat is hidden entirely. */
  function updateStats() {
    const all = D.getEvents();
    const live = all.filter(function (e) { return D.typeForDate(e, selectedDate) === 'live'; }).length;
    const up = all.filter(function (e) { return D.typeForDate(e, selectedDate) === 'upcoming'; }).length;
    document.getElementById('stat-live').textContent = live.toLocaleString();
    document.getElementById('stat-up').textContent = up.toLocaleString();
    const world = (window.EventuallyAPI && window.EventuallyAPI.worldTotal) ? window.EventuallyAPI.worldTotal() : null;
    const totalEl = document.getElementById('stat-total');
    const wrap = totalEl.parentElement;
    /* ⚠️ IT IS A PLANNER ESTIMATE, so it is shown as one: floored to the nearest 5,000
       with a "+". Exact counts over this table time out (pg 57014), and printing an
       estimate to the unit — "53,069 worldwide" — would claim a precision we do not
       have. Flooring also keeps the "+" true if the estimate runs a little high. */
    if (world && world >= 5000) {
      totalEl.textContent = (Math.floor(world / 5000) * 5000).toLocaleString() + '+';
      wrap.hidden = false;
    } else { wrap.hidden = true; }
  }
  updateStats();

  /* ---------- location (browser geolocation + manual fallback) ---------- */
  const locChip = document.getElementById('nav-location');
  const locName = locChip.querySelector('.loc-name');
  const locMenu = document.getElementById('loc-menu');

  function uniqueCities() {
    const seen = {}, out = [];
    D.getEvents().forEach(function (e) { if (!seen[e.city]) { seen[e.city] = 1; out.push({ city: e.city, lat: e.lat, lon: e.lon }); } });
    return out.sort(function (a, b) { return a.city < b.city ? -1 : 1; });
  }
  // Nearest event-city to a point, used to LABEL the user's location when the geocoder
  // is unavailable. Distance-capped (and real km, not squared degrees): without a cap a
  // user in a region with no inventory would be labelled with a city thousands of km
  // away. null → the caller falls back to the neutral "Your area".
  function nearestCity(lat, lon) {
    let best = null, bd = Infinity;
    uniqueCities().forEach(function (c) {
      const km = haversineKm(lat, lon, c.lat, c.lon);
      if (km < bd) { bd = km; best = c; }
    });
    return (best && bd <= NEAR_OPEN_KM) ? best : null;
  }
  function renderLocChip() {
    const loc = P.get().location;
    locName.textContent = loc ? loc.city : 'Set location';
    locChip.classList.toggle('set', !!loc);
  }
  function setLocation(loc) {
    P.setLocation(loc); renderLocChip(); refreshProfile(); syncProfile();
    userLoc = { lat: loc.lat, lon: loc.lon };
    setActiveBriefingLocation(loc);                                       // host briefs your home location
    if (globe.setUserLocation) globe.setUserLocation(loc.lat, loc.lon);   // "you are here" marker
    globe.flyTo(loc.lat, loc.lon);
    refreshMarkers();
    let near = 0;
    D.getClusters().forEach(function (c) { if (c._near) near += (c._visible || 0); });
    window.EventuallyToast(near
      ? 'You\'re in ' + loc.city + ' — ' + near + ' event' + (near === 1 ? '' : 's') + ' within ' + NEAR_KM + ' km.'
      : 'Location set to ' + loc.city + ' — no events within ' + NEAR_KM + ' km yet.');
  }
  // GPS → the REAL city name (reverse-geocoded), falling back to the nearest
  // loaded-event city, then "Your area", if the geocoder is unavailable.
  function setFromGPS(loc) {
    const done = function (city) { setLocation({ city: city, lat: loc.lat, lon: loc.lon, source: 'gps' }); };
    if (window.EventuallyGeo && window.EventuallyGeo.reverse) {
      window.EventuallyGeo.reverse(loc.lat, loc.lon)
        .then(function (r) { done((r && r.city) || (nearestCity(loc.lat, loc.lon) || {}).city || 'Your area'); })
        .catch(function () { done((nearestCity(loc.lat, loc.lon) || {}).city || 'Your area'); });
    } else { done((nearestCity(loc.lat, loc.lon) || {}).city || 'Your area'); }
  }
  locChip.addEventListener('click', function (e) {
    e.stopPropagation();
    // Primary: current location. Fallback: type your city (any city, geocoded) —
    // covers GPS denial / desktop, and lets any place be "home" (not just loaded ones).
    locMenu.innerHTML =
      '<button class="loc-detect" data-detect="1">⌖ Use my current location</button>' +
      '<div class="loc-search"><input class="loc-input" type="text" placeholder="Or search your city…" autocomplete="off">' +
      '<div class="loc-sug"></div></div>';
    const open = !locMenu.classList.contains('show');
    locMenu.classList.toggle('show', open);
    if (open) { const inp = locMenu.querySelector('.loc-input'); if (inp) setTimeout(function () { inp.focus(); }, 30); }
  });
  locMenu.addEventListener('click', function (e) {
    if (e.target.closest('[data-detect]')) {
      window.EventuallyToast('Asking your browser for location…');
      P.detectLocation(function (loc) {
        if (loc) setFromGPS(loc);
        else window.EventuallyToast('Location unavailable — search your city instead.');
      });
      const inp = locMenu.querySelector('.loc-input'); if (inp) setTimeout(function () { inp.focus(); }, 30);
      return;
    }
    const pick = e.target.closest('.loc-pick');
    if (pick) { setLocation({ city: pick.dataset.city, lat: +pick.dataset.lat, lon: +pick.dataset.lon, source: 'manual' }); locMenu.classList.remove('show'); }
  });
  // Debounced city autocomplete (Nominatim) inside the location menu.
  let _locTimer = null;
  locMenu.addEventListener('input', function (e) {
    if (!e.target.classList || !e.target.classList.contains('loc-input')) return;
    const q = e.target.value.trim();
    const sug = locMenu.querySelector('.loc-sug');
    clearTimeout(_locTimer);
    if (q.length < 3 || !window.EventuallyGeo) { if (sug) sug.innerHTML = ''; return; }
    _locTimer = setTimeout(function () {
      window.EventuallyGeo.search(q, 5).then(function (list) {
        if (!sug) return;
        sug.innerHTML = (list || []).map(function (r) {
          return '<button class="loc-pick" data-city="' + esc(r.city) + '" data-lat="' + r.lat + '" data-lon="' + r.lon + '">' + esc(r.label) + '</button>';
        }).join('');
      });
    }, 350);
  });
  document.addEventListener('click', function (e) { if (!e.target.closest('.loc-wrap')) locMenu.classList.remove('show'); });
  renderLocChip();
  // Restore the "you are here" marker + brief the saved location on startup.
  (function () {
    const loc = P.get().location;
    if (loc && loc.lat != null) { userLoc = { lat: loc.lat, lon: loc.lon }; if (globe.setUserLocation) globe.setUserLocation(loc.lat, loc.lon); }
    setActiveBriefingLocation(loc || null);   // button reflects home; briefing follows it
  })();

  /* ---------- profile / "You" panel (personalization + Plus + notifications) ---------- */
  const profileEl = document.getElementById('profile');

  function recommendations() {
    const interests = P.effectiveInterests(D.getById);
    const loc = P.get().location;
    return D.getEvents()
      .filter(function (e) { return D.typeForDate(e, selectedDate) !== 'past'; })
      .filter(function (e) { return !interests.length || interests.indexOf(e.category) > -1; })
      .map(function (e) { return { e: e, d: loc ? ((e.lat - loc.lat) * (e.lat - loc.lat) + (e.lon - loc.lon) * (e.lon - loc.lon)) : 0 }; })
      .sort(function (a, b) { return a.d - b.d; })
      .slice(0, 4).map(function (x) { return x.e; });
  }
  function renderProfile() {
    const p = P.get();
    profileEl.querySelector('.pf-greeting').textContent = 'Hello ' + (p.name || 'there');
    profileEl.querySelector('.pf-plus-state').textContent = plusStateLabel(subState);
    profileEl.querySelector('.pf-loc').textContent = p.location ? p.location.city : 'not set';
    profileEl.querySelector('.pf-saved-n').textContent = p.saved.length;
    profileEl.querySelector('.pf-interests').innerHTML = D.categoryNames().map(function (c) {
      return '<button class="chip' + (P.hasInterest(c) ? ' on' : '') + '" data-cat="' + c + '">' + c + '</button>';
    }).join('');
    // Languages flagged `soon` are shown but not selectable: the scripts translate correctly,
    // but the host voices are cloned from English speakers and carry an accent in other
    // languages. Better to promise them than to ship them sounding wrong.
    profileEl.querySelector('.pf-langs').innerHTML = I18n.LANGS.map(function (l) {
      const on = (p.language || 'en') === l.code && !l.soon;
      return '<button class="chip' + (on ? ' on' : '') + (l.soon ? ' is-soon" disabled aria-disabled="true' : '') +
        '" data-lang="' + l.code + '">' + l.label + (l.soon ? ' <em>soon</em>' : '') + '</button>';
    }).join('') +
      (I18n.LANGS.some(function (l) { return l.soon; })
        ? '<p class="pf-hint">More host languages are on the way.</p>' : '');
    profileEl.querySelector('.pf-filter').classList.toggle('on', interestFilterActive);
    profileEl.querySelector('.pf-filter .tg-state').textContent = interestFilterActive ? 'On' : 'Off';
    profileEl.querySelector('.pf-filter').style.display = (p.plus && !RT.plusComingSoon) ? '' : 'none';
    const introOn = !window.EventuallySignature || window.EventuallySignature.isEnabled();
    const introBtn = profileEl.querySelector('.pf-intro');
    introBtn.classList.toggle('on', introOn);
    introBtn.setAttribute('aria-checked', String(introOn));
    introBtn.querySelector('.tg-state').textContent = introOn ? 'On' : 'Off';
    profileEl.querySelector('.pf-logout').style.display = user ? '' : 'none';
    renderPassport();
    renderAccount();
    renderIdentities();
  }

  /* ---------- account details (name / phone / emails / address / comms) ---------- */
  let acctEditing = null;   // which field is currently in edit mode (null = none)

  function fmtAddress(a) {
    if (!a) return '';
    return [a.line1, a.line2, a.city, a.region, a.postcode, a.country].filter(Boolean).join(', ');
  }

  /* ------------------------------------------------------------------ PASSPORT
   * The account card as a travel document: Eventually is a globe you move around,
   * so the thing that says who you are should look like the thing you carry while
   * doing it. Everything on it is REAL — nothing is invented to fill a slot, which
   * is the whole risk with a design like this.
   *
   * ⚠️ WHAT IS DELIBERATELY NOT HERE, and why:
   *   • EVENTS ATTENDED — the obvious passport stat, and it syncs fine (`user_events`
   *     carries `attend`). It reads 0 for almost everyone, and a document whose
   *     headline number is 0 looks broken rather than new. SAVED is the number this
   *     app actually drives.
   *   • STAMPS, of any kind. There was one home-city stamp; the owner took it out at
   *     v310. Stamps are what Globe Hunters is meant to award, and a stamp that costs
   *     nothing spends the reward before the game that earns it exists.
   *   • CITIES EXPLORED — same reason, plus it was a statistic sitting among identity
   *     fields, which is the one thing a passport data page never has.
   *
   * 📐 THE CARD IS A BOOKLET IN TWO EQUAL HALVES: cover (cream) and data page (white),
   * forced to the same height by a 1fr 1fr grid with a stitched fold between them. If
   * you add a field, something else comes out — the halves staying equal is the design.
   */

  // Three letters, airport-style, from a city name. "Regina" → REG, "New York" → NYC,
  // "Rio de Janeiro" → RDJ: initials when there are several words, else the first three
  // letters. Not a real IATA code and not pretending to be one.
  function cityCode(city) {
    const w = String(city || '').replace(/[^A-Za-z\s'-]/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (!w.length) return '---';
    if (w.length >= 2) return w.slice(0, 3).map(function (x) { return x[0]; }).join('').toUpperCase().padEnd(3, w[0].slice(1, 2).toUpperCase() || 'X');
    return w[0].slice(0, 3).toUpperCase().padEnd(3, 'X');
  }

  /* A stable passport number from the account id. Same id, same number, forever — which
     is what makes it feel issued rather than generated. FNV-1a over the uuid, because it
     needs to be deterministic and spread out, not secure: this number identifies nothing
     and unlocks nothing. Signed out, there is no id, so there is no number. */
  function passportNo(id) {
    if (!id) return null;
    let h = 0x811c9dc5;
    for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return 'EV' + String(h % 10000000).padStart(7, '0');
  }

  function monthYear(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || isNaN(d.getTime())) return null;
    return d.toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }).toUpperCase();
  }

  /* The machine-readable strip. Real passports pad to a fixed width with `<`, which is
     why it looks like that — keep the width fixed or the two lines stop aligning and it
     reads as a mistake rather than a convention. Name only: no email, no id. */
  function mrz(line) { return (line + '<'.repeat(44)).slice(0, 44); }

  /* Drawn as SVG, and that is not decoration — it is the only way the line reaches BOTH
     edges. As HTML text, 44 monospace characters are whatever width the font makes them,
     so the strip ended short on the right and the margins were visibly unequal; no
     font-size fixes that, because the card's width is not a multiple of the glyph's.
     `textLength` + `lengthAdjust` fit the glyphs to the box instead, so both lines span
     exactly the same full width at every card size.
     ⚠️ No `preserveAspectRatio="none"` — with `height: auto` the whole thing scales
     proportionally. Forcing the aspect would stretch the glyphs vertically. */
  function mrzSvg(text) {
    return '<svg class="pp-mrz-l" viewBox="0 0 400 13" aria-hidden="true">' +
             '<text x="0" y="10" textLength="400" lengthAdjust="spacingAndGlyphs">' +
               esc(text) + '</text>' +
           '</svg>';
  }

  function splitName(full) {
    const w = String(full || '').trim().split(/\s+/).filter(Boolean);
    if (!w.length) return { given: '', family: '' };
    if (w.length === 1) return { given: '', family: w[0] };
    return { family: w[w.length - 1], given: w.slice(0, -1).join(' ') };
  }

  function renderPassport() {
    const box = profileEl.querySelector('.pf-passport');
    if (!box) return;
    const p = P.get();

    /* Catch up on any city saved before this existed, or saved on another device and
       merged back in at sign-in. noteCity ignores repeats, so this is cheap and makes
       CITIES EXPLORED right on first open rather than only going forward. */
    savedEventObjs().forEach(function (e) { P.noteCity(e.city, e.country); });
    if (p.location && p.location.city) P.noteCity(p.location.city, p.location.country);

    const nm = splitName(p.name || (user && user.name));
    const home = (p.location && p.location.city) || '';
    const homeFull = home ? home + (p.location.region ? ', ' + p.location.region : '') : null;
    const no = passportNo(user && user.id);
    const plan = p.plus ? 'Plus' : 'Free';
    const since = monthYear(user && user.since);
    const initial = ((p.name || (user && user.name) || '?').trim()[0] || '?').toUpperCase();

    // A field with nothing in it says so in the document's own voice rather than
    // showing an empty box — "—" reads as issued-but-blank, which is what it is.
    const V = function (v) { return v ? esc(v) : '<span class="pp-blank">—</span>'; };
    const field = function (k, v, cls) {
      return '<div class="pp-f' + (cls ? ' ' + cls : '') + '"><span class="pp-k">' + k + '</span>' +
             '<span class="pp-v">' + v + '</span></div>';
    };

    box.innerHTML =
      '<div class="pp" role="group" aria-label="Your Eventually passport">' +
        '<div class="pp-top">' +
          (no ? '<span class="pp-spine" aria-hidden="true">' + esc(no) + '</span>' : '') +
          /* TWO CLUSTERS, not four loose lines. `space-between` across four children
             spread them evenly down the cover and made the emptiness worse, not better
             — the crest needs to hold the top and the motto the bottom, with the gap
             between them doing the work. */
          '<div class="pp-cluster">' +
            '<div class="pp-crest">' +
              '<span class="pp-dots" aria-hidden="true"><i></i><i></i><i></i></span>' +
              '<span class="pp-word">eventually</span>' +
            '</div>' +
            '<div class="pp-kind">Event Passport</div>' +
          '</div>' +
          '<div class="pp-cluster">' +
            '<p class="pp-motto">Good for every city on the globe.</p>' +
            '<div class="pp-issued">Issued · ' + (homeFull ? esc(homeFull.toUpperCase()) : 'NO HOME CITY SET') + '</div>' +
          '</div>' +
          '<span class="pp-globe" aria-hidden="true"></span>' +
        '</div>' +
        '<div class="pp-page">' +
          '<div class="pp-pagehead"><span>Passport</span><span>Data page · 01</span></div>' +
          '<div class="pp-grid">' +
            '<div class="pp-photo" aria-hidden="true"><span>' + esc(initial) + '</span></div>' +
            /* EIGHT IDENTITY FIELDS, four rows, and no statistics among them.
               CITIES EXPLORED was here and is gone: a count is not an identity field, it
               was the least passport-like thing on the data page, and a stamp collection
               is what Globe Hunters is meant to award. `citiesSeen` KEEPS RECORDING in
               profile.js — the history cannot be rebuilt retroactively, so it accrues
               quietly until there is somewhere honest to show it. */
            '<div class="pp-fields">' +
              field('Type', '<b>E · Explorer</b>') +
              field('City code', '<b>' + (home ? esc(cityCode(home)) : '<span class="pp-blank">---</span>') + '</b>') +
              field('Surname', '<b>' + V(nm.family.toUpperCase()) + '</b>') +
              field('Passport no.', '<b class="pp-no">' + V(no) + '</b>') +
              field('Given names', '<b>' + V(nm.given.toUpperCase()) + '</b>') +
              field('Plan', '<b>' + esc(plan) + '</b>') +
              field('Home city', '<b>' + V(homeFull) + '</b>') +
              field('Member since', '<b>' + V(since) + '</b>') +
            '</div>' +
          '</div>' +
          /* The stamp is gone. One live number stays, in the corner the stamp had — the
             card should not be entirely static, and this is the figure the app actually
             drives. */
          '<div class="pp-foot">' +
            '<div class="pp-sign"><span class="pp-sig">' +
              esc(nm.given ? nm.given[0] + '. ' + nm.family : (nm.family || '—')) +
              '</span><span class="pp-k">Signature of holder</span></div>' +
            '<div class="pp-tally"><span class="pp-k">Events saved</span>' +
              '<b>' + (p.saved || []).length + '</b></div>' +
          '</div>' +
          '<div class="pp-mrz" aria-hidden="true">' +
            mrzSvg(mrz('E<' + (home ? cityCode(home) : 'XXX') + (nm.family || 'HOLDER').toUpperCase().replace(/[^A-Z]/g, '') + '<<' + (nm.given || '').toUpperCase().replace(/[^A-Z]/g, ''))) +
            mrzSvg(mrz((no || 'EV0000000') + '<' + (home ? cityCode(home) : 'XXX') + '<' + plan.toUpperCase())) +
          '</div>' +
        '</div>' +
      '</div>';
  }

  function renderAccount() {
    const box = profileEl.querySelector('.pf-acct');
    if (!box) return;
    const p = P.get();

    if (!user) {
      /* The empty state gets its own padded block. The paragraph used to sit directly
         in `.pf-acct`, which has no padding of its own — every row supplies its own —
         so the sentence ran edge to edge against the card's corners. Two shorter lines
         read better here than one long one, and the second is the reason to act. */
      box.innerHTML = '<div class="pf-acct-empty">' +
          '<p class="pf-acct-empty-t">Your details live on your account.</p>' +
          '<p class="pf-acct-empty-s">Sign in to manage your name, contact details and email preferences.</p>' +
          '<button class="pf-acct-signin">Sign in</button>' +
        '</div>';
      return;
    }

    // A read row, or an edit row when acctEditing === field.
    function row(field, label, value, opts) {
      opts = opts || {};
      if (acctEditing === field) {
        return '<div class="pf-acct-row is-edit" data-field="' + field + '">' +
          '<label class="pf-acct-k">' + esc(label) + '</label>' +
          '<input class="pf-acct-in" type="' + (opts.type || 'text') + '" value="' + esc(value || '') +
            '" placeholder="' + esc(opts.ph || '') + '">' +
          '<div class="pf-acct-btns"><button class="pf-acct-save" data-save="' + field + '">Save</button>' +
          '<button class="pf-acct-cancel" type="button">Cancel</button></div>' +
          (opts.note ? '<p class="pf-hint">' + esc(opts.note) + '</p>' : '') + '</div>';
      }
      const action = (opts.action != null) ? opts.action
        : '<button class="pf-acct-edit" data-edit="' + field + '">' + (value ? 'Edit' : 'Add') + '</button>';
      return '<div class="pf-acct-row" data-field="' + field + '">' +
        '<span class="pf-acct-k">' + esc(label) + '</span>' +
        '<span class="pf-acct-v">' + (value ? esc(value) : '<i>not set</i>') + '</span>' + action + '</div>';
    }

    let h = '';
    h += row('name', 'Name', p.name, { ph: 'Your name' });
    h += row('phone', 'Phone', p.phone, { type: 'tel', ph: '+1 555 123 4567' });

    // Login email — editable only for email/magic-link accounts (Google owns its own).
    if (acctEditing === 'loginEmail') {
      h += row('loginEmail', 'Login email', user.email, { type: 'email',
        note: "We'll email a confirmation link to the new address — the change applies once you click it." });
    } else {
      h += row('loginEmail', 'Login email', user.email, {
        action: user.provider === 'google'
          ? '<span class="pf-acct-note">Managed by Google</span>'
          : '<button class="pf-acct-edit" data-edit="loginEmail">Change</button>'
      });
    }

    /* "Contact email" used to sit here. It wrote to profiles.contact_email — which
       nothing that sends mail ever read. Every email goes to the login address, so
       a user who set it got their mail somewhere else with no explanation. One
       address, or a promise we don't keep. */

    /* Two toggles, and the split between them is a legal one, not a stylistic one.
       A reminder about an event the user SAVED is a service message about their own
       action, so it is on by default. The weekly digest is a commercial electronic
       message under CASL (we're in Saskatchewan) and under PECR/GDPR for EU/UK
       readers — it must stay off until someone deliberately turns it on, and it
       carries a one-click unsubscribe. Never pre-tick that one. */
    const comms = p.comms || {};
    const on = function (k, dflt) { return comms[k] === undefined ? !!dflt : !!comms[k]; };
    const TOGGLES = [
      ['reminders', 'Event reminders', 'Three days before, and again two hours before.', true],
      // Also a service message about their own saved event, so also default ON —
      // and kept separate so turning off the weekly email can't silence a cancellation.
      ['changes', 'Changes to saved events', 'If one is cancelled, postponed or moved.', true],
      ['digest', "Weekly what's on near you", 'One email a week, matched to your interests.', false]
    ];
    h += '<div class="pf-acct-comms"><div class="pf-acct-k">Emails</div>' +
      TOGGLES.map(function (d) {
        const v = on(d[0], d[3]);
        return '<button class="pf-toggle pf-comm' + (v ? ' on' : '') + '" data-comm="' + d[0] + '">' +
          '<span class="pf-comm-t">' + d[1] + '<small>' + d[2] + '</small></span>' +
          '<span class="tg-state">' + (v ? 'On' : 'Off') + '</span></button>';
      }).join('') +
      // The address was spelled out here and wrapped to two cramped lines on
      // every phone. It also told the reader nothing they didn't know — it is
      // their own inbox, shown directly above under Login email.
      '<p class="pf-comm-note">Sent to your email. Unsubscribe any time.</p></div>';

    // Last and quiet: nobody should hit it by accident, and the confirm step asks
    // them to type DELETE. The Privacy Policy points here.
    h += '<div class="pf-acct-danger"><button class="pf-acct-delete" type="button">Delete my account</button></div>';

    box.innerHTML = h;
    if (acctEditing && acctEditing !== 'address') {
      const inp = box.querySelector('.pf-acct-in'); if (inp) { inp.focus(); inp.select(); }
    }
  }

  function applyAddrSuggestion(r) {
    const box = profileEl.querySelector('.pf-acct');
    const set = function (k, v) { const el = box.querySelector('.pf-addr-f[data-k="' + k + '"]'); if (el && v) el.value = v; };
    set('line1', r.line1); set('city', r.city); set('region', r.region); set('postcode', r.postcode); set('country', r.country);
    const form = box.querySelector('.pf-acct-addr');
    if (form && r.lat != null) { form.dataset.lat = r.lat; form.dataset.lon = r.lon; }
    const sug = box.querySelector('.pf-addr-sug'); if (sug) sug.innerHTML = '';
  }

  const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  function saveAccountField(field) {
    const box = profileEl.querySelector('.pf-acct');

    if (field === 'address') {
      const a = {};
      box.querySelectorAll('.pf-addr-f').forEach(function (el) { const v = el.value.trim(); if (v) a[el.dataset.k] = v; });
      const form = box.querySelector('.pf-acct-addr');
      if (Object.keys(a).length && form && form.dataset.lat) { a.lat = +form.dataset.lat; a.lon = +form.dataset.lon; }
      P.set({ address: Object.keys(a).length ? a : null });
      acctEditing = null; renderAccount(); syncProfile();
      window.EventuallyToast(Object.keys(a).length ? 'Address saved.' : 'Address cleared.');
      return;
    }

    const inp = box.querySelector('.pf-acct-in');
    if (!inp) return;
    const v = inp.value.trim();

    if (field === 'loginEmail') {
      if (!EMAIL_RE.test(v)) { window.EventuallyToast('Enter a valid email address.'); return; }
      if (v === user.email) { acctEditing = null; renderAccount(); return; }
      A.updateEmail(v).then(function (r) {
        if (r && r.error) { window.EventuallyToast('Could not change email: ' + r.error.message); return; }
        window.EventuallyToast('Confirmation link sent to ' + v + '. Click it to finish changing your sign-in email.');
      });
      acctEditing = null; renderAccount();
      return;
    }
    if (field === 'name') { P.setName(v || 'You'); renderMenuTrigger(); }
    else if (field === 'phone') { P.set({ phone: v || null }); }

    acctEditing = null;
    if (field === 'name') renderProfile(); else renderAccount();
    syncProfile();
    window.EventuallyToast('Saved.');
  }
  // Show linked sign-in methods + let the user attach Google to this account so
  // Google and the magic link open ONE account (real auth only).
  function renderIdentities() {
    const sec = profileEl.querySelector('.pf-identities');
    if (!sec) return;
    if (!authReal || !user) { sec.style.display = 'none'; return; }
    sec.style.display = '';
    const list = sec.querySelector('.pf-id-list');
    list.innerHTML = '<span class="pf-id-loading">…</span>';
    A.listIdentities().then(function (ids) {
      const have = {}; ids.forEach(function (i) { have[i.provider] = true; });
      let h = ids.map(function (i) {
        const label = i.provider === 'google' ? 'Google' : (i.provider === 'email' ? 'Email magic link' : i.provider);
        return '<div class="pf-id-row"><span>✓ ' + esc(label) + '</span></div>';
      }).join('');
      if (!have.google) h += '<button class="pf-id-link" data-link="google">Connect Google</button>';
      else if (!have.email) h += '<p class="pf-hint">Tip: sign in with the email magic link to add it too.</p>';
      list.innerHTML = h || '<span class="pf-id-loading">No methods found.</span>';
    }).catch(function () { list.innerHTML = '<span class="pf-id-loading">Could not load methods.</span>'; });
  }
  function refreshProfile() { if (profileEl.classList.contains('open')) renderProfile(); }
  function openProfile() { profileEl.classList.add('open'); renderProfile(); }

  profileEl.querySelector('.pf-close').addEventListener('click', function () { profileEl.classList.remove('open'); });
  profileEl.addEventListener('click', function (e) {
    const chip = e.target.closest('.chip[data-cat]');
    if (chip) { P.toggleInterest(chip.dataset.cat); chip.classList.toggle('on'); refreshMarkers(); renderProfile(); syncProfile(); return; }
    const lang = e.target.closest('.chip[data-lang]');
    if (lang) {
      const meta = I18n.LANGS.find(function (x) { return x.code === lang.dataset.lang; });
      if (meta && meta.soon) {                     // not released yet — see renderProfile
        window.EventuallyToast(meta.label + ' is coming soon — we want the voice to sound right first.');
        return;
      }
      const prevLang = P.get().language || 'en';
      P.set({ language: lang.dataset.lang }); renderProfile(); syncProfile();
      const l = I18n.LANGS.find(function (x) { return x.code === lang.dataset.lang; });
      const label = l ? l.label : lang.dataset.lang;
      // Changing the language used to ONLY save the setting — a Host that was mid-show kept
      // talking in the old language, and there was no obvious way to hear the new one. If the
      // Host is live, restart it on the current city so the change is immediate.
      const live = aiHost && aiHost.isActive && aiHost.isActive();
      if (live && lang.dataset.lang !== prevLang && !showLocked()) {
        const where = (activeBriefingLocation && activeBriefingLocation.city) || (homeLoc() || {}).city || null;
        // A language switch always needs a fresh script + synthesis (~30s), so say so rather
        // than leaving the listener with silence and music wondering if it broke.
        window.EventuallyToast('Host language: ' + label + '. Preparing the ' + label + ' briefing — this takes a moment…', 6000);
        if (aiHost.switchLocation) aiHost.switchLocation(where);
      } else {
        window.EventuallyToast('Host language: ' + label + '. Press ▶ to hear it.');
      }
      return;
    }
    const svrow = e.target.closest('.pf-savedrow');
    if (svrow) { profileEl.classList.remove('open'); openSaved(); return; }
    const link = e.target.closest('.pf-id-link');
    if (link && link.dataset.link === 'google' && authReal) {
      window.EventuallyToast('Opening Google to link it to this account…');
      A.linkGoogle().then(function (r) {
        if (r && r.error) window.EventuallyToast('Could not link Google: ' + r.error.message);
      });
      return;
    }
    // ---- account details ----
    if (e.target.closest('.pf-acct-signin')) { openAuth(); return; }
    if (e.target.closest('.pf-acct-delete')) { openDeleteAccount(); return; }
    const aEdit = e.target.closest('.pf-acct-edit');
    if (aEdit) { acctEditing = aEdit.dataset.edit; renderAccount(); return; }
    if (e.target.closest('.pf-acct-cancel')) { acctEditing = null; renderAccount(); return; }
    const aSave = e.target.closest('.pf-acct-save');
    if (aSave) { saveAccountField(aSave.dataset.save); return; }
    const pick = e.target.closest('.pf-addr-pick');
    if (pick) { try { applyAddrSuggestion(JSON.parse(pick.dataset.r)); } catch (err) {} return; }
    const comm = e.target.closest('.pf-comm');
    if (comm) {
      const c = Object.assign({}, P.get().comms); const k = comm.dataset.comm;
      // Reminders default to ON, so an undefined value means on — flipping it has
      // to read that default, not treat undefined as off and "turn on" what is
      // already on.
      const dflt = (k !== 'digest');        // reminders + change alerts are on unless turned off
      const now = (c[k] === undefined) ? dflt : !!c[k];
      c[k] = !now;
      P.set({ comms: c }); renderAccount(); syncProfile();
      window.EventuallyToast(c[k]
        ? (k === 'digest' ? "You'll get one email a week."
          : k === 'changes' ? "We'll tell you if a saved event is cancelled or moved."
          : "Reminders on — three days before, and again two hours before.")
        : 'Turned off. No more of those emails.');
      // Reminders are sent server-side now, so no Notification permission prompt.
      // The local in-session reminders still honour the same flag.
      if (k === 'reminders') syncReminders();
      return;
    }
  });
  // Save-on-Enter for single-field account edits.
  profileEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('pf-acct-in')) {
      e.preventDefault(); if (acctEditing) saveAccountField(acctEditing);
    }
  });
  // Debounced address autocomplete (Nominatim) inside the address editor.
  let _addrTimer = null;
  profileEl.addEventListener('input', function (e) {
    if (!e.target.classList || !e.target.classList.contains('pf-addr-search')) return;
    const q = e.target.value.trim();
    const sug = profileEl.querySelector('.pf-addr-sug');
    clearTimeout(_addrTimer);
    if (q.length < 3 || !window.EventuallyGeo) { if (sug) sug.innerHTML = ''; return; }
    _addrTimer = setTimeout(function () {
      window.EventuallyGeo.search(q, 5).then(function (list) {
        if (!sug) return;
        sug.innerHTML = (list || []).map(function (r) {
          return '<button type="button" class="pf-addr-pick" data-r="' + esc(JSON.stringify(r)) + '">' + esc(r.label) + '</button>';
        }).join('');
      });
    }, 350);
  });
  profileEl.querySelector('.pf-filter').addEventListener('click', function () {
    interestFilterActive = !interestFilterActive;
    refreshMarkers(); renderProfile();
    window.EventuallyToast(interestFilterActive ? 'Globe filtered to your interests.' : 'Showing all events.');
  });
  // Undo for the intro's "Go straight to the globe next time" (same localStorage flag).
  profileEl.querySelector('.pf-intro').addEventListener('click', function () {
    const S = window.EventuallySignature; if (!S) return;
    const on = !S.isEnabled();
    S.setEnabled(on); renderProfile();
    window.EventuallyToast(on ? 'The intro will play when you open Eventually.' : 'You’ll go straight to the globe next time.');
  });
  profileEl.querySelector('.pf-logout').addEventListener('click', function () { logout(); profileEl.classList.remove('open'); });

  /* ---------- Saved Events: its own panel — month calendar + day list ---------- */
  const savedEl = document.getElementById('saved');
  const svWD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const svMO = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  let svMonth = null;      // Date at the 1st of the viewed month
  let svSelKey = null;     // 'YYYY-MM-DD' of the selected day
  let svView = 'calendar'; // 'calendar' | 'list'
  function svKey(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  // A lightweight snapshot of a live event, stored with the save so it SURVIVES data reloads
  // (fixes "ghost" saved events that vanish when their id leaves the loaded window).
  /* ---- saved-list times, in the venue's zone ----
     The card (`eventCardHTML`) and the detail panel already do this through
     `EventuallyTZ`; these two helpers are the same rule for the Calendar and List
     views, which were still printing the reader's clock.
     ⚠️ BOTH FALL BACK to the reader's clock when there is no zone, and when they do
     they add no label — claiming a zone we do not have is worse than saying nothing. */
  function svTime(ev) {
    const TZ = window.EventuallyTZ, z = ev && ev.timezone;
    const opts = { hour: '2-digit', minute: '2-digit', hour12: false };
    if (TZ && z) return TZ.format(ev.date, z, opts);
    return ev.date.toLocaleTimeString([], opts);
  }
  function svZoneTitle(ev) {
    const TZ = window.EventuallyTZ, z = ev && ev.timezone;
    if (!TZ || !z || TZ.sameAsLocal(ev.date, z)) return '';
    return ' title="' + esc(TZ.label(z) + ' — the venue’s local time') + '"';
  }

  /* Keep an icon button's accessible name in step with its state. The three action
     buttons are toggled IN PLACE (the panel is not re-rendered on a tap), so whatever
     the markup said at render time is stale one click later. */
  function setToggleLabel(btn, on, labelOn, labelOff, titleOn, titleOff) {
    if (!btn) return;
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? labelOn : labelOff);
    btn.setAttribute('title', on ? titleOn : titleOff);
  }

  function snapOf(ev) {
    /* ⚠️ `timezone` IS PART OF THE EVENT, NOT DECORATION. Without it here, a saved
       event resolved from its snapshot (the whole point of snapshots — it survives a
       data reload, and an event that has left the payload still renders) would fall
       back to the reader's clock and quietly disagree with the same event's card. */
    return { id: ev.id, name: ev.name, city: ev.city, category: ev.category, timezone: ev.timezone || null,
      categoryColor: ev.categoryColor, priceLabel: ev.priceLabel, lat: ev.lat, lon: ev.lon, venue: ev.venue || null,
      date: (ev.date && ev.date.toISOString) ? ev.date.toISOString() : (ev.date || null),
      endsAt: (ev.endsAt && ev.endsAt.toISOString) ? ev.endsAt.toISOString() : (ev.endsAt || null) };
  }
  function snapToEvent(s) { return Object.assign({}, s, { date: s.date ? new Date(s.date) : null, endsAt: s.endsAt ? new Date(s.endsAt) : null }); }
  // Resolve every saved id → event object: prefer LIVE data (refreshing the snapshot), else the
  // stored SNAPSHOT; a ghost (neither) resolves to null and is dropped from the view.
  function savedEventObjs() {
    const snaps = P.savedSnaps ? P.savedSnaps() : {};
    return (P.get().saved || []).map(function (id) {
      const live = D.getById(id);
      if (live) { if (P.saveSnap) P.saveSnap(id, snapOf(live)); return live; }
      const s = snaps[id]; return s ? snapToEvent(s) : null;
    }).filter(Boolean);
  }
  // Auto-prune: remove PAST/finished events + broken GHOSTS (no live data AND no snapshot).
  // Guarded on data being loaded so a real-but-not-yet-loaded event isn't wrongly removed.
  function pruneSaved() {
    if (!D.getEvents || !D.getEvents().length) return 0;
    const snaps = P.savedSnaps ? P.savedSnaps() : {};
    const now = Date.now(), remove = [];
    (P.get().saved || []).forEach(function (id) {
      const live = D.getById(id), s = snaps[id];
      if (!live && !s) { remove.push(id); return; }                    // ghost
      const ev = live || snapToEvent(s);
      const end = ev.endsAt || ev.date;
      if (end && !isNaN(new Date(end).getTime()) && new Date(end).getTime() < now) remove.push(id);   // finished
    });
    return P.removeSavedMany ? P.removeSavedMany(remove) : 0;
  }
  function savedByDay() {
    const map = {};
    savedEventObjs().forEach(function (ev) {
      if (!ev.date || isNaN(ev.date.getTime())) return;
      const k = svKey(ev.date); (map[k] = map[k] || []).push(ev);
    });
    Object.keys(map).forEach(function (k) { map[k].sort(function (a, b) { return a.date - b.date; }); });
    return map;
  }
  function openSaved() {
    pruneSaved();                                     // drop finished/ghost events first
    svView = 'calendar';                              // always open on the calendar
    const byDay = savedByDay(), fyDay = forYouByDay();
    const todayK = svKey(new Date());
    // It's a calendar now, not only a saved list: open on TODAY if anything is on (saved or
    // near you), else the next day that has something, else this month with nothing picked.
    const keys = Object.keys(byDay).concat(Object.keys(fyDay)).filter(function (k, i, a) { return a.indexOf(k) === i; }).sort();
    const has = function (k) { return !!(byDay[k] || fyDay[k]); };
    const focusK = has(todayK) ? todayK : (keys.filter(function (k) { return k >= todayK; })[0] || todayK);
    const fd = new Date(focusK + 'T00:00:00');
    svMonth = new Date(fd.getFullYear(), fd.getMonth(), 1);
    svSelKey = has(focusK) ? focusK : null;
    savedEl.classList.add('open');
    renderSaved();
  }
  function syncSavedTabs() {
    savedEl.querySelectorAll('.sv-vtab').forEach(function (b) { b.classList.toggle('on', b.dataset.view === svView); });
  }
  function renderSaved() {
    savedEl.querySelector('.sv-count').textContent = (P.get().saved || []).length;
    syncSavedTabs();
    const calView = savedEl.querySelector('.sv-calview'), listView = savedEl.querySelector('.sv-listview');
    if (svView === 'list') {
      calView.style.display = 'none'; listView.style.display = '';
      renderSavedListView();
      return;
    }
    calView.style.display = ''; listView.style.display = 'none';
    const byDay = savedByDay(), fyDay = forYouByDay();
    const loc = forYouLoc();
    savedEl.querySelector('.sv-where').textContent = loc ? ' · events near ' + (loc.city || 'you') : '';
    const y = svMonth.getFullYear(), m = svMonth.getMonth();
    savedEl.querySelector('.sv-month').innerHTML = svMO[m] + ' <span class="sv-yr">' + y + '</span>';
    const startBlank = (new Date(y, m, 1).getDay() + 6) % 7;   // Monday-first
    const daysIn = new Date(y, m + 1, 0).getDate();
    const todayK = svKey(new Date());
    let cells = '';
    for (let i = 0; i < startBlank; i++) cells += '<div class="sv-cell sv-empty"></div>';
    for (let day = 1; day <= daysIn; day++) {
      const k = svKey(new Date(y, m, day)), evs = byDay[k] || [], fy = fyDay[k] || [], cls = ['sv-cell'];
      if (!evs.length && !fy.length) cls.push('sv-muted');
      if (k === todayK) cls.push('sv-today');
      if (k === svSelKey) cls.push('sv-sel');
      // Two separate marks, because they mean different things:
      //   ● burnt-orange dot under the date → events near you that day
      //   ★ (with a count past one)       → events you've saved that day
      // Saved days used to be the dots; that meaning moved to the ★ when the dot became
      // "what's on", so the two can't be confused.
      const star = evs.length ? '<span class="sv-star">' + BM_IC + (evs.length > 1 ? evs.length : '') + '</span>' : '';
      const dot = fy.length ? '<span class="sv-evdot"></span>' : '';
      const tip = [fy.length ? fy.length + ' event' + (fy.length === 1 ? '' : 's') + ' near you' : '',
        evs.length ? evs.length + ' saved' : ''].filter(Boolean).join(' · ');
      cells += '<div class="' + cls.join(' ') + '" data-k="' + k + '"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + day + star + dot + '</div>';
    }
    savedEl.querySelector('.sv-grid').innerHTML = cells;
    renderSavedDay(byDay, fyDay);
    renderSavedRecs();
  }
  /* "FOR YOU" — ONE DEFINITION, read by BOTH the calendar's dots and the "For you" list,
     so the two can never disagree about which events count.
     An event is "for you" when it is still on or upcoming (relative to selectedDate), its
     category is one of your interests (none set → every category), and it is within
     NEAR_KM of your location: the same "near you" the location chip and the globe markers
     already use.
     ⚠️ Before this, "For you" had NO distance limit — it listed the four nearest matches
     anywhere on earth. It gained the NEAR_KM limit so the calendar and the list agree. */
  /* WHERE "FOR YOU" MEASURES FROM. Home first; the place you are LOOKING AT as a
     fallback.
     🔴 THE BUG THIS FIXES: this used to return home or nothing, and `savedRecs` scores
     every event `d = 0` when there is no location — so the distance sort became
     arbitrary and the list showed Jona, Petersfield and Madrid to someone who had just
     searched London. A reviewer reported it as broken personalisation; it was a
     degenerate sort.
     ⚠️ HOME STILL WINS WHEN IT EXISTS, deliberately. This panel is the Calendar — your
     days, your reminders, your saved events — so browsing Tokyo must not quietly
     re-point it. The focus is only consulted when there is no home to point at, which
     is exactly the case that was broken. */
  function forYouLoc() {
    const l = P.get().location;
    if (l && l.lat != null && l.lon != null) return l;
    const a = activeBriefingLocation;
    return (a && a.lat != null && a.lon != null) ? a : null;
  }
  function forYouEvents() {
    const loc = forYouLoc();
    if (!loc) return [];                       // no location → nothing is "near you"
    const interests = P.effectiveInterests(D.getById);
    return D.getEvents().filter(function (e) {
      if (!e.date || isNaN(e.date.getTime())) return false;
      if (D.typeForDate(e, selectedDate) === 'past') return false;
      if (interests.length && interests.indexOf(e.category) < 0) return false;
      return haversineKm(loc.lat, loc.lon, e.lat, e.lon) <= NEAR_KM;
    });
  }
  function forYouByDay() {
    const map = {};
    forYouEvents().forEach(function (ev) { const k = svKey(ev.date); (map[k] = map[k] || []).push(ev); });
    Object.keys(map).forEach(function (k) { map[k].sort(function (a, b) { return a.date - b.date; }); });
    return map;
  }
  // "For you" list: the four nearest from that same set that you HAVEN'T saved yet, so the
  // calendar doubles as a place to discover more to save. Tapping one opens its detail.
  // With no location set, "near you" means nothing — it keeps its old behaviour (interest
  // matches anywhere) rather than going blank, and the calendar shows no dots.
  function savedRecs() {
    const saved = {}; (P.get().saved || []).forEach(function (id) { saved[id] = 1; });
    const loc = forYouLoc();
    const interests = P.effectiveInterests(D.getById);
    const pool = loc ? forYouEvents() : D.getEvents().filter(function (e) {
      return D.typeForDate(e, selectedDate) !== 'past' && (!interests.length || interests.indexOf(e.category) > -1);
    });
    return pool
      .filter(function (e) { return !saved[e.id]; })
      .map(function (e) { return { e: e, d: loc ? haversineKm(loc.lat, loc.lon, e.lat, e.lon) : 0 }; })
      .sort(function (a, b) { return a.d - b.d; })
      .slice(0, 4).map(function (x) { return x.e; });
  }
  function renderSavedRecs() {
    const fy = savedEl.querySelector('.sv-foryou'), list = savedEl.querySelector('.sv-fy-list');
    const recs = savedRecs();
    if (!recs.length) { fy.style.display = 'none'; return; }
    fy.style.display = '';
    list.innerHTML = recs.map(function (ev) {
      const d = ev.date && !isNaN(ev.date.getTime()) ? ev.date : null;
      const when = d ? (svWD[d.getDay()] + ' ' + d.getDate() + ' ' + svMO[d.getMonth()].slice(0, 3)) : '';
      const bits = [when, ev.city, ev.priceLabel].filter(Boolean).join('  ·  ');
      return '<button class="sv-fy-item" data-id="' + esc(ev.id) + '">' +
        '<span class="sv-fy-dot" style="background:' + (ev.categoryColor || 'var(--clay)') + '"></span>' +
        '<span class="sv-fy-main"><span class="sv-fy-title">' + esc(ev.name) + '</span>' +
        (bits ? '<span class="sv-fy-sub">' + esc(bits) + '</span>' : '') + '</span></button>';
    }).join('');
  }
  function renderSavedDay(byDay, fyDay) {
    byDay = byDay || savedByDay(); fyDay = fyDay || forYouByDay();
    const titleEl = savedEl.querySelector('.sv-day-title'), countEl = savedEl.querySelector('.sv-day-count'), listEl = savedEl.querySelector('.sv-list');
    const loc = forYouLoc();
    const saved = (svSelKey && byDay[svSelKey]) || [];
    const savedIds = {}; saved.forEach(function (e) { savedIds[e.id] = 1; });
    // "Near you" leaves out anything already listed under Saved.
    const near = ((svSelKey && fyDay[svSelKey]) || []).filter(function (e) { return !savedIds[e.id]; });
    if (!svSelKey || (!saved.length && !near.length)) {
      titleEl.textContent = 'Pick a day'; countEl.textContent = '';
      listEl.innerHTML = '<div class="sv-empty-state">' + (loc
        ? 'Days with a <b style="color:var(--clay)">●</b> have events near ' + esc(loc.city || 'you') + '. Tap one to see what’s on.' +
          '<br>Tap the <b>' + BM_IC + '</b> on any event to save it — saved days show a <b style="color:var(--clay)">' + BM_IC + '</b>.'
        : 'Set your location (📍 at the top) to see which days have events near you.' +
          '<br>Tap the <b>' + BM_IC + '</b> on any event to save it — it will appear here.') + '</div>';
      return;
    }
    const d = new Date(svSelKey + 'T00:00:00');
    const total = saved.length + near.length;
    titleEl.textContent = svWD[d.getDay()] + ' ' + d.getDate();
    countEl.textContent = total + ' event' + (total === 1 ? '' : 's');
    const row = function (ev, isSaved) {
      /* The VENUE's clock, like the card and the detail panel — a saved London gig
         must not read 13:30 because you are in Saskatchewan. The row is too narrow
         for a zone chip, so the zone goes in the tooltip, and only when it actually
         differs from the reader's: a label that always says "your own time" is noise. */
      const t = svTime(ev);
      return '<div class="sv-item" data-id="' + esc(ev.id) + '"' + svZoneTitle(ev) + '>' +
        '<span class="sv-time">' + esc(t) + '</span>' +
        '<div class="sv-it-main"><div class="sv-it-title">' + (isSaved ? '<span class="sv-it-star" aria-label="Saved">' + BM_IC + '</span>' : '') + esc(ev.name) + '</div>' +
          '<div class="sv-it-sub">' + esc(ev.city || '') + (ev.priceLabel ? '<span class="sv-dot">·</span>' + esc(ev.priceLabel) : '') + '</div>' +
        '</div></div>';
    };
    listEl.innerHTML =
      (saved.length ? '<div class="sv-grp">Saved</div>' + saved.map(function (ev) { return row(ev, true); }).join('') : '') +
      (near.length ? '<div class="sv-grp">Near ' + esc((loc && loc.city) || 'you') + '</div>' + near.map(function (ev) { return row(ev, false); }).join('') : '');
  }
  // LIST view: every saved event (soonest first), each with a ✕ to remove it straight away.
  function renderSavedListView() {
    const listView = savedEl.querySelector('.sv-listview');
    const evs = savedEventObjs().sort(function (a, b) { return (a.date || 0) - (b.date || 0); });
    if (!evs.length) {
      listView.innerHTML = '<div class="sv-empty-state">No saved events.<br>Tap the <b>' + BM_IC + '</b> on any event to save it here.<br><span class="sv-empty-note">The ♥ is a like — it doesn’t add the event here.</span></div>';
      return;
    }
    listView.innerHTML = evs.map(function (ev) {
      const d = ev.date && !isNaN(ev.date.getTime()) ? ev.date : null;
      const when = d ? (svWD[d.getDay()] + ' ' + d.getDate() + ' ' + svMO[d.getMonth()].slice(0, 3) + ' · ' + svTime(ev)) : 'Date TBC';
      const sub = [ev.city, ev.priceLabel].filter(Boolean).join('  ·  ');
      return '<div class="sv-lrow">' +
        '<button class="sv-litem" data-id="' + esc(ev.id) + '">' +
          '<span class="sv-ldot" style="background:' + (ev.categoryColor || 'var(--clay)') + '"></span>' +
          '<span class="sv-lmain"><span class="sv-ltitle">' + esc(ev.name) + '</span>' +
          '<span class="sv-lsub">' + esc(when) + (sub ? '<span class="sv-dot">·</span>' + esc(sub) : '') + '</span></span>' +
        '</button>' +
        '<button class="sv-ldel" data-del="' + esc(ev.id) + '" aria-label="Remove from saved" title="Remove">✕</button>' +
        '</div>';
    }).join('');
  }
  // Keep the panel fresh if the user saves/unsaves while it's open.
  function refreshSaved() { if (savedEl.classList.contains('open')) renderSaved(); }
  savedEl.querySelector('.sv-close').addEventListener('click', function () { savedEl.classList.remove('open'); });
  /* PASSPORT AND CALENDAR & SAVED OPEN LIKE HELP CENTRE (owner, 2026-12-21): centred over
     the blurred globe instead of sliding in from the side — new design only (the CSS is
     under .ui-cards). One shared blurred backdrop follows whichever of the two is open,
     by watching their 'open' class, so the many places that open or close them (menu,
     Passport → saved row, sign-out, a saved event opening its card …) need no changes.
     Tapping the backdrop or pressing Esc closes them. */
  if (CARDS) {
    const scrim = document.createElement('div');
    scrim.className = 'pane-scrim'; scrim.setAttribute('aria-hidden', 'true');
    document.body.appendChild(scrim);
    const panes = [profileEl, savedEl];
    const sync = function () { scrim.classList.toggle('open', panes.some(function (p) { return p.classList.contains('open'); })); };
    panes.forEach(function (p) { new MutationObserver(sync).observe(p, { attributes: true, attributeFilter: ['class'] }); });
    scrim.addEventListener('click', function () { panes.forEach(function (p) { p.classList.remove('open'); }); });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !scrim.classList.contains('open')) return;
      const m = document.getElementById('modal'); if (m && m.classList.contains('open')) return;   // a pop-up on top closes first
      panes.forEach(function (p) { p.classList.remove('open'); });
    });
  }
  savedEl.querySelector('.sv-prev').addEventListener('click', function () { svMonth = new Date(svMonth.getFullYear(), svMonth.getMonth() - 1, 1); renderSaved(); });
  savedEl.querySelector('.sv-next').addEventListener('click', function () { svMonth = new Date(svMonth.getFullYear(), svMonth.getMonth() + 1, 1); renderSaved(); });
  savedEl.querySelector('.sv-grid').addEventListener('click', function (e) {
    const cell = e.target.closest('.sv-cell');
    if (!cell || cell.classList.contains('sv-muted') || cell.classList.contains('sv-empty')) return;
    svSelKey = cell.dataset.k; renderSaved();
  });
  // Swipe left/right across the calendar to page months (mobile).
  let svTouchX = null;
  const svCal = savedEl.querySelector('.sv-cal');
  svCal.addEventListener('touchstart', function (e) { svTouchX = e.changedTouches[0].clientX; }, { passive: true });
  svCal.addEventListener('touchend', function (e) {
    if (svTouchX == null) return;
    const dx = e.changedTouches[0].clientX - svTouchX; svTouchX = null;
    if (Math.abs(dx) < 45) return;                                  // ignore small drags / taps
    svMonth = new Date(svMonth.getFullYear(), svMonth.getMonth() + (dx < 0 ? 1 : -1), 1);
    renderSaved();
  }, { passive: true });
  function svOpenEvent(id) {
    const live = D.getById(id);
    const snaps = P.savedSnaps ? P.savedSnaps() : {}, s = snaps[id];
    const lat = live ? live.lat : (s ? s.lat : null), lon = live ? live.lon : (s ? s.lon : null);
    savedEl.classList.remove('open');
    if (lat != null && lon != null) globe.flyTo(lat, lon);
    if (live) setTimeout(function () { if (CARDS) cardsOpenEvent(id); else openEvent(id); }, 500);
    else window.EventuallyToast("This saved event isn't live right now — showing its location.");
  }
  savedEl.querySelector('.sv-list').addEventListener('click', function (e) {
    const it = e.target.closest('.sv-item'); if (it) svOpenEvent(it.dataset.id);
  });
  savedEl.querySelector('.sv-fy-list').addEventListener('click', function (e) {
    const it = e.target.closest('.sv-fy-item'); if (it) svOpenEvent(it.dataset.id);
  });
  // Calendar | List view toggle.
  savedEl.querySelectorAll('.sv-vtab').forEach(function (b) {
    b.addEventListener('click', function () { svView = b.dataset.view; renderSaved(); });
  });
  // List view: tap a row to open it; ✕ removes it straight from saved.
  savedEl.querySelector('.sv-listview').addEventListener('click', function (e) {
    const del = e.target.closest('[data-del]');
    if (del) { P.removeSaved(del.dataset.del); renderSaved(); window.EventuallyToast('Removed from saved.'); return; }
    const it = e.target.closest('.sv-litem'); if (it) svOpenEvent(it.dataset.id);
  });

  /* enableNotifications() was here and it has been DELETED, not disabled.
     It asked for the Notification permission and then fired two hardcoded
     fabrications at whoever granted it:
        9s  → "A live music event just popped up near you."
        20s → "Neon Skyline Festival is climbing fast."
     There is no Neon Skyline Festival. It was demo dressing that shipped, and
     spending a real permission grant on invented events is worse than having no
     notifications at all — it teaches people our alerts are noise.
     Reminders are now real emails about real saved events (see comms.reminders). */

  /* ---------- display ads + premium visibility ---------- */
  const adbar = document.getElementById('adbar');
  // Show ads only to non-Plus users when the admin has ads enabled.
  // While Plus is parked ("coming soon"), ads show to EVERYONE (nobody can be ad-free yet).
  function adsOn() { return RT.adsEnabled && (RT.plusComingSoon || !P.get().plus); }
  // A reserved ad container (banner | infeed | panel). Empty string when ads are
  // off so nothing renders/reserves space. Provider-agnostic (house creative now,
  // AdSense later) — see monetize.js adSlotHTML/mountAdSense.
  /* No ad slots anywhere in the app. The in-feed card interrupted a list someone
     was reading, and the panel rectangle sat inside an event they had chosen to
     open — both asking for attention nobody was selling. Kept as a function so the
     call sites read honestly rather than being silently deleted. */
  function adSlot() { return ''; }

  /* The bottom strip: two things people actually want, always reachable.
     Both also live in the ⋯ menu, but that is behind a button — this is in view. */
  function renderBottomBar() {
    adbar.classList.remove('adbar-unit');
    adbar.innerHTML =
      '<nav class="bb-nav" aria-label="Quick links">' +
        /* "Add Event", not "Publish Event": this is the DOOR, and Publish is what you
           do at the END of it — the submit button still says so. The wider name also
           leaves room for the branch that is planned behind it (my own event / I saw a
           poster) without the label having to change again and retrain anyone.
           🔑 IT SITS IN THE MIDDLE, and the other two are quieter: the centre of three
           is where the eye lands first, and it is the only one of the three that asks
           anything of the visitor. Calendar and Help Centre are places to go back to,
           not things to do. */
        '<button class="bb-link" data-bb="calendar">Calendar</button>' +
        '<button class="bb-link" data-bb="publish">Add Event</button>' +
        '<button class="bb-link" data-bb="help">Help Centre</button>' +
      '</nav>' +
      /* THE FOOTER. It carried Privacy and Terms only — Google's brand review wants the
         Privacy Policy linked from the home page, and nothing else had ever been added.
         So About, Advertise and Browse Cities existed solely behind the ⋯ menu, which an
         external reviewer flagged: a visitor cannot find the organiser side, or anything
         explaining what this is, without opening a menu they have no reason to open.
         🔑 BROWSE CITIES AND ADVERTISE ARE THE TWO THAT EARN THEIR PLACE: one is the way
         in for somebody who does not want to spin a globe, the other is the only route to
         the paying side. ⚠️ Still desktop-only — a phone has no room for a second row
         under the bottom bar, and on mobile these ARE in the ⋯ menu. */
      '<div class="bb-legal">' +
        '<a href="/browse/">Browse cities</a> · ' +
        '<a href="advertise.html">Advertise</a> · ' +
        '<a href="about.html">About</a> · ' +
        '<a href="privacy.html" target="_blank" rel="noopener">Privacy</a> · ' +
        '<a href="terms.html" target="_blank" rel="noopener">Terms</a></div>';
  }
  adbar.addEventListener('click', function (e) {
    const b = e.target.closest('[data-bb]'); if (!b) return;
    if (b.dataset.bb === 'publish') {
      track('publish_open');
      /* Same tab, and no sign-in gate in front of it — same reasoning as the Advertise
         link: a new tab leaves the globe running behind the page, and from an installed
         PWA it hands the user to the system browser and they never come back.
         publish.html is inside the manifest scope, so this stays in the app window and
         Back restores the globe from the browser's back cache. */
      goPublish();
    } else if (b.dataset.bb === 'calendar') {
      // Opens over whatever is on screen; close the side panels it would otherwise sit on.
      // closeEvent() rather than just the class: it also unmounts the live-updates feed.
      if (eventEl.classList.contains('open')) closeEvent();
      place.classList.remove('open'); profileEl.classList.remove('open');
      openSaved();
    } else if (b.dataset.bb === 'help') { openHelp(); }
  });

  /* The [data-house] listener that lived here is gone with the house creatives that
     used it. The bottom bar has its own handler on #adbar (see renderBottomBar). */
  /* The bottom strip is NAVIGATION now, not an ad slot.
   *
   * It used to be gated on RT.adsEnabled and hidden from Plus subscribers, which
   * made sense while it carried a creative. As permanent chrome it must not depend
   * on an ads switch — an admin turning ads off would otherwise remove the Publish
   * and Help Centre links with them. It is always shown, for everyone.
   *
   * `has-ad` keeps its name: eight CSS rules offset the timeline, host bar and
   * globe controls by the strip's height, and renaming the class across all of
   * them buys nothing. The strip is still 56px, so the offsets are still right. */
  function applyMonetization() {
    // New design: the quick links move into the menu, so the play bar drops to the
    // bottom edge — which is exactly what leaving `has-ad` off does.
    if (!CARDS) document.body.classList.add('has-ad');
    adbar.style.display = '';
    renderBottomBar();
    rerenderPlace();
  }
  applyMonetization();
  initCards();

  /* ---------- ⋯ menu (consolidated nav) ---------- */
  const menuBtn = document.getElementById('nav-menu');
  const dropdown = document.getElementById('nav-dropdown');

  function renderMenuTrigger() {
    if (user) {
      menuBtn.classList.add('signed');
      menuBtn.innerHTML = '<span class="avatar">' + user.name[0].toUpperCase() + '</span>' +
        (P.get().plus ? '<span class="plus-tag">PLUS</span>' : '') +
        '<span class="menu-dots"><i></i><i></i><i></i></span>';
    } else {
      menuBtn.classList.remove('signed');
      menuBtn.innerHTML = '<span class="menu-dots"><i></i><i></i><i></i></span>';
    }
  }
  function buildDropdown() {
    const p = P.get();
    let h = '';
    // A close button on the menu (owner, 2026-12-21), same round × as the pop-ups. New design.
    const ddX = CARDS ? '<button type="button" class="dd-close" data-act="close" aria-label="Close menu">✕</button>' : '';
    if (user) h += '<div class="dd-user"><span class="avatar">' + user.name[0].toUpperCase() + '</span>' +
      '<div><strong>' + esc(user.name) + '</strong><small>' + (p.plus ? 'Eventually Plus' : 'Free plan') + '</small></div>' + ddX + '</div>';
    else h += (ddX ? '<div class="dd-top">' : '') + '<button class="dd-item dd-primary" data-act="signin">Sign In / Sign Up</button>' + (ddX ? ddX + '</div>' : '');
    // "Profile" → "Passport" (v309). data-act stays `profile`: it is the handler's name,
    // not a label, and renaming it would touch the dispatch for nothing.
    h += '<button class="dd-item" data-act="profile">Passport</button>';
    h += '<button class="dd-item" data-act="saved">Calendar &amp; Saved <span class="dd-badge">' + p.saved.length + '</span></button>';
    // New design: the bottom bar is gone, so Add Event lives here (Calendar and Help already do).
    if (CARDS) h += '<button class="dd-item" data-act="publish">Add Event</button>';
    // "Publish an Event" has moved to the bottom bar, where it is the boldest thing
    // on screen and reachable from every state (verified: it stays hittable with the
    // event drawer and profile open on a 375px phone). Help Centre deliberately
    // stays in BOTH — it is where someone looks when they are lost, and the menu is
    // the conventional place to look; that is worth one duplicated line.
    if (user) h += '<button class="dd-item" data-act="myevents">My Events</button>';
    h += '<div class="dd-sep"></div>';
    h += '<button class="dd-item" data-act="help">Help Centre</button>';
    // /browse/ indexes all 88 city pages and nothing in the app linked to it, so it
    // was invisible to users. Site-level destination, hence the lower group.
    h += '<button class="dd-item" data-act="browse">Browse Cities</button>';
    // "Contact Sales" said nothing about what is for sale. The distinctive product is
    // a line read by the AI host in one city's briefing — name that.
    h += '<button class="dd-item" data-act="contact">Advertise on Eventually</button>';
    /* ABOUT IS HERE FOR PHONES. The footer carries it on desktop, but .bb-legal is
       hidden under 760px, so without this a phone visitor has no route to the page
       that explains what Eventually is. */
    h += '<button class="dd-item" data-act="about">About</button>';
    if (RT.plusComingSoon) h += '<button class="dd-item" data-act="plus">Eventually Plus</button>';
    /* Members need a way back to the Plus panel too: it holds "Manage billing" (paid,
       Stripe portal) and "Cancel Plus" (trial). Hiding the item once you had Plus left
       members with no route to cancel. Found in the first sandbox purchase, 2026-12-06. */
    else h += '<button class="dd-item" data-act="plus">' + (p.plus ? 'Manage Plus' : 'Get Eventually Plus') + '</button>';
    // The desktop footer (Privacy · Terms) has no room beside the lowered play bar below
    // 1440px, so the new design keeps both one tap away here.
    if (CARDS) h += '<button class="dd-item" data-act="privacy">Privacy</button><button class="dd-item" data-act="terms">Terms</button>';
    // New design: Sign Out lives in Passport only (owner, 2026-12-21: it was in both).
    if (user && !CARDS) h += '<div class="dd-sep"></div><button class="dd-item dd-muted" data-act="signout">Sign Out</button>';
    /* No 'Use the classic design' item in the new design (owner, 2026-12-21: not needed,
       and it made the new one look optional). Classic is still reachable by URL only
       (?ui=classic) as a support/rollback escape hatch; anyone already ON classic keeps
       a way back to the new design. */
    if (!CARDS) h += '<div class="dd-sep"></div><button class="dd-item dd-muted" data-act="cards">Use the new design</button>';
    dropdown.innerHTML = h;
  }
  function openMenu() { buildDropdown(); dropdown.classList.add('show'); menuBtn.setAttribute('aria-expanded', 'true'); }
  function closeMenu() { dropdown.classList.remove('show'); menuBtn.setAttribute('aria-expanded', 'false'); }
  menuBtn.addEventListener('click', function (e) { e.stopPropagation(); dropdown.classList.contains('show') ? closeMenu() : openMenu(); });
  document.addEventListener('click', function (e) { if (!e.target.closest('.menu-wrap')) closeMenu(); });
  dropdown.addEventListener('click', function (e) {
    const it = e.target.closest('[data-act]'); if (!it) return;
    const act = it.dataset.act; closeMenu();
    if (act === 'signin') openAuth();
    else if (act === 'signout') logout();
    else if (act === 'saved') openSaved();
    else if (act === 'plus') openPlus();
    else if (act === 'profile') openProfile();
    // 'create' is gone with its menu item — publishing lives in the bottom bar.
    // My Events is a tab on the organiser's page now — same page as publishing, because
    // it is the same job. It asks for the sign-in itself.
    else if (act === 'myevents') goPublish('events');
    else if (act === 'types') openTypes();
    else if (act === 'help') openHelp();
    else if (act === 'browse') location.href = '/browse/';
    else if (act === 'about') location.href = 'about.html';
    else if (act === 'publish') { track('publish_open'); goPublish(); }
    else if (act === 'privacy') window.open('privacy.html', '_blank', 'noopener');
    else if (act === 'terms') window.open('terms.html', '_blank', 'noopener');
    else if (act === 'classic') location.href = '/?ui=classic';
    else if (act === 'cards') location.href = '/?ui=cards';
    // The menu now opens the Advertise PAGE rather than the enquiry form: a business
    // arriving cold needs to know what's on offer before being asked for its details.
    // The form is one tap further on (the page's CTA is /?advertise=1 → openContact),
    // and a marketing email can still link straight to it.
    /* Same tab, deliberately. A new tab left the globe running behind the page, and the
       page's "Back to Eventually" then loaded a SECOND globe — two tabs of the same app.
       It also broke the installed app: window.open('_blank') from a standalone PWA hands
       the user to the system browser and they never come back. advertise.html is inside
       the manifest scope ("./"), so navigating keeps them in the app window, and the
       page's back link calls history.back(), which the browser restores from its back
       cache — the globe as they left it, not a fresh load.
       (No track() here: usage_events only accepts a fixed list of event names — see
       52_usage_events.sql — and 'advertise_page' isn't one, so it would be dropped.) */
    else if (act === 'contact') location.href = 'advertise.html';
  });
  renderMenuTrigger();

  /* ---------- shared modal (Help / Contact / Event types) ---------- */
  const modal = document.getElementById('modal');
  function openModal(title, bodyHTML, mount) {
    modal.querySelector('.modal-title').textContent = title;
    modal.querySelector('.modal-body').innerHTML = bodyHTML;
    modal.classList.add('open');
    if (mount) mount(modal.querySelector('.modal-body'));
  }
  function closeModal() { modal.classList.remove('open'); }
  modal.querySelector('.modal-close').addEventListener('click', closeModal);
  modal.querySelector('.modal-backdrop').addEventListener('click', closeModal);

  /* Delete my account (Passport → Details). Says plainly what goes and what
     stays, then asks for DELETE to be typed — a single tap is too easy to make by
     accident for something that can't be undone. The server does the work
     (backend/92_delete_account.ts); on success this device forgets the profile too. */
  function openDeleteAccount() {
    if (!user || !authReal) return;
    const DEL_ERR = {
      admin_account: 'Admin accounts can’t be deleted here. Remove it in the Supabase dashboard.',
      not_signed_in: 'Your session has expired. Sign in again, then try once more.'
    };
    openModal('Delete your account',
      '<div class="del-acct">' +
        '<p class="modal-lead">This permanently deletes your Eventually account. It can’t be undone.</p>' +
        '<ul class="del-list">' +
          '<li>Your profile, saved events, likes and email settings</li>' +
          '<li>Your registrations for events (organisers’ lists update straight away)</li>' +
          '<li>Events you published, and their pictures</li>' +
        '</ul>' +
        '<p class="del-note">Our anonymous usage counts are kept, with nothing that links them to you. Emails already sent can’t be recalled, and an organiser keeps any list they had already downloaded.</p>' +
        '<label class="del-l" for="del-confirm">Type <b>DELETE</b> to confirm</label>' +
        '<input id="del-confirm" class="del-in" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false">' +
        '<p class="del-err" hidden></p>' +
        '<div class="del-btns"><button class="del-cancel" type="button">Keep my account</button>' +
        '<button class="del-go" type="button" disabled>Delete my account</button></div>' +
      '</div>',
      function (body) {
        const inp = body.querySelector('.del-in'), go = body.querySelector('.del-go'), err = body.querySelector('.del-err');
        inp.addEventListener('input', function () { go.disabled = inp.value.trim().toUpperCase() !== 'DELETE'; });
        body.querySelector('.del-cancel').addEventListener('click', closeModal);
        go.addEventListener('click', function () {
          if (go.disabled) return;
          go.disabled = true; inp.disabled = true; go.textContent = 'Deleting…'; err.hidden = true;
          A.deleteAccount().then(function (r) {
            if (r && r.ok) {
              // Forget this device's copy too, then start clean.
              try { localStorage.removeItem('eventually.profile.v1'); localStorage.removeItem('eventually.sid'); } catch (e) {}
              Promise.resolve(A.signOut()).catch(function () {}).then(function () {
                try { sessionStorage.setItem('eventually.deleted', '1'); } catch (e) {}
                location.replace(location.pathname);
              });
              return;
            }
            err.textContent = DEL_ERR[r && r.error] || 'Something went wrong and your account wasn’t deleted. Please try again, or email info@eventually-app.com.';
            err.hidden = false; go.textContent = 'Delete my account'; inp.disabled = false;
            go.disabled = inp.value.trim().toUpperCase() !== 'DELETE';
          });
        });
        setTimeout(function () { inp.focus(); }, 60);
      });
  }
  // After the reload that follows a deletion, say it happened.
  try {
    if (sessionStorage.getItem('eventually.deleted')) {
      sessionStorage.removeItem('eventually.deleted');
      setTimeout(function () { window.EventuallyToast('Your account has been deleted.', 5000); }, 1500);
    }
  } catch (e) {}

  function openTypes() {
    const cats = D.categoryNames();
    const html = '<p class="modal-lead">Show or hide event types across the globe and results.</p>' +
      '<div class="type-chips">' + cats.map(function (c) {
        return '<button class="chip' + (activeTypes[c] ? ' on' : '') + '" data-type="' + c + '">' +
          '<span class="dot" style="background:' + D.CATEGORIES[c] + '"></span>' + c + '</button>';
      }).join('') + '</div>' +
      '<div class="type-actions"><button data-all="1">Show all</button><button data-all="0">Hide all</button></div>';
    openModal('Event types', html, function (body) {
      body.addEventListener('click', function (e) {
        const chip = e.target.closest('[data-type]');
        if (chip) { const c = chip.dataset.type; activeTypes[c] = !activeTypes[c]; chip.classList.toggle('on', activeTypes[c]); refreshMarkers(); rerenderPlace(); return; }
        const all = e.target.closest('[data-all]');
        if (all) { const v = all.dataset.all === '1'; cats.forEach(function (c) { activeTypes[c] = v; }); body.querySelectorAll('[data-type]').forEach(function (ch) { ch.classList.toggle('on', v); }); refreshMarkers(); rerenderPlace(); }
      });
    });
  }
  function openHelp() {
    const CAT_DESC = {
      'Music': 'concerts, gigs, festivals', 'Tech': 'conferences, hackathons, meetups',
      'Business': 'networking, talks, conferences', 'Arts': 'exhibitions, theatre, galleries',
      'Food & Drink': 'tastings, markets, pop-ups', 'Sports': 'games, matches, races',
      'Film & Media': 'screenings, premieres', 'Community': 'street fairs, local gatherings',
      'Nightlife': 'clubs, DJ sets, parties', 'Comedy': 'stand-up, improv shows',
      'Family': 'kids’ shows, all-ages, days out',
      /* This line is where the two kinds of "fair" are told apart — a trade fair is this,
         a summer street fair is Community. It is the only place a reader is told, so the
         wording carries the distinction rather than just listing examples. */
      'Expos & Fairs': 'trade fairs, home & bridal shows, conventions'
    };
    const colours = D.categoryNames().map(function (c) {
      return '<span class="help-cat"><span class="help-sw" style="background:' + D.CATEGORIES[c] + '"></span>' +
        '<span class="help-cat-t"><b>' + esc(c) + '</b>' + (CAT_DESC[c] ? '<span class="help-cat-d"> — ' + esc(CAT_DESC[c]) + '</span>' : '') + '</span></span>';
    }).join('');
    openModal('Help Centre',
      '<div class="help">' +
      /* Rewritten 2026-09-19 against how the app actually behaves (owner review). Each
         answer below was checked in the code — keep it that way when features change. */
      '<details open><summary>What is Eventually?</summary><p>A live directory of events worldwide on an interactive globe. Spin it, tap any glowing spike, and see everything happening at that spot — with an AI host who tells you what\'s on.</p></details>' +
      '<details><summary>What do the glowing spikes on the globe mean?</summary><p>Each spike is a place with events on. The <b>taller and brighter</b> it is, the more is happening there, so the biggest spikes are the busiest hotspots. Every spike glows gently, and one pulses more strongly when something there is <b>on right now</b>. Its <b>colour</b> shows the main type of event at that spot. Tap a spike to see everything there, and the host will start talking about it.</p></details>' +
      '<details><summary>What do the event colours mean?</summary><p>Every event is colour-coded by type — on the globe spikes, on event cards, and on the banner at the top of each event:</p><div class="help-cats">' + colours + '</div></details>' +
      '<details><summary>How do I find events somewhere else, or only the kind I like?</summary><p>Type into the <b>search bar</b> at the top — an event, a city or a type of event. You can search any city in the world; if it has no events of its own yet, choose <b>Explore on the map</b> to fly there. The globe and the host follow you.</p>' +
        '<p>Tap <b>Types</b> next to the search bar to show only the kinds of events you want. To set your own location, tap the <b>pin</b> button at the top and use your current location or type your city.</p></details>' +
      (LIVE_UPDATES_PROMO ? '<details><summary>What are “Live updates” on an event?</summary><p>While some events are actually taking place, the organiser can post short updates straight to the event page — things like <i>doors are open</i>, <i>parking is round the back</i>, or <i>running fifteen minutes late</i>. You\'ll see them under <b>Live updates</b> when you open that event.</p>' +
        '<p>It opens about an hour before the start and <b>closes when the event ends</b>. The updates aren\'t saved — they disappear with the event, so there\'s nothing to scroll back through afterwards.</p>' +
        '<p>Only the organiser can post; there\'s no replying, and you don\'t need an account to read. Updates are written by organisers rather than by us, so please double-check anything important with the venue.</p>' +
        '<p>Publishing your own event on Eventually? You get this for free — post updates from <b>My Events</b> while your event is running.</p></details>' : '') +
      '<details><summary>What is the eventually Host?</summary><p>Your live AI radio host. Two presenters talk you through what\'s on, with music playing underneath. It starts by itself after a short countdown when you arrive — press <b>pause</b> any time, and the speaker button turns the music on or off.</p>' +
        '<p>The host talks about <b>the place you\'re looking at</b>: your own area to begin with, then any spike you tap or city you search. When you\'re exploring somewhere else, the <b>My area</b> button (a small house on phones) brings the host and the globe back home. Tap the words under the host to read the full transcript.</p></details>' +
      '<details><summary>How do I use the calendar &amp; save events?</summary><p>Open <b>⋯ menu → Calendar &amp; Saved</b>. A small orange dot under a date means there are events near your location that day, matched to your interests — tap the date to see them. Tap the <b>bookmark</b> on any event to save it; saved days are marked with a bookmark on the calendar. (The <b>heart</b> is a like: it shows you enjoyed it, but doesn’t add it to your calendar.) A <b>“For you”</b> section suggests more nearby events you might like. You can choose your interests in your <b>Passport</b>.</p></details>' +
      '<details><summary>What do “Starts in” countdowns &amp; reminder emails mean?</summary><p>Upcoming events show a live <b>“Starts in”</b> countdown so you know exactly how long until they begin.</p>' +
        '<p>If you\'re signed in, we\'ll email you about events you\'ve saved: a <b>reminder</b> three days before and again two hours before, and a note if one is <b>cancelled, postponed or moved</b>. Both are on unless you turn them off. There\'s also an optional <b>weekly email</b> of what\'s on near you, which is off until you turn it on. You\'ll find all three under <b>Passport → Emails</b>, and every email has an unsubscribe link.</p></details>' +
      '<details><summary>What happens when I tap the event button? Is Eventually free?</summary><p>Eventually is <b>free</b> — browsing, saving, reminders and the AI host cost nothing. Each event links to its official source: <b>Get Tickets</b> for ticketed events (e.g. Ticketmaster) to buy there, or <b>View event</b> for free and community listings (like a university or library) to see details and register. You always book directly with the seller or organiser.</p>' +
        '<p>Some ticket links are partner links: if you buy through one, Eventually may earn a small commission. It costs you nothing extra, and it never changes which events we show.</p>' +
        '<p>Event details come from organisers and ticket sellers, not from Eventually, and we don\'t run the events ourselves — please check anything important with them before you go. See the <a href="terms.html#event-disclaimer" target="_blank" rel="noopener">event disclaimer</a> in our Terms.</p></details>' +
      '<details><summary>How does registering for an event work?</summary>' +
        '<p>Most events send you to the organiser\'s own booking page. Some organisers instead ask us to take registrations for them — on those you\'ll see a <b>Register</b> button on the event, and one tap is all it takes.</p>' +
        '<p>You need an account, because the organiser has to know who is coming: <b>your name and the email on your account are given to them</b> so they can plan and check you in at the door. Nobody else sees them — everyone else just sees how many people are registered. We\'ll email you a confirmation.</p>' +
        '<p>Registering is <b>free and it isn\'t a ticket</b> — Eventually doesn\'t take payment for these events. Changed your mind? Open the event and cancel; that frees your place for someone else.</p>' +
        '<p>Organising something? Choose <b>“Eventually collects registrations”</b> when you publish. You can set a limit on places, and you\'ll find your list — with a CSV download — under <b>My Events</b>.</p></details>' +
      (SHOW_TIMELINE ? '<details><summary>How do the dates &amp; timeline work?</summary><p>The bar along the bottom is a day scrubber. Drag it, or use the ‹ › day arrows, to move between days — the globe and results update to show what\'s on for that day. Tap <b>Today</b> to jump back to now.</p></details>' : '') +
      '<details><summary>How do I list my event?</summary><p>Tap <b>Add Event</b> at the bottom of the screen. That opens the organiser\'s page — <a href="publish.html">eventually-app.com/publish.html</a>, which you can bookmark. Add the details, find the place by searching its address or dropping a pin on the map, and add a photo if you like. You\'re asked to sign in when you publish, not before. Your first 10 events each year are free.</p>' +
        '<p>We <b>check every new event</b> before it appears on the globe, and we\'ll email you as soon as it\'s approved. A new or changed photo is checked the same way. The same page has a <b>Your Events</b> tab where you can see each event\'s status, edit it, take a copy for another date, or take it off the globe — and a <b>Your Venues</b> tab for the places you\'ve saved.</p>' +
        '<p>Want more attention for it? Tick <b>Ask us to feature this event</b> when you publish. Featured events get a ★ badge, a taller spike, and first place in their location\'s list. We review every request and email you our decision — featuring is free while we\'re in beta.</p></details>' +
      '<details><summary>What is Eventually Plus?</summary><p>An optional membership that\'s <b>coming soon</b>: advanced AI briefings and personal event picks, ad-free listening &amp; browsing, travel-aware city briefings, and early access to new features. Open <b>⋯ menu → Eventually Plus</b> to join the waitlist and we\'ll email you when it launches.</p></details>' +
      // Re-entry point for the first-run tour — the one place people look when they're stuck.
      '<button class="help-tour" type="button">↻ Show me around again</button>' +
      '<div class="help-legal"><a href="about.html" target="_blank" rel="noopener">About</a> · <a href="privacy.html" target="_blank" rel="noopener">Privacy Policy</a> · <a href="terms.html" target="_blank" rel="noopener">Terms of Service</a></div>' +
      // Visible build stamp — the only way to confirm which version a Home Screen
      // install is actually running without plugging the phone into a laptop.
      '<div class="help-build">Version ' + esc(window.EVENTUALLY_BUILD || 'dev') + '</div>' +
      '</div>', function (body) {
        const b = body.querySelector('.help-tour');
        if (b) b.addEventListener('click', function () {
          closeModal();
          // Slight delay so the modal is fully gone before the tour measures its targets.
          setTimeout(function () {
            if (window.EventuallyTour) window.EventuallyTour.start({
              onFinish: function () { track('tour_done'); if (aiHost && aiHost.toggle) aiHost.toggle(); }
            });
          }, 260);
        });
      });
  }
  // My Events used to be its own modal here. It is now a tab on publish.html, next to the
  // form that made those events and the allowance they spend — see goPublish('events').
  // Eventually Plus — its OWN Help-centre-style modal (blurred backdrop), not buried in Profile.
  function plusModalHTML() {
    const onList = !!((P.get().comms || {}).plusWaitlist);
    let feats, statusLine, fineLine = '', btnLabel, btnAct, btnDisabled = false;
    if (RT.plusComingSoon) {
      // First line chosen by the owner 2026-09-19 (option B) — Plus is meant to grow into the
      // advanced-AI tier. "& reminders" dropped: reminder emails are free for everyone now.
      feats = ['Advanced AI briefings & personal event picks', 'Ad-free listening & browsing', 'Travel-aware city briefings', 'Early access to new features'];
      statusLine = onList ? "We'll email you when Eventually Plus launches." : 'Eventually Plus is in the works. Join the waitlist to hear first.';
      btnLabel = onList ? "✓ You're on the waitlist" : 'Notify me at launch';
      btnAct = 'waitlist';
    } else {
      feats = RT.twoHost
        ? ['Ad-free listening & browsing', 'Advanced AI briefings & personal event picks (coming soon)', 'Priority access to new features']
        : ['Personalized daily briefings', 'Smart, interest-based recommendations', 'Travel-aware city briefings & reminders', 'Premium AI narration · ad-free'];
      const pb = plusButton(subState);
      btnLabel = pb.label; btnAct = pb.act; btnDisabled = (pb.act === 'none');
      statusLine = plusStatusLine(subState); fineLine = plusFineLine(subState);
    }
    return '<div class="plus-modal">' +
      '<div class="plus-hero">Your AI Event <b>Concierge</b>' +
        (RT.plusComingSoon ? '<span class="plus-soon">Coming soon</span>' : '') + '</div>' +
      '<ul class="plus-feats">' + feats.map(function (f) { return '<li>' + esc(f) + '</li>'; }).join('') + '</ul>' +
      (statusLine ? '<p class="plus-status">' + esc(statusLine) + '</p>' : '') +
      '<button class="plus-cta" data-act="' + btnAct + '"' + (btnDisabled ? ' disabled' : '') + '>' + esc(btnLabel) + '</button>' +
      (fineLine ? '<p class="plus-fine">' + esc(fineLine) + '</p>' : '') +
      '</div>';
  }
  function openPlus() {
    openModal('Eventually Plus', plusModalHTML(), function (body) {
      const btn = body.querySelector('.plus-cta');
      if (btn) btn.addEventListener('click', function () {
        const act = this.dataset.act;
        if (act === 'portal') { closeModal(); window.EventuallyBilling.openPortal(user && user.email); return; }
        if (act === 'cancel') { closeModal(); return cancelPlusFlow(); }
        if (act === 'resume') { closeModal(); return resumePlusFlow(); }
        if (act === 'none') return;
        goPlus();                       // waitlist / trial / buy — goPlus branches
      });
    });
  }
  // Re-render the Plus modal in place (e.g. after joining the waitlist).
  function refreshPlusModal() { if (modal.classList.contains('open') && modal.querySelector('.plus-modal')) openPlus(); }
  const SALES_EMAIL = 'info@eventually-app.com';
  function openContact() {
    /* Was: "Partner with Eventually — sponsorships, featured placements and ticketing."
       Two of those three aren't sold (featuring is free in beta; we don't sell tickets),
       and it buried the one thing nobody else offers: a line read aloud by the AI host
       in a single city's briefing. Local radio, targetable to one city. */
    openModal('Advertise on Eventually',
      '<p class="modal-lead">Your business, read aloud by the Eventually host in the briefing for your city.</p>' +
      '<p class="modal-body-text">People open Eventually to find something to do tonight — a gig, a talk, a market. ' +
      'The host tells them what\'s on nearby, and your message plays right after it, introduced as a sponsor. ' +
      'Choose one city or worldwide, set how often it runs, and we report exactly how many times it aired.</p>' +
      '<form class="contact-form">' +
        '<label>Name<input name="name" required></label>' +
        '<label>Email<input name="email" type="email" required></label>' +
        '<label>Which city?<input name="city" placeholder="Regina, Saskatoon…"></label>' +
        '<label>Tell us about your business<textarea name="msg" rows="3"></textarea></label>' +
        // Honeypot: hidden from people, irresistible to bots. Never shown, never focusable.
        '<input name="company" tabindex="-1" autocomplete="off" aria-hidden="true" style="display:none">' +
        '<button type="submit">Send enquiry</button>' +
        '<p class="modal-fine">Goes straight to ' + SALES_EMAIL + ' — we usually reply within two working days.</p>' +
      '</form>',
      function (body) {
        const form = body.querySelector('.contact-form');
        const btn = form.querySelector('button[type=submit]');
        const fine = form.querySelector('.modal-fine');
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          const cfg = window.EVENTUALLY_CONFIG || {};
          const base = (cfg.supabaseUrl || '').replace(/\/+$/, '');
          /* The city is folded into the message rather than sent as its own field:
             the contact function reads only name/email/message (+ the honeypot), so a
             `city` key would be accepted by the form and silently dropped before it
             ever reached the inbox. Same class of bug as the venue column and the
             contact-email field — collected, then thrown away. */
          const city = (form.city.value || '').trim();
          const msg = form.msg.value.trim();
          const payload = {
            name: form.name.value.trim(), email: form.email.value.trim(),
            message: (city ? 'City of interest: ' + city + '\n\n' : '') + msg,
            company: form.company.value
          };
          btn.disabled = true; btn.textContent = 'Sending…';
          // No endpoint configured → hand them their mail client rather than
          // pretending to send. Losing a sales lead silently is the one outcome
          // this form must never have.
          if (!base) { mailtoFallback(payload); return; }
          fetch(base + '/functions/v1/contact', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey || '' },
            body: JSON.stringify(payload)
          }).then(function (r) { return r.ok ? r.json() : { ok: false }; }, function () { return { ok: false }; })
            .then(function (r) {
              if (r && r.ok) {
                closeModal();
                window.EventuallyToast('Thanks — your enquiry is with our team. We\'ll be in touch by email.');
                return;
              }
              btn.disabled = false; btn.textContent = 'Send enquiry';
              fine.innerHTML = 'That didn\'t send. Please email <a href="mailto:' + SALES_EMAIL + '">' + SALES_EMAIL + '</a> directly.';
            });
        });
        function mailtoFallback(p) {
          const body2 = 'Name: ' + p.name + '\nWork email: ' + p.email + '\n\n' + p.message;
          location.href = 'mailto:' + SALES_EMAIL + '?subject=' + encodeURIComponent('Contact Sales — ' + p.name) +
            '&body=' + encodeURIComponent(body2);
          btn.disabled = false; btn.textContent = 'Send enquiry';
          fine.textContent = 'Opening your email app — if nothing happens, write to ' + SALES_EMAIL + '.';
        }
      });
  }

  /* ---------- accounts (Supabase Auth) ----------
     When configured, real sign-in drives `user`. On login we pull the account's
     profile + saved/liked/attended and migrate any anonymous localStorage data
     up once. When not configured, the mock auth flow above stays in charge. */
  function acctEnabled() { return !!(authReal && user); }
  let myEventIds = [];
  function markMine() { myEventIds.forEach(function (id) { const e = D.getById(id); if (e) e._mine = true; }); }
  function snap(e) {
    return e ? { title: e.name, city: e.city, category: e.category, lat: e.lat, lon: e.lon,
                 start: e.date && e.date.toISOString(), url: e.ticketUrl || null } : null;
  }
  function billingEnabled() { return !!(window.EventuallyBilling && window.EventuallyBilling.enabled); }
  function syncProfile() {
    if (!acctEnabled()) return;
    const p = P.get();
    const patch = { name: p.name, phone: p.phone, location: p.location, interests: p.interests,
                    notify: p.notify, language: p.language };
    // is_plus is NEVER written from the client — it's owned by the subscription RPCs
    // (start_trial / cancel / the paid webhook) so a user can't self-grant Plus.
    A.saveProfile(patch);
    // Columns from 20_profile_details.sql — saved in a SEPARATE update so that if
    // that migration hasn't been run yet, the missing-column error can't block the
    // core fields above.
    // contact_email is no longer written — the column stays for now, but nothing
    // reads it and the field is gone from the UI.
    A.saveProfile({ address: p.address, comms: p.comms });
  }
  // Copy shown on the sign-in modal when the user reaches it via an upgrade CTA,
  // so the prompt reads as "start Plus", not a generic sign-in.
  const PLUS_AUTH_REASON = 'Create an account or sign in to start Eventually Plus — your AI Event Concierge. We\'ll bring you right back.';
  /* ---------- Eventually Plus: subscription + free-trial flow ----------
     Effective Plus status is owned by the server (backend/33_subscriptions.sql).
     `subState` = the last my_subscription() result; the app derives every Plus
     affordance (ads off, premium voice, filter, the profile CTA) from it. Payment
     is abstracted: this code never calls a provider — the no-card trial runs via
     the RPCs, and paid checkout goes through the billing seam. */

  // Human-friendly "time left" from a seconds count (e.g. "2 days", "5 hours", "12 min").
  function humanRemaining(secs) {
    if (secs == null) return '';
    if (secs <= 0) return 'moments';
    const d = Math.floor(secs / 86400), h = Math.floor((secs % 86400) / 3600), m = Math.floor((secs % 3600) / 60);
    if (d >= 1) return d + ' day' + (d > 1 ? 's' : '') + (h ? ' ' + h + 'h' : '');
    if (h >= 1) return h + ' hour' + (h > 1 ? 's' : '') + (m ? ' ' + m + 'm' : '');
    return Math.max(1, m) + ' min';
  }
  // Header line under the greeting.
  function plusStateLabel(s) {
    if (!s) return P.get().plus ? 'Eventually Plus · active' : 'Free plan';
    switch (s.state) {
      case 'trial_active':    return 'Plus trial · ' + humanRemaining(s.seconds_remaining) + ' left';
      case 'trial_canceling': return 'Plus trial · ' + humanRemaining(s.seconds_remaining) + ' left · won\'t renew';
      case 'active':          return 'Eventually Plus · active';
      case 'canceling':       return 'Eventually Plus · active ' + humanRemaining(s.seconds_remaining) + ' more';
      case 'trial_expired':   return 'Free plan · trial ended';
      case 'expired':         return 'Free plan · Plus expired';
      case 'canceled':        return 'Free plan · canceled';
      default:                return 'Free plan';
    }
  }
  // The Plus panel CTA: { label, act }. act ∈ trial | cancel | resume | buy | demo | none.
  /* A PAID Stripe subscription is managed in Stripe's customer portal, NOT by our
     cancel/resume RPCs: those only change our database, and Stripe would go on
     charging the card. The no-card trial (provider 'none') keeps the in-app buttons. */
  function paidStripe(s) {
    return !!(s && s.provider === 'stripe' && (s.state === 'active' || s.state === 'canceling') &&
              window.EventuallyBilling && window.EventuallyBilling.hasPortal);
  }
  function plusButton(s) {
    if (paidStripe(s))           return { label: 'Manage billing', act: 'portal' };
    if (s && (s.state === 'trial_canceling' || s.state === 'canceling')) return { label: 'Resume Plus', act: 'resume' };
    if (s && s.is_plus)          return { label: 'Cancel Plus', act: 'cancel' };
    if (s && s.trial_available)  return { label: 'Start ' + (s.trial_days || 3) + '-day free trial', act: 'trial' };
    if (s && s.trial_used)       return billingEnabled() ? { label: 'Get Eventually Plus', act: 'buy' } : { label: 'Free trial already used', act: 'none' };
    if (!s)                      return { label: P.get().plus ? 'Cancel Plus (demo)' : 'Go Plus — $7/mo', act: 'demo' };  // RPCs not deployed
    return billingEnabled() ? { label: 'Get Eventually Plus', act: 'buy' } : { label: 'Go Plus — $7/mo', act: 'demo' };
  }
  // Supporting status line inside the Plus card.
  function plusStatusLine(s) {
    if (!s) return '';
    switch (s.state) {
      case 'trial_active':    return 'Your free trial is active — full concierge access. Cancel anytime before it ends.';
      case 'trial_canceling': return 'Your trial won\'t renew. You keep full access until it ends.';
      case 'active':          return 'Thanks for being on Plus — your AI Event Concierge is fully unlocked.';
      case 'canceling':       return 'Your plan won\'t renew. You keep access until the period ends.';
      case 'trial_expired':   return 'Your free trial has ended. Start Plus to keep personalized briefings and premium discovery.';
      case 'expired':         return 'Your Plus has expired. Renew to restore your concierge.';
      case 'canceled':        return 'Your Plus is canceled. Come back anytime.';
      default:                return s.trial_available ? (s.trial_message || '') : '';
    }
  }
  // Fine print under the CTA.
  function plusFineLine(s) {
    if (s && s.trial_available)  return 'No charge during your trial. Cancel anytime.';
    if (paidStripe(s))           return 'Cancel, change your card or see invoices in Manage billing (sign in with the email you paid with).';
    if (s && s.is_plus)          return billingEnabled() ? 'No charge during your trial. Cancel anytime.' : 'No payment is taken in this build.';
    if (!s || !billingEnabled()) return 'No payment is taken in this build.';
    return '';
  }

  // Push the effective status into the UI (P.plus mirror + monetization + panels + reminder).
  function applySub(s) {
    subState = s || null;
    if (s && typeof s.is_plus === 'boolean' && P.get().plus !== s.is_plus) P.setPlus(s.is_plus);
    applyMonetization(); renderMenuTrigger();
    if (profileEl.classList.contains('open')) renderProfile();
    scheduleTrialReminder(s);
  }
  /* BACK FROM STRIPE CHECKOUT. The Payment Link's after-payment URL is
     https://eventually-app.com/?plus=thanks. The webhook usually lands within seconds,
     so poll briefly until the account flips to Plus, then say so. The marker is read
     once and stripped from the address bar so a reload doesn't repeat it. */
  let _plusThanks = false;
  try {
    if (new URLSearchParams(location.search).get('plus') === 'thanks') {
      _plusThanks = true;
      const u = new URL(location.href); u.searchParams.delete('plus');
      history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
    }
  } catch (e) {}
  function pollPlusAfterCheckout() {
    if (!_plusThanks) return;
    _plusThanks = false;
    let tries = 0;
    setTimeout(function tick() {
      if (tries === 0) window.EventuallyToast('Thanks! Switching on Eventually Plus…', 6000);
      refreshSubscription().then(function (s) {
        if (s && s.is_plus) { window.EventuallyToast('Eventually Plus is on. Press ▶ for the full show.', 6000); return; }
        if (++tries < 10) setTimeout(tick, 3000);
        else window.EventuallyToast('Your payment is still being confirmed. If Plus isn\'t on in a few minutes, email info@eventually-app.com.', 9000);
      });
    }, 1500);
  }
  // Fetch the authoritative status (called after sign-in and on demand).
  function refreshSubscription() {
    if (!S || !acctEnabled()) { return Promise.resolve(null); }
    return S.getStatus().then(function (s) { applySub(s); maybeNotifyTrial(s); return s; });
  }

  // Upgrading to Plus ALWAYS requires a real account (every entry point funnels
  // through here). Once authed we pick the best path: no-card free trial → paid
  // checkout → (pre-deploy) demo toggle. Cancelling/resuming is handled separately.
  function goPlus() {
    // Plus is PARKED ("coming soon") → collect waitlist interest instead of upgrading.
    if (RT.plusComingSoon) { joinWaitlist(); return; }
    if (subState && subState.is_plus) { openPlus(); return; }   // already Plus → manage
    requireLogin(function () { beginUpgrade(); }, PLUS_AUTH_REASON);
  }
  // "Notify me" — records interest in a future Eventually Plus. Reuses the profile's
  // existing `comms` prefs (no new table); signed-in only (we need an email to notify).
  function joinWaitlist() {
    const already = (P.get().comms || {}).plusWaitlist;
    if (already) { window.EventuallyToast("You're on the Eventually Plus waitlist — we'll let you know."); return; }
    requireLogin(function () {
      const comms = Object.assign({}, P.get().comms || {}, { plusWaitlist: true });
      P.set({ comms: comms });
      if (acctEnabled()) A.saveProfile({ comms: comms });
      refreshProfile(); refreshPlusModal();
      window.EventuallyToast('🎉 You\'re on the Eventually Plus waitlist — we\'ll notify you at launch.');
    }, 'Sign in to join the Eventually Plus waitlist — we\'ll email you when it launches.');
  }
  function beginUpgrade() {
    // Re-check server truth now that we're authenticated.
    (S ? S.getStatus() : Promise.resolve(null)).then(function (s) {
      if (!s) {   // subscription RPCs not deployed yet → legacy demo toggle (still login-gated)
        P.setPlus(true); applyMonetization(); renderProfile(); renderMenuTrigger(); syncProfile();
        window.EventuallyToast('Welcome to Eventually Plus (demo).');
        return;
      }
      applySub(s);
      if (s.is_plus) { openPlus(); return; }
      // Test device: straight to the sandbox checkout. Starting the real trial here would
      // spend the owner's one trial and never reach the checkout being tested.
      if (s.trial_available && !billingTest()) { startTrialFlow(); return; }
      if (billingEnabled()) {
        window.EventuallyToast(billingTest() ? 'Opening Stripe TEST checkout (sandbox)…' : 'Opening secure checkout…');
        window.EventuallyBilling.startPlusCheckout({ id: user.id, email: user.email });
        return;
      }
      window.EventuallyToast(s.trial_used ? 'Your free trial has already been used.' : 'Eventually Plus is coming soon.');
      openPlus();
    });
  }
  function trialErr(reason) {
    switch (reason) {
      case 'trial_already_used': return 'You\'ve already used your free trial.';
      case 'trials_disabled':    return 'Free trials aren\'t available right now.';
      case 'campaign_ended':     return 'This trial promotion has ended.';
      case 'not_started':        return 'This trial promotion hasn\'t started yet.';
      case 'already_subscribed': return 'You\'re already on Eventually Plus.';
      default:                   return 'Could not start your trial — please try again.';
    }
  }
  function startTrialFlow() {
    window.EventuallyToast('Starting your free trial…');
    S.startTrial().then(function (res) {
      if (res && res.ok) {
        applySub(res);
        window.EventuallyToast('Your ' + (res.trial_days || 3) + '-day Eventually Plus trial is live — enjoy your AI Event Concierge.');
        openPlus();
      } else {
        window.EventuallyToast(trialErr(res && res.reason));
        refreshSubscription();
      }
    }).catch(function () { window.EventuallyToast('Could not start your trial — please try again.'); });
  }
  function cancelPlusFlow() {
    if (!S || !acctEnabled() || !subState) {   // demo fallback (RPCs not deployed)
      P.setPlus(false); applyMonetization(); renderProfile(); renderMenuTrigger();
      window.EventuallyToast('Eventually Plus cancelled (demo).');
      return;
    }
    const ending = subState.seconds_remaining ? humanRemaining(subState.seconds_remaining) : null;
    openModal('Cancel Eventually Plus',
      '<p class="modal-lead">You\'ll keep full Plus access' +
        (ending ? ' for the remaining <b>' + ending + '</b>' : ' until your period ends') +
        ', then move to the free plan. No charge either way.</p>' +
      '<div class="ps-actions"><button type="button" class="ps-skip" data-x="keep">Keep Plus</button>' +
      '<button type="button" class="ps-save cx-danger" data-x="cancel">Cancel Plus</button></div>',
      function (body) {
        body.querySelector('[data-x="keep"]').addEventListener('click', closeModal);
        body.querySelector('[data-x="cancel"]').addEventListener('click', function () {
          closeModal();
          S.cancel().then(function (res) {
            if (res && res.ok) {
              applySub(res);
              window.EventuallyToast('Your Plus won\'t renew' + (res.seconds_remaining ? ' — access continues for ' + humanRemaining(res.seconds_remaining) : '') + '.');
            } else { window.EventuallyToast('Could not cancel — please try again.'); }
          });
        });
      });
  }
  function resumePlusFlow() {
    if (!S) return;
    S.resume().then(function (res) {
      if (res && res.ok) { applySub(res); window.EventuallyToast('Welcome back — your Eventually Plus will continue.'); }
      else { window.EventuallyToast('Could not resume — please try again.'); }
    });
  }

  // In-app trial notices (once each): a nudge when the trial is ending soon, and a
  // note when it has ended. Keyed in localStorage so we don't nag on every load.
  function maybeNotifyTrial(s) {
    if (!s) return;
    const KEY = 'eventually.trialNotice.v1';
    let seen = {}; try { seen = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) {}
    function mark(k) { seen[k] = 1; try { localStorage.setItem(KEY, JSON.stringify(seen)); } catch (e) {} }
    const endKey = s.trial_end ? Math.floor(new Date(s.trial_end).getTime() / 3600000) : 0;
    if (s.state === 'trial_active' && s.seconds_remaining != null &&
        s.seconds_remaining <= (s.remind_hours_before || 24) * 3600) {
      const k = 'ending:' + endKey;
      if (!seen[k]) { mark(k); window.EventuallyToast('Your Eventually Plus trial ends in ' + humanRemaining(s.seconds_remaining) + '. Cancel anytime before then.'); }
    }
    if (s.state === 'trial_expired' && !seen['expired:' + endKey]) {
      mark('expired:' + endKey);
      window.EventuallyToast('Your Eventually Plus trial has ended. Start Plus to keep your AI Event Concierge.');
    }
  }
  // Local device reminder before the trial ends (in-session tier, like reminders.js):
  // arms a timer when within ~26h and Notification permission is granted.
  let _trialTimer = null;
  function scheduleTrialReminder(s) {
    if (_trialTimer) { clearTimeout(_trialTimer); _trialTimer = null; }
    if (!s || s.state !== 'trial_active' || !s.trial_end) return;
    if (!window.EventuallyReminders || !window.EventuallyReminders.permitted()) return;
    const fireAt = new Date(s.trial_end).getTime() - (s.remind_hours_before || 24) * 3600000;
    const delay = fireAt - Date.now();
    if (delay < -60000 || delay > 26 * 3600000) return;    // near-term only, while open
    const RKEY = 'eventually.trialReminder.fired';
    const stamp = String(Math.floor(new Date(s.trial_end).getTime() / 86400000));
    if (localStorage.getItem(RKEY) === stamp) return;
    _trialTimer = setTimeout(function () {
      try { localStorage.setItem(RKEY, stamp); } catch (e) {}
      try {
        if (navigator.serviceWorker && navigator.serviceWorker.ready) {
          navigator.serviceWorker.ready.then(function (reg) {
            reg.showNotification('Eventually Plus', { body: 'Your free trial ends soon — keep your AI Event Concierge by staying on Plus.', icon: 'assets/icon.svg', tag: 'trial-ending' });
          });
        } else { new Notification('Eventually Plus', { body: 'Your free trial ends soon.', icon: 'assets/icon.svg' }); }
      } catch (e) {}
    }, Math.max(0, delay));
  }
  // Featuring is settled where the event is published — on publish.html (src/publish.js),
  // which asks claim_free_feature for a Plus member's monthly allowance and otherwise opens
  // the one-off checkout. It used to live here because the publish form did.
  // One-time "complete your profile" step after first sign-in.
  function promptProfileSetup(pr) {
    const p = P.get();
    const nm = (pr && pr.name) || p.name || (user && user.name) || '';
    const cityVal = (p.location && p.location.city) || '';
    openModal('Complete your profile',
      '<form class="ps-form">' +
        '<label>Display name<input class="ps-name" value="' + esc(nm) + '" placeholder="Your name" required></label>' +
        '<label>City <span class="ps-opt">(optional)</span><input class="ps-city" value="' + esc(cityVal) + '" placeholder="e.g. Toronto" autocomplete="off"></label>' +
        '<label>Phone <span class="ps-opt">(optional, but encouraged)</span><input class="ps-phone" type="tel" placeholder="+1 555 123 4567"></label>' +
        '<p class="ps-fine">Your city tailors nearby events. Phone is optional and never shown publicly.</p>' +
        '<div class="ps-actions"><button type="button" class="ps-skip">Skip for now</button><button type="submit" class="ps-save">Save</button></div>' +
      '</form>',
      function (body) {
        function finish(extra) { A.saveProfile(Object.assign({ profile_completed: true }, extra || {})); closeModal(); }
        body.querySelector('.ps-skip').addEventListener('click', function () { finish(); });
        body.querySelector('.ps-form').addEventListener('submit', function (e) {
          e.preventDefault();
          const name = body.querySelector('.ps-name').value.trim() || nm || 'You';
          const phone = body.querySelector('.ps-phone').value.trim() || null;
          const cityStr = body.querySelector('.ps-city').value.trim();
          P.setName(name); renderMenuTrigger();
          const done = function () { finish({ name: name, phone: phone }); window.EventuallyToast('Profile saved.'); };
          if (cityStr && window.EventuallyGeo) {
            window.EventuallyGeo.forward(cityStr).then(function (res) {
              if (res) setLocation({ city: res.city || cityStr, lat: res.lat, lon: res.lon, source: 'manual' });
              done();
            }).catch(done);
          } else { done(); }
        });
      });
  }
  if (authReal) {
    A.onChange(function (u) {
      if (!u) {
        const was = user; user = null;
        // Plus is account-bound — never leave a cached Plus state active without a session.
        subState = null;
        if (P.get().plus) { P.setPlus(false); applyMonetization(); }
        renderMenuTrigger(); refreshProfile();
        if (was) window.EventuallyToast('Signed out.');
        return;
      }
      const meta = u.user_metadata || {};
      user = { id: u.id, email: u.email, provider: (u.app_metadata && u.app_metadata.provider) || 'email',
               name: meta.name || meta.full_name || (u.email || 'You').split('@')[0],
               // MEMBER SINCE on the Passport. Carried here because it is the only place
               // the raw Supabase user is in scope — nothing else in the app has it.
               since: u.created_at || null };
      closeAuth();
      // Load profile + saved/liked/attended together, then MERGE with any local
      // (anonymous) data — never overwrite local saves with an empty remote read.
      Promise.all([A.getProfile(), A.listUserEvents()]).then(function (res) {
        const pr = res[0], rows = res[1] || [];
        const rSaved = [], rAttended = [];
        rows.forEach(function (r) { if (r.action === 'save') rSaved.push(r.event_id); else if (r.action === 'attend') rAttended.push(r.event_id); });
        const local = P.get();
        const saved = Array.from(new Set(rSaved.concat(local.saved || [])));
        const attended = Array.from(new Set(rAttended.concat(local.attended || [])));
        if (pr) P.set({ name: user.name,
                        phone: (pr.phone != null) ? pr.phone : local.phone,
                        contactEmail: (pr.contact_email != null) ? pr.contact_email : local.contactEmail,
                        address: pr.address || local.address,
                        comms: pr.comms || local.comms,
                        interests: (pr.interests && pr.interests.length) ? pr.interests : local.interests,
                        location: pr.location || local.location, plus: !!pr.is_plus,
                        notify: !!pr.notify, language: pr.language || local.language });
        else P.setName(user.name);
        P.set({ saved: saved, attended: attended });
        // Push any local-only items up to the account (so they survive the next login).
        saved.filter(function (id) { return rSaved.indexOf(id) < 0; })
             .forEach(function (id) { A.setUserEvent('save', id, snap(D.getById(id)), true); });
        attended.filter(function (id) { return rAttended.indexOf(id) < 0; })
                .forEach(function (id) { A.setUserEvent('attend', id, snap(D.getById(id)), true); });
        if (!pr) syncProfile();   // create/fill the profile row from local data
        if (A.myEvents) A.myEvents().then(function (rows) { myEventIds = (rows || []).map(function (r) { return r.event_id; }); markMine(); });
        renderMenuTrigger(); renderLocChip(); applyMonetization(); refreshMarkers(); refreshProfile();
        syncReminders();                  // saved list changed after sign-in
        refreshSubscription();            // authoritative Plus/trial state (overrides the is_plus mirror)
        if (eventEl.classList.contains('open') && activeEventId) openEvent(activeEventId);
        else tryPendingEvent();                 // signed in on another page → back to their event
        if (place.classList.contains('open')) rerenderPlace();
        window.EventuallyToast('Signed in' + (user.name ? ' — welcome, ' + user.name + '.' : '.'));
        if (pendingAction) { const a = pendingAction; pendingAction = null; a(); }
        pollPlusAfterCheckout();          // back from Stripe checkout (?plus=thanks)
        // First-time users: ask for display name / city / phone (once).
        // Only when the column exists AND is false (avoids prompting before the
        // 07_profile_fields.sql migration is run).
        if (pr && pr.profile_completed === false) promptProfileSetup(pr);
      }).catch(function (err) { console.warn('[auth] load failed', err); renderMenuTrigger(); });
    });
  }

  /* ---------- live data (Supabase) ----------
     The globe starts empty with a small "Loading live events…" hint, fetches the
     real events, and populates once. If the load fails it SAYS SO and keeps
     retrying. It used to fall back to a built-in demo world so the globe was
     "never empty" — which meant showing made-up events as real. Removed 2026-09-10. */
  function setGlobeLoading(on, problem) {
    const el = document.getElementById('globe-loading');
    if (!el) return;
    el.classList.toggle('show', !!on);
    el.innerHTML = '<span class="gl-dots"><i></i><i></i><i></i></span> ' +
      (problem ? 'Couldn’t load events — retrying…' : 'Loading live events…');
  }
  // Retry with growing gaps (5 s, 10 s, 20 s, 40 s, then every 60 s), and at once when
  // the connection comes back. Stops for good as soon as events have arrived.
  let _liveLoaded = false, _liveRetryTimer = null, _liveRetries = 0;
  function retryLiveLoad() {
    clearTimeout(_liveRetryTimer);
    if (_liveLoaded) return;
    window.EventuallyAPI.boot().then(function (ok) { if (!ok && !_liveLoaded) scheduleLiveRetry(); });
  }
  function scheduleLiveRetry() {
    clearTimeout(_liveRetryTimer);
    const wait = Math.min(60000, 5000 * Math.pow(2, _liveRetries++));
    _liveRetryTimer = setTimeout(retryLiveLoad, wait);
  }
  if (window.EventuallyAPI && window.EventuallyAPI.config.remote) {
    // Admin-configured sponsors for the Host bar (Admin → Sponsors). None → the Host
    // never mentions a sponsor (the old hardcoded demo brands were removed).
    if (window.EventuallyAPI.getSponsors && M.setSponsors) {
      window.EventuallyAPI.getSponsors().then(function (list) { M.setSponsors(list); }).catch(function () {});
    }
    // Pull admin-tunable runtime config (spike budget, ad/host toggles…).
    if (window.EventuallyAPI.getConfig) {
      window.EventuallyAPI.getConfig().then(function (cfg) {
        if (!cfg) return;
        if (cfg.spikes) RT.spikes = Object.assign({}, RT.spikes, cfg.spikes);
        if (typeof cfg.maxClusters === 'number') RT.maxClusters = cfg.maxClusters;
        // Admin-tunable globe time window (days). boot() already waited for this same config
        // and loaded the globe with it, so there is no second whole-world fetch here — that
        // re-fetch doubled the heaviest call per visitor and helped push events_in_view into
        // its timeout. This only widens the scrubber to match.
        if (typeof cfg.windowDays === 'number' && cfg.windowDays > 0 && window.EventuallyAPI.setWindowDays) {
          window.EventuallyAPI.setWindowDays(cfg.windowDays);
          if (timeline && timeline.setMaxDays) timeline.setMaxDays(cfg.windowDays);   // let the scrubber reach the full window
        }
        if (typeof cfg.adsEnabled === 'boolean') RT.adsEnabled = cfg.adsEnabled;
        if (typeof cfg.hostEnabled === 'boolean') RT.hostEnabled = cfg.hostEnabled;
        if (cfg.hostLines) RT.hostLines = cfg.hostLines;
        if (cfg.hostVoice) RT.hostVoice = Object.assign({}, RT.hostVoice, cfg.hostVoice);
        if (cfg.pinnedLocations) RT.pinned = cfg.pinnedLocations;
        if (cfg.hiddenCities) RT.hiddenCities = cfg.hiddenCities;
        if (cfg.hiddenEvents) RT.hiddenEvents = cfg.hiddenEvents;
        // Admin can disable the free daily briefing → the show skips the briefing segment.
        if (cfg.dailyBriefing && aiHost.setDailyBriefingEnabled) {
          aiHost.setDailyBriefingEnabled(cfg.dailyBriefing.enabled !== false);
        }
        // Two-host conversation mode (Fish). When on, the show is ONE cached two-host
        // conversation for EVERYONE (free + Plus), fetched with the anon key.
        RT.twoHost = !!(cfg.aiHost && cfg.aiHost.hostMode === 'two');
        // Admin can re-enable Plus later by setting plus.comingSoon = false.
        if (cfg.plus && typeof cfg.plus.comingSoon === 'boolean') RT.plusComingSoon = cfg.plus.comingSoon;
        if (billingTest()) RT.plusComingSoon = false;              // Stripe test device (billing.js)
        RT.plusOnlyShow = !!(cfg.plus && cfg.plus.showPlusOnly === true);
        RT.trialDays = (cfg.trial && cfg.trial.enabled !== false && cfg.trial.days > 0) ? cfg.trial.days : null;
        if (cfg.publishing) RT.publishing = cfg.publishing;      // limits + contact email for the publishing wall
        if (aiHost.setTwoHost) aiHost.setTwoHost(RT.twoHost, {
          h1: (cfg.aiHost && cfg.aiHost.host1 && cfg.aiHost.host1.name) || 'Ethan',
          h2: (cfg.aiHost && cfg.aiHost.host2 && cfg.aiHost.host2.name) || 'Sarah'
        });
        applyHidden();
        refreshMarkers(); applyMonetization();
      });
    }
    globe.setClusters([]);            // start clean; markers arrive with the live data
    refreshMarkers();
    setGlobeLoading(true);
    window.EventuallyAPI.onData(function (events) {
      D.replaceAll(events);
      markMine();
      globe.setClusters(D.getClusters());
      refreshMarkers();
      updateStats();
      rerenderPlace();
      if (timeline && timeline._drawSpark) timeline._drawSpark();
      _liveLoaded = true; clearTimeout(_liveRetryTimer);
      setGlobeLoading(false);
      pruneSaved();                     // drop finished/ghost saved events → correct badge count
      syncReminders();                  // saved events are now resolvable → (re)schedule
      launchSignature();                // real data in → accurate "near you" count
      introLine();                      // and the one line that says what this is
      openDeepLink();                   // ?city= / ?publish= from a city page
      tryPendingEvent();                // signed in on the way back → reopen their event
    });
    window.EventuallyAPI.boot().then(function (ok) {
      if (ok || _liveLoaded) { setGlobeLoading(false); return; }
      // Nothing to show: say so plainly, keep the globe empty, and keep trying.
      setGlobeLoading(true, true);
      scheduleLiveRetry();
    });
    window.addEventListener('online', function () { if (!_liveLoaded) retryLiveLoad(); });
  }

  /* ---------- signature opening (brand launch moment) ----------
     Shown once per session (the module guards). Fired from the data-ready points
     so the live "near you" count is real; a timeout is the safety net if data is
     slow/unavailable. Plus members see it without the upsell. */
  /* The one-line explanation under the search bar. Shown once, to a first-time
     visitor, and gone the moment they do anything at all.
     🔑 WHY IT IS NOT PERMANENT: a visitor asks "what is this" exactly once, so a
     standing band would cost every returning user screen space for ever to answer a
     question they no longer have. It also fades rather than vanishing, so dismissing
     it does not read as something breaking.
     ⚠️ ANY interaction dismisses it — a tap, a drag of the globe, a key, a scroll.
     A line that needs its own close button is a line that is in the way. */
  function introLine() {
    const el = document.getElementById('intro-line');
    if (!el) return;
    let seen = false;
    try { seen = localStorage.getItem('eventually.intro.seen') === '1'; } catch (e) {}
    if (seen) return;
    /* POSITION IT FROM THE MEASURED BAR, not a guessed offset. The top bar's height
       changes with the safe-area inset and again when the search wraps to its own row
       on a phone — a hard-coded `top` was already overlapping it at 760px. The CSS
       value stays as the pre-measurement fallback. */
    const place = function () {
      const bar = document.querySelector('.topbar');
      if (bar) el.style.top = Math.round(bar.getBoundingClientRect().bottom + 10) + 'px';
    };

    /* 🔴 QUEUE BEHIND THE SPLASH *AND* THE TOUR, AND DO NOT LISTEN UNTIL THE LINE IS UP.
       Two things went wrong before this:
       1. The dismiss listeners were attached immediately, so the tap on the splash's own
          "Tap to enter" button killed the line before it had ever been shown — it was
          gone within ten seconds of every load and the visitor it exists for never saw
          it. Nothing listens now until after the fade-in.
       2. A first-time visitor also gets the 4-step TOUR (startTourIfNew, fired from the
          splash's onDone), which is a full-screen overlay. A line underneath it would
          have been two explanations competing. So hold while `.tour` is up — if the
          tour ran, it did the explaining and this is only for whoever skipped it.
       ⚠️ The cap matters: without it a tour left open for ever would leave a timer
       polling for ever. */
    let tries = 0;
    const start = function () {
      if ((document.querySelector('.signature') || document.querySelector('.tour')) && tries++ < 240) {
        setTimeout(start, 250); return;
      }
      el.hidden = false;
      place();
      window.addEventListener('resize', place);
      setTimeout(function () {
        el.classList.add('in');
        ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (n) {
          window.addEventListener(n, done, true);
        });
        setTimeout(done, 15000);     // or it simply goes, if they read it and did nothing
      }, 600);
    };
    const done = function () {
      el.classList.remove('in');
      setTimeout(function () { el.hidden = true; }, 400);
      try { localStorage.setItem('eventually.intro.seen', '1'); } catch (e) {}
      window.removeEventListener('resize', place);
      ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (n) {
        window.removeEventListener(n, done, true);
      });
    };
    start();
  }

  function launchSignature() {
    if (!window.EventuallySignature) return;
    /* 🔴 THE SPLASH HAD THE SAME CAP BUG THE HEADER DID. This counted the LOADED set,
       which tops out at 3,000, and the line read "3,000 events happening around the
       world today" — understating ~53,000 by a factor of twenty, on the very first
       screen anyone sees. The snapshot's real figure is used when it is there; the
       loaded count is only a fallback, and the wording is honest either way (see
       signature.js, which no longer says "today" for the worldwide line). */
    const loadedLive = D.getEvents().filter(function (e) {
      const t = D.typeForDate(e, selectedDate); return t === 'live' || t === 'upcoming';
    }).length;
    const world = (window.EventuallyAPI && window.EventuallyAPI.worldTotal) ? window.EventuallyAPI.worldTotal() : null;
    const live = (world && world > loadedLive) ? world : loadedLive;
    // `isPlus` here also SUPPRESSES the splash upsell (visual + spoken). While Plus is
    // parked as "coming soon", suppress the upsell entirely rather than pitch it.
    const isPlus = !!((subState && subState.is_plus) || P.get().plus || RT.plusComingSoon);
    window.EventuallySignature.play({
      nearCount: nearCount(),
      totalCount: live,
      isPlus: isPlus,
      onUpgrade: goPlus,
      // Spoken brand welcome — FIXED cached-ElevenLabs lines (no dynamic count, so
      // each clip is synthesized once ever). Plus members skip the upsell line.
      getVoice: function () {
        if (!window.EventuallyHostVoice || !window.EventuallyHostVoice.getOpening) return null;
        return window.EventuallyHostVoice.getOpening({ lang: P.get().language || 'en', plus: isPlus });
      },
      // The splash greets, then the tour teaches — one continuous introduction with no
      // moment where a first-timer is left staring at an unexplained globe.
      onDone: function () { autoHost.splashDone = true; autoHost.tour = startTourIfNew(); introFinished(); },
      onVoiceDone: function () { autoHost.voiceDone = true; introFinished(); }
    });
  }
  // FIRST-RUN TOUR. Four coach marks over the real UI (see src/tour.js). Its final button
  // starts the Host: that click is a genuine user gesture, which is the only way browsers
  // will let audio play — so onboarding ends by playing the thing it just described.
  // Returns true if the tour started.
  function startTourIfNew() {
    if (!window.EventuallyTour) return false;
    return !!window.EventuallyTour.maybeStart({
      onFinish: function () { track('tour_done'); if (aiHost && aiHost.toggle) aiHost.toggle(); }
    });
  }

  /* ---------- Host auto-start (returning visitors) ----------
     After the welcome, the Host starts by itself behind a visible, cancellable
     "Host starting in 5…" note. Browsers only allow sound after a tap, so it hangs off
     one: the intro's "Tap to enter" (the count starts once the welcome has finished), or,
     when the intro is off or already seen this session, the visitor's first tap anywhere.
     First-timers are left to the tour, which ends by starting the Host itself. At most
     once per visit; it waits out the intro, the tour and any open dialog; never if the
     Host is already on. Pausing only affects the current visit (owner's choice). */
  const autoHost = { armed: true, primed: false, splashDone: false, voiceDone: false, tour: false };
  function overlayOpen() {
    // (The publish form used to be checked here too. It is a separate page now, so if it
    // is open the globe isn't running at all.)
    return !!(document.getElementById('signature') || document.querySelector('.tour') ||
      (modal && modal.classList.contains('open')) || (authEl && authEl.classList.contains('open')));
  }
  /* AUDIO UNLOCK — the root cause of the Safari failures since the auto-start (v189).
     ⚠️ This used to run ONCE, on `pointerdown`. iPhone Safari does NOT treat pointerdown
     (or touchstart) as a user gesture for audio — WebKit honours only touchend and click.
     Chrome does accept pointerdown, which is exactly why Android worked and iPhone did not.
     So on Safari the single attempt ran inside an event Safari rejects, was marked done,
     and never ran again; the countdown then started the music from a TIMER and Safari
     refused it. Pause → Play "fixed" it only because that button is a click.
     Before the auto-start, audio only ever began from that click, so this never showed.

     Now: tried on pointerdown (Chrome), touchend and click (Safari), on EVERY gesture,
     until both the voice and the music bed report that a play genuinely resolved. The
     listeners then remove themselves. Each prime guards itself against interrupting
     anything already playing, so repeating it is harmless. */
  /* ON-SCREEN AUDIO DIAGNOSTICS — turn on with ?audiodebug=1, off with ?audiodebug=0.
     Audio problems that only happen on a real iPhone can't be seen from a desktop, and
     reading Safari's console needs a Mac. This shows, on the phone itself, what the unlock
     and playback actually did, so a screenshot answers the question.
     ⚠️ pointer-events: none — it must never intercept a tap, or it would change the very
     behaviour it is there to observe. Remembered on the device until turned off. */
  (function installAudioDebug() {
    let on = false;
    try {
      const q = new URLSearchParams(location.search).get('audiodebug');
      if (q === '1') localStorage.setItem('eventually.audiodebug', '1');
      if (q === '0') localStorage.removeItem('eventually.audiodebug');
      on = localStorage.getItem('eventually.audiodebug') === '1';
    } catch (e) {}
    if (!on) return;
    const box = document.createElement('div');
    box.setAttribute('aria-hidden', 'true');
    box.style.cssText = 'position:fixed;left:6px;right:6px;top:calc(env(safe-area-inset-top,0px) + 64px);z-index:2147483647;' +
      'pointer-events:none;background:rgba(20,16,12,.86);color:#f3ead9;font:10.5px/1.35 ui-monospace,Menlo,Consolas,monospace;' +
      'padding:7px 8px;border-radius:8px;white-space:pre-wrap;word-break:break-word;max-height:46vh;overflow:hidden';
    const status = document.createElement('div');
    status.style.cssText = 'color:#f0a24a;margin-bottom:4px';
    const lines = document.createElement('div');
    box.appendChild(status); box.appendChild(lines);
    const log = [];
    const t0 = Date.now();
    window.__eaLog = function (msg) {
      log.push(((Date.now() - t0) / 1000).toFixed(1) + 's ' + msg);
      while (log.length > 16) log.shift();
      lines.textContent = log.join('\n');
    };
    function paint() {
      let h = {}, m = {};
      try { h = aiHost.audioState ? aiHost.audioState() : {}; } catch (e) {}
      try { m = { ctx: music.ctx ? music.ctx.state : 'none', on: !!music.on, unlocked: !!music._unlocked,
                  el: music.audioEl ? (music.audioEl.paused ? 'paused' : 'playing') : 'none' }; } catch (e) {}
      status.textContent = 'AUDIO ' + (window.EVENTUALLY_BUILD || '?') + ' · ' +
        (/iPhone|iPad|iPod/.test(navigator.userAgent) ? 'iOS' : /Android/.test(navigator.userAgent) ? 'Android' : 'desktop') + '\n' +
        'voice ctx=' + h.voiceCtx + ' unlocked=' + h.voiceUnlocked + ' buffer=' + h.bufferMode + '\n' +
        'music ctx=' + m.ctx + ' unlocked=' + m.unlocked + ' on=' + m.on + ' el=' + m.el + '\n' +
        'host speaking=' + h.speaking + ' hold=' + h.musicHold + ' clip=' + h.clipPlaying;
    }
    const mount = function () { if (document.body && !box.parentNode) document.body.appendChild(box); paint(); };
    if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
    setInterval(paint, 500);
    window.__eaLog('diagnostics on — tap anywhere, then watch');
  })();

  function audioReady() {
    return !!(aiHost && aiHost._audioUnlocked && music && music._unlocked);
  }
  function primeHostAudio(evType) {
    if (audioReady()) return;
    try { if (window.__eaLog) window.__eaLog('prime attempt on ' + (evType || '?')); } catch (e) {}
    try { if (aiHost.primeAudio) aiHost.primeAudio(); } catch (e) {}
    try { if (music.prime) music.prime(); } catch (e) {}
  }
  const UNLOCK_EVENTS = ['pointerdown', 'touchend', 'click'];
  function onUnlockGesture(e) {
    if (audioReady()) {
      UNLOCK_EVENTS.forEach(function (t) { document.removeEventListener(t, onUnlockGesture, true); });
      try { if (window.__eaLog) window.__eaLog('audio unlocked — gesture listeners removed'); } catch (e2) {}
      return;
    }
    primeHostAudio(e && e.type);
  }
  UNLOCK_EVENTS.forEach(function (t) { document.addEventListener(t, onUnlockGesture, true); });
  function scheduleAutoStart() {
    if (!autoHost.armed) return;
    autoHost.armed = false;
    if (!aiHost.autoStart || (aiHost.isActive && aiHost.isActive())) return;
    aiHost.autoStart(5, function () { return !overlayOpen(); }, function () {
      const pr = P.get();
      track('host_autostart', (pr.location && pr.location.city) || null);   // kept apart from 'host_play' (a pressed Play)
    });
  }
  function introFinished() {
    if (autoHost.splashDone && autoHost.voiceDone && !autoHost.tour) scheduleAutoStart();
  }
  document.addEventListener('pointerdown', function onFirstTaps(e) {
    if (!autoHost.armed) { document.removeEventListener('pointerdown', onFirstTaps, true); return; }
    // (Unlocking is no longer done here — see onUnlockGesture above. This listener only
    // decides WHEN to schedule the auto-start.)
    const t = e.target;
    // The intro, the tour and the Play button each handle themselves.
    if (t && t.closest && (t.closest('#signature') || t.closest('.tour') || t.closest('#ai-host'))) return;
    if (document.getElementById('signature') || document.querySelector('.tour')) return;
    const S = window.EventuallySignature;
    if (S && S.isVoicePlaying && S.isVoicePlaying()) return;   // welcome still speaking → introFinished starts it
    scheduleAutoStart();
  }, true);
  // Let the tour hold the globe still while it points at it — a target that drifts away
  // mid-sentence is worse than no highlight. `spin` is a plain property on the instance.
  window.EventuallyTourHooks = {
    pauseSpin: function () { try { if (globe) globe.spin = 0; } catch (e) {} }
  };
  setTimeout(launchSignature, 2200);   // safety net (deduped by the module's once-per-session guard)

  /* Did anyone actually press Play? The AI host is the most expensive thing in
     the product and this is the only number that justifies it. Delegated rather
     than bound inside aihost.js, so the host module stays unaware of analytics. */
  document.addEventListener('click', function (e) {
    if (e.target && e.target.closest && e.target.closest('.ah-play')) {
      const pr = P.get();
      track('host_play', (pr.location && pr.location.city) || null);
    }
  }, true);

  /* ---------- PWA service worker + update flow ----------
     The bug this solves: a Home Screen PWA is usually RESUMED, not cold-started.
     Nothing navigates, so the browser never re-checks sw.js, so a device could
     sit on a months-old build indefinitely while the same URL in Safari or
     Chrome showed the current one. Registering and walking away is enough for a
     tab; it is not enough for an installed app.

     So: check for a new worker whenever the app comes back to the foreground,
     and when one is ready, swap to it and reload — but only at a moment where a
     reload costs the user nothing. */
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    (function () {
      const BUILD = window.EVENTUALLY_BUILD || 'dev';
      let reloading = false;
      let pendingWorker = null;

      // A reload loop would be worse than a stale build — the app would be
      // unusable rather than merely old. If we've reloaded twice for updates in
      // the last two minutes, something is wrong (a half-deployed build, a
      // worker that can't activate); stop reloading and let the user drive.
      function loopGuard() {
        let hist = [];
        try { hist = JSON.parse(sessionStorage.getItem('eventually.swReloads') || '[]'); } catch (e) {}
        const now = Date.now();
        hist = hist.filter(function (t) { return now - t < 120000; });
        if (hist.length >= 2) return false;
        hist.push(now);
        try { sessionStorage.setItem('eventually.swReloads', JSON.stringify(hist)); } catch (e) {}
        return true;
      }

      // Reloading mid-briefing would cut the host off in the middle of a
      // sentence, and reloading under a modal would throw away whatever the user
      // was typing. Neither is worth doing silently for a version bump.
      function safeToReload() {
        try {
          if (aiHost && aiHost.isActive && aiHost.isActive()) return false;
          if (modal && modal.classList.contains('open')) return false;
        } catch (e) {}
        return true;
      }

      function applyUpdate(worker) {
        if (!worker || reloading) return;
        if (!loopGuard()) { offerManual(); return; }
        reloading = true;
        worker.postMessage({ type: 'SKIP_WAITING' });
        // If the worker never takes control (older iOS has been flaky here),
        // don't leave the user stranded on the old build with no way forward.
        setTimeout(function () { if (reloading) location.reload(); }, 6000);
      }

      function offerManual() {
        window.EventuallyToast('A new version is ready — reopen Eventually to update.', 6000);
      }

      // Ready, but the moment isn't right. Wait for the host to stop / the modal
      // to close rather than interrupting, then swap.
      let waitTimer = null;
      function swapWhenIdle(worker) {
        pendingWorker = worker;
        if (waitTimer) return;
        waitTimer = setInterval(function () {
          if (!pendingWorker) { clearInterval(waitTimer); waitTimer = null; return; }
          if (safeToReload()) {
            clearInterval(waitTimer); waitTimer = null;
            applyUpdate(pendingWorker); pendingWorker = null;
          }
        }, 3000);
      }

      function onReady(worker) {
        // No controller means this is the FIRST install on this device. The page
        // is already running the code this worker just cached, so reloading would
        // be a pointless flash.
        if (!navigator.serviceWorker.controller) return;
        if (safeToReload()) applyUpdate(worker); else swapWhenIdle(worker);
      }

      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (!reloading) return;      // another tab updated; don't yank this one
        location.reload();
      });

      // updateViaCache:'none' makes the browser bypass its HTTP cache when it
      // re-checks sw.js. GitHub Pages sends Cache-Control: max-age=600 on it, so
      // without this every update check in the ten minutes after a deploy could
      // be answered from cache and conclude, wrongly, that nothing changed.
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(function (reg) {
        if (reg.waiting) onReady(reg.waiting);
        reg.addEventListener('updatefound', function () {
          const w = reg.installing;
          if (!w) return;
          w.addEventListener('statechange', function () {
            if (w.state === 'installed') onReady(w);
          });
        });

        let lastCheck = 0;
        function check() {
          if (Date.now() - lastCheck < 45000) return;   // don't hammer on every focus flicker
          lastCheck = Date.now();
          reg.update().catch(function () {});
        }
        check();
        // The resume path — this is the one that fixes the Home Screen icon.
        document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
        window.addEventListener('focus', check);
        window.addEventListener('pageshow', function (e) { if (e.persisted) check(); });

        /* Belt and braces. If the worker route stalls for any reason, the app can
           still tell it is out of date on its own: version.json is never cached,
           so a mismatch against this build's stamp is proof a newer deploy is
           live. We only surface it if the worker hasn't already handled things. */
        function beacon() {
          if (reloading || BUILD === 'dev') return;
          fetch('version.json?t=' + Date.now(), { cache: 'no-store' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (v) {
              if (!v || !v.build || v.build === BUILD) return;
              reg.update().catch(function () {});
              setTimeout(function () { if (!reloading) offerManual(); }, 10000);
            })
            .catch(function () {});
        }
        setTimeout(beacon, 4000);
        document.addEventListener('visibilitychange', function () { if (!document.hidden) setTimeout(beacon, 1500); });
      }).catch(function () {});
    })();
  }
})();
