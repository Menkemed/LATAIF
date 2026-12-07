// v0.8.128 — die Fotokennung je Artikel für die Modellkarte (Mini-Bilder): Altbild (products.images[0]) oder der
// Speicherschlüssel des Hauptbilds (Inhalts-Hash) — gleiches Foto ⇒ gleiche Kennung, auch über verschiedene Medien-IDs.
// Primary: EINE schlanke lesende Abfrage nur für die Mitglieder der Modellkarten (`mainImageKeysFor`, dieselben Filter und
//          dieselbe Bildreihenfolge wie die PC2-Liste, ohne Vorschau-Suche). PC2: der Verweis aus `store.products.get`
//          (`cardThumbs[..].mainKey`); fehlt er (älterer Primary), gibt es keine Kennung → die Karte bleibt wie bisher.
// Nur lesend.
import { useMemo } from 'react';
import type { Product } from '@/core/models/types';
import { readsFromPrimary } from '@/core/data/primary-source';
import { mainImageKeysFor } from '@/core/media/card-thumbs';
import { query } from '@/core/db/helpers';
import { useProductStore } from '@/stores/productStore';

/**
 * @param members die Artikel der sichtbaren Modellkarten (nur für sie wird gefragt; ein neues Array nach jeder
 *                Änderung der Artikelliste löst die Abfrage erneut aus)
 */
export function useProductImageKeys(members: readonly Product[], tenantId: string | undefined, branchId: string | undefined): (p: Product) => string {
  const remote = readsFromPrimary();
  const remoteRefs = useProductStore((s) => (remote && s.cardThumbsVersion === 1 ? s.cardThumbs : undefined));
  const keys = useMemo<Record<string, string>>(() => {
    if (!tenantId || !branchId || members.length === 0) return {};
    if (remote) {
      const out: Record<string, string> = {};
      for (const m of members) { const r = remoteRefs?.[m.id]; if (r) out[m.id] = r.mainKey; }
      return out;
    }
    try {
      return mainImageKeysFor((sql, params) => query(sql, params), tenantId, branchId, members.map((m) => m.id));
    } catch {
      return {};
    }
  }, [remote, remoteRefs, tenantId, branchId, members]);
  return useMemo(() => (p: Product) => {
    const legacy = Array.isArray(p.images) && p.images.length > 0 ? p.images[0] : '';
    if (legacy) return 'legacy:' + legacy;
    const k = keys[p.id];
    return k ? 'media:' + k : '';
  }, [keys]);
}
