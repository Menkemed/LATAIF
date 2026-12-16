// PARTNER-ITEMS — die Artikelbeteiligungen der Partner: je Artikel Anteil, Kostenanteil (inkl.
// nachträglich aktivierter Kosten), Beiträge, Auszahlungen, Gewinn (rechnerisch / freigegeben) und der
// offene Ausgleich; darüber die Summen je Partner. Alle Handlungen gehen am Hauptrechner direkt, auf
// PC2 als geprüfter Befehl — gebucht wird immer am Hauptrechner.
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { Bhd } from '@/components/ui/Bhd';
import { WriteError } from '@/components/shared/WriteError';
import { useSharedWrites, fehlertext } from '@/core/data/shared-write';
import { usePermission } from '@/hooks/usePermission';
import type { PartnerItemView, PartnerItemsOfPartner } from '@/core/partners/item-participation-house';
import { saveCancelMovement, saveItemMovement, saveItemOffset } from '@/core/partners/item-participation-save';
import { saveExpensePayment } from '@/core/payables/payables-save';
import type { PartnerCostDoc } from '@/core/partners/item-participation-house';
import type { Expense } from '@/core/models/types';
import type { Partner } from '@/core/models/types';
import { OwnershipChangeModal, type OwnershipTarget } from './OwnershipChangeModal';
import { SettleSaleModal, type SettleTarget } from './SettleSaleModal';
import type { PartnerItemAction } from './PartnerCardItems';

const fmt = (v: number): string => v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });

/** Offener Ausgleich in Worten: wer schuldet wem. */
export function openText(open: number, partnerName: string): string {
  if (Math.abs(open) < 0.0005) return 'settled';
  return open > 0 ? `LATAIF owes ${partnerName} ${fmt(open)} BHD` : `${partnerName} owes LATAIF ${fmt(-open)} BHD`;
}

const KIND_LABEL: Record<string, string> = {
  CONTRIBUTION: 'Contribution / repayment (partner → LATAIF)',
  PAYOUT: 'Payout (LATAIF → partner)',
  PROFIT_SHARE: 'Profit share settled',
  PROFIT_CORRECTION: 'Settlement correction',
  OFFSET: 'Offset with another item',
  SUPPLIER_RETURN: 'Returned to supplier — share of gain/loss',
  TAKEOVER: 'Pieces left the partnership',
};

interface MoveForm { item: PartnerItemView; partnerId: string; partnerName: string; kind: 'CONTRIBUTION' | 'PAYOUT'; replaces?: string }
interface OffsetForm { partner: PartnerItemsOfPartner; from: string; to: string }

