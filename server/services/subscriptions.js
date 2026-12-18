// ════════════════════════════════════════════════════════════════
// CAMO Monthly: a Stripe subscription (services/pricing.js, 2026-12-18).
//
//   €29 a month before VAT (Stripe Tax adds VAT), renews automatically,
//   cancel any time: access then runs to the end of the month already paid.
//   A NEW customer's first 14 days cost €1: a Stripe free trial of the
//   subscription plus a one-time €1 line on its first invoice
//   (pricing.INTRO_OFFER, purchases.introEligible).
//
//   Someone who still has paid access (an Annual or a retired plan) starts
//   the subscription when that access ends (Stripe trial_end = the access
//   end, nothing charged now), so no paid day is lost.
//
// Every PAID invoice of the subscription becomes one row in purchases and is
// granted by the same fulfill_purchase() as a one-time purchase: access for
// the period and its credits, at most once per invoice (the row id is
// derived from the invoice id; the first invoice uses the row written at
// checkout). Refunds and disputes therefore revoke exactly like a one-time
// purchase (services/purchases.js), and also end the subscription.
//
//   checkout.session.completed      → link the subscription to the profile,
//                                     fulfil the first invoice
//   invoice.payment_succeeded       → fulfil that period (trial or month)
//   customer.subscription.updated   → nothing to grant (display reads Stripe)
//   customer.subscription.deleted   → nothing: access runs to the paid end
//   failed renewal                  → no invoice paid, no new period: access
//                                     ends at the paid end (+1 day of grace);
//                                     a later successful retry grants again
//
// Subscriptions made here carry metadata.kind = 'camo_monthly'; anything
// else (the legacy Starter/Creator/Professional subscriptions) stays with
// services/stripeBilling.js.
// ════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const pricing = require('./pricing');

const KIND = 'camo_monthly';
const GRACE_MS = 24 * 3600e3;       // access runs one day past Stripe's period end (renewal is charged ~1 h after it)
const MIN_DEFER_MS = 49 * 3600e3;   // Stripe wants trial_end at least 48 h ahead
const LIVE = ['active', 'trialing', 'past_due', 'incomplete', 'unpaid'];
const CANCELLABLE = ['active', 'trialing', 'past_due'];

let _stripe = null, _db = null, _purchases = null, _billing = null;
function init({ stripe, db, purchases, stripeBilling }) {
  _stripe = stripe; _db = db; _purchases = purchases || require('./purchases'); _billing = stripeBilling || require('./stripeBilling');
}

function alert(event, fields) { console.warn('[Subscriptions] ALERT ' + JSON.stringify(Object.assign({ ts: new Date().toISOString(), event }, fields || {}))); }
class SubscriptionError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status || 400; }
}
const idOf = (v) => (v && typeof v === 'object' ? v.id : v) || null;
const isCamo = (sub) => !!(sub && sub.metadata && sub.metadata.kind === KIND);
const unix = (ms) => Math.floor(ms / 1000);

function subscriptionIdOfInvoice(inv) {
  if (!inv) return null;
  if (typeof inv.subscription === 'string') return inv.subscription;
  if (inv.subscription && inv.subscription.id) return inv.subscription.id;
  const p = inv.parent && inv.parent.subscription_details && inv.parent.subscription_details.subscription;
  return typeof p === 'string' ? p : (p && p.id) || null;
}
// The end of what the subscription has been paid for (or of the trial).
function periodEndMs(sub) {
  const it = sub && sub.items && sub.items.data && sub.items.data[0];
  const end = (sub && sub.status === 'trialing' && sub.trial_end) || (sub && sub.current_period_end) || (it && it.current_period_end);
  return end ? end * 1000 : null;
}
// A purchases row id for one invoice: the same invoice always gives the same id.
function purchaseIdForInvoice(invoiceId) {
  const h = crypto.createHash('sha256').update('camo-invoice:' + invoiceId).digest('hex');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-5' + h.slice(13, 16) + '-8' + h.slice(17, 20) + '-' + h.slice(20, 32);
}
// Terms of one paid period: the €1 trial or a month.
function termsFor(trial) {
  const m = pricing.PLANS.monthly, o = pricing.INTRO_OFFER;
  return trial
    ? { cents: pricing.introCents(), months: 0, days: o.days, credits: o.credits, instalments: 1 }
    : { cents: pricing.priceInclVatCents(m), months: m.months, days: 0, credits: m.credits, instalments: m.instalments };
}

