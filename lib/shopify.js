// Shopify is the source of truth. Every order flows through it regardless of who
// fulfills the item, so we read status here first and only drill into a print vendor
// when an item is still unshipped.
//
// Auth note: apps created in the Shopify Dev Dashboard (the only option since Jan 1,
// 2026) do not have a permanent shpat_ token. Instead we exchange the app's client id
// and secret for a short-lived access token via the client credentials grant, and
// cache it until just before it expires. You only store CLIENT_ID and CLIENT_SECRET.

import { getInsightsCache, putInsightsCache } from './db.js';

const API_VERSION = '2026-07';

// In-memory token cache, keyed by brand: { token, expiresAt }.
const tokenCache = {};

// The env var should be a bare host (brand.myshopify.com), but a pasted URL with https://,
// a trailing slash or a stray space made every call fail with an unhelpful "fetch failed".
function bareHost(v) {
  return String(v || '').trim().replace(/^[a-z]+:\/\//i, '').replace(/[/?#].*$/, '').toLowerCase() || undefined;
}

function creds(brand) {
  const up = brand.toUpperCase();
  return {
    domain: bareHost(process.env[up + '_SHOPIFY_DOMAIN']),
    clientId: process.env[up + '_SHOPIFY_CLIENT_ID'],
    clientSecret: process.env[up + '_SHOPIFY_CLIENT_SECRET'],
  };
}

async function getAccessToken(brand) {
  const cached = tokenCache[brand];
  if (cached && cached.expiresAt > Date.now() + 60000) return cached.token;

  const { domain, clientId, clientSecret } = creds(brand);
  if (!domain || !clientId || !clientSecret) {
    throw new Error('Missing Shopify client credentials for brand ' + brand);
  }

  const res = await fetch('https://' + domain + '/admin/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    }),
  }).catch((err) => {
    // A network-level failure means the host itself is wrong; say which one.
    throw new Error('Could not reach Shopify at "' + domain + '" for ' + brand + '. Check ' +
      brand.toUpperCase() + '_SHOPIFY_DOMAIN is the store\'s myshopify.com address (' + (err.cause && err.cause.code || err.message) + ').');
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error('Shopify token exchange failed for ' + brand + ': ' + res.status + ' ' + text);
  }
  const data = await res.json();
  tokenCache[brand] = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 86400) * 1000,
  };
  return tokenCache[brand].token;
}

