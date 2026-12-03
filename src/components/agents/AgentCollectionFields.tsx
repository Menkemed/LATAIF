// v0.8.121 — „I collected from customer": die Wahl bei „Create Invoice" und die beiden Abzüge des Agentenanteils.
// Eine Komponente für alle Stellen (Transfer anlegen, Verkauf, Create Invoice in Liste und Detailseite).
import { TRANSFER_COLLECTION_OPTIONS } from '@/core/agents/transfer-rules';

export interface DeductFlags { deductVat: boolean; deductCardFees: boolean }

/** Die beiden unabhängigen Checkboxen (Standard: aus). Wirken ausschließlich für „I collected from customer". */
export function AgentDeductCheckboxes({ value, onChange, disabled, compact }: {
  value: DeductFlags; onChange: (v: DeductFlags) => void; disabled?: boolean; compact?: boolean;
}) {
  return (
    <div data-agent-deducts style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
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
