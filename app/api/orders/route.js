// GET /api/orders                          -> brands and today, for the shared Insights filters
// GET /api/orders?from=YYYY-MM-DD&to=...   -> every stored order in that range per brand, each
//                                             credited to a source, plus where the copy stands
// GET /api/orders?brand=<key>&id=<order>   -> one order in full: every visit behind it
// POST { action: 'backfill' }              -> ask Shopify again for orders older than the copy
//
// Orders are read from Postgres (lib/orderStore.js). A range request first brings the copy
// up to date when it is more than a few minutes old; a first-ever backfill that does not
// fit in that request carries on after the response, and the tab polls until it is done.
// Owner-only through the orders area (lib/roles.js), and 404 to everyone else.
import { NextResponse, after } from 'next/server';
import { requireArea } from '../../../lib/access.js';
import { ordersFor, orderDetail, orderBrands } from '../../../lib/orders.js';
import { syncAllOrders, syncStatus, needsSync, reopenBackfill } from '../../../lib/orderStore.js';
import { todayLocal } from '../../../lib/traffic.js';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// The request waits this long for a sync; the rest of a long backfill runs after it.
const INLINE_MS = 12000;
const BACKGROUND_MS = 240000;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const json = (body, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function GET(req) {
  const gate = await requireArea(req, 'orders', { hide: true });
  if (gate.error) return gate.error;
  const q = req.nextUrl.searchParams;
  const from = q.get('from'), to = q.get('to');
  try {
    if (q.get('id')) {
      if (!/^\d+$/.test(q.get('id'))) return json({ error: 'id must be an order id' }, 400);
      const order = await orderDetail(q.get('brand') || '', q.get('id'));
      return order ? json({ order }) : json({ error: 'No such order stored.' }, 404);
    }
    if (!from && !to) return json({ today: todayLocal(), brands: orderBrands(), rows: [] });
    if (!ISO.test(from || '') || !ISO.test(to || '') || from > to) return json({ error: 'from and to must be dates, from first' }, 400);

    let status = await syncStatus();
    if (needsSync(status)) {
      await syncAllOrders({ budgetMs: INLINE_MS });
      status = await syncStatus();
    }
    const unfinished = Object.values(status).some((s) => !s.backfillDone && !s.error);
    if (unfinished) after(() => syncAllOrders({ budgetMs: BACKGROUND_MS }).catch(() => {}));
    return json({ from, to, sync: status, backfilling: unfinished, brands: await ordersFor(from, to) });
  } catch (err) {
    return json({ error: String(err.message || err) }, 500);
  }
}

export async function POST(req) {
  const gate = await requireArea(req, 'orders', { hide: true });
  if (gate.error) return gate.error;
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action !== 'backfill') return json({ error: 'Unknown action.' }, 400);
    await reopenBackfill();
    after(() => syncAllOrders({ budgetMs: BACKGROUND_MS }).catch(() => {}));
    return json({ ok: true });
  } catch (err) {
    return json({ error: String(err.message || err) }, 500);
  }
}
