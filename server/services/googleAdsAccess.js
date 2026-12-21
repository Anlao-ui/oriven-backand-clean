'use strict';
// Who may start a Google Ads connection while Google reviews CAMO's OAuth app.
//
// CAMO asks for the sensitive scope .../auth/adwords. Until Google has verified
// the app, everyone who connects sees Google's "app isn't verified" screen, so
// new connections are closed for customers. Open for: the owner's account,
// CAMO admins (ADMIN_USER_IDS), the addresses in GOOGLE_ADS_ACCESS_EMAILS
// (comma separated, e.g. a test login for Google's reviewer), and accounts
// that already have a Google login (they must be able to reconnect).
//
// After Google's approval: set GOOGLE_ADS_VERIFIED=true (opens it for everyone).
const analytics = require('./analytics');

const OWNER_IDS = [
  '6612d7c3-6643-4d3f-8fb8-a25f4dca7800', // the owner
  '03f191b3-50b2-41c0-bd5d-697f74883f7f'  // test login used during the review
];
const PENDING = { error: 'Connecting Google Ads is temporarily unavailable while Google reviews CAMO. You can use the other ad platforms in the meantime.', code: 'GOOGLE_ADS_PENDING' };

function isOpen() { return String(process.env.GOOGLE_ADS_VERIFIED || '').trim().toLowerCase() === 'true'; }
function emails() { return String(process.env.GOOGLE_ADS_ACCESS_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean); }

async function mayConnect(db, user) {
  if (isOpen()) return true;
  if (!user || !user.id) return false;
  if (OWNER_IDS.includes(String(user.id).toLowerCase()) || analytics.isAdmin(user.id)) return true;
  if (user.email && emails().includes(String(user.email).toLowerCase())) return true;
  for (const table of ['ad_connections', 'integrations']) {
    try {
      const { data, error } = await db.from(table).select('user_id').eq('user_id', user.id).eq('provider', 'google_ads').limit(1);
      if (!error && data && data.length) return true;
    } catch (_) { /* closed when unknown */ }
  }
  return false;
}

module.exports = { mayConnect, isOpen, PENDING };
