'use strict';
// Ad-platform connections, ad accounts and their workspaces (2026-12).
//
//   ad_connections         one row per OAuth login (several per platform)
//   ad_accounts            the ad accounts a login can reach
//   workspace_ad_accounts  which accounts a workspace uses (one workspace per
//                          account), the default per platform, and per-account
//                          settings: active (the platform's account object as
//                          the publish code expects it, incl. Meta's pixel and
//                          Snapchat's public profile), page, identity
//
// The route code written for the single-connection `integrations` table keeps
// working through view() / update(): they return / accept the same row shape
// (access_token, active_ad_account, active_page, meta_pages,
// <platform>_ads_accounts …) but built from the workspace's own accounts:
//   which ad account   explicit adAccountId → the request's campaign target
//                      (set by the campaign middleware) → the workspace
//                      default → the only linked account. Never an account of
//                      another workspace, never a "global active" account.
//   which login        the one that reaches that ad account.
//
// Legacy integrations rows are copied in once per account (importLegacy) and
// all their ad accounts linked to the account's default workspace, the active
// one as default — exactly what the account could use before. integrations
// itself is never changed, except: token refreshes of an imported login are
// mirrored to it (so a rollback keeps working) and disconnecting an imported
// login deletes its integrations row (what the old disconnect did; otherwise
// it would be imported again).

const crypto = require('crypto');
const WSC = require('./workspaceContext');

const PROVIDERS = ['meta_ads', 'google_ads', 'tiktok_ads', 'pinterest_ads', 'snapchat_ads'];
const SHORT = { meta: 'meta_ads', google: 'google_ads', tiktok: 'tiktok_ads', pinterest: 'pinterest_ads', snapchat: 'snapchat_ads' };
const LABEL = { meta_ads: 'Meta', google_ads: 'Google Ads', tiktok_ads: 'TikTok', pinterest_ads: 'Pinterest', snapchat_ads: 'Snapchat' };
const LIST_COL = { meta_ads: 'meta_ads_accounts', google_ads: 'google_ads_accounts', tiktok_ads: 'tiktok_ads_accounts', pinterest_ads: 'pinterest_ads_accounts', snapchat_ads: 'snapchat_ads_accounts' };
const NAME_COL = { meta_ads: 'meta_user_name', google_ads: 'google_email', tiktok_ads: 'tiktok_display_name' };
// Platforms whose OAuth flow tells us which login connected (a stable id).
// TikTok, Pinterest and Snapchat don't in CAMO's flow: a login is recognised
// by the ad accounts it reaches (see saveConnection).
const STRICT_LOGIN = { meta_ads: true, google_ads: true };
const TOKEN_COLS = ['access_token', 'refresh_token', 'token_expiry', 'connected_at', 'scopes'];

let _db = null;      // raw service-role client (these tables are not workspace-scoped)
let _ws = null;      // services/workspaces.js
function init({ db, workspaces }) { _db = db; _ws = workspaces; }

class AccountError extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; Object.assign(this, extra || {}); }
}
// The request remembers the last account error, so routes that build their
// own error body still answer with its code (server.js platform middleware).
const fail = (status, code, message, extra) => {
  const e = new AccountError(status, code, message, extra);
  const c = WSC.current(); if (c) c._accountError = e;
  throw e;
};

function providerOf(p) { const s = String(p || ''); return SHORT[s] || (PROVIDERS.includes(s) ? s : null); }
function shortOf(provider) { return Object.keys(SHORT).find((k) => SHORT[k] === provider) || provider; }
function normExt(provider, id) {
  let s = String(id == null ? '' : id).trim();
  if (!s) return '';
  if (provider === 'google_ads') s = s.replace(/-/g, '');
  if (provider === 'meta_ads') s = 'act_' + s.replace(/^act_/, '');
  return s;
}
function entryExt(provider, a) { return a ? normExt(provider, a.customer_id || a.account_id || a.id) : ''; }
function entryName(a) { return (a && (a.account_name || a.name || a.descriptive_name)) || null; }
const _rows = (r) => { if (r && r.error) throw r.error; return (r && r.data) || []; };
const _row = (r) => { if (r && r.error) throw r.error; return (r && r.data) || null; };
const _now = () => new Date().toISOString();

// ── Per-request memo (cleared by every write in the same request) ─────
function _memo() { const c = WSC.current(); if (!c) return null; if (!c._adc) c._adc = new Map(); return c._adc; }
async function _cached(key, fn) {
  const m = _memo(); if (!m) return fn();
  if (!m.has(key)) m.set(key, fn().catch((e) => { m.delete(key); throw e; }));
  return m.get(key);
}
function _invalidate() { const c = WSC.current(); if (c && c._adc) c._adc.clear(); }

