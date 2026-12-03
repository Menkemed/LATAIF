// v0.8.121 — „I collected from customer": die Wahl bei „Create Invoice" und die beiden Abzüge des Agentenanteils.
// Eine Komponente für alle Stellen (Transfer anlegen, Verkauf, Create Invoice in Liste und Detailseite).
import { TRANSFER_COLLECTION_OPTIONS } from '@/core/agents/transfer-rules';

export interface DeductFlags {
  deductVat: boolean; deductCardFees: boolean;
  /** Vormerkung der Abrechnungsart (v0.8.121): null = nicht vorgemerkt; fehlt = Maske ohne Vormerkung. */
  plan?: 'AGENT' | 'CUSTOMER' | null;
}

/** Die Vorbelegung einer Maske aus dem Transfer (Abzüge + Vormerkung). */
export function deductFlagsOf(t?: { deductVat?: boolean; deductCardFees?: boolean; collectionPlan?: 'AGENT' | 'CUSTOMER' } | null): DeductFlags {
  return { deductVat: t?.deductVat === true, deductCardFees: t?.deductCardFees === true, plan: t?.collectionPlan ?? null };
}

/** Der Teil eines Rumpfs (mark_sold): Abzüge und die Vormerkung — nur wenn gesetzt oder gegenüber `before` geändert
 *  (ohne Vormerkung bleibt der Rumpf wie bisher). */
export function deductFlagsBody(f: DeductFlags, before?: 'AGENT' | 'CUSTOMER' | null): Record<string, unknown> {
  const plan = f.plan ?? null;
  const send = plan !== null || (before ?? null) !== null;
  return { deductVat: f.deductVat, deductCardFees: f.deductCardFees, ...(send && f.plan !== undefined ? { collectionPlan: plan } : {}) };
}

const PLAN_OPTIONS: ReadonlyArray<{ id: 'AGENT' | 'CUSTOMER' | null; label: string }> = [
  { id: null, label: 'Not set' },
  { id: 'AGENT', label: 'Agent collected' },
  { id: 'CUSTOMER', label: 'I collected from customer' },
];

/** Vormerkung „Who will collect?" — unabhängig von den Abzügen; vor „Create Invoice" änderbar. */
export function AgentCollectionPlan({ value, onChange, disabled }: {
  value: 'AGENT' | 'CUSTOMER' | null; onChange: (v: 'AGENT' | 'CUSTOMER' | null) => void; disabled?: boolean;
}) {
  return (
    <div data-collection-plan-choice>
      <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>WHO WILL COLLECT FROM THE BUYER? (PLANNED)</span>
      <div className="flex gap-2 flex-wrap">
        {PLAN_OPTIONS.map((o) => {
          const on = value === o.id;
          return (
            <button key={o.label} type="button" data-collection-plan={o.id ?? 'NONE'} disabled={disabled}
              onClick={() => onChange(o.id)}
              className="cursor-pointer rounded transition-all"
              style={{
                padding: '5px 10px', fontSize: 11,
                border: `1px solid ${on ? '#0F0F10' : '#D5D9DE'}`,
                color: on ? '#0F0F10' : '#6B7280',
                background: on ? 'rgba(15,15,16,0.06)' : 'transparent',
              }}>{o.label}</button>
          );
        })}
      </div>
    </div>
  );
}

/** Die beiden unabhängigen Checkboxen (Standard: aus). Wirken ausschließlich für „I collected from customer". */
export function AgentDeductCheckboxes({ value, onChange, disabled, compact, withPlan }: {
  value: DeductFlags; onChange: (v: DeductFlags) => void; disabled?: boolean; compact?: boolean; withPlan?: boolean;
}) {
  return (
    <div data-agent-deducts style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {withPlan && (
        <AgentCollectionPlan value={value.plan ?? null} disabled={disabled} onChange={(plan) => onChange({ ...value, plan })} />
      )}
      {!compact && (
        <span className="text-overline" style={{ display: 'block' }}>AGENT SHARE — ONLY FOR "I COLLECTED FROM CUSTOMER"</span>
      )}
      <label className="flex items-center gap-2 cursor-pointer" style={{ fontSize: 12, color: '#0F0F10' }}>
        <input type="checkbox" data-deduct-vat checked={value.deductVat} disabled={disabled}
          onChange={(e) => onChange({ ...value, deductVat: e.target.checked })} />
        <span>Deduct VAT</span>
      </label>
      <label className="flex items-center gap-2 cursor-pointer" style={{ fontSize: 12, color: '#0F0F10' }}>
        <input type="checkbox" data-deduct-card-fees checked={value.deductCardFees} disabled={disabled}
          onChange={(e) => onChange({ ...value, deductCardFees: e.target.checked })} />
        <span>Deduct Credit Card Fees</span>
      </label>
    </div>
  );
}

/** „Who collected?" — Agent collected (wie bisher) oder I collected from customer. */
export function AgentCollectionChoice({ value, onChange, disabledCustomer, disabledReason }: {
  value: 'AGENT' | 'CUSTOMER'; onChange: (v: 'AGENT' | 'CUSTOMER') => void; disabledCustomer?: boolean; disabledReason?: string;
}) {
  return (
    <div data-collection-choice>
      <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>WHO COLLECTED FROM THE BUYER?</span>
      <div className="flex gap-2">
        {TRANSFER_COLLECTION_OPTIONS.map((o) => {
          const off = o.id === 'CUSTOMER' && disabledCustomer;
          const on = value === o.id;
          return (
            <button key={o.id} type="button" data-collection={o.id} disabled={off}
              title={off ? disabledReason : o.hint}
              onClick={() => { if (!off) onChange(o.id); }}
              className="cursor-pointer rounded transition-all"
              style={{
                padding: '7px 14px', fontSize: 12, opacity: off ? 0.45 : 1,
                border: `1px solid ${on ? '#0F0F10' : '#D5D9DE'}`,
                color: on ? '#0F0F10' : '#6B7280',
                background: on ? 'rgba(15,15,16,0.06)' : 'transparent',
              }}>{o.label}</button>
          );
        })}
      </div>
      {disabledCustomer && disabledReason && (
        <div style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }}>{disabledReason}</div>
      )}
    </div>
  );
}
