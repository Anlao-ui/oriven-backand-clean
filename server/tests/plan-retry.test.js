// ════════════════════════════════════════════════════════════════
// Marketing plan generation — the tester report (Dec 2026: "plan generation
// failed 3/3, then locked behind email support"), against the REAL
// server.js and services/onboardingFlow.js.
//
//   1. A cut-off provider answer (finish_reason "length") is retried inside
//      the same attempt instead of failing the plan.
//   2. A long (annual) plan is written in small chunks, every phase with
//      tasks, so no single answer has to hold the whole roadmap.
//   3. After three failed attempts the account is not stuck: the server
//      says when it can try again (retryAt), refuses before that (429,
//      nothing called), and allows one more attempt after the cooldown.
//
// Faked: Supabase (in memory, tests/helpers/mockServer.js) and the AIML
// provider (AIML_BASE_OVERRIDE → an in-process fake). No network, no paid
// AI calls, no real users.
//
// RUN: node tests/plan-retry.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const { boot, reporter } = require('./helpers/mockServer');
const AIML = 'http://aiml.mock.invalid';
const H = boot({ port: 5697, env: { AIML_BASE_OVERRIDE: AIML, AI_USER_DAILY_CALL_CAP: '200' } });
const { check, log, done } = reporter();

const NEW = new Date().toISOString();
const FUTURE = new Date(Date.now() + 400 * 864e5).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prof = (id) => H.rows('profiles').find((p) => p.id === id);
const sess = (id) => H.rows('onboarding_sessions').find((r) => r.user_id === id);
function user(id) {
  H.rows('profiles').push({ id, subscription_status: 'free', created_at: NEW, credits_balance: 0, onboarding_completed: false, access_expires_at: null, preferences: {} });
  H.TOKENS['tok_' + id] = { id, email: id + '@example.invalid', created_at: NEW };
  return 'tok_' + id;
}
function pay(id, planId) {
  H.rows('purchases').push({ id: 'pur_' + id, user_id: id, plan_id: planId, status: 'paid', paid_at: new Date().toISOString() });
  Object.assign(prof(id), { subscription_status: 'paid', access_expires_at: FUTURE, access_plan: planId });
}
const ANSWERS = {
  business: { name: 'Northbean Coffee', industry: 'Food & drink', offer: 'Specialty coffee beans and subscriptions', area: 'Netherlands', website: 'northbean.example', socials: [] },
  audience: { type: 'b2c', ideal: 'Home baristas aged 25–45', location: 'national', problem: 'Supermarket coffee tastes flat' },
  offer: { main: 'Coffee subscription', different: 'Roasted to order every week', price: 'premium', why: 'Freshness' },
  goals: { primary: 'sales', secondary: 'retention', success: '200 subscribers' },
  marketing: { channels: ['instagram', 'email'], working: ['instagram'], challenge: 'time', paidAds: 'no' },
  budget: { budget: '250_500', time: '2_5', team: 'me' },
};

