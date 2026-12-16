// ════════════════════════════════════════════════════════════════
// GET /api/report.pdf — a workspace's advertising report (2026-12).
// The REAL server.js; Supabase and the ad platforms are mocked
// (tests/helpers/mockServer.js), every other host blocked. No network, no
// real accounts. The PDF's figures are checked through the same functions
// the route uses (services/workspaceReport.js) and the file itself by its
// header, page count and size.
// RUN: node tests/workspace-report.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const path = require('path');
const { boot, reporter } = require('./helpers/mockServer');
const H = boot({ port: 5688, env: { SNAPCHAT_CLIENT_ID: 'snap-client-id', SNAPCHAT_CLIENT_SECRET: 'snap-secret-value' } });
const { check, log, done } = reporter();
const R = require(path.join(H.SERVER_DIR, 'services', 'workspaceReport'));
const PDF = require(path.join(H.SERVER_DIR, 'services', 'workspaceReportPdf'));
const TEXT = require(path.join(H.SERVER_DIR, 'services', 'workspaceReportText'));
const WSC = require(path.join(H.SERVER_DIR, 'services', 'workspaceContext'));
const U = { id: '00000000-0000-4000-8000-0000000a5e88', email: 'report@example.invalid' };
const X = { id: '00000000-0000-4000-8000-0000000b5e88', email: 'stranger@example.invalid' };
const N = { id: '00000000-0000-4000-8000-0000000c5e88', email: 'noplan@example.invalid' };
const TU = 'tok_report', TX = 'tok_report_x';
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
const near = (a, b) => Math.abs(a - b) < 0.005;
let seen = [], metaDown = false;
const P = R.period('last_month');
// Meta names one purchase three times: 2 purchases of 84.00 in all.
const buy = (n, v) => ({ actions: ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase'].map((k) => ({ action_type: k, value: String(n) })), action_values: ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase'].map((k) => ({ action_type: k, value: String(v) })) });

H.net.handler = async (url) => {
  const u = new URL(url); seen.push(u.host + decodeURIComponent(u.pathname + u.search));
  if (u.host === 'graph.facebook.com') {
    if (metaDown) return json({ error: { message: 'Service temporarily unavailable', code: 2 } }, 500);
    const acct = (/act_(\d+)/.exec(u.pathname) || [])[1], f = acct === '222' ? 2 : 1;
    if (!/\/insights$/.test(u.pathname)) return json({ id: 'act_' + acct, currency: 'EUR' });
    if (u.searchParams.get('level') === 'campaign') return json({ data: [Object.assign({ campaign_id: '1', campaign_name: 'Candles', spend: String(30 * f), impressions: '3000', clicks: '90' }, buy(2, 84))] });
    return json({ data: [
      Object.assign({ date_start: P.prev.since, spend: '20', impressions: '1000', clicks: '20' }, buy(1, 40)),
      Object.assign({ date_start: P.since, spend: String(30 * f), impressions: '3000', clicks: '90' }, buy(2, 84)),
      { date_start: P.until, spend: '10', impressions: '1000', clicks: '10' }, // a removed campaign: not in the campaign list
    ] });
  }
  if (u.host === 'business-api.tiktok.com') {
    if (/campaign\/get/.test(u.pathname)) return json({ code: 0, data: { list: [{ campaign_id: '5', campaign_name: 'Spark' }] } });
    if (/advertiser\/info/.test(u.pathname)) return json({ code: 0, data: { list: [{ currency: 'USD' }] } });
    const s = u.searchParams.get('start_date'), m = { spend: '7', impressions: '900', clicks: '30', conversion: '3' };
    return json({ code: 0, data: { list: /stat_time_day/.test(u.searchParams.get('dimensions')) ? [{ dimensions: { stat_time_day: s + ' 00:00:00' }, metrics: m }] : [{ dimensions: { campaign_id: '5' }, metrics: m }] } });
  }
  return null;
};