// ── Loading ───────────────────────────────────────────────────────────
async function _accountsByIds(ids) {
  if (!ids.length) return [];
  return _rows(await _db.from('ad_accounts').select('*').in('id', ids));
}
async function _connectionsByIds(ids) {
  if (!ids.length) return [];
  return _rows(await _db.from('ad_connections').select('*').in('id', ids));
}
// The workspace's linked accounts: [{ link, account, connection }]
function linked(wsId, provider) {
  return _cached('links|' + wsId + '|' + (provider || '*'), async () => {
    let q = _db.from('workspace_ad_accounts').select('*').eq('workspace_id', wsId);
    if (provider) q = q.eq('provider', provider);
    const links = _rows(await q);
    const accounts = await _accountsByIds(links.map((l) => l.ad_account_id));
    const conns = await _connectionsByIds(Array.from(new Set(accounts.map((a) => a.connection_id))));
    const out = [];
    for (const l of links) {
      const account = accounts.find((a) => a.id === l.ad_account_id);
      const connection = account && conns.find((c) => c.id === account.connection_id);
      if (account && connection) out.push({ link: Object.assign({}, l, { settings: l.settings || {} }), account, connection });
    }
    out.sort((a, b) => String(a.link.linked_at || '').localeCompare(String(b.link.linked_at || '')));
    return out;
  });
}
// The user's own logins (optionally one platform) with their accounts.
function ownConnections(userId, provider) {
  return _cached('own|' + userId + '|' + (provider || '*'), async () => {
    let q = _db.from('ad_connections').select('*').eq('user_id', userId);
    if (provider) q = q.eq('provider', provider);
    const conns = _rows(await q).sort((a, b) => String(b.connected_at || '').localeCompare(String(a.connected_at || '')));
    const accounts = conns.length ? _rows(await _db.from('ad_accounts').select('*').in('connection_id', conns.map((c) => c.id))) : [];
    return conns.map((c) => ({ connection: c, accounts: accounts.filter((a) => a.connection_id === c.id) }));
  });
}
// ad_account_id → workspace_id for the given accounts.
async function _linkMap(accountIds) {
  if (!accountIds.length) return new Map();
  const rows = _rows(await _db.from('workspace_ad_accounts').select('workspace_id, ad_account_id, is_default').in('ad_account_id', accountIds));
  return new Map(rows.map((r) => [r.ad_account_id, r.workspace_id]));
}

async function _wsFor(user, opts) {
  if (opts && opts.workspaceId) return opts.workspaceId;
  const ctx = WSC.current();
  if (ctx && ctx.workspaceId) return ctx.workspaceId;
  return _ws.defaultFor(user.id);
}

// ── Target resolution ─────────────────────────────────────────────────
// Which of the workspace's ad accounts a call uses. Throws:
//   409 ACCOUNT_NOT_IN_WORKSPACE  the requested account isn't linked here
//   409 ACCOUNT_REQUIRED          a campaign action with several accounts and no choice
//   409 CAMPAIGN_ACCOUNT_MISSING  the campaign's own account isn't linked here (set by the middleware)
async function resolveTarget(user, provider, opts) {
  opts = opts || {};
  const wsId = await _wsFor(user, opts);
  await importLegacy(user.id);
  const list = await linked(wsId, provider);
  const ctx = WSC.current();
  const t = opts.adAccountId != null ? opts.adAccountId : (ctx && ctx.targets && ctx.targets[provider]);
  if (t && typeof t === 'object' && t.error) throw t.error;
  if (t) {
    const want = String(t);
    const e = list.find((x) => x.account.id === want) || list.find((x) => x.account.external_account_id === normExt(provider, want));
    if (!e) fail(409, 'ACCOUNT_NOT_IN_WORKSPACE', 'That ' + LABEL[provider] + ' ad account is not connected to this workspace.');
    return { wsId, entry: e, linked: list, pinned: true };
  }
  const explicit = opts.requireExplicit || (ctx && ctx.requireAccount && ctx.requireAccount[provider]);
  if (explicit && list.length > 1) {
    fail(409, 'ACCOUNT_REQUIRED', 'This workspace has ' + list.length + ' ' + LABEL[provider] + ' ad accounts — choose which one to use.', {
      accounts: list.map((x) => ({ id: x.account.id, externalId: x.account.external_account_id, name: x.account.name })),
    });
  }
  const e = list.find((x) => x.link.is_default) || (list.length === 1 ? list[0] : null);
  return { wsId, entry: e || null, linked: list };
}

function activeObject(provider, entry) {
  const a = entry.account; const s = entry.link.settings || {};
  const base = s.active && normExt(provider, s.active.account_id) === a.external_account_id ? Object.assign({}, s.active) : null;
  if (base) return base;
  const id = provider === 'google_ads' ? a.external_account_id : provider === 'meta_ads' ? a.external_account_id : a.external_account_id;
  const o = { platform: provider, account_id: id, account_name: a.name || id };
  if (a.currency) o.currency = a.currency;
  if (a.timezone) o.timezone = a.timezone;
  const m = a.meta || {};
  if (provider === 'google_ads') { o.is_manager = !!m.is_manager; o.status = m.status || a.status || null; o.parent_manager_id = m.parent_manager_id ? String(m.parent_manager_id) : null; }
  if (provider === 'snapchat_ads') { o.organization_id = m.organization_id || null; o.profile_id = null; }
  return o;
}

