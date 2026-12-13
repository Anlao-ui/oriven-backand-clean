// ════════════════════════════════════════════════════════════════
// Campaign spec + publishing routes (Meta, Google Ads, TikTok, Pinterest, Snapchat).
//
//   POST /api/campaigns/spec        build + validate the complete campaign
//   POST /api/publish/meta|google|tiktok|pinterest|snapchat
//
// Every publish:
//   1. builds the spec from the package + business profile + the user's
//      choices (services/campaignSpec.js) with LIVE account facts,
//   2. validates it — any error blocks the publish (422, with the issues),
//   3. prepares assets (uploads images to the platform, exact crops),
//   4. sends exactly the payloads campaignSpec.payloads builds,
//   5. creates everything PAUSED, rolls back on failure, and keeps the
//      per-campaign publish lock against double clicks,
//   6. records the operation durably (services/publishLedger.js) so a
//      retry, refresh, proxy timeout or restart can never publish the same
//      campaign twice — POST /api/publish/{platform}/status reconciles an
//      operation whose result was never confirmed.
//
// Helpers that already exist in server.js (platform access/token refresh,
// API wrappers, publish lock, event log) are passed in — nothing is
// re-implemented twice.
// ════════════════════════════════════════════════════════════════
const S = require('../services/campaignSpec');
const img = require('../services/adImages');
const PL = require('../services/publishLedger');

