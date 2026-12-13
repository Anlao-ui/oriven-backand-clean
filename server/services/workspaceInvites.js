'use strict';
// Workspace invitations + team chat (2026-12).
//
// An owner of a workspace invites an email address with a role. The token is
// 32 random bytes (base64url); only its SHA-256 hash is stored, so a database
// read never yields a usable link. The token travels only in the email (and,
// when no email could be sent, once in the owner's own response so they can
// pass it on themselves). An invitation is pending until accepted, revoked or
// past expires_at (7 days; a resend issues a new token and a new expiry).
//
// Accepting: the person must be signed in with the invited email address
// (and that address must not be known as unverified). The role comes from the
// invitation, never from the request. Existing and new users take the same
// path: a new user signs up with that address first, then accepts.
//
// All checks happen here, on the server; the app only mirrors them.

const crypto = require('crypto');

const TTL_DAYS = 7;
const RESEND_COOLDOWN_MS = 60e3;
const MAX_PENDING_PER_WS = 50;
const ROLES = ['owner', 'editor', 'viewer'];
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

let _db = null, _ws = null, _deliver = null, _now = () => Date.now();
// deliver({ to, inviterName, workspaceName, role, acceptUrl, expiresAt, inviteId, sendNo })
//   → { via: 'resend'|'smtp'|'none', reason? }
function init({ db, workspaces, deliver, now }) { _db = db; _ws = workspaces; _deliver = deliver || null; if (now) _now = now; }

const fail = (status, code, message) => { throw new _ws.WorkspaceError(status, code, message); };
const _rows = (r) => { if (r && r.error) throw r.error; return (r && r.data) || []; };
const _row = (r) => { if (r && r.error) throw r.error; return (r && r.data) || null; };
// A missing table (migration not run yet) → 503, never a crash.
function _tableCheck(r) {
  if (r && r.error && (r.error.code === '42P01' || r.error.code === 'PGRST205' || /does not exist|schema cache/i.test(r.error.message || ''))) {
    fail(503, 'TEAM_UNAVAILABLE', 'Team invitations aren’t available yet. Please try again later.');
  }
  return r;
}

const newToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const normEmail = (e) => String(e == null ? '' : e).trim().toLowerCase().slice(0, 254);
const iso = (ms) => new Date(ms).toISOString();

function statusOf(row) {
  if (row.status === 'pending' && Date.parse(row.expires_at) <= _now()) return 'expired';
  return row.status;
}
function publicInvite(row) {
  return {
    id: row.id, email: row.email, role: row.role, status: statusOf(row),
    createdAt: row.created_at, expiresAt: row.expires_at, acceptedAt: row.accepted_at || null,
    lastSentAt: row.last_sent_at || null, sendCount: row.send_count || 0, delivery: row.last_delivery || null,
  };
}

async function _profile(userId) {
  return _row(await _db.from('profiles').select('*').eq('id', userId).maybeSingle());
}
const _displayName = (p) => (p && ([p.first_name, p.last_name].filter(Boolean).join(' ') || p.email)) || null;

async function _send(row, token, ws, inviterId) {
  if (!_deliver) return { via: 'none', reason: 'no_provider' };
  let inviterName = null;
  try { inviterName = _displayName(await _profile(inviterId)); } catch (_) {}
  try {
    return await _deliver({ to: row.email, inviterName, workspaceName: ws.name, role: row.role, token, expiresAt: row.expires_at, inviteId: row.id, sendNo: row.send_count || 1 });
  } catch (err) {
    return { via: 'none', reason: 'error' };
  }
}
// What the owner's app shows: sent or not, and — only when nothing could be
// sent — the link to pass on themselves.
function _result(row, delivery, acceptUrl) {
  const sent = delivery && (delivery.via === 'resend' || delivery.via === 'smtp');
  return Object.assign({ invitation: publicInvite(row), emailSent: !!sent, delivery: (delivery && (sent ? delivery.via : delivery.reason)) || 'none' }, sent ? {} : { acceptUrl });
}

async function list(userId, wsId) {
  await _ws._manage(userId, wsId);
  const rows = _rows(_tableCheck(await _db.from('workspace_invitations').select('*').eq('workspace_id', wsId).order('created_at', { ascending: false }).limit(200)));
  return rows.map(publicInvite);
}

