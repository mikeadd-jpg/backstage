// Keeps a copy of every order and its visits in Postgres (order_journeys), for the Orders
// tab. Shopify returns only the last 60 days of orders to these apps and the tab used to
// read 50 at a time, live; stored, a period is every order in it, and history keeps
// growing past 60 days from the day this first ran.
//
// A sync has two parts, per brand, under a lease so two never overlap:
//   - catch up: orders updated since the last sync (new ones, refunds, cancellations), and
//     recent ones whose journey Shopify had not finished working out;
//   - backfill: the first time, walk back from now until Shopify has no older orders,
//     saving how far it got after every page so a cut-off run resumes where it stopped.
// The tab syncs when it opens and the copy is more than a few minutes old; the daily
// /api/orders-sync cron covers days nobody looks. Read-only towards Shopify.
import { dbQuery, getSetting, setSetting } from './db.js';
import { configuredShopifyBrands } from './brands.js';
import { ordersWithJourneyPage, orderLandingSites, shopTimezone } from './shopify.js';
import { klaviyoKey, orderFirstTouches } from './klaviyo.js';

const STALE_MS = 3 * 60 * 1000;      // a tab load re-syncs when the copy is older than this
const OVERLAP_MS = 10 * 60 * 1000;   // re-read a little before the last sync; upserts make it free
const UNREADY_DAYS = 3;              // how long a not-yet-ready journey is re-asked for
const TOUCH_DAYS = 3;                // how long a new order is looked up in Klaviyo before giving up

const num = (m) => (m && m.shopMoney ? parseFloat(m.shopMoney.amount) || 0 : 0);

function visitRow(v) {
  if (!v) return null;
  const u = v.utmParameters || {};
  return {
    id: String(v.id || '').split('/').pop(),
    at: v.occurredAt || null,
    source: v.source || '', sourceType: v.sourceType || '', description: v.sourceDescription || '',
    landing: v.landingPage || '', referrer: v.referrerUrl || '',
    utm: { source: u.source || '', medium: u.medium || '', campaign: u.campaign || '', content: u.content || '', term: u.term || '' },
  };
}

