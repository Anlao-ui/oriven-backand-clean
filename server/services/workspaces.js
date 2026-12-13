'use strict';
// Workspaces and their members (2026-12).
//
// Every account has one default workspace (kind 'business': the user's own
// business, the data it had before workspaces existed) and may create client
// workspaces (kind 'client'). Members: owner (all), editor (work in it),
// viewer (read only). Billing and credits stay on the account of the person
// who acts (they are never per workspace).
//
// Rights (checked here, on the server — the app only mirrors them):
//   primary owner (workspaces.owner_user_id) — everything; can't be removed,
//                   demoted or leave; the only one who can archive.
//   owner           — rename, invite, change roles, remove members.
//   editor          — work in the workspace; no member management.
//   viewer          — read only (writes stopped by the workspace middleware).
// Nobody changes their own role.

const pricing = require('./pricing');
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
  const live = ws.filter((w) => !w.archived_at);
  const counts = {};
  try {
    const all = live.length ? _rows(await _db.from('workspace_members').select('workspace_id').in('workspace_id', live.map((w) => w.id))) : [];
    for (const r of all) counts[r.workspace_id] = (counts[r.workspace_id] || 0) + 1;
  } catch (_) { /* counts are cosmetic */ }
  // First names of the other accounts that own a workspace here (shown as
  // "<name>’s workspace" to team members; nothing else about them).
  const owners = {};
  try {
    const ids = Array.from(new Set(live.filter((w) => w.owner_user_id !== userId).map((w) => w.owner_user_id)));
    if (ids.length) for (const p of _rows(await _db.from('profiles').select('id, first_name').in('id', ids))) owners[p.id] = p.first_name || null;
  } catch (_) { /* names are cosmetic */ }
  return live.map((w) => {
    const role = (mem.find((m) => m.workspace_id === w.id) || {}).role || 'viewer';
    return {
      id: w.id, name: w.name, kind: w.kind, isDefault: !!w.is_default && w.owner_user_id === userId,
      ownBusiness: !!w.is_default, role, isOwner: w.owner_user_id === userId,
      canManage: w.owner_user_id === userId || role === 'owner',
      memberCount: counts[w.id] || 1, createdAt: w.created_at,
      ownerName: w.owner_user_id === userId ? null : (owners[w.owner_user_id] || null),
    };
  }).sort((a, b) => (a.isDefault === b.isDefault ? String(a.createdAt || '').localeCompare(String(b.createdAt || '')) : a.isDefault ? -1 : 1));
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

async function _workspace(wsId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(wsId || ''))) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  const w = _row(await _db.from('workspaces').select('*').eq('id', wsId).maybeSingle());
  if (!w || w.archived_at) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  return w;
}
// The primary owner only (archive).
async function _owned(userId, wsId) {
  const w = await _workspace(wsId);
  if (w.owner_user_id !== userId) fail(403, 'OWNER_ONLY', 'Only the owner of this workspace can do that.');
  return w;
}
// The caller's role in a workspace (null = not a member), read fresh.
async function roleOf(userId, wsId) {
  const m = _row(await _db.from('workspace_members').select('role').eq('workspace_id', wsId).eq('user_id', userId).maybeSingle());
  return m ? m.role : null;
}
// Primary owner or a member with the owner role (rename, members, invitations).
async function _manage(userId, wsId) {
  const w = await _workspace(wsId);
  if (w.owner_user_id === userId) return w;
  const role = await roleOf(userId, wsId);
  if (!role) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  if (role !== 'owner') fail(403, 'OWNER_ONLY', 'Only an owner of this workspace can do that.');
  return w;
}

async function rename(userId, wsId, body) {
  await _manage(userId, wsId);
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
  const w = await _workspace(wsId);
  const myRole = await roleOf(userId, wsId);
  if (!myRole) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  const canManage = w.owner_user_id === userId || myRole === 'owner';
  const rows = _rows(await _db.from('workspace_members').select('*').eq('workspace_id', wsId));
  const profs = rows.length ? _rows(await _db.from('profiles').select('*').in('id', rows.map((r) => r.user_id))) : [];
  return rows.map((r) => {
    const p = profs.find((x) => x.id === r.user_id) || {};
    const primary = r.user_id === w.owner_user_id;
    return {
      userId: r.user_id, email: p.email || null, name: [p.first_name, p.last_name].filter(Boolean).join(' ') || null,
      role: r.role, you: r.user_id === userId, isPrimaryOwner: primary, joinedAt: r.created_at || null,
      // what the caller may do with this member (the server checks again)
      canChangeRole: canManage && !primary && r.user_id !== userId,
      canRemove: (canManage && !primary && r.user_id !== userId) || (r.user_id === userId && !primary),
    };
  }).sort((a, b) => (b.isPrimaryOwner - a.isPrimaryOwner) || (ROLES.indexOf(a.role) - ROLES.indexOf(b.role)));
}

