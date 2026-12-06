/* Eventually — billing seam (Stripe Payment Links + Stripe Managed Payments).
 *
 * Stripe Managed Payments makes Stripe (via Link) the merchant of record: it collects
 * and remits sales tax / VAT / GST, so Eventually doesn't. Lemon Squeezy, the provider
 * this seam was first written for, closed to new accounts on 16 Nov 2026.
 *
 * Dormant + safe: with no checkout link configured, `enabled` is false and the app
 * keeps its free / trial behaviour. Paid state (is_plus) is set ONLY by the server
 * webhook (backend/192_stripe_webhook.ts), never trusted from the client.
 *
 * No secret ever lives here. A Payment Link and a customer-portal login link are
 * PUBLIC customer links, made to be shared; the secret keys live only in Supabase
 * Secrets.
 *
 * TEST MODE, ONE DEVICE: open the app with ?billingtest=1 (and ?billingtest=0 to undo).
 * That device then uses the Stripe SANDBOX links, so a full purchase can be tried with
 * Stripe's test card while everyone else sees nothing. The webhook only honours a
 * sandbox purchase for an ADMIN account, because the test card is public knowledge.
 */
(function (global) {
  'use strict';

  const cfg = (global.EVENTUALLY_CONFIG && global.EVENTUALLY_CONFIG.billing) || {};
  const TEST_KEY = 'eventually.billingTest';
  try {
    const bt = new URLSearchParams(global.location.search).get('billingtest');
    if (bt === '1') global.localStorage.setItem(TEST_KEY, '1');
    else if (bt === '0') global.localStorage.removeItem(TEST_KEY);
  } catch (e) {}
  let TEST = false;
  try { TEST = global.localStorage.getItem(TEST_KEY) === '1' && !!cfg.testPlusCheckoutUrl; } catch (e) {}

  const PLUS_URL = TEST ? cfg.testPlusCheckoutUrl : (cfg.plusCheckoutUrl || '');
  const PORTAL_URL = TEST ? (cfg.testPortalUrl || '') : (cfg.portalUrl || '');
  const FEATURE_URL = TEST ? '' : (cfg.featureCheckoutUrl || '');
  const FREE_PER_MONTH = cfg.freeFeaturesPerMonth != null ? cfg.freeFeaturesPerMonth : 3;
  const ENABLED = !!PLUS_URL;

  // Stripe Payment Links take two query parameters we use:
  //   client_reference_id → comes back on checkout.session.completed, so the webhook
  //                         knows WHICH account paid (our user id; a UUID fits Stripe's
  //                         "letters, digits, - and _" rule);
  //   prefilled_email     → saves the customer retyping it.
  function withParams(baseUrl, params) {
    let u;
    try { u = new URL(baseUrl); } catch (e) { return null; }
    Object.keys(params || {}).forEach(function (k) { if (params[k]) u.searchParams.set(k, params[k]); });
    return u.toString();
  }
  // Same tab: Stripe's checkout returns to the app afterwards (the link's "after
  // payment" URL), and a popup blocker can't swallow a plain navigation.
  function go(url) { if (url) global.location.href = url; return !!url; }

  global.EventuallyBilling = {
    enabled: ENABLED,
    testMode: TEST && ENABLED,
    provider: 'stripe',
    freeFeaturesPerMonth: FREE_PER_MONTH,
    hasPortal: !!PORTAL_URL,
    featureEnabled: !!FEATURE_URL,   // the one-off "Feature this event" checkout (none yet)
    startPlusCheckout: function (u) {
      if (!ENABLED || !u || !u.id) return false;
      return go(withParams(PLUS_URL, { client_reference_id: u.id, prefilled_email: u.email || '' }));
    },
    // Stripe's hosted customer portal: cancel, change card, invoices. The customer
    // signs in there with the email they paid with (Stripe emails them a code).
    openPortal: function (email) {
      if (!PORTAL_URL) return false;
      return go(withParams(PORTAL_URL, { prefilled_email: email || '' }));
    },
    startFeatureCheckout: function (u, eventId) {
      // Not on Stripe yet: "Feature this event" needs its own product, and Managed
      // Payments eligibility for it is unconfirmed. Featuring stays free / admin-granted.
      if (!FEATURE_URL || !u) return false;
      return go(withParams(FEATURE_URL, { client_reference_id: u.id, prefilled_email: u.email || '' }));
    }
  };
})(window);
