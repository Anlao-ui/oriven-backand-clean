'use strict';
// Workspaces and their members (2026-12).
//
// Every account has one default workspace (kind 'business': the user's own
// business, the data it had before workspaces existed) and may create client
// workspaces (kind 'client'). Members: owner (all), editor (work in it),
// viewer (read only). Billing and credits stay on the account of the person
// who acts (they are never per workspace).

let _db = null; // raw service-role client
function init({ db }) { _db = db; }

class WorkspaceError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new WorkspaceError(status, code, message); };
const _rows = (r) => { if (r && r.error) throw r.error; return (r && r.data) || []; };
const _row = (r) => { if (r && r.error) throw r.error; return (r && r.data) || null; };
const MAX_OWNED = 50;
const ROLES = ['owner', 'editor', 'viewer'];
const KINDS = ['business', 'client'];

function cleanName(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return s;
}

// ── Default workspace (created when missing) ──────────────────────────
const _defaults = new Map(); // userId -> Promise<id>
function defaultFor(userId) {
  if (!userId) return Promise.resolve(null);
  let p = _defaults.get(userId);
  if (!p) {
    p = _ensureDefault(userId).catch((e) => { _defaults.delete(userId); throw e; });
    _defaults.set(userId, p);
    if (_defaults.size > 50000) _defaults.delete(_defaults.keys().next().value);
  }
  return p;
}
async function _ensureDefault(userId) {
  const found = _rows(await _db.from('workspaces').select('id').eq('owner_user_id', userId).eq('is_default', true).limit(1));
  if (found.length) { await _ensureOwnerMember(found[0].id, userId); return found[0].id; }
  let name = 'My business';
  try {
    const bp = _rows(await _db.from('business_profile').select('company_name').eq('user_id', userId).limit(1));
    if (bp[0] && cleanName(bp[0].company_name)) name = cleanName(bp[0].company_name);
  } catch (_) { /* name is cosmetic */ }
  const ins = await _db.from('workspaces').insert({ owner_user_id: userId, name, kind: 'business', is_default: true, settings: {} }).select('id').maybeSingle();
  let id = ins.data && ins.data.id;
  if (ins.error) {
    if (ins.error.code !== '23505') throw ins.error; // created by a parallel request
    const again = _rows(await _db.from('workspaces').select('id').eq('owner_user_id', userId).eq('is_default', true).limit(1));
    id = again[0] && again[0].id;
  }
  if (!id) throw new Error('default workspace could not be created');
  await _ensureOwnerMember(id, userId);
  return id;
}
async function _ensureOwnerMember(wsId, userId) {
  const m = _rows(await _db.from('workspace_members').select('role').eq('workspace_id', wsId).eq('user_id', userId));
  if (m.length) return;
  const r = await _db.from('workspace_members').insert({ workspace_id: wsId, user_id: userId, role: 'owner', added_by: userId });
  if (r.error && r.error.code !== '23505') throw r.error;
}

// ── Membership check (short cache; cleared on every member change) ────
const _access = new Map(); // userId|wsId -> { at, value }
const ACCESS_TTL = 30 * 1000;
function _forget(wsId) { for (const k of _access.keys()) if (k.endsWith('|' + wsId)) _access.delete(k); }

// The workspace a request works in: the requested one when the user is a
// member of it (and it isn't archived), else null; no request → the default.
async function resolve(userId, requestedId) {
  if (!requestedId) {
    const id = await defaultFor(userId);
    return { id, role: 'owner', isDefault: true, ownerUserId: userId, kind: 'business' };
  }
  const id = String(requestedId);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const key = userId + '|' + id;
  const c = _access.get(key);
  if (c && Date.now() - c.at < ACCESS_TTL) return c.value;
  const m = _row(await _db.from('workspace_members').select('role').eq('workspace_id', id).eq('user_id', userId).maybeSingle());
  let value = null;
  if (m) {
    const w = _row(await _db.from('workspaces').select('id, owner_user_id, is_default, kind, archived_at').eq('id', id).maybeSingle());
    if (w && !w.archived_at) value = { id: w.id, role: m.role, isDefault: !!w.is_default && w.owner_user_id === userId, ownerUserId: w.owner_user_id, kind: w.kind };
  }
  _access.set(key, { at: Date.now(), value });
  if (_access.size > 100000) _access.clear();
  return value;
}