// ── Team seats (2026-12) ───────────────────────────────────────────
// People per workspace, the owner included: services/pricing.js TEAM_SEATS,
// by the plan of the workspace's (paying) owner. A seat is taken by a member
// or by an open (unexpired) invitation. When the owner's plan ends or gets a
// lower limit, nobody is removed: only new people are refused until the
// workspace fits again.
async function seats(wsId, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const w = o.workspace || await _workspace(wsId);
  const prof = _row(await _db.from('profiles').select('subscription_status, access_plan, access_expires_at').eq('id', w.owner_user_id).maybeSingle());
  const lim = pricing.teamSeatsFor(prof, now);
  const mem = _rows(await _db.from('workspace_members').select('user_id').eq('workspace_id', w.id));
  const members = mem.length + (mem.some((m) => m.user_id === w.owner_user_id) ? 0 : 1); // the owner always counts
  let open = [];
  const inv = await _db.from('workspace_invitations').select('id, status, expires_at, created_at').eq('workspace_id', w.id).eq('status', 'pending');
  if (!inv.error) open = (inv.data || []).filter((r) => Date.parse(r.expires_at) > now);
  const pending = open.length;
  const used = members + pending;
  return { max: lim.max, members, pending, used, available: Math.max(0, lim.max - used), active: lim.active, planId: lim.planId || null, planName: lim.planName || null, _open: open };
}
const publicSeats = (s) => s && { max: s.max, members: s.members, pending: s.pending, used: s.used, available: s.available, active: s.active, planId: s.planId, planName: s.planName };
// The refusal when no seat is free. forInvitee: worded for the person
// accepting an invitation (they can't change the owner's plan).
function seatError(s, forInvitee) {
  let msg;
  if (forInvitee) msg = 'This workspace has no free seat right now. Ask the person who invited you to make room, then open the link again.';
  else if (!s.active) msg = 'Your plan has ended, so you can’t add people right now. Everyone already in the workspace keeps their seat. Extend your plan to invite again.';
  else if (s.max <= 1) msg = (s.planName || 'Your') + ' plan is for one person. Team members come with the Monthly, Quarterly, Semi-Annual and Annual plans (up to 10 people per workspace, you included).';
  else msg = 'All ' + s.max + ' seats in this workspace are taken (' + s.members + (s.members === 1 ? ' person' : ' people') + (s.pending ? ', ' + s.pending + ' open invitation' + (s.pending === 1 ? '' : 's') : '') + '). Remove someone or revoke an invitation first.';
  const err = new WorkspaceError(409, 'TEAM_LIMIT_REACHED', msg);
  err.seats = publicSeats(s);
  return err;
}

// Direct add of an existing account (kept for older apps; the app now sends
// email invitations — services/workspaceInvites.js).
async function addMember(userId, wsId, body) {
  await _manage(userId, wsId);
  const email = String((body && body.email) || '').trim().toLowerCase();
  const role = body && ROLES.includes(body.role) ? body.role : 'editor';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'EMAIL_INVALID', 'Enter a valid email address.');
  const p = _rows(await _db.from('profiles').select('*').eq('email', email).limit(1))[0];
  if (!p || p.deleted_at) fail(404, 'NO_ACCOUNT', 'There is no CAMO account with that email. Ask them to sign up first.');
  if (p.id === userId) fail(409, 'ALREADY_MEMBER', 'You are already the owner.');
  if (await roleOf(p.id, wsId)) fail(409, 'ALREADY_MEMBER', 'That person is already a member.');
  const s = await seats(wsId);
  if (s.used + 1 > s.max) throw seatError(s);
  const r = await _db.from('workspace_members').insert({ workspace_id: wsId, user_id: p.id, role, added_by: userId });
  if (r.error) { if (r.error.code === '23505') fail(409, 'ALREADY_MEMBER', 'That person is already a member.'); throw r.error; }
  // Two adds at the same moment: recount; over the limit → undo this one.
  const after = await seats(wsId);
  if (after.used > after.max) {
    await _db.from('workspace_members').delete().eq('workspace_id', wsId).eq('user_id', p.id);
    throw seatError(await seats(wsId));
  }
  _forget(wsId);
  return { userId: p.id, email, role };
}

