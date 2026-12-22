// ════════════════════════════════════════════════════════════════
// Ad Platforms: persistent connections + the step-by-step asset choice.
//
//   A. OAuth state is signed (services/oauthState.js): a callback still
//      works after a restart (state not in this process's memory), and a
//      forged / tampered / other-platform / expired / reused state is refused.
//   B. Meta: ad account → Page → Pixel. Each choice is checked against what
//      THIS user's own login can reach; the Pixel belongs to the ad account
//      (another account starts without one); a deleted Pixel is detected.
//   C. TikTok: the identity is reset when the advertiser changes and must be
//      one of that advertiser's identities.
//   D. Status answers say when a reconnect is needed; users never see or
//      change each other's selections.
//
// Runs the REAL server.js through tests/helpers/mockServer.js: Supabase is in
// memory and every outbound request is blocked except the fakes below.
// No real account on any platform. RUN: node tests/ad-platform-flow.test.js
// ════════════════════════════════════════════════════════════════
const { boot, reporter } = require('./helpers/mockServer');
const H = boot({ port: 5661, env: { META_APP_ID: 'meta-app', META_APP_SECRET: 'meta-secret', TIKTOK_APP_ID: 'tt-app', TIKTOK_APP_SECRET: 'tt-secret', GOOGLE_CLIENT_ID: 'g-client', GOOGLE_CLIENT_SECRET: 'g-secret', GOOGLE_ADS_VERIFIED: '', GOOGLE_ADS_ACCESS_EMAILS: '' } });
const { check, log, done } = reporter();
const oauthState = require('../services/oauthState');

const A = { id: '00000000-0000-4000-8000-00000000f1a1', email: 'flow-a@example.invalid' };
const B = { id: '00000000-0000-4000-8000-00000000f1b2', email: 'flow-b@example.invalid' };
const TA = 'tok_flow_a', TB = 'tok_flow_b';
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

// ── Fake Meta Graph + TikTok ──
const F = {
  pixels: {
    act_111: [{ id: '900001', name: 'Shop pixel', owner_ad_account: { id: 'act_111' } }, { id: '900002', name: 'Blog pixel', owner_business: { id: 'biz9', name: 'Agency BM' } }],
    act_222: [{ id: '900009', name: 'Other pixel', owner_ad_account: { id: 'act_222' } }],
    act_333: [], act_444: [],
  },
  // The pages this login can work on (/me/accounts), with its tasks on each.
  mine: [
    { id: '101', name: 'Shop Page', category: 'Shop', tasks: ['ADVERTISE', 'ANALYZE'] },
    { id: '102', name: 'Blog Page', category: 'Blog', tasks: ['MANAGE', 'ADVERTISE'] },
    { id: '103', name: 'Partner Page', category: 'Brand', tasks: ['ADVERTISE'] },
    { id: '104', name: 'Read-only Page', category: 'Brand', tasks: ['ANALYZE'] },
    { id: '105', name: 'Unrelated Page', category: 'Hobby', tasks: ['ADVERTISE'] },
  ],
  // Ad account → owning Business; Business → owned / client (shared) pages.
  acctBiz: { act_111: { id: 'biz1', name: 'Shop BM' }, act_222: { id: 'biz2', name: 'Blog BM' }, act_444: { id: 'biz4', name: 'Locked BM' } },
  owned: { biz1: [{ id: '101', name: 'Shop Page' }, { id: '104', name: 'Read-only Page' }, { id: '106', name: 'Team Page' }], biz2: [{ id: '102', name: 'Blog Page' }] },
  client: { biz1: [{ id: '103', name: 'Partner Page' }], biz2: [] },
  metaCalls: [],
  ttIdentities: { '7001': [{ identity_id: 'id-1', identity_type: 'BC_AUTH_TT', display_name: 'Brand TT' }], '7002': [{ identity_id: 'id-9', identity_type: 'TT_USER', display_name: 'Second' }] },
};
H.net.handler = async (url, opts) => {
  const u = new URL(url);
  if (u.host === 'graph.facebook.com') {
    F.metaCalls.push(u.pathname);
    if (u.pathname.endsWith('/oauth/access_token')) return json({ access_token: 'meta-long-token', expires_in: 5184000 });
    if (u.pathname.endsWith('/me')) return json({ id: 'fb-user-1', name: 'Fake User' });
    if (u.pathname.endsWith('/me/adaccounts')) return json({ data: ['111', '222', '333', '444'].map((n) => ({ id: 'act_' + n, name: { 111: 'Shop', 222: 'Second', 333: 'Personal', 444: 'Locked' }[n], currency: 'EUR', account_status: 1 })) });
    if (u.pathname.endsWith('/me/accounts')) return json({ data: F.mine });
    let m = u.pathname.match(/\/(act_\d+)\/adspixels$/);
    if (m) return json({ data: F.pixels[m[1]] || [] });
    m = u.pathname.match(/\/v[\d.]+\/(act_\d+)$/);
    if (m) return json(Object.assign({ id: m[1] }, F.acctBiz[m[1]] ? { business: F.acctBiz[m[1]] } : {}));
    m = u.pathname.match(/\/(biz\d+)\/(owned_pages|client_pages)$/);
    if (m) {
      const src = m[2] === 'owned_pages' ? F.owned : F.client;
      if (!src[m[1]]) return json({ error: { message: '(#200) Requires business_management permission to manage the object', code: 200 } }, 403);
      return json({ data: src[m[1]] });
    }
    return json({ error: { message: 'unexpected fake call ' + u.pathname, code: 100 } }, 400);
  }
  if (u.host === 'business-api.tiktok.com') {
    if (u.pathname.endsWith('/identity/get/')) return json({ code: 0, message: 'OK', data: { identity_list: F.ttIdentities[u.searchParams.get('advertiser_id')] || [] } });
    return json({ code: 40001, message: 'unexpected fake call' });
  }
  return null;
};

