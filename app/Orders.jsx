'use client';
// Every order in the chosen period with where it came from, read from the stored copy
// (lib/orderStore.js): orders and revenue by source, in more detail than the seven
// Attribution buckets (ChatGPT, Google Shopping ads apart from free listings, Klaviyo...),
// each source opening to its campaigns, and each order opening to every visit behind it.
// Owner-only through the orders area (lib/roles.js). Shares the Insights filter bar.
//
// One request per period; brand toggles, the credit rule, the source filter and search all
// work on the device. An order's visits are fetched when it is opened.
import { Fragment, useEffect, useMemo, useState } from 'react';
import { SOURCES } from '../lib/profitMath';
import { GROUPS, ORDER_SOURCES, sourceOf } from '../lib/orderSources';
import { useInsights, InsightsHeader, BRAND_COLOR, usd, pct, shortDate } from './insights';

const SHEET_LABEL = Object.fromEntries(SOURCES.map((s) => [s.key, s.label]));
const PAGE = 100;

const MODES = [
  { key: 'last', label: 'Last click', hint: 'The most recent visit that came from somewhere. Direct only when every visit was direct.' },
  { key: 'first', label: 'First click', hint: 'The first visit Shopify has for the customer.' },
  { key: 'final', label: 'Final visit', hint: 'The visit the order was placed in, often a direct return to the cart.' },
];

function useOrders(from, to) {
  const [state, setState] = useState({ loading: false, data: null, error: '' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!from || !to) { setState({ loading: false, data: null, error: '' }); return undefined; }
    let dead = false, timer = null;
    setState((s) => ({ ...s, loading: true, error: '' }));
    fetch(`/api/orders?from=${from}&to=${to}`).then((r) => r.json()).then((d) => {
      if (dead) return;
      if (d.error) throw new Error(d.error);
      // The list leaves out a first or final visit that is the same one as the last click.
      for (const b of d.brands) for (const o of b.orders || []) { o.first = o.first || o.last; o.final = o.final || o.last; }
      setState({ loading: false, data: d, error: '' });
      // A first-ever copy of 60 days of orders finishes after the response; look again.
      if (d.backfilling) timer = setTimeout(() => setTick((t) => t + 1), 8000);
    }).catch((e) => { if (!dead) setState((s) => ({ loading: false, data: s.data, error: String(e.message || e) })); });
    return () => { dead = true; if (timer) clearTimeout(timer); };
  }, [from, to, tick]);
  return state;
}

const placed = (iso) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const clock = (iso) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });

/** Minutes as the largest sensible unit: "23 min", "6h 15m", "12 days". */
function dur(mins) {
  if (mins == null) return '—';
  mins = Math.round(mins);
  if (mins < 1) return 'under 1 min';
  if (mins < 60) return mins + ' min';
  if (mins < 48 * 60) return Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm';
  return Math.round(mins / 1440) + ' days';
}
const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};
const customer = (idx) => (idx == null ? '—' : idx <= 1 ? 'New' : ordinal(idx) + ' order');
const median = (xs) => {
  const a = xs.filter((x) => x != null).sort((x, y) => x - y);
  return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null;
};
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url || ''; } };
const pathOf = (url) => { try { return new URL(url).pathname; } catch { return url || ''; } };

function SourceName({ k }) {
  const s = sourceOf(k);
  return <span className="od-src" title={s.hint || ''}><i className="pf-dot" style={{ background: s.color }} />{s.label}</span>;
}

// The other end of the journey from the credited visit: under last click or final visit,
// where the customer first came from; under first click, where they last came from.
const otherEnd = (mode) => (mode === 'first' ? 'last' : 'first');

/**
 * Orders, revenue, new customers and the per-campaign split for each source, plus where
 * the same orders sit at the other end of the journey (`origins`), which is how an email
 * order shows the ad or search that brought the customer in the first place.
 */
