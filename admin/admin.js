/* Eventually — Admin app. Static, zero-build. Auth + RLS secured: only profiles
 * with is_admin=true can read analytics or write config (enforced server-side). */
(function () {
  'use strict';
  const cfg = window.EVENTUALLY_ADMIN_CONFIG || {};
  const main = document.getElementById('ad-main');
  const userBox = document.querySelector('.ad-user');
  if (!cfg.supabaseUrl || !window.supabase) { main.innerHTML = '<div class="ad-center">Config / supabase-js missing.</div>'; return; }
  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey,
    { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });

  const esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (m) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[m]; }); };
  const redirectTo = function () { return location.origin + location.pathname; };
  let me = null;

  /* ---------------- auth gate ---------------- */
  sb.auth.getSession().then(function (r) { route(r.data.session); });
  sb.auth.onAuthStateChange(function (_e, s) { route(s); });

  function route(session) {
    if (!session) { me = null; userBox.innerHTML = ''; return renderLogin(); }
    me = session.user;
    sb.from('profiles').select('is_admin,name').eq('id', me.id).maybeSingle().then(function (r) {
      const p = r.data;
      userBox.innerHTML = esc((p && p.name) || me.email) + ' <button id="ad-out">Sign out</button>';
      document.getElementById('ad-out').onclick = function () { sb.auth.signOut(); };
      if (p && p.is_admin) renderDashboard(); else renderDenied();
    });
  }

  function renderLogin() {
    main.innerHTML =
      '<div class="ad-login"><span class="ad-dots" style="justify-content:center"><i></i><i></i><i></i></span>' +
      '<h1>Admin sign in</h1><p>Admins only. Same account as the app.</p>' +
      '<button class="ad-btn" id="ad-google">Continue with Google</button>' +
      '<div class="ad-or">or</div>' +
      '<input id="ad-email" type="email" placeholder="you@email.com" />' +
      '<button class="ad-btn ghost" id="ad-magic">Email me a magic link</button></div>';
    document.getElementById('ad-google').onclick = function () {
      // `prompt: select_account` matters MORE here than in the app: the admin account is
      // usually not the account the phone is already signed into, and without it Google
      // reuses that one and lands you on "Not authorized" with no way through.
      sb.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: redirectTo(), queryParams: { prompt: 'select_account' } }
      });
    };
    document.getElementById('ad-magic').onclick = function () {
      const v = document.getElementById('ad-email').value.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return alert('Enter a valid email.');
      sb.auth.signInWithOtp({ email: v, options: { emailRedirectTo: redirectTo() } })
        .then(function (r) { alert(r.error ? ('Error: ' + r.error.message) : 'Magic link sent — check your email.'); });
    };
  }

  /* NAME THE ACCOUNT THAT WAS REFUSED, and give a way out of here.
     "This account isn't an admin" is true and unhelpful when the reason is that the
     browser signed you in as the wrong one of your two Google accounts — which is the
     usual reason. Saying WHICH account makes the situation obvious at a glance, and the
     button does the only thing that actually helps: sign out, then go back to a chooser. */
  function renderDenied() {
    const who = (me && me.email) ? esc(me.email) : 'This account';
    main.innerHTML = '<div class="ad-deny"><h2>Not authorized</h2>' +
      '<p class="ad-muted"><b>' + who + '</b> isn\'t an admin.</p>' +
      '<p class="ad-muted">If that is not the account you meant to use, sign out and pick the other one. ' +
      'Otherwise set <code>is_admin = true</code> on your row in Supabase → Table Editor → profiles, then reload.</p>' +
      '<button class="ad-btn" id="ad-switch">Sign out and use a different account</button></div>';
    document.getElementById('ad-switch').onclick = function () {
      sb.auth.signOut().then(function () { location.reload(); });
    };
  }

  /* ---------------- dashboard ---------------- */
  let tab = 'overview';
  let pendingCount = null;   // events awaiting review — shown as a badge on the Review Events tab
  // Reflect the pending-review count on its tab so unreviewed events are visible from anywhere.
  function setPendingBadge() {
    const b = main.querySelector('.ad-tab[data-tab="review"]');
    if (b) { b.textContent = 'Review Events' + (pendingCount ? ' (' + pendingCount + ')' : ''); b.classList.toggle('ad-tab-alert', pendingCount > 0); }
  }
  function refreshPending() {
    sb.rpc('pending_events').then(function (r) { pendingCount = (r.data || []).length; setPendingBadge(); }).catch(function () {});
  }
  function renderDashboard() {
    // 'Subscriptions' hidden while Eventually Plus is parked ("coming soon"). Browser-voice
    // editor removed — the Host is premium-voice (Fish/ElevenLabs) only.
    main.innerHTML =
      '<div class="ad-tabs">' +
        tabBtn('overview', 'Overview') + tabBtn('review', 'Review Events') +
        tabBtn('eventcast', 'EventCast') +
        tabBtn('intake', 'Poster Intake') +
        tabBtn('affiliate', 'Affiliate') + tabBtn('host', 'AI Host') +
        tabBtn('globe', 'Globe & Display') + tabBtn('publishing', 'Publishing') +
      '</div><div id="ad-body"></div>';
    main.querySelectorAll('.ad-tab').forEach(function (b) {
      b.onclick = function () { tab = b.dataset.tab; renderDashboard(); };
    });
    setPendingBadge();                               // show the cached count immediately
    if (pendingCount === null) refreshPending();     // first load → fetch it once
    const body = document.getElementById('ad-body');
    if (tab === 'overview') renderOverview(body);
    else if (tab === 'review') renderReview(body);
    else if (tab === 'eventcast') renderEventcast(body);
    else if (tab === 'intake') renderIntake(body);
    else if (tab === 'affiliate') renderAffiliate(body);
    else if (tab === 'host') renderHost(body);
    else if (tab === 'publishing') renderPublishing(body);
    else renderGlobe(body);
  }

  /* ---------------- Publishing limits (native events) ----------------
   * Rules live in app_config.config.publishing so they change from here, never in code.
   * Extra capacity is granted per user with a validity window — payment happens offline,
   * so an admin grant IS the fulfilment step. Grants are a ledger, never a counter, so
   * you keep the who/when/why/invoice trail.
   */
  function renderPublishing(body) {
    body.innerHTML = '<div class="ad-center">Loading config…</div>';
    sb.from('app_config').select('config').eq('id', 1).maybeSingle().then(function (r) {
      const c = (r.data && r.data.config) || {};
      const p = c.publishing || {};
      const lim = p.limits || {};
      const num = function (id, label, v, min) {
        return '<div class="ad-field"><label>' + label + '</label><input id="' + id + '" type="number" min="' + (min == null ? 0 : min) + '" value="' + (v == null ? 0 : v) + '"></div>';
      };
      body.innerHTML =
        '<div class="ad-sec"><h2>Publishing limits</h2>' +
        '<p class="ad-hint">How many events a user may publish per rolling window. Enforced by the database on insert, so it cannot be bypassed from the browser. Admins are never limited.</p>' +
        '<label class="ad-toggle"><input type="checkbox" id="pb-on"' + (p.enabled === false ? '' : ' checked') + '> Enforce publishing limits</label>' +
        '<div class="ad-row">' + num('pb-days', 'Rolling window (days)', p.windowDays || 365, 1) +
          '<div class="ad-field"><label>Contact email (shown at the limit)</label><input id="pb-email" value="' + esc(p.contactEmail || 'info@eventually-app.com') + '"></div></div>' +
        '<p class="ad-hint" style="margin:14px 0 4px"><strong>Posts allowed per plan</strong> — use −1 for unlimited.</p>' +
        '<div class="ad-row">' +
          num('pb-free', 'free', lim.free != null ? lim.free : 5, -1) +
          num('pb-partner', 'partner', lim.partner != null ? lim.partner : 25, -1) +
          num('pb-venue', 'venue', lim.venue != null ? lim.venue : 50, -1) +
          num('pb-plus', 'plus', lim.plus != null ? lim.plus : 25, -1) +
        '</div>' +
        '<button class="ad-btn" id="pb-save">Save limits</button> <span id="pb-msg" class="ad-hint"></span></div>' +

        // ROSTER first, lookup second. Searching by email assumes you already know who to
        // look for; in practice you want to SEE who publishes, how much allowance is left,
        // and who is at zero — those are the people about to email asking to buy more.
        // The queue comes FIRST: it's the only part of this tab that needs acting on today.
        // 'blocked' rows are auto-logged when someone hits the wall, so you also see the
        // organisers who ran out and said nothing — previously invisible.
        '<div class="ad-sec"><h2>Requests &amp; blocks <span id="pb-req-count" class="ad-hint"></span></h2>' +
        '<p class="ad-hint">Anyone who wanted to publish and couldn\'t. <b>Asked</b> means they sent you a message; <b>blocked</b> means they hit the limit and may not have emailed at all.</p>' +
        '<div id="pb-requests"><div class="ad-center">Loading…</div></div></div>' +

        '<div class="ad-sec"><h2>Published on Eventually <span id="pe-count" class="ad-hint"></span></h2>' +
        '<p class="ad-hint">Every event published through Eventually, newest first — the number that matters when the pitch to organisers is “list with us”. <b>Remove from globe</b> is reversible; <b>Delete</b> is not.</p>' +
        '<div id="pe-sum"></div><div id="pe-list"><div class="ad-center">Loading…</div></div></div>' +

        '<div class="ad-sec"><h2>Registrations <span id="rg-count" class="ad-hint"></span></h2>' +
        '<p class="ad-hint">Events where the organiser asked Eventually to collect registrations. ' +
          'Open one to see who registered. <b>These are real names and email addresses</b> — people gave them to attend a specific event, ' +
          'so use them for that event and nothing else.</p>' +
        '<div id="rg-list"><div class="ad-center">Loading…</div></div></div>' +

        '<div class="ad-sec"><h2>Publishers</h2>' +
        '<p class="ad-hint">Everyone who has published an event, most recent first. <b>Remaining</b> is what is left of their allowance in the current window — a publisher at <b>0</b> is blocked until you grant more.</p>' +
        '<div id="pb-roster"><div class="ad-center">Loading publishers…</div></div>' +
        '<button class="ad-btn" id="pb-refresh" type="button" style="margin-top:10px">Refresh</button></div>' +

        '<div class="ad-sec"><h2>Find a publisher</h2>' +
        '<p class="ad-hint">Look someone up by email to see their usage, change their plan, or grant extra slots after an offline payment.</p>' +
        '<div class="ad-row"><div class="ad-field" style="flex:1"><label>Email or user id</label>' +
          '<input id="pb-q" placeholder="name@example.com"></div>' +
          '<div class="ad-field" style="flex:none"><label>&nbsp;</label><button class="ad-btn" id="pb-find">Look up</button></div></div>' +
        '<div id="pb-result"></div></div>';

      document.getElementById('pb-save').onclick = function () {
        const btn = document.getElementById('pb-save'), m = document.getElementById('pb-msg');
        const v = function (id) { return +document.getElementById(id).value; };
        btn.disabled = true;
        patchConfig({ publishing: Object.assign({}, p, {
          enabled: document.getElementById('pb-on').checked,
          windowDays: Math.max(1, v('pb-days') || 365),
          contactEmail: document.getElementById('pb-email').value.trim(),
          limits: { free: v('pb-free'), partner: v('pb-partner'), venue: v('pb-venue'), plus: v('pb-plus') }
        }) }).then(function (rr) {
          btn.disabled = false;
          if (rr && rr.error) { m.textContent = 'Error: ' + rr.error.message; m.style.color = '#b3402a'; return; }
          m.textContent = 'Saved — applies on next app load.'; m.style.color = '';
        });
      };
      document.getElementById('pb-find').onclick = lookupPublisher;
      document.getElementById('pb-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') lookupPublisher(); });
      renderPublishingRequests();
      renderNativeEvents();
      renderRegistrations();
      renderPublisherRoster();
      document.getElementById('pb-refresh').onclick = function () {
        renderPublishingRequests(); renderNativeEvents(); renderRegistrations(); renderPublisherRoster();
      };
    });
  }

  // Roster of everyone who has published. Rows are clickable — selecting one drops the
  // publisher into the lookup below, so granting capacity is two clicks from seeing that
  // they've run out rather than a copy-paste of their email.
  // Queue of people who wanted to publish and couldn't — explicit requests and silent blocks.
  function renderPublishingRequests() {
    const box = document.getElementById('pb-requests');
    const badge = document.getElementById('pb-req-count');
    if (!box) return;
    sb.rpc('admin_publishing_requests', { p_status: 'open', p_limit: 100 }).then(function (r) {
      if (r.error) {
        box.innerHTML = '<p class="ad-hint">Unavailable — run <code>backend/48_publishing_requests.sql</code>.</p>';
        return;
      }
      const rows = r.data || [];
      if (badge) badge.textContent = rows.length ? '· ' + rows.length + ' open' : '· none open';
      if (!rows.length) { box.innerHTML = '<p class="ad-hint">Nothing outstanding — nobody is waiting on more capacity.</p>'; return; }
      box.innerHTML = '<div class="ad-list">' + rows.map(function (q) {
        const asked = q.kind === 'request';
        return '<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + esc(q.email || q.user_id) + '</strong> ' +
          '<span class="ad-hint">· ' + (asked ? 'asked' : 'blocked, no message') + ' · ' + esc(q.plan) +
            ' · ' + (q.used == null ? '?' : q.used) + '/' + (q.capacity == null ? '?' : q.capacity) + ' used' +
            ' · ' + esc(String(q.created_at || '').slice(0, 10)) + '</span>' +
          (q.message ? '<span class="ad-hint" style="display:block;color:var(--ink,inherit);margin-top:4px">“' + esc(q.message) + '”</span>' : '') +
        '</div><div class="ad-row-actions">' +
          '<button class="ad-btn" data-req-manage="' + esc(q.email || q.user_id) + '">Manage</button> ' +
          '<button class="ad-btn" data-req-close="' + esc(q.id) + '" data-req-status="granted">Granted</button> ' +
          '<button class="ad-btn ghost" data-req-close="' + esc(q.id) + '" data-req-status="declined">Declined</button>' +
        '</div></div>';
      }).join('') + '</div>';

      // "Manage" jumps to the grant panel for that person; the status buttons close the row
      // once you've actually granted the slots (or decided not to), so the queue stays true.
      box.querySelectorAll('[data-req-manage]').forEach(function (b) {
        b.onclick = function () {
          const q = document.getElementById('pb-q');
          if (q) { q.value = b.dataset.reqManage; lookupPublisher(); q.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
        };
      });
      box.querySelectorAll('[data-req-close]').forEach(function (b) {
        b.onclick = function () {
          b.disabled = true;
          sb.rpc('admin_resolve_publishing_request', { p_id: b.dataset.reqClose, p_status: b.dataset.reqStatus, p_note: null })
            .then(function () { renderPublishingRequests(); }, function () { b.disabled = false; });
        };
      });
    }, function () { box.innerHTML = '<p class="ad-hint">Failed to load requests.</p>'; });
  }

  /* Everything published through Eventually. Serves two jobs: the supply number
     to watch while pitching organisers, and the only place an APPROVED event can
     be reached — before this, approving one removed it from the review queue and
     left no admin control over it at all. */
  function renderNativeEvents() {
    const box = document.getElementById('pe-list');
    const sum = document.getElementById('pe-sum');
    const badge = document.getElementById('pe-count');
    if (!box) return;

    sb.rpc('admin_native_summary').then(function (r) {
      if (r.error || !r.data || !sum) return;
      const d = r.data;
      const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + v + '</b><span>' + l + '</span></div>'; };
      sum.innerHTML = '<div class="ad-grid" style="margin-bottom:14px">' +
        kpi(d.total || 0, 'Published') + kpi(d.upcoming || 0, 'Upcoming') +
        kpi(d.publishers || 0, 'Publishers') + kpi(d.last_30d || 0, 'New · 30d') +
        kpi(d.pending || 0, 'Awaiting review') + kpi(d.off_globe || 0, 'Off globe') +
        '</div>';
    }, function () {});

    sb.rpc('admin_native_events', { p_limit: 200 }).then(function (r) {
      if (r.error) {
        box.innerHTML = '<p class="ad-hint">Unavailable — run <code>backend/56_admin_native_events.sql</code>.</p>';
        return;
      }
      const rows = r.data || [];
      if (badge) badge.textContent = rows.length ? '· ' + rows.length : '';
      if (!rows.length) {
        box.innerHTML = '<p class="ad-hint">Nothing published through Eventually yet. Every listing so far came from Ticketmaster or a venue feed.</p>';
        return;
      }
      box.innerHTML = '<div class="ad-list">' + rows.map(function (e) {
        const flags = [];
        if (e.moderation === 'pending') flags.push('⏳ awaiting review');
        else if (e.moderation === 'rejected') flags.push('✕ rejected');
        if (e.published === false) flags.push('off globe');
        if (e.chat_enabled) flags.push('live updates on');
        if (e.sponsored) flags.push('★ featured');
        else if (e.feature_requested) flags.push('✦ featuring requested');
        return '<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + (e.upcoming ? '' : '· ') + esc(e.title || '(untitled)') + '</strong>' +
          '<span class="ad-hint" style="display:block">' +
            esc(e.city || '—') + ' · ' + esc(new Date(e.start_time).toLocaleDateString()) +
            ' · by ' + esc(e.publisher || 'unknown') +
            (flags.length ? ' · ' + esc(flags.join(' · ')) : '') + '</span>' +
          '<span class="ad-hint" style="display:block">★ ' + (+e.saves || 0) +
            ' · ♥ ' + (+e.likes || 0) + ' · ✓ ' + (+e.attends || 0) +
            ' · ' + (+e.clicks || 0) + ' ticket clicks</span>' +
        '</div><div class="ad-row-actions">' +
          // The organiser's own page and a QR for it — the same link the approval
          // email now carries. Only offered once an event is approved AND on the
          // globe, because only then does a page exist to point at.
          (e.moderation === 'approved' && e.published !== false
            ? '<button class="ad-btn ghost" data-pe-share="' + esc(e.event_id) + '">Link &amp; QR</button> '
            : '') +
          '<button class="ad-btn ghost" data-pe-pub="' + esc(e.event_id) + '" data-on="' + (e.published === false ? '1' : '0') + '">' +
            (e.published === false ? 'Put back' : 'Remove from globe') + '</button>' +
          '<button class="ad-btn' + (e.sponsored ? ' ghost' : '') + '" data-pe-feat="' + esc(e.event_id) + '" data-on="' + (e.sponsored ? '0' : '1') + '">' +
            (e.sponsored ? 'Unfeature' : 'Feature') + '</button> ' +
          '<button class="ad-btn ghost" data-pe-del="' + esc(e.event_id) + '" data-title="' + esc(e.title || '') + '">Delete</button>' +
        '</div>' +
        '<div class="pb-share" data-sharefor="' + esc(e.event_id) + '" hidden></div>' +
        '</div>';
      }).join('') + '</div>';

      /* THE LINK IS LOOKED UP, NEVER BUILT FROM THE TITLE.
         tools/build-city-pages.js disambiguates city slugs across the whole build —
         London, Canada is `london-ca` — so only the generator knows a page's real
         path. It publishes events/native.json for this, and src/share.js reads it.
         An event approved since the last rebuild is simply not in that file yet,
         and saying so is better than handing you a link that 404s. */
      box.querySelectorAll('[data-pe-share]').forEach(function (b) {
        b.onclick = function () {
          const id = b.dataset.peShare;
          const panel = box.querySelector('[data-sharefor="' + id + '"]');
          if (!panel) return;
          if (!panel.hidden) { panel.hidden = true; return; }
          panel.hidden = false;
          panel.innerHTML = '<span class="ad-hint">Finding the page…</span>';
          if (!window.EventuallyShare) { panel.innerHTML = '<span class="ad-hint">Unavailable right now.</span>'; return; }
          window.EventuallyShare.panel(panel, { eventId: id }).then(function (url) {
            if (!url) {
              panel.innerHTML = '<span class="ad-hint">No page yet. They are rebuilt every few hours — ' +
                'this appears within four hours of the event going live.</span>';
            }
          }, function () { panel.innerHTML = '<span class="ad-hint">Couldn\'t load that.</span>'; });
        };
      });

      box.querySelectorAll('[data-pe-pub]').forEach(function (b) {
        b.onclick = function () {
          b.disabled = true;
          sb.rpc('admin_set_published', { p_event_id: b.dataset.pePub, p_on: b.dataset.on === '1' })
            .then(renderNativeEvents, function () { b.disabled = false; });
        };
      });
      box.querySelectorAll('[data-pe-feat]').forEach(function (b) {
        b.onclick = function () {
          b.disabled = true;
          sb.rpc('admin_set_featured', { p_event_id: b.dataset.peFeat, p_on: b.dataset.on === '1' })
            .then(renderNativeEvents, function () { b.disabled = false; });
        };
      });
      box.querySelectorAll('[data-pe-del]').forEach(function (b) {
        b.onclick = function () {
          // Permanent, and it takes the saves and attendees with it. Name the
          // event in the prompt so a mis-click on a dense list can't slip through.
          if (!confirm('Permanently delete "' + b.dataset.title + '"?\n\nThis cannot be undone. Saves, likes and attendees go with it.\n\nTo take it off the globe without deleting, use “Remove from globe”.')) return;
          b.disabled = true;
          sb.rpc('admin_delete_event', { p_event_id: b.dataset.peDel })
            .then(renderNativeEvents, function () { b.disabled = false; });
        };
      });
    }, function () { box.innerHTML = '<p class="ad-hint">Failed to load.</p>'; });
  }

  /* Events collecting registrations, and who registered.
     The names are NOT loaded with the list — only when someone opens a specific
     event. Personal data shouldn't sit in the page because a panel happened to
     render; it should arrive because somebody asked a question about one event. */
  function renderRegistrations() {
    const box = document.getElementById('rg-list');
    const badge = document.getElementById('rg-count');
    if (!box) return;
    const cache = {};

    sb.rpc('admin_registration_events').then(function (r) {
      if (r.error) {
        box.innerHTML = '<p class="ad-hint">Unavailable — run <code>backend/60_registrations.sql</code>.</p>';
        return;
      }
      const rows = r.data || [];
      const total = rows.reduce(function (a, e) { return a + (+e.registered || 0); }, 0);
      if (badge) badge.textContent = rows.length ? '· ' + rows.length + ' events · ' + total + ' registered' : '';
      if (!rows.length) {
        box.innerHTML = '<p class="ad-hint">No organiser has switched registration on yet. ' +
          'It is offered at publish time, under “How do people get in?”.</p>';
        return;
      }
      box.innerHTML = '<div class="ad-list">' + rows.map(function (e) {
        const cap = e.capacity ? ' of ' + e.capacity : '';
        const flags = [];
        if (e.moderation === 'pending') flags.push('⏳ awaiting review');
        if (e.published === false) flags.push('off globe');
        return '<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + esc(e.title || '(untitled)') + '</strong>' +
          '<span class="ad-hint" style="display:block">' +
            esc(e.city || '—') + ' · ' + esc(new Date(e.start_time).toLocaleDateString()) +
            ' · by ' + esc(e.publisher || 'unknown') +
            (flags.length ? ' · ' + esc(flags.join(' · ')) : '') + '</span>' +
          '<span class="ad-hint" style="display:block"><b>' + (+e.registered || 0) + cap + ' registered</b></span>' +
          '<div class="ad-reg" data-regbox="' + esc(e.event_id) + '" hidden></div>' +
        '</div><div class="ad-row-actions">' +
          '<button class="ad-btn ghost" data-rg-open="' + esc(e.event_id) + '">View list</button>' +
        '</div></div>';
      }).join('') + '</div>';

      box.querySelectorAll('[data-rg-open]').forEach(function (b) {
        b.onclick = function () {
          const id = b.dataset.rgOpen;
          const panel = box.querySelector('[data-regbox="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
          if (!panel) return;
          if (!panel.hidden) { panel.hidden = true; b.textContent = 'View list'; return; }
          panel.hidden = false; b.textContent = 'Hide list';
          panel.innerHTML = '<div class="ad-hint">Loading…</div>';
          sb.rpc('event_registrations', { p_event_id: id }).then(function (rr) {
            if (rr.error) { panel.innerHTML = '<div class="ad-hint">Failed to load.</div>'; return; }
            const list = rr.data || [];
            cache[id] = list;
            if (!list.length) { panel.innerHTML = '<div class="ad-hint">Nobody has registered yet.</div>'; return; }
            panel.innerHTML = '<table class="ad-reg-t"><thead><tr><th>Name</th><th>Email</th><th>Registered</th></tr></thead><tbody>' +
              list.map(function (p) {
                return '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.email) + '</td><td>' +
                  esc(String(p.registered_at || '').slice(0, 10)) + '</td></tr>';
              }).join('') + '</tbody></table>' +
              '<button class="ad-btn ghost" data-rg-csv="1" style="margin-top:8px">Download CSV</button>';
            const dl = panel.querySelector('[data-rg-csv]');
            if (dl) dl.onclick = function () { exportRegCsv(cache[id] || [], id); };
          }, function () { panel.innerHTML = '<div class="ad-hint">Failed to load.</div>'; });
        };
      });
    }, function () { box.innerHTML = '<p class="ad-hint">Failed to load.</p>'; });
  }

  // Same formula-injection guard as the organiser's export: a name beginning
  // =, +, - or @ is a live formula the moment the CSV opens in Excel.
  function exportRegCsv(rows, id) {
    if (!rows.length) return;
    const cell = function (v) {
      let s = String(v == null ? '' : v);
      if (/^[=+\-@]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const lines = ['Name,Email,Registered'];
    rows.forEach(function (r) { lines.push([cell(r.name), cell(r.email), cell(r.registered_at || '')].join(',')); });
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'registrations-' + String(id).replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '.csv';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }

  function renderPublisherRoster() {
    const box = document.getElementById('pb-roster');
    if (!box) return;
    box.innerHTML = '<div class="ad-center">Loading publishers…</div>';
    sb.rpc('admin_publishers', { p_limit: 200 }).then(function (r) {
      if (r.error) {
        box.innerHTML = '<p class="ad-hint">Unavailable — run <code>backend/47_publishers_list.sql</code>. (' + esc(r.error.message) + ')</p>';
        return;
      }
      const rows = r.data || [];
      if (!rows.length) { box.innerHTML = '<p class="ad-hint">Nobody has published an event yet.</p>'; return; }
      box.innerHTML = '<div class="ad-list">' + rows.map(function (p) {
        const limit = +p.plan_limit, granted = +p.granted || 0, used = +p.used || 0;
        const unlimited = limit < 0;
        const capacity = unlimited ? -1 : limit + granted;
        const left = unlimited ? -1 : Math.max(0, capacity - used);
        // A publisher at zero is the actionable state — surface it, don't bury it in a number.
        const state = unlimited ? '<span class="ad-hint">unlimited</span>'
          : (left === 0 ? '<b style="color:#b3402a">0 left — blocked</b>'
                        : '<b>' + left + ' left</b> <span class="ad-hint">of ' + capacity + '</span>');
        return '<div class="ad-list-row">' +
          '<div style="flex:1"><strong>' + esc(p.email || p.user_id) + '</strong> ' +
            '<span class="ad-hint">· ' + esc(p.plan) + (granted ? ' · +' + granted + ' granted' : '') + '</span>' +
            '<span class="ad-hint" style="display:block">' + used + ' this window · ' + (+p.total_ever || 0) + ' all time' +
            (+p.awaiting_review ? ' · ' + p.awaiting_review + ' awaiting review' : '') +
            (+p.off_globe ? ' · ' + p.off_globe + ' off globe' : '') +
            (p.last_published ? ' · last ' + esc(String(p.last_published).slice(0, 10)) : '') +
          '</span></div>' +
          '<div style="text-align:right">' + state +
            '<div><button class="ad-btn" data-pub="' + esc(p.email || p.user_id) + '" style="margin-top:6px">Manage</button></div>' +
          '</div></div>';
      }).join('') + '</div>';
      box.querySelectorAll('[data-pub]').forEach(function (b) {
        b.onclick = function () {
          const q = document.getElementById('pb-q');
          if (q) { q.value = b.dataset.pub; lookupPublisher(); q.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
        };
      });
    }, function (e) { box.innerHTML = '<p class="ad-hint">Failed: ' + esc(String((e && e.message) || e)) + '</p>'; });
  }

  function lookupPublisher() {
    const q = document.getElementById('pb-q').value.trim();
    const out = document.getElementById('pb-result');
    if (!q) { out.innerHTML = ''; return; }
    out.innerHTML = '<p class="ad-hint">Looking up…</p>';
    sb.rpc('admin_publisher_lookup', { p_q: q }).then(function (r) {
      const d = r && r.data;
      if (!d || !d.found) { out.innerHTML = '<p class="ad-hint">No user found for “' + esc(q) + '”.</p>'; return; }
      const qt = d.quota || {}, plan = qt.plan || 'free';
      const cap = qt.unlimited ? '∞' : qt.capacity;
      const msg = '<span id="pb-msg2" class="ad-hint"></span>';
      out.innerHTML =
        '<p class="ad-hint" style="margin-top:14px"><strong>' + esc(d.email || d.user_id) + '</strong> — ' +
          (qt.used || 0) + ' of ' + cap + ' posts used' +
          (qt.next_slot_at ? ' · next slot frees up ' + esc(qt.next_slot_at) : '') +
          ' · plan <strong>' + esc(plan) + '</strong>' + (qt.extra ? ' (includes +' + qt.extra + ' granted)' : '') + '</p>' +
        '<div class="ad-row"><div class="ad-field"><label>Plan</label><select id="pb-plan">' +
          ['free', 'partner', 'venue', 'plus'].map(function (k) {
            return '<option value="' + k + '"' + (plan === k ? ' selected' : '') + '>' + k + '</option>';
          }).join('') + '</select></div>' +
          '<div class="ad-field"><label>&nbsp;</label><button class="ad-btn" id="pb-plan-save">Set plan</button></div></div>' +
        '<p class="ad-hint" style="margin:16px 0 4px"><strong>Grant extra slots</strong> — for capacity paid for offline. Leave “valid to” blank for no expiry.</p>' +
        '<div class="ad-row">' +
          '<div class="ad-field"><label>Slots</label><input id="pb-slots" type="number" min="1" value="10"></div>' +
          '<div class="ad-field"><label>Valid from</label><input id="pb-from" type="date" value="' + new Date().toISOString().slice(0, 10) + '"></div>' +
          '<div class="ad-field"><label>Valid to</label><input id="pb-to" type="date"></div>' +
          '<div class="ad-field"><label>Invoice / ref</label><input id="pb-ref" placeholder="INV-1042"></div>' +
        '</div>' +
        '<div class="ad-row"><div class="ad-field" style="flex:1"><label>Note</label>' +
          '<input id="pb-note" placeholder="Paid offline — Globe Theatre 2026/27 season"></div></div>' +
        '<button class="ad-btn" id="pb-grant">Grant slots</button> ' + msg +
        '<p class="ad-hint" style="margin:16px 0 4px"><strong>Grant history</strong></p>' + creditRows(d.credits || []) +
        '<p class="ad-hint" style="margin:16px 0 4px"><strong>Recent posts</strong></p>' + postRows(d.recent || []);

      const say = function (t, bad) {
        const m = document.getElementById('pb-msg2');
        if (m) { m.textContent = t; m.style.color = bad ? '#b3402a' : ''; }
      };
      document.getElementById('pb-plan-save').onclick = function () {
        sb.rpc('admin_set_publishing_plan', { p_user: d.user_id, p_plan: document.getElementById('pb-plan').value })
          .then(function (rr) {
            if (rr && rr.error) { say('Error: ' + rr.error.message, true); return; }
            lookupPublisher();
          });
      };
      document.getElementById('pb-grant').onclick = function () {
        const slots = +document.getElementById('pb-slots').value;
        if (!slots || slots < 1) { say('Enter at least 1 slot.', true); return; }
        sb.rpc('admin_grant_slots', {
          p_user: d.user_id, p_slots: slots,
          p_valid_from: document.getElementById('pb-from').value || null,
          p_valid_to: document.getElementById('pb-to').value || null,
          p_note: document.getElementById('pb-note').value || null,
          p_order_ref: document.getElementById('pb-ref').value || null
        }).then(function (rr) {
          if (rr && rr.error) { say('Grant failed: ' + rr.error.message, true); return; }
          lookupPublisher();
        });
      };
      out.querySelectorAll('[data-revoke]').forEach(function (b) {
        b.onclick = function () {
          if (!confirm('Revoke this grant? The slots stop counting immediately.')) return;
          sb.rpc('admin_revoke_slots', { p_id: b.dataset.revoke }).then(function () { lookupPublisher(); });
        };
      });
    }, function (e) { out.innerHTML = '<p class="ad-hint">Lookup failed: ' + esc(String((e && e.message) || e)) + '</p>'; });
  }

  function creditRows(rows) {
    if (!rows.length) return '<p class="ad-hint">No extra slots granted.</p>';
    return '<div class="ad-list">' + rows.map(function (c) {
      const dead = !!c.revoked_at;
      return '<div class="ad-list-row"' + (dead ? ' style="opacity:.5"' : '') + '>' +
        '<div><strong>+' + c.slots + ' slots</strong> ' +
        '<span class="ad-hint">' + esc(c.valid_from || '') + ' → ' + esc(c.valid_to || 'no end') +
        (c.order_ref ? ' · ' + esc(c.order_ref) : '') + (c.note ? ' · ' + esc(c.note) : '') +
        (dead ? ' · REVOKED' : '') + '</span></div>' +
        (dead ? '' : '<button class="ad-btn" data-revoke="' + esc(c.id) + '">Revoke</button>') +
        '</div>';
    }).join('') + '</div>';
  }
  function postRows(rows) {
    if (!rows.length) return '<p class="ad-hint">No events published yet.</p>';
    return '<div class="ad-list">' + rows.map(function (e) {
      return '<div class="ad-list-row"><div><strong>' + esc(e.title || '(untitled)') + '</strong> ' +
        '<span class="ad-hint">' + esc(e.city || '') + ' · posted ' + esc(String(e.created_at || '').slice(0, 10)) +
        ' · ' + esc(e.moderation || 'approved') + (e.published === false ? ' · off globe' : '') + '</span></div></div>';
    }).join('') + '</div>';
  }

  /* ---------------- Review / moderate pending events ---------------- */
  /* DOES THIS EVENT SIT WHERE IT SAYS IT DOES?
   *
   * The publish form guards this at source now, but the form is one client and the
   * review queue is the last point where a human sees the event before it reaches the
   * globe. "Signing/Spelling Bee" arrived saying Abuja and sitting 236 km east of it,
   * and the queue gave the reviewer no hint — it was approved, and the Abuja panel then
   * showed 2 events instead of 3 because the panel fetches a BOX around the city.
   *
   * Measured against the IMPORTED events that already claim that city — their median
   * point, which one bad row cannot drag. Returns null when we have nothing to compare
   * with, because a city we do not cover yet is not evidence of an error.
   */
  const kmApart = function (aLat, aLon, bLat, bLon) {
    const R = 6371, t = function (x) { return x * Math.PI / 180; };
    const dLat = t(bLat - aLat), dLon = t(bLon - aLon);
    const h = Math.sin(dLat / 2) * Math.sin(dLat / 2)
            + Math.cos(t(aLat)) * Math.cos(t(bLat)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  };
  function cityPoints(cities) {
    // One small query per distinct city — there are rarely more than a handful pending.
    return Promise.all(cities.map(function (c) {
      return sb.from('events').select('lat,lon').eq('city', c).eq('is_native', false).limit(60)
        .then(function (r) {
          const rows = (r.data || []).filter(function (x) { return x.lat != null; });
          if (!rows.length) return [c, null];
          const mid = function (a) { const s = a.slice().sort(function (x, y) { return x - y; }); return s[Math.floor(s.length / 2)]; };
          return [c, { lat: mid(rows.map(function (x) { return x.lat; })), lon: mid(rows.map(function (x) { return x.lon; })), n: rows.length }];
        }).catch(function () { return [c, null]; });
    })).then(function (pairs) {
      const m = {}; pairs.forEach(function (p) { m[p[0]] = p[1]; }); return m;
    });
  }

  function renderReview(body) {
    body.innerHTML = '<div class="ad-center">Loading pending events…</div>';
    sb.rpc('pending_events').then(function (r) {
      const rows = r.data || [];
      if (r.error) { body.innerHTML = '<div class="ad-center">Could not load (' + esc(r.error.message) + ').</div>'; return; }
      pendingCount = rows.length; setPendingBadge();     // keep the tab badge in sync
      if (!rows.length) { body.innerHTML = '<div class="ad-sec"><h2>Review Events</h2><p class="ad-hint">Nothing pending — all caught up. ✓</p></div>'; return; }
      let html = '<div class="ad-sec"><h2>Review (' + rows.length + ')</h2>' +
        '<p class="ad-hint">New events wait here for your approval before they appear on the globe; editing an approved event sends it back. ' +
        'Featuring requests are decided here too — the organiser is emailed your decision. ' +
        'A picture added to an event that is already live waits here as well: the event keeps running, ' +
        'showing whatever it shows now, until you approve the new one.</p>';
      // One decision per card. A new event that asked to be featured gets three choices;
      // an event that is already live with an open request gets Feature / Decline.
      const tag = function (text, feat) {
        return '<span style="display:inline-block;font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;margin:0 6px 4px 0;' +
          (feat ? 'background:#FDF1E7;color:#8A3B1E' : 'background:#EFE8DD;color:#6B5E4E') + '">' + text + '</span>';
      };
      rows.forEach(function (e) {
        // Before 77, pending_events() returned ONLY pending rows and no moderation field.
        const isNew = (e.moderation || 'pending') === 'pending';
        const wantsFeature = !!e.feature_requested && !e.sponsored;
        const id = esc(e.event_id);
        const btn = function (cls, decision, label, ask) {
          return '<button class="' + cls + ' rv-act" data-id="' + id + '" data-d="' + decision + '"' + (ask ? ' data-ask="' + ask + '"' : '') + '>' + label + '</button>';
        };
        // A picture waiting on an event that is ALREADY LIVE is its own decision:
        // the event keeps running with whatever it shows now, and only the new
        // picture is approved or dropped.
        const imgWaiting = !!e.image_pending;
        const tags = tag(isNew ? 'New event' : 'Already live', false) +
          (wantsFeature ? tag('✦ Featuring requested', true) : '') +
          (imgWaiting ? tag('🖼 Picture waiting', true) : '') +
          (e.sponsored ? tag('★ Featured', true) : '');
        const actions = isNew
          ? (wantsFeature ? btn('ad-save', 'approve_feature', 'Approve &amp; feature') + btn('an-act', 'approve', 'Approve', 'feature')
                          : btn('ad-save', 'approve', 'Approve')) +
            btn('an-act an-danger', 'reject', 'Reject', 'reject')
          : (imgWaiting ? btn('ad-save', 'approve_image', 'Approve picture') + btn('an-act an-danger', 'reject_image', 'Reject picture') : '') +
            (wantsFeature ? btn(imgWaiting ? 'an-act' : 'ad-save', 'feature', 'Feature') + btn('an-act', 'decline_feature', 'Decline featuring', 'feature') : '');
        // Both pictures side by side when one is replacing another, so the choice
        // is "instead of what?" rather than "is this alright on its own?".
        const shot = function (src, label) {
          return '<figure style="margin:0"><img src="' + esc(src) + '" alt="" ' +
            'style="display:block;width:132px;height:88px;object-fit:cover;border-radius:8px;border:1px solid #E3DAcc">' +
            '<figcaption style="font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:#8A7F6E;margin-top:4px">' + label + '</figcaption></figure>';
        };
        const images = (imgWaiting || e.image_url)
          ? '<div style="display:flex;gap:10px;margin-top:9px;flex-wrap:wrap">' +
              (e.image_url ? shot(e.image_url, isNew ? 'Picture' : 'On the event now') : '') +
              (imgWaiting ? shot(e.image_pending, e.image_url ? 'Proposed' : 'Waiting for review') : '') +
            '</div>'
          : '';
        html += '<div class="rv-row" data-id="' + id + '">' +
          '<div class="rv-main"><div>' + tags + '</div><strong>' + esc(e.title) + '</strong>' +
          '<small>' + esc(e.category || '') + ' · ' + esc(e.city || '') + ' · ' + (e.start_time ? new Date(e.start_time).toLocaleDateString() : '') + '</small>' +
          (e.description ? '<p class="rv-desc">' + esc(e.description) + '</p>' : '') + images + '</div>' +
          // .rv-actions is flex:none in admin.css — fine for two buttons, but three would
          // crowd out the event text, so let them wrap inside a fixed width.
          '<div class="rv-actions" style="flex:0 1 auto;flex-wrap:wrap;justify-content:flex-end;max-width:290px">' + actions + '</div></div>';
      });
      body.innerHTML = html + '</div>';

      /* LOCATION CHECK, filled in after the cards are drawn. Deliberately not blocking
         the render: a reviewer should never wait on it, and if the lookup fails the queue
         still works exactly as before — it just offers no opinion. */
      (function () {
        const byCity = {};
        rows.forEach(function (e) { if (e.city && e.lat != null) byCity[e.city] = 1; });
        const cities = Object.keys(byCity);
        if (!cities.length) return;
        cityPoints(cities).then(function (points) {
          rows.forEach(function (e) {
            const p = e.city && points[e.city];
            if (!p || e.lat == null) return;
            const off = kmApart(e.lat, e.lon, p.lat, p.lon);
            if (off <= 100) return;
            const row = body.querySelector('.rv-row[data-id="' + (window.CSS && CSS.escape ? CSS.escape(e.event_id) : e.event_id) + '"]');
            const slot = row && row.querySelector('.rv-main > div');
            if (!slot) return;
            const warn = document.createElement('span');
            warn.style.cssText = 'display:inline-block;font-size:11px;font-weight:600;padding:2px 8px;'
              + 'border-radius:999px;margin:0 6px 4px 0;background:#FBE9E7;color:#B3402A';
            warn.textContent = '📍 ' + Math.round(off) + ' km from ' + e.city;
            warn.title = 'This event is stored ' + Math.round(off) + ' km from where the other '
              + p.n + ' events in ' + e.city + ' are. It will not show in that city’s panel, '
              + 'which fetches a box around the city. Worth checking before approving.';
            slot.appendChild(warn);
          });
        });
      })();

      body.querySelectorAll('.rv-act').forEach(function (b) {
        b.onclick = function () {
          let reason = null;
          if (b.dataset.ask === 'reject') {
            reason = prompt('Reason for rejection (the organiser will see this):', '');
            if (reason === null) return;
          } else if (b.dataset.ask === 'feature') {
            reason = prompt('Not featuring it. Reason for the organiser (optional — leave blank to give none):', '');
            if (reason === null) return;
          }
          b.disabled = true;
          sb.rpc('review_event', { p_id: b.dataset.id, p_decision: b.dataset.d, p_reason: reason || null }).then(function (r) {
            const err = (r && r.error && r.error.message) || (r && r.data && r.data.error);
            if (err) {
              // Before 77 is run, review_event doesn't exist. Keep approving and rejecting
              // working through the old moderate_event rather than locking the queue.
              if (/review_event/.test(String(err)) && (b.dataset.d === 'approve' || b.dataset.d === 'reject')) {
                sb.rpc('moderate_event', { p_id: b.dataset.id, p_status: b.dataset.d === 'approve' ? 'approved' : 'rejected',
                  p_reason: b.dataset.d === 'reject' ? reason : null }).then(function () { renderReview(body); });
                return;
              }
              b.disabled = false;
              alert('Could not save: ' + err + (/review_event/.test(String(err)) ? '\n\nRun backend/77_feature_in_review.sql first.' : ''));
              return;
            }
            renderReview(body);
          }, function (x) { b.disabled = false; alert('Could not save: ' + ((x && x.message) || x)); });
        };
      });
    });
  }

  // Merge a partial into app_config.config and save (admin RLS).
  function patchConfig(partial) {
    return sb.from('app_config').select('config').eq('id', 1).maybeSingle().then(function (r) {
      const c = Object.assign({}, (r.data && r.data.config) || {}, partial);
      return sb.from('app_config').update({ config: c, updated_at: new Date().toISOString() }).eq('id', 1);
    });
  }
  // Like patchConfig, but MERGES `fields` into config.plus (read fresh) instead of
  // replacing it — plus{} holds the price AND the launch switches, saved from two
  // different forms. `extra` = other top-level keys to replace in the same write.
  function patchPlus(fields, extra) {
    return sb.from('app_config').select('config').eq('id', 1).maybeSingle().then(function (r) {
      const cur = (r.data && r.data.config) || {};
      const c = Object.assign({}, cur, extra || {}, { plus: Object.assign({}, cur.plus || {}, fields) });
      return sb.from('app_config').update({ config: c, updated_at: new Date().toISOString() }).eq('id', 1);
    });
  }
  /* ================= AI POSTER INTAKE =======================================
     An organiser who already has a poster says "I'll do it later" and never comes
     back. The form was never the obstacle — doing the work twice is. So we take the
     poster they already have, read it once, and send them a link: check this, press
     Publish. Their whole effort is opening a link.

     Deliberately admin-only for now. That removes the account barrier entirely (the
     organiser never signs up), and it means no public upload endpoint, no rate
     limiting, no abuse surface — the smallest thing that tests whether organisers
     will say yes when the work is already done for them. */
  const INTAKE_FN = cfg.supabaseUrl.replace(/\/+$/, '') + '/functions/v1/intake';
  /* ⚠️ A SEPARATE COPY: the admin portal does not load `src/data.js`. Alphabetical,
     like every other category list in the product — see `categoryNames()` there. */
  const INTAKE_CATS = ['Arts', 'Business', 'Comedy', 'Community', 'Expos & Fairs',
                       'Family', 'Film & Media', 'Food & Drink', 'Music', 'Nightlife',
                       'Sports', 'Tech'];
  let intakeDraft = null;      // the draft being worked on, or null
  let intakeShots = [];        // { url, path } for each uploaded image

  // Downscale before upload. Two reasons, and the second is the one that matters:
  // the model is billed by image size, and canvas re-encoding strips EXIF, so a
  // phone photo's GPS coordinates never leave the device.
  function intakeShrink(file) {
    return new Promise(function (resolve, reject) {
      const done = function (src, w0, h0) {
        const s = Math.min(1, 1400 / Math.max(w0, h0));
        const w = Math.max(1, Math.round(w0 * s)), h = Math.max(1, Math.round(h0 * s));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        c.getContext('2d').drawImage(src, 0, 0, w, h);
        c.toBlob(function (b) { b ? resolve(b) : reject(new Error('encode')); }, 'image/jpeg', 0.85);
      };
      if (window.createImageBitmap) {
        createImageBitmap(file, { imageOrientation: 'from-image' })
          .then(function (bm) { done(bm, bm.width, bm.height); bm.close && bm.close(); }, function () { reject(new Error('decode')); });
      } else {
        const img = new Image(), u = URL.createObjectURL(file);
        img.onload = function () { URL.revokeObjectURL(u); done(img, img.naturalWidth, img.naturalHeight); };
        img.onerror = function () { URL.revokeObjectURL(u); reject(new Error('decode')); };
        img.src = u;
      }
    });
  }

  function intakeCall(action, payload) {
    return sb.auth.getSession().then(function (r) {
      const tok = r && r.data && r.data.session && r.data.session.access_token;
      return fetch(INTAKE_FN, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey, Authorization: 'Bearer ' + tok },
        body: JSON.stringify(Object.assign({ action: action }, payload || {}))
      }).then(function (res) { return res.json().catch(function () { return { error: 'http_' + res.status }; }); });
    });
  }

  function intakeField(key, label, value, type) {
    const lo = intakeDraft && intakeDraft.confidence && +intakeDraft.confidence[key] < 0.7 && value;
    return '<div class="ad-field"><label>' + esc(label) +
      (lo ? ' <span style="color:#8a6d1e">· check this</span>' : '') + '</label>' +
      '<input id="in-' + key + '" type="' + (type || 'text') + '" value="' + esc(value == null ? '' : value) + '"></div>';
  }

  function renderIntake(body) {
    body.innerHTML =
      '<div class="ad-sec"><h2>Poster intake</h2>' +
      '<p class="ad-hint">Take the poster an organiser already has. AI reads it, you check it, ' +
      'then send them one link to review and publish. They never need an account.</p>' +

      '<div class="ad-field"><label>Poster, flyer, or a screenshot of their Instagram post</label>' +
      '<input type="file" id="in-files" accept="image/*" multiple>' +
      '<span class="ad-hint">Up to 3 images. A screenshot of the post is often better than the poster alone &mdash; ' +
      'captions usually carry the year, the price or the ticket link the artwork leaves out.</span></div>' +
      '<div id="in-thumbs" class="ad-hint"></div>' +

      '<div class="ad-field"><label>Anything they told you (optional)</label>' +
      '<textarea id="in-note" placeholder="e.g. &quot;it&rsquo;s the Saturday one, tickets at the door&quot;"></textarea></div>' +

      '<div><button class="ad-save" id="in-read">Read the poster</button> ' +
      '<span class="ad-saved" id="in-status"></span></div>' +
      '<div id="in-result"></div></div>' +

      /* TWO TOGGLES, BOTH OFF BY DEFAULT — the quiet view is the useful one.
         A few test runs leave this list mostly repeats and dead drafts, and a
         list you have to read past is one you stop reading. Nothing is hidden
         permanently: both switches bring it straight back, which is why this is
         filtering and not deleting. */
      '<div class="ad-sec" style="margin-top:18px"><h2>Recent intakes</h2>' +
      '<div class="ad-hint" style="margin-bottom:8px">' +
        '<label style="margin-right:14px"><input type="checkbox" id="in-show-expired"> Show expired</label>' +
        '<label><input type="checkbox" id="in-show-dupes"> Show every repeat</label>' +
        '<span id="in-hidden-note" style="margin-left:10px"></span></div>' +
      '<div class="ad-list" id="in-list"><span class="ad-hint">Loading…</span></div></div>';

    const fileEl = document.getElementById('in-files');
    const thumbs = document.getElementById('in-thumbs');
    const status = document.getElementById('in-status');

    fileEl.onchange = function () {
      const files = Array.prototype.slice.call(fileEl.files || []).slice(0, 3);
      if (!files.length) return;
      intakeShots = [];
      thumbs.textContent = 'Uploading…';
      let done = 0;
      files.forEach(function (f, i) {
        intakeShrink(f).then(function (blob) {
          // First path segment is the user id: that is what the storage policies in
          // 85_event_images.sql check, so this reuses the rules already in place.
          const path = me.id + '/intake-' + Date.now() + '-' + i + '.jpg';
          return sb.storage.from('event-images').upload(path, blob, { contentType: 'image/jpeg', upsert: false })
            .then(function (r) {
              if (r.error) throw r.error;
              const pub = sb.storage.from('event-images').getPublicUrl(path);
              intakeShots.push({ url: pub.data.publicUrl, path: path });
            });
        }).then(function () {
          if (++done === files.length) {
            thumbs.innerHTML = intakeShots.map(function (s) {
              return '<img src="' + esc(s.url) + '" style="height:90px;border-radius:8px;margin:6px 6px 0 0">';
            }).join('');
          }
        }, function (e) { thumbs.textContent = 'Upload failed: ' + (e.message || e); });
      });
    };

    document.getElementById('in-read').onclick = function () {
      const note = document.getElementById('in-note').value.trim();
      if (!intakeShots.length && !note) { status.textContent = 'Add a poster or a note first'; status.style.color = '#b3402a'; return; }
      status.style.color = ''; status.textContent = 'Reading…';
      this.disabled = true;
      const btn = this;
      intakeCall('extract', { poster_urls: intakeShots.map(function (s) { return s.url; }),
                              poster_path: (intakeShots[0] || {}).path, note: note })
        .then(function (r) {
          btn.disabled = false;
          if (r.error) { status.textContent = 'Failed: ' + r.error + (r.detail ? ' — ' + r.detail : ''); status.style.color = '#b3402a'; return; }
          /* ALREADY HAVE THIS ONE?
             The server read the poster, found something with the same title, and
             wrote NOTHING. Nothing is created until a person looks at the list
             below and says to. This is what stops the third attempt at one gala
             from quietly becoming the third row. */
          if (r.duplicate) {
            status.textContent = 'Read it — but we may already have this.';
            status.style.color = '#8a6d1e';
            showIntakeDuplicate(r);
            return;
          }
          status.textContent = 'Read it.';
          intakeDraft = r.draft;
          renderIntakeDraft();
          // Pin it straight away rather than leaving it as a button to remember. The
          // model has already given us a venue and a city, which is all the geocoder
          // needs — and a missing pin used to surface as a dead end on the ORGANISER'S
          // screen, which is the worst place to discover it.
          intakeGeocode();
          loadIntakeList();
        });
    };

    // The two filters re-render from the rows already fetched — no round trip, so
    // flicking them on and off to find a draft costs nothing.
    ['in-show-expired', 'in-show-dupes'].forEach(function (id) {
      const box = document.getElementById(id);
      if (box) box.onchange = function () { loadIntakeList(); };
    });

    loadIntakeList();
  }

  /* WHAT WE ALREADY HAVE THAT LOOKS LIKE THIS ONE.
     Shown INSTEAD of the form, not above it: an editable form with a warning over
     it reads as "carry on", and carrying on is what makes the duplicate. Every
     match names its date and city, because that is what separates a genuine
     repeat from a recurring night — "Afro Beat Night 5" really did run three
     times, and those three rows are correct. */
  function showIntakeDuplicate(r) {
    const host = document.getElementById('in-result');   // the same panel the draft form uses
    if (!host) return;
    const p = r.fields || {};
    const rows = (r.similar || []).map(function (s) {
      const where = [s.date || 'no date', s.city || '—'].join(' · ');
      const what = s.kind === 'event'
        ? (s.on_globe ? '<b style="color:#3f7d52">on the globe</b>' : 'an event')
        : ('draft · <b>' + esc(s.status || '') + '</b>' +
           (s.on_globe ? ' · <b style="color:#3f7d52">on the globe</b>' : ''));
      return '<div class="ad-li"><span><b>' + esc(s.title) + '</b> · ' + esc(where) + ' · ' + what +
        (s.same_date ? ' · <b style="color:#b3402a">same date</b>' : ' · <span style="color:#8a6d1e">different date</span>') +
        '</span><span>' +
        (s.kind === 'draft'
          ? '<button class="ad-regen in-open" data-id="' + esc(s.id) + '">Open</button>'
          : '') +
        '</span></div>';
    }).join('');

    host.innerHTML =
      '<div class="ad-card"><h3 style="margin-top:0">We may already have this one</h3>' +
      '<p class="ad-hint">The poster reads as <b>' + esc(p.name || '(no title)') + '</b>' +
      (p.date ? ' on <b>' + esc(p.date) + '</b>' : '') +
      (p.city ? ' in <b>' + esc(p.city) + '</b>' : '') + '. ' +
      'Nothing has been saved yet.</p>' +
      rows +
      '<p class="ad-hint" style="margin-top:12px">A recurring night is not a duplicate — check the dates above. ' +
      'If this really is a new occurrence, make it.</p>' +
      '<button class="ad-save" id="in-anyway">Make it anyway</button> ' +
      '<button class="ad-regen" id="in-cancel">Cancel</button></div>';

    document.getElementById('in-cancel').onclick = function () { host.innerHTML = ''; };
    document.getElementById('in-anyway').onclick = function () {
      const b = this; b.disabled = true; b.textContent = 'Creating…';
      // The fields the model already read, posted straight back — no second read,
      // so changing your mind costs nothing.
      intakeCall('create_draft', {
        fields: r.fields, confidence: r.confidence, warnings: r.warnings,
        poster_url: r.poster_url, poster_path: r.poster_path
      }).then(function (res) {
        if (res && res.ok) {
          intakeDraft = res.draft;
          renderIntakeDraft();
          intakeGeocode();
          loadIntakeList();
          return;
        }
        b.disabled = false; b.textContent = 'Make it anyway';
        alert('Could not create it' + (res && res.error ? ' (' + res.error + ')' : '') + '.');
      }, function () { b.disabled = false; b.textContent = 'Make it anyway'; alert('Could not reach the server.'); });
    };
    // "Open" on a matching draft uses the same handler the list below does.
    host.querySelectorAll('.in-open').forEach(function (b) {
      b.onclick = function () {
        intakeCall('get', { id: b.dataset.id }).then(function (res) {
          if (res && res.ok) { intakeDraft = res.draft; renderIntakeDraft(); }
        });
      };
    });
  }

  /* The extracted event, as an editable form. Everything the model was unsure about
     is marked "check this" rather than shown as a number — a number invites arguing
     with the score instead of reading the field. */
  function renderIntakeDraft() {
    const box = document.getElementById('in-result');
    if (!box || !intakeDraft) return;
    const p = intakeDraft.payload || {};
    const warn = (intakeDraft.warnings || []).map(function (w) {
      return '<div class="ad-li"><span>⚠ ' + esc(w) + '</span></div>';
    }).join('');

    box.innerHTML =
      '<hr style="border:none;border-top:1px solid var(--line);margin:18px 0">' +
      (warn ? '<div class="ad-field"><label>Worth checking</label><div class="ad-list">' + warn + '</div></div>' : '') +
      intakeField('name', 'Event name', p.name) +
      '<div class="ad-row">' + intakeField('date', 'Date', p.date, 'date') +
        intakeField('start', 'Start', p.start, 'time') + intakeField('end', 'End (optional)', p.end, 'time') + '</div>' +
      '<div class="ad-row">' + intakeField('venue', 'Venue', p.venue) + intakeField('city', 'City', p.city) + '</div>' +
      intakeField('address', 'Address', p.address) +
      '<div class="ad-field"><label>Category</label><select id="in-category">' +
        '<option value="">—</option>' +
        INTAKE_CATS.map(function (c) { return '<option' + (c === p.category ? ' selected' : '') + '>' + c + '</option>'; }).join('') +
      '</select></div>' +
      '<div class="ad-field"><label>Description</label><textarea id="in-description">' + esc(p.description || '') + '</textarea></div>' +
      '<div class="ad-row">' + intakeField('price_text', 'Price', p.price_text) + intakeField('ticket_url', 'Ticket link', p.ticket_url) + '</div>' +
      '<div class="ad-row">' + intakeField('organiser_name', 'Organiser', p.organiser_name) +
        intakeField('organiser_email', 'Their email', p.organiser_email) + '</div>' +
      '<div class="ad-field"><label>Location on the map</label>' +
        '<input id="in-geo-q" placeholder="Leave blank to search automatically, or type the place yourself">' +
        '<button class="ad-regen" id="in-geo" style="margin-top:8px">Find this place</button> ' +
        '<span class="ad-hint" id="in-geo-out">' +
          (p.lat != null ? 'Pinned at ' + (+p.lat).toFixed(3) + ', ' + (+p.lon).toFixed(3) + (p.timezone ? ' · ' + esc(p.timezone) : '') : 'Not pinned yet — needed before it can be published.') +
        '</span></div>' +
      '<div><button class="ad-save" id="in-link">Create the review link</button> ' +
        '<span class="ad-saved" id="in-link-out"></span></div>';

    document.getElementById('in-geo').onclick = intakeGeocode;
    document.getElementById('in-link').onclick = intakeMakeLink;
  }

  // Read the form back into the draft payload. One place, so nothing is saved from
  // a stale object.
  function intakeCollect() {
    const g = function (k) { const e = document.getElementById('in-' + k); return e ? e.value.trim() : ''; };
    const p = Object.assign({}, intakeDraft.payload || {});
    ['name', 'date', 'start', 'end', 'venue', 'city', 'address', 'price_text',
     'ticket_url', 'organiser_name', 'organiser_email'].forEach(function (k) { p[k] = g(k) || null; });
    p.category = g('category') || null;
    p.description = g('description') || null;
    return p;
  }

  /* The geocoder the app already uses, so a poster that says only "The Exchange,
     Regina" ends up with the same pin, address, timezone and country a hand-filled
     event would have had. */
  /* Several attempts, narrowing as it goes, then the city as a floor.
     One try is not enough, and the failure that proved it is worth keeping: the very
     first real poster gave "Hungarian Cultural & Social Club, Regina", which Nominatim
     returns NOTHING for — while "Hungarian Club, Regina" lands on exactly the right
     building. Long formal venue names and "&" are what break it, so the chain strips
     them. The last step is the city itself, which always resolves and puts the event
     in the right place on the globe even when the venue cannot be found at all.
     Anything approximate says so, because a silent city-centre pin is a wrong pin. */
  // The identity of a pinned place: change either part and the old coordinates are
  // no longer an answer to the question being asked.
  function geoFor(p) {
    return String((p.venue || '') + '|' + (p.city || '')).trim().toLowerCase();
  }
  function intakePinned(p) {
    return p && p.lat != null && p.lon != null && p.geo_for === geoFor(p);
  }

  function intakeGeoQueries(p) {
    const qs = [];
    const city = (p.city || '').trim();
    const venue = (p.venue || '').trim();
    const addr = (p.address || '').trim();
    const join = function (a) { return a.filter(Boolean).join(', '); };
    if (venue) qs.push(join([venue, city]));
    if (addr) qs.push(join([addr, city]));
    if (venue.indexOf('&') > -1) qs.push(join([venue.replace(/&/g, 'and'), city]));
    // "Hungarian Cultural & Social Club" → "Hungarian Club". Venue names are usually
    // <distinguishing word> … <type word>, and the middle is what the geocoder trips on.
    const w = venue.replace(/&/g, ' ').split(/\s+/).filter(Boolean);
    if (w.length > 2) qs.push(join([w[0] + ' ' + w[w.length - 1], city]));
    if (city) qs.push(city);
    return qs.filter(function (q, i) { return q && qs.indexOf(q) === i; }).slice(0, 5);
  }

  function intakeGeocode() {
    const out = document.getElementById('in-geo-out');
    const typed = (document.getElementById('in-geo-q') || {}).value;
    const p = intakeCollect();
    if (!window.EventuallyGeo) { out.textContent = 'Geocoder not loaded.'; return; }
    const queries = (typed && typed.trim()) ? [typed.trim()] : intakeGeoQueries(p);
    if (!queries.length) { out.textContent = 'Add a venue or city first.'; return; }

    let i = 0;
    out.textContent = 'Looking…';
    const attempt = function () {
      if (i >= queries.length) {
        out.innerHTML = '<b style="color:#b3402a">Not found.</b> Type the place yourself above and try again ' +
          '— or search it on OpenStreetMap and paste the name it uses.';
        return;
      }
      const q = queries[i++];
      window.EventuallyGeo.forward(q).then(function (r) {
        if (!r) {
          // Nominatim asks for no more than one request a second.
          setTimeout(attempt, 1100);
          return;
        }
        p.lat = r.lat; p.lon = r.lon;
        p.city = p.city || r.city || null;
        p.country = r.country || p.country || null;
        if (window.EventuallyTZ) {
          const g = window.EventuallyTZ.guess(r.countryCode);
          p.timezone = (g && g.zone) || p.timezone || null;
        }
        /* Remember WHAT was pinned, not just where. Editing the city afterwards used to
           leave the old coordinates in place, and the first test of this shipped an event
           labelled "abuja" sitting at Regina's coordinates, with Canada as its country and
           America/Regina as its timezone. It was on the globe — over Saskatchewan — so it
           looked missing. A pin has to be invalidated when the place it was found for
           changes. */
        p.geo_for = geoFor(p);
        intakeDraft.payload = p;
        const cityOnly = q === (p.city || '').trim();
        out.innerHTML = (cityOnly ? '<b style="color:#8a6d1e">Approximate</b> — pinned on ' + esc(q) +
                                    ' itself, not the venue. ' : 'Pinned on “' + esc(q) + '”. ') +
          r.lat.toFixed(3) + ', ' + r.lon.toFixed(3) +
          (p.country ? ' · ' + esc(p.country) : '') + (p.timezone ? ' · ' + esc(p.timezone) : '');
      }, function () { setTimeout(attempt, 1100); });
    };
    attempt();
  }

  function intakeMakeLink() {
    const out = document.getElementById('in-link-out');
    const p = intakeCollect();
    if (p.lat == null) { out.textContent = 'Find the place on the map first.'; out.style.color = '#b3402a'; return; }
    if (!intakePinned(p)) {
      out.textContent = 'The venue or city changed since you pinned it — press "Find this place" again.';
      out.style.color = '#b3402a';
      return;
    }
    out.style.color = ''; out.textContent = 'Saving…';
    intakeDraft.payload = p;
    intakeCall('save', { id: intakeDraft.id, payload: p,
                         organiser_email: p.organiser_email, organiser_name: p.organiser_name })
      .then(function (r) {
        if (r.error) { out.textContent = 'Failed: ' + r.error; out.style.color = '#b3402a'; return; }
        const link = location.origin + '/review.html?t=' + intakeDraft.token;
        out.innerHTML = '';
        const box = document.createElement('div');
        box.innerHTML = '<p class="ad-hint" style="margin:10px 0 4px">Send this to the organiser. ' +
          'It opens on a phone, needs no account, and expires in 21 days.</p>' +
          '<input readonly value="' + esc(link) + '" style="width:100%">' +
          '<p class="ad-hint" style="margin:6px 0 0">Suggested message: “Hi — I’ve put your event on Eventually. ' +
          'Have a quick look and press Publish if it’s right: ' + esc(link) + '”</p>';
        out.parentNode.appendChild(box);
        const inp = box.querySelector('input');
        inp.focus(); inp.select();
        try { navigator.clipboard.writeText(link); } catch (e) { /* select-to-copy still works */ }
        loadIntakeList();
      });
  }

  function loadIntakeList() {
    const el = document.getElementById('in-list');
    if (!el) return;
    sb.rpc('admin_intake_drafts', { p_limit: 30 }).then(function (r) {
      if (r.error) { el.innerHTML = '<span class="ad-hint">List unavailable — run <code>backend/103_intake_drafts.sql</code>.</span>'; return; }

      /* WHICH OF THESE ARE THE SAME EVENT TWICE.
         A few test runs leave the list mostly duplicates — three attempts at one
         gala, two at one concert — and every row looks equally real, which is
         what makes tidying up feel risky. Group by title + start, so a repeat can
         say "2 of 3" instead of the admin comparing timestamps by eye. */
      const all = r.data || [];
      const groups = {};
      all.forEach(function (d) {
        const p = d.payload || {};
        const k = String(p.name || '').trim().toLowerCase() + '|' + (p.date || '') + '|' + (p.start || '');
        (groups[k] = groups[k] || []).push(d.id);
      });

      const showExpired = !!(document.getElementById('in-show-expired') || {}).checked;
      const showDupes   = !!(document.getElementById('in-show-dupes') || {}).checked;
      const now = Date.now();

      /* EXPIRED = a draft that ran out of time without being used. Drafts carry a
         21-day `expires_at` (103). A `published` one is history and never
         expires out of view however old it is — hiding a real event's record
         because a date passed would be lying by omission. */
      const isExpired = function (d) {
        return d.status !== 'published' && d.expires_at && Date.parse(d.expires_at) < now;
      };

      /* ONE ROW PER EVENT. The duplicates are already labelled, but each still
         took a line, so eight rows described four events. The keeper is the one
         that matters most: on the globe, then published, then the newest — so
         collapsing never hides the live one behind a dead attempt. */
      const rank = function (d) {
        return (d.event_live === true ? 4 : 0) + (d.status === 'published' ? 2 : 0) + (d.status === 'ready' ? 1 : 0);
      };
      const keeper = {};
      Object.keys(groups).forEach(function (k) {
        const members = all.filter(function (d) {
          const p = d.payload || {};
          return String(p.name || '').trim().toLowerCase() + '|' + (p.date || '') + '|' + (p.start || '') === k;
        }).sort(function (a, b) {
          return rank(b) - rank(a) || (Date.parse(b.created_at) - Date.parse(a.created_at));
        });
        keeper[k] = members.length ? members[0].id : null;
      });

      let hiddenExpired = 0, hiddenDupes = 0;
      const visible = all.filter(function (d) {
        const p = d.payload || {};
        const k = String(p.name || '').trim().toLowerCase() + '|' + (p.date || '') + '|' + (p.start || '');
        if (!showExpired && isExpired(d)) { hiddenExpired++; return false; }
        if (!showDupes && (groups[k] || []).length > 1 && keeper[k] !== d.id) { hiddenDupes++; return false; }
        return true;
      });

      // Say what is not being shown. A filtered list that does not admit it is
      // filtered is how someone concludes a draft has vanished.
      const note = document.getElementById('in-hidden-note');
      if (note) {
        const bits = [];
        if (hiddenExpired) bits.push(hiddenExpired + ' expired');
        if (hiddenDupes) bits.push(hiddenDupes + ' repeat' + (hiddenDupes > 1 ? 's' : ''));
        note.textContent = bits.length ? '· hiding ' + bits.join(' and ') : '';
      }

      const rows = visible.map(function (d) {
        const p = d.payload || {};
        const when = p.date ? (p.date + (p.start ? ' ' + p.start : '')) : 'no date';
        const link = location.origin + '/review.html?t=' + d.token;
        const key = String(p.name || '').trim().toLowerCase() + '|' + (p.date || '') + '|' + (p.start || '');
        const sibs = groups[key] || [d.id];
        /* Collapsed, the "2 of 3" numbering would be nonsense — this IS the row
           standing for all three. It says how many are behind it instead, and only
           reverts to positional numbering when every repeat is on screen. */
        const dupe = sibs.length < 2 ? null
          : (showDupes ? (sibs.indexOf(d.id) + 1) + ' of ' + sibs.length
                       : '+' + (sibs.length - 1) + ' more like this');
        /* DELETABLE = NOT ON THE GLOBE. `event_live` comes from 114; older
           deployments don't send it, and then this stays false so no delete
           button appears at all — the safe way to be wrong. A live event's draft
           holds the organiser's claim token, so it is never offered. */
        const live = d.event_live === true;
        const deletable = d.event_live === false;
        // A draft with no pin cannot be published, so its link must not be sendable.
        // The token exists from the moment of extraction, which is why this guard
        // lives here and not only on the Create button.
        const pinned = intakePinned(p);   // pinned AND still pinned to what it says
        /* THE SAME LINK DOES TWO JOBS, AND THE SECOND ONE HAD NO BUTTON.
           Before publishing it is a review link: check this, then publish it. After
           publishing it is the CLAIM link — the organiser's only route to owning
           their event. Copy link and Email organiser were shown only while the
           draft was `ready`, so the moment an admin published on someone's behalf
           the way to reach them disappeared, and they could never take ownership.
           Offered now for a published draft too, until it is claimed. */
        const claimed = !!d.claimed_at;
        const sendable = (d.status === 'ready' && pinned) ||
                         (d.status === 'published' && live && !claimed);
        /* WHETHER THE ORGANISER HAS ACTUALLY BEEN SENT ANYTHING.
           The address on a draft used to imply nothing: it was stored and never
           used, and the link only reached anyone if an admin copied and pasted it.
           Shown here so "did I send this?" is answerable at a glance. */
        const sent = d.link_sent_at ? new Date(d.link_sent_at) : null;
        return '<div class="ad-li"><span><b>' + esc(p.name || '(unnamed)') + '</b> · ' + esc(when) +
          ' · ' + esc(p.city || '—') + ' · <b>' + esc(d.status) + '</b>' +
          (d.organiser_email ? ' · ' + esc(d.organiser_email) : '') +
          (live ? ' · <b style="color:#3f7d52">● on the globe</b>' : '') +
          // A draft that published something which has since been deleted. Says so
          // plainly, because "published" on its own reads as "this one is live".
          (d.status === 'published' && deletable
            ? ' · <b style="color:#8a6d1e">event deleted</b>' : '') +
          (dupe ? ' · <span style="color:#8a6d1e">duplicate ' + esc(dupe) + '</span>' : '') +
          (sent ? ' · <b style="color:#3f7d52">✓ link sent ' + esc(sent.toLocaleDateString()) + '</b>' : '') +
          /* Who owns it. Without this the list could not answer the one question
             the claim flow exists to settle, and an admin had no way to know
             whether an organiser ever took their event. */
          (claimed ? ' · <b style="color:#3f7d52">✓ claimed</b>'
            : (d.status === 'published' && live ? ' · <span style="color:#8a6d1e">unclaimed</span>' : '')) +
          (d.status === 'ready' && !pinned ? ' <b style="color:#b3402a">⚠ not pinned</b>' : '') + '</span><span>' +
          (d.status === 'ready' ? '<button class="ad-regen in-open" data-id="' + esc(d.id) + '">Open</button> ' : '') +
          (sendable
            // Named for what the link DOES at this point, so an admin knows
            // whether they are sending "please check this" or "this is yours now".
            ? '<button class="ad-regen in-copy" data-link="' + esc(link) + '">' +
                (d.status === 'published' ? 'Copy claim link' : 'Copy link') + '</button> ' +
              // Only offered when there is somewhere to send it. A draft with no
              // address still gets Copy link, which is what the admin used before.
              (d.organiser_email
                ? '<button class="ad-regen in-send" data-id="' + esc(d.id) + '" data-email="' + esc(d.organiser_email) +
                    '" data-published="' + (d.status === 'published' ? '1' : '') + '">' +
                    (sent ? 'Send again' : 'Email organiser') + '</button>'
                : '')
            : '') +
          // Offered only for a draft with nothing on the globe behind it. The
          // server re-checks, so this is a convenience, not the safeguard.
          (deletable
            ? ' <button class="ad-regen in-del" data-id="' + esc(d.id) + '" data-name="' +
                esc(p.name || '(unnamed)') + '" data-status="' + esc(d.status) +
                '" style="color:#b3402a">Delete</button>'
            : '') +
          '</span></div>';
      }).join('');
      // "Nothing yet" and "everything is filtered out" are different states, and
      // telling someone their intakes are gone when they are merely hidden is the
      // worst thing a filter can do.
      el.innerHTML = rows || (all.length
        ? '<span class="ad-hint">Nothing to show — tick a box above to see the ' +
          (hiddenExpired ? 'expired' : 'repeated') + ' ones.</span>'
        : '<span class="ad-hint">Nothing yet.</span>');
      el.querySelectorAll('.in-copy').forEach(function (b) {
        b.onclick = function () {
          try { navigator.clipboard.writeText(b.dataset.link); b.textContent = 'Copied'; }
          catch (e) { prompt('Copy this link:', b.dataset.link); }
        };
      });
      /* EMAIL THE ORGANISER THEIR LINK.
         Confirmed first, and the address is shown in the prompt, because this is
         the one button here that contacts someone outside Eventually — and because
         whoever opens that link becomes the owner of the event, so sending it to
         the wrong address hands away someone else's listing. */
      el.querySelectorAll('.in-send').forEach(function (b) {
        b.onclick = function () {
          const to = b.dataset.email;
          // The same link, two different promises. Saying "check the details and
          // publish it" about an event that is already live would be a lie.
          const msg = b.dataset.published
            ? 'Email the claim link to ' + to + '?\n\nTheir event is already live. This link lets them take ownership so they can edit it themselves. Whoever opens it becomes the owner.'
            : 'Email the review link to ' + to + '?\n\nThey can check the details and publish it themselves. Whoever opens the link becomes the owner of the event.';
          if (!confirm(msg)) return;
          b.disabled = true; const was = b.textContent; b.textContent = 'Sending…';
          intakeCall('send_link', { id: b.dataset.id, email: to }).then(function (r) {
            if (r && r.ok) { b.textContent = 'Sent'; loadIntakeList(); return; }
            b.disabled = false; b.textContent = was;
            alert(r && r.error === 'no_organiser_email' ? 'That draft has no valid email address on it.'
              : r && r.error === 'not_ready' ? 'That draft is not ready to send yet.'
              : r && r.error === 'no_mail_key' ? 'Email is not configured (RESEND_API_KEY).'
              : 'Could not send it' + (r && r.error ? ' (' + r.error + ')' : '') + '.');
          }, function () { b.disabled = false; b.textContent = was; alert('Could not reach the server.'); });
        };
      });
      /* DELETE A DRAFT THAT NEVER BECAME ANYTHING.
         Named in the confirmation, because the whole difficulty with this list is
         that duplicates look alike — "Delete this?" on the wrong one of three
         identical rows is how the wrong draft goes. The server refuses anything
         still on the globe, and says which event is holding it. */
      el.querySelectorAll('.in-del').forEach(function (b) {
        b.onclick = function () {
          const nm = b.dataset.name, st = b.dataset.status;
          if (!confirm('Delete the intake draft for "' + nm + '"?\n\n' +
                       'Status: ' + st + '. Nothing is on the globe for it.\n' +
                       'This removes the draft and its review link. It cannot be undone.')) return;
          b.disabled = true; b.textContent = 'Deleting…';
          intakeCall('delete_draft', { id: b.dataset.id }).then(function (r) {
            if (r && r.ok) { loadIntakeList(); return; }
            b.disabled = false; b.textContent = 'Delete';
            alert(r && r.detail ? r.detail
              : 'Could not delete it' + (r && r.error ? ' (' + r.error + ')' : '') + '.');
          }, function () { b.disabled = false; b.textContent = 'Delete'; alert('Could not reach the server.'); });
        };
      });
      // Reopen an earlier draft — to pin one that was never placed, or to fix a
      // detail before sending. Without this a draft that missed its geocode was
      // stranded: the token existed, but nothing could edit the row behind it.
      el.querySelectorAll('.in-open').forEach(function (b) {
        b.onclick = function () {
          b.textContent = 'Opening…';
          intakeCall('get', { id: b.dataset.id }).then(function (r) {
            b.textContent = 'Open';
            if (r.error || !r.draft) { b.textContent = 'Failed'; return; }
            intakeDraft = r.draft;
            renderIntakeDraft();
            const p = intakeDraft.payload || {};
            if (p.lat == null) intakeGeocode();       // the usual reason for reopening
            const res = document.getElementById('in-result');
            if (res) res.scrollIntoView({ block: 'start', behavior: 'smooth' });
          });
        };
      });
    }, function () { el.innerHTML = '<span class="ad-hint">List unavailable.</span>'; });
  }

  function tabBtn(id, label) { return '<button class="ad-tab' + (tab === id ? ' on' : '') + '" data-tab="' + id + '">' + label + '</button>'; }

  /* ---------------- EventCast (174) ----------------
     🔴 THIS TAB IS THE ONLY PLACE EVENTCAST WORDS ARE WRITTEN. Organisers answer three
     factual questions and get a yes/no; they cannot author a syllable the hosts speak.
     That is deliberate (owner's decision, 2026-10-11) and this screen is the other half
     of it — without someone reading the queue, nothing ever reaches an organiser.

     The order of the list is the workflow: "waiting for me" first. Everything else is
     history, and history can wait. */
  const EC_STATE = {
    submitted: ['Waiting for you', '#8a6d1e'],
    draft:     ['No script yet', '#8a8071'],
    review:    ['With the organiser', '#2E6B4F'],
    stale:     ['Event changed — redo', '#b3402a'],
    ready:     ['Live on their page', '#2E6B4F'],
    declined:  ['They said no', '#8a8071'],
    blocked:   ['Withdrawn by us', '#b3402a'],
  };
  function renderEventcast(body) {
    body.innerHTML = '<div class="ad-center">Loading EventCasts…</div>';
    sb.rpc('admin_eventcasts').then(function (r) {
      const d = r.data;
      if (!d || d.error) {
        body.innerHTML = '<div class="ad-center">Unavailable (' +
          esc((d && d.error) || (r.error && r.error.message) || 'error') +
          '). Have you run <b>174_eventcast_admin_flow.sql</b>?</div>';
        return;
      }
      const by = d.by_status || {}, plays = d.plays || {}, rows = d.rows || [];
      const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + (v || 0) + '</b><span>' + l + '</span></div>'; };
      let h = '<div class="ad-grid">' +
        kpi(by.submitted, 'Waiting for you') + kpi(by.review, 'With organisers') +
        kpi(by.ready, 'Live') + kpi(by.declined, 'Declined') +
        kpi(plays.eventcast_play, 'Plays · 30d') + kpi(plays.eventcast_finish, 'Finished · 30d') +
      '</div>';
      h += '<p class="ad-hint" style="margin-top:12px">Organisers answer three questions; ' +
        'you write and record it; they listen and choose whether to publish. ' +
        '<b>They never edit the script</b> — if a fact is wrong, their answer is wrong, and they re-answer it.</p>';

      if (!rows.length) { body.innerHTML = h + '<div class="ad-center">No EventCasts yet.</div>'; return; }

      h += '<div class="ad-sec">';
      rows.forEach(function (x) {
        const st = EC_STATE[x.status] || [x.status, '#8a8071'];
        const when = x.start_time ? new Date(x.start_time).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '—';
        const segs = (x.segments || []).length;
        h += '<div class="aff-row" style="padding:14px;margin-top:10px;border:1px solid var(--line);border-radius:10px">' +
          '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
            '<b style="flex:1">' + esc(x.title || x.event_id) + '</b>' +
            '<span class="an-badge" style="color:' + st[1] + '">' + esc(st[0]) + '</span>' +
          '</div>' +
          '<div class="ad-hint" style="margin-top:4px">' + esc(x.city || '') + ' · ' + esc(x.venue || '') +
            ' · ' + when + ' · ' + esc(x.category || '') +
            (x.script_source === 'admin' ? ' · <b>script edited by us</b>' : '') +
            (x.stale_reason ? ' · <b style="color:#b3402a">changed: ' + esc(x.stale_reason) + '</b>' : '') + '</div>' +
          // The organiser's own words, which are the facts the script must stay inside.
          '<div class="ad-hint" style="margin-top:8px;padding:8px 10px;border-left:2px solid var(--line-2)">' +
            '<b>Who:</b> ' + esc(x.ec_who || '—') + '<br><b>What:</b> ' + esc(x.ec_what || '—') +
            '<br><b>Not to miss:</b> ' + esc(x.ec_dont_miss || '—') + '</div>' +
          // `.ad-field > label` + a bare control is the portal's own convention; the
          // first draft used a <label class="ad-field"><span>, which the stylesheet does
          // not target, so the caption rendered as unstyled body text.
          '<div class="ad-field" style="margin-top:10px"><label>The script — this is exactly what will be spoken</label>' +
            '<textarea class="ec-admin-script" rows="7" data-id="' + esc(x.event_id) + '" ' +
            'style="font-family:var(--mono);font-size:12.5px;line-height:1.7">' + esc(x.script || '') + '</textarea></div>' +
          (segs ? '<div class="ad-hint" style="margin-top:6px">Recorded · ' + segs + ' clip(s) · ' +
            (x.segments || []).map(function (s, i) {
              return '<a href="' + esc(s.url) + '" target="_blank" rel="noopener">listen ' + (segs > 1 ? (i + 1) : '') + '</a>';
            }).join(' · ') + '</div>' : '') +
          // ⚠️ `.ad-list-row` IS LOAD-BEARING, not decoration. `.ad-btn` is width:100% by
          // default (it is a form button), and admin.css sizes it to its label only
          // inside a row. Without this class each button rendered as a full-width slab
          // stacked down the card.
          '<div class="ad-list-row" style="border-bottom:0;gap:8px;justify-content:flex-start;margin-top:10px">' +
            '<button class="ad-btn" data-ec-act="save" data-id="' + esc(x.event_id) + '">Save script</button>' +
            '<button class="ad-btn" data-ec-act="rewrite" data-id="' + esc(x.event_id) + '">Rewrite with AI</button>' +
            '<button class="ad-save" data-ec-act="record" data-id="' + esc(x.event_id) + '">Record &amp; send to organiser</button>' +
            '<button class="ad-btn" data-ec-act="' + (x.status === 'blocked' ? 'unblock' : 'block') + '" data-id="' + esc(x.event_id) + '">' +
              (x.status === 'blocked' ? 'Allow again' : 'Withdraw') + '</button>' +
          '</div>' +
          '<span class="ad-saved" id="ec-msg-' + esc(x.event_id) + '"></span>' +
        '</div>';
      });
      body.innerHTML = h + '</div>';

      body.querySelectorAll('[data-ec-act]').forEach(function (btn) {
        btn.onclick = function () { ecAction(btn.dataset.ecAct, btn.dataset.id, btn, body); };
      });
    }, function () { body.innerHTML = '<div class="ad-center">Unavailable.</div>'; });
  }

  function ecAction(act, id, btn, body) {
    const msg = document.getElementById('ec-msg-' + id);
    const ta = body.querySelector('.ec-admin-script[data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
    const set = function (t, bad) { if (msg) { msg.textContent = t; msg.style.color = bad ? '#b3402a' : '#3a7d44'; } };
    btn.disabled = true; set('Working…');

    const done = function () { btn.disabled = false; renderEventcast(body); };
    const fail = function (e) { btn.disabled = false; set('Failed: ' + e, true); };

    if (act === 'save') {
      sb.rpc('admin_eventcast_script', { p_event_id: id, p_script: ta ? ta.value : '' })
        .then(function (r) { if (r.error) return fail(r.error.message); set('Saved — record it to send it on.'); done(); }, function (e) { fail(String(e)); });
      return;
    }
    if (act === 'block' || act === 'unblock') {
      // Withdrawing is the one thing an organiser cannot undo, so it is worth a pause.
      if (act === 'block' && !confirm('Withdraw this EventCast?\n\nIt comes off their page and they cannot publish it again.')) { btn.disabled = false; set(''); return; }
      sb.rpc('admin_eventcast_block', { p_event_id: id, p_on: act === 'block' })
        .then(function (r) { if (r.error) return fail(r.error.message); done(); }, function (e) { fail(String(e)); });
      return;
    }
    // rewrite / record both go through the briefing function — they cost money, so they
    // are the two that say what they are doing while they do it.
    const payload = act === 'rewrite'
      ? { eventcast: 'draft', event_id: id }
      : { eventcast: 'record', event_id: id };
    set(act === 'rewrite' ? 'Writing…' : 'Recording…');
    sb.functions.invoke('briefing', { body: payload }).then(function (r) {
      const d = r.data || {};
      if (r.error || d.error) return fail((d.detail || d.error || (r.error && r.error.message)) + '');
      set(act === 'rewrite' ? 'Rewritten — read it, then record.' : 'Recorded and sent to the organiser.');
      done();
    }, function (e) { fail(String(e)); });
  }

  /* ---------------- Overview (analytics) ---------------- */
  function renderOverview(body) {
    body.innerHTML = '<div class="ad-center">Loading analytics…</div>';
    sb.rpc('admin_overview').then(function (r) {
      const d = r.data;
      if (!d || d.error) { body.innerHTML = '<div class="ad-center">Could not load analytics (' + esc(d && d.error || (r.error && r.error.message) || 'error') + ').</div>'; return; }
      const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + (v == null ? '—' : v) + '</b><span>' + l + '</span></div>'; };
      const mrr = '$' + ((d.plus || 0) * 7);
      let html = '<div class="ad-grid">' +
        kpi(d.users, 'Users') + kpi(d.plus, 'Plus members') + kpi(mrr, '≈ MRR (Plus×$7)') +
        kpi(d.feature_paid, 'Paid features') +
        kpi(d.signups_7d, 'Signups · 7d') + kpi(d.signups_30d, 'Signups · 30d') +
        kpi(d.active_1d, 'Active · 24h') + kpi(d.active_30d, 'Active · 30d') +
        kpi(d.saves, 'Saves') + kpi(d.likes, 'Likes') + kpi(d.attends, 'Attending') +
        kpi(d.events_total, 'Events') +
      '</div>';
      // content
      html += '<div class="ad-sec"><h2>Content</h2>' +
        '<p class="ad-hint">' + (d.events_native || 0) + ' native · last ingest ' +
        (d.events_last_updated ? new Date(d.events_last_updated).toLocaleString() : '—') + '</p>';
      const cats = d.events_by_category || {};
      const max = Math.max.apply(null, Object.keys(cats).map(function (k) { return cats[k]; }).concat([1]));
      html += '<div class="ad-bars">' + Object.keys(cats).sort(function (a, b) { return cats[b] - cats[a]; }).map(function (k) {
        return '<div class="ad-bar"><span>' + esc(k) + '</span><i style="width:' + (cats[k] / max * 100) + '%"></i><span>' + cats[k] + '</span></div>';
      }).join('') + '</div>';
      const tc = d.top_cities || [];
      if (tc.length) html += '<div class="ad-list" style="margin-top:16px">' + tc.map(function (c) {
        return '<div class="ad-li"><span>' + esc(c.city) + '</span><span>' + c.n + '</span></div>';
      }).join('') + '</div>';
      html += '</div>';
      html += '<div class="ad-sec" id="ad-use"><h2>Engagement <span class="ad-hint">· last 30 days</span></h2>' +
        '<p class="ad-hint">Everyone, not just signed-in accounts. Anonymous — a per-browser id, no cookies, no third party. This is what visitors <b>do</b>; the counters above are only what account holders <b>are</b>.</p>' +
        '<div id="ad-use-body"><div class="ad-center">Loading…</div></div></div>';
      html += '<div class="ad-sec" id="ad-health"><h2>Event data sources — health</h2><p class="ad-hint">Loading provider status…</p></div>';
      html += '<div class="ad-sec" id="ad-cron"><h2>Scheduled runs <span id="ad-cron-n" class="ad-hint"></span></h2>' +
        '<p class="ad-hint">The <b>reply</b> column is what actually matters. The scheduler reports "succeeded" as soon as it has <i>sent</i> the request — it never sees the answer — so a broken job can look healthy for months. This shows what came back.</p>' +
        '<div id="ad-cron-list"><div class="ad-center">Loading…</div></div></div>';
      html += '<div class="ad-sec" id="ad-src"><h2>Event sources</h2><p class="ad-hint">Counting per source…</p></div>';
      html += '<div class="ad-sec" id="ad-dq"><h2>Data quality</h2><p class="ad-hint">Checking event coordinates…</p></div>';
      html += '<div class="ad-sec" id="ad-bu"><h2>Daily briefing usage</h2><p class="ad-hint">Counting Claude calls…</p></div>';
      html += '<div class="ad-sec" id="ad-el"><h2>AI Host voice usage</h2><p class="ad-hint">Measuring cache performance…</p></div>';
      // The other half of the AI bill. Voice usage has always been measured; what the
      // model costs to WRITE the scripts was never recorded at all until 100_llm_usage.sql.
      html += '<div class="ad-sec" id="ad-llm"><h2>AI script usage</h2><p class="ad-hint">Counting tokens…</p></div>';
      html += '<div class="ad-sec" id="ad-contact"><h2>Sales enquiries <span id="ad-contact-n" class="ad-hint"></span></h2>' +
        '<p class="ad-hint">Everything sent through <b>Contact Sales</b>. These are emailed to info@eventually-app.com as well — this list is the backstop, so a lead is never lost if the email fails.</p>' +
        '<div id="ad-contact-list"><div class="ad-center">Loading…</div></div></div>';
      body.innerHTML = html;
      renderUsage();
      renderSyncHealth();
      renderCronHealth();
      renderSourceBreakdown();
      renderDataQuality();
      renderBriefingUsage();
      renderAudioUsage();
      renderLLMUsage();
      renderContactEnquiries();
    });
  }

  /* What visitors actually do. The KPI row at the top of this tab counts accounts;
     this counts people, most of whom never sign in. The number that matters is the
     play rate — the share of visitors who start the AI host. */
  function renderUsage() {
    const box = document.getElementById('ad-use-body');
    if (!box) return;
    sb.rpc('admin_usage_summary', { p_days: 30 }).then(function (r) {
      const d = r.data;
      if (r.error || !d) {
        box.innerHTML = '<p class="ad-hint">Unavailable — run <code>backend/52_usage_events.sql</code>.</p>';
        return;
      }
      if (!d.visitors) {
        box.innerHTML = '<p class="ad-hint">No visits recorded yet. This fills up once the tracking build is live and someone opens the app.</p>';
        return;
      }
      const ev = d.by_event || {};
      const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + v + '</b><span>' + l + '</span></div>'; };
      let h = '<div class="ad-grid">' +
        kpi(d.visitors, 'Visitors') +
        kpi(d.played, 'Started the host') +
        kpi(d.play_rate + '%', 'Play rate') +
        kpi(ev.event_open || 0, 'Events opened') +
        kpi(ev.city_search || 0, 'City searches') +
        kpi(ev.publish_open || 0, 'Publish opened') +
        kpi(ev.tour_done || 0, 'Tours finished') +
        kpi(ev.register || 0, 'Registrations') +
      '</div>';

      const cities = d.top_cities || [];
      if (cities.length) {
        const max = Math.max.apply(null, cities.map(function (c) { return +c.n; }).concat([1]));
        h += '<div class="ad-bars" style="margin-top:16px">' + cities.map(function (c) {
          return '<div class="ad-bar"><span>' + esc(c.city) + '</span>' +
            '<i style="width:' + (c.n / max * 100) + '%"></i><span>' + c.n + '</span></div>';
        }).join('') + '</div>';
      }

      const daily = d.daily || [];
      if (daily.length > 1) {
        const max = Math.max.apply(null, daily.map(function (x) { return +x.visitors; }).concat([1]));
        h += '<p class="ad-hint" style="margin-top:16px">Visitors per day</p><div class="ad-bars">' +
          daily.slice(-14).map(function (x) {
            return '<div class="ad-bar"><span>' + esc(x.day) + '</span>' +
              '<i style="width:' + (x.visitors / max * 100) + '%"></i><span>' + x.visitors + '</span></div>';
          }).join('') + '</div>';
      }
      box.innerHTML = h;
    }, function () { box.innerHTML = '<p class="ad-hint">Failed to load engagement.</p>'; });
  }

  /* Scheduled-run truth panel. This exists because of a real outage: an old cron job
     called the ingest endpoint with no auth header and got 401 every morning for
     months, while pg_cron cheerfully logged "succeeded" — because it only reports
     whether it managed to SEND the request. Ingestion was dead behind a green
     dashboard. This reads the HTTP reply pg_net recorded, which is the only thing
     that says whether the work actually happened. */
  function renderCronHealth() {
    const box = document.getElementById('ad-cron-list'), badge = document.getElementById('ad-cron-n');
    if (!box) return;
    sb.rpc('admin_cron_health', { p_hours: 72 }).then(function (r) {
      if (r.error) {
        box.innerHTML = '<p class="ad-hint">Unavailable — run <code>backend/51_cron_ingest_token.sql</code>.</p>';
        return;
      }
      const rows = r.data || [];
      if (!rows.length) {
        box.innerHTML = '<p class="ad-hint">No scheduled runs in the last 72 hours. Jobs fire at 05:00 and 05:15 UTC.</p>';
        return;
      }
      const bad = rows.filter(function (q) { return q.http_status && +q.http_status >= 300; }).length;
      if (badge) badge.textContent = bad ? '· ' + bad + ' failed' : '· all healthy';
      box.innerHTML = '<div class="ad-list">' + rows.map(function (q) {
        const code = q.http_status == null ? null : +q.http_status;
        // pg_net drops response bodies after a few hours, so an older run legitimately
        // has no reply on record. That is unknown, not failure — don't cry wolf.
        const dot = code == null ? '⚪' : (code < 300 ? '🟢' : '🔴');
        const verdict = code == null ? 'reply no longer on record'
          : (code < 300 ? 'HTTP ' + code + ' — ran' : 'HTTP ' + code + ' — DID NOT RUN');
        return '<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + dot + ' ' + esc(String(q.jobname || '').replace('eventually-ingest-', '')) + '</strong> ' +
          '<span class="ad-hint">· ' + esc(new Date(q.queued).toLocaleString()) + '</span>' +
          '<span class="ad-hint" style="display:block">scheduler said <b>' + esc(q.cron_status || '?') + '</b> · ' + verdict + '</span>' +
          (code != null && code >= 300 && q.response
            ? '<span class="ad-hint" style="display:block;color:#b3402a">' + esc(String(q.response).slice(0, 140)) + '</span>' : '') +
        '</div></div>';
      }).join('') + '</div>';
    }, function () { box.innerHTML = '<p class="ad-hint">Failed to load scheduled runs.</p>'; });
  }

  // Contact Sales inbox. Rows stay until you mark them done, so the list is a to-do
  // rather than a log; `emailed:false` flags the ones the email provider didn't take.
  function renderContactEnquiries() {
    const box = document.getElementById('ad-contact-list'), n = document.getElementById('ad-contact-n');
    if (!box) return;
    sb.rpc('admin_contact_enquiries', { p_all: false, p_limit: 100 }).then(function (r) {
      if (r.error) { box.innerHTML = '<p class="ad-hint">Unavailable — run <code>backend/49_contact.sql</code>.</p>'; return; }
      const rows = r.data || [];
      if (n) n.textContent = rows.length ? '· ' + rows.length + ' new' : '· all clear';
      if (!rows.length) { box.innerHTML = '<p class="ad-hint">No new enquiries.</p>'; return; }
      box.innerHTML = '<div class="ad-list">' + rows.map(function (q) {
        return '<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + esc(q.name) + '</strong> <a href="mailto:' + esc(q.email) + '">' + esc(q.email) + '</a>' +
          '<span class="ad-hint" style="display:block">' + esc(String(q.created_at || '').slice(0, 10)) +
            (q.emailed ? '' : ' · ⚠️ not emailed (' + esc(q.email_error || 'unknown') + ')') + '</span>' +
          (q.message ? '<span class="ad-hint" style="display:block;color:var(--ink);margin-top:4px">“' + esc(q.message) + '”</span>' : '') +
        '</div><div class="ad-row-actions">' +
          '<button class="ad-btn" data-contact-done="' + esc(q.id) + '">Done</button>' +
        '</div></div>';
      }).join('') + '</div>';
      box.querySelectorAll('[data-contact-done]').forEach(function (b) {
        b.onclick = function () {
          b.disabled = true;
          sb.rpc('admin_handle_contact_enquiry', { p_id: b.dataset.contactDone, p_done: true })
            .then(function () { renderContactEnquiries(); }, function () { b.disabled = false; });
        };
      });
    }, function () { box.innerHTML = '<p class="ad-hint">Failed to load enquiries.</p>'; });
  }

  // Event-data pipeline health — one card per provider (status dot, last successful sync,
  // last run counts + errors) with a "Sync now" button. Reads admin_sync_health (39_sync_runs).
  function syncRel(ts) {
    if (!ts) return 'never';
    const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
    if (s < 90) return Math.round(s) + 's ago';
    if (s < 5400) return Math.round(s / 60) + ' min ago';
    if (s < 172800) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }
  function syncDot(status, lastSuccess) {
    const okRecent = lastSuccess && (Date.now() - new Date(lastSuccess).getTime()) < 26 * 3600 * 1000;
    if (!lastSuccess || status === 'failed') return ['🔴', 'Offline'];
    if (status === 'partial') return ['🟡', 'Degraded'];
    if (!okRecent) return ['🟠', 'Stale'];
    return ['🟢', 'Healthy'];
  }
  function renderSyncHealth() {
    const box = document.getElementById('ad-health'); if (!box) return;
    sb.rpc('admin_sync_health').then(function (r) {
      const d = r.data;
      if (!d || d.error) { box.innerHTML = '<h2>Event data sources — health</h2><p class="ad-hint">Unavailable (' + esc((d && d.error) || (r.error && r.error.message) || 'error') + '). Have you run <b>39_sync_runs.sql</b>?</p>'; return; }
      // RETIRED providers. This stays even though 166 drops predicthq from the known-provider
      // array, because `admin_sync_health` also UNIONs `select distinct provider from
      // sync_runs` — so any historic run would put the card back on screen with a red dot and
      // no way to act on it. Removing it from the array is not enough on its own.
      const CR_HIDDEN = { predicthq: 1 };
      let h = '<h2>Event data sources — health</h2><p class="ad-hint">Each provider syncs into Supabase; the globe reads only from Supabase, so one provider failing never empties it. “Sync now” pulls fresh events immediately.</p>';
      (d || []).filter(function (p) { return !CR_HIDDEN[p.provider]; }).forEach(function (p) {
        const last = p.last || {}, st = syncDot(last.status, p.last_success);
        h += '<div class="aff-row" style="padding:12px;margin-top:8px;border:1px solid var(--line);border-radius:10px">' +
          '<div style="display:flex;align-items:center;gap:8px"><b style="flex:1">' + st[0] + ' ' + esc(p.provider) + ' — ' + st[1] + '</b>' +
          '<button class="ad-save" style="padding:4px 12px" data-sync="' + esc(p.provider) + '">Sync now</button></div>' +
          '<div class="ad-hint" style="margin-top:6px">Last successful sync: <b>' + syncRel(p.last_success) + '</b>' +
          (last.finished_at ? ' · last run ' + syncRel(last.finished_at) + ' (' + esc(last.status || '?') + ')' : ' · no runs yet') + '</div>' +
          (last.status ? '<div class="ad-hint">Fetched ' + (last.fetched || 0) + ' · upserted ' + (last.upserted || 0) + ' · removed ' + (last.removed || 0) + ' · countries ' + (last.countries_ok || 0) + '✓/' + (last.countries_failed || 0) + '✗' + (last.duration_ms ? ' · ' + Math.round(last.duration_ms / 1000) + 's' : '') + '</div>' : '') +
          (last.error_message ? '<div class="ad-hint" style="color:#b3402a">Last error: ' + esc(last.error_message) + '</div>' : '') +
          '<span class="ad-saved" id="sync-msg-' + esc(p.provider) + '"></span></div>';
      });
      box.innerHTML = h;
      box.querySelectorAll('[data-sync]').forEach(function (btn) { btn.onclick = function () { triggerSync(btn.getAttribute('data-sync'), btn); }; });
    }).catch(function () { box.innerHTML = '<h2>Event data sources — health</h2><p class="ad-hint">Unavailable.</p>'; });
  }
  /* WHICH FUNCTION EACH PROVIDER'S "Sync now" ACTUALLY CALLS.
   *
   * This was a ternary that fell through to ingest-ticketmaster for anything that wasn't
   * predicthq — so the FEEDS card's button ran the Ticketmaster importer. It reported
   * "Syncing feeds… done", Ticketmaster's own card quietly updated, and the feeds importer
   * never ran: it had only ever run from the cron. Found 2026-10-01 while trying to
   * trigger the first run of the rewritten feed ingest.
   *
   * A map, not a chain, and an unknown provider says so instead of silently running
   * somebody else's ingest — a wrong sync is worse than no sync, because it looks like it
   * worked. Add a provider here when you add one to the health card. */
  const SYNC_FN = {
    ticketmaster: 'ingest-ticketmaster',
    feeds: 'ingest-feeds',
    showpass: 'ingest-showpass',
    // predicthq retired 2026-10-11 (0 events, expired trial token). To revive: re-add
    // 'ingest-predicthq' here, drop it from CR_HIDDEN above, restore the SOURCES entry in
    // src/data.js, and put it back in admin_sync_health's known list.
  };
  function triggerSync(provider, btn) {
    const msg = document.getElementById('sync-msg-' + provider);
    const fn = SYNC_FN[provider];
    if (!fn) {
      if (msg) { msg.textContent = 'No sync function is wired up for “' + provider + '”.'; msg.style.color = '#b3402a'; }
      return;
    }
    btn.disabled = true; if (msg) { msg.textContent = 'Syncing ' + provider + '… (up to a minute)'; msg.style.color = ''; }
    sb.functions.invoke(fn, { body: {} }).then(function (r) {
      btn.disabled = false;
      const d = r.data || {};
      if (r.error || d.error) { if (msg) { msg.textContent = 'Failed: ' + ((r.error && r.error.message) || d.error); msg.style.color = '#b3402a'; } return; }
      const fetched = d.fetched != null ? d.fetched : (d.kept || 0);
      const up = d.upEvents != null ? d.upEvents : (d.upserted || 0);
      if (msg) { msg.textContent = 'Done · ' + (d.status || 'ok') + ' · fetched ' + fetched + ' · upserted ' + up; msg.style.color = '#3a7d44'; }
      renderSyncHealth();
    }).catch(function (e) { btn.disabled = false; if (msg) { msg.textContent = 'Failed: ' + String(e); msg.style.color = '#b3402a'; } });
  }

  // Voice cache performance + spend, by category. Proves the caching is working: a high
  // hit % means we rarely call the provider at all.
  // Cost is derived from the ACTIVE provider/model (see activeRate) rather than a fixed rate.
  function renderAudioUsage() {
    const box = document.getElementById('ad-el');
    if (!box) return;
    sb.rpc('admin_audio_usage', { p_days: 30 }).then(function (r) {
      const d = r.data;
      if (!d || (r.error && r.error.message)) {
        box.innerHTML = '<h2>AI Host voice usage</h2><p class="ad-hint">Unavailable (' +
          esc((r.error && r.error.message) || 'run backend/32_audio_usage.sql') + ').</p>';
        return;
      }
      // Priced against the ACTIVE provider/model, not a fixed ElevenLabs rate — otherwise this
      // panel reports spend against a provider that isn't being used.
      const rate = activeRate();
      const money = function (chars) {
        if (rate.free) return rate.flat ? 'flat rate' : '$0.00';
        const v = (chars / 1000) * rate.perK;
        return '≈ $' + v.toFixed(v < 1 ? 3 : 2);
      };
      const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + v + '</b><span>' + l + '</span></div>'; };
      const perUser = d.plus_users ? Math.round(d.chars / d.plus_users) : 0;
      const cats = d.by_category || {};
      let catRows = Object.keys(cats).map(function (k) {
        var c = cats[k];
        return '<div class="ad-li"><span><b>' + esc(k) + '</b></span><span>' + (c.requests || 0) + ' req · ' +
          (c.misses || 0) + ' synth · ' + (c.chars || 0).toLocaleString() + ' chars</span></div>';
      }).join('') || '<div class="ad-li"><span class="ad-hint">No requests yet.</span></div>';
      var reused = (d.top_reused || []).map(function (t) {
        return '<div class="ad-li"><span>' + esc(t.scope || '—') + '</span><span>' + t.hits + ' reuse</span></div>';
      }).join('') || '<div class="ad-li"><span class="ad-hint">—</span></div>';
      box.innerHTML = '<h2>AI Host voice usage · last ' + (d.window_days || 30) + ' days</h2>' +
        '<p class="ad-hint">Each request either hits the cache (no provider call) or synthesizes. A high hit % means the caching is doing its job. Figures are priced for the <b>currently selected</b> voice — ' + activeRate().label + ' — so switching provider or model changes them.</p>' +
        '<div class="ad-grid">' +
          kpi((d.hit_pct != null ? d.hit_pct : 0) + '%', 'Cache hit rate') +
          // Was hardcoded "ElevenLabs calls" — a leftover from before the provider
          // switch, so it labelled Fish synths as ElevenLabs and looked like a
          // runaway bill at a vendor no longer in use.
          kpi((d.misses || 0).toLocaleString(), activeRate().label + ' calls (synths)') +
          kpi((d.hits || 0).toLocaleString(), 'Cache hits (free)') +
          kpi((d.chars || 0).toLocaleString(), 'Chars synthesized') +
          kpi(money(d.chars || 0), 'Est. spend') +
          kpi((d.chars_saved || 0).toLocaleString(), 'Chars saved by cache') +
          kpi((d.plus_users || 0), 'Plus listeners') +
          kpi(perUser.toLocaleString(), 'Chars / listener') +
        '</div>' +
        '<div class="ad-field" style="margin-top:14px"><label>By category</label><div class="ad-list">' + catRows + '</div></div>' +
        '<div class="ad-field" style="margin-top:10px"><label>Most reused (cache hits by area)</label><div class="ad-list">' + reused + '</div></div>';
    }).catch(function () { box.innerHTML = '<h2>AI Host voice usage</h2><p class="ad-hint">Unavailable.</p>'; });
  }

  // Per-source breakdown (live). Dynamic — any new source appears automatically.
  const SRC_LABELS = { ticketmaster: 'Ticketmaster', showpass: 'Showpass', native: 'Eventually' };
  function renderSourceBreakdown() {
    const box = document.getElementById('ad-src');
    if (!box) return;
    sb.rpc('admin_source_breakdown').then(function (r) {
      const d = r.data;
      if (!d || (r.error && r.error.message)) {
        box.innerHTML = '<h2>Event sources</h2><p class="ad-hint">Unavailable (' +
          esc((r.error && r.error.message) || 'run backend/27_source_breakdown.sql') + ').</p>';
        return;
      }
      const srcs = d.sources || [];
      const max = Math.max.apply(null, srcs.map(function (s) { return s.share || 0; }).concat([1]));
      const nm = function (k) { return SRC_LABELS[k] || (k ? k.charAt(0).toUpperCase() + k.slice(1) : '—'); };
      let h = '<h2>Event sources</h2>' +
        '<p class="ad-hint">Where the ' + (d.total_events || 0).toLocaleString() + ' events on the globe come from. ' +
        '“events” counts each event once (its primary source); “listings” counts every source an event appears on. New sources appear here automatically.</p>' +
        '<div class="ad-bars">' + srcs.map(function (s) {
          return '<div class="ad-bar"><span>' + esc(nm(s.source)) + '</span>' +
            '<i style="width:' + ((s.share || 0) / max * 100) + '%"></i>' +
            '<span>' + (s.primary_events || 0).toLocaleString() + ' events · ' +
            (s.listings || 0).toLocaleString() + ' listings · ' + (s.share || 0) + '%</span></div>';
        }).join('') + '</div>' +
        '<div class="ad-grid" style="margin-top:12px">' +
          '<div class="ad-kpi"><b>' + (d.multi_source || 0).toLocaleString() + '</b><span>On 2+ sources</span></div>' +
        '</div>';
      box.innerHTML = h;
    }).catch(function () { box.innerHTML = '<h2>Event sources</h2><p class="ad-hint">Unavailable.</p>'; });
  }

  // Daily-briefing spend at a glance: each daily_briefings row = one Claude call
  // (one cluster cell generated that day, shared by everyone there). Cost is an
  // estimate for Claude Haiku 4.5 at ~150 words per briefing.
  const BRIEFING_COST_PER_CALL = 0.0015;   // ≈ $ (Haiku 4.5: ~500 in + ~180 out tokens)
  function renderBriefingUsage() {
    const box = document.getElementById('ad-bu');
    if (!box) return;
    const today = todayStr();
    const wa = new Date(); wa.setDate(wa.getDate() - 6);
    const weekAgo = wa.getFullYear() + '-' + String(wa.getMonth() + 1).padStart(2, '0') + '-' + String(wa.getDate()).padStart(2, '0');
    const cnt = function (q) { return q.then(function (r) { return (r && r.count) || 0; }); };
    Promise.all([
      cnt(sb.from('daily_briefings').select('scope', { count: 'exact', head: true }).eq('day', today)),
      cnt(sb.from('daily_briefings').select('scope', { count: 'exact', head: true }).gte('day', weekAgo)),
      cnt(sb.from('daily_briefings').select('scope', { count: 'exact', head: true }))
    ]).then(function (res) {
      const tday = res[0], wk = res[1], total = res[2];
      const money = function (n) { const v = n * BRIEFING_COST_PER_CALL; return '≈ $' + v.toFixed(v < 1 ? 3 : 2); };
      const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + v + '</b><span>' + l + '</span></div>'; };
      box.innerHTML = '<h2>Daily briefing usage</h2>' +
        '<p class="ad-hint">Each Claude call generates one briefing for a cluster cell that day, shared by everyone there — so this is the whole free-briefing spend. Cost is estimated for Claude Haiku 4.5 (~150-word briefings); check your Anthropic Console for exact billing.</p>' +
        '<div class="ad-grid">' +
        kpi(tday, 'Claude calls · today') + kpi(money(tday), 'Est. cost · today') +
        kpi(wk, 'Calls · last 7 days') + kpi(money(wk), 'Est. cost · 7 days') +
        kpi(total, 'Cached briefings (total)') +
        '</div>';
    }).catch(function () {
      box.innerHTML = '<h2>Daily briefing usage</h2><p class="ad-hint">Unavailable (run backend/21_daily_briefing.sql).</p>';
    });
  }

  // Coordinate sanity: flags the "spike under Africa" class of bug (events at
  // (0,0), plotted outside their country, or missing a country) automatically.
  function renderDataQuality() {
    const box = document.getElementById('ad-dq');
    if (!box) return;
    sb.rpc('admin_data_quality').then(function (r) {
      const d = r.data;
      if (!d || (r.error && r.error.message)) {
        box.innerHTML = '<h2>Data quality</h2><p class="ad-hint">Unavailable (' +
          esc((r.error && r.error.message) || 'run backend/19_data_quality.sql') + ').</p>';
        return;
      }
      const bad = (d.null_island || 0) + (d.out_of_country || 0);
      const kpi = function (v, l, warn) { return '<div class="ad-kpi' + (warn && v ? ' ad-kpi-warn' : '') + '"><b>' + (v == null ? '—' : v) + '</b><span>' + l + '</span></div>'; };
      let h = '<h2>Data quality' + (bad ? ' ⚠️' : ' ✅') + '</h2>' +
        '<p class="ad-hint">Coordinate sanity across all ' + (d.total || 0) + ' events · checked ' +
        (d.checked_at ? new Date(d.checked_at).toLocaleString() : 'now') + '</p>' +
        '<div class="ad-grid">' +
        kpi(d.null_island, 'At (0,0) · Null Island', true) +
        kpi(d.out_of_country, 'Outside stated country', true) +
        kpi(d.missing_country, 'Missing country', false) +
        '</div>';
      const s = d.samples || [];
      if (s.length) {
        h += '<div class="ad-list" style="margin-top:12px">' + s.slice(0, 30).map(function (e) {
          return '<div class="ad-li"><span>' + esc(e.status) + ' · ' + esc(e.city || '—') + ' (' + esc(e.country || '?') +
            ')</span><span>' + Number(e.lat).toFixed(2) + ', ' + Number(e.lon).toFixed(2) + '</span></div>';
        }).join('') + '</div>';
      } else {
        h += '<p class="ad-hint">No coordinate anomalies found. 🎉</p>';
      }
      box.innerHTML = h;
    });
  }

  /* ---------------- AI Host Script ---------------- */
  let dbCfg = {};      // app_config.config.dailyBriefing
  let vbCfg = {};      // app_config.config.voiceBudget (daily generation ceiling)
  let dbRows = [];     // recent daily_briefings (cache view)
  let dbSponsors = []; // briefing_sponsors rows
  let aiCfg = {};      // app_config.config.aiHost (two-host / provider / host profiles)
  function renderHost(body) {
    body.innerHTML = '<div class="ad-center">Loading script…</div>';
    Promise.all([
      sb.from('app_config').select('config').eq('id', 1).maybeSingle(),
      sb.from('daily_briefings').select('scope,day,text,generated_at').order('generated_at', { ascending: false }).limit(20),
      sb.from('briefing_sponsors').select('*').order('scope')
    ]).then(function (res) {
      dbCfg = (res[0].data && res[0].data.config && res[0].data.config.dailyBriefing) || {};
      vbCfg = (res[0].data && res[0].data.config && res[0].data.config.voiceBudget) || {};
      aiCfg = (res[0].data && res[0].data.config && res[0].data.config.aiHost) || {};
      dbRows = res[1].data || [];
      dbSponsors = (res[2] && res[2].data) || [];
      drawHost(body);
    });
  }
  // The old fill-in-the-blank template editor (host_script) is retired — Claude now
  // authors BOTH tiers, so everything lives in the one "AI Host briefing" section.
  function drawHost(body) {
    body.innerHTML = aiHostManagerHTML() + dailySectionHTML() + cityRadioHTML();
    const $ = function (id) { return document.getElementById(id); };
    bindAiHostManager($);
    bindDailySection($, body);
    bindCityRadio($);
  }

  /* -------- AI Host Manager: pluggable voice providers + host voices --------
   * PROVIDER REGISTRY — the ONE place voice platforms are declared. To add a new one:
   *   1. add an entry here (id, label, note; whether it has a model dropdown / speed+temp);
   *   2. add a synth adapter for that `id` in backend/31_briefing.ts (synthBytes) — the
   *      per-provider voice ids are already stored generically in host.voiceIds[id];
   *   3. it then appears in the "Voice provider" dropdown automatically, with its own fields. */
  const PROVIDERS = [
    { id: 'fish', label: 'Fish Audio', note: 'native two-voice · s2.1-pro-free costs $0 · paid models need Fish API credit', model: true, speedTemp: true,
      models: [['s2.1-pro-free', 's2.1-pro-free (free — works now)'], ['s2.1-pro', 's2.1-pro (needs API credit)'], ['s2-pro', 's2-pro (needs API credit)']] },
    { id: 'elevenlabs', label: 'ElevenLabs', note: 'two voices stitched · higher cost', model: false, speedTemp: false },
    { id: 'easyvoice', label: 'EasyVoice', note: 'Kokoro-82M · stitched · $9.99/mo unlimited (free key = 5k chars/day to test)', model: false, speedTemp: false }
  ];
  function providerVoiceId(h, prov) {
    if (h && h.voiceIds && h.voiceIds[prov]) return h.voiceIds[prov];
    if (prov === 'fish') return h.fishVoiceId || h.voiceId || '';
    if (prov === 'elevenlabs') return h.elVoiceId || '';
    return '';
  }
  function hostFields(n, h) {
    h = h || {};
    // Recommended default voice IDs per provider (a free Kokoro pair for EasyVoice so the
    // user can Test immediately) — used only when no id is already saved.
    const seeds = { fish: (n === 1 ? '536d3a5e000945adb7038665781a4aca' : '933563129e564b19a115bedd57b7406a'),
                    easyvoice: (n === 1 ? 'af_aoede' : 'am_michael') };
    // One voice-ID field per provider; only the active provider's is shown (toggled live).
    const voiceFields = PROVIDERS.map(function (p) {
      const val = providerVoiceId(h, p.id) || seeds[p.id] || '';
      return '<div class="ad-field ai-provfield" data-prov="' + p.id + '"><label>' + esc(p.label) + ' voice ID</label>' +
        '<input id="ai-h' + n + '-vid-' + p.id + '" value="' + esc(val) + '" placeholder="' + esc(p.label) + ' voice / reference id"></div>';
    }).join('');
    return '<div class="ad-sec aff-row" style="padding:14px"><h3 class="ad-sub">Host ' + n + '</h3>' +
      '<label class="ad-toggle"><input type="checkbox" id="ai-h' + n + '-en"' + (h.enabled === false ? '' : ' checked') + '> Enabled</label>' +
      '<div class="ad-row">' +
        '<div class="ad-field"><label>Name</label><input id="ai-h' + n + '-name" value="' + esc(h.name || (n === 1 ? 'Ethan' : 'Sarah')) + '"></div>' +
        '<div class="ad-field"><label>Role</label><input id="ai-h' + n + '-role" value="' + esc(h.role || (n === 1 ? 'Primary host' : 'Co-host')) + '"></div>' +
      '</div>' +
      '<div class="ad-row">' + voiceFields + '</div>' +
      '<div class="ad-field"><label>Personality / speaking style</label><textarea id="ai-h' + n + '-pers">' + esc(h.personality || '') + '</textarea></div>' +
      '<div><button class="ad-save" id="ai-h' + n + '-play" type="button">▶ Test Host ' + n + ' voice</button>' +
        '<audio id="ai-h' + n + '-audio" controls style="width:100%;display:none;margin-top:6px"></audio>' +
        '<span class="ad-saved" id="ai-h' + n + '-msg"></span></div></div>';
  }
  function aiHostManagerHTML() {
    const prov = aiCfg.provider || 'fish';
    const mode = aiCfg.hostMode === 'two' ? 'two' : 'single';
    const model = aiCfg.model || 's2.1-pro-free';
    const vs = aiCfg.voiceSettings || {};
    const opt = function (v, c, label) { return '<option value="' + v + '"' + (c === v ? ' selected' : '') + '>' + label + '</option>'; };
    const provOpts = PROVIDERS.map(function (p) { return opt(p.id, prov, p.label + ' — ' + p.note); }).join('');
    // Per-provider model dropdowns (only providers that have one) — each toggled by provider.
    const modelBlocks = PROVIDERS.filter(function (p) { return p.model; }).map(function (p) {
      return '<div class="ad-field ai-provfield" data-prov="' + p.id + '"><label>' + esc(p.label) + ' model</label><select id="ai-model-' + p.id + '">' +
        p.models.map(function (m) { return opt(m[0], model, m[1]); }).join('') + '</select></div>';
    }).join('');
    // Speed/temp rows (only providers that support prosody tuning) — toggled by provider.
    const speedTemp = PROVIDERS.filter(function (p) { return p.speedTemp; }).map(function (p) {
      return '<div class="ad-row ai-provfield" data-prov="' + p.id + '">' +
        '<div class="ad-field"><label>' + esc(p.label) + ' voice speed (0.5–2.0)</label><input id="ai-speed" type="number" step="0.05" min="0.5" max="2" value="' + (vs.speed != null ? vs.speed : 1.1) + '"></div>' +
        '<div class="ad-field"><label>' + esc(p.label) + ' expressiveness / temp (0–1)</label><input id="ai-temp" type="number" step="0.05" min="0" max="1" value="' + (vs.temperature != null ? vs.temperature : 0.8) + '"></div>' +
        '<div class="ad-field"><p class="ad-hint" style="margin:0">Higher speed = snappier; higher temp = more expressive.</p></div></div>';
    }).join('');
    return '<div class="ad-sec"><h2>AI Host Manager</h2>' +
      '<p class="ad-hint">Pick a <b>voice provider</b> and <b>one or two hosts</b> — only the active provider\'s settings show. Two-host is a real conversation on any provider. ' +
      'Set the active provider\'s voice ID for each host, <b>test before switching live</b>, then Save. Changes apply to briefings generated after Save.</p>' +
      '<div class="ad-row">' +
        '<div class="ad-field"><label>Voice provider</label><select id="ai-provider">' + provOpts + '</select></div>' +
        '<div class="ad-field"><label>Hosts</label><select id="ai-mode2">' + opt('two', mode, 'Two hosts (conversation)') + opt('single', mode, 'Single host') + '</select></div>' +
        modelBlocks +
      '</div>' +
      speedTemp +
      '<div class="ad-row">' +
        '<div class="ad-field"><label>Target length (seconds)</label><input id="ai-secs" type="number" min="20" max="180" value="' + (aiCfg.maxSeconds || 70) + '"></div>' +
        '<div class="ad-field"><label>Max events per briefing</label><input id="ai-events" type="number" min="2" max="10" value="' + (aiCfg.maxEvents || 6) + '"></div>' +
        '<div class="ad-field"><label>Look-ahead (days)</label><input id="ai-days" type="number" min="1" max="90" value="' + (aiCfg.daysAhead || 30) + '"><div class="ad-hint" style="margin:2px 0 0">How far ahead the hosts mention events. Beyond this, a city plays cached filler.</div></div>' +
        '<div class="ad-field"><label>Tone (optional)</label><input id="ai-tone" value="' + esc(aiCfg.tone || '') + '" placeholder="e.g. warm, upbeat, local"></div>' +
      '</div>' +
      hostFields(1, aiCfg.host1) + hostFields(2, aiCfg.host2) +
      // Voice-synthesis health. A provider refusing work used to be invisible: cached audio
      // kept playing while nothing new could be made. This surfaces the provider's OWN error.
      '<div class="ad-sec aff-row" style="padding:14px"><h3 class="ad-sub">Voice synthesis — health (last 24h)</h3>' +
        '<p class="ad-hint">Every synthesis attempt is logged. If a provider starts refusing (no credit, quota, bad key) it shows here with its own message — the app keeps playing cached audio, so this is the only place a failure is visible.</p>' +
        '<div id="tts-health"><div class="ad-hint">Loading…</div></div>' +
        '<button class="ad-btn" id="tts-refresh" type="button" style="margin-top:8px">Refresh</button></div>' +
      '<div class="ad-sec aff-row" style="padding:14px"><h3 class="ad-sub">Test the conversation (uses the selected provider + both voices)</h3>' +
        '<p class="ad-hint">Enter a sample dialogue as "Host 1: …" / "Host 2: …". Generates a real clip with the currently-selected provider.</p>' +
        '<div class="ad-field"><textarea id="ai-conv" style="min-height:90px">' + esc(convTestText()) + '</textarea>' +
          '<div class="ad-hint" style="margin:2px 0 0">Saved in this browser as you type. Clear the box and refresh to restore the default sample.</div></div>' +
        '<button class="ad-save" id="ai-conv-play" type="button">▶ Test Conversation</button>' +
        '<audio id="ai-conv-audio" controls style="width:100%;display:none;margin-top:8px"></audio>' +
        '<span class="ad-saved" id="ai-conv-msg"></span></div>' +
      '<div style="margin-top:12px"><button class="ad-save" id="ai-save">Save AI Host settings</button><span class="ad-saved" id="ai-msg"></span></div></div>';
  }
  // Call the briefing function with the admin's session (sb.functions.invoke passes the JWT).
  // The Test Conversation box is a scratchpad, not a setting — but losing your edited script
  // on every refresh is just annoying, so keep it in this browser. Blank falls back to the
  // sample, which doubles as the way to get the default back.
  const CONV_TEST_KEY = 'eventually.admin.convTest';
  const CONV_TEST_DEFAULT =
    'Host 1: What have you found happening around town this weekend?\n' +
    'Host 2: There are quite a few events — I found a family festival on Saturday.\n' +
    'Host 1: That sounds fun. What’s on there?\n' +
    'Host 2: Live music, food vendors and activities for the kids.';
  function convTestText() {
    try { const v = localStorage.getItem(CONV_TEST_KEY); if (v && v.trim()) return v; } catch (e) { /* private mode */ }
    return CONV_TEST_DEFAULT;
  }
  function bindConvTestPersistence() {
    const el = document.getElementById('ai-conv');
    if (!el) return;
    el.addEventListener('input', function () {
      try { localStorage.setItem(CONV_TEST_KEY, el.value); } catch (e) { /* storage unavailable — field still works */ }
    });
  }

  // Voice-synthesis health per provider (45_tts_health). Deliberately reads FAILURES, not
  // just usage: a provider that has stopped working still shows healthy usage numbers from
  // cache hits, which is precisely how two outages went unnoticed.
  function renderTtsHealth() {
    const box = document.getElementById('tts-health');
    if (!box) return;
    box.innerHTML = '<div class="ad-hint">Loading…</div>';
    sb.rpc('admin_tts_health', { p_hours: 24 }).then(function (r) {
      if (r.error) { box.innerHTML = '<div class="ad-hint">Unavailable — run backend/45_tts_health.sql. (' + esc(r.error.message) + ')</div>'; return; }
      const rows = r.data || [];
      if (!rows.length) { box.innerHTML = '<div class="ad-hint">No synthesis attempts in the last 24 hours.</div>'; return; }
      box.innerHTML = '<div class="ad-list">' + rows.map(function (p) {
        const fails = +p.failures || 0, ok = +p.synths || 0;
        // Red only when it is CURRENTLY broken: recent failures and nothing succeeding since.
        const brokenNow = fails > 0 && (!p.last_success || new Date(p.last_failure) > new Date(p.last_success));
        const dot = brokenNow ? '🔴' : (fails > 0 ? '🟡' : '🟢');
        const state = brokenNow ? 'Failing' : (fails > 0 ? 'Recovered' : 'Healthy');
        const total = ok + (+p.cache_hits || 0);
        const hitPct = total ? Math.round((+p.cache_hits || 0) / total * 100) : 0;
        return '<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + dot + ' ' + esc(p.provider || 'unknown') + ' — ' + state + '</strong>' +
          '<span class="ad-hint" style="display:block">' +
            ok + ' synthesized · ' + (+p.cache_hits || 0) + ' cache hits (' + hitPct + '%) · ' +
            fails + ' failed · ' + (+p.chars || 0).toLocaleString() + ' chars' +
            (p.last_success ? ' · last OK ' + new Date(p.last_success).toLocaleString() : ' · never succeeded') +
          '</span>' +
          (brokenNow && p.last_error
            ? '<span class="ad-hint" style="display:block;color:#b3402a;margin-top:4px">' + esc(String(p.last_error).slice(0, 300)) + '</span>'
            : '') +
        '</div></div>';
      }).join('') + '</div>';
    }, function (e) { box.innerHTML = '<div class="ad-hint">Failed: ' + esc(String((e && e.message) || e)) + '</div>'; });
  }

  function invokeBriefing(bodyObj) {
    return sb.functions.invoke('briefing', { body: bodyObj }).then(function (r) {
      if (r.error) {
        // supabase-js reports a non-2xx as "Edge Function returned a non-2xx status code"
        // and hides the RESPONSE BODY in error.context. That body carries the provider's own
        // message (wrong model id, no credit, bad key) — the only thing that actually
        // diagnoses a TTS refusal — so dig it out instead of showing the generic string.
        const ctx = r.error.context;
        if (ctx && typeof ctx.json === 'function') {
          return ctx.json().then(function (b) {
            return { error: (b && (b.detail || b.error)) || r.error.message || 'error' };
          }, function () { return { error: r.error.message || 'error' }; });
        }
        return { error: r.error.message || 'error' };
      }
      return r.data || {};
    }).catch(function (e) { return { error: String(e) }; });
  }
  // Play an array of {url} segments back-to-back in one <audio> (ElevenLabs conversations
  // return one clip per turn; Fish returns one).
  function playSegments(au, segs) {
    if (!segs || !segs.length) { return; }
    let i = 0; au.style.display = '';
    au.onended = function () { if (i < segs.length) { au.src = segs[i++].url; au.play().catch(function () {}); } };
    au.src = segs[i++].url; au.play().catch(function () {});
  }

  /* -------- City radio (cached AI filler segments per city) --------
   * When a city has no more events, the hosts play these CACHED segments with music
   * between. Generated once per city (AI), reused forever; regen only when edited here.
   * All CRUD goes through the briefing Edge Function's admin-gated `city_admin` modes. */
  const CR_ORDER = ['intro', 'history', 'culture', 'events', 'outro'];
  function cityRadioHTML() {
    return '<div class="ad-sec"><h2>City radio (filler)</h2>' +
      '<p class="ad-hint">When a city runs out of events, the hosts play these <b>cached</b> segments — facts, history, culture and typical events — with music between, so the station never falls silent. Generated once per city by AI and reused forever (no per-play voice cost). Edit any script and <b>Save</b> to re-voice it, or <b>Regenerate</b> to have the AI rewrite the whole city.</p>' +
      '<div class="ad-row">' +
        '<div class="ad-field" style="flex:2"><label>Generate or open a city</label><input id="cr-city" placeholder="e.g. Toronto"></div>' +
        '<div class="ad-field" style="align-self:flex-end"><button class="ad-save" id="cr-gen" type="button">Generate / open</button></div>' +
      '</div>' +
      '<div class="ad-saved" id="cr-msg"></div>' +
      '<div class="ad-field"><label>Cities with content</label><div class="ad-list" id="cr-list">Loading…</div></div>' +
      '<div id="cr-editor" style="display:none;margin-top:14px;border-top:1px solid var(--line);padding-top:14px">' +
        '<h3 class="ad-sub">Editing: <span id="cr-editing"></span></h3>' +
        '<div id="cr-segs"></div>' +
        '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="ad-save" id="cr-save" type="button">Save &amp; re-voice</button>' +
          '<button class="ad-save" id="cr-regen" type="button">Regenerate (AI)</button>' +
          '<button class="ad-save" id="cr-play" type="button">▶ Preview</button>' +
          '<button class="ad-save ad-danger" id="cr-del" type="button">Delete city</button>' +
        '</div>' +
        '<audio id="cr-audio" controls style="width:100%;display:none;margin-top:8px"></audio>' +
        '<div class="ad-saved" id="cr-emsg"></div>' +
      '</div></div>';
  }
  function crSegFields(segs) {
    const byType = {}; (segs || []).forEach(function (s) { byType[s.seg_type] = s; });
    return CR_ORDER.map(function (t) {
      const s = byType[t] || {};
      return '<div class="ad-field"><label>' + t + ' — host ' + ((s.speaker || 0) + 1) + ' · ' + (s.source || 'ai') + '</label>' +
        '<textarea id="cr-seg-' + t + '" rows="2">' + esc(s.script || '') + '</textarea></div>';
    }).join('');
  }
  function bindCityRadio($) {
    let editing = null;
    const setMsg = function (id, t, ok) { const m = $(id); if (m) { m.textContent = t || ''; m.style.color = t ? (ok ? '#3a7d44' : '#b3402a') : ''; } };
    function loadList() {
      invokeBriefing({ city_admin: 'list' }).then(function (d) {
        const el = $('cr-list'); if (!el) return;
        if (d.error) { el.innerHTML = '<span class="ad-hint">' + esc(d.error) + '</span>'; return; }
        const cities = (d && d.cities) || [];
        if (!cities.length) { el.innerHTML = '<span class="ad-hint">No cities yet — generate one above, or they appear automatically as users explore quiet cities.</span>'; return; }
        el.innerHTML = cities.map(function (c) {
          return '<div style="display:flex;align-items:center;gap:8px;padding:4px 0"><b style="flex:1">' + esc(c.city_key) + '</b>' +
            '<span class="ad-hint">' + c.segments + ' segs · ' + esc(c.source) + '</span>' +
            '<button class="ad-save" style="padding:3px 10px" data-open="' + esc(c.city_key) + '">Edit</button></div>';
        }).join('');
        el.querySelectorAll('[data-open]').forEach(function (b) { b.onclick = function () { openCity(b.getAttribute('data-open')); }; });
      });
    }
    function openCity(city) {
      setMsg('cr-msg', 'Loading ' + city + '…');
      invokeBriefing({ city_admin: 'get', city: city }).then(function (d) {
        if (d.error) { setMsg('cr-msg', d.error); return; }
        setMsg('cr-msg', ''); editing = d.city;
        $('cr-editing').textContent = editing;
        $('cr-segs').innerHTML = crSegFields(d.segments);
        $('cr-editor').style.display = ''; $('cr-audio').style.display = 'none'; setMsg('cr-emsg', '');
      });
    }
    if ($('cr-gen')) $('cr-gen').onclick = function () {
      const city = ($('cr-city').value || '').trim(); if (!city) { setMsg('cr-msg', 'Enter a city name.'); return; }
      const btn = $('cr-gen'); btn.disabled = true; setMsg('cr-msg', 'Generating ' + city + ' (first time ~20s)…');
      invokeBriefing({ city_admin: 'generate', city: city }).then(function (d) {
        btn.disabled = false;
        if (d.error || !d.ok) { setMsg('cr-msg', 'Failed: ' + (d.error || 'no content generated')); return; }
        setMsg('cr-msg', 'Ready ✓', true); loadList(); openCity(d.city);
      });
    };
    if ($('cr-save')) $('cr-save').onclick = function () {
      if (!editing) return;
      const segments = CR_ORDER.map(function (t) { const ta = $('cr-seg-' + t); return ta ? { seg_type: t, script: ta.value } : null; }).filter(Boolean);
      const btn = $('cr-save'); btn.disabled = true; setMsg('cr-emsg', 'Saving…');
      invokeBriefing({ city_admin: 'save', city: editing, segments: segments }).then(function (d) {
        btn.disabled = false;
        if (d.error) { setMsg('cr-emsg', d.error); return; }
        setMsg('cr-emsg', 'Saved ✓ — will re-voice on next play', true); loadList();
      });
    };
    if ($('cr-regen')) $('cr-regen').onclick = function () {
      if (!editing || !confirm('Regenerate ' + editing + ' with AI? This replaces the current scripts.')) return;
      const btn = $('cr-regen'); btn.disabled = true; setMsg('cr-emsg', 'Regenerating (~20s)…');
      invokeBriefing({ city_admin: 'delete', city: editing })
        .then(function () { return invokeBriefing({ city_admin: 'generate', city: editing }); })
        .then(function (d) {
          btn.disabled = false;
          if (d.error || !d.ok) { setMsg('cr-emsg', 'Failed: ' + (d.error || 'no content')); return; }
          setMsg('cr-emsg', 'Regenerated ✓', true); openCity(editing); loadList();
        });
    };
    if ($('cr-play')) $('cr-play').onclick = function () {
      if (!editing) return;
      setMsg('cr-emsg', 'Loading audio…');
      invokeBriefing({ city_admin: 'generate', city: editing }).then(function (d) {
        if (d.error || !(d.segments && d.segments.length)) { setMsg('cr-emsg', 'No audio'); return; }
        setMsg('cr-emsg', '', true); playSegments($('cr-audio'), d.segments);
      });
    };
    if ($('cr-del')) $('cr-del').onclick = function () {
      if (!editing || !confirm('Delete all radio content for ' + editing + '?')) return;
      invokeBriefing({ city_admin: 'delete', city: editing }).then(function () {
        $('cr-editor').style.display = 'none'; editing = null; setMsg('cr-msg', 'Deleted ✓', true); loadList();
      });
    };
    loadList();
  }
  function bindAiHostManager($) {
    const providerOf = function () { return ($('ai-provider') && $('ai-provider').value) || 'fish'; };
    const provModel = function () { const el = $('ai-model-' + providerOf()); return el ? el.value : (aiCfg.model || 's2.1-pro-free'); };
    const provSpeed = function () { const el = $('ai-speed'); return el ? parseFloat(el.value) : (aiCfg.voiceSettings && aiCfg.voiceSettings.speed) || 1.1; };
    const provTemp = function () { const el = $('ai-temp'); return el ? parseFloat(el.value) : (aiCfg.voiceSettings && aiCfg.voiceSettings.temperature) || 0.8; };
    const hostVid = function (n) { const el = $('ai-h' + n + '-vid-' + providerOf()); return el ? el.value.trim() : ''; };
    // Show ONLY the active provider's settings (model / speed+temp / per-host voice ID fields).
    function applyProviderVisibility() {
      const prov = providerOf();
      document.querySelectorAll('.ai-provfield').forEach(function (el) { el.style.display = (el.dataset.prov === prov) ? '' : 'none'; });
    }
    if ($('ai-provider')) $('ai-provider').onchange = applyProviderVisibility;
    applyProviderVisibility();
    function testHost(n) {
      const prov = providerOf(), vid = hostVid(n);
      const btn = $('ai-h' + n + '-play'), msg = $('ai-h' + n + '-msg'), au = $('ai-h' + n + '-audio');
      if (!vid) { msg.textContent = 'Set a ' + prov + ' voice ID first.'; msg.style.color = '#b3402a'; return; }
      btn.disabled = true; msg.textContent = 'Generating (' + prov + ')…'; msg.style.color = '';
      invokeBriefing({ test_voice: true, provider: prov, reference_id: vid, model: provModel(), speed: provSpeed(), temperature: provTemp(), text: $('ai-h' + n + '-name').value + ' here — welcome to Eventually. Here\'s what\'s happening around you this weekend.' }).then(function (d) {
        btn.disabled = false;
        if (d.error || !d.url) { msg.textContent = 'Failed: ' + (d.error || 'no audio'); msg.style.color = '#b3402a'; return; }
        au.src = d.url; au.style.display = ''; au.play().catch(function () {});
        msg.textContent = 'OK · ' + prov + ' · ' + (d.textBytes || 0) + ' bytes'; msg.style.color = '#3a7d44';
      });
    }
    if ($('ai-h1-play')) $('ai-h1-play').onclick = function () { testHost(1); };
    if ($('ai-h2-play')) $('ai-h2-play').onclick = function () { testHost(2); };
    renderTtsHealth();
    bindConvTestPersistence();
    if ($('tts-refresh')) $('tts-refresh').onclick = renderTtsHealth;
    if ($('ai-conv-play')) $('ai-conv-play').onclick = function () {
      const prov = providerOf(), ids = [hostVid(1), hostVid(2)];
      const btn = $('ai-conv-play'), msg = $('ai-conv-msg'), au = $('ai-conv-audio');
      if (!ids[0] || !ids[1]) { msg.textContent = 'Set both ' + prov + ' voice IDs first.'; msg.style.color = '#b3402a'; return; }
      btn.disabled = true; msg.textContent = 'Generating conversation (' + prov + ')…'; msg.style.color = '';
      invokeBriefing({ test_conversation: true, provider: prov, reference_id: ids, model: provModel(), speed: provSpeed(), temperature: provTemp(), text: $('ai-conv').value }).then(function (d) {
        btn.disabled = false;
        if (d.error || !(d.segments && d.segments.length)) { msg.textContent = 'Failed: ' + (d.error || 'no audio'); msg.style.color = '#b3402a'; return; }
        playSegments(au, d.segments);
        msg.textContent = 'OK · ' + prov + ' · ' + d.segments.length + ' clip(s) · ' + (d.textBytes || 0) + ' bytes'; msg.style.color = '#3a7d44';
      });
    };
    if ($('ai-save')) $('ai-save').onclick = function () {
      const provider = providerOf();
      const hostMode = ($('ai-mode2') && $('ai-mode2').value === 'two') ? 'two' : 'single';
      // Build each host's per-provider voice map from ALL provider fields (they're all rendered,
      // just hidden) so switching providers never loses another provider's voice IDs.
      function host(n) {
        const cur = (n === 1 ? aiCfg.host1 : aiCfg.host2) || {};
        const voiceIds = Object.assign({}, cur.voiceIds || {});
        PROVIDERS.forEach(function (p) { const el = $('ai-h' + n + '-vid-' + p.id); if (el) voiceIds[p.id] = el.value.trim(); });
        return { name: $('ai-h' + n + '-name').value.trim(), role: $('ai-h' + n + '-role').value.trim(), personality: $('ai-h' + n + '-pers').value.trim(),
          enabled: $('ai-h' + n + '-en').checked, voiceIds: voiceIds,
          fishVoiceId: voiceIds.fish || '', elVoiceId: voiceIds.elevenlabs || '' };   // legacy mirror (back-compat)
      }
      const patch = { aiHost: { provider: provider, hostMode: hostMode, model: provModel(), maxSeconds: parseInt($('ai-secs').value, 10) || 70, maxEvents: parseInt($('ai-events').value, 10) || 6, daysAhead: Math.min(90, Math.max(1, parseInt($('ai-days').value, 10) || 30)), tone: $('ai-tone').value.trim(),
        voiceSettings: { speed: provSpeed() || 1.1, temperature: provTemp() || 0.8 }, host1: host(1), host2: host(2) } };
      const btn = $('ai-save'); btn.disabled = true;
      patchConfig(patch).then(function (r) {
        btn.disabled = false;
        const m = $('ai-msg');
        if (r && r.error) { m.textContent = 'Error: ' + r.error.message; m.style.color = '#b3402a'; return; }
        aiCfg = patch.aiHost;
        const plabel = (PROVIDERS.find(function (p) { return p.id === provider; }) || {}).label || provider;
        m.textContent = 'Saved ✓ — ' + (hostMode === 'two' ? 'Two-Host' : 'Single-Host') + ' (' + plabel + ') LIVE for all users'; m.style.color = '#3a7d44';
      });
    };
  }

  /* -------- Daily briefing (AI) — free device-voice, admin-controlled -------- */
  function todayStr() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function dailySectionHTML() {
    const enabled = dbCfg.enabled !== false;
    let rows = dbRows.map(function (r) {
      const prev = (r.text || '').slice(0, 70);
      return '<div class="ad-li"><span>' + esc(r.scope) + ' · ' + esc(String(r.day)) + ' — ' + esc(prev) + '…</span>' +
        '<button class="ad-regen" data-scope="' + esc(r.scope) + '" data-day="' + esc(String(r.day)) + '">Regenerate</button></div>';
    }).join('');
    if (!rows) rows = '<div class="ad-li"><span class="ad-hint">No briefings cached yet.</span></div>';

    // Sponsors manager (Phase 2): worldwide + city-targeted, appended verbatim.
    let sponRows = dbSponsors.map(function (s) {
      const prev = (s.message || '').slice(0, 60);
      const win = (s.active_from || s.active_to) ? (' · ' + (s.active_from || '…') + '→' + (s.active_to || '…')) : '';
      return '<div class="ad-li"><span>' + (s.enabled === false ? '⏸ ' : '') + '<b>' + esc(s.scope) + '</b> · w' + (s.weight || 1) + win +
        ' — ' + esc(prev) + '…' +
        // Filled in by checkScopeReach() once the database has been asked whether this
        // scope matches anything. Empty unless there is bad news.
        '<span class="spon-reach" data-id="' + esc(s.id) + '" data-scope="' + esc(s.scope) + '"></span>' +
        '</span><span>' +
        /* 🔑 HEAR IT WITHOUT BROADCASTING IT. Until now the only way to find out what a
           sponsor sounds like was to ENABLE it — which puts it on air to real listeners.
           The owner's "RADARLADE Solutions" line reached live briefings for exactly that
           reason: it was a test. This plays the message, with the lead-in the host
           actually speaks, to this admin only. */
        '<button class="ad-regen ad-spon-play" data-id="' + esc(s.id) + '">&#9654; Preview</button> ' +
        '<button class="ad-regen ad-spon-edit" data-id="' + esc(s.id) + '">Edit</button> ' +
        '<button class="ad-regen ad-spon-tog" data-id="' + esc(s.id) + '" data-en="' + (s.enabled === false ? '0' : '1') + '">' + (s.enabled === false ? 'Enable' : 'Disable') + '</button> ' +
        '<button class="ad-regen ad-spon-del" data-id="' + esc(s.id) + '">Delete</button></span></div>';
    }).join('');
    if (!sponRows) sponRows = '<div class="ad-li"><span class="ad-hint">No sponsors yet.</span></div>';
    const sponsors =
      '<div class="ad-field" style="margin-top:20px"><label>Sponsors (' + dbSponsors.length + ') — FREE tier only, verbatim; worldwide + city-targeted</label>' +
      '<p class="ad-hint">Paid sponsors play on the <b>free</b> tier only (Plus is ad-free). Scope <b>world</b> plays everywhere; a <b>country</b> (e.g. <b>canada</b>) plays across that country; a <b>city</b> (e.g. <b>toronto</b>) plays only there. At most two air in one show — one worldwide and one local, and a city sponsor beats a country one. One city sponsor per briefing, rotated by weight. Verbatim — not written by Claude, edits apply instantly (no regeneration). For a message on BOTH tiers, use the Announcement above.</p>' +
      '<div class="ad-list" id="db-spon-list">' + sponRows + '</div>' +
      // Where Preview reports what it is doing, and which lead-in you are hearing.
      '<div id="spon-preview-msg" class="ad-hint" style="margin-top:8px" aria-live="polite"></div>' +
      // Airings — the number a sponsor asks for before renewing. Filled in async so a slow
      // or not-yet-migrated database never blocks the sponsor editor from rendering.
      '<div id="db-airings" class="ad-hint" style="margin-top:10px">Loading airing counts…</div>' +
      '<div class="ad-row" style="margin-top:10px">' +
        '<div class="ad-field"><label>Scope</label><input id="db-spon-scope" placeholder="world   ·   toronto   ·   canada">' +
          '<span class="ad-hint" id="db-spon-scope-note"></span></div>' +
        '<div class="ad-field"><label>Weight</label><input id="db-spon-weight" type="number" min="1" value="1"></div></div>' +
      // The old placeholder ("This briefing is brought to you by Acme Coffee…") invited
      // every sponsor to claim the WHOLE briefing — so a world sponsor and a city sponsor
      // both did, in the same playback. The host now says "A quick word from our sponsor."
      // before each one, so the message itself should just sell.
      '<div class="ad-field"><label>Message (read aloud verbatim)</label>' +
        '<textarea id="db-spon-msg" placeholder="e.g. Acme Coffee — grab a cup on King Street, two minutes from the venue."></textarea>' +
        '<span class="ad-hint">The host reads <b>“A quick word from our sponsor.”</b> before this, so you don\'t need “brought to you by” — and shouldn\'t claim the whole briefing, since a worldwide and a city sponsor can both play.</span></div>' +
      // Windows are compared against the UTC date, not the listener's. Said plainly here
      // because a window set to start "today" from a UTC-negative timezone would otherwise
      // look like a sponsor that simply never airs — which is exactly what happened once.
      '<div class="ad-row"><div class="ad-field"><label>Active from (optional, UTC)</label><input id="db-spon-from" type="date"></div>' +
        '<div class="ad-field"><label>Active to (optional, UTC)</label><input id="db-spon-to" type="date"></div></div>' +
      '<div class="ad-hint">Dates are UTC and inclusive. Leave blank to air indefinitely.</div>' +
      '<div><button class="ad-save" id="db-spon-add">Add sponsor</button> ' +
        '<button class="ad-regen" id="db-spon-cancel" hidden>Cancel</button>' +
        '<span class="ad-saved" id="db-spon-ok"></span></div></div>';

    return '<div class="ad-sec"><h2>Briefing content &amp; controls</h2>' +
      '<p class="ad-hint">Claude authors the AI Host briefing per area (the two-host conversation, or the single-host script). Toggle it on/off, add a global announcement, cap daily generations, and manage sponsors. The hosts, voices and provider are set in <b>AI Host Manager</b> above. Changes apply to briefings generated after you save.</p>' +
      '<label class="ad-toggle"><input type="checkbox" id="db-en"' + (enabled ? ' checked' : '') + '> AI Host briefing enabled</label>' +
      // This box reaches BOTH tiers, including Plus — which is sold as ad-free. Putting a
      // sponsorship message here therefore routes paid content to subscribers, skips the
      // spoken disclosure, and skips per-sponsor airings accounting. It happened: a
      // sponsor line sat here for 129 airings alongside a real sponsor row, so listeners
      // heard two different companies each claim to sponsor the same briefing.
      '<div class="ad-field"><label>Global announcement (read to everyone, verbatim)</label>' +
      '<textarea id="db-ann">' + esc(dbCfg.announcement || '') + '</textarea>' +
      // The example used to be “Live updates are now on event pages.” — which is a
      // feature we have built but are not offering, so it was an invitation to announce
      // something untrue to every listener. Example swapped for one that is just true.
      '<span class="ad-hint"><b>Editorial and operational notices only</b> — e.g. “Organisers can now publish events at eventually-app.com/publish.” ' +
      'This is read to <b>everyone, including Plus</b>, which is ad-free, and it carries no sponsor disclosure. ' +
      'Anything paid belongs in <b>Sponsors</b> below, where it is disclosed, free-tier only, and counted per advertiser.</span></div>' +
      '<div class="ad-field"><label>Daily voice-generation ceiling (0 = unlimited)</label>' +
      '<input id="db-budget" type="number" min="0" step="1" value="' + (vbCfg.maxDailyGenerations != null ? vbCfg.maxDailyGenerations : 0) + '">' +
      '<div class="ad-hint" id="db-ceiling">' + budgetCeilingText(vbCfg.maxDailyGenerations != null ? vbCfg.maxDailyGenerations : 0) + '</div>' +
      '<p class="ad-hint">Hard platform-wide cap on <b>new</b> briefing generations per day. ' +
      'Cached audio is always served and never counts, so listeners in already-generated areas are unaffected. ' +
      'Once the cap is hit, new areas get a short cached clip instead.</p></div>' +
      '<div><button class="ad-save" id="db-save">Save briefing settings</button><span class="ad-saved" id="db-msg"></span></div>' +
      sponsors +
      '<div class="ad-field" style="margin-top:16px"><label>Cached briefings (' + dbRows.length + ')</label>' +
      '<div class="ad-list" id="db-list">' + rows + '</div>' +
      '<div style="margin-top:8px"><button class="ad-save ad-danger" id="db-clear">Clear today’s briefings</button></div></div></div>';
  }
  // Live "estimated monthly ceiling" for the daily cap, priced on the ACTIVE provider
  // and the configured briefing length. Fish ≈ $0.015/1k chars; ElevenLabs ≈ $0.15/1k.
  // Speech ≈ 15 chars/sec, so chars ≈ maxSeconds × 15. Real spend is well below this
  // ceiling (cache hits + empty areas cost nothing) — it's the worst case if EVERY
  // capped generation were a fresh full briefing.
  // What a character actually costs on the CURRENTLY SELECTED provider AND model. This has
  // to consider the model, not just the provider: Fish's s2.1-pro-free bills $0, while
  // s2-pro/s1 bill per character. Reporting the paid rate while running the free tier shows
  // spend that isn't happening — and invites paying for capacity that is already free.
  function activeRate() {
    const prov = aiCfg.provider || 'fish';
    const model = String(aiCfg.model || '');
    if (prov === 'fish') {
      if (/free/i.test(model)) return { perK: 0, label: 'Fish ' + (model || 's2.1-pro-free'), free: true, note: 'free tier — no API credit consumed' };
      return { perK: 0.015, label: 'Fish ' + (model || 's2.1-pro'), free: false, note: 'billed to Fish API credit, which is separate from any platform subscription' };
    }
    if (prov === 'easyvoice') return { perK: 0, label: 'EasyVoice', free: true, flat: true, note: 'flat $9.99/mo Pro — cost does not scale with usage' };
    return { perK: 0.30, label: 'ElevenLabs', free: false, note: 'billed per character' };
  }
  /* ── AI SCRIPT (LLM) USAGE ────────────────────────────────────────────────────
     The other half of the AI bill. Voice usage has been measured to the character since
     v82; what the model costs to WRITE the scripts was never recorded at all — the
     briefing function threw away the token counts every provider returns. It records them
     now (100_llm_usage.sql), and this is where they surface.

     ⚠️ THE RATE CARD LIVES HERE, NOT IN THE MIGRATION. Per-million-token prices change,
     and differ per provider and per model; a number baked into SQL goes stale silently and
     nobody notices. The RPC returns counts, this multiplies. When the provider becomes
     admin-switchable, a new provider needs one entry here.
     Published prices per MILLION tokens, USD, checked 2026-09-24. */
  const LLM_RATES = {
    'claude-haiku-4-5': { in: 1.00, out: 5.00 },
    'claude-sonnet-4-5': { in: 3.00, out: 15.00 },
  };
  function llmCost(model, inTok, outTok) {
    const r = LLM_RATES[String(model)];
    if (!r) return null;                                   // unknown model → show tokens, claim no price
    return (inTok / 1e6) * r.in + (outTok / 1e6) * r.out;
  }
  function renderLLMUsage() {
    const box = document.getElementById('ad-llm');
    if (!box) return;
    sb.rpc('admin_llm_usage', { p_days: 30 }).then(function (r) {
      const d = r.data;
      if (!d || (r.error && r.error.message)) {
        box.innerHTML = '<h2>AI script usage</h2><p class="ad-hint">Unavailable (' +
          esc((r.error && r.error.message) || 'run backend/100_llm_usage.sql') + ').</p>';
        return;
      }
      const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + v + '</b><span>' + l + '</span></div>'; };
      const n = function (v) { return (v || 0).toLocaleString(); };
      const money = function (v) { return v == null ? '—' : '≈ $' + (v < 1 ? v.toFixed(3) : v.toFixed(2)); };

      // Cost is summed PER MODEL, because two models in the same window have different
      // rates — a single blended number would be wrong the moment a second one appears.
      const byProv = d.by_provider || {};
      let total = 0, priced = true;
      const provRows = Object.keys(byProv).map(function (k) {
        const c = byProv[k];
        const model = k.split(' · ')[1] || '';
        const cost = llmCost(model, c.input_tokens || 0, c.output_tokens || 0);
        if (cost == null) priced = false; else total += cost;
        return '<div class="ad-li"><span><b>' + esc(k) + '</b>' +
          (c.failed ? ' <span style="color:#b3402a">· ' + c.failed + ' failed</span>' : '') + '</span><span>' +
          n(c.calls) + ' calls · ' + n(c.input_tokens) + ' in / ' + n(c.output_tokens) + ' out · ' +
          (cost == null ? 'price unknown' : money(cost)) +
          (c.avg_ms ? ' · ' + Math.round(c.avg_ms) + 'ms' : '') + '</span></div>';
      }).join('') || '<div class="ad-li"><span class="ad-hint">No scripts written in this window.</span></div>';

      const byPurp = d.by_purpose || {};
      const PURPOSE = {
        briefing: 'Event briefing', conversation: 'Two-host briefing',
        conversation_headline: 'City taster (explored)', city: 'City segments (once per city)',
        city_topup: 'City top-up (one-off)', test: 'Admin test',
      };
      const purpRows = Object.keys(byPurp).map(function (k) {
        const c = byPurp[k];
        return '<div class="ad-li"><span>' + esc(PURPOSE[k] || k) + '</span><span>' +
          n(c.calls) + ' calls · ' + n((c.input_tokens || 0) + (c.output_tokens || 0)) + ' tokens</span></div>';
      }).join('') || '<div class="ad-li"><span class="ad-hint">—</span></div>';

      // A day series, so a spike shows rather than being averaged away.
      const days = d.by_day || [];
      const peak = Math.max.apply(null, days.map(function (x) { return x.calls || 0; }).concat([1]));
      const spark = days.map(function (x) {
        return '<div class="ad-li"><span>' + esc(String(x.d || '')) + '</span><span>' + n(x.calls) +
          ' calls · ' + n((x.input_tokens || 0) + (x.output_tokens || 0)) + ' tokens' +
          ((x.calls || 0) >= peak && days.length > 1 ? ' · busiest' : '') + '</span></div>';
      }).join('') || '<div class="ad-li"><span class="ad-hint">—</span></div>';

      box.innerHTML = '<h2>AI script usage · last ' + (d.window_days || 30) + ' days</h2>' +
        '<p class="ad-hint">What the model costs to <b>write</b> the scripts, separately from what the voice costs to speak them. ' +
        'Every script is cached — briefings per area per day, city segments once and forever — so these counts are ' +
        'generations, not plays. Prices are the published per-million-token rates held in this page' +
        (priced ? '' : ', and one model in this window has no rate here, so the total is a floor rather than the whole bill') + '.</p>' +
        '<div class="ad-grid">' +
          kpi(n(d.calls), 'Scripts written') +
          kpi(n(d.input_tokens), 'Input tokens') +
          kpi(n(d.output_tokens), 'Output tokens') +
          kpi(money(total) + (priced ? '' : '+'), 'Est. spend') +
          kpi(n(d.failed), 'Failed calls') +
          kpi(d.avg_ms ? Math.round(d.avg_ms) + 'ms' : '—', 'Avg round-trip') +
        '</div>' +
        '<div class="ad-field" style="margin-top:14px"><label>By provider &amp; model</label><div class="ad-list">' + provRows + '</div></div>' +
        '<div class="ad-field" style="margin-top:10px"><label>What it was written for</label><div class="ad-list">' + purpRows + '</div></div>' +
        '<div class="ad-field" style="margin-top:10px"><label>By day</label><div class="ad-list">' + spark + '</div></div>';
    }).catch(function () { box.innerHTML = '<h2>AI script usage</h2><p class="ad-hint">Unavailable.</p>'; });
  }

  // ── Sponsor / announcement AIRINGS ───────────────────────────────────────────
  // Every tail play writes a usage row scoped 'tail:<first 12 of sha256(message)>'. We hash
  // the configured messages the same way and match, so counts survive voice/model changes
  // and a message keeps its history even if its sponsor row is edited around it.
  async function tailTag(text) {
    const buf = new TextEncoder().encode(String(text));
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(hash)].map(function (b) { return b.toString(16).padStart(2, '0'); }).join('').slice(0, 12);
  }
  /* ---- does a sponsor's scope match anything that exists? ----
     A scope is matched by the briefing against exactly three things: the literal string
     "world", the listener's city, or the listener's country. Anything else — a province,
     a region, a typo — matches nothing on every request, forever, and the sponsor is
     simply never heard. Nothing errors, because nothing is wrong; there is just no row.
     That has now cost two sponsors (one to a UTC date window, one to a scope of
     "canada" before country scopes existed), and in both cases the only symptom was an
     airings count sitting at zero.

     So ask the database. One cheap count per scope against events.city and
     events.country; say so plainly when the answer is neither. */
  let airingsByTag = {};      // message hash -> { plays, ... }, filled by renderAirings
  let editingSponsor = null;  // the sponsor row being edited, or null when adding
  const reachCache = {};
  function scopeReaches(scope) {
    const key = String(scope || '').toLowerCase();
    if (key === 'world') return Promise.resolve(true);
    if (reachCache[key] !== undefined) return Promise.resolve(reachCache[key]);
    const count = function (col) {
      return sb.from('events').select('event_id', { count: 'exact', head: true }).ilike(col, key)
        .then(function (r) { return r.error ? null : (r.count || 0); });
    };
    return Promise.all([count('city'), count('country')]).then(function (n) {
      // A failed query must not be reported as "never airs" — unknown is not false.
      if (n[0] === null && n[1] === null) return null;
      const ok = (n[0] || 0) > 0 || (n[1] || 0) > 0;
      reachCache[key] = ok;
      return ok;
    });
  }
  /* The OTHER way a sponsor goes silent: its booked window, compared against the UTC
     date rather than yours. West of UTC the day rolls over while it is still yesterday
     locally, so an "Active to" of today has already expired by mid-evening — and an
     "Active from" of today can read as tomorrow if it was written by SQL `current_date`.
     Both look identical from the outside: a sponsor that simply never plays. */
  function windowWarning(s) {
    const utcDay = new Date().toISOString().slice(0, 10);
    if (s.active_to && String(s.active_to) < utcDay) {
      return 'window ended ' + esc(String(s.active_to)) + ' (UTC — it is already ' + utcDay + ' in UTC)';
    }
    if (s.active_from && String(s.active_from) > utcDay) {
      return 'does not start until ' + esc(String(s.active_from)) + ' (UTC)';
    }
    return null;
  }
  function checkScopeReach(sponsors) {
    // Window first: it needs no query, so it can be said immediately.
    (sponsors || []).forEach(function (s) {
      const w = windowWarning(s);
      if (!w) return;
      // Matched by ROW id, not scope: three sponsors can share the scope "world", and
      // matching on that put one row's window warning on a different row's line.
      const el = document.querySelector('.spon-reach[data-id="' + String(s.id).replace(/"/g, '\\"') + '"]');
      if (el && !el.innerHTML) {
        el.innerHTML = ' <b style="color:#8a6d1e">⚠ not airing</b><span class="ad-hint"> — ' + w + '.</span>';
      }
    });
    const spans = document.querySelectorAll('.spon-reach');
    Array.prototype.forEach.call(spans, function (el) {
      if (el.innerHTML) return;                       // a window warning already won this row
      const scope = el.getAttribute('data-scope') || '';
      scopeReaches(scope).then(function (ok) {
        if (ok === false && !el.innerHTML) {
          el.innerHTML = ' <b style="color:#b3402a">⚠ never airs</b>' +
            '<span class="ad-hint"> — no events have a city or country called “' + esc(scope) + '”. ' +
            'Use <b>world</b>, or a city or country that exists.</span>';
        }
      });
    });
  }

  function renderAirings(announcement, sponsors) {
    const box = document.getElementById('db-airings');
    if (!box) return;
    sb.rpc('admin_tail_airings', { p_days: 30 }).then(async function (r) {
      if (r.error) {
        box.innerHTML = 'Airing counts unavailable — run <code>backend/46_tail_airings.sql</code>.';
        return;
      }
      const d = r.data || {};
      const byTag = {};
      (d.tails || []).forEach(function (t) { byTag[t.tag] = t; });
      // Kept so the edit confirm can quote a real number rather than a vague warning:
      // "this has aired 286 times" is a decision someone can make; "this may reset a
      // counter" is not.
      airingsByTag = byTag;
      // Everything currently configured, so a message with zero plays still shows (which is
      // itself the useful signal — it means it isn't airing).
      const items = [];
      if (announcement && announcement.trim()) items.push({ kind: 'Announcement', msg: announcement.trim() });
      (sponsors || []).forEach(function (s) {
        if (s && s.message) items.push({ kind: 'Sponsor · ' + (s.scope || 'world'), msg: s.message, off: s.enabled === false });
      });
      if (!items.length) { box.innerHTML = 'No announcement or sponsors configured.'; return; }

      const rows = [];
      for (const it of items) {
        const t = byTag[await tailTag(it.msg)];
        const plays = t ? +t.plays : 0;
        // Attempts that produced no audio. Previously these were counted AS airings,
        // so a sponsor could read "3 airings" having been spoken zero times — the
        // one number an advertiser is shown, quietly wrong.
        const failed = t && t.failed ? +t.failed : 0;
        const last = t && t.last_played ? new Date(t.last_played).toLocaleString() : null;
        rows.push('<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + (plays ? plays.toLocaleString() : '0') + ' airing' + (plays === 1 ? '' : 's') + '</strong> ' +
          '<span class="ad-hint">· ' + esc(it.kind) + (it.off ? ' · disabled' : '') + '</span>' +
          (failed ? '<span class="ad-hint" style="display:block;color:#b3402a">⚠ ' + failed +
            ' attempt' + (failed === 1 ? '' : 's') + ' produced no audio — this sponsor is not being heard' +
            (t.last_error ? ' · ' + esc(String(t.last_error).slice(0, 120)) : '') + '</span>' : '') +
          '<span class="ad-hint" style="display:block">' + esc(String(it.msg).slice(0, 80)) + (it.msg.length > 80 ? '…' : '') +
          (last ? ' · last played ' + esc(last) : (plays ? '' : ' · not yet aired')) + '</span>' +
        '</div></div>');
      }
      box.innerHTML = '<p class="ad-hint" style="margin:0 0 6px"><b>Airings — last 30 days</b> · ' +
        (+d.briefings || 0).toLocaleString() + ' briefings delivered in the same period. ' +
        'Each message is synthesized once and reused, so airings cost nothing after the first play.</p>' +
        '<div class="ad-list">' + rows.join('') + '</div>';
    }, function () { box.innerHTML = 'Airing counts unavailable.'; });
  }

  function budgetCeilingText(n) {
    const prov = aiCfg.provider || 'fish';
    const chars = Math.round((parseInt(aiCfg.maxSeconds, 10) || 70) * 15);
    if (!n || n <= 0) {
      return '<b>Unlimited</b> — no hard cap on new generations per day. Cost/usage tracks how many populated areas are opened per day; empty areas and cache hits are free. Enter a number to cap it.';
    }
    if (prov === 'easyvoice') {
      // EasyVoice is FLAT-RATE ($9.99/mo Pro), so the risk isn't a surprise bill — it's the
      // 10M chars/month fair-use cap. Frame the ceiling as % of that cap, not $.
      const moChars = n * chars * 30, cap = 10000000, pct = Math.round((moChars / cap) * 100);
      return 'Active voice: <b>EasyVoice</b> (flat <b>$9.99/mo</b> Pro, 10M chars/mo fair-use). At ~' + chars + ' chars/briefing, ' + n + '/day ≈ <b>' + moChars.toLocaleString() + ' chars/month</b> worst-case (~' + pct + '% of the fair-use cap). Real usage is far lower — cache hits + empty areas are free.';
    }
    const rate = activeRate();
    if (rate.free) {
      return 'Active voice: <b>' + rate.label + '</b> — <b>$0.00</b> (' + rate.note + '). The cap still ' +
        'limits how many NEW areas generate per day, which is worth keeping as a guard against runaway ' +
        'load even when synthesis itself is free.';
    }
    const per = (chars / 1000) * rate.perK;                   // $ per new full briefing
    const day = n * per, mo = Math.round(day * 30);
    return 'Active voice: <b>' + rate.label + '</b> (~' + chars + ' chars/briefing at ~$' + rate.perK.toFixed(3) +
      '/1k, ' + rate.note + '). Worst-case ceiling: <b>$' + day.toFixed(2) + '/day</b> · <b>$' + mo.toLocaleString() +
      '/month</b>. Real spend is usually far lower (cache hits + empty areas cost nothing).';
  }
  function bindDailySection($, body) {
    const budget = $('db-budget'), ceil = $('db-ceiling');
    if (budget && ceil) budget.oninput = function () { ceil.innerHTML = budgetCeilingText(Math.max(0, parseInt(budget.value, 10) || 0)); };
    renderAirings((dbCfg.announcement || ''), dbSponsors);
    checkScopeReach(dbSponsors);
    // Same check, live, on the field being typed into — better to learn this before
    // saving than from an airings count three weeks later.
    const scopeIn = document.getElementById('db-spon-scope');
    const scopeNote = document.getElementById('db-spon-scope-note');
    if (scopeIn && scopeNote) {
      scopeIn.onblur = function () {
        const v = (scopeIn.value || '').trim().toLowerCase();
        if (!v) { scopeNote.textContent = ''; return; }
        scopeNote.textContent = 'checking…';
        scopeNote.style.color = '';
        scopeReaches(v).then(function (ok) {
          if (ok === false) {
            scopeNote.innerHTML = '⚠ Nothing matches “' + esc(v) + '” — a sponsor scoped to it would never air.';
            scopeNote.style.color = '#b3402a';
          } else if (ok === true) {
            scopeNote.textContent = v === 'world' ? 'Plays everywhere.' : 'Matches real events — this will air.';
            scopeNote.style.color = '#3a7d44';
          } else {
            scopeNote.textContent = '';   // couldn't check; say nothing rather than guess
          }
        });
      };
    }
    const save = $('db-save');
    if (save) save.onclick = function () {
      // persona/premiumPersona no longer edited here (two-host uses the conversation
      // prompt); preserve any existing saved values so single-host tuning isn't lost.
      const patch = { dailyBriefing: { enabled: $('db-en').checked, persona: (dbCfg.persona || ''), premiumPersona: (dbCfg.premiumPersona || ''), announcement: $('db-ann').value } };
      if ($('db-budget')) patch.voiceBudget = { maxDailyGenerations: Math.max(0, parseInt($('db-budget').value, 10) || 0) };
      save.disabled = true;
      patchConfig(patch).then(function (r) {
        save.disabled = false;
        const m = $('db-msg');
        if (r && r.error) { m.textContent = 'Error: ' + r.error.message; m.style.color = '#b3402a'; return; }
        dbCfg = patch.dailyBriefing;
        if (patch.voiceBudget) vbCfg = patch.voiceBudget;
        m.textContent = 'Saved ✓'; m.style.color = '#3a7d44';
      });
    };
    const clear = $('db-clear');
    if (clear) clear.onclick = function () {
      if (!confirm('Clear all of today’s cached briefings? They’ll regenerate on the next listen.')) return;
      sb.rpc('admin_clear_daily_briefings', { p_scope: null, p_day: todayStr() }).then(function () { renderHost(body); });
    };
    const list = $('db-list');
    if (list) list.addEventListener('click', function (e) {
      const b = e.target.closest('.ad-regen'); if (!b) return;
      sb.rpc('admin_clear_daily_briefings', { p_scope: b.dataset.scope, p_day: b.dataset.day }).then(function () {
        const row = b.closest('.ad-li'); if (row) row.remove();
      });
    });
    // Sponsors: add / toggle / delete.
    /* EDIT REUSES THE ADD FORM rather than introducing a second editor: one set of
       fields, one validation path, and the scope checker above applies to edits for
       free. `editingSponsor` is the only state. */
    const cancelS = $('db-spon-cancel');
    function leaveEditMode() {
      editingSponsor = null;
      const a = $('db-spon-add'); if (a) a.textContent = 'Add sponsor';
      if (cancelS) cancelS.hidden = true;
      ['db-spon-scope', 'db-spon-msg', 'db-spon-from', 'db-spon-to'].forEach(function (id) { const e = $(id); if (e) e.value = ''; });
      const w = $('db-spon-weight'); if (w) w.value = 1;
      const n = $('db-spon-scope-note'); if (n) n.textContent = '';
    }
    if (cancelS) cancelS.onclick = leaveEditMode;

    const addS = $('db-spon-add');
    if (addS) addS.onclick = function () {
      const scope = ($('db-spon-scope').value || '').trim().toLowerCase();
      const message = ($('db-spon-msg').value || '').trim();
      const ok = $('db-spon-ok');
      if (!scope || !message) { ok.textContent = 'Scope + message required'; ok.style.color = '#b3402a'; return; }
      const row = {
        scope: scope, message: message,
        weight: Math.max(1, parseInt($('db-spon-weight').value, 10) || 1),
        active_from: $('db-spon-from').value || null, active_to: $('db-spon-to').value || null
      };

      const finish = function (r) {
        addS.disabled = false;
        if (r.error) { ok.textContent = 'Error: ' + r.error.message; ok.style.color = '#b3402a'; return; }
        leaveEditMode();
        renderHost(body);
      };

      if (!editingSponsor) {
        row.enabled = true;
        addS.disabled = true;
        sb.from('briefing_sponsors').insert(row).then(finish);
        return;
      }

      /* THE ONE EDIT THAT COSTS SOMETHING. Airings are counted per MESSAGE — the bucket
         is a hash of the text — so scope, weight and dates can be changed freely, and
         only rewriting the words starts a new count. Say the real number and let the
         person decide; a vague "this may reset a counter" is not a decision anyone can
         make. Disable + add is offered because it keeps both records intact, which is
         usually what you want mid-campaign. */
      const textChanged = message !== (editingSponsor.message || '');
      const proceed = function () {
        addS.disabled = true;
        sb.from('briefing_sponsors').update(row).eq('id', editingSponsor.id).then(finish);
      };
      if (!textChanged) { proceed(); return; }
      tailTag(editingSponsor.message || '').then(function (tag) {
        const t = airingsByTag[tag];
        const plays = t ? +t.plays : 0;
        const warn = plays
          ? 'This message has aired ' + plays.toLocaleString() + ' time' + (plays === 1 ? '' : 's') + '.\n\n' +
            'Airings are counted per message, so changing the words starts a new count from zero. ' +
            'The ' + plays.toLocaleString() + ' stays in the airings list below, but this sponsor will read 0 from now on.\n\n' +
            'To keep the old record separate, cancel — then disable this sponsor and add a new one instead.\n\nEdit the message anyway?'
          : 'Change the message? It has not aired yet, so nothing is lost.';
        if (confirm(warn)) proceed();
      });
    };
    const sList = $('db-spon-list');
    if (sList) sList.addEventListener('click', function (e) {
      const del = e.target.closest('.ad-spon-del');
      const tog = e.target.closest('.ad-spon-tog');
      const play = e.target.closest('.ad-spon-play');
      const ed = e.target.closest('.ad-spon-edit');
      if (ed) {
        const s = dbSponsors.filter(function (x) { return String(x.id) === String(ed.dataset.id); })[0];
        if (!s) return;
        editingSponsor = s;
        const $$ = function (id) { return document.getElementById(id); };
        $$('db-spon-scope').value = s.scope || '';
        $$('db-spon-msg').value = s.message || '';
        $$('db-spon-weight').value = s.weight || 1;
        $$('db-spon-from').value = s.active_from || '';
        $$('db-spon-to').value = s.active_to || '';
        const a = $$('db-spon-add'); if (a) a.textContent = 'Save changes';
        const c = $$('db-spon-cancel'); if (c) c.hidden = false;
        $$('db-spon-scope').focus();
        $$('db-spon-scope').dispatchEvent(new Event('blur'));   // run the scope check on what's there
        $$('db-spon-msg').scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }
      if (del) {
        // Deleting removes the ROW. The synthesized audio stays in the bucket and the
        // airings history stays in the log — deliberately: the record of what actually
        // went to air should outlive the booking that caused it.
        if (!confirm('Delete this sponsor?\n\nIts airing history stays in the list below — only the booking is removed.')) return;
        sb.from('briefing_sponsors').delete().eq('id', del.dataset.id).then(function () { renderHost(body); });
      } else if (tog) {
        sb.from('briefing_sponsors').update({ enabled: tog.dataset.en === '0' }).eq('id', tog.dataset.id).then(function () { renderHost(body); });
      } else if (play) {
        previewSponsor(play);
      }
    });
  }

  /* Speak one sponsor message to the admin, exactly as a listener would hear it.
     ⚠️ WITH THE LEAD-IN. `31_briefing.ts` prefixes every sponsor with "A quick word from
     our sponsor." — previewing the bare message would hide the disclosure, which is the
     part most worth hearing before you put somebody's money on air. The second slot uses
     a different line, so the note says which one this is.
     Uses `test_voice`, which is admin-gated and cache-bypassing, with the BRAND voice
     (host 1 on the active provider) — the same voice that reads sponsors live. */
  const SPONSOR_LEADIN = 'A quick word from our sponsor.';
  let sponsorAudio = null;
  function previewSponsor(btn) {
    const row = (dbSponsors || []).find(function (s) { return String(s.id) === btn.dataset.id; });
    if (!row) return;
    // `aiCfg` is the module's copy of app_config.config.aiHost. (NOT the file-level
    // `cfg`, which is EVENTUALLY_ADMIN_CONFIG — the Supabase URL and key.)
    const prov = aiCfg.provider === 'elevenlabs' ? 'elevenlabs' : aiCfg.provider === 'easyvoice' ? 'easyvoice' : 'fish';
    const h1 = aiCfg.host1 || {};
    const vid = (h1.voiceIds && h1.voiceIds[prov]) || (prov === 'elevenlabs' ? h1.elVoiceId : (h1.fishVoiceId || h1.voiceId)) || '';
    const note = document.getElementById('spon-preview-msg');
    const say = function (t, bad) { if (note) { note.textContent = t; note.style.color = bad ? '#b3402a' : '#6f665a'; } };
    if (!vid) { say('No ' + prov + ' voice is set for host 1 — set one in Host voices above.', true); return; }

    btn.disabled = true;
    say('Generating with the ' + prov + ' brand voice…');
    invokeBriefing({
      test_voice: true, provider: prov, reference_id: vid,
      text: SPONSOR_LEADIN + ' ' + String(row.message || '').slice(0, 600)
    }).then(function (d) {
      btn.disabled = false;
      if (d.error || !d.url) { say('Failed: ' + (d.error || 'no audio'), true); return; }
      if (sponsorAudio) { try { sponsorAudio.pause(); } catch (e) {} }
      sponsorAudio = new Audio(d.url);
      sponsorAudio.play().catch(function () {});
      say('Playing — this is the first slot, which uses "' + SPONSOR_LEADIN + '" The second slot says "And one more from our sponsors."');
    }, function (e) { btn.disabled = false; say('Failed: ' + String(e), true); });
  }


  /* ---------------- Subscriptions & Free Trial ---------------- */
  // datetime-local <-> ISO helpers for the campaign window fields.
  function toLocalInput(iso) {
    if (!iso) return '';
    const d = new Date(iso); if (isNaN(d.getTime())) return '';
    const p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function fromLocalInput(v) { if (!v) return null; const d = new Date(v); return isNaN(d.getTime()) ? null : d.toISOString(); }

  function renderSubscriptions(body) {
    body.innerHTML = '<div class="ad-center">Loading subscriptions…</div>';
    Promise.all([
      sb.rpc('admin_subscriptions'),
      sb.from('app_config').select('config').eq('id', 1).maybeSingle()
    ]).then(function (res) {
      const m = (res[0] && res[0].data) || null;
      const merr = res[0] && res[0].error;
      const cfg = (res[1].data && res[1].data.config) || {};
      const t = cfg.trial || {};
      const price = (cfg.plus && cfg.plus.priceMonthly != null) ? cfg.plus.priceMonthly : 7;

      // --- metrics ---
      let html = '<div class="ad-sec"><h2>Subscription metrics</h2>';
      if (merr || !m || m.error) {
        html += '<p class="ad-hint">Unavailable' +
          (m && m.error ? ' (' + esc(m.error) + ')' : merr ? ' (' + esc(merr.message) + ')' : '') +
          ' — run <code>backend/33_subscriptions.sql</code>, then reload.</p>';
      } else {
        const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + esc(String(v == null ? '—' : v)) + '</b><span>' + esc(l) + '</span></div>'; };
        html += '<div class="ad-grid">' +
          kpi(m.plus_active, 'Active Plus') + kpi(m.trials_active, 'Active trials') +
          kpi(m.trials_started, 'Trials started') + kpi(m.converted, 'Converted') +
          kpi((m.conversion_rate || 0) + '%', 'Conversion rate') + kpi(m.canceling, 'Canceling') +
          kpi(m.trial_expired, 'Trials expired') + kpi(m.expired, 'Plus expired') +
          kpi('$' + (m.mrr_estimate || 0), '≈ MRR') +
          '</div>' +
          '<p class="ad-hint">Conversion = converted ÷ trials started. No-card trials don\'t convert until paid billing is wired, so this reads 0% for now. MRR ≈ active Plus × $' + esc(String(price)) + '/mo.</p>';
      }
      html += '</div>';

      // --- launch switches (both OFF until the owner launches Plus) ---
      // plus.comingSoon: the app's code default is TRUE ("coming soon" + waitlist), so an
      // absent key means not live. plus.showPlusOnly: the full two-host show for Plus +
      // trial only; it does nothing while Plus is still "coming soon" (app.js showLocked).
      const pl = cfg.plus || {};
      const plusLive = pl.comingSoon === false;
      html += '<div class="ad-sec"><h2>Plus launch switches</h2>' +
        '<p class="ad-hint">Both stay OFF until launch day. Before turning them on: the Lemon Squeezy checkout link is in <code>config.js</code>, the payment webhook is deployed, and the AI Host model is the paid Fish voice (<code>s2.1-pro</code>).</p>' +
        '<label class="ad-toggle"><input type="checkbox" id="pl-live"' + (plusLive ? ' checked' : '') + '> Plus is live <span class="ad-muted">— shows the free-trial and upgrade buttons instead of "Coming soon" + waitlist</span></label>' +
        '<label class="ad-toggle"><input type="checkbox" id="pl-only"' + (pl.showPlusOnly === true ? ' checked' : '') + '> AI show for Plus only <span class="ad-muted">— free listeners hear a short greeting, then music, and are offered the trial. Search and the globe stay free. Has no effect until "Plus is live" is on.</span></label>' +
        '<div><button class="ad-save" id="pl-save">Save launch switches</button><span class="ad-saved" id="pl-saved"></span></div></div>';

      // --- trial policy editor ---
      html += '<div class="ad-sec"><h2>Free trial settings</h2>' +
        '<p class="ad-hint">Tune the Eventually Plus free trial with no code change — duration, availability, promotional window and messaging. Applies to new trials on next app load.</p>' +
        '<label class="ad-toggle"><input type="checkbox" id="tr-enabled"' + (t.enabled !== false ? ' checked' : '') + '> Free trials enabled</label>' +
        '<div class="ad-row">' +
          '<div class="ad-field"><label>Trial length (days)</label><input id="tr-days" type="number" min="0" step="1" value="' + (t.days != null ? t.days : 3) + '"></div>' +
          '<div class="ad-field"><label>Reminder lead (hours before end)</label><input id="tr-remind" type="number" min="0" step="1" value="' + (t.remindHoursBefore != null ? t.remindHoursBefore : 24) + '"></div>' +
          '<div class="ad-field"><label>Plus price ($/mo · for MRR)</label><input id="tr-price" type="number" min="0" step="0.01" value="' + esc(String(price)) + '"></div>' +
        '</div>' +
        '<label class="ad-toggle"><input type="checkbox" id="tr-full"' + (t.fullAccess !== false ? ' checked' : '') + '> Grant full Plus access during trial</label>' +
        '<label class="ad-toggle"><input type="checkbox" id="tr-pay"' + (t.requirePayment ? ' checked' : '') + '> Require payment details before trial <span class="ad-muted">— needs a live payment provider; leave OFF for the no-card trial</span></label>' +
        '<div class="ad-row">' +
          '<div class="ad-field"><label>Campaign start <span class="ad-muted">(optional)</span></label><input id="tr-start" type="datetime-local" value="' + esc(toLocalInput(t.startAt)) + '"></div>' +
          '<div class="ad-field"><label>Campaign end <span class="ad-muted">(optional)</span></label><input id="tr-end" type="datetime-local" value="' + esc(toLocalInput(t.endAt)) + '"></div>' +
        '</div>' +
        '<div class="ad-field"><label>Trial message shown to users</label><textarea id="tr-txt">' + esc(t.message || '') + '</textarea></div>' +
        '<div><button class="ad-save" id="tr-save">Save trial settings</button><span class="ad-saved" id="tr-saved"></span></div></div>';

      body.innerHTML = html;

      const plBtn = document.getElementById('pl-save');
      if (plBtn) plBtn.onclick = function () {
        const live = document.getElementById('pl-live').checked;
        const only = document.getElementById('pl-only').checked;
        if (live && !confirm('Turn Plus on? Everyone will see the free-trial and upgrade buttons on their next app load.')) return;
        plBtn.disabled = true;
        patchPlus({ comingSoon: !live, showPlusOnly: only }).then(function (r) {
          plBtn.disabled = false;
          const el = document.getElementById('pl-saved');
          if (r.error) { el.textContent = 'Error: ' + r.error.message; el.style.color = '#b3402a'; }
          else { el.textContent = 'Saved ✓ — applies on next app load'; el.style.color = '#3a7d44'; }
        });
      };

      const saveBtn = document.getElementById('tr-save');
      if (saveBtn) saveBtn.onclick = function () {
        const trial = {
          enabled:           document.getElementById('tr-enabled').checked,
          days:              Math.max(0, parseInt(document.getElementById('tr-days').value, 10) || 0),
          remindHoursBefore: Math.max(0, parseInt(document.getElementById('tr-remind').value, 10) || 0),
          fullAccess:        document.getElementById('tr-full').checked,
          requirePayment:    document.getElementById('tr-pay').checked,
          startAt:           fromLocalInput(document.getElementById('tr-start').value),
          endAt:             fromLocalInput(document.getElementById('tr-end').value),
          message:           document.getElementById('tr-txt').value
        };
        // patchPlus MERGES into the stored plus{} (read fresh) — it also holds the launch
        // switches, which a bare { priceMonthly } would wipe.
        saveBtn.disabled = true;
        patchPlus({ priceMonthly: parseFloat(document.getElementById('tr-price').value) || 0 }, { trial: trial }).then(function (r) {
          saveBtn.disabled = false;
          const el = document.getElementById('tr-saved');
          if (r.error) { el.textContent = 'Error: ' + r.error.message; el.style.color = '#b3402a'; }
          else { el.textContent = 'Saved ✓'; el.style.color = '#3a7d44'; }
        });
      };
    });
  }

  /* ---------------- Affiliate Providers + outbound-click analytics ---------------- */
  function renderAffiliate(body) {
    body.innerHTML = '<div class="ad-center">Loading affiliate providers…</div>';
    Promise.all([
      sb.rpc('admin_ticket_clicks', { p_days: 30 }),
      sb.from('app_config').select('config').eq('id', 1).maybeSingle()
    ]).then(function (res) {
      const m = (res[0] && res[0].data) || null;
      const merr = res[0] && res[0].error;
      const cfg = (res[1].data && res[1].data.config) || {};
      const providers = cfg.affiliateProviders || {};

      // --- outbound click analytics ---
      let html = '<div class="ad-sec"><h2>Outbound ticket clicks · last 30 days</h2>';
      if (merr || !m || m.error) {
        html += '<p class="ad-hint">Unavailable' + (m && m.error ? ' (' + esc(m.error) + ')' : '') +
          ' — run <code>backend/35_affiliate_redirect.sql</code> + deploy the <code>go</code> function, then reload.</p>';
      } else {
        const kpi = function (v, l) { return '<div class="ad-kpi"><b>' + esc(String(v == null ? '—' : v)) + '</b><span>' + esc(l) + '</span></div>'; };
        const pct = m.total ? Math.round((m.affiliate / m.total) * 100) : 0;
        html += '<div class="ad-grid">' +
          kpi(m.total, 'Total clicks') + kpi(m.affiliate, 'Via affiliate') +
          kpi(pct + '%', 'Affiliate share') + kpi(m.signed_in, 'Signed-in clicks') +
          '</div>';
        if ((m.by_provider || []).length) {
          html += '<h3 class="ad-sub">By provider</h3><table class="ad-table"><tr><th>Provider</th><th>Clicks</th><th>Affiliate</th></tr>' +
            m.by_provider.map(function (p) { return '<tr><td>' + esc(p.provider || '—') + '</td><td>' + p.clicks + '</td><td>' + p.affiliate + '</td></tr>'; }).join('') + '</table>';
        }
        if ((m.by_country || []).length) {
          html += '<h3 class="ad-sub">By country</h3><table class="ad-table"><tr><th>Country</th><th>Clicks</th></tr>' +
            m.by_country.map(function (c) { return '<tr><td>' + esc(c.country) + '</td><td>' + c.clicks + '</td></tr>'; }).join('') + '</table>';
        }
      }
      html += '</div>';

      // --- provider manager ---
      html += '<div class="ad-sec"><h2>Affiliate providers</h2>' +
        '<p class="ad-hint">The <code>go</code> redirect applies these at click time — add/change/remove affiliate programs with no re-ingest and no code change. ' +
        'Pattern placeholders: <code>{url}</code> = URL-encoded ticket link, <code>{raw}</code> = raw link. Leave the pattern blank (or disable) to send users straight to the provider.</p>' +
        '<div id="aff-list"></div>' +
        '<button class="ad-save" id="aff-add" type="button" style="margin-top:8px">+ Add provider</button>' +
        '<div style="margin-top:12px"><button class="ad-save" id="aff-save">Save providers</button><span class="ad-saved" id="aff-msg"></span></div></div>';

      body.innerHTML = html;

      const list = document.getElementById('aff-list');
      // Mirrors the `go` function EXACTLY (supabase/functions/go): no {url}/{raw} placeholder
      // → the pattern can't be applied and the user goes straight to the ticket link.
      function applyPattern(pattern, url) {
        if (!pattern || (pattern.indexOf('{url}') === -1 && pattern.indexOf('{raw}') === -1)) return null;
        return pattern.replace(/\{url\}/g, encodeURIComponent(url)).replace(/\{raw\}/g, url);
      }
      // Same normalising the `go` function does, so what you Test here is what a
      // real click gets: a pasted URL collapses to its host, "www." and a leading
      // dot are dropped, and an entry covers its own subdomains.
      function hostsToText(h) { return (Array.isArray(h) ? h : String(h || '').split(/[\s,;]+/)).filter(Boolean).join(', '); }
      function parseHosts(raw) {
        return (Array.isArray(raw) ? raw.map(String) : String(raw || '').split(/[\s,;]+/))
          .map(function (h) { return h.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split('/')[0].replace(/^\.+/, '').replace(/^www\./, ''); })
          .filter(Boolean);
      }
      function hostAllowed(url, hosts) {
        if (!hosts.length) return false;
        let host;
        try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch (e) { return false; }
        return hosts.some(function (h) { return host === h || host.endsWith('.' + h); });
      }
      function row(key, p) {
        p = p || {};
        const d = document.createElement('div');
        d.className = 'ad-sec aff-row'; d.style.padding = '14px';
        d.innerHTML =
          '<div class="ad-row">' +
            '<div class="ad-field"><label>Provider key</label><input class="aff-key" value="' + esc(key) + '" placeholder="e.g. ticketmaster"></div>' +
            '<div class="ad-field"><label>Display name</label><input class="aff-name" value="' + esc(p.name || '') + '" placeholder="Ticketmaster"></div>' +
            '<div class="ad-field"><label>Status</label><input class="aff-status" value="' + esc(p.status || '') + '" placeholder="e.g. Live / Pending"></div>' +
          '</div>' +
          '<div class="ad-field"><label>Affiliate URL pattern</label><input class="aff-pattern" value="' + esc(p.urlPattern || '') + '" placeholder="https://track.net/deep?url={url}&aid=123"></div>' +
          // The domains the programme is actually approved for. "Provider" is where
          // the EVENT came from, not where the TICKET is sold: only 21.9% of our
          // Ticketmaster-sourced events link to ticketmaster.com.
          '<div class="ad-field"><label>Covered domains ' +
            '<span class="ad-muted">— comma separated. The pattern is applied ONLY to these. ' +
            'Subdomains are included. Leave empty and the pattern applies to nothing.</span></label>' +
            '<input class="aff-hosts" value="' + esc(hostsToText(p.hosts)) + '" placeholder="ticketmaster.com, ticketmaster.ca"></div>' +
          '<div class="ad-field"><label>Notes</label><input class="aff-notes" value="' + esc(p.notes || '') + '" placeholder="Network, account id, terms…"></div>' +
          '<div class="ad-field"><label>Test the pattern <span class="ad-muted">— paste a sample ticket link, then Test</span></label>' +
            '<div class="ad-row" style="align-items:flex-end;gap:8px">' +
              '<input class="aff-sample" style="flex:1;min-width:200px" value="https://www.ticketmaster.com/event/1A00612345" placeholder="https://…/event/123">' +
              '<button class="ad-save aff-test" type="button">Test →</button>' +
            '</div>' +
            '<div class="aff-test-out"></div>' +
          '</div>' +
          '<div class="aff-warn"></div>' +
          '<label class="ad-toggle"><input type="checkbox" class="aff-enabled"' + (p.enabled ? ' checked' : '') + '> Enabled</label> ' +
          '<button class="an-act an-danger aff-del" type="button">Remove</button>';
        d.querySelector('.aff-del').onclick = function () { d.remove(); };
        // "Enabled" on its own earns nothing, and nothing used to say so — the owner
        // ticked it, saw clicks reach the right page, and had no way to tell they
        // were unwrapped. Spell out what is still missing, live.
        const warn = d.querySelector('.aff-warn');
        function syncWarn() {
          const on = d.querySelector('.aff-enabled').checked;
          const pat = d.querySelector('.aff-pattern').value.trim();
          const hs = parseHosts(d.querySelector('.aff-hosts').value);
          const missing = [];
          if (!pat) missing.push('no URL pattern');
          else if (pat.indexOf('{url}') === -1 && pat.indexOf('{raw}') === -1) missing.push('the pattern has no {url} placeholder');
          if (!hs.length) missing.push('no covered domains');
          warn.innerHTML = (on && missing.length)
            ? '<div class="aff-test-out is-warn">⚠ Enabled, but every click still goes out <b>unwrapped</b> — ' +
              missing.join(' and ') + '. Nothing is being tracked or earned.</div>'
            : '';
        }
        ['.aff-enabled', '.aff-pattern', '.aff-hosts'].forEach(function (s) {
          d.querySelector(s).addEventListener('input', syncWarn);
          d.querySelector(s).addEventListener('change', syncWarn);
        });
        syncWarn();
        d.querySelector('.aff-test').onclick = function () {
          const pattern = d.querySelector('.aff-pattern').value.trim();
          const sample = d.querySelector('.aff-sample').value.trim();
          const enabled = d.querySelector('.aff-enabled').checked;
          const hosts = parseHosts(d.querySelector('.aff-hosts').value);
          const out = d.querySelector('.aff-test-out');
          if (!sample) { out.className = 'aff-test-out is-warn'; out.textContent = 'Enter a sample ticket link first.'; return; }
          // Check coverage BEFORE the pattern: a link to a domain the programme
          // doesn't cover never reaches the pattern on a live click either.
          if (!hostAllowed(sample, hosts)) {
            out.className = 'aff-test-out is-plain';
            out.innerHTML = 'Not a covered domain — the user goes straight to:<br><b>' + esc(sample) + '</b>' +
              (hosts.length
                ? '<br><span class="ad-muted">Covered: ' + esc(hosts.join(', ')) + '</span>'
                : '<br><span class="is-warn">⚠ No covered domains listed, so this pattern applies to nothing.</span>');
            return;
          }
          const applied = applyPattern(pattern, sample);
          if (applied === null) {
            out.className = 'aff-test-out is-plain';
            out.innerHTML = 'No affiliate pattern applied — the user goes straight to:<br><b>' + esc(sample) + '</b>';
          } else {
            out.className = 'aff-test-out is-ok';
            out.innerHTML = 'Redirects to:<br><b>' + esc(applied) + '</b>' +
              (enabled ? '' : '<br><span class="is-warn">⚠ This provider is disabled — live clicks currently skip the pattern.</span>');
          }
        };
        list.appendChild(d);
      }
      Object.keys(providers).forEach(function (k) { row(k, providers[k]); });
      if (!Object.keys(providers).length) row('', {});
      document.getElementById('aff-add').onclick = function () { row('', {}); };

      document.getElementById('aff-save').onclick = function () {
        const out = {};
        list.querySelectorAll('.aff-row').forEach(function (d) {
          const key = d.querySelector('.aff-key').value.trim().toLowerCase();
          if (!key) return;
          // Merge onto what was loaded rather than replacing it. A save used to write
          // ONLY the fields this page knows about, so an older cached copy of the admin
          // silently DELETED any newer field — which is exactly how `hosts` (seeded by
          // 87_affiliate_hosts.sql) vanished the first time the owner ticked Enabled.
          out[key] = Object.assign({}, providers[key] || {}, {
            name:       d.querySelector('.aff-name').value.trim() || key,
            enabled:    d.querySelector('.aff-enabled').checked,
            urlPattern: d.querySelector('.aff-pattern').value.trim(),
            hosts:      parseHosts(d.querySelector('.aff-hosts').value),
            notes:      d.querySelector('.aff-notes').value.trim(),
            status:     d.querySelector('.aff-status').value.trim()
          });
        });
        const btn = document.getElementById('aff-save'); btn.disabled = true;
        patchConfig({ affiliateProviders: out }).then(function (r) {
          btn.disabled = false;
          const el = document.getElementById('aff-msg');
          if (r.error) { el.textContent = 'Error: ' + r.error.message; el.style.color = '#b3402a'; }
          else { el.textContent = 'Saved ✓'; el.style.color = '#3a7d44'; }
        });
      };
    });
  }

  /* ---------------- Globe & Display config ---------------- */
  /* Live updates — the per-event switch. Named to match the app: the feature is
     one-way, so calling it "chat" would promise replying that does not exist.
     Deliberately just the toggle: no messages, no realtime, nothing in the app
     reads chat_enabled yet. It exists so one real event can be switched on and
     seeded before the rest of the feature is built. */
  const CHAT_STATE = {
    live:      ['🟢', 'open now'],
    scheduled: ['🕓', 'opens later'],
    ended:     ['⚪', 'closed'],
    off:       ['—', 'off']
  };
  function chatWhen(row) {
    if (row.state === 'live') {
      // An estimated close must never be shown as a precise time — 75% of events
      // carry no end_time, so the figure would be invented.
      return row.estimated_end ? 'closes after the event'
        : 'closes ' + new Date(row.closes_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    if (row.state === 'scheduled') return 'opens ' + new Date(row.opens_at).toLocaleString();
    return new Date(row.start_time).toLocaleDateString();
  }

  function renderChatEvents() {
    const box = document.getElementById('lc-on');
    if (!box) return;
    sb.rpc('admin_chat_events').then(function (r) {
      if (r.error) { box.innerHTML = '<p class="ad-hint">Unavailable — run <code>backend/54_live_chat_toggle.sql</code>.</p>'; return; }
      const rows = r.data || [];
      if (!rows.length) { box.innerHTML = '<p class="ad-hint">No events have chat switched on.</p>'; return; }
      box.innerHTML = '<div class="ad-list">' + rows.map(function (e) {
        const s = CHAT_STATE[e.state] || CHAT_STATE.off;
        return '<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + s[0] + ' ' + esc(e.title || '(untitled)') + '</strong>' +
          '<span class="ad-hint" style="display:block">' + esc(e.city || '—') +
            (e.is_native ? ' · published on Eventually' : '') + ' · ' + esc(s[1]) + ' · ' + esc(chatWhen(e)) + '</span>' +
        '</div><div class="ad-row-actions">' +
          '<button class="ad-btn ghost" data-chat-off="' + esc(e.event_id) + '">Switch off</button>' +
        '</div></div>';
      }).join('') + '</div>';
      box.querySelectorAll('[data-chat-off]').forEach(function (b) {
        b.onclick = function () { setChat(b.dataset.chatOff, false, b); };
      });
    }, function () { box.innerHTML = '<p class="ad-hint">Failed to load.</p>'; });
  }

  function setChat(id, on, btn) {
    if (btn) btn.disabled = true;
    sb.rpc('admin_set_chat', { p_event_id: id, p_on: on }).then(function () {
      renderChatEvents();
      if (document.getElementById('lc-q').value.trim()) findChatEvent();
    }, function () { if (btn) btn.disabled = false; });
  }

  function findChatEvent() {
    const box = document.getElementById('lc-results');
    const q = document.getElementById('lc-q').value.trim();
    if (q.length < 2) { box.innerHTML = '<p class="ad-hint">Type at least two characters.</p>'; return; }
    box.innerHTML = '<div class="ad-center">Searching…</div>';
    sb.rpc('admin_find_event', { p_q: q, p_limit: 15 }).then(function (r) {
      if (r.error) { box.innerHTML = '<p class="ad-hint">Search failed.</p>'; return; }
      const rows = r.data || [];
      if (!rows.length) { box.innerHTML = '<p class="ad-hint">No upcoming events match “' + esc(q) + '”.</p>'; return; }
      box.innerHTML = '<div class="ad-list">' + rows.map(function (e) {
        return '<div class="ad-list-row"><div style="flex:1">' +
          '<strong>' + esc(e.title || '(untitled)') + '</strong>' +
          '<span class="ad-hint" style="display:block">' + esc(e.city || '—') + ' · ' +
            esc(new Date(e.start_time).toLocaleString()) +
            (e.is_native ? ' · published on Eventually' : '') + '</span>' +
        '</div><div class="ad-row-actions">' +
          (e.chat_enabled
            ? '<button class="ad-btn ghost" data-chat-off="' + esc(e.event_id) + '">Switch off</button>'
            : '<button class="ad-btn" data-chat-on="' + esc(e.event_id) + '">Switch on</button>') +
        '</div></div>';
      }).join('') + '</div>';
      box.querySelectorAll('[data-chat-on]').forEach(function (b) {
        b.onclick = function () { setChat(b.dataset.chatOn, true, b); };
      });
      box.querySelectorAll('[data-chat-off]').forEach(function (b) {
        b.onclick = function () { setChat(b.dataset.chatOff, false, b); };
      });
    }, function () { box.innerHTML = '<p class="ad-hint">Search failed.</p>'; });
  }

  function renderGlobe(body) {
    body.innerHTML = '<div class="ad-center">Loading config…</div>';
    sb.from('app_config').select('config').eq('id', 1).maybeSingle().then(function (r) {
      const c = (r.data && r.data.config) || {};
      const sp = c.spikes || { priority: 18, fair: 15, sponsored: 12 };
      const pins = c.pinnedLocations || [];
      const hidC = (c.hiddenCities || []).join('\n');
      const hidE = (c.hiddenEvents || []).join('\n');
      body.innerHTML =
        '<div class="ad-sec"><h2>Globe &amp; display</h2>' +
        '<p class="ad-hint">Controls the live globe and platform toggles. Applies on next app load.</p>' +
        '<div class="ad-row">' +
        field('cf-pri', 'Priority spikes', sp.priority) + field('cf-fair', 'Continent-fair spikes', sp.fair) + field('cf-spon', 'Sponsored spikes', sp.sponsored) +
        '</div>' +
        '<div class="ad-row"><div class="ad-field"><label>Globe time window (days)</label><input id="cf-win" type="number" min="1" max="365" value="' + (c.windowDays || 60) + '"><div class="ad-hint" style="margin:2px 0 0">How far ahead an event can be and still appear on the globe. Higher = more markers/spikes (up to your event data).</div></div>' +
        '<div class="ad-field"><label>Max events loaded (globe cap)</label><input id="cf-max" type="number" min="500" max="10000" step="100" value="' + (c.globeMaxEvents || 3000) + '"><div class="ad-hint" style="margin:2px 0 0">Events fetched per visit, spread fairly across the world. Events published on Eventually are ALWAYS included and never count against this. Raising it increases Supabase egress on every visit (~275&nbsp;KB per 1,000 events).</div></div></div>' +
        '<label class="ad-toggle"><input type="checkbox" id="cf-ads"' + (c.adsEnabled === false ? '' : ' checked') + '> Show ads (non-Plus)</label>' +
        '<label class="ad-toggle"><input type="checkbox" id="cf-host"' + (c.hostEnabled === false ? '' : ' checked') + '> AI Host enabled</label></div>' +

        '<div class="ad-sec"><h2>Pinned locations</h2>' +
        '<p class="ad-hint">These cities always show a spike on the globe, with the chosen style. Use the city name as it appears in events.</p>' +
        '<div id="pin-list"></div>' +
        '<button class="ad-save" id="pin-add" type="button" style="margin-top:6px">+ Add city</button></div>' +

        '<div class="ad-sec"><h2>Hide from the globe &amp; search</h2>' +
        '<div class="ad-field"><label>Hidden cities (one per line)</label><textarea id="cf-hidc">' + esc(hidC) + '</textarea></div>' +
        '<div class="ad-field"><label>Hidden event IDs (one per line, e.g. tm_… or nat_…)</label><textarea id="cf-hide">' + esc(hidE) + '</textarea></div></div>' +

        '<div class="ad-sec"><h2>Event feeds (iCal / RSS)</h2>' +
        '<p class="ad-hint">Grow your OWN inventory for free. Paste a public <b>.ics</b> (iCal) or <b>RSS</b> feed URL from a venue, university, tourism board, library or community calendar. Set the feed’s default <b>city + coordinates</b> (used when an event has no built-in location) and a category. Events flow onto the globe like any other source. Click <b>Save all</b>, then <b>Sync feeds now</b>. iCal feeds work best.</p>' +
        '<div id="feed-list"></div>' +
        '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="ad-save" id="feed-add" type="button">+ Add feed</button>' +
          '<button class="ad-save" id="feed-sync" type="button">⟳ Sync feeds now</button>' +
          '<span class="ad-saved" id="feed-msg"></span>' +
        '</div></div>' +

        '<div class="ad-sec"><h2>Live updates <span class="ad-hint">· experiment</span></h2>' +
        '<p class="ad-hint">Lets the organiser post live updates on an event page while it is running — doors, parking, running late. Events published through Eventually get it automatically; anything else needs turning on here. It opens an hour before the start and closes an hour after the end, and the updates are deleted with it.</p>' +
        '<div class="ad-row"><div class="ad-field" style="flex:1"><label>Find an event</label>' +
          '<input id="lc-q" placeholder="Title or city — e.g. Regina"></div>' +
          // flex:none, or .ad-row .ad-field{flex:1} gives the button half the row.
          '<div class="ad-field" style="flex:none"><label>&nbsp;</label><button class="ad-btn" id="lc-find" type="button">Search</button></div></div>' +
        '<div id="lc-results"></div>' +
        '<div style="margin-top:18px"><div class="ad-field"><label>Switched on</label></div>' +
        '<div id="lc-on"><div class="ad-center">Loading…</div></div></div></div>' +

        '<div><button class="ad-save" id="cf-save">Save all</button><span class="ad-saved" id="cf-msg"></span></div>';

      // pinned rows
      const list = document.getElementById('pin-list');
      function pinRow(p) {
        const row = document.createElement('div'); row.className = 'ad-row pin-row';
        row.innerHTML = '<div class="ad-field"><input class="pin-city" placeholder="City (e.g. Toronto)" value="' + esc(p.city || '') + '"></div>' +
          '<div class="ad-field"><select class="pin-type">' +
          ['priority', 'sponsored', 'editor'].map(function (t) { return '<option value="' + t + '"' + (p.type === t ? ' selected' : '') + '>' + (t === 'editor' ? "Editor's Choice" : t.charAt(0).toUpperCase() + t.slice(1)) + '</option>'; }).join('') +
          '</select></div><button class="ad-chip pin-del" type="button" style="align-self:center">remove</button>';
        row.querySelector('.pin-del').onclick = function () { row.remove(); };
        list.appendChild(row);
      }
      (pins.length ? pins : []).forEach(pinRow);
      document.getElementById('pin-add').onclick = function () { pinRow({ city: '', type: 'priority' }); };

      // ---- Event feeds (iCal / RSS) ----
      // Alphabetical, same as every other category list in the product.
      const FEED_CATS = ['Arts', 'Business', 'Comedy', 'Community', 'Expos & Fairs', 'Family', 'Film & Media', 'Food & Drink', 'Music', 'Nightlife', 'Sports', 'Tech'];
      const feedList = document.getElementById('feed-list');
      function feedRow(f) {
        f = f || {};
        const row = document.createElement('div');
        row.className = 'feed-row'; row.style.cssText = 'border:1px solid var(--line);border-radius:8px;padding:8px;margin-top:8px';
        row.innerHTML =
          '<div class="ad-field"><input class="fd-url" placeholder="Feed URL (.ics or RSS)" value="' + esc(f.url || '') + '"></div>' +
          '<div class="ad-row">' +
            '<div class="ad-field"><input class="fd-name" placeholder="Source name (e.g. Regina Library)" value="' + esc(f.name || '') + '"></div>' +
            '<div class="ad-field"><input class="fd-city" placeholder="City" value="' + esc(f.city || '') + '"></div>' +
          '</div>' +
          '<div class="ad-row">' +
            '<div class="ad-field"><input class="fd-lat" type="number" step="0.0001" placeholder="Default latitude" value="' + (f.lat != null ? f.lat : '') + '"></div>' +
            '<div class="ad-field"><input class="fd-lon" type="number" step="0.0001" placeholder="Default longitude" value="' + (f.lon != null ? f.lon : '') + '"></div>' +
            '<div class="ad-field"><select class="fd-cat">' + FEED_CATS.map(function (c2) { return '<option value="' + c2 + '"' + (f.category === c2 ? ' selected' : '') + '>' + c2 + '</option>'; }).join('') + '</select></div>' +
          '</div>' +
          '<button class="ad-chip fd-del" type="button">remove</button>';
        row.querySelector('.fd-del').onclick = function () { row.remove(); };
        feedList.appendChild(row);
      }
      ((c.eventFeeds && c.eventFeeds.length) ? c.eventFeeds : []).forEach(feedRow);
      document.getElementById('feed-add').onclick = function () { feedRow({}); };
      function collectFeeds() {
        const feeds = [];
        feedList.querySelectorAll('.feed-row').forEach(function (row) {
          const url = row.querySelector('.fd-url').value.trim(); if (!url) return;
          const lat = parseFloat(row.querySelector('.fd-lat').value), lon = parseFloat(row.querySelector('.fd-lon').value);
          feeds.push({ url: url, name: row.querySelector('.fd-name').value.trim(), city: row.querySelector('.fd-city').value.trim(),
            lat: Number.isFinite(lat) ? lat : null, lon: Number.isFinite(lon) ? lon : null, category: row.querySelector('.fd-cat').value });
        });
        return feeds;
      }
      document.getElementById('feed-sync').onclick = function () {
        const feeds = collectFeeds();
        const btn = this, msg = document.getElementById('feed-msg');
        btn.disabled = true; msg.textContent = 'Saving + syncing feeds… (up to a minute)'; msg.style.color = '';
        // Persist feeds (read-modify-write so we never clobber other config), then run the ingest.
        sb.from('app_config').select('config').eq('id', 1).maybeSingle().then(function (rr) {
          const conf = Object.assign({}, (rr.data && rr.data.config) || {}, { eventFeeds: feeds });
          return sb.from('app_config').update({ config: conf, updated_at: new Date().toISOString() }).eq('id', 1);
        }).then(function () {
          return sb.functions.invoke('ingest-feeds', { body: {} });
        }).then(function (r) {
          btn.disabled = false;
          const d = (r && r.data) || {};
          if ((r && r.error) || d.error) { msg.textContent = 'Failed: ' + ((r.error && r.error.message) || d.error); msg.style.color = '#b3402a'; return; }
          msg.textContent = 'Done · ' + (d.status || 'ok') + ' · feeds ' + (d.feedsOk || 0) + '✓/' + (d.feedsFailed || 0) + '✗ · fetched ' + (d.fetched || 0) + ' · upserted ' + (d.upEvents || 0); msg.style.color = '#3a7d44';
        }).catch(function (e) { btn.disabled = false; msg.textContent = 'Failed: ' + String(e); msg.style.color = '#b3402a'; });
      };

      renderChatEvents();
      document.getElementById('lc-find').onclick = findChatEvent;
      document.getElementById('lc-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') findChatEvent(); });

      document.getElementById('cf-save').onclick = function () {
        const pinned = [];
        list.querySelectorAll('.pin-row').forEach(function (row) {
          const city = row.querySelector('.pin-city').value.trim();
          if (city) pinned.push({ city: city, type: row.querySelector('.pin-type').value });
        });
        const lines = function (id) { return document.getElementById(id).value.split(/[\n,]+/).map(function (s) { return s.trim(); }).filter(Boolean); };
        const merged = Object.assign({}, c, {
          spikes: { priority: +val('cf-pri'), fair: +val('cf-fair'), sponsored: +val('cf-spon') },
          windowDays: Math.min(365, Math.max(1, +val('cf-win') || 60)),
          globeMaxEvents: Math.min(10000, Math.max(500, +val('cf-max') || 3000)),
          adsEnabled: document.getElementById('cf-ads').checked,
          hostEnabled: document.getElementById('cf-host').checked,
          pinnedLocations: pinned, hiddenCities: lines('cf-hidc'), hiddenEvents: lines('cf-hide'),
          eventFeeds: collectFeeds()
        });
        const btn = document.getElementById('cf-save'); btn.disabled = true;
        sb.from('app_config').update({ config: merged, updated_at: new Date().toISOString() }).eq('id', 1).then(function (r) {
          btn.disabled = false;
          const m = document.getElementById('cf-msg');
          if (r.error) { m.textContent = 'Error: ' + r.error.message; m.style.color = '#b3402a'; }
          else { m.textContent = 'Saved ✓'; m.style.color = '#3a7d44'; }
        });
      };
    });
    function field(id, label, v) { return '<div class="ad-field"><label>' + label + '</label><input id="' + id + '" type="number" min="0" value="' + (v == null ? 0 : v) + '"></div>'; }
    function val(id) { return document.getElementById(id).value; }
  }
})();