module.exports = function registerPublishRoutes(app, d) {
  const OPTIONS_TTL_MS = 2 * 60 * 1000;
  const _optCache = new Map(); // userId|platform -> { at, options, access }
  const _optInflight = new Map(); // userId|platform -> Promise (concurrent refreshes share one load)
  const ledger = d.publishLedger || PL.createLedger({ store: PL.supabaseStore(d.supabaseAdmin) });

  // ── Which ad account (2026-12 workspaces) ─────────────────────────
  // The account a campaign is checked against / published to: the one the
  // request names (adAccountId), else the campaign's own saved choice
  // (pkg.targets[platform]), validated against the workspace by
  // services/adConnections.js. Publishing with several accounts in the
  // workspace and none chosen is refused (ACCOUNT_REQUIRED) — never a guess.
  const PROV = { meta: 'meta_ads', google: 'google_ads', tiktok: 'tiktok_ads', pinterest: 'pinterest_ads', snapchat: 'snapchat_ads' };
  function chooseTarget(req, platform, opts) {
    const ctx = d.WSC && d.WSC.current();
    if (!ctx) return null;
    const b = req.body || {};
    const t = b.pkg && b.pkg.targets && b.pkg.targets[platform];
    const want = b.adAccountId || (t && t.adAccountId) || null;
    ctx.targets = ctx.targets || {};
    if (want) ctx.targets[PROV[platform]] = String(want).slice(0, 80);
    else if (opts && opts.require) ctx.requireAccount = Object.assign({}, ctx.requireAccount, { [PROV[platform]]: true });
    return want ? String(want) : null;
  }
  function targetKey(platform) {
    const ctx = d.WSC && d.WSC.current();
    if (!ctx) return '';
    const t = ctx.targets && ctx.targets[PROV[platform]];
    return (ctx.workspaceId || '') + '|' + (typeof t === 'string' ? t : '') + '|' + (ctx.requireAccount && ctx.requireAccount[PROV[platform]] ? 'req' : '');
  }
  async function workspaceAccounts(platform) {
    try {
      const ctx = d.WSC && d.WSC.current();
      if (!ctx || !ctx.workspaceId || !d.adConnections) return [];
      return (await d.adConnections.linked(ctx.workspaceId, PROV[platform])).map((x) => ({
        id: x.account.id, externalId: x.account.external_account_id, name: x.account.name || x.account.external_account_id,
        currency: x.account.currency || null, isDefault: !!x.link.is_default, reconnect: x.connection.status !== 'active',
      }));
    } catch (_) { return []; }
  }

  // ── Context: business profile, saved preferences, account facts ──
  async function loadContext(user, platform, live) {
    const db = d.supabaseAdmin;
    const [{ data: profile }, { data: prof }] = await Promise.all([
      db.from('business_profile').select('company_name, website, country, languages, logo_url').eq('user_id', user.id).maybeSingle().then((r) => r, () => ({ data: null })),
      db.from('profiles').select('preferences').eq('id', user.id).maybeSingle().then((r) => r, () => ({ data: null })),
    ]);
    const key = user.id + '|' + platform + '|' + targetKey(platform);
    let cached = _optCache.get(key);
    if (live || !cached || Date.now() - cached.at > OPTIONS_TTL_MS) {
      let p = _optInflight.get(key);
      if (!p) {
        p = loadOptions(user, platform).then((o) => { const c = { at: Date.now(), ...o }; _optCache.set(key, c); return c; }).finally(() => _optInflight.delete(key));
        _optInflight.set(key, p);
      }
      cached = await p;
    }
    const preferences = (prof && prof.preferences && typeof prof.preferences === 'object') ? prof.preferences : {};
    return { profile: profile || {}, preferences, options: cached.options, access: cached.access, optionsAt: cached.at };
  }

  async function loadOptions(user, platform) {
    const options = { connected: false };
    let access = null;
    try {
      if (platform === 'meta') {
        access = await d.getMetaAccess(user);
        options.connected = true;
        options.pageId = access.pageId || null;
        try { const a = await d.metaFetch('/' + access.accountId, access.accessToken, { fields: 'currency' }); options.currency = a.currency || null; } catch (_) {}
        try { const px = await d.metaFetch('/' + access.accountId + '/adspixels', access.accessToken, { fields: 'id,name', limit: '25' }); options.pixels = (px.data || []).map((p) => ({ id: String(p.id), name: p.name || String(p.id) })); } catch (_) {}
        if (access.pageId) {
          try {
            const pg = await d.metaFetch('/' + access.pageId, access.accessToken, { fields: 'instagram_business_account{id,username}' });
            options.instagramChecked = true;
            if (pg.instagram_business_account) { options.instagramUserId = String(pg.instagram_business_account.id); options.instagramUsername = pg.instagram_business_account.username || null; }
          } catch (_) {}
        }
      } else if (platform === 'google') {
        access = await d.getGadsAccess(user);
        options.connected = true;
        try { const rows = await d.gadsQuery(access.accessToken, access.customerId, 'SELECT customer.currency_code FROM customer LIMIT 1', access.loginCustomerId); options.currency = (rows[0] && rows[0].customer && rows[0].customer.currencyCode) || null; } catch (_) {}
        try { const rows = await d.gadsQuery(access.accessToken, access.customerId, "SELECT conversion_action.id FROM conversion_action WHERE conversion_action.status = 'ENABLED'", access.loginCustomerId); options.conversionActions = rows.length; } catch (_) {}
      } else if (platform === 'tiktok') {
        access = await d.getTikTokAccess(user);
        options.connected = true;
        options.identityId = access.identityId || null; options.identityType = access.identityType || null; options.identityName = access.identityName || null;
        try {
          const url = d.TIKTOK_API + '/advertiser/info/?advertiser_ids=' + encodeURIComponent(JSON.stringify([String(access.advertiserId)])) + '&fields=' + encodeURIComponent(JSON.stringify(['currency']));
          const r = await fetch(url, { headers: { 'Access-Token': access.accessToken } });
          const j = await r.json();
          const row = j && j.code === 0 && j.data && Array.isArray(j.data.list) ? j.data.list[0] : null;
          options.currency = (row && row.currency) || null;
        } catch (_) {}
      } else if (platform === 'pinterest') {
        access = await d.getPinterestAccess(user);
        options.connected = true;
        try { const a = await d.pinterestApiRequest(access.accessToken, 'GET', '/ad_accounts/' + access.adAccountId); options.currency = (a && a.currency) || null; } catch (_) {}
        try {
          const t = await d.pinterestApiRequest(access.accessToken, 'GET', '/ad_accounts/' + access.adAccountId + '/conversion_tags');
          const list = Array.isArray(t) ? t : (t && t.items) || [];
          options.conversionTags = list.map((x) => ({ id: String(x.id), name: x.name || String(x.id) }));
        } catch (_) {}
      } else if (platform === 'snapchat') {
        access = await d.getSnapchatAccess(user);
        options.connected = true;
        options.currency = access.currency || null;
        options.profileId = access.profileId || null;
        try {
          const a = d.snapchat().items(await access.request('GET', '/adaccounts/' + encodeURIComponent(access.adAccountId)), 'adaccounts', 'adaccount')[0];
          if (a) { options.currency = a.currency || options.currency; options.timezone = a.timezone || null; }
        } catch (_) {}
      }
    } catch (err) {
      options.connected = false;
      options.connectionError = err && err.message ? String(err.message).slice(0, 200) : 'Not connected';
      // A stable code next to the text, so the app can say it in the user's language.
      options.connectionCode = err && ['ACCOUNT_REQUIRED', 'ACCOUNT_NOT_IN_WORKSPACE', 'CAMPAIGN_ACCOUNT_MISSING'].includes(err.code) ? err.code
        : err && (err.status === 401 || /expired|reconnect|invalid.*token/i.test(String(err.message || ''))) ? 'RECONNECT_REQUIRED' : 'NOT_CONNECTED';
      access = null;
    }
    // The exact account this check / publish uses, and the workspace's choices.
    if (access) { const a = accountOf(platform, access); options.account = { id: access.camoAccountId || null, externalId: a.id, name: a.name }; }
    options.accounts = await workspaceAccounts(platform);
    return { options, access };
  }

  function publicOptions(o) {
    const out = {};
    for (const k of ['connected', 'currency', 'pixels', 'conversionTags', 'instagramUsername', 'pageId', 'identityName', 'conversionActions', 'connectionError', 'connectionCode', 'account', 'accounts']) if (o[k] != null) out[k] = o[k];
    if (o.profileId !== undefined) out.publicProfileSet = !!o.profileId;
    return out;
  }

  function withStructure(pkg, body) {
    const p = JSON.parse(JSON.stringify(pkg || {}));
    const st = body && body.structure;
    if (st && !p.metaStructure && !p.campaignStructure) p.metaStructure = { adSets: st.adSets, adsPerAdSet: st.adsPerAdSet };
    return p;
  }

  // Fixed option lists for the review editors (no account data).
  const CHOICES = {
    countries: S.COUNTRIES.map((c) => ({ iso: c.iso, name: c.name, pinterest: c.pin })),
    languages: Object.entries(S.LANGUAGES).map(([code, l]) => ({ code, name: l.name })),
    goals: S.GOALS,
    metaSpecialCategories: S.META_SPECIAL_CATEGORIES,
    metaConversionEvents: S.META_CONVERSION_EVENTS,
    metaPlacements: S.META_PLACEMENTS,
    pinterestConversionEvents: S.PINTEREST_CONVERSION_EVENTS,
    googleSnippetHeaders: S.GOOGLE_SNIPPET_HEADERS,
    tiktokGoals: S.SUPPORT.tiktok.goals,
    tiktokMinDaily: S.TIKTOK_MIN_ADGROUP_DAILY,
    snapchatMinDaily: S.SNAPCHAT_MIN_DAILY,
  };

  // ── POST /api/campaigns/spec ─────────────────────────────────────
  app.post('/api/campaigns/spec', async (req, res) => {
    const user = await d.getUserFromToken(req);
    if (!user) return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
    const { pkg, platform } = req.body || {};
    if (!pkg || !S.PLATFORMS.includes(platform)) return res.status(400).json({ error: 'A campaign and platform are required.' });
    try {
      chooseTarget(req, platform);
      const ctx = await loadContext(user, platform, !!(req.body && req.body.refresh));
      // Optional edits from the review screen go through the same rules as
      // Oriven Chat (applyChanges); the updated package is returned for the
      // client to save. Nothing is stored here.
      let work = pkg, applied, rejected;
      const changes = req.body && req.body.changes;
      if (changes && typeof changes === 'object') ({ pkg: work, applied, rejected } = S.applyChanges(pkg, platform, changes, ctx));
      const spec = S.buildSpec(withStructure(work, req.body), platform, ctx);
      const issues = S.validate(spec, ctx);
      const out = { ok: true, spec, issues, canPublish: !S.hasErrors(issues), summary: S.summary(spec), options: publicOptions(ctx.options), sections: S.checklist(spec, issues), format: S.formatLabel(spec), budgetLimits: S.budgetLimits(spec.budget.currency), checkedAt: new Date(ctx.optionsAt || Date.now()).toISOString() };
      if (changes) Object.assign(out, { pkg: work, applied, rejected });
      // The recorded publish operation for this campaign, so Launch can show
      // published / unconfirmed honestly (null when the ledger isn't set up).
      const campId = req.body && req.body.campId;
      if (campId && typeof campId === 'string') { try { out.publish = ledger.view(await ledger.get(user.id, platform, campId)); } catch (_) { out.publish = null; } }
      if (req.body && req.body.choices) out.choices = CHOICES;
      res.json(out);
    } catch (err) {
      console.error('[campaigns/spec]', err.message);
      res.status(500).json({ error: 'Could not check this campaign right now.' });
    }
  });

  // Shared publish prelude: lock, live context, spec, validation.
  // Durable-ledger answers that stop a publish before anything is sent.
  const LEDGER_REFUSAL = {
    ALREADY_PUBLISHED: (p) => 'This campaign was already published to ' + platformLabel(p) + '. Publishing it again would create a second campaign — duplicate it in Create if you want another.',
    PUBLISH_IN_PROGRESS: () => 'This campaign is already being published — please wait for it to finish.',
    RESULT_UNCONFIRMED: (p) => 'An earlier publish of this campaign was never confirmed. Check its status first — CAMO won’t send it to ' + platformLabel(p) + ' again until it knows the first attempt didn’t create it.',
  };
  function refuse(res, platform, code, op) {
    return res.status(409).json({ ok: false, code, error: LEDGER_REFUSAL[code](platform), params: { platform: platformLabel(platform) }, publish: ledger.view(op) });
  }
  function ledgerDown(res, err) {
    console.error('[publish] ledger unavailable:', err && err.message);
    return res.status(503).json({ ok: false, code: 'PUBLISH_LEDGER_UNAVAILABLE', error: 'Publishing is temporarily unavailable — CAMO couldn’t record this publish safely. Nothing was sent. Try again in a few minutes.' });
  }

  async function prepare(req, res, platform) {
    const user = await d.getUserFromToken(req);
    if (!user) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return null; }
    const { pkg, campId, opId } = req.body || {};
    if (!pkg) { res.status(400).json({ ok: false, error: 'Campaign package required' }); return null; }
    // The campaign id is the idempotency key — without it a retry can't be recognised.
    if (!campId || typeof campId !== 'string') { res.status(400).json({ ok: false, code: 'CAMPAIGN_ID_REQUIRED', error: 'Save the campaign before publishing it.' }); return null; }
    const lockKey = d.acquirePublishLock(user.id, platform, campId);
    if (!lockKey) { res.status(409).json({ ok: false, error: LEDGER_REFUSAL.PUBLISH_IN_PROGRESS(platform), code: 'PUBLISH_IN_PROGRESS' }); return null; }
    try {
      // Durable state first: an already published / unconfirmed / in-flight
      // campaign is refused before anything else happens.
      let prior;
      try { prior = await ledger.get(user.id, platform, campId); } catch (e) { d.releasePublishLock(lockKey); ledgerDown(res, e); return null; }
      if (prior && (prior.state === 'published' || prior.state === 'unconfirmed' || prior.state === 'publishing')) {
        const code = prior.state === 'published' ? 'ALREADY_PUBLISHED' : (prior.state === 'unconfirmed' || ledger.isStale(prior)) ? 'RESULT_UNCONFIRMED' : 'PUBLISH_IN_PROGRESS';
        if (code === 'RESULT_UNCONFIRMED') { try { prior = await ledger.settleStale(prior); } catch (_) {} }
        d.releasePublishLock(lockKey); refuse(res, platform, code, prior); return null;
      }
      chooseTarget(req, platform, { require: true });
      const ctx = await loadContext(user, platform, true);
      if (!ctx.options.connected || !ctx.access) {
        d.releasePublishLock(lockKey);
        const ac = ctx.options.connectionCode;
        if (ac === 'ACCOUNT_REQUIRED' || ac === 'ACCOUNT_NOT_IN_WORKSPACE' || ac === 'CAMPAIGN_ACCOUNT_MISSING') {
          res.status(409).json({ ok: false, error: ctx.options.connectionError, code: ac, accounts: ctx.options.accounts || [], params: { platform: platformLabel(platform) } });
          return null;
        }
        res.status(400).json({ ok: false, error: ctx.options.connectionError || ('Connect your ' + platform + ' ad account first.'), code: 'NOT_CONNECTED', params: { platform: platformLabel(platform), reason: ctx.options.connectionCode || 'NOT_CONNECTED' } });
        return null;
      }
      const spec = S.buildSpec(withStructure(pkg, req.body), platform, ctx);
      const issues = S.validate(spec, ctx);
      if (S.hasErrors(issues)) {
        d.releasePublishLock(lockKey);
        const errors = issues.filter((i) => i.level === 'error');
        res.status(422).json({ ok: false, code: 'CAMPAIGN_INVALID', error: errors[0].message, issues });
        return null;
      }
      const acct = accountOf(platform, ctx.access);
      let claim;
      try { claim = await ledger.begin({ userId: user.id, platform, campId, opId: opId ? String(opId).slice(0, 80) : null, campaignName: spec.campaign.name, accountId: acct.id }); }
      catch (e) { d.releasePublishLock(lockKey); ledgerDown(res, e); return null; }
      if (!claim.ok) { d.releasePublishLock(lockKey); refuse(res, platform, claim.code, claim.op); return null; }
      return { user, ctx, spec, issues, lockKey, access: ctx.access, op: claim.op, campId, account: acct };
    } catch (err) {
      d.releasePublishLock(lockKey);
      throw err;
    }
  }

  // A publish that threw: everything it created was rolled back (or the
  // leftovers are listed). This is a CONFIRMED failure — code PUBLISH_FAILED
  // tells the client a retry is safe, unlike a timeout with no answer.
  async function fail(res, platform, prep, err, rollback) {
    const user = prep && prep.user;
    console.error('[publish/' + platform + '] failed:', err.message);
    const rb = rollback || { complete: true, leftovers: [] };
    d.logCampaignEvent(user || null, { platform, title: platformLabel(platform) + ' publish failed', detail: err.message + (rb.complete ? '' : ' — ' + rb.leftovers.length + ' paused object(s) could not be removed'), severity: 'high' });
    if (prep && prep.op) { try { await ledger.fail(prep.op, { error: err.message, rollback: rb }); } catch (e) { console.error('[publish/' + platform + '] ledger fail write:', e.message); } }
    return res.status(err.status && err.status >= 400 && err.status < 600 ? err.status : 500).json({ ok: false, code: 'PUBLISH_FAILED', error: err.message || ('Failed to publish to ' + platformLabel(platform)), rollback: { complete: rb.complete, leftovers: rb.leftovers.length } });
  }

  // The ad account the server used (from the user's own integration — never
  // a client-supplied id).
  function accountOf(platform, a) {
    a = a || {};
    const id = platform === 'meta' ? a.accountId : platform === 'google' ? a.customerId : platform === 'tiktok' ? a.advertiserId : a.adAccountId;
    return { id: id ? String(id) : null, name: a.accountName ? String(a.accountName) : null };
  }
  // Success bookkeeping: durable ledger + CAMO's campaign row. Never
  // throws — the platform already created the campaign, so a bookkeeping
  // error must not trigger a rollback.
  async function succeed(prep, platform, out) {
    const ids = { accountName: prep.account.name, adSetIds: out.adSetIds || null, adIds: out.adIds || null, campaignResourceName: out.campaignResourceName || null };
    try { await ledger.succeed(prep.op, { campaignId: out.campaignId, accountId: prep.account.id, ids }); } catch (e) { console.error('[publish/' + platform + '] ledger success write:', e.message); }
    try {
      await d.supabaseAdmin.from('campaigns').update({ status: 'published', external_campaign_id: out.campaignId ? String(out.campaignId) : null, external_account_id: prep.account.id, external_ad_set_ids: out.adSetIds || null, external_ad_ids: out.adIds || null, updated_at: new Date().toISOString(),
        ad_account_id: prep.access.camoAccountId || null, target: targetRecord(platform, prep) })
        .eq('user_id', prep.user.id).eq('client_ref_id', prep.campId);
    } catch (_) { /* the campaigns table is optional here; the client mirrors it too */ }
    // The ledger row remembers the CAMO account too (the column is added by
    // the 2026-12 workspaces migration; ignored where it doesn't exist).
    try { if (prep.access.camoAccountId) await d.supabaseAdmin.from('publish_operations').update({ ad_account_id: prep.access.camoAccountId }).eq('user_id', prep.user.id).eq('platform', platform).eq('client_ref_id', prep.campId); } catch (_) {}
    return { accountId: prep.account.id, accountName: prep.account.name, adAccountId: prep.access.camoAccountId || null, target: targetRecord(platform, prep) };
  }
  // What a campaign keeps about its account (for good): the platform's own
  // account id and name plus CAMO's account row and the Page / Pixel /
  // identity it was published with.
  function targetRecord(platform, prep) {
    const a = prep.access || {};
    return {
      platform, adAccountId: a.camoAccountId || null, externalAccountId: prep.account.id, accountName: prep.account.name,
      pageId: a.pageId || null, pixelId: (a.activePixel && a.activePixel.pixel_id) || null,
      identityId: a.identityId || null, profileId: a.profileId || null, publishedAt: new Date().toISOString(),
    };
  }
  // Runs rollback steps, collecting what could not be removed.
  async function rollbackAll(steps) {
    const leftovers = [];
    for (const [what, id, fn] of steps) { try { await fn(); } catch (e) { leftovers.push({ what, id: String(id) }); } }
    return { complete: !leftovers.length, leftovers };
  }
  const platformLabel = (p) => ({ meta: 'Meta Ads', google: 'Google Ads', tiktok: 'TikTok Ads', pinterest: 'Pinterest Ads', snapchat: 'Snapchat Ads' }[p]);

  // ════════════════════════════════════════════════════════════════
  // META — Marketing API (version from META_GRAPH, v25.0)
  // ════════════════════════════════════════════════════════════════
  app.post('/api/publish/meta', d.requireSubOrFreeStrict, async (req, res) => {
    let prep = null;
    const created = { campaignId: null, adSetIds: [], creativeIds: [], adIds: [] };
    try {
      prep = await prepare(req, res, 'meta');
      if (!prep) return;
      const { spec, access, user } = prep;
      const act = '/' + access.accountId;

      async function post(path, body) {
        const r = await fetch(d.META_GRAPH + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({}, body, { access_token: access.accessToken })) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.error) {
          const e = j.error || {};
          console.error('[publish/meta] Graph API error', JSON.stringify({ path: path.replace(/act_\d+/, 'act_…'), status: r.status, code: e.code, subcode: e.error_subcode, title: e.error_user_title, msg: e.error_user_msg || e.message, trace: e.fbtrace_id }));
          throw Object.assign(new Error(e.error_user_msg || e.message || ('Meta API HTTP ' + r.status)), { status: r.status >= 500 ? 502 : 400 });
        }
        return j;
      }

      // Images → Meta's own storage (image_hash), so ads never depend on a
      // provider URL that may expire.
      const imageHashes = {};
      const isVideo = spec.creative.format === 'VIDEO';
      const urls = isVideo ? [] : Array.from(new Set(spec.adGroups.flatMap((g) => g.ads.map((a) => a.imageUrl)).concat([spec.creative.imageUrl]).filter(Boolean)));
      // Videos → the ad account's video library (advideos, by URL), wait until
      // Meta has processed them, then Meta's preferred thumbnail → image hash
      // (video_data needs a thumbnail). All before anything is created, so a
      // video Meta can't process leaves nothing behind.
      const videoIds = {}, thumbHashes = {};
      if (isVideo) {
        const vurls = Array.from(new Set(spec.adGroups.flatMap((g) => g.ads.map((a) => a.videoUrl || spec.creative.videoUrl)).filter(Boolean)));
        for (const u of vurls) {
          if (!/^https?:\/\//i.test(u)) throw Object.assign(new Error('The video must be stored online before publishing to Meta. Upload it again.'), { status: 422 });
          const up = await post(act + '/advideos', { file_url: u, name: spec.campaign.name + ' — video ' + (vurls.indexOf(u) + 1) });
          if (!up || !up.id) throw new Error('Meta did not return a video id for the uploaded video.');
          const pollMs = d.metaVideoPollMs != null ? d.metaVideoPollMs : 4000, tries = d.metaVideoPollTries || 45;
          let st = null;
          for (let t = 0; t < tries; t++) {
            const info = await d.metaFetch('/' + up.id, access.accessToken, { fields: 'status' });
            st = info && info.status ? info.status.video_status : null;
            if (st === 'ready') break;
            if (st === 'error') {
              const phase = info.status.processing_phase || info.status.uploading_phase || {};
              const why = (phase.errors && phase.errors[0] && phase.errors[0].message) || 'Meta couldn’t process this video.';
              throw Object.assign(new Error('Meta couldn’t process the video: ' + why + ' Use an MP4 or MOV file and try again.'), { status: 422 });
            }
            await new Promise((r) => setTimeout(r, pollMs));
          }
          if (st !== 'ready') throw Object.assign(new Error('Meta is still processing the video. Nothing was created — try publishing again in a few minutes.'), { status: 409, code: 'VIDEO_PROCESSING' });
          const th = await d.metaFetch('/' + up.id + '/thumbnails', access.accessToken, {});
          const list = (th && th.data) || [];
          const pick = list.find((x) => x.is_preferred) || list[0];
          if (!pick || !pick.uri) throw Object.assign(new Error('Meta didn’t return a thumbnail for the video yet. Try publishing again in a minute.'), { status: 409 });
          const tb = await img.fetchImage(pick.uri);
          const tup = await post(act + '/adimages', { bytes: tb.toString('base64') });
          const tfirst = tup && tup.images ? Object.values(tup.images)[0] : null;
          if (!tfirst || !tfirst.hash) throw new Error('Meta did not return an image hash for the video thumbnail.');
          videoIds[u] = up.id; thumbHashes[u] = tfirst.hash;
        }
      }
      for (const u of urls) {
        const bytes = await img.fetchImage(u);
        const up = await post(act + '/adimages', { bytes: bytes.toString('base64') });
        const first = up && up.images ? Object.values(up.images)[0] : null;
        if (!first || !first.hash) throw new Error('Meta did not return an image hash for the uploaded image.');
        imageHashes[u] = first.hash;
      }

      // Languages → Meta locale keys (targeting search), only if the user chose languages.
      let localeKeys = [];
      for (const code of spec.targeting.languages) {
        const name = S.LANGUAGES[code].name;
        const r = await d.metaFetch('/search', access.accessToken, { type: 'adlocale', q: name });
        const list = r.data || [];
        const pick = list.find((x) => x.name === name + ' (All)') || list.find((x) => x.name === name) || list.find((x) => String(x.name).startsWith(name));
        if (!pick) throw Object.assign(new Error('Meta has no language option for ' + name + '. Remove the language or choose another.'), { status: 422 });
        localeKeys.push(pick.key);
      }
      const ids = { imageHashes, localeKeys, videoIds, thumbHashes };

      const campaign = await post(act + '/campaigns', S.payloads.meta.campaign(spec));
      created.campaignId = campaign.id;
      const adSetsOut = [], creativesOut = [], adsOut = [];
      for (let i = 0; i < spec.adGroups.length; i++) {
        const adSet = await post(act + '/adsets', S.payloads.meta.adSet(spec, i, ids, campaign.id));
        created.adSetIds.push(adSet.id);
        adSetsOut.push({ id: adSet.id, name: spec.adGroups[i].name });
        for (const ad of spec.adGroups[i].ads) {
          const cr = await post(act + '/adcreatives', S.payloads.meta.creative(spec, ad, ids));
          created.creativeIds.push(cr.id);
          creativesOut.push({ id: cr.id, adSetId: adSet.id });
          const a = await post(act + '/ads', S.payloads.meta.ad(spec, ad, adSet.id, cr.id));
          created.adIds.push(a.id);
          adsOut.push({ id: a.id, adSetId: adSet.id, creativeId: cr.id });
        }
      }
      d.logCampaignEvent(user, { platform: 'meta', campaignName: spec.campaign.name, title: `Published "${spec.campaign.name}" to Meta Ads`, detail: `${adSetsOut.length} ad set(s), ${adsOut.length} ad(s) created, paused, ready for review.`, severity: 'low' });
      const acct = await succeed(prep, 'meta', { campaignId: campaign.id, adSetIds: created.adSetIds, adIds: created.adIds });
      return res.json(Object.assign({ ok: true, platform: 'meta', status: 'paused', campaignId: campaign.id, adSetId: adSetsOut[0] ? adSetsOut[0].id : null, adSets: adSetsOut, creatives: creativesOut, ads: adsOut, summary: S.summary(spec) }, acct));
    } catch (err) {
      let rb = null;
      if (prep && prep.access) {
        const del = (id) => async () => { const r = await fetch(d.META_GRAPH + '/' + id + '?access_token=' + encodeURIComponent(prep.access.accessToken), { method: 'DELETE' }); if (r && r.ok === false) throw new Error('HTTP ' + r.status); };
        const steps = [];
        created.adIds.slice().reverse().forEach((id) => steps.push(['ad', id, del(id)]));
        created.creativeIds.slice().reverse().forEach((id) => steps.push(['creative', id, del(id)]));
        created.adSetIds.slice().reverse().forEach((id) => steps.push(['ad set', id, del(id)]));
        if (created.campaignId) steps.push(['campaign', created.campaignId, del(created.campaignId)]);
        rb = await rollbackAll(steps);
      }
      return fail(res, 'meta', prep, err, rb);
    } finally {
      if (prep) d.releasePublishLock(prep.lockKey);
    }
  });

  // ════════════════════════════════════════════════════════════════
  // GOOGLE ADS — REST v24 (Search, Performance Max, Demand Gen image + YouTube video, Display)
  // ════════════════════════════════════════════════════════════════
  app.post('/api/publish/google', d.requireSubOrFreeStrict, async (req, res) => {
    let prep = null, gads = null;
    let createdCampaign = null, createdBudget = null;
    try {
      prep = await prepare(req, res, 'google');
      if (!prep) return;
      const { spec, access, user } = prep;
      const cid = access.customerId;
      gads = googleClient(access, spec.campaignType);

      // Location + language resource names, looked up in Google's own constants.
      const geo = spec.targeting.countries.length
        ? await d.gadsQuery(access.accessToken, cid, "SELECT geo_target_constant.resource_name, geo_target_constant.country_code FROM geo_target_constant WHERE geo_target_constant.country_code IN (" + spec.targeting.countries.map((c) => "'" + c + "'").join(',') + ") AND geo_target_constant.target_type = 'Country' AND geo_target_constant.status = 'ENABLED'", access.loginCustomerId)
        : [];
      const geoRns = spec.targeting.countries.map((c) => { const r = geo.find((x) => x.geoTargetConstant && x.geoTargetConstant.countryCode === c); return r ? r.geoTargetConstant.resourceName : null; });
      if (geoRns.some((x) => !x)) throw Object.assign(new Error('Google Ads has no country target for ' + spec.targeting.countries.filter((_, i) => !geoRns[i]).map(S.countryName).join(', ') + '.'), { status: 422 });
      let langRns = [];
      if (spec.targeting.languages.length) {
        const codes = spec.targeting.languages.map((l) => S.GOOGLE_LANG_CODE[l] || l);
        const rows = await d.gadsQuery(access.accessToken, cid, 'SELECT language_constant.resource_name, language_constant.code FROM language_constant WHERE language_constant.code IN (' + codes.map((c) => "'" + c + "'").join(',') + ')', access.loginCustomerId);
        langRns = codes.map((c) => { const r = rows.find((x) => x.languageConstant && x.languageConstant.code === c); return r ? r.languageConstant.resourceName : null; });
        if (langRns.some((x) => !x)) throw Object.assign(new Error('Google Ads has no language target for one of the chosen languages.'), { status: 422 });
      }
      const ids = { geoTargetConstants: geoRns, languageConstants: langRns };

      const budgetDecision = await d.gadsResolveBudgetName(access.accessToken, cid, access.loginCustomerId, spec.campaign.name, spec.campaign.name + ' Budget', spec.campaign.biddingField);

      if (spec.campaignType === 'PERFORMANCE_MAX') {
        const pt = S.payloads.google.pmaxText(spec);
        const square = await img.square(await img.fetchImage(spec.assets.squareImageUrl), 1200);
        const landscape = await img.cropToRatio(await img.fetchImage(spec.assets.landscapeImageUrl), S.G.LANDSCAPE_RATIO, 1200);
        const logo = await img.squareLogo(await img.fetchImage(spec.assets.logoUrl), 1200);
        if (!img.withinRatio(landscape.info, S.G.LANDSCAPE_RATIO) || landscape.info.width < 600) throw Object.assign(new Error('The landscape image is too small for Performance Max (at least 600×314).'), { status: 422 });
        const rn = { budget: budgetDecision.action === 'reuse' ? budgetDecision.resourceName : 'customers/' + cid + '/campaignBudgets/-1', campaign: 'customers/' + cid + '/campaigns/-2', assetGroup: 'customers/' + cid + '/assetGroups/-3' };
        let tmp = -4;
        const ops = [];
        if (budgetDecision.action !== 'reuse') ops.push({ campaignBudgetOperation: { create: Object.assign({ resourceName: rn.budget }, S.payloads.google.budget(spec, budgetDecision.name)) } });
        ops.push({ campaignOperation: { create: Object.assign({ resourceName: rn.campaign }, S.payloads.google.campaign(spec, rn.budget)) } });
        for (const c of S.payloads.google.targetingCriteria(spec, ids, 'campaign', rn.campaign)) ops.push({ campaignCriterionOperation: { create: c } });
        ops.push({ assetGroupOperation: { create: { resourceName: rn.assetGroup, name: spec.adGroups[0].name, campaign: rn.campaign, finalUrls: [spec.tracking.destinationUrl], status: 'ENABLED' } } });
        const addText = (text, fieldType, level) => { const a = 'customers/' + cid + '/assets/' + (tmp--); ops.push({ assetOperation: { create: { resourceName: a, textAsset: { text } } } }); ops.push(level === 'campaign' ? { campaignAssetOperation: { create: { campaign: rn.campaign, asset: a, fieldType } } } : { assetGroupAssetOperation: { create: { assetGroup: rn.assetGroup, asset: a, fieldType } } }); };
        const addImage = (buf, name, fieldType, level) => { const a = 'customers/' + cid + '/assets/' + (tmp--); ops.push({ assetOperation: { create: { resourceName: a, name, imageAsset: { data: buf.toString('base64') } } } }); ops.push(level === 'campaign' ? { campaignAssetOperation: { create: { campaign: rn.campaign, asset: a, fieldType } } } : { assetGroupAssetOperation: { create: { assetGroup: rn.assetGroup, asset: a, fieldType } } }); };
        pt.headlines.forEach((h) => addText(h, 'HEADLINE'));
        addText(pt.longHeadline, 'LONG_HEADLINE');
        pt.descriptions.forEach((x) => addText(x, 'DESCRIPTION'));
        addImage(landscape.buffer, spec.campaign.name + ' Landscape', 'MARKETING_IMAGE');
        addImage(square.buffer, spec.campaign.name + ' Square', 'SQUARE_MARKETING_IMAGE');
        // Brand guidelines (on by default for new PMax campaigns since v21):
        // business name and logo are campaign assets.
        addText(pt.businessName, 'BUSINESS_NAME', 'campaign');
        addImage(logo.buffer, spec.campaign.name + ' Logo', 'LOGO', 'campaign');
        const out = await gads.batch(ops);
        const results = out.mutateOperationResponses || [];
        const campRes = results.find((r) => r.campaignResult);
        const campaignRn = campRes ? campRes.campaignResult.resourceName : null;
        d.logCampaignEvent(user, { platform: 'google', campaignName: spec.campaign.name, title: `Published "${spec.campaign.name}" to Google Ads (Performance Max)`, detail: 'Campaign created, paused, ready for review.', severity: 'low' });
        const pmaxId = campaignRn ? campaignRn.split('/').pop() : null;
        const acctP = await succeed(prep, 'google', { campaignId: pmaxId, campaignResourceName: campaignRn });
        return res.json(Object.assign({ ok: true, platform: 'google', campaignType: 'PERFORMANCE_MAX', status: 'paused', campaignId: pmaxId, campaignResourceName: campaignRn, summary: S.summary(spec) }, acctP));
      }

      // Budget (Search + Demand Gen)
      let budgetRn;
      if (budgetDecision.action === 'reuse') budgetRn = budgetDecision.resourceName;
      else { const b = await gads.mutate('campaignBudgets', [{ create: S.payloads.google.budget(spec, budgetDecision.name) }]); budgetRn = b.results[0].resourceName; createdBudget = budgetRn; }
      const c = await gads.mutate('campaigns', [{ create: S.payloads.google.campaign(spec, budgetRn) }]);
      const campaignRn = c.results[0].resourceName;
      createdCampaign = campaignRn;

      if (spec.campaignType === 'DEMAND_GEN' && spec.creative && spec.creative.format === 'YOUTUBE_VIDEO') {
        // YouTube video ads: logo + one YouTube asset per video, then per ad group the
        // location/language criteria (Demand Gen: ad group level) and a video responsive ad per ad.
        const logo = await img.squareLogo(await img.fetchImage(spec.assets.logoUrl), 1200);
        const vids = Array.from(new Set(spec.adGroups.flatMap((g) => g.ads.map((a) => a.youtubeVideoId)).filter(Boolean)));
        const made = await gads.mutate('assets', [{ create: { name: spec.campaign.name + ' Logo', type: 'IMAGE', imageAsset: { data: logo.buffer.toString('base64') } } }].concat(vids.map((v) => ({ create: S.payloads.google.youtubeAsset(spec, v) }))));
        const vIds = { logoAsset: made.results[0].resourceName, videos: {} };
        vids.forEach((v, i) => { vIds.videos[v] = made.results[i + 1].resourceName; });
        const groupsOut = [];
        for (let i = 0; i < spec.adGroups.length; i++) {
          const grp = spec.adGroups[i];
          const ag = await gads.mutate('adGroups', [{ create: { name: grp.name, campaign: campaignRn, status: 'ENABLED' } }]);
          const agRn = ag.results[0].resourceName;
          const crit = S.payloads.google.targetingCriteria(spec, ids, 'adGroup', agRn);
          if (crit.length) await gads.mutate('adGroupCriteria', crit.map((x) => ({ create: x })));
          await gads.mutate('adGroupAds', grp.ads.map((ad) => ({ create: S.payloads.google.demandGenVideoAd(spec, ad, vIds, agRn) })));
          groupsOut.push({ resourceName: agRn, name: grp.name, ads: grp.ads.length });
        }
        d.logCampaignEvent(user, { platform: 'google', campaignName: spec.campaign.name, title: `Published "${spec.campaign.name}" to Google Ads (Demand Gen video)`, detail: `${groupsOut.length} ad group(s) created, paused, ready for review.`, severity: 'low' });
        const acctV = await succeed(prep, 'google', { campaignId: campaignRn.split('/').pop(), campaignResourceName: campaignRn, adSetIds: groupsOut.map((g) => g.resourceName) });
        return res.json(Object.assign({ ok: true, platform: 'google', campaignType: 'DEMAND_GEN', format: 'youtube_video', status: 'paused', campaignId: campaignRn.split('/').pop(), campaignResourceName: campaignRn, adGroups: groupsOut, summary: S.summary(spec) }, acctV));
      }

      if (spec.campaignType === 'DISPLAY') {
        // Location + language at campaign level; per ad group a DISPLAY_STANDARD group and
        // a responsive display ad per ad, each with its own square and landscape image.
        const crit = S.payloads.google.targetingCriteria(spec, ids, 'campaign', campaignRn);
        if (crit.length) await gads.mutate('campaignCriteria', crit.map((x) => ({ create: x })));
        let logoAsset = null;
        if (spec.assets.logoUrl) {
          const logo = await img.squareLogo(await img.fetchImage(spec.assets.logoUrl), 1200);
          logoAsset = (await gads.mutate('assets', [{ create: { name: spec.campaign.name + ' Logo', type: 'IMAGE', imageAsset: { data: logo.buffer.toString('base64') } } }])).results[0].resourceName;
        }
        const imgAssets = {};
        const imageAsset = async (url, kind) => {
          const key = kind + '|' + url; if (imgAssets[key]) return imgAssets[key];
          const buf = await img.fetchImage(url);
          const out = kind === 'square' ? await img.square(buf, 1200) : await img.cropToRatio(buf, S.G.LANDSCAPE_RATIO, 1200);
          if (kind === 'landscape' && (!img.withinRatio(out.info, S.G.LANDSCAPE_RATIO) || out.info.width < S.G_DISPLAY.LANDSCAPE_MIN_W)) throw Object.assign(new Error('A landscape image is too small for display ads (at least 600×314).'), { status: 422 });
          if (kind === 'square' && out.info && out.info.width < S.G_DISPLAY.SQUARE_MIN) throw Object.assign(new Error('A square image is too small for display ads (at least 300×300).'), { status: 422 });
          const rn = (await gads.mutate('assets', [{ create: { name: spec.campaign.name + ' ' + kind + ' ' + (Object.keys(imgAssets).length + 1), type: 'IMAGE', imageAsset: { data: out.buffer.toString('base64') } } }])).results[0].resourceName;
          imgAssets[key] = rn; return rn;
        };
        const groupsOut = [];
        for (let i = 0; i < spec.adGroups.length; i++) {
          const grp = spec.adGroups[i];
          const ag = await gads.mutate('adGroups', [{ create: S.payloads.google.displayAdGroup(spec, i, campaignRn) }]);
          const agRn = ag.results[0].resourceName;
          const ops = [];
          for (const ad of grp.ads) ops.push({ create: S.payloads.google.responsiveDisplayAd(spec, ad, { square: await imageAsset(ad.squareImageUrl, 'square'), landscape: await imageAsset(ad.landscapeImageUrl, 'landscape'), logo: logoAsset }, agRn) });
          await gads.mutate('adGroupAds', ops);
          groupsOut.push({ resourceName: agRn, name: grp.name, ads: grp.ads.length });
        }
        d.logCampaignEvent(user, { platform: 'google', campaignName: spec.campaign.name, title: `Published "${spec.campaign.name}" to Google Ads (Display)`, detail: `${groupsOut.length} ad group(s) created, paused, ready for review.`, severity: 'low' });
        const acctDi = await succeed(prep, 'google', { campaignId: campaignRn.split('/').pop(), campaignResourceName: campaignRn, adSetIds: groupsOut.map((g) => g.resourceName) });
        return res.json(Object.assign({ ok: true, platform: 'google', campaignType: 'DISPLAY', status: 'paused', campaignId: campaignRn.split('/').pop(), campaignResourceName: campaignRn, adGroups: groupsOut, summary: S.summary(spec) }, acctDi));
      }

      if (spec.campaignType === 'DEMAND_GEN') {
        const ag = await gads.mutate('adGroups', [{ create: { name: spec.adGroups[0].name, campaign: campaignRn, status: 'ENABLED' } }]);
        const agRn = ag.results[0].resourceName;
        const crit = S.payloads.google.targetingCriteria(spec, ids, 'adGroup', agRn);
        if (crit.length) await gads.mutate('adGroupCriteria', crit.map((x) => ({ create: x })));
        const square = await img.square(await img.fetchImage(spec.assets.squareImageUrl), 1200);
        const logo = await img.squareLogo(await img.fetchImage(spec.assets.logoUrl), 1200);
        const assetOps = [{ create: { name: spec.campaign.name + ' Square', type: 'IMAGE', imageAsset: { data: square.buffer.toString('base64') } } }, { create: { name: spec.campaign.name + ' Logo', type: 'IMAGE', imageAsset: { data: logo.buffer.toString('base64') } } }];
        let landscape = null;
        if (spec.assets.landscapeImageUrl) { landscape = await img.cropToRatio(await img.fetchImage(spec.assets.landscapeImageUrl), S.G.LANDSCAPE_RATIO, 1200); assetOps.push({ create: { name: spec.campaign.name + ' Landscape', type: 'IMAGE', imageAsset: { data: landscape.buffer.toString('base64') } } }); }
        const assets = await gads.mutate('assets', assetOps);
        const aIds = { squareAsset: assets.results[0].resourceName, logoAsset: assets.results[1].resourceName, landscapeAsset: landscape ? assets.results[2].resourceName : null };
        await gads.mutate('adGroupAds', [{ create: S.payloads.google.demandGenAd(spec, aIds, agRn) }]);
        d.logCampaignEvent(user, { platform: 'google', campaignName: spec.campaign.name, title: `Published "${spec.campaign.name}" to Google Ads (Demand Gen)`, detail: 'Campaign created, paused, ready for review.', severity: 'low' });
        const acctD = await succeed(prep, 'google', { campaignId: campaignRn.split('/').pop(), campaignResourceName: campaignRn });
        return res.json(Object.assign({ ok: true, platform: 'google', campaignType: 'DEMAND_GEN', status: 'paused', campaignId: campaignRn.split('/').pop(), campaignResourceName: campaignRn, summary: S.summary(spec) }, acctD));
      }

      // SEARCH
      const crit = S.payloads.google.targetingCriteria(spec, ids, 'campaign', campaignRn).concat(S.payloads.google.negativeKeywords(spec, campaignRn));
      if (crit.length) await gads.mutate('campaignCriteria', crit.map((x) => ({ create: x })));
      const extra = S.payloads.google.searchAssets(spec);
      if (extra.length) {
        const made = await gads.mutate('assets', extra.map((x) => ({ create: x.asset })));
        await gads.mutate('campaignAssets', made.results.map((r, i) => ({ create: { campaign: campaignRn, asset: r.resourceName, fieldType: extra[i].fieldType } })));
      }
      const groupsOut = [];
      for (let i = 0; i < spec.adGroups.length; i++) {
        const grp = spec.adGroups[i];
        const ag = await gads.mutate('adGroups', [{ create: { name: grp.name, campaign: campaignRn, status: 'ENABLED', type: 'SEARCH_STANDARD' } }]);
        const agRn = ag.results[0].resourceName;
        if (grp.keywords.length) await gads.mutate('adGroupCriteria', grp.keywords.map((k) => ({ create: { adGroup: agRn, status: 'ENABLED', keyword: { text: k.text, matchType: k.matchType } } })));
        await gads.mutate('adGroupAds', grp.ads.map((ad) => ({ create: S.payloads.google.rsa(spec, ad, agRn) })));
        groupsOut.push({ resourceName: agRn, name: grp.name, keywords: grp.keywords.length, ads: grp.ads.length });
      }
      d.logCampaignEvent(user, { platform: 'google', campaignName: spec.campaign.name, title: `Published "${spec.campaign.name}" to Google Ads (Search)`, detail: `${groupsOut.length} ad group(s) created, paused, ready for review.`, severity: 'low' });
      const acctS = await succeed(prep, 'google', { campaignId: campaignRn.split('/').pop(), campaignResourceName: campaignRn, adSetIds: groupsOut.map((g) => g.resourceName) });
      return res.json(Object.assign({ ok: true, platform: 'google', campaignType: 'SEARCH', status: 'paused', campaignId: campaignRn.split('/').pop(), campaignResourceName: campaignRn, adGroups: groupsOut, summary: S.summary(spec) }, acctS));
    } catch (err) {
      // Removing the campaign removes its ad groups, ads, criteria and asset
      // links. Sitelink/callout/snippet ASSETS themselves can't be removed
      // through the Google Ads API; unlinked, they never serve.
      let rb = null;
      if (gads) {
        const steps = [];
        if (createdCampaign) steps.push(['campaign', createdCampaign, () => gads.mutate('campaigns', [{ remove: createdCampaign }])]);
        if (createdBudget) steps.push(['budget', createdBudget, () => gads.mutate('campaignBudgets', [{ remove: createdBudget }])]);
        rb = await rollbackAll(steps);
        rb.leftovers.forEach((x) => console.error('[publish/google] rollback failed:', x.what));
      }
      return fail(res, 'google', prep, err, rb);
    } finally {
      if (prep) d.releasePublishLock(prep.lockKey);
    }
  });

  function googleClient(access, campaignType) {
    const base = 'https://googleads.googleapis.com/v24/customers/' + access.customerId;
    const headers = { Authorization: 'Bearer ' + access.accessToken, 'developer-token': d.GOOGLE_ADS_DEVELOPER_TOKEN || '', 'Content-Type': 'application/json' };
    if (access.loginCustomerId && access.loginCustomerId !== access.customerId) headers['login-customer-id'] = access.loginCustomerId;
    function errMsg(j) {
      const g = (j && j.error && Array.isArray(j.error.details) && j.error.details[0]) || {};
      const codes = (g.errors || []).map((e) => (e.errorCode ? JSON.stringify(e.errorCode) : '') + (e.message ? ' ' + e.message : '')).filter(Boolean);
      return ((j && j.error && j.error.message) || 'Google Ads API error') + (codes.length ? ' [' + codes.join('; ') + ']' : '');
    }
    async function call(url, body, label) {
      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.error('[publish/google] API error | resource:', label, '| campaignType:', campaignType, '| error:', JSON.stringify(j.error || j).slice(0, 2000));
        if (d.extractGadsPolicyFindings) { const f = d.extractGadsPolicyFindings(j, label); if (f.some((x) => x.isPolicyFinding)) console.error('[publish/google] POLICY_FINDING', JSON.stringify(f.filter((x) => x.isPolicyFinding))); }
        throw Object.assign(new Error(errMsg(j)), { status: r.status >= 500 ? 502 : 400 });
      }
      return j;
    }
    return {
      mutate: (resource, operations) => call(base + '/' + resource + ':mutate', { operations }, resource),
      batch: (mutateOperations) => call(base + '/googleAds:mutate', { mutateOperations }, 'batch mutate'),
    };
  }

  // ════════════════════════════════════════════════════════════════
  // TIKTOK — Business API v1.3 (video ads, Traffic / Awareness)
  // ════════════════════════════════════════════════════════════════
  app.post('/api/publish/tiktok', d.requireSubOrFreeStrict, async (req, res) => {
    let prep = null;
    const created = { campaignId: null, adGroupIds: [], adIds: [] };
    try {
      prep = await prepare(req, res, 'tiktok');
      if (!prep) return;
      const { spec, access, user } = prep;
      const adv = access.advertiserId;
      const tk = (path, body) => d.tiktokPost(path, access.accessToken, body);
      const httpUrl = (u, what) => { if (!/^https?:\/\//i.test(String(u || ''))) throw Object.assign(new Error('The ' + what + ' must be stored online before publishing to TikTok. Generate or upload it again.'), { status: 422 }); return u; };

      // Every distinct video (an ad may have its own) is uploaded once, with its cover.
      const vurls = Array.from(new Set(spec.adGroups.flatMap((g) => g.ads.map((a) => a.videoUrl || spec.creative.videoUrl)).filter(Boolean)));
      if (!vurls.length) vurls.push(spec.creative.videoUrl);
      const videoIds = {}, coverIds = {};
      let videoId = null, coverImageId = null;
      for (const vu of vurls) {
      const vid = await tk('/file/video/ad/upload/', { advertiser_id: adv, upload_type: 'UPLOAD_BY_URL', video_url: httpUrl(vu, 'video') });
      const oneVideo = (Array.isArray(vid) ? vid[0] : vid) && (Array.isArray(vid) ? vid[0] : vid).video_id;
      if (!oneVideo) throw new Error('TikTok did not return a video_id for the uploaded video.');
      // Cover image: the campaign's own image when there is one; otherwise
      // the cover frame TikTok extracts from the uploaded video
      // (GET /file/video/ad/info/ → video_cover_url), re-uploaded as an ad
      // image. Create's video mode never generates an image, so without
      // this every Create-made TikTok campaign was blocked at Launch.
      let coverUrl = vurls.length === 1 ? spec.creative.coverImageUrl : null;
      if (!coverUrl) {
        if (!d.tiktokGet) throw Object.assign(new Error('TikTok video ads need a cover image. Add an image to this campaign.'), { status: 422 });
        const info = await d.tiktokGet('/file/video/ad/info/', access.accessToken, { advertiser_id: adv, video_ids: JSON.stringify([oneVideo]) });
        const list = (info && (info.list || info)) || [];
        const first = Array.isArray(list) ? list[0] : null;
        coverUrl = first && (first.video_cover_url || first.poster_url || first.preview_url_cover);
        if (!coverUrl) throw Object.assign(new Error('TikTok didn’t return a cover frame for this video yet. Add an image to this campaign as the cover, or try again in a minute.'), { status: 422 });
      }
      const cover = await tk('/file/image/ad/upload/', { advertiser_id: adv, upload_type: 'UPLOAD_BY_URL', image_url: httpUrl(coverUrl, 'cover image') });
      const oneCover = (Array.isArray(cover) ? cover[0] : cover) && (Array.isArray(cover) ? cover[0] : cover).image_id;
      if (!oneCover) throw new Error('TikTok did not return an image_id for the cover image.');
      videoIds[vu] = oneVideo; coverIds[vu] = oneCover;
      if (!videoId) { videoId = oneVideo; coverImageId = oneCover; }
      }
      const locationIds = spec.targeting.countries.map((c) => String(S.COUNTRY_BY_ISO[c].geo));
      const ids = { videoId, coverImageId, videoIds, coverIds, locationIds };

      const camp = await tk('/campaign/create/', S.payloads.tiktok.campaign(spec, adv));
      const campaignId = camp && camp.campaign_id;
      if (!campaignId) throw new Error('TikTok did not return a campaign_id');
      created.campaignId = campaignId;
      const start = new Date(Date.now() + 5 * 60000).toISOString().slice(0, 19).replace('T', ' ');
      const groupsOut = [], adsOut = [];
      for (let i = 0; i < spec.adGroups.length; i++) {
        const ag = await tk('/adgroup/create/', S.payloads.tiktok.adGroup(spec, i, ids, adv, campaignId, start));
        const agId = ag && ag.adgroup_id;
        if (!agId) throw new Error('TikTok did not return an adgroup_id');
        created.adGroupIds.push(agId);
        groupsOut.push({ id: agId, name: spec.adGroups[i].name });
        for (const ad of spec.adGroups[i].ads) {
          const a = await tk('/ad/create/', S.payloads.tiktok.ad(spec, ad, ids, adv, agId));
          const adId = a && a.ad_ids && a.ad_ids[0];
          if (!adId) throw new Error('TikTok did not return an ad_id');
          created.adIds.push(adId);
          adsOut.push({ id: adId, adGroupId: agId });
        }
      }
      d.logCampaignEvent(user, { platform: 'tiktok', campaignName: spec.campaign.name, title: `Published "${spec.campaign.name}" to TikTok Ads`, detail: `Campaign created, paused, ready for review (${groupsOut.length} ad group(s), ${adsOut.length} ad(s)).`, severity: 'low' });
      const acctT = await succeed(prep, 'tiktok', { campaignId: String(campaignId), adSetIds: created.adGroupIds, adIds: created.adIds });
      return res.json(Object.assign({ ok: true, platform: 'tiktok', status: 'paused', campaignId: String(campaignId), adGroups: groupsOut, ads: adsOut, summary: S.summary(spec) }, acctT));
    } catch (err) {
      let rb = null;
      if (prep && prep.access) {
        const a = prep.access;
        const st = (path, body) => () => d.tiktokPost(path, a.accessToken, body);
        const steps = [];
        if (created.adIds.length) steps.push(['ads', created.adIds.join(','), st('/ad/status/update/', { advertiser_id: a.advertiserId, ad_ids: created.adIds, operation_status: 'DELETE' })]);
        if (created.adGroupIds.length) steps.push(['ad groups', created.adGroupIds.join(','), st('/adgroup/status/update/', { advertiser_id: a.advertiserId, adgroup_ids: created.adGroupIds, operation_status: 'DELETE' })]);
        if (created.campaignId) steps.push(['campaign', created.campaignId, st('/campaign/status/update/', { advertiser_id: a.advertiserId, campaign_ids: [created.campaignId], operation_status: 'DELETE' })]);
        rb = await rollbackAll(steps);
        rb.leftovers.forEach((x) => console.error('[publish/tiktok] rollback failed', x.what));
      }
      return fail(res, 'tiktok', prep, err, rb);
    } finally {
      if (prep) d.releasePublishLock(prep.lockKey);
    }
  });

  // ════════════════════════════════════════════════════════════════
  // PINTEREST — API v5
  // ════════════════════════════════════════════════════════════════
  app.post('/api/publish/pinterest', d.requireSubOrFreeStrict, async (req, res) => {
    let prep = null;
    const created = { pinIds: [], campaignId: null, adGroupIds: [], adIds: [] };
    try {
      prep = await prepare(req, res, 'pinterest');
      if (!prep) return;
      const { spec, access, user } = prep;
      const acct = '/ad_accounts/' + access.adAccountId;
      const pr = (method, path, body) => d.pinterestApiRequest(access.accessToken, method, path, body);

      const camp = await pr('POST', acct + '/campaigns', S.payloads.pinterest.campaign(spec));
      if (!camp || !camp.id) throw new Error('Pinterest did not return a campaign id');
      created.campaignId = camp.id;
      const boardId = await d.pinterestGetOrCreateAdsBoard(access.accessToken);
      const pinMeta = { title: spec.pin.title, description: spec.pin.description, altText: spec.pin.altText, link: S.withParams(spec.tracking.destinationUrl, spec.tracking.urlParams) };
      const pinIds = [];
      const perAdPins = !!(spec.structure && spec.structure.explicit);
      const pinFor = {};
      if (perAdPins) {
        // Manual Create: each ad is its own Pin (own title, description, alt text and media).
        for (const grp of spec.adGroups) for (const ad of grp.ads) {
          const meta = { title: ad.pin.title, description: ad.pin.description, altText: ad.pin.altText, link: pinMeta.link };
          const media = spec.creative.format === 'VIDEO' ? (ad.videoUrl || spec.creative.videoUrl) : (ad.imageUrl || spec.creative.imageUrl);
          if (!/^https?:\/\//i.test(String(media || ''))) throw Object.assign(new Error('Every Pin’s ' + (spec.creative.format === 'VIDEO' ? 'video' : 'image') + ' must be stored online before publishing to Pinterest. Upload it again.'), { status: 422 });
          const id = spec.creative.format === 'VIDEO' ? await d.pinterestCreateVideoPin(access.accessToken, boardId, media, meta) : await d.pinterestCreateImagePin(access.accessToken, boardId, media, meta);
          created.pinIds.push(id); pinIds.push(id); pinFor[ad.name] = id;
        }
      } else if (spec.creative.format === 'VIDEO') {
        const id = await d.pinterestCreateVideoPin(access.accessToken, boardId, spec.creative.videoUrl, pinMeta);
        created.pinIds.push(id); pinIds.push(id);
      } else {
        for (const u of spec.creative.images) {
          if (!/^https?:\/\//i.test(u)) throw Object.assign(new Error('The image must be stored online before publishing to Pinterest. Generate or upload it again.'), { status: 422 });
          const id = await d.pinterestCreateImagePin(access.accessToken, boardId, u, pinMeta);
          created.pinIds.push(id); pinIds.push(id);
        }
      }
      if (!pinIds.length) throw new Error('Pinterest publish did not produce any Pin');
      const groupsOut = [], adsOut = [];
      let n = 0;
      for (let i = 0; i < spec.adGroups.length; i++) {
        const ag = await pr('POST', acct + '/ad_groups', S.payloads.pinterest.adGroup(spec, i, camp.id));
        if (!ag || !ag.id) throw new Error('Pinterest did not return an ad group id');
        created.adGroupIds.push(ag.id);
        groupsOut.push({ id: ag.id, name: spec.adGroups[i].name });
        for (const ad of spec.adGroups[i].ads) {
          const pinId = perAdPins ? pinFor[ad.name] : pinIds[n++ % pinIds.length];
          const a = await pr('POST', acct + '/ads', S.payloads.pinterest.ad(spec, ad, ag.id, pinId));
          if (!a || !a.id) throw new Error('Pinterest did not return an ad id');
          created.adIds.push(a.id);
          adsOut.push({ id: a.id, adGroupId: ag.id, pinId });
        }
      }
      d.logCampaignEvent(user, { platform: 'pinterest', campaignName: spec.campaign.name, title: `Published "${spec.campaign.name}" to Pinterest Ads`, detail: `Campaign created, paused, ready for review (${groupsOut.length} ad group(s), ${adsOut.length} ad(s)).`, severity: 'low' });
      const acctPi = await succeed(prep, 'pinterest', { campaignId: String(camp.id), adSetIds: created.adGroupIds, adIds: created.adIds });
      return res.json(Object.assign({ ok: true, platform: 'pinterest', status: 'paused', campaignId: String(camp.id), adGroups: groupsOut, ads: adsOut, pinIds: pinIds.map(String), summary: S.summary(spec) }, acctPi));
    } catch (err) {
      let rb = null;
      if (prep && prep.access) {
        const a = prep.access;
        const steps = [];
        if (created.adIds.length) steps.push(['ads', created.adIds.join(','), () => d.pinterestArchiveEntities(a.accessToken, a.adAccountId, 'ads', created.adIds)]);
        if (created.adGroupIds.length) steps.push(['ad groups', created.adGroupIds.join(','), () => d.pinterestArchiveEntities(a.accessToken, a.adAccountId, 'ad_groups', created.adGroupIds)]);
        if (created.campaignId) steps.push(['campaign', created.campaignId, () => d.pinterestArchiveEntities(a.accessToken, a.adAccountId, 'campaigns', [created.campaignId])]);
        created.pinIds.forEach((id) => steps.push(['pin', id, () => d.pinterestApiRequest(a.accessToken, 'DELETE', '/pins/' + id)]));
        rb = await rollbackAll(steps);
      }
      return fail(res, 'pinterest', prep, err, rb);
    } finally {
      if (prep) d.releasePublishLock(prep.lockKey);
    }
  });

  // ════════════════════════════════════════════════════════════════
  // SNAPCHAT — Snap Marketing API v1
  //   media (Top Snap 1080×1920) → campaign → ad squad(s) → WEB_VIEW
  //   creative per ad → ad (REMOTE_WEBPAGE). Everything PAUSED. Media is
  //   uploaded first so a bad image/video fails before anything is created.
  //   Rollback deletes the ads, ad squads and campaign it created; Snap has
  //   no delete for creatives or media — those stay in the ad account's
  //   library, unused, and never deliver.
  // ════════════════════════════════════════════════════════════════
  async function snapVideoBytes(url) {
    const r = await require('../services/safeFetch').safeFetch(url);
    if (!r.ok) throw Object.assign(new Error('Could not download the campaign video (HTTP ' + r.status + '). Generate or upload it again.'), { status: 422 });
    const ct = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const buf = Buffer.from(await r.arrayBuffer());
    const isMov = ct === 'video/quicktime' || /\.mov(\?|$)/i.test(url);
    if (ct && !/^video\/(mp4|quicktime)$/.test(ct) && !/octet-stream/.test(ct)) throw Object.assign(new Error('Snapchat accepts MP4 or MOV videos (this file is "' + ct + '").'), { status: 422 });
    return { buffer: buf, contentType: isMov ? 'video/quicktime' : 'video/mp4', fileName: isMov ? 'camo-video.mov' : 'camo-video.mp4' };
  }
  app.post('/api/publish/snapchat', d.requireSubOrFreeStrict, async (req, res) => {
    let prep = null;
    const created = { campaignId: null, adSquadIds: [], adIds: [], creativeIds: [], mediaIds: [] };
    try {
      prep = await prepare(req, res, 'snapchat');
      if (!prep) return;
      const { spec, access, user } = prep;
      const SN = d.snapchat();
      const acct = access.adAccountId;
      const call = (m, p, b) => access.request(m, p, b);
      const tok = () => access.accessToken;

      // 1. Media
      const mediaFor = {};
      if (spec.creative.format === 'VIDEO') {
        // Each distinct video once (an ad may carry its own).
        const vurls = Array.from(new Set(spec.adGroups.flatMap((g) => g.ads.map((a) => a.videoUrl || spec.creative.videoUrl)).filter(Boolean)));
        for (const vu of vurls) {
          const v = await snapVideoBytes(vu);
          const id = await SN.uploadMedia(tok(), acct, { type: 'VIDEO', name: spec.campaign.name + ' — video' + (vurls.length > 1 ? ' ' + (vurls.indexOf(vu) + 1) : ''), buffer: v.buffer, fileName: v.fileName, contentType: v.contentType });
          created.mediaIds.push(id); mediaFor['video|' + vu] = id; if (!mediaFor.__video) mediaFor.__video = id;
        }
      } else {
        const urls = Array.from(new Set(spec.adGroups.flatMap((g) => g.ads.map((a) => a.imageUrl)).concat([spec.creative.imageUrl]).filter(Boolean)));
        for (const u of urls) {
          const framed = await SN.topSnapImage(await img.fetchImage(u));
          const id = await SN.uploadMedia(tok(), acct, { type: 'IMAGE', name: spec.campaign.name + ' — image ' + (urls.indexOf(u) + 1), buffer: framed, fileName: 'orivenai-image.jpg', contentType: 'image/jpeg' });
          created.mediaIds.push(id); mediaFor[u] = id;
        }
      }
      const mediaOf = (ad) => (spec.creative.format === 'VIDEO' ? (mediaFor['video|' + (ad.videoUrl || spec.creative.videoUrl)] || mediaFor.__video) : (mediaFor[ad.imageUrl] || mediaFor[spec.creative.imageUrl]));

      // 2. Campaign, 3. ad squads → creative + ad per ad
      const start = new Date(Date.now() + 60 * 1000).toISOString();
      const camp = SN.created(await call('POST', '/adaccounts/' + encodeURIComponent(acct) + '/campaigns', S.payloads.snapchat.campaign(spec, acct, start)), 'campaigns', 'campaign');
      created.campaignId = String(camp.id);
      const squadsOut = [], adsOut = [];
      for (let i = 0; i < spec.adGroups.length; i++) {
        const sq = SN.created(await call('POST', '/campaigns/' + encodeURIComponent(camp.id) + '/adsquads', S.payloads.snapchat.adSquad(spec, i, camp.id, start)), 'adsquads', 'adsquad');
        created.adSquadIds.push(String(sq.id));
        squadsOut.push({ id: String(sq.id), name: spec.adGroups[i].name });
        for (const ad of spec.adGroups[i].ads) {
          const mediaId = mediaOf(ad);
          if (!mediaId) throw Object.assign(new Error('No image or video was uploaded for ' + ad.name + '.'), { status: 422 });
          const cr = SN.created(await call('POST', '/adaccounts/' + encodeURIComponent(acct) + '/creatives', S.payloads.snapchat.creative(spec, ad, acct, mediaId)), 'creatives', 'creative');
          created.creativeIds.push(String(cr.id));
          const a = SN.created(await call('POST', '/adsquads/' + encodeURIComponent(sq.id) + '/ads', S.payloads.snapchat.ad(spec, ad, sq.id, cr.id)), 'ads', 'ad');
          created.adIds.push(String(a.id));
          adsOut.push({ id: String(a.id), adSquadId: String(sq.id), creativeId: String(cr.id), reviewStatus: a.review_status || null });
        }
      }
      d.logCampaignEvent(user, { platform: 'snapchat', campaignName: spec.campaign.name, title: 'Published "' + spec.campaign.name + '" to Snapchat Ads', detail: 'Campaign created, paused, ready for review (' + squadsOut.length + ' ad squad(s), ' + adsOut.length + ' ad(s)). Snapchat reviews new ads before they deliver.', severity: 'low' });
      const acctSn = await succeed(prep, 'snapchat', { campaignId: created.campaignId, adSetIds: created.adSquadIds, adIds: created.adIds });
      return res.json(Object.assign({ ok: true, platform: 'snapchat', status: 'paused', campaignId: created.campaignId, adSquads: squadsOut, ads: adsOut, summary: S.summary(spec) }, acctSn));
    } catch (err) {
      let rb = null;
      if (prep && prep.access) {
        const SN = d.snapchat();
        const t = prep.access.accessToken;
        const steps = [];
        created.adIds.forEach((id) => steps.push(['ad', id, () => SN.remove(t, 'ads', id)]));
        created.adSquadIds.forEach((id) => steps.push(['ad squad', id, () => SN.remove(t, 'adsquads', id)]));
        if (created.campaignId) steps.push(['campaign', created.campaignId, () => SN.remove(t, 'campaigns', created.campaignId)]);
        rb = await rollbackAll(steps);
      }
      return fail(res, 'snapchat', prep, err, rb);
    } finally {
      if (prep) d.releasePublishLock(prep.lockKey);
    }
  });

  // ════════════════════════════════════════════════════════════════
  // POST /api/publish/:platform/status — what happened to this campaign's
  // publish. Read-only towards the platform: it never creates anything.
  //   { campId }                       → the recorded state; for an
  //     unconfirmed one, CAMO looks for the campaign on the platform by
  //     its exact name, created after the attempt started.
  //   { campId, confirmNotCreated:true } → the user checked the ad account
  //     themselves; the attempt is closed so publishing is allowed again.
  // ════════════════════════════════════════════════════════════════
  const NAME_SLACK_MS = 2 * 60 * 1000;
  async function findByName(platform, access, name, startedAt) {
    const after = new Date(startedAt).getTime() - NAME_SLACK_MS;
    const fresh = (t) => { const ms = typeof t === 'number' ? (t < 1e12 ? t * 1000 : t) : new Date(String(t).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(t)) ? '' : 'Z')).getTime(); return !isFinite(ms) || ms >= after; };
    if (platform === 'meta') {
      const r = await d.metaFetch('/' + access.accountId + '/campaigns', access.accessToken, { fields: 'id,name,created_time,effective_status', filtering: JSON.stringify([{ field: 'name', operator: 'EQUAL', value: name }]), limit: '50' });
      return (r.data || []).filter((c) => c.name === name && fresh(c.created_time)).map((c) => ({ id: String(c.id), status: c.effective_status || null }));
    }
    if (platform === 'google') {
      // Google Ads campaign names are unique among non-removed campaigns.
      const q = "SELECT campaign.id, campaign.name, campaign.status FROM campaign WHERE campaign.name = '" + String(name).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "' AND campaign.status != 'REMOVED'";
      const rows = await d.gadsQuery(access.accessToken, access.customerId, q, access.loginCustomerId);
      return (rows || []).filter((x) => x.campaign && x.campaign.name === name).map((x) => ({ id: String(x.campaign.id), status: x.campaign.status || null }));
    }
    if (platform === 'tiktok') {
      if (!d.tiktokGet) throw new Error('TikTok lookup unavailable');
      const r = await d.tiktokGet('/campaign/get/', access.accessToken, { advertiser_id: access.advertiserId, filtering: JSON.stringify({ campaign_name: name }), page_size: '100' });
      const list = (r && (r.list || r)) || [];
      return (Array.isArray(list) ? list : []).filter((c) => c.campaign_name === name && fresh(c.create_time) && c.operation_status !== 'DELETE' && c.secondary_status !== 'CAMPAIGN_STATUS_DELETE').map((c) => ({ id: String(c.campaign_id), status: c.operation_status || null }));
    }
    if (platform === 'snapchat') {
      const list = d.snapchat().items(await access.request('GET', '/adaccounts/' + encodeURIComponent(access.adAccountId) + '/campaigns?limit=500'), 'campaigns', 'campaign');
      return list.filter((c) => c.name === name && c.status !== 'DELETED' && fresh(c.created_at)).map((c) => ({ id: String(c.id), status: c.status || null }));
    }
    const r = await d.pinterestApiRequest(access.accessToken, 'GET', '/ad_accounts/' + access.adAccountId + '/campaigns?page_size=250');
    const list = Array.isArray(r) ? r : (r && r.items) || [];
    return list.filter((c) => c.name === name && c.status !== 'ARCHIVED' && fresh(c.created_time)).map((c) => ({ id: String(c.id), status: c.status || null }));
  }
  const ACCESS = { meta: (u) => d.getMetaAccess(u), google: (u) => d.getGadsAccess(u), tiktok: (u) => d.getTikTokAccess(u), pinterest: (u) => d.getPinterestAccess(u), snapchat: (u) => d.getSnapchatAccess(u) };

  app.post('/api/publish/:platform/status', async (req, res) => {
    const platform = req.params.platform;
    if (!S.PLATFORMS.includes(platform)) return res.status(404).json({ ok: false, error: 'Unknown platform' });
    const user = await d.getUserFromToken(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Unauthorized' });
    const campId = req.body && req.body.campId;
    if (!campId || typeof campId !== 'string') return res.status(400).json({ ok: false, error: 'campId is required.' });
    let op;
    try { op = await ledger.get(user.id, platform, campId); } catch (e) { return ledgerDown(res, e); }
    if (op && ledger.isStale(op)) { try { op = await ledger.settleStale(op); } catch (_) {} }
    const view = ledger.view(op);
    if (view.state !== 'unconfirmed') return res.json({ ok: true, publish: view });
    try {
      if (req.body.confirmNotCreated === true) {
        const r = await ledger.resolve(op, { state: 'failed', error: 'Closed after you checked ' + platformLabel(platform) + ': the campaign was not created.' });
        return res.json({ ok: true, publish: ledger.view(r || op), resolvedBy: 'user' });
      }
      let access;
      // The check runs against the account the first attempt went to.
      const wctx = d.WSC && d.WSC.current();
      if (wctx && (op.ad_account_id || op.external_account_id)) { wctx.targets = wctx.targets || {}; wctx.targets[PROV[platform]] = String(op.ad_account_id || op.external_account_id); }
      try { access = await ACCESS[platform](user); } catch (e) {
        return res.json({ ok: true, publish: view, manual: true, reason: 'CAMO can’t reach your ' + platformLabel(platform) + ' account right now, so it can’t check whether the campaign was created.' });
      }
      const acct = accountOf(platform, access);
      if (op.external_account_id && acct.id && op.external_account_id !== acct.id) {
        return res.json({ ok: true, publish: view, manual: true, reason: 'The first attempt went to a different ' + platformLabel(platform) + ' ad account than the one now selected. Check that account for “' + op.campaign_name + '”.' });
      }
      let found;
      try { found = await findByName(platform, access, op.campaign_name, op.started_at); } catch (e) {
        return res.json({ ok: true, publish: view, manual: true, reason: platformLabel(platform) + ' didn’t answer the check. Look for “' + op.campaign_name + '” in your ad account.' });
      }
      if (found.length === 1) {
        const r = await ledger.resolve(op, { state: 'published', campaignId: found[0].id, accountId: acct.id, ids: { accountName: acct.name, providerStatus: found[0].status } });
        return res.json({ ok: true, publish: ledger.view(r || op), resolvedBy: 'platform' });
      }
      if (found.length === 0) {
        const r = await ledger.resolve(op, { state: 'failed', error: 'CAMO checked ' + platformLabel(platform) + ': no campaign named “' + op.campaign_name + '” was created.' });
        return res.json({ ok: true, publish: ledger.view(r || op), resolvedBy: 'platform' });
      }
      return res.json({ ok: true, publish: view, manual: true, reason: found.length + ' campaigns named “' + op.campaign_name + '” were created around that time. Check them in ' + platformLabel(platform) + ' and delete any duplicate.' });
    } catch (e) { return ledgerDown(res, e); }
  });

  return { loadContext, loadOptions, ledger };
};
