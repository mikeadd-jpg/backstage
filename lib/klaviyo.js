// Klaviyo, read-only, for the Email tab: how many people each brand can email, how that
// number moves, and how each flow performs. Every brand is its own Klaviyo account with
// its own private key, <BRAND>_KLAVIYO_API_KEY, scoped read-only (accounts, segments,
// metrics, flows). Nothing here writes to Klaviyo.
//
// Three facts about the API shape everything below:
//   - The flow report allows 2 requests a minute and 225 a day per account. Every answer
//     is cached in Postgres (klaviyo_cache), and when Klaviyo refuses, a stale copy is
//     served rather than an error.
//   - Klaviyo answers "how many subscribers now" but keeps no history of that number, so
//     growth over time is built from the subscribe and unsubscribe events, and the count
//     itself is written down daily (email_list_snapshots) from the day this shipped.
//   - Metric aggregates take at most one year per query and read their datetime filter as
//     UTC, with `timezone` deciding only the bucketing. Ranges are therefore chunked and
//     passed as the UTC instant of each local midnight.
import { BRANDS, OPS_BRANDS } from './brands.js';
import { getKlaviyoCache, putKlaviyoCache, upsertListSnapshot } from './db.js';

const BASE = 'https://a.klaviyo.com/api';
const REVISION = process.env.KLAVIYO_REVISION || '2026-07-15';

const HOUR = 60 * 60 * 1000;
const META_TTL = 24 * HOUR;     // account timezone, segment and metric ids barely change
const COUNT_TTL = HOUR;
const GROWTH_TTL = HOUR;
const GROWTH_DAYS = 730;        // enough for the Year preset's comparison with last year
const MAX_FLOW_DAYS = 365;      // Klaviyo's own ceiling for one report

// Consent events. A profile can also stop being emailable by bouncing or being suppressed,
// which these do not count, so the live total is the authority and these are the motion.
const SUBSCRIBED = 'Subscribed to Email Marketing';
const UNSUBSCRIBED = 'Unsubscribed from Email Marketing';

export function klaviyoKey(brand) {
  return process.env[brand.toUpperCase() + '_KLAVIYO_API_KEY'] || null;
}

/** Brand keys in BRANDS order, each with whether a key is configured. */
export function klaviyoBrands() {
  return OPS_BRANDS.map((key) => ({ key, name: BRANDS[key].name, configured: !!klaviyoKey(key) }));
}

class KlaviyoError extends Error {
  constructor(message, { status, retryAfter } = {}) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Klaviyo's per-second burst limits (1/s on accounts and segment counts, 3/s on metric
// aggregates) refuse with a Retry-After of a second or two. Those are waited out here, a
// few times. A long wait means the per-minute or daily limit, which is not worth holding
// a request open for: that one is thrown, and cached() falls back to a stale copy.
const MAX_INLINE_WAIT_S = 10;
const MAX_TRIES = 4;

async function kfetch(brand, path, opts = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await kfetchOnce(brand, path, opts);
    } catch (err) {
      if (err.status !== 429 || attempt >= MAX_TRIES || err.retryAfter > MAX_INLINE_WAIT_S) throw err;
      await sleep(Math.max(1, err.retryAfter) * 1000 + Math.random() * 400);
    }
  }
}

