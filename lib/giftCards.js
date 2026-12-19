// Gift cards: who bought one, who it is for, when it goes out, whether it went, what is
// still owed on it and what that will cost to make. For the Gift cards tab.
//
// Two kinds of gift exist:
//   - a Shopify gift card product (any store): Shopify issues the card and emails it the
//     moment the order is paid;
//   - Wallspoke's Design Gift: the buyer designs a print and pays its price, and nothing is
//     printed. On the date they chose, the map editor (a separate app, editor.wallspoke.com)
//     creates a Shopify gift card for that value and fires a "Design Gift Ready" Klaviyo
//     event, whose flow is the recipient's email. The line item carries the recipient, the
//     date and the size and finish as properties.
//
// Where each fact comes from, since no one place has them all:
//   - the purchase: the Shopify order's line items, copied into gift_purchases because
//     these apps only get the last 60 days of orders;
//   - the balance: Shopify's gift cards (read_gift_cards). A Design Gift's card is found
//     by the note the editor writes on it, a product card by its order;
//   - that a Design Gift was sent: the Klaviyo event, the card existing, or the order tags
//     the editor adds (design-gift-sent and friends). A gift past its date with none of
//     those is the thing this tab exists to show;
//   - what was spent: orders paid by gift card, copied into gift_redemptions;
//   - the cost: the average of recent Printful orders for that size and finish, else the
//     store's production cost per dollar of revenue from the profit sheet.
// Read-only towards Shopify, Klaviyo and Printful. No gift card code is ever read.
import { dbQuery, getSetting, setSetting, getInsightsCache, putInsightsCache } from './db.js';
import { BRANDS, brandConfig, configuredShopifyBrands } from './brands.js';
import { listOrdersChangedSince, orderTransactions, listGiftCards, shopHandle } from './shopify.js';
import { giftReadyEvents } from './klaviyo.js';
import { printCostTable, printKey } from './printful.js';

const STALE_MS = 5 * 60 * 1000;       // a tab load re-syncs when the copy is older than this
const OVERLAP_MS = 10 * 60 * 1000;    // re-read a little before the last sync; upserts make it free
const CARDS_TTL = 3 * 60 * 1000;
const COSTS_TTL = 24 * 60 * 60 * 1000;
const RATIO_DAYS = 60;
// The editor sends within a minute of the date, then retries a failed send for a couple of
// hours (15, 30, 45 minutes apart...). Past this a gift with no proof is called overdue.
const GRACE_MS = 3 * 60 * 60 * 1000;

const ORDER_FIELDS = 'id,name,created_at,cancelled_at,tags,email,customer,financial_status,payment_gateway_names,currency,line_items';
const GIFT_TAG = /^design-gift-/;
// Pictures are only shown from where the editor and Shopify keep them: the address is a
// line item property, which a buyer could have set to anything.
const PREVIEW_HOST = /^https:\/\/(editor\.wallspoke\.com|[a-z0-9-]+\.r2\.dev|cdn\.shopify\.com)\//;

const round2 = (n) => Math.round(n * 100) / 100;
const iso = (d) => new Date(d).toISOString().replace(/\.\d+Z$/, 'Z');
const syncKey = (brand) => 'gift_sync_' + brand;
const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };

function prop(li, ...names) {
  const list = Array.isArray(li.properties) ? li.properties : [];
  for (const name of names) {
    const f = list.find((p) => p && p.name === name);
    if (f && f.value != null && String(f.value) !== '') return String(f.value);
  }
  return '';
}