(async () => {
  log('\nA. Periods end yesterday');
  const at = (d) => new Date(d + 'T12:00:00Z');
  let p = R.period('last_month', at('2027-03-31'));
  check('A1. last month = the calendar month, compared with the one before', p.since === '2027-02-01' && p.until === '2027-02-28' && p.prev.since === '2027-01-01' && p.prev.until === '2027-01-31', p);
  p = R.period('this_month', at('2026-12-16'));
  check('A2. this month runs to yesterday, against the same days of last month', p.until === '2026-12-15' && p.prev.since === '2026-11-01' && p.prev.until === '2026-11-15', p);
  p = R.period('this_month', at('2027-03-31'));
  check('A3. … and never past the end of a shorter month', p.prev.until === '2027-02-28', p);
  check('A4. on the 1st there is no "this month" yet', R.period('this_month', at('2027-03-01')) === null);
  p = R.period('last_30', at('2026-12-16'));
  check('A5. last 30 days: 30 full days, the 30 before as comparison', p.since === '2026-11-16' && p.until === '2026-12-15' && p.prev.since === '2026-10-17' && p.prev.until === '2026-11-15', p);

  log('\nB. Totals');
  const acc = (o) => Object.assign({ status: 'ok', name: 'x', currency: 'EUR', campaigns: [], daily: {} }, o);
  let d = R.build([
    acc({ platform: 'google', cur: { spend: 100, impressions: 1000, clicks: 50, conversions: 5, value: 400 }, prev: null }),
    acc({ platform: 'snapchat', cur: { spend: 60, impressions: 1000, clicks: 10, conversions: null, value: null }, prev: null }),
  ], P);
  const k = d.groups[0].total;
  check('B1. spend counts every account; ROAS, result and cost per conversion only the ones that report it', k.spend === 160 && k.roas === 4 && k.left === 300 && k.cpa === 20 && d.groups[0].prev === null, k);
  d = R.build([acc({ platform: 'meta', cur: { spend: 50, impressions: 10, clicks: 1, conversions: 4, value: 0 }, prev: null })], P);
  check('B2. no purchase value at all → not measured, never a ROAS of 0 or a loss', d.groups[0].total.roas === null && d.groups[0].total.left === null && d.groups[0].total.value === null);
  d = R.build([acc({ platform: 'meta', cur: { spend: 50, impressions: 1, clicks: 1, conversions: 1, value: 9 }, prev: null }), acc({ platform: 'google', currency: 'USD', cur: { spend: 70, impressions: 1, clicks: 1, conversions: 1, value: 9 }, prev: null })], P);
  check('B3. two currencies are never added up', d.groups.length === 2 && d.groups.map((g) => g.currency + g.total.spend).sort().join() === 'EUR50,USD70');
  const keys = (o) => Object.keys(o).sort().join();
  const vars = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  check('B4. all six languages have every text with the same fill-ins', PDF.LANGS.length === 6 && PDF.LANGS.every((l) => keys(TEXT[l]) === keys(TEXT.en) && Object.keys(TEXT.en).every((x) => vars(TEXT[l][x]) === vars(TEXT.en[x]))));

  const quiet = await H.start();
  H.TOKENS[TU] = U; H.TOKENS[TX] = X; H.TOKENS.tok_np = N;
  const ends = new Date(Date.now() + 9 * 864e5).toISOString(), future = new Date(Date.now() + 864e5).toISOString();
  for (const u of [U, X]) H.rows('profiles').push({ id: u.id, email: u.email, subscription_status: 'paid', access_plan: 'monthly', access_expires_at: ends });
  H.rows('integrations').push({ user_id: U.id, provider: 'meta_ads', access_token: 'meta-mock', token_expiry: future, active_ad_account: { account_id: '111', account_name: 'Shop Meta', currency: 'EUR' }, meta_ad_accounts: [{ account_id: '111', account_name: 'Shop Meta', currency: 'EUR' }] });
  H.rows('integrations').push({ user_id: U.id, provider: 'tiktok_ads', access_token: 'tt-mock', refresh_token: 'r', token_expiry: future, active_ad_account: { account_id: '7001', account_name: 'Shop TikTok' } });
  const call = (tok, qs, ws) => H.call('GET', '/api/report.pdf' + (qs || ''), tok, undefined, ws ? { 'X-Workspace-Id': ws } : {});
  const isPdf = (r) => r.status === 200 && /application\/pdf/.test(r.headers.get('content-type')) && String(r.body).startsWith('%PDF-');

  log('\nC. The download');
  let r = await call(null);
  check('C1. no session → 401', r.status === 401);
  r = await call(TU, '?period=forever');
  check('C2. unknown period → 400', r.status === 400 && r.body.code === 'BAD_PERIOD', r.body);
  r = await call(TU, '?period=last_month&lang=nl');
  check('C3. a PDF, as a download named after the workspace and period; nothing missing', isPdf(r) && new RegExp('-ad-report-' + P.since + '-' + P.until + '\\.pdf"').test(r.headers.get('content-disposition')) && r.headers.get('x-report-missing') === '0' && /X-Report-Missing/.test(r.headers.get('access-control-expose-headers')), { s: r.status, b: String(r.body).slice(0, 200) });
  check('C4. only GET requests to the platforms, with the exact dates', seen.some((x) => x.includes('"since":"' + P.prev.since + '","until":"' + P.until + '"')) && seen.some((x) => x.includes('level=campaign') && x.includes('"since":"' + P.since + '"')));
  r = await call(TX);
  check('C5. a workspace without ad accounts → told to connect one, no empty report', r.status === 422 && r.body.code === 'NO_AD_ACCOUNTS', r.body);
  H.rows('profiles').push({ id: N.id, email: N.email, subscription_status: 'free', access_plan: null, access_expires_at: null, onboarding_completed: true });
  r = await call('tok_np');
  check('C6. no paid access → 403', r.status === 403, r.body);

  log('\nD. Every ad account of the workspace, and only that workspace');
  const ws = H.rows('workspaces').find((w) => w.owner_user_id === U.id && w.is_default);
  const m1 = H.rows('ad_accounts').find((a) => a.external_account_id === '111' || a.external_account_id === 'act_111');
  H.rows('ad_accounts').push(Object.assign({}, m1, { id: 'acc-second', external_account_id: m1.external_account_id.replace('111', '222'), name: 'Second Meta' }));
  H.rows('workspace_ad_accounts').push({ workspace_id: ws.id, ad_account_id: 'acc-second', provider: 'meta_ads', is_default: false, settings: {}, linked_at: new Date().toISOString() });
  seen = [];
  r = await call(TU);
  check("D0. naming the own workspace by its id works too (the menu always names it)", isPdf(await call(TU, "", ws.id)));
  check('D1. the second Meta account is read too, not only the default one', isPdf(r) && seen.some((x) => /act_111\/insights/.test(x)) && seen.some((x) => /act_222\/insights/.test(x)), seen.map((x) => x.slice(0, 90)));
  r = await call(TX, '', ws.id);
  check('D2. someone who isn’t a member of the workspace → 403', r.status === 403 && r.body.code === 'WORKSPACE_FORBIDDEN', r.body);

  // The figures behind the file, with the same data and the server's own Meta reader.
  const series = await H.call('GET', '/api/analytics/series?platform=meta&since=' + P.since + '&until=' + P.until, TU);
  const s0 = series.body.series[0];
  check('D3. the app counts a Meta purchase once, also when Meta names it three times', s0.conversions === 2 && s0.conversionValue === 84, s0);
  const E = require(path.join(H.SERVER_DIR, 'routes', 'analyticsExtras'));
  const ex = E._read.meta(buy(2, 84));
  check('D4. … also in the platform metrics', ex.purchases === 2 && ex.purchaseValue === 84, ex);
  const rep = R({ metaFetch: async (pth, tok, q) => (await H.net.handler('https://graph.facebook.com/v1' + pth + '?' + new URLSearchParams(q))).json(), getMetaAccess: async () => ({ accessToken: 't', accountId: 'act_111' }),
    adConnections: { importLegacy: async () => {}, shortOf: () => 'meta', linked: async () => [{ account: { id: 'a', provider: 'meta_ads', name: 'Shop', external_account_id: 'act_111' }, connection: { status: 'active' } }] } });
  d = R.build(await WSC.run({ userId: U.id, workspaceId: ws.id }, () => rep.collect(U, ws.id, P)), P);
  const g = d.groups[0];
  check('D5. totals of this period and the one before, purchases counted once', g.total.spend === 40 && g.total.conversions === 2 && g.total.value === 84 && near(g.total.roas, 2.1) && g.total.left === 44 && g.prev.spend === 20 && g.prev.value === 40, g.total);
  check('D6. spend outside the listed campaigns is shown as a remainder; every day is in the chart', g.campaigns.length === 1 && g.rest === 10 && g.daily.length === Number(P.until.slice(8)) && g.daily[0].spend === 30, { rest: g.rest, n: g.daily.length });

  log('\nE. A platform that doesn’t answer');
  metaDown = true;
  r = await call(TU);
  check('E1. the rest still comes as a PDF, and the missing accounts are counted', isPdf(r) && r.headers.get('x-report-missing') === '2', { s: r.status, m: r.headers.get('x-report-missing') });
  H.rows('workspace_ad_accounts').splice(0, H.rows('workspace_ad_accounts').length, ...H.rows('workspace_ad_accounts').filter((l) => l.provider === 'meta_ads'));
  r = await call(TU);
  check('E2. nothing could be read → an error, not a report full of zeros', r.status === 502 && r.body.code === 'PLATFORM_UNAVAILABLE', r.body);

  check('Z. no outbound network outside the mocked platform APIs', H.net.blocked.length === 0, H.net.blocked);
  if (quiet) [console.log, console.warn, console.error] = quiet;
  done();
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