function bySource(orders, mode) {
  const m = new Map();
  const other = otherEnd(mode);
  const bump = (map, key, o, extra) => {
    let d = map.get(key);
    if (!d) { d = { ...extra, orders: 0, revenue: 0 }; map.set(key, d); }
    d.orders += 1; d.revenue += o.rev;
  };
  for (const o of orders) {
    const c = o[mode];
    let e = m.get(c.k);
    if (!e) { e = { key: c.k, orders: 0, revenue: 0, fresh: 0, known: 0, details: new Map(), origins: new Map() }; m.set(c.k, e); }
    e.orders += 1; e.revenue += o.rev;
    if (o.idx != null) { e.known += 1; if (o.idx <= 1) e.fresh += 1; }
    bump(e.details, c.d || '', o, { detail: c.d || '' });
    bump(e.origins, o[other].k, o, { key: o[other].k });
  }
  return m;
}

function Tiles({ orders, label }) {
  const revenue = orders.reduce((n, o) => n + o.rev, 0);
  const known = orders.filter((o) => o.idx != null);
  const fresh = known.filter((o) => o.idx <= 1).length;
  const visits = median(orders.filter((o) => o.n > 0).map((o) => o.n));
  const single = orders.filter((o) => o.n === 1).length;
  const withVisits = orders.filter((o) => o.n > 0).length;
  const tiles = [
    { label: 'Orders', value: orders.length.toLocaleString() },
    { label: 'Revenue', value: usd(revenue), sub: 'After refunds, cancelled left out' },
    { label: 'Average order', value: orders.length ? usd(revenue / orders.length, 2) : '—' },
    { label: 'New customers', value: known.length ? pct(fresh / known.length) : '—', sub: known.length ? fresh.toLocaleString() + ' first orders' : '' },
    { label: 'Visits before buying', value: visits == null ? '—' : String(visits), sub: withVisits ? 'Median · ' + pct(single / withVisits) + ' bought on the first visit' : '' },
    { label: 'First visit to order', value: dur(median(orders.map((o) => o.mins))), sub: 'Median' },
  ];
  return (
    <>
      <div className="pf-label od-tiles-head">{label}</div>
      <div className="od-tiles">
        {tiles.map((t) => (
          <div className="pf-tile" key={t.label}>
            <div className="pf-label">{t.label}</div>
            <div className="pf-value">{t.value}</div>
            {t.sub && <div className="pf-sub">{t.sub}</div>}
          </div>
        ))}
      </div>
    </>
  );
}

