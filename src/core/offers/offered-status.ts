// ════════════════════════════════════════════════════════════════════════════
// v0.8.128 — „offered" am Artikel bei MEHREREN Angeboten.
//
// Ein Angebot reserviert und verringert keinen Bestand: „offered" ist nur eine Kennzeichnung; der Artikel
// bleibt verkaufbar (Rechnung, Lose, Bestandsprüfung unverändert) und darf weiteren Kunden angeboten werden.
// Zurück auf „in_stock" geht er erst, wenn KEIN anderes offenes Angebot ihn noch führt — sonst würde das
// Ablehnen / Ablaufen / Entfernen in einem Angebot die Kennzeichnung eines anderen, noch offenen löschen.
// Offen = draft / sent / viewed / accepted ohne nicht-stornierte Rechnung. Ein verkaufter oder sonst nicht
// mehr „offered" Artikel wird nie angefasst (WHERE stock_status = 'offered').
// ════════════════════════════════════════════════════════════════════════════
import { getDatabase } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import { trackProductRow } from '@/core/lots/lot-queries';

export const OPEN_OFFER_STATUSES: readonly string[] = ['draft', 'sent', 'viewed', 'accepted'];

/** Führt ein ANDERES offenes Angebot (ohne gültige Rechnung) den Artikel noch? */
export function offeredElsewhere(productId: string, exceptOfferId: string): boolean {
  return !!query(
    `SELECT 1 FROM offer_lines l JOIN offers o ON o.id = l.offer_id
      WHERE l.product_id = ? AND o.id != ? AND o.status IN (${OPEN_OFFER_STATUSES.map(() => '?').join(', ')})
        AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.offer_id = o.id AND i.status != 'CANCELLED')
      LIMIT 1`,
    [productId, exceptOfferId, ...OPEN_OFFER_STATUSES],
  )[0];
}

/** „offered" — nur ein Stück, das auf Lager liegt; der zuletzt angebotene Preis kommt mit. */
export function markOffered(productId: string, unitPrice: number, now: string): void {
  getDatabase().run(
    `UPDATE products SET stock_status = 'offered', last_offer_price = ?, updated_at = ? WHERE id = ? AND stock_status = 'in_stock'`,
    [unitPrice, now, productId],
  );
  trackProductRow(productId);
}

/**
 * Zurück auf Lager — nur, was noch „offered" ist, und nur, wenn kein anderes offenes Angebot den Artikel
 * führt. `fromOfferId` = das Angebot, das ihn gerade freigibt (abgelehnt, abgelaufen, Zeile entfernt).
 */
export function revertOffered(productId: string, now: string, fromOfferId: string): void {
  if (offeredElsewhere(productId, fromOfferId)) return;
  getDatabase().run(
    `UPDATE products SET stock_status = 'in_stock', updated_at = ? WHERE id = ? AND stock_status = 'offered'`,
    [now, productId],
  );
  trackProductRow(productId);
}

/** Alle Artikel eines Angebots freigeben (Ablehnen, Ablaufen) — je nach der Regel oben. */
export function releaseOfferProducts(offerId: string, now: string): void {
  for (const l of query('SELECT DISTINCT product_id FROM offer_lines WHERE offer_id = ?', [offerId])) {
    revertOffered(String(l.product_id), now, offerId);
  }
}