async function list(userId) {
  await defaultFor(userId);
  const mem = _rows(await _db.from('workspace_members').select('workspace_id, role').eq('user_id', userId));
  if (!mem.length) return [];
  const ws = _rows(await _db.from('workspaces').select('*').in('id', mem.map((m) => m.workspace_id)));
  return ws.filter((w) => !w.archived_at).map((w) => ({
    id: w.id, name: w.name, kind: w.kind, isDefault: !!w.is_default && w.owner_user_id === userId,
    role: (mem.find((m) => m.workspace_id === w.id) || {}).role || 'viewer', isOwner: w.owner_user_id === userId,
    createdAt: w.created_at,
  })).sort((a, b) => (a.isDefault === b.isDefault ? String(a.createdAt || '').localeCompare(String(b.createdAt || '')) : a.isDefault ? -1 : 1));
}

async function create(userId, body) {
  const name = cleanName(body && body.name);
  if (!name) fail(400, 'NAME_REQUIRED', 'Give the workspace a name.');
  const kind = KINDS.includes(body && body.kind) ? body.kind : 'client';
  await defaultFor(userId);
  const owned = _rows(await _db.from('workspaces').select('id, archived_at').eq('owner_user_id', userId)).filter((w) => !w.archived_at);
  if (owned.length >= MAX_OWNED) fail(409, 'WORKSPACE_LIMIT', 'You can have up to ' + MAX_OWNED + ' workspaces. Archive one you no longer need.');
  const ins = await _db.from('workspaces').insert({ owner_user_id: userId, name, kind, is_default: false, settings: {} }).select('*').maybeSingle();
  if (ins.error) throw ins.error;
  await _ensureOwnerMember(ins.data.id, userId);
  return { id: ins.data.id, name, kind, isDefault: false, role: 'owner', isOwner: true };
}

async function _owned(userId, wsId) {
  const w = _row(await _db.from('workspaces').select('*').eq('id', wsId).maybeSingle());
  if (!w || w.archived_at) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  if (w.owner_user_id !== userId) fail(403, 'OWNER_ONLY', 'Only the owner of this workspace can do that.');
  return w;
}

async function rename(userId, wsId, body) {
  await _owned(userId, wsId);
  const name = cleanName(body && body.name);
  if (!name) fail(400, 'NAME_REQUIRED', 'Give the workspace a name.');
  const r = await _db.from('workspaces').update({ name, updated_at: new Date().toISOString() }).eq('id', wsId);
  if (r.error) throw r.error;
  return { id: wsId, name };
}

// Archive: hidden from the switcher, data kept. Its ad accounts are released
// so another workspace can use them.
async function archive(userId, wsId) {
  const w = await _owned(userId, wsId);
  if (w.is_default) fail(409, 'DEFAULT_WORKSPACE', 'Your own business workspace can\'t be archived.');
  const r = await _db.from('workspaces').update({ archived_at: new Date().toISOString() }).eq('id', wsId);
  if (r.error) throw r.error;
  await _db.from('workspace_ad_accounts').delete().eq('workspace_id', wsId);
  _forget(wsId);
  return { id: wsId, archived: true };
}

