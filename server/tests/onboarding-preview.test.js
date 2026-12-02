// ════════════════════════════════════════════════════════════════
// Conversion funnel changes (2026-12), end to end against the REAL server.js:
//
//   A. Sign-up with email + password only (names optional), signup_failed
//   B. Free plan preview before payment: needs complete answers, honest
//      prompt, cached per answers, at most MAX_PREVIEWS, no credits, no plan
//      written, stays separate from the full plan after payment
//   C. Agent recommendation from the owner's own answers (rules, no AI)
//   D. Changing the assistant later (PUT /api/agent { change: true }) — only
//      the signed-in account; the first-choice path still refuses a change
//   E. Funnel events recorded on real actions only, without personal data
//
// Faked: Supabase (in memory), the AI provider. No network, no real users.
// RUN: node tests/onboarding-preview.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const path = require('path');
const { boot, reporter } = require('./helpers/mockServer');
const AIML = 'http://aiml.mock.invalid';
const H = boot({ port: 5641, env: { AIML_BASE_OVERRIDE: AIML } });
const { check, log, done } = reporter();

const NEW = new Date().toISOString();
const prof = (id) => H.rows('profiles').find((p) => p.id === id);
const sess = (id) => H.rows('onboarding_sessions').find((r) => r.user_id === id);
const events = (name, uid) => H.rows('events').filter((e) => e.event_name === name && (uid === undefined || e.user_id === uid));
function user(id, extra) {
  H.rows('profiles').push(Object.assign({ id, subscription_status: 'free', created_at: NEW, credits_balance: 0, onboarding_completed: false, access_expires_at: null, preferences: {} }, extra || {}));
  H.TOKENS['tok_' + id] = { id, email: id + '@example.invalid', created_at: NEW };
  return 'tok_' + id;
}
const ANSWERS = {
  business: { name: 'Bloom & Wick', industry: 'Retail & e-commerce', offer: 'Hand-poured soy candles and candle workshops', area: 'Utrecht, Netherlands' },
  audience: { type: 'b2c', ideal: 'Gift shoppers aged 25–45', location: 'regional', problem: 'Finding a gift that feels personal' },
  offer: { main: 'Soy candles', different: 'Poured by hand in our own studio', price: 'premium' },
  goals: { primary: 'sales', success: '50 online orders a month' },
  marketing: { channels: ['instagram'], challenge: 'ad_costs', paidAds: 'no' },
  budget: { budget: '250_500', time: '2_5', team: 'me' },
};
const PREVIEW = {
  summary: 'Use Meta to reach gift shoppers in Utrecht and keep costs low with small tests.', business: 'Bloom & Wick sells hand-poured soy candles.',
  audience: 'Gift shoppers aged 25–45 in the Utrecht region.', objective: '50 online orders a month, measured as orders from ads.',
  channels: [{ channel: 'Meta', why: 'Visual product for gift shoppers' }, { channel: 'Google', why: 'People search for gifts' }, { channel: 'Facebook Groups', why: 'not a platform' }, { channel: 'TikTok', why: 'over the limit' }],
  budget: 'Start with €150 a month split over two small tests.', first_steps: ['Connect Meta Ads', 'Create two gift ads'],
  assumptions: ['Most orders come from the website'], missing: ['Competitors', 'Average order value'],
};
const AI = { calls: [], mode: 'ok' };
const jres = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
H.net.handler = async (u, opts) => {
  if (!u.startsWith(AIML)) return null;
  let body = {}; try { body = JSON.parse(opts.body); } catch (_) {}
  const sys = (body.messages && body.messages[0] && body.messages[0].content) || '';
  AI.calls.push({ sys, user: body.messages && body.messages[1] && body.messages[1].content, max_tokens: body.max_tokens });
  if (AI.mode === 'cut') return jres(200, { model: 'm', choices: [{ message: { content: '{"summary":"half' }, finish_reason: 'length' }], usage: {} });
  return jres(200, { model: 'm', choices: [{ message: { content: JSON.stringify(PREVIEW) }, finish_reason: 'stop' }], usage: { prompt_tokens: 500, completion_tokens: 300 } });
};

