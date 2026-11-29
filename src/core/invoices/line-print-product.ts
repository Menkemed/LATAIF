// ════════════════════════════════════════════════════════════════════════════
// v0.8.114 — Welcher Stand des Artikels steht auf der Rechnung (Ansicht, A5-Druck, Bon)?
//
// Owner-Regel 29.11.2026: der AKTUELLE Stand des Artikels — eine Korrektur am verkauften Artikel soll auf der
// Rechnung erscheinen. Ausnahme: wurde der Artikel aus dieser Zeile zurückgegeben oder danach über eine andere
// Rechnung erneut verkauft, behält diese (ältere) Rechnung den beim Ändern eingefrorenen Stand (D7-Snapshot),
// damit eine spätere Änderung für den nächsten Kunden die alte Rechnung nicht verfälscht.
// Ohne Snapshot gibt es nichts Eingefrorenes → immer der aktuelle Stand (wie bisher).
// ════════════════════════════════════════════════════════════════════════════

export interface PrintLineRef {
  id: string;
  productId?: string;
  productSnapshot?: unknown;
}
export interface PrintInvoiceRef {
  id: string;
  status?: string;
  createdAt?: string | null;
  lines?: ReadonlyArray<{ id: string; productId?: string }>;
}

/** true = diese Zeile zeigt den eingefrorenen Stand; false = den aktuellen Artikel. */
export function lineUsesFrozenProduct(
  line: PrintLineRef,
  invoice: PrintInvoiceRef,
  allInvoices: ReadonlyArray<PrintInvoiceRef>,
  returnedQty: number,
): boolean {
  if (!line.productSnapshot) return false;
  if (returnedQty > 0) return true;
  const pid = String(line.productId ?? '');
  if (!pid) return false;
  const mine = String(invoice.createdAt ?? '');
  return allInvoices.some((inv) => {
    if (inv.id === invoice.id || inv.status === 'CANCELLED') return false;
    if (!(inv.lines ?? []).some((l) => String(l.productId ?? '') === pid)) return false;
    // „Danach verkauft" = später angelegt; bei gleichem Zeitpunkt entscheidet die id (stabil, nie beide).
    const theirs = String(inv.createdAt ?? '');
    return theirs > mine || (theirs === mine && inv.id > invoice.id);
  });
}

/** Die Zeilen für den Druck: wo der aktuelle Stand gilt, fällt der Snapshot weg (der Druck nimmt dann den Artikel). */
export function linesForPrint<L extends PrintLineRef>(
  invoice: PrintInvoiceRef,
  lines: ReadonlyArray<L>,
  allInvoices: ReadonlyArray<PrintInvoiceRef>,
  returnedQtyOf: (lineId: string) => number,
): L[] {
  return lines.map((l) => (lineUsesFrozenProduct(l, invoice, allInvoices, returnedQtyOf(l.id)) ? l : { ...l, productSnapshot: null }));
}

/**
 * Die Description, die zusätzlich unter dem Namen steht — leer, wenn sie schon im Namen steckt (Artikel ohne
 * Marke/Modell tragen sie im Anzeigenamen) oder gleich der Zeilenbeschreibung ist.
 */
export function extraDescription(attributes: unknown, title: string, lineDescription?: string | null): string {
  const d = productDescriptionText(attributes);
  if (!d) return '';
  const w = (s: string): string => ' ' + s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  if (w(title).includes(w(d))) return '';
  if (w(String(lineDescription ?? '')) === w(d)) return '';
  return d;
}

/** Die Description des Artikels als ein Text (Leerraum zusammengefasst), sonst ''. */
export function productDescriptionText(attributes: unknown): string {
  let a: unknown = attributes;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = null; } }
  const d = a && typeof a === 'object' ? (a as Record<string, unknown>).description : null;
  return d === null || d === undefined ? '' : String(d).replace(/\s+/g, ' ').trim();
}