function rawEntry(provider, account) {
  const m = account.meta && typeof account.meta === 'object' ? account.meta : {};
  const e = Object.assign({}, m);
  if (provider === 'google_ads') { e.customer_id = e.customer_id || account.external_account_id; e.name = e.name || account.name; }
  else if (provider === 'meta_ads' || provider === 'tiktok_ads') { e.account_id = e.account_id || account.external_account_id; e.account_name = e.account_name || account.name; }
  else { e.id = e.id || account.external_account_id; e.name = e.name || account.name; }
  if (e.currency == null && account.currency) e.currency = account.currency;
  return e;
}

// ── The integrations-shaped view ──────────────────────────────────────
// null = this platform is not connected for the workspace/user.
async function view(user, provider, opts) {
  opts = opts || {};
  const r = await resolveTarget(user, provider, opts);
  const { wsId, linked: list } = r;
  let entry = r.entry;
  const own = await ownConnections(user.id, provider);
  // A default account whose login was disconnected is simply not usable
  // (status: not connected). An account a campaign or the request pinned is
  // never swapped for another one: that is RECONNECT_REQUIRED.
  if (entry && entry.connection.status !== 'active' && !r.pinned) entry = null;
  let conn = entry ? entry.connection : null;
  if (conn && conn.status !== 'active') {
    fail(401, 'RECONNECT_REQUIRED', 'The ' + LABEL[provider] + ' login for ad account ' + (entry.account.name || entry.account.external_account_id) + ' was disconnected — reconnect it in Accounts.');
  }
  if (!conn) {
    const live = own.map((o) => o.connection).filter((c) => c.status === 'active');
    conn = live[0] || (list.find((x) => x.connection.status === 'active') || {}).connection || null;
  }
  if (!conn) return null;
  // Accounts this workspace can use or pick: its own links + the user's
  // accounts not used by another workspace.
  const ownAccounts = [].concat(...own.map((o) => (o.connection.status === 'active' ? o.accounts : [])));
  const lm = await _linkMap(ownAccounts.map((a) => a.id));
  const seen = new Set(); const accounts = [];
  for (const x of list) if (!seen.has(x.account.external_account_id)) { seen.add(x.account.external_account_id); accounts.push(rawEntry(provider, x.account)); }
  for (const a of ownAccounts) {
    if (seen.has(a.external_account_id)) continue;
    const w = lm.get(a.id);
    if (w && w !== wsId) continue;
    seen.add(a.external_account_id); accounts.push(rawEntry(provider, a));
  }
  const meta = conn.meta || {};
  const row = {
    user_id: user.id, provider,
    access_token: conn.access_token, refresh_token: conn.refresh_token, token_expiry: conn.token_expiry,
    connected_at: conn.connected_at, scopes: conn.scopes || null,
    [LIST_COL[provider]]: accounts,
    [LIST_COL[provider] + '_error']: meta.discovery_error || null,
    active_ad_account: entry ? activeObject(provider, entry) : null,
    active_page: entry ? (entry.link.settings.page || null) : null,
    active_identity: entry ? (entry.link.settings.identity || null) : null,
    meta_pages: meta.pages || null,
    _connection_id: conn.id, _ad_account_id: entry ? entry.account.id : null, _workspace_id: wsId,
    _external_user_id: conn.external_user_id, _external_user_name: conn.external_user_name || null,
  };
  if (NAME_COL[provider]) row[NAME_COL[provider]] = conn.external_user_name || null;
  if (provider === 'meta_ads') row.meta_user_id = conn.external_user_id && !/^legacy:|^accts:/.test(conn.external_user_id) ? conn.external_user_id : null;
  return row;
}

// Supabase-style result for the route code: { data, error }.
async function get(user, provider, opts) {
  try { return { data: await view(user, provider, opts), error: null }; }
  catch (e) { if (e instanceof AccountError) throw e; return { data: null, error: e }; }
}

// ── Writes ────────────────────────────────────────────────────────────
async function _mirrorLegacy(conn, patch) {
  if (!conn || !conn.legacy_integration) return;
  const m = {};
  for (const k of ['access_token', 'refresh_token', 'token_expiry']) if (k in patch) m[k] = patch[k];
  if (!Object.keys(m).length) return;
  try { await _db.from('integrations').update(m).eq('user_id', conn.user_id).eq('provider', conn.provider); }
  catch (e) { console.warn('[AdConnections] legacy token mirror failed:', e.message); }
}

