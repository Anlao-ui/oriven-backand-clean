// Since 2026-12-18 only Annual is sold as a one-time purchase (Monthly is a
// subscription: services/subscriptions.js; Flex, Quarterly and Semi-Annual
// are retired). Suites that exercise the one-time purchase ENGINE
// (services/purchases.js + fulfill_purchase) for every period length switch
// all five periods to one-time for their own process with allOneTime(pricing, true).
const saved = new WeakMap();
function allOneTime(pricing, on) {
  if (!saved.has(pricing)) saved.set(pricing, { sellable: pricing.SELLABLE.slice(), billing: Object.fromEntries(pricing.PLAN_ORDER.map((id) => [id, pricing.PLANS[id].billing])) });
  const s = saved.get(pricing);
  pricing.SELLABLE.length = 0;
  (on ? pricing.PLAN_ORDER : s.sellable).forEach((id) => pricing.SELLABLE.push(id));
  pricing.PLAN_ORDER.forEach((id) => { pricing.PLANS[id].billing = on ? 'once' : s.billing[id]; });
}
module.exports = { allOneTime };