async function create(userId, wsId, body, urlFor) {
  const ws = await _ws._manage(userId, wsId);
  const email = normEmail(body && body.email);
  if (!EMAIL_RE.test(email)) fail(400, 'EMAIL_INVALID', 'Enter a valid email address.');
  const role = body && ROLES.includes(body.role) ? body.role : null;
  if (!role) fail(400, 'ROLE_INVALID', 'Choose a role: owner, editor or viewer.');
  // Already a member?
  const prof = _rows(await _db.from('profiles').select('id, email, deleted_at').eq('email', email).limit(1))[0];
  if (prof && !prof.deleted_at && (await _ws.roleOf(prof.id, wsId))) fail(409, 'ALREADY_MEMBER', 'That person is already a member of this workspace.');
  const open = _rows(_tableCheck(await _db.from('workspace_invitations').select('*').eq('workspace_id', wsId).eq('status', 'pending')));
  const same = open.find((r) => normEmail(r.email) === email);
  if (same && statusOf(same) === 'pending') fail(409, 'ALREADY_INVITED', 'This address already has an open invitation. Use Resend if it got lost.');
  if (same) { // expired: close it so the new one can take its place
    await _db.from('workspace_invitations').update({ status: 'revoked', updated_at: iso(_now()) }).eq('id', same.id);
  }
  if (open.filter((r) => statusOf(r) === 'pending').length >= MAX_PENDING_PER_WS) fail(409, 'INVITE_LIMIT', 'This workspace has too many open invitations. Revoke some first.');
  // A free place: members (owner included) + open invitations stay within the plan's limit.
  const s = await _ws.seats(wsId, { workspace: ws, now: _now() });
  if (s.used + 1 > s.max) throw _ws.seatError(s);
  const token = newToken();
  const now = _now();
  const ins = await _db.from('workspace_invitations').insert({
    workspace_id: wsId, email, role, token_hash: hashToken(token), status: 'pending', invited_by: userId,
    expires_at: iso(now + TTL_DAYS * 864e5), created_at: iso(now), updated_at: iso(now), last_sent_at: iso(now), send_count: 1,
  }).select('*').maybeSingle();
  if (ins.error) {
    if (ins.error.code === '23505') fail(409, 'ALREADY_INVITED', 'This address already has an open invitation.');
    _tableCheck(ins); throw ins.error;
  }
  const row = ins.data;
  // Invitations sent at the same moment: the oldest open ones keep the free
  // places; one that lands past the limit is withdrawn before any email goes out.
  const after = await _ws.seats(wsId, { workspace: ws, now: _now() });
  if (after.used > after.max) {
    const order = after._open.slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
    if (order.findIndex((r) => r.id === row.id) >= Math.max(0, after.max - after.members)) {
      await _db.from('workspace_invitations').update({ status: 'revoked', updated_at: iso(_now()) }).eq('id', row.id);
      throw _ws.seatError(await _ws.seats(wsId, { workspace: ws, now: _now() }));
    }
  }
  const delivery = await _send(row, token, ws, userId);
  const deliveryLabel = (delivery.via === 'resend' || delivery.via === 'smtp') ? 'sent:' + delivery.via : 'not_sent:' + (delivery.reason || 'none');
  await _db.from('workspace_invitations').update({ last_delivery: deliveryLabel }).eq('id', row.id);
  row.last_delivery = deliveryLabel;
  return _result(row, delivery, urlFor(token));
}

async function _ownedInvite(userId, wsId, inviteId) {
  await _ws._manage(userId, wsId);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(inviteId || ''))) fail(404, 'INVITE_NOT_FOUND', 'Invitation not found.');
  const row = _row(_tableCheck(await _db.from('workspace_invitations').select('*').eq('id', inviteId).eq('workspace_id', wsId).maybeSingle()));
  if (!row) fail(404, 'INVITE_NOT_FOUND', 'Invitation not found.');
  return row;
}

