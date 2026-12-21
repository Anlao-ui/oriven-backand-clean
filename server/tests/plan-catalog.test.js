// ════════════════════════════════════════════════════════════════
// services/planCatalog.js: every Marketing Plan action says how it happens
// (in CAMO / prepared for you / through your ad account), what you
// need before you start and what exists when it's done — and the browser
// gets those fields with each plan (clientCatalog). The labels must be
// honest: audiences and campaign drafts are prepared in CAMO; launching
// and anything on live campaigns goes through the connected ad account.
// Pure module test: no server, no network, no database.
// RUN: node tests/plan-catalog.test.js   (from oriven-backend/server)
// ════════════════════════════════════════════════════════════════
const path = require('path');
const C = require(path.join(__dirname, '..', 'services', 'planCatalog'));
let pass = 0, fail = 0;
const check = (name, ok, info) => { ok ? pass++ : fail++; console.log((ok ? '  PASS — ' : '  FAIL — ') + name + (ok || info === undefined ? '' : ' | ' + JSON.stringify(info).slice(0, 400))); };

const ids = Object.keys(C.ACTIONS);
check('every action has a mode (done / prepared / platform), what it needs and its result', ids.every((id) => ['done', 'prepared', 'platform'].includes(C.ACTIONS[id].mode) && C.ACTIONS[id].needs.length > 10 && C.ACTIONS[id].result.length > 10), ids.filter((id) => !C.ACTIONS[id].mode));
const cc = C.clientCatalog();
check('the browser catalogue carries mode, needs and result for every action (same values)', ids.every((id) => cc[id].mode === C.ACTIONS[id].mode && cc[id].needs === C.ACTIONS[id].needs && cc[id].result === C.ACTIONS[id].result));
check('…and still its page, button, stage and verification kind', ids.every((id) => cc[id].page && cc[id].button && cc[id].stage && ['auto', 'manual'].includes(cc[id].verify)));
check('honest: building an audience and a campaign are prepared in CAMO, not created in the ad account', C.ACTIONS.build_audience.mode === 'prepared' && C.ACTIONS.build_campaign.mode === 'prepared' && /set up in the platform/.test(C.ACTIONS.build_audience.result));
check('honest: connecting, launching (created paused), automations and campaign results go through the ad account', ['connect_platform', 'launch_campaign', 'create_automation', 'review_campaigns', 'compare_campaigns', 'optimise_campaigns'].every((id) => C.ACTIONS[id].mode === 'platform') && /paused/.test(C.ACTIONS.launch_campaign.result));
check('research, content and setup happen in CAMO', ['research_market', 'analyze_competitors', 'create_image', 'create_video', 'test_creatives', 'complete_business'].every((id) => C.ACTIONS[id].mode === 'done'));
check('nothing claims a guaranteed outcome', ids.every((id) => !/guarantee|will increase|more sales|higher roas|best results/i.test(C.ACTIONS[id].result + ' ' + C.ACTIONS[id].needs)));
// "Connect an ad platform": one task per platform, each done by its own connection.
const flow = require(path.join(__dirname, '..', 'services', 'onboardingFlow'));
const CP = 'connect_platform';
const plan = { roadmap: [
  { phase: 'Week 1', tasks: [{ title: 'Connect Meta and Google Search to CAMO', what: 'x', why: 'w', action: CP }, { title: 'Review your insights', action: 'review_insights' }] },
  { phase: 'Week 2', tasks: [{ title: 'Connect Google Ads and Meta Ads Manager to CAMO', action: CP }, { title: 'Review your plan', action: 'review_plan' }] },
] };
const stored = JSON.stringify(plan);
const steps = (pl, f, done) => flow.planSteps(pl, '2026-12-01T00:00:00Z', done || {}, f || {}).phases.flatMap((x) => x.steps);
const g = steps(plan, { 'integration:': 1, 'integration:google_ads': 1 }, { 'p1-a2': '2026-12-02T00:00:00Z' });
check('a stored task naming two platforms shows as one task per platform, asked once per plan', JSON.stringify(g.map((x) => x.step)) === JSON.stringify(['Connect Google Ads', 'Review your insights', 'Review your plan'].toSpliced(1, 0, 'Connect Meta')), g.map((x) => x.step));
check('…only the connected platform is done; the other stays open', g[0].done === true && g[1].done === false);
check('…other tasks keep their id, so a tick by hand stays', g[2].id === 'p1-a2' && g[2].done === true && g[3].id === 'p2-a2' && new Set(g.map((x) => x.id)).size === g.length, g.map((x) => x.id));
check('…the plan page and Progress use the same ids; the stored plan is unchanged', JSON.stringify(C.expandRoadmap(plan.roadmap).flatMap((x) => x.tasks.map((t) => t.id))) === JSON.stringify(g.map((x) => x.id)) && JSON.stringify(plan) === stored);
const one = (title, f, what) => steps({ roadmap: [{ phase: 'W', tasks: [{ title, what, action: CP }] }] }, f);
check('a task for one platform keeps its own words and needs that platform', one('Connect Meta Ads', { 'integration:': 1, 'integration:google_ads': 1 })[0].done === false && one('Connect Meta Ads', { 'integration:': 1, 'integration:meta_ads': 1 })[0].done === true && one('Connect Meta Ads')[0].step === 'Connect Meta Ads');
check('a task that names no platform is done by any; a choice ("Google or Meta") by either', one('Connect your ad account', { 'integration:': 1, 'integration:tiktok_ads': 1 })[0].done && one('Connect Google or Meta', { 'integration:': 1, 'integration:meta_ads': 1 }).length === 1 && one('Connect Google or Meta', { 'integration:': 1, 'integration:meta_ads': 1 })[0].done && !one('Connect Google or Meta', { 'integration:': 1, 'integration:tiktok_ads': 1 })[0].done);
check('new plans are told to write one connect task per platform', /one task per platform/.test(flow.planPrompt({}, 'vector', 2, flow.HORIZONS.monthly).system));
console.log(`\n${pass + fail} checks run, ${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