function dayIn(tz, iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

/** One Shopify order as a stored row. `site` is its REST landing_site / referring_site. */
function toRow(brand, o, site, tz) {
  const j = o.customerJourneySummary || {};
  const ch = (o.channelInformation && o.channelInformation.channelDefinition) || {};
  const visits = ((j.moments && j.moments.nodes) || []).map(visitRow).filter((v) => v && v.at);
  const last = visitRow(j.lastVisit);
  // With more visits than a page holds, the list is the earliest ones; the last still counts.
  if (last && !visits.some((v) => v.id === last.id)) visits.push(last);
  const data = {
    financial: o.displayFinancialStatus || '',
    sourceName: o.sourceName || '',
    // Shopify often repeats the channel as its own sub-channel ("Online Store · Online Store").
    channel: [...new Set([ch.channelName, ch.subChannelName].filter(Boolean))].join(' · ') || (o.app && o.app.name) || '',
    items: o.currentSubtotalLineItemsQuantity ?? null,
    discountCodes: o.discountCodes || [],
    // A missing REST answer must not wipe what an earlier sync stored; see upsert().
    ...(site ? { landingSite: site.landingSite, referringSite: site.referringSite } : {}),
    journey: {
      ready: j.ready !== false,
      days: j.daysToConversion ?? null,
      orderIndex: j.customerOrderIndex ?? null,
      count: (j.momentsCount && j.momentsCount.count) ?? visits.length,
      visits,
    },
  };
  return {
    brand, id: String(o.id).split('/').pop(), name: o.name, createdAt: o.createdAt, day: dayIn(tz, o.createdAt),
    cancelled: !!o.cancelledAt, total: num(o.totalPriceSet), refunded: num(o.totalRefundedSet),
    currency: (o.totalPriceSet && o.totalPriceSet.shopMoney && o.totalPriceSet.shopMoney.currencyCode) || 'USD',
    data,
  };
}

async function upsert(rows) {
  if (!rows.length) return;
  // One statement per page: jsonb_to_recordset keeps it to a single round trip. `data ||`
  // merges, so a row re-read without its landing_site keeps the one it had.
  await dbQuery(
    `INSERT INTO order_journeys (brand, order_id, name, created_at, day, cancelled, total, refunded, currency, data, synced_at)
     SELECT r.brand, r.id, r.name, r."createdAt", r.day, r.cancelled, r.total, r.refunded, r.currency, r.data, now()
       FROM jsonb_to_recordset($1::jsonb) AS r(brand text, id bigint, name text, "createdAt" timestamptz, day date,
            cancelled boolean, total numeric, refunded numeric, currency text, data jsonb)
     ON CONFLICT (brand, order_id) DO UPDATE SET
       name = EXCLUDED.name, created_at = EXCLUDED.created_at, day = EXCLUDED.day, cancelled = EXCLUDED.cancelled,
       total = EXCLUDED.total, refunded = EXCLUDED.refunded, currency = EXCLUDED.currency,
       data = order_journeys.data || EXCLUDED.data, synced_at = now()`,
    [JSON.stringify(rows)]
  );
}

/** Fetch every page of a query (until `deadline`), store it, and report how far it got. */
async function pull(brand, q, { sort, deadline, onPage }) {
  const tz = await shopTimezone(brand);
  let cursor = null, stored = 0, complete = false;
  do {
    const page = await ordersWithJourneyPage(brand, q, { cursor, sort });
    const sites = await orderLandingSites(brand, page.orders.map((o) => String(o.id).split('/').pop()));
    const rows = page.orders.map((o) => toRow(brand, o, sites.get(String(o.id).split('/').pop()), tz));
    await upsert(rows);
    stored += rows.length;
    cursor = page.cursor;
    if (onPage) await onPage(rows);
    if (!cursor) complete = true;
  } while (cursor && Date.now() < deadline);
  return { stored, complete };
}

async function takeLease(brand, ms) {
  await dbQuery('INSERT INTO order_sync (brand) VALUES ($1) ON CONFLICT (brand) DO NOTHING', [brand]);
  const { rows } = await dbQuery(
    `UPDATE order_sync SET lease_until = now() + ($2 || ' milliseconds')::interval
      WHERE brand = $1 AND (lease_until IS NULL OR lease_until < now())
      RETURNING synced_at, floor_at, backfill_done`, [brand, String(ms)]);
  return rows[0] || null;
}

const iso = (d) => new Date(d).toISOString().replace(/\.\d+Z$/, 'Z');

const touchKey = (brand) => 'orders_first_touch_' + brand;

/**
 * Look up, in Klaviyo, how the customer behind each new order first reached the store
 * (lib/klaviyo.js, orderFirstTouches) and keep it on the order as data.firstTouch. Each
 * order is asked for until Klaviyo has logged it, then marked (ftChecked) and never asked
 * for again, since a First Touch that arrives after the order says nothing about it.
 * Best effort: whatever goes wrong is written to the brand's status and the sync goes on.
 */
async function attachFirstTouches(brand) {
  const status = { at: new Date().toISOString(), connected: !!klaviyoKey(brand), live: false, error: '' };
  try {
    if (!status.connected) return;
    const { rows } = await dbQuery(
      `SELECT order_id::text AS id, created_at FROM order_journeys
        WHERE brand = $1 AND created_at > now() - ($2 || ' days')::interval AND NOT (data ? 'ftChecked')
        ORDER BY created_at LIMIT 400`, [brand, String(TOUCH_DAYS)]);
    if (!rows.length) { status.live = null; return; }   // nothing to ask about; keep what was known
    const since = new Date(new Date(rows[0].created_at).getTime() - OVERLAP_MS);
    const { live, touches } = await orderFirstTouches(brand, since, new Set(rows.map((r) => r.id)));
    status.live = live;
    if (!live || !touches.size) return;
    const found = [...touches].map(([id, touch]) => ({ id, data: { ftChecked: true, firstTouch: touch } }));
    await dbQuery(
      `UPDATE order_journeys o SET data = o.data || r.data
         FROM jsonb_to_recordset($2::jsonb) AS r(id bigint, data jsonb)
        WHERE o.brand = $1 AND o.order_id = r.id`, [brand, JSON.stringify(found)]);
  } catch (err) {
    status.error = err.status === 403
      ? 'The Klaviyo key cannot read events. It needs the Events: read scope.'
      : String(err.message || err);
  } finally {
    // live === null means this run had nothing to check, so the last real answer stands.
    if (status.live === null) {
      const prev = await getSetting(touchKey(brand)).then((v) => (v ? JSON.parse(v) : null)).catch(() => null);
      status.live = prev ? !!prev.live : false;
      if (prev && prev.error) status.error = prev.error;
    }
    await setSetting(touchKey(brand), JSON.stringify(status)).catch(() => {});
  }
}

/**
 * Bring one brand's copy up to date, working until about `budgetMs` has passed. Returns
 * { busy } when another sync holds the lease, else what it stored and whether the
 * backfill has reached the end.
 */
export async function syncBrand(brand, { budgetMs = 20000 } = {}) {
  const state = await takeLease(brand, budgetMs + 45000);
  if (!state) return { brand, busy: true };
  const started = new Date();
  const deadline = Date.now() + budgetMs;
  const out = { brand, stored: 0, backfillDone: state.backfill_done };
  try {
    if (state.synced_at) {
      const since = iso(new Date(state.synced_at).getTime() - OVERLAP_MS);
      const r = await pull(brand, `updated_at:>='${since}'`, { sort: 'UPDATED_AT', deadline });
      out.stored += r.stored;
      // Shopify works a journey out some minutes after the order; ask again for those.
      const { rows: unready } = await dbQuery(
        `SELECT order_id FROM order_journeys
          WHERE brand = $1 AND created_at > now() - ($2 || ' days')::interval
            AND (data->'journey'->>'ready') = 'false' LIMIT 80`, [brand, String(UNREADY_DAYS)]);
      if (unready.length && Date.now() < deadline) {
        const r2 = await pull(brand, unready.map((u) => 'id:' + u.order_id).join(' OR '), { sort: 'CREATED_AT', deadline });
        out.stored += r2.stored;
      }
      // Only a completed catch-up moves the mark, or a cut-off one would skip orders.
      if (r.complete) await dbQuery('UPDATE order_sync SET synced_at = $2 WHERE brand = $1', [brand, started]);
    } else {
      // First run: everything from here on counts as "since the first sync".
      await dbQuery('UPDATE order_sync SET synced_at = $2 WHERE brand = $1', [brand, started]);
    }

    if (!state.backfill_done && Date.now() < deadline) {
      const q = state.floor_at ? `created_at:<='${iso(state.floor_at)}'` : '';
      const r = await pull(brand, q, {
        sort: 'CREATED_AT', deadline,
        onPage: async (rows) => {
          if (!rows.length) return;
          const oldest = rows.reduce((a, x) => (x.createdAt < a ? x.createdAt : a), rows[0].createdAt);
          await dbQuery('UPDATE order_sync SET floor_at = $2 WHERE brand = $1', [brand, oldest]);
        },
      });
      out.stored += r.stored;
      if (r.complete) {
        await dbQuery('UPDATE order_sync SET backfill_done = true WHERE brand = $1', [brand]);
        out.backfillDone = true;
      }
    }
    if (Date.now() < deadline) await attachFirstTouches(brand);
    await dbQuery('UPDATE order_sync SET error = NULL, lease_until = NULL WHERE brand = $1', [brand]);
  } catch (err) {
    out.error = String(err.message || err);
    await dbQuery('UPDATE order_sync SET error = $2, lease_until = NULL WHERE brand = $1', [brand, out.error]).catch(() => {});
  }
  return out;
}

/** Every configured brand at once; one failing or busy brand does not hold up the rest. */
export async function syncAllOrders({ budgetMs = 20000 } = {}) {
  return Promise.all(configuredShopifyBrands().map((b) => syncBrand(b, { budgetMs })));
}

/** Per brand: when it last synced, how far back the copy reaches, and what it holds. */
export async function syncStatus() {
  const { rows } = await dbQuery(
    `SELECT s.brand, s.synced_at, s.floor_at, s.backfill_done, s.error, (s.lease_until > now()) AS running,
            (SELECT to_char(min(day), 'YYYY-MM-DD') FROM order_journeys o WHERE o.brand = s.brand) AS first_day,
            (SELECT count(*)::int FROM order_journeys o WHERE o.brand = s.brand) AS orders
       FROM order_sync s`);
  const touch = {};
  for (const r of rows) {
    touch[r.brand] = await getSetting(touchKey(r.brand)).then((v) => (v ? JSON.parse(v) : null)).catch(() => null);
  }
  return Object.fromEntries(rows.map((r) => [r.brand, {
    syncedAt: r.synced_at, backfillDone: r.backfill_done, running: !!r.running, error: r.error || '',
    firstDay: r.first_day, orders: r.orders,
    // Klaviyo First Touch: connected (a key is set), live (the storefront script has sent one), error.
    firstTouch: touch[r.brand],
  }]));
}

/** True when any brand has never synced, is mid-backfill, or was last synced a while ago. */
export function needsSync(status) {
  return configuredShopifyBrands().some((b) => {
    const s = status[b];
    return !s || !s.syncedAt || !s.backfillDone || Date.now() - new Date(s.syncedAt) > STALE_MS;
  });
}

/**
 * Ask Shopify again for orders older than the copy reaches. For after the apps gain
 * read_all_orders: until then Shopify has nothing older than 60 days to give.
 */
export async function reopenBackfill() {
  await dbQuery('UPDATE order_sync SET backfill_done = false');
}

/** Stored orders for one brand between two shop-local days, newest first. */
export async function storedOrders(brand, from, to) {
  const { rows } = await dbQuery(
    `SELECT order_id::text AS id, name, created_at, to_char(day, 'YYYY-MM-DD') AS day, cancelled,
            total::float8 AS total, refunded::float8 AS refunded, currency, data
       FROM order_journeys WHERE brand = $1 AND day BETWEEN $2 AND $3 ORDER BY created_at DESC`, [brand, from, to]);
  return rows;
}

export async function storedOrder(brand, id) {
  const { rows } = await dbQuery(
    `SELECT order_id::text AS id, name, created_at, to_char(day, 'YYYY-MM-DD') AS day, cancelled,
            total::float8 AS total, refunded::float8 AS refunded, currency, data
       FROM order_journeys WHERE brand = $1 AND order_id = $2`, [brand, id]);
  return rows[0] || null;
}
