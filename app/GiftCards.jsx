'use client';
// Gift cards: every gift sold across the stores, as one list that opens up. The tiles say
// what is owed (the balances still out there, and what making them will cost), what is
// waiting to go out and what has gone; each tile filters the list, and each row opens to
// the buyer, the recipient, the send date, how we know it was sent, the card and what has
// been spent from it. The server (lib/giftCards.js) does the joining; this screen only
// filters, sums and displays, so brand toggles and filters cost no request. Read-only.
import { Fragment, useEffect, useMemo, useState } from 'react';
import { BRANDS } from './ui';

const usd = (n, digits = 2) => (n == null || isNaN(n) ? '—'
  : (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }));
const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '—');
const dayTime = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
function fromNow(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  const h = Math.round(Math.abs(ms) / 3600000);
  const text = h < 1 ? 'under an hour' : h < 48 ? h + ' hour' + (h === 1 ? '' : 's') : Math.round(h / 24) + ' days';
  return ms >= 0 ? 'in ' + text : text + ' ago';
}

const STATES = {
  scheduled:  { label: 'Scheduled', cls: 'sched' },
  sent:       { label: 'Sent', cls: 'sent' },
  attention:  { label: 'Needs attention', cls: 'alert' },
  unverified: { label: 'Not confirmed', cls: 'warn' },
  cancelled:  { label: 'Cancelled', cls: 'off' },
};
const KIND = { design: 'Design Gift', card: 'Gift card', issued: 'Issued by hand' };
const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'outstanding', label: 'Outstanding' },
  { key: 'scheduled', label: 'Waiting to send' },
  { key: 'sent', label: 'Sent' },
  { key: 'redeemed', label: 'Used' },
  { key: 'attention', label: 'Needs attention' },
];
const needsEyes = (g) => g.state === 'attention' || g.state === 'unverified';
const used = (g) => g.redeemed > 0 || g.redemptions.length > 0;
const PASS = {
  all: () => true,
  outstanding: (g) => g.balance > 0,
  scheduled: (g) => g.state === 'scheduled',
  sent: (g) => g.state === 'sent',
  redeemed: used,
  attention: needsEyes,
};
// Trouble first, then what goes out next (soonest first), then everything else newest first.
function order(a, b) {
  const rank = (g) => (needsEyes(g) ? 0 : g.state === 'scheduled' ? 1 : 2);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (rank(a) === 1) return String(a.sendOn || '').localeCompare(String(b.sendOn || ''));
  return String((b.order && b.order.at) || b.sentAt || '').localeCompare(String((a.order && a.order.at) || a.sentAt || ''));
}

function Pill({ g }) {
  const s = STATES[g.state] || STATES.sent;
  const spent = g.state === 'sent' && g.card && g.balance === 0;
  return <span className={'gc-pill ' + (spent ? 'off' : s.cls)}>{spent ? 'Used up' : s.label}</span>;
}

/** When it goes or went: the date, and a second smaller line. */
function when(g) {
  if (g.state === 'scheduled') return g.sendOn ? [dayTime(g.sendOn), fromNow(g.sendOn)] : ['When the order is paid', ''];
  if (g.state === 'sent') return [g.sentAt ? dayTime(g.sentAt) : 'Sent', g.kind === 'design' && g.sendOn && g.sentAt && new Date(g.sentAt) - new Date(g.sendOn) > 6 * 3600000 ? 'was due ' + dayTime(g.sendOn) : ''];
  if (g.state === 'cancelled') return ['—', ''];
  if (g.sentAt) return [dayTime(g.sentAt), 'sent'];
  return g.sendOn ? [dayTime(g.sendOn), 'was due ' + fromNow(g.sendOn)] : ['—', ''];
}

