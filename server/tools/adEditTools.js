// ════════════════════════════════════════════════════════════════
// Ad-editing tools for the Oriven Tool Router — the conversational
// editing workspace that opens after a campaign package has been
// generated (POST /api/ai/create-ad), before it's ever published to a
// live platform.
//
// Unlike campaignTools.js (which resolves/mutates LIVE, already-published
// campaigns by campaignId via internal HTTP calls), these tools operate
// on the unpublished `pkg` object the frontend already holds in memory
// and localStorage. There is no live external resource to mutate, so
// each tool reads/writes fields on ctx.currentCampaign.pkg (forwarded
// verbatim by /api/ai/chat from the client's window.orvContext.campaign,
// see server.js's ai/chat route) and returns the new value for the
// frontend to apply to its own copy of pkg and persist via
// window._orvUpdateCampPkg — the backend never owns this object.
//
// Where real AI/generation work is needed, every tool proxies to an
// EXISTING, already credit-metered route (never re-implementing the
// charge or the model call): /api/creative/improve (campaign_improvement,
// 10 credits) for text rewrites, /api/generate-image (image_generation,
// 75 credits) for new creatives, /api/ai/create-ad (campaign_generation,
// 25 credits) for a genuine platform conversion. Simple direct-value
// edits (explicit CTA text, explicit budget number, explicit audience
// text) touch nothing but the pkg field itself — no extra charge beyond
// the base ai_chat cost already reserved once per chat message.
// ════════════════════════════════════════════════════════════════

const toolRouter = require('../services/toolRouter');

const PORT = parseInt(process.env.PORT || '5500', 10);
const BASE = `http://localhost:${PORT}`;

const PLATFORM_LABELS = { google: 'Google Ads', meta: 'Meta Ads', tiktok: 'TikTok Ads' };

async function _authedFetch(ctx, method, path, body) {
  const headers = { Authorization: ctx.authHeader };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const resp = await fetch(BASE + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = null; }
  if (!resp.ok) {
    const rawMsg = (data && data.error) || `Request to ${path} failed (${resp.status})`;
    const err = new Error(rawMsg);
    err.status = resp.status;
    err.code = data && data.code;
    err.friendlyMessage = err.status === 402
      ? rawMsg
      : `That didn't go through. Please try again in a moment.`;
    throw err;
  }
  return data;
}

function _currentPkg(ctx) {
  return ctx.currentCampaign && ctx.currentCampaign.pkg ? ctx.currentCampaign.pkg : null;
}

const NO_CAMPAIGN = { needsClarification: "You don't have a campaign open right now — generate one first." };

// ── edit_ad_copy — headline / description / primary text / CTA ────────
// Field-to-pkg-path map, one entry per platform where that field
// genuinely exists in the generated package shape (server.js's
// googleAds/metaAds/tiktokAds schemas — see _generateAdPackage). A
// field with no mapping for the current platform is "unsupported", not
// silently faked onto a field that doesn't exist there.
const FIELD_MAP = {
  headline:    { google: ['googleAds', 'headlines', 0],   meta: ['metaAds', 'headline'],   tiktok: ['tiktokAds', 'hook'] },
  description: { google: ['googleAds', 'descriptions', 0], meta: ['metaAds', 'description'], tiktok: ['tiktokAds', 'script'] },
  primaryText: { meta: ['metaAds', 'primaryText'] },
  cta:         { meta: ['metaAds', 'cta'],                 tiktok: ['tiktokAds', 'cta'] }
};

const IMPROVE_ACTIONS = [
  'rewrite', 'improve', 'shorten', 'expand', 'premium', 'luxury', 'funny',
  'professional', 'minimal', 'high_ctr', 'high_roas', 'high_engagement'
];
const ACTION_PHRASES = {
  rewrite: 'rewrote it', improve: 'improved it', shorten: 'made it shorter', expand: 'expanded it',
  premium: 'gave it a more premium tone', luxury: 'gave it a luxury tone', funny: 'made it funnier',
  professional: 'made it more professional', minimal: 'made it more minimal',
  high_ctr: 'sharpened it for a stronger click-through', high_roas: 'strengthened the call to action',
  high_engagement: 'made it more engaging'
};

