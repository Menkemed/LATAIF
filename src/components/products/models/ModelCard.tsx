// ARTIKELVARIANTEN — eine Karte je Modell in der Collection: gemeinsames Bild, verfügbare Größen mit Stückzahl,
// verkaufte Größen durchgestrichen (sichtbar, nicht im Bestand), Preisspanne der verfügbaren Stücke.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Layers } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { Bhd } from '@/components/ui/Bhd';
import { CollectionProductThumb } from '@/components/products/CollectionProductThumb';
import type { Category } from '@/core/models/types';
import type { ModelSummary, VariantImageSegment } from '@/core/products/product-models-view';

interface Props {
  summary: ModelSummary;
  category: Category | undefined;
  tenantId: string | undefined;
  branchId: string | undefined;
  onOpen: () => void;
  /** v0.8.128 — je verschiedenem Foto ein Mini-Bild (weniger als zwei = ein Bild wie bisher); Klick öffnet genau dieses Stück. */
  segments?: VariantImageSegment[];
  onOpenVariant?: (productId: string) => void;
  /** PARTNER-INTEGRATION — z. B. die Partner-Kennzeichnung neben dem Modellnamen. */
  titleExtra?: ReactNode;
}

export function ModelCard({ summary, category, tenantId, branchId, onOpen, segments = [], onOpenVariant, titleExtra }: Props) {
  const s = summary;
  const consignment = s.members.some((m) => m.sourceType === 'CONSIGNMENT');
  return (
    <div data-model-card={s.key} style={{ position: 'relative', paddingRight: 8, paddingBottom: 8 }}>
      {/* gestapelte Ränder: ein Modell sind mehrere Artikel */}
      <div aria-hidden style={{ position: 'absolute', inset: '8px 0 0 8px', borderRadius: 14, border: '1px solid #E5E9EE', background: '#FAFBFC' }} />
      <div aria-hidden style={{ position: 'absolute', inset: '4px 4px 4px 4px', borderRadius: 14, border: '1px solid #D5D9DE', background: '#FFFFFF' }} />
      <Card hoverable noPadding onClick={onOpen} style={{ position: 'relative' }}>
        <div className="flex items-center justify-center relative"
          style={{ height: 180, background: '#F2F7FA', borderBottom: '1px solid #E5E9EE', overflow: 'hidden' }}>
          {segments.length >= 2
            ? <VariantGallery segments={segments} tenantId={tenantId} branchId={branchId} onOpenVariant={onOpenVariant ?? (() => onOpen())} />
            : <CollectionProductThumb product={s.representative} tenantId={tenantId} branchId={branchId} iconSize={36} />}
          <span className="absolute flex items-center gap-1" style={{ top: 12, left: 12, gap: 6, display: 'flex', flexWrap: 'wrap' }}>
            {category && (
              <span style={{ fontSize: 10, padding: '2px 10px', borderRadius: 999, background: category.color + '15', color: category.color, border: `1px solid ${category.color}30` }}>{category.name}</span>
            )}
            <span data-model-badge style={{ fontSize: 10, padding: '2px 8px', borderRadius: 999, background: 'rgba(113,93,227,0.09)', color: '#5B3DCC', border: '1px solid rgba(113,93,227,0.35)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Layers size={11} /> Model · {s.members.length} items
            </span>
            {consignment && (
              <span style={{ fontSize: 10, padding: '2px 8px', borderRadius: 999, background: 'rgba(110,138,170,0.12)', color: '#3F5B7A', border: '1px solid rgba(110,138,170,0.45)' }}>Consignment</span>
            )}
          </span>
        </div>
        <div style={{ padding: '18px 22px 22px' }}>
          <span className="text-overline">{s.brand ? `${s.brand} · MODEL` : 'MODEL'}</span>
          <h3 className="font-display" style={{ fontSize: 18, color: '#0F0F10', marginTop: 4, lineHeight: 1.25 }}>{s.name || '—'}{titleExtra ? <> {titleExtra}</> : null}</h3>
          <div data-model-sizes style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 10 }}>
            {s.sizes.map((z) => (
              <span key={'a' + z.size} className="font-mono" title="available"
                style={{ fontSize: 11, padding: '2px 7px', borderRadius: 6, border: '1px solid rgba(126,170,110,0.55)', background: 'rgba(126,170,110,0.13)', color: '#0F0F10' }}>
                <b>{z.size}</b> ×{z.count}
              </span>
            ))}
            {s.soldSizes.map((z) => (
              <span key={'s' + z} className="font-mono" title="sold / not available — not counted as stock"
                style={{ fontSize: 11, padding: '2px 7px', borderRadius: 6, border: '1px solid #D5D9DE', background: '#FAFBFC', color: '#6B7280', textDecoration: 'line-through' }}>
                {z}
              </span>
            ))}
          </div>
          <div className="flex items-center justify-between" style={{ marginTop: 14, gap: 8, fontSize: 12 }}>
            <span style={{ color: '#4B5563' }}>
              Sale <span className="font-mono" style={{ color: '#0F0F10' }}>
                {s.priceMin == null ? '—' : s.priceMin === s.priceMax ? <Bhd v={s.priceMin} /> : <><Bhd v={s.priceMin} /> – <Bhd v={s.priceMax ?? s.priceMin} /></>}
              </span>
            </span>
            <span style={{ color: '#4B5563' }} data-model-counts>
              <b style={{ color: '#0F0F10' }}>{s.available.length}</b> available{s.sold ? <span style={{ color: '#6B7280' }}> · {s.sold} sold</span> : null}
            </span>
          </div>
        </div>
      </Card>
    </div>
  );
}

