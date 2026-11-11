// POST /api/mockups -> lifestyle product images, split into steps so no single request
// has to carry a whole batch. The split is for progress and blast radius, not for a time
// limit: this account is on Pro, where functions get 300s by default and up to 800s.
//
//   { action: 'list', brand }                   active products for one store, each with
//                                               its Printify mockups per colour when the
//                                               store is on Printify (lib/printifyMockups.js)
//   { action: 'generate', brand, imageUrl, product?, ... } exactly one image, returned as
//                                                base64 and saved to Drafts (lib/drafts.js)
//
// A batch of five is five 'generate' calls from the client, not one call that loops.
// Same reason the kids builder is split: one slow or failed image cannot take the rest
// with it, results appear as they land, and no single request grows toward the limit.
// The client sends variationIndex; the variation text itself is resolved here so the
// list stays in one place and the response can echo back what was actually used.
//   { action: 'attach', brand, productId, b64, main } push an approved image onto the
//                                                product; main moves it to the front
//   { action: 'make-main', brand, productId, mediaId } front an image already attached
//   { action: 'suggest-scene', brand, product, current, previous, theme } Claude writes a
//                                                new scene, inside the theme if one is given
//   { action: 'attach-meta', brand, b64 }        push it into the Meta ad image library
//   { action: 'attach-canva', brand, b64 }       upload it to the brand's Canva folder
//   { action: 'save-scene', brand, scene }       store that brand's scene direction
//   { action: 'maps', brand, check }             saved maps emailed in (lib/savedMaps.js);
//                                                check reads the maps inbox first
//   { action: 'map-remove', brand, id }          drop a saved map
//
// "Send everywhere" is the client calling attach (as the main image), attach-meta and
// attach-canva in turn rather than a combined action, so a half-success reports which
// half, and each destination keeps its own error.
//
// Every generated image is saved to Drafts as it is made (Vercel Blob plus a
// creative_drafts row), so work survives the tab. Nothing reaches a store or Meta without
// a click: the review step stays, it just no longer forgets.
import { NextResponse, after } from 'next/server';
import { requireArea } from '../../../lib/access.js';
import { BRANDS, creativeBrands } from '../../../lib/brands.js';
import { locateDesign } from '../../../lib/designBox.js';
import { listActiveProducts, addProductImage, setProductMainImage } from '../../../lib/shopify.js';
import { printifyMockupIndex, mockupsFor, shotOf } from '../../../lib/printifyMockups.js';
import {
  generateMockup, sceneFor, defaultScene, saveScene, suggestScene, variationsFor, notesFor, SIZES, sideLine,
} from '../../../lib/mockups.js';
import { uploadAdImage, metaAccountFor } from '../../../lib/meta.js';
import { saveMockupDraft, getDraft, saveDraft } from '../../../lib/drafts.js';
import { checkMockup } from '../../../lib/mockupCheck.js';
import { uploadToCanva, canvaStatus } from '../../../lib/canva.js';
import { mapsInbox, listSavedMaps, checkMapsInbox, removeSavedMap, isSavedMapUrl, MAP_LINE } from '../../../lib/savedMaps.js';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// How many shots one batch may ask for. Not a technical ceiling, since each image is its
// own request: it is a spending guard, because the button spends real money per image.
const MAX_BATCH = 6;
// How many products one run may hold. Same kind of guard: ten products at six shots each
// is already sixty paid images from one button.
const MAX_PRODUCTS = 10;

function checkBrand(brand) {
  if (!brand || !creativeBrands().includes(brand)) {
    throw new Error('Unknown or unconfigured brand: ' + brand);
  }
  return brand;
}

