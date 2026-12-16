// Orders with where they came from, for the Orders tab, read from the stored copy
// (lib/orderStore.js) and credited to a source when read (lib/orderSources.js): the visit
// behind each order by last click, first click and final visit, plus the bucket the
// profit sheets' rule puts it in, so an order can be checked against the Attribution tab.
// Read-only, and no customer fields.
import { BRANDS, configuredShopifyBrands } from './brands.js';
import { shopHandle, shopPrimaryUrl } from './shopify.js';
import { storedOrders, storedOrder } from './orderStore.js';
import { attachLanding, creditVisits, sheetSource, urlParams, hostOf, pathOf, CLICK_IDS } from './orderSources.js';

/** The store's own hosts and brand labels, as the sheet works them out from shop.json. */
async function ownSite(brand) {
  const domain = (process.env[brand.toUpperCase() + '_SHOPIFY_DOMAIN'] || '').toLowerCase();
  const site = { hosts: [domain].filter(Boolean), names: [] };
  const primary = hostOf(await shopPrimaryUrl(brand).catch(() => ''));
  if (primary) {
    site.hosts.push(primary);
    const label = primary.split('.').find((l) => !/^(www|shop|store|m)$/.test(l));
    if (label) site.names.push(label);
  }
  return site;
}

/**
 * The order's visits with the landing URL's click ids on the visit they belong to. An
 * order Shopify linked no visit to can still have a landing_site (a checkout link from an
 * ad, say), which then stands in as its one visit.
 */
function visitsOf(row) {
  const d = row.data || {};
  const visits = ((d.journey && d.journey.visits) || []).slice().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  if (visits.length) return attachLanding(visits, d.landingSite);
  const q = urlParams(d.landingSite);
  const tagged = q.utm_source || q.utm_medium || CLICK_IDS.some((k) => k in q);
  if (!tagged && !hostOf(d.referringSite)) return [];
  return [{
    id: 'landing', at: null, source: '', sourceType: '', description: 'From the order record; Shopify linked no visit',
    landing: String(d.landingSite || '').split('?')[0], referrer: d.referringSite || '',
    utm: { source: q.utm_source || '', medium: q.utm_medium || '', campaign: q.utm_campaign || '', content: q.utm_content || '', term: q.utm_term || '' },
    ids: CLICK_IDS.filter((k) => k in q), ...(q.gad_campaignid ? { gadCampaign: q.gad_campaignid } : {}),
  }];
}

/**
 * The Klaviyo First Touch kept on the order (lib/orderStore.js), as a visit: how this
 * customer's browser first reached the store, however long ago. It is the customer's own
 * history only when it happened before the order, and it adds something only when it is
 * older than the earliest visit Shopify has, so it is put in front of the journey in that
 * case and left out otherwise. Its click ids are known (the script reads the whole link).
 */
function journeyOf(row, visits) {
  const t = (row.data || {}).firstTouch;
  if (!t || !t.at || isNaN(new Date(t.at))) return visits;
  const at = new Date(t.at);
  if (at >= new Date(row.created_at)) return visits;
  if (visits.length && visits[0].at && at >= new Date(visits[0].at) - 60000) return visits;
  return [{
    id: 'klaviyo', at: at.toISOString(), source: '', sourceType: '', klaviyo: true,
    description: 'From the Klaviyo profile: the first visit this customer\'s browser made',
    landing: t.landing || '', referrer: t.referrer ? 'https://' + t.referrer + '/' : '',
    utm: { source: t.source || '', medium: t.medium || '', campaign: t.campaign || '', content: t.content || '', term: t.term || '' },
    ids: String(t.ids || '').split(',').filter(Boolean), ...(t.gad_campaign ? { gadCampaign: t.gad_campaign } : {}),
  }, ...visits];
}

const minutesBetween = (a, b) => (a && b ? Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000)) : null);

/** What the list needs of a credited visit: its source, what to group by, and its link. */
function credit(t) {
  if (!t) return { k: 'no_visit', d: '', sm: '', c: '', land: '' };
  const u = t.v.utm || {};
  return {
    k: t.c.key, d: t.c.detail,
    sm: [u.source, u.medium].filter(Boolean).join(' / '), c: u.campaign || '',
    land: t.v.landing ? pathOf(t.v.landing) : '',
  };
}

function salesChannel(d) {
  // Rows stored before the store stopped repeating a channel as its own sub-channel.
  const channel = [...new Set(String(d.channel || '').split(' · ').filter(Boolean))].join(' · ');
  d = { ...d, channel };
  if (d.channel && !/^online store$/i.test(d.channel)) return d.channel;
  return ['web', ''].includes(d.sourceName || '') ? (d.channel || 'Online Store') : d.sourceName;
}

