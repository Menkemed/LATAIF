// v0.8.124 — EINE Anzeige des Rechnungsstatus (Liste, Detail, Artikel, Mitarbeiter, PDF-Titel, Filter).
//
// Der interne Status bleibt unverändert: DRAFT, PARTIAL (ausgestellt, nicht voll bezahlt — auch der
// Startstatus jeder ausgestellten Rechnung), FINAL (voll bezahlt), CANCELLED, RETURNED. VAT-Export und
// Buchung lesen weiter nur ihn. Die ANZEIGE folgt dem tatsächlich bezahlten Betrag:
//   keine Zahlung → Unpaid · teilweise → Partially Paid · voll → Paid.
// Draft, Cancelled und Returned bleiben eigene Zustände. Reine Anzeige — schreibt nichts.

export type InvoiceDisplayStatus =
  | 'Draft' | 'Unpaid' | 'Partially Paid' | 'Paid'
  | 'Partially Returned' | 'Returned' | 'Credited' | 'Cancelled';

export type InvoiceReturnState = 'NONE' | 'PARTIAL_RETURN' | 'RETURNED';

export interface InvoiceStatusInput {
  status: string;
  grossAmount: number;
  paidAmount: number;
}

const EPS = 0.005;

/** Zahlungsstand allein aus Betrag/Bezahlt (Gutschriften mindern den geschuldeten Betrag). */
export function invoicePaymentState(inv: InvoiceStatusInput, creditedAmount = 0): 'Unpaid' | 'Partially Paid' | 'Paid' | 'Credited' {
  const credited = Math.max(0, Number(creditedAmount) || 0);
  const gross = Math.max(0, (Number(inv.grossAmount) || 0) - credited);
  const paid = Number(inv.paidAmount) || 0;
  if (credited > EPS && gross < EPS) return 'Credited';
  if (paid >= gross - EPS && (gross > EPS || paid > EPS)) return 'Paid';
  if (paid > EPS) return 'Partially Paid';
  if (gross < EPS) return 'Paid';
  return 'Unpaid';
}

/**
 * Anzeige-Status. Reihenfolge: Cancelled > Returned > Partially Returned > Draft > Zahlungsstand.
 * `returnState` aus der Retouren-Übersicht (ohne sie zählt nur der rohe Status RETURNED).
 */
export function invoiceDisplayStatus(
  inv: InvoiceStatusInput,
  returnState: InvoiceReturnState = 'NONE',
  creditedAmount = 0,
): InvoiceDisplayStatus {
  if (inv.status === 'CANCELLED') return 'Cancelled';
  if (inv.status === 'RETURNED' || returnState === 'RETURNED') return 'Returned';
  if (returnState === 'PARTIAL_RETURN') return 'Partially Returned';
  if (inv.status === 'DRAFT') return 'Draft';
  return invoicePaymentState(inv, creditedAmount);
}

/** Farben je Anzeige-Status — überall dieselben. */
export const INVOICE_STATUS_STYLE: Record<InvoiceDisplayStatus, { fg: string; bg: string }> = {
  'Paid':               { fg: '#16A34A', bg: 'rgba(22,163,74,0.10)' },
  'Partially Paid':     { fg: '#FF8730', bg: 'rgba(255,135,48,0.10)' },
  'Unpaid':             { fg: '#DC2626', bg: 'rgba(220,38,38,0.08)' },
  'Returned':           { fg: '#DC2626', bg: 'rgba(220,38,38,0.08)' },
  'Partially Returned': { fg: '#D97706', bg: 'rgba(217,119,6,0.10)' },
  'Credited':           { fg: '#6B7280', bg: 'rgba(107,114,128,0.10)' },
  'Cancelled':          { fg: '#6B7280', bg: 'rgba(107,114,128,0.10)' },
  'Draft':              { fg: '#6B7280', bg: 'rgba(107,114,128,0.10)' },
};

/**
 * PDF-Titel (Owner-Entscheidung v0.8.124): keine Zahlung → UNPAID INVOICE, teilweise → ADVANCE PAYMENT
 * INVOICE, voll → TAX INVOICE. Sonderfälle unverändert: Entwurf → PROFORMA INVOICE; storniert/retourniert
 * behalten TAX INVOICE (storniert mit Stempel CANCELLED).
 */
export function invoicePdfTitle(inv: InvoiceStatusInput): string {
  if (inv.status === 'DRAFT') return 'PROFORMA INVOICE';
  if (inv.status === 'CANCELLED' || inv.status === 'RETURNED') return 'TAX INVOICE';
  const st = invoicePaymentState(inv);
  if (st === 'Unpaid') return 'UNPAID INVOICE';
  if (st === 'Partially Paid') return 'ADVANCE PAYMENT INVOICE';
  return 'TAX INVOICE';
}

/** Filter der Rechnungsliste. '' = All (ohne Stornierte). */
export type InvoiceListFilter = '' | 'OPEN' | 'DRAFT' | 'UNPAID' | 'PARTIAL' | 'PAID' | 'RETURNED' | 'CANCELLED';

export const INVOICE_LIST_FILTERS: Array<{ key: InvoiceListFilter; label: string }> = [
  { key: '', label: 'All' },
  { key: 'OPEN', label: 'Open' },
  { key: 'DRAFT', label: 'Draft' },
  { key: 'UNPAID', label: 'Unpaid' },
  { key: 'PARTIAL', label: 'Partial' },
  { key: 'PAID', label: 'Paid' },
  { key: 'RETURNED', label: 'Returned' },
  { key: 'CANCELLED', label: 'Cancelled' },
];

/**
 * Passt die Rechnung zum Filter? Open = tatsächlich offen (Unpaid oder Partially Paid, nicht retourniert,
 * nicht storniert, kein Entwurf). Returned umfasst auch teilweise Retouren.
 */
export function invoiceMatchesFilter(filter: InvoiceListFilter, display: InvoiceDisplayStatus): boolean {
  switch (filter) {
    case '': return display !== 'Cancelled';
    case 'OPEN': return display === 'Unpaid' || display === 'Partially Paid';
    case 'DRAFT': return display === 'Draft';
    case 'UNPAID': return display === 'Unpaid';
    case 'PARTIAL': return display === 'Partially Paid';
    case 'PAID': return display === 'Paid';
    case 'RETURNED': return display === 'Returned' || display === 'Partially Returned';
    case 'CANCELLED': return display === 'Cancelled';
    default: return true;
  }
}

/**
 * Offener Betrag einer Zeile. Stornierte Rechnung: null (Anzeige „—", keine Forderung, nie in Summen).
 * Der Rechnungsbetrag selbst bleibt unberührt.
 */
export function invoiceRemaining(inv: InvoiceStatusInput): number | null {
  if (inv.status === 'CANCELLED') return null;
  return Math.max(0, (Number(inv.grossAmount) || 0) - (Number(inv.paidAmount) || 0));
}