// GET /api/mockups -> which stores can be used, and their current scene direction, so
// the tab can render before anything is picked.
export async function GET(req) {
  const gate = await requireArea(req, 'mockups');
  if (gate.error) return gate.error;
  const brands = creativeBrands();
  const scenes = {};
  const defaults = {};
  const variations = {};
  const notes = {};
  const meta = {};
  for (const b of brands) {
    scenes[b] = await sceneFor(b);
    defaults[b] = defaultScene(b);
    variations[b] = variationsFor(b, MAX_BATCH);
    notes[b] = await notesFor(b);
    // Surfaced so the tab can show which advertiser it is about to push into. The
    // account names in this business do not match the brand keys, so "configured" on
    // its own would not tell you whether it is configured *correctly*.
    //
    // Reported independently of the token on purpose. Gating this on META_ACCESS_TOKEN
    // made a missing token look like a missing ad account, which sends you to fix the
    // wrong thing. Two facts, two fields.
    meta[b] = metaAccountFor(b);
  }
  return NextResponse.json({
    brands: brands.map((b) => ({ key: b, name: BRANDS[b].name })),
    scenes,
    defaults,
    variations,
    notes,
    maxBatch: MAX_BATCH,
    maxProducts: MAX_PRODUCTS,
    meta,
    metaToken: Boolean(process.env.META_ACCESS_TOKEN),
    canva: await canvaStatus().catch(() => ({ configured: false, connected: false })),
    sizes: Object.keys(SIZES),
    ready: Boolean(process.env.OPENAI_API_KEY),
  });
}