async function updateConnection(connectionId, patch) {
  const conn = _row(await _db.from('ad_connections').select('*').eq('id', connectionId).maybeSingle());
  if (!conn) return null;
  const upd = Object.assign({}, patch, { updated_at: _now() });
  const r = await _db.from('ad_connections').update(upd).eq('id', connectionId);
  if (r.error) throw r.error;
  _invalidate();
  await _mirrorLegacy(conn, patch);
  return Object.assign({}, conn, upd);
}

// Sync a login's discovered accounts (rows are kept when an account is no
// longer listed — workspaces and campaigns keep their reference; it is marked
// unavailable).
async function syncAccounts(connectionId, userId, provider, list) {
  const items = (Array.isArray(list) ? list : []).filter((a) => entryExt(provider, a));
  const existing = _rows(await _db.from('ad_accounts').select('*').eq('connection_id', connectionId));
  const byExt = new Map(existing.map((a) => [a.external_account_id, a]));
  const seen = new Set();
  for (const a of items) {
    const ext = entryExt(provider, a); if (seen.has(ext)) continue; seen.add(ext);
    const row = { name: entryName(a), currency: a.currency || null, timezone: a.timezone || a.timezone_name || null,
      status: a.status != null ? String(a.status) : null, meta: Object.assign({}, a, { unavailable: false }), discovered_at: _now() };
    const ex = byExt.get(ext);
    if (ex) { const r = await _db.from('ad_accounts').update(row).eq('id', ex.id); if (r.error) throw r.error; }
    else {
      const r = await _db.from('ad_accounts').insert(Object.assign({ connection_id: connectionId, user_id: userId, provider, external_account_id: ext }, row));
      if (r.error && r.error.code !== '23505') throw r.error;
    }
  }
  for (const ex of existing) {
    if (!seen.has(ex.external_account_id) && items.length) {
      await _db.from('ad_accounts').update({ meta: Object.assign({}, ex.meta || {}, { unavailable: true }) }).eq('id', ex.id);
    }
  }
  _invalidate();
  return _rows(await _db.from('ad_accounts').select('*').eq('connection_id', connectionId));
}

async function _workspaceName(wsId) {
  const w = _row(await _db.from('workspaces').select('name').eq('id', wsId).maybeSingle());
  return w ? w.name : 'another workspace';
}

// Link an ad account to a workspace. The account must belong to the acting
// user's own logins (or already be linked here).
async function link(user, wsId, adAccountId, opts) {
  opts = opts || {};
  const account = _row(await _db.from('ad_accounts').select('*').eq('id', adAccountId).maybeSingle());
  if (!account) fail(404, 'ACCOUNT_NOT_FOUND', 'Ad account not found.');
  const cur = _rows(await _db.from('workspace_ad_accounts').select('*').eq('ad_account_id', adAccountId));
  const here = cur.find((l) => l.workspace_id === wsId);
  if (!here) {
    if (account.user_id !== user.id) fail(403, 'ACCOUNT_NOT_YOURS', 'Only the person who connected this login can add its ad accounts to a workspace.');
    if (cur.length) fail(409, 'ACCOUNT_IN_OTHER_WORKSPACE', '"' + (account.name || account.external_account_id) + '" is already used by the workspace "' + (await _workspaceName(cur[0].workspace_id)) + '". Remove it there first.');
    // The same ad account reached through another of this user's logins.
    const twins = _rows(await _db.from('ad_accounts').select('id').eq('user_id', user.id).eq('provider', account.provider).eq('external_account_id', account.external_account_id)).map((a) => a.id).filter((id) => id !== account.id);
    if (twins.length) {
      const tl = _rows(await _db.from('workspace_ad_accounts').select('workspace_id').in('ad_account_id', twins)).filter((l) => l.workspace_id !== wsId);
      if (tl.length) fail(409, 'ACCOUNT_IN_OTHER_WORKSPACE', '"' + (account.name || account.external_account_id) + '" is already used by the workspace "' + (await _workspaceName(tl[0].workspace_id)) + '". Remove it there first.');
    }
    const r = await _db.from('workspace_ad_accounts').insert({ workspace_id: wsId, ad_account_id: adAccountId, provider: account.provider, is_default: false, settings: opts.settings || {}, linked_by: user.id, linked_at: _now() });
    if (r.error) { if (r.error.code === '23505') fail(409, 'ACCOUNT_IN_OTHER_WORKSPACE', 'This ad account is already used by another workspace.'); throw r.error; }
  } else if (opts.settings) {
    await setSettings(wsId, adAccountId, opts.settings);
  }
  _invalidate();
  const others = _rows(await _db.from('workspace_ad_accounts').select('ad_account_id, is_default').eq('workspace_id', wsId).eq('provider', account.provider));
  if (opts.makeDefault || !others.some((o) => o.is_default)) await setDefault(wsId, adAccountId);
  _invalidate();
  return account;
}

async function unlink(wsId, adAccountId) {
  const r = await _db.from('workspace_ad_accounts').delete().eq('workspace_id', wsId).eq('ad_account_id', adAccountId);
  if (r.error) throw r.error;
  _invalidate();
}

