// ProductTitleHover — fährt die Maus über einen Artikelnamen, erscheint die ProductHoverCard neben dem Mauszeiger
// (wie in der Inventur und beim „Variant of existing"-Picker). Reine Anzeige: kein Klick, kein Schreiben.
import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import type { Category, Product } from '@/core/models/types';

interface Props {
  product: Product | undefined;
  categories: readonly Category[];
  children: ReactNode;
}

export function ProductTitleHover({ product, categories, children }: Props) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  if (!product) return <>{children}</>;
  return (
    <span data-product-title-hover={product.id} style={{ cursor: 'default' }}
      onMouseEnter={(e) => setPos({ x: e.clientX, y: e.clientY })}
      onMouseMove={(e) => setPos({ x: e.clientX, y: e.clientY })}
      onMouseLeave={() => setPos(null)}>
      {children}
      {pos && createPortal(
        <div data-product-title-hover-card style={{
          position: 'fixed',
          left: Math.min(pos.x + 18, window.innerWidth - 340),
          top: Math.min(pos.y + 12, window.innerHeight - 320),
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
