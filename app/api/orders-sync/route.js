// Daily cron: brings the stored copy of every brand's orders and their visits up to date
// (lib/orderStore.js). The Orders tab also syncs when it opens; this covers the days
// nobody opens it, which matters because Shopify only returns the last 60 days to these
// apps, so an order never copied in that time is gone for good.
//   Vercel Cron: GET /api/orders-sync (same auth as /api/scan)
//   Manual:      POST with header x-ingest-key: <INGEST_SECRET>
import { NextResponse } from 'next/server';
import { syncAllOrders } from '../../../lib/orderStore.js';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function cronAuthorized(req) {
  if (req.headers.get('x-vercel-cron')) return true;
  const secret = process.env.CRON_SECRET;
  return !!(secret && req.headers.get('authorization') === 'Bearer ' + secret);
}

async function run() {
  try { return NextResponse.json({ brands: await syncAllOrders({ budgetMs: 240000 }) }); }
  catch (err) { return NextResponse.json({ error: String(err.message || err) }, { status: 500 }); }
}

export async function GET(req) {
  if (!cronAuthorized(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  return run();
}
export async function POST(req) {
  if (req.headers.get('x-ingest-key') !== process.env.INGEST_SECRET) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  return run();
}