// New token + new expiry; the old link stops working.
async function resend(userId, wsId, inviteId, urlFor) {
  const row = await _ownedInvite(userId, wsId, inviteId);
  const st = statusOf(row);
  if (st === 'accepted') fail(409, 'INVITE_ACCEPTED', 'This invitation was already accepted.');
  if (st === 'revoked') fail(409, 'INVITE_REVOKED', 'This invitation was revoked. Send a new one.');
  if (row.last_sent_at && _now() - Date.parse(row.last_sent_at) < RESEND_COOLDOWN_MS) fail(429, 'RESEND_COOLDOWN', 'Just sent — wait a minute before sending again.');
  const ws = await _ws._workspace(wsId);
  // An expired invitation takes a place again when re-sent; an open one
  // already has its place, but isn't re-sent while the workspace is over its limit.
  const s = await _ws.seats(wsId, { workspace: ws, now: _now() });
  if (st === 'expired' ? s.used + 1 > s.max : s.used > s.max) throw _ws.seatError(s);
  const token = newToken();
  const now = _now();
  const patch = { token_hash: hashToken(token), expires_at: iso(now + TTL_DAYS * 864e5), last_sent_at: iso(now), send_count: (row.send_count || 0) + 1, updated_at: iso(now), status: 'pending' };
  const up = await _db.from('workspace_invitations').update(patch).eq('id', row.id).eq('status', 'pending').select('*').maybeSingle();
  if (up.error) throw up.error;
  if (!up.data) fail(409, 'INVITE_CHANGED', 'This invitation changed in the meantime. Refresh and try again.');
  const delivery = await _send(up.data, token, ws, userId);
  const deliveryLabel = (delivery.via === 'resend' || delivery.via === 'smtp') ? 'sent:' + delivery.via : 'not_sent:' + (delivery.reason || 'none');
  await _db.from('workspace_invitations').update({ last_delivery: deliveryLabel }).eq('id', row.id);
  up.data.last_delivery = deliveryLabel;
  return _result(up.data, delivery, urlFor(token));
}

async function revoke(userId, wsId, inviteId) {
  const row = await _ownedInvite(userId, wsId, inviteId);
  if (row.status === 'accepted') fail(409, 'INVITE_ACCEPTED', 'This invitation was already accepted. Remove the member instead.');
  if (row.status !== 'revoked') {
    const r = await _db.from('workspace_invitations').update({ status: 'revoked', updated_at: iso(_now()) }).eq('id', row.id);
    if (r.error) throw r.error;
  }
  return { id: row.id, status: 'revoked' };
}

async function _byToken(token) {
  const t = String(token || '');
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(t)) return null;
  return _row(_tableCheck(await _db.from('workspace_invitations').select('*').eq('token_hash', hashToken(t)).maybeSingle()));
}

// What the invited person sees before accepting. Without a valid token: nothing
// about the workspace. The email is masked unless the signed-in user is it.
async function preview(token, user) {
  const row = await _byToken(token);
  if (!row) fail(404, 'INVITE_INVALID', 'This invitation link is not valid. Ask for a new invitation.');
  const ws = _row(await _db.from('workspaces').select('id, name, archived_at, owner_user_id').eq('id', row.workspace_id).maybeSingle());
  const st = (!ws || ws.archived_at) ? 'revoked' : statusOf(row);
  let inviter = null;
  try { inviter = _displayName(await _profile(row.invited_by)); } catch (_) {}
  const mine = !!(user && user.email && normEmail(user.email) === normEmail(row.email));
  const mask = (e) => e.replace(/^(.)(.*)(@.*)$/, (m, a, b, c) => a + '*'.repeat(Math.min(6, b.length)) + c);
  return {
    status: st, role: row.role, workspaceName: ws ? ws.name : null, inviterName: inviter, expiresAt: row.expires_at,
    email: mine ? row.email : mask(row.email), emailMatches: user ? mine : null,
    alreadyMember: !!(user && ws && (await _ws.roleOf(user.id, ws.id))),
  };
}

