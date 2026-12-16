'use strict';
// ── Workspace report: the figures behind the PDF (2026-12) ───────────
//
// One workspace, one period: every ad account linked to the workspace (not
// only the default one), read live from the ad platforms with the same access
// helpers as the analytics routes (deps from server.js). No AI and nothing
// estimated: a figure a platform doesn't give is null, never 0.
//
// Honest totals:
//   • accounts in different currencies are never added up: one group each;
//   • the account totals are the platform's own account totals, so spend on
//     campaigns that were removed since still counts; the campaign table ends
//     with a remainder row when its rows don't add up to the total;
//   • ROAS / result / cost per conversion only use the spend of accounts that
//     report revenue / conversions (TikTok, Pinterest and Snapchat give no
//     revenue here, Snapchat no conversions);
//   • an account that can't be read is listed as missing, not left out
//     silently;
//   • periods end yesterday: today is never a full day.
const WSC = require('./workspaceContext');
const { metaConversions, metaPurchaseValue } = require('./weeklyReport/collect');

const DAY = 864e5;
const PERIODS = ['last_month', 'this_month', 'last_7', 'last_30', 'last_90'];
const TOP_CAMPAIGNS = 12;
const TIMEOUT_MS = 45000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const ms = (s) => Date.parse(s + 'T00:00:00Z');
const addDays = (s, n) => ymd(ms(s) + n * DAY);
const daysIn = (a, b) => Math.round((ms(b) - ms(a)) / DAY) + 1;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

// { key, since, until, prev: { since, until } } or null (this month, on the 1st).
function period(key, now) {
  const today = ymd((now || new Date()).getTime()), yesterday = addDays(today, -1);
  const first = today.slice(0, 8) + '01';
  if (key === 'last_month' || key === 'this_month') {
    const lastPrev = addDays(first, -1), firstPrev = lastPrev.slice(0, 8) + '01';
    if (key === 'this_month') {
      if (yesterday < first) return null;
      const same = addDays(firstPrev, daysIn(first, yesterday) - 1);
      return { key, since: first, until: yesterday, prev: { since: firstPrev, until: same < lastPrev ? same : lastPrev } };
    }
    const end2 = addDays(firstPrev, -1);
    return { key, since: firstPrev, until: lastPrev, prev: { since: end2.slice(0, 8) + '01', until: end2 } };
  }
  const n = { last_7: 7, last_30: 30, last_90: 90 }[key];
  if (!n) return null;
  const since = addDays(yesterday, -(n - 1));
  return { key, since, until: yesterday, prev: { since: addDays(since, -n), until: addDays(since, -1) } };
}

const zero = (conv, value) => ({ spend: 0, impressions: 0, clicks: 0, conversions: conv ? 0 : null, value: value ? 0 : null });
function add(t, r) {
  t.spend += num(r.spend); t.impressions += num(r.impressions); t.clicks += num(r.clicks);
  if (t.conversions != null) t.conversions += num(r.conversions);
  if (t.value != null) t.value += num(r.value);
  return t;
}
// Daily rows → totals of both periods + spend per day of the current one.
function split(rows, p, conv, value, hasPrev) {
  const cur = zero(conv, value), prev = hasPrev ? zero(conv, value) : null, daily = {};
  rows.forEach((r) => {
    if (r.date >= p.since && r.date <= p.until) { add(cur, r); daily[r.date] = (daily[r.date] || 0) + num(r.spend); }
    else if (prev && r.date >= p.prev.since && r.date <= p.prev.until) add(prev, r);
  });
  return { cur, prev, daily };
}