async function setDefault(wsId, adAccountId) {
  const l = _row(await _db.from('workspace_ad_accounts').select('*').eq('workspace_id', wsId).eq('ad_account_id', adAccountId).maybeSingle());
  if (!l) fail(409, 'ACCOUNT_NOT_IN_WORKSPACE', 'That ad account is not connected to this workspace.');
  await _db.from('workspace_ad_accounts').update({ is_default: false }).eq('workspace_id', wsId).eq('provider', l.provider);
  const r = await _db.from('workspace_ad_accounts').update({ is_default: true }).eq('workspace_id', wsId).eq('ad_account_id', adAccountId);
  if (r.error) throw r.error;
  _invalidate();
}

async function clearDefault(wsId, provider) {
  await _db.from('workspace_ad_accounts').update({ is_default: false }).eq('workspace_id', wsId).eq('provider', provider);
  _invalidate();
}

async function setSettings(wsId, adAccountId, patch) {
  const l = _row(await _db.from('workspace_ad_accounts').select('*').eq('workspace_id', wsId).eq('ad_account_id', adAccountId).maybeSingle());
  if (!l) fail(409, 'ACCOUNT_NOT_IN_WORKSPACE', 'That ad account is not connected to this workspace.');
  const settings = Object.assign({}, l.settings || {}, patch);
  const r = await _db.from('workspace_ad_accounts').update({ settings }).eq('workspace_id', wsId).eq('ad_account_id', adAccountId);
  if (r.error) throw r.error;
  _invalidate();
  return settings;
}

// The legacy routes' writes ({ active_ad_account, active_page, tokens,
// discovered lists …}) applied to the new tables. Returns { error }.
async function update(user, provider, patch, opts) {
  opts = opts || {};
  try {
    const wsId = await _wsFor(user, opts);
    await importLegacy(user.id);
    let entry = null;
    try { entry = (await resolveTarget(user, provider, Object.assign({}, opts, { workspaceId: wsId }))).entry; }
    catch (e) { if (!('active_ad_account' in patch)) throw e; }
    const own = await ownConnections(user.id, provider);
    let connId = opts.connectionId || (entry && entry.connection.id) || ((own.find((o) => o.connection.status === 'active') || own[0] || {}).connection || {}).id || null;
    const connPatch = {};
    for (const k of TOKEN_COLS) if (k in patch) connPatch[k] = patch[k];
    if (NAME_COL[provider] && NAME_COL[provider] in patch) connPatch.external_user_name = patch[NAME_COL[provider]];
    if (connId) {
      if (LIST_COL[provider] in patch) await syncAccounts(connId, user.id, provider, patch[LIST_COL[provider]]);
      const metaPatch = {};
      if ((LIST_COL[provider] + '_error') in patch) metaPatch.discovery_error = patch[LIST_COL[provider] + '_error'];
      if ('meta_pages' in patch) metaPatch.pages = patch.meta_pages;
      if (Object.keys(metaPatch).length) {
        const c = _row(await _db.from('ad_connections').select('meta').eq('id', connId).maybeSingle());
        connPatch.meta = Object.assign({}, (c && c.meta) || {}, metaPatch);
      }
      if (Object.keys(connPatch).length) await updateConnection(connId, connPatch);
    }
    if ('active_ad_account' in patch) {
      const obj = patch.active_ad_account;
      if (!obj) { await clearDefault(wsId, provider); entry = null; }
      else {
        const ext = normExt(provider, obj.account_id);
        const list = await linked(wsId, provider);
        let acc = (list.find((x) => x.account.external_account_id === ext) || {}).account || null;
        if (!acc) {
          const fresh = await ownConnections(user.id, provider);
          const lm = await _linkMap([].concat(...fresh.map((o) => o.accounts)).map((a) => a.id));
          const cands = [].concat(...fresh.filter((o) => o.connection.status === 'active').map((o) => o.accounts))
            .filter((a) => a.external_account_id === ext && !lm.has(a.id));
          acc = cands.find((a) => a.connection_id === connId) || cands[0] || null;
          if (!acc && connId) {
            const ins = await _db.from('ad_accounts').insert({ connection_id: connId, user_id: user.id, provider, external_account_id: ext, name: obj.account_name || null, currency: obj.currency || null, meta: {} }).select().maybeSingle();
            if (ins.error) throw ins.error;
            acc = ins.data;
          }
          if (!acc) fail(409, 'ACCOUNT_IN_OTHER_WORKSPACE', 'That ad account is used by another workspace.');
        }
        await link(user, wsId, acc.id, { makeDefault: true });
        await setSettings(wsId, acc.id, { active: obj });
        entry = (await linked(wsId, provider)).find((x) => x.account.id === acc.id) || null;
      }
    }
    const sp = {};
    if ('active_page' in patch) sp.page = patch.active_page;
    if ('active_identity' in patch) sp.identity = patch.active_identity;
    if (Object.keys(sp).length) {
      if (!entry) return { data: null, error: { message: 'No ' + LABEL[provider] + ' ad account selected for this workspace.', code: 'NO_ACTIVE_ACCOUNT' } };
      await setSettings(wsId, entry.account.id, sp);
    }
    _invalidate();
    return { data: null, error: null };
  } catch (e) {
    if (e instanceof AccountError) return { data: null, error: { message: e.message, code: e.code, status: e.status } };
    return { data: null, error: e };
  }
}