/** The mix as one bar (a segment per source, coloured by its group) over the table. */
function SourceBreakdown({ orders, mode, filter, setFilter }) {
  const stats = useMemo(() => bySource(orders, mode), [orders, mode]);
  const totalOrders = orders.length;
  const totalRev = orders.reduce((n, o) => n + o.rev, 0);
  const share = (n, of) => (of ? n / of : null);
  const groups = GROUPS.map((g) => {
    const rows = ORDER_SOURCES.filter((s) => s.group === g.key && stats.has(s.key)).map((s) => stats.get(s.key))
      .sort((a, b) => b.revenue - a.revenue);
    return { ...g, rows, orders: rows.reduce((n, r) => n + r.orders, 0), revenue: rows.reduce((n, r) => n + r.revenue, 0) };
  }).filter((g) => g.rows.length);
  // Picking the open source (or group) again closes it.
  const pick = (f) => setFilter(filter && filter.key === f.key && filter.group === f.group ? null : f);

  return (
    <div className="at-card od-mix">
      <div className="at-card-head"><span className="pf-label">Revenue by source</span><span className="at-total">{usd(totalRev)}</span></div>
      <div className="at-bar" role="img"
        aria-label={'Revenue by source: ' + groups.map((g) => g.label + ' ' + pct(share(g.revenue, totalRev))).join(', ')}>
        {groups.flatMap((g) => g.rows.filter((r) => r.revenue > 0).map((r) => (
          <span key={r.key} style={{ width: (r.revenue / totalRev * 100) + '%', background: g.color }}
            title={sourceOf(r.key).label + ' ' + pct(share(r.revenue, totalRev)) + ' · ' + usd(r.revenue)} />
        )))}
      </div>
      <div className="od-mix-legend">
        {groups.map((g) => (
          <button key={g.key} className={'od-leg' + (filter && filter.group === g.key && !filter.key ? ' on' : '')}
            onClick={() => pick({ group: g.key })} title={'Show only ' + g.label}>
            <i style={{ background: g.color }} />{g.label} <b>{pct(share(g.revenue, totalRev))}</b>
          </button>
        ))}
      </div>

      <div className="od-src-wrap">
        <table className="pf-table od-src-table">
          <thead>
            <tr>
              <th>Source</th><th>Orders</th><th>% of orders</th><th>Revenue</th><th>% of revenue</th>
              <th className="od-wide">Avg order</th><th className="od-wide">New customers</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <Fragment key={g.key}>
                <tr className="od-group">
                  <td><i className="pf-dot" style={{ background: g.color }} />{g.label}</td>
                  <td>{g.orders.toLocaleString()}</td><td>{pct(share(g.orders, totalOrders))}</td>
                  <td>{usd(g.revenue)}</td><td>{pct(share(g.revenue, totalRev))}</td>
                  <td className="od-wide">{usd(g.orders ? g.revenue / g.orders : null, 2)}</td><td className="od-wide" />
                </tr>
                {g.rows.map((r) => {
                  const s = sourceOf(r.key);
                  const open = !!filter && filter.key === r.key;
                  const details = [...r.details.values()].sort((a, b) => b.revenue - a.revenue);
                  const split = details.length > 1 || (details[0] && details[0].detail);
                  return (
                    <Fragment key={r.key}>
                      <tr className={'od-src-row' + (open ? ' on' : '')} tabIndex={0} aria-expanded={open} title={s.hint || 'Show these orders'}
                        onClick={() => pick({ key: r.key, group: g.key })}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick({ key: r.key, group: g.key }); } }}>
                        <td><span className={'pf-chev' + (open ? ' open' : '')} aria-hidden="true">›</span>{s.label}</td>
                        <td>{r.orders.toLocaleString()}</td><td>{pct(share(r.orders, totalOrders))}</td>
                        <td>{usd(r.revenue)}</td><td>{pct(share(r.revenue, totalRev))}</td>
                        <td className="od-wide">{usd(r.orders ? r.revenue / r.orders : null, 2)}</td>
                        <td className="od-wide">{r.known ? pct(r.fresh / r.known) : '—'}</td>
                      </tr>
                      {open && split && details.slice(0, 40).map((d) => {
                        const on = filter.detail === d.detail;
                        return (
                          <tr key={d.detail} className={'od-detail-row' + (on ? ' on' : '')} tabIndex={0}
                            onClick={() => setFilter(on ? { key: r.key, group: g.key } : { key: r.key, group: g.key, detail: d.detail })}
                            onKeyDown={(e) => { if (e.key === 'Enter') setFilter(on ? { key: r.key, group: g.key } : { key: r.key, group: g.key, detail: d.detail }); }}>
                            <td title={d.detail}>{d.detail || '(nothing more recorded)'}</td>
                            <td>{d.orders.toLocaleString()}</td><td>{pct(share(d.orders, r.orders))}</td>
                            <td>{usd(d.revenue)}</td><td>{pct(share(d.revenue, r.revenue))}</td>
                            <td className="od-wide">{usd(d.orders ? d.revenue / d.orders : null, 2)}</td><td className="od-wide" />
                          </tr>
                        );
                      })}
                      {open && (
                        <>
                          <tr className="od-origin-head">
                            <td colSpan={7}>{mode === 'first' ? 'Where these orders were last clicked from' : 'Where these customers first came from (earliest visit on record)'}</td>
                          </tr>
                          {[...r.origins.values()].sort((a, b) => b.revenue - a.revenue).map((x) => (
                            <tr key={x.key} className="od-origin-row">
                              <td>{x.key === r.key
                                ? <span className="od-none">{mode === 'first' ? 'Still ' + s.label : 'Nothing earlier on record: ' + s.label + ' is the first visit'}</span>
                                : <SourceName k={x.key} />}</td>
                              <td>{x.orders.toLocaleString()}</td><td>{pct(share(x.orders, r.orders))}</td>
                              <td>{usd(x.revenue)}</td><td>{pct(share(x.revenue, r.revenue))}</td>
                              <td className="od-wide">{usd(x.orders ? x.revenue / x.orders : null, 2)}</td><td className="od-wide" />
                            </tr>
                          ))}
                        </>
                      )}
                    </Fragment>
                  );
                })}
              </Fragment>
            ))}
            <tr className="od-total">
              <td>All sources</td><td>{totalOrders.toLocaleString()}</td><td /><td>{usd(totalRev)}</td><td />
              <td className="od-wide">{usd(totalOrders ? totalRev / totalOrders : null, 2)}</td><td className="od-wide" />
            </tr>
          </tbody>
        </table>
      </div>
      <div className="pf-sub">Pick a source to see its campaigns, where its customers first came from, and its orders. Shares inside an open source are of that source.</div>
    </div>
  );
}