module.exports = function createReport(D) {
  // Each: (access, p) → { cur, prev, daily|null, campaigns, currency?, from? }
  const READ = {
    async google(a, p) {
      const q = (sql) => D.gadsQuery(a.accessToken, a.customerId, sql, a.loginCustomerId);
      const M = 'metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value';
      const row = (r) => { const m = r.metrics || {}; return { spend: num(m.costMicros) / 1e6, impressions: num(m.impressions), clicks: num(m.clicks), conversions: num(m.conversions), value: num(m.conversionsValue) }; };
      const [days, camps, cur] = await Promise.all([
        q(`SELECT segments.date, ${M} FROM customer WHERE segments.date BETWEEN '${p.prev.since}' AND '${p.until}'`),
        q(`SELECT campaign.id, campaign.name, ${M} FROM campaign WHERE segments.date BETWEEN '${p.since}' AND '${p.until}' AND metrics.impressions > 0 ORDER BY metrics.cost_micros DESC LIMIT 200`),
        q('SELECT customer.currency_code FROM customer LIMIT 1').catch(() => []),
      ]);
      const out = split((days || []).filter((r) => r.segments && r.segments.date).map((r) => Object.assign(row(r), { date: r.segments.date })), p, true, true, true);
      out.campaigns = (camps || []).map((r) => Object.assign(row(r), { name: (r.campaign && r.campaign.name) || 'Campaign ' + ((r.campaign && r.campaign.id) || '') }));
      out.currency = (cur && cur[0] && cur[0].customer && cur[0].customer.currencyCode) || null;
      return out;
    },
    async meta(a, p) {
      const row = (r) => ({ spend: num(r.spend), impressions: num(r.impressions), clicks: num(r.clicks), conversions: metaConversions(r.actions), value: metaPurchaseValue(r.action_values) });
      const ins = (q) => D.metaFetch('/' + a.accountId + '/insights', a.accessToken, q);
      const F = 'spend,impressions,clicks,actions,action_values';
      const [days, camps, acc] = await Promise.all([
        ins({ time_range: JSON.stringify({ since: p.prev.since, until: p.until }), time_increment: '1', fields: F, limit: '500' }),
        ins({ time_range: JSON.stringify({ since: p.since, until: p.until }), level: 'campaign', fields: 'campaign_id,campaign_name,' + F, limit: '500' }),
        D.metaFetch('/' + a.accountId, a.accessToken, { fields: 'currency' }).catch(() => null),
      ]);
      const out = split(((days && days.data) || []).map((r) => Object.assign(row(r), { date: r.date_start })), p, true, true, true);
      out.campaigns = ((camps && camps.data) || []).map((r) => Object.assign(row(r), { name: r.campaign_name || 'Campaign ' + (r.campaign_id || '') }));
      out.currency = (acc && acc.currency) || null;
      return out;
    },
    async tiktok(a, p) {
      const M = JSON.stringify(['spend', 'impressions', 'clicks', 'conversion']);
      const row = (m) => ({ spend: num(m.spend), impressions: num(m.impressions), clicks: num(m.clicks), conversions: num(m.conversion) });
      const rep = (o) => D.tiktokFetch('/report/integrated/get/', a.accessToken, Object.assign({ advertiser_id: a.advertiserId, report_type: 'BASIC', metrics: M, page_size: '1000' }, o));
      const days = [];
      for (let s = p.prev.since; s <= p.until; s = addDays(s, 30)) { // at most 30 days per request
        const e = addDays(s, 29) < p.until ? addDays(s, 29) : p.until;
        const d = await rep({ data_level: 'AUCTION_ADVERTISER', dimensions: JSON.stringify(['stat_time_day']), start_date: s, end_date: e });
        ((d && d.list) || []).forEach((r) => days.push(Object.assign(row(r.metrics || {}), { date: String((r.dimensions || {}).stat_time_day || '').slice(0, 10) })));
      }
      const [camps, names, info] = await Promise.all([
        rep({ data_level: 'AUCTION_CAMPAIGN', dimensions: JSON.stringify(['campaign_id']), start_date: p.since, end_date: p.until }),
        D.tiktokFetch('/campaign/get/', a.accessToken, { advertiser_id: a.advertiserId, fields: JSON.stringify(['campaign_id', 'campaign_name']), page_size: '1000' }).catch(() => null),
        D.tiktokFetch('/advertiser/info/', a.accessToken, { advertiser_ids: JSON.stringify([a.advertiserId]), fields: JSON.stringify(['currency']) }).catch(() => null),
      ]);
      const by = {}; ((names && names.list) || []).forEach((c) => { by[String(c.campaign_id)] = c.campaign_name; });
      const out = split(days, p, true, false, true);
      out.campaigns = ((camps && camps.list) || []).map((r) => { const id = String((r.dimensions || {}).campaign_id || ''); return Object.assign(row(r.metrics || {}), { name: by[id] || 'Campaign ' + id, value: null }); });
      out.currency = (info && info.list && info.list[0] && info.list[0].currency) || null;
      return out;
    },
    async pinterest(a, p0) {
      const { p, hasPrev, from } = reach90(p0);
      const base = '/ad_accounts/' + a.adAccountId;
      const cols = 'SPEND_IN_DOLLAR,TOTAL_IMPRESSION,TOTAL_CLICKTHROUGH,TOTAL_CONVERSIONS';
      const list = (d) => (Array.isArray(d) ? d : (d && d.items) || []);
      const row = (r) => ({ spend: num(r.SPEND_IN_DOLLAR), impressions: num(r.TOTAL_IMPRESSION), clicks: num(r.TOTAL_CLICKTHROUGH), conversions: num(r.TOTAL_CONVERSIONS) });
      const [days, camps] = await Promise.all([
        D.pinterestApiRequest(a.accessToken, 'GET', base + '/analytics?' + new URLSearchParams({ start_date: hasPrev ? p.prev.since : p.since, end_date: p.until, columns: cols, granularity: 'DAY' })),
        D.pinterestApiRequest(a.accessToken, 'GET', base + '/campaigns?page_size=100'),
      ]);
      const out = split(list(days).map((x) => { const r = x.metrics || x; return Object.assign(row(r), { date: String(x.date || x.DATE || r.DATE || '').slice(0, 10) }); }), p, true, false, hasPrev);
      const by = {}; list(camps).forEach((c) => { by[String(c.id)] = c.name; });
      const ids = Object.keys(by);
      const per = ids.length ? list(await D.pinterestApiRequest(a.accessToken, 'GET', base + '/campaigns/analytics?' + new URLSearchParams({ start_date: p.since, end_date: p.until, campaign_ids: ids.join(','), columns: 'CAMPAIGN_ID,' + cols, granularity: 'TOTAL' }))) : [];
      out.campaigns = per.map((x) => { const r = x.metrics || x, id = String(r.CAMPAIGN_ID || x.campaign_id || ''); return Object.assign(row(r), { name: by[id] || 'Campaign ' + id, value: null }); });
      out.from = from;
      return out;
    },
    async snapchat(a, p0) {
      const { p, hasPrev, from } = reach90(p0);
      const account = { id: a.adAccountId, timezone: a.timezone }, c = D.snapClient(a), S = D.SNAP;
      const [cur, prev, camps] = await Promise.all([
        c.call((t) => S.campaignStats(t, account, p.since, p.until)),
        hasPrev ? c.call((t) => S.campaignStats(t, account, p.prev.since, p.prev.until)) : null,
        c.call((t) => S.listAll(t, '/adaccounts/' + encodeURIComponent(a.adAccountId) + '/campaigns', 'campaigns', 'campaign')),
      ]);
      // Spend per day for the chart only; without it the chart is left out.
      let daily = {};
      try {
        const tz = a.timezone || 'UTC';
        for (let s = p.since; s <= p.until; s = addDays(s, 30)) {
          const e = addDays(s, 29) < p.until ? addDays(s, 29) : p.until;
          const q = new URLSearchParams({ granularity: 'DAY', fields: 'spend', start_time: S.zonedMidnight(s, tz), end_time: S.zonedMidnight(addDays(e, 1), tz) });
          const j = await c.call((t) => S.request(t, 'GET', '/adaccounts/' + encodeURIComponent(a.adAccountId) + '/stats?' + q));
          ((j && j.timeseries_stats) || []).forEach((x) => ((x.timeseries_stat && x.timeseries_stat.timeseries) || []).forEach((d) => { const k = String(d.start_time || '').slice(0, 10); daily[k] = (daily[k] || 0) + num(d.stats && d.stats.spend) / 1e6; }));
        }
        const sum = Object.values(daily).reduce((t, v) => t + v, 0);
        if (Math.abs(sum - cur.totals.spend) > Math.max(1, cur.totals.spend * 0.05)) daily = null; // doesn't match the totals
      } catch (_) { daily = null; }
      const tot = (x) => ({ spend: x.spend, impressions: x.impressions, clicks: x.clicks, conversions: null, value: null });
      const by = {}; (camps || []).forEach((x) => { by[String(x.id)] = x.name; });
      return { cur: tot(cur.totals), prev: prev ? tot(prev.totals) : null, daily, from,
        campaigns: Object.keys(cur.byCampaign).map((id) => Object.assign(tot(cur.byCampaign[id]), { name: by[id] || 'Campaign ' + id })) };
    },
  };
  // Pinterest and Snapchat are read for at most 90 days back from today.
  function reach90(p) {
    const min = addDays(ymd(Date.now()), -89);
    const from = p.since < min ? min : null;
    return { p: Object.assign({}, p, { since: from || p.since }), hasPrev: p.prev.since >= min, from };
  }
  const ACCESS = { google: 'getGadsAccess', meta: 'getMetaAccess', tiktok: 'getTikTokAccess', pinterest: 'getPinterestAccess', snapchat: 'getSnapchatAccess' };

  const limit = (promise) => { let t; return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('timeout'), { status: 504 })), TIMEOUT_MS); })]).finally(() => clearTimeout(t)); };
  const failed = (e) => ({ status: e && (e.status === 401 || e.status === 403) ? 'reconnect' : 'failed' });

  // → [{ platform, name, status: 'ok'|'reconnect'|'failed', … }]
  async function collect(user, wsId, p) {
    const C = D.adConnections, ctx = WSC.current() || {};
    await C.importLegacy(user.id);
    const list = (await C.linked(wsId, null)).filter((x) => !(x.account.meta && x.account.meta.is_manager));
    // Access first, one by one: two accounts of one login must not renew the
    // same token at the same time.
    const jobs = [];
    for (const x of list) {
      const provider = x.account.provider, platform = C.shortOf(provider);
      const base = { platform, name: x.account.name || x.account.external_account_id };
      if (!READ[platform]) continue;
      try {
        if (x.connection.status !== 'active') throw Object.assign(new Error('disconnected'), { status: 401 });
        const access = await WSC.run(Object.assign({}, ctx, { targets: { [provider]: x.account.id }, requireAccount: {} }), () => limit(D[ACCESS[platform]](user)));
        jobs.push({ base, access, currency: x.account.currency || null });
      } catch (e) { jobs.push({ base, error: failed(e) }); }
    }
    return Promise.all(jobs.map(async (j) => {
      if (j.error) return Object.assign({}, j.base, j.error);
      try {
        const r = await limit(READ[j.base.platform](j.access, p));
        return Object.assign({}, j.base, r, { status: 'ok', currency: r.currency || j.currency });
      } catch (e) {
        console.warn('[report]', j.base.platform, 'not read:', (e && (e.status || e.code)) || 'error');
        return Object.assign({}, j.base, failed(e));
      }
    }));
  }
  return { collect };
};

