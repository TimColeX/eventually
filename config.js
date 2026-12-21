/* Eventually — backend configuration, shared by every page on the site.
 *
 * This used to be inline in index.html. It moved out when publish.html arrived: two pages
 * that each carry their own copy of the Supabase URL is two copies to keep in step, and
 * the one that drifts is the one nobody is looking at.
 *
 * SAFE TO COMMIT. The anon key is a PUBLIC key — it identifies the project, it does not
 * grant anything; every table is behind row-level security. The keys that ARE secret
 * (Ticketmaster, Anthropic, ElevenLabs, Fish, the cron token) live only in
 * Supabase Secrets and are never sent to a browser.
 *
 * NOTE: the build stamp (window.EVENTUALLY_BUILD) stays inline in index.html, because
 * that is the file `node tools/bump-version.js` rewrites.
 */
window.EVENTUALLY_CONFIG = {
  supabaseUrl: 'https://gpsetmqivzchlvyrcgld.supabase.co',
  supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imdwc2V0bXFpdnpjaGx2eXJjZ2xkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI1MDM2NzcsImV4cCI6MjA5ODA3OTY3N30.a0BB-FQDh5NKFvgxeSgJ3YmeN_HYOWGLOJza29wW8KI',
  // Billing: Stripe Payment Links + Managed Payments (src/billing.js). These are PUBLIC
  // customer links, safe to commit; every secret key lives in Supabase Secrets.
  // LIVE links stay EMPTY until launch day. Filling plusCheckoutUrl turns paid
  // checkout on for everyone (the "Plus is live" Admin switch still gates the buttons).
  // The live link itself is recorded in the PRIVATE backend notes, not here.
  billing: {
    plusCheckoutUrl: '',      // LIVE "Eventually Plus" Payment Link (C$7.99/month)
    portalUrl: '',            // LIVE customer-portal login link (billing.stripe.com/p/login/…)
    // SANDBOX links: used ONLY on a device opened with ?billingtest=1 (see billing.js).
    testPlusCheckoutUrl: 'https://buy.stripe.com/test_fZucMY185cuz3HG4cz7Zu01',
    testPortalUrl: 'https://billing.stripe.com/p/login/test_4gM5kwdURfGLemk5gD7Zu00',
    featureCheckoutUrl: '',   // one-off "Feature this event" checkout (not on Stripe yet)
    freeFeaturesPerMonth: 3   // hybrid: free features/month for Plus members
  },
  // EVENT LINK PREVIEWS (owner, 2026-12-21). The address of the share page (a Cloudflare
  // Worker, backend/cloudflare/share-worker.js) that shows the event's own picture, name
  // and date in WhatsApp/iMessage/etc. and sends people straight on to the event here.
  // EMPTY = shared links go directly to the app (general Eventually preview). Fill only
  // once the Worker answers, e.g. 'https://e.eventually-app.com'.
  shareBase: 'https://e.eventually-app.com',   // live 2026-12-21 (Worker eventually-share + route e.eventually-app.com/*)
  // AI Host premium voice (Plus-only). Set host.elevenlabs false to keep everyone on the
  // on-device browser voice. The provider itself is chosen in the admin portal.
  host: { elevenlabs: true }
};