/** A gift line as a stored row, or null for an ordinary line. */
function purchaseRow(brand, order, li) {
  const design = prop(li, '_map_gift') === '1';
  if (!design && li.gift_card !== true) return null;
  const qty = Math.max(1, parseInt(li.quantity, 10) || 1);
  const value = Number(li.price) || 0;
  const off = (li.discount_allocations || []).reduce((n, d) => n + (Number(d.amount) || 0), 0);
  const live = li.current_quantity == null ? qty : Number(li.current_quantity);
  const c = order.customer || {};
  const sendOn = prop(li, '_send_on', 'Send on');
  const preview = prop(li, '_preview_url');
  return {
    brand, orderId: String(order.id), lineId: String(li.id), orderName: order.name, createdAt: order.created_at,
    kind: design ? 'design' : 'card', quantity: qty, value, currency: order.currency || 'USD',
    // Cancelled, fully refunded, or the line taken off the order: nothing is owed for it.
    cancelled: !!order.cancelled_at || live === 0 || ['refunded', 'voided'].includes(order.financial_status),
    data: {
      title: li.title || '', variant: li.variant_title || '',
      buyerName: [c.first_name, c.last_name].filter(Boolean).join(' '), buyerEmail: order.email || c.email || '',
      financial: order.financial_status || '',
      tags: String(order.tags || '').split(',').map((t) => t.trim()).filter((t) => GIFT_TAG.test(t)),
      paid: round2(Math.max(0, value * qty - off) / qty),
      recipientName: prop(li, '_recipient_name', 'Recipient name', 'For'),
      recipientEmail: prop(li, '_recipient_email', 'Recipient email').toLowerCase(),
      fromName: prop(li, '_from_name'),
      message: prop(li, '_message', 'Message').slice(0, 600),
      sendOn: sendOn && !isNaN(Date.parse(sendOn)) ? new Date(sendOn).toISOString() : null,
      size: prop(li, '_gift_size'), finish: prop(li, '_gift_finish'),
      mapId: prop(li, '_map_id'), start: prop(li, 'Starting design'),
      previewUrl: PREVIEW_HOST.test(preview) ? preview.slice(0, 500) : null,
    },
  };
}

/** What one order drew from each gift card it was paid with. */
async function redemptionRows(brand, order) {
  const byCard = new Map();
  for (const t of await orderTransactions(brand, order.id)) {
    if (t.gateway !== 'gift_card' || t.status !== 'success') continue;
    const id = t.receipt && t.receipt.gift_card_id;
    if (!id) continue;
    const c = byCard.get(String(id)) || { last4: '', auth: 0, voided: 0, taken: 0, refunded: 0 };
    c.last4 = (t.receipt && t.receipt.gift_card_last_characters) || c.last4;
    const amount = Number(t.amount) || 0;
    if (t.kind === 'authorization') c.auth += amount;
    else if (t.kind === 'void') c.voided += amount;
    else if (t.kind === 'capture' || t.kind === 'sale') c.taken += amount;
    else if (t.kind === 'refund') c.refunded += amount;
    byCard.set(String(id), c);
  }
  // Captured money is what left the card; an authorisation not yet captured still holds it.
  return [...byCard].map(([cardId, c]) => ({
    brand, orderId: String(order.id), cardId, orderName: order.name, createdAt: order.created_at,
    amount: round2(Math.max(0, (c.taken > 0 ? c.taken : c.auth - c.voided) - c.refunded)),
    last4: c.last4, cancelled: !!order.cancelled_at,
  }));
}

async function upsertPurchases(rows) {
  if (!rows.length) return;
  await dbQuery(
    `INSERT INTO gift_purchases (brand, order_id, line_id, order_name, created_at, kind, quantity, value, currency, cancelled, data, synced_at)
     SELECT r.brand, r."orderId", r."lineId", r."orderName", r."createdAt", r.kind, r.quantity, r.value, r.currency, r.cancelled, r.data, now()
       FROM jsonb_to_recordset($1::jsonb) AS r(brand text, "orderId" bigint, "lineId" bigint, "orderName" text, "createdAt" timestamptz,
            kind text, quantity int, value numeric, currency text, cancelled boolean, data jsonb)
     ON CONFLICT (brand, order_id, line_id) DO UPDATE SET
       order_name = EXCLUDED.order_name, kind = EXCLUDED.kind, quantity = EXCLUDED.quantity, value = EXCLUDED.value,
       currency = EXCLUDED.currency, cancelled = EXCLUDED.cancelled, data = EXCLUDED.data, synced_at = now()`,
    [JSON.stringify(rows)]
  );
}

async function upsertRedemptions(rows) {
  if (!rows.length) return;
  await dbQuery(
    `INSERT INTO gift_redemptions (brand, order_id, card_id, order_name, created_at, amount, last4, cancelled, synced_at)
     SELECT r.brand, r."orderId", r."cardId", r."orderName", r."createdAt", r.amount, r.last4, r.cancelled, now()
       FROM jsonb_to_recordset($1::jsonb) AS r(brand text, "orderId" bigint, "cardId" bigint, "orderName" text, "createdAt" timestamptz,
            amount numeric, last4 text, cancelled boolean)
     ON CONFLICT (brand, order_id, card_id) DO UPDATE SET
       order_name = EXCLUDED.order_name, amount = EXCLUDED.amount, last4 = EXCLUDED.last4, cancelled = EXCLUDED.cancelled, synced_at = now()`,
    [JSON.stringify(rows)]
  );
}

