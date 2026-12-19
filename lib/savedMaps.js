// Saved maps: pictures emailed to the maps address (mike+maps@wallspoke.com by default,
// MAPS_EMAIL overrides) are kept in Vercel Blob and offered in the Mockups tab as sources,
// beside the store's live products. Wallspoke's maps are made per order, so most never
// become a listing; this is how one saved off the website becomes a lifestyle shot.
//
// - The address is a plus address on a connected brand mailbox, so it needs no new
//   Workspace user, alias or OAuth connection. Ingest leaves that mail alone
//   (listMessageIds in lib/gmail.js excludes it), so it never becomes an inquiry.
// - Only the team can add maps: the sender must be on the Users list (or ADMIN_EMAIL) and
//   Google must have passed the message's DMARC for that sender's domain, or it was sent
//   from the mailbox itself. Anyone can email the address; a From line alone proves nothing.
// - Every message is recorded once (rows keyed on gmail_id + MIME part), accepted or not,
//   so a rejected email is not fetched again every run. A removed map keeps its row with
//   url NULL for the same reason.
// - Checked from the ingest cron (after the response) and when the Mockups tab opens.
import { put, del } from '@vercel/blob';
import sharp from 'sharp';
import { dbQuery } from './db.js';
import { brandForAddress } from './brands.js';
import { listMailboxes } from './gmailAuth.js';
import { mapsAddress, listMapMessageIds, fetchMapMessage } from './gmail.js';
import { findUser } from './users.js';

const PREFIX = 'saved-maps/';
// Pictures smaller than this on both sides are logos and signatures, not maps.
const MIN_EDGE = 400;
const KEEP_TYPES = /^image\/(png|jpe?g|webp)$/;

let ensured = null;
// Created on first use rather than only in db/schema.sql, so a deploy never answers
// "relation does not exist" before someone has run the SQL by hand.
function ensureTable() {
  if (!ensured) {
    ensured = dbQuery(`CREATE TABLE IF NOT EXISTS saved_maps (
      id          SERIAL PRIMARY KEY,
      brand       TEXT NOT NULL,
      title       TEXT,
      url         TEXT,
      width       INT,
      height      INT,
      gmail_id    TEXT NOT NULL,
      part        TEXT NOT NULL DEFAULT '',
      from_email  TEXT,
      note        TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (gmail_id, part)
    )`).catch((err) => { ensured = null; throw err; });
  }
  return ensured;
}

/** Where to email maps, which store they belong to, and the mailbox that receives them. */
export async function mapsInbox() {
  const address = mapsAddress();
  if (!address) return { address: null, brand: null, mailbox: null, connected: false };
  const [local, domain] = address.split('@');
  const base = local.split('+')[0] + '@' + domain;
  const boxes = (await listMailboxes().catch(() => [])).filter(Boolean);
  const mailbox = boxes.find((b) => b.toLowerCase() === base) || null;
  return { address, brand: brandForAddress(address), mailbox, connected: Boolean(mailbox) };
}

/** Saved maps for a store, newest first, plus the latest emails that were turned away. */
export async function listSavedMaps(brand) {
  await ensureTable();
  const { rows } = await dbQuery(
    `SELECT id, title, url, width, height, from_email, created_at FROM saved_maps
      WHERE brand = $1 AND url IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 300`, [brand]);
  const { rows: rejected } = await dbQuery(
    `SELECT from_email, note, created_at FROM saved_maps
      WHERE brand = $1 AND url IS NULL AND note IS NOT NULL AND note <> 'removed'
        AND created_at > now() - interval '7 days' ORDER BY created_at DESC LIMIT 5`, [brand]);
  return { maps: rows, rejected };
}

// Google's verdict on who sent it. Gmail stamps Authentication-Results on mail arriving
// from outside; DMARC passing for the From domain is what makes the From line true.
function dmarcPassed(headers, from) {
  const domain = String(from || '').split('@')[1];
  const ar = String(headers['authentication-results'] || '').toLowerCase();
  return Boolean(domain) && /dmarc=pass/.test(ar) && ar.includes('header.from=' + domain);
}

const cleanTitle = (s) => String(s || '').replace(/^\s*((re|fwd?|fw)\s*:\s*)+/i, '').replace(/\.[a-z0-9]{2,4}$/i, '').trim().slice(0, 120);

