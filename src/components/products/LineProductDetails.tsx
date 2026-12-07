// LineProductDetails — der aufklappbare Details-Bereich einer Belegzeile (Rechnung, Einkauf, Order): Foto, ALLE Specs
// vollständig (lange Werte brechen um statt „…") und die Artikel-Description. Eine Komponente für alle Masken, damit
// keine Maske etwas anderes zeigt. Die Description folgt derselben Regel wie die Rechnung (`extraDescription`):
// steht sie schon im Artikelnamen, erscheint sie nicht doppelt.
import { CollectionProductThumb } from '@/components/products/CollectionProductThumb';
import { useMediaScope } from '@/hooks/useMediaScope';
import { getProductSpecs } from '@/core/utils/product-format';
import { extraDescription } from '@/core/invoices/line-print-product';
import { productDisplayName } from '@/core/products/display-name';
import { ChevronDown } from 'lucide-react';
import type { Category, Product } from '@/core/models/types';

/** Die Description, die der Details-Bereich zeigt ('' = keine). */
export function lineDetailsDescription(product: Product | undefined): string {
  return product ? extraDescription(product.attributes, productDisplayName(product)) : '';
}

/** Gibt es etwas aufzuklappen (Specs oder Description)? Steuert den Details-Knopf. */
export function lineHasDetails(product: Product | undefined, categories: Category[]): boolean {
  return !!product && (getProductSpecs(product, categories).length > 0 || !!lineDetailsDescription(product));
}

interface Props {
  product: Product;
  categories: Category[];
  index: number;
}

export function LineProductDetails({ product, categories, index }: Props) {
  const { tenantId, branchId } = useMediaScope();
  const specs = getProductSpecs(product, categories);
  const description = lineDetailsDescription(product);
  const label = { fontSize: 9, color: '#9CA3AF', letterSpacing: '0.06em', textTransform: 'uppercase' as const, marginBottom: 2 };
  return (
    <div data-line-details-panel={index} style={{
      padding: '14px 16px 16px',
      background: '#FAFBFC',
      borderTop: '1px solid #E5E9EE',
      display: 'grid',
      gridTemplateColumns: '100px minmax(0, 1fr)',
      gap: 18,
      alignItems: 'start',
    }}>
      <div style={{
        width: 100, height: 100, borderRadius: 10,
        background: '#FFFFFF', border: '1px solid #E5E9EE',
        overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <CollectionProductThumb
          product={product}
          tenantId={tenantId}
          branchId={branchId}
          imgStyle={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
          iconSize={32}
        />
      </div>
      <div data-line-details={index} style={{ minWidth: 0 }}>
        {specs.length > 0 && (
          <>
            <div style={{ marginBottom: 8 }}>
              <span style={{ fontSize: 11, color: '#9CA3AF', letterSpacing: '0.04em', textTransform: 'uppercase' }}>Produkt-Specs</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', columnGap: 18, rowGap: 8 }}>
              {specs.map((s, i) => (
                <div key={i} data-line-spec={s.label} style={{ minWidth: 0 }}>
                  <div style={label}>{s.label}</div>
                  <div style={{ fontSize: 12, color: '#0F0F10', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{s.value}</div>
                </div>
              ))}
            </div>
          </>
        )}
        {description && (
          <div data-line-description style={{ marginTop: specs.length > 0 ? 10 : 0 }}>
            <div style={label}>Description</div>
            <div style={{ fontSize: 12, color: '#0F0F10', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{description}</div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Der Knopf „Details ein/aus" für Masken ohne eigenen Zeilenknopf (Offer). */
export function LineDetailsToggle({ index, expanded, onToggle }: { index: number; expanded: boolean; onToggle: () => void }) {
  return (
    <button type="button" data-line-toggle={index} onClick={onToggle}
      title={expanded ? 'Details ausblenden' : 'Produkt-Details anzeigen'}
      className="cursor-pointer"
      style={{
        width: 24, height: 24, borderRadius: 6, flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: expanded ? 'rgba(126,91,239,0.1)' : 'transparent',
        border: '1px solid ' + (expanded ? 'rgba(126,91,239,0.3)' : '#D5D9DE'),
        color: expanded ? '#7E5BEF' : '#6B7280',
        padding: 0,
      }}>
      <ChevronDown size={13} style={{ transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.15s' }} />
    </button>
  );
}
