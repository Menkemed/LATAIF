// ProductTitleHover — fährt die Maus über einen Artikelnamen, erscheint die ProductHoverCard neben dem Mauszeiger
// (wie in der Inventur und beim „Variant of existing"-Picker). Reine Anzeige: kein Klick, kein Schreiben.
// Die Karte bleibt immer ganz im Fenster: rechts/unten zu wenig Platz → links bzw. über dem Zeiger; ist sie höher
// als das Fenster, wird sie oben angelegt und unten begrenzt. Sie fängt nie einen Klick ab (pointer-events: none).
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import type { Category, Product } from '@/core/models/types';

interface Props {
  product: Product | undefined;
  categories: readonly Category[];
  children: ReactNode;
}

const RAND = 8;

/** Lage der Karte (w × h) zum Zeiger (x, y) im Fenster (vw × vh) — rein, damit sie prüfbar ist. */
export function hoverCardPosition(x: number, y: number, w: number, h: number, vw: number, vh: number): { left: number; top: number } {
  let left = x + 18;
  if (left + w > vw - RAND) left = x - 18 - w;
  left = Math.max(RAND, Math.min(left, vw - w - RAND));
  let top = y + 12;
  if (top + h > vh - RAND) top = y - 12 - h;
  top = Math.max(RAND, Math.min(top, vh - h - RAND));
  return { left, top };
}

export function ProductTitleHover({ product, categories, children }: Props) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 320, h: 320 });
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!pos || !el) return;
    const r = el.getBoundingClientRect();
    if (Math.abs(r.width - size.w) > 1 || Math.abs(r.height - size.h) > 1) setSize({ w: r.width, h: r.height });
  });
  if (!product) return <>{children}</>;
  const lage = pos ? hoverCardPosition(pos.x, pos.y, size.w, Math.min(size.h, window.innerHeight - 2 * RAND), window.innerWidth, window.innerHeight) : null;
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
          maxHeight: window.innerHeight - 2 * RAND,
          overflow: 'hidden',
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
