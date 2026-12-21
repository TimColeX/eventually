/* Eventually — SWIPE-UP EVENT CARDS (the new design, TEST ONLY, behind the switch).
 *
 * Design: the "Eventually swipe-up cards concept" canvas (owner, 2026-12-20).
 *   • Tap a spike → the spike's dot grows into a card that stops HALF-WAY (the peek),
 *     while the globe stays centred behind it.
 *   • Swipe up (or tap the picture) → the full card. Swipe up again → the next event
 *     here, like a feed. Drag the card's header down → back to the peek / closed.
 *   • Swipe the picture left → the details slide (date, place, tickets, "All details").
 *   • The circled house in the play bar closes it (wired in app.js).
 *
 * 🔒 THE SWITCH. This file is loaded for everyone but does NOTHING until app.js calls
 * init(), and app.js only does that when <html> carries `.ui-cards` — set by the inline
 * script in index.html from `?ui=cards` (which /test/ sends you to). `?ui=classic`
 * turns it off again. Everyone else keeps today's app, untouched.
 *
 * It knows nothing about events, accounts or tickets itself: app.js hands it a small
 * set of helpers (view, actionsHTML, onAction, openDetails …) so likes, saves, ticket
 * links and sign-in prompts behave EXACTLY as they do in the current event panel. */