async function kfetchOnce(brand, path, { method = 'GET', body } = {}) {
  const key = klaviyoKey(brand);
  if (!key) throw new KlaviyoError(`${brand.toUpperCase()}_KLAVIYO_API_KEY is not set`);
  const res = await fetch(path.startsWith('http') ? path : BASE + path, {
    method,
    headers: {
      Authorization: 'Klaviyo-API-Key ' + key,
      revision: REVISION,
      accept: 'application/vnd.api+json',
      ...(body ? { 'content-type': 'application/vnd.api+json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (res.ok) return res.json();

  const text = await res.text();
  let detail = text.slice(0, 300);
  try { detail = JSON.parse(text).errors?.map((e) => e.detail || e.title).join('; ') || detail; } catch { /* not JSON */ }
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after')) || 60;
    throw new KlaviyoError(`Klaviyo is rate limiting this account; try again in ${retryAfter}s.`, { status: 429, retryAfter });
  }
  if (res.status === 401) throw new KlaviyoError('Klaviyo rejected the API key. Check ' + brand.toUpperCase() + '_KLAVIYO_API_KEY.', { status: 401 });
  if (res.status === 403) throw new KlaviyoError('The Klaviyo key is missing a read scope (needs accounts, segments, metrics and flows read): ' + detail, { status: 403 });
  throw new KlaviyoError(`Klaviyo ${res.status}: ${detail}`, { status: res.status });
}

/** Every page of a GET list endpoint. */
async function kfetchAll(brand, path, maxPages = 30) {
  const out = [];
  let next = path;
  for (let i = 0; next && i < maxPages; i++) {
    const page = await kfetch(brand, next);
    out.push(...(page.data || []));
    next = page.links && page.links.next;
  }
  return out;
}

// One load per key at a time within an instance. The tab's list and flow requests arrive
// together and both need the same account metadata; without this they fetched it twice
// in the same second and Klaviyo's 1/s limit refused the second.
const inflight = new Map();

/** Fresh cache value, or run `load` and store it. Rate-limited loads fall back to stale. */
function cached(key, ttl, load) {
  if (inflight.has(key)) return inflight.get(key);
  const p = cachedOnce(key, ttl, load).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function cachedOnce(key, ttl, load) {
  const hit = await getKlaviyoCache(key).catch(() => null);
  if (hit && Date.now() - new Date(hit.fetchedAt).getTime() < ttl) return { data: hit.data, fetchedAt: hit.fetchedAt };
  try {
    const data = await load();
    await putKlaviyoCache(key, data).catch(() => {});
    return { data, fetchedAt: new Date().toISOString() };
  } catch (err) {
    if (hit) return { data: hit.data, fetchedAt: hit.fetchedAt, stale: true, staleReason: err.message };
    throw err;
  }
}

// ----- dates in the account's own timezone -----

function tzOffsetMs(tz, utcMs) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utcMs;
}
/** The UTC instant of local midnight starting `iso` (YYYY-MM-DD) in `tz`. */
function localMidnight(iso, tz) {
  const guess = Date.parse(iso + 'T00:00:00Z');
  let t = guess - tzOffsetMs(tz, guess);
  t = guess - tzOffsetMs(tz, t);   // second pass settles DST edges
  return new Date(t);
}
export function localToday(tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function localDate(utcIso, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(utcIso));
}
function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function daysBetween(from, to) {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1;
}
const noMillis = (d) => d.toISOString().replace(/\.\d{3}Z$/, '');

// ----- account metadata: timezone, the subscriber segment, metric ids -----

/**
 * The segment that defines the list: a single condition on email marketing consent. The
 * count is every emailable profile, i.e. "can receive email marketing" with subscription =
 * any (Klaviyo's usual "All Emailable Profiles"), which includes people who never opted in
 * but may still be emailed. That is the owner's chosen definition, the same in every brand.
 * A subscribed-only segment is used only if no emailable one exists, and the tab says so.
 * <BRAND>_KLAVIYO_SEGMENT_ID overrides the search.
 */
function consentKind(seg) {
  const groups = seg.attributes?.definition?.condition_groups || [];
  if (groups.length !== 1 || groups[0].conditions?.length !== 1) return null;
  const c = groups[0].conditions[0];
  if (c.type !== 'profile-marketing-consent' || c.consent?.channel !== 'email' || c.consent?.can_receive_marketing !== true) return null;
  const sub = c.consent?.consent_status?.subscription;
  if (c.consent?.consent_status?.filters) return null;
  return sub === 'subscribed' ? 'subscribed' : sub === 'any' ? 'emailable' : null;
}

async function accountMeta(brand) {
  return cached('meta:' + brand, META_TTL, async () => {
    const [account, metrics] = await Promise.all([
      kfetch(brand, '/accounts?fields[account]=timezone'),
      kfetchAll(brand, '/metrics?fields[metric]=name,integration'),
    ]);
    const tz = account.data?.[0]?.attributes?.timezone || 'America/New_York';

    const byName = (name, integration) => {
      const all = metrics.filter((m) => m.attributes?.name === name);
      return (all.find((m) => !integration || m.attributes?.integration?.key === integration) || all[0] || {}).id || null;
    };

    let segment = null;
    const override = process.env[brand.toUpperCase() + '_KLAVIYO_SEGMENT_ID'];
    if (override) {
      const s = await kfetch(brand, `/segments/${override}?fields[segment]=name,definition`);
      segment = { id: s.data.id, name: s.data.attributes.name, kind: consentKind(s.data) || 'custom' };
    } else {
      const segs = await kfetchAll(brand, '/segments?fields[segment]=name,definition,is_active');
      const found = segs
        .filter((s) => s.attributes?.is_active !== false)
        .map((s) => ({ id: s.id, name: s.attributes.name, kind: consentKind(s) }))
        .filter((s) => s.kind);
      segment = found.find((s) => s.kind === 'emailable') || found.find((s) => s.kind === 'subscribed') || null;
    }

    return {
      tz,
      segment,
      metrics: {
        subscribed: byName(SUBSCRIBED),
        unsubscribed: byName(UNSUBSCRIBED),
        placedOrder: byName('Placed Order', 'shopify'),
      },
    };
  });
}

// ----- subscribers: the live count, and the daily motion -----

async function subscriberCount(brand, meta) {
  if (!meta.segment) return null;
  const res = await cached('count:' + brand, COUNT_TTL, async () => {
    const s = await kfetch(brand, `/segments/${meta.segment.id}?additional-fields[segment]=profile_count&fields[segment]=name`);
    return { count: s.data.attributes.profile_count };
  });
  // Written on every read, so the history fills in even on days the cron misses.
  if (!res.stale && res.data.count != null) {
    await upsertListSnapshot(brand, localToday(meta.tz), res.data.count, meta.segment.id).catch(() => {});
  }
  return res;
}

/** Daily counts of one metric over [from, to] local, chunked under Klaviyo's 1 year cap. */
async function dailyCounts(brand, metricId, from, to, tz) {
  const out = {};
  if (!metricId) return out;
  for (let start = from; start <= to; start = addDays(start, 360)) {
    const end = [addDays(start, 359), to].sort()[0];
    const res = await kfetch(brand, '/metric-aggregates', {
      method: 'POST',
      body: { data: { type: 'metric-aggregate', attributes: {
        metric_id: metricId, measurements: ['count'], interval: 'day', timezone: tz,
        filter: [
          `greater-or-equal(datetime,${noMillis(localMidnight(start, tz))})`,
          `less-than(datetime,${noMillis(localMidnight(addDays(end, 1), tz))})`,
        ],
      } } },
    });
    const a = res.data.attributes;
    const counts = (a.data && a.data[0] && a.data[0].measurements.count) || [];
    a.dates.forEach((d, i) => {
      const day = localDate(d, tz);
      if (day >= start && day <= end) out[day] = (out[day] || 0) + (counts[i] || 0);
    });
  }
  return out;
}

async function growth(brand, meta) {
  const to = localToday(meta.tz);
  const from = addDays(to, -(GROWTH_DAYS - 1));
  return cached('growth:' + brand, GROWTH_TTL, async () => {
    const [subs, unsubs] = [
      await dailyCounts(brand, meta.metrics.subscribed, from, to, meta.tz),
      await dailyCounts(brand, meta.metrics.unsubscribed, from, to, meta.tz),
    ];
    const days = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (subs[d] || unsubs[d]) days.push({ date: d, subscribed: subs[d] || 0, unsubscribed: unsubs[d] || 0 });
    }
    return { from, to, days };
  });
}

/** Everything the list half of the tab needs for one brand. Errors are in-band. */
export async function brandList(brand) {
  const name = BRANDS[brand].name;
  if (!klaviyoKey(brand)) return { key: brand, name, configured: false };
  try {
    const meta = (await accountMeta(brand)).data;
    const [count, g] = await Promise.all([subscriberCount(brand, meta), growth(brand, meta)]);
    return {
      key: brand, name, configured: true, tz: meta.tz,
      segment: meta.segment,
      subscribers: count ? count.data.count : null,
      countAt: count ? count.fetchedAt : null,
      growthFrom: g.data.from,
      days: g.data.days,
      missingMetrics: [!meta.metrics.subscribed && SUBSCRIBED, !meta.metrics.unsubscribed && UNSUBSCRIBED].filter(Boolean),
      stale: !!((count && count.stale) || g.stale),
    };
  } catch (err) {
    return { key: brand, name, configured: true, error: err.message };
  }
}

/** Record today's count for every configured brand. Run daily by /api/email-snapshot. */
export async function snapshotAll() {
  const out = [];
  for (const b of klaviyoBrands().filter((x) => x.configured)) {
    try {
      const meta = (await accountMeta(b.key)).data;
      const c = await subscriberCount(b.key, meta);
      out.push({ brand: b.key, subscribers: c ? c.data.count : null, segment: meta.segment && meta.segment.name });
    } catch (err) {
      out.push({ brand: b.key, error: err.message });
    }
  }
  return out;
}

// ----- flows -----

// Counts only; every rate is computed after summing, so a flow's rate is weighted by its
// messages the way Klaviyo's own flow overview is.
const FLOW_STATS = ['recipients', 'delivered', 'opens_unique', 'clicks_unique', 'conversions', 'conversion_uniques',
  'conversion_value', 'unsubscribe_uniques', 'bounced', 'spam_complaints'];
const STRUCTURE_TTL = 6 * HOUR;

function blankStats() {
  return Object.fromEntries(FLOW_STATS.map((k) => [k, 0]));
}
function addStats(into, s) {
  for (const k of FLOW_STATS) into[k] += Number(s[k]) || 0;
}

const UNIT_MIN = { minutes: 1, hours: 60, days: 1440, weeks: 10080 };

/**
 * Each flow's messages in the order a person meets them, walked from the flow's first
 * action along its links (a split's "yes" path before its "no" path), with the delay
 * since entry and whether the message is an entry message: the first send on its path.
 * Everyone who enters a flow and is not skipped gets exactly one entry message, so their
 * recipients are the flow's people, where summing every message counts a person once per
 * email. Klaviyo exposes neither flow entries nor skips through its API.
 */
async function flowStructure(brand) {
  return cached('flowdefs:' + brand, STRUCTURE_TTL, async () => {
    const out = {};
    let next = '/flows?fields[flow]=name,status,archived,trigger_type&include=flow-actions';
    for (let i = 0; next && i < 30; i++) {
      const page = await kfetch(brand, next);
      const actions = new Map((page.included || []).filter((x) => x.type === 'flow-action').map((a) => [a.id, a]));
      for (const f of page.data || []) {
        const ids = (f.relationships?.['flow-actions']?.data || []).map((r) => r.id).filter((id) => actions.has(id));
        const def = (id) => actions.get(id)?.attributes?.definition || {};
        const linksOf = (d) => [d.links?.next, d.links?.next_if_true, d.links?.next_if_false].filter(Boolean).map(String);
        const pointed = new Set(ids.flatMap((id) => linksOf(def(id))));
        const roots = ids.filter((id) => !pointed.has(id));
        const order = [];
        const seen = new Set();
        const walk = (id, delay, sentBefore) => {
          if (!id || seen.has(id) || !actions.has(id)) return;
          seen.add(id);
          const d = def(id);
          if (d.type === 'time-delay') delay += (Number(d.data?.value) || 0) * (UNIT_MIN[d.data?.unit] || 0);
          const msg = d.data?.message;
          if (msg && msg.id) {
            order.push({ id: msg.id, delayMinutes: delay, entry: !sentBefore });
            sentBefore = true;
          }
          for (const n of linksOf(d)) walk(n, delay, sentBefore);
        };
        roots.forEach((r) => walk(r, 0, false));
        out[f.id] = {
          name: f.attributes?.name, status: f.attributes?.archived ? 'archived' : (f.attributes?.status || 'unknown'),
          trigger: f.attributes?.trigger_type || null, order,
        };
      }
      next = page.links && page.links.next;
    }
    return out;
  });
}

/** The raw per-message report for [from, to], cached; one Klaviyo call (2 a minute). */
async function flowReport(brand, meta, from, to) {
  const ttl = to >= localToday(meta.tz) ? HOUR : 7 * 24 * HOUR;  // past ranges never change
  return cached(`flowrep:${brand}:${from}:${to}`, ttl, async () => {
    const report = await kfetch(brand, '/flow-values-reports', {
      method: 'POST',
      body: { data: { type: 'flow-values-report', attributes: {
        statistics: FLOW_STATS,
        timeframe: { start: localMidnight(from, meta.tz).toISOString(), end: localMidnight(addDays(to, 1), meta.tz).toISOString() },
        conversion_metric_id: meta.metrics.placedOrder,
        group_by: ['flow_id', 'flow_name', 'flow_message_id', 'flow_message_name', 'send_channel'],
      } } },
    });
    return {
      rows: (report.data.attributes.results || []).map((r) => ({ g: r.groupings, s: r.statistics })),
      truncated: !!(report.links && report.links.next),
    };
  });
}

/**
 * Flow performance for [from, to] (local dates, inclusive), one entry per flow with its
 * messages in send order. Attribution and uniqueness are Klaviyo's, by send date, so the
 * numbers match the flow pages in Klaviyo for the same dates. `people` is the recipients
 * of the flow's entry messages (see flowStructure).
 */
export async function brandFlows(brand, from, to) {
  const name = BRANDS[brand].name;
  if (!klaviyoKey(brand)) return { key: brand, name, configured: false };
  try {
    const meta = (await accountMeta(brand)).data;
    if (!meta.metrics.placedOrder) return { key: brand, name, configured: true, error: 'No Placed Order metric in this Klaviyo account, so flows have nothing to convert on.' };

    let clampedFrom = from;
    if (daysBetween(from, to) > MAX_FLOW_DAYS) clampedFrom = addDays(to, -(MAX_FLOW_DAYS - 1));
    const rep = await flowReport(brand, meta, clampedFrom, to);
    // Structure is a nicety (order, delays, people); without it the numbers still stand.
    const structure = await flowStructure(brand).then((r) => r.data).catch(() => ({}));

    const byFlow = new Map();
    for (const { g, s } of rep.data.rows) {
      let f = byFlow.get(g.flow_id);
      if (!f) {
        const st = structure[g.flow_id] || {};
        f = { id: g.flow_id, name: g.flow_name || st.name || g.flow_id, status: st.status || 'unknown', trigger: st.trigger || null,
          ...blankStats(), messages: [] };
        byFlow.set(g.flow_id, f);
      }
      const m = { id: g.flow_message_id, name: g.flow_message_name || g.flow_message_id, channel: g.send_channel, ...blankStats() };
      addStats(m, s);
      addStats(f, s);
      f.messages.push(m);
    }

    for (const f of byFlow.values()) {
      const order = (structure[f.id] && structure[f.id].order) || [];
      const pos = new Map(order.map((o, i) => [o.id, { ...o, step: i + 1 }]));
      // The report has one row per message and channel; merge any duplicates by id.
      const merged = new Map();
      for (const m of f.messages) {
        const had = merged.get(m.id);
        if (had) addStats(had, m); else merged.set(m.id, m);
      }
      f.messages = [...merged.values()].map((m) => {
        const p = pos.get(m.id);
        return { ...m, step: p ? p.step : null, delayMinutes: p ? p.delayMinutes : null, entry: p ? p.entry : false, inFlow: !!p };
      }).sort((a, b) => (a.step ?? 1e9) - (b.step ?? 1e9));
      // Nobody gets the same message twice per entry, so the busiest message is a floor for
      // people. It wins when the first email was off or replaced for part of the range
      // (PopPunks' Abandoned Checkout: email 1 sent 2, email 2 sent 8) or there is no
      // structure, e.g. a deleted flow.
      const entrySum = f.messages.filter((m) => m.entry).reduce((n, m) => n + m.recipients, 0);
      const busiest = Math.max(0, ...f.messages.map((m) => m.recipients));
      f.people = Math.max(entrySum, busiest);
      f.peopleExact = entrySum >= busiest;
    }

    return {
      key: brand, name, configured: true, from: clampedFrom, to, clamped: clampedFrom !== from,
      flows: [...byFlow.values()], truncated: rep.data.truncated, fetchedAt: rep.fetchedAt, stale: !!rep.stale,
    };
  } catch (err) {
    if (err.status === 429) return { key: brand, name, configured: true, rateLimited: true, retryAfter: err.retryAfter };
    return { key: brand, name, configured: true, error: err.message };
  }
}

// ----- campaigns -----

/** List and segment names by id, so a campaign can say who it went to. */
async function audienceNames(brand) {
  return cached('audiences:' + brand, META_TTL, async () => {
    const [lists, segs] = [
      await kfetchAll(brand, '/lists?fields[list]=name'),
      await kfetchAll(brand, '/segments?fields[segment]=name'),
    ];
    return Object.fromEntries([...lists, ...segs].map((x) => [x.id, x.attributes?.name || x.id]));
  });
}

/**
 * Name, send time and audiences for exactly the campaigns a report returned. The report
 * carries ids only; Klaviyo's campaign list needs a channel filter, so ids are asked for
 * per channel, 50 to a request to keep the URL sane.
 */
async function campaignDetails(brand, idsByChannel) {
  const out = {};
  for (const [channel, ids] of Object.entries(idsByChannel)) {
    for (let i = 0; i < ids.length; i += 50) {
      const list = ids.slice(i, i + 50).map((id) => `"${id}"`).join(',');
      const filter = encodeURIComponent(`and(equals(messages.channel,'${channel}'),any(id,[${list}]))`);
      const rows = await kfetchAll(brand, `/campaigns?filter=${filter}&fields[campaign]=name,status,send_time,scheduled_at,audiences`);
      for (const c of rows) {
        const a = c.attributes || {};
        out[c.id] = { name: a.name, status: a.status, sendTime: a.send_time || a.scheduled_at || null,
          included: a.audiences?.included || [], excluded: a.audiences?.excluded || [] };
      }
    }
  }
  return out;
}

/**
 * Campaign performance for [from, to] (local dates, inclusive), by send date, one entry
 * per campaign. Same counts as flows, and the same rules: one Klaviyo report per range,
 * cached, 2 a minute per account (a separate allowance from the flow report).
 */
export async function brandCampaigns(brand, from, to) {
  const name = BRANDS[brand].name;
  if (!klaviyoKey(brand)) return { key: brand, name, configured: false };
  try {
    const meta = (await accountMeta(brand)).data;
    if (!meta.metrics.placedOrder) return { key: brand, name, configured: true, error: 'No Placed Order metric in this Klaviyo account, so campaigns have nothing to convert on.' };

    let clampedFrom = from;
    if (daysBetween(from, to) > MAX_FLOW_DAYS) clampedFrom = addDays(to, -(MAX_FLOW_DAYS - 1));
    const ttl = to >= localToday(meta.tz) ? HOUR : 7 * 24 * HOUR;
    const rep = await cached(`camprep:${brand}:${clampedFrom}:${to}`, ttl, async () => {
      const report = await kfetch(brand, '/campaign-values-reports', {
        method: 'POST',
        body: { data: { type: 'campaign-values-report', attributes: {
          statistics: FLOW_STATS,
          timeframe: { start: localMidnight(clampedFrom, meta.tz).toISOString(), end: localMidnight(addDays(to, 1), meta.tz).toISOString() },
          conversion_metric_id: meta.metrics.placedOrder,
          group_by: ['campaign_id', 'campaign_message_id', 'send_channel'],
        } } },
      });
      return {
        rows: (report.data.attributes.results || []).map((r) => ({ g: r.groupings, s: r.statistics })),
        truncated: !!(report.links && report.links.next),
      };
    });

    // Names and audiences are a nicety; the numbers stand without them.
    const idsByChannel = {};
    for (const { g } of rep.data.rows) {
      const ch = ['email', 'sms', 'mobile_push'].includes(g.send_channel) ? g.send_channel : 'email';
      (idsByChannel[ch] = idsByChannel[ch] || new Set()).add(g.campaign_id);
    }
    for (const ch of Object.keys(idsByChannel)) idsByChannel[ch] = [...idsByChannel[ch]].sort();
    const [details, audiences] = await Promise.all([
      cached(`campdetail:${brand}:${clampedFrom}:${to}`, ttl, () => campaignDetails(brand, idsByChannel)).then((r) => r.data).catch(() => ({})),
      audienceNames(brand).then((r) => r.data).catch(() => ({})),
    ]);
    const label = (ids) => ids.map((id) => audiences[id] || id);

    const byCampaign = new Map();
    for (const { g, s } of rep.data.rows) {
      let c = byCampaign.get(g.campaign_id);
      if (!c) {
        const d = details[g.campaign_id] || {};
        c = { id: g.campaign_id, name: d.name || g.campaign_id, sendTime: d.sendTime || null, status: d.status || null,
          channel: g.send_channel, included: label(d.included || []), excluded: label(d.excluded || []), ...blankStats() };
        byCampaign.set(g.campaign_id, c);
      }
      addStats(c, s);
    }

    return {
      key: brand, name, configured: true, from: clampedFrom, to, clamped: clampedFrom !== from,
      campaigns: [...byCampaign.values()], truncated: rep.data.truncated, fetchedAt: rep.fetchedAt, stale: !!rep.stale,
    };
  } catch (err) {
    if (err.status === 429) return { key: brand, name, configured: true, rateLimited: true, retryAfter: err.retryAfter };
    return { key: brand, name, configured: true, error: err.message };
  }
}

// ----- First Touch: how a customer first reached the store (Orders tab) -----
//
// The storefront script in themes/shared/snippets/backstage-first-touch.liquid records a
// "First Touch" event on a visitor's Klaviyo profile once Klaviyo knows who they are: the
// UTMs, click id names, referrer and page of the first visit their browser made. Shopify
// links an order only to the visits of the 30 days before it on the same browser, so for
// an order that came from an email this is the only record of the ad or search behind it.
//
// Orders are matched to profiles through Klaviyo's own "Placed Order" events, whose
// $event_id is the Shopify order id. Only that id, the profile's id (in memory, never
// stored) and the first_touch_* properties are asked for: no email, name or address.
// Needs the events:read scope on the brand's key.

export const FIRST_TOUCH_EVENT = 'First Touch';
const TOUCH_PROPS = ['at', 'source', 'medium', 'campaign', 'content', 'term', 'referrer', 'landing', 'ids', 'gad_campaign'];
const enc = encodeURIComponent;

/**
 * The earliest First Touch of the profile behind each of the `wanted` Shopify orders, for
 * orders placed since `sinceIso`. Returns { live, touches } where touches maps an order id
 * to its touch, or to null when its profile has none. An order Klaviyo has not logged yet
 * is simply absent, to be asked for again. live is false while no First Touch has ever
 * been recorded in the account (the script is not installed yet), and nothing is looked up.
 */
export async function orderFirstTouches(brand, sinceIso, wanted) {
  const metrics = await kfetchAll(brand, '/metrics?fields[metric]=name,integration');
  const named = (name, integration) => {
    const all = metrics.filter((m) => m.attributes?.name === name);
    return (all.find((m) => !integration || m.attributes?.integration?.key === integration) || all[0] || {}).id || null;
  };
  const touchMetric = named(FIRST_TOUCH_EVENT);
  const orderMetric = named('Placed Order', 'shopify');
  const touches = new Map();
  if (!touchMetric || !orderMetric) return { live: false, touches };

  const since = new Date(sinceIso).toISOString().replace(/\.\d+Z$/, 'Z');
  const placed = await kfetchAll(brand, '/events?filter=' + enc(`equals(metric_id,"${orderMetric}"),greater-or-equal(datetime,${since})`) +
    '&fields[event]=' + enc('datetime,event_properties.$event_id') + '&page[size]=200&sort=datetime');
  const profileOf = new Map();   // order id -> profile id
  for (const e of placed) {
    const orderId = String(e.attributes?.event_properties?.$event_id || '');
    const profile = e.relationships?.profile?.data?.id;
    if (orderId && profile && wanted.has(orderId)) profileOf.set(orderId, profile);
  }

  const fields = enc('datetime,' + TOUCH_PROPS.map((p) => 'event_properties.first_touch_' + p).join(','));
  const byProfile = new Map();
  const profiles = [...new Set(profileOf.values())];
  // A few at a time: the events endpoint allows far more, but there is no hurry.
  for (let i = 0; i < profiles.length; i += 5) {
    await Promise.all(profiles.slice(i, i + 5).map(async (profile) => {
      const first = await kfetch(brand, '/events?filter=' + enc(`equals(metric_id,"${touchMetric}"),equals(profile_id,"${profile}")`) +
        '&fields[event]=' + fields + '&page[size]=1&sort=datetime');
      const ev = first.data && first.data[0];
      const p = (ev && ev.attributes?.event_properties) || null;
      byProfile.set(profile, p ? {
        // The browser's own clock for when the visit happened; Klaviyo's for when it heard.
        at: p.first_touch_at || ev.attributes.datetime, sentAt: ev.attributes.datetime,
        ...Object.fromEntries(TOUCH_PROPS.filter((k) => k !== 'at').map((k) => [k, String(p['first_touch_' + k] || '')])),
      } : null);
    }));
  }
  for (const [orderId, profile] of profileOf) touches.set(orderId, byProfile.get(profile) || null);
  return { live: true, touches };
}

// ---- Design Gift sends (Gift cards tab, lib/giftCards.js) -------------------------------
// Wallspoke's editor fires a "Design Gift Ready" event at the recipient's profile the
// moment it sends a gift, and the Klaviyo flow on that event is the email. The event is
// therefore the proof a gift went out, and the only one Backstage can read without the
// editor's own records. Sparse fields on purpose: the event also carries the gift card
// code and the recipient's private link, and neither is ever asked for. Needs events:read
// (and profiles:read for the address) on the brand's key.
export const GIFT_READY_EVENT = 'Design Gift Ready';

/** { connected, events: [{ at, email, amount, size, finish }], error } for one brand. */
export async function giftReadyEvents(brand) {
  if (!klaviyoKey(brand)) return { connected: false, events: [], error: '' };
  try {
    const { data } = await cached('gift_ready:' + brand, 5 * 60 * 1000, async () => {
      const metrics = await kfetchAll(brand, '/metrics?fields[metric]=name');
      const metric = metrics.find((m) => m.attributes?.name === GIFT_READY_EVENT);
      if (!metric) return [];
      const out = [];
      let next = '/events?filter=' + enc(`equals(metric_id,"${metric.id}")`) +
        '&fields[event]=' + enc('datetime,event_properties.amount,event_properties.size,event_properties.finish') +
        '&include=profile&fields[profile]=email&page[size]=200&sort=-datetime';
      for (let i = 0; next && i < 10; i++) {
        const page = await kfetch(brand, next);
        const emails = new Map((page.included || []).filter((x) => x.type === 'profile').map((x) => [x.id, x.attributes?.email || '']));
        for (const e of page.data || []) {
          const p = e.attributes?.event_properties || {};
          out.push({
            at: e.attributes?.datetime || null,
            email: String(emails.get(e.relationships?.profile?.data?.id) || '').toLowerCase(),
            amount: parseFloat(String(p.amount || '').replace(/[^0-9.]/g, '')) || 0,
            size: String(p.size || ''), finish: String(p.finish || ''),
          });
        }
        next = page.links && page.links.next;
      }
      return out;
    });
    return { connected: true, events: data, error: '' };
  } catch (err) {
    return {
      connected: true, events: [],
      error: err.status === 403 ? 'The Klaviyo key cannot read events. It needs the Events: read and Profiles: read scopes.' : String(err.message || err),
    };
  }
}
