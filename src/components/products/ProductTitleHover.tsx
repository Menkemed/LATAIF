// ProductTitleHover — fährt die Maus über einen Artikelnamen, erscheint die ProductHoverCard neben dem Mauszeiger
// (wie in der Inventur und beim „Variant of existing"-Picker). Reine Anzeige: kein Klick, kein Schreiben.
// Die Karte bleibt immer ganz im Fenster (gemeinsame Regel `floating-fit`): rechts/unten zu wenig Platz → links bzw. über
// dem Zeiger; ist sie höher als das Fenster, scrollt sie innen (nichts gekürzt). Sie fängt nie einen Klick ab.
import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import type { Category, Product } from '@/core/models/types';
import { hoverCardPosition, useFloatingFit } from '@/components/ui/floating-fit';

export { hoverCardPosition };

interface Props {
  product: Product | undefined;
  categories: readonly Category[];
  children: ReactNode;
}

export function ProductTitleHover({ product, categories, children }: Props) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const ref = useFloatingFit<HTMLDivElement>();
  if (!product) return <>{children}</>;
  // Größe der Karte vom letzten Bild (sonst 320 × 320) — der Hook holt sie danach ohnehin ganz ins Fenster.
  const w = ref.current?.offsetWidth || 320, h = ref.current?.offsetHeight || 320;
  const lage = pos ? hoverCardPosition(pos.x, pos.y, w, h, window.innerWidth, window.innerHeight) : null;
  return (
    <span data-product-title-hover={product.id} style={{ cursor: 'default' }}
      onMouseEnter={(e) => setPos({ x: e.clientX, y: e.clientY })}
      onMouseMove={(e) => setPos({ x: e.clientX, y: e.clientY })}
      onMouseLeave={() => setPos(null)}>
      {children}
      {pos && lage && createPortal(
        <div ref={ref} data-product-title-hover-card style={{
          position: 'fixed',
          left: lage.left,
          top: lage.top,
          zIndex: 10050,
          pointerEvents: 'none',
        }}>
          <ProductHoverCard product={product} categories={categories as Category[]} />
        </div>,
        document.body,
      )}
    </span>
  );
}
