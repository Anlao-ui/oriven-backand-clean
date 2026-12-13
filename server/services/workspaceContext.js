'use strict';
// Workspace context (2026-12 workspaces).
//
// Every request with a signed-in user runs inside a workspace context (an
// AsyncLocalStorage store set by the /api middleware in server.js):
//   { userId, workspaceId, role, isDefault, targets: { <provider>: adAccountId } }
//
// scopedClient(raw) wraps the service-role Supabase client so that every
// query on a workspace-owned table (SCOPED) is limited to that workspace —
// in the backend, not in the browser:
//   select / update / delete   + .eq('workspace_id', ws)
//   insert / upsert            workspace_id written on every row
//   .eq('user_id', x)          replaced by the workspace filter (members of a
//                              workspace share its data; the workspace is the
//                              boundary, checked by the middleware)
//   onConflict 'user_id…'      → 'workspace_id…' on the tables whose unique
//                              key is per workspace (WS_KEYED)
// Without a context (background jobs, webhooks: "system mode") a query that
// filters on user_id (or inserts rows with a user_id) is limited to that
// account's DEFAULT workspace — exactly the data the account had before
// workspaces existed. A system query without a user (e.g. "all due jobs") is
// passed through unchanged; jobs then run each item with run({ … }) in the
// item's own workspace.
// Every other table (profiles, purchases, credits, events …) is untouched:
// billing and credits stay on the account.

const { AsyncLocalStorage } = require('async_hooks');

const als = new AsyncLocalStorage();

const SCOPED = new Set([
  'business_profile', 'brand_cores', 'business_website_knowledge', 'business_products',
  'business_audiences', 'business_competitors', 'business_learnings', 'business_memory',
  'campaigns', 'publish_operations', 'creative_assets', 'creative_asset_comments',
  'automation_rules', 'automation_jobs', 'automation_executions', 'automation_approvals',
  'automation_notifications', 'autopilot_recommendations', 'autopilot_tasks', 'autopilot_workflows',
  'intelligence_events', 'platform_analysis_cache', 'daily_briefing_cache', 'onboarding_sessions',
]);
// Unique key per workspace instead of per account (migration PHASE 1/2).
const WS_KEYED = new Set([
  'business_profile', 'brand_cores', 'business_website_knowledge', 'onboarding_sessions',
  'business_learnings', 'platform_analysis_cache', 'daily_briefing_cache',
]);

function current() { return als.getStore() || null; }
function run(ctx, fn) { return als.run(Object.assign({ targets: {} }, ctx || {}), fn); }
// Run fn with no workspace context (system mode) — e.g. account-wide reads.
function system(fn) { return als.run(null, fn); }

let _defaultFor = null; // async (userId) => workspaceId   (set by init)
let _ownerOf = null;    // async (workspaceId) => owner (creator) user id
function init({ defaultWorkspaceFor, ownerOf }) { _defaultFor = defaultWorkspaceFor; if (ownerOf) _ownerOf = ownerOf; }

// ── Who pays (2026-12 teams) ──────────────────────────────────────────
// The creator of a workspace (workspaces.owner_user_id) pays for everything
// done in it: credits, plan access, plan limits. A team member who works in
// someone else's workspace uses that owner's balance and plan; in their own
// workspaces they pay themselves. One balance per paying account, shared by
// all of that account's workspaces (no per-workspace balances).
// Only for the actor of the current context: a call about another account
// (e.g. a job handling several accounts) keeps that account as the payer.
class PayerUnknownError extends Error {
  constructor() { super('The paying account of this workspace could not be determined.'); this.code = 'PAYER_UNKNOWN'; this.status = 503; }
}
async function payerFor(userId) {
  const ctx = current();
  if (!userId || !ctx || !ctx.workspaceId || ctx.userId !== userId) return userId;
  if (ctx.payerUserId) return ctx.payerUserId;
  if (!_ownerOf) return userId;
  let owner = null;
  try { owner = await _ownerOf(ctx.workspaceId); } catch (_) { owner = null; }
  // Never guess: charging the wrong account is worse than refusing.
  if (!owner) throw new PayerUnknownError();
  ctx.payerUserId = owner;
  return owner;
}

