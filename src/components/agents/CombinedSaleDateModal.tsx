// „Correct sale date" einer Sammelrechnung (nur am Primary): bisherige und neue Tage aller Artikel, die Zahlungen, der
// Pflichtgrund. Gleicher Verkaufstag → ein Feld für alle, der Rechnungstag folgt. Verschiedene → je Artikel ein eigenes Feld,
// nichts wird vereinheitlicht. Geprüft wird im Haus (`correctCombinedSaleDatesInHouse`), hier nur geführt.
import { useMemo, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { Bhd } from '@/components/ui/Bhd';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useProductStore } from '@/stores/productStore';
import { correctCombinedSaleDatesOnPrimary } from '@/core/agents/combined-sale-date';
import { localDay } from '@/core/ledger/correction-dates';
import { isDurabilityDegraded } from '@/core/bridge/durability-state';
import { withUnsavedNotice } from '@/core/data/unsaved-notice';
import { displayDay, displayDaysIn } from '@/core/utils/display-date';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { productDisplayName } from '@/core/products/display-name';
import type { AgentTransfer, Invoice } from '@/core/models/types';

interface Props {
  invoice: Invoice;
  /** ALLE Transfers dieser Rechnung. */
  transfers: readonly AgentTransfer[];
  /** `ungespeichert`: gebucht, aber noch nicht auf der Platte — der Hinweis muss das Fenster überleben. */
  onClose: (ungespeichert?: string) => void;
  onDone: () => void;
}

const tag = (v?: string | null): string => (v ? String(v).slice(0, 10) : '');
const letzter = (tage: string[]): string => tage.reduce((a, b) => (b > a ? b : a), '');

export function CombinedSaleDateModal({ invoice, transfers, onClose, onDone }: Props) {
  const products = useProductStore((s) => s.products);
  const getInvoicePayments = useInvoiceStore((s) => s.getInvoicePayments);
  // Der Stand beim Öffnen: Fassungen und Tage, die der Mensch sieht (die Prüfung im Haus vergleicht sie).
  const [start] = useState(() => ({ invoice, transfers: [...transfers], payments: getInvoicePayments(invoice.id) }));
  const alt = useMemo(() => Object.fromEntries(start.transfers.map((t) => [t.id, tag(t.soldAt)])), [start]);
  const gemeinsam = new Set(Object.values(alt)).size === 1;
  const altRechnung = tag(start.invoice.issuedAt || start.invoice.createdAt);
  const [tage, setTage] = useState<Record<string, string>>(alt);
  const [rechnungstag, setRechnungstag] = useState(altRechnung);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const heute = localDay(new Date().toISOString()) ?? '';
  const ersteZahlung = start.payments.map((p) => tag(p.receivedAt)).sort()[0];
  const neueste = letzter(Object.values(tage));
  const geaendert = rechnungstag !== altRechnung || start.transfers.some((t) => tage[t.id] !== alt[t.id]);
  const vollstaendig = !!rechnungstag && start.transfers.every((t) => !!tage[t.id]);
  const frueheste = letzter(start.transfers.map((t) => tag(t.transferredAt)));

  async function speichern() {
    setBusy(true); setError('');
    try {
      await withUnsavedNotice(() => correctCombinedSaleDatesOnPrimary({
        invoiceId: start.invoice.id, invoiceDate: rechnungstag, saleDates: tage, reason,
        expected: { invoice: start.invoice.revision, transfers: Object.fromEntries(start.transfers.map((t) => [t.id, t.revision])) },
      }));
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }

  const schliessen = () => onClose(error && isDurabilityDegraded() ? error : undefined);

  return (
    <Modal open onClose={schliessen} title="Correct sale date" width={560} footer={
      <>
        {error && <div style={{ fontSize: 12, color: '#DC2626', marginBottom: 10 }} data-combined-error>{displayDaysIn(error)}</div>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={schliessen}>Cancel</Button>
          <Button variant="primary" disabled={busy || !geaendert || !vollstaendig || reason.trim().length < 3}
            onClick={() => void speichern()} data-combined-confirm>
            Correct date
          </Button>
        </div>
      </>
    }>
      <div className="flex flex-col gap-4" data-combined-date-modal>
        <p style={{ fontSize: 12, color: '#4B5563', margin: 0 }}>
          Combined invoice {formatInvoiceDisplayShort(start.invoice)} with {start.transfers.length} items. The invoice number, the payments
          and the due date{start.invoice.dueAt ? ` (${displayDay(start.invoice.dueAt)})` : ''} stay; the invoice is booked again on the new day.
        </p>

        {gemeinsam && (
          <Input label="SALE DATE (ALL ITEMS)" type="date" value={Object.values(tage)[0] ?? ''} min={frueheste || undefined} max={heute}
            onChange={(e) => {
              const v = e.target.value;
              setTage(Object.fromEntries(start.transfers.map((t) => [t.id, v])));
              if (v) setRechnungstag(v);
              setError('');
            }} data-combined-sale-day />
        )}

        <div style={{ border: '1px solid #E5E9EE', borderRadius: 6 }}>
          {start.transfers.map((t) => {
            const p = products.find((x) => x.id === t.productId);
            return (
              <div key={t.id} data-combined-item={t.id} style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 12, padding: '8px 12px',
                alignItems: 'center', fontSize: 12, borderBottom: '1px solid rgba(229,225,214,0.6)' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p ? productDisplayName(p) : '—'}</div>
                  <div className="font-mono" style={{ color: '#6B7280', fontSize: 11 }}>{t.transferNumber}</div>
                </div>
                {gemeinsam ? (
                  <span className="font-mono" style={{ color: '#4B5563' }}>{displayDay(alt[t.id]) || '—'} → <strong style={{ color: '#0F0F10' }}>{displayDay(tage[t.id]) || '—'}</strong></span>
                ) : (
                  <div style={{ width: 160 }}>
                    <Input type="date" aria-label={`Sale date ${t.transferNumber}`} value={tage[t.id] ?? ''} min={tag(t.transferredAt) || undefined} max={heute}
                      onChange={(e) => { setTage({ ...tage, [t.id]: e.target.value }); setError(''); }} data-combined-item-day />
                    <span style={{ fontSize: 11, color: '#6B7280' }}>was {displayDay(alt[t.id]) || '—'}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div>
          <Input label="INVOICE DATE" type="date" value={rechnungstag} min={neueste || undefined}
            max={ersteZahlung && ersteZahlung < heute ? ersteZahlung : heute}
            onChange={(e) => { setRechnungstag(e.target.value); setError(''); }} data-combined-invoice-day />
          <span style={{ fontSize: 11, color: '#6B7280' }}>was {displayDay(altRechnung)} — not before the last sale date{ersteZahlung ? `, not after the first payment (${displayDay(ersteZahlung)})` : ''}</span>
        </div>

        {start.payments.length > 0 && (
          <div style={{ padding: '8px 12px', background: '#F7F5EE', borderRadius: 6, fontSize: 12 }} data-combined-payments>
            <div style={{ color: '#6B7280', marginBottom: 4 }}>Payments — stay unchanged</div>
            {start.payments.map((p) => (
              <div key={p.id} className="flex justify-between font-mono" style={{ color: '#0F0F10' }}>
                <span>{displayDay(p.receivedAt)}</span><span><Bhd v={p.amount} /> BHD</span>
              </div>
            ))}
          </div>
        )}

        <Input label="REASON" required value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. sold on this day, entered later" data-combined-reason />
      </div>
    </Modal>
  );
}