const CONTAIN = { width: '100%', height: '100%', objectFit: 'contain' as const };
const LABEL_CHIP = { fontSize: 10, padding: '1px 7px', borderRadius: 6, background: '#FFFFFF', color: '#0F0F10', border: '1px solid #D5D9DE',
  whiteSpace: 'nowrap' as const, maxWidth: '90%', overflow: 'hidden', textOverflow: 'ellipsis' };

/**
 * v0.8.128 — großes Bild + Mini-Bilder (im bisherigen Bildbereich, Kartengröße unverändert): groß das gezeigte Stück
 * (ganz, `contain`), darunter mittig seine Bezeichnung, darunter je verschiedenem Foto ein Mini-Bild (44 px), bei vielen
 * waagrecht scrollbar. Maus auf ein Mini-Bild zeigt es groß; Klick auf Mini- oder großes Bild öffnet GENAU dieses Stück.
 */
function VariantGallery({ segments, tenantId, branchId, onOpenVariant }: {
  segments: VariantImageSegment[]; tenantId: string | undefined; branchId: string | undefined; onOpenVariant: (productId: string) => void;
}) {
  const [shown, setShown] = useState(0);
  const cur = segments[Math.min(shown, segments.length - 1)];
  // Viele Varianten: die Leiste scrollt waagrecht (ohne sichtbare Scrollleiste, die dem Bild Platz nähme); das Mausrad
  // über der Leiste schiebt sie seitwärts statt die Seite — nur, solange sie wirklich überläuft.
  const strip = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const max = el.scrollWidth - el.clientWidth;
      const next = Math.max(0, Math.min(max, el.scrollLeft + e.deltaY));
      if (next === el.scrollLeft) return;
      e.preventDefault();
      el.scrollLeft = next;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  return (
    <div data-model-gallery data-model-gallery-count={segments.length}
      style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', background: '#FFFFFF' }}>
      <div data-model-gallery-main={cur.product.id} role="button" onClick={(ev) => { ev.stopPropagation(); onOpenVariant(cur.product.id); }}
        style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', padding: '4px 8px 0' }}>
        <CollectionProductThumb key={cur.product.id} product={cur.product} tenantId={tenantId} branchId={branchId} iconSize={36} imgStyle={CONTAIN} />
      </div>
      <div style={{ height: 18, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        {cur.label && <span data-model-gallery-label className="font-mono" style={LABEL_CHIP}>{cur.label}</span>}
      </div>
      <div ref={strip} data-model-gallery-strip className="model-gallery-strip" onClick={(ev) => ev.stopPropagation()}
        style={{ display: 'flex', gap: 6, padding: '4px 10px 6px', overflowX: 'auto', overflowY: 'hidden', flexShrink: 0 }}>
        {segments.map((seg, i) => (
          <div key={seg.product.id} data-model-segment={seg.product.id} role="button" title={seg.label || undefined}
            onMouseEnter={() => setShown(i)}
            onClick={(ev) => { ev.stopPropagation(); setShown(i); onOpenVariant(seg.product.id); }}
            style={{ width: 44, height: 44, flexShrink: 0, boxSizing: 'border-box', borderRadius: 7, overflow: 'hidden', cursor: 'pointer', background: '#FFFFFF',
              display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 2,
              border: i === shown ? '2px solid #0F0F10' : '1px solid #D5D9DE', marginLeft: i === 0 ? 'auto' : undefined, marginRight: i === segments.length - 1 ? 'auto' : undefined }}>
            <CollectionProductThumb product={seg.product} tenantId={tenantId} branchId={branchId} iconSize={16} imgStyle={CONTAIN} />
          </div>
        ))}
      </div>
      <style>{`.model-gallery-strip{scrollbar-width:none}.model-gallery-strip::-webkit-scrollbar{display:none}`}</style>
    </div>
  );
}
