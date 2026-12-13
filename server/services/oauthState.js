// ════════════════════════════════════════════════════════════════
// OAuth `state` for the five ad-platform connections.
//
// The state used to be a random value kept ONLY in this process's memory
// (one Map per platform). When Render restarted or woke the service
// between "Connect" and the platform's callback, the Map was empty and the
// callback answered `invalid_state`: the connection was lost although the
// user had approved it.
//
// Now the state itself carries who started the connection and when it
// expires, signed with HMAC-SHA256 (server-side secret, never sent to the
// browser in any other form). The per-platform stores keep their Map
// interface, so every route keeps working as before:
//   • sign(userId)  → a new state (also remembered in memory)
//   • get(state)    → { userId, createdAt, expires } from memory, or, after a
//                     restart, from the verified signature
//   • delete(state) → single use: a consumed state is refused afterwards
//                     (in memory; the platform's code is single-use as well)
// The state is opaque to the browser; it contains no token, only the
// CAMO user id, the platform and two timestamps.
// ════════════════════════════════════════════════════════════════
const crypto = require('crypto');

const TTL_MS = 10 * 60 * 1000;

function _secret() {
  if (process.env.OAUTH_STATE_SECRET) return process.env.OAUTH_STATE_SECRET;
  // Derived, never the raw key: HMAC of a fixed label with the service key.
  const base = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!base) return null;
  return crypto.createHmac('sha256', base).update('camo-oauth-state-v1').digest('hex');
}

function _b64(buf) { return Buffer.from(buf).toString('base64url'); }

// workspaceId (2026-12): the workspace the connection was started from — the
// callback links the new login's account there. Signed with the rest.
function signState(provider, userId, now, workspaceId) {
  const secret = _secret();
  const t = now || Date.now();
  const body = { p: provider, u: String(userId), c: t, e: t + TTL_MS, n: crypto.randomBytes(8).toString('hex') };
  if (workspaceId) body.w = String(workspaceId);
  const payload = _b64(JSON.stringify(body));
  if (!secret) return null;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function verifyState(provider, state, now) {
  const secret = _secret();
  if (!secret || typeof state !== 'string' || state.length > 600) return null;
  const dot = state.indexOf('.');
  if (dot < 1) return null;
  const payload = state.slice(0, dot), sig = state.slice(dot + 1);
  const want = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let d;
  try { d = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (_) { return null; }
  if (!d || d.p !== provider || !d.u || typeof d.e !== 'number') return null;
  if (d.e < (now || Date.now())) return null;
  return { userId: d.u, createdAt: d.c, expires: d.e, workspaceId: d.w || null };
}

// A Map with the same interface the routes already use.
function createStore(provider) {
  const consumed = new Map(); // state -> consumed-at (kept until it would have expired)
  class SignedStateStore extends Map {
    sign(userId, workspaceId) {
      const signed = signState(provider, userId, undefined, workspaceId);
      // No secret configured at all: fall back to the old memory-only state.
      const state = signed || crypto.randomBytes(16).toString('hex');
      const now = Date.now();
      super.set(state, { userId, createdAt: now, expires: now + TTL_MS, workspaceId: workspaceId || null });
      return state;
    }
    get(state) {
      if (super.has(state)) return super.get(state);
      if (consumed.has(state)) return undefined;
      return verifyState(provider, state) || undefined;
    }
    delete(state) {
      if (typeof state === 'string' && state.indexOf('.') > 0) consumed.set(state, Date.now());
      return super.delete(state);
    }
  }
  const store = new SignedStateStore();
  const t = setInterval(function() {
    const cut = Date.now() - TTL_MS;
    for (const [k, at] of consumed.entries()) if (at < cut) consumed.delete(k);
  }, 5 * 60 * 1000);
  if (t.unref) t.unref();
  return store;
}

module.exports = { createStore, signState, verifyState, TTL_MS };