export function PartnerItemsPanel({ overview, partners = [], action = null, onActionDone, focus = null }: {
  overview: PartnerItemsOfPartner[]; partners?: Partner[];
  /** Aus Receivables/Payables: diese Zeile aufklappen und zeigen. */
  focus?: { partnerId: string; purchaseLineId: string } | null;
  /** Eine Handlung aus der Partnerkarte: öffnet hier denselben Dialog wie der Knopf in der Tabelle. */
  action?: PartnerItemAction | null; onActionDone?: () => void;
}) {
  const w = useSharedWrites();
  // v0.8.101 S2 — Geld mit dem Partner (Beitrag, Rückzahlung, Auszahlung, Storno) nur mit Zahlungsrecht; Abrechnen bleibt frei.
  const { canRecordPayments: canPay } = usePermission();
  const [own, setOwn] = useState<{ mode: 'TAKEOVER' | 'CHANGE'; target: OwnershipTarget } | null>(null);
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({});
  const [form, setForm] = useState<MoveForm | null>(null);
  const [offset, setOffset] = useState<OffsetForm | null>(null);
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<'cash' | 'bank' | 'benefit' | 'supplier' | 'collected'>('bank');
  // Partner Etappe 3 — die Rechnung, deren Erlös der Partner selbst erhalten hat.
  const [collectInvoice, setCollectInvoice] = useState('');
  // Partner Etappe 2 (P2) — mehr als den eigenen Anteil vorfinanzieren.
  const [beyond, setBeyond] = useState(false);
  const [date, setDate] = useState(new Date().toISOString().split('T')[0]);
  const [note, setNote] = useState('');
  const [fehler, setFehler] = useState('');
  const [busy, setBusy] = useState(false);
  const [settleFor, setSettleFor] = useState<SettleTarget | null>(null);
  // v0.8.101 S3 — „Partner paid directly": der Partner hat eine Werkstattkosten dieses Artikels selbst bezahlt (kein Geld von LATAIF).
  const [direct, setDirect] = useState<{ partnerId: string; partnerName: string; doc: PartnerCostDoc } | null>(null);
  async function saveDirect() {
    if (!direct) return;
    setBusy(true); setFehler('');
    const payW = { remote: w.remote, save: (a: never) => w.save('expenses.record_payment', a) };
    const r = await saveExpensePayment(payW as never, { id: direct.doc.expenseId, revision: direct.doc.revision } as unknown as Expense,
      parseFloat(amount), 'partner', direct.partnerId);
    setBusy(false);
    if (r.kind !== 'ok') { setFehler(fehlertext(r)); return; }
    setDirect(null);
  }

  useEffect(() => {
    if (!action) return;
    const p = overview.find((x) => x.partnerId === action.partnerId);
    const it = p?.items.find((x) => x.purchaseLineId === action.purchaseLineId);
    if (p && it) {
      if (action.kind === 'SETTLE') {
        const sale = it.sales.find((x) => x.invoiceLineId === action.invoiceLineId);
        if (sale) setSettleFor({ sale, itemLabel: it.productLabel, partnerName: p.name, sharePct: it.sharePct });
      } else if (canPay) {
        openForm(it, p.partnerId, p.name, action.kind === 'PAY_OUT' ? 'PAYOUT' : 'CONTRIBUTION');
      }
    }
    onActionDone?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action]);

  // Sprung aus Receivables/Payables: die Zeile des Partners aufklappen und in Sicht holen.
  const focusKey = focus ? `${focus.partnerId}:${focus.purchaseLineId}` : '';
  const focusDa = !!focus && overview.some((p) => p.partnerId === focus.partnerId && p.items.some((i) => i.purchaseLineId === focus.purchaseLineId));
  useEffect(() => {
    if (!focusKey || !focusDa) return;
    setOpenRows((r) => ({ ...r, [focusKey]: true }));
    const t = setTimeout(() => {
      document.querySelector(`[data-partner-item-key="${focusKey}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 60);
    return () => clearTimeout(t);
  }, [focusKey, focusDa]);

  if (overview.length === 0) return null;

  function ownTarget(it: PartnerItemView): OwnershipTarget {
    const current = overview.flatMap((p) => p.items.filter((x) => x.purchaseLineId === it.purchaseLineId && x.participating)
      .map((x) => ({ partnerId: p.partnerId, sharePct: x.sharePct })));
    return { purchaseLineId: it.purchaseLineId, label: `${it.productLabel} · ${it.purchaseNumber}`, qty: it.ownership.qty, value: it.ownership.value, current };
  }
  const today = () => new Date().toISOString().split('T')[0];

  function openForm(item: PartnerItemView, partnerId: string, partnerName: string, kind: MoveForm['kind'],
    preset?: { method?: 'supplier' | 'collected'; beyond?: boolean }) {
    setForm({ item, partnerId, partnerName, kind });
    const suggestion = kind === 'CONTRIBUTION' ? Math.max(0, -item.open) : Math.max(0, item.open);
    setAmount(suggestion > 0 ? suggestion.toFixed(3) : '');
    setMethod(preset?.method ?? 'bank'); setBeyond(!!preset?.beyond); setCollectInvoice(item.collectable[0]?.invoiceId ?? ''); setDate(today()); setNote(''); setFehler('');
    if (preset?.method === 'supplier') setAmount(Math.min(item.prefinanceMax, item.supplierOpen).toFixed(3));
    if (preset?.method === 'collected') setAmount((item.collectable[0]?.open ?? 0).toFixed(3));
    if (preset?.beyond) setAmount('');
  }

  // P7 — „Edit": dieselbe Maske, vorbelegt; gespeichert ersetzt sie die alte Zeile in EINER Transaktion (Storno + Neubuchung, Protokoll).
  function openEdit(item: PartnerItemView, partnerId: string, partnerName: string, m: PartnerItemView['movements'][number]) {
    openForm(item, partnerId, partnerName, m.kind === 'PAYOUT' ? 'PAYOUT' : 'CONTRIBUTION');
    setForm({ item, partnerId, partnerName, kind: m.kind === 'PAYOUT' ? 'PAYOUT' : 'CONTRIBUTION', replaces: m.id });
    setAmount(m.amount.toFixed(3)); setDate(m.occurredAt.slice(0, 10)); setNote(m.note ?? '');
    const inv = m.invoiceNumber ? item.collectable.find((c) => c.invoiceNumber === m.invoiceNumber) : undefined;
    setMethod((m.method === 'direct' ? 'supplier' : m.method === 'offset' ? 'collected' : (m.method ?? 'bank')) as typeof method);
    if (inv) setCollectInvoice(inv.invoiceId);
  }

  function openOffset(p: PartnerItemsOfPartner) {
    const from = p.items.find((i) => i.open > 0 && !i.correctionPending);
    const to = p.items.find((i) => i.open < 0 && !i.correctionPending);
    setOffset({ partner: p, from: from?.purchaseLineId ?? '', to: to?.purchaseLineId ?? '' });
    setAmount(from && to ? Math.min(from.open, -to.open).toFixed(3) : '');
    setDate(today()); setNote(''); setFehler('');
  }

  async function saveMove() {
    if (!form) return;
    setBusy(true); setFehler('');
    const r = await saveItemMovement(w, {
      purchaseLineId: form.item.purchaseLineId, partnerId: form.partnerId, kind: form.kind,
      amount: parseFloat(amount), method, date, note: note || undefined,
      ...(form.kind === 'CONTRIBUTION' && beyond && method !== 'supplier' ? { beyondShare: true } : {}),
      ...(form.kind === 'PAYOUT' && method === 'collected' ? { invoiceId: collectInvoice } : {}),
      ...(form.replaces ? { replacesMovementId: form.replaces } : {}),
    });
    setBusy(false);
    if (r.kind !== 'ok') { setFehler(fehlertext(r)); return; }
    setForm(null);
  }

  async function saveOffset() {
    if (!offset) return;
    setBusy(true); setFehler('');
    const r = await saveItemOffset(w, {
      partnerId: offset.partner.partnerId, fromPurchaseLineId: offset.from, toPurchaseLineId: offset.to,
      amount: parseFloat(amount), date, note: note || undefined,
    });
    setBusy(false);
    if (r.kind !== 'ok') { setFehler(fehlertext(r)); return; }
    setOffset(null);
  }

  async function cancelMove(item: PartnerItemView, movementId: string, kind: string) {
    const warning = kind === 'PAYOUT' || kind === 'CONTRIBUTION'
      ? 'Reverse this entry as an ENTRY ERROR? Only do this if the money did NOT actually move. A real payment stays — a changed sale is fixed with "Correct settlement".'
      : 'Reverse this entry as an entry error? It is reversed in the books and stays visible as cancelled.';
    if (!(await window.confirm(warning))) return;
    setBusy(true); setFehler('');
    const r = await saveCancelMovement(w, movementId);
    setBusy(false);
    if (r.kind !== 'ok') setFehler(`${item.productLabel}: ${fehlertext(r)}`);
  }

  const grid = '2.2fr 0.55fr 0.95fr 0.9fr 0.9fr 1fr 1fr 1.2fr';

  return (
    <div style={{ marginTop: 28 }} data-partner-items>
      <span className="text-overline" style={{ marginBottom: 10, display: 'block' }}>JOINTLY BOUGHT ITEMS</span>
      <WriteError text={fehler} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {overview.map((p) => (
          <Card key={p.partnerId}>
            <div className="flex items-start justify-between" style={{ marginBottom: 10 }} data-partner-items-partner={p.partnerId}>
              <div>
                <h3 style={{ fontSize: 16, color: '#0F0F10', fontWeight: 500 }}>
                  {p.name}{!p.active && <span style={{ fontSize: 11, color: '#9CA3AF', marginLeft: 8 }}>(inactive)</span>}
                </h3>
                <div style={{ fontSize: 11, color: '#6B7280', marginTop: 4 }} data-partner-items-profit>
                  Profit share: computed <Bhd v={p.profitComputed} /> · released <Bhd v={p.profitReleased} /> · paid out in total <Bhd v={p.paidOut} /> · contributed <Bhd v={p.contributed} />
                </div>
              </div>
              <div style={{ textAlign: 'right', fontSize: 12 }} data-partner-items-total={p.openTotal.toFixed(3)}>
                <div style={{ color: p.openTotal >= 0 ? '#0F0F10' : '#DC2626' }}>{openText(p.openTotal, p.name)}</div>
                <div style={{ color: '#6B7280', fontSize: 11 }}>
                  owed to partner <Bhd v={p.owedToPartner} /> · owed by partner <Bhd v={p.owedByPartner} />
                </div>
                {p.owedToPartner > 0 && p.owedByPartner > 0 && (
                  <Button variant="ghost" disabled={busy} onClick={() => openOffset(p)} data-partner-items-offset={p.partnerId}>Offset items</Button>
                )}
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: grid, gap: 8, fontSize: 10, color: '#6B7280', paddingBottom: 6, borderBottom: '1px solid #E5E9EE' }}>
              <span>ITEM</span><span>SHARE</span><span>COST SHARE</span><span>PAID IN</span><span>PAID OUT</span><span>PROFIT COMPUTED</span><span>PROFIT RELEASED</span><span>OPEN</span>
            </div>
            {p.items.map((it) => {
              const key = `${p.partnerId}:${it.purchaseLineId}`;
              const expanded = !!openRows[key];
              return (
                <div key={key} style={{ borderBottom: '1px solid #F0F1F3', background: key === focusKey ? 'rgba(180,83,9,0.05)' : undefined }} data-partner-item={it.purchaseLineId} data-partner-item-key={key}>
                  <div style={{ display: 'grid', gridTemplateColumns: grid, gap: 8, fontSize: 12, padding: '8px 0', alignItems: 'center' }}>
                    <button type="button" onClick={() => setOpenRows({ ...openRows, [key]: !expanded })} className="cursor-pointer flex items-center gap-1"
                      style={{ background: 'none', border: 'none', textAlign: 'left', color: '#0F0F10', padding: 0 }} data-partner-item-toggle={it.purchaseLineId}>
                      {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span>{it.productLabel}</span>
                      <span style={{ color: '#9CA3AF', fontSize: 11 }}>· {it.purchaseNumber}{it.quantity > 1 ? ` · ${it.quantity} pcs` : ''}</span>
                    </button>
                    <span>{it.sharePct} %</span>
                    {/* v0.8.101 S1 — Altbestand: die enthaltene Vorsteuer ist keine „added cost"; nur echte Zusatzkosten (Reparatur …) heißen so. */}
                    <span className="font-mono" data-partner-item-cost={(it.costShare + it.extraCostShare).toFixed(3)}><Bhd v={it.costShare + it.extraCostShare} />{(it.extraCostShare + it.inputVatInCostShare) !== 0 && <span style={{ fontSize: 10, color: '#9CA3AF' }}> incl. <Bhd v={it.extraCostShare + it.inputVatInCostShare} /> added cost</span>}</span>
                    <span className="font-mono"><Bhd v={it.contributed} /></span>
                    <span className="font-mono"><Bhd v={it.paidOut} /></span>
                    <span className="font-mono"><Bhd v={it.profitComputed} /></span>
                    <span className="font-mono"><Bhd v={it.profitShare} /></span>
                    <span className="font-mono" style={{ color: it.open >= 0 ? '#0F0F10' : '#DC2626' }} data-partner-item-open={it.open.toFixed(3)}><Bhd v={it.open} /></span>
                  </div>
                  {(it.warnings.length > 0 || it.correctionPending) && (
                    <div style={{ fontSize: 11, color: '#B45309', paddingBottom: 6 }} data-partner-item-warning>
                      {it.correctionPending && 'Payouts wait until the settlement is corrected. '}{it.warnings.join(' · ')}
                    </div>
                  )}
                  {expanded && (
                    <div style={{ padding: '4px 0 12px 18px', fontSize: 12 }} data-partner-item-expanded={it.purchaseLineId}>
                      {it.purchaseInputVat > 0 && (
                        <div style={{ color: '#6B7280', marginBottom: 6 }} data-partner-item-input-vat={it.purchaseInputVat.toFixed(3)}>
                          Purchase <Bhd v={it.purchaseGross} /> BHD incl. input VAT <Bhd v={it.purchaseInputVat} /> — LATAIF reclaims the input VAT; the cost share is on <Bhd v={it.purchaseGross - it.purchaseInputVat} /> BHD.
                        </div>
                      )}
                      {canPay && it.costDocs.length > 0 && (
                        <div style={{ marginBottom: 8, color: '#6B7280' }} data-partner-item-cost-docs={it.purchaseLineId}>
                          Open workshop costs of this item — LATAIF pays them as usual; if {p.name} paid the workshop himself, record it here (no cash from LATAIF):
                          {it.costDocs.map((d) => (
                            <div key={d.expenseId} className="flex items-center gap-2" style={{ marginTop: 4 }} data-partner-cost-doc={d.expenseNumber}>
                              <span>{d.expenseNumber} · {d.supplierName} · open <Bhd v={d.open} /> BHD</span>
                              <Button variant="ghost" disabled={busy} data-partner-cost-pay={d.expenseNumber}
                                onClick={() => { setFehler(''); setAmount(d.open.toFixed(3)); setDirect({ partnerId: p.partnerId, partnerName: p.name, doc: d }); }}>
                                Partner paid directly
                              </Button>
                            </div>
                          ))}
                        </div>
                      )}
                      {it.moneyAction !== 'NONE' && (<div style={{ color: '#6B7280', marginBottom: 6 }}>
                        {openText(it.open, p.name)}
                        {it.owedCost > 0 && <> · still to fund for unsold pieces: <Bhd v={it.owedCost} /> BHD</>}
                        {it.offsets !== 0 && <> · offsets <Bhd v={it.offsets} /></>}
                      </div>)}
                      <div className="flex gap-2" style={{ marginBottom: 10 }}>
                        {/* Genau die Geldhandlung, die zum offenen Stand passt — dieselbe Regel prüft der Hauptrechner beim Buchen. */}
                        {!canPay && it.moneyAction !== 'NONE' && (
                          <span style={{ fontSize: 12, color: '#6B7280' }} data-partner-item-no-pay-right>Recording money needs payment rights.</span>
                        )}
                        {canPay && (it.moneyAction === 'PAYS_IN' || it.moneyAction === 'REPAYS') && (
                          <Button variant="secondary" disabled={busy}
                            onClick={() => openForm(it, p.partnerId, p.name, 'CONTRIBUTION')} data-partner-item-contribute={it.purchaseLineId}>
                            {it.moneyAction === 'PAYS_IN' ? 'Partner pays in' : 'Partner repays'}
                          </Button>
                        )}
                        {canPay && it.moneyAction === 'PAY_OUT' && (
                          <Button variant="secondary" disabled={busy || it.correctionPending || it.refundPending}
                            onClick={() => openForm(it, p.partnerId, p.name, 'PAYOUT')} data-partner-item-payout={it.purchaseLineId}>
                            Pay out
                          </Button>
                        )}
                        {/* Partner Etappen 2/3 — Geld, das NICHT über LATAIF lief. */}
                        {canPay && it.participating && it.supplierOpen > 0 && it.prefinanceMax > 0 && (
                          <Button variant="ghost" disabled={busy}
                            onClick={() => openForm(it, p.partnerId, p.name, 'CONTRIBUTION', { method: 'supplier' })} data-partner-item-supplier-direct={it.purchaseLineId}>
                            Paid supplier directly
                          </Button>
                        )}
                        {canPay && it.participating && it.moneyAction !== 'PAYS_IN' && it.prefinanceMax > Math.max(0, -it.open) && (
                          <Button variant="ghost" disabled={busy}
                            onClick={() => openForm(it, p.partnerId, p.name, 'CONTRIBUTION', { beyond: true })} data-partner-item-prefinance={it.purchaseLineId}>
                            Partner pre-finances more
                          </Button>
                        )}
                        {canPay && it.collectable.length > 0 && (
                          <Button variant="ghost" disabled={busy}
                            onClick={() => openForm(it, p.partnerId, p.name, 'PAYOUT', { method: 'collected' })} data-partner-item-collected={it.purchaseLineId}>
                            Partner received sale money
                          </Button>
                        )}
                        {it.moneyAction === 'NONE' && (
                          <span className="flex items-center" style={{ fontSize: 12, color: it.moneyStatus === 'NOTHING_OPEN' ? '#6B7280' : '#16A34A' }}
                            data-partner-item-money-status={it.moneyStatus}>
                            {it.moneyStatus === 'TAKEN_OVER_SETTLED' ? '● Taken over by LATAIF — settled'
                              : it.moneyStatus === 'SETTLED' ? '● Settled — nothing open' : 'Nothing open'}
                          </span>
                        )}
                        {it.ownership.canTakeOver && (
                          <Button variant="ghost" disabled={busy} onClick={() => setOwn({ mode: 'TAKEOVER', target: ownTarget(it) })}
                            data-partner-item-takeover={it.purchaseLineId}>Take over (LATAIF alone)</Button>
                        )}
                        {it.ownership.canChange && it.participating && (
                          <Button variant="ghost" disabled={busy} onClick={() => setOwn({ mode: 'CHANGE', target: ownTarget(it) })}
                            data-partner-item-change={it.purchaseLineId}>Change partners</Button>
                        )}
                      </div>
                      {!it.participating && (
                        <div style={{ color: '#6B7280', marginBottom: 6 }} data-partner-item-ended>
                          No longer a partner on this item ({it.endedReason === 'CHANGE' ? 'partners changed' : 'taken over by LATAIF'}) — history below.
                        </div>
                      )}
                      {it.ownership.blocker && (it.ownership.mode === 'ACTIVE' || it.ownership.mode === 'RETURNED_AFTER_END') && (
                        <div style={{ color: '#9CA3AF', fontSize: 11, marginBottom: 6 }}>Take over / change: {it.ownership.blocker}</div>
                      )}
                      <span className="text-overline" style={{ fontSize: 10 }}>SALES</span>
                      {it.sales.length === 0 && <div style={{ color: '#9CA3AF', margin: '4px 0 8px' }}>Not sold yet.</div>}
                      {it.sales.map((s) => (
                        <div key={s.invoiceLineId} style={{ padding: '8px 0', borderBottom: '1px solid #F0F1F3' }} data-partner-item-sale={s.invoiceLineId} data-sale-state={s.state}
                          data-sale-fee={s.cardFee.toFixed(3)} data-sale-added-costs={s.addedCosts.toFixed(3)} data-sale-profit={s.profit.toFixed(3)} data-sale-partner-share={s.partnerShare.toFixed(3)}>
                          <div className="flex items-center justify-between" style={{ marginBottom: 6 }}>
                            <span style={{ fontSize: 12 }}>
                              <strong style={{ fontWeight: 500 }}>{s.invoiceNumber || '(deleted line)'}</strong>
                              <span style={{ color: '#9CA3AF' }}> · {s.invoiceStatus} · qty {s.quantity}</span>
                              {s.state === 'SETTLED' && <span style={{ color: '#16A34A', marginLeft: 8 }}>● settled</span>}
                              {s.state === 'UNSETTLED' && !s.blocker && <span style={{ color: '#B45309', marginLeft: 8 }}>● not settled yet</span>}
                              {s.state === 'NEEDS_CORRECTION' && <span style={{ color: '#B45309', marginLeft: 8 }}>● {s.changedAfterSettlement}</span>}
                              {s.blocker && <span style={{ color: '#9CA3AF', marginLeft: 8 }}>— {s.blocker}</span>}
                            </span>
                            {s.settleable && (
                              <Button variant="primary" disabled={busy} onClick={() => setSettleFor({ sale: s, itemLabel: it.productLabel, partnerName: p.name, sharePct: it.sharePct })}
                                data-partner-item-settle={s.invoiceLineId}>{s.state === 'NEEDS_CORRECTION' ? 'Correct settlement' : 'Settle sale'}</Button>
                            )}
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: `repeat(${(s.settled ? 7 : 6) + (s.addedCosts !== 0 ? 1 : 0)}, 1fr)`, gap: 8, fontSize: 12 }}>
                            {([
                              ['Net sale', s.net], ['Cost', s.cost], ['Card fee', s.cardFee], ...(s.addedCosts !== 0 ? [['Added costs', s.addedCosts] as [string, number]] : []), ['Profit', s.profit],
                              [`${p.name} ${it.sharePct} %`, s.partnerShare], ['LATAIF', s.lataifShare],
                              ...(s.settled ? [['Released', s.released] as [string, number]] : []),
                            ] as Array<[string, number]>).map(([label, v]) => (
                              <div key={label}>
                                <div style={{ color: '#9CA3AF', fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 2 }}>{label}</div>
                                <div className="font-mono" style={{ fontWeight: label === 'Profit' ? 600 : 400 }}
                                  {...(label === 'LATAIF' ? { 'data-partner-item-lataif-share': s.lataifShare.toFixed(3) } : {})}><Bhd v={v} /></div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                      <span className="text-overline" style={{ fontSize: 10, marginTop: 8, display: 'block' }}>BOOKINGS</span>
                      {it.movements.length === 0 && <div style={{ color: '#9CA3AF', marginTop: 4 }}>None yet.</div>}
                      {it.movements.map((m) => (
                        <div key={m.id} className="flex items-center justify-between" style={{ padding: '3px 0', color: m.cancelled ? '#9CA3AF' : '#0F0F10', textDecoration: m.cancelled ? 'line-through' : 'none' }}
                          data-partner-item-movement={m.kind}>
                          <span>
                            {m.occurredAt} · {KIND_LABEL[m.kind] ?? m.kind}{m.invoiceNumber ? ` ${m.invoiceNumber}` : ''}
                            {m.method ? ` · ${m.method}` : ''} · <Bhd v={m.amount} /> BHD{m.detail ? ` · ${m.detail}` : ''}{m.note ? ` · ${m.note}` : ''}
                          </span>
                          {canPay && !m.cancelled && m.kind !== 'SUPPLIER_RETURN' && m.kind !== 'TAKEOVER' && m.method !== 'offset' && (
                            <button type="button" disabled={busy} onClick={() => void cancelMove(it, m.id, m.kind)} className="cursor-pointer"
                              style={{ background: 'none', border: 'none', color: '#9CA3AF', fontSize: 11 }} data-partner-item-cancel={m.id}>reverse (entry error)</button>
                          )}
                          {canPay && !m.cancelled && (m.kind === 'CONTRIBUTION' || m.kind === 'PAYOUT') && (m.method !== 'offset' || !!m.invoiceNumber) && (
                            <button type="button" disabled={busy} onClick={() => openEdit(it, p.partnerId, p.name, m)} className="cursor-pointer"
                              style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 11 }} data-partner-item-edit={m.id}>edit</button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </Card>
        ))}
      </div>

      <SettleSaleModal target={settleFor} onClose={() => setSettleFor(null)} />
      <OwnershipChangeModal mode={own?.mode ?? null} target={own?.target ?? null} partners={partners} onClose={() => setOwn(null)} />

      <Modal open={!!form} onClose={() => setForm(null)} width={460}
        title={form?.replaces ? `Edit ${form.kind === 'PAYOUT' ? 'payout to' : 'payment from'} ${form.partnerName}` : form?.kind === 'PAYOUT' ? `Pay out to ${form?.partnerName ?? ''}`
          : `${form?.item.moneyAction === 'REPAYS' ? 'Repayment' : 'Payment'} from ${form?.partnerName ?? ''}`}>
        {form && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <WriteError text={fehler} />
            <p style={{ fontSize: 12, color: '#6B7280' }}>
              {form.item.productLabel} · {form.item.purchaseNumber} — {openText(form.item.open, form.partnerName)}.{' '}
              {form.kind === 'CONTRIBUTION'
                ? (form.item.moneyAction === 'REPAYS'
                  ? 'Money the partner pays back to LATAIF on this item — at most what they owe.'
                  : 'The partner pays in their share of the cost of this item — at most what is still open. It is not a supplier payment — LATAIF pays the supplier once, on the purchase.')
                : 'Money LATAIF pays the partner from this item — at most what LATAIF owes on it.'}
            </p>
            <Input required label="AMOUNT (BHD)" type="number" step="0.001" value={amount} onChange={(e) => setAmount(e.target.value)} data-partner-item-amount />
            <p style={{ fontSize: 11, color: '#9CA3AF', marginTop: -8 }} data-partner-item-max>
              {form.kind === 'CONTRIBUTION' && method === 'supplier'
                ? `At most ${fmt(Math.min(form.item.prefinanceMax, form.item.supplierOpen))} BHD — still unpaid to the supplier: ${fmt(form.item.supplierOpen)} BHD`
                : form.kind === 'PAYOUT' && method === 'collected'
                  ? `At most ${fmt(form.item.collectable.find((c) => c.invoiceId === collectInvoice)?.open ?? 0)} BHD — still open on the invoice`
                : form.kind === 'CONTRIBUTION' && beyond
                  ? `At most ${fmt(form.item.prefinanceMax)} BHD (his share and the share of the others)`
                  : `At most ${fmt(Math.abs(form.item.open))} BHD`}
            </p>
            <Input required label="DATE" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>METHOD</span>
              <div className="flex gap-2">
                {(form.kind === 'CONTRIBUTION' && form.item.supplierOpen > 0 ? ['cash', 'bank', 'benefit', 'supplier'] as const
                  : form.kind === 'PAYOUT' && form.item.collectable.length > 0 ? ['cash', 'bank', 'benefit', 'collected'] as const
                  : ['cash', 'bank', 'benefit'] as const).map((m) => (
                  <button key={m} type="button" onClick={() => setMethod(m)} className="cursor-pointer rounded" data-partner-item-method={m}
                    style={{ padding: '8px 14px', fontSize: 13, border: `1px solid ${method === m ? '#0F0F10' : '#D5D9DE'}`, color: method === m ? '#0F0F10' : '#6B7280', background: method === m ? 'rgba(15,15,16,0.06)' : 'transparent' }}>
                    {m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : m === 'benefit' ? 'Benefit' : m === 'supplier' ? 'Paid supplier directly' : 'Partner received sale money'}
                  </button>
                ))}
              </div>
              {method === 'collected' && (
                <div style={{ marginTop: 8 }}>
                  <select value={collectInvoice} onChange={(e) => setCollectInvoice(e.target.value)} data-partner-item-collect-invoice
                    style={{ width: '100%', padding: '8px 6px', border: '1px solid #D5D9DE', borderRadius: 6 }}>
                    {form.item.collectable.map((c) => <option key={c.invoiceId} value={c.invoiceId}>{c.invoiceNumber} · open {fmt(c.open)}</option>)}
                  </select>
                  <p style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }}>
                    The client paid this amount to the partner, not to LATAIF. The invoice is paid by it; the partner now holds LATAIF's money — it is set against what LATAIF owes him (if he holds more, he owes LATAIF the difference). No cash or bank of LATAIF moves.
                  </p>
                </div>
              )}
              {method === 'supplier' && (
                <p style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }} data-partner-item-supplier-hint>
                  The partner paid the supplier of {form.item.purchaseNumber} himself. The supplier debt goes down, LATAIF owes the partner this amount less his own share — no cash or bank of LATAIF moves.
                </p>
              )}
            </div>
            {form.kind === 'CONTRIBUTION' && method !== 'supplier' && form.item.prefinanceMax > Math.max(0, -form.item.open) && (
              <label style={{ fontSize: 12, display: 'flex', gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={beyond} onChange={(e) => setBeyond(e.target.checked)} data-partner-item-beyond />
                More than his own share (he pre-finances the share of the others; LATAIF owes him the difference)
              </label>
            )}
            <Input label="NOTE" placeholder="Optional" value={note} onChange={(e) => setNote(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
              <Button variant="primary" disabled={busy || !amount || parseFloat(amount) <= 0} onClick={() => void saveMove()} data-partner-item-save>Confirm</Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!direct} onClose={() => setDirect(null)} width={460} title={`Paid directly by ${direct?.partnerName ?? ''}`}>
        {direct && (
          <div style={{ fontSize: 13 }} data-partner-direct-modal={direct.doc.expenseNumber}>
            <p style={{ color: '#6B7280', marginBottom: 10 }}>
              {direct.doc.expenseNumber} · {direct.doc.supplierName} · open {direct.doc.open.toFixed(3)} BHD. The workshop debt goes down by this amount and
              LATAIF owes {direct.partnerName} the same amount — no cash or bank of LATAIF moves. His own cost share follows separately from his share percentage.
            </p>
            <Input label="Amount (BHD)" value={amount} onChange={(e) => setAmount(e.target.value)} data-partner-direct-amount />
            <WriteError text={fehler} />
            <div className="flex justify-end gap-2" style={{ marginTop: 12 }}>
              <Button variant="ghost" onClick={() => setDirect(null)}>Cancel</Button>
              <Button variant="primary" disabled={busy || !amount || parseFloat(amount) <= 0} onClick={() => void saveDirect()} data-partner-direct-save>Confirm</Button>
            </div>
          </div>
        )}
      </Modal>
      <Modal open={!!offset} onClose={() => setOffset(null)} width={520} title={`Offset items — ${offset?.partner.name ?? ''}`}>
        {offset && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <WriteError text={fehler} />
            <p style={{ fontSize: 12, color: '#6B7280' }}>
              What LATAIF owes the partner on one item is set off against what the partner owes on another. No money moves; both items show the offset.
            </p>
            <label style={{ fontSize: 12 }}>LATAIF owes on
              <select value={offset.from} onChange={(e) => setOffset({ ...offset, from: e.target.value })} data-partner-offset-from
                style={{ width: '100%', padding: '8px 6px', border: '1px solid #D5D9DE', borderRadius: 6, marginTop: 4 }}>
                {offset.partner.items.filter((i) => i.open > 0).map((i) => <option key={i.purchaseLineId} value={i.purchaseLineId}>{i.productLabel} · {i.purchaseNumber} · {fmt(i.open)}</option>)}
              </select>
            </label>
            <label style={{ fontSize: 12 }}>Partner owes on
              <select value={offset.to} onChange={(e) => setOffset({ ...offset, to: e.target.value })} data-partner-offset-to
                style={{ width: '100%', padding: '8px 6px', border: '1px solid #D5D9DE', borderRadius: 6, marginTop: 4 }}>
                {offset.partner.items.filter((i) => i.open < 0).map((i) => <option key={i.purchaseLineId} value={i.purchaseLineId}>{i.productLabel} · {i.purchaseNumber} · {fmt(-i.open)}</option>)}
              </select>
            </label>
            <Input required label="AMOUNT (BHD)" type="number" step="0.001" value={amount} onChange={(e) => setAmount(e.target.value)} data-partner-offset-amount />
            <Input required label="DATE" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            <Input label="NOTE" placeholder="Optional" value={note} onChange={(e) => setNote(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setOffset(null)}>Cancel</Button>
              <Button variant="primary" disabled={busy || !amount || parseFloat(amount) <= 0 || !offset.from || !offset.to} onClick={() => void saveOffset()} data-partner-offset-save>Confirm</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