function listRow(row, own) {
  const d = row.data || {};
  const j = d.journey || {};
  const visits = journeyOf(row, visitsOf(row));
  const cr = creditVisits(visits, own);
  const firstAt = visits.length ? visits[0].at : null;
  const finalAt = visits.length ? visits[visits.length - 1].at : null;
  return {
    id: row.id, name: row.name, at: row.created_at, day: row.day,
    total: row.total, rev: row.cancelled ? 0 : Math.round((row.total - row.refunded) * 100) / 100,
    refunded: row.refunded, x: row.cancelled, fin: d.financial || '', ch: salesChannel(d),
    n: j.count ?? visits.length, idx: j.orderIndex ?? null, ready: j.ready !== false,
    mins: minutesBetween(firstAt, row.created_at), finalMins: minutesBetween(finalAt, row.created_at),
    // The first visit came from the Klaviyo profile, not from Shopify's 30 days.
    ...(visits.length && visits[0].klaviyo ? { kt: 1 } : {}),
    // first and final are left out when they are the same visit as last (most orders have
    // one visit), which keeps a long period's payload down; the tab fills them back in.
    last: credit(cr.last),
    ...(cr.first !== cr.last ? { first: credit(cr.first) } : {}),
    ...(cr.final !== cr.last ? { final: credit(cr.final) } : {}),
    sheet: sheetSource(d.landingSite, d.referringSite, own),
  };
}

/** Every configured brand's stored orders in [from, to], newest first. Errors are in-band. */
export async function ordersFor(from, to) {
  return Promise.all(configuredShopifyBrands().map(async (b) => {
    const name = BRANDS[b].name;
    try {
      const [rows, own] = await Promise.all([storedOrders(b, from, to), ownSite(b)]);
      return { key: b, name, handle: shopHandle(b), orders: rows.map((r) => listRow(r, own)) };
    } catch (err) {
      return { key: b, name, error: String(err.message || err) };
    }
  }));
}

/** One order in full: every visit with its source, and which of them each rule credits. */
export async function orderDetail(brand, id) {
  if (!configuredShopifyBrands().includes(brand)) return null;
  const row = await storedOrder(brand, id);
  if (!row) return null;
  const own = await ownSite(brand);
  const d = row.data || {};
  const j = d.journey || {};
  const visits = journeyOf(row, visitsOf(row));
  const cr = creditVisits(visits, own);
  const q = urlParams(d.landingSite);
  return {
    id: row.id, name: row.name, at: row.created_at, cancelled: row.cancelled,
    total: row.total, refunded: row.refunded, currency: row.currency,
    financial: d.financial || '', channel: salesChannel(d), sourceName: d.sourceName || '',
    items: d.items ?? null, discountCodes: d.discountCodes || [],
    ready: j.ready !== false, visitCount: j.count ?? visits.length, orderIndex: j.orderIndex ?? null,
    daysToConversion: j.days ?? null,
    sheet: sheetSource(d.landingSite, d.referringSite, own),
    // The order's own landing link: its page and what was on it, without the id values.
    landingSite: d.landingSite ? {
      path: pathOf(d.landingSite), cut: String(d.landingSite).length >= 255,
      // Shopify cuts the link at 255 characters, so the last name on a cut link is a stub.
      params: Object.keys(q).filter((k) => !/^utm_/.test(k)).slice(0, String(d.landingSite).length >= 255 ? -1 : undefined),
    } : null,
    visits: cr.all.map((t, i) => ({
      at: t.v.at, key: t.c.key, detail: t.c.detail,
      shopify: [t.v.source, t.v.sourceType ? t.v.sourceType.toLowerCase().replace(/_/g, ' ') : ''].filter(Boolean).join(' · '),
      description: t.v.description || '', utm: t.v.utm, landing: t.v.landing || '', referrer: t.v.referrer || '',
      ids: t.v.ids || null, gadCampaign: t.v.gadCampaign || '', klaviyo: !!t.v.klaviyo,
      isFirst: i === 0, isFinal: i === cr.all.length - 1, isLast: t === cr.last,
    })),
    adminUrl: `https://admin.shopify.com/store/${shopHandle(brand)}/orders/${row.id}`,
  };
}

export function orderBrands() {
  return configuredShopifyBrands().map((b) => BRANDS[b].name);
}
