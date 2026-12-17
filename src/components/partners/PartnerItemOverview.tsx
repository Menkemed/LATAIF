// PARTNER-ÜBERSICHT (Anzeige) — Kacheln, Suche/Filter/Sortierung und die farbige Kopfzeile je Artikel in
// „Jointly bought items". Rechnet nichts neu: alle Beträge kommen unverändert aus PartnerItemView
// (dieselben Werte wie bisher), hier nur zusammengestellt. Wichtig: „Partner paid supplier" (Direktzahlung,
// method 'direct') und „Partner paid in" (Geld an LATAIF) werden getrennt gezeigt.
import type { CSSProperties, ReactNode } from 'react';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Bhd } from '@/components/ui/Bhd';
import { CollectionProductThumb } from '@/components/products/CollectionProductThumb';
import type { PartnerItemView, PartnerItemsOfPartner } from '@/core/partners/item-participation-house';
import type { PartnerItemAction } from './PartnerCardItems';

export const C = {
  lataif: '#378ADD', partner: '#7F77DD', supplier: '#EF9F27',
  green: '#3B6D11', greenBg: '#EAF3DE', red: '#A32D2D', redBg: '#FCEBEB',
  amber: '#854F0B', amberBg: '#FAEEDA', blue: '#0C447C', blueBg: '#E6F1FB', grey: '#6B7280', greyBg: '#F2F4F6',
};
const EPS = 0.0005;

export type ItemFilter = 'ALL' | 'LATAIF_OWES' | 'PARTNER_OWES' | 'SUPPLIER_OPEN' | 'TO_SETTLE' | 'IN_STOCK' | 'SOLD' | 'SETTLED';
export type ItemSort = 'OPEN' | 'NEWEST' | 'SUPPLIER';

/** Abgeleitete Anzeigewerte eines Artikels — nur aus der View, keine eigene Buchungslogik. */
export function itemFacts(it: PartnerItemView) {
  const live = it.movements.filter((m) => !m.cancelled);
  const partnerDirect = live.filter((m) => m.kind === 'CONTRIBUTION' && m.method === 'direct').reduce((a, m) => a + m.amount, 0);
  const partnerPaidIn = Math.max(0, it.contributed - partnerDirect);
  const gross = it.purchaseGross || it.lineTotal;
  // Nur der Teil des offenen Einkaufs, der auf DIESE Partnerzeile fällt: Zeilenwert − Direktzahlung des Partners −
  // anteilig (Zeilenwert / Einkaufssumme) alle übrigen Zahlungen an den Lieferanten. Bei einem Einkauf mit nur dieser Zeile
  // genau der offene Einkauf; andere Artikel desselben Einkaufs zählen nie mit.
  const otherPaid = Math.max(0, it.purchaseSettled - partnerDirect);
  const ratio = it.purchaseTotal > EPS ? Math.min(1, gross / it.purchaseTotal) : 1;
  const lineOpen = Math.round(Math.max(0, gross - partnerDirect - otherPaid * ratio) * 1000) / 1000;
  const supplierOpen = it.supplierOpen > EPS ? Math.min(lineOpen, it.supplierOpen) : 0;
  const mixedPurchase = it.purchaseTotal - gross > EPS;
  const lataifPaid = Math.max(0, gross - partnerDirect - supplierOpen);
  const sales = it.sales;
  const salePrice = sales.reduce((a, s) => a + s.net, 0);
  const profit = sales.reduce((a, s) => a + s.profit, 0);
  const partnerProfit = sales.reduce((a, s) => a + s.partnerShare, 0);
  const toSettle = sales.find((s) => s.settleable);
  const collectedByPartner = live.some((m) => m.kind === 'PAYOUT' && m.method === 'offset' && !!m.invoiceNumber);
  const customerOpen = it.collectable.reduce((a, c) => a + c.open, 0);
  const taken = it.moneyStatus === 'TAKEN_OVER_SETTLED' || (!it.participating && !!it.endedReason);
  let status: [string, string, string];
  let stage: 'IN_STOCK' | 'SOLD' | 'SETTLED' | 'OTHER';
  if (toSettle) { status = [toSettle.state === 'NEEDS_CORRECTION' ? 'Sold · correction due' : 'Sold · ready to settle', C.blueBg, C.blue]; stage = 'SOLD'; }
  else if (sales.length > 0 && sales.every((s) => s.settled)) { status = ['Sold · settled', C.greenBg, C.green]; stage = 'SETTLED'; }
  else if (taken) { status = ['Taken over', C.greyBg, C.grey]; stage = 'OTHER'; }
  else if (it.participating && it.ownership.qty > 0) { status = ['In stock', C.greyBg, C.grey]; stage = 'IN_STOCK'; }
  else if (sales.length > 0) { status = ['Sold', C.blueBg, C.blue]; stage = 'SOLD'; }
  else { status = ['Running', C.greyBg, C.grey]; stage = 'OTHER'; }
  return { partnerDirect, partnerPaidIn, gross, supplierOpen, mixedPurchase, lataifPaid, salePrice, profit, partnerProfit, toSettle, collectedByPartner, customerOpen, status, stage, hasSale: sales.length > 0 };
}