/**
 * Copy one brand's gift orders and gift card payments in from Shopify: every order the
 * first time (Shopify gives the last 60 days), then only what changed since. The mark
 * moves only when the whole read worked, so a failed run is simply repeated.
 */
export async function syncGifts(brand) {
  const state = parse(await getSetting(syncKey(brand))) || {};
  const started = new Date();
  const out = { brand, purchases: 0, redemptions: 0 };
  try {
    const since = state.syncedAt ? iso(new Date(state.syncedAt).getTime() - OVERLAP_MS) : null;
    const orders = await listOrdersChangedSince(brand, since, ORDER_FIELDS);
    const purchases = [];
    const redemptions = [];
    for (const o of orders) {
      for (const li of o.line_items || []) {
        const row = purchaseRow(brand, o, li);
        if (row) purchases.push(row);
      }
      if ((o.payment_gateway_names || []).includes('gift_card')) redemptions.push(...await redemptionRows(brand, o));
    }
    await upsertPurchases(purchases);
    await upsertRedemptions(redemptions);
    out.purchases = purchases.length;
    out.redemptions = redemptions.length;
    // How far back the copy reaches: the oldest order Shopify handed over on the first run.
    const oldest = orders.reduce((a, o) => (!a || o.created_at < a ? o.created_at : a), null);
    await setSetting(syncKey(brand), JSON.stringify({
      syncedAt: started.toISOString(), from: state.from || (oldest ? new Date(oldest).toISOString() : started.toISOString()), error: '',
    }));
  } catch (err) {
    out.error = String(err.message || err);
    await setSetting(syncKey(brand), JSON.stringify({ ...state, error: out.error })).catch(() => {});
  }
  return out;
}

/** Every configured brand; one failing does not hold up the rest. Used by the daily cron. */
export async function syncAllGifts() {
  return Promise.all(configuredShopifyBrands().map((b) => syncGifts(b)));
}

/** Fresh cached value, or load and keep it. A failed load falls back to the old copy. */
async function kept(key, ttl, load) {
  const hit = await getInsightsCache(key).catch(() => null);
  if (hit && Date.now() - new Date(hit.fetchedAt).getTime() < ttl) return hit.data;
  try {
    const data = await load();
    await putInsightsCache(key, data).catch(() => {});
    return data;
  } catch (err) {
    if (hit) return hit.data;
    throw err;
  }
}

/** Production cost per dollar of revenue over the last RATIO_DAYS, from the profit sheet. */
async function costRatio(brand) {
  try {
    // Loaded here, not at the top: the sheet reader brings in Google's whole client
    // library, which the daily cron and a store with no gifts never need.
    const { readProfitRows } = await import('./profit.js');
    const rows = await readProfitRows();
    const from = new Date(Date.now() - RATIO_DAYS * 86400000).toISOString().slice(0, 10);
    let net = 0, cost = 0;
    for (const r of rows) {
      if (r.brand !== BRANDS[brand].name || r.date < from) continue;
      net += r.net || 0;
      cost += (r.printify || 0) + (r.printful || 0) + (r.gelato || 0);
    }
    return net > 0 && cost > 0 ? Math.round(cost / net * 1000) / 1000 : null;
  } catch { return null; }
}

// "Design Gift from order #1441 for someone@example.com (map AbC123)", written by the editor.
const DESIGN_NOTE = /Design Gift from order (\S+) for \S+ \(map ([^)]+)\)/;

function take(map, key) {
  const list = map.get(key);
  return list && list.length ? list.shift() : null;
}
function push(map, key, v) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(v);
}