// One order's visits, fetched once per order and kept while the tab is open. The promise
// is what is kept, so the phone card and the table row opening together share one request.
const detailCache = new Map();
function loadDetail(brandKey, id) {
  const key = brandKey + ':' + id;
  if (!detailCache.has(key)) {
    const p = fetch(`/api/orders?brand=${brandKey}&id=${id}`).then((r) => r.json()).then((d) => {
      if (d.error) throw new Error(d.error);
      return d.order;
    });
    p.catch(() => detailCache.delete(key));
    detailCache.set(key, p);
  }
  return detailCache.get(key);
}
function useDetail(brandKey, id) {
  const [state, setState] = useState({ data: null, error: '' });
  useEffect(() => {
    let dead = false;
    setState({ data: null, error: '' });
    loadDetail(brandKey, id).then((order) => { if (!dead) setState({ data: order, error: '' }); })
      .catch((e) => { if (!dead) setState({ data: null, error: String(e.message || e) }); });
    return () => { dead = true; };
  }, [brandKey, id]);
  return state;
}

function VisitLine({ v, prevAt }) {
  const u = v.utm || {};
  const gap = v.at && prevAt ? Math.round((new Date(v.at) - new Date(prevAt)) / 60000) : null;
  const rows = [
    ['Source / medium', [u.source, u.medium].filter(Boolean).join(' / ')],
    ['Campaign', u.campaign], ['Content', u.content], ['Term', u.term],
    ['Google Ads campaign', v.gadCampaign],
    ['Landing page', v.landing && pathOf(v.landing)],
    ['Came from', v.referrer && hostOf(v.referrer)],
    ['On the link', v.ids && v.ids.length ? v.ids.join(', ') : ''],
    ['Shopify says', [v.shopify, v.description].filter(Boolean).join(' · ')],
  ].filter(([, x]) => x);
  return (
    <li className="od-visit">
      <div className="od-visit-when">
        <b>{v.at ? clock(v.at) : 'Time not recorded'}</b>
        {gap != null && <span>{gap < 1 ? 'moments later' : dur(gap) + ' later'}</span>}
      </div>
      <div className="od-visit-body">
        <div className="od-visit-head">
          <SourceName k={v.key} />
          {v.detail && <span className="od-visit-detail">{v.detail}</span>}
          {v.klaviyo && <span className="od-badge kl" title="Recorded on the customer's Klaviyo profile when they first visited, before Shopify's 30 days">From Klaviyo</span>}
          {v.isFirst && <span className="od-badge">First click</span>}
          {v.isLast && <span className="od-badge credit">Last click</span>}
          {v.isFinal && <span className="od-badge">Final visit</span>}
        </div>
        <dl className="od-kv">
          {rows.map(([k, x]) => <div key={k}><dt>{k}</dt><dd>{x}</dd></div>)}
        </dl>
      </div>
    </li>
  );
}