async function shopify(brand, path, params = {}) {
  const { domain } = creds(brand);
  if (!domain) throw new Error('Missing Shopify domain for brand ' + brand);
  const token = await getAccessToken(brand);

  const url = new URL('https://' + domain + '/admin/api/' + API_VERSION + '/' + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const res = await fetch(url, {
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error('Shopify ' + res.status + ' for ' + path);
  return res.json();
}

// Find an order by its name (e.g. "#EE-10428") or, failing that, by customer email.
export async function findOrder(brand, { orderNumber, email }) {
  if (orderNumber) {
    const name = orderNumber.startsWith('#') ? orderNumber : '#' + orderNumber;
    const { orders } = await shopify(brand, 'orders.json', { name, status: 'any' });
    if (orders && orders.length) return orders[0];
  }
  if (email) {
    const { orders } = await shopify(brand, 'orders.json', { email, status: 'any', limit: 1 });
    if (orders && orders.length) return orders[0];
  }
  return null;
}

// List recent orders for a store (for the proactive risk scan). Includes fulfillments.
//
// 250 is Shopify's ceiling per request, and Elder Emo alone passes that inside 30 days,
// so this follows the cursor in the Link header until it runs out. Orders past the
// first page used to be silently invisible to the scan. MAX_ORDER_PAGES is only a
// runaway guard (5000 orders), not an expected ceiling.
const MAX_ORDER_PAGES = 20;

export async function listRecentOrders(brand, sinceDays = 30) {
  const { domain } = creds(brand);
  if (!domain) throw new Error('Missing Shopify domain for brand ' + brand);
  const token = await getAccessToken(brand);

  const since = new Date(Date.now() - sinceDays * 86400000).toISOString();
  let url = new URL('https://' + domain + '/admin/api/' + API_VERSION + '/orders.json');
  url.searchParams.set('status', 'any');
  url.searchParams.set('created_at_min', since);
  url.searchParams.set('limit', '250');

  const all = [];
  for (let page = 0; url && page < MAX_ORDER_PAGES; page++) {
    const res = await fetch(url, {
      headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    });
    if (!res.ok) throw new Error('Shopify ' + res.status + ' for orders.json');
    const { orders } = await res.json();
    all.push(...(orders || []));
    // The next link carries only page_info and limit; Shopify rejects the original
    // filters alongside a cursor, so it is followed exactly as given.
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '');
    url = next ? next[1] : null;
  }
  return all;
}

// Orders changed since a moment (or every order Shopify will return, with no moment), with
// only the named fields. For the gift ledger (lib/giftCards.js), which looks at every
// order's line items for gift lines: REST hands back 250 orders with their line item
// properties in one call, where GraphQL would spend its query budget on a tenth of that.
export async function listOrdersChangedSince(brand, sinceIso, fields) {
  const { domain } = creds(brand);
  if (!domain) throw new Error('Missing Shopify domain for brand ' + brand);
  const token = await getAccessToken(brand);

  let url = new URL('https://' + domain + '/admin/api/' + API_VERSION + '/orders.json');
  url.searchParams.set('status', 'any');
  url.searchParams.set('limit', '250');
  if (sinceIso) url.searchParams.set('updated_at_min', sinceIso);
  if (fields) url.searchParams.set('fields', fields);

  const all = [];
  for (let page = 0; url && page < MAX_ORDER_PAGES; page++) {
    const res = await fetch(url, {
      headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    });
    if (res.status === 429) {   // REST's leaky bucket: wait as told, then ask for the same page
      await new Promise((r) => setTimeout(r, (Number(res.headers.get('retry-after')) || 2) * 1000));
      page--;
      continue;
    }
    if (!res.ok) throw new Error('Shopify ' + res.status + ' for orders.json');
    const { orders } = await res.json();
    all.push(...(orders || []));
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '');
    url = next ? next[1] : null;
  }
  return all;
}

/** Every payment transaction on one order, gift card payments included. */
export async function orderTransactions(brand, orderId) {
  const { transactions } = await shopify(brand, 'orders/' + orderId + '/transactions.json');
  return transactions || [];
}

// Fetch specific orders by id, in full, so the at-risk tab can re-judge exactly the
// orders it is about to show. One call for up to 250 ids.
export async function getOrdersByIds(brand, ids) {
  if (!ids.length) return [];
  const { orders } = await shopify(brand, 'orders.json', {
    ids: ids.join(','),
    status: 'any',
    limit: 250,
  });
  return orders || [];
}

// Map a Shopify line item + its fulfillments to our normalized ledger row.
// fulfillment_service is the clean signal: "manual" means you ship it, anything else
// ("printify", "gelato", a shipping app) tells us which vendor owns it.
// `manual` says who ships a "manual" item for this store (manualFulfiller in brands.js).
export function buildLedger(order, { manual = 'you' } = {}) {
  const fulfillments = order.fulfillments || [];

  const byLineItem = {};
  for (const f of fulfillments) {
    for (const li of f.line_items || []) {
      byLineItem[li.id] = {
        shipmentStatus: f.shipment_status || f.status,
        tracking: (f.tracking_numbers && f.tracking_numbers[0]) || null,
        trackingUrl: (f.tracking_urls && f.tracking_urls[0]) || null,
        company: f.tracking_company || null,
      };
    }
  }

  return (order.line_items || []).map((li) => {
    const svc = (li.fulfillment_service || 'manual').toLowerCase();
    const fulfiller = svc === 'manual' ? manual : svc;
    const fInfo = byLineItem[li.id];

    let status;
    if (li.fulfillment_status === 'fulfilled' || (fInfo && fInfo.tracking)) status = 'shipped';
    else if (fulfiller === 'you') status = 'action';
    else status = 'production';

    return {
      lineItemId: li.id,
      name: li.title + (li.variant_title ? ' (' + li.variant_title + ')' : ''),
      sku: li.sku || null,
      quantity: li.quantity,
      fulfiller,
      status,
      tracking: fInfo ? fInfo.tracking : null,
      trackingUrl: fInfo ? fInfo.trackingUrl : null,
    };
  });
}

// =====================================================================================
// Products, for the lifestyle mockup builder.
//
// These go through the GraphQL Admin API rather than REST like the order functions
// above. Shopify made the REST product endpoints legacy and points new apps at GraphQL
// for anything product shaped, so the order code stays on REST where it still works and
// anything new starts where Shopify is heading.
//
// Scopes: read_products to list, write_products to attach an image. The access token
// carries its scopes with it, so after changing them in the Dev Dashboard you have to
// redeploy (or wait out the token cache) before the new scopes reach this code.
// =====================================================================================

export async function shopifyGraphql(brand, query, variables = {}, { scopeHint } = {}, attempt = 0) {
  const { domain } = creds(brand);
  if (!domain) throw new Error('Missing Shopify domain for brand ' + brand);
  const token = await getAccessToken(brand);

  const res = await fetch('https://' + domain + '/admin/api/' + API_VERSION + '/graphql.json', {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error('Shopify GraphQL ' + res.status + ' for ' + brand + ': ' + (await res.text()));

  const json = await res.json();
  // A full product list is 20 pages of a costly query, so two lists close together run out
  // of Shopify's query budget. Wait for it to refill (it says how fast) and try again.
  if (json.errors && json.errors.some((e) => e.extensions && e.extensions.code === 'THROTTLED' || /throttled/i.test(e.message)) && attempt < 5) {
    const t = json.extensions && json.extensions.cost && json.extensions.cost.throttleStatus;
    const need = (json.extensions && json.extensions.cost && json.extensions.cost.requestedQueryCost) || 500;
    const wait = t && t.restoreRate ? Math.ceil(Math.max(0, need - t.currentlyAvailable) / t.restoreRate * 1000) + 250 : 2000 * (attempt + 1);
    await new Promise((r) => setTimeout(r, Math.min(wait, 15000)));
    return shopifyGraphql(brand, query, variables, { scopeHint }, attempt + 1);
  }
  if (json.errors && json.errors.length) {
    const msg = json.errors.map((e) => e.message).join('; ');
    // The scope error is the one you will actually hit, so name the fix rather than
    // making someone decode "Access denied for products field".
    if (/access denied|not approved|scope/i.test(msg)) {
      if (scopeHint) throw new Error(scopeHint + ' Shopify said: ' + msg);
      throw new Error(
        'Shopify denied the product request for ' + brand + '. The app needs read_products, ' +
        'plus write_products to attach an image. Add the scope in the Shopify Dev Dashboard, ' +
        'then redeploy so a fresh token is issued. Shopify said: ' + msg
      );
    }
    throw new Error('Shopify GraphQL error for ' + brand + ': ' + msg);
  }
  return json.data;
}

const PRODUCT_PAGE = `
  query MockupProducts($cursor: String) {
    products(first: 50, after: $cursor, query: "status:active", sortKey: UPDATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        handle
        createdAt
        description(truncateAt: 400)
        productType
        tags
        collections(first: 10) { nodes { title } }
        featuredImage { url }
        media(first: 5) { nodes { ... on MediaImage { alt image { url } } } }
        variants(first: 3) { nodes { sku } }
      }
    }
  }`;

// Our own uploads carry "lifestyle" in their alt text (see app/Mockups.jsx).
const LIFESTYLE_ALT = /\blifestyle\b/i;

// The image to generate from. Usually the featured image, but once a lifestyle shot has
// been made the main image, the featured image *is* that shot, and feeding it back in
// would make a scene out of a scene. So prefer the first image that is not one of ours.
// The page is 50 products with 5 media and 10 collections each (not 250) to stay inside
// Shopify's 1000-point per-query cost limit; maxPages is raised to match, so the cap is
// still 1000 products.
function sourceImage(p) {
  const imgs = ((p.media && p.media.nodes) || []).filter((m) => m && m.image && m.image.url);
  const original = imgs.find((m) => !LIFESTYLE_ALT.test(m.alt || ''));
  if (original) return original.image.url;
  return p.featuredImage ? p.featuredImage.url : null;
}

// Active products, most recently updated first. Anything without an image is dropped:
// there is nothing for the mockup generator to work from.
export async function listActiveProducts(brand, maxPages = 20) {
  const out = [];
  let cursor = null;

  for (let page = 0; page < maxPages; page++) {
    const { products } = await shopifyGraphql(brand, PRODUCT_PAGE, { cursor });
    for (const p of products.nodes) {
      const image = sourceImage(p);
      if (!image) continue;
      out.push({
        id: p.id,                          // gid://shopify/Product/123
        legacyId: p.id.split('/').pop(),   // for building admin links
        title: p.title,
        handle: p.handle,
        createdAt: p.createdAt,
        description: p.description || '',  // plain text, for the facts an ad may claim
        productType: p.productType || '',
        tags: p.tags || [],               // for filtering in the Mockups tab
        collections: ((p.collections && p.collections.nodes) || []).map((c) => c.title),
        // SKUs match Printify's, which is how lib/printifyMockups.js finds the product there.
        skus: ((p.variants && p.variants.nodes) || []).map((v) => v.sku).filter(Boolean),
        image,
      });
    }
    if (!products.pageInfo.hasNextPage) break;
    cursor = products.pageInfo.endCursor;
  }
  return out;
}

// The storefront's public address (e.g. https://elderemo.com), for product links in ads.
// The env domain is the myshopify handle, which is not where customers should land.
const primaryUrls = new Map();
export async function shopPrimaryUrl(brand) {
  if (primaryUrls.has(brand)) return primaryUrls.get(brand);
  const data = await shopifyGraphql(brand, '{ shop { primaryDomain { url } } }');
  const url = String(data.shop.primaryDomain.url || '').replace(/\/+$/, '');
  primaryUrls.set(brand, url);
  return url;
}

const STAGE_UPLOAD = `
  mutation StageMockup($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

const CREATE_MEDIA = `
  mutation AttachMockup($productId: ID!, $media: [CreateMediaInput!]!) {
    productCreateMedia(productId: $productId, media: $media) {
      media { ... on MediaImage { id image { url } } }
      mediaUserErrors { field message }
    }
  }`;

const REORDER_MEDIA = `
  mutation MakeMain($id: ID!, $moves: [MoveInput!]!) {
    productReorderMedia(id: $id, moves: $moves) {
      job { id }
      mediaUserErrors { field message }
    }
  }`;

// Move one of a product's media to position 0, which is what makes it the featured
// (main) image. Shopify runs the reorder as a background job, so the storefront can
// take a few seconds to catch up.
export async function setProductMainImage(brand, productId, mediaId) {
  if (!mediaId) throw new Error('Shopify did not return a media id, so the image cannot be moved to the front.');
  const res = await shopifyGraphql(brand, REORDER_MEDIA, {
    id: productId, moves: [{ id: mediaId, newPosition: '0' }],
  });
  const errs = res.productReorderMedia.mediaUserErrors || [];
  if (errs.length) throw new Error('Shopify would not make it the main image: ' + errs.map((e) => e.message).join('; '));
}

// Attach a generated mockup to a product. GraphQL only accepts a URL, never raw bytes,
// so the image goes to Shopify's staging bucket first and the media record points at it.
// It lands at the end of the product's images; pass { main: true } to move it to the
// front as well.
export async function addProductImage(brand, productId, b64, altText, { main = false } = {}) {
  const bytes = Buffer.from(b64, 'base64');
  // A shot with a look or a crop applied in the Mockups tab comes back as JPEG (a noisy
  // PNG would pass Vercel's body limit), so the type is read off the bytes.
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const mimeType = jpeg ? 'image/jpeg' : 'image/png';
  const fileName = 'lifestyle-' + Date.now() + (jpeg ? '.jpg' : '.png');

  const staged = await shopifyGraphql(brand, STAGE_UPLOAD, {
    input: [{
      filename: fileName, mimeType, httpMethod: 'POST',
      resource: 'IMAGE', fileSize: String(bytes.length),
    }],
  });
  const stageErrs = staged.stagedUploadsCreate.userErrors || [];
  if (stageErrs.length) throw new Error('Shopify refused the upload: ' + stageErrs.map((e) => e.message).join('; '));

  const target = staged.stagedUploadsCreate.stagedTargets[0];
  if (!target) throw new Error('Shopify returned no upload target.');

  // The signed parameters have to be appended before the file or the bucket rejects it.
  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  form.append('file', new Blob([bytes], { type: mimeType }), fileName);

  const up = await fetch(target.url, { method: 'POST', body: form });
  if (!up.ok) throw new Error('Upload to Shopify staging failed (' + up.status + ').');

  const created = await shopifyGraphql(brand, CREATE_MEDIA, {
    productId,
    media: [{ originalSource: target.resourceUrl, alt: altText || 'Lifestyle mockup', mediaContentType: 'IMAGE' }],
  });
  const mediaErrs = created.productCreateMedia.mediaUserErrors || [];
  if (mediaErrs.length) throw new Error('Shopify rejected the image: ' + mediaErrs.map((e) => e.message).join('; '));

  // Shopify processes media asynchronously, so the CDN url is often still null here.
  const media = created.productCreateMedia.media[0];
  const id = media ? media.id : null;
  const url = media && media.image ? media.image.url : null;
  // The upload has already landed by now, so a failed reorder is a half-success, not an
  // error: report it alongside the media id so the tab can retry just the move.
  if (main) {
    try {
      await setProductMainImage(brand, productId, id);
    } catch (err) {
      return { id, url, main: false, mainError: String(err.message || err) };
    }
  }
  return { id, url, main };
}

// =====================================================================================
// Analytics, for the Traffic tab (lib/traffic.js).
//
// ShopifyQL through the Admin API's shopifyqlQuery, so the numbers are the ones in
// Shopify's own Analytics reports. Needs the read_reports scope and Level 2 protected
// customer data access on each brand's app, then a redeploy for a fresh token.
// =====================================================================================

const SHOPIFYQL = `
  query Analytics($q: String!) {
    shopifyqlQuery(query: $q) {
      tableData { columns { name dataType } rows }
      parseErrors
    }
  }`;

/**
 * Units sold per product over the last `days` (net of returns), keyed by the numeric
 * product id, from Shopify's own sales report. For sorting by best sellers; cached a few
 * hours since it only needs to be roughly current.
 */
export async function bestSellers(brand, days = 90) {
  const key = 'best_sellers1_' + brand + '_' + days;
  const hit = await getInsightsCache(key).catch(() => null);
  if (hit && Date.now() - new Date(hit.fetchedAt) < 6 * 3600000) return hit.data;
  const rows = await shopifyql(brand, `FROM sales SHOW net_items_sold GROUP BY product_id SINCE -${Number(days)}d UNTIL today ORDER BY net_items_sold DESC LIMIT 2000`);
  const data = Object.fromEntries(rows.filter((r) => r.product_id).map((r) => [String(r.product_id), Number(r.net_items_sold) || 0]));
  await putInsightsCache(key, data).catch(() => {});
  return data;
}

/** Run one ShopifyQL query; rows come back as objects keyed by column name. */
export async function shopifyql(brand, q) {
  const data = await shopifyGraphql(brand, SHOPIFYQL, { q }, {
    scopeHint: 'Shopify denied the analytics request for ' + brand + '. The app needs the read_reports scope and ' +
      'Level 2 protected customer data access; add both in the Shopify Dev Dashboard, then redeploy so a fresh token is issued.',
  });
  const r = data.shopifyqlQuery;
  if (r.parseErrors && r.parseErrors.length) throw new Error('ShopifyQL rejected the query for ' + brand + ': ' + JSON.stringify(r.parseErrors));
  const cols = (r.tableData && r.tableData.columns) || [];
  // Rows have been documented as objects and returned as arrays; accept either.
  return ((r.tableData && r.tableData.rows) || []).map((row) =>
    Array.isArray(row) ? Object.fromEntries(cols.map((c, i) => [c.name, row[i]])) : row);
}

// =====================================================================================
// Orders with their attribution, for the Orders tab (lib/orderStore.js keeps them).
//
// customerJourneySummary is Shopify's own record of the visits that led to the order:
// the same "Conversion summary" shown on an order in the admin, with the UTM parameters
// parsed. sourceName and channelInformation say which sales channel took the order
// (web, Shop app, draft order, POS...). No customer fields are read: customerOrderIndex
// is only "their 1st, 2nd, 3rd order".
//
// A visit's landingPage comes back with its query string removed, so click ids (gclid,
// gbraid, srsltid, _kx) are not here. They are on the REST order's landing_site, which
// orderLandingSites() reads for the same orders.
// =====================================================================================

const VISIT = `id source sourceType sourceDescription landingPage referrerUrl occurredAt
  utmParameters { source medium campaign content term }`;

// How many visits are kept per order. momentsCount still says how many there were.
export const MAX_VISITS = 25;

// 100 orders with 25 visits each asks for about 200 of the 1000 points a query may cost.
const ORDERS_PAGE = `
  query OrdersWithJourney($q: String!, $cursor: String, $sort: OrderSortKeys!) {
    orders(first: 100, after: $cursor, query: $q, sortKey: $sort, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id name createdAt updatedAt cancelledAt sourceName displayFinancialStatus
        app { name }
        channelInformation { channelDefinition { channelName subChannelName } }
        totalPriceSet { shopMoney { amount currencyCode } }
        totalRefundedSet { shopMoney { amount } }
        currentSubtotalLineItemsQuantity
        discountCodes
        customerJourneySummary {
          ready daysToConversion customerOrderIndex
          momentsCount { count }
          firstVisit { ${VISIT} }
          lastVisit { ${VISIT} }
          moments(first: ${MAX_VISITS}) { nodes { ... on CustomerVisit { ${VISIT} } } }
        }
      }
    }
  }`;

/**
 * One page of orders matching a Shopify search query, newest first by `sort`
 * (CREATED_AT or UPDATED_AT). Returns { orders, cursor } where cursor is null on the
 * last page.
 */
export async function ordersWithJourneyPage(brand, q, { cursor = null, sort = 'CREATED_AT' } = {}) {
  const data = await shopifyGraphql(brand, ORDERS_PAGE, { q, cursor, sort }, {
    scopeHint: 'Shopify denied the order request for ' + brand + '. The app needs read_orders, and the visit ' +
      'data needs Level 2 protected customer data access; check both in the Shopify Dev Dashboard, then redeploy.',
  });
  return { orders: data.orders.nodes, cursor: data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null };
}

/**
 * landing_site and referring_site for up to 250 orders by id: the only place the landing
 * URL keeps its query string. One call; a failure returns nothing rather than throwing,
 * since the orders are still worth storing without it.
 */
export async function orderLandingSites(brand, ids) {
  const out = new Map();
  if (!ids.length) return out;
  try {
    const { orders } = await shopify(brand, 'orders.json', {
      ids: ids.join(','), status: 'any', limit: '250', fields: 'id,landing_site,referring_site',
    });
    for (const o of orders || []) out.set(String(o.id), { landingSite: o.landing_site || '', referringSite: o.referring_site || '' });
  } catch { /* stored without click ids; the next sync that touches the order fills them */ }
  return out;
}

const shopTimezones = new Map();
/** The shop's IANA timezone, which is how Shopify counts an order's day. */
export async function shopTimezone(brand) {
  if (shopTimezones.has(brand)) return shopTimezones.get(brand);
  const data = await shopifyGraphql(brand, '{ shop { ianaTimezone } }');
  const tz = data.shop.ianaTimezone || 'America/New_York';
  shopTimezones.set(brand, tz);
  return tz;
}

/** The store's admin handle, for links to an order in the Shopify admin. */
export function shopHandle(brand) {
  return String(creds(brand).domain || '').split('.')[0];
}

// ---- landing pages (Ads tab) -----------------------------------------------------------
// A landing page for an ad is a manual collection holding the ad's products in the ad's
// order. It uses the theme's own collection template and stays out of the store menus
// unless someone adds it, so it works as an ad-only page with no theme work.

const CREATE_COLLECTION = `
  mutation LandingCollection($input: CollectionInput!) {
    collectionCreate(input: $input) {
      collection { id handle title }
      userErrors { field message }
    }
  }`;

const PUBLICATIONS = `{ publications(first: 25) { nodes { id name } } }`;

// "You might also like": a second collection shown under the landing page's products.
// A collection page only renders its own products, so the row comes from the theme: a
// collection template named LANDING_TEMPLATE with a Featured collection section whose
// collection is connected (as a dynamic source) to this metafield. That template is set
// up by hand once per store; Backstage only sets the template and the metafield. If the
// template is missing, Shopify falls back to the default one and the page still works.
export const LANDING_TEMPLATE = 'landing';
const ALSO_LIKE = { namespace: 'custom', key: 'also_like' };

const COLLECTIONS_PAGE = `
  query Collections($cursor: String) {
    collections(first: 250, after: $cursor, sortKey: TITLE) {
      pageInfo { hasNextPage endCursor }
      nodes { id title handle }
    }
  }`;

/** Every collection in the store, by title, for the "you might also like" picker. */
export async function listCollections(brand, maxPages = 4) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < maxPages; page++) {
    const { collections } = await shopifyGraphql(brand, COLLECTIONS_PAGE, { cursor });
    for (const c of collections.nodes) out.push({ id: c.id, title: c.title, handle: c.handle });
    if (!collections.pageInfo.hasNextPage) break;
    cursor = collections.pageInfo.endCursor;
  }
  return out;
}

const DEFINE_ALSO_LIKE = `
  mutation DefineAlsoLike($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id }
      userErrors { field message code }
    }
  }`;

// The theme editor only offers a metafield as a dynamic source once it has a definition,
// so make sure one exists. Idempotent: "already taken" is the normal answer after the
// first time.
const alsoLikeDefined = new Set();
async function ensureAlsoLikeDefinition(brand) {
  if (alsoLikeDefined.has(brand)) return;
  const res = await shopifyGraphql(brand, DEFINE_ALSO_LIKE, {
    definition: {
      name: 'You might also like',
      description: 'Collection shown under a Backstage landing page\'s products.',
      namespace: ALSO_LIKE.namespace,
      key: ALSO_LIKE.key,
      type: 'collection_reference',
      ownerType: 'COLLECTION',
    },
  });
  const errs = (res.metafieldDefinitionCreate.userErrors || []).filter((e) => e.code !== 'TAKEN');
  if (errs.length) throw new Error('Shopify would not set up the "you might also like" field: ' + errs.map((e) => e.message).join('; '));
  alsoLikeDefined.add(brand);
}

const PUBLISH = `
  mutation PublishLanding($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }`;

/**
 * Create the collection and publish it to the Online Store. Returns
 * { id, handle, url, adminUrl, published, publishError }. Publishing needs the
 * read_publications and write_publications scopes; without them the collection still
 * exists, unpublished, and publishError says how to fix it rather than failing outright.
 */
export async function createLandingCollection(brand, { title, productIds, alsoLikeId }) {
  if (!title) throw new Error('The landing page needs a title.');
  if (!productIds || !productIds.length) throw new Error('Pick at least one product for the landing page.');

  // MANUAL keeps the products in the order given, which is the ad's order.
  const input = { title, sortOrder: 'MANUAL', products: productIds };
  if (alsoLikeId) {
    await ensureAlsoLikeDefinition(brand);
    input.templateSuffix = LANDING_TEMPLATE;
    input.metafields = [{ ...ALSO_LIKE, type: 'collection_reference', value: alsoLikeId }];
  }
  const created = await shopifyGraphql(brand, CREATE_COLLECTION, { input });
  const errs = created.collectionCreate.userErrors || [];
  if (errs.length) throw new Error('Shopify would not create the collection: ' + errs.map((e) => e.message).join('; '));
  const col = created.collectionCreate.collection;

  let published = false;
  let publishError = null;
  try {
    const pubs = await shopifyGraphql(brand, PUBLICATIONS, {}, {
      scopeHint: 'Shopify would not list the sales channels for ' + brand + '. The app needs read_publications and write_publications to publish the landing page.',
    });
    const store = (pubs.publications.nodes || []).find((p) => /online store/i.test(p.name));
    if (!store) throw new Error('No Online Store sales channel found.');
    const res = await shopifyGraphql(brand, PUBLISH, { id: col.id, input: [{ publicationId: store.id }] }, {
      scopeHint: 'Shopify would not publish the landing page for ' + brand + '. The app needs write_publications.',
    });
    const perrs = res.publishablePublish.userErrors || [];
    if (perrs.length) throw new Error(perrs.map((e) => e.message).join('; '));
    published = true;
  } catch (err) {
    publishError = String(err.message || err) +
      ' The collection was created but is not on the Online Store yet: tick Online Store under Sales channels on it in Shopify, ' +
      'or add read_publications and write_publications to the app in the Dev Dashboard and redeploy.';
  }

  const base = await shopPrimaryUrl(brand).catch(() => '');
  const legacyId = col.id.split('/').pop();
  return {
    id: col.id,
    handle: col.handle,
    title: col.title,
    url: base ? base + '/collections/' + col.handle : null,
    adminUrl: 'https://admin.shopify.com/store/' + shopHandle(brand) + '/collections/' + legacyId,
    published,
    publishError,
    alsoLike: Boolean(alsoLikeId),
  };
}

// ---- gift cards (Gift cards tab, lib/giftCards.js) -------------------------------------
// Every gift card the store has issued, with what is left on it. Needs read_gift_cards,
// which the apps did not have when this was written: a denial comes back as
// { readable: false } rather than an error, so the tab can still show what the orders
// alone say. The code itself is never asked for (Shopify would not give it anyway); the
// last four characters are what the admin shows too.
const GIFT_CARDS = `
  query GiftCards($cursor: String) {
    giftCards(first: 100, after: $cursor, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id lastCharacters enabled createdAt expiresOn deactivatedAt note
        initialValue { amount currencyCode }
        balance { amount }
        order { id name }
        transactions(first: 25) { nodes { __typename processedAt amount { amount } } }
      }
    }
  }`;
const MAX_GIFT_CARD_PAGES = 30;   // 3,000 cards

export async function listGiftCards(brand) {
  const cards = [];
  let cursor = null;
  for (let page = 0; page < MAX_GIFT_CARD_PAGES; page++) {
    let data;
    try {
      data = await shopifyGraphql(brand, GIFT_CARDS, { cursor }, { scopeHint: 'read_gift_cards' });
    } catch (err) {
      if (/read_gift_cards|access denied/i.test(String(err.message))) return { readable: false, cards: [] };
      throw err;
    }
    for (const c of data.giftCards.nodes) {
      cards.push({
        id: String(c.id).split('/').pop(),
        last4: c.lastCharacters || '',
        enabled: !!c.enabled,
        createdAt: c.createdAt,
        expiresOn: c.expiresOn || null,
        deactivatedAt: c.deactivatedAt || null,
        note: c.note || '',
        initial: parseFloat(c.initialValue && c.initialValue.amount) || 0,
        currency: (c.initialValue && c.initialValue.currencyCode) || 'USD',
        balance: parseFloat(c.balance && c.balance.amount) || 0,
        orderId: c.order ? String(c.order.id).split('/').pop() : null,
        orderName: c.order ? c.order.name : null,
        // Credits are positive, debits negative, as Shopify states them.
        transactions: ((c.transactions && c.transactions.nodes) || []).map((t) => ({
          at: t.processedAt, amount: parseFloat(t.amount && t.amount.amount) || 0,
          // A cash-out (paying a balance back, where the law requires it) takes money off too.
          kind: /Debit|CashOut/.test(t.__typename) ? 'debit' : 'credit',
        })),
      });
    }
    if (!data.giftCards.pageInfo.hasNextPage) break;
    cursor = data.giftCards.pageInfo.endCursor;
  }
  return { readable: true, cards };
}