/** Everything Backstage can read about one brand's gifts, before any of it is joined. */
async function loadBrand(brand) {
  const errors = [];
  const [purchases, redemptions] = await Promise.all([
    dbQuery(`SELECT order_id::text AS "orderId", line_id::text AS "lineId", order_name AS "orderName", created_at AS "createdAt",
                    kind, quantity, value::float8 AS value, currency, cancelled, data
               FROM gift_purchases WHERE brand = $1 ORDER BY created_at`, [brand]).then((r) => r.rows),
    dbQuery(`SELECT order_id::text AS "orderId", card_id::text AS "cardId", order_name AS "orderName", created_at AS "createdAt",
                    amount::float8 AS amount, last4, cancelled
               FROM gift_redemptions WHERE brand = $1 ORDER BY created_at`, [brand]).then((r) => r.rows),
  ]);

  const cardsRes = await kept('gift_cards_' + brand, CARDS_TTL, () => listGiftCards(brand))
    .catch((err) => { errors.push('Gift cards: ' + String(err.message || err)); return { readable: false, cards: [], failed: true }; });
  const hasDesign = purchases.some((p) => p.kind === 'design');
  const klav = hasDesign ? await giftReadyEvents(brand) : { connected: false, events: [], error: '' };

  const { printfulStoreId } = brandConfig(brand);
  const table = printfulStoreId
    ? await kept('gift_print_costs_' + brand, COSTS_TTL, () => printCostTable(printfulStoreId))
      .catch((err) => { errors.push('Printful costs: ' + String(err.message || err)); return {}; })
    : {};
  const ratio = await costRatio(brand);
  return { brand, handle: shopHandle(brand), purchases, redemptions, cardsRes, klav, hasDesign, table, ratio, errors };
}

/**
 * Join it: each gift with its send state, card, balance, spending and estimated cost.
 * Pure (no reads), so the rules can be run against made-up inputs.
 */
