// PURCHASE-LIST-ORDER (Owner 17.12.2026) — die Einkaufsliste nach dem tatsächlichen Einkaufsdatum (purchaseDate), neueste
// zuerst. Vorher bestimmte ohne gewählte Spalte die Ladereihenfolge des Stores (`ORDER BY created_at DESC` — am Primary wie am
// zweiten Rechner, der dieselbe Liste vom Primary bekommt): ein nachträglich erfasster älterer Einkauf stand oben.
// Erstellungs-, Änderungs- und Zahlungsdatum spielen keine Rolle; Zahlungen, Bearbeitungen ohne Datumsänderung und
// Statuswechsel ändern die Reihenfolge also nicht. Gleicher Tag: Einkaufsnummer (numerisch), dann Kennung — eindeutig und stabil.

export interface ListOrderPurchase {
  id: string;
  purchaseNumber?: string;
  purchaseDate?: string;
  createdAt?: string;
}

/** Der Tag, nach dem sortiert wird: das Einkaufsdatum (JJJJ-MM-TT); nur ohne Einkaufsdatum der Anlagetag. */
export function purchaseDayKey(p: ListOrderPurchase): string {
  return String(p.purchaseDate || p.createdAt || '').slice(0, 10);
}

const cmp = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/** Vergleich aufsteigend (ältester zuerst): Tag, dann Einkaufsnummer, dann Kennung. */
export function comparePurchasesAsc(a: ListOrderPurchase, b: ListOrderPurchase): number {
  return cmp(purchaseDayKey(a), purchaseDayKey(b))
    || cmp(String(a.purchaseNumber || ''), String(b.purchaseNumber || ''))
    || cmp(a.id, b.id);
}

export function sortPurchasesByDate<T extends ListOrderPurchase>(rows: readonly T[], dir: 'asc' | 'desc' = 'desc'): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => comparePurchasesAsc(a, b) * sign);
}