const raw = (p) => H.realFetch(H.BASE + p, { redirect: 'manual' });
const row = (uid, prov) => H.connView(uid, prov);

(async () => {
  await H.start();
  H.TOKENS[TA] = A; H.TOKENS[TB] = B;
  H.AUTH.users.push(A, B);
  H.rows('profiles').push({ id: A.id, email: A.email, subscription_status: 'creator' }, { id: B.id, email: B.email, subscription_status: 'creator' });

  // ── A. signed state ──
  log('A. OAuth state survives a restart; forged states are refused');
  {
    const r = await H.call('GET', '/api/meta/auth-url', TA);
    if (!r.body || !r.body.url) throw new Error('auth-url: ' + r.status + ' ' + JSON.stringify(r.body));
    const st = new URL(r.body.url).searchParams.get('state');
    check('A.1 the state is signed (payload.signature), not a bare random value', /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(st), st);
    check('A.2 the state holds no token or secret', !/meta-secret|tok_flow|meta-long/.test(Buffer.from(st.split('.')[0], 'base64url').toString()));
    // A state this process never stored = what a callback sees after a restart.
    const afterRestart = oauthState.signState('meta', A.id);
    const ok = await raw('/auth/meta/callback?code=c1&state=' + encodeURIComponent(afterRestart));
    check('A.3 callback after a restart (state not in memory) still connects the right user', /meta_connected=1/.test(ok.headers.get('location')) && row(A.id, 'meta_ads') && row(A.id, 'meta_ads').access_token === 'meta-long-token', ok.headers.get('location'));
    const replay = await raw('/auth/meta/callback?code=c1&state=' + encodeURIComponent(afterRestart));
    check('A.4 the same state cannot be used twice', /meta_error=invalid_state/.test(replay.headers.get('location')));
    const tampered = afterRestart.replace(/^./, (c) => (c === 'e' ? 'f' : 'e'));
    check('A.5 a tampered state is refused', /meta_error=invalid_state/.test((await raw('/auth/meta/callback?code=c2&state=' + encodeURIComponent(tampered))).headers.get('location')));
    const otherPlatform = oauthState.signState('google', A.id);
    check('A.6 a state issued for another platform is refused', /meta_error=invalid_state/.test((await raw('/auth/meta/callback?code=c3&state=' + encodeURIComponent(otherPlatform))).headers.get('location')));
    const expired = oauthState.signState('meta', A.id, Date.now() - 11 * 60 * 1000);
    check('A.7 an expired state (over 10 minutes) is refused', /meta_error=invalid_state/.test((await raw('/auth/meta/callback?code=c4&state=' + encodeURIComponent(expired))).headers.get('location')));
    check('A.8 a forged random state is refused', /meta_error=invalid_state/.test((await raw('/auth/meta/callback?code=c5&state=deadbeefdeadbeefdeadbeefdeadbeef')).headers.get('location')));
    for (const p of ['google', 'tiktok', 'pinterest', 'snapchat']) {
      const s2 = oauthState.signState(p, A.id);
      check('A.9 ' + p + ': signed states verify for their own platform only', !!oauthState.verifyState(p, s2) && !oauthState.verifyState('meta', s2));
    }
  }

  // ── B. Meta: account → page → pixel ──
  log('\nB. Meta: ad account → Page → Pixel');
  {
    const ids = (b) => (b.pages || []).map((p) => p.page_id).join();
    let r = await H.call('GET', '/api/meta/status', TA);
    check('B.1 status after connect: accounts saved, nothing chosen yet, no reconnect needed', r.body.connected === true && r.body.meta_ads_accounts.length === 4 && !r.body.active_ad_account && !r.body.active_pixel && r.body.reauth_required === false, r.body);
    r = await H.call('GET', '/api/meta/pages', TA);
    check('B.2 no Pages are listed before an ad account is chosen', r.status === 400 && !r.body.pages, r.body);
    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_999', account_name: 'Not mine' });
    check('B.3 an ad account this login cannot reach is refused (403)', r.status === 403 && !row(A.id, 'meta_ads').active_ad_account, r.body);
    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_111', account_name: 'Spoofed name' });
    check('B.4 step 1: the account is saved with Meta’s own name (not the request’s)', r.status === 200 && row(A.id, 'meta_ads').active_ad_account.account_id === 'act_111' && row(A.id, 'meta_ads').active_ad_account.account_name === 'Shop', r.body);

    r = await H.call('GET', '/api/meta/pages', TA);
    const by = (id) => r.body.pages.find((p) => p.page_id === id) || {};
    check('B.5 Pages come from the ad account’s Business (owned + shared with it), read through AdAccount.business', r.status === 200 && r.body.basis === 'business' && r.body.business.name === 'Shop BM' && F.metaCalls.includes('/v25.0/biz1/owned_pages') && F.metaCalls.includes('/v25.0/biz1/client_pages'), r.body);
    check('B.6 unrelated Pages the login can use are NOT listed (102 belongs to another Business, 105 to none)', !/(^|,)(102|105)(,|$)/.test(ids(r.body)), ids(r.body));
    check('B.7 owned Page listed as owned and usable', by('101').relation === 'owned' && by('101').usable === true, by('101'));
    check('B.8 a Page shared with the Business (partner/client access) is kept, labelled shared', by('103').relation === 'shared' && by('103').usable === true, by('103'));
    check('B.9 a linked Page the login may not advertise for is listed but not usable, with the reason', by('104').usable === false && /advertising/.test(by('104').reason), by('104'));
    check('B.10 a linked Page not assigned to this login is listed but not usable, with what to do', by('106').usable === false && /assign/i.test(by('106').reason), by('106'));
    check('B.11 usable Pages come first', r.body.pages[0].usable === true && r.body.pages[1].usable === true && r.body.pages.slice(2).every((p) => !p.usable), ids(r.body));

    r = await H.call('POST', '/api/meta/active-page', TA, { page_id: '105' });
    check('B.12 saving an unrelated Page is refused by the server (PAGE_NOT_LINKED)', r.status === 403 && r.body.code === 'PAGE_NOT_LINKED' && !row(A.id, 'meta_ads').active_page, r.body);
    r = await H.call('POST', '/api/meta/active-page', TA, { page_id: '104' });
    check('B.13 saving a linked Page the login can’t advertise for is refused (PAGE_NOT_USABLE)', r.status === 403 && r.body.code === 'PAGE_NOT_USABLE' && !row(A.id, 'meta_ads').active_page, r.body);
    r = await H.call('POST', '/api/meta/active-page', TA, { page_id: 'page-x' });
    check('B.14 a malformed Page id is refused (400)', r.status === 400);
    r = await H.call('POST', '/api/meta/active-page', TA, { page_id: '103' });
    check('B.15 step 2: a shared Page is saved with its relation and ad account', r.status === 200 && row(A.id, 'meta_ads').active_page.page_id === '103' && row(A.id, 'meta_ads').active_page.relation === 'shared' && row(A.id, 'meta_ads').active_page.ad_account_id === 'act_111', r.body);

    r = await H.call('GET', '/api/meta/pixels', TA);
    check('B.16 step 3: the Pixels listed are the ACTIVE ad account’s own edge (live from Meta)', r.status === 200 && r.body.ad_account_id === 'act_111' && r.body.pixels.map((p) => p.pixel_id).join() === '900001,900002' && F.metaCalls.includes('/v25.0/act_111/adspixels'), r.body);
    check('B.17 Pixel ownership shown where Meta returns it (own account vs. another Business)', r.body.pixels[0].relation === 'owned' && r.body.pixels[1].relation === 'business' && r.body.pixels[1].owner_business_name === 'Agency BM', r.body.pixels);
    r = await H.call('POST', '/api/meta/active-pixel', TA, { pixel_id: '900009' });
    check('B.18 a Pixel of another ad account is refused (403)', r.status === 403 && !row(A.id, 'meta_ads').active_ad_account.pixel, r.body);
    r = await H.call('POST', '/api/meta/active-pixel', TA, { pixel_id: '900002' });
    check('B.19 the Pixel is saved with the ad account', r.status === 200 && row(A.id, 'meta_ads').active_ad_account.pixel.pixel_id === '900002');
    r = await H.call('GET', '/api/meta/status', TA);
    check('B.20 a reload restores account, Page and Pixel from the server', r.body.active_ad_account.account_id === 'act_111' && r.body.active_page.page_id === '103' && r.body.active_pixel.pixel_id === '900002');
    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_111' });
    check('B.21 choosing the same account again keeps its Page and Pixel', r.status === 200 && row(A.id, 'meta_ads').active_ad_account.pixel.pixel_id === '900002' && row(A.id, 'meta_ads').active_page.page_id === '103');
    F.pixels.act_111 = [{ id: '900001', name: 'Shop pixel' }];
    r = await H.call('GET', '/api/meta/pixels', TA);
    check('B.22 a saved Pixel that Meta no longer lists is reported (deleted / access removed)', r.body.active_pixel_missing === true, r.body);
    F.client.biz1 = [];
    r = await H.call('GET', '/api/meta/pages', TA);
    check('B.23 a saved Page that is no longer shared with the Business is reported', r.body.active_page_missing === true, r.body);
    F.client.biz1 = [{ id: '103', name: 'Partner Page' }];

    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_222' });
    check('B.24 another ad account: its Pixel and the Page that isn’t linked to it are cleared', r.status === 200 && r.body.pixel_reset === true && r.body.page_reset === true && !row(A.id, 'meta_ads').active_ad_account.pixel && !row(A.id, 'meta_ads').active_page, r.body);
    r = await H.call('GET', '/api/meta/pages', TA);
    check('B.25 the new account lists only its own Business’s Pages', ids(r.body) === '102', ids(r.body));
    await H.call('POST', '/api/meta/active-page', TA, { page_id: '102' });

    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_333' });
    r = await H.call('GET', '/api/meta/pages', TA);
    check('B.26 personal ad account (no Business): the login’s advertisable Pages, labelled as such with the reason', r.body.basis === 'personal' && /personal ad account/.test(r.body.note) && r.body.pages.filter((p) => p.usable).map((p) => p.page_id).sort().join() === '101,102,103,105' && r.body.pages.every((p) => p.relation === 'personal'), r.body);
    check('B.27 the Page stayed for the personal account because the login can still advertise for it', row(A.id, 'meta_ads').active_page && row(A.id, 'meta_ads').active_page.page_id === '102');
    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_444' });
    r = await H.call('GET', '/api/meta/pages', TA);
    check('B.28 Business Pages unreadable → “unverified”, said plainly (never presented as linked)', r.status === 200 && r.body.basis === 'unverified' && /couldn’t read/.test(r.body.note) && r.body.pages.every((p) => p.relation === 'unverified'), r.body);
    r = await H.call('POST', '/api/meta/active-pixel', TA, { pixel_id: 'abc' });
    check('B.29 an invalid Pixel id is refused (400)', r.status === 400);
    await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_111' });
  }

  // ── C. TikTok ──
  log('\nC. TikTok: advertiser → identity');
  {
    H.rows('integrations').push({ user_id: A.id, provider: 'tiktok_ads', access_token: 'tt-token', token_expiry: null, tiktok_ads_accounts: [{ account_id: '7001', account_name: 'TT one' }, { account_id: '7002', account_name: 'TT two' }], active_ad_account: null, active_identity: null });
    require(require('path').join(H.SERVER_DIR, 'services', 'adConnections'))._resetImportCache(); // a legacy row added mid-run is imported on next use
    let r = await H.call('POST', '/api/tiktok/active-account', TA, { advertiser_id: '7001' });
    check('C.1 step 1: advertiser saved', r.status === 200 && row(A.id, 'tiktok_ads').active_ad_account.account_id === '7001');
    r = await H.call('POST', '/api/tiktok/active-identity', TA, { identity_id: 'id-9', identity_type: 'TT_USER' });
    check('C.2 an identity of another advertiser is refused (403)', r.status === 403 && !row(A.id, 'tiktok_ads').active_identity, r.body);
    r = await H.call('POST', '/api/tiktok/active-identity', TA, { identity_id: 'id-1', identity_type: 'BC_AUTH_TT', display_name: 'Spoofed' });
    check('C.3 step 2: the identity is saved with TikTok’s own name', r.status === 200 && row(A.id, 'tiktok_ads').active_identity.identity_id === 'id-1' && row(A.id, 'tiktok_ads').active_identity.display_name === 'Brand TT', r.body);
    r = await H.call('GET', '/api/tiktok/status', TA);
    check('C.4 status restores advertiser + identity', r.body.active_ad_account.account_id === '7001' && r.body.active_identity.identity_id === 'id-1' && r.body.reauth_required === false && !('access_token' in r.body), r.body);
    r = await H.call('POST', '/api/tiktok/active-account', TA, { advertiser_id: '7001' });
    check('C.5 the same advertiser keeps its identity', !!row(A.id, 'tiktok_ads').active_identity && r.body.identity_reset === false);
    r = await H.call('POST', '/api/tiktok/active-account', TA, { advertiser_id: '7002' });
    check('C.6 another advertiser resets the identity', r.body.identity_reset === true && row(A.id, 'tiktok_ads').active_identity === null);
  }

  // ── D. reconnect + isolation ──
  log('\nD. Reconnect state and isolation between users');
  {
    row(A.id, 'meta_ads').token_expiry = new Date(Date.now() - 1000).toISOString();
    let r = await H.call('GET', '/api/meta/status', TA);
    check('D.1 an expired Meta login → reauth_required (Meta tokens cannot be refreshed)', r.body.reauth_required === true && r.body.connected === false, r.body);
    H.rows('integrations').push({ user_id: A.id, provider: 'google_ads', access_token: 'g', refresh_token: null, token_expiry: new Date(Date.now() - 1000).toISOString(), google_ads_accounts: [] });
    require(require('path').join(H.SERVER_DIR, 'services', 'adConnections'))._resetImportCache();
    r = await H.call('GET', '/api/google/status', TA);
    check('D.2 Google with an expired token and no refresh token → reauth_required', r.body.reauth_required === true);
    row(A.id, 'google_ads').refresh_token = 'r';
    r = await H.call('GET', '/api/google/status', TA);
    check('D.3 Google with a refresh token → no reconnect needed (refreshed on use)', r.body.reauth_required === false);
    r = await H.call('GET', '/api/meta/status', TB);
    check('D.4 user B sees no Meta connection of user A', r.body.connected === false && !r.body.active_ad_account);
    r = await H.call('POST', '/api/meta/active-account', TB, { account_id: 'act_111' });
    check('D.5 user B cannot select user A’s ad account', r.status === 404 && row(A.id, 'meta_ads').active_ad_account.account_id === 'act_111');
    r = await H.call('POST', '/api/meta/active-pixel', TB, { pixel_id: '900001' });
    check('D.6 user B cannot set a Pixel (no connection of their own)', r.status >= 400 && !row(A.id, 'meta_ads').active_ad_account.pixel);
    const leaked = JSON.stringify((await H.call('GET', '/api/meta/status', TA)).body) + JSON.stringify((await H.call('GET', '/api/google/status', TA)).body);
    check('D.7 status answers never contain tokens', !/meta-long-token|"access_token"|"refresh_token"/.test(leaked));
    check('D.8 nothing outside the fakes was contacted', H.net.blocked.length === 0, H.net.blocked);
  }

  // ── D2. Launch reads the same connection as Ad Platforms ──
  log('\nD2. The launch check sees connections made since workspaces (no integrations row)');
  {
    const C = { id: '00000000-0000-4000-8000-00000000f1c3', email: 'flow-c@example.invalid' }, TC = 'tok_flow_c';
    H.TOKENS[TC] = C; H.rows('profiles').push({ id: C.id, email: C.email, subscription_status: 'starter', access_plan: 'annual', access_expires_at: new Date(Date.now() + 9e9).toISOString() });
    const AC = require(require('path').join(H.SERVER_DIR, 'services', 'adConnections'));
    let r = await H.call('GET', '/api/setup/google/status', TC);
    check('D2.1 nothing connected → not connected', r.status === 200 && r.body.connected === false && r.body.ready === false, r.body);
    const fresh = { access_token: 'gc', refresh_token: 'gr', token_expiry: new Date(Date.now() + 3600e3).toISOString() };
    await AC.saveConnection({ userId: C.id, workspaceId: null, provider: 'google_ads', externalUserId: 'g-1', externalUserName: 'c@example.invalid', tokens: fresh, accounts: [{ customer_id: '5550001111', name: 'Only account', currency: 'EUR', is_manager: false, status: 'ENABLED' }] });
    await H.call('POST', '/api/google/active-account', TC, { account_id: '5550001111' });
    check('D2.2 the connection is not in the old table', !H.rows('integrations').some((x) => x.user_id === C.id));
    r = await H.call('GET', '/api/setup/google/status', TC);
    check('D2.3 the launch check says connected and ready, with the chosen account', r.status === 200 && r.body.connected === true && r.body.ready === true && r.body.steps.account.accountId === '5550001111', r.body);
    r = await H.call('GET', '/api/setup/status', TC);
    check('D2.4 so does the overview of all platforms', r.body.platforms.google.connected === true && r.body.platforms.meta.connected === false, r.body);
    r = await H.call('GET', '/api/setup/google/status', TB);
    check('D2.5 another user still sees nothing', r.body.connected === false, r.body);
    // A login without accounts, disconnected and connected again (TikTok has no login id).
    const t1 = { access_token: 'tt1', refresh_token: 'tr1', token_expiry: new Date(Date.now() + 3600e3).toISOString() };
    const first = await AC.saveConnection({ userId: C.id, workspaceId: null, provider: 'tiktok_ads', tokens: t1, accounts: [] });
    await AC.disconnect(C, first.connection.id);
    let again = null, err = null;
    try { again = await AC.saveConnection({ userId: C.id, workspaceId: null, provider: 'tiktok_ads', tokens: Object.assign({}, t1, { access_token: 'tt2' }), accounts: [] }); } catch (e) { err = e; }
    const ttRows = H.rows('ad_connections').filter((x) => x.user_id === C.id && x.provider === 'tiktok_ads');
    check('D2.7 reconnecting a login without accounts saves (no duplicate-key error): same row, active again, new token', !err && again && ttRows.length === 1 && ttRows[0].status === 'active' && ttRows[0].access_token === 'tt2', { err: err && err.message, n: ttRows.length });
    check('D2.6 no tokens in the answer', !/"gc"|"gr"|access_token/.test(JSON.stringify((await H.call('GET', '/api/setup/google/status', TC)).body)));
  }

  // ── E. Google Ads closed for customers until Google has verified the app ──
  log('\nE. Google Ads: new connections closed during the review by Google');
  {
    const access = require(require('path').join(H.SERVER_DIR, 'services', 'googleAdsAccess'));
    let r = await H.call('GET', '/api/google/auth-url', TB);
    check('E.1 a customer gets no Google link (403 GOOGLE_ADS_PENDING), so never Google’s warning screen', r.status === 403 && r.body.code === 'GOOGLE_ADS_PENDING' && !r.body.url, r.body);
    r = await H.call('GET', '/api/google/status', TB);
    check('E.2 their status says connecting is not available', r.body.connected === false && r.body.connect_available === false, r.body);
    const direct = await fetch('http://127.0.0.1:5661/auth/google?token=' + TB, { redirect: 'manual' });
    check('E.3 the direct link /auth/google is closed too', /google_error=not_available/.test(direct.headers.get('location') || ''), direct.headers.get('location'));
    r = await H.call('GET', '/api/google/auth-url', TA);
    check('E.4 an account that already has a Google login can still reconnect', r.status === 200 && /accounts\.google\.com/.test(r.body.url || ''), r.body);
    process.env.GOOGLE_ADS_ACCESS_EMAILS = ' Other@example.invalid, FLOW-B@example.invalid ';
    r = await H.call('GET', '/api/google/auth-url', TB);
    check('E.5 an address in GOOGLE_ADS_ACCESS_EMAILS may connect', r.status === 200 && !!r.body.url, r.body);
    process.env.GOOGLE_ADS_ACCESS_EMAILS = '';
    check('E.6 closed again without it', (await H.call('GET', '/api/google/auth-url', TB)).status === 403);
    process.env.GOOGLE_ADS_VERIFIED = 'true';
    r = await H.call('GET', '/api/google/auth-url', TB);
    check('E.7 GOOGLE_ADS_VERIFIED=true opens it for everyone', r.status === 200 && !!r.body.url && (await H.call('GET', '/api/google/status', TB)).body.connect_available === true, r.body);
    process.env.GOOGLE_ADS_VERIFIED = '';
    check('E.8 the owner’s account may connect during the review', await access.mayConnect(null, { id: '6612d7c3-6643-4d3f-8fb8-a25f4dca7800' }));
    check('E.8b the test login may connect too', await access.mayConnect(null, { id: '03f191b3-50b2-41c0-bd5d-697f74883f7f' }));
    check('E.9 no user → closed', !(await access.mayConnect(null, null)));
  }
  done();
})().catch((e) => { process.stderr.write(String((e && e.stack) || e) + String.fromCharCode(10)); process.exitCode = 1; setTimeout(() => process.exit(1), 50); });