export async function POST(req) {
  const gate = await requireArea(req, 'mockups');
  if (gate.error) return gate.error;
  try {
    const body = await req.json();

    if (body.action === 'list') {
      const brand = checkBrand(body.brand);
      const [products, index] = await Promise.all([
        listActiveProducts(brand),
        printifyMockupIndex(brand, { force: Boolean(body.refresh), staleOk: true }).catch((err) => { console.error('[mockups] printify', err); return null; }),
      ]);
      // An expired copy is used now and re-swept after the response, so opening the tab
      // never waits on Printify's catalog.
      if (index && index.stale) after(() => printifyMockupIndex(brand, { force: true }).catch((err) => console.error('[mockups] printify refresh', err)));
      // The original Printify mockup (default colour) becomes the generation source, with
      // every colour offered; the Shopify image is kept as the fallback.
      const out = products.map((p) => {
        const m = mockupsFor(index, p.skus);
        if (!m) return { ...p, colors: [], source: 'shopify' };
        // The back design leads where there is one (shotOf).
        const shot = shotOf(m);
        return { ...p, shopifyImage: p.image, image: shot.image, color: shot.color, side: shot.hasBack ? shot.side : null, colors: m.colors, back: m.back, hasBack: shot.hasBack, source: 'printify' };
      });
      return NextResponse.json({ products: out, printify: index ? { at: index.at, matched: out.filter((p) => p.source === 'printify').length } : null });
    }

    if (body.action === 'generate') {
      const brand = checkBrand(body.brand);
      const idx = Number(body.variationIndex);
      const variation = Number.isInteger(idx) && idx >= 0
        ? variationsFor(brand, idx + 1)[idx]
        : null;
      const result = await generateMockup({
        brand,
        imageUrl: body.imageUrl,
        scene: body.scene,
        notes: [body.notes, sideLine(body.side), isSavedMapUrl(body.imageUrl) ? MAP_LINE : ''].filter(Boolean).join(' '),
        size: body.size,
        quality: body.quality,
        variation,
        spend: { by: gate.access.email },
      });
      // Saved to Drafts. A failure here never loses the image: the client still has it.
      let draft = null;
      try {
        draft = await saveMockupDraft({ brand, product: body.product || {}, b64: result.b64, sourceImage: body.imageUrl,
          scene: body.scene, result, by: gate.access.email, extra: ['front', 'back'].includes(body.side) ? { side: body.side } : {} });
      } catch (err) {
        console.error('[mockups] draft save', err);
      }
      // The same print check as batches (lib/mockupCheck.js), after answering so the tab
      // never waits on it; the verdict lands on the draft.
      if (draft) {
        after(async () => {
          const check = await checkMockup({ source: body.imageUrl, result: result.b64 });
          const d = check && await getDraft(draft.id);
          if (d) await saveDraft({ id: d.id, source: { ...d.source, check } });
        });
      }
      return NextResponse.json({ ...result, draft: draft ? { id: draft.id, url: draft.output.url } : null });
    }

    // Where the design sits in a result, for the tab's square and 4:5 crops around it.
    if (body.action === 'locate') {
      if (!body.b64) throw new Error('No image to look at.');
      return NextResponse.json({ box: await locateDesign(body.b64) });
    }

    // A finished shot (cropped around the design and/or with a look) kept as its own draft,
    // next to the original the generate step already saved.
    if (body.action === 'save-finished') {
      const brand = checkBrand(body.brand);
      if (!body.b64) throw new Error('No image to save.');
      const f = body.finish || {};
      const draft = await saveMockupDraft({ brand, product: body.product || {}, b64: body.b64, sourceImage: body.imageUrl,
        scene: body.scene, result: { prompt: body.prompt, variation: body.variation }, by: gate.access.email,
        extra: { finish: { crop: String(f.crop || ''), look: String(f.look || ''), strength: Number(f.strength) || 0 }, ...(body.fromDraft ? { fromDraft: Number(body.fromDraft) } : {}) } });
      return NextResponse.json({ draft: { id: draft.id, url: draft.output.url } });
    }

    if (body.action === 'attach') {
      const brand = checkBrand(body.brand);
      if (!body.productId) throw new Error('No product to attach to.');
      if (!body.b64) throw new Error('No image to attach.');
      const media = await addProductImage(brand, body.productId, body.b64, body.alt, { main: Boolean(body.main) });
      return NextResponse.json(media);
    }

    // For a shot that is already on the product as a secondary image: move it rather
    // than upload it a second time.
    if (body.action === 'make-main') {
      const brand = checkBrand(body.brand);
      if (!body.productId || !body.mediaId) throw new Error('No product image to move.');
      await setProductMainImage(brand, body.productId, body.mediaId);
      return NextResponse.json({ id: body.mediaId, main: true });
    }

    if (body.action === 'suggest-scene') {
      const brand = checkBrand(body.brand);
      const p = body.product || {};
      const scene = await suggestScene({
        brand,
        // Only the fields the prompt uses, so the client cannot steer it with anything else.
        product: { title: p.title, productType: p.productType, image: p.image },
        current: body.current,
        previous: Array.isArray(body.previous) ? body.previous : [],
        theme: typeof body.theme === 'string' ? body.theme : '',
        presentation: typeof body.presentation === 'string' ? body.presentation : '',
      });
      return NextResponse.json({ scene });
    }

    if (body.action === 'attach-meta') {
      const brand = checkBrand(body.brand);
      if (!body.b64) throw new Error('No image to send.');
      // Brand-prefixed here rather than client side, so it holds however it is called.
      // Two brands can share one ad account, and in a shared library the product handle
      // alone does not say which store an asset came from.
      const name = brand + '-' + (body.name || 'lifestyle.png');
      const image = await uploadAdImage(brand, body.b64, name);
      return NextResponse.json(image);
    }

    if (body.action === 'attach-canva') {
      const brand = checkBrand(body.brand);
      if (!body.b64) throw new Error('No image to send.');
      // Brand-prefixed for the same reason as Meta: one Canva account holds all three.
      const name = brand + '-' + (body.name || 'lifestyle.png');
      return NextResponse.json(await uploadToCanva(brand, body.b64, name));
    }

    if (body.action === 'maps') {
      const brand = checkBrand(body.brand);
      const inbox = await mapsInbox();
      let check = null;
      if (body.check && inbox.brand === brand) {
        check = await checkMapsInbox({ timeBudgetMs: 45000 }).catch((err) => ({ error: String(err.message || err) }));
      }
      const { maps, rejected } = await listSavedMaps(brand);
      return NextResponse.json({
        inbox: inbox.brand === brand ? { address: inbox.address, mailbox: inbox.mailbox, connected: inbox.connected } : null,
        maps, rejected, check: check && { added: check.added || 0, rejected: check.rejected || 0, error: check.error || null },
      });
    }

    if (body.action === 'map-remove') {
      await removeSavedMap(body.id, checkBrand(body.brand));
      return NextResponse.json({ ok: true });
    }

    if (body.action === 'save-scene') {
      const brand = checkBrand(body.brand);
      await saveScene(brand, body.scene);
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'unknown action' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: String(err.message || err) }, { status: 500 });
  }
}