async function _profile(userId) {
  const { data, error } = await _db.from('profiles')
    .select('id, subscription_status, stripe_customer_id, stripe_subscription_id, access_expires_at, access_plan').eq('id', userId).maybeSingle();
  if (error) throw error;
  return data || null;
}
// This user's own CAMO subscription (from their profile row only), or null.
async function _ownSubscription(profile) {
  if (!profile || !profile.stripe_subscription_id) return null;
  let sub;
  try { sub = await _stripe.subscriptions.retrieve(profile.stripe_subscription_id); }
  catch (err) { if (err && (err.code === 'resource_missing' || err.statusCode === 404)) return null; throw err; }
  if (!isCamo(sub)) return null;
  if (profile.stripe_customer_id && sub.customer !== profile.stripe_customer_id) { alert('subscription_customer_mismatch', { user: profile.id }); return null; }
  return sub;
}

// ── Checkout ─────────────────────────────────────────────────────
async function createCheckout({ user, successUrl, cancelUrl, source }) {
  const plan = pricing.PLANS.monthly;
  const monthlyPrice = await _purchases.verifiedStripePrice(plan); // its product carries the name on Stripe's page
  const profile = await _profile(user.id);
  if (profile && pricing.LEGACY_PLANS.includes(profile.subscription_status) && profile.stripe_subscription_id && pricing.hasAccess(profile)) {
    throw new SubscriptionError('LEGACY_SUBSCRIPTION_ACTIVE', 'You still have a monthly subscription. Cancel it in Settings → Plan first; your access continues until its period ends.', 409);
  }
  const current = await _ownSubscription(profile);
  if (current && LIVE.includes(current.status)) {
    throw new SubscriptionError('ALREADY_SUBSCRIBED', current.cancel_at_period_end
      ? 'Your Monthly plan is set to end. Choose “Keep my plan” in Settings → Plan to continue it.'
      : 'You already have the Monthly plan. Manage it in Settings → Plan.', 409);
  }
  await _purchases.closeOpenCheckouts(user.id);

  // Paid access that still runs: the subscription starts when it ends.
  const accessEnd = profile && pricing.hasAccess(profile) ? new Date(profile.access_expires_at).getTime() : 0;
  const deferTo = accessEnd - Date.now() >= MIN_DEFER_MS ? accessEnd : 0;
  const intro = !deferTo && await _purchases.introEligible(user.id, profile);

  // Nothing charged now (deferred start): no purchase row; the first paid
  // invoice (at the start) makes its own.
  let purchaseId = null;
  if (!deferTo) {
    const t = termsFor(intro);
    purchaseId = crypto.randomUUID();
    const { error } = await _db.from('purchases').insert({
      id: purchaseId, user_id: user.id, plan_id: 'monthly', status: 'pending', price_incl_vat_cents: t.cents, currency: pricing.CURRENCY,
      duration_months: t.months, duration_days: t.days, credits_total: t.credits, instalments: t.instalments,
      stripe_product_id: monthlyPrice.productId,
    });
    if (error) throw error;
  }

  // The €1 line uses the 14-day product (the retired Flex product: "full
  // access for 14 days"); the monthly product if that price can't be read.
  let introProduct = monthlyPrice.productId;
  if (intro) { try { introProduct = (await _purchases.verifiedStripePrice(pricing.PLANS.flex)).productId; } catch (_) { /* keep the monthly product */ } }

  const subMeta = { kind: KIND, userId: user.id, planId: 'monthly', intro: intro ? '1' : '0', firstPurchaseId: purchaseId || '' };
  const meta = Object.assign({ purchaseId: purchaseId || '' }, subMeta);
  if (!purchaseId) delete meta.purchaseId;
  const euro = (c) => '€' + (c % 100 ? (c / 100).toFixed(2) : String(c / 100));
  const monthCents = pricing.priceInclVatCents(plan);
  const line_items = [{ price_data: { currency: pricing.CURRENCY, product: monthlyPrice.productId, unit_amount: monthCents, recurring: { interval: 'month' }, tax_behavior: 'exclusive' }, quantity: 1 }];
  if (intro) line_items.push({ price_data: { currency: pricing.CURRENCY, product: introProduct, unit_amount: pricing.introCents(), tax_behavior: 'exclusive' }, quantity: 1 });
  const subscription_data = { metadata: subMeta, description: 'CAMO Monthly' };
  if (intro) subscription_data.trial_period_days = pricing.INTRO_OFFER.days;
  if (deferTo) subscription_data.trial_end = unix(deferTo);
  const terms = intro
    ? 'You pay ' + euro(pricing.introCents()) + ' now for your first ' + pricing.INTRO_OFFER.days + ' days. After that, ' + euro(monthCents) + ' a month (plus VAT) is charged automatically until you cancel. Cancel any time in CAMO → Settings → Plan; you keep access until the end of the period you paid for.'
    : deferTo
      ? 'Nothing is charged now. Your Monthly plan starts on ' + new Date(deferTo).toISOString().slice(0, 10) + ', when your current access ends; from then on ' + euro(monthCents) + ' a month (plus VAT) is charged automatically until you cancel. Cancel any time in CAMO → Settings → Plan.'
      : euro(monthCents) + ' a month (plus VAT), charged automatically until you cancel. Cancel any time in CAMO → Settings → Plan; you keep access until the end of the month you paid for.';
  const params = {
    mode: 'subscription',
    line_items,
    subscription_data,
    automatic_tax: { enabled: true },
    billing_address_collection: 'required',
    tax_id_collection: { enabled: true },
    client_reference_id: user.id,
    metadata: meta,
    custom_text: { submit: { message: terms } },
    success_url: successUrl,
    cancel_url: cancelUrl,
  };
  if (profile && profile.stripe_customer_id) { params.customer = profile.stripe_customer_id; params.customer_update = { address: 'auto', name: 'auto' }; }
  else params.customer_email = user.email || undefined;

  let session;
  try { session = await _stripe.checkout.sessions.create(params, { idempotencyKey: 'subscription-' + (purchaseId || user.id + '-' + Date.now()) }); }
  catch (err) {
    if (purchaseId) await _db.from('purchases').update({ status: 'failed', failure_reason: 'checkout could not be created', updated_at: new Date().toISOString() }).eq('id', purchaseId);
    throw err;
  }
  if (purchaseId) await _db.from('purchases').update({ stripe_checkout_session_id: session.id, updated_at: new Date().toISOString() }).eq('id', purchaseId);
  if (!session || !/^https:\/\/[^/]+/.test(String(session.url || ''))) {
    alert('stripe_checkout_without_url', { purchase: purchaseId, session: session && session.id });
    throw new SubscriptionError('CHECKOUT_UNAVAILABLE', 'Secure checkout couldn’t be opened. Nothing was charged — please try again.', 502);
  }
  console.log('[Subscriptions] checkout', JSON.stringify({ user: user.id, purchase: purchaseId, intro, deferred: !!deferTo, source: source || null }));
  return { url: session.url, purchaseId, plan: 'monthly', intro, deferredUntil: deferTo ? new Date(deferTo).toISOString() : null };
}

