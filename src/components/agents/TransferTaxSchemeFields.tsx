// Owner 10.12.2026 — „Create Invoice" eines Transfers: die Steuerart jeder Rechnungszeile wird AUSDRÜCKLICH gewählt.
// Keine Vorauswahl (auch nicht aus dem Artikel); ohne vollständige Wahl ist „Create Invoice" gesperrt (Liste, Detailseite,
// Sammelrechnung — am Primary wie am PC2). Die Hausfolge prüft dasselbe noch einmal (`assertTransferTaxSchemes`).
import { TRANSFER_TAX_SCHEMES, TRANSFER_TAX_SCHEME_LABEL, type TransferTaxScheme } from '@/core/agents/transfer-rules';

interface Props {
  items: ReadonlyArray<{ id: string; label: string }>;
  value: Readonly<Record<string, TransferTaxScheme>>;
  onChange: (next: Record<string, TransferTaxScheme>) => void;
}

function pill(active: boolean) {
  return {
    padding: '5px 10px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
    border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
    color: active ? '#0F0F10' : '#6B7280',
    background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
  } as const;
}

export function TransferTaxSchemeFields({ items, value, onChange }: Props) {
  const set = (id: string, s: TransferTaxScheme) => onChange({ ...value, [id]: s });
  const all = (s: TransferTaxScheme) => onChange(Object.fromEntries(items.map((i) => [i.id, s])));
  const offen = items.filter((i) => !value[i.id]).length;
  return (
    <div data-testid="transfer-tax-scheme" style={{ marginBottom: 16 }}>
      <span className="text-overline" style={{ display: 'block', marginBottom: 6 }}>TAX SCHEME</span>
      {items.length > 1 && (
        <div className="flex gap-2" style={{ marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: '#6B7280' }}>All lines:</span>
          {TRANSFER_TAX_SCHEMES.map((s) => (
            <button key={s} type="button" data-testid={`transfer-tax-all-${s}`} onClick={() => all(s)} style={pill(false)}>
              {TRANSFER_TAX_SCHEME_LABEL[s]}
            </button>
          ))}
        </div>
      )}
      {items.map((i) => (
        <div key={i.id} className="flex gap-2" style={{ alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
          {items.length > 1 && <span style={{ fontSize: 12, color: '#4B5563', minWidth: 120 }}>{i.label}</span>}
          {TRANSFER_TAX_SCHEMES.map((s) => (
            <button key={s} type="button" data-testid={`transfer-tax-${i.id}-${s}`} aria-pressed={value[i.id] === s}
              onClick={() => set(i.id, s)} style={pill(value[i.id] === s)}>
              {TRANSFER_TAX_SCHEME_LABEL[s]}
            </button>
          ))}
        </div>
      ))}
      <p style={{ fontSize: 11, color: offen > 0 ? '#B45309' : '#6B7280', marginTop: 4 }}>
        {offen > 0
          ? 'Choose the tax scheme — it is not taken from the item. The invoice amount stays the same.'
          : 'The invoice amount stays the same; only its VAT split follows the chosen scheme.'}
      </p>
    </div>
  );
}