function Detail({ g }) {
  const d = g.design;
  const facts = [
    ['Bought', g.order ? dayTime(g.order.at) + (g.order.financial ? ' · ' + g.order.financial.replace(/_/g, ' ') : '') : 'No order on record'],
    ['Buyer', [g.buyer.name, g.buyer.email].filter(Boolean).join(' · ') || 'Not on record'],
    ['For', [g.recipient.name, g.recipient.email].filter(Boolean).join(' · ') || (g.kind === 'card' ? 'The buyer (Shopify emails the card to them)' : 'Not on record')],
    g.from && ['Signed', g.from],
    ['Card value', usd(g.value) + (g.paid != null && Math.abs(g.paid - g.value) > 0.005 ? ' · the buyer paid ' + usd(g.paid) + ' after discounts' : '')],
    g.kind === 'design' && ['Send date', g.sendOn ? dayTime(g.sendOn) : 'As soon as it was paid'],
    d && (d.size || d.finish) && ['Designed as', [d.size, d.finish].filter(Boolean).join(' · ')],
    d && d.start && ['Starting design', d.start],
    ['Gift card', g.card
      ? 'Ending ' + g.card.last4 + ' · created ' + day(g.card.createdAt) + (g.card.enabled ? '' : ' · disabled') + (g.card.expiresOn ? ' · expires ' + g.card.expiresOn : '')
      : g.state === 'scheduled' ? 'Not created yet: it is made on the send date' : 'Not matched to a card in Shopify'],
    ['Balance left', g.balanceKnown ? usd(g.balance) + (g.card ? ' of ' + usd(g.card.initial) : '') : usd(g.balance) + ' assumed: the balance cannot be read yet'],
    ['Estimated cost to make', g.cost ? usd(g.cost.amount) : g.balance > 0 ? 'Not estimated' : 'Nothing left to make'],
  ].filter(Boolean);
  return (
    <div className="od-detail gc-detail">
      {g.note && <div className={g.state === 'sent' ? 'pf-note' : 'approve-error'}>{g.note}</div>}
      <div className="gc-detail-grid">
        {d && d.previewUrl && <img className="gc-preview" src={d.previewUrl} alt="The design the buyer started" loading="lazy" />}
        <dl className="od-facts">
          {facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
        </dl>
      </div>
      {g.message && <div className="gc-message"><div className="pf-label">Message to the recipient</div>{g.message}</div>}

      <div className="pf-label gc-sub-head">How we know it was sent</div>
      {g.evidence.length ? (
        <ul className="gc-list">
          {g.evidence.map((e, i) => <li key={i}><b>{e.at ? dayTime(e.at) : 'On the order'}</b><span>{e.text}</span></li>)}
        </ul>
      ) : (
        <div className="pf-sub">
          {g.state === 'scheduled' ? 'Nothing yet: it has not been sent.' : g.state === 'cancelled' ? 'It was cancelled before anything was sent.' : 'There is no proof on record.'}
        </div>
      )}

      <div className="pf-label gc-sub-head">Spent from it</div>
      {g.redemptions.length ? (
        <ul className="gc-list">
          {g.redemptions.map((r, i) => (
            <li key={i}>
              <b>{day(r.at)}</b>
              <span>{usd(r.amount)} {r.order ? <>on {r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.order}</a> : r.order}</> : 'on an order older than the stored copy'}</span>
            </li>
          ))}
        </ul>
      ) : <div className="pf-sub">{g.card ? 'Nothing has been spent from this card.' : g.balanceKnown ? 'Nothing yet.' : 'Unknown until gift card balances can be read.'}</div>}

      <div className="pf-sub od-detail-foot">
        {g.cost && <>{g.cost.basis}. </>}
        {g.order && g.order.url && <a href={g.order.url} target="_blank" rel="noreferrer">Open the order in Shopify</a>}
        {g.card && <>{g.order && g.order.url ? ' · ' : ''}<a href={g.card.url} target="_blank" rel="noreferrer">Open the gift card in Shopify</a></>}
      </div>
    </div>
  );
}

