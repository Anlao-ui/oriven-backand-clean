// ════════════════════════════════════════════════════════════════
// Workspaces + multiple ad-platform logins (2026-12).
//
// Runs the REAL server.js through tests/helpers/mockServer.js: Supabase is
// an in-memory mock and every outbound request is blocked except a fake
// Meta Graph API (an in-process function — nothing is sent anywhere). The
// fake records which access token and which ad account each request used,
// so the tests can prove a campaign is only ever managed through its own
// account. No real accounts, no real campaigns, no real OAuth.
//
// A. Existing customer: migrated into a default workspace, nothing lost
// B. Client workspaces: create, switch, data separation, strangers refused
// C. Several logins per platform, accounts per workspace
// D. Publishing: the account is chosen explicitly and checked
// E. Campaigns keep their account: pause/resume/edit never use another one
// F. Members: viewer read-only, editor can work, owner-only actions
// G. Billing: credits and subscription stay with the CAMO user
// H. Disconnect one login; archive a workspace
// RUN: node tests/workspaces.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const { boot, reporter } = require('./helpers/mockServer');
const H = boot({ port: 5652, env: { ORIVEN_TEST_HOOKS: '1', ACTIVATION_STEP_TIMEOUT_MS: '400', META_APP_ID: 'meta-app', META_APP_SECRET: 'meta-secret' } });
const { check, log, done } = reporter();

const A = { id: '00000000-0000-4000-8000-0000000a0001', email: 'owner@example.invalid' };
const B = { id: '00000000-0000-4000-8000-0000000b0002', email: 'stranger@example.invalid' };
const C = { id: '00000000-0000-4000-8000-0000000c0003', email: 'colleague@example.invalid' };
const L = { id: '00000000-0000-4000-8000-0000000d0004', email: 'legacy@example.invalid' };
const TA = 'tok_ws_a', TB = 'tok_ws_b', TC = 'tok_ws_c', TL = 'tok_ws_l';
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