// Ratios over a set of totals; each uses only accounts that report its parts.
// measured: the group has revenue, so a row without any is a real 0.
function metrics(list, measured) {
  const s = (rows, k) => rows.reduce((t, r) => t + r[k], 0);
  const c = list.filter((r) => r.conversions != null), v = list.filter((r) => r.value != null);
  const spend = s(list, 'spend'), impressions = s(list, 'impressions'), clicks = s(list, 'clicks');
  const conversions = c.length ? s(c, 'conversions') : null;
  // No purchase value at all = not measured (lead campaigns, no tracking): a
  // ROAS of 0 and a "loss" would be wrong there.
  const value = v.length && (measured || s(v, 'value') > 0) ? s(v, 'value') : null;
  const vs = s(v, 'spend');
  return { spend, impressions, clicks, conversions, value,
    ctr: impressions > 0 ? clicks / impressions * 100 : null, cpc: clicks > 0 ? spend / clicks : null,
    cpa: conversions > 0 ? s(c, 'spend') / conversions : null,
    roas: value != null && vs > 0 ? value / vs : null, left: value != null ? value - vs : null };
}

// Accounts → one group per currency, ready to draw.
function build(accounts, p) {
  const ok = accounts.filter((a) => a.status === 'ok'), by = new Map();
  ok.forEach((a) => { const k = a.currency || ''; if (!by.has(k)) by.set(k, []); by.get(k).push(a); });
  const groups = Array.from(by.entries()).map(([currency, accs]) => {
    const total = metrics(accs.map((a) => a.cur));
    const prev = accs.every((a) => a.prev) ? metrics(accs.map((a) => a.prev)) : null;
    let daily = null;
    if (accs.every((a) => a.daily)) { daily = []; for (let d = p.since; d <= p.until; d = addDays(d, 1)) daily.push({ date: d, spend: accs.reduce((t, a) => t + (a.daily[d] || 0), 0) }); }
    const all = [].concat(...accs.map((a) => a.campaigns.map((c) => Object.assign({ platform: a.platform }, c)))).filter((c) => c.spend > 0 || c.impressions > 0).sort((a, b) => b.spend - a.spend);
    const top = all.slice(0, TOP_CAMPAIGNS);
    const restSpend = total.spend - top.reduce((t, c) => t + c.spend, 0);
    return { currency: currency || null, accounts: accs.map((a) => Object.assign({ platform: a.platform, name: a.name, from: a.from || null }, metrics([a.cur], total.value != null), { reportsValue: a.cur.value != null, reportsConversions: a.cur.conversions != null })).sort((a, b) => b.spend - a.spend),
      total, prev, daily, campaigns: top.map((c) => Object.assign({ name: c.name, platform: c.platform }, metrics([c], total.value != null))), rest: restSpend > Math.max(0.5, total.spend * 0.005) ? restSpend : 0 };
  }).sort((a, b) => b.total.spend - a.total.spend);
  return { period: p, groups, missing: accounts.filter((a) => a.status !== 'ok').map((a) => ({ platform: a.platform, name: a.name, status: a.status })) };
}

module.exports.period = period;
module.exports.build = build;
module.exports.metrics = metrics;
module.exports.PERIODS = PERIODS;