export default function GiftCards() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [off, setOff] = useState([]);            // brand keys switched off
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [openId, setOpenId] = useState(null);

  function load(refresh) {
    setLoading(true);
    setError('');
    fetch('/api/gift-cards' + (refresh ? '?refresh=1' : '')).then((r) => r.json()).then((d) => {
      if (d.error) throw new Error(d.error);
      setData(d);
    }).catch((err) => setError(String(err.message || err))).finally(() => setLoading(false));
  }
  useEffect(() => { load(false); }, []);

  // Only stores that have ever sold or issued a gift get a toggle.
  const stores = useMemo(() => (data ? data.brands.filter((b) => b.gifts.length || b.redemptions.length) : []), [data]);
  const shown = stores.filter((b) => !off.includes(b.key));
  const all = useMemo(() => shown.flatMap((b) => b.gifts.map((g) => ({ ...g, brand: b.key }))).sort(order), [data, off]);
  const needle = query.trim().toLowerCase();
  const rows = all.filter((g) => PASS[filter](g) && (!needle ||
    [g.order && g.order.name, g.buyer.name, g.buyer.email, g.recipient.name, g.recipient.email, g.from, g.product, g.card && g.card.last4, KIND[g.kind]]
      .join(' ').toLowerCase().includes(needle)));

  // Where balances cannot be read, a sent gift is counted at face value, so what orders
  // have paid with gift cards comes off the total instead of off each row.
  const blind = shown.filter((b) => !b.cardsReadable);
  const looseSpent = blind.reduce((n, b) => n + b.redemptions.reduce((m, r) => m + r.amount, 0), 0);
  const looseCount = blind.reduce((n, b) => n + b.redemptions.length, 0);
  const owing = all.filter((g) => g.balance > 0);
  const face = owing.reduce((n, g) => n + g.balance, 0);
  const outstanding = Math.max(0, face - looseSpent);
  const scale = face > 0 ? outstanding / face : 1;
  const costed = owing.filter((g) => g.cost);
  const cost = costed.reduce((n, g) => n + g.cost.amount, 0) * scale;
  const waiting = all.filter(PASS.scheduled);
  const sent = all.filter(PASS.sent);
  const trouble = all.filter(needsEyes);
  const spent = all.reduce((n, g) => n + g.redeemed, 0) + looseSpent;
  const next = waiting.map((g) => g.sendOn).filter(Boolean).sort()[0];
  const sold = all.filter((g) => g.state !== 'cancelled');
  const tiles = [
    { key: 'outstanding', label: 'Outstanding balance', value: (blind.length && looseSpent > 0 ? '~' : '') + usd(outstanding),
      sub: owing.length + ' gift' + (owing.length === 1 ? '' : 's') + ' with money on ' + (owing.length === 1 ? 'it' : 'them') + (blind.length ? ' · sold less spent, until balances can be read' : '') },
    { key: 'outstanding', id: 'cost', label: 'Estimated cost to make them', value: costed.length ? usd(cost) : '—',
      sub: !owing.length ? 'Nothing outstanding' : costed.length < owing.length ? (owing.length - costed.length) + ' of ' + owing.length + ' could not be estimated'
        : outstanding > 0 ? Math.round(cost / outstanding * 100) + '% of the balance, if every dollar is redeemed' : '' },
    { key: 'scheduled', label: 'Waiting to send', value: String(waiting.length),
      sub: waiting.length ? usd(waiting.reduce((n, g) => n + g.value, 0)) + (next ? ' · next ' + dayTime(next) : '') : 'Nothing scheduled' },
    { key: 'sent', label: 'Sent', value: String(sent.length), sub: sent.length ? usd(sent.reduce((n, g) => n + g.value, 0)) + ' in cards' : 'None yet' },
    { key: 'redeemed', label: 'Spent so far', value: usd(spent), sub: blind.length === shown.length ? looseCount + ' order' + (looseCount === 1 ? '' : 's') + ' paid with a gift card'
        : all.filter(used).length + ' used · ' + all.filter((g) => g.card && g.state === 'sent' && g.balance === 0).length + ' used up' },
    { key: 'attention', label: 'Needs attention', value: String(trouble.length), sub: !trouble.length ? 'Every due gift is accounted for' : trouble.every((g) => g.state === 'unverified') ? 'Past the send date and could not be confirmed' : 'Past due or broken: open them',
      alert: trouble.length > 0 },
  ];

  const multi = shown.length > 1;
  const dot = (g) => multi && <i className="pf-dot" style={{ background: (BRANDS[g.brand] || BRANDS.unknown).color }} title={(BRANDS[g.brand] || BRANDS.unknown).name} />;
  const toggle = (id) => setOpenId((cur) => (cur === id ? null : id));

  return (
    <div className="pane pf-pane">
      <div className="pane-head">Gift cards</div>
      <div className="pane-sub">
        Every gift sold: who bought it, who it is for, when it goes out, whether it went, and what is still owed on it.
        {data && <> Checked {dayTime(data.at)}. <button className="od-link" onClick={() => load(true)} disabled={loading}>{loading ? 'Checking…' : 'Check again'}</button></>}
      </div>

      {error && <div className="approve-error">{error}</div>}
      {!data && !error && <div className="risk-empty">Loading gifts. The first time, this copies two months of orders and takes about a minute.</div>}

      {data && (
        <div className={loading ? 'od-stale' : ''}>
          {blind.length > 0 && (
            <div className="pf-note">
              <b>{blind.map((b) => b.name).join(' and ')}: gift card balances cannot be read yet.</b>{' '}
              {blind.every((b) => b.cardsFailed) ? 'Shopify did not answer. ' : <>Each store's Shopify app needs the <code>read_gift_cards</code> scope
              (Shopify Dev Dashboard, then redeploy Backstage). </>}Until then a sent gift is counted at its full value, the total takes off whatever orders
              have paid by gift card, cards issued by hand in the admin are missing, and a Design Gift's card cannot be used as proof it was sent.
            </div>
          )}
          {shown.filter((b) => b.klaviyo.needed && (!b.klaviyo.connected || b.klaviyo.error)).map((b) => (
            <div className="pf-note" key={b.key}>
              {b.name}: the Klaviyo email trigger could not be checked, so a Design Gift cannot be confirmed as emailed.{' '}
              {b.klaviyo.connected ? b.klaviyo.error : 'No Klaviyo key is set for this store.'}
            </div>
          ))}
          {shown.filter((b) => b.sync.error).map((b) => (
            <div className="pf-note" key={b.key}>{b.name} could not be brought up to date, so its newest gifts may be missing: {b.sync.error}</div>
          ))}
          {shown.flatMap((b) => b.errors.map((e) => <div className="pf-note" key={b.key + e}>{b.name}: {e}</div>))}

          {stores.length === 0 ? <div className="risk-empty">No gift has been sold in any store in the last 60 days, and no gift card can be read.</div> : (
            <>
              {stores.length > 1 && (
                <div className="pf-chips" role="group" aria-label="Stores">
                  {stores.map((b) => {
                    const on = !off.includes(b.key);
                    return (
                      <button key={b.key} className={'pf-chip' + (on ? ' on' : '')} aria-pressed={on}
                        onClick={() => setOff((o) => (on ? [...o, b.key] : o.filter((k) => k !== b.key)))}>
                        <i style={{ background: (BRANDS[b.key] || BRANDS.unknown).color }} />{b.name}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="od-tiles gc-tiles">
                {tiles.map((t) => (
                  <button key={t.id || t.key} className={'pf-tile pf-tile-btn gc-tile' + (filter === t.key ? ' open' : '') + (t.alert ? ' gc-alert' : '')}
                    aria-pressed={filter === t.key}
                    onClick={() => { setFilter((f) => (f === t.key ? 'all' : t.key)); setOpenId(null); }}>
                    <div className="pf-label">{t.label}</div>
                    <div className="pf-value">{t.value}</div>
                    {t.sub && <div className="pf-sub">{t.sub}</div>}
                  </button>
                ))}
              </div>

              <div className="od-list-head">
                <div className="pf-chips gc-filters" role="group" aria-label="Show">
                  {FILTERS.map((f) => (
                    <button key={f.key} className={'pf-chip small' + (filter === f.key ? ' on' : '')} aria-pressed={filter === f.key}
                      onClick={() => { setFilter(f.key); setOpenId(null); }}>
                      {f.label} <span className="gc-n">{all.filter(PASS[f.key]).length}</span>
                    </button>
                  ))}
                </div>
                <input className="input ibx-search od-find" type="search" placeholder="Order, buyer, recipient, card ending"
                  aria-label="Search gifts" value={query} onChange={(e) => setQuery(e.target.value)} />
              </div>

              {rows.length === 0 ? <div className="risk-empty">{all.length ? 'No gift matches.' : 'No gifts in the selected stores.'}</div> : (
                <>
                  <div className="od-cards">
                    {rows.map((g) => {
                      const open = openId === g.id;
                      return (
                        <div key={g.id} className={'od-card' + (g.state === 'cancelled' ? ' od-cancelled' : '') + (open ? ' open' : '')}>
                          <button className="od-card-btn" aria-expanded={open} onClick={() => toggle(g.id)}>
                            <div className="od-card-top">
                              {dot(g)}<b>{g.order ? g.order.name : 'Card ' + (g.card ? g.card.last4 : '')}</b>
                              <span className="od-card-total">{usd(g.balance)}</span>
                            </div>
                            <div className="od-card-sub">{KIND[g.kind]} · {usd(g.value)} card · {g.buyer.name || g.buyer.email || 'buyer not on record'}{g.recipient.name ? ' → ' + g.recipient.name : ''}</div>
                            <div className="od-card-src"><Pill g={g} /><span className="od-card-shop">{when(g).filter(Boolean).join(' · ')}</span></div>
                          </button>
                          {open && <Detail g={g} />}
                        </div>
                      );
                    })}
                  </div>
                  <div className="pf-table-wrap od-table-wrap">
                    <table className="pf-table gc-table">
                      <thead>
                        <tr>
                          <th>Gift</th><th>Buyer</th><th>For</th><th>Status</th><th>Sends / sent</th>
                          <th className="num">Value</th><th className="num">Balance left</th>
                          <th className="num" title="What it will cost to make what is still owed">Est. cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((g) => {
                          const open = openId === g.id;
                          return (
                            <Fragment key={g.id}>
                              <tr className={'od-row' + (g.state === 'cancelled' ? ' od-cancelled' : '') + (open ? ' open' : '')} tabIndex={0} aria-expanded={open}
                                onClick={(e) => { if (!e.target.closest('a')) toggle(g.id); }}
                                onKeyDown={(e) => { if (e.key === 'Enter') toggle(g.id); }}>
                                <td>
                                  <span className={'pf-chev' + (open ? ' open' : '')} aria-hidden="true">›</span>
                                  {dot(g)}
                                  {g.order && g.order.url ? <a href={g.order.url} target="_blank" rel="noreferrer" title="Open in Shopify">{g.order.name}</a> : <b>{g.order ? g.order.name : 'Card ' + (g.card ? g.card.last4 : '')}</b>}
                                  <span className="gc-two gc-kind">{KIND[g.kind]}{g.design && g.design.size ? ' · ' + [g.design.size, g.design.finish].filter(Boolean).join(' ') : ''}</span>
                                </td>
                                <td>{g.buyer.name || g.buyer.email || <span className="od-none">—</span>}{g.buyer.name && g.buyer.email && <span className="gc-two">{g.buyer.email}</span>}</td>
                                <td>{g.recipient.name || g.recipient.email || <span className="od-none">{g.kind === 'card' ? 'the buyer' : '—'}</span>}{g.recipient.name && g.recipient.email && <span className="gc-two">{g.recipient.email}</span>}</td>
                                <td><Pill g={g} /></td>
                                <td>{when(g)[0]}{when(g)[1] && <span className="gc-two">{when(g)[1]}</span>}</td>
                                <td className="num">{usd(g.value)}</td>
                                <td className="num">{g.balanceKnown ? usd(g.balance) : <span title="Counted at full value: the balance cannot be read yet">{usd(g.balance)} ?</span>}</td>
                                <td className="num">{g.cost ? usd(g.cost.amount) : <span className="od-none">—</span>}</td>
                              </tr>
                              {open && <tr className="od-detail-tr"><td colSpan={8}><Detail g={g} /></td></tr>}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {blind.some((b) => b.redemptions.length > 0) && (
                <>
                  <div className="pf-label pf-section-head">Orders paid with a gift card</div>
                  <div className="pf-sub">Which card each belongs to shows on the gift itself once balances can be read. Until then they are listed here and taken off the total.</div>
                  <ul className="gc-list gc-loose">
                    {blind.flatMap((b) => b.redemptions.map((r, i) => (
                      <li key={b.key + i}><b>{day(r.at)}</b><span>{usd(r.amount)} on <a href={r.url} target="_blank" rel="noreferrer">{r.order}</a> · {b.name} · card ending {r.last4}</span></li>
                    )))}
                  </ul>
                </>
              )}

              <div className="pf-sub em-foot">
                {sold.length} gift{sold.length === 1 ? '' : 's'} sold, worth {usd(sold.reduce((n, g) => n + g.value, 0))} in cards.
                Outstanding is what is still on a card, plus the full value of any gift not sent yet. The cost is an estimate: for a Design Gift
                nobody has spent from, what its size and finish has actually cost at Printful (item, shipping, tax) averaged over recent orders;
                for anything else, the store's production cost per dollar of revenue over the last 60 days, from the profit sheet. A recipient can
                pick a different size, so treat it as a guide. A Design Gift counts as sent when Klaviyo was told to email the recipient; its gift
                card and the editor's order tag are shown as supporting proof.
                {shown.some((b) => b.sync.from) && <> Gift orders are kept from {shown.filter((b) => b.sync.from).map((b) => b.name + ' ' + day(b.sync.from)).join(', ')}: Shopify only hands over the last 60 days, and everything since the first copy stays.</>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