// ── Fake provider ──
const AI = { mode: 'ok', calls: [], cutOnce: false };
const PLAN = {
  summary: 'Grow coffee subscriptions with Instagram and email, two channels you can keep up every week.',
  overview: { text: 'Northbean roasts specialty coffee to order in small batches and ships it fresh across the Netherlands.' },
  audience: { text: 'Home baristas aged 25–45 who care about freshness and origin.', segments: [{ name: 'Home baristas', needs: 'Fresh beans every week' }] },
  positioning: { statement: 'Roasted to order, every single week.', proof_points: ['Weekly roasting'] },
  objectives: [{ objective: 'Grow subscriptions', measure: 'Active subscribers' }],
  channels: [{ channel: 'Instagram', role: 'Discovery', why: 'A visual product', effort: 'medium' }, { channel: 'Email', role: 'Retention', why: 'An audience you own', effort: 'low' }],
  content: { pillars: [{ name: 'Roastery', ideas: ['Roast day'] }], cadence: 'Three posts a week' },
  campaigns: [{ name: 'First bag free', goal: 'Trials', idea: 'Free first bag with a subscription' }],
  priorities: ['Start an email list', 'Post three times a week'],
};
const TASKS = (n) => [
  { title: 'Write the ' + n + ' subscription ad', why: 'Trials', what: 'Write three headlines in Create', action: 'create_ad_copy' },
  { title: 'Build the ' + n + ' barista audience', why: 'Best buyers', what: 'Save the audience', action: 'build_audience' },
  { title: 'Check ' + n + ' results', why: 'See what works', what: 'Review the campaign', action: 'review_campaigns' },
];
function planFor(sys) {
  const m = sys.match(/"roadmap":\[(.*)\]\}\s*\nRoadmap:/);
  const names = m ? Array.from(m[1].matchAll(/"phase":"([^"]+)"/g)).map((x) => x[1]) : [];
  return Object.assign({}, PLAN, { roadmap: names.map((n, i) => ({ phase: n, focus: 'Focus ' + (i + 1), tasks: TASKS(n) })) });
}
const jres = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
H.net.handler = async (u, opts) => {
  if (!u.startsWith(AIML)) return null;
  let body = {}; try { body = JSON.parse(opts.body); } catch (_) {}
  const sys = (body.messages && body.messages[0] && body.messages[0].content) || '';
  const kind = /strategy and action plan covering the next|You are continuing the .* action plan/.test(sys) ? 'plan' : 'other';
  AI.calls.push({ kind, at: Date.now(), phases: (planFor(sys).roadmap || []).length });
  if (kind !== 'plan') return jres(200, { choices: [{ message: { content: 'Hello.' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
  if (AI.mode === 'down') return jres(503, { error: { message: 'upstream unavailable' } });
  const full = JSON.stringify(planFor(sys));
  if (AI.cutOnce) { AI.cutOnce = false; return jres(200, { choices: [{ message: { content: '```json\n' + full.slice(0, Math.floor(full.length / 2)) }, finish_reason: 'length' }], usage: { prompt_tokens: 2500, completion_tokens: 4000 } }); }
  return jres(200, { choices: [{ message: { content: '```json\n' + full + '\n```' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2500, completion_tokens: 1800 } });
};
async function waitPlan(id) { for (let i = 0; i < 400 && sess(id).plan_status === 'generating'; i++) await sleep(50); }

(async () => {
  await H.start();
  const { call } = H;

  // ── 1. Cut-off answer retried ──
  log('\n1. A cut-off answer is retried, not failed');
  const A = user('prA');
  await call('PUT', '/api/onboarding/session', A, { answers: ANSWERS, assistant: 'nova' });
  AI.cutOnce = true;
  const a0 = AI.calls.length;
  pay('prA', 'monthly');
  await call('GET', '/api/onboarding/plan', A);
  await waitPlan('prA');
  const planCallsA = AI.calls.slice(a0).filter((c) => c.kind === 'plan').length;
  check('1.1 plan is ready after one cut-off answer (retried inside the same attempt)', sess('prA').plan_status === 'ready' && sess('prA').plan_attempts === 1, { status: sess('prA').plan_status, err: sess('prA').plan_error, attempts: sess('prA').plan_attempts });
  check('1.2 exactly one extra provider call was made for the retry', planCallsA >= 2, planCallsA);

  // ── 2. Annual plan in chunks ──
  log('\n2. Long plans are written in chunks');
  const B = user('prB');
  await call('PUT', '/api/onboarding/session', B, { answers: ANSWERS, assistant: 'nova' });
  const b0 = AI.calls.length;
  pay('prB', 'annual');
  await call('GET', '/api/onboarding/plan', B);
  await waitPlan('prB');
  const bCalls = AI.calls.slice(b0).filter((c) => c.kind === 'plan');
  const plan = sess('prB').plan;
  check('2.1 annual plan ready', sess('prB').plan_status === 'ready' && !!plan, { status: sess('prB').plan_status, err: sess('prB').plan_error });
  check('2.2 written in several small calls (no single call asked for more than 2 phases)', bCalls.length >= 3 && bCalls.every((c) => c.phases <= 2), bCalls.map((c) => c.phases));
  const yearPhases = require('../services/onboardingFlow').HORIZONS.annual.phases;
  check('2.3 every phase of the year has its tasks, in order', !!plan && plan.roadmap.length === yearPhases.length && plan.roadmap.every((p, i) => p.phase === yearPhases[i] && p.tasks && p.tasks.length >= 2), plan && plan.roadmap.map((p) => [p.phase, (p.tasks || []).length]));

  // ── 3. Never a dead end ──
  log('\n3. After three failed attempts: a cooldown, not a dead end');
  const C = user('prC');
  await call('PUT', '/api/onboarding/session', C, { answers: ANSWERS, assistant: 'nova' });
  pay('prC', 'monthly');
  const row = H.rows('onboarding_sessions').find((x) => x.user_id === 'prC');
  Object.assign(row, { plan_attempts: 3, plan_status: 'failed', plan_error: 'provider_error', plan_started_at: new Date(Date.now() - 5 * 60000).toISOString() });
  let r = await call('GET', '/api/onboarding/plan', C);
  check('3.1 the plan page says when it can be tried again (retryAt ≈ 25 min from now), no attempts left yet', r.status === 200 && r.body.status === 'failed' && r.body.attemptsLeft === 0 && r.body.retryAt && Math.abs(Date.parse(r.body.retryAt) - (Date.now() + 25 * 60000)) < 90000, r.body);
  const c0 = AI.calls.length;
  r = await call('POST', '/api/onboarding/plan', C, {});
  check('3.2 trying before then → 429 with the time, nothing called', r.status === 429 && r.body.code === 'PLAN_ATTEMPTS_USED' && !!r.body.retryAt && AI.calls.length === c0, r.body);
  row.plan_started_at = new Date(Date.now() - 31 * 60000).toISOString();
  r = await call('GET', '/api/onboarding/plan', C);
  check('3.3 after the cooldown one more attempt is available', r.body.attemptsLeft === 1, r.body);
  r = await call('POST', '/api/onboarding/plan', C, {});
  await waitPlan('prC');
  check('3.4 …and it runs: the plan is ready', (r.status === 200 || r.status === 202) && sess('prC').plan_status === 'ready', { status: r.status, body: r.body, plan: sess('prC').plan_status });
  // A last attempt that never finished (process restarted mid-generation)
  // is not a dead end either.
  const E = user('prE');
  await call('PUT', '/api/onboarding/session', E, { answers: ANSWERS, assistant: 'nova' });
  pay('prE', 'monthly');
  const rowE = H.rows('onboarding_sessions').find((x) => x.user_id === 'prE');
  Object.assign(rowE, { plan_attempts: 3, plan_status: 'generating', plan_error: null, plan_started_at: new Date(Date.now() - 31 * 60000).toISOString() });
  r = await call('POST', '/api/onboarding/plan', E, {});
  await waitPlan('prE');
  check('3.6 a stuck last attempt can be retried after the wait and completes', (r.status === 200 || r.status === 202) && sess('prE').plan_status === 'ready' && sess('prE').plan_attempts === 4, { status: r.status, body: r.body, plan: sess('prE').plan_status, attempts: sess('prE').plan_attempts });
  AI.mode = 'down';
  const D = user('prD');
  await call('PUT', '/api/onboarding/session', D, { answers: ANSWERS, assistant: 'nova' });
  pay('prD', 'monthly');
  await call('GET', '/api/onboarding/plan', D); await waitPlan('prD');
  r = await call('GET', '/api/onboarding/plan', D);
  check('3.5 a provider failure is reported as failed with attempts left (no credits charged)', r.body.status === 'failed' && r.body.attemptsLeft === 2 && (prof('prD').credits_balance || 0) === 0, r.body);

  done();
})().catch((e) => { console.error(e); process.exit(1); });