// ── OAuth: save a login and its accounts ──────────────────────────────
function _acctKey(provider, accounts) {
  const ids = (accounts || []).map((a) => entryExt(provider, a)).filter(Boolean).sort();
  return 'accts:' + crypto.createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 20);
}

// Returns { connection, accounts, linkedDefault }.
async function saveConnection({ userId, workspaceId, provider, externalUserId, externalUserName, tokens, accounts, discoveryError, meta }) {
  if (!PROVIDERS.includes(provider)) throw new Error('unknown provider ' + provider);
  await importLegacy(userId);
  const list = Array.isArray(accounts) ? accounts : [];
  const own = _rows(await _db.from('ad_connections').select('*').eq('user_id', userId).eq('provider', provider));
  const exts = new Set(list.map((a) => entryExt(provider, a)).filter(Boolean));
  const overlaps = async (c) => {
    if (!exts.size) return false;
    const accs = _rows(await _db.from('ad_accounts').select('external_account_id').eq('connection_id', c.id));
    return accs.some((a) => exts.has(a.external_account_id));
  };
  let conn = null;
  if (STRICT_LOGIN[provider] && externalUserId) {
    conn = own.find((c) => c.external_user_id === String(externalUserId)) || null;
    // An imported legacy login without an id: the same login when it reaches the same accounts.
    if (!conn) for (const c of own) if (/^legacy:/.test(c.external_user_id) && await overlaps(c)) { conn = c; break; }
  } else {
    for (const c of own) if (await overlaps(c)) { conn = c; break; }
  }
  const ext = STRICT_LOGIN[provider] && externalUserId ? String(externalUserId) : (conn ? conn.external_user_id : _acctKey(provider, list));
  // The same login again (e.g. reconnected after Disconnect, still without
  // accounts): reuse its row instead of a second one with the same key.
  if (!conn) conn = own.find((c) => c.external_user_id === ext) || null;
  const fields = {
    external_user_id: ext, external_user_name: externalUserName || (conn && conn.external_user_name) || null,
    access_token: tokens.access_token || null, refresh_token: tokens.refresh_token || null, token_expiry: tokens.token_expiry || null,
    scopes: tokens.scopes || null, status: 'active', connected_at: _now(), updated_at: _now(),
    meta: Object.assign({}, (conn && conn.meta) || {}, meta || {}, { discovery_error: discoveryError || null }),
  };
  if (conn) {
    const r = await _db.from('ad_connections').update(fields).eq('id', conn.id);
    if (r.error) throw r.error;
    conn = Object.assign({}, conn, fields);
    await _mirrorLegacy(conn, fields);
  } else {
    const r = await _db.from('ad_connections').insert(Object.assign({ user_id: userId, provider, legacy_integration: false }, fields)).select().maybeSingle();
    if (r.error) throw r.error;
    conn = r.data;
  }
  const saved = await syncAccounts(conn.id, userId, provider, list);
  // A workspace without an account for this platform gets the only new one.
  let linkedDefault = null;
  if (workspaceId) {
    const have = _rows(await _db.from('workspace_ad_accounts').select('ad_account_id').eq('workspace_id', workspaceId).eq('provider', provider));
    const lm = await _linkMap(saved.map((a) => a.id));
    const free = saved.filter((a) => !lm.has(a.id) && !(a.meta && a.meta.unavailable));
    if (!have.length && saved.length === 1 && free.length === 1) {
      try { await link({ id: userId }, workspaceId, free[0].id, { makeDefault: true }); linkedDefault = free[0].id; }
      catch (e) { if (!(e instanceof AccountError)) throw e; }
    }
  }
  _invalidate();
  return { connection: conn, accounts: saved, linkedDefault };
}

// Disconnect a login: tokens wiped, status 'revoked'. Its accounts stay
// linked (campaigns keep their account) but can't be used until reconnected.
async function disconnect(user, connectionId) {
  const c = _row(await _db.from('ad_connections').select('*').eq('id', connectionId).eq('user_id', user.id).maybeSingle());
  if (!c) fail(404, 'CONNECTION_NOT_FOUND', 'Connection not found.');
  const r = await _db.from('ad_connections').update({ access_token: null, refresh_token: null, token_expiry: null, status: 'revoked', updated_at: _now() }).eq('id', c.id);
  if (r.error) throw r.error;
  if (c.legacy_integration) await _db.from('integrations').delete().eq('user_id', user.id).eq('provider', c.provider);
  _invalidate();
  return c;
}