// ── Fulfilment ───────────────────────────────────────────────────
// The owning profile of a CAMO subscription: linked by an earlier event, or
// linked now from the metadata the server wrote at checkout (ownership
// checks in stripeBilling.linkFromMetadata).
async function _owner(sub, userIdHint) {
  let profile = await _billing.profileBySubscription(sub.id);
  if (!profile) profile = await _billing.linkFromMetadata(sub, userIdHint || null);
  if (!profile) return null;
  if (sub.metadata && sub.metadata.userId && profile.id !== sub.metadata.userId) { alert('subscription_owner_mismatch', { sub: sub.id }); return null; }
  return profile;
}

async function _paymentIntentOf(inv) {
  if (inv.payment_intent) return idOf(inv.payment_intent);
  const p = inv.payments && inv.payments.data && inv.payments.data[0] && inv.payments.data[0].payment;
  return (p && idOf(p.payment_intent)) || null;
}

// Grants the period one PAID invoice pays for. Idempotent.
async function _fulfilInvoice(invoiceId, sub, profile, sessionId) {
  const inv = await _stripe.invoices.retrieve(invoiceId); // Stripe's own copy, never the event body alone
  if (subscriptionIdOfInvoice(inv) !== sub.id) { alert('invoice_subscription_mismatch', { invoice: invoiceId, sub: sub.id }); return { userId: profile.id, skipped: 'invoice_mismatch' }; }
  if (inv.status !== 'paid') return { userId: profile.id, skipped: 'invoice_' + inv.status };
  if (!inv.total) return { userId: profile.id, skipped: 'nothing_charged' }; // a deferred start's €0 invoice
  const reason = inv.billing_reason;
  if (!['subscription_create', 'subscription_cycle'].includes(reason)) {
    alert('invoice_not_granted', { invoice: invoiceId, reason, user: profile.id });
    return { userId: profile.id, skipped: 'reason_' + reason };
  }
  const trial = reason === 'subscription_create' && sub.metadata.intro === '1';
  const t = termsFor(trial);
  const excl = typeof inv.total_excluding_tax === 'number' ? inv.total_excluding_tax : inv.subtotal;
  const tax = inv.total - excl;
  const discounts = (inv.total_discount_amounts || []).reduce((n, d) => n + (d.amount || 0), 0);
  const problems = [];
  if (String(inv.currency || '').toLowerCase() !== pricing.CURRENCY) problems.push('currency ' + inv.currency);
  if (excl !== t.cents) problems.push('amount before VAT ' + excl + ' instead of ' + t.cents);
  if (discounts) problems.push('discount ' + discounts);
  if (!Number.isInteger(tax) || tax < 0) problems.push('tax ' + tax);
  if (problems.length) {
    alert('fulfillment_refused', { invoice: invoiceId, user: profile.id, problem: problems.join('; ') });
    return { userId: profile.id, skipped: 'amount_mismatch' };
  }

  // The row for this period: written at checkout (first invoice), or now.
  let id = reason === 'subscription_create' && sub.metadata.firstPurchaseId ? sub.metadata.firstPurchaseId : purchaseIdForInvoice(inv.id);
  const { data: existing, error: rErr } = await _db.from('purchases').select('id, user_id, price_incl_vat_cents, plan_id').eq('id', id).maybeSingle();
  if (rErr) throw rErr;
  if (existing && (existing.user_id !== profile.id || existing.price_incl_vat_cents !== t.cents || existing.plan_id !== 'monthly')) {
    alert('purchase_terms_mismatch', { invoice: invoiceId, purchase: id });
    return { userId: profile.id, skipped: 'purchase_mismatch' };
  }
  if (!existing) {
    const { error } = await _db.from('purchases').insert({
      id, user_id: profile.id, plan_id: 'monthly', status: 'pending', price_incl_vat_cents: t.cents, currency: pricing.CURRENCY,
      duration_months: t.months, duration_days: t.days, credits_total: t.credits, instalments: t.instalments,
    });
    if (error && error.code !== '23505') throw error; // 23505: a parallel event wrote it first
  }
  const { data, error } = await _db.rpc('fulfill_purchase', {
    p_purchase_id: id, p_session_id: sessionId || null, p_payment_intent: await _paymentIntentOf(inv), p_customer: idOf(inv.customer),
    p_amount_total: t.cents, p_amount_tax: tax, p_currency: inv.currency,
  });
  if (error) throw error;
  const r = data || {};
  if (!r.ok) { alert('fulfillment_refused', { invoice: invoiceId, purchase: id, reason: r.reason }); return { userId: profile.id, purchaseId: id, skipped: r.reason }; }
  if (r.fulfilled) {
    await _db.from('purchases').update({ amount_total_cents: inv.total, amount_tax_cents: tax, updated_at: new Date().toISOString() }).eq('id', id);
    // Access follows Stripe's period (+1 day for the renewal charge), so
    // months never drift. Never shortened: other paid access is kept.
    const end = periodEndMs(await _stripe.subscriptions.retrieve(sub.id));
    const got = r.access_end ? new Date(r.access_end).getTime() : 0;
    if (end && got) {
      const target = end + GRACE_MS;
      if (target > got && target - got < 7 * 86400e3) {
        const iso = new Date(target).toISOString();
        await _db.from('profiles').update({ access_expires_at: iso }).eq('id', profile.id).eq('access_expires_at', r.access_end);
        await _db.from('purchases').update({ access_end: iso }).eq('id', id);
        r.access_end = iso;
      }
    }
  }
  return { userId: profile.id, purchaseId: id, plan: 'monthly', fulfilled: !!r.fulfilled, already: !!r.already, accessEnd: r.access_end || null, creditsGranted: r.credits_granted || 0, trial, renewal: reason === 'subscription_cycle' };
}

