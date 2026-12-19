// GET /api/gift-cards -> every gift sold in every store: who bought it, who it is for,
//                        when it goes out, whether it went, what is left on it and what
//                        that will cost to make (lib/giftCards.js). Brings the stored copy
//                        of gift orders up to date first when it is a few minutes old.
// GET /api/gift-cards?refresh=1 -> the same, re-reading Shopify regardless.
//
// Owners only, through the `gifts` area, and hidden (404) from everyone else like the
// other screens that show costs. Read-only: nothing here issues, sends, changes or
// disables a gift card.
import { NextResponse } from 'next/server';
import { requireArea } from '../../../lib/access.js';
import { giftDashboard } from '../../../lib/giftCards.js';

export const dynamic = 'force-dynamic';
// The first load copies 60 days of orders per store; after that a load is a few seconds.
export const maxDuration = 300;

export async function GET(req) {
  const gate = await requireArea(req, 'gifts', { hide: true });
  if (gate.error) return gate.error;
  try {
    const force = new URL(req.url).searchParams.get('refresh') === '1';
    return NextResponse.json(await giftDashboard({ force }));
  } catch (err) {
    return NextResponse.json({ error: String(err.message || err) }, { status: 500 });
  }
}
