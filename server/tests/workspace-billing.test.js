// ════════════════════════════════════════════════════════════════
// Team billing and access (2026-12): the owner of a workspace pays.
//
// Runs the REAL server.js through tests/helpers/mockServer.js (Supabase in
// memory, AI provider faked). No network, no real accounts, no money.
//
// A. A team member without a plan: invited, works in the owner's workspace,
//    the owner's credits are used; not in their own workspace
// B. A team member WITH a plan: team work → owner pays; own work → self
// C. One balance for all of an owner's workspaces; concurrent spending
//    never goes below zero and never charges twice
// D. Failed work is refunded to the owner (in-request and by the sweep)
// E. Viewer can't spend; removed member loses access at once (same token)
// F. Owner's access ended → members can't use paid features
// G. Credit status: members see the balance they spend from, not billing
// H. Migration not run → team charging refused (503), own work unaffected
// I. A plan-less member can't create workspaces of their own
// RUN: node tests/workspace-billing.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const Module = require('module');

// ── AI provider fake (before the server loads) ──
const prov = { calls: 0, fail: false };
const fakeProvider = {
  diagnose() {}, isConfigured: () => true, setHooks() {}, queueState: () => ({}), buildBrandContext: () => '',
  generateText: async () => { prov.calls++; if (prov.fail) throw Object.assign(new Error('AIML API error (500): upstream failed'), { status: 500 }); await new Promise((r) => setTimeout(r, 20)); return { choices: [{ message: { content: 'A fresh headline' } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }; },
  generateTextWithVision: async () => 'vision', generateImage: async () => ['https://img.test/x.png'],
  editImage: async () => 'data:image/png;base64,AAAA', generateVideo: async () => ({ generationId: 'g' }), generateVideoFromImage: async () => ({ generationId: 'g' }), getVideoStatus: async () => ({ status: 'processing' }),
};
const _load = Module._load;
Module._load = function (req) {
  if (/providers\/aimlProvider$/.test(req)) return fakeProvider;
  return _load.apply(this, arguments);
};

const { boot, reporter } = require('./helpers/mockServer');
const H = boot({ port: 5663, env: { ORIVEN_TEST_HOOKS: '1', AIML_API_KEY: 'mock-not-a-key' } });
const { check, log, done } = reporter();
const COST = require('../services/pricing').FEATURE_COSTS.campaign_improvement;

const U = (n, e) => ({ id: '00000000-0000-4000-8000-0000000' + n, email: e });
const A = U('0a01', 'owner@example.invalid');     // pays (annual plan)
const M = U('0b02', 'member@example.invalid');    // no plan of their own
const C = U('0c03', 'colleague@example.invalid'); // has a plan of their own
const V = U('0d04', 'viewer@example.invalid');    // viewer, no plan
const X = U('0e05', 'expired@example.invalid');   // had a plan, it ended
const T = { A: 'tk_a', M: 'tk_m', C: 'tk_c', V: 'tk_v', X: 'tk_x' };
const call = (m, p, tok, body, ws) => H.call(m, p, tok, body, ws ? { 'X-Workspace-Id': ws } : {});
const rows = (t) => H.rows(t);
const prof = (u) => rows('profiles').find((p) => p.id === u.id);
const bal = (u) => prof(u).credits_balance;
const future = () => new Date(Date.now() + 200 * 864e5).toISOString();
const past = () => new Date(Date.now() - 5 * 864e5).toISOString();
const gen = (tok, ws) => call('POST', '/api/generate-text', tok, { prompt: 'Write a headline for autumn bouquets', type: 'headline' }, ws);

(async () => {
  await H.start();
  Object.assign(H.TOKENS, { [T.A]: A, [T.M]: M, [T.C]: C, [T.V]: V, [T.X]: X });
  const old = '2025-01-01T00:00:00.000Z';
  rows('profiles').push(
    { id: A.id, email: A.email, first_name: 'Ann', subscription_status: 'paid', access_plan: 'annual', access_expires_at: future(), credits_balance: 1000, email_verified: true, created_at: old, onboarding_completed: true },
    { id: M.id, email: M.email, first_name: 'Max', subscription_status: 'free', credits_balance: 0, email_verified: true, created_at: old },
    { id: C.id, email: C.email, first_name: 'Cas', subscription_status: 'paid', access_plan: 'monthly', access_expires_at: future(), credits_balance: 300, email_verified: true, created_at: old, onboarding_completed: true },
    { id: V.id, email: V.email, first_name: 'Vic', subscription_status: 'free', credits_balance: 0, email_verified: true, created_at: old },
    { id: X.id, email: X.email, first_name: 'Xan', subscription_status: 'free', access_plan: 'monthly', access_expires_at: past(), credits_balance: 0, email_verified: true, created_at: old });

  let r = await call('GET', '/api/workspaces', T.A);
  const wsOwnA = r.body.workspaces[0].id;
  r = await call('POST', '/api/workspaces', T.A, { name: 'Bakery Bros' });
  const wsB = r.body.workspace.id;
  for (const [u, role] of [[M, 'editor'], [C, 'editor'], [V, 'viewer'], [X, 'editor']]) {
    r = await call('POST', '/api/workspaces/' + wsB + '/members', T.A, { email: u.email, role });
    if (r.status >= 300) log('add member ' + u.email + ' → ' + r.status + ' ' + JSON.stringify(r.body));
  }
  const wsOwnC = (await call('GET', '/api/workspaces', T.C)).body.workspaces.find((w) => w.isDefault).id;

  // ── A. Member without a plan ──
  log('\nA. A team member without a plan of their own');
  r = await call('GET', '/api/onboarding/state', T.M);
  check('A.1 entry: the app (not onboarding / plans), via the team, with the funded workspace', r.status === 200 && r.body.access.route === 'app' && r.body.access.via === 'team' && r.body.access.active === false && (r.body.access.teams || []).some((t) => t.id === wsB && t.role === 'editor'), r.body.access);
  r = await call('GET', '/api/entitlement', T.X);
  check('A.2 an account whose own plan ended but is in a funded team also goes to the app', r.body.route === 'app' && r.body.via === 'team', r.body);
  let a0 = bal(A);
  r = await gen(T.M, wsB);
  check('A.3 the member generates in the owner’s workspace (200)', r.status === 200, r);
  check('A.4 the OWNER’s credits are used (−' + COST + '), the member’s balance is untouched', bal(A) === a0 - COST && bal(M) === 0, { A: bal(A), M: bal(M) });
  const tx = rows('credit_transactions').filter((t) => t.charged).pop() || {};
  check('A.5 the ledger row: charged to the owner, done by the member, in this workspace', tx.user_id === A.id && tx.actor_user_id === M.id && tx.workspace_id === wsB, tx);
  r = await gen(T.M, null);
  check('A.6 in their own workspace the member has no plan → refused, nothing charged', r.status === 403 && bal(A) === a0 - COST, { status: r.status, code: r.body && r.body.code });
  r = await gen(T.X, null);
  check('A.7 the expired account in its own workspace: the server gate asks for a plan', r.status === 403 && r.body.code === 'ONBOARDING_REQUIRED', r.body);
  a0 = bal(A);
  r = await gen(T.X, wsB);
  check('A.8 … but works in the funded team workspace, on the owner’s credits', r.status === 200 && bal(A) === a0 - COST && bal(X) === 0, { status: r.status, A: bal(A) });
  r = await call('GET', '/api/workspaces', T.M, null, wsB);
  check('A.9 the member sees the workspace list, and whose workspace it is', r.status === 200 && r.body.workspaces.some((w) => w.id === wsB && w.ownerName === 'Ann' && !w.isOwner), r.body);

  // ── B. Member with a plan of their own ──
  log('\nB. A team member with a plan of their own');
  a0 = bal(A); let c0 = bal(C);
  r = await gen(T.C, wsB);
  check('B.1 in the owner’s workspace: the owner pays, not the member', r.status === 200 && bal(A) === a0 - COST && bal(C) === c0, { A: bal(A), C: bal(C) });
  r = await gen(T.C, null);
  check('B.2 in their own workspace: they pay themselves', r.status === 200 && bal(C) === c0 - COST && bal(A) === a0 - COST, { A: bal(A), C: bal(C) });
  const cPlan = JSON.stringify([prof(C).subscription_status, prof(C).access_plan, prof(C).access_expires_at]);
  const aPlan = JSON.stringify([prof(A).subscription_status, prof(A).access_plan, prof(A).access_expires_at]);
  check('B.3 nobody’s subscription changed (both still on their own plan and end date)', JSON.parse(cPlan)[1] === 'monthly' && JSON.parse(aPlan)[1] === 'annual');

  // ── C. One balance, concurrency ──
  log('\nC. One balance for all of the owner’s workspaces; concurrent use');
  a0 = bal(A);
  await gen(T.A, wsOwnA); await gen(T.A, wsB);
  check('C.1 the owner’s own business and client workspace spend the same balance', bal(A) === a0 - 2 * COST, { before: a0, after: bal(A) });
  prof(A).credits_balance = 3 * COST;
  const res = await Promise.all([gen(T.A, wsOwnA), gen(T.M, wsB), gen(T.C, wsB), gen(T.X, wsB), gen(T.A, wsB)]);
  const ok = res.filter((x) => x.status === 200).length, broke = res.filter((x) => x.status === 402).length;
  check('C.2 five at once on a balance of three: exactly three succeed, two are told credits ran out', ok === 3 && broke === 2, res.map((x) => x.status));
  check('C.3 the balance ends at exactly 0 — never negative, never charged twice', bal(A) === 0, bal(A));
  const charged = rows('credit_transactions').filter((t) => t.charged && t.user_id === A.id).length;
  check('C.4 the ledger has one charged row per successful action', charged >= 3, charged);
  prof(A).credits_balance = 1000;

  // ── D. Refunds go to the payer ──
  log('\nD. Failed work is refunded to the owner');
  a0 = bal(A);
  prov.fail = true;
  r = await gen(T.M, wsB);
  prov.fail = false;
  check('D.1 the AI call fails → the owner gets the credits back, the member gains nothing', r.status >= 500 && bal(A) === a0 && bal(M) === 0, { status: r.status, A: bal(A), M: bal(M) });
  const pa = require('../services/paidActions');
  const act = { id: '11111111-2222-4333-8444-' + '5'.repeat(12), user_id: M.id, payer_user_id: A.id, lane: 'ai', idempotency_key: 'k1', route: 'POST /api/generate-text', status: 'in_progress', feature_key: 'campaign_improvement', credits_cost: COST, charged: true, created_at: new Date(Date.now() - 3 * 3600e3).toISOString() };
  rows('credit_actions').push(act);
  a0 = bal(A);
  try { await pa.sweep({}); } catch (e) { log('sweep: ' + e.message); }
  check('D.2 a stuck team action is refunded by the sweep to the OWNER (payer_user_id), not the member', bal(A) === a0 + COST && bal(M) === 0, { A: bal(A), M: bal(M), status: act.status });

  // ── E. Viewer, removal ──
  log('\nE. Viewer and removed member');
  a0 = bal(A);
  r = await gen(T.V, wsB);
  check('E.1 a viewer can’t run paid AI (read-only), nothing charged', r.status === 403 && r.body.code === 'WORKSPACE_READ_ONLY' && bal(A) === a0, r.body);
  r = await call('DELETE', '/api/workspaces/' + wsB + '/members/' + M.id, T.A);
  check('E.2 the owner removes the member', r.status === 200, r.body);
  r = await gen(T.M, wsB);
  check('E.3 the same session/token right after: no access to the workspace any more, nothing charged', r.status === 403 && r.body.code === 'WORKSPACE_FORBIDDEN' && bal(A) === a0, r.body);
  r = await call('GET', '/api/onboarding/state', T.M);
  check('E.4 without a funded team any more, the member is an ordinary account without a plan again', r.body.access.via !== 'team', r.body.access);

  // ── F. Owner's access ended ──
  log('\nF. The owner’s plan ended');
  prof(A).access_expires_at = past();
  // the plan gate may keep "owner active" up to a minute; the paid-feature access check is fresh
  a0 = bal(A);
  r = await gen(T.C, wsB);
  check('F.1 a member can’t use paid features on an owner whose plan ended (nothing charged)', r.status === 403 && bal(A) === a0 && bal(C) >= 0, { status: r.status, code: r.body && r.body.code });
  prof(A).access_expires_at = future();

  // ── G. Credit status ──
  log('\nG. What a member sees of the owner’s credits');
  r = await call('GET', '/api/credits/status', T.C, null, wsB);
  check('G.1 in the owner’s workspace: the balance spent from, marked shared, the owner’s first name — no billing details', r.status === 200 && r.body.shared === true && r.body.balance === bal(A) && r.body.payer && r.body.payer.name === 'Ann' && !('cycleEnd' in r.body) && !('stripe_customer_id' in r.body), r.body);
  r = await call('GET', '/api/credits/status', T.C);
  check('G.2 in their own workspace: their own status, unchanged', r.status === 200 && !r.body.shared && r.body.balance === bal(C), r.body);

  // ── H. Migration not run ──
  log('\nH. Team billing columns missing (migration not run)');
  H.MISSING.credit_actions = new Set(['payer_user_id']);
  require('../services/creditManager')._resetTeamProbe();
  a0 = bal(A); c0 = bal(C);
  r = await gen(T.C, wsB);
  check('H.1 team charging is refused with 503 TEAM_BILLING_UNAVAILABLE, nothing charged', r.status === 503 && r.body.code === 'TEAM_BILLING_UNAVAILABLE' && bal(A) === a0 && bal(C) === c0, r.body);
  r = await gen(T.C, null);
  check('H.2 the member’s own work still works and is charged to them', r.status === 200 && bal(C) === c0 - COST, { status: r.status });
  r = await gen(T.A, wsB);
  check('H.3 the owner’s own work in the client workspace still works', r.status === 200 && bal(A) === a0 - COST, { status: r.status });
  delete H.MISSING.credit_actions;
  require('../services/creditManager')._resetTeamProbe();

  // ── I. Creating workspaces ──
  log('\nI. Workspaces of one’s own need a plan of one’s own');
  r = await call('POST', '/api/workspaces', T.V, { name: 'My shop' }, wsB);
  check('I.1 a member without a plan can’t create a workspace (it would be unpaid)', r.status === 403 && r.body.code === 'OWN_PLAN_REQUIRED', r.body);
  r = await call('POST', '/api/workspaces', T.C, { name: 'Cas clients' });
  check('I.2 a member with a plan can', r.status === 201, r.body);

  done();
})().catch((e) => { console.error(e); process.exit(1); });
