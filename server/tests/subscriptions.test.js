// ════════════════════════════════════════════════════════════════
// CAMO Monthly as a Stripe subscription (services/subscriptions.js) in the
// REAL server.js, Stripe and Supabase mocked (tests/helpers/mockServer.js).
//
//   A. checkout: €1 first 14 days for a new account (trial + one-time €1),
//      €29/month straight away for a returning one, a deferred start while
//      paid access runs, one subscription per account, retired plans 410
//   B. paid invoices → one purchase each (access + credits), exactly once;
//      wrong amounts refused; legacy subscriptions untouched
//   C. Settings → Plan: state from Stripe, cancel at period end, keep plan
//   D. Annual bought while subscribed → the subscription stops renewing
//   E. refund of a subscription period → the subscription is cancelled
//
// No network, no Stripe, no Supabase, no payments.
// RUN: node tests/subscriptions.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const path = require('path');
const { boot, reporter } = require('./helpers/mockServer');
const H = boot({ port: 5689, env: { CHECKOUT_RESYNC_MS: '0' } });
const { check, log, done } = reporter();
const pricing = require(path.join(H.SERVER_DIR, 'services', 'pricing'));
const subs = require(path.join(H.SERVER_DIR, 'services', 'subscriptions'));
const PG = require('./helpers/pgPayments');
const TEST_PRICES = PG.installTestPrices(pricing);

const NOW = Date.now(), DAY = 864e5;
const iso = (ms) => new Date(ms).toISOString();
const sec = (ms) => Math.floor(ms / 1000);
let n = 0;
function account(extra) {
  const id = 'sb' + String(++n).padStart(4, '0') + '-0000-4000-8000-000000000000';
  H.rows('profiles').push(Object.assign({ id, created_at: iso(NOW), subscription_status: 'free', credits_balance: 0, onboarding_completed: true, access_expires_at: null, access_plan: null, stripe_customer_id: null, stripe_subscription_id: null, preferences: {} }, extra || {}));
  H.TOKENS['tok_' + id] = { id, email: id + '@example.invalid', created_at: iso(NOW) };
  return { id, tok: 'tok_' + id, prof: () => H.rows('profiles').find((p) => p.id === id) };
}

// ── Stripe fake ──
const CREATED = [], SUBS = {}, INVOICES = {}, UPDATES = [], CANCELS = [];
H.STRIPE['prices.retrieve'] = async (id) => { if (!TEST_PRICES[id]) throw Object.assign(new Error('No such price'), { statusCode: 404 }); return Object.assign({}, TEST_PRICES[id]); };
H.STRIPE['checkout.sessions.create'] = async (params, opts) => { const id = 'cs_test_' + String(CREATED.length + 1).padStart(10, '0'); CREATED.push({ id, params, opts }); return { id, url: 'https://checkout.stripe.com/c/pay/' + id }; };
H.STRIPE['checkout.sessions.retrieve'] = async (id) => ({ id, status: 'open' });
H.STRIPE['checkout.sessions.expire'] = async (id) => ({ id });
H.STRIPE['subscriptions.retrieve'] = async (id) => { if (!SUBS[id]) throw Object.assign(new Error('No such subscription'), { statusCode: 404, code: 'resource_missing' }); return JSON.parse(JSON.stringify(SUBS[id])); };
H.STRIPE['subscriptions.update'] = async (id, p) => { UPDATES.push([id, p]); Object.assign(SUBS[id], p); if (p.cancel_at === '') SUBS[id].cancel_at = null; return JSON.parse(JSON.stringify(SUBS[id])); };
H.STRIPE['subscriptions.cancel'] = async (id) => { CANCELS.push(id); SUBS[id].status = 'canceled'; return SUBS[id]; };
H.STRIPE['invoices.retrieve'] = async (id) => { if (!INVOICES[id]) throw Object.assign(new Error('No such invoice'), { statusCode: 404 }); return JSON.parse(JSON.stringify(INVOICES[id])); };
H.STRIPE['webhooks.constructEvent'] = (body, sig) => { if (sig !== 'valid-signature') throw new Error('bad signature'); return JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : body); };
let evt = 0;
const hook = (type, obj, id) => H.call('POST', '/api/stripe-webhook', null, JSON.stringify({ id: id || 'evt_' + (++evt), type, data: { object: obj } }), { 'stripe-signature': 'valid-signature' });