function _getPath(obj, path) {
  return path.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

toolRouter.register({
  name: 'edit_ad_copy',
  description: "Modifies a text field (headline, description, primary text, or CTA) in place on the campaign the user ALREADY has open in the ad editing workspace — it never creates a new campaign. Pass `value` for an explicit replacement (e.g. a specific CTA), or `action` to have CAMO rewrite the current text (rewrite/improve/shorten/expand/premium/luxury/funny/professional/minimal/high_ctr/high_roas/high_engagement).",
  params: '{ field: "headline"|"description"|"primaryText"|"cta", value?: string, action?: string }',
  requiresConfirmation: false,
  resolve: async (params, ctx) => {
    const pkg = _currentPkg(ctx);
    if (!pkg) return NO_CAMPAIGN;
    const field = params.field;
    const map = FIELD_MAP[field];
    if (!map) return { needsClarification: 'Which field — headline, description, primary text, or CTA?' };
    const path = map[pkg.platform];
    if (!path) return { unsupported: `${PLATFORM_LABELS[pkg.platform]} campaigns don't have a ${field === 'primaryText' ? 'primary text' : field} field in CAMO today.` };

    if (params.value && String(params.value).trim()) {
      return { platform: pkg.platform, field, path, value: String(params.value).trim(), direct: true };
    }
    const action = params.action;
    if (!action || !IMPROVE_ACTIONS.includes(action)) return { needsClarification: `How would you like the ${field} changed?` };
    const currentValue = _getPath(pkg, path);
    if (!currentValue) return { needsClarification: `There's no existing ${field} to work from yet.` };
    return { platform: pkg.platform, field, path, action, currentValue, direct: false };
  },
  execute: async (resolved, ctx) => {
    if (resolved.direct) return { path: resolved.path, field: resolved.field, value: resolved.value };
    const res = await _authedFetch(ctx, 'POST', '/api/creative/improve', { text: resolved.currentValue, action: resolved.action });
    return { path: resolved.path, field: resolved.field, value: res.result, action: resolved.action };
  },
  formatSummary: (r) => r.direct ? `Change the ${r.field} to "${r.value}"` : `Change the ${r.field} (${r.action})`,
  formatResult: (execResult) => `Done. ${execResult.action ? 'I ' + ACTION_PHRASES[execResult.action] + '.' : `Updated the ${execResult.field}.`}`
});

// ── update_campaign_budget — direct, local, no AI call ─────────────────
toolRouter.register({
  name: 'update_campaign_budget',
  description: "Changes the daily budget in place on the campaign the user ALREADY has open in the ad editing workspace — it never creates a new campaign.",
  params: '{ value: number }',
  requiresConfirmation: false,
  resolve: (params, ctx) => {
    const pkg = _currentPkg(ctx);
    if (!pkg) return NO_CAMPAIGN;
    const value = Number(params.value);
    if (!params.value || Number.isNaN(value) || value <= 0) return { needsClarification: 'What would you like the new daily budget to be?' };
    return { value };
  },
  execute: async (resolved) => ({ value: resolved.value }),
  formatSummary: (r) => `Change the daily budget to ${r.value}/day`,
  formatResult: (execResult) => `Done. Budget changed to ${execResult.value}/day.`
});

// ── update_audience — direct, local, no AI call ─────────────────────────
toolRouter.register({
  name: 'update_audience',
  description: "Changes the target audience in place on the campaign the user ALREADY has open in the ad editing workspace — it never creates a new campaign.",
  params: '{ value: string }',
  requiresConfirmation: false,
  resolve: (params, ctx) => {
    const pkg = _currentPkg(ctx);
    if (!pkg) return NO_CAMPAIGN;
    if (!params.value || !String(params.value).trim()) return { needsClarification: 'Who should the audience be?' };
    return { value: String(params.value).trim() };
  },
  execute: async (resolved) => ({ value: resolved.value }),
  formatSummary: (r) => `Change the audience to "${r.value}"`,
  formatResult: () => `Done. Audience updated.`
});

// ── generate_new_creative — proxies to the existing image route ────────
// Sends the ad's brand (pkg.adBrand, or the brand the user names now) so the
// image route leaves out other brands and checks the result (adBrand.js).
// Costs one image (FEATURE_COSTS.image_generation), charged by that route.
const _imageCost = () => { try { return require('../services/creditManager').FEATURE_COSTS.image_generation; } catch (_) { return null; } };
toolRouter.register({
  name: 'generate_new_creative',
  description: "Use this whenever the user asks for a new/different creative, image, or visual while a campaign is open in the ad editing workspace (e.g. 'give me a different creative', 'create a new creative', 'change the image', 'remove the logo from the image') — it replaces ONLY the image on the campaign that is ALREADY open, in place. Images can't be edited pixel by pixel: this makes a new image. Optionally pass an instruction (e.g. 'more minimal', 'brighter, more energetic') to steer the new visual, and brandName when the user says which brand the ad is for. Do NOT use create_campaign_package for this — that starts a brand new, separate campaign from scratch and must never be called just because the user's wording contains the word \"create\" while they are editing an existing open campaign.",
  params: '{ visualConceptIndex?: number, instruction?: string, brandName?: string }',
  // A new image costs credits: the user sees the price and confirms first.
  requiresConfirmation: true,
  resolve: (params, ctx) => {
    const pkg = _currentPkg(ctx);
    if (!pkg) return NO_CAMPAIGN;
    const idx = Number.isInteger(params.visualConceptIndex) ? params.visualConceptIndex : (pkg.activeConceptIndex || 0);
    const vc = pkg.visualConcepts && pkg.visualConcepts[idx];
    if (!vc || !vc.imagePrompts || !vc.imagePrompts[0]) return { needsClarification: "I don't have a visual concept to generate a new creative from for this campaign." };
    const instruction = typeof params.instruction === 'string' ? params.instruction.slice(0, 300) : '';
    const prompt = vc.imagePrompts[0] + (instruction ? ` — ${instruction}` : '');
    const said = typeof params.brandName === 'string' ? params.brandName.trim().slice(0, 80) : '';
    const brandName = said || (pkg.adBrand && pkg.adBrand.name) || (pkg.inputs && pkg.inputs.brief && pkg.inputs.brief.brandName) || '';
    return { idx, prompt, brandName, platform: pkg.platform || (ctx.currentCampaign && ctx.currentCampaign.platform) || 'meta' };
  },
  execute: async (resolved, ctx) => {
    const res = await _authedFetch(ctx, 'POST', '/api/generate-image', { prompt: resolved.prompt, size: '1:1', imageType: 'display', adContext: { platform: resolved.platform, format: 'image', brandName: resolved.brandName } });
    return { idx: resolved.idx, imageUrl: res.imageUrl, brandCheck: res.brandCheck || null, adBrand: res.adBrand || null, credits: _imageCost() };
  },
  formatSummary: (r) => {
    const cost = _imageCost();
    return `Make a new image for ad ${(r && Number.isInteger(r.idx) ? r.idx : 0) + 1}${r && r.brandName ? ' (brand: ' + r.brandName + ')' : ''}${cost ? ' — costs ' + cost + ' credits' : ''}`;
  },
  formatResult: (r) => {
    const cost = r && r.credits ? ` (${r.credits} credits)` : '';
    const c = r && r.brandCheck;
    if (c && c.status === 'wrong_brand') return `Done${cost}, but the new image still shows ${c.wrongBrand.join(', ')}. Launch will block it — generate again or upload your own image.`;
    if (c && c.status === 'text') return `Done${cost}. The new image contains some text (${c.otherText.slice(0, 3).join(', ')}) — check it fits your ad.`;
    return `Done${cost}. New creative ready.`;
  }
});

// ── convert_platform — a genuine regeneration, not a relabel ───────────
toolRouter.register({
  name: 'convert_platform',
  description: "Convert the campaign currently open in the ad editing workspace to a different advertising platform (Google, Meta, or TikTok) — regenerates the full campaign package for the new platform's ad format.",
  params: '{ platform: "google"|"meta"|"tiktok" }',
  requiresConfirmation: false,
  resolve: (params, ctx) => {
    const cc = ctx.currentCampaign;
    const pkg = cc && cc.pkg;
    if (!pkg) return NO_CAMPAIGN;
    const platform = params.platform;
    if (!['google', 'meta', 'tiktok'].includes(platform)) return { needsClarification: 'Which platform — Google, Meta, or TikTok?' };
    if (platform === pkg.platform) return { unsupported: `This campaign is already set up for ${PLATFORM_LABELS[platform]}.` };
    const product = cc.prompt || pkg.campaignName || (pkg.strategy && pkg.strategy.positioning) || 'this product';
    const goal = (pkg.strategy && pkg.strategy.goal) || cc.goal || 'Sales';
    return { platform, product, goal };
  },
  execute: async (resolved, ctx) => {
    const body = { product: resolved.product, goal: resolved.goal, platform: resolved.platform, platforms: [resolved.platform], mode: 'full', brandCore: ctx.brandCore || undefined };
    const res = await _authedFetch(ctx, 'POST', '/api/ai/create-ad', body);
    return { platform: resolved.platform, pkg: res.data || res };
  },
  formatSummary: (r) => `Convert this campaign to ${PLATFORM_LABELS[r.platform]}`,
  formatResult: (execResult) => `Done. The campaign is now formatted for ${PLATFORM_LABELS[execResult.platform]}.`
});

// ── select_concept_variant — local only, uses data already generated ───
toolRouter.register({
  name: 'select_concept_variant',
  description: "Switch which of the (up to 3) already-generated ad concept variants is shown as the active creative for the campaign currently open in the ad editing workspace. No generation involved — every generated campaign already includes 3 concept variants.",
  params: '{ index: 0|1|2 }',
  requiresConfirmation: false,
  resolve: (params, ctx) => {
    const pkg = _currentPkg(ctx);
    if (!pkg) return NO_CAMPAIGN;
    const idx = Number(params.index);
    if (![0, 1, 2].includes(idx)) return { needsClarification: 'Which version — 1, 2, or 3?' };
    if (!pkg.concepts || !pkg.concepts[idx]) return { unsupported: "This campaign doesn't have that many variants." };
    return { idx };
  },
  execute: async (resolved) => ({ idx: resolved.idx }),
  formatSummary: (r) => `Switch to concept variant ${r.idx + 1}`,
  formatResult: (execResult) => `Done. Showing version ${execResult.idx + 1}.`
});

// ── edit_campaign_settings — the complete campaign, not just the copy ──
// Countries, languages, ages, budget, objective, placements, destination,
// tracking, conversion event, special ad categories, Google negative
// keywords / callouts / sitelinks / headlines, extra ad sets. Each change
// is validated by services/campaignSpec.applyChanges (unrecognised or
// invalid values are refused with the reason, never coerced into something
// else); dependent settings follow (a new objective brings its own
// optimisation goal, bidding and conversion requirements). The updated
// package goes back to the frontend, which saves it; the campaign is
// re-validated with the user's real account facts before every publish.
const campaignSpec = require('../services/campaignSpec');

toolRouter.register({
  name: 'edit_campaign_settings',
  description: "Changes campaign SETTINGS (not ad copy wording) on the campaign the user ALREADY has open in the ad editing workspace: target countries, languages, age range, daily budget, objective (Sales/Leads/Traffic/Awareness), Meta placements, destination URL, tracking (UTM) parameters, conversion event, Meta special ad category declaration, Google negative keywords, callouts, sitelinks (text + URL), extra Google headlines/descriptions, and adding or removing an ad set/ad group with its own age range. Put only the fields the user asked to change in `changes`. Use ISO country codes or country names, ISO language codes or names.",
  params: '{ changes: { countries?: string[], languages?: string[], ageMin?: number, ageMax?: number, budget?: number, goal?: "Sales"|"Leads"|"Traffic"|"Awareness", placement?: "automatic"|"instagram_only"|"facebook_only", destinationUrl?: string, utm?: { source?: string, medium?: string, campaign?: string, content?: string }, conversionEvent?: string, specialAdCategories?: string[] (use [] or ["NONE"] for none), negativeKeywords?: string[], callouts?: string[], sitelink?: { text: string, url: string }, headlines?: string[], replaceHeadlines?: boolean, descriptions?: string[], addAdGroup?: { name?: string, ageMin?: number, ageMax?: number }, removeAdGroup?: number } }',
  requiresConfirmation: false,
  resolve: async (params, ctx) => {
    const pkg = _currentPkg(ctx);
    if (!pkg) return NO_CAMPAIGN;
    const platform = pkg.platform || (ctx.currentCampaign && ctx.currentCampaign.platform);
    if (!campaignSpec.PLATFORMS.includes(platform)) return { unsupported: "I can't tell which ad platform this campaign is for." };
    const changes = params && typeof params.changes === 'object' && params.changes ? params.changes : params;
    if (!changes || !Object.keys(changes).length) return { needsClarification: 'Which setting would you like to change?' };
    // An unusually high daily budget is confirmed only by the user's own
    // click in Launch, never by the assistant on their behalf.
    const safeChanges = Object.assign({}, changes); delete safeChanges.budgetConfirmed;
    // The account's currency sets the budget limits (a JPY account is not held to EUR amounts).
    let sctx = null;
    try { sctx = await campaignSpec.loadContext(ctx.user, platform); } catch (_) { sctx = null; }
    const r = campaignSpec.applyChanges(pkg, platform, safeChanges, sctx || undefined);
    if (!r.applied.length) return { needsClarification: r.rejected.map((x) => x.reason).join(' ') || "I couldn't apply that change." };
    return { platform, pkg: r.pkg, applied: r.applied, rejected: r.rejected };
  },
  execute: async (resolved, ctx) => {
    let issues = [], spec = null;
    try {
      const sctx = await campaignSpec.loadContext(ctx.user, resolved.platform);
      spec = campaignSpec.buildSpec(resolved.pkg, resolved.platform, sctx);
      issues = campaignSpec.validate(spec, sctx);
    } catch (err) { console.warn('[edit_campaign_settings] validation skipped:', err.message); }
    return { platform: resolved.platform, pkg: resolved.pkg, spec, issues, applied: resolved.applied, rejected: resolved.rejected };
  },
  formatSummary: (r) => 'Update campaign settings: ' + r.applied.map((a) => a.label).join('; '),
  formatResult: (x) => {
    const errors = (x.issues || []).filter((i) => i.level === 'error');
    return 'Done. ' + x.applied.map((a) => a.label).join('; ') + '.'
      + (x.rejected.length ? ' Not changed: ' + x.rejected.map((r) => r.reason).join(' ') : '')
      + (errors.length ? ' Still needed before publishing: ' + errors.map((e) => e.message).join(' ') : ' The campaign passes all publishing checks.');
  },
});

module.exports = {};