function OrderDetail({ o }) {
  const { data, error } = useDetail(o.brandKey, o.id);
  if (error) return <div className="approve-error">{error}</div>;
  if (!data) return <div className="od-detail-loading">Loading the visits…</div>;
  const vs = data.visits;
  const seen = vs.filter((v) => !v.klaviyo).length;   // visits Shopify recorded, apart from the Klaviyo first touch
  const firstAt = vs.length ? vs[0].at : null;
  const finalAt = vs.length ? vs[vs.length - 1].at : null;
  const mins = (a) => (a ? Math.max(0, Math.round((new Date(data.at) - new Date(a)) / 60000)) : null);
  const by = { first: vs.find((v) => v.isFirst), last: vs.find((v) => v.isLast), final: vs.find((v) => v.isFinal) };
  const facts = [
    ['Visits', data.visitCount ? String(data.visitCount) : 'None recorded'],
    ['First visit to order', firstAt ? dur(mins(firstAt)) : '—'],
    ['Final visit to order', finalAt ? dur(mins(finalAt)) : '—'],
    ['Customer', data.orderIndex == null ? '—' : data.orderIndex <= 1 ? 'New, their first order' : 'Returning, their ' + ordinal(data.orderIndex) + ' order'],
    ['Items', data.items == null ? '—' : String(data.items)],
    ['Discount code', data.discountCodes.length ? data.discountCodes.join(', ') : 'None'],
    ['Sales channel', data.channel || '—'],
    ['In the Attribution tab', SHEET_LABEL[data.sheet] || data.sheet],
  ];
  if (data.refunded > 0) facts.push(['Refunded', usd(data.refunded, 2)]);
  return (
    <div className="od-detail">
      <div className="od-credit">
        {MODES.map((m) => (
          <div key={m.key} className="od-credit-box" title={m.hint}>
            <div className="pf-label">{m.label}</div>
            {by[m.key] ? (
              <>
                <SourceName k={by[m.key].key} />
                <div className="pf-sub">{[by[m.key].detail, by[m.key].at && placed(by[m.key].at)].filter(Boolean).join(' · ')}</div>
              </>
            ) : <span className="od-none">No visit recorded</span>}
          </div>
        ))}
      </div>
      <dl className="od-facts">
        {facts.map(([k, x]) => <div key={k}><dt>{k}</dt><dd>{x}</dd></div>)}
      </dl>
      {!data.ready && <div className="pf-note">Shopify is still working out this order's visits; they fill in on the next sync.</div>}
      {vs.length > 0 ? (
        <>
          <div className="pf-label od-visits-head">
            {data.visitCount > seen ? `The first ${seen - 1} of ${data.visitCount} visits, and the final one` : seen === 1 ? 'The visit' : `All ${seen} visits`}
            {seen < vs.length && ', after the first touch on the Klaviyo profile'}
          </div>
          <ol className="od-visits">
            {vs.map((v, i) => <VisitLine key={i} v={v} prevAt={i ? vs[i - 1].at : null} />)}
            <li className="od-visit od-visit-order">
              <div className="od-visit-when"><b>{clock(data.at)}</b>{finalAt && <span>{dur(mins(finalAt))} into the final visit</span>}</div>
              <div className="od-visit-body"><div className="od-visit-head"><b>Order placed</b><span className="od-visit-detail">{usd(data.total, 2)}</span></div></div>
            </li>
          </ol>
        </>
      ) : <div className="od-detail-loading">Shopify linked no storefront visit to this order (draft orders, the Shop app, imports).</div>}
      <div className="pf-sub od-detail-foot">
        Shopify records when each visit began and where it came from, not how long it lasted, so time on site is the time from
        the start of the final visit to the order.
        {data.landingSite && data.landingSite.params.length > 0 && <> The order's own landing link carried {data.landingSite.params.join(', ')}{data.landingSite.cut ? ' (Shopify cut it at 255 characters)' : ''}.</>}
        {' '}<a href={data.adminUrl} target="_blank" rel="noreferrer">Open in Shopify</a>
      </div>
    </div>
  );
}

function csv(rows) {
  const head = ['brand', 'order', 'placed', 'total', 'revenue_after_refunds', 'cancelled', 'sales_channel', 'visits', 'customer_order_number',
    'minutes_first_visit_to_order', 'minutes_final_visit_to_order', 'attribution_tab_bucket'];
  for (const m of MODES) head.push(...['source', 'group', 'detail', 'utm_source_medium', 'utm_campaign', 'landing_page'].map((c) => m.key + '_' + c));
  const cell = (x) => {
    const s = x == null ? '' : String(x);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const groupLabel = Object.fromEntries(GROUPS.map((g) => [g.key, g.label]));
  const lines = rows.map((o) => {
    const out = [o.brand, o.name, o.at, o.total.toFixed(2), o.rev.toFixed(2), o.x ? 'yes' : '', o.ch, o.n, o.idx, o.mins, o.finalMins, SHEET_LABEL[o.sheet] || o.sheet];
    for (const m of MODES) {
      const c = o[m.key], s = sourceOf(c.k);
      out.push(s.label, groupLabel[s.group], c.d, c.sm, c.c, c.land);
    }
    return out.map(cell).join(',');
  });
  return [head.join(','), ...lines].join('\n');
}

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function Orders() {
  const ins = useInsights({ url: '/api/orders', pnl: false });
  const { data, selected, period } = ins;
  const cur = useOrders(data && period ? period.from : null, data && period ? period.to : null);
  const [mode, setMode] = useState('last');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState(null);   // { group, key?, detail? }
  const [openId, setOpenId] = useState(null);
  const [shown, setShown] = useState(PAGE);
  const [asking, setAsking] = useState(false);

  const brands = cur.data && selected ? cur.data.brands.filter((b) => selected.includes(b.name)) : [];
  const all = useMemo(() => brands.filter((b) => !b.error)
    .flatMap((b) => b.orders.map((o) => ({ ...o, brand: b.name, brandKey: b.key, adminUrl: `https://admin.shopify.com/store/${b.handle}/orders/${o.id}` })))
    .sort((a, b) => (a.at < b.at ? 1 : -1)), [cur.data, selected]);  // brands derives from both
  // Cancelled orders stay in the list, greyed, but count for nothing, as in the profit sheets.
  const live = useMemo(() => all.filter((o) => !o.x), [all]);

  const matches = (o) => {
    if (!filter) return true;
    const c = o[mode];
    if (filter.key) return c.k === filter.key && (filter.detail == null || (c.d || '') === filter.detail);
    return sourceOf(c.k).group === filter.group;
  };
  const inSource = useMemo(() => live.filter(matches), [live, filter, mode]);
  const needle = query.trim().toLowerCase();
  const rows = useMemo(() => all.filter((o) => {
    if (!matches(o)) return false;
    if (!needle) return true;
    const c = o[mode];
    return [o.name, o.brand, o.ch, sourceOf(c.k).label, c.d, c.sm, c.c, c.land].join(' ').toLowerCase().includes(needle);
  }), [all, filter, mode, needle]);
  useEffect(() => { setShown(PAGE); }, [filter, mode, needle, selected, period && period.from, period && period.to]);

  const errors = brands.filter((b) => b.error);
  const sync = (cur.data && cur.data.sync) || {};
  const firstDays = brands.map((b) => sync[b.key] && sync[b.key].firstDay).filter(Boolean).sort();
  const storedFrom = firstDays[0] || null;
  const syncErrors = brands.filter((b) => sync[b.key] && sync[b.key].error);
  // Klaviyo First Touch per brand: not connected, connected but the script has sent nothing, or working.
  const touchNotes = brands.map((b) => {
    const t = sync[b.key] && sync[b.key].firstTouch;
    if (!t || !t.connected) return b.name + ': no Klaviyo key';
    if (t.error) return b.name + ': ' + t.error;
    return t.live ? null : b.name + ': waiting for the storefront script to record its first visitor';
  }).filter(Boolean);
  const filterLabel = !filter ? 'All sources'
    : filter.key ? sourceOf(filter.key).label + (filter.detail != null ? ' · ' + (filter.detail || 'nothing more recorded') : '')
      : (GROUPS.find((g) => g.key === filter.group) || {}).label;
  const modeInfo = MODES.find((m) => m.key === mode);

  function pickSource(f) {
    setFilter(f);
    setOpenId(null);
  }
  async function askOlder() {
    setAsking(true);
    try { await fetch('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'backfill' }) }); }
    finally { setTimeout(() => setAsking(false), 4000); }
  }

  return (
    <div className="pane pf-pane">
      <InsightsHeader ins={ins} title="Orders" compare={false}
        sub="Every order in the period and where it came from: orders and revenue by source, each source's campaigns, and the visits behind any order." />

      {data && selected && period && (
        <>
          {errors.map((b) => <div className="pf-note" key={b.key}>{b.name}: {b.error}</div>)}
          {syncErrors.map((b) => <div className="pf-note" key={b.key}>{b.name} could not be brought up to date, so its newest orders may be missing: {sync[b.key].error}</div>)}
          {cur.data && cur.data.backfilling && <div className="pf-note">Copying older orders in from Shopify. The numbers below grow until it finishes; this page updates itself.</div>}
          {cur.data && !cur.data.backfilling && storedFrom && period.from < storedFrom && (
            <div className="pf-note">
              Stored orders start {shortDate(storedFrom)}: Shopify only hands these apps the last 60 days, and everything since the first
              copy is kept. Earlier days in this period are missing.{' '}
              <button className="od-link" onClick={askOlder} disabled={asking}>{asking ? 'Asking Shopify…' : 'Ask Shopify for older orders'}</button>
            </div>
          )}
          {cur.error && <div className="approve-error">{cur.error}</div>}
          {cur.loading && !cur.data && <div className="risk-empty">Loading orders…</div>}

          {cur.data && (
            <div className={cur.loading ? 'od-stale' : ''}>
              <div className="pf-toolbar od-toolbar">
                <div className="pf-group">
                  <div className="pf-filter-label">Credit each order to its</div>
                  <div className="pf-chips" role="group" aria-label="Which visit gets the credit">
                    {MODES.map((m) => (
                      <button key={m.key} className={'pf-chip' + (mode === m.key ? ' on' : '')} aria-pressed={mode === m.key} title={m.hint}
                        onClick={() => { setMode(m.key); setFilter((f) => (f && f.detail != null ? { group: f.group, key: f.key } : f)); }}>{m.label}</button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="pf-sub od-mode-hint">{modeInfo.hint}</div>

              {live.length === 0 ? (
                <div className="risk-empty">{all.length ? 'Every order in this period was cancelled.' : 'No orders in this period.'}</div>
              ) : (
                <>
                  <Tiles orders={inSource} label={filterLabel} />
                  <SourceBreakdown orders={live} mode={mode} filter={filter} setFilter={pickSource} />
                </>
              )}

              {all.length > 0 && (
                <>
                  <div className="od-list-head">
                    <div className="pf-label pf-section-head">Orders</div>
                    {filter && (
                      <button className="pf-chip small on od-clear" onClick={() => pickSource(null)} title="Show every source">
                        {filterLabel} <span aria-hidden="true">×</span>
                      </button>
                    )}
                    <input className="input ibx-search od-find" type="search" placeholder="Order, campaign, source, landing page"
                      aria-label="Search orders" value={query} onChange={(e) => setQuery(e.target.value)} />
                  </div>
                  <div className="pf-sub od-meta">
                    {rows.length.toLocaleString()} order{rows.length === 1 ? '' : 's'}
                    {rows.some((o) => o.x) && <> · {rows.filter((o) => o.x).length} cancelled, greyed and not counted above</>}
                    {rows.length > shown && <> · showing the newest {shown}</>}
                    {rows.length > 0 && (
                      <button className="pf-chip small od-csv"
                        onClick={() => download(`orders-${period.from}-to-${period.to}.csv`, csv(rows))}>Download CSV ({rows.length.toLocaleString()})</button>
                    )}
                  </div>

                  {rows.length === 0 ? <div className="risk-empty">No orders match.</div> : (
                    <>
                      <div className="od-cards">
                        {rows.slice(0, shown).map((o) => {
                          const c = o[mode], open = openId === o.brandKey + o.id;
                          return (
                            <div key={o.brandKey + o.id} className={'od-card' + (o.x ? ' od-cancelled' : '') + (open ? ' open' : '')}>
                              <button className="od-card-btn" aria-expanded={open} onClick={() => setOpenId(open ? null : o.brandKey + o.id)}>
                                <div className="od-card-top">
                                  {selected.length > 1 && <i className="pf-dot" style={{ background: BRAND_COLOR[o.brand] || 'var(--muted)' }} title={o.brand} />}
                                  <b>{o.name}</b>
                                  {o.x && <span className="em-status">cancelled</span>}
                                  <span className="od-card-total">{usd(o.total, 2)}</span>
                                </div>
                                <div className="od-card-sub">{placed(o.at)} · {o.n ? o.n + (o.n === 1 ? ' visit' : ' visits') : o.ready ? 'no visit' : 'visits pending'} · {customer(o.idx)}</div>
                                <div className="od-card-src"><SourceName k={c.k} /><span className="od-card-shop">{c.d}</span></div>
                                {o[otherEnd(mode)].k !== c.k && (
                                  <div className="od-card-origin">{mode === 'first' ? 'Last click' : 'First came from'} <SourceName k={o[otherEnd(mode)].k} /></div>
                                )}
                              </button>
                              {open && <OrderDetail o={o} />}
                            </div>
                          );
                        })}
                      </div>
                      <div className="pf-table-wrap od-table-wrap">
                        <table className="pf-table od-table">
                          <thead>
                            <tr>
                              <th>Order</th><th>Placed</th><th>Total</th><th>Source</th>
                              <th title="The other end of the journey from the credited visit, as far back as Shopify's 30 days go">{mode === 'first' ? 'Last click' : 'First came from'}</th>
                              <th>Campaign or detail</th>
                              <th>Visits</th><th title="From the first visit to the order">Time to buy</th><th>Customer</th><th>Landing page</th>
                            </tr>
                          </thead>
                          <tbody>
                            {rows.slice(0, shown).map((o) => {
                              const c = o[mode], id = o.brandKey + o.id, open = openId === id;
                              return (
                                <Fragment key={id}>
                                  <tr className={'od-row' + (o.x ? ' od-cancelled' : '') + (open ? ' open' : '')} tabIndex={0} aria-expanded={open}
                                    onClick={(e) => { if (!e.target.closest('a')) setOpenId(open ? null : id); }}
                                    onKeyDown={(e) => { if (e.key === 'Enter') setOpenId(open ? null : id); }}>
                                    <td>
                                      <span className={'pf-chev' + (open ? ' open' : '')} aria-hidden="true">›</span>
                                      {selected.length > 1 && <i className="pf-dot" style={{ background: BRAND_COLOR[o.brand] || 'var(--muted)' }} title={o.brand} />}
                                      <a href={o.adminUrl} target="_blank" rel="noreferrer" title="Open in Shopify">{o.name}</a>
                                      {o.x && <span className="em-status">cancelled</span>}
                                    </td>
                                    <td>{placed(o.at)}</td>
                                    <td>{usd(o.total, 2)}</td>
                                    <td><SourceName k={c.k} /></td>
                                    <td>
                                      {o[otherEnd(mode)].k !== c.k ? <SourceName k={o[otherEnd(mode)].k} /> : <span className="od-none" title="No visit from anywhere else on record">same</span>}
                                      {o.kt && mode !== 'first' && <span className="od-badge kl od-kt" title="From the customer's Klaviyo profile, older than Shopify's 30 days">Klaviyo</span>}
                                    </td>
                                    <td title={c.d}>{c.d || <span className="od-none">—</span>}</td>
                                    <td>{o.n || <span className="od-none" title={o.ready ? 'Shopify linked no storefront visit' : 'Shopify is still working out the visits'}>{o.ready ? '—' : 'pending'}</span>}</td>
                                    <td>{o.mins == null ? <span className="od-none">—</span> : dur(o.mins)}</td>
                                    <td>{customer(o.idx)}</td>
                                    <td title={c.land}>{c.land || <span className="od-none">—</span>}</td>
                                  </tr>
                                  {open && <tr className="od-detail-tr"><td colSpan={10}><OrderDetail o={o} /></td></tr>}
                                </Fragment>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      {rows.length > shown && (
                        <button className="pf-chip od-more" onClick={() => setShown((n) => n + PAGE)}>
                          Show {Math.min(PAGE, rows.length - shown)} more
                        </button>
                      )}
                    </>
                  )}
                </>
              )}
              <div className="pf-sub em-foot">
                Sources are read off each visit's UTMs, referrer and, where Shopify kept the full link, its click ids. A Google
                product listing click counts as Shopping ads only when the link carried a Google Ads click id, and as a free
                listing when it carried none; Shopify keeps the full link for one visit per order, so a listing click it did not
                keep is shown as not recorded rather than guessed. Shopify remembers the visits of the 30 days before an order,
                so "first came from" is the earliest visit in that window on the same browser, not always how the customer
                first found the store: an email click with nothing before it means the earlier visit is too old or was on
                another device. Where the storefront script has recorded a First Touch on the customer's Klaviyo profile,
                that older visit is used instead and marked Klaviyo. Revenue is the order total less refunds, cancelled orders left
                out, as in the profit sheets. The Attribution tab uses its own seven buckets, shown on each opened order.
              </div>
              {touchNotes.length > 0 && (
                <div className="pf-sub em-foot">Older first visits from Klaviyo are not in yet for every store. {touchNotes.join('. ')}.</div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
