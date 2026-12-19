// Where an order came from, in more detail than the seven Attribution buckets: ChatGPT
// apart from Direct, Google Shopping ads apart from free listings, Klaviyo apart from
// Shopify Email. Pure (no Node imports) because the Orders tab uses the list and colours
// on the device and lib/orders.js runs the rule on the server.
//
// Two facts about Shopify's data shape every rule here:
//   1. A visit's landingPage has its query string removed. UTMs survive, parsed into
//      utmParameters; click ids (gclid, gbraid, srsltid, fbclid, _kx) do not.
//   2. The order's own landing_site (REST) keeps the query string, cut at 255 characters,
//      but it is one URL per order and belongs to whichever visit set Shopify's landing
//      cookie: the first, the last or one in between. attachLanding() matches it to its
//      visit, and only that visit's click ids are known.
// So "paid or free" for a Shopping click is known only where the two line up, and a visit
// that cannot be told gets its own row rather than a guess.

export const GROUPS = [
  { key: 'paid', label: 'Paid ads', color: '#2a78d6' },
  { key: 'ai', label: 'AI assistants', color: '#eb6834' },
  { key: 'search', label: 'Organic search', color: '#eda100' },
  { key: 'social', label: 'Organic social', color: '#1baf7a' },
  { key: 'email', label: 'Email and SMS', color: '#e87ba4' },
  { key: 'referral', label: 'Referral', color: '#008300' },
  { key: 'direct', label: 'Direct', color: '#4a3aa7' },
  { key: 'none', label: 'No store visit', color: '#8b8f98' },
];

export const ORDER_SOURCES = [
  { key: 'meta_ads', label: 'Meta ads', group: 'paid' },
  { key: 'google_shopping_ads', label: 'Google Shopping ads', group: 'paid', hint: 'A click on a product listing that carried a Google Ads click id (Shopping or Performance Max).' },
  { key: 'google_ads', label: 'Google Ads (search and other)', group: 'paid' },
  { key: 'chatgpt_ads', label: 'ChatGPT ads', group: 'paid' },
  { key: 'shop_campaigns', label: 'Shop Campaigns', group: 'paid' },
  { key: 'microsoft_ads', label: 'Microsoft Ads', group: 'paid' },
  { key: 'tiktok_ads', label: 'TikTok ads', group: 'paid' },
  { key: 'other_paid', label: 'Other paid', group: 'paid' },
  { key: 'chatgpt', label: 'ChatGPT', group: 'ai' },
  { key: 'ai_other', label: 'Other AI assistants', group: 'ai' },
  { key: 'google_free', label: 'Google free listings', group: 'search', hint: 'A click on a product listing with no Google Ads click id on it.' },
  { key: 'google_shopping_unknown', label: 'Google Shopping, paid or free not recorded', group: 'search',
    hint: 'A product listing click whose full link Shopify did not keep, so the ad click id cannot be checked.' },
  { key: 'google_organic', label: 'Google organic search', group: 'search' },
  { key: 'search_other', label: 'Other search engines', group: 'search' },
  { key: 'instagram', label: 'Instagram (not ads)', group: 'social' },
  { key: 'facebook', label: 'Facebook (not ads)', group: 'social' },
  { key: 'social_other', label: 'Other social', group: 'social' },
  { key: 'klaviyo', label: 'Klaviyo', group: 'email' },
  { key: 'shopify_email', label: 'Shopify Email', group: 'email' },
  { key: 'sms', label: 'SMS', group: 'email' },
  { key: 'email_other', label: 'Other email', group: 'email' },
  { key: 'shop_app', label: 'Shop app and shop.com', group: 'referral' },
  { key: 'other_tagged', label: 'Other tagged links', group: 'referral', hint: 'A link with a utm_source that is none of the above: postcards, creators, partners.' },
  { key: 'referral', label: 'Other websites', group: 'referral' },
  { key: 'direct', label: 'Direct', group: 'direct' },
  { key: 'no_visit', label: 'No store visit recorded', group: 'none', hint: 'Draft orders, the Shop app, imports: Shopify linked no storefront visit.' },
];

const GROUP_BY_KEY = Object.fromEntries(GROUPS.map((g) => [g.key, g]));
export const SOURCE_BY_KEY = Object.fromEntries(ORDER_SOURCES.map((s) => [s.key, { ...s, color: GROUP_BY_KEY[s.group].color }]));
export const sourceOf = (key) => SOURCE_BY_KEY[key] || { key, label: key, group: 'direct', color: '#8b8f98' };

