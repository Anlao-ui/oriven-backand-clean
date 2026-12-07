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
const H = boot({ port: 5661, env: { META_APP_ID: 'meta-app', META_APP_SECRET: 'meta-secret', TIKTOK_APP_ID: 'tt-app', TIKTOK_APP_SECRET: 'tt-secret' } });
const { check, log, done } = reporter();
const oauthState = require('../services/oauthState');

const A = { id: '00000000-0000-4000-8000-00000000f1a1', email: 'flow-a@example.invalid' };
const B = { id: '00000000-0000-4000-8000-00000000f1b2', email: 'flow-b@example.invalid' };
const TA = 'tok_flow_a', TB = 'tok_flow_b';
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

// ── Fake Meta Graph + TikTok ──
const F = { pixels: { act_111: [{ id: '900001', name: 'Shop pixel' }, { id: '900002', name: 'Blog pixel' }], act_222: [{ id: '900009', name: 'Other pixel' }] }, metaCalls: [], ttIdentities: { '7001': [{ identity_id: 'id-1', identity_type: 'BC_AUTH_TT', display_name: 'Brand TT' }], '7002': [{ identity_id: 'id-9', identity_type: 'TT_USER', display_name: 'Second' }] } };
H.net.handler = async (url, opts) => {
  const u = new URL(url);
  if (u.host === 'graph.facebook.com') {
    F.metaCalls.push(u.pathname);
    if (u.pathname.endsWith('/oauth/access_token')) return json({ access_token: 'meta-long-token', expires_in: 5184000 });
    if (u.pathname.endsWith('/me')) return json({ id: 'fb-user-1', name: 'Fake User' });
    if (u.pathname.endsWith('/me/adaccounts')) return json({ data: [{ id: 'act_111', name: 'Shop', currency: 'EUR', account_status: 1 }, { id: 'act_222', name: 'Second', currency: 'EUR', account_status: 1 }] });
    if (u.pathname.endsWith('/me/accounts')) return json({ data: [{ id: 'page-1', name: 'Shop Page', category: 'Shop', tasks: ['ADVERTISE'] }] });
    const m = u.pathname.match(/\/(act_\d+)\/adspixels$/);
    if (m) return json({ data: F.pixels[m[1]] || [] });
    return json({ error: { message: 'unexpected fake call ' + u.pathname, code: 100 } }, 400);
  }
  if (u.host === 'business-api.tiktok.com') {
    if (u.pathname.endsWith('/identity/get/')) return json({ code: 0, message: 'OK', data: { identity_list: F.ttIdentities[u.searchParams.get('advertiser_id')] || [] } });
    return json({ code: 40001, message: 'unexpected fake call' });
  }
  return null;
};