async function accept(user, token) {
  if (!user || !user.id) fail(401, 'AUTH_REQUIRED', 'Sign in to accept the invitation.');
  const row = await _byToken(token);
  if (!row) fail(404, 'INVITE_INVALID', 'This invitation link is not valid. Ask for a new invitation.');
  const ws = _row(await _db.from('workspaces').select('id, name, archived_at, owner_user_id').eq('id', row.workspace_id).maybeSingle());
  if (!ws || ws.archived_at || row.status === 'revoked') fail(410, 'INVITE_REVOKED', 'This invitation was withdrawn.');
  if (row.status === 'accepted') {
    if (row.accepted_by === user.id) return { workspace: { id: ws.id, name: ws.name }, role: (await _ws.roleOf(user.id, ws.id)) || row.role, already: true };
    fail(410, 'INVITE_USED', 'This invitation was already used.');
  }
  if (statusOf(row) === 'expired') fail(410, 'INVITE_EXPIRED', 'This invitation has expired. Ask for a new one.');
  const prof = await _profile(user.id);
  const myEmail = normEmail((prof && prof.email) || user.email);
  if (myEmail !== normEmail(row.email)) fail(403, 'INVITE_EMAIL_MISMATCH', 'This invitation is for a different email address. Sign in with the address the invitation was sent to.');
  if (prof && prof.email_verified === false) fail(403, 'EMAIL_UNVERIFIED', 'Confirm your email address first (check your inbox), then accept the invitation.');
  // A place for one more member under the owner's plan (it may have ended or
  // changed since the invitation was sent).
  const alreadyIn = await _ws.roleOf(user.id, ws.id);
  if (!alreadyIn) {
    const s = await _ws.seats(ws.id, { now: _now() });
    if (s.members + 1 > s.max) throw _ws.seatError(s, true);
  }
  // Mark accepted first (only one accept wins), then add the membership.
  const now = iso(_now());
  const up = await _db.from('workspace_invitations').update({ status: 'accepted', accepted_at: now, accepted_by: user.id, updated_at: now })
    .eq('id', row.id).eq('status', 'pending').select('id').maybeSingle();
  if (up.error) throw up.error;
  if (!up.data) fail(409, 'INVITE_CHANGED', 'This invitation changed in the meantime. Open the link again.');
  const joined = await _ws._joinFromInvite(ws.id, user.id, row.role, row.invited_by);
  if (!joined.already) {
    // Accepted at the same moment as someone else: never more members than places.
    const s = await _ws.seats(ws.id, { now: _now() });
    if (s.members > s.max) {
      await _db.from('workspace_members').delete().eq('workspace_id', ws.id).eq('user_id', user.id);
      await _db.from('workspace_invitations').update({ status: 'pending', accepted_at: null, accepted_by: null, updated_at: iso(_now()) }).eq('id', row.id);
      _ws._forget(ws.id);
      throw _ws.seatError(await _ws.seats(ws.id, { now: _now() }), true);
    }
  }
  return { workspace: { id: ws.id, name: ws.name }, role: joined.role, already: joined.already };
}

// ── Team chat ─────────────────────────────────────────────────────────
async function messages(userId, wsId, opts) {
  await _ws._workspace(wsId);
  if (!(await _ws.roleOf(userId, wsId))) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  let q = _db.from('workspace_messages').select('*').eq('workspace_id', wsId);
  const after = opts && opts.after && !isNaN(Date.parse(opts.after)) ? new Date(opts.after).toISOString() : null;
  if (after) q = q.gt('created_at', after);
  const rows = _rows(_tableCheck(await q.order('created_at', { ascending: false }).limit(100))).reverse();
  const ids = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
  const profs = ids.length ? _rows(await _db.from('profiles').select('id, first_name, last_name, email').in('id', ids)) : [];
  return rows.map((r) => {
    const p = profs.find((x) => x.id === r.user_id);
    return { id: r.id, body: r.body, createdAt: r.created_at, author: p ? _displayName(p) : 'Former member', mine: r.user_id === userId };
  });
}

// Every member — viewers too — can write in the team chat: it changes no
// workspace data.
async function post(userId, wsId, body) {
  await _ws._workspace(wsId);
  if (!(await _ws.roleOf(userId, wsId))) fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  const text = String((body && body.body) || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 2000);
  if (!text) fail(400, 'MESSAGE_EMPTY', 'Write a message first.');
  const ins = await _db.from('workspace_messages').insert({ workspace_id: wsId, user_id: userId, body: text, created_at: iso(_now()) }).select('*').maybeSingle();
  _tableCheck(ins);
  if (ins.error) throw ins.error;
  const p = await _profile(userId);
  return { id: ins.data.id, body: ins.data.body, createdAt: ins.data.created_at, author: _displayName(p), mine: true };
}

module.exports = { init, list, create, resend, revoke, preview, accept, messages, post, hashToken, statusOf, TTL_DAYS, RESEND_COOLDOWN_MS };
