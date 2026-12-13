// Plan §Banking — Cash + Bank overview + unified transaction log with all 9 types.
import { useEffect, useState, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRightLeft, Wallet, Building2, Smartphone, ArrowUpRight, ArrowDownLeft, ChevronRight } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Bhd } from '@/components/ui/Bhd';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { useBankingStore, transferFlow, transferDirectionFor, type BankTransactionType, type BankAccount } from '@/stores/bankingStore';
import { useSharedRead } from '@/core/data/shared-read';
import { ledgerBalancesFor, LEERE_SALDEN } from '@/core/data/domain-reads';
// CENTRAL-UI-PARITY R6D — die Umbuchung: am Primary die Hausfolge, auf PC2 `banking.transfer`.
import { useSharedWrites, fehlertext } from '@/core/data/shared-write';
import { saveBankTransfer } from '@/core/finance/money-save';
import { WriteError } from '@/components/shared/WriteError';
import { useListState } from '@/hooks/useListNav';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { dayInRange } from '@/core/reports/report-period-lists';
import { ChangePaymentMethod } from '@/components/payments/ChangePaymentMethod';
import { CorrectTransfer } from '@/components/payments/CorrectTransfer';


const TYPE_LABELS: Record<BankTransactionType, string> = {
  SALES_IN: 'Sales',
  PURCHASE_OUT: 'Purchase',
  EXPENSE_OUT: 'Expense',
  LOAN_IN: 'Loan In',
  LOAN_OUT: 'Loan Out',
  PARTNER_INVESTMENT_IN: 'Partner In',
  PARTNER_WITHDRAWAL_OUT: 'Partner Out',
  TRANSFER: 'Transfer',
  REFUND: 'Refund',
  SUPPLIER_PREPAYMENT_OUT: 'Prepayment',
};

const TYPE_COLORS: Record<BankTransactionType, string> = {
  SALES_IN: '#7EAA6E',
  PURCHASE_OUT: '#B77B3A',
  EXPENSE_OUT: '#AA6E6E',
  LOAN_IN: '#6E8AAA',
  LOAN_OUT: '#6E8AAA',
  PARTNER_INVESTMENT_IN: '#7B4AAA',
  PARTNER_WITHDRAWAL_OUT: '#7B4AAA',
  TRANSFER: '#6B7280',
  REFUND: '#D17060',
  SUPPLIER_PREPAYMENT_OUT: '#B77B3A',
};