// checkout.session.completed (and the return page's sync) for a CAMO
// subscription checkout.
async function onCheckoutCompleted(session) {
  const meta = session.metadata || {};
  if (meta.kind !== KIND) return { skipped: 'not_camo_subscription' };
  if (!['paid', 'no_payment_required'].includes(session.payment_status)) return { skipped: 'payment_' + session.payment_status };
  if (!meta.userId || (session.client_reference_id && session.client_reference_id !== meta.userId)) { alert('checkout_identity_mismatch', { session: session.id }); return { skipped: 'identity_mismatch' }; }
  const subId = idOf(session.subscription);
  if (!subId) return { skipped: 'no_subscription' };
  const sub = await _stripe.subscriptions.retrieve(subId);
  if (!isCamo(sub) || sub.metadata.userId !== meta.userId || (session.customer && sub.customer !== idOf(session.customer))) {
    alert('checkout_subscription_mismatch', { session: session.id, sub: subId });
    return { skipped: 'subscription_mismatch' };
  }
  const profile = await _owner(sub, meta.userId);
  if (!profile || profile.id !== meta.userId) return { skipped: 'ownership_not_proven' };
  const inv = idOf(session.invoice) || idOf(sub.latest_invoice);
  if (!inv) return { userId: profile.id, subscribed: true };
  const r = await _fulfilInvoice(inv, sub, profile, session.id);
  if (r.skipped === 'nothing_charged') return { userId: profile.id, subscribed: true, deferred: true };
  return r;
}

