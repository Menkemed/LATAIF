// v0.8.124 — „Correct Transfer" (Owner 04.12.2026): Von UND Nach einer internen Umbuchung korrigieren.
//
// Derselbe Kern wie „Change method" (`payments.change_method`, Art `bank_transfer`): Grund Pflicht, gesehene Richtung,
// Stichtag/VAT-Sperre, Audit, nur ADMIN. Betrag, Kennung, Datum und Notiz bleiben; die alte Buchung wird am Originaltag
// gegengebucht und am selben Tag mit den neuen Konten neu gebucht — beide Konten in einem Schritt, kein Geld doppelt.
import { useState } from 'react';
import { usePermission } from '@/hooks/usePermission';
import { useSharedWrites } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { changePaymentMethodOnPrimary, paymentMethodChangeBody } from '@/core/payments/payment-method-house';
import { transferEndsOf, type MoneyMethod, type PaymentMethodChangeRequest } from '@/core/payments/payment-method-change';

const KONTEN: Array<{ id: MoneyMethod; label: string }> = [
  { id: 'cash', label: 'Cash' }, { id: 'bank', label: 'Bank' }, { id: 'benefit', label: 'Benefit' },
];
const LABEL: Record<string, string> = { cash: 'Cash', bank: 'Bank', benefit: 'Benefit' };

interface Props { transferId: string; direction: string; onDone?: () => void }

export function CorrectTransfer({ transferId, direction, onDone }: Props) {
  const perm = usePermission();
  const w = useSharedWrites();
  const alt = transferEndsOf(direction);
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState<MoneyMethod>(alt?.from ?? 'cash');
  const [to, setTo] = useState<MoneyMethod>(alt?.to ?? 'bank');
  const [reason, setReason] = useState('');

  if (!perm.isOwner || !alt) return null;
  const gleich = from === to;
  const unveraendert = from === alt.from && to === alt.to;
  const gesperrt = w.busy || !reason.trim() || gleich || unveraendert;

  async function speichern() {
    if (gesperrt) return;
    const req: PaymentMethodChangeRequest = {
      kind: 'bank_transfer', paymentId: transferId, newFromMethod: from, newMethod: to,
      reason: reason.trim(), expectedMethod: direction,
    };
    if (!await w.ok('payments.change_method', {
      local: () => changePaymentMethodOnPrimary(req),
      remote: () => paymentMethodChangeBody(req),
    })) return;
    setOpen(false); setReason('');
    onDone?.();
  }

  const sel = { padding: '4px 6px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 4 } as const;
  if (!open) {
    return (
      <button type="button" data-correct-transfer={transferId}
        onClick={(e) => { e.stopPropagation(); w.clear(); setFrom(alt.from); setTo(alt.to); setOpen(true); }}
        className="cursor-pointer" title="Correct the accounts of this transfer (correction on the original day)"
        style={{ padding: '2px 8px', fontSize: 11, background: 'none', border: '1px solid #D5D9DE', borderRadius: 4, color: '#4B5563' }}>
        Correct Transfer
      </button>
    );
  }

  return (
    <div data-correct-transfer-form={transferId} onClick={(e) => e.stopPropagation()}
      style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, border: '1px solid #E5E9EE', borderRadius: 6, background: '#FAFBFC', minWidth: 260 }}>
      <div style={{ fontSize: 11, color: '#6B7280' }}>
        Now: <strong>{LABEL[alt.from]} → {LABEL[alt.to]}</strong> — amount, date and number stay; both accounts are corrected on the original day.
      </div>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
        <span>From</span>
        <select data-correct-transfer-from value={from} onChange={e => setFrom(e.target.value as MoneyMethod)} style={sel}>
          {KONTEN.map(k => <option key={k.id} value={k.id}>{k.label}</option>)}
        </select>
        <span>To</span>
        <select data-correct-transfer-to value={to} onChange={e => setTo(e.target.value as MoneyMethod)} style={sel}>
          {KONTEN.map(k => <option key={k.id} value={k.id}>{k.label}</option>)}
        </select>
      </div>
      <input data-correct-transfer-reason value={reason} onChange={e => setReason(e.target.value)} maxLength={500}
        placeholder="Reason (required)" style={sel} />
      <WriteError text={w.fehler || (gleich ? 'From and To must be different accounts.' : '')} />
      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
        <button type="button" onClick={() => { setOpen(false); w.clear(); }} className="cursor-pointer"
          style={{ padding: '3px 10px', fontSize: 12, background: 'none', border: '1px solid #D5D9DE', borderRadius: 4 }}>Cancel</button>
        <button type="button" data-correct-transfer-save disabled={gesperrt} onClick={() => { void speichern(); }} className="cursor-pointer"
          style={{ padding: '3px 10px', fontSize: 12, border: 'none', borderRadius: 4, background: '#0F172A', color: '#fff', opacity: gesperrt ? 0.5 : 1 }}>
          Correct Transfer
        </button>
      </div>
    </div>
  );
}