async function members(userId, wsId) {
  const me = await resolve(userId, wsId);
  if (!me) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  const rows = _rows(await _db.from('workspace_members').select('*').eq('workspace_id', wsId));
  const profs = rows.length ? _rows(await _db.from('profiles').select('*').in('id', rows.map((r) => r.user_id))) : [];
  return rows.map((r) => {
    const p = profs.find((x) => x.id === r.user_id) || {};
    return { userId: r.user_id, email: p.email || null, name: [p.first_name, p.last_name].filter(Boolean).join(' ') || null, role: r.role, you: r.user_id === userId };
  }).sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role));
}

async function addMember(userId, wsId, body) {
  const w = await _owned(userId, wsId);
  if (w.is_default) fail(409, 'DEFAULT_WORKSPACE', 'Invite people to a client workspace; your own business workspace stays personal.');
  const email = String((body && body.email) || '').trim().toLowerCase();
  const role = body && body.role === 'viewer' ? 'viewer' : 'editor';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'EMAIL_INVALID', 'Enter a valid email address.');
  const p = _rows(await _db.from('profiles').select('*').eq('email', email).limit(1))[0];
  if (!p || p.deleted_at) fail(404, 'NO_ACCOUNT', 'There is no CAMO account with that email. Ask them to sign up first.');
  if (p.id === userId) fail(409, 'ALREADY_MEMBER', 'You are already the owner.');
  const r = await _db.from('workspace_members').insert({ workspace_id: wsId, user_id: p.id, role, added_by: userId });
  if (r.error) { if (r.error.code === '23505') fail(409, 'ALREADY_MEMBER', 'That person is already a member.'); throw r.error; }
  _forget(wsId);
  return { userId: p.id, email, role };
}

async function setRole(userId, wsId, memberId, body) {
  const w = await _owned(userId, wsId);
  if (memberId === w.owner_user_id) fail(409, 'OWNER_ROLE', 'The owner\'s role can\'t change.');
  const role = body && ['editor', 'viewer'].includes(body.role) ? body.role : null;
  if (!role) fail(400, 'ROLE_INVALID', 'Role must be editor or viewer.');
  const r = await _db.from('workspace_members').update({ role }).eq('workspace_id', wsId).eq('user_id', memberId);
  if (r.error) throw r.error;
  _forget(wsId);
  return { userId: memberId, role };
}

// The owner removes someone, or a member leaves.
async function removeMember(userId, wsId, memberId) {
  const w = _row(await _db.from('workspaces').select('*').eq('id', wsId).maybeSingle());
  if (!w) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  if (memberId === w.owner_user_id) fail(409, 'OWNER_ROLE', 'The owner can\'t be removed.');
  if (w.owner_user_id !== userId && memberId !== userId) fail(403, 'OWNER_ONLY', 'Only the owner of this workspace can do that.');
  const r = await _db.from('workspace_members').delete().eq('workspace_id', wsId).eq('user_id', memberId);
  if (r.error) throw r.error;
  _forget(wsId);
  return { removed: memberId };
}

// Account deletion: the account's own workspaces go (their data cascades),
// its memberships elsewhere end and its logins are removed.
async function deleteAccountData(userId) {
  await _db.from('workspace_members').delete().eq('user_id', userId);
  await _db.from('workspaces').delete().eq('owner_user_id', userId);
  const conns = _rows(await _db.from('ad_connections').select('id').eq('user_id', userId)).map((c) => c.id);
  if (conns.length) {
    const accs = _rows(await _db.from('ad_accounts').select('id').in('connection_id', conns)).map((a) => a.id);
    if (accs.length) await _db.from('workspace_ad_accounts').delete().in('ad_account_id', accs);
    await _db.from('ad_accounts').delete().in('connection_id', conns);
    await _db.from('ad_connections').delete().eq('user_id', userId);
  }
  _defaults.delete(userId);
}

function _resetCaches() { _defaults.clear(); _access.clear(); }

module.exports = { init, WorkspaceError, defaultFor, resolve, list, create, rename, archive, members, addMember, setRole, removeMember, deleteAccountData, cleanName, ROLES, _resetCaches };