export function filterAndSort(items: PartnerItemView[], filter: ItemFilter, sort: ItemSort, text: string): PartnerItemView[] {
  const q = text.trim().toLowerCase();
  const rows = items.filter((it) => {
    const f = itemFacts(it);
    if (filter === 'LATAIF_OWES' && !(it.open > EPS)) return false;
    if (filter === 'PARTNER_OWES' && !(it.open < -EPS)) return false;
    if (filter === 'SUPPLIER_OPEN' && !(f.supplierOpen > EPS)) return false;
    if (filter === 'TO_SETTLE' && !f.toSettle) return false;
    if ((filter === 'IN_STOCK' || filter === 'SOLD' || filter === 'SETTLED') && f.stage !== filter) return false;
    if (!q) return true;
    return [it.productLabel, it.sku, it.purchaseNumber, it.supplierName, f.status[0]].some((s) => (s || '').toLowerCase().includes(q));
  });
  const by = {
    OPEN: (a: PartnerItemView, b: PartnerItemView) => Math.abs(b.open) - Math.abs(a.open),
    NEWEST: (a: PartnerItemView, b: PartnerItemView) => (b.purchaseDate || '').localeCompare(a.purchaseDate || '') || b.purchaseNumber.localeCompare(a.purchaseNumber),
    SUPPLIER: (a: PartnerItemView, b: PartnerItemView) => itemFacts(b).supplierOpen - itemFacts(a).supplierOpen,
  }[sort];
  return [...rows].sort(by);
}

function supplierOpenTotal(items: PartnerItemView[]): { sum: number; count: number } {
  const seen = new Set<string>();
  let sum = 0;
  for (const it of items) {
    const o = itemFacts(it).supplierOpen;
    if (o > EPS) { seen.add(it.purchaseId); sum += o; } // je Partnerzeile ihr eigener Teil — nie der ganze Einkauf doppelt
  }
  return { sum, count: seen.size };
}

function Tile({ label, value, sub, bg, fg, active, onClick, attr }: {
  label: string; value: number; sub: string; bg: string; fg: string; active: boolean; onClick: () => void; attr: Record<string, string>;
}) {
  return (
    <button type="button" onClick={onClick} className="cursor-pointer" {...attr}
      style={{ textAlign: 'left', background: bg, color: fg, borderRadius: 10, padding: '10px 12px', border: `2px solid ${active ? fg : 'transparent'}` }}>
      <div style={{ fontSize: 11 }}>{label}</div>
      <div className="font-mono" style={{ fontSize: 20, fontWeight: 600, marginTop: 2 }} data-partner-tile-value={value.toFixed(3)}><Bhd v={value} /></div>
      <div style={{ fontSize: 11, marginTop: 2 }}>{sub}</div>
    </button>
  );
}