// Remove a login and its accounts for good (links go; campaigns keep their
// external account id and stay tied to it).
async function remove(user, connectionId) {
  const c = _row(await _db.from('ad_connections').select('*').eq('id', connectionId).eq('user_id', user.id).maybeSingle());
  if (!c) fail(404, 'CONNECTION_NOT_FOUND', 'Connection not found.');
  if (c.legacy_integration) await _db.from('integrations').delete().eq('user_id', user.id).eq('provider', c.provider);
  const accs = _rows(await _db.from('ad_accounts').select('id').eq('connection_id', c.id)).map((a) => a.id);
  if (accs.length) await _db.from('workspace_ad_accounts').delete().in('ad_account_id', accs);
  await _db.from('ad_accounts').delete().eq('connection_id', c.id);
  const r = await _db.from('ad_connections').delete().eq('id', c.id);
  if (r.error) throw r.error;
  _invalidate();
  return c;
}

// ── Legacy import (once per account) ──────────────────────────────────
const _imported = new Map(); // userId -> Promise
function importLegacy(userId) {
  if (!userId) return Promise.resolve();
  let p = _imported.get(userId);
  if (!p) {
    p = WSC.system(() => _importLegacy(userId)).catch((e) => { _imported.delete(userId); console.warn('[AdConnections] legacy import failed for', userId, ':', e.code || e.message); });
    _imported.set(userId, p);
    if (_imported.size > 50000) _imported.delete(_imported.keys().next().value);
  }
  return p;
}
async function _importLegacy(userId) {
  const r = await _db.from('integrations').select('*').eq('user_id', userId);
  if (r.error) { if (/does not exist|PGRST205/.test(String(r.error.message || r.error.code))) return; throw r.error; }
  const rows = r.data || [];
  if (!rows.length) return;
  const wsId = await _ws.defaultFor(userId);
  for (const row of rows) {
    const provider = row.provider;
    if (!PROVIDERS.includes(provider)) continue;
    const have = _rows(await _db.from('ad_connections').select('id, legacy_integration').eq('user_id', userId).eq('provider', provider));
    if (have.some((c) => c.legacy_integration)) continue;  // imported before
    const ext = provider === 'google_ads' && row.google_email ? String(row.google_email)
      : provider === 'meta_ads' && row.meta_user_id ? String(row.meta_user_id) : 'legacy:' + provider;
    if (have.length && _rows(await _db.from('ad_connections').select('id').eq('user_id', userId).eq('provider', provider).eq('external_user_id', ext)).length) continue;
    const ins = await _db.from('ad_connections').insert({
      user_id: userId, provider, external_user_id: ext,
      external_user_name: row[NAME_COL[provider]] || null,
      access_token: row.access_token || null, refresh_token: row.refresh_token || null, token_expiry: row.token_expiry || null,
      status: row.access_token ? 'active' : 'revoked', legacy_integration: true,
      connected_at: row.connected_at || _now(), updated_at: _now(),
      meta: { pages: row.meta_pages || null, discovery_error: row[LIST_COL[provider] + '_error'] || null },
    }).select().maybeSingle();
    if (ins.error) { if (ins.error.code === '23505') continue; throw ins.error; }
    const conn = ins.data;
    const list = Array.isArray(row[LIST_COL[provider]]) ? row[LIST_COL[provider]].slice() : [];
    const active = row.active_ad_account && row.active_ad_account.account_id ? row.active_ad_account : null;
    if (active && !list.some((a) => entryExt(provider, a) === normExt(provider, active.account_id))) {
      list.push(provider === 'google_ads' ? { customer_id: active.account_id, name: active.account_name } : provider === 'meta_ads' || provider === 'tiktok_ads'
        ? { account_id: active.account_id, account_name: active.account_name, currency: active.currency } : { id: active.account_id, name: active.account_name, currency: active.currency });
    }
    const accs = await syncAccounts(conn.id, userId, provider, list);
    // Everything the account could use before stays usable in its default workspace.
    const lm = await _linkMap(accs.map((a) => a.id));
    for (const a of accs) {
      if (lm.has(a.id)) continue;
      const isActive = active && a.external_account_id === normExt(provider, active.account_id);
      const settings = isActive ? { active, page: row.active_page || null, identity: row.active_identity || null } : {};
      await _db.from('workspace_ad_accounts').insert({ workspace_id: wsId, ad_account_id: a.id, provider, is_default: !!isActive, settings, linked_by: userId, linked_at: _now() });
    }
  }
  _invalidate();
}
function _resetImportCache() { _imported.clear(); }