// The click ids worth keeping from a landing URL, and what each one proves.
export const CLICK_IDS = ['gclid', 'gbraid', 'wbraid', 'gad_source', 'gad_campaignid', 'srsltid', 'fbclid', 'msclkid', 'ttclid', '_kx'];
const GOOGLE_PAID = ['gclid', 'gbraid', 'wbraid', 'gad_source', 'gad_campaignid'];

/** Query parameters of a URL or path, lower-cased keys, first value wins. */
export function urlParams(url) {
  const q = {};
  if (!url) return q;
  const s = String(url);
  const i = s.indexOf('?');
  if (i === -1) return q;
  for (const kv of s.slice(i + 1).split('#')[0].split('&')) {
    if (!kv) continue;
    const j = kv.indexOf('=');
    const k = (j === -1 ? kv : kv.slice(0, j)).toLowerCase();
    let v = j === -1 ? '' : kv.slice(j + 1);
    try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch { /* cut mid-escape by the 255 limit; keep raw */ }
    if (!(k in q)) q[k] = v;
  }
  return q;
}

export function hostOf(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#:]+)/i.exec(String(url || ''));
  return m ? m[1].toLowerCase().replace(/^www\./, '') : '';
}

export function pathOf(url) {
  const s = String(url || '');
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+([^?#]*)/i.exec(s);
  const p = m ? m[1] : s.split(/[?#]/)[0];
  return (p || '/').replace(/\/+$/, '') || '/';
}

const isOwn = (host, own) => !!host && !!own &&
  (own.hosts.some((d) => host === d || host.endsWith('.' + d)) || host.split('.').some((l) => own.names.includes(l)));

// Checkout and wallet hops. Shopify logs them as visits "from shopify.com" or Amazon Pay,
// but nobody arrived from there: they are the same shopper coming back from paying.
const INTERNAL = /(^|\.)(shopify\.com|shop\.app|shopifycs\.com|paypal\.com|klarna\.com|afterpay\.com|affirm\.com|amazon\.com|sezzle\.com|stripe\.com)$/;
const hostIs = (host, re) => re.test(host);
const MAIL_HOSTS = /(^|\.)(mail\.google\.com|mail\.yahoo\.com|outlook\.live\.com|outlook\.office\.com|com\.google\.android\.gm|mail\.aol\.com|proton\.me)$/;
const AI_OTHER = /(perplexity|gemini\.google|copilot\.microsoft|claude\.ai|meta\.ai|you\.com|phind|deepseek|grok|x\.ai|mistral)/;
const SEARCH_OTHER = /(^|\.)(bing|duckduckgo|yahoo|ecosia|baidu|yandex|startpage|qwant|kagi)\.[a-z.]+$|(^|\.)search\.brave\.com$/;
const SOCIAL_OTHER = /(^|\.)(tiktok\.com|pinterest\.[a-z.]+|youtube\.com|youtu\.be|reddit\.com|t\.co|x\.com|twitter\.com|threads\.net|threads\.com|linkedin\.com|snapchat\.com|tumblr\.com|bsky\.app)$/;
const PAID_MEDIUM = /paid|cpc|ppc|^ads?$|display|sponsored/;

/**
 * One visit's source. `v` is a stored visit: { utm, referrer, source, sourceType, landing,
 * ids } where ids is the list of click-id names on its link, or null when Shopify did not
 * keep the link. Returns { key, detail }: detail is what to group by inside the source
 * (the campaign, the site, the engine).
 */
export function classifyVisit(v, own) {
  if (!v) return { key: 'no_visit', detail: '' };
  const utm = v.utm || {};
  const src = String(utm.source || '').toLowerCase();
  const med = String(utm.medium || '').toLowerCase();
  const camp = String(utm.campaign || '');
  const ids = v.ids || null;
  const has = (k) => !!ids && ids.includes(k);
  let host = hostOf(v.referrer);
  if (isOwn(host, own) || hostIs(host, INTERNAL)) host = '';
  const shopify = String(v.source || '').toLowerCase();
  const campaign = camp || '(no campaign)';
  const sm = [src, med].filter(Boolean).join(' / ');

  // Email and SMS first: an email link keeps its UTMs even when opened in the Gmail app.
  if (src === 'shopify_email') return { key: 'shopify_email', detail: campaign };
  if (/^(sms|mms)$/.test(med) || /^(attentive|postscript|sms)$/.test(src)) return { key: 'sms', detail: campaign };
  if (src === 'klaviyo') return { key: 'klaviyo', detail: campaign };
  if (/^(email|e-mail|newsletter)$/.test(med) || /^(omnisend|mailchimp|email)$/.test(src)) return { key: 'email_other', detail: sm + (camp ? ' · ' + camp : '') };

  if (/^chatgpt[_-]?ads?$/.test(src) || (/chatgpt|openai/.test(src) && PAID_MEDIUM.test(med))) return { key: 'chatgpt_ads', detail: campaign };

  // Google paid: a Google Ads click id on the link, or a cpc medium. The Shopify Google
  // app writes product_sync UTMs into the product feed, and both the free listing and the
  // Shopping ad use that same feed link, so the UTMs alone never tell the two apart.
  const shopping = med === 'product_sync' || /^sag_/.test(camp);
  const googlePaid = GOOGLE_PAID.some(has) || (src === 'google' && /cpc|paid|ppc/.test(med));
  const gadCampaign = v.gadCampaign ? 'Campaign ' + v.gadCampaign : '';
  if (googlePaid) {
    return shopping ? { key: 'google_shopping_ads', detail: gadCampaign || '(campaign id not kept)' }
      : { key: 'google_ads', detail: [gadCampaign || (camp ? 'Campaign ' + camp : ''), utm.term ? '"' + utm.term + '"' : ''].filter(Boolean).join(' · ') || '(no campaign)' };
  }
  if (shopping) return ids ? { key: 'google_free', detail: campaign } : { key: 'google_shopping_unknown', detail: campaign };

  if (has('msclkid') || (/^(bing|microsoft)$/.test(src) && PAID_MEDIUM.test(med))) return { key: 'microsoft_ads', detail: campaign };

  // Meta's unfilled {{site_source_name}} macro still means the click came from an ad.
  const metaSrc = /^(facebook|fb|ig|instagram|meta|an|msg|th|threads)$/.test(src) || src.includes('site_source_name');
  if (metaSrc) {
    if (!med || PAID_MEDIUM.test(med)) return { key: 'meta_ads', detail: (src.includes('site_source_name') ? 'meta' : src) + ' · ' + campaign };
    return { key: /^(ig|instagram)$/.test(src) ? 'instagram' : 'facebook', detail: campaign };
  }
  if (has('ttclid') || src === 'tiktok') {
    return (has('ttclid') || PAID_MEDIUM.test(med)) ? { key: 'tiktok_ads', detail: campaign } : { key: 'social_other', detail: 'TikTok' };
  }
  if (src === 'shop_campaigns') return { key: 'shop_campaigns', detail: campaign };
  if (src && PAID_MEDIUM.test(med)) return { key: 'other_paid', detail: sm + (camp ? ' · ' + camp : '') };

  if (/chatgpt|openai/.test(src) || /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com)$/.test(host) || shopify === 'chatgpt') {
    return { key: 'chatgpt', detail: med === 'feed' ? 'Shopping results (product feed)' : 'A link in an answer' };
  }
  if (AI_OTHER.test(src) || AI_OTHER.test(host)) return { key: 'ai_other', detail: host || src };

  // shop.com is Shop's marketplace; shop.app is also the Shop Pay hop, so it is not counted.
  if (/^shop[-_]?(website|app)?$/.test(src) || /(^|\.)shop\.com$/.test(hostOf(v.referrer))) return { key: 'shop_app', detail: sm || hostOf(v.referrer) };

  // A Klaviyo link with tracking UTMs switched off still carries Klaviyo's own _kx id.
  if (has('_kx')) return { key: 'klaviyo', detail: 'Untagged Klaviyo link' };
  if (hostIs(host, MAIL_HOSTS)) return { key: 'email_other', detail: 'Opened from ' + host };

  if (/(^|\.)(instagram\.com)$/.test(host)) return { key: 'instagram', detail: 'From instagram.com' };
  if (/(^|\.)(facebook\.com|fb\.com|fb\.me)$/.test(host)) return { key: 'facebook', detail: 'From facebook.com' };
  if (has('fbclid') && !src) return { key: 'facebook', detail: 'Untagged link shared on Facebook or Instagram' };
  if (hostIs(host, SOCIAL_OTHER)) return { key: 'social_other', detail: host };

  if (/(^|\.)google\.[a-z.]+$/.test(host) || host === 'com.google.android.googlequicksearchbox' || (src === 'google' && !med)) {
    return { key: 'google_organic', detail: has('srsltid') ? 'Search result (tagged by Merchant Center)' : 'Search result' };
  }
  if (hostIs(host, SEARCH_OTHER) || /^(bing|duckduckgo|yahoo)$/.test(src)) return { key: 'search_other', detail: host || src };
  if (has('srsltid')) return { key: 'google_organic', detail: 'Search result (tagged by Merchant Center)' };
  if (v.sourceType === 'SEO') return { key: 'search_other', detail: v.source || 'Search' };

  if (src) return { key: 'other_tagged', detail: sm + (camp ? ' · ' + camp : '') };
  if (host) return { key: 'referral', detail: host };
  return { key: 'direct', detail: '' };
}

/**
 * The profit sheets' source rule, ported from orderSource_ in sheets/pp-pnl, and fed the
 * same two fields the sheet reads (the order's landing_site and referring_site). Keep the
 * two in step: the sheet is what the Attribution tab sums. Since 2026-12 both count an
 * untagged Klaviyo link (_kx, no utm_source / utm_medium) as email, and gad_source /
 * gad_campaignid as Google Ads, for when the 255 character cut took the click id.
 */
export function sheetSource(landing, referrer, own) {
  const q = Object.fromEntries(Object.entries(urlParams(landing)).map(([k, v]) => [k, v.toLowerCase()]));
  const full = /^[a-z][a-z0-9+.-]*:\/\/([^/?#:]+)/i.exec(String(referrer || ''));
  let host = full ? full[1].toLowerCase() : '';
  if (isOwn(host, own)) host = '';
  const src = q.utm_source || '';
  const med = q.utm_medium || '';
  if (/^(email|e-mail|sms|newsletter|mms)$/.test(med) || /^(klaviyo|attentive|postscript|omnisend|mailchimp|shopify_email|email|sms)$/.test(src)) return 'email';
  if ('gclid' in q || 'gbraid' in q || 'wbraid' in q || 'gad_source' in q || 'gad_campaignid' in q ||
      (src === 'google' && /cpc|paid|ppc/.test(med))) return 'google';
  // Klaviyo puts _kx on every link it sends, even with UTM tracking off for that message.
  if ('_kx' in q && !src && !med) return 'email';
  const metaSrc = /^(facebook|fb|ig|instagram|meta|face)$/.test(src) || src.includes('site_source_name');
  if (metaSrc) return (!med || /paid|cpc|ppc|^ads?$/.test(med)) ? 'meta' : 'social';
  if ('fbclid' in q || /(^|\.)(facebook|instagram|fb)\.com$/.test(host)) return 'social';
  if (/(^|\.)(google|bing|duckduckgo|yahoo|ecosia|baidu|yandex)\.[a-z.]+$/.test(host) || /(^|\.)search\.brave\.com$/.test(host) ||
      /^(google|bing|duckduckgo|yahoo)$/.test(src)) return 'search';
  if (src || host) return 'referral';
  return 'direct';
}

const low = (s) => String(s || '').toLowerCase();

/**
 * Give the order's full landing URL to the visit it belongs to, so that visit's click ids
 * are known. A visit matches when its UTMs agree with the URL's (as far as the 255
 * character cut left them readable) and, for a link with no UTMs, when the page is the
 * same. Later visits win a tie: the last one is the one most rules read.
 */
export function attachLanding(visits, landingSite) {
  if (!landingSite || !visits.length) return visits;
  const q = urlParams(landingSite);
  const path = pathOf(landingSite);
  const tagged = !!(q.utm_source || q.utm_medium || q.utm_campaign);
  const fits = (v) => {
    const u = v.utm || {};
    if (tagged) {
      return ['source', 'medium', 'campaign'].every((k) => !q['utm_' + k] || low(q['utm_' + k]) === low(u[k])) &&
        !!(u.source || u.medium || u.campaign);
    }
    // A discount link redirects, so its visit is logged on the page it redirected to.
    return !(u.source || u.medium || u.campaign) && (pathOf(v.landing) === path || /^\/discount\//.test(path));
  };
  const ids = CLICK_IDS.filter((k) => k in q);
  // Shopify cuts the link at 255 characters. A campaign id that is the last thing on a cut
  // link may be missing digits, so it is dropped rather than shown wrong.
  const keys = Object.keys(q);
  const cutId = String(landingSite).length >= 255 && keys[keys.length - 1] === 'gad_campaignid';
  const gad = q.gad_campaignid && !cutId ? { gadCampaign: q.gad_campaignid } : {};
  // The same link clicked twice is two visits with the same answer, so every match gets it.
  return visits.map((v) => (fits(v) ? { ...v, ids, ...gad } : v));
}

const isDirect = (key) => key === 'direct' || key === 'no_visit';

/**
 * The three ways to credit an order, each a classified visit (or null with no visits):
 *   last  - the most recent visit that came from somewhere; Direct only when they all were
 *   first - the first visit Shopify has for the customer
 *   final - the visit the order was placed in, whatever it was
 */
export function creditVisits(visits, own) {
  const tagged = visits.map((v) => ({ v, c: classifyVisit(v, own) }));
  if (!tagged.length) return { last: null, first: null, final: null, all: [] };
  const final = tagged[tagged.length - 1];
  let last = final;
  for (let i = tagged.length - 1; i >= 0; i--) {
    if (!isDirect(tagged[i].c.key)) { last = tagged[i]; break; }
  }
  return { last, first: tagged[0], final, all: tagged };
}