// What Stripe has after a subscription checkout completes: the subscription
// (metadata from subscription_data) and its first invoice.
function completeCheckout(c, opts) {
  const o = opts || {};
  const p = c.params, uid = p.client_reference_id, cus = p.customer || 'cus_' + uid.slice(0, 6);
  const subId = 'sub_' + c.id.slice(-6), invId = 'in_' + c.id.slice(-6);
  const trialEnd = p.subscription_data.trial_period_days ? sec(NOW + p.subscription_data.trial_period_days * DAY) : p.subscription_data.trial_end || null;
  SUBS[subId] = { id: subId, customer: cus, status: trialEnd ? 'trialing' : 'active', metadata: Object.assign({}, p.subscription_data.metadata), trial_end: trialEnd,
    current_period_end: trialEnd || sec(NOW + 31 * DAY), cancel_at_period_end: false, cancel_at: null, latest_invoice: invId, items: { data: [{ price: { id: 'price_inline' } }] } };
  const excl = p.line_items.reduce((s, li) => s + (li.price_data.recurring && trialEnd ? 0 : li.price_data.unit_amount), 0);
  const tax = o.tax === undefined ? Math.round(excl * 0.21) : o.tax;
  INVOICES[invId] = { id: invId, subscription: subId, customer: cus, status: 'paid', billing_reason: 'subscription_create', currency: 'eur', subtotal: excl, total_excluding_tax: excl, total: excl + tax, payment_intent: 'pi_' + invId, total_discount_amounts: [] };
  const session = { id: c.id, object: 'checkout.session', mode: 'subscription', status: 'complete', payment_status: excl ? 'paid' : 'no_payment_required', client_reference_id: uid, metadata: p.metadata, customer: cus, subscription: subId, invoice: invId };
  return { session, sub: SUBS[subId], inv: INVOICES[invId] };
}
function renewal(subId, cents, extra) {
  const invId = 'in_r' + String(Object.keys(INVOICES).length).padStart(5, '0');
  const tax = Math.round(cents * 0.21);
  INVOICES[invId] = Object.assign({ id: invId, subscription: subId, customer: SUBS[subId].customer, status: 'paid', billing_reason: 'subscription_cycle', currency: 'eur', subtotal: cents, total_excluding_tax: cents, total: cents + tax, payment_intent: 'pi_' + invId, total_discount_amounts: [] }, extra || {});
  return INVOICES[invId];
}
const paidRows = (uid) => H.rows('purchases').filter((p) => p.user_id === uid && p.status === 'paid');

