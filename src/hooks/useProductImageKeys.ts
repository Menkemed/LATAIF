// v0.8.128 — die Bildkennung je Artikel für die geteilte Modellkarte: Altbild (products.images[0]) oder der
// Speicherschlüssel des Hauptbilds (Inhalts-Hash) — gleiches Foto ⇒ gleiche Kennung, auch über verschiedene Medien-IDs.
// Primary: EINE lesende Abfrage (`cardThumbsFor`, dieselbe Regel wie die PC2-Liste). PC2: der Verweis aus
// `store.products.get` (`cardThumbs`); fehlt er (älterer Primary), gibt es keine Kennung → die Karte bleibt ungeteilt.
// Nur lesend.
import { useMemo } from 'react';
import type { Product } from '@/core/models/types';
import { readsFromPrimary } from '@/core/data/primary-source';
import { cardThumbsFor, type CardThumbRef } from '@/core/media/card-thumbs';
import { query } from '@/core/db/helpers';
import { useProductStore } from '@/stores/productStore';

export function useProductImageKeys(products: readonly Product[], tenantId: string | undefined, branchId: string | undefined, enabled: boolean): (p: Product) => string {
  const remote = readsFromPrimary();
  const remoteRefs = useProductStore((s) => (remote && s.cardThumbsVersion === 1 ? s.cardThumbs : undefined));
  const refs = useMemo<Record<string, CardThumbRef>>(() => {
    if (!enabled || !tenantId || !branchId) return {};
    if (remote) return remoteRefs ?? {};
    try {
      return cardThumbsFor((sql, params) => query(sql, params), tenantId, branchId);
    } catch {
      return {};
    }
    // `products` als Auslöser: nach jeder Änderung der Artikelliste neu lesen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, remote, remoteRefs, tenantId, branchId, products]);
  return useMemo(() => (p: Product) => {
    const legacy = Array.isArray(p.images) && p.images.length > 0 ? p.images[0] : '';
    if (legacy) return 'legacy:' + legacy;
    const r = refs[p.id];
    return r ? 'media:' + r.mainKey : '';
  }, [refs]);
}