export function BankingPage() {
  const { transfers, loadTransfers, getTransactions } = useBankingStore();
  const w = useSharedWrites();
  const [transferFehler, setTransferFehler] = useState('');
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showNew, setShowNew] = useState(false);
  const [amount, setAmount] = useState('');
  const [fromAcc, setFromAcc] = useState<BankAccount>('cash');
  const [toAcc, setToAcc] = useState<BankAccount>('bank');
  const [date, setDate] = useState(new Date().toISOString().split('T')[0]);
  const [notes, setNotes] = useState('');
  const [accountFilter, setAccountFilter] = useListState<BankAccount | 'all'>('accountFilter', 'all');
  const [typeFilter, setTypeFilter] = useListState<BankTransactionType | 'all'>('typeFilter', 'all');
  // UX-0136 — einheitlicher Datumsfilter, bleibt beim Zurückgehen.
  const [dateFrom, setDateFrom] = useListState<string>('dateFrom', '');
  const [dateTo, setDateTo] = useListState<string>('dateTo', '');
  // v0.3.3 — gehoverte Transaktions-Zeile fuer das Klick-Highlight.
  const [hoverId, setHoverId] = useState<string | null>(null);

  useEffect(() => { loadTransfers(); }, [loadTransfers]);

  // Dashboard-Shortcut „Transfer" → /banking?new=1 öffnet direkt das Transfer-Modal.
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setTransferFehler('');
      setShowNew(true);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  // getTransactions feuert ~14 SQL-Queries — auf Production-Daten merklich langsam.
  // Vorher lief das doppelt (einmal für allTxs, einmal über getBalances). Wir
  // berechnen die Balances jetzt aus derselben Tx-Liste statt nochmal zu queryn.
  const allTxs = useMemo(() => {
    try { return getTransactions(); }
    catch (err) { console.error('[BankingPage] getTransactions failed:', err); return []; }
  }, [getTransactions, transfers]);

  // M-12 Phase 2 — Salden aus dem Ledger-SSOT (balanceOf) statt Transaktions-Summe,
  // konsistent mit Dashboard + Analytics. Opening lebt im Ledger (Backfill-Button);
  // Karten-Geld liegt auf CARD_CLEARING (brutto−Gebühr) und wird in die Bank-Liquidität
  // eingerechnet (Parität). allTxs bleibt der Bewegungs-Log (Liste + Filter) und dient
  // hier nur als Recompute-Trigger, wenn sich Transaktionen ändern.
  // CENTRAL-UI-PARITY R4A — die Salden kommen aus der gemeinsamen Kernauskunft. Vorher rief
  // diese Seite `balanceOf` direkt; auf einem Rechner ohne Datenbank fing der `catch` den Fehler
  // ab und zeigte drei NULLEN — Zahlen, die wie Salden aussehen und keine sind.
  const salden = useSharedRead('ledger.balances.get', {}, ledgerBalancesFor, LEERE_SALDEN, [allTxs]);
  const balances = { cash: salden.cash, bank: salden.bank, benefit: salden.benefit };
  const filteredTxs = useMemo(() => {
    return allTxs.filter(t => {
      if (accountFilter !== 'all' && t.account !== accountFilter) return false;
      if (typeFilter !== 'all' && t.type !== typeFilter) return false;
      if ((dateFrom || dateTo) && !dayInRange(t.date || t.createdAt, dateFrom, dateTo)) return false;
      return true;
    });
  }, [allTxs, accountFilter, typeFilter, dateFrom, dateTo]);

  const uniqueTypes = useMemo(() => {
    const set = new Set<BankTransactionType>();
    allTxs.forEach(t => set.add(t.type));
    return Array.from(set);
  }, [allTxs]);

  function openTransfer() {
    setTransferFehler('');
    setShowNew(true);
  }

  // R6D — vorher: direkter Store-Aufruf (Zeile, dann Buchung mit verschlucktem Fehler), die Maske
  // schloss sich in jedem Fall. Jetzt schließt sie nur nach einem Erfolg; sonst steht der Grund da.
  async function handleCreate() {
    if (fromAcc === toAcc) return;
    const dir = transferDirectionFor(fromAcc, toAcc);
    if (!dir) return;
    setTransferFehler('');
    const r = await saveBankTransfer(w, { direction: dir, amount, transferDate: date, notes });
    if (r.kind !== 'ok') { setTransferFehler(`Could not create the transfer: ${fehlertext(r)}`); return; }
    setAmount(''); setNotes('');
    setDate(new Date().toISOString().split('T')[0]);
    setShowNew(false);
  }

  // Wenn From == To, Ziel auto-flippen (häufiger Bedienfehler)
  function pickFrom(a: BankAccount) {
    setFromAcc(a);
    if (a === toAcc) {
      const fallback: BankAccount = a === 'cash' ? 'bank' : 'cash';
      setToAcc(fallback);
    }
  }
  function pickTo(a: BankAccount) {
    setToAcc(a);
    if (a === fromAcc) {
      const fallback: BankAccount = a === 'cash' ? 'bank' : 'cash';
      setFromAcc(fallback);
    }
  }

  const ACCOUNT_META: Record<BankAccount, { label: string; icon: string }> = {
    cash:    { label: 'Cash',    icon: '💵' },
    bank:    { label: 'Bank',    icon: '🏦' },
    benefit: { label: 'Benefit', icon: '📱' },
  };

  return (
    <PageLayout
      title="Banking"
      subtitle="Cash, Bank & Benefit (BenefitPay App) — live balances + unified transaction log"
      actions={<Button variant="primary" onClick={openTransfer} data-bank-transfer-open><ArrowRightLeft size={14} /> Transfer</Button>}
    >
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 20, marginBottom: 24 }}>
        <Card>
          <div className="flex items-center gap-3" style={{ marginBottom: 10 }}>
            <div className="rounded-full flex items-center justify-center" style={{ width: 40, height: 40, background: '#E9FF5E' }}>
              <Wallet size={18} style={{ color: '#0F0F10' }} />
            </div>
            <div>
              <span className="text-overline">CASH BALANCE</span>
              <div style={{ fontSize: 11, color: '#6B7280' }}>Physical cash on hand</div>
            </div>
          </div>
          <div style={{ fontSize: 28, fontWeight: 300, color: balances.cash < 0 ? '#AA6E6E' : '#0F0F10', fontVariantNumeric: 'tabular-nums' }}>
            <Bhd v={balances.cash}/> <span style={{ fontSize: 14, color: '#6B7280' }}>BHD</span>
          </div>
        </Card>
        <Card>
          <div className="flex items-center gap-3" style={{ marginBottom: 10 }}>
            <div className="rounded-full flex items-center justify-center" style={{ width: 40, height: 40, background: '#C4E3EC' }}>
              <Building2 size={18} style={{ color: '#0F0F10' }} />
            </div>
            <div>
              <span className="text-overline">BANK BALANCE</span>
              <div style={{ fontSize: 11, color: '#6B7280' }}>Card-net after auto-fees</div>
            </div>
          </div>
          <div style={{ fontSize: 28, fontWeight: 300, color: balances.bank < 0 ? '#AA6E6E' : '#0F0F10', fontVariantNumeric: 'tabular-nums' }}>
            <Bhd v={balances.bank}/> <span style={{ fontSize: 14, color: '#6B7280' }}>BHD</span>
          </div>
        </Card>
        <Card>
          <div className="flex items-center gap-3" style={{ marginBottom: 10 }}>
            <div className="rounded-full flex items-center justify-center" style={{ width: 40, height: 40, background: 'rgba(255,135,48,0.15)' }}>
              <Smartphone size={18} style={{ color: '#FF8730' }} />
            </div>
            <div>
              <span className="text-overline">BENEFIT BALANCE</span>
              <div style={{ fontSize: 11, color: '#6B7280' }}>BenefitPay App transfers</div>
            </div>
          </div>
          <div style={{ fontSize: 28, fontWeight: 300, color: balances.benefit < 0 ? '#AA6E6E' : '#0F0F10', fontVariantNumeric: 'tabular-nums' }}>
            <Bhd v={balances.benefit}/> <span style={{ fontSize: 14, color: '#6B7280' }}>BHD</span>
          </div>
        </Card>
      </div>

      <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <span className="text-overline">TRANSACTIONS ({filteredTxs.length})</span>
        <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
          {(['all', 'cash', 'bank', 'benefit'] as const).map(a => (
            <button key={a} onClick={() => setAccountFilter(a)} style={{
              fontSize: 11, padding: '4px 10px', borderRadius: 999, cursor: 'pointer',
              border: '1px solid ' + (accountFilter === a ? '#0F0F10' : '#D5D9DE'),
              background: accountFilter === a ? '#0F0F10' : 'transparent',
              color: accountFilter === a ? '#FFFFFF' : '#4B5563',
            }}>{a === 'all' ? 'All accounts' : a[0].toUpperCase() + a.slice(1)}</button>
          ))}
          <select value={typeFilter} onChange={e => setTypeFilter(e.target.value as BankTransactionType | 'all')}
            style={{ fontSize: 11, padding: '4px 10px', borderRadius: 6, border: '1px solid #D5D9DE', background: '#FFFFFF' }}>
            <option value="all">All types</option>
            {uniqueTypes.map(t => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
          </select>
        </div>
      </div>

      <DateRangeFilter from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t); }} testId="banking" />
      {filteredTxs.length === 0 ? (
        <div style={{ padding: '60px 0', textAlign: 'center', fontSize: 13, color: '#6B7280' }}>
          No transactions match the selected filters.
        </div>
      ) : (
        <Card noPadding>
          <div style={{ display: 'grid', gridTemplateColumns: '100px 120px 80px 1fr 110px 40px', gap: 12, padding: '12px 16px', borderBottom: '1px solid #E5E9EE' }}>
            {['DATE', 'TYPE', 'ACCOUNT', 'DESCRIPTION', 'AMOUNT', ''].map(h => (
              <span key={h} className="text-overline">{h}</span>
            ))}
          </div>
          <div style={{ maxHeight: 600, overflowY: 'auto' }}>
            {filteredTxs.map(t => {
              // v0.3.3 — Zeile ist anklickbar wenn ein Verfolg-Link existiert.
              const linkable = !!t.link;
              return (
              <div key={t.id}
                onClick={() => { if (t.link) navigate(t.link); }}
                onMouseEnter={() => setHoverId(t.id)}
                onMouseLeave={() => setHoverId(null)}
                title={linkable ? 'Open source document' : undefined}
                style={{
                  display: 'grid', gridTemplateColumns: '100px 120px 80px 1fr 110px 40px',
                  gap: 12, padding: '10px 16px', alignItems: 'center',
                  borderBottom: '1px solid rgba(229,225,214,0.6)',
                  cursor: linkable ? 'pointer' : 'default',
                  background: linkable && hoverId === t.id ? '#F2F4F7' : 'transparent',
                  transition: 'background 0.1s',
                }}>
                <span style={{ fontSize: 12, color: '#4B5563' }}>{t.date?.split('T')[0] || '—'}</span>
                <span style={{
                  fontSize: 10, padding: '2px 8px', borderRadius: 999,
                  background: TYPE_COLORS[t.type] + '15', color: TYPE_COLORS[t.type],
                  justifySelf: 'start', whiteSpace: 'nowrap',
                }}>{TYPE_LABELS[t.type]}</span>
                <span style={{ fontSize: 11, color: '#6B7280', textTransform: 'uppercase' }}>
                  {t.account === 'cash' ? '💵 Cash' : t.account === 'benefit' ? '📱 Benefit' : '🏦 Bank'}
                </span>
                <span style={{
                  fontSize: 12, display: 'flex', alignItems: 'center', gap: 4, overflow: 'hidden',
                  color: linkable ? '#2563EB' : '#4B5563',
                }}>
                  <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {t.description || '—'}
                  </span>
                  {linkable && <ChevronRight size={12} style={{ flexShrink: 0, opacity: 0.65 }} />}
                  {/* v0.8.123 — „Change method" (Originaltag, Grund) für die Geldzahlungen ohne eigene Maske. */}
                  {t.change && (
                    <span data-banking-change={t.id} style={{ marginLeft: 'auto', flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                      <ChangePaymentMethod kind={t.change.kind} paymentId={t.change.paymentId} currentMethod={t.change.method}
                        revision={t.change.revision} onDone={() => loadTransfers()} />
                    </span>
                  )}
                  {/* v0.8.124 — „Correct Transfer“: Von und Nach einer internen Umbuchung (Originaltag, Grund, nur ADMIN). */}
                  {t.correctTransfer && (
                    <span data-banking-transfer={t.correctTransfer.id} style={{ marginLeft: 'auto', flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                      <CorrectTransfer transferId={t.correctTransfer.id} direction={t.correctTransfer.direction} onDone={() => loadTransfers()} />
                    </span>
                  )}
                </span>
                <span className="font-mono" style={{
                  fontSize: 13, textAlign: 'right',
                  color: t.flow === 'in' ? '#7EAA6E' : '#AA6E6E',
                  fontVariantNumeric: 'tabular-nums',
                }}>
                  {t.flow === 'in' ? '+' : '−'} <Bhd v={t.amount}/>
                </span>
                <span style={{ color: t.flow === 'in' ? '#7EAA6E' : '#AA6E6E', display: 'flex', justifyContent: 'center' }}>
                  {t.flow === 'in' ? <ArrowDownLeft size={14} /> : <ArrowUpRight size={14} />}
                </span>
              </div>
              );
            })}
          </div>
        </Card>
      )}

      {transfers.length > 0 && (
        <>
          <div style={{ marginTop: 28, marginBottom: 12 }}>
            <span className="text-overline">TRANSFERS CASH ↔ BANK ↔ BENEFIT</span>
          </div>
          {/* Plan §Banking §13: Transaktionen sind unveränderbar — keine Delete-Buttons. */}
          <Card noPadding>
            {transfers.map(t => {
              const fl = transferFlow(t.direction);
              return (
                <div key={t.id} style={{
                  display: 'grid', gridTemplateColumns: '110px 1fr 120px 2fr',
                  gap: 14, padding: '10px 16px', alignItems: 'center',
                  borderBottom: '1px solid rgba(229,225,214,0.6)',
                }}>
                  <span style={{ fontSize: 12, color: '#4B5563' }}>{t.transferDate}</span>
                  <span style={{ fontSize: 12, color: '#0F0F10' }}>
                    {ACCOUNT_META[fl.from].icon} {ACCOUNT_META[fl.from].label} → {ACCOUNT_META[fl.to].label} {ACCOUNT_META[fl.to].icon}
                  </span>
                  <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={t.amount}/> BHD</span>
                  <span style={{ fontSize: 12, color: '#6B7280' }}>{t.notes || '—'}</span>
                </div>
              );
            })}
          </Card>
        </>
      )}

      <Modal open={showNew} onClose={() => setShowNew(false)} title="Transfer between accounts" width={460}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>FROM</span>
              <div className="flex gap-2" style={{ marginTop: 6, flexWrap: 'wrap' }}>
                {(['cash', 'bank', 'benefit'] as const).map(a => {
                  const active = fromAcc === a;
                  return (
                    <button key={a} onClick={() => pickFrom(a)} className="cursor-pointer rounded" data-bank-transfer-from={a}
                      style={{ padding: '8px 12px', fontSize: 13,
                        border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                        color: active ? '#0F0F10' : '#6B7280',
                        background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                      }}>{ACCOUNT_META[a].icon} {ACCOUNT_META[a].label}</button>
                  );
                })}
              </div>
            </div>
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>TO</span>
              <div className="flex gap-2" style={{ marginTop: 6, flexWrap: 'wrap' }}>
                {(['cash', 'bank', 'benefit'] as const).map(a => {
                  const active = toAcc === a;
                  const disabled = a === fromAcc;
                  return (
                    <button key={a} onClick={() => !disabled && pickTo(a)} data-bank-transfer-to={a}
                      className={disabled ? '' : 'cursor-pointer'}
                      disabled={disabled}
                      style={{ padding: '8px 12px', fontSize: 13, borderRadius: 4,
                        border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                        color: disabled ? '#C5C9CE' : (active ? '#0F0F10' : '#6B7280'),
                        background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                        opacity: disabled ? 0.5 : 1,
                      }}>{ACCOUNT_META[a].icon} {ACCOUNT_META[a].label}</button>
                  );
                })}
              </div>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            <Input required label="AMOUNT (BHD)" type="number" step="0.001" placeholder="0.000" value={amount} onChange={e => setAmount(e.target.value)} autoFocus data-bank-transfer-amount />
            <Input required label="DATE" type="date" value={date} onChange={e => setDate(e.target.value)} data-bank-transfer-date />
          </div>
          <Input label="NOTES" placeholder="Optional" value={notes} onChange={e => setNotes(e.target.value)} data-bank-transfer-notes />
          <WriteError text={transferFehler} />
          <div style={{ fontSize: 12, color: '#6B7280', padding: '8px 0' }}>
            {ACCOUNT_META[fromAcc].icon} {ACCOUNT_META[fromAcc].label} → {ACCOUNT_META[toAcc].label} {ACCOUNT_META[toAcc].icon}
          </div>
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowNew(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleCreate()} disabled={!amount || parseFloat(amount) <= 0 || fromAcc === toAcc || w.busy} data-bank-transfer-save>Create Transfer</Button>
          </div>
        </div>
      </Modal>

    </PageLayout>
  );
}