(function () {
  'use strict';

  const CAP = 50;                         // cards rendered per place (the rest: "All details" list)
  const PEEK = 0.45;                      // the peek's top edge, as a share of the screen height
  const RM = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  function reduced() { return !!(RM && RM.matches); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  let H = null;                           // helpers from app.js
  let root, sheet, feed, grab, ghost;
  let state = 'closed';                   // closed | peek | full
  let list = [], key = null, closeTimer = null;
  let drag = null, justDragged = false;

  /* ---------- geometry ---------- */
  function vh() { return window.innerHeight; }
  // The full card stops under the top bar, so search and the menu keep working.
  function topPx() { return Math.max(8, Math.round(H && H.topInset ? H.topInset() : 70) + 6); }
  function peekY() { return Math.max(0, Math.round(vh() * PEEK) - topPx()); }
  function yFor(s) { return s === 'full' ? 0 : (s === 'peek' ? peekY() : vh()); }
  function setY(y, animate) {
    sheet.style.transition = animate && !reduced() ? 'transform .5s cubic-bezier(.2,.8,.2,1)' : 'none';
    sheet.style.transform = 'translate3d(0,' + y + 'px,0)';
  }
  function curY() {
    const m = /translate3d\(0px?,\s*(-?[\d.]+)px/.exec(sheet.style.transform || '');
    return m ? +m[1] : yFor(state);
  }
  function layout() {
    const top = topPx();
    sheet.style.top = top + 'px';
    sheet.style.height = (vh() - top) + 'px';
    // The visible card area: the sheet minus the grab strip and the play bar that floats over it.
    const feedH = Math.max(320, vh() - top - 22 - 92);
    root.style.setProperty('--feed-h', feedH + 'px');
  }

  /* The globe STAYS PUT behind the card (owner, 2026-12-21). It used to slide up so the
     tapped spike stayed in view; on a phone that read as the whole screen lurching. */

  /* ---------- the little map on the details slide ----------
     OpenStreetMap tiles, drawn as a few <img>s centred on the venue — no map library,
     no key. Loaded only when someone actually opens the details slide.
     ⚠️ OSM's tile servers are for light use; before this design goes to everyone,
     move to a tile provider with an account (MapTiler / Stadia) — one URL below. */
  const MAP_Z = 15, TILE = 256;
  function tileUrl(x, y) { return 'https://tile.openstreetmap.org/' + MAP_Z + '/' + x + '/' + y + '.png'; }
  function mapTilesHTML(lat, lon) {
    const n = Math.pow(2, MAP_Z), r = lat * Math.PI / 180;
    const px = (lon + 180) / 360 * n * TILE;
    const py = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n * TILE;
    // Enough tiles to cover a 480 × 150 box around the point, whatever the card's width.
    const x0 = Math.floor((px - 240) / TILE), x1 = Math.floor((px + 240) / TILE);
    const y0 = Math.floor((py - 75) / TILE), y1 = Math.floor((py + 75) / TILE);
    let h = '';
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        if (y < 0 || y >= n) continue;
        const wx = ((x % n) + n) % n;
        h += '<img src="' + tileUrl(wx, y) + '" alt="" draggable="false" decoding="async" style="left:' +
          Math.round(x * TILE - px) + 'px;top:' + Math.round(y * TILE - py) + 'px">';
      }
    }
    return h;
  }
  function mapHTML(v) {
    if (v.lat == null || v.lon == null || (!v.lat && !v.lon)) return '';
    const q = encodeURIComponent(v.lat + ',' + v.lon);
    return '<div class="cc-map" data-lat="' + v.lat + '" data-lon="' + v.lon + '">' +
      '<span class="cc-map-tiles" aria-hidden="true"></span>' +
      '<i class="cc-pin" aria-hidden="true"></i>' +
      '<a class="cc-dir" href="https://www.google.com/maps/search/?api=1&amp;query=' + q + '" target="_blank" rel="noopener">Directions ↗</a>' +
      '<a class="cc-osm" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a>' +
    '</div>';
  }
  // First time a card's details slide is shown: draw the map, then let app.js add the
  // forecast and the hosts' EventCast (both fetched, so neither is paid for unseen).
  function loadDetails(card) {
    if (!card || card.dataset.det) return;
    card.dataset.det = '1';
    const map = card.querySelector('.cc-map');
    if (map) map.querySelector('.cc-map-tiles').innerHTML = mapTilesHTML(+map.dataset.lat, +map.dataset.lon);
    if (H.onDetails) H.onDetails(card.querySelector('.cc-info'), card.dataset.id);
  }
  function stopAudio() {
    if (!feed) return;
    feed.querySelectorAll('.evd-ec').forEach(function (b) { if (b._stop) { try { b._stop(); } catch (e) {} } });
  }

  /* ---------- markup ---------- */
  function posterHTML(v) {
    // No picture → a poster in the brand's style, never an empty box (concept idea 4).
    const n = (v.name || '').length;
    const size = n <= 14 ? 'is-big' : (n <= 32 ? 'is-mid' : 'is-small');
    return '<div class="cc-poster ' + size + '">' +
      '<span class="cc-pr-sun" style="background:' + esc(v.color) + '"></span>' +
      '<span class="cc-pr-ring" style="border-color:' + esc(v.color) + '"></span>' +
      '<span class="cc-pr-title">' + esc(v.name) + '</span>' +
      '<span class="cc-pr-date">' + esc(v.shortDate) + (v.city ? ' · ' + esc(v.city) : '') + '</span>' +
    '</div>';
  }
  function picHTML(v) {
    return v.image
      ? '<img src="' + esc(v.image) + '" alt="" loading="lazy" decoding="async" draggable="false">'
      : posterHTML(v);
  }
  function cardHTML(ev, i, n) {
    const v = H.view(ev);
    const when = (v.live ? '<span class="cc-live">● Live</span> ' : '') + esc(v.shortDate) + ' · ' + esc(v.time);
    const tix = v.ticket
      ? (v.ticket.href
          ? '<a class="cc-tix" data-tix="' + esc(v.id) + '" href="' + esc(v.ticket.href) + '" target="_blank" rel="noopener nofollow">' + esc(v.ticket.label) + '</a>'
          : '<button type="button" class="cc-tix" data-more="' + esc(v.id) + '">' + esc(v.ticket.label) + '</button>')
      : '';
    return '' +
      '<article class="cc" data-id="' + esc(v.id) + '" aria-label="' + esc(v.name) + '">' +
        '<header class="cc-hd">' +
          '<span class="cc-av" aria-hidden="true" style="background:' + esc(v.color) + '">' + esc((v.category || '•').charAt(0)) + '</span>' +
          '<span class="cc-hd-txt"><b class="cc-name">' + esc(v.name) + '</b>' +
            '<span class="cc-sub">' + when + (v.city ? ' · ' + esc(v.city) : '') + '</span></span>' +
        '</header>' +
        // The dots sit ON the picture (as Instagram's do), so the button row rides up under it.
        '<div class="cc-mwrap">' +
        '<div class="cc-media">' +
          '<div class="cc-slide cc-pic" data-pic="' + esc(v.id) + '">' + picHTML(v) + '</div>' +
          '<div class="cc-slide cc-info">' +
            '<span class="cc-cat"><i style="background:' + esc(v.color) + '"></i>' + esc(v.category) + '</span>' +
            '<h3 class="cc-title">' + esc(v.name) + '</h3>' +
            (v.startMs ? '<div class="cc-cd"><span>Starts in</span><b class="ev-cd" data-start="' + v.startMs + '">' + esc(v.cdText) + '</b></div>' : '') +
            '<p class="cc-row"><b>' + esc(v.longDate) + '</b><span>' + esc(v.time) + '</span></p>' +
            (v.place ? '<p class="cc-row"><b>' + esc(v.place) + '</b>' + (v.address ? '<span>' + esc(v.address) + '</span>' : '') + '</p>' : '') +
            // Forecast for the start time — filled in by app.js, hidden until one arrives.
            (v.lat != null ? '<p class="evd-wx cc-wx" data-when="' + v.whenMs + '" data-lat="' + v.lat + '" data-lon="' + v.lon + '" hidden></p>' : '') +
            mapHTML(v) +
            // The hosts' EventCast player (native events with an approved clip only).
            '<div class="evd-ec cc-ec" hidden></div>' +
            '<div class="cc-ctas">' + tix +
              '<button type="button" class="cc-more" data-more="' + esc(v.id) + '">All details</button></div>' +
          '</div>' +
        '</div>' +
        '<div class="cc-dots" role="group" aria-label="Picture or details">' +
          '<button type="button" class="cc-dot on" data-slide="0" aria-label="Picture" aria-pressed="true"></button>' +
          '<button type="button" class="cc-dot" data-slide="1" aria-label="Details" aria-pressed="false"></button>' +
        '</div>' +
        '</div>' +
        // ONE LINE (owner, 2026-12-21): Like · Going · Save on the left, Details in the exact
        // centre, Share + the 1 / N counter on the right — two halves of equal weight.
        '<div class="cc-bar">' +
          '<div class="cc-acts">' + H.actionsHTML(ev) + '</div>' +
          '<button type="button" class="cc-swipe" data-slide="1">Details <span aria-hidden="true">›</span></button>' +
          '<div class="cc-right">' + (H.shareHTML ? H.shareHTML(ev) : '') +
          '<button type="button" class="cc-next" aria-label="' + (i + 1 < n ? 'Next event, ' + (i + 2) + ' of ' + n : 'Last event here') + '"' + (i + 1 < n ? '' : ' disabled') + '>' +
            (i + 1) + ' / ' + n + (i + 1 < n ? ' <span aria-hidden="true">›</span>' : '') + '</button></div>' +
        '</div>' +
        (v.desc ? '<p class="cc-cap"><b>' + esc(v.name) + '</b> ' + esc(v.desc) + '</p>' : '') +
      '</article>';
  }

  function render(focusId, emptyHTML) {
    const n = list.length;
    let h = '';
    list.forEach(function (ev, i) { h += cardHTML(ev, i, n); });
    // emptyHTML is built by app.js from escaped values (the searched city, the nearest place).
    if (!n) h = '<div class="cc-empty">' + (emptyHTML || '<strong>Nothing on here right now.</strong>') + '</div>';
    stopAudio();                          // an EventCast playing on the old cards must not play on
    feed.innerHTML = h;
    feed.querySelectorAll('.cc-media').forEach(function (m) { m.addEventListener('scroll', onMediaScroll, { passive: true }); });
    if (H.ensureImages) H.ensureImages(list, fillImages);
    if (H.afterRender) H.afterRender(feed);
    feed.scrollTop = 0;
    if (focusId) {
      const el = feed.querySelector('.cc[data-id="' + cssEsc(focusId) + '"]');
      if (el) feed.scrollTop = el.offsetTop;
    }
  }
  function cssEsc(s) { return (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/"/g, '\\"'); }
  // Pictures arrive after the cards (one request for the lot) — swap the poster for them.
  function fillImages() {
    feed.querySelectorAll('.cc-pic[data-pic]').forEach(function (el) {
      if (el.querySelector('img')) return;
      const ev = H.get(el.getAttribute('data-pic'));
      if (!ev || !ev.image) return;
      el.innerHTML = '<img src="' + esc(ev.image) + '" alt="" loading="lazy" decoding="async" draggable="false">';
    });
  }
  function onMediaScroll(e) {
    const m = e.currentTarget, w = m.clientWidth || 1;
    const idx = Math.round(m.scrollLeft / w);
    if (idx === 1) loadDetails(m.closest(".cc"));
    const card = m.closest('.cc'); if (!card) return;
    card.querySelectorAll('.cc-dot').forEach(function (d) {
      const on = +d.dataset.slide === idx;
      d.classList.toggle('on', on); d.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    // The button always offers the OTHER slide.
    const sw = card.querySelector('.cc-swipe');
    if (sw && +sw.dataset.slide === idx) {
      sw.dataset.slide = idx ? '0' : '1';
      sw.innerHTML = idx ? '<span aria-hidden="true">‹</span> Picture' : 'Details <span aria-hidden="true">›</span>';
    }
  }
  function showSlide(card, idx) {
    const m = card.querySelector('.cc-media'); if (!m) return;
    if (idx === 1) loadDetails(card);
    m.scrollTo({ left: idx * m.clientWidth, behavior: reduced() ? 'auto' : 'smooth' });
  }
  function currentCard() {
    const cards = feed.querySelectorAll('.cc'); let best = null, bd = Infinity;
    cards.forEach(function (c) { const d = Math.abs(c.offsetTop - feed.scrollTop); if (d < bd) { bd = d; best = c; } });
    return best;
  }
  function nextCard(from) {
    const c = from || currentCard(); if (!c) return;
    const nx = c.nextElementSibling; if (!nx || !nx.classList.contains('cc')) return;
    feed.scrollTo({ top: nx.offsetTop, behavior: reduced() ? 'auto' : 'smooth' });
  }

  /* ---------- states ---------- */
  function go(s) {
    if (s === 'closed') { close(); return; }
    state = s;
    root.classList.toggle('is-peek', s === 'peek');
    root.classList.toggle('is-full', s === 'full');
    grab.setAttribute('aria-label', s === 'peek' ? 'Open the card' : 'Back to the half-way view');
    setY(yFor(s), true);
    if (s === 'peek') { const c = currentCard(); if (c) feed.scrollTop = c.offsetTop; }
  }

  // The spike's dot swells into the card (concept D). Skipped for reduced motion.
  function grow(origin, color) {
    const W = sheet.offsetWidth, L = (window.innerWidth - W) / 2;
    const T = topPx() + peekY(), Hh = vh() - T, s = 22;
    ghost.style.left = L + 'px'; ghost.style.top = T + 'px';
    ghost.style.width = W + 'px'; ghost.style.height = Hh + 'px';
    ghost.style.display = 'block';
    sheet.style.opacity = '0';
    setY(peekY(), false);
    const a = ghost.animate([
      { transform: 'translate(' + (origin.x - L - s / 2) + 'px,' + (origin.y - T - s / 2) + 'px) scale(' + (s / W) + ',' + (s / Hh) + ')',
        borderRadius: '50%', backgroundColor: color || '#CB5A3C' },
      { transform: 'none', borderRadius: '26px 26px 0 0', backgroundColor: '#ffffff' }
    ], { duration: 720, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' });
    a.onfinish = function () {
      sheet.style.transition = 'opacity .2s'; sheet.style.opacity = '1';
      setTimeout(function () { ghost.style.display = 'none'; try { a.cancel(); } catch (e) {} }, 220);
    };
  }

  function open(o) {
    if (!root) return;
    clearTimeout(closeTimer);
    const wasOpen = state !== 'closed';
    const keepId = wasOpen && o.key === key && !o.focusId ? ((currentCard() || {}).dataset || {}).id : null;
    key = o.key;
    list = (o.events || []).slice(0, CAP);
    if (o.focusId && !list.some(function (e) { return e.id === o.focusId; })) {
      const f = H.get(o.focusId); if (f) list.unshift(f);
    }
    layout();
    render(o.focusId || keepId, o.empty);
    if (wasOpen) return;                  // already showing: the list just refreshed in place
    root.classList.add('open');
    document.body.classList.add('cards-open');
    state = 'peek'; root.classList.add('is-peek'); root.classList.remove('is-full');
    grab.setAttribute('aria-label', 'Open the card');
    if (o.origin && !reduced() && ghost.animate) {
      grow(o.origin, list[0] && H.view(list[0]).color);
    } else {
      setY(vh(), false);
      sheet.style.opacity = '1';
      void sheet.offsetHeight;            // commit the start position before sliding
      setY(peekY(), true);
    }
  }

  function close() {
    if (state === 'closed') return;
    state = 'closed';
    root.classList.remove('is-peek', 'is-full');
    setY(vh(), true);
    stopAudio();
    document.body.classList.remove('cards-open');
    closeTimer = setTimeout(function () {
      root.classList.remove('open'); feed.innerHTML = ''; list = []; key = null;
    }, reduced() ? 0 : 500);
    if (H.onClosed) H.onClosed();
  }

  /* ---------- gestures ---------- */
  function onDown(e) {
    if (state === 'closed' || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const handle = e.target.closest('.cs-grab, .cc-hd');
    // Full card: the feed scrolls natively; only the header/grab strip drags the sheet.
    if (state === 'full' && !handle) return;
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, base: curY(), t0: performance.now(), on: false };
  }
  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (!drag.on) {
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) { drag = null; return; }   // a sideways swipe (the picture)
      if (Math.abs(dy) < 8) return;
      drag.on = true;
      try { sheet.setPointerCapture(drag.id); } catch (err) {}
    }
    setY(Math.max(0, drag.base + dy), false);
  }
  function onUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null;
    if (!d.on) return;
    justDragged = true; setTimeout(function () { justDragged = false; }, 50);
    const dy = e.clientY - d.y0, v = dy / Math.max(1, performance.now() - d.t0);
    if (state === 'peek') {
      if (dy < -40 || v < -0.45) go('full');
      else if (dy > 70 || v > 0.5) close();
      else go('peek');
    } else {
      if (dy > vh() * 0.5) close();
      else if (dy > 70 || v > 0.5) go('peek');
      else go('full');
    }
  }
  function onCancel() { if (drag && drag.on) setY(yFor(state), true); drag = null; }

  function onClick(e) {
    if (justDragged) { e.preventDefault(); e.stopPropagation(); return; }
    const t = e.target;
    if (t.closest('.cs-grab')) { go(state === 'peek' ? 'full' : 'peek'); return; }
    const near = t.closest('[data-near]'); if (near) { if (H.onNear) H.onNear(near.getAttribute('data-near')); return; }
    const card = t.closest('.cc');
    const next = t.closest('.cc-next'); if (next) { nextCard(card); return; }
    const sl = t.closest('[data-slide]'); if (sl && card) { showSlide(card, +sl.dataset.slide); return; }
    const more = t.closest('[data-more]'); if (more) { H.openDetails(more.getAttribute('data-more')); return; }
    const tix = t.closest('[data-tix]'); if (tix) { if (H.onTicket) H.onTicket(tix.getAttribute('data-tix')); return; }
    const act = t.closest('[data-act]'); if (act && card) { H.onAction(act, card.dataset.id); return; }
    // In the peek, a tap on the picture opens the whole card.
    if (state === 'peek' && t.closest('.cc-media, .cc-hd')) { go('full'); }
  }

  function build() {
    root = document.createElement('div');
    root.className = 'cards';
    root.innerHTML =
      '<div class="cs" role="dialog" aria-label="Events here">' +
        '<button type="button" class="cs-grab" aria-label="Open the card"><span aria-hidden="true"></span></button>' +
        '<div class="cs-feed"></div>' +
      '</div>' +
      '<div class="cs-ghost" aria-hidden="true"></div>';
    document.body.appendChild(root);
    sheet = root.querySelector('.cs');
    feed = root.querySelector('.cs-feed');
    grab = root.querySelector('.cs-grab');
    ghost = root.querySelector('.cs-ghost');
    setY(vh(), false);
    sheet.addEventListener('pointerdown', onDown);
    // Move/up on the WINDOW: a quick flick leaves the sheet before it has moved far
    // enough to capture the pointer, and the rest of the gesture would be lost.
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    // A mouse drag over a picture would start the browser's own image drag, which
    // cancels the gesture half-way (found in testing, 2026-12-20).
    sheet.addEventListener('dragstart', function (e) { e.preventDefault(); });
    sheet.addEventListener('click', onClick, true);
    // A mouse wheel or trackpad in the peek opens the card, as a swipe up would.
    sheet.addEventListener('wheel', function (e) { if (state === 'peek' && e.deltaY > 12) go('full'); }, { passive: true });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state !== 'closed' && !document.querySelector('.evdetail.open, .modal.open, .auth.open')) close();
    });
    window.addEventListener('resize', function () { if (state === 'closed') { setY(vh(), false); return; } layout(); setY(yFor(state), false); });
  }

  window.EventuallyCards = {
    init: function (helpers) { if (H) return; H = helpers; build(); },
    open: open,
    close: close,
    isOpen: function () { return state !== 'closed'; },
    // Where a city should sit on screen so it shows ABOVE the half-way card: about 60%
    // of the way down the clear band between the top bar and the card (its spike rises
    // from there, into the band).
    cityY: function () { if (!H) return null; const t = topPx(); return Math.round(t + (t + peekY() - t) * 0.6); },
    state: function () { return state; }
  };
})();