async function setRole(userId, wsId, memberId, body) {
  const w = await _manage(userId, wsId);
  if (memberId === w.owner_user_id) fail(409, 'OWNER_ROLE', 'The owner\'s role can\'t change.');
  if (memberId === userId) fail(403, 'OWN_ROLE', 'You can\'t change your own role. Ask another owner.');
  const role = body && ROLES.includes(body.role) ? body.role : null;
  if (!role) fail(400, 'ROLE_INVALID', 'Role must be owner, editor or viewer.');
  const cur = await roleOf(memberId, wsId);
  if (!cur) fail(404, 'MEMBER_NOT_FOUND', 'That person is not a member of this workspace.');
  const r = await _db.from('workspace_members').update({ role }).eq('workspace_id', wsId).eq('user_id', memberId);
  if (r.error) throw r.error;
  _forget(wsId);
  return { userId: memberId, role };
}

// The owner removes someone, or a member leaves.
async function removeMember(userId, wsId, memberId) {
  const w = await _workspace(wsId);
  if (memberId === w.owner_user_id) fail(409, 'OWNER_ROLE', 'The owner can\'t be removed.');
  if (memberId !== userId) await _manage(userId, wsId);
  else if (!(await roleOf(userId, wsId))) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  const r = await _db.from('workspace_members').delete().eq('workspace_id', wsId).eq('user_id', memberId);
  if (r.error) throw r.error;
  _forget(wsId);
  return { removed: memberId };
}

// Account deletion: the account's own workspaces go (their data cascades),
// its memberships elsewhere end and its logins are removed.
async function deleteAccountData(userId) {
  await _db.from('workspace_members').delete().eq('user_id', userId);
  _access.clear();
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

// The paying account of a workspace: its creator (owner_user_id). Ownership
// never moves, so the answer can be kept. null when the workspace is unknown.
const _owners = new Map();
async function ownerOf(wsId) {
  if (!wsId) return null;
  if (_owners.has(wsId)) return _owners.get(wsId);
  const w = _row(await _db.from('workspaces').select('owner_user_id').eq('id', wsId).maybeSingle());
  const o = (w && w.owner_user_id) || null;
  if (o) { _owners.set(wsId, o); if (_owners.size > 100000) _owners.clear(); }
  return o;
}

// Workspaces of OTHER accounts this user is a member of (not archived), with
// the paying owner of each — used to let a team member without a plan of
// their own work in a workspace someone else pays for.
async function teamWorkspaces(userId) {
  const mem = _rows(await _db.from('workspace_members').select('workspace_id, role').eq('user_id', userId));
  if (!mem.length) return [];
  const ws = _rows(await _db.from('workspaces').select('id, name, owner_user_id, archived_at, created_at').in('id', mem.map((m) => m.workspace_id)));
  return ws.filter((w) => !w.archived_at && w.owner_user_id !== userId).map((w) => ({
    id: w.id, name: w.name, ownerUserId: w.owner_user_id, role: (mem.find((m) => m.workspace_id === w.id) || {}).role || 'viewer', createdAt: w.created_at,
  })).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

function _resetCaches() { _defaults.clear(); _access.clear(); _owners.clear(); }

// Added by an accepted invitation (services/workspaceInvites.js).
async function _joinFromInvite(wsId, memberId, role, invitedBy) {
  const cur = await roleOf(memberId, wsId);
  if (cur) { _forget(wsId); return { already: true, role: cur }; }
  const r = await _db.from('workspace_members').insert({ workspace_id: wsId, user_id: memberId, role: ROLES.includes(role) ? role : 'viewer', added_by: invitedBy || null });
  if (r.error && r.error.code !== '23505') throw r.error;
  _forget(wsId);
  return { already: false, role };
}

module.exports = { init, WorkspaceError, defaultFor, resolve, list, create, rename, archive, members, addMember, seats, publicSeats, seatError, setRole, removeMember, deleteAccountData, cleanName, ROLES, roleOf, _manage, _workspace, _joinFromInvite, _forget, _resetCaches, ownerOf, teamWorkspaces };