// ── Fake Meta Graph API ──────────────────────────────────────────────
// Tokens → the ad accounts that login can reach.
const LOGINS = { 'tok-login1': ['111'], 'tok-login2': ['222', '333'], 'tok-legacy': ['901'], 'tok-login3': ['444'] };
const CAMPAIGNS = { 9111: { owner: '111', status: 'ACTIVE' }, 9222: { owner: '222', status: 'ACTIVE' }, 9333: { owner: '333', status: 'ACTIVE' } };
let G = [];          // every Graph request: { method, path, token }
const posts = () => G.filter((g) => g.method === 'POST');
H.net.handler = async (url, opts) => {
  const u = new URL(url);
  if (u.host !== 'graph.facebook.com') return null;
  const method = (opts && opts.method) || 'GET';
  let token = u.searchParams.get('access_token');
  let body = {};
  if (method !== 'GET') {
    const raw = String((opts && opts.body) || '');
    try { body = JSON.parse(raw); } catch (_) { body = Object.fromEntries(new URLSearchParams(raw)); }
    token = token || body.access_token;
  }
  const auth = (opts && opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || '';
  if (!token && /^Bearer /.test(auth)) token = auth.slice(7);
  const parts = u.pathname.split('/').filter(Boolean); // [version, id, edge?]
  const id = parts[1], edge = parts[2];
  G.push({ method, path: '/' + parts.slice(1).join('/'), token, body });
  if (id === 'oauth') return json({ access_token: 'tok-login3', token_type: 'bearer', expires_in: 5184000 }); // code → (long-lived) token
  const reach = LOGINS[token] || [];
  if (!reach.length) return json({ error: { message: 'Invalid OAuth access token.', code: 190 } }, 401);
  if (/^act_/.test(id)) {
    if (!reach.includes(id.slice(4))) return json({ error: { message: 'Unsupported get request. Object does not exist', code: 100 } }, 400);
    if (!edge) return json({ id, account_id: id.slice(4), name: 'Acc ' + id, account_status: 1, currency: 'EUR' });
    return json({ data: [] });
  }
  const c = CAMPAIGNS[id];
  if (c) {
    if (!reach.includes(c.owner)) return json({ error: { message: 'Unsupported get request. Object does not exist', code: 100 } }, 400);
    if (method === 'POST') { if (body.status) c.status = body.status; return json({ success: true }); }
    if (edge) return json({ data: [] });
    return json({ id, name: 'Campaign ' + id, status: c.status, effective_status: c.status, account_id: c.owner });
  }
  if (id === 'me' && edge === 'adaccounts') return json({ data: reach.map((x) => ({ id: 'act_' + x, account_id: x, name: 'Account ' + x, currency: 'EUR', account_status: 1 })) });
  if (id === 'me' && !edge) return json({ id: 'fb-' + token, name: 'User of ' + token });
  if (id === 'me') return json({ data: [] });
  return json({ data: [] });
};

// ── Helpers ──────────────────────────────────────────────────────────
const call = (method, path, tok, body, ws, extra) => H.call(method, path, tok, body, Object.assign({}, ws ? { 'X-Workspace-Id': ws } : {}, extra || {}));
const rows = (t) => H.rows(t);
const future = () => new Date(Date.now() + 30 * 864e5).toISOString();
const acctId = (ext) => (rows('ad_accounts').find((a) => a.external_account_id === ext) || {}).id;
function seedLogin(user, id, extUser, token, exts) {
  rows('ad_connections').push({ id, user_id: user.id, provider: 'meta_ads', external_user_id: extUser, external_user_name: 'Login ' + extUser, access_token: token, refresh_token: null, token_expiry: future(), status: 'active', meta: {}, legacy_integration: false, connected_at: new Date().toISOString() });
  for (const e of exts) rows('ad_accounts').push({ id: 'acc-' + e, connection_id: id, user_id: user.id, provider: 'meta_ads', external_account_id: 'act_' + e, name: 'Account ' + e, currency: 'EUR', meta: { account_id: 'act_' + e, account_name: 'Account ' + e } });
}

(async () => {
  const quiet = await H.start();
  Object.assign(H.TOKENS, { [TA]: A, [TB]: B, [TC]: C, [TL]: L });
  rows('profiles').push(
    { id: A.id, email: A.email, subscription_status: 'professional', credits_balance: 700, first_name: 'Ann' },
    { id: B.id, email: B.email, subscription_status: 'professional', credits_balance: 50 },
    { id: C.id, email: C.email, subscription_status: 'professional', credits_balance: 80, first_name: 'Cas' },
    { id: L.id, email: L.email, subscription_status: 'creator', credits_balance: 500 });

  // ── A. Existing customer ──
  log('\nA. Existing customer: migrated into a default workspace, nothing lost');
  {
    rows('integrations').push({ user_id: L.id, provider: 'meta_ads', access_token: 'tok-legacy', token_expiry: future(), meta_ads_accounts: [{ account_id: 'act_901', account_name: 'Legacy Shop' }], active_ad_account: { account_id: 'act_901', account_name: 'Legacy Shop', pixel: { pixel_id: '55501', pixel_name: 'Legacy Pixel' } }, active_page: { page_id: '77701', page_name: 'Legacy Page' } });
    rows('business_profile').push({ user_id: L.id, company_name: 'Legacy Shop BV', website: 'https://legacy.example' });
    rows('brand_cores').push({ user_id: L.id, brand_data: { tagline: 'Since 1999' } });
    rows('publish_operations').push({ id: 'op-legacy', user_id: L.id, platform: 'meta', client_ref_id: 'c-legacy', state: 'published', external_campaign_id: '9901', external_account_id: 'act_901', external_ids: {} });
    let r = await call('GET', '/api/workspaces', TL);
    check('A.1 exactly one workspace: the default (own business)', r.status === 200 && r.body.workspaces.length === 1 && r.body.workspaces[0].isDefault === true, r.body);
    const wsL = r.body.workspaces[0].id;
    r = await call('GET', '/api/business/profile', TL);
    check('A.2 business profile still there', r.status === 200 && JSON.stringify(r.body).includes('Legacy Shop BV'), r.body);
    r = await call('GET', '/api/brand-core', TL);
    check('A.3 brand identity still there', r.status === 200 && r.body.brandCore && r.body.brandCore.tagline === 'Since 1999', r.body);
    r = await call('GET', '/api/accounts', TL);
    const lc = r.body.connections || [];
    check('A.4 the existing Meta connection is listed (legacy login) with its ad account', r.status === 200 && lc.length === 1 && lc[0].legacy === true && lc[0].accounts.length === 1 && lc[0].accounts[0].externalId === 'act_901', r.body);
    check('A.5 that ad account is used by the default workspace, as its default', (r.body.workspaceAccounts || []).length === 1 && r.body.workspaceAccounts[0].isDefault === true && r.body.workspaceAccounts[0].workspace.id === wsL);
    check('A.6 the selected Page and Pixel are kept', r.body.workspaceAccounts[0].settings && r.body.workspaceAccounts[0].settings.page && r.body.workspaceAccounts[0].settings.page.id === '77701' && r.body.workspaceAccounts[0].settings.pixel && r.body.workspaceAccounts[0].settings.pixel.id === '55501', r.body.workspaceAccounts[0].settings);
    r = await call('GET', '/api/meta/status', TL);
    check('A.7 Meta still shows as connected with the same account', r.status === 200 && r.body.connected === true && JSON.stringify(r.body).includes('901'), r.body);
    G = [];
    r = await call('POST', '/api/meta/campaign/9901/pause', TL, {});
    // 9901 is not in the fake (unknown campaign) → refused by Meta, but the request went with the legacy token and account.
    check('A.8 an existing campaign is managed with the existing login (legacy token used)', G.length > 0 && G.every((g) => g.token === 'tok-legacy'), G);
    check('A.9 the legacy integrations row is not deleted (rollback stays possible)', rows('integrations').some((x) => x.user_id === L.id && x.provider === 'meta_ads'));
    const p = rows('profiles').find((x) => x.id === L.id);
    check('A.10 credits and subscription untouched', p.credits_balance === 500 && p.subscription_status === 'creator');
  }

  // ── B. Client workspaces ──
  log('\nB. Client workspaces: create, switch, data separation');
  let wsA, wsBakery, wsFlorist, balA, balC;
  {
    let r = await call('GET', '/api/workspaces', TA);
    await call('GET', '/api/workspaces', TC); await call('GET', '/api/credits/status', TA); await call('GET', '/api/credits/status', TC);
    // (the first request provisions the plan's credits on these bare test profiles)
    balA = rows('profiles').find((x) => x.id === A.id).credits_balance; balC = rows('profiles').find((x) => x.id === C.id).credits_balance;
    wsA = r.body.workspaces[0].id;
    r = await call('POST', '/api/workspaces', TA, { name: 'Bakery Bros' });
    check('B.1 a client workspace is created', r.status === 201 && r.body.workspace && r.body.workspace.kind === 'client', r.body);
    wsBakery = r.body.workspace.id;
    r = await call('POST', '/api/workspaces', TA, { name: 'Florist Fleur' });
    wsFlorist = r.body.workspace.id;
    r = await call('POST', '/api/workspaces', TA, { name: '   ' });
    check('B.2 a workspace needs a name', r.status === 400 && r.body.code === 'NAME_REQUIRED');
    r = await call('GET', '/api/workspaces', TA);
    check('B.3 the list shows own business + 2 clients', r.body.workspaces.length === 3 && r.body.workspaces.filter((w) => w.isDefault).length === 1, r.body.workspaces);

    await call('PUT', '/api/business/profile', TA, { company_name: 'Ann Agency', website: 'https://ann.example' });
    r = await call('PUT', '/api/business/profile', TA, { company_name: 'Bakery Bros Ltd', website: 'https://bakery.example' }, wsBakery);
    check('B.4 the Bakery profile is saved in the Bakery workspace', r.status === 200, r.body);
    r = await call('GET', '/api/business/profile', TA, null, wsBakery);
    check('B.5 switching to Bakery shows Bakery’s profile', JSON.stringify(r.body).includes('Bakery Bros Ltd') && !JSON.stringify(r.body).includes('Ann Agency'), r.body);
    r = await call('GET', '/api/business/profile', TA);
    check('B.6 own business still shows its own profile, never Bakery’s', JSON.stringify(r.body).includes('Ann Agency') && !JSON.stringify(r.body).includes('Bakery'), r.body);
    r = await call('GET', '/api/business/profile', TA, null, wsFlorist);
    check('B.7 a new client workspace starts empty (nothing copied from another one)', !JSON.stringify(r.body).includes('Ann Agency') && !JSON.stringify(r.body).includes('Bakery'), r.body);
    check('B.8 two profile rows for the same user, one per workspace', rows('business_profile').filter((x) => x.user_id === A.id).map((x) => x.workspace_id).sort().join() === [wsA, wsBakery].sort().join());

    await call('PUT', '/api/brand-core', TA, { brandCore: { tagline: 'Fresh every morning' } }, wsBakery);
    r = await call('GET', '/api/brand-core', TA);
    check('B.9 brand identity is per workspace (own business has none)', r.body.brandCore === null, r.body);
    r = await call('GET', '/api/brand-core', TA, null, wsBakery);
    check('B.10 … and Bakery has its own', r.body.brandCore && r.body.brandCore.tagline === 'Fresh every morning');

    r = await call('GET', '/api/business/profile', TB, null, wsBakery);
    check('B.11 a stranger sending Bakery’s workspace id → 403, nothing shown', r.status === 403 && r.body.code === 'WORKSPACE_FORBIDDEN' && !JSON.stringify(r.body).includes('Bakery Bros'), r.body);
    r = await call('PUT', '/api/brand-core', TB, { brandCore: { tagline: 'hijack' } }, wsBakery);
    check('B.12 … and cannot write into it', r.status === 403 && !rows('brand_cores').some((x) => x.brand_data && x.brand_data.tagline === 'hijack'));
    r = await call('GET', '/api/business/profile', TA, null, 'not a workspace id!');
    check('B.13 a malformed workspace id → 403', r.status === 403, r.status);
    r = await call('GET', '/api/business/profile', TA, null, '00000000-0000-4000-8000-00000000dead');
    check('B.14 an unknown workspace id → 403 (never falls back to another workspace)', r.status === 403);
  }

  // ── C. Several logins, accounts per workspace ──
  log('\nC. Several logins per platform; accounts per workspace');
  {
    seedLogin(A, 'conn-login1', 'fb-1', 'tok-login1', ['111']);
    seedLogin(A, 'conn-login2', 'fb-2', 'tok-login2', ['222', '333']);
    let r = await call('GET', '/api/accounts', TA);
    check('C.1 Accounts lists both Meta logins with their ad accounts', r.status === 200 && r.body.connections.length === 2 && r.body.connections.find((c) => c.id === 'conn-login2').accounts.length === 2, r.body.connections);
    check('C.2 nothing is linked automatically when a login has several accounts', !(r.body.workspaceAccounts || []).length);
    r = await call('POST', '/api/accounts/link', TA, { adAccountId: acctId('act_111'), makeDefault: true });
    check('C.3 own account linked to own business', r.status === 200, r.body);
    r = await call('POST', '/api/accounts/link', TA, { adAccountId: acctId('act_222'), makeDefault: true }, wsBakery);
    const r2 = await call('POST', '/api/accounts/link', TA, { adAccountId: acctId('act_333') }, wsBakery);
    check('C.4 two accounts of the second login linked to Bakery', r.status === 200 && r2.status === 200);
    r = await call('POST', '/api/accounts/link', TA, { adAccountId: acctId('act_222') }, wsFlorist);
    check('C.5 an ad account can belong to one workspace only (409)', r.status === 409, r.body);
    r = await call('POST', '/api/accounts/link', TB, { adAccountId: acctId('act_111') });
    check('C.6 nobody can link someone else’s ad account', r.status >= 400 && r.status < 500 && !rows('workspace_ad_accounts').some((l) => l.ad_account_id === acctId('act_111') && l.workspace_id !== wsA), r.body);

    r = await call('GET', '/api/meta/status', TA);
    check('C.7 own business: Meta status shows account 111', r.body.connected === true && JSON.stringify(r.body.active_ad_account || {}).includes('111') && !JSON.stringify(r.body.active_ad_account || {}).includes('222'), r.body.active_ad_account);
    r = await call('GET', '/api/meta/status', TA, null, wsBakery);
    check('C.8 Bakery: Meta status shows its default account 222', JSON.stringify(r.body.active_ad_account || {}).includes('222'), r.body.active_ad_account);
    r = await call('GET', '/api/meta/status', TA, null, wsFlorist);
    check('C.9 Florist (no account linked): no account, nothing from the other workspaces', !r.body.active_ad_account || !r.body.active_ad_account.account_id, r.body);
    const fl = JSON.stringify(r.body);
    check('C.10 … and its pickable accounts exclude accounts of other workspaces', !fl.includes('act_111') && !fl.includes('act_222') && !fl.includes('act_333'), r.body.meta_ads_accounts);

    G = [];
    await call('GET', '/api/meta/campaigns', TA);
    check('C.11 own business reads Meta with login 1, account 111', G.length > 0 && G.every((g) => g.token === 'tok-login1') && G.some((g) => g.path.includes('act_111')), G.map((g) => g.path + ' ' + g.token));
    G = [];
    await call('GET', '/api/meta/campaigns', TA, null, wsBakery);
    check('C.12 Bakery reads Meta with login 2, account 222 (its default)', G.length > 0 && G.every((g) => g.token === 'tok-login2') && G.some((g) => g.path.includes('act_222')) && !G.some((g) => g.path.includes('act_111')), G.map((g) => g.path + ' ' + g.token));
    G = [];
    await call('GET', '/api/meta/campaigns?adAccountId=' + acctId('act_333'), TA, null, wsBakery);
    check('C.13 an explicitly chosen Bakery account (333) is used', G.some((g) => g.path.includes('act_333')) && !G.some((g) => g.path.includes('act_222')), G.map((g) => g.path));
    G = [];
    r = await call('GET', '/api/meta/campaigns?adAccountId=' + acctId('act_111'), TA, null, wsBakery);
    check('C.14 choosing an account of another workspace → refused, no Meta request', r.status === 409 && r.body.code === 'ACCOUNT_NOT_IN_WORKSPACE' && G.length === 0, r.body);
    r = await call('POST', '/api/accounts/default', TA, { adAccountId: acctId('act_333') }, wsBakery);
    r = await call('GET', '/api/meta/status', TA, null, wsBakery);
    check('C.15 the default can be changed per workspace', JSON.stringify(r.body.active_ad_account || {}).includes('333'), r.body.active_ad_account);
    await call('POST', '/api/accounts/default', TA, { adAccountId: acctId('act_222') }, wsBakery);
  }

  // ── D. Publishing ──
  log('\nD. Publishing goes to the chosen account');
  {
    G = [];
    let r = await call('POST', '/api/publish/meta', TA, { pkg: { name: 'Bread' }, campId: 'camp-bread-1' }, wsBakery);
    check('D.1 two accounts in the workspace, none chosen → 409 ACCOUNT_REQUIRED with the choices; nothing created', r.status === 409 && r.body.code === 'ACCOUNT_REQUIRED' && (r.body.accounts || []).length === 2 && !posts().length, r.body);
    r = await call('POST', '/api/publish/meta', TA, { pkg: { name: 'Bread' }, campId: 'camp-bread-2', adAccountId: acctId('act_111') }, wsBakery);
    check('D.2 an account of another workspace → 409 ACCOUNT_NOT_IN_WORKSPACE; nothing created', r.status === 409 && r.body.code === 'ACCOUNT_NOT_IN_WORKSPACE' && !posts().length, r.body);
    G = [];
    r = await call('POST', '/api/publish/meta', TA, { pkg: { name: 'Bread' }, campId: 'camp-bread-3', adAccountId: acctId('act_333') }, wsBakery);
    check('D.3 the chosen account passes the account check (the empty test package is then refused, nothing created)', r.status !== 409 && !/^ACCOUNT_/.test(r.body.code || '') && !posts().length, r.body);
    check('D.4 every Meta request of that publish used login 2 and never another account', G.every((g) => g.token === 'tok-login2') && !G.some((g) => /act_(111|222)/.test(g.path)), G.map((g) => g.path + ' ' + g.token));
    r = await call('POST', '/api/publish/meta', TA, { pkg: { name: 'x' }, campId: 'camp-own-1' });
    check('D.5 a workspace with one account needs no choice', r.body.code !== 'ACCOUNT_REQUIRED', r.body);
  }

  // ── E. Campaigns keep their account ──
  log('\nE. Campaign actions always use the campaign’s own account');
  {
    // Campaign 9333 was published from Bakery to account 333 (default is 222).
    rows('publish_operations').push({ id: 'op-9333', user_id: A.id, workspace_id: wsBakery, platform: 'meta', client_ref_id: 'c-9333', state: 'published', external_campaign_id: '9333', external_account_id: 'act_333', ad_account_id: acctId('act_333'), external_ids: { adSetIds: [], adIds: [] } });
    G = [];
    let r = await call('POST', '/api/meta/campaign/9333/pause', TA, {}, wsBakery);
    check('E.1 pause goes to the campaign’s account (333, login 2), not the workspace default (222)', r.status === 200 && posts().length === 1 && posts()[0].path === '/9333' && posts()[0].token === 'tok-login2' && CAMPAIGNS[9333].status === 'PAUSED' && !G.some((g) => g.path.includes('act_222')), { r: r.body, G: G.map((g) => g.method + ' ' + g.path) });
    G = [];
    r = await call('POST', '/api/meta/campaign/9333/pause', TA, { adAccountId: acctId('act_222') }, wsBakery);
    check('E.2 asking to manage it through another account → 409 WRONG_ACCOUNT, nothing sent', r.status === 409 && r.body.code === 'WRONG_ACCOUNT' && !posts().length, r.body);
    G = [];
    r = await call('POST', '/api/meta/campaign/9333/resume', TA, { firstActivation: false }, wsBakery);
    check('E.3 resume also goes through account 333', posts().length >= 1 && posts().every((g) => g.token === 'tok-login2') && !G.some((g) => g.path.includes('act_222')), { s: r.status, G: G.map((g) => g.method + ' ' + g.path) });
    G = [];
    r = await call('POST', '/api/meta/campaign/9333/pause', TA, {});
    check('E.4 from another workspace the campaign can’t be touched (its record is not visible there; Meta refuses it for account 111)', r.status >= 400 && !posts().length, { s: r.status, b: r.body });
    G = [];
    r = await call('POST', '/api/meta/campaign/9333/pause', TA, {}, wsFlorist);
    check('E.5 … nor from a workspace without Meta accounts', r.status >= 400 && !posts().length, r.body);
    // Switching Bakery's default must not move the campaign.
    await call('POST', '/api/accounts/default', TA, { adAccountId: acctId('act_222') }, wsBakery);
    G = [];
    r = await call('POST', '/api/meta/campaign/9333/pause', TA, {}, wsBakery);
    check('E.6 after switching the active account the campaign still uses 333', posts().length === 1 && posts()[0].token === 'tok-login2' && !G.some((g) => g.path.includes('act_222')), G.map((g) => g.method + ' ' + g.path));
    // The account is removed from the workspace: the campaign is NOT re-routed.
    await call('POST', '/api/accounts/unlink', TA, { adAccountId: acctId('act_333') }, wsBakery);
    G = [];
    r = await call('POST', '/api/meta/campaign/9333/pause', TA, {}, wsBakery);
    check('E.7 its account removed from the workspace → 409 CAMPAIGN_ACCOUNT_MISSING, never another account', r.status === 409 && r.body.code === 'CAMPAIGN_ACCOUNT_MISSING' && G.length === 0, r.body);
    await call('POST', '/api/accounts/link', TA, { adAccountId: acctId('act_333') }, wsBakery);
    // Page and Pixel are stored per account link, so each workspace/account keeps its own.
    const l222 = rows('workspace_ad_accounts').find((l) => l.ad_account_id === acctId('act_222'));
    const l111 = rows('workspace_ad_accounts').find((l) => l.ad_account_id === acctId('act_111'));
    l222.settings = Object.assign({}, l222.settings, { page: { page_id: 'P-BAKERY', page_name: 'Bakery Page' } });
    l111.settings = Object.assign({}, l111.settings, { page: { page_id: 'P-ANN', page_name: 'Ann Page' } });
    r = await call('GET', '/api/meta/status', TA, null, wsBakery);
    const own = await call('GET', '/api/meta/status', TA);
    check('E.8 each workspace shows the Page of its own account', JSON.stringify(r.body.active_page || {}).includes('P-BAKERY') && JSON.stringify(own.body.active_page || {}).includes('P-ANN'), { bakery: r.body.active_page, own: own.body.active_page });
  }

  // ── F. Members ──
  log('\nF. Members and permissions');
  {
    // Since the team update (2026-12) an owner may also add people to their own
    // business; here nobody is added there, so F.9 still proves isolation.
    let r = await call('POST', '/api/workspaces/' + wsA + '/members', TB, { email: B.email, role: 'editor' });
    check('F.1 a stranger cannot add themself to someone\u2019s own business', r.status === 404 && !rows('workspace_members').some((m) => m.user_id === B.id && m.workspace_id === wsA), r.body);
    r = await call('POST', '/api/workspaces/' + wsBakery + '/members', TA, { email: C.email, role: 'viewer' });
    check('F.2 a colleague is added to Bakery as viewer', r.status === 201, r.body);
    r = await call('POST', '/api/workspaces/' + wsBakery + '/members', TB, { email: B.email, role: 'editor' });
    check('F.3 a stranger cannot add members', r.status >= 400 && r.status < 500 && !rows('workspace_members').some((m) => m.user_id === B.id && m.workspace_id === wsBakery));
    r = await call('GET', '/api/workspaces', TC);
    check('F.4 the colleague sees Bakery (viewer) next to their own business', r.body.workspaces.some((w) => w.id === wsBakery && w.role === 'viewer') && !r.body.workspaces.some((w) => w.id === wsA), r.body.workspaces);
    r = await call('GET', '/api/business/profile', TC, null, wsBakery);
    check('F.5 viewer can read Bakery', r.status === 200 && JSON.stringify(r.body).includes('Bakery Bros Ltd'));
    r = await call('PUT', '/api/brand-core', TC, { brandCore: { tagline: 'viewer edit' } }, wsBakery);
    check('F.6 viewer cannot change it', r.status === 403 && r.body.code === 'WORKSPACE_READ_ONLY');
    G = [];
    r = await call('POST', '/api/meta/campaign/9333/pause', TC, {}, wsBakery);
    check('F.7 viewer cannot pause a campaign', r.status === 403 && !posts().length);
    r = await call('GET', '/api/meta/auth-url', TC, null, wsBakery);
    check('F.8 viewer cannot connect a platform into the workspace', r.status === 403, r.body);
    r = await call('GET', '/api/business/profile', TC, null, wsA);
    check('F.9 the colleague cannot open the owner’s own business', r.status === 403);
    r = await call('PATCH', '/api/workspaces/' + wsBakery + '/members/' + C.id, TA, { role: 'editor' });
    r = await call('PUT', '/api/brand-core', TC, { brandCore: { tagline: 'Fresh, by Cas' } }, wsBakery);
    check('F.10 as editor the colleague can work in Bakery', r.status === 200);
    r = await call('GET', '/api/brand-core', TA, null, wsBakery);
    check('F.11 … the owner sees that change in Bakery', r.body.brandCore && r.body.brandCore.tagline === 'Fresh, by Cas');
    r = await call('DELETE', '/api/workspaces/' + wsBakery, TC);
    check('F.12 only the owner can archive a workspace', r.status === 403 || r.status === 404, r.status);
    r = await call('POST', '/api/accounts/connections/conn-login2/disconnect', TC, {}, wsBakery);
    check('F.13 an editor cannot disconnect the owner’s login', r.status === 404 && rows('ad_connections').find((c) => c.id === 'conn-login2').status === 'active', r.body);
  }

  // ── G. Billing ──
  log('\nG. Credits and subscription stay with the CAMO user');
  {
    const a1 = await call('GET', '/api/credits/status', TA);
    const a2 = await call('GET', '/api/credits/status', TA, null, wsBakery);
    check('G.1 the same credit balance in every workspace', a1.status === 200 && JSON.stringify(a1.body) === JSON.stringify(a2.body), { a1: a1.body, a2: a2.body });
    const p = rows('profiles').find((x) => x.id === A.id);
    check('G.2 creating workspaces/linking accounts cost nothing; subscription unchanged', p.credits_balance === balA && p.subscription_status === 'professional', { bal: p.credits_balance, balA });
    const c = rows('profiles').find((x) => x.id === C.id);
    check('G.3 the colleague’s own credits are untouched', c.credits_balance === balC);
  }

  // ── H. Disconnect one login; archive ──
  log('\nH. Disconnect one login; archive a workspace');
  {
    let r = await call('POST', '/api/accounts/connections/conn-login2/disconnect', TA, {});
    check('H.1 one login disconnected (tokens removed)', r.status === 200 && rows('ad_connections').find((c) => c.id === 'conn-login2').access_token === null);
    check('H.2 the other login is untouched', rows('ad_connections').find((c) => c.id === 'conn-login1').access_token === 'tok-login1');
    G = [];
    r = await call('POST', '/api/meta/campaign/9333/pause', TA, {}, wsBakery);
    check('H.3 a campaign of the disconnected login → reconnect needed, never run through login 1', r.status === 409 && r.body.code === 'RECONNECT_REQUIRED' && G.length === 0, r.body);
    G = [];
    await call('GET', '/api/meta/campaigns', TA);
    check('H.4 own business keeps working with login 1', G.length > 0 && G.every((g) => g.token === 'tok-login1'));
    r = await call('DELETE', '/api/workspaces/' + wsA, TA);
    check('H.5 own business cannot be archived', r.status === 409 && r.body.code === 'DEFAULT_WORKSPACE');
    r = await call('DELETE', '/api/workspaces/' + wsBakery, TA);
    check('H.6 Bakery archived; its accounts are released', r.status === 200 && !rows('workspace_ad_accounts').some((l) => l.workspace_id === wsBakery), r.body);
    r = await call('GET', '/api/business/profile', TC, null, wsBakery);
    check('H.7 nobody can open an archived workspace', r.status === 403);
    check('H.8 its data is kept (archived, not deleted)', rows('business_profile').some((x) => x.workspace_id === wsBakery));
  }

  // ── J. OAuth into a workspace ──
  log('\nJ. Connecting another login from a client workspace');
  {
    let r = await call('GET', '/api/meta/auth-url', TA, null, wsFlorist);
    const st = r.body && r.body.url ? new URL(r.body.url).searchParams.get('state') : null;
    check('J.1 the connect link carries a signed state', r.status === 200 && !!st, r.body);
    const cb = await H.realFetch(H.BASE + '/auth/meta/callback?code=mock-code&state=' + encodeURIComponent(st || ''), { redirect: 'manual' });
    check('J.2 the callback returns to the app as connected', /meta_connected=1/.test(cb.headers.get('location') || ''), cb.headers.get('location'));
    const c3 = rows('ad_connections').filter((c) => c.user_id === A.id && c.provider === 'meta_ads' && c.access_token === 'tok-login3');
    check('J.3 a THIRD Meta login is stored next to the other two (nothing overwritten)', c3.length === 1 && rows('ad_connections').find((c) => c.id === 'conn-login1').access_token === 'tok-login1', rows('ad_connections').map((c) => c.id + ':' + c.access_token));
    const l444 = rows('workspace_ad_accounts').find((l) => l.ad_account_id === acctId('act_444'));
    check('J.4 its single ad account is linked to the workspace it was connected from (Florist), as default', l444 && l444.workspace_id === wsFlorist && l444.is_default === true, l444);
    r = await call('GET', '/api/meta/status', TA);
    check('J.5 own business is unchanged (still account 111)', JSON.stringify(r.body.active_ad_account || {}).includes('111'), r.body.active_ad_account);
    const forged = require('../services/oauthState').signState('meta', B.id, Date.now(), wsFlorist);
    const cbB = await H.realFetch(H.BASE + '/auth/meta/callback?code=mock-code&state=' + encodeURIComponent(forged), { redirect: 'manual' });
    check('J.6 a state naming someone else’s workspace never links into it', !rows('workspace_ad_accounts').some((l) => l.workspace_id === wsFlorist && rows('ad_accounts').some((a) => a.id === l.ad_account_id && a.user_id === B.id)), cbB.headers.get('location'));
  }

  // ── K. Automations per workspace and account ──
  log('\nK. Automations stay in their workspace and remember their ad account');
  {
    const body = { name: 'Pause big spenders', kind: 'rule', platform: 'meta', scope: { type: 'account' }, condition: { metric: 'spend', operator: '>', value: 100 }, window: 7, action: 'pause_campaign', mode: 'automatic', confirm_automatic: true };
    let r = await call('POST', '/api/automations', TA, body, wsFlorist, { 'X-Idempotency-Key': 'ws-auto-1' });
    check('K.1 an automation is created in Florist', r.status === 200, r.body);
    const rule = rows('automation_rules').find((x) => x.name === 'Pause big spenders');
    check('K.2 it is stored in Florist and remembers its ad account (444)', rule && rule.workspace_id === wsFlorist && rule.scope && rule.scope.ad_account_id === acctId('act_444'), rule && { ws: rule.workspace_id, scope: rule.scope });
    r = await call('GET', '/api/automations', TA);
    check('K.3 own business does not list it', r.status === 200 && !(r.body.automations || []).some((x) => x.name === 'Pause big spenders'), r.body);
    r = await call('GET', '/api/automations', TA, null, wsFlorist);
    check('K.4 Florist lists it', (r.body.automations || []).some((x) => x.name === 'Pause big spenders'));
  }

  log('\nI. No request left the process');
  check('I.1 only the fake Meta API answered', H.net.blocked ? H.net.blocked.length === 0 : true, H.net.blocked);
  done(quiet);
})().catch((e) => { console.error('CRASH', e); process.exit(1); });
