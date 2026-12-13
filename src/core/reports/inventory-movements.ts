// UX-0136 Nr. 8 — Lagerbewegungen eines Zeitraums (Owner 14.12.2026).
//
// Nur aus den Belegen gelesen, nichts wird gebucht oder geändert. Kein historischer Anfangs-/Endbestand und kein
// historischer Einstand: bewertet wird jede Bewegung mit dem HEUTE gültigen Einkaufspreis des Artikels
// (products.purchase_price, „Current Cost"). Additional Costs stehen nicht im Einkaufspreis — sie werden hier
// also nicht kapitalisiert. Der Zahlungsstatus spielt keine Rolle: gezählt wird, was das Lager verlassen bzw.
// erreicht hat.
//
// Je Beleg-Zeile genau EINE Bewegung, in genau EINEM Abschnitt:
//   PURCHASED          Einkauf (nicht Entwurf, nicht storniert), Einkaufsdatum
//   SOLD               Rechnung, deren Ware das Lager verlassen hat (PARTIAL/FINAL/RETURNED), Rechnungsdatum
//   CUSTOMER_RETURN    Kundenretoure ab Genehmigung (APPROVED/REFUNDED/CLOSED), Retourendatum
//   SUPPLIER_RETURN    Lieferantenretoure ab Bestätigung (CONFIRMED/COMPLETED), Retourendatum
//   ADJUSTMENT         gebuchte Bestandskorrektur (POSTED), Geschäftstag; Abgang negativ
// Eigener Bestand und Kommissionsware werden je Abschnitt getrennt summiert (nach der Herkunft des Artikels).
// Service-Artikel (Repair Service) und Bulk-Metall (eigene Gewichtsführung) zählen nicht.

import { dayInRange } from '@/core/reports/report-period-lists';

export type MovementKind = 'PURCHASED' | 'SOLD' | 'CUSTOMER_RETURN' | 'SUPPLIER_RETURN' | 'ADJUSTMENT';
export type Ownership = 'OWN' | 'CONSIGNMENT';

export interface MovementProduct { id: string; name: string; purchasePrice: number; sourceType?: string; categoryId?: string }
export interface MovementRow {
  key: string; kind: MovementKind; date: string; ownership: Ownership;
  productId: string | null; productName: string;
  /** Vorzeichenlos für Einkauf/Verkauf/Retouren; bei Korrekturen: Zugang +, Abgang −. */
  qty: number; unitCost: number; total: number;
  docLabel: string; docHref: string | null;
}
export interface MovementSection { kind: MovementKind; rows: MovementRow[]; own: { qty: number; total: number }; consignment: { qty: number; total: number } }

interface InvoiceLike { id: string; invoiceNumber: string; status: string; issuedAt?: string; createdAt: string; lines?: Array<{ id: string; productId?: string; quantity?: number }> }
interface PurchaseLike { id: string; purchaseNumber: string; status: string; purchaseDate: string; createdAt: string; lines?: Array<{ id: string; productId?: string; description?: string; quantity: number }> }
interface SalesReturnLike { id: string; returnNumber: string; invoiceId: string; status: string; returnDate: string; lines?: Array<{ id: string; productId?: string; quantity: number }> }
interface PurchaseReturnLike { id: string; returnNumber: string; purchaseId: string; status: string; returnDate: string; lines?: Array<{ id: string; productId?: string; quantity: number }> }
export interface AdjustmentLike { id: string; adjustmentNumber: string; productId: string; direction: string; quantity: number; qtyBefore: number; qtyAfter: number; status: string; businessDate: string }

export const SOLD_STATUSES = ['PARTIAL', 'FINAL', 'RETURNED'];
export const CUSTOMER_RETURN_STATUSES = ['APPROVED', 'REFUNDED', 'CLOSED'];
export const SUPPLIER_RETURN_STATUSES = ['CONFIRMED', 'COMPLETED'];

const isExcluded = (p: MovementProduct | undefined, id: string | undefined | null): boolean =>
  !!id && (id.startsWith('bulk-') || (p?.categoryId || '').startsWith('cat-repair-service'));

/** Vorzeichen einer Korrektur: Abgang −, Altbestand +, Berichtigung nach Richtung der Mengenänderung. */
export function adjustmentSignedQty(a: AdjustmentLike): number {
  if (a.direction === 'ISSUE') return -Math.abs(a.quantity);
  if (a.direction === 'RECEIPT') return Math.abs(a.quantity);
  return (a.qtyAfter ?? 0) - (a.qtyBefore ?? 0);
}