class WorkspaceScopeError extends Error {
  constructor(msg) { super(msg); this.code = 'WORKSPACE_REQUIRED'; this.status = 400; }
}

const OPS = new Set(['select', 'insert', 'upsert', 'update', 'delete']);

// A recording query builder: calls are replayed on the real client when the
// query is awaited, once the workspace is known.
function scopedQuery(raw, table) {
  const calls = [];
  let promise = null;
  const exec = async () => {
    const ctx = current();
    let op = null;
    for (const [m] of calls) if (OPS.has(m)) { op = m; break; }
    op = op || 'select';
    let ws = ctx && ctx.workspaceId ? ctx.workspaceId : null;
    let dropUserEq = !!ws;
    if (!ws) {
      // System mode: the account's default workspace when the query names one account.
      let uid = null;
      for (const [m, a] of calls) if (m === 'eq' && a[0] === 'user_id') { uid = a[1]; break; }
      if (!uid && (op === 'insert' || op === 'upsert')) {
        const p = (calls.find(([m]) => m === op) || [])[1];
        const rows = p && p[0] ? (Array.isArray(p[0]) ? p[0] : [p[0]]) : [];
        const uids = Array.from(new Set(rows.map((r) => r && r.user_id).filter(Boolean)));
        const wss = Array.from(new Set(rows.map((r) => r && r.workspace_id).filter(Boolean)));
        if (wss.length && rows.every((r) => r && r.workspace_id)) uid = null; // explicit workspace on every row
        else if (uids.length === 1) uid = uids[0];
        else if (uids.length > 1) {
          // Several accounts in one write (rare): give each row its own default.
          for (const r of rows) if (r && !r.workspace_id && r.user_id && _defaultFor) r.workspace_id = await _defaultFor(r.user_id);
        }
      }
      if (uid && _defaultFor) ws = await _defaultFor(uid);
    }
    let q = raw.from(table);
    let filtered = false;
    for (const [m, a] of calls) {
      let args = a;
      if (ws && m === 'eq' && a[0] === 'user_id' && dropUserEq) continue;
      if (ws && (m === 'insert' || m === 'upsert')) {
        const p = a[0];
        const add = (r) => (r && typeof r === 'object' ? Object.assign({}, r, { workspace_id: ws }) : r);
        args = [Array.isArray(p) ? p.map(add) : add(p)].concat(a.slice(1));
        if (m === 'upsert' && WS_KEYED.has(table) && a[1] && a[1].onConflict) {
          args[1] = Object.assign({}, a[1], { onConflict: String(a[1].onConflict).split(',').map((c) => (c.trim() === 'user_id' ? 'workspace_id' : c.trim())).join(',') });
        }
      }
      q = q[m].apply(q, args);
      if (ws && !filtered && m === op && (op === 'select' || op === 'update' || op === 'delete')) { q = q.eq('workspace_id', ws); filtered = true; }
    }
    if (op === 'select' && !calls.some(([m]) => m === 'select')) {
      q = q.select('*'); if (ws) q = q.eq('workspace_id', ws);
    }
    return q;
  };
  const target = {};
  const proxy = new Proxy(target, {
    get(_, prop) {
      if (prop === 'then') {
        return (res, rej) => { if (!promise) promise = exec().then((q) => q); return promise.then(res, rej); };
      }
      if (prop === 'catch') return (rej) => proxy.then(undefined, rej);
      if (prop === 'finally') return (fn) => proxy.then((v) => { fn(); return v; }, (e) => { fn(); throw e; });
      if (typeof prop === 'symbol') return undefined;
      return (...args) => { calls.push([prop, args]); return proxy; };
    },
  });
  return proxy;
}

// The Supabase-like client used by the whole backend.
function scopedClient(raw) {
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === 'from') return (table) => (SCOPED.has(table) ? scopedQuery(raw, table) : raw.from(table));
      if (prop === 'raw') return raw;
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

module.exports = { als, current, run, system, init, payerFor, PayerUnknownError, scopedClient, SCOPED, WS_KEYED, WorkspaceScopeError };