export function PartnerOverviewHeader({ p, filter, setFilter, sort, setSort, text, setText }: {
  p: PartnerItemsOfPartner; filter: ItemFilter; setFilter: (f: ItemFilter) => void; sort: ItemSort; setSort: (s: ItemSort) => void;
  text: string; setText: (t: string) => void;
}) {
  const latOwes = p.items.filter((i) => i.open > EPS).length;
  const pOwes = p.items.filter((i) => i.open < -EPS).length;
  const sup = supplierOpenTotal(p.items);
  const toSettle = p.items.filter((i) => i.sales.some((s) => s.settleable)).length;
  const net = p.openTotal;
  const toggle = (f: ItemFilter) => setFilter(filter === f ? 'ALL' : f);
  const legend = (c: string, t: string) => <span style={{ whiteSpace: 'nowrap' }}><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: c, marginRight: 4, verticalAlign: -1 }} />{t}</span>;
  const chip = (f: ItemFilter, t: string) => (
    <button type="button" key={f} onClick={() => setFilter(f)} className="cursor-pointer" data-partner-filter={f}
      style={{ fontSize: 12, padding: '3px 10px', borderRadius: 999, border: '1px solid #D5D9DE', background: filter === f ? '#0F0F10' : '#FFFFFF', color: filter === f ? '#FFFFFF' : '#0F0F10' }}>{t}</button>
  );
  return (
    <div data-partner-overview={p.partnerId}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0,1fr))', gap: 10, marginBottom: 12 }}>
        <Tile label="LATAIF owes partner" value={p.owedToPartner} sub={`${latOwes} item${latOwes === 1 ? '' : 's'}`} bg={C.greenBg} fg={C.green}
          active={filter === 'LATAIF_OWES'} onClick={() => toggle('LATAIF_OWES')} attr={{ 'data-partner-tile': 'LATAIF_OWES' }} />
        <Tile label="Partner owes LATAIF" value={p.owedByPartner} sub={`${pOwes} item${pOwes === 1 ? '' : 's'}`} bg={C.redBg} fg={C.red}
          active={filter === 'PARTNER_OWES'} onClick={() => toggle('PARTNER_OWES')} attr={{ 'data-partner-tile': 'PARTNER_OWES' }} />
        <Tile label="Supplier still unpaid" value={sup.sum} sub={`${sup.count} purchase${sup.count === 1 ? '' : 's'} · separate`} bg={C.amberBg} fg={C.amber}
          active={filter === 'SUPPLIER_OPEN'} onClick={() => toggle('SUPPLIER_OPEN')} attr={{ 'data-partner-tile': 'SUPPLIER_OPEN' }} />
        <Tile label="Net joint items balance" value={Math.abs(net)}
          sub={Math.abs(net) < EPS ? 'Balanced' : net > 0 ? 'LATAIF owes partner' : 'Partner owes LATAIF'}
          bg={Math.abs(net) < EPS ? C.greyBg : C.blueBg} fg={Math.abs(net) < EPS ? C.grey : C.blue}
          active={false} onClick={() => setFilter('ALL')} attr={{ 'data-partner-tile': 'NET', 'data-partner-items-total': net.toFixed(3) }} />
      </div>
      <div className="flex items-center justify-between" style={{ gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
        <div className="flex items-center" style={{ gap: 6, flexWrap: 'wrap' }}>
          {chip('ALL', `All ${p.items.length}`)}
          {chip('IN_STOCK', 'In stock')}
          {chip('SOLD', 'Sold')}
          {chip('SETTLED', 'Settled')}
          {chip('TO_SETTLE', `Ready to settle ${toSettle}`)}
          {chip('PARTNER_OWES', 'Partner owes')}
          {chip('LATAIF_OWES', 'LATAIF owes')}
          {chip('SUPPLIER_OPEN', 'Supplier open')}
        </div>
        <div className="flex items-center" style={{ gap: 8 }}>
          <span className="flex items-center" style={{ gap: 4, border: '1px solid #D5D9DE', borderRadius: 8, padding: '3px 8px', background: '#FFFFFF' }}>
            <Search size={12} color={C.grey} />
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Item, SKU, supplier, status" data-partner-search
              style={{ border: 'none', outline: 'none', fontSize: 12, width: 170, background: 'transparent' }} />
          </span>
          <select value={sort} onChange={(e) => setSort(e.target.value as ItemSort)} data-partner-sort
            style={{ fontSize: 12, padding: '3px 6px', border: '1px solid #D5D9DE', borderRadius: 8, background: '#FFFFFF' }}>
            <option value="OPEN">Largest open amount</option>
            <option value="NEWEST">Newest first</option>
            <option value="SUPPLIER">Supplier debt</option>
          </select>
        </div>
      </div>
      <div className="flex" style={{ gap: 12, fontSize: 11, color: C.grey, marginBottom: 6, flexWrap: 'wrap' }}>
        {legend(C.lataif, 'LATAIF paid supplier')}{legend(C.partner, 'Partner paid supplier')}{legend(C.supplier, 'Supplier open')}
        {legend(C.green, 'LATAIF owes')}{legend(C.red, 'Partner owes')}{legend('#B4B2A9', 'Balanced')}
      </div>
    </div>
  );
}