export function assembleGifts({ brand, handle, purchases, redemptions, cardsRes, klav, table, ratio, now = Date.now() }) {
  const orderUrl = (id) => 'https://admin.shopify.com/store/' + handle + '/orders/' + id;
  const klavOk = klav.connected && !klav.error;

  // Cards waiting to be claimed by a purchase, oldest first.
  const cards = [...cardsRes.cards].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const byOrder = new Map(), byDesign = new Map();
  for (const c of cards) {
    const m = DESIGN_NOTE.exec(c.note);
    if (m) push(byDesign, m[1] + '|' + m[2], c);
    else if (c.orderId) push(byOrder, c.orderId, c);
  }
  const events = [...klav.events].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const usedEvent = new Set();
  const spentBy = new Map();
  for (const r of redemptions) if (!r.cancelled) push(spentBy, r.cardId, r);
  const claimed = new Set();

  function cardView(c) {
    return c && {
      id: c.id, last4: c.last4, initial: c.initial, balance: c.balance, enabled: c.enabled, createdAt: c.createdAt,
      expiresOn: c.expiresOn, deactivatedAt: c.deactivatedAt, note: c.note,
      url: 'https://admin.shopify.com/store/' + handle + '/gift_cards/' + c.id,
    };
  }
  function spending(c) {
    const fromOrders = (c && spentBy.get(c.id)) || [];
    if (fromOrders.length) return fromOrders.map((r) => ({ order: r.orderName, url: orderUrl(r.orderId), at: r.createdAt, amount: r.amount }));
    // No order on record (older than the copy): the card's own debits still say when and how much.
    return c ? c.transactions.filter((t) => t.kind === 'debit').map((t) => ({ order: null, url: null, at: t.at, amount: Math.abs(t.amount) })) : [];
  }
  function live(c) {
    if (!c || !c.enabled) return 0;
    if (c.expiresOn && c.expiresOn < new Date(now).toISOString().slice(0, 10)) return 0;
    return c.balance;
  }
  function estimate(balance, value, d) {
    if (!(balance > 0)) return null;
    const key = d && printKey(/frame/i.test(d.finish), d.size);
    const known = key && table[key];
    if (known && balance >= value) {
      return { amount: known.cost, basis: 'What a ' + (/frame/i.test(d.finish) ? 'framed ' : 'poster ') + d.size + ' has cost at Printful, averaged over ' + known.n + ' recent orders' };
    }
    if (ratio) return { amount: round2(balance * ratio), basis: Math.round(ratio * 100) + '% of the balance: production cost per dollar of revenue over the last ' + RATIO_DAYS + ' days' };
    return null;
  }

  const gifts = [];
  for (const p of purchases) {
    const d = p.data || {};
    for (let n = 0; n < p.quantity; n++) {
      const design = p.kind === 'design';
      const card = design ? take(byDesign, p.orderName + '|' + d.mapId) : take(byOrder, p.orderId);
      if (card) claimed.add(card.id);
      const evidence = [];
      let state, note = '', sentAt = null;

      if (design) {
        // One event per gift: the same person can be sent two gifts of the same value.
        const at = events.findIndex((e, i) => !usedEvent.has(i) && e.email === d.recipientEmail &&
          Math.abs(e.amount - p.value) < 0.005 && new Date(e.at) >= new Date(p.createdAt));
        const event = at < 0 ? null : events[at];
        if (event) usedEvent.add(at);
        const tags = d.tags || [];
        if (event) evidence.push({ source: 'klaviyo', at: event.at, text: 'Klaviyo was told to email the recipient (Design Gift Ready)' });
        if (card) evidence.push({ source: 'card', at: card.createdAt, text: 'Gift card ending ' + card.last4 + ' was created in Shopify' });
        if (tags.includes('design-gift-sent')) evidence.push({ source: 'tag', at: null, text: 'The order is tagged design-gift-sent' });
        const due = d.sendOn ? new Date(d.sendOn).getTime() : new Date(p.createdAt).getTime();
        sentAt = event ? event.at : card ? card.createdAt : null;

        if (p.cancelled) {
          state = 'cancelled';
          if (card && live(card) > 0) { state = 'attention'; note = 'The order was cancelled or refunded, but its gift card was already issued and still holds a balance.'; }
        } else if (tags.includes('design-gift-failed') && !event) {
          state = 'attention'; note = 'The editor gave up sending this gift after repeated failures (design-gift-failed).';
        } else if (event || tags.includes('design-gift-sent')) {
          state = 'sent';
        } else if (card && klavOk) {
          state = 'attention'; note = 'The gift card was created but Klaviyo has no email trigger for it, so the recipient may not have been told.';
        } else if (card) {
          state = 'sent'; note = 'The gift card exists; the email could not be checked in Klaviyo.';
        } else if (tags.includes('design-gift-needs-attention')) {
          state = 'attention'; note = 'The editor could not schedule this gift (design-gift-needs-attention): a missing design, a bad recipient address or a zero value.';
        } else if (due > now) {
          state = 'scheduled';
        } else if (now - due < GRACE_MS) {
          state = 'scheduled'; note = 'Due now; the editor sends within minutes and retries for a couple of hours.';
        } else if (cardsRes.readable || klavOk) {
          state = 'attention'; note = 'The send date has passed and there is no sign it went: no gift card, no Klaviyo trigger and no tag.';
        } else {
          state = 'unverified'; note = 'The send date has passed. Backstage cannot yet check Shopify gift cards or Klaviyo events to confirm it went.';
        }
      } else {
        // A gift card product: Shopify issues and emails it as soon as the order is paid.
        sentAt = card ? card.createdAt : p.createdAt;
        if (p.cancelled) {
          state = 'cancelled';
          if (card && live(card) > 0) { state = 'attention'; note = 'The order was cancelled or refunded, but its gift card still holds a balance.'; }
        } else if (d.sendOn && new Date(d.sendOn).getTime() > now) {
          state = 'scheduled'; sentAt = null;
        } else {
          state = 'sent';
          evidence.push(card
            ? { source: 'card', at: card.createdAt, text: 'Gift card ending ' + card.last4 + ' was issued by Shopify' }
            : { source: 'shopify', at: p.createdAt, text: 'Shopify issues and emails a gift card product when the order is paid' });
        }
      }

      const unsent = state === 'scheduled' || (design && !card && (state === 'attention' || state === 'unverified'));
      // With the card in hand its balance is the answer. Without it: a gift not yet sent
      // is owed in full, and anything else is counted at face value and marked unknown.
      const balance = card ? live(card) : state === 'cancelled' ? 0 : p.value;
      const spent = spending(card);
      const view = design ? { size: d.size, finish: d.finish, start: d.start, previewUrl: d.previewUrl, mapId: d.mapId } : null;
      gifts.push({
        id: [brand, p.orderId, p.lineId, n].join('-'), kind: p.kind,
        product: d.title + (d.variant && !design ? ' ' + d.variant : ''),
        order: { id: p.orderId, name: p.orderName, at: p.createdAt, url: orderUrl(p.orderId), financial: d.financial, cancelled: p.cancelled },
        buyer: { name: d.buyerName || '', email: d.buyerEmail || '' },
        recipient: { name: d.recipientName || '', email: d.recipientEmail || '' },
        from: d.fromName || '', message: d.message || '',
        value: p.value, paid: d.paid == null ? p.value : d.paid, currency: p.currency || 'USD',
        sendOn: d.sendOn || null, state, note, evidence, sentAt, design: view,
        card: cardView(card), balance, balanceKnown: !!card || unsent || state === 'cancelled',
        redeemed: card ? round2(Math.max(0, card.initial - card.balance)) : 0, redemptions: spent,
        cost: estimate(balance, p.value, view),
      });
    }
  }

  // Cards no stored order accounts for: issued by hand in the admin, or sold before the
  // copy of orders begins. They are money owed all the same.
  for (const c of cards) {
    if (claimed.has(c.id)) continue;
    const m = DESIGN_NOTE.exec(c.note);
    const balance = live(c);
    gifts.push({
      id: brand + '-card-' + c.id, kind: m ? 'design' : 'issued',
      product: m ? 'Design Gift' : c.orderName ? 'Gift card' : 'Gift card issued in Shopify',
      order: c.orderId || m ? { id: c.orderId, name: c.orderName || (m && m[1]) || '', at: c.createdAt, url: c.orderId ? orderUrl(c.orderId) : null, financial: '', cancelled: false } : null,
      buyer: { name: '', email: '' }, recipient: { name: '', email: '' }, from: '', message: '',
      value: c.initial, paid: null, currency: c.currency, sendOn: null,
      state: 'sent', note: '', sentAt: c.createdAt, design: null,
      evidence: [{ source: 'card', at: c.createdAt, text: 'Gift card ending ' + c.last4 + ' exists in Shopify' }],
      card: cardView(c), balance, balanceKnown: true,
      redeemed: round2(Math.max(0, c.initial - c.balance)), redemptions: spending(c),
      cost: estimate(balance, c.initial, null),
    });
  }

  // Payments from cards that could not be tied to a gift above (no card list to tie them with).
  const loose = cardsRes.readable ? [] : redemptions.filter((r) => !r.cancelled)
    .map((r) => ({ order: r.orderName, url: orderUrl(r.orderId), at: r.createdAt, amount: r.amount, last4: r.last4 }));

  return { gifts, loose };
}