// invoice.payment_succeeded. null = not a CAMO subscription (the caller
// passes it to the legacy handler).
async function onInvoicePaid(inv) {
  const subId = subscriptionIdOfInvoice(inv);
  if (!subId) return null;
  const sub = await _stripe.subscriptions.retrieve(subId);
  if (!isCamo(sub)) return null;
  if (sub.customer !== idOf(inv.customer)) { alert('invoice_customer_mismatch', { sub: subId }); return { skipped: 'customer_mismatch' }; }
  const profile = await _owner(sub, null);
  if (!profile) return { skipped: 'ownership_not_proven' };
  return _fulfilInvoice(inv.id, sub, profile, null);
}

// customer.subscription.updated / .deleted: nothing to grant or take away
// (access follows paid invoices; the plan screen reads Stripe directly).
// null = not a CAMO subscription.
async function onSubscriptionChanged(sub, deleted) {
  if (!isCamo(sub)) return null;
  const profile = await _billing.profileBySubscription(sub.id);
  if (!profile) return { skipped: 'unlinked_subscription' };
  return { userId: profile.id, plan: 'monthly', status: sub.status, cancelScheduled: !deleted && !!sub.cancel_at_period_end, ended: !!deleted };
}

// ── Plan screen and actions ──────────────────────────────────────
// What Settings → Plan shows. null when the account has no CAMO subscription.
async function stateFor(userId) {
  const sub = await _ownSubscription(await _profile(userId));
  if (!sub) return null;
  const end = periodEndMs(sub);
  const ending = !!(sub.cancel_at_period_end || sub.cancel_at);
  return {
    plan: 'monthly', status: sub.status, trial: sub.status === 'trialing',
    renews: LIVE.includes(sub.status) && !ending,
    // trial or paid month ends; the next charge then, unless it ends
    periodEnd: end ? new Date(end).toISOString() : null,
    endsAt: ending ? new Date(sub.cancel_at ? sub.cancel_at * 1000 : end).toISOString() : null,
    price: pricing.PLANS.monthly.priceInclVat, currency: pricing.CURRENCY,
  };
}
// Stop renewing at the end of what is paid (or of the trial).
async function cancelAtPeriodEnd(userId) {
  const sub = await _ownSubscription(await _profile(userId));
  if (!sub || !CANCELLABLE.includes(sub.status)) return null;
  const s = sub.cancel_at_period_end ? sub : await _stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
  const end = periodEndMs(s);
  console.log('[Subscriptions] cancel scheduled', JSON.stringify({ user: userId, sub: sub.id }));
  return { endsAt: end ? new Date(end).toISOString() : null };
}
async function resume(userId) {
  const sub = await _ownSubscription(await _profile(userId));
  if (!sub || !CANCELLABLE.includes(sub.status)) return null;
  if (sub.cancel_at_period_end) await _stripe.subscriptions.update(sub.id, { cancel_at_period_end: false });
  else if (sub.cancel_at) await _stripe.subscriptions.update(sub.id, { cancel_at: '' });
  return { renews: true };
}
// An Annual purchase was paid: the subscription stops renewing (Annual's
// year follows the month already paid).
async function endAfterOneTimePurchase(userId) {
  const sub = await _ownSubscription(await _profile(userId));
  if (!sub || !CANCELLABLE.includes(sub.status) || sub.cancel_at_period_end) return null;
  await _stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
  console.log('[Subscriptions] ended after a one-time purchase', JSON.stringify({ user: userId, sub: sub.id }));
  return { cancelScheduled: true };
}
// A refund or dispute: no further charges at all.
async function cancelNow(userId, why) {
  const sub = await _ownSubscription(await _profile(userId));
  if (!sub || ['canceled', 'incomplete_expired'].includes(sub.status)) return null;
  await _stripe.subscriptions.cancel(sub.id);
  alert('subscription_cancelled', { user: userId, sub: sub.id, why });
  return { cancelled: true };
}

module.exports = {
  init, KIND, SubscriptionError, isCamo, purchaseIdForInvoice, termsFor, periodEndMs,
  createCheckout, onCheckoutCompleted, onInvoicePaid, onSubscriptionChanged,
  stateFor, cancelAtPeriodEnd, resume, endAfterOneTimePurchase, cancelNow,
};