(async () => {
  const quiet = await H.start();
  const { call } = H;
  let r, c;

  // ── A. Checkout ─────────────────────────────────────────────
  log('\nA. Checkout');
  const A = account();
  r = await call('POST', '/api/create-checkout-session', A.tok, { plan: 'monthly', source: 'pricing' });
  c = CREATED[CREATED.length - 1];
  const P = c && c.params;
  check('A1. new account → subscription mode: €29/month (price_data on the Monthly product, exclusive) + one-time €1, 14-day trial',
    r.status === 200 && r.body.url === 'https://checkout.stripe.com/c/pay/' + c.id && P.mode === 'subscription' && P.line_items.length === 2 &&
    P.line_items[0].price_data.unit_amount === 2900 && P.line_items[0].price_data.recurring.interval === 'month' && P.line_items[0].price_data.tax_behavior === 'exclusive' && P.line_items[0].price_data.product === TEST_PRICES[pricing.PLANS.monthly.stripePriceId].product &&
    P.line_items[1].price_data.unit_amount === 100 && !P.line_items[1].price_data.recurring && P.line_items[1].price_data.product === TEST_PRICES[pricing.PLANS.flex.stripePriceId].product &&
    P.subscription_data.trial_period_days === 14 && !P.subscription_data.trial_end, P);
  check('A2. …tied to the signed-in user (client_reference_id, session + subscription metadata kind camo_monthly), automatic tax, VAT id, renewal terms shown',
    P.client_reference_id === A.id && P.metadata.userId === A.id && P.metadata.kind === 'camo_monthly' && P.subscription_data.metadata.userId === A.id && P.subscription_data.metadata.intro === '1' &&
    P.automatic_tax.enabled && P.tax_id_collection.enabled && /€1 now/.test(P.custom_text.submit.message) && /€29 a month/.test(P.custom_text.submit.message) && /until you cancel/.test(P.custom_text.submit.message) && !P.customer_creation && !P.payment_intent_data, P);
  const rowA = H.rows('purchases').find((p) => p.id === P.metadata.purchaseId);
  check('A3. a pending purchase for the trial only: €1, 14 days, ' + pricing.INTRO_OFFER.credits + ' credits, plan monthly — nothing granted yet',
    rowA && rowA.status === 'pending' && rowA.plan_id === 'monthly' && rowA.price_incl_vat_cents === 100 && rowA.duration_days === 14 && rowA.duration_months === 0 && rowA.credits_total === 1050 && rowA.stripe_checkout_session_id === c.id && A.prof().subscription_status === 'free', rowA);

  const B = account({ subscription_status: 'free', access_plan: 'flex', access_expires_at: iso(NOW - 5 * DAY), stripe_customer_id: 'cus_returning' });
  H.rows('purchases').push({ id: 'aaaaaaaa-0000-4000-8000-00000000000b', user_id: B.id, plan_id: 'flex', status: 'paid', price_incl_vat_cents: 1700, currency: 'eur', duration_months: 0, duration_days: 14, credits_total: 1050, instalments: 1 });
  r = await call('POST', '/api/create-checkout-session', B.tok, { plan: 'monthly' });
  c = CREATED[CREATED.length - 1];
  const rowB = H.rows('purchases').find((p) => p.id === c.params.metadata.purchaseId);
  check('A4. returning customer (paid before) → €29 straight away: one line, no trial, their own Stripe customer; pending row €29 / 1 month / 1,750 credits',
    r.status === 200 && c.params.line_items.length === 1 && !c.params.subscription_data.trial_period_days && c.params.subscription_data.metadata.intro === '0' && c.params.customer === 'cus_returning' && !c.params.customer_email &&
    rowB && rowB.price_incl_vat_cents === 2900 && rowB.duration_months === 1 && rowB.credits_total === 1750, c.params);
  const bComplete = completeCheckout(c);

  const D = account({ subscription_status: 'paid', access_plan: 'annual', access_expires_at: iso(NOW + 60 * DAY), credits_balance: 500 });
  const before = H.rows('purchases').length;
  r = await call('POST', '/api/create-checkout-session', D.tok, { plan: 'monthly' });
  c = CREATED[CREATED.length - 1];
  check('A5. paid access still running (60 days) → the subscription starts when it ends: trial_end = access end, nothing charged now, no €1, no purchase row',
    r.status === 200 && c.params.subscription_data.trial_end === sec(NOW + 60 * DAY) && !c.params.subscription_data.trial_period_days && c.params.line_items.length === 1 && !c.params.metadata.purchaseId && H.rows('purchases').length === before && /Nothing is charged now/.test(c.params.custom_text.submit.message), c.params);
  const dComplete = completeCheckout(c);

  for (const id of ['flex', 'quarterly', 'semiannual']) {
    r = await call('POST', '/api/create-checkout-session', account().tok, { plan: id });
    check('A6.' + id + ' retired → 410 PLAN_RETIRED, no checkout', r.status === 410 && r.body.code === 'PLAN_RETIRED', r.body);
  }
  const k = CREATED.length;
  r = await call('POST', '/api/create-checkout-session', account().tok, { plan: 'annual' });
  check('A7. Annual stays one payment: payment mode, its own verified Price, no renewal', r.status === 200 && CREATED[k].params.mode === 'payment' && CREATED[k].params.line_items[0].price === pricing.PLANS.annual.stripePriceId, CREATED[k] && CREATED[k].params);
  r = await call('GET', '/api/pricing', null);
  check('A8. GET /api/pricing → Monthly (subscription, renews, €1 for 14 days) and Annual (once) only',
    r.status === 200 && r.body.plans.map((p) => p.id).join() === 'monthly,annual' && r.body.plans[0].renewsAutomatically === true && r.body.plans[0].intro.price === 1 && r.body.plans[0].intro.days === 14 && r.body.plans[1].renewsAutomatically === false && r.body.plans[1].billing === 'once', r.body);

  // ── B. Fulfilment ───────────────────────────────────────────
  log('\nB. Paid invoices → access and credits, exactly once');
  const aC = completeCheckout(CREATED.find((x) => x.params.client_reference_id === A.id));
  // Back in CAMO before Stripe's webhook arrives: reading the plan asks Stripe itself.
  H.STRIPE['checkout.sessions.retrieve'] = async () => aC.session;
  const early = await call('GET', '/api/onboarding/plan', A.tok);
  H.STRIPE['checkout.sessions.retrieve'] = async (id) => ({ id, status: 'open' });
  check('B0. paid, back before the webhook → CAMO asks Stripe on the next read: access and the trial credits at once', early.status === 200 && early.body.locked === false && A.prof().subscription_status === 'paid' && A.prof().credits_balance === 1050, { status: early.status, locked: early.body.locked, prof: A.prof() });
  r = await hook('checkout.session.completed', aC.session);
  let pa = A.prof();
  const trialEnd = aC.sub.trial_end * 1000;
  check('B1. checkout completed (€1 + VAT paid) → subscription linked, trial purchase paid, ' + pricing.INTRO_OFFER.credits + ' credits, access to the trial end + 1 day',
    r.status === 200 && pa.stripe_subscription_id === aC.sub.id && pa.stripe_customer_id === aC.sub.customer && pa.subscription_status === 'paid' && pa.access_plan === 'monthly' && pa.credits_balance === 1050 &&
    pa.access_expires_at === iso(trialEnd + DAY) && paidRows(A.id).length === 1 && paidRows(A.id)[0].amount_total_cents === 121 && paidRows(A.id)[0].amount_tax_cents === 21 && paidRows(A.id)[0].stripe_payment_intent_id === 'pi_' + aC.inv.id, pa);
  await hook('invoice.payment_succeeded', aC.inv);
  await hook('checkout.session.completed', aC.session);
  H.STRIPE['checkout.sessions.retrieve'] = async () => aC.session;
  await call('POST', '/api/billing/sync-checkout', A.tok, { session_id: aC.session.id });
  H.STRIPE['checkout.sessions.retrieve'] = async (id) => ({ id, status: 'open' });
  check('B2. the same first invoice again (invoice event, repeated checkout event, return-page sync) → nothing more', A.prof().credits_balance === 1050 && paidRows(A.id).length === 1 && A.prof().access_expires_at === iso(trialEnd + DAY), A.prof());

  SUBS[aC.sub.id].status = 'active'; SUBS[aC.sub.id].trial_end = null; SUBS[aC.sub.id].current_period_end = sec(NOW + 31 * DAY);
  const ren = renewal(aC.sub.id, 2900);
  r = await hook('invoice.payment_succeeded', ren);
  pa = A.prof();
  check('B3. renewal paid (€29 + VAT) → a new purchase, +1,750 credits, access to the new period end + 1 day',
    r.status === 200 && paidRows(A.id).length === 2 && pa.credits_balance === 1050 + 1750 && pa.access_expires_at === iso(SUBS[aC.sub.id].current_period_end * 1000 + DAY) &&
    paidRows(A.id).some((p) => p.id === subs.purchaseIdForInvoice(ren.id) && p.price_incl_vat_cents === 2900 && p.amount_total_cents === 3509), pa);
  await hook('invoice.payment_succeeded', ren);
  await hook('invoice.payment_succeeded', ren);
  check('B4. the same renewal delivered again (new event ids) → nothing more', paidRows(A.id).length === 2 && A.prof().credits_balance === 2800);
  const bad = renewal(aC.sub.id, 1900);
  r = await hook('invoice.payment_succeeded', bad);
  check('B5. an invoice that isn’t €29 before VAT → refused (200 to Stripe, nothing granted)', r.status === 200 && paidRows(A.id).length === 2 && A.prof().credits_balance === 2800);
  const disc = renewal(aC.sub.id, 2900, { total_discount_amounts: [{ amount: 500 }] });
  await hook('invoice.payment_succeeded', disc);
  check('B6. a discounted invoice → refused', paidRows(A.id).length === 2);
  const zero = renewal(aC.sub.id, 0);
  await hook('invoice.payment_succeeded', zero);
  check('B7. a €0 invoice → nothing granted', paidRows(A.id).length === 2);
  r = await hook('checkout.session.completed', bComplete.session);
  check('B8. returning customer: first invoice €29 → 1,750 credits, a month of access', r.status === 200 && paidRows(B.id).filter((p) => p.plan_id === 'monthly').length === 1 && B.prof().credits_balance === 1750 && B.prof().access_plan === 'monthly', B.prof());
  r = await hook('checkout.session.completed', dComplete.session);
  check('B9. deferred start completed → linked, nothing granted, the annual access unchanged', r.status === 200 && D.prof().stripe_subscription_id === dComplete.sub.id && D.prof().access_plan === 'annual' && D.prof().access_expires_at === iso(NOW + 60 * DAY) && D.prof().credits_balance === 500, D.prof());
  // a legacy (non-CAMO) subscription invoice goes to the legacy handler
  SUBS.sub_legacy1 = { id: 'sub_legacy1', customer: 'cus_legacy', status: 'active', metadata: {}, items: { data: [{ price: { id: 'price_old' } }] }, current_period_start: sec(NOW), current_period_end: sec(NOW + 30 * DAY) };
  const rows0 = H.rows('purchases').length;
  r = await hook('invoice.payment_succeeded', { id: 'in_legacy1', subscription: 'sub_legacy1', customer: 'cus_legacy', billing_reason: 'subscription_cycle' });
  check('B10. a legacy subscription’s invoice → legacy handler, no purchase row', r.status === 200 && H.rows('purchases').length === rows0, r.body);
  r = await hook('customer.subscription.deleted', Object.assign({}, SUBS[aC.sub.id], { status: 'canceled' }));
  check('B11. CAMO subscription deleted → access already paid is kept', r.status === 200 && A.prof().access_expires_at === iso(SUBS[aC.sub.id].current_period_end * 1000 + DAY) && A.prof().subscription_status === 'paid', A.prof());

  // ── C. Plan screen ──────────────────────────────────────────
  log('\nC. Settings → Plan');
  r = await call('GET', '/api/get-subscription', B.tok);
  check('C1. get-subscription → billing subscription; renews; the period end from Stripe', r.status === 200 && r.body.billing === 'subscription' && r.body.subscription && r.body.subscription.renews === true && r.body.subscription.plan === 'monthly' && !!r.body.subscription.periodEnd && !JSON.stringify(r.body).includes('sub_'), r.body);
  r = await call('POST', '/api/schedule-plan-change', B.tok, { plan: 'free' });
  check('C2. cancel → Stripe cancel_at_period_end, access unchanged', r.status === 200 && r.body.cancelScheduled === true && SUBS[bComplete.sub.id].cancel_at_period_end === true && B.prof().access_plan === 'monthly', r.body);
  r = await call('GET', '/api/get-subscription', B.tok);
  check('C3. …the plan screen shows it ends (no renewal) on the period end', r.body.subscription && r.body.subscription.renews === false && !!r.body.subscription.endsAt, r.body.subscription);
  r = await call('POST', '/api/cancel-plan-change', B.tok, {});
  check('C4. keep my plan → cancel_at_period_end false again', r.status === 200 && SUBS[bComplete.sub.id].cancel_at_period_end === false, r.body);
  r = await call('POST', '/api/create-checkout-session', B.tok, { plan: 'monthly' });
  check('C5. a second Monthly while subscribed → 409 ALREADY_SUBSCRIBED', r.status === 409 && r.body.code === 'ALREADY_SUBSCRIBED', r.body);

  // ── D. Annual while subscribed ──────────────────────────────
  log('\nD. Annual bought while Monthly runs');
  const k2 = CREATED.length;
  r = await call('POST', '/api/create-checkout-session', B.tok, { plan: 'annual' });
  const ann = CREATED[k2];
  H.STRIPE['checkout.sessions.listLineItems'] = async () => PG.lineItemsFor(ann.params, TEST_PRICES);
  r = await hook('checkout.session.completed', PG.paidSessionFor(ann.id, ann.params, TEST_PRICES));
  check('D1. Annual paid → the Monthly subscription stops renewing (cancel_at_period_end), Annual granted', r.status === 200 && SUBS[bComplete.sub.id].cancel_at_period_end === true && paidRows(B.id).some((p) => p.plan_id === 'annual'), { sub: SUBS[bComplete.sub.id], rows: paidRows(B.id).map((p) => p.plan_id) });

  // ── E. Refund ───────────────────────────────────────────────
  log('\nE. Refund of a subscription period');
  const C = account();
  r = await call('POST', '/api/create-checkout-session', C.tok, { plan: 'monthly' });
  const cC = completeCheckout(CREATED[CREATED.length - 1]);
  await hook('checkout.session.completed', cC.session);
  r = await hook('charge.refunded', { id: 'ch_1', payment_intent: cC.inv.payment_intent, amount: 121, amount_refunded: 121 });
  check('E1. full refund of the €1 period → the subscription is cancelled right away (no €29 later)', r.status === 200 && CANCELS.includes(cC.sub.id), { cancels: CANCELS, status: r.status });
  const E2 = account({ stripe_subscription_id: 'sub_old_ended', stripe_customer_id: 'cus_e2' });
  SUBS.sub_old_ended = { id: 'sub_old_ended', customer: 'cus_e2', status: 'canceled', metadata: { kind: 'camo_monthly', userId: E2.id }, cancel_at_period_end: false };
  r = await call('POST', '/api/create-checkout-session', E2.tok, { plan: 'monthly' });
  c = CREATED[CREATED.length - 1];
  check('E2. had a subscription before (ended) → may subscribe again, but without the €1 trial', r.status === 200 && c.params.line_items.length === 1 && !c.params.subscription_data.trial_period_days, c.params);

  done(quiet);
})().catch((e) => { console.error(e); process.exit(1); });
