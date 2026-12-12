'use strict';
// Ad brand separation (tester report Dec 2026, severity 4).
//
// One CAMO account has one business profile, but an ad can be made for
// another brand (a client, a second shop). Before this module the account's
// own brand (name, tagline, colours, logo, website) was written into every
// copy and image prompt, so a coffee ad for "Northbean" came back with the
// account's "Camo, AI for marketing" logo on the bag.
//
// The rules, in one place:
// - The ad's brand is what the user typed in Create ("Brand on this ad").
//   Left empty (older clients) it is the account's own brand, as before.
// - When the ad's brand differs from the account's brand, the account's
//   identity (name, tagline, colours, logo, website, products) is NOT used
//   for that ad, and its name is listed as a brand the image must not show.
// - CAMO is the tool, never the advertiser: its name is always excluded,
//   unless the ad really is for CAMO (the account's own brand is CAMO and
//   the ad is for that brand).
// - Image prompts are cleaned of excluded names and get a strict text rule.
// - After an image is generated, the text a vision model reads in it is
//   checked against these rules (assessImageText). A mismatch blocks Launch.

const TOOL_NAMES = ['CAMO', 'joincamo', 'joincamo.com', 'OrivenAI', 'Oriven'];

function clean(s, n) {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n || 80) : '';
}
// Compare names without case, punctuation, legal suffixes or a leading "the".
function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\b(b\.?v\.?|ltd\.?|limited|inc\.?|llc|gmbh|bv|nv|s\.?a\.?|co\.?)\b/g, ' ')
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, '');
}
function sameBrand(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // "Northbean" vs "Northbean Coffee": one fully contains the other and the
  // shorter is a real word (4+ characters), so it is the same brand.
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  return s.length >= 4 && l.startsWith(s);
}
function domainOf(url) {
  try { return new URL(/^https?:\/\//i.test(url) ? url : 'https://' + url).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; }
}

// requested: the brand typed in Create (may be empty).
// account: { companyName, brandName, website } from the business profile.
// Returns { name, isAccountBrand, excluded: [names], accountName }.
function resolve(requested, account) {
  const a = account || {};
  const accountNames = [clean(a.companyName), clean(a.brandName)].filter(Boolean);
  const accountName = accountNames[0] || '';
  const req = clean(requested);
  const name = req || accountName;
  const isAccountBrand = !req || accountNames.some((n) => sameBrand(n, req));
  const excluded = [];
  const add = (n) => { const c = clean(n); if (c && !sameBrand(c, name) && !excluded.some((e) => sameBrand(e, c))) excluded.push(c); };
  if (!isAccountBrand) {
    accountNames.forEach(add);
    const d = domainOf(a.website || '');
    if (d) add(d);
  }
  TOOL_NAMES.forEach(add);
  return { name, isAccountBrand, excluded, accountName };
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Removes every excluded name from a prompt (whole words, any case), so a
// prompt an earlier generation wrote with the wrong brand can't carry it on.
function scrubPrompt(prompt, excluded) {
  let out = String(prompt || '');
  for (const name of excluded || []) {
    const n = clean(name);
    if (n.length < 3) continue;
    out = out.replace(new RegExp('(^|[^\\p{L}\\p{N}])' + escapeRe(n) + '(?=$|[^\\p{L}\\p{N}])', 'giu'), '$1');
  }
  return out.replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').trim();
}

// The text rule every ad image prompt ends with.
function imageRules(brand) {
  const name = clean(brand && brand.name);
  const avoid = (brand && brand.excluded) || [];
  return '\n\nTEXT AND BRANDING RULES (strict): ' +
    (name
      ? `This advertisement is for "${name}". If the product or packaging shows a brand name, it may only read "${name}". `
      : 'Do not show any brand name. ') +
    'Do not add any other logo, wordmark, slogan, tagline, website address, watermark or readable text anywhere in the image (no signs, screens, mugs, books, bags or labels with words). Plain, unbranded surfaces are better than invented text.' +
    (avoid.length ? ` Never show these names or anything resembling them: ${avoid.map((n) => `"${n}"`).join(', ')}.` : '');
}

// The section added to the copy prompt when the ad is for another brand.
function copySection(brand) {
  if (!brand || brand.isAccountBrand || !brand.name) return '';
  return `\n\nAD BRAND (CRITICAL): This ad is for "${brand.name}", not for the account owner's own business${brand.accountName ? ` ("${brand.accountName}")` : ''}. Write every headline, text, campaignName and image prompt for "${brand.name}" only. Never mention${brand.accountName ? ` "${brand.accountName}",` : ''} its products, slogans, website or brand colours. Image prompts must not ask for any logo or text other than "${brand.name}".`;
}

// Vision prompt: list every piece of readable text and every logo.
const VISION_SYSTEM = 'You read images for an advertising quality check. Report only what is actually visible.';
const VISION_USER = 'List every piece of readable text in this image (signs, packaging, labels, screens, logos, watermarks), exactly as written. Reply ONLY with JSON: {"text":["..."]}. If there is no readable text, reply {"text":[]}.';

function parseVision(raw) {
  const s = String(raw || '');
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (!j || !Array.isArray(j.text)) return null;
    return j.text.filter((t) => typeof t === 'string').map((t) => clean(t, 120)).filter(Boolean).slice(0, 30);
  } catch (_) { return null; }
}

// found: text read from the image (null = the check could not run).
// Returns { status, found, wrongBrand, otherText, checkedAt }:
//   'ok'         no readable text, or only the ad's own brand
//   'text'       readable text that isn't a known wrong brand (a warning)
//   'wrong_brand' an excluded name is visible (blocks Launch)
//   'unchecked'  the check could not run (a warning: look at it yourself)
function assessImageText(found, brand) {
  const base = { checkedAt: new Date().toISOString() };
  if (!Array.isArray(found)) return Object.assign(base, { status: 'unchecked', found: [], wrongBrand: [], otherText: [] });
  const excluded = (brand && brand.excluded) || [];
  const name = brand && brand.name;
  const wrongBrand = [], otherText = [];
  for (const t of found) {
    const words = t.split(/[\s,.:;|/·•–—-]+/).filter(Boolean);
    const hit = excluded.find((e) => {
      const en = norm(e);
      if (!en) return false;
      if (sameBrand(e, t)) return true;
      // the excluded name appears as a word / word run inside the text
      for (let i = 0; i < words.length; i++) {
        let acc = '';
        for (let j = i; j < Math.min(words.length, i + 4); j++) { acc += norm(words[j]); if (acc === en) return true; }
      }
      return false;
    });
    if (hit) { if (!wrongBrand.includes(hit)) wrongBrand.push(hit); continue; }
    if (name && (sameBrand(name, t) || words.some((w) => sameBrand(name, w)))) continue;
    otherText.push(t);
  }
  const status = wrongBrand.length ? 'wrong_brand' : otherText.length ? 'text' : 'ok';
  return Object.assign(base, { status, found, wrongBrand, otherText: otherText.slice(0, 8) });
}

module.exports = { resolve, scrubPrompt, imageRules, copySection, assessImageText, parseVision, sameBrand, norm, VISION_SYSTEM, VISION_USER, TOOL_NAMES };