const num = (label: string, v: number, color?: string, attr?: Record<string, string>): ReactNode => (
  <span style={{ whiteSpace: 'nowrap', color }} {...attr}>{label} <b className="font-mono" style={{ fontWeight: 600 }}><Bhd v={v} /></b></span>
);

export function PartnerItemSummary({ it, partnerId, partnerName, expanded, onToggle, tenantId, branchId, canPay, onAction }: {
  it: PartnerItemView; partnerId: string; partnerName: string; expanded: boolean; onToggle: () => void; tenantId: string | undefined; branchId: string | undefined;
  canPay: boolean; onAction: (a: PartnerItemAction) => void;
}) {
  const f = itemFacts(it);
  // Die EINE passende Geldhandlung (dieselbe Regel wie bisher in der Partnerkarte); alle weiteren unter „Details & payments“.
  const act: [string, PartnerItemAction['kind']] | null = f.toSettle ? ['Settle', 'SETTLE']
    : !canPay ? null
    : it.moneyAction === 'PAYS_IN' ? ['Partner pays in', 'PAYS_IN']
      : it.moneyAction === 'REPAYS' ? ['Partner repays', 'REPAYS']
        : it.moneyAction === 'PAY_OUT' ? ['Pay out to partner', 'PAY_OUT'] : null;
  const seg = (v: number, c: string, title: string) => v > EPS
    ? <div title={title} style={{ flex: v, background: c, color: '#FFFFFF', fontSize: 10, lineHeight: '14px', textAlign: 'center', whiteSpace: 'nowrap', overflow: 'hidden' }}>{v.toLocaleString('en-US', { maximumFractionDigits: 3 })}</div>
    : null;
  const [w, c] = it.open > EPS ? [`LATAIF owes ${partnerName}`, C.green] : it.open < -EPS ? [`${partnerName} owes LATAIF`, C.red] : ['Balanced', C.grey];
  const thumb: CSSProperties = { width: 52, height: 52, borderRadius: 8, background: '#F2F4F6', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 };
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '52px minmax(0,1fr) 200px', gap: 14, alignItems: 'center', padding: '10px 0' }}>
      <div style={thumb}>
        {it.productId
          ? <CollectionProductThumb product={{ id: it.productId, images: it.productImages }} tenantId={tenantId} branchId={branchId} iconSize={22} imgStyle={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          : null}
      </div>
      <div style={{ minWidth: 0 }}>
        <div className="flex items-center" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button type="button" onClick={onToggle} className="cursor-pointer flex items-center gap-1" data-partner-item-toggle={it.purchaseLineId}
            style={{ background: 'none', border: 'none', textAlign: 'left', color: '#0F0F10', padding: 0, fontSize: 14, fontWeight: 600 }}>
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<span>{it.productLabel}</span>
          </button>
          <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999, background: f.status[1], color: f.status[2], whiteSpace: 'nowrap' }} data-partner-item-status>{f.status[0]}</span>
        </div>
        <div style={{ fontSize: 12, color: C.grey, margin: '2px 0 6px' }}>
          <RefLink to={`/purchases/${it.purchaseId}`} text={it.purchaseNumber} attr={{ 'data-partner-item-pur-link': it.purchaseId }} />{it.sku ? ` · ${it.sku}` : ''} · {it.sharePct} %{it.quantity > 1 ? ` · ${it.quantity} pcs` : ''}{it.supplierName ? ` · Supplier: ${it.supplierName}` : ''}
        </div>
        <div style={{ display: 'flex', height: 14, borderRadius: 4, overflow: 'hidden', background: '#EEEEEE' }} data-partner-item-bar>
          {seg(f.lataifPaid, C.lataif, 'LATAIF paid supplier')}{seg(f.partnerDirect, C.partner, `${partnerName} paid supplier directly`)}{seg(f.supplierOpen, C.supplier, 'Supplier still open')}
        </div>
        <div className="flex" style={{ gap: 12, fontSize: 12.5, marginTop: 5, flexWrap: 'wrap', color: '#374151' }}>
          {num('Purchase', f.gross, undefined, { 'data-partner-item-cost': (it.costShare + it.extraCostShare).toFixed(3) })}
          {num('LATAIF paid', f.lataifPaid, '#185FA5')}
          {f.partnerDirect > EPS && num('Partner paid supplier', f.partnerDirect, '#534AB7')}
          {f.supplierOpen > EPS && num(f.mixedPurchase ? 'Supplier open (this item\u2019s part)' : 'Supplier open', f.supplierOpen, C.amber)}
          {f.partnerPaidIn > EPS && num('Partner paid in to LATAIF', f.partnerPaidIn, '#534AB7')}
          {it.extraCosts > EPS && num('Additional costs', it.extraCosts)}
        </div>
        {f.hasSale && (
          <div className="flex" style={{ gap: 12, fontSize: 12.5, marginTop: 4, flexWrap: 'wrap', color: '#374151' }} data-partner-item-sale-summary>
            {it.sales.filter((s) => s.invoiceNumber).map((s) => (
              <RefLink key={s.invoiceLineId} to={`/invoices/${s.invoiceId}`} text={s.invoiceNumber} attr={{ 'data-partner-item-inv-link': s.invoiceId }} />
            ))}
            {num('Sale', f.salePrice)}
            <span style={{ whiteSpace: 'nowrap' }}>Sale received by <b style={{ fontWeight: 600 }}>{f.collectedByPartner ? partnerName : 'LATAIF'}</b></span>
            <span style={{ whiteSpace: 'nowrap', color: f.customerOpen > EPS ? C.amber : C.green }}>
              Customer payment {f.customerOpen > EPS ? <>open <b className="font-mono" style={{ fontWeight: 600 }}><Bhd v={f.customerOpen} /></b></> : <b style={{ fontWeight: 600 }}>fully paid</b>}
            </span>
            {num('Profit', f.profit, f.profit < -EPS ? C.red : C.green)}
            {num('Partner share', f.partnerProfit, f.partnerProfit < -EPS ? C.red : C.green)}
          </div>
        )}
      </div>
      <div style={{ textAlign: 'right' }}>
        <div style={{ fontSize: 11, color: c }}>{w}</div>
        <div className="font-mono" style={{ fontSize: 18, fontWeight: 600, color: c }} data-partner-item-open={it.open.toFixed(3)}>
          {Math.abs(it.open) < EPS ? '✓' : <><Bhd v={Math.abs(it.open)} /> <span style={{ fontSize: 11 }}>BHD</span></>}
        </div>
        {act && (
          <button type="button" className="cursor-pointer" data-partner-card-action={act[1]} data-partner-item-action={act[1]}
            {...(act[1] === 'PAY_OUT' ? { 'data-partner-item-payout': it.purchaseLineId } : act[1] === 'SETTLE' ? { 'data-partner-item-settle': f.toSettle?.invoiceLineId } : { 'data-partner-item-contribute': it.purchaseLineId })}
            disabled={act[1] === 'PAY_OUT' && (it.correctionPending || it.refundPending)}
            onClick={() => onAction({ kind: act[1], partnerId, purchaseLineId: it.purchaseLineId, invoiceLineId: f.toSettle?.invoiceLineId })}
            style={{ display: 'block', marginLeft: 'auto', marginTop: 6, fontSize: 12, padding: '4px 12px', borderRadius: 999, border: 'none',
              background: act[1] === 'SETTLE' ? C.blue : act[1] === 'PAY_OUT' ? C.green : C.red, color: '#FFFFFF',
              opacity: act[1] === 'PAY_OUT' && (it.correctionPending || it.refundPending) ? 0.45 : 1 }}>
            {act[1] === 'SETTLE' && f.toSettle?.state === 'NEEDS_CORRECTION' ? 'Correct settlement' : act[0]}
          </button>
        )}
        <button type="button" onClick={onToggle} className="cursor-pointer" data-partner-item-details={it.purchaseLineId}
          style={{ marginTop: 4, fontSize: 11, color: '#185FA5', background: 'none', border: 'none', padding: 0 }}>
          {expanded ? 'Hide details' : 'Details & payments ›'}
        </button>
      </div>
    </div>
  );
}

/** PUR-/INV-Referenz als Link auf den Beleg (öffnet die Detailseite). */
export function RefLink({ to, text, attr }: { to: string; text: string; attr?: Record<string, string> }) {
  const nav = useNavigate();
  return (
    <button type="button" className="cursor-pointer" onClick={(e) => { e.stopPropagation(); nav(to); }} {...attr}
      style={{ background: 'none', border: 'none', padding: 0, color: '#185FA5', textDecoration: 'underline', fontSize: 'inherit', fontFamily: 'inherit' }}>
      {text}
    </button>
  );
}
