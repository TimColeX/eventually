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
  let sharedId = null;                    // the event a shared link opened, labelled "Shared with you"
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
    // The visible card area: the sheet minus the grab strip and the play bar that floats over
    // it. Read from the feed itself (it stops above the play bar, home-bar inset included).
    const fh = feed && feed.clientHeight;
    const feedH = Math.max(320, fh > 100 ? fh : vh() - top - 22 - 92);
    root.style.setProperty('--feed-h', feedH + 'px');
  }

  /* The globe STAYS PUT behind the card (owner, 2026-12-21). It used to slide up so the
     tapped spike stayed in view; on a phone that read as the whole screen lurching. */

  /* ---------- the map page ----------
     OpenStreetMap tiles, drawn as a few <img>s centred on the venue — no map library,
     no key. Loaded only when someone actually swipes past the picture.
     ⚠️ OSM's tile servers are for light use; before this design goes to everyone,
     move to a tile provider with an account (MapTiler / Stadia) — one URL below. */
  const MAP_Z = 15, TILE = 256;
  function tileUrl(x, y) { return 'https://tile.openstreetmap.org/' + MAP_Z + '/' + x + '/' + y + '.png'; }
  function mapTilesHTML(lat, lon) {
    const n = Math.pow(2, MAP_Z), r = lat * Math.PI / 180;
    const px = (lon + 180) / 360 * n * TILE;
    const py = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n * TILE;
    // Enough tiles to cover the whole page (the card is at most 480px wide and square).
    const x0 = Math.floor((px - 240) / TILE), x1 = Math.floor((px + 240) / TILE);
    const y0 = Math.floor((py - 240) / TILE), y1 = Math.floor((py + 240) / TILE);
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
  function hasPlace(v) { return v.lat != null && v.lon != null && !(!v.lat && !v.lon); }
  // The facts the header does not show: where, when it ends, the venue's zone, the forecast.
  function finePrint(v) {
    const fine = v.native
      ? 'Details from the organiser'
      : [v.dest ? 'Booking on ' + esc(v.dest) : '', v.sources ? 'Found on ' + v.sources + ' sources' : ''].filter(Boolean).join(' · ') || 'Details from the organiser or seller';
    return '<span class="cc-fine">' + fine + ' · <a href="terms.html#event-disclaimer" target="_blank" rel="noopener">Event disclaimer</a></span>';
  }
  function whenLine(v) {
    if (!v.endFull && !v.tz) return '';
    return [v.endFull ? 'Ends ' + esc(v.endFull) : '', v.tz ? (v.endFull ? 'local time' : 'Local time') + ' <em class="cc-tz">' + esc(v.tz) + '</em>' : ''].filter(Boolean).join(' · ');
  }
  function wxHTML(v) {
    return hasPlace(v) ? '<p class="evd-wx cc-wx" data-when="' + v.whenMs + '" data-lat="' + v.lat + '" data-lon="' + v.lon + '" hidden></p>' : '';
  }
  const CAL_BTN = '<button type="button" class="cc-cal" data-cal><span aria-hidden="true">＋</span> Calendar</button>';
  /* THE MAP PAGE IS THE DETAILS PAGE (owner, 2026-12-21). Once the header carried the
     title, date and time, a separate Details page held little more than a venue name, so
     the facts now sit on the map's own label card: venue, address, when it ends, the
     zone, the forecast. Directions and Add to calendar ride at the top. */
  function mapPageHTML(v) {
    if (!hasPlace(v)) return '';
    const q = encodeURIComponent(v.lat + ',' + v.lon);
    const title = v.place || v.city, sub = v.address || (v.place ? v.city : ''), wl = whenLine(v);
    return '<div class="cc-slide cc-mapp" data-page="map">' +
      '<div class="cc-map" data-lat="' + v.lat + '" data-lon="' + v.lon + '">' +
        '<span class="cc-map-tiles" aria-hidden="true"></span><i class="cc-pin" aria-hidden="true"></i></div>' +
      '<a class="cc-osm" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a>' +
      '<div class="cc-mapbtns">' +
        '<a class="cc-dir" href="https://www.google.com/maps/search/?api=1&amp;query=' + q + '" target="_blank" rel="noopener">Directions ↗</a>' +
        CAL_BTN + '</div>' +
      '<div class="cc-mapcap">' +
        (title ? '<b>' + esc(title) + '</b>' : '') + (sub ? '<span>' + esc(sub) + '</span>' : '') +
        (wl ? '<span class="cc-mc-when">' + wl + '</span>' : '') +
        wxHTML(v) + finePrint(v) +
      '</div>' +
    '</div>';
  }

  /* ---------- the pages of a card (owner, 2026-12-21) ----------
     Everything about an event lives INSIDE its card, as pages you swipe sideways:
     Picture → Details → (Register) → Map → (Listen). No page scrolls up/down on its own,
     so up/down always means the next or previous event. The old "All details" panel
     that opened beside the card is gone from this design. */
  const PAGE_NAME = { picture: 'Picture', about: 'Details', register: 'Register', map: 'Map', listen: 'Listen' };
  function pagesOf(card) {
    const m = card && card.querySelector('.cc-media');
    return m ? Array.prototype.filter.call(m.children, function (s) { return !s.hidden; }) : [];
  }
  function pageIdx(card) {
    const m = card.querySelector('.cc-media');
    return m ? Math.round(m.scrollLeft / (m.clientWidth || 1)) : 0;
  }
  // Dots = one per page that exists; the centre button names the NEXT page ("Map ›"),
  // and on the last page takes you back to the picture.
  function syncPages(card, idx) {
    const pages = pagesOf(card); if (!pages.length) return;
    if (idx == null) idx = pageIdx(card);
    idx = Math.max(0, Math.min(pages.length - 1, idx));
    card.dataset.on = pages[idx].dataset.page;
    const dots = card.querySelector('.cc-dots');
    if (dots) {
      if (dots.children.length !== pages.length) {
        dots.innerHTML = pages.map(function (p, i) {
          return '<button type="button" class="cc-dot" data-slide="' + i + '" aria-label="' + PAGE_NAME[p.dataset.page] + '"></button>';
        }).join('');
      }
      Array.prototype.forEach.call(dots.children, function (d, i) {
        const on = i === idx;
        d.classList.toggle('on', on); d.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    const sw = card.querySelector('.cc-swipe');
    if (sw) {
      const last = idx >= pages.length - 1, target = last ? 0 : idx + 1;
      const label = last ? '<span aria-hidden="true">‹</span> Picture'
        : PAGE_NAME[pages[target].dataset.page] + ' <span aria-hidden="true">›</span>';
      if (sw.dataset.slide !== String(target) || sw.innerHTML !== label) { sw.dataset.slide = target; sw.innerHTML = label; }
    }
  }
  // First time someone leaves the picture: draw the map, then let app.js add the forecast
  // and the registration box (each fetched, so none is paid for unseen).
  function loadDetails(card) {
    if (!card || card.dataset.det) return;
    card.dataset.det = '1';
    const map = card.querySelector('.cc-map');
    if (map) map.querySelector('.cc-map-tiles').innerHTML = mapTilesHTML(+map.dataset.lat, +map.dataset.lon);
    if (H.onDetails) H.onDetails(card, card.dataset.id);
  }
  // Events published on Eventually: is there an approved EventCast? Looked up as the card
  // is drawn (only native events, a handful), so the Listen dot is there from the start.
  function loadListen(card) {
    const slide = card.querySelector('.cc-listen'), box = slide && slide.querySelector('.evd-ec');
    if (!box || !H.onListen) return;
    const mo = new MutationObserver(function () {
      if (box.hidden) return;
      slide.hidden = false; syncPages(card); mo.disconnect();
    });
    mo.observe(box, { attributes: true, attributeFilter: ['hidden'] });
    H.onListen(slide, card.dataset.id);
  }
  // Organiser's live updates (native events that are on now): a chip on the picture.
  function loadLive(card) {
    const box = card.querySelector('.cc-updbox'), chip = card.querySelector('.cc-updchip');
    if (!box || !chip || !H.onLive) return;
    Promise.resolve(H.onLive(box, card.dataset.id)).then(function (open) {
      chip.hidden = !open;
      const about = card.querySelector('.cc-info');
      if (open && about && about.hidden) { about.hidden = false; syncPages(card); }
    }, function () {});
  }
  function stopAudio() {
    if (!feed) return;
    feed.querySelectorAll('.evd-ec').forEach(function (b) { if (b._stop) { try { b._stop(); } catch (e) {} } });
    if (H && H.beforeClear) H.beforeClear(feed);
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
  // THE BOOKING STRIP (owner, 2026-12-21): across the foot of every page, so the one
  // action that matters is never a swipe away.
  function buyHTML(v) {
    const t = v.ticket; if (!t) return '';
    const label = esc(String(t.label).replace(/\s*↗\s*$/, ''));
    if (!t.href) {
      return '<button type="button" class="cc-buy" data-goto="register"><b>' + label + '</b><span>Free <span aria-hidden="true">›</span></span></button>';
    }
    return '<a class="cc-buy" data-tix="' + esc(v.id) + '" href="' + esc(t.href) + '" target="_blank" rel="noopener nofollow">' +
      '<b>' + label + '</b><span>' + (v.dest ? esc(v.dest) + ' ' : '') + '<span aria-hidden="true">↗</span></span></a>';
  }
  // Category / Featured / Live, as chips on the PICTURE page (they used to open Details).
  function badgesHTML(v) {
    return (v.featured ? '<span class="cc-badge is-feat">★ Featured</span>' : '') +
      (v.status ? '<span class="cc-badge ' + (v.status === 'Past' ? 'is-past' : 'is-live') + '">' + (v.status === 'Past' ? '' : '● ') + esc(v.status) + '</span>' : '') +
      '<span class="cc-badge is-cat"><i style="background:' + esc(v.color) + '"></i>' + esc(v.category) + '</span>';
  }
  /* A Details page only where the map cannot carry the facts: an event with no location,
     or (shown later by loadLive) an organiser posting live updates. */
  function aboutHTML(v) {
    const where = v.place || v.city, whereSub = v.address || (v.place ? v.city : '');
    const wl = whenLine(v);
    return '<div class="cc-slide cc-info" data-page="about"' + (hasPlace(v) ? ' hidden' : '') + '>' +
      (where ? '<p class="cc-row"><i class="cc-fl">Where</i><b>' + esc(where) + '</b>' + (whereSub ? '<span>' + esc(whereSub) + '</span>' : '') + '</p>' : '') +
      (wl ? '<p class="cc-row"><i class="cc-fl">When</i><span>' + wl + '</span></p>' : '') +
      (hasPlace(v) ? '' : '<div class="cc-info-btns">' + CAL_BTN + '</div>') +
      (v.native && v.live ? '<div class="live-updates cc-updbox" hidden></div>' : '') +
      finePrint(v) +
    '</div>';
  }
  function cardHTML(ev, i, n) {
    const v = H.view(ev);
    // 'Sat, Feb 13' → the weekday in its own span, dropped on the narrowest phones so the
    // date, time and countdown still fit on one line.
    const sd = String(v.shortDate || ''), cut = sd.indexOf(', ');
    const dateHTML = cut > 0 && cut < 5 ? '<span class="cc-wd">' + esc(sd.slice(0, cut + 2)) + '</span>' + esc(sd.slice(cut + 2)) : esc(sd);
    const when = (v.live ? '<span class="cc-live">● Live</span> ' : '') + dateHTML + ' · ' + esc(v.time);
    const buy = buyHTML(v);
    return '' +
      '<article class="cc" data-id="' + esc(v.id) + '"' + (v.native ? ' data-native="1"' : '') + (v.auto ? ' data-auto="1"' : '') + ' aria-label="' + esc(v.name) + '">' +
        '<header class="cc-hd">' +
          '<span class="cc-av" aria-hidden="true" style="background:' + esc(v.color) + '">' + esc((v.category || '•').charAt(0)) + '</span>' +
          '<span class="cc-hd-txt"><b class="cc-name">' + esc(v.name) + '</b>' +
            // The countdown sits at the right of the date line (owner, 2026-12-21), ticking
            // via app.js's shared .ev-cd ticker. The city is dropped first on a narrow phone.
            '<span class="cc-subrow"><span class="cc-sub">' + when + (v.city ? '<span class="cc-subcity"> · ' + esc(v.city) + '</span>' : '') + '</span>' +
            (v.startMs ? '<b class="ev-cd cc-hcd" data-start="' + v.startMs + '">' + esc(v.cdText) + '</b>' : '') +
            '</span></span>' +
        '</header>' +
        '<div class="cc-mwrap' + (buy ? ' has-buy' : '') + '">' +
        '<div class="cc-media">' +
          '<div class="cc-slide cc-pic" data-page="picture" data-pic="' + esc(v.id) + '">' + picHTML(v) + '</div>' +
          aboutHTML(v) +
          (v.reg ? '<div class="cc-slide cc-regp" data-page="register"><span class="cc-cat">Register</span>' +
            '<div class="reg-box" data-reg="' + esc(v.id) + '"><div class="reg-loading">Checking places…</div></div></div>' : '') +
          mapPageHTML(v) +
          // The hosts' EventCast — a page of its own, shown only once a clip is found.
          (v.native ? '<div class="cc-slide cc-listen" data-page="listen" hidden><span class="cc-cat">EventCast</span>' +
            '<div class="evd-ec cc-ec" hidden></div></div>' : '') +
        '</div>' +
        '<div class="cc-pbadges">' +
          // Arrived by a shared link (owner, 2026-12-21): says why THIS event is first.
          (ev.id === sharedId ? '<span class="cc-badge is-shared"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z"/></svg>Shared with you</span>' : '') +
          badgesHTML(v) +
          (v.native && v.live ? '<button type="button" class="cc-updchip" data-goto="about" hidden>● Live updates</button>' : '') + '</div>' +
        // The dots sit ON the page (as Instagram's do), just above the booking strip.
        '<div class="cc-dots" role="group" aria-label="Pages"></div>' +
        buy +
        '</div>' +
        // ONE LINE (owner, 2026-12-21): Like · Going · Save on the left, the page button in
        // the exact centre, Share + the 1 / N counter on the right.
        '<div class="cc-bar">' +
          '<div class="cc-acts">' + H.actionsHTML(ev) + '</div>' +
          '<button type="button" class="cc-swipe" data-slide="1">Details <span aria-hidden="true">›</span></button>' +
          '<div class="cc-right">' + (H.shareHTML ? H.shareHTML(ev) : '') +
          '<button type="button" class="cc-next" aria-label="' + (i + 1 < n ? 'Next event, ' + (i + 2) + ' of ' + n : 'Last event here') + '"' + (i + 1 < n ? '' : ' disabled') + '>' +
            (i + 1) + ' / ' + n + (i + 1 < n ? ' <span aria-hidden="true">›</span>' : '') + '</button></div>' +
        '</div>' +
        // The description, folded to three lines; "more" opens it right here.
        (v.desc ? '<p class="cc-cap"><b>' + esc(v.name) + '</b> <span class="cc-captxt">' + esc(v.desc) + '</span></p>' +
          '<button type="button" class="cc-capmore" data-capmore hidden>more</button>' : '') +
        '<i class="cc-tail" aria-hidden="true"></i>' +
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
    feed.querySelectorAll('.cc').forEach(function (card) {
      card.querySelector('.cc-media').addEventListener('scroll', onMediaScroll, { passive: true });
      syncPages(card, 0);
      if (card.dataset.native) { loadListen(card); loadLive(card); }
    });
    if (H.ensureImages) H.ensureImages(list, fillImages);
    if (H.afterRender) H.afterRender(feed);
    feed.scrollTop = 0;
    if (focusId) {
      const el = feed.querySelector('.cc[data-id="' + cssEsc(focusId) + '"]');
      if (el) feed.scrollTop = el.offsetTop;
    }
    requestAnimationFrame(markLongCaptions);
    // The summaries' extra facts. A failure here must never stop the cards opening.
    if (H.enrich) { try { Promise.resolve(H.enrich(feed)).then(function () { requestAnimationFrame(markLongCaptions); }, function () {}); } catch (e) {} }
    const first = list.length > 1 ? currentCard() : null;
    hintFrom = first ? first.dataset.id : null;
    syncHint();
  }
  // "more" only where there IS more — a button that reveals nothing is worse than none.
  /* A card TALLER than the feed (a short phone, or an opened description) gets a second
     snap point at its foot. Without it, snapping held the card at its top and its last
     lines could never be scrolled into view. */
  function markTall() {
    if (!feed) return;
    const fh = feed.clientHeight;
    feed.querySelectorAll('.cc').forEach(function (c) { c.classList.toggle('is-tall', c.offsetHeight > fh + 2); });
  }
  function markLongCaptions() {
    if (!feed) return;
    requestAnimationFrame(markTall);
    feed.querySelectorAll('.cc-cap:not(.open)').forEach(function (cap) {
      const btn = cap.nextElementSibling;
      if (btn && btn.hasAttribute('data-capmore')) btn.hidden = cap.scrollHeight <= cap.clientHeight + 1;
    });
  }
  function openCaption(card) {
    const cap = card.querySelector('.cc-cap'), btn = card.querySelector('[data-capmore]');
    if (!cap || cap.classList.contains('open')) return;
    if (btn && btn.hidden) return;                  // nothing folded away
    cap.classList.add('open'); if (btn) btn.hidden = true;
    requestAnimationFrame(markTall);
    // A native event's text may have been cut for the globe; fetch the rest once.
    if (H.fullText) H.fullText(card.dataset.id, function (full) {
      const t = cap.querySelector('.cc-captxt'); if (t && full) { t.textContent = full; requestAnimationFrame(markTall); }
    });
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
    const card = e.currentTarget.closest('.cc'); if (!card) return;
    const idx = pageIdx(card);
    if (idx > 0) loadDetails(card);
    syncPages(card, idx);
  }
  function showSlide(card, idx) {
    const m = card.querySelector('.cc-media'); if (!m) return;
    const last = pagesOf(card).length - 1;
    idx = Math.max(0, Math.min(last, idx));
    if (idx > 0) loadDetails(card);
    m.scrollTo({ left: idx * m.clientWidth, behavior: reduced() ? 'auto' : 'smooth' });
  }
  function goPage(card, name) {
    const i = pagesOf(card).map(function (p) { return p.dataset.page; }).indexOf(name);
    if (i >= 0) showSlide(card, i);
  }
  // The 'more events' hint shows while there IS another event below the one in view.
  /* …until the person's FIRST swipe to another event (owner, 2026-12-21); after that the
     gesture is learnt, and the line stays away on this device. */
  const HINT_KEY = 'eventually.feedSwiped';
  let hintFrom = null;
  function hintLearnt() { try { return localStorage.getItem(HINT_KEY) === '1'; } catch (e) { return false; } }
  function syncHint() {
    if (!root) return;
    const c = list.length > 1 ? currentCard() : null;
    if (c && hintFrom && c.dataset.id !== hintFrom && !hintLearnt()) {
      try { localStorage.setItem(HINT_KEY, '1'); } catch (e) {}
    }
    const nx = c && c.nextElementSibling;
    root.classList.toggle('has-more', !hintLearnt() && !!(nx && nx.classList.contains('cc')));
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
    if (o.shared && o.focusId) sharedId = o.focusId;
    else if (!(wasOpen && o.key === key)) sharedId = null;     // a new place, not a refresh: the label goes
    key = o.key;
    list = (o.events || []).slice(0, CAP);
    /* THE EVENT ASKED FOR GOES FIRST (owner, 2026-12-21: a shared link landed on the city
       list with its event "way down"). render() used to SCROLL to it, but on a fresh open
       the feed is still display:none, so the scroll did nothing and the first event of
       the city showed. Putting it first can't miss; the rest of the city follows it. */
    if (o.focusId) {
      const at = list.findIndex(function (e) { return e.id === o.focusId; });
      if (at > 0) list.unshift(list.splice(at, 1)[0]);
      else if (at < 0) { const f = H.get(o.focusId); if (f) list.unshift(f); }
    }
    layout();
    render(o.focusId || keepId, o.empty);
    if (wasOpen) return;                  // already showing: the list just refreshed in place
    root.classList.add('open');
    document.body.classList.add('cards-open');
    layout();                             // now it is laid out, measure the real feed height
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
    // A shared link opens its event all the way: that event is what the person came for.
    if (o.full) setTimeout(function () { if (state === 'peek') go('full'); }, 420);
  }

  function close() {
    if (state === 'closed') return;
    state = 'closed';
    sharedId = null;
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
    const cal = t.closest('[data-cal]'); if (cal && card) { if (H.onCalendar) H.onCalendar(card.dataset.id); return; }
    const gp = t.closest('[data-goto]'); if (gp && card) { if (state === 'peek') go('full'); goPage(card, gp.getAttribute('data-goto')); return; }
    if (card && (t.closest('[data-capmore]') || t.closest('.cc-cap'))) { openCaption(card); return; }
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
      '<div class="cs-ghost" aria-hidden="true"></div>' +
      // Under the play bar (owner, 2026-12-21): people didn't know the feed goes on.
      '<p class="cs-hint" aria-hidden="true"><span class="k-touch">Swipe up to see more events</span>' +
        '<span class="k-desk">Scroll to see more events</span></p>';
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
    feed.addEventListener('scroll', syncHint, { passive: true });
    // A mouse wheel or trackpad in the peek opens the card, as a swipe up would.
    sheet.addEventListener('wheel', function (e) { if (state === 'peek' && e.deltaY > 12) go('full'); }, { passive: true });
    document.addEventListener('keydown', function (e) {
      if (state === 'closed' || document.querySelector('.evdetail.open, .modal.open, .auth.open')) return;
      if (e.key === 'Escape') { close(); return; }
      // ← → turn the pages of the card in view (desktop), unless someone is typing.
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !/^(INPUT|TEXTAREA|SELECT)$/.test((e.target || {}).tagName || '')) {
        const c = currentCard(); if (!c) return;
        e.preventDefault(); showSlide(c, pageIdx(c) + (e.key === 'ArrowRight' ? 1 : -1));
      }
    });
    window.addEventListener('resize', function () { if (state === 'closed') { setY(vh(), false); return; } layout(); setY(yFor(state), false); markTall(); });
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