async function record(row) {
  await dbQuery(
    `INSERT INTO saved_maps (brand, title, url, width, height, gmail_id, part, from_email, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (gmail_id, part) DO NOTHING`,
    [row.brand, row.title || null, row.url || null, row.width || null, row.height || null,
      row.gmailId, row.part || '', row.from || null, row.note || null]);
}

/**
 * Reads new mail at the maps address and saves its pictures. Cheap when there is nothing
 * new: one Gmail list call and one query. Returns { added, rejected, skipped }.
 */
export async function checkMapsInbox({ timeBudgetMs = 60000 } = {}) {
  const started = Date.now();
  const out = { added: 0, rejected: 0, skipped: 0 };
  const inbox = await mapsInbox();
  if (!inbox.connected || !inbox.brand) return { ...out, inbox };
  await ensureTable();

  const ids = await listMapMessageIds(inbox.address, inbox.mailbox);
  if (!ids.length) return { ...out, inbox };
  const { rows } = await dbQuery('SELECT DISTINCT gmail_id FROM saved_maps WHERE gmail_id = ANY($1)', [ids]);
  const seen = new Set(rows.map((r) => r.gmail_id));

  for (const id of ids.filter((i) => !seen.has(i))) {
    if (Date.now() - started > timeBudgetMs) break; // the next check picks the rest up
    const msg = await fetchMapMessage(id, inbox.mailbox);
    const base = { brand: inbox.brand, gmailId: id, from: msg.from };

    const user = msg.from ? await findUser(msg.from) : null;
    if (!msg.sentByMailbox && !(user && dmarcPassed(msg.headers, msg.from))) {
      await record({ ...base, note: user ? 'Google could not confirm it came from ' + msg.from : msg.from + ' is not on the Users list' });
      out.rejected++;
      continue;
    }

    let kept = 0;
    const pics = msg.images.filter((im) => KEEP_TYPES.test(im.mimeType));
    for (const im of pics) {
      let meta;
      try { meta = await sharp(im.bytes).metadata(); } catch { meta = null; }
      if (!meta || Math.max(meta.width || 0, meta.height || 0) < MIN_EDGE) { out.skipped++; continue; }
      const title = cleanTitle(msg.subject) || cleanTitle(im.filename) || 'Map';
      const ext = im.mimeType === 'image/png' ? 'png' : im.mimeType === 'image/webp' ? 'webp' : 'jpg';
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'map';
      const file = await put(PREFIX + inbox.brand + '/' + slug + '.' + ext, im.bytes,
        { access: 'public', addRandomSuffix: true, contentType: im.mimeType });
      await record({ ...base, part: im.part, title: pics.length > 1 && kept ? title + ' (' + (kept + 1) + ')' : title,
        url: file.url, width: meta.width, height: meta.height });
      kept++;
      out.added++;
    }
    // Nothing usable in it: still recorded, so it is not fetched again.
    if (!kept) await record({ ...base, note: 'No picture in it larger than ' + MIN_EDGE + 'px (PNG, JPEG or WebP)' });
  }
  return { ...out, inbox };
}

/** Removes a saved map's file; the row stays (url NULL) so the email is not saved again. */
export async function removeSavedMap(id, brand) {
  await ensureTable();
  const { rows } = await dbQuery('SELECT url FROM saved_maps WHERE id = $1 AND brand = $2', [Number(id), brand]);
  if (!rows[0]) return;
  await dbQuery("UPDATE saved_maps SET url = NULL, note = 'removed' WHERE id = $1", [Number(id)]);
  if (rows[0].url) await del(rows[0].url).catch((err) => console.error('[savedMaps] delete', err));
}

// Said to the image model with every saved map: the source is the artwork alone, not a
// photo of a framed print like the store's own listing images.
export const MAP_LINE = 'The supplied picture is the map artwork on its own, not a photo of it. Show it printed and framed as described, with every street, label and line of the artwork exactly as supplied, nothing redrawn, cropped or added.';

/** True when `url` is one of our saved maps, so the generate step can say it is bare artwork. */
export function isSavedMapUrl(url) {
  return /\.blob\.vercel-storage\.com\/saved-maps\//.test(String(url || ''));
}