export function inventoryMovements(input: {
  products: MovementProduct[]; invoices: InvoiceLike[]; purchases: PurchaseLike[];
  salesReturns: SalesReturnLike[]; purchaseReturns: PurchaseReturnLike[]; adjustments: AdjustmentLike[];
  range: { from: string; to: string };
  /** Optionaler Kategoriefilter des Reports. */
  categoryId?: string;
}): MovementSection[] {
  const byId = new Map(input.products.map((p) => [p.id, p]));
  const { from, to } = input.range;
  const rows: MovementRow[] = [];
  const add = (kind: MovementKind, date: string, productId: string | undefined | null, fallbackName: string, qty: number, docLabel: string, docHref: string | null, key: string) => {
    const p = productId ? byId.get(productId) : undefined;
    if (isExcluded(p, productId)) return;
    if (input.categoryId && p?.categoryId !== input.categoryId) return;
    if (!qty) return;
    const unitCost = p?.purchasePrice ?? 0;
    rows.push({
      key, kind, date, ownership: p?.sourceType === 'CONSIGNMENT' ? 'CONSIGNMENT' : 'OWN',
      productId: p ? p.id : null, productName: p?.name || fallbackName || '—',
      qty, unitCost, total: qty * unitCost, docLabel, docHref,
    });
  };

  for (const pu of input.purchases) {
    if (pu.status === 'DRAFT' || pu.status === 'CANCELLED') continue;
    const d = pu.purchaseDate || pu.createdAt;
    if (!dayInRange(d, from, to)) continue;
    for (const l of pu.lines ?? []) add('PURCHASED', d, l.productId, l.description || '', Math.abs(l.quantity || 0), pu.purchaseNumber, `/purchases/${pu.id}`, `pu:${l.id}`);
  }
  for (const inv of input.invoices) {
    if (!SOLD_STATUSES.includes(inv.status)) continue;
    const d = inv.issuedAt || inv.createdAt;
    if (!dayInRange(d, from, to)) continue;
    for (const l of inv.lines ?? []) add('SOLD', d, l.productId, '', Math.max(1, l.quantity || 1), inv.invoiceNumber, `/invoices/${inv.id}`, `inv:${l.id}`);
  }
  for (const r of input.salesReturns) {
    if (!CUSTOMER_RETURN_STATUSES.includes(r.status) || !dayInRange(r.returnDate, from, to)) continue;
    for (const l of r.lines ?? []) add('CUSTOMER_RETURN', r.returnDate, l.productId, '', Math.abs(l.quantity || 0), r.returnNumber, `/invoices/${r.invoiceId}`, `sr:${l.id}`);
  }
  for (const r of input.purchaseReturns) {
    if (!SUPPLIER_RETURN_STATUSES.includes(r.status) || !dayInRange(r.returnDate, from, to)) continue;
    for (const l of r.lines ?? []) add('SUPPLIER_RETURN', r.returnDate, l.productId, '', Math.abs(l.quantity || 0), r.returnNumber, `/purchases/${r.purchaseId}`, `pr:${l.id}`);
  }
  for (const a of input.adjustments) {
    if (a.status !== 'POSTED' || !dayInRange(a.businessDate, from, to)) continue;
    add('ADJUSTMENT', a.businessDate, a.productId, '', adjustmentSignedQty(a), a.adjustmentNumber, `/collection/${a.productId}`, `adj:${a.id}`);
  }

  const kinds: MovementKind[] = ['PURCHASED', 'SOLD', 'CUSTOMER_RETURN', 'SUPPLIER_RETURN', 'ADJUSTMENT'];
  return kinds.map((kind) => {
    const list = rows.filter((r) => r.kind === kind).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.docLabel.localeCompare(b.docLabel)));
    const sum = (o: Ownership) => list.filter((r) => r.ownership === o).reduce((s, r) => ({ qty: s.qty + r.qty, total: s.total + r.total }), { qty: 0, total: 0 });
    return { kind, rows: list, own: sum('OWN'), consignment: sum('CONSIGNMENT') };
  });
}

export const MOVEMENT_LABELS: Record<MovementKind, string> = {
  PURCHASED: 'Purchased Items', SOLD: 'Sold Items', CUSTOMER_RETURN: 'Customer Returns',
  SUPPLIER_RETURN: 'Supplier Returns', ADJUSTMENT: 'Stock Adjustments',
};