const raw = (p) => H.realFetch(H.BASE + p, { redirect: 'manual' });
const row = (uid, prov) => H.rows('integrations').find((r) => r.user_id === uid && r.provider === prov);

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
    let r = await H.call('GET', '/api/meta/status', TA);
    check('B.1 status after connect: accounts and pages saved, nothing chosen yet, no reconnect needed', r.body.connected === true && r.body.meta_ads_accounts.length === 2 && r.body.meta_pages.length === 1 && !r.body.active_ad_account && !r.body.active_pixel && r.body.reauth_required === false, r.body);
    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_999', account_name: 'Not mine' });
    check('B.2 an ad account this login cannot reach is refused (403)', r.status === 403 && !row(A.id, 'meta_ads').active_ad_account, r.body);
    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_111', account_name: 'Spoofed name' });
    check('B.3 step 1: the account is saved with Meta’s own name (not the request’s)', r.status === 200 && row(A.id, 'meta_ads').active_ad_account.account_id === 'act_111' && row(A.id, 'meta_ads').active_ad_account.account_name === 'Shop', r.body);
    r = await H.call('POST', '/api/meta/active-page', TA, { page_id: 'page-x' });
    check('B.4 a Page this login cannot use is refused (403)', r.status === 403 && !row(A.id, 'meta_ads').active_page, r.body);
    r = await H.call('POST', '/api/meta/active-page', TA, { page_id: 'page-1' });
    check('B.5 step 2: the Page is saved', r.status === 200 && row(A.id, 'meta_ads').active_page.page_id === 'page-1');
    r = await H.call('GET', '/api/meta/pixels', TA);
    check('B.6 step 3: the Pixels listed are the ACTIVE ad account’s own (live from Meta)', r.status === 200 && r.body.ad_account_id === 'act_111' && r.body.pixels.map((p) => p.pixel_id).join() === '900001,900002' && F.metaCalls.includes('/v25.0/act_111/adspixels'), r.body);
    r = await H.call('POST', '/api/meta/active-pixel', TA, { pixel_id: '900009' });
    check('B.7 a Pixel of another ad account is refused (403)', r.status === 403 && !row(A.id, 'meta_ads').active_ad_account.pixel, r.body);
    r = await H.call('POST', '/api/meta/active-pixel', TA, { pixel_id: '900002' });
    check('B.8 the Pixel is saved with the ad account', r.status === 200 && row(A.id, 'meta_ads').active_ad_account.pixel.pixel_id === '900002');
    r = await H.call('GET', '/api/meta/status', TA);
    check('B.9 a reload restores account, Page and Pixel from the server', r.body.active_ad_account.account_id === 'act_111' && r.body.active_page.page_id === 'page-1' && r.body.active_pixel.pixel_id === '900002');
    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_111' });
    check('B.10 choosing the same account again keeps its Pixel', r.status === 200 && row(A.id, 'meta_ads').active_ad_account.pixel && row(A.id, 'meta_ads').active_ad_account.pixel.pixel_id === '900002');
    F.pixels.act_111 = [{ id: '900001', name: 'Shop pixel' }];
    r = await H.call('GET', '/api/meta/pixels', TA);
    check('B.11 a saved Pixel that Meta no longer lists is reported (deleted / access removed)', r.body.active_pixel_missing === true, r.body);
    r = await H.call('POST', '/api/meta/active-account', TA, { account_id: 'act_222' });
    check('B.12 another ad account starts without a Pixel (it belonged to the old account); the Page stays', r.status === 200 && r.body.pixel_reset === true && !row(A.id, 'meta_ads').active_ad_account.pixel && row(A.id, 'meta_ads').active_page.page_id === 'page-1', r.body);
    r = await H.call('POST', '/api/meta/active-pixel', TA, { pixel_id: 'abc' });
    check('B.13 an invalid Pixel id is refused (400)', r.status === 400);
  }

  // ── C. TikTok ──
  log('\nC. TikTok: advertiser → identity');
  {
    H.rows('integrations').push({ user_id: A.id, provider: 'tiktok_ads', access_token: 'tt-token', token_expiry: null, tiktok_ads_accounts: [{ account_id: '7001', account_name: 'TT one' }, { account_id: '7002', account_name: 'TT two' }], active_ad_account: null, active_identity: null });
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
    r = await H.call('GET', '/api/google/status', TA);
    check('D.2 Google with an expired token and no refresh token → reauth_required', r.body.reauth_required === true);
    row(A.id, 'google_ads').refresh_token = 'r';
    r = await H.call('GET', '/api/google/status', TA);
    check('D.3 Google with a refresh token → no reconnect needed (refreshed on use)', r.body.reauth_required === false);
    r = await H.call('GET', '/api/meta/status', TB);
    check('D.4 user B sees no Meta connection of user A', r.body.connected === false && !r.body.active_ad_account);
    r = await H.call('POST', '/api/meta/active-account', TB, { account_id: 'act_111' });
    check('D.5 user B cannot select user A’s ad account', r.status === 404 && row(A.id, 'meta_ads').active_ad_account.account_id === 'act_222');
    r = await H.call('POST', '/api/meta/active-pixel', TB, { pixel_id: '900001' });
    check('D.6 user B cannot set a Pixel (no connection of their own)', r.status >= 400 && !row(A.id, 'meta_ads').active_ad_account.pixel);
    const leaked = JSON.stringify((await H.call('GET', '/api/meta/status', TA)).body) + JSON.stringify((await H.call('GET', '/api/google/status', TA)).body);
    check('D.7 status answers never contain tokens', !/meta-long-token|"access_token"|"refresh_token"/.test(leaked));
    check('D.8 nothing outside the fakes was contacted', H.net.blocked.length === 0, H.net.blocked);
  }
  done();
})().catch((e) => { process.stderr.write(String((e && e.stack) || e) + String.fromCharCode(10)); process.exitCode = 1; setTimeout(() => process.exit(1), 50); });