(async () => {
  await H.start();
  const { call } = H;
  const flow = require(path.join(H.SERVER_DIR, 'services', 'onboardingFlow'));
  const agents = require(path.join(H.SERVER_DIR, 'services', 'agents'));

  // ── A. Sign-up ───────────────────────────────────────────────────
  log('\nA. Sign-up with email + password');
  const accounts = require(path.join(H.SERVER_DIR, 'services', 'accounts'));
  let v = accounts.validateSignup({ email: 'new.person@example.invalid', password: 'secret12' });
  check('A1 email + password is a valid sign-up (no first or last name needed)', !v.error && v.value.firstName === '' && v.value.lastName === '', v);
  v = accounts.validateSignup({ email: 'x@example.invalid', password: 'secret12', firstName: 'x'.repeat(81) });
  check('A2 a name that is given still has its length limit', v.field === 'firstName');
  v = accounts.validateSignup({ email: 'not-an-email', password: 'secret12' });
  check('A3 invalid email → field error', v.field === 'email');
  v = accounts.validateSignup({ email: 'x@example.invalid', password: '123' });
  check('A4 short password → field error with the requirement', v.field === 'password' && /6 characters/.test(v.error));
  const before = events('signup_failed').length;
  let r = await call('POST', '/api/signup', null, { email: 'bad', password: 'secret12' });
  const ev = events('signup_failed').slice(before);
  check('A5 a rejected sign-up records signup_failed with the reason only (no address, no input)', r.status === 400 && ev.length === 1 && !JSON.stringify(ev[0]).includes('bad"') && ev[0].props && ev[0].props.reason && !ev[0].user_id, ev);

  // ── B. Preview ───────────────────────────────────────────────────
  log('\nB. Free plan preview before payment');
  const T = user('pv1');
  r = await call('GET', '/api/onboarding/session', T);
  check('B0 a new session carries an empty preview view with a recommendation', r.status === 200 && r.body.session.preview && r.body.session.preview.preview === null && r.body.session.preview.left === flow.MAX_PREVIEWS, r.body.session && r.body.session.preview);
  r = await call('POST', '/api/onboarding/preview', T, {});
  check('B1 incomplete answers → 400 ANSWERS_INCOMPLETE, no AI call', r.status === 400 && r.body.code === 'ANSWERS_INCOMPLETE' && AI.calls.length === 0, r.body);
  await call('PUT', '/api/onboarding/session', T, { step: 'business', answers: ANSWERS });
  r = await call('POST', '/api/onboarding/preview', null, {});
  check('B2 without a token → 401', r.status === 401);
  r = await call('POST', '/api/onboarding/preview', T, {});
  const p = r.body.preview || {};
  check('B3 complete answers → a preview with summary, channels and first steps', r.status === 200 && p.preview && /Meta/.test(p.preview.summary) && p.preview.first_steps.length === 2, r.body);
  check('B4 channels: only real ad platforms, at most the derived maximum (2 here)', p.preview && p.preview.channels.map((c) => c.channel).join(',') === 'Meta,Google', p.preview && p.preview.channels);
  check('B5 assumptions and missing information are kept and shown', p.preview && p.preview.assumptions.length === 1 && p.preview.missing.join('|') === 'Competitors|Average order value');
  const sys = AI.calls[0] && AI.calls[0].sys || '';
  check('B6 the prompt forbids invented facts and claimed research, and asks for assumptions/missing', /Never invent facts/.test(sys) && /No research has been done yet/.test(sys) && /"assumptions"/.test(sys) && /"missing"/.test(sys));
  check('B7 the prompt input is the owner’s own answers (labelled by source), nothing else', /Bloom & Wick/.test(AI.calls[0].user) && /"source":"user"/.test(AI.calls[0].user));
  check('B8 no credits used, no plan written, payment still required', prof('pv1').credits_balance === 0 && sess('pv1').plan_status === 'none' && !sess('pv1').plan && !sess('pv1').unlocked_at);
  r = await call('POST', '/api/onboarding/preview', T, {});
  check('B9 asking again with the same answers → the stored preview, no new AI call', r.status === 200 && AI.calls.length === 1 && r.body.preview.current === true);
  r = await call('GET', '/api/onboarding/session', T);
  check('B10 the session (resume) carries the preview', r.body.session.preview.preview && r.body.session.preview.preview.summary === p.preview.summary);
  check('B11 funnel: marketing_plan_generation_started and _completed (kind preview), once each', events('marketing_plan_generation_started', 'pv1').length === 1 && events('marketing_plan_generation_completed', 'pv1').length === 1);
  await call('PUT', '/api/onboarding/session', T, { answers: { goals: { success: '80 online orders a month' } } });
  r = await call('GET', '/api/onboarding/session', T);
  check('B12 after an answer changes, the preview is marked out of date', r.body.session.preview.current === false);
  r = await call('POST', '/api/onboarding/preview', T, { regenerate: true });
  check('B13 regenerate → a new AI call', r.status === 200 && AI.calls.length === 2 && r.body.preview.left === flow.MAX_PREVIEWS - 2);
  AI.mode = 'cut';
  r = await call('POST', '/api/onboarding/preview', T, { regenerate: true });
  check('B14 a cut-off answer → 502 PREVIEW_FAILED, the earlier preview is kept', r.status === 502 && r.body.code === 'PREVIEW_FAILED' && sess('pv1').analysis.preview.preview.summary === PREVIEW.summary, r.body);
  AI.mode = 'ok';
  r = await call('POST', '/api/onboarding/preview', T, { regenerate: true });
  check('B15 after the limit (3 calls): the last preview is returned, no AI call', r.status === 200 && AI.calls.length === 3 && r.body.preview.left === 0 && !!r.body.preview.preview, { calls: AI.calls.length, body: r.body });
  const U = user('pv2');
  sess('pv2') || H.rows('onboarding_sessions');
  await call('GET', '/api/onboarding/session', U);
  await call('PUT', '/api/onboarding/session', U, { answers: ANSWERS });
  sess('pv2').plan_status = 'ready';
  r = await call('POST', '/api/onboarding/preview', U, {});
  check('B16 once the full plan exists or is being written → 409 PLAN_EXISTS, no AI call', r.status === 409 && r.body.code === 'PLAN_EXISTS' && AI.calls.length === 3);

  // ── C. Recommendation ────────────────────────────────────────────
  log('\nC. Agent recommendation');
  check('C1 challenge "advertising costs too much" → Metric, with the answer that decided it', JSON.stringify(flow.recommendAgent(ANSWERS)) === JSON.stringify({ id: 'metric', basis: 'challenge', answer: 'Advertising costs too much' }));
  check('C2 no challenge rule → the primary goal decides (launch → Scout)', flow.recommendAgent({ goals: { primary: 'launch' } }).id === 'scout');
  check('C3 nothing to go on → Vector, basis default', flow.recommendAgent({}).id === 'vector' && flow.recommendAgent({}).basis === 'default');
  check('C4 every recommendation is one of the six assistants', ['ad_costs', 'time', 'what_to_post', 'inconsistent', 'visibility', 'no_strategy', 'leads', 'sales'].every((c) => agents.isAgentId(flow.recommendAgent({ marketing: { challenge: c } }).id)));

  // ── D. Changing the assistant ────────────────────────────────────
  log('\nD. Changing the assistant later');
  const D1 = user('ag1', { preferences: { assistant: 'momentum', theme: 'dark' } });
  user('ag2', { preferences: { assistant: 'scout' } });
  r = await call('PUT', '/api/agent', D1, { agentId: 'nova' });
  check('D1 the first-choice path still refuses a different assistant (409)', r.status === 409 && prof('ag1').preferences.assistant === 'momentum');
  r = await call('PUT', '/api/agent', D1, { agentId: 'nova', change: true });
  check('D2 change: true switches to Nova; other preferences kept', r.status === 200 && r.body.agent.id === 'nova' && prof('ag1').preferences.assistant === 'nova' && prof('ag1').preferences.theme === 'dark', r.body);
  r = await call('GET', '/api/agent', D1);
  check('D3 the next sign-in reads Nova from the account', r.status === 200 && r.body.agent.id === 'nova' && r.body.assigned === true);
  check('D4 the other account keeps its own assistant (Scout)', prof('ag2').preferences.assistant === 'scout');
  r = await call('PUT', '/api/agent', D1, { agentId: 'internal-bot', change: true });
  check('D5 only the six customer assistants can be chosen (400)', r.status === 400 && prof('ag1').preferences.assistant === 'nova');
  r = await call('PUT', '/api/agent', null, { agentId: 'nova', change: true });
  check('D6 without a token → 401', r.status === 401);
  check('D7 funnel: agent_selection_completed recorded for the change (source settings)', events('agent_selection_completed', 'ag1').some((e) => e.props && e.props.source === 'settings'));

  // ── E. Events ────────────────────────────────────────────────────
  log('\nE. Funnel events');
  const E = user('ev1');
  await call('GET', '/api/onboarding/session', E);
  await call('PUT', '/api/onboarding/session', E, { step: 'business' });
  await call('PUT', '/api/onboarding/session', E, { step: 'business-industry', answers: { business: { name: 'Shop' } } });
  await call('PUT', '/api/onboarding/session', E, { answers: { business: { industry: 'Retail' } } });
  check('E1 onboarding_started once, when leaving the welcome screen', events('onboarding_started', 'ev1').length === 1);
  check('E2 business_profile_started once, on the first saved answer', events('business_profile_started', 'ev1').length === 1);
  check('E3 business_profile_completed not yet (answers missing)', events('business_profile_completed', 'ev1').length === 0);
  await call('PUT', '/api/onboarding/session', E, { answers: ANSWERS });
  check('E4 business_profile_completed when the last required answer is saved', events('business_profile_completed', 'ev1').length === 1);
  r = await call('POST', '/api/events', null, { event: 'hero_get_started_click', sessionId: 'sess_abcdefgh' });
  check('E5 website clicks are accepted before sign-in (hero_get_started_click)', r.status === 204 && events('hero_get_started_click').length === 1);
  r = await call('POST', '/api/events', null, { event: 'dashboard_opened' });
  check('E6 app events need a signed-in user (dashboard_opened anonymous → 401)', r.status === 401);
  r = await call('POST', '/api/events', null, { event: 'payment_completed' });
  check('E7 server-only events can’t be sent by a browser (400)', r.status === 400);
  r = await call('POST', '/api/events', E, { event: 'dashboard_opened', props: { email: 'leak@example.invalid', source: 'app' } });
  const dash = events('dashboard_opened', 'ev1')[0];
  check('E8 props are filtered to the allowed keys (no email stored)', r.status === 204 && dash && !JSON.stringify(dash.props || {}).includes('leak') && dash.props.source === 'app', dash);

  await done();
})();