// ── Overview for the Accounts page ────────────────────────────────────
async function overview(user, wsId, memberWorkspaces) {
  await importLegacy(user.id);
  const names = new Map((memberWorkspaces || []).map((w) => [w.id, w.name]));
  const own = await ownConnections(user.id, null);
  const allAcc = [].concat(...own.map((o) => o.accounts));
  const links = allAcc.length ? _rows(await _db.from('workspace_ad_accounts').select('*').in('ad_account_id', allAcc.map((a) => a.id))) : [];
  const here = await linked(wsId, null);
  const accView = (a, l) => ({
    id: a.id, provider: a.provider, platform: shortOf(a.provider), externalId: a.external_account_id, name: a.name || a.external_account_id,
    currency: a.currency || null, timezone: a.timezone || null, status: a.status || null, unavailable: !!(a.meta && a.meta.unavailable),
    workspace: l ? { id: l.workspace_id, name: names.get(l.workspace_id) || 'Another workspace', isDefault: !!l.is_default, current: l.workspace_id === wsId } : null,
    settings: l && l.workspace_id === wsId ? _publicSettings(a.provider, l.settings) : null,
  });
  const connView = (c) => ({
    id: c.id, provider: c.provider, platform: shortOf(c.provider), label: LABEL[c.provider],
    login: c.external_user_name || (/^legacy:|^accts:/.test(c.external_user_id) ? null : c.external_user_id),
    status: c.status === 'active' && c.token_expiry && !c.refresh_token && new Date(c.token_expiry).getTime() < Date.now() ? 'expired' : c.status,
    connectedAt: c.connected_at, legacy: !!c.legacy_integration, discoveryError: (c.meta && c.meta.discovery_error) || null,
  });
  return {
    connections: own.map((o) => Object.assign(connView(o.connection), {
      accounts: o.accounts.map((a) => accView(a, links.find((l) => l.ad_account_id === a.id))),
    })),
    // The workspace's accounts (also those connected by another member).
    workspaceAccounts: here.map((x) => Object.assign(accView(x.account, x.link), {
      isDefault: !!x.link.is_default,
      connection: { id: x.connection.id, login: connView(x.connection).login, status: connView(x.connection).status, mine: x.connection.user_id === user.id },
    })),
  };
}
function _publicSettings(provider, s) {
  s = s || {};
  const a = s.active || {};
  return {
    page: s.page ? { id: String(s.page.page_id || ''), name: s.page.page_name || null } : null,
    pixel: a.pixel && a.pixel.pixel_id ? { id: String(a.pixel.pixel_id), name: a.pixel.pixel_name || a.pixel.name || null } : null,
    identity: s.identity ? { id: String(s.identity.identity_id || ''), name: s.identity.display_name || null } : null,
    profile: a.profile_id ? { id: String(a.profile_id), name: a.profile_name || null } : null,
  };
}

// The account a campaign record belongs to, inside a workspace: by its
// stored ad_account_id, else by its external account id. null = not linked.
async function accountForRecord(wsId, provider, rec) {
  const list = await linked(wsId, provider);
  if (rec.ad_account_id) { const e = list.find((x) => x.account.id === rec.ad_account_id); if (e) return e; }
  const ext = normExt(provider, rec.external_account_id || (rec.target && rec.target.externalAccountId));
  if (!ext) return null;
  return list.find((x) => x.account.external_account_id === ext) || null;
}

// Platforms with at least one ad account in the workspace (current request's
// workspace, else the user's default).
async function providersFor(user, opts) {
  const wsId = await _wsFor(user, opts);
  await importLegacy(user.id);
  return new Set((await linked(wsId, null)).map((x) => x.account.provider));
}

// Background jobs: every workspace that uses one of these platforms, with its
// owner — each is then processed in its own workspace context. Legacy
// connections are imported first so no existing customer is skipped.
async function workspacesUsing(providers) {
  try {
    const legacy = _rows(await _db.from('integrations').select('user_id').in('provider', providers));
    for (const uid of Array.from(new Set(legacy.map((r) => r.user_id)))) await importLegacy(uid);
  } catch (e) { console.warn('[AdConnections] legacy listing failed:', e.code || e.message); }
  const links = _rows(await _db.from('workspace_ad_accounts').select('workspace_id, provider').in('provider', providers));
  const ids = Array.from(new Set(links.map((l) => l.workspace_id)));
  if (!ids.length) return [];
  const ws = _rows(await _db.from('workspaces').select('id, owner_user_id, is_default, archived_at').in('id', ids)).filter((w) => !w.archived_at);
  return ws.map((w) => ({ workspaceId: w.id, userId: w.owner_user_id, isDefault: !!w.is_default,
    providers: new Set(links.filter((l) => l.workspace_id === w.id).map((l) => l.provider)) }));
}

module.exports = {
  init, PROVIDERS, SHORT, LABEL, LIST_COL, AccountError, providerOf, shortOf, normExt, entryExt,
  resolveTarget, view, get, update, updateConnection, syncAccounts, link, unlink, setDefault, clearDefault, setSettings,
  saveConnection, disconnect, remove, importLegacy, providersFor, workspacesUsing, linked, ownConnections, overview, accountForRecord, activeObject,
  _resetImportCache, _rawEntry: rawEntry,
};
