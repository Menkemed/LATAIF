// v0.8.123 — „Change payment method" an allen Masken mit echten Geldzahlungen (Einkauf, Ausgabe, Rechnung, Reparatur,
// Anzahlung; Banking-Liste für Agent, Partner, Metall, Darlehen, Guthaben-Rückzahlungen, Vorauszahlung, Altgold; Agentenanteil;
// Steuerzahlung).
//
// EIN Baustein: Knopf → kleines Formular (neuer Weg, bei Karte die Kartenart, Grund Pflicht) → am Primary die Hausfolge
// (`changePaymentMethodOnPrimary`), am PC2 derselbe geprüfte Auftrag `payments.change_method`. Die Zahlung behält Kennung,
// Betrag und Tag; gebucht wird am ORIGINALTAG (Rückbuchung + Neubuchung). Nur ADMIN (perm.isOwner) sieht den Knopf.
import { useState } from 'react';
import { usePermission } from '@/hooks/usePermission';
import { useSharedWrites } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { CARD_BRAND_OPTIONS, type CardBrand } from '@/core/finance/card-fees';
import { changePaymentMethodOnPrimary, paymentMethodChangeBody } from '@/core/payments/payment-method-house';
import {
  ALLOWED_METHODS, CARD_FEE_KINDS, KIND_HAS_REVISION,
  type MoneyMethod, type PaymentKind, type PaymentMethodChangeRequest,
} from '@/core/payments/payment-method-change';

const LABEL: Record<MoneyMethod, string> = { cash: 'Cash', bank: 'Bank', benefit: 'Benefit', card: 'Card' };

/** Welche Wege je Art angeboten werden (dieselbe Liste prüft das Haus). */
export function methodsFor(kind: PaymentKind): MoneyMethod[] {
  return [...ALLOWED_METHODS[kind]];
}

/** Der Geldweg einer Zeile — null = kein Geld (Guthaben, Verrechnung, Anrechnung …): dann kein Knopf. */
export function moneyMethodOf(method: string | null | undefined): MoneyMethod | null {
  const m = String(method ?? '').toLowerCase();
  if (m === 'cash') return 'cash';
  if (m === 'bank' || m === 'bank_transfer') return 'bank';
  if (m === 'benefit') return 'benefit';
  if (m === 'card') return 'card';
  return null;
}

interface Props {
  kind: PaymentKind;
  paymentId: string;
  currentMethod: string | null | undefined;
  currentCardBrand?: string | null;
  /** Fassung des Belegs, wie dieser Bildschirm ihn sah (PC2 Pflicht). */
  revision?: number | null;
  /** Für das Neuladen der Anzahlungen am Auftrag. */
  documentId?: string;
  onDone?: () => void;
}

export function ChangePaymentMethod({ kind, paymentId, currentMethod, currentCardBrand, revision, documentId, onDone }: Props) {
  const perm = usePermission();
  const w = useSharedWrites();
  const [open, setOpen] = useState(false);
  const alt = moneyMethodOf(currentMethod);
  const angebot = methodsFor(kind);
  const [method, setMethod] = useState<MoneyMethod>(() => angebot.find(m => m !== alt) ?? 'cash');
  const [brand, setBrand] = useState<CardBrand>('normal');
  const [reason, setReason] = useState('');

  if (!perm.isOwner || !alt) return null;
  const mitKarte = CARD_FEE_KINDS.includes(kind);
  const altBrand = String(currentCardBrand ?? 'normal');
  const unveraendert = method === alt && (method !== 'card' || !mitKarte || brand === altBrand);
  // Am PC2 Pflicht: die gesehene Fassung des Belegs — bei einem Beleg ohne Fassungsspalte genügt der gesehene Weg.
  const fassungFehlt = w.remote && KIND_HAS_REVISION[kind] && !revision;

  async function speichern() {
    if (!reason.trim() || unveraendert) return;
    if (fassungFehlt) { return; }
    const req: PaymentMethodChangeRequest = {
      kind, paymentId, newMethod: method, ...(method === 'card' && mitKarte ? { cardBrand: brand } : {}),
      reason: reason.trim(), ...(revision ? { expectedRevision: revision } : {}),
      expectedMethod: String(currentMethod ?? ''),
    };
    if (!await w.ok('payments.change_method', {
      local: () => changePaymentMethodOnPrimary(req, documentId),
      remote: () => paymentMethodChangeBody(req),
    })) return;
    setOpen(false); setReason('');
    onDone?.();
  }

  if (!open) {
    return (
      <button type="button" data-change-method={paymentId} onClick={(e) => { e.stopPropagation(); w.clear(); setOpen(true); }}
        className="cursor-pointer" title="Change payment method (correction on the original day)"
        style={{ padding: '2px 8px', fontSize: 11, background: 'none', border: '1px solid #D5D9DE', borderRadius: 4, color: '#4B5563' }}>
        Change method
      </button>
    );
  }

  return (
    <div data-change-method-form={paymentId} onClick={(e) => e.stopPropagation()} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, border: '1px solid #E5E9EE', borderRadius: 6, background: '#FAFBFC', minWidth: 240 }}>
      <div style={{ fontSize: 11, color: '#6B7280' }}>
        Now: <strong>{LABEL[alt]}{alt === 'card' && currentCardBrand ? ` (${currentCardBrand})` : ''}</strong> — amount and date stay; the booking is corrected on the original day.
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <select data-change-method-select value={method} onChange={e => setMethod(e.target.value as MoneyMethod)}
          style={{ padding: '4px 6px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 4 }}>
          {angebot.map(m => <option key={m} value={m}>{LABEL[m]}</option>)}
        </select>
        {method === 'card' && mitKarte && (
          <select data-change-method-brand value={brand} onChange={e => setBrand(e.target.value as CardBrand)}
            style={{ padding: '4px 6px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 4 }}>
            {CARD_BRAND_OPTIONS.map(b => <option key={b.id} value={b.id}>{b.label}</option>)}
          </select>
        )}
      </div>
      <input data-change-method-reason value={reason} onChange={e => setReason(e.target.value)} maxLength={500}
        placeholder="Reason (required)" style={{ padding: '4px 6px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 4 }} />
      <WriteError text={w.fehler || (fassungFehlt ? 'This record has no revision loaded — reload the page first.' : '')} />
      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
        <button type="button" onClick={() => { setOpen(false); w.clear(); }} className="cursor-pointer"
          style={{ padding: '3px 10px', fontSize: 12, background: 'none', border: '1px solid #D5D9DE', borderRadius: 4 }}>Cancel</button>
        <button type="button" data-change-method-save disabled={w.busy || !reason.trim() || unveraendert} onClick={() => { void speichern(); }}
          className="cursor-pointer"
          style={{ padding: '3px 10px', fontSize: 12, border: 'none', borderRadius: 4, background: '#0F172A', color: '#fff', opacity: (w.busy || !reason.trim() || unveraendert) ? 0.5 : 1 }}>
          Change method
        </button>
      </div>
    </div>
  );
}