/** One brand as the tab receives it. */
async function brandGifts(brand) {
  const input = await loadBrand(brand);
  const { gifts, loose } = assembleGifts(input);
  const { cardsRes, klav, hasDesign, table, ratio, errors } = input;
  const sync = parse(await getSetting(syncKey(brand))) || {};
  return {
    key: brand, name: BRANDS[brand].name, gifts, redemptions: loose, errors,
    cardsReadable: cardsRes.readable, cardsFailed: !!cardsRes.failed,
    klaviyo: { needed: hasDesign, connected: klav.connected, error: klav.error },
    cost: { ratio, ratioDays: RATIO_DAYS, printful: Object.keys(table).length > 0 },
    sync: { syncedAt: sync.syncedAt || null, from: sync.from || null, error: sync.error || '' },
  };
}

/**
 * Everything the tab shows, for every store. Brings a stale copy of the orders up to date
 * first (`force` does so regardless), so what is listed is at most a few minutes old.
 */
export async function giftDashboard({ force = false } = {}) {
  const brands = configuredShopifyBrands();
  await Promise.all(brands.map(async (b) => {
    const s = parse(await getSetting(syncKey(b)).catch(() => null)) || {};
    if (force || !s.syncedAt || Date.now() - new Date(s.syncedAt).getTime() > STALE_MS) await syncGifts(b);
  }));
  const out = await Promise.all(brands.map((b) => brandGifts(b).catch((err) => ({
    key: b, name: BRANDS[b].name, gifts: [], redemptions: [], errors: [String(err.message || err)],
    cardsReadable: false, klaviyo: { needed: false, connected: false, error: '' }, cost: {}, sync: {},
  }))));
  return { brands: out, at: new Date().toISOString() };
}
