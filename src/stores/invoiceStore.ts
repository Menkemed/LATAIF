import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { Invoice, InvoiceLine, InvoiceStatus, InvoiceTaxScheme, TaxScheme, PaymentMethod } from '@/core/models/types';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId, getNextDocumentNumber } from '@/core/db/helpers';
import { changePaymentMethodInHouse, PaymentMethodChangeRejected, type MoneyMethod } from '@/core/payments/payment-method-change';
import { restoreOrderDepositForPayment } from '@/core/orders/order-deposit-restore';
import { DEBT_OFFSET_METHOD, INVOICE_HAS_OFFSET, invoiceHasActiveOffsets, restoreDebtOffsetForPayment, restorePartnerOffsetForPayment, restorePurchaseOffsetForPayment, restoreStoreCreditOffsetForPayment } from '@/core/offsets/party-offset-restore';
import { INVOICE_PURCHASE_OFFSET_METHOD } from '@/core/purchases/purchase-settled';
import { eventBus } from '@/core/events/event-bus';
import { trackInsert, trackUpdate, trackDelete, trackStatusChange, trackPayment } from '@/core/sync/track';
import { trackChange } from '@/core/sync/sync-service';
import { assertLotLessStockAvailable, assertNoLegacyLotLessLines, giveBackStock, hasLotHistory, invoiceStockLines, isWholePieceQuantity, movesPieceStock, PIECE_QUANTITY_NOT_WHOLE, releaseLegacyDeduction, takeStock } from '@/core/lots/stock-contract';
import { InvoiceActionRejected } from '@/core/invoices/invoice-cancel';
import { correctedLinesOf, costCorrectionsByInvoice, costCorrectionsByLine, reverseCostCorrectionsOfInvoice } from '@/core/purchases/cost-correction';
// CONSIGNMENT-INTEGRITY F7 — Kommissionsware nur über „Record Sale“ (dessen Erlaubnis gilt nur für seinen Artikel).
import { assertConsignmentSaleInvoiceEdit, assertNoConsignmentGoods, assertNotConsignmentSaleInvoice } from '@/core/consignment/consignment-sale-link';
import { consumeLot, restoreLot, syncProductQuantity, reserveProductIfDepleted, unreserveProductIfRestored, reconcileSaleStatus, assertLotsConsumable, assertLotTrackedLinesResolved, assertProductsSellable } from '@/core/lots/lot-queries';
import { formatInvoiceDisplay } from '@/core/utils/invoiceNumber';
// BULK METAL V1 — Bulk-Zeilen: Absicht → Zeile über den bestehenden Zeilenvertrag; Gewicht/COGS exakt zurück.
import {
  assertBulkLineMatchesLot, buildBulkInvoiceLines, bulkLineAmountsForEdit, resolveBulkIntents, restoreBulkInvoiceLines, storedBulkLines,
  type BulkLineIntent, type BulkLineMeta,
} from '@/core/bulk/bulk-invoice';
import { consumeBulk, type BulkCtx } from '@/core/bulk/bulk-lot-house';
import { BulkRejected } from '@/core/bulk/bulk-math';

/** BULK METAL V1 — Wer/wo/wann für die Bulk-Hausfolge einer Rechnung (Filiale der Rechnung). */
function bulkCtxOfInvoice(invoiceId: string, now: string): BulkCtx {
  let userId = '';
  try { userId = currentUserId(); } catch { /* ohne Sitzung */ }
  const branchId = String(query('SELECT branch_id FROM invoices WHERE id = ?', [invoiceId])[0]?.branch_id ?? '');
  return { branchId, userId, now };
}
import { issuedAtIso } from '@/core/invoices/issued-at';
import { ensureFinalInvoiceNumber, finalIssuedAtIfFinalNow } from '@/core/invoices/final-number';
import {
  assertInvoiceDateNotInClosedVatQuarter, assertInvoiceNotInClosedVatQuarter, assertNotFinalizingIntoClosedVatQuarter,
  assertPaymentDateNotInClosedVatQuarter, assertVatUnchanged, vatFingerprint,
} from '@/core/tax/vat-period-lock';
import { planCustomerChange, moveInvoiceBookings, moveLastPurchase, customerDisplayName, customerChangeBookingDays } from '@/core/invoices/customer-change';
import { loadEditBaseLines, matchEditLines, assertEditKeepsReturns, assertKeptLinesStock, creditNoteReceivableCancel, keptLineAmounts, isLedgerNeutralEdit, normalizeEditSplits, applyBindingGross, keepGrossOnPureTaxChange, InvoiceEditLineRejected, EDIT_RETURNED_LINE_PRICE_LOCKED } from '@/core/invoices/edit-lines';
import { calcInvoiceLine, vatRateFor, type LineScheme } from '@/core/invoices/line-derivation';
import { vatEngine } from '@/core/tax/vat-engine';
import {
  OVERPAY_CHOICE_REQUIRED, REFUND_DUE, REFUND_NOTHING_OWED, isRefundClaimStatus, payOutRefundClaim, refundClaimsByInvoice,
  type OverpayChoice,
} from '@/core/invoices/invoice-refund';
import { assertCorrectionDates, correctionDateIssue } from '@/core/ledger/correction-dates';
import { assertCardFeeConfigured, normalizeCardBrand, type CardBrand } from '@/core/finance/card-fees';
import { bookCardFee, reverseCardFees } from '@/core/finance/card-fee-booking';
import {
  postInvoiceIssued,
  postInvoicePayment,
  postInvoiceOverpaymentCredit,
  postInvoicePaymentReversed,
  postInvoiceCancelled,
  postExpenseCancelled,
  reverseSource,
  beginLedgerTransaction,
  commitLedgerTransaction,
  rollbackLedgerTransaction,
  inLedgerTransaction,
  hasLedgerEntries,
  hasReversalFor,
  activeSourceDates,
  computePaymentSplit,
  assertKnownInvoicePaymentMethod,
} from '@/core/ledger/posting';
import { ledgerPostOrLog } from '@/core/ledger/posting';
import { logAudit } from '@/core/audit/audit-log';
import { runAtOuterCommit, isPendingAtOuterCommit } from '@/core/db/transaction-context';
import { planEditOverpayment } from '@/core/credit/overpayment-teardown';
import { useProductStore } from '@/stores/productStore';
import type { Expense } from '@/core/models/types';
// CENTRAL-UI-PARITY — auf einem Rechner ohne Datenbank holt derselbe Aufruf den Stand vom Primary.
import { hydrateFromPrimary } from '@/core/data/primary-source';
// CENTRAL-UI-PARITY R1 — der Ausweis der Leseanfrage reist als Parameter, nicht als globaler
// Zustand: am Primary aus der eigenen Sitzung, aus der Ferne aus dem geprueften Absender.
import { localReadContext, type BusinessReadContext } from '@/core/data/read-context';
// CENTRAL-UI-PARITY R6E — die Umwandlung Angebot → Rechnung lebt in der Hausfolge des Angebots.
import { convertOfferToInvoiceInHouse, offerAction } from '@/core/offers/offer-house';
// v0.8.121 — der Haken des Agentenanteils („I collected from customer") hört auf jede Rechnungs-, Zahlungs- und Gebührenbuchung.
import '@/core/agents/agent-share';

/**
 * VAT-CONSISTENCY (v0.8.99) — eine neu geschriebene Margin-Zeile (keine Bulk-Zeile) trägt die Margen-VAT ihres
 * tatsächlichen Einstands: `vatEngine.marginVatOfLine` — dieselbe Zahl, die NBR-Export, VAT-Auswertung und Berichte aus
 * Zeilenbetrag und `purchase_price_snapshot` rechnen; das Hauptbuch bucht genau diesen Betrag (MARGIN_VAT).
 */
function marginVatFromHeldCost(
  l: { bulk?: unknown; taxScheme: string; lineTotal: number; quantity?: number; vatRate: number; vatAmount: number }, cost: number,
): void {
  if (l.bulk || (l.taxScheme !== 'MARGIN' && l.taxScheme !== 'margin')) return;
  l.vatAmount = vatEngine.marginVatOfLine(l.lineTotal, cost, Math.max(1, l.quantity || 1), l.vatRate);
}

// ZIEL.md §3a — Posting-Service ist der einzige Schreibpfad für Finanzbuchungen.
// Domain-Insert + Ledger-Posting laufen in einem Try/Catch. Posting-Fehler werden
// loggend an die Konsole gemeldet, damit ein Bilanz-Bug nicht den Verkaufsfluss
// blockiert; Reconciliation-View zeigt Diskrepanzen.
function safePost(label: string, fn: () => void): void {
  ledgerPostOrLog(label, fn);   // RELEASE B — in einer Transaktion weiterreichen
}

// Slice 2 (Zahlungsmodell-Bundle) — Gegenstueck zu applyCreditToInvoice: beim Reverse
// eines 'credit'-Payments das verbrauchte Store-Guthaben EXAKT zurueckgeben. Liest die
// credit_applications-Link-Rows (payment_id), reduziert used_amount je konsumiertem
// customer_credits-Row um den genauen Anteil (status USED->OPEN, sobald used < amount),
// loescht die Link-Rows und synct beides. No-op, wenn keine Link-Rows existieren
// (Nicht-credit-Payment, bereits restauriert, oder Legacy-credit vor der
// credit_applications-Migration) → idempotent + kein Regress. Wird in den
// (nicht-transaktionalen) Reverse-Pfaden deleteInvoice/updateInvoice-cancel/deletePayment
// aufgerufen; persistiert + synct selbst (eigenes saveDatabase).
function restoreCreditForPayment(paymentId: string): void {
  const db = getDatabase();
  const apps = query(`SELECT id, credit_id, amount FROM credit_applications WHERE payment_id = ?`, [paymentId]);
  if (apps.length === 0) return;
  for (const a of apps) {
    const creditId = a.credit_id as string;
    const take = Number(a.amount) || 0;
    // Credit-Row koennte fehlen, wenn die GRANT-Seite (cancelReturn/deleteCreditNote) sie
    // inzwischen geloescht hat — dann nichts zu restaurieren (Guthaben existiert nicht mehr).
    const cr = query(`SELECT amount, used_amount FROM customer_credits WHERE id = ?`, [creditId])[0];
    if (cr) {
      const total = Number(cr.amount) || 0;
      const newUsed = Math.max(0, (Number(cr.used_amount) || 0) - take);
      const newStatus = newUsed >= total - 0.005 ? 'USED' : 'OPEN';
      db.run(`UPDATE customer_credits SET used_amount = ?, status = ? WHERE id = ?`, [newUsed, newStatus, creditId]);
      trackChange('customer_credits', creditId, 'update', {});
    }
    db.run(`DELETE FROM credit_applications WHERE id = ?`, [a.id as string]);
    trackChange('credit_applications', a.id as string, 'delete', {});
  }
  saveDatabase();
}

// Slice 3 — GRANT-seitiger Guard/Teardown fuer Ueberzahlungs-Guthaben (source_type
// 'overpayment', source_id = paymentId). Anders als restoreCreditForPayment (das KONSUMIERTES
// Guthaben zurueckgibt) raeumt das hier das beim Ueberzahlen ERZEUGTE customer_credits ab.
// assert: VOR jedem destruktiven Write aufrufen (wie deleteCreditNote-Guard) — wurde das
// Ueberzahlungs-Guthaben schon (teil-)eingeloest, darf die Zahlung nicht reversiert werden.
// GENERISCH (Slice 3a+3b): Guard/Teardown fuer ein GRANT-seitig erzeugtes Ueberzahlungs-
// Guthaben. source_type unterscheidet die Quelle:
//   'overpayment'  → source_id = paymentId  (recordPayment-Ueberzahlung, Slice 3a)
//   'invoice_edit' → source_id = invoiceId  (editInvoice-Reduktion unter Bezahltes, Slice 3b)
// assert: VOR jedem destruktiven/reversierenden Write — wurde das Guthaben schon
// (teil-)eingeloest, darf der Vorgang nicht laufen (sonst zerstoertes Guthaben).
export function assertGrantedCreditUnused(sourceType: string, sourceId: string, msg: string): void {
  const used = query(
    `SELECT status FROM customer_credits WHERE source_type = ? AND source_id = ? AND used_amount > 0.005 LIMIT 1`,
    [sourceType, sourceId]
  );
  if (used.length === 0) return;
  // MIXED-INVOICE P1c — ein Rückzahlungsanspruch, auf den schon Geld ausgezahlt ist: derselbe Riegel, der genauere Satz.
  if (isRefundClaimStatus(used[0].status)) {
    throw new Error('A refund from this invoice\'s overpayment has already been paid out to the customer — the invoice cannot be changed or removed automatically any more.');
  }
  throw new Error(msg);
}
// clawback: NACH dem Ledger-Reverse aufrufen (reverseSource dreht das CR-CUSTOMER_CREDIT-
// Bein automatisch zurueck; hier nur die DOMAIN-Row loeschen + syncen). In einer offenen
// Ambient-Tx deferiert saveDatabase bis zum COMMIT.
export function clawbackGrantedCredit(sourceType: string, sourceId: string): void {
  const db = getDatabase();
  const rows = query(`SELECT id FROM customer_credits WHERE source_type = ? AND source_id = ?`, [sourceType, sourceId]);
  if (rows.length === 0) return;
  for (const r of rows) {
    db.run(`DELETE FROM customer_credits WHERE id = ?`, [r.id as string]);
    trackChange('customer_credits', r.id as string, 'delete', {});
  }
  saveDatabase();
}
// Schmale Wrapper — Slice-3a-Aufrufstellen (paymentId-gekeyt) unveraendert lassen.
function assertOverpaymentCreditUnused(paymentId: string): void {
  assertGrantedCreditUnused('overpayment', paymentId,
    'Cannot reverse this payment because the store credit from its overpayment has already been used.');
}
function clawbackOverpaymentCredit(paymentId: string): void {
  clawbackGrantedCredit('overpayment', paymentId);
}

/** v0.8.87 — die zwei Zeiten einer Zahlung: wann das Geld kam (`receivedAt`) und wann sie erfasst wurde (`createdAt`). */
/**
 * CUSTOMER ACCOUNT C — die Store-Guthaben-Anrechnung für „Settle Balance": GENAU die gewählten Guthaben (in dieser
 * Reihenfolge, nur OPEN, derselbe Kunde und dieselbe Filiale), eine vorgegebene Zahlungskennung (die Verrechnungszeile
 * keyt darauf), die Endnummernwahl und der Geschäftstag der Verrechnung. Ohne Angabe: unverändert FIFO über alle.
 */
export interface ApplyCreditOptions {
  creditIds?: readonly string[];
  paymentId?: string;
  specialMarkOnFinal?: boolean;
  times?: RecordPaymentTimes;
}

export interface RecordPaymentTimes {
  /** Zeitpunkt des Zahlungseingangs (received_at, Buchungsdatum). Ohne Angabe: der Erfassungszeitpunkt. */
  receivedAt?: string;
  /** Technischer Erfassungszeitpunkt (created_at, Verknüpfung der Kartengebühr). Ohne Angabe: jetzt. */
  createdAt?: string;
  /** B2/B3 — nur für 'purchase_offset': der Lieferant des Einkaufs (Gegenpartei der Soll-Zeile ACCOUNTS_PAYABLE). */
  apSupplierId?: string;
  /** v0.8.101 S4 — nur für 'partner_offset': der Partner (Gegenpartei der Soll-Zeile PARTNER_ITEM_BALANCE). */
  partnerId?: string;
}

interface InvoiceStore {
  invoices: Invoice[];
  loading: boolean;
  loadInvoices: () => void;
  getInvoice: (id: string) => Invoice | undefined;
  createInvoiceFromOffer: (offerId: string, perLineSchemes?: Record<string, TaxScheme>, staffId?: string, specialMark?: boolean) => Invoice;
  createDirectInvoice: (customerId: string, lines: { productId: string; lotId?: string; stockPreTaken?: boolean; quantity?: number; unitPrice: number; purchasePrice: number; taxScheme: string; vatRate: number; vatAmount: number; lineTotal: number; description?: string; bulk?: BulkLineMeta; bulkIntent?: BulkLineIntent }[], notes?: string, issuedAtOverride?: string, numbering?: 'sales' | 'repair', staffId?: string, specialMark?: boolean, opts?: { allowWithAgent?: boolean; offerId?: string }) => Invoice;
  updateInvoice: (id: string, data: Partial<Invoice>) => void;
  // Atomarer Gesamt-Edit einer gebuchten Rechnung (Header + Zeilen + Inventory +
  // Ledger-Reverse+Repost + optionale Delta-Zahlung + Status) in EINER SQL-Transaktion
  // mit Pflicht-Aenderungsgrund (Audit). Reduktion unter den bereits gezahlten Betrag
  // wird (vorerst) blockiert — Ueberzahlung→Store-Guthaben kommt als eigener Slice.
  editInvoice: (id: string, input: {
    lines: { lineId?: string; splitOf?: string; customerGross?: number; productId: string; lotId?: string; unitPrice: number; purchasePrice: number; taxScheme: string; vatRate: number; vatAmount: number; lineTotal: number; description?: string; quantity?: number; bulk?: BulkLineMeta; bulkIntent?: BulkLineIntent;
      /** MIXED-INVOICE P4 — nur die Korrekturfolge (intern, kein Fernfeld): die Beträge dieser Kommissionszeile hat das Haus
       *  nach der Regel von „Record Sale" gerechnet; sie werden nicht nachgerechnet. */
      houseAmounts?: boolean }[];
    customerId?: string;
    notes?: string;
    issuedAt?: string;
    staffId?: string;
    deltaPayment?: { amount: number; method: PaymentMethod; cardBrand?: CardBrand };
    reason: string;
    /** INVOICE-EDIT S3 — ausdrückliche Bestätigung: Rechnung MIT Zahlungen wechselt den Kunden. */
    confirmCustomerChange?: boolean;
    /** MIXED-INVOICE P1a — die Fassung, die der Mensch gesehen hat; anders in der Datenbank ⇒ `INVOICE_CHANGED`. */
    expectedRevision?: number;
    /**
     * MIXED-INVOICE P1c — Pflichtwahl, wenn der Edit eine (neue oder geänderte) Kundenüberzahlung ergibt: Kundenguthaben
     * oder Rückzahlung (offener Anspruch, Geld erst bei der Auszahlung). Fehlt sie dann ⇒ `OVERPAY_CHOICE_REQUIRED`.
     */
    overpayChoice?: OverpayChoice;
    /** P1c — nur mit `overpayChoice: 'refund'`: im selben Vorgang ausgezahlt, mit Weg und Tag. */
    refundNow?: { method: string; paidDate?: string };
    /**
     * MIXED-INVOICE P4 — nur die Korrekturfolge (intern): der Einstand einer Kommissionszeile hat sich geändert (Einkauf beim
     * Einlieferer korrigiert) — die Rechnung wird gegen- und neu gebucht, auch wenn Menge, Preis und Steuerart gleich blieben.
     */
    rebook?: boolean;
  }) => void;
  recordPayment: (invoiceId: string, amount: number, method: string, notes?: string, specialMarkOnFinal?: boolean, cardBrand?: CardBrand, paymentIdOverride?: string, suppressOverpayCredit?: boolean, opts?: RecordPaymentTimes) => string;
  // Credit-Modell Slice 3 — Store-Guthaben des Kunden gegen eine Invoice einlösen.
  // Konsumiert OPEN-customer_credits FIFO (used_amount↑) und bucht via recordPayment('credit')
  // DR CUSTOMER_CREDIT / CR AR. Gibt den tatsächlich verrechneten Betrag zurück.
  applyCreditToInvoice: (invoiceId: string, amount: number, note?: string, opts?: ApplyCreditOptions) => number;
  setSpecialMark: (invoiceId: string, special: boolean) => void;
  // Plan §Edit: einzelne Payments später ändern oder löschen.
  updatePayment: (paymentId: string, invoiceId: string, data: { amount?: number; method?: string; notes?: string; receivedAt?: string; cardBrand?: string; reason?: string }) => void;
  deletePayment: (paymentId: string, invoiceId: string, opts?: { offsetReason?: string }) => void;
  getInvoicePayments: (invoiceId: string) => Array<{ id: string; amount: number; method: string; receivedAt: string; notes?: string }>;
  deleteInvoice: (id: string) => void;
  getNextInvoiceNumber: () => string;
}

/** v0.8.124 — Löschsperre: nur ein Entwurf ohne Zahlung, Buchung oder Agenten-/Kommissionsverknüpfung. */
export const INVOICE_DELETE_NOT_DRAFT = 'INVOICE_DELETE_NOT_DRAFT';
export function invoiceDeleteBlocker(id: string, status: string): string | null {
  if (status !== 'DRAFT') {
    return 'Only a draft invoice can be deleted. An issued invoice stays on record — cancel it instead.';
  }
  const n = (sql: string, p: unknown[]) => Number(query(sql, p)[0]?.c || 0);
  if (n('SELECT COUNT(*) AS c FROM payments WHERE invoice_id = ?', [id]) > 0) {
    return 'This draft already has a payment — it cannot be deleted.';
  }
  if (n(`SELECT COUNT(*) AS c FROM ledger_entries WHERE source_id = ?
           OR source_id IN (SELECT id FROM payments WHERE invoice_id = ?)`, [id, id]) > 0) {
    return 'This draft already has bookings — it cannot be deleted.';
  }
  for (const [sql, what] of INVOICE_DELETE_LINKS) {
    let c = 0;
    try { c = n(sql, [id]); } catch { /* Tabelle fehlt (alte Datenbank) */ }
    if (c > 0) return `This draft is linked to ${what} — it cannot be deleted.`;
  }
  return null;
}
/**
 * v0.8.124 — JEDE Belegverknüpfung sperrt das Löschen (nicht nur der Agent). Bewusst NICHT hier: Auftrag und Angebot —
 * sie werden beim Löschen entkoppelt und sind danach wieder offen (wie beim Storno).
 */
const INVOICE_DELETE_LINKS: ReadonlyArray<readonly [string, string]> = [
  ['SELECT COUNT(*) AS c FROM agent_transfers WHERE invoice_id = ?', 'an approval transfer'],
  ['SELECT COUNT(*) AS c FROM agent_transfer_collection WHERE invoice_id = ?', 'an approval collection'],
  ['SELECT COUNT(*) AS c FROM repairs WHERE invoice_id = ?', 'a repair'],
  ['SELECT COUNT(*) AS c FROM consignments WHERE invoice_id = ?', 'a consignment'],
  ["SELECT COUNT(*) AS c FROM sales_returns WHERE invoice_id = ? AND status != 'REJECTED'", 'a return'],
  ["SELECT COUNT(*) AS c FROM credit_notes WHERE invoice_id = ? AND status != 'CANCELLED'", 'a credit note'],
  ['SELECT COUNT(*) AS c FROM customer_credit_refunds WHERE invoice_id = ?', 'a customer credit refund'],
  ['SELECT COUNT(*) AS c FROM order_deposit_applications WHERE invoice_id = ?', 'an order deposit'],
  ['SELECT COUNT(*) AS c FROM item_partner_movements WHERE invoice_id = ?', 'a partner item movement'],
  ['SELECT COUNT(*) AS c FROM gold_payable_settlements WHERE invoice_id = ?', 'a gold payable settlement'],
  ['SELECT COUNT(*) AS c FROM cost_corrections WHERE invoice_id = ?', 'a cost correction'],
  ['SELECT COUNT(*) AS c FROM invoice_edits WHERE invoice_id = ?', 'recorded invoice edits'],
  ["SELECT COUNT(*) AS c FROM expenses WHERE related_module = 'invoice' AND related_entity_id = ? AND COALESCE(status, '') != 'CANCELLED'", 'an expense (card fee)'],
];
function assertInvoiceDeletableDraft(id: string, status: string): void {
  const why = invoiceDeleteBlocker(id, status);
  if (why) throw new InvoiceActionRejected(INVOICE_DELETE_NOT_DRAFT, why);
}

function rowToInvoice(row: Record<string, unknown>): Invoice {
  return {
    // R4C — die Fassung reist mit: ohne sie kann ein Aenderungsauftrag nicht sagen, WORAUF er
    // sich bezieht, und der Primary weist ihn ab.
    revision: row.revision === undefined || row.revision === null ? undefined : Number(row.revision),
    id: row.id as string,
    invoiceNumber: row.invoice_number as string,
    offerId: row.offer_id as string | undefined,
    customerId: row.customer_id as string,
    status: (row.status as InvoiceStatus) || 'DRAFT',
    currency: (row.currency as Invoice['currency']) || 'BHD',
    netAmount: (row.net_amount as number) || 0,
    vatRateSnapshot: (row.vat_rate_snapshot as number) || 0,
    vatAmount: (row.vat_amount as number) || 0,
    grossAmount: (row.gross_amount as number) || 0,
    taxSchemeSnapshot: (row.tax_scheme_snapshot as InvoiceTaxScheme) || 'MARGIN',
    purchasePriceSnapshot: row.purchase_price_snapshot as number | undefined,
    salePriceSnapshot: row.sale_price_snapshot as number | undefined,
    marginSnapshot: row.margin_snapshot as number | undefined,
    paidAmount: (row.paid_amount as number) || 0,
    tipAmount: (row.tip_amount as number) || 0,
    butterfly: Number(row.butterfly) === 1,
    issuedAt: row.issued_at as string | undefined,
    dueAt: row.due_at as string | undefined,
    notes: row.notes as string | undefined,
    lines: [],
    staffId: (row.staff_id as string) || undefined,
    specialMark: Number(row.special_mark) === 1,
    numberFinalizedAt: (row.number_finalized_at as string | null) || undefined,
    finalIssuedAt: (row.final_issued_at as string | null) || undefined,
    createdAt: row.created_at as string,
    createdBy: row.created_by as string | undefined,
  };
}

function rowToLine(row: Record<string, unknown>): InvoiceLine {
  return {
    id: row.id as string,
    invoiceId: row.invoice_id as string,
    productId: row.product_id as string,
    description: row.description as string | undefined,
    quantity: Math.max(1, (row.quantity as number) || 1),
    unitPrice: (row.unit_price as number) || 0,
    purchasePriceSnapshot: (row.purchase_price_snapshot as number) || 0,
    vatRate: (row.vat_rate as number) || 0,
    taxScheme: (row.tax_scheme as InvoiceLine['taxScheme']) || 'MARGIN',
    vatAmount: (row.vat_amount as number) || 0,
    lineTotal: (row.line_total as number) || 0,
    position: (row.position as number) || 1,
    lotId: (row.lot_id as string | null) || null,
    // BULK METAL V1 — Bulk-Zeile (sonst null).
    bulkWeightMg: row.bulk_weight_mg === null || row.bulk_weight_mg === undefined ? null : Number(row.bulk_weight_mg),
    bulkCogsFils: row.bulk_cogs_fils === null || row.bulk_cogs_fils === undefined ? null : Number(row.bulk_cogs_fils),
    bulkType: (row.bulk_type as string | null) ?? null,
    bulkLotNo: row.bulk_weight_mg === null || row.bulk_weight_mg === undefined || !row.lot_id ? null
      : ((query('SELECT lot_no FROM stock_lots WHERE id = ?', [row.lot_id])[0]?.lot_no as string | undefined) ?? null),
    // D7 — die beim Ändern des Artikels eingefrorenen Druckangaben (sonst liest der Druck den Artikel).
    productSnapshot: (() => {
      const raw = row.product_snapshot;
      if (typeof raw !== 'string' || !raw) return null;
      try { const s = JSON.parse(raw); return s && typeof s === 'object' ? s : null; } catch { return null; }
    })(),
  };
}

/**
 * INVOICE-EDIT S4 — der Stand der Rechnung aus der DATENBANK, nicht aus dem Store. `recordPayment`
 * rechnete Status, Endnummer und `invoice.paid` gegen den Store; in `editInvoice` (Delta-Zahlung)
 * war das noch der ALTE Stand — eine erhöhte Rechnung galt als voll bezahlt, bekam ihre Endnummer
 * und löste `invoice.paid` aus, obwohl sie danach PARTIAL war.
 */
function freshInvoice(id: string): Invoice | undefined {
  const r = query('SELECT * FROM invoices WHERE id = ?', [id])[0];
  return r ? rowToInvoice(r) : undefined;
}

/** Wie oft `invoice.paid` für diese Rechnung schon ausgelöst wurde (Protokoll des Ereignisbusses). */
/**
 * Stückware zählt ganze Stücke — für jeden Weg, der Rechnungszeilen schreibt (Anlegen, Ändern, Angebot,
 * Auftrag, Kommission, Agent, Reparatur). Bulk-Zeilen (Gewicht) und Dienstleistungen bleiben, wie sie sind;
 * eine fehlende Menge ist wie bisher 1. Vor jedem Schreiben, ohne Runden.
 */
function assertWholePieceLines(lines: ReadonlyArray<{ productId?: string; quantity?: number; bulk?: unknown; bulkIntent?: unknown }>): void {
  for (const l of lines) {
    if (l.bulk || l.bulkIntent || !movesPieceStock(l.productId) || l.quantity === undefined) continue;
    if (!isWholePieceQuantity(l.quantity)) {
      throw new InvoiceActionRejected(PIECE_QUANTITY_NOT_WHOLE,
        `the quantity of an item is a whole number of pieces (got ${l.quantity})`);
    }
  }
}

function paidEventCount(id: string): number {
  return eventBus.getLog().filter(e => e.type === 'invoice.paid' && e.entityId === id).length;
}

/**
 * MIXED-INVOICE P1a — `invoice.paid` erst, wenn ALLE Schritte der äußersten Transaktion gelungen sind: an
 * ihrem Ende, in ihr, unmittelbar vor dem COMMIT. Der Handler schreibt Pflichtdaten (Artikel „sold", letzter
 * Kauf, Erinnerungen, Auftrag/Reparatur bezahlt) — die gehen damit atomar mit der Rechnung in denselben
 * Commit und dasselbe Speichern; bei einem Rollback läuft er nie. Ohne offene Transaktion sofort, wie bisher.
 * Je Rechnung und Transaktion höchstens einmal.
 */
const paidKey = (id: string): string => `invoice.paid:${id}`;
/**
 * Owner 09.11.2026 — der Stand einer Rechnung, wenn nach dem Löschen oder Ändern einer Zahlung NICHTS mehr bezahlt ist.
 * Eine ausgestellte Rechnung bleibt ausgestellt und ganz offen (PARTIAL mit bezahlt 0 = Anzeige „Unpaid", wie frisch
 * ausgestellt): „Record Payment"/„Settle Balance" bleiben, das PDF bleibt eine Rechnung (kein Proforma), Receivables und
 * Kundenkonto zählen sie weiter, eine schon vergebene Endnummer bleibt (die Vergabe ist einmalig). Vorher fiel sie auf
 * DRAFT („Pending") — damit verschwand die offene Forderung aus Receivables/Kundenkonto, während das Hauptbuch sie hielt.
 * Ein echter Entwurf bleibt Entwurf, ein Storno bleibt Storno.
 */
function statusWithoutPayment(prev: InvoiceStatus): InvoiceStatus {
  return prev === 'CANCELLED' ? 'CANCELLED' : prev === 'DRAFT' ? 'DRAFT' : 'PARTIAL';
}

function emitInvoicePaid(id: string, payload: Record<string, unknown> = {}): void {
  runAtOuterCommit(paidKey(id), () => { void eventBus.emit('invoice.paid', 'invoice', id, payload); });
}

export const INVOICE_CHANGED = 'INVOICE_CHANGED';
export const INVOICE_NOT_FOUND = 'INVOICE_NOT_FOUND';

export const useInvoiceStore = create<InvoiceStore>((set, get) => ({
  invoices: [],
  loading: false,

  loadInvoices: () => {
    if (hydrateFromPrimary('store.invoices.get', (d) => set(d as never))) return;
    try {
      set({ ...loadInvoicesFor(localReadContext()), loading: false });
    } catch { set({ invoices: [], loading: false }); }
  },

  getInvoice: (id) => get().invoices.find(i => i.id === id),

  // Plan §Sales §2: Partial Invoice (PINV) bis volle Zahlung; Final Invoice (INV) bei Vollzahlung.
  // Initial-Nummer ist immer PINV (Rechnung startet als PARTIAL). Bei Konvertierung wird eine
  // neue INV-Nummer zugewiesen (siehe recordPayment).
  getNextInvoiceNumber: () => getNextDocumentNumber('PINV'),

  // CENTRAL-UI-PARITY R6E — EIN Rechnungsweg. Hier stand ein zweiter, eigenständiger Rechnungsbau
  // (eigene Los-Wahl, eigene Nummer, eigene Buchung mit verschlucktem Fehler) — und der Einstand je
  // Zeile kam aus `products.purchase_price` statt aus dem verbrauchten Los, obwohl der Kommentar das
  // Gegenteil versprach. Jetzt: die Hausfolge des Angebots (`core/offers/offer-house.ts`) baut die
  // Zeilen mit derselben Ableitung wie das Formular (`toInvoiceLine`, Einstand aus dem Los) und legt
  // die Rechnung über `createDirectInvoice` an — Rechnung, Los, Buchung und Verknüpfung am Angebot in
  // EINER Transaktion. Die Unterschrift bleibt für alte Aufrufer.
  createInvoiceFromOffer: (offerId, perLineSchemes, staffId, specialMark) => {
    const r = offerAction((ctx) => convertOfferToInvoiceInHouse({ offerId, perLineSchemes, staffId, specialMark }, ctx));
    get().loadInvoices();
    return get().getInvoice(r.invoiceId)!;
  },

  createDirectInvoice: (customerId, lines, notes, issuedAtOverride, numbering, staffId, specialMark, opts) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const id = uuid();
    let branchId: string, userId: string;
    try { branchId = currentBranchId(); userId = currentUserId(); }
    catch { branchId = 'branch-main'; userId = 'user-owner'; }
    // BULK METAL V1 — Bulk-Absichten werden hier (falls noch nicht geschehen) zu Zeilen; ein Bulk-
    // Systemartikel ohne Bulk-Angaben (Angebot, Auftrag, Kommission …) wird abgewiesen.
    lines = resolveBulkIntents(lines, branchId);
    assertWholePieceLines(lines);
    // CONSIGNMENT-INTEGRITY F7 — eine gewöhnliche Rechnung verkauft keine Kommissionsware (sonst zweiter Verkauf
    // über „Record Sale“ möglich, ohne Verbindlichkeit beim Einlieferer). Geprüft VOR jedem Schreiben.
    assertNoConsignmentGoods(lines);
    // Issued-At Override (z.B. nachträgliche Rechnung mit Datum aus Vergangenheit).
    // Akzeptiert "YYYY-MM-DD" oder volles ISO. Default = jetzt.
    const issuedAt = issuedAtOverride
      ? (issuedAtOverride.includes('T') ? issuedAtOverride : `${issuedAtOverride}T00:00:00.000Z`)
      : now;
    // VAT-PERIOD-LOCK (v0.8.93) — JEDER Anlegeweg (Rechnung am Primary und von PC2, Angebot, Auftrag, Reparatur, Agent,
    // Kommission) läuft hier durch: ein Rechnungsdatum in einem eingereichten/bezahlten VAT-Quartal wird abgelehnt —
    // VOR der Nummer und vor jedem Schreiben.
    assertInvoiceDateNotInClosedVatQuarter(branchId, issuedAt);

    // Repair-Invoices haben eine eigene Nummernserie analog zum Sales-Flow:
    //   RPINV-YYYY-NNNNNN  während PARTIAL
    //   RINV-YYYY-NNNNNN   nach Voll-Zahlung (siehe recordPayment)
    // So bleiben Repair-Rechnungen in der Invoice-Liste sichtbar, vermischen sich
    // aber nicht mit den normalen Sales-Nummern (PINV/INV).
    const invoiceNumber = numbering === 'repair'
      ? getNextDocumentNumber('RPINV')
      : get().getNextInvoiceNumber();
    const issuedDate = new Date(issuedAt);
    const dueDate = new Date(issuedDate.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Phase 4 — Auto-FIFO Lot-Pick fuer Caller die keinen explicit lotId mitgeben
    // (agent settlement, repair invoices, order convert, consignment auto-sale).
    // InvoiceCreate liefert lotId direkt; alle anderen profitieren von dieser Auto-Logik:
    //   - Cost-Snapshot wird auf lot.unit_cost ueberschrieben (genauer als product.purchase_price)
    //   - Lot.qty_remaining wird konsumiert
    // Wenn kein Lot existiert (z.B. Consignment-Produkt bevor Auto-Purchase laeuft, oder
    // Repair-Service-Produkt) bleibt der vom Caller mitgegebene purchasePrice unveraendert.
    // COGS-Anker-Fix: die endgueltige invoice_line.id EINMAL erzeugen (_id) und fuer
    // DB-INSERT UND das postInvoiceIssued-Objekt nutzen -> ledger source_line_id ==
    // invoice_lines.id (ein spaeterer Return findet via getInvoiceLineCogs den Cost).
    // Gleiches Muster wie editInvoice; kein zweiter uuid() pro Line mehr.
    type ResolvedLine = typeof lines[number] & { _id: string; _resolvedLotId: string | null; _resolvedCost: number };
    const resolvedLines: ResolvedLine[] = lines.map(l => {
      if (l.bulk) {
        // BULK METAL V1 — Lot und Einstand (= zugeteilter COGS) stehen fest; kein FIFO, kein Stückpfad.
        assertBulkLineMatchesLot(l as never, branchId);
        return { ...l, _id: uuid(), _resolvedLotId: l.bulk.lotId, _resolvedCost: l.purchasePrice };
      }
      let lotId = l.lotId || null;
      let cost = l.purchasePrice;
      if (l.stockPreTaken) {
        // STOCK-LOT-INTEGRITY — das Stück hält der Agentenverkauf: kein zweiter Verbrauch, der
        // Einstand ist der des Loses, das er verbraucht hat (falls es eines gibt).
        const held = lotId ? query('SELECT unit_cost FROM stock_lots WHERE id = ?', [lotId])[0] : undefined;
        if (held) cost = Number(held.unit_cost) || cost;
        return { ...l, _id: uuid(), _resolvedLotId: lotId, _resolvedCost: cost };
      }
      if (!lotId && l.productId) {
        const r = db.exec(
          `SELECT id, unit_cost FROM stock_lots
            WHERE product_id = ? AND status != 'CANCELLED' AND qty_remaining > 0 AND unit = 'pcs'
            ORDER BY acquired_at ASC, id ASC LIMIT 1`,
          [l.productId]
        );
        const row = r[0]?.values?.[0];
        if (row) {
          lotId = row[0] as string;
          cost = Number(row[1]) || cost;
        }
      }
      return { ...l, _id: uuid(), _resolvedLotId: lotId, _resolvedCost: cost };
    });

    // F1 — Lot-Verfuegbarkeit VOR jedem Write pruefen (aggregiert pro Lot). Eine
    // stockpflichtige Line darf nur gebucht werden, wenn ihr Lot noch konsumierbar ist;
    // sonst wuerde Revenue/COGS ohne Stock-Abzug entstehen (consumeLot gibt sonst nur
    // `false` zurueck, ignoriert). Wirft VOR dem Invoice/Line-Insert → dieser Pfad hat
    // keine umschliessende Ledger-Tx, daher kein Rollback noetig / kein Teilzustand.
    // B5 — With-Agent-Guard (harte Store-Grenze) VOR dem Lot-Check: kein Produkt, das beim
    // Agenten ist, darf ueber den normalen Invoice-Pfad fakturiert werden. Der Agent-
    // Settlement-Pfad (agentStore) setzt opts.allowWithAgent = legitimer Verkauf des Stuecks.
    if (!opts?.allowWithAgent) {
      assertProductsSellable(resolvedLines.map(l => l.productId));
    }
    // VAT-CONSISTENCY (v0.8.99) — die Margen-VAT folgt dem Einstand, den die Zeile WIRKLICH hält (oben aufgelöst; der wird
    // Wareneinsatz und NBR-Basis). Ein Aufrufer, der mit einem anderen Wert rechnete (Aufnahme-Schätzung, Artikelpreis statt
    // Los), verschiebt so nicht mehr Hauptbuch gegen NBR-Export.
    for (const l of resolvedLines) marginVatFromHeldCost(l, l._resolvedCost);
    const toTake = resolvedLines.filter(l => !l.stockPreTaken && !l.bulk);
    assertLotsConsumable(toTake.map(l => ({ lotId: l._resolvedLotId, qty: Math.max(1, l.quantity || 1) })));
    assertLotTrackedLinesResolved(toTake.map(l => ({ productId: l.productId, lotId: l._resolvedLotId })));
    assertLotLessStockAvailable(resolvedLines.filter(l => !l.bulk).map(l => ({ productId: l.productId, lotId: l._resolvedLotId, qty: l.quantity || 1, preTaken: l.stockPreTaken })));

    let netAmount = 0, totalVat = 0, totalPurchase = 0, grossAmount = 0;
    for (const l of resolvedLines) {
      const qty = Math.max(1, l.quantity || 1);
      netAmount += l.unitPrice * qty;
      totalVat += l.vatAmount;
      totalPurchase += l._resolvedCost * qty;
      // v0.7.1 — invoice-level gross direkt aus line.lineTotal aufsummieren.
      // Bei MARGIN ist lineTotal = net (kunde zahlt net), und vatAmount ist der
      // interne Margin-VAT — `net + vat` waere falsch.
      grossAmount += l.lineTotal;
    }
    const margin = netAmount - totalPurchase;

    // Determine tax scheme: if all lines same scheme, use that; otherwise 'mixed'
    const lineSchemes = new Set(lines.map(l => l.taxScheme));
    const taxScheme: string = lineSchemes.size === 1 ? [...lineSchemes][0] : 'mixed';

    // R6E — `opts.offerId`: die Rechnung aus einem Angebot trägt dessen Kennung in DERSELBEN Zeile
    // (vorher schrieb das nur der zweite Rechnungsweg `createInvoiceFromOffer`). Ohne Angebot NULL.
    db.run(
      `INSERT INTO invoices (id, branch_id, invoice_number, offer_id, customer_id, status, currency,
        net_amount, vat_rate_snapshot, vat_amount, gross_amount, tax_scheme_snapshot,
        purchase_price_snapshot, sale_price_snapshot, margin_snapshot,
        paid_amount, issued_at, due_at, notes, staff_id, special_mark, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, 'PARTIAL', 'BHD', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, branchId, invoiceNumber, opts?.offerId ?? null, customerId,
       netAmount, lines[0]?.vatRate ?? 10, totalVat, grossAmount,
       taxScheme, totalPurchase, netAmount, margin, issuedAt, dueDate, notes || null, staffId || null, specialMark ? 1 : 0, now, now, userId]
    );

    const lineStmt = db.prepare(
      `INSERT INTO invoice_lines (id, invoice_id, product_id, quantity, unit_price, purchase_price_snapshot,
        vat_rate, tax_scheme, vat_amount, line_total, position, lot_id, stock_taken,
        description, bulk_weight_mg, bulk_cogs_fils, bulk_type, bulk_metal, bulk_fineness)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    resolvedLines.forEach((l, i) => {
      const qty = Math.max(1, l.quantity || 1);
      // STOCK-LOT-INTEGRITY — Verbrauch beim Verkauf, mit Nachweis (Los: unten consumeLot).
      // BULK METAL V1 — eine Bulk-Zeile nimmt „1" (die Ware); das Gewicht nimmt unten consumeBulk.
      const taken = l.bulk ? 1 : takeStock({ productId: l.productId, lotId: l._resolvedLotId, qty, preTaken: l.stockPreTaken }, now);
      const b = l.bulk;
      lineStmt.run([l._id, id, l.productId, qty, l.unitPrice, l._resolvedCost, l.vatRate, l.taxScheme, l.vatAmount, l.lineTotal, i + 1, l._resolvedLotId, taken,
        b ? (l.description || null) : null, b ? b.weightMg : null, b ? b.cogsFils : null, b ? b.bulkType : null, b ? b.metal : null, b ? b.fineness : null]);
    });
    lineStmt.free();

    // Phase 3 — Stock-Lot konsumieren. Der Cost-Snapshot in invoice_line.purchase_price_snapshot
    // ist bereits gesetzt; hier reduzieren wir nur den Restbestand des Lots, damit kuenftige
    // Sales nicht denselben Bestand doppelt verkaufen koennen.
    // Phase 7 Sync: products.quantity nach Konsumption nachziehen.
    const directProductsToSync = new Set<string>();
    resolvedLines.forEach(l => {
      if (l.bulk) {
        // BULK METAL V1 — Gewicht aus dem Lot; der Snapshot der Zeile MUSS die Zuteilung sein.
        consumeBulk({ lotId: l.bulk.lotId, weightMg: l.bulk.weightMg, bulkType: l.bulk.bulkType, expectedCogsFils: l.bulk.cogsFils,
          source: { module: 'INVOICE', id, lineId: l._id }, businessDate: issuedAt.slice(0, 10) }, { branchId, userId, now });
      } else if (l._resolvedLotId && !l.stockPreTaken) {
        const qty = Math.max(1, l.quantity || 1);
        consumeLot(l._resolvedLotId, qty);
      }
      if (l.productId) directProductsToSync.add(l.productId);
    });
    for (const pid of directProductsToSync) {
      syncProductQuantity(pid);
      // Plan §Sales §Partial-Payment-Reservation: Invoice startet als PARTIAL,
      // also Produkt vorerst auf 'reserved' setzen. Voll-Zahlung → invoice.paid
      // Handler markiert dann 'sold'.
      reserveProductIfDepleted(pid);
    }

    saveDatabase();
    trackInsert('invoices', id, { invoiceNumber, customerId });
    // Sync (Scope A): siehe createInvoiceFromOffer — Lines erst nach erfolgreichem
    // Domain-Insert mit kanonischer _id uebertragen (Full-Row-Snapshot via SELECT *).
    for (const l of resolvedLines) trackChange('invoice_lines', l._id, 'insert', {});
    eventBus.emit('invoice.created', 'invoice', id, { customerId, grossAmount });

    // ZIEL.md §3a — Ledger-Posting nach Domain-Insert.
    safePost(`postInvoiceIssued(${id})`, () => {
      if (hasLedgerEntries('INVOICE', id)) return;
      const fresh: Invoice = {
        id, invoiceNumber, customerId, status: 'PARTIAL', currency: 'BHD',
        netAmount, vatRateSnapshot: lines[0]?.vatRate ?? 10, vatAmount: totalVat,
        grossAmount, taxSchemeSnapshot: taxScheme as InvoiceTaxScheme,
        purchasePriceSnapshot: totalPurchase, salePriceSnapshot: netAmount, marginSnapshot: margin,
        paidAmount: 0, issuedAt, notes,
        lines: resolvedLines.map((l, i) => ({
          id: l._id, invoiceId: id, productId: l.productId,
          quantity: Math.max(1, l.quantity || 1),
          unitPrice: l.unitPrice, purchasePriceSnapshot: l._resolvedCost,
          vatRate: l.vatRate, taxScheme: l.taxScheme as TaxScheme,
          vatAmount: l.vatAmount, lineTotal: l.lineTotal, position: i + 1,
        })),
        createdAt: now, createdBy: userId,
      };
      postInvoiceIssued(fresh);
    });

    get().loadInvoices();
    return get().getInvoice(id)!;
  },

  updateInvoice: (id, data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    // L-03: Status VOR dem UPDATE festhalten, um den echten Uebergang -> FINAL zu
    // erkennen. invoice.paid (und damit der Customer-LTV-Increment) darf nur beim
    // Uebergang feuern, nicht beim Re-Save eines bereits FINALen Beleges.
    const prevStatusBeforeUpdate = data.status === 'FINAL'
      ? ((query('SELECT status FROM invoices WHERE id = ?', [id])[0]?.status as string) || null)
      : null;
    // VAT-PERIOD-LOCK — Rückfallnetz für diesen alten Direktweg: an einer gemeldeten Rechnung sind nur
    // Felder ohne Exportwirkung frei (Notiz, Fälligkeit, Mitarbeiter). Butterfly entscheidet über die
    // Export-Zugehörigkeit: dieselbe Vorher/Nachher-Prüfung wie der Schalter (`setInvoiceButterflyInHouse`).
    if (Object.keys(data).some(k => !['notes', 'dueAt', 'staffId', 'butterfly'].includes(k))) {
      assertInvoiceNotInClosedVatQuarter(id);
    }
    if (typeof data.butterfly === 'boolean') {
      assertVatUnchanged(String(query('SELECT branch_id FROM invoices WHERE id = ?', [id])[0]?.branch_id ?? ''),
        vatFingerprint(id), vatFingerprint(id, { butterfly: data.butterfly }));
    }
    const fields: string[] = [];
    const values: unknown[] = [];

    const map: Record<string, string> = {
      status: 'status', notes: 'notes',
      issuedAt: 'issued_at', dueAt: 'due_at', customerId: 'customer_id',
      netAmount: 'net_amount', vatAmount: 'vat_amount', grossAmount: 'gross_amount',
      paidAmount: 'paid_amount', vatRateSnapshot: 'vat_rate_snapshot',
      taxSchemeSnapshot: 'tax_scheme_snapshot',
      purchasePriceSnapshot: 'purchase_price_snapshot',
      salePriceSnapshot: 'sale_price_snapshot', marginSnapshot: 'margin_snapshot',
      butterfly: 'butterfly',
      staffId: 'staff_id',
    };

    for (const [k, v] of Object.entries(data)) {
      const col = map[k];
      if (col) {
        fields.push(`${col} = ?`);
        values.push(k === 'butterfly' ? (v ? 1 : 0) : (v ?? null));
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = ?'); values.push(now); values.push(id);
    db.run(`UPDATE invoices SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    trackUpdate('invoices', id, data);

    // Plan §8 #6 — bei Stornierung verknüpfte Auto-Expenses (Card-Fees etc.) als CANCELLED markieren.
    if (data.status === 'CANCELLED') {
      // M-04 — wurde die Invoice bereits via Return/Credit-Note rueckabgewickelt,
      // haben CN (Geld) + SALES_RETURN_COGS (COGS) + restoreLot (Stock) alles
      // umgekehrt. Ein zusaetzlicher postInvoiceCancelled + Lot-Restore wuerde
      // REVENUE/VAT/COGS/AR DOPPELT reversen (live bewiesen). Daher Ledger-Reverse
      // + Stock-Restore ueberspringen, sobald eine Credit-Note existiert. Die
      // strukturelle Entkopplung (Offer/Order/Auto-Expense) laeuft unabhaengig weiter.
      // R6E-CN — nur WIRKSAME Gutschriften: eine stornierte ist samt Warenfolge schon zurückgedreht,
      // die Rechnung braucht dann ihren vollen Storno (wie vorher, als die Zeile gelöscht wurde).
      const reversedByReturn =
        (Number(query(`SELECT COUNT(*) c FROM credit_notes WHERE invoice_id = ? AND status != 'CANCELLED'`, [id])[0]?.c) || 0) > 0;

      // Phase 3 — Stock-Lots restoren: jede invoice_line gibt ihren Bestand zurueck.
      // Phase 7 Sync: products.quantity nach Restore nachziehen.
      if (!reversedByReturn) {
        const cancelProductsToSync = new Set<string>();
        for (const line of invoiceStockLines(id)) {
          // STOCK-LOT-INTEGRITY — was die Zeile genommen hat, kommt zurück (0 = nichts, etwa weil
          // der Agentenverkauf das Stück hält). Altzeile (NULL): wie bisher nur ihr Los.
          if (line.stockTaken !== null) giveBackStock(line.productId, line.lotId, line.stockTaken, now);
          else if (line.lotId) restoreLot(line.lotId, line.qty);
          else releaseLegacyDeduction(line.id, line.productId, now);
          if (line.productId) cancelProductsToSync.add(line.productId);
        }
        for (const pid of cancelProductsToSync) {
          syncProductQuantity(pid);
          // Stornierung: 'reserved' → 'in_stock' (war ja noch nicht 'sold').
          unreserveProductIfRestored(pid);
        }
        // BULK METAL V1 — Bulk-Zeilen: exakt die gespeicherten mg/Fils zurück ins Lot.
        restoreBulkInvoiceLines(id, bulkCtxOfInvoice(id, now));
      }

      // Vor dem UPDATE Auto-Expenses fuer Reverse-Posting einsammeln (sonst sind sie nach
      // dem Cancel-UPDATE nicht mehr im richtigen Status fuer postExpenseCancelled).
      const linkedExpenses = query(
        `SELECT id, expense_number, branch_id, category, amount, paid_amount, payment_method,
                expense_date, description, related_module, related_entity_id, supplier_id, status, created_at
           FROM expenses WHERE related_module = 'invoice' AND related_entity_id = ? AND status != 'CANCELLED'`,
        [id]
      );
      db.run(
        `UPDATE expenses SET status = 'CANCELLED' WHERE related_module = 'invoice' AND related_entity_id = ? AND status != 'CANCELLED'`,
        [id]
      );
      // Plan §8 #10 — zugehöriges Offer zurück auf 'sent' damit Sales neu angehen können.
      db.run(
        `UPDATE offers SET status = 'sent', invoice_id = NULL, updated_at = ? WHERE invoice_id = ?`,
        [now, id]
      );
      // Order ↔ Invoice entkoppeln (analog zum Offer). Eine stornierte Invoice
      // gibt ihre Order-Zeilen wieder frei: invoice_id = NULL macht sie erneut
      // editier-/loeschbar und re-invoicebar (getBillableLines filtert !invoiceId).
      // Ohne das bliebe die Order dauerhaft an einer toten Invoice haengen und
      // jeder Zeilen-Delete/-Edit wuerde mit „erst Invoice stornieren" blocken.
      db.run(`UPDATE order_lines SET invoice_id = NULL WHERE invoice_id = ?`, [id]);
      db.run(`UPDATE orders SET invoice_id = NULL WHERE invoice_id = ?`, [id]);
      saveDatabase();

      // ZIEL.md §3a — Ledger-Storno bei Invoice-Cancel. M-04: nur wenn KEIN Return
      // die Rueckabwicklung schon gebucht hat (sonst Doppel-Reverse von REVENUE/VAT/COGS/AR).
      if (!reversedByReturn) {
        safePost(`postInvoiceCancelled(${id})`, () => {
          if (!hasLedgerEntries('INVOICE', id)) return;     // nie gepostet → nichts zu reverten
          if (hasReversalFor('INVOICE', id)) return;        // bereits storniert
          postInvoiceCancelled({ id } as Invoice);
          // PURCHASE-EDIT D1 — die Einstandskorrekturen dieser Rechnung gehen mit (das Stück kehrt zum
          // berichtigten Einstand ins Los zurück; ohne Gegenbuchung bliebe die Differenz im Lager stehen).
          reverseCostCorrectionsOfInvoice(id, now, 'invoice cancelled');
        });
        // L2 — full-unwind: bei direktem Status-Cancel OHNE Refund-Return (z.B.
        // consignmentStore.cancelSale mit bereits bezahlter Buyer-Invoice) auch die
        // Zahlungs-Beine reversen, sonst bliebe CASH/BANK/BENEFIT phantom + AR negativ.
        // reversedByReturn=true (UI-handleCancelInvoice macht VORHER Sales-Return+refund)
        // ueberspringt diesen ganzen Block → KEIN Doppel-Refund. Unbezahlt = leere
        // Schleife (No-Op). Analog deleteInvoice; Guards = idempotent.
        const cancelPayIds = query('SELECT id FROM payments WHERE invoice_id = ?', [id]).map(r => r.id as string);
        // Slice 3 — VOR dem Reverse pruefen: ist das Ueberzahlungs-Guthaben einer dieser
        // Zahlungen bereits (teil-)eingeloest, darf nicht storniert werden (zerstoertes Guthaben).
        for (const pid of cancelPayIds) assertOverpaymentCreditUnused(pid);
        // Slice 3b — dieselbe Sperre fuer ein durch einen frueheren Edit erzeugtes Guthaben.
        assertGrantedCreditUnused('invoice_edit', id,
          'Cannot cancel this invoice because store credit from an edit overpayment has already been used. Reverse that credit usage first.');
        for (const pid of cancelPayIds) {
          safePost(`postInvoicePaymentReversed(${pid}) [invoice-cancel]`, () => {
            if (!hasLedgerEntries('PAYMENT', pid)) return;
            if (hasReversalFor('PAYMENT', pid)) return;
            postInvoicePaymentReversed(pid);
          });
        }
        // Slice 2 — verbrauchtes Store-Guthaben jeder 'credit'-Zahlung zurueckgeben
        // (used_amount-=Anteil, status→OPEN, Link-Rows weg). Bewusst NUR im
        // !reversedByReturn-Zweig: bei reversedByReturn=true behandelt der Return-/CN-Pfad
        // das Guthaben separat (sonst Doppel-Reverse). payments-Rows bleiben hier bestehen.
        for (const pid of cancelPayIds) restoreCreditForPayment(pid);
        // CUSTOMER ACCOUNT C — eine Anrechnung aus einer Verrechnung (STL): die Zuordnung auf REVERSED (Guthaben oben zurück).
        for (const pid of cancelPayIds) restoreStoreCreditOffsetForPayment(pid, { reason: 'invoice cancelled' });
        // CUSTOM-ORDER K2 — eine angerechnete Anzahlung wird wieder offen bei ihrer Order (die Buchung oben drehte sie zurück).
        for (const pid of cancelPayIds) restoreOrderDepositForPayment(pid);
        // CUSTOMER ACCOUNT B1 — eine Verrechnung mit einem Darlehen: das Darlehen öffnet wieder (Buchung oben gedreht, geprüft).
        for (const pid of cancelPayIds) restoreDebtOffsetForPayment(pid, { reason: 'invoice cancelled' });
        // Slice 3 — beim Ueberzahlen ERZEUGTES Guthaben dieser Zahlungen abraeumen (Ledger-
        // CR-Bein via reverseSource('PAYMENT') oben schon gedreht; hier nur die Domain-Row).
        for (const pid of cancelPayIds) clawbackOverpaymentCredit(pid);
        // Slice 3b — ein durch einen frueheren Edit erzeugtes Ueberzahlungs-Guthaben abraeumen
        // (Ledger-CR-Bein via postInvoiceCancelled→reverseSource('INVOICE') oben gedreht).
        clawbackGrantedCredit('invoice_edit', id);
      }

      // Auto-Expenses (Card-Fees etc.) ebenfalls reverten — sonst Doppelbuchung im Ledger.
      for (const er of linkedExpenses) {
        const expId = er.id as string;
        const expForReverse: Expense = {
          id: expId,
          expenseNumber: er.expense_number as string,
          branchId: er.branch_id as string,
          category: (er.category as Expense['category']) || 'CardFees',
          amount: Number(er.amount || 0),
          paidAmount: Number(er.paid_amount || 0),
          paymentMethod: (er.payment_method as 'cash' | 'bank') || 'bank',
          expenseDate: er.expense_date as string,
          description: er.description as string,
          relatedModule: 'invoice',
          relatedEntityId: id,
          supplierId: (er.supplier_id as string) || undefined,
          status: er.status as Expense['status'],
          createdAt: er.created_at as string,
        };
        safePost(`postExpenseCancelled(${expId}) [invoice-cancel]`, () => {
          if (!hasLedgerEntries('EXPENSE', expId)) return;
          if (hasReversalFor('EXPENSE', expId)) return;
          postExpenseCancelled(expForReverse);
        });
      }
    }

    if (data.status === 'FINAL' && prevStatusBeforeUpdate !== 'FINAL') {
      emitInvoicePaid(id);
    }
    get().loadInvoices();
  },

  editInvoice: (id, input) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const { customerId, notes, staffId, deltaPayment, reason } = input;
    let lines = input.lines;
    // CENTRAL-UI-PARITY R6B — dasselbe Datum, egal wer es schickt. Die Maske gab `…T00:00:00.000Z`,
    // der Fernauftrag `YYYY-MM-DD`: in der Rechnung stand je nach Rechner ein anderer Wert. Die Regel
    // ist die des Anlegens (`createDirectInvoice`): ein reines Datum wird Mitternacht UTC.
    const issuedAt = issuedAtIso(input.issuedAt);

    // MIXED-INVOICE P1a — geprüft aus der DATENBANK, vor allem anderen: die Rechnung steht in DIESER
    // Filiale, und wer eine Fassung nennt (Primary-Maske), ändert nur genau diese.
    let editBranch: string;
    try { editBranch = currentBranchId(); } catch { editBranch = 'branch-main'; }
    const live = query('SELECT branch_id, revision FROM invoices WHERE id = ?', [id])[0];
    if (!live) throw new Error(`editInvoice: invoice ${id} not found`);
    if (String(live.branch_id ?? '') !== editBranch) {
      throw new InvoiceActionRejected(INVOICE_NOT_FOUND, 'no such invoice in this branch');
    }
    if (input.expectedRevision !== undefined && Number(live.revision ?? 0) !== input.expectedRevision) {
      throw new InvoiceActionRejected(INVOICE_CHANGED,
        `this invoice changed since you opened it (you saw ${input.expectedRevision}, it is now ${Number(live.revision ?? 0)}) — reload it and edit it again`);
    }

    const inv0 = get().getInvoice(id);
    if (!inv0) throw new Error(`editInvoice: invoice ${id} not found`);
    if (inv0.status === 'CANCELLED') throw new Error('Cannot edit a cancelled invoice.');
    if (!lines || lines.length === 0) throw new Error('Invoice must have at least one line.');

    // Pflicht-Aenderungsgrund (Audit, Punkt 3) — kein stiller Edit.
    const reasonTrim = (reason || '').trim();
    if (!reasonTrim) throw new Error('An edit reason is required.');

    // ── INVOICE-EDIT S2 — Zeilen abgleichen statt wegwerfen. Früher sperrte jede Retoure/Gutschrift
    // die ganze Rechnung, weil der Edit alle Zeilen mit neuen IDs neu anlegte (Retourenzeilen und
    // Wareneinsatz hängen an der Zeilen-ID). Jetzt behält eine fortgesetzte Zeile ID, Los und
    // Einstand; gesperrt wird nur, was eine Retoure oder Gutschrift wirklich verletzen würde
    // (Zeile entfernen/ersetzen, Menge unter die Retourenmenge, Preis der retournierten Zeile,
    // Summe unter die Gutschriften). Geprüft VOR jedem Schreiben.
    const baseLines = loadEditBaseLines(id);
    // MIXED-INVOICE P1c — die verbindliche Preisdeutung im Haus: ein ausdrücklicher Kundenpreis inkl. VAT (`customerGross`)
    // ist der Preis; eine Teilzeile ohne Änderung geht in ihre Zeile zurück (keine Teilung, keine Buchungswirkung).
    lines = applyBindingGross(lines);
    lines = normalizeEditSplits(baseLines, lines);
    assertWholePieceLines(lines);
    const lineMatch = matchEditLines(baseLines, lines);
    // P1c — ein reiner Steuerartwechsel (Menge und Netto wie gespeichert) hält das Kundenbrutto — an jedem Weg. Die
    // Zuordnung oben bleibt (Artikel und Zeilen-IDs ändern sich dabei nicht).
    {
      // MIXED-INVOICE P4 — eine Zeile mit Hausbeträgen (Kommission, Korrekturfolge) behält genau ihre Beträge.
      const kept = keepGrossOnPureTaxChange(baseLines, lines, lineMatch);
      lines = kept.map((l, i) => (lines[i].houseAmounts ? lines[i] : l));
    }
    // CONSIGNMENT-INTEGRITY F7 — auch beim Ändern kommt keine Kommissionsware NEU auf eine Rechnung (neue oder
    // ersetzte Zeile). Eine fortgesetzte Zeile behält ihren Artikel.
    assertNoConsignmentGoods(lines.filter((_, i) => lineMatch[i] === null));
    // CONSIGNMENT-INTEGRITY — die Verkaufsrechnung einer Kommission: Zeilen und Käufer gehören der Kommission.
    // Datum: verglichen wird der Kalendertag (die Maske schickt nur ihn) — derselbe Tag bleibt erlaubt.
    assertConsignmentSaleInvoiceEdit(id, baseLines, lines, lineMatch, customerId !== undefined && customerId !== inv0.customerId,
      issuedAt !== undefined && issuedAt.slice(0, 10) !== String(inv0.issuedAt ?? '').slice(0, 10));
    const baseById = new Map(baseLines.map(b => [b.id, b]));
    // BULK METAL V1 — eine bestehende Bulk-Zeile behält Lot, Gewicht und COGS (gesperrt); Preis, Typ und
    // Beschreibung bleiben änderbar. Korrektur von Lot/Gewicht: Zeile entfernen und neu anlegen.
    // Beträge rechnet das Haus schon HIER (Zeilenvertrag), nicht erst bei der Zuteilung: die Absicht trägt
    // 0, und die Prüfung unten (Retoure, Summe nicht unter die Gutschriften) muss die echten Beträge sehen.
    // BULK TAX SELECTION (v0.8.98) — Steuerart wählbar, Beträge aus dem Kundenbetrag (genau auf das Fils). Bleiben
    // Steuerart und Kundenbetrag gleich, bleiben die gespeicherten Beträge GENAU stehen. Ändert sich nur das Brutto
    // (Netto gleich, z. B. 50.001 → 50.000), ist das eine Änderung mit Buchungswirkung (`bulkLineChanged`), auch wenn
    // Menge, Netto und Steuerart gleich aussehen.
    const bulkBase = new Map(storedBulkLines(id).map(b => [b.id, b]));
    const keptBulkType = new Map<string, string>();
    let bulkLineChanged = false;
    lines = lines.map((l, i) => {
      const b = lineMatch[i] ? bulkBase.get(lineMatch[i] as string) : undefined;
      if (!b) {
        if (!l.bulkIntent && String(l.productId || '').startsWith('bulk-')) {
          throw new BulkRejected('BULK_PRODUCT_DIRECT_SALE', 'bulk metal is sold with “Add bulk metal” — choose a lot and a weight');
        }
        const priced = l.bulkIntent ? bulkLineAmountsForEdit(l.bulkIntent) : null;
        return priced ? { ...l, taxScheme: priced.scheme, lineTotal: priced.lineTotal } : l;
      }
      const it = l.bulkIntent;
      if (!it || it.lotId !== b.lotId || it.weightMg !== b.weightMg) {
        throw new BulkRejected('BULK_LINE_FIELDS_LOCKED', 'lot and weight of a bulk line cannot be changed — remove the line and add it again');
      }
      const base = baseById.get(b.id)!;
      if (it.bulkType) keptBulkType.set(b.id, it.bulkType);
      const priced = bulkLineAmountsForEdit(it, { productId: b.productId, lotId: b.lotId, purchasePrice: base.purchasePrice,
        taxScheme: base.taxScheme, unitPrice: base.unitPrice, vatAmount: base.vatAmount, lineTotal: base.lineTotal })!;
      if (priced.changed) {
        // Eine retournierte Bulk-Zeile behält Preis und Steuerart (ihre Gutschrift steht) — auch bei einem einzigen Fils.
        if (base.returnedQty > 0.0005) {
          throw new InvoiceEditLineRejected(EDIT_RETURNED_LINE_PRICE_LOCKED,
            `The price of ${l.description || 'this bulk metal line'} cannot be changed — it has a return, and its credit note was issued at the current price.`);
        }
        bulkLineChanged = true;
      }
      const { bulkIntent: _drop, ...rest } = l;
      void _drop;
      return { ...rest, productId: b.productId, lotId: b.lotId, quantity: 1, taxScheme: priced.scheme,
        vatRate: priced.changed ? vatRateFor(priced.scheme) : base.vatRate,
        purchasePrice: base.purchasePrice, unitPrice: priced.unitPrice, vatAmount: priced.vatAmount, lineTotal: priced.lineTotal,
        description: it.description || String(query('SELECT description FROM invoice_lines WHERE id = ?', [b.id])[0]?.description ?? '') };
    });
    assertEditKeepsReturns(id, baseLines, lines, lineMatch);
    // PURCHASE-EDIT D1 — eine Zeile mit Einstandskorrektur behält ihre Menge: die Korrektur gilt genau ihren
    // verkauften Stücken (Einstand, Lager und Wareneinsatz stimmen nur so). Entfernen oder eine andere Menge
    // geht über Storno (die Korrektur geht dann mit) und eine neue Rechnung. Preis und alles andere bleiben frei.
    const costCorrected = correctedLinesOf(id);
    if (costCorrected.size > 0) {
      const keptQty = new Map<string, number>();
      lines.forEach((l, i) => { const b = lineMatch[i]; if (b) keptQty.set(b, Math.max(1, Number(l.quantity) || 1)); });
      for (const lid of costCorrected) {
        const base = baseById.get(lid);
        const q = keptQty.get(lid);
        if (!base || q === undefined || q !== Math.max(1, Number(base.qty) || 1)) {
          throw new InvoiceActionRejected('INVOICE_LINE_COST_CORRECTED',
            'A line of this invoice carries a cost correction from a purchase edit — its item and quantity stay. Cancel the invoice to change them.');
        }
      }
    }

    const deltaAmount = deltaPayment && deltaPayment.amount > 0.005 ? deltaPayment.amount : 0;

    // ── INVOICE-EDIT S3/S5 — Korrektur eines falsch gewählten Kunden. Früher hart abgelehnt, weil nur
    // die INVOICE-Quelle umgebucht wurde. Jetzt ziehen Zahlungen, Gutschriften/Erstattungen, Retouren
    // und das Guthaben aus dieser Rechnung unten in derselben Transaktion mit (`moveInvoiceBookings`).
    // Gesperrt bleibt, was fremdes Eigentum oder gemeldete VAT berührt (siehe customer-change.ts); mit
    // Geldfluss nur nach ausdrücklicher Bestätigung; eine Delta-Zahlung im selben Speichern nie
    // (recordPayment würde sie beim alten Kunden buchen). Vor den allgemeinen Guthaben-Sperren, damit
    // ein Kundenwechsel seinen eigenen, genaueren Satz bekommt.
    // CUSTOMER ACCOUNT B1 — eine Verrechnung verbindet DIESEN Kunden mit seinem Darlehen: der Kunde bleibt, solange sie wirkt.
    if (customerId && customerId !== inv0.customerId && invoiceHasActiveOffsets(id)) {
      throw new InvoiceActionRejected(INVOICE_HAS_OFFSET,
        'This invoice is settled by an offset with this client (loan, store credit or purchase) — remove the offset first, then change the client.');
    }
    const customerPlan = planCustomerChange(id, inv0.customerId, customerId,
      { confirmed: input.confirmCustomerChange === true, newPayment: deltaAmount > 0 });

    // ── Slice 3b — Re-Edit-Guard: wurde die Ueberzahlungs-Gutschrift eines FRUEHEREN Edits
    // (source_type='invoice_edit', source_id=id) bereits (teil-)eingeloest, darf nicht erneut
    // editiert werden — der Re-Edit loest sie via reverseSource+clawback auf (= zerstoertes
    // Guthaben). Spiegel zum deleteCreditNote-/cancelReturn-Guard.
    // (Geprüft unten, sobald feststeht, ob der Edit überhaupt bucht — MIXED-INVOICE P1c.)
    // ── B2 — dieselbe Sperre fuer das beim Ueberzahlen ERZEUGTE 'overpayment'-Guthaben
    // (recordPayment-Split, source_type='overpayment', source_id=paymentId). Ist es bereits
    // (teil-)eingeloest, darf der Edit es nicht still veraendern → fail-fast VOR dem Reverse.

    // STOCK-LOT-INTEGRITY — Altzeilen ohne Los (vor dem Bestandsvertrag): wie viel der alte
    // Bezahl-Abzug genommen hat, ist nur als Merker bekannt, nicht als Zeilenmenge. Ein Neuschreiben
    // der Zeilen müsste es raten — deshalb fail-closed.
    assertNoLegacyLotLessLines(id);
    // STOCK-LOT-INTEGRITY — eine aus Agentenverkäufen umgewandelte Rechnung: ihre Zeilen nehmen
    // keinen Bestand (den hält der Verkauf). Ein Neuschreiben der Zeilen würde ihn ein zweites Mal
    // nehmen — Änderung nur über „Undo conversion" und neu umwandeln.
    if (query('SELECT 1 FROM agent_transfers WHERE invoice_id = ? LIMIT 1', [id]).length > 0) {
      throw new Error('This invoice was converted from agent sales. Undo the conversion to change it.');
    }

    // ── Slice 3b: paid_amount IST per Invariante SUM(payments). Wird das Brutto unter den
    // bereits gezahlten Betrag reduziert (oder per Delta ueberzahlt), wird der Ueberschuss
    // NICHT mehr blockiert, sondern in Step 8b als Store-Guthaben umgebucht (DR AR /
    // CR CUSTOMER_CREDIT + customer_credits source_type='invoice_edit'). Die Delta-Zahlung
    // laeuft daher mit suppressOverpayCredit=true (kein doppelter 3a-Split, siehe unten).

    // Vorher-Snapshot fuer das Audit (Header + Zeilen + paid/status).
    const oldSnapshot = JSON.stringify({
      customerId: inv0.customerId, status: inv0.status,
      netAmount: inv0.netAmount, vatAmount: inv0.vatAmount, grossAmount: inv0.grossAmount,
      paidAmount: inv0.paidAmount, taxScheme: inv0.taxSchemeSnapshot,
      issuedAt: inv0.issuedAt, notes: inv0.notes || null,
      lines: (inv0.lines || []).map(l => ({
        productId: l.productId, qty: l.quantity, unitPrice: l.unitPrice,
        vat: l.vatAmount, lineTotal: l.lineTotal, taxScheme: l.taxScheme,
      })),
    });

    // Ledger-Relevanz VOR dem Reverse festhalten (DRAFT ohne Ledger nicht posten).
    const hadInvoiceLedger = hasLedgerEntries('INVOICE', id);

    // ── MIXED-INVOICE P1b (E11 / W1 / O1 / O2) — periodengerecht korrigieren. Vorher stand die Gegenbuchung
    // immer HEUTE und die Neubuchung auf dem Rechnungsdatum: an jedem Stichtag dazwischen zählte die Rechnung
    // doppelt (Nachaudit, Prüfskript P1). Jetzt spiegelt die Gegenbuchung jedes Original auf SEINEM Tag, die
    // Neubuchung steht auf dem (neuen) Rechnungsdatum, ein Kundenwechsel bucht jede Zahlung und Gutschrift auf
    // ihrem eigenen Tag um. Das geht nur, wo die Vergangenheit offen ist: kein Tag vor dem Eröffnungsstichtag,
    // keiner in einem eingereichten oder VAT-bezahlten Quartal — sonst wird eine steuerrelevante Korrektur
    // abgewiesen, auch bei einer noch nicht exportierten Rechnung und auch über Datumswechsel oder Kundenwechsel.
    // Eine Änderung OHNE Buchungswirkung (Zeilen mit Menge, Preis, Steuerart gleich; Kunde, Datum gleich; keine
    // Zahlung) berührt das Hauptbuch gar nicht — keine Gegen-, keine Neubuchung; sie ändert nur ihre Felder und
    // schreibt das Protokoll. In einer zugemachten Periode (vor dem Stichtag, eingereichtes/VAT-bezahltes Quartal)
    // sind davon nur die Verwaltungsfelder frei: Notiz und Mitarbeiter — eine geänderte Zeilenbezeichnung wird
    // dort abgewiesen. Der tatsächliche Änderungszeitpunkt steht im Protokoll (invoice_edits, audit_log,
    // `recorded_at` der Buchungen).
    const neuesDatum = issuedAt ?? inv0.issuedAt ?? inv0.createdAt;
    const gleicherTag = issuedAt === undefined || issuedAt.slice(0, 10) === String(inv0.issuedAt ?? '').slice(0, 10);
    const ohneBuchung = !input.rebook && !customerPlan && gleicherTag && deltaAmount === 0 && !bulkLineChanged && isLedgerNeutralEdit(baseLines, lines, lineMatch);
    const bezeichnung = new Map(query('SELECT id, description FROM invoice_lines WHERE invoice_id = ?', [id])
      .map((r) => [String(r.id), String(r.description ?? '')]));
    const nurVerwaltung = ohneBuchung
      && lines.every((l, i) => !!lineMatch[i] && String(l.description ?? '') === (bezeichnung.get(lineMatch[i] as string) ?? ''));

    // Slice 3b / B2 — die Guthaben-Sperren (s. oben). MIXED-INVOICE P1c — sie gelten für jede Änderung MIT Buchungswirkung:
    // die würde ein schon eingelöstes Guthaben oder einen schon (teil)ausgezahlten Rückzahlungsanspruch auflösen, und dafür
    // gibt es keinen sicheren Rückweg. Eine Änderung OHNE Buchungswirkung (Notiz, Mitarbeiter, Bezeichnung) berührt weder
    // Guthaben noch Anspruch noch Hauptbuch — sie bleibt erlaubt. Ein Kundenwechsel ist nie „ohne Buchung" (s. oben).
    if (!ohneBuchung) {
      assertGrantedCreditUnused('invoice_edit', id,
        'Cannot edit this invoice because store credit from a previous edit overpayment has already been used. Reverse that credit usage first.');
      for (const p of query(`SELECT id FROM payments WHERE invoice_id = ?`, [id]) as { id: string }[]) {
        assertOverpaymentCreditUnused(p.id);
      }
    }

    // ── Punkt 2: EINE echte SQL-Transaktion. reverse + header + lines + lots +
    // repost + delta-payment + status + audit laufen als Einheit. Bei Fehler ROLLBACK
    // → kein persistierter Zwischenstand (saveDatabase erst beim COMMIT). Store-State
    // wird erst NACH COMMIT bzw. im Fehlerfall nach ROLLBACK re-synchronisiert.
    const productsToSync = new Set<string>();
    // INVOICE-EDIT S4 — wird die Rechnung durch diesen Edit voll bezahlt (Preissenkung, Delta-Zahlung),
    // ist das derselbe Übergang wie beim Zahlen: `invoice.paid` (Produkt „sold", Erinnerung erledigt,
    // Auftrag/Reparatur abgeschlossen, letzter Kauf). Löst ihn die Delta-Zahlung schon aus, nicht zweimal.
    const paidEventsBefore = paidEventCount(id);
    let finalStatus: InvoiceStatus = inv0.status;
    // VAT-PERIOD-LOCK — was der NBR-Export von dieser Rechnung zeigt, VOR dem Edit; verglichen wird
    // unten vor dem Commit (eingereichtes Quartal → nur Änderungen ohne Exportwirkung, z. B. Notiz).
    const vatBefore = vatFingerprint(id);
    // MIXED-INVOICE P1a — läuft der Edit in einer äußeren Klammer (runOnPrimary, Fernauftrag), entscheidet
    // DIE über COMMIT, Neuladen und Ereignisse.
    const ambient = inLedgerTransaction();
    beginLedgerTransaction();
    try {
      // P1b — Stichtag und VAT-Sperre IN der Transaktion, unmittelbar vor dem ersten Schreiben: geprüft wird genau
      // der Stand, auf den geschrieben wird. Zwischen Prüfung und Schreiben liegt kein `await` (editInvoice ist
      // synchron), und Primary (runOnPrimary) wie PC2 (runRemoteCommand) fahren es im exklusiven Platz der einen
      // Schreibreihenfolge — eine VAT-Einreichung oder eine andere Änderung kann nicht dazwischen kommen.
      const tageNein = correctionDateIssue(editBranch, [
        ...(hadInvoiceLedger ? activeSourceDates('INVOICE', id).map((iso) => ({ iso, what: 'the reversal of this invoice' })) : []),
        ...(hadInvoiceLedger || inv0.status !== 'DRAFT' ? [{ iso: neuesDatum, what: 'this invoice' }] : []),
        ...(customerPlan ? customerChangeBookingDays(customerPlan) : []),
      ]);
      if (tageNein && !nurVerwaltung) throw tageNein;

      // 1. (Regel 1) Bestehende INVOICE-Buchung reversen (AR/REVENUE/VAT/COGS/INVENTORY).
      //    Multi-cycle-safe; PAYMENT-Beine (eigener sourceModule) bleiben unangetastet.
      //    P1b (E11) — rückwirkend: jedes Original auf seinem eigenen Tag gespiegelt (auch das Überzahlungs-
      //    Bein eines früheren Edits auf dessen Tag). Eine Änderung ohne Buchungswirkung bucht gar nichts.
      if (hadInvoiceLedger && !ohneBuchung) {
        reverseSource('INVOICE', id, now, { mirrorOriginalDates: true });
      }
      // Slice 3b — reverseSource('INVOICE') oben hat das CR-CUSTOMER_CREDIT-Bein eines
      // frueheren Edit-Ueberschusses bereits mit-gedreht (gleiche source). Die zugehoerige
      // Domain-Row (source_type='invoice_edit') hier loeschen, damit Step 8b sie frisch aus
      // dem NEUEN Ueberschuss aufbaut (Re-Edit-idempotent; No-op beim Erst-Edit). saveDatabase
      // deferiert in der offenen Tx → atomar mit dem Rest; Rollback verwirft die Loeschung.
      // P1b — ohne Buchungswirkung bleibt das Guthaben samt Buchung, wie es ist.
      // MIXED-INVOICE P1c — vorher merken, als WAS eine frühere Überzahlung stand (Guthaben oder Rückzahlung): ergibt
      // der Edit denselben Betrag, bleibt diese Wahl (keine neue Pflichtwahl ohne neuen Betrag).
      const prevEditCredit = query(
        `SELECT amount, status FROM customer_credits WHERE source_type = 'invoice_edit' AND source_id = ? LIMIT 1`, [id],
      )[0];
      if (!ohneBuchung) clawbackGrantedCredit('invoice_edit', id);

      // 2. Header (optional) — Kunde/Notiz/Datum/Mitarbeiter im selben Vorgang.
      const hSets: string[] = [];
      const hVals: unknown[] = [];
      if (customerId !== undefined) { hSets.push('customer_id = ?'); hVals.push(customerId); }
      if (notes !== undefined) { hSets.push('notes = ?'); hVals.push(notes || null); }
      if (issuedAt !== undefined) { hSets.push('issued_at = ?'); hVals.push(issuedAt); }
      if (staffId !== undefined) { hSets.push('staff_id = ?'); hVals.push(staffId || null); }
      if (hSets.length > 0) {
        hVals.push(now, id);
        db.run(`UPDATE invoices SET ${hSets.join(', ')}, updated_at = ? WHERE id = ?`, hVals);
      }
      const effCustomerId = customerId !== undefined ? customerId : inv0.customerId;
      // INVOICE-EDIT S3/S5 — Zahlungen, Gutschriften und Belege beim alten Kunden aus-, beim neuen einbuchen.
      // P1b (W1) — rückwirkend, jede auf ihrem eigenen Buchungstag (ein Kundenwechsel hat immer Buchungswirkung:
      // ging das nicht, wurde oben schon abgewiesen).
      const moved = customerPlan ? moveInvoiceBookings(customerPlan, now, true) : null;

      // 3. Domain: alte Zeilen geben ihren Bestand zurueck, dann Lines loeschen.
      //    STOCK-LOT-INTEGRITY — mit Nachweis exakt dieser; Altzeile mit Los wie bisher ihr Los.
      //    Altzeile OHNE Los ist oben schon abgewiesen (assertNoLegacyLotLessLines).
      //    INVOICE-EDIT S2 — eine fortgesetzte Zeile mit ihrem Los (oder ohne Los) bewegt unten NUR
      //    die Mengendifferenz. „Alles zurück, alles neu" wäre bei Losen nicht neutral: restoreLot
      //    deckelt bei der Losgröße, und liegt ein retourniertes Stück schon wieder im Los, ginge
      //    beim Zurückgeben eines verloren. Nur wegfallende Zeilen (und Altzeilen ohne Los auf einem
      //    Los-Artikel) geben hier ihren ganzen Bestand zurück.
      const keptLineIds = new Set(lineMatch.filter((x): x is string => !!x));
      const deltaLineIds = new Set(baseLines
        .filter(b => keptLineIds.has(b.id) && (b.lotId !== null || !b.productId || !hasLotHistory(b.productId)))
        .map(b => b.id));
      for (const line of invoiceStockLines(id)) {
        if (line.productId) productsToSync.add(line.productId);
        if (deltaLineIds.has(line.id)) continue;
        if (line.stockTaken !== null) giveBackStock(line.productId, line.lotId, line.stockTaken, now);
        else if (line.lotId) restoreLot(line.lotId, line.qty);
      }
      // BULK METAL V1 — erst wegfallende Bulk-Zeilen exakt zurück, DANN neue Bulk-Absichten zuteilen
      // (so lässt sich dieselbe Ware aus einem gerade erschöpften Lot neu erfassen).
      const bulkCtx = bulkCtxOfInvoice(id, now);
      restoreBulkInvoiceLines(id, bulkCtx, new Set([...bulkBase.keys()].filter(bid => !keptLineIds.has(bid))));
      {
        const newIntents = lines.filter(l => l.bulkIntent).map(l => l.bulkIntent!);
        if (newIntents.length > 0) {
          const built = buildBulkInvoiceLines(newIntents, bulkCtx.branchId);
          let k = 0;
          lines = lines.map(l => {
            if (!l.bulkIntent) return l;
            const { bulkIntent: _d, lineId: _l, ...rest } = l;
            void _d; void _l;
            return { ...rest, ...built[k++] };
          });
        }
      }
      // INVOICE-EDIT S2 — nur Zeilen löschen, die wirklich wegfallen; fortgesetzte Zeilen werden
      // unten aktualisiert und behalten ihre ID.
      // Sync (Scope A): trackChange('delete') braucht nur die id; innerhalb der offenen Tx → atomar.
      for (const b of baseLines) {
        if (keptLineIds.has(b.id)) continue;
        db.run(`DELETE FROM invoice_lines WHERE id = ?`, [b.id]);
        trackChange('invoice_lines', b.id, 'delete', {});
      }

      // 4. Neue Lines — Auto-FIFO Lot-Pick wie createDirectInvoice. WICHTIG: Line-ID
      //    EINMAL erzeugen (_id) und fuer DB-INSERT UND Repost-Objekt nutzen → COGS-
      //    source_line_id == invoice_lines.id (ein spaeterer Return findet den Cost).
      //    INVOICE-EDIT S2 — eine fortgesetzte Zeile behält ihre ID, ihr Los und ihren Einstand
      //    (sonst stimmte der Wareneinsatz einer Retoure nicht mehr mit der Rechnung überein).
      type ResolvedRewriteLine = typeof lines[number] & {
        _id: string; _resolvedLotId: string | null; _resolvedCost: number; _kept: boolean;
        /** Differenz-Modus: die Zeile hält ihren Bestand und bewegt nur qty − _oldTaken. */
        _delta: boolean; _oldTaken: number;
        /** P1c — Teilzeile: die gespeicherte Zeile, deren nicht retournierte Stücke sie trägt. */
        _splitOf?: string;
      };
      // MIXED-INVOICE P1c — Zeilenteilung bei Teilretoure: die Teilzeile übernimmt Los, Einstand und den Bestand der
      // nicht retournierten Stücke (kein Lagerweg); die gespeicherte Zeile behält davon genau die retournierte Menge.
      const splitTaken = new Map<string, { keep: number; rest: number }>();
      for (const l of lines) {
        if (!l.splitOf) continue;
        const b = baseById.get(l.splitOf)!;
        if (!deltaLineIds.has(b.id)) {
          throw new InvoiceActionRejected('INVOICE_EDIT_SPLIT_INVALID', 'This line cannot be split automatically — its stock is not recorded on the invoice.');
        }
        const taken = b.stockTaken ?? b.qty;
        const keep = Math.min(taken, b.returnedQty);
        splitTaken.set(b.id, { keep, rest: Math.max(0, taken - keep) });
      }
      const resolvedLines: ResolvedRewriteLine[] = lines.map((l, i) => {
        const kept = lineMatch[i] ? baseById.get(lineMatch[i] as string) : undefined;
        if (kept && deltaLineIds.has(kept.id)) {
          return { ...l, _id: kept.id, _resolvedLotId: kept.lotId, _resolvedCost: kept.purchasePrice, _kept: true,
            _delta: true, _oldTaken: splitTaken.get(kept.id)?.keep ?? kept.stockTaken ?? kept.qty };
        }
        if (l.splitOf) {
          const b = baseById.get(l.splitOf)!;
          return { ...l, productId: b.productId ?? l.productId, description: l.description || bezeichnung.get(b.id) || undefined,
            _id: uuid(), _resolvedLotId: b.lotId, _resolvedCost: b.purchasePrice, _kept: false,
            _delta: true, _oldTaken: splitTaken.get(b.id)?.rest ?? 0, _splitOf: b.id };
        }
        let lotId = kept ? null : (l.lotId || null);
        let cost = kept ? kept.purchasePrice : l.purchasePrice;
        if (!lotId && l.productId) {
          const r = db.exec(
            `SELECT id, unit_cost FROM stock_lots
              WHERE product_id = ? AND status != 'CANCELLED' AND qty_remaining > 0 AND unit = 'pcs'
              ORDER BY acquired_at ASC, id ASC LIMIT 1`,
            [l.productId]
          );
          const row = r[0]?.values?.[0];
          if (row) {
            lotId = row[0] as string;
            cost = Number(row[1]) || cost;
          }
        }
        return { ...l, _id: kept ? kept.id : uuid(), _resolvedLotId: lotId, _resolvedCost: cost, _kept: !!kept, _delta: false, _oldTaken: 0 };
      });
      // Was eine Zeile JETZT zusätzlich braucht: im Differenz-Modus nur das Mehr, sonst alles.
      const need = (l: ResolvedRewriteLine): number => {
        const q = Math.max(1, l.quantity || 1);
        return l._delta ? Math.max(0, q - l._oldTaken) : q;
      };
      const needing = resolvedLines.filter(l => need(l) > 0);

      // F1 — Lot-Verfuegbarkeit VOR den neuen Line-Inserts pruefen (aggregiert pro Lot).
      // Wirft innerhalb der offenen beginLedgerTransaction → voller Rollback (Reverse +
      // alte/neue Lines verworfen). Kein Revenue/COGS-Repost ohne passenden Stock-Abzug.
      // B5 — With-Agent-Guard: eine neu hinzugefuegte Edit-Line darf kein with_agent-Stueck
      // sein (der InvoiceDetail-Picker filtert stock_status nicht). Wirft in der Tx → Rollback.
      assertProductsSellable(resolvedLines.map(l => l.productId));
      // INVOICE-EDIT S2 — eine fortgesetzte Zeile bleibt auf ihrem Los: ihr Mehr muss DIESES Los
      // haben. Eigener, verständlicher Satz statt „nicht mehr auf Lager" (die Maske zeigt denselben).
      const needingPieces = needing.filter(l => !l.bulk);   // BULK METAL V1 — Bulk prüft consumeBulk
      assertKeptLinesStock(needingPieces.filter(l => l._delta).map(l => ({ productId: l.productId, lotId: l._resolvedLotId, extra: need(l) })));
      assertLotsConsumable(needingPieces.map(l => ({ lotId: l._resolvedLotId, qty: need(l) })));
      assertLotTrackedLinesResolved(resolvedLines.map(l => ({ productId: l.productId, lotId: l._resolvedLotId })));
      assertLotLessStockAvailable(needingPieces.map(l => ({ productId: l.productId, lotId: l._resolvedLotId, qty: need(l) })));
      for (const l of resolvedLines) if (l.bulk) assertBulkLineMatchesLot(l as never, bulkCtx.branchId);

      // INVOICE-EDIT S2 — die Beträge einer fortgesetzten Zeile rechnet das Haus aus dem Einstand,
      // den die Zeile wirklich hält (bei MARGIN hängt die Steuer daran), nicht aus dem, was Maske
      // oder PC2 mitschicken. Retournierte Zeile: pro Stück wie gespeichert; fachlich unveränderte
      // Zeile: gespeicherte Beträge bleiben.
      for (const l of resolvedLines) {
        if (l._splitOf) {
          // P1c — die Teilzeile rechnet das Haus aus ihrem Nettopreis und dem Einstand der Ursprungszeile (Marge!).
          const scheme = l.taxScheme as LineScheme;
          const rate = Number.isFinite(l.vatRate) ? Number(l.vatRate) : vatRateFor(scheme);
          const calc = calcInvoiceLine(l.unitPrice, Math.max(1, l.quantity || 1), l._resolvedCost, scheme, rate);
          l.vatRate = rate;
          l.vatAmount = calc.internalVatAmount || calc.vatAmount;
          l.lineTotal = calc.grossAmount;
          continue;
        }
        const b = l._kept ? baseById.get(l._id) : undefined;
        // VAT-CONSISTENCY (v0.8.99) — eine NEUE Zeile: Margen-VAT aus dem Einstand, den sie wirklich hält (wie beim Anlegen).
        if (!b) { marginVatFromHeldCost(l, l._resolvedCost); continue; }
        // BULK TAX SELECTION (v0.8.98) — eine fortgesetzte Bulk-Zeile hat ihre Beträge schon oben aus dem Kundenbetrag
        // (oder genau die gespeicherten). Ein Nachrechnen aus dem Netto würde das exakte Brutto wieder verschieben.
        // MIXED-INVOICE P4 — ebenso eine Kommissionszeile der Korrekturfolge (Beträge nach der Regel von „Record Sale").
        if (bulkBase.has(b.id) || l.houseAmounts) continue;
        const a = keptLineAmounts(b, l, l._resolvedCost);
        l.unitPrice = a.unitPrice;
        l.vatAmount = a.vatAmount;
        l.lineTotal = a.lineTotal;
      }

      let netAmount = 0, totalVat = 0, totalPurchase = 0, grossAmount = 0;
      const stmt = db.prepare(
        `INSERT INTO invoice_lines (id, invoice_id, product_id, description, quantity, unit_price, purchase_price_snapshot,
          vat_rate, tax_scheme, vat_amount, line_total, position, lot_id, stock_taken,
          bulk_weight_mg, bulk_cogs_fils, bulk_type, bulk_metal, bulk_fineness)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      resolvedLines.forEach((l, i) => {
        const qty = Math.max(1, l.quantity || 1);
        let taken: number;
        if (l._delta) {
          // INVOICE-EDIT S2 — nur die Differenz: mehr → nehmen (Los: verbrauchen), weniger → zurück.
          const d = qty - l._oldTaken;
          if (d > 0) {
            const t = takeStock({ productId: l.productId, lotId: l._resolvedLotId, qty: d }, now);
            if (l._resolvedLotId && t > 0) consumeLot(l._resolvedLotId, t);
            taken = l._oldTaken + t;
          } else {
            if (d < 0) giveBackStock(l.productId, l._resolvedLotId, -d, now);
            taken = l._oldTaken + d;
          }
        } else {
          taken = l.bulk ? 1 : takeStock({ productId: l.productId, lotId: l._resolvedLotId, qty }, now);
        }
        if (l._kept) {
          db.run(
            `UPDATE invoice_lines SET product_id = ?, description = ?, quantity = ?, unit_price = ?, purchase_price_snapshot = ?,
               vat_rate = ?, tax_scheme = ?, vat_amount = ?, line_total = ?, position = ?, lot_id = ?, stock_taken = ?,
               legacy_stock = NULL
             WHERE id = ?`,
            [l.productId, l.description || null, qty, l.unitPrice, l._resolvedCost, l.vatRate, l.taxScheme, l.vatAmount, l.lineTotal, i + 1, l._resolvedLotId, taken, l._id],
          );
          // BULK METAL V1 — Typ einer bestehenden Bulk-Zeile ist änderbar (wirkt auf „Sold as").
          const bt = keptBulkType.get(l._id);
          if (bt) db.run(`UPDATE invoice_lines SET bulk_type = ? WHERE id = ? AND bulk_weight_mg IS NOT NULL`, [bt, l._id]);
        } else {
          const b = l.bulk;
          stmt.run([l._id, id, l.productId, l.description || null, qty, l.unitPrice, l._resolvedCost, l.vatRate, l.taxScheme, l.vatAmount, l.lineTotal, i + 1, l._resolvedLotId, taken,
            b ? b.weightMg : null, b ? b.cogsFils : null, b ? b.bulkType : null, b ? b.metal : null, b ? b.fineness : null]);
        }
        netAmount += l.unitPrice * qty;
        totalVat += l.vatAmount;   // L-17: vatAmount ist pro Line (createDirect-Konvention), kein ×qty
        totalPurchase += l._resolvedCost * qty;
        // v0.7.1 — siehe createDirectInvoice: lineTotal direkt aufsummieren statt
        // net+vat zu rechnen (MARGIN hat lineTotal=net, vatAmount=internalVat).
        grossAmount += l.lineTotal;
      });
      stmt.free();

      // Sync (Scope A): jede neue Line mit ihrer kanonischen _id uebertragen
      // (Full-Row-Snapshot via SELECT *, inkl. lot_id/position/Preise/VAT). Die Lines
      // sind hier bereits eingefuegt; trackChange liest sie in derselben offenen Tx.
      // Repost-Ledger (postInvoiceIssued, COGS.source_line_id == _id) folgt danach →
      // auf B existieren die Lines vor den referenzierenden Ledger-Entries.
      resolvedLines.forEach(l => trackChange('invoice_lines', l._id, l._kept ? 'update' : 'insert', {}));

      // Neue Lots konsumieren.
      resolvedLines.forEach(l => {
        if (l.bulk) {
          consumeBulk({ lotId: l.bulk.lotId, weightMg: l.bulk.weightMg, bulkType: l.bulk.bulkType, expectedCogsFils: l.bulk.cogsFils,
            source: { module: 'INVOICE', id, lineId: l._id } }, bulkCtx);
        } else if (l._resolvedLotId && !l._delta) {
          const qty = Math.max(1, l.quantity || 1);
          consumeLot(l._resolvedLotId, qty);
        }
        if (l.productId) productsToSync.add(l.productId);
      });

      const margin = netAmount - totalPurchase;
      const schemes = new Set(lines.map(l => l.taxScheme));
      const taxScheme = schemes.size === 1 ? [...schemes][0] : 'mixed';

      // 5. invoices-Totale aktualisieren — VOR dem Repost.
      db.run(
        `UPDATE invoices SET net_amount = ?, vat_amount = ?, gross_amount = ?,
          purchase_price_snapshot = ?, sale_price_snapshot = ?, margin_snapshot = ?,
          tax_scheme_snapshot = ?, updated_at = ? WHERE id = ?`,
        [netAmount, totalVat, grossAmount, totalPurchase, netAmount, margin, taxScheme, now, id]
      );

      // 6. (Regel 1) Repost INVOICE — frische AR/REVENUE/VAT/COGS/INVENTORY. fresh.lines
      //    tragen die ECHTEN invoice_lines-IDs (_id). Kein safePost: ein Repost-Fehler
      //    MUSS den Gesamt-Rollback ausloesen. Nur posten, wenn die Rechnung ledger-
      //    relevant ist (war im Ledger oder ist nicht-DRAFT) — eine reine DRAFT bleibt
      //    ungebucht. P1b — ohne Buchungswirkung (Notiz, Mitarbeiter, Bezeichnung) wird nichts neu gebucht.
      if (!ohneBuchung && (hadInvoiceLedger || inv0.status !== 'DRAFT')) {
        const fresh: Invoice = {
          id, invoiceNumber: inv0.invoiceNumber, customerId: effCustomerId,
          status: inv0.status, currency: inv0.currency || 'BHD',
          netAmount, vatRateSnapshot: lines[0]?.vatRate ?? 10, vatAmount: totalVat,
          grossAmount, taxSchemeSnapshot: taxScheme as InvoiceTaxScheme,
          purchasePriceSnapshot: totalPurchase, salePriceSnapshot: netAmount, marginSnapshot: margin,
          paidAmount: inv0.paidAmount, issuedAt: issuedAt ?? inv0.issuedAt, notes: notes ?? inv0.notes,
          lines: resolvedLines.map((l, i) => ({
            id: l._id, invoiceId: id, productId: l.productId,
            quantity: Math.max(1, l.quantity || 1),
            unitPrice: l.unitPrice, purchasePriceSnapshot: l._resolvedCost,
            vatRate: l.vatRate, taxScheme: l.taxScheme as TaxScheme,
            vatAmount: l.vatAmount, lineTotal: l.lineTotal, position: i + 1,
          })),
          createdAt: inv0.createdAt, createdBy: inv0.createdBy,
        };
        // P1b (E11/W1) — die Neubuchung auf das (neue) Rechnungsdatum, auch beim Kundenwechsel (Owner-Entscheidung
        // W1 Option A: die Forderung stand von Anfang an beim richtigen Kunden). Vorher: Kundenwechsel und
        // zugemachtes Quartal buchten heute. Jetzt ist ein zugemachtes Quartal (oder ein Tag vor der Eröffnung)
        // oben schon abgewiesen.
        postInvoiceIssued(fresh);
      }

      // 7. Optionale Delta-Zahlung — innerhalb der Transaktion. recordPayment macht
      //    Payment-Insert + Ledger (DR CASH/CR AR, ambient) + ggf. Card-Fee + Nummer-
      //    Finalisierung. Slice 3b: suppressOverpayCredit=true — die Delta-Zahlung darf
      //    KEINEN eigenen 3a-Ueberzahlungs-Split (gegen den noch alten Store-Brutto)
      //    erzeugen; editInvoice erfasst den Gesamt-Ueberschuss zentral in Step 8b
      //    (sonst doppelte Gutschrift + AR-Imbalance). → volles CR AR, kein Split.
      if (deltaAmount > 0 && deltaPayment) {
        get().recordPayment(id, deltaAmount, deltaPayment.method, undefined, undefined,
          deltaPayment.method === 'card' ? deltaPayment.cardBrand : undefined, undefined, true);
      }

      // 8. Status / paid / tip SSOT-konform aus SUM(payments) (== paid_amount-Invariante).
      //    Korrigiert FINAL→PARTIAL bei Erhoehung; bestaetigt FINAL nach Delta-Zahlung.
      const paidRow = query(`SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE invoice_id = ?`, [id])[0];
      const newPaid = Number(paidRow?.paid || 0);
      // Slice 3b — der Ueberschuss (newPaid > newGross) wird unten als Store-Guthaben gebucht,
      // NICHT mehr als tip. tip_amount = 0 (Scope A: tip retired), sonst Doppel-Count.
      // INVOICE-EDIT S2 — eine wirksame Gutschrift hat die Forderung schon gemindert
      // (receivable_cancel). Sie zählt zur Begleichung: sonst fiele eine per Retoure erledigte
      // Rechnung auf PARTIAL zurück, und eine Preissenkung ergäbe keine Gutschrift, obwohl die
      // Forderung im Hauptbuch negativ würde. Ohne Gutschrift ist cnCancel 0 — alles wie bisher.
      const cnCancel = creditNoteReceivableCancel(id);
      const settled = newPaid + cnCancel;
      const overpay = Math.max(0, settled - grossAmount);
      const tip = 0;
      const newStatus: InvoiceStatus = newPaid >= grossAmount - 0.005 ? 'FINAL'
        : (cnCancel > 0.005 && settled >= grossAmount - 0.005) ? 'RETURNED'
        : newPaid > 0.005 ? 'PARTIAL'
        : (inv0.status === 'DRAFT' ? 'DRAFT' : 'PARTIAL');
      finalStatus = newStatus;
      db.run(
        `UPDATE invoices SET paid_amount = ?, tip_amount = ?, status = ?, updated_at = ? WHERE id = ?`,
        [newPaid, tip, newStatus, now, id]
      );
      if (newStatus !== inv0.status) trackStatusChange('invoices', id, inv0.status, newStatus);
      // INVOICE-NUMBER-FREEZE — deckt der Edit die Rechnung (wieder) voll, bekommt sie ihre Endnummer,
      // falls sie noch keine hat; eine schon vergebene bleibt. Innerhalb der Tx → Rollback nimmt sie mit.
      if (newStatus === 'FINAL') ensureFinalInvoiceNumber(id, now);
      // INVOICE-EDIT S4 — Kundenwechsel an einer bezahlten Rechnung: „letzter Kauf" zieht mit um.
      if (customerPlan) {
        for (const cid of moveLastPurchase(customerPlan, id, inv0.status === 'FINAL', newStatus === 'FINAL', now)) {
          trackChange('customers', cid, 'update', {});
        }
      }
      // Sync (Scope A): GENAU EIN Full-Row-Snapshot der invoices-Zeile, NACHDEM
      // Header, Totale, Status, paid_amount und tip_amount final sind. trackChange
      // (nicht trackUpdate) → kein Audit-Doppel; invoice_edits + Audit-History bleiben
      // unveraendert. Innerhalb der Tx → atomar mit Lines + Ledger; Rollback verwirft.
      trackChange('invoices', id, 'update', {});

      // 9. Verkaufsstatus nachziehen (nach finalem Status): erst sync, dann aus dem Bestand ableiten.
      //    RETURN-CANCEL-STATUS — zurückgegebener Bestand macht den Artikel wieder verkaufbar (auch ein
      //    'sold' der bezahlten Rechnung); ein neu aufgebrauchter wird an einer FINAL-Rechnung 'sold',
      //    sonst 'reserved'.
      for (const pid of productsToSync) syncProductQuantity(pid);
      const isStillUnpaid = newStatus !== 'FINAL' && newStatus !== 'RETURNED';
      for (const pid of productsToSync) reconcileSaleStatus(pid, !isStillUnpaid);

      // 10. Audit (Punkt 3): invoice_edits-Revision mit vollem Vorher/Nachher-Snapshot
      //     + audit_log-Eintrag (im History-Drawer sichtbar).
      const newSnapshot = JSON.stringify({
        customerId: effCustomerId, status: newStatus,
        netAmount, vatAmount: totalVat, grossAmount, paidAmount: newPaid, taxScheme,
        overpaymentCredit: overpay > 0.005 ? overpay : 0,
        ...(customerPlan && moved ? { customerChange: {
          from: customerPlan.from, to: customerPlan.to, paymentsMoved: moved.payments, creditNotesMoved: moved.creditNotes,
          returns: customerPlan.returnIds, credits: customerPlan.creditIds, offers: customerPlan.offerIds,
          // Zahler und Empfänger, wie sie vor der Korrektur gebucht waren.
          recorded: moved.recorded,
        } } : {}),
        issuedAt: issuedAt ?? inv0.issuedAt, notes: notes ?? inv0.notes ?? null,
        lines: resolvedLines.map(l => ({
          id: l._id, productId: l.productId, qty: Math.max(1, l.quantity || 1), unitPrice: l.unitPrice,
          vat: l.vatAmount, lineTotal: l.lineTotal, taxScheme: l.taxScheme,
        })),
      });
      let branchId: string; try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }
      let userId: string; try { userId = currentUserId(); } catch { userId = 'user-owner'; }

      // 10a. Slice 3b — Ueberzahlung→Store-Guthaben. Nach reverse+repost liegt die Invoice
      //      auf newGross; SUM(payments) (=newPaid) kann darueber liegen (Reduktion unter
      //      Bezahltes ODER Delta-Ueberzahlung). Der Ueberschuss wird als CUSTOMER_CREDIT
      //      umgebucht: reine Reklassifikation DR AR / CR CUSTOMER_CREDIT (kein Cash),
      //      sourceModule='INVOICE' → reverseSource('INVOICE') am naechsten Edit/Cancel/Delete
      //      dreht das Bein automatisch mit. Domain-Row source_type='invoice_edit', source_id=id
      //      (das alte wurde oben per clawbackGrantedCredit entfernt → Re-Edit-idempotent).
      //      Innerhalb der offenen Tx → atomar; ein postEntries-Fehler loest den Rollback aus.
      //      Sofort via applyCreditToInvoice (Slice 2) einloesbar.
      // B2 — nur das DELTA ueber ein bereits bestehendes 'overpayment'-Guthaben nachbuchen.
      // Das beim Ueberzahlen erzeugte Guthaben (recordPayment-Split, source_type='overpayment',
      // PAYMENT-gebucht) wird von reverseSource('INVOICE') NICHT angefasst und bleibt bestehen.
      // Wuerde Step 8b den vollen `overpay` buchen, entstuende doppeltes Guthaben + Phantom-AR
      // (B0-Fund). planEditOverpayment liefert das reine Delta; used-Guthaben ist oben fail-fast
      // geblockt, die Schrumpf-Kollision (Delta<0) blockt hier (Rollback-sicher in der offenen Tx).
      const existingOverpay = (query(
        `SELECT cc.id, cc.amount, cc.used_amount FROM customer_credits cc
           JOIN payments p ON p.id = cc.source_id
          WHERE cc.source_type = 'overpayment' AND p.invoice_id = ?`, [id]
      ) as { id: string; amount: number; used_amount: number }[]).map(r => ({
        id: r.id, amount: Number(r.amount) || 0, usedAmount: Number(r.used_amount) || 0,
      }));
      // P1b — ohne Buchungswirkung bleibt ein Guthaben aus einem früheren Edit samt seiner Buchung stehen (oben nicht
      // zurückgeholt); es wird hier auch nicht neu gebucht — sonst stünde es doppelt.
      const overpayPlan: ReturnType<typeof planEditOverpayment> = ohneBuchung
        ? { blocked: false, additionalCredit: 0 }
        : planEditOverpayment({ newPaid: settled, newGross: grossAmount, existingOverpaymentCredits: existingOverpay });
      if (overpayPlan.blocked) {
        throw new Error(overpayPlan.reason === 'OVERPAYMENT_CREDIT_WOULD_SHRINK'
          ? 'Cannot edit: this would shrink an existing overpayment store credit below its amount. Refund or apply that credit first, then edit.'
          : 'Cannot edit: the overpayment store credit from a payment has already been used. Reverse that credit usage first.');
      }
      let overpayMode: OverpayChoice | null = null;
      // CUSTOMER ACCOUNT B1 — eine Korrektur unter den beglichenen Betrag machte aus einer Verrechnung (kein Geld) ein
      // Guthaben oder eine Auszahlung. Erst die Verrechnung aufheben (das Darlehen öffnet wieder), dann ändern.
      if (overpayPlan.additionalCredit > 0.005 && invoiceHasActiveOffsets(id)) {
        throw new InvoiceActionRejected(INVOICE_HAS_OFFSET,
          'This invoice is settled by an offset (loan, store credit or purchase) — lowering it below the settled amount would pay that out. Remove the offset first, then edit.');
      }
      if (overpayPlan.additionalCredit > 0.005) {
        // MIXED-INVOICE P1c — Pflichtwahl: Kundenguthaben oder Rückzahlung. Beide sind DIESELBE Zeile und DIESELBE
        // Buchung (DR AR / CR CUSTOMER_CREDIT, kein Geld); nur die Art unterscheidet: 'OPEN' ist einlösbar, 'REFUND_DUE'
        // nicht — sie wird ausgezahlt. Für denselben Betrag entsteht so nie beides. Ergibt ein erneuter Edit denselben
        // Betrag, bleibt die frühere Wahl; sonst muss der Mensch wählen (Primary, PC2 und direkter Aufruf gleich).
        const prevMode: OverpayChoice | undefined = prevEditCredit
          && Math.abs(Number(prevEditCredit.amount) - overpayPlan.additionalCredit) < 0.0005
          ? (isRefundClaimStatus(prevEditCredit.status) ? 'refund' : 'credit') : undefined;
        overpayMode = input.overpayChoice ?? prevMode ?? null;
        if (!overpayMode) {
          throw new InvoiceActionRejected(OVERPAY_CHOICE_REQUIRED,
            `This change leaves ${overpayPlan.additionalCredit.toFixed(3)} BHD overpaid. Choose what happens with it: keep it as `
            + 'customer credit, or refund it to the customer. Nothing was changed.');
        }
        if (input.refundNow && overpayMode !== 'refund') {
          throw new InvoiceActionRejected(OVERPAY_CHOICE_REQUIRED, 'A payout is only possible when the overpayment is refunded. Nothing was changed.');
        }
        // P1b (E11) — rückwirkend steht die Umgliederung an dem Tag, an dem die Überzahlung entstand: dem
        // spätesten von Rechnungsdatum, Zahlungen und Gutschriften dieser Rechnung (vorher heute — dann zeigte
        // jeder Stichtag dazwischen eine negative Forderung statt Guthaben). Auch dieser Tag muss offen sein.
        const overpayAt = [String(neuesDatum),
          ...query('SELECT received_at AS d FROM payments WHERE invoice_id = ?', [id]).map((r) => String(r.d ?? '')),
          ...query("SELECT issued_at AS d FROM credit_notes WHERE invoice_id = ? AND status != 'CANCELLED'", [id]).map((r) => String(r.d ?? '')),
        ].filter(Boolean).reduce((a, b) => (new Date(b).getTime() > new Date(a).getTime() ? b : a));
        assertCorrectionDates(editBranch, [{ iso: overpayAt, what: overpayMode === 'refund' ? 'the refund owed from this overpayment' : 'the store credit from this overpayment' }]);
        postInvoiceOverpaymentCredit(id, effCustomerId, overpayPlan.additionalCredit, overpayAt);
        const overCreditId = uuid();
        db.run(
          `INSERT INTO customer_credits (id, branch_id, customer_id, source_type, source_id, amount, used_amount, status, note, created_at, created_by)
           VALUES (?, ?, ?, 'invoice_edit', ?, ?, 0, ?, ?, ?, ?)`,
          [overCreditId, branchId, effCustomerId, id, overpayPlan.additionalCredit, overpayMode === 'refund' ? REFUND_DUE : 'OPEN',
            `${overpayMode === 'refund' ? 'Rueckzahlung' : 'Ueberzahlung'} ${inv0.invoiceNumber}`, now, userId]
        );
        trackInsert('customer_credits', overCreditId, { customerId: effCustomerId, amount: overpayPlan.additionalCredit, sourceInvoiceId: id });
        // P1c — „Paid out now": erst HIER fließt Geld, mit Weg und Tag, auf demselben Beleg wie eine spätere Auszahlung.
        if (overpayMode === 'refund' && input.refundNow) {
          payOutRefundClaim({ creditId: overCreditId, amount: overpayPlan.additionalCredit, method: input.refundNow.method,
            paidDate: input.refundNow.paidDate }, { branchId: editBranch, userId, now });
        }
      } else if (input.refundNow) {
        throw new InvoiceActionRejected(REFUND_NOTHING_OWED, 'This change leaves nothing overpaid — there is nothing to refund. Nothing was changed.');
      }

      const revRow = query(`SELECT COALESCE(MAX(revision), 0) AS r FROM invoice_edits WHERE invoice_id = ?`, [id])[0];
      const revision = Number(revRow?.r || 0) + 1;
      const editId = uuid();
      db.run(
        `INSERT INTO invoice_edits (id, branch_id, invoice_id, revision, reason, old_snapshot, new_snapshot, edited_by, edited_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [editId, branchId, id, revision, reasonTrim, oldSnapshot,
          // P1c — die Wahl bei einer Überzahlung steht im Protokoll (Art, Betrag, ob sofort ausgezahlt).
          overpayMode ? JSON.stringify({ ...JSON.parse(newSnapshot), overpayment: {
            amount: overpayPlan.additionalCredit, mode: overpayMode,
            ...(input.refundNow ? { paidOutNow: { method: input.refundNow.method, paidDate: input.refundNow.paidDate ?? null } } : {}),
          } }) : newSnapshot,
          userId, now]
      );
      trackInsert('invoice_edits', editId, { invoiceId: id, revision });
      logAudit({
        module: 'Sales', entityType: 'invoices', entityId: id, action: 'UPDATE',
        field: `line edit (rev ${revision})`,
        oldValue: `${inv0.grossAmount.toFixed(3)} BHD · ${inv0.status} · ${reasonTrim}`,
        newValue: `${grossAmount.toFixed(3)} BHD · ${newStatus}`
          + (overpayMode ? ` · overpaid ${overpayPlan.additionalCredit.toFixed(3)} → ${overpayMode === 'refund'
            ? (input.refundNow ? 'refunded now' : 'refund owed') : 'customer credit'}` : ''),
      });
      if (customerPlan && moved) {
        logAudit({
          module: 'Sales', entityType: 'invoices', entityId: id, action: 'UPDATE',
          field: `customer (rev ${revision})`,
          oldValue: customerDisplayName(customerPlan.from),
          newValue: `${customerDisplayName(customerPlan.to)} · ${moved.payments.length} payment(s), `
            + `${customerPlan.creditNoteIds.length} credit note(s), ${customerPlan.returnIds.length} return(s), `
            + `${customerPlan.creditIds.length} credit(s) moved`,
        });
      }

      // VAT-PERIOD-LOCK — ändert der Edit, was ein eingereichtes (oder bezahltes) Quartal zeigt
      // (Kunde, Beträge, Datum, Zahlungen, Monat), wirft das hier → voller Rollback.
      assertVatUnchanged(String(query('SELECT branch_id FROM invoices WHERE id = ?', [id])[0]?.branch_id ?? ''),
        vatBefore, vatFingerprint(id));

      commitLedgerTransaction();
    } catch (e) {
      // Punkt 2 / Regel 5: vollstaendiger Rollback. Stores danach auf den
      // zurueckgerollten DB-Stand zurueckziehen (innere Funktionen wie recordPayment
      // koennten Store-State vorzeitig aktualisiert haben).
      // P1a — geschachtelt macht der Rollback die äußere Transaktion rollback-only; zurückgerollt ist erst,
      // wenn die äußere Klammer schließt — die lädt danach selbst neu (hier stünde noch der offene Stand).
      rollbackLedgerTransaction();
      if (!ambient) {
        get().loadInvoices();
        try { useProductStore.getState().loadProducts(); } catch { /* noop */ }
      }
      throw e;
    }

    // INVOICE-EDIT S4 — nach dem Commit, wie beim Zahlen: nur beim echten Übergang auf FINAL und nur,
    // wenn die Delta-Zahlung ihn nicht schon gemeldet (oder für das äußere Commit vorgemerkt) hat.
    if (inv0.status !== 'FINAL' && finalStatus === 'FINAL' && paidEventCount(id) === paidEventsBefore
      && !isPendingAtOuterCommit(paidKey(id))) {
      emitInvoicePaid(id);
    }

    // Erfolg: Store-State NACH COMMIT synchronisieren (Invoice + Produkte/Reservierung).
    get().loadInvoices();
    try { useProductStore.getState().loadProducts(); } catch { /* noop */ }
  },

  recordPayment: (invoiceId, amount, method, notes, specialMarkOnFinal, cardBrand, paymentIdOverride, suppressOverpayCredit, opts) => {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Payment amount must be a positive number.');
    }
    // B2/B3 SICHERHEITSABSCHLUSS — eine neue Zahlung nur mit einem bekannten Weg (sonst fiele sie in der Buchung still auf BANK).
    assertKnownInvoicePaymentMethod(method);
    const db = getDatabase();
    // WICHTIG: dasselbe `now` wird fuer den payments-Insert UND die Auto-CardFees-
    // Expense verwendet. bankingStore matcht die Fee ueber created_at = payment.created_at
    // um die Bank-Zeile netto zu zeigen — dieser geteilte Timestamp ist load-bearing.
    // v0.8.87 — `now` ist der technische Zeitpunkt (Audit, Verknüpfung); `receivedAt` der Tag, an dem
    // das Geld kam (Zahlungsliste, Banking, Buchung, VAT-Periode, Datum der Kartengebühr). Ohne Angabe
    // sind beide derselbe Augenblick — wie bisher.
    const now = opts?.createdAt || new Date().toISOString();
    const receivedAt = opts?.receivedAt || now;
    // Slice 2 — atomare Caller (applyCreditToInvoice) geben die paymentId vor, damit sie
    // VOR dem Aufruf die credit_applications-Link-Rows darauf keyen koennen.
    const paymentId = paymentIdOverride || uuid();
    let branchId: string, userId: string;
    try { branchId = currentBranchId(); userId = currentUserId(); }
    catch { branchId = 'branch-main'; userId = 'user-owner'; }
    // v0.8.87 — Debit ohne gespeicherten Satz: Nein VOR jedem Schreiben (keine Zahlung ohne ihre Gebühr).
    if (method === 'card') assertCardFeeConfigured(branchId, normalizeCardBrand(cardBrand));

    // Slice 3 — Ueberzahlungs-Split: openRemainder = offener Invoice-Rest VOR dieser Zahlung;
    // der Teil darueber wird Store-Guthaben (CR CUSTOMER_CREDIT + customer_credits-Row) statt
    // negativem AR / tip. overpayExcess via SSOT-Helper, damit die Domain-Row exakt dem
    // Ledger-Bein entspricht (Rounding). method='credit' (Guthaben-Einloesung) splittet nie.
    const inv0 = freshInvoice(invoiceId);
    // v0.8.88 — ein GEWÄHLTER (nachträglicher) Zahlungstag darf nicht in einem zugemachten Quartal liegen, auch nicht
    // für eine Teilzahlung. Eine Zahlung „jetzt" (ohne eigenen Tag) folgt weiter nur der Regel darunter.
    if (opts?.receivedAt && receivedAt !== now) {
      assertPaymentDateNotInClosedVatQuarter(String(query('SELECT branch_id FROM invoices WHERE id = ?', [invoiceId])[0]?.branch_id ?? ''), receivedAt);
    }
    // VAT-PERIOD-LOCK — VOR jedem Schreiben: eine weitere Zahlung auf eine gemeldete FINAL-Rechnung
    // verschöbe ihren Exportmonat (Tag der Vollzahlung) und die Zahlungsnotiz; eine Zahlung, die eine
    // Rechnung HEUTE voll bezahlt, fügte sie einem heute schon zugemachten Quartal hinzu.
    if (inv0) {
      if (inv0.status === 'FINAL') assertInvoiceNotInClosedVatQuarter(invoiceId);
      else if (inv0.paidAmount + amount >= inv0.grossAmount - 0.005) {
        // Der Exportmonat einer Rechnung ist der Tag ihrer Vollzahlung (received_at) — also gegen DIESEN Tag prüfen.
        const filiale = String(query('SELECT branch_id FROM invoices WHERE id = ?', [invoiceId])[0]?.branch_id ?? '');
        assertNotFinalizingIntoClosedVatQuarter(filiale, receivedAt);
        // FINAL-INVOICE-DATE — und gegen das Datum, das die Endrechnung damit trüge: das schon festgehaltene
        // (eine zurückgefallene Endrechnung behält ihren ersten Tag) bzw. die späteste Zahlung samt dieser.
        assertNotFinalizingIntoClosedVatQuarter(filiale, finalIssuedAtIfFinalNow(invoiceId, receivedAt));
      }
    }
    // Slice 3b — suppressOverpayCredit (editInvoice-Delta): kein 3a-Split, voller Betrag auf
    // AR; der Gesamt-Ueberschuss wird in editInvoice Step 8b zentral umgebucht. openRemainder
    // = undefined → computePaymentSplit liefert arCredit=Betrag/creditCredit=0, und
    // postInvoicePayment postet ein reines 2-Bein (DR Cash / CR AR), keine Gutschrift-Row.
    const openRemainder = suppressOverpayCredit
      ? undefined
      : (inv0 ? Math.max(0, inv0.grossAmount - inv0.paidAmount) : amount);
    const overpayExcess = suppressOverpayCredit
      ? 0
      : computePaymentSplit(amount, openRemainder, method as PaymentMethod).creditCredit;
    // Atomaritaet: erzeugt die Ueberzahlung ein Guthaben, MUESSEN payment + customer_credits +
    // Ledger-Beine zusammen committen/rollen (sonst Guthaben-Row ohne Gegenbuchung — der
    // safePost-Standalone-Pfad wuerde das sonst still durchwinken). Laeuft schon eine aeussere
    // Tx (applyCreditToInvoice / editInvoice), reicht die — kein zweites BEGIN.
    const ownTx = overpayExcess > 0.005 && !inLedgerTransaction();
    if (ownTx) beginLedgerTransaction();
    try {

    // v0.7.26 — Karten-Brand nur bei 'card' merken; steuert die Gebuehren-Rate.
    const cardBrandValue: CardBrand | null = method === 'card' ? normalizeCardBrand(cardBrand) : null;
    db.run(
      `INSERT INTO payments (id, branch_id, invoice_id, amount, method, card_brand, reference, received_at, notes, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      [paymentId, branchId, invoiceId, amount, method, cardBrandValue, receivedAt, notes || null, now, userId]
    );

    // Plan §Sales §12: bei Vollzahlung Auto-Konvertierung Partial → Final.
    // Plan §Sales §3: Nur Final Invoice zählt in Umsatz/Gewinn/Steuer.
    // v0.3.2 — finalInvoiceLabel haelt die Display-Nummer NACH einer evtl.
    // Finalisierung fest, damit die danach erzeugte Card-Fee-Expense dieselbe
    // Nummer traegt wie die Bank-Zeile (No: 000009 statt veraltetem PINV-…).
    let finalInvoiceLabel = '';
    const inv = freshInvoice(invoiceId);
    if (inv) {
      const newPaid = inv.paidAmount + amount;
      // Slice 3 — der Ueberschuss (overpayExcess) wird unten als customer_credits gebucht,
      // NICHT mehr als tip. tip_amount wird daher 0 geschrieben (Scope A: tip retired).
      const tip = 0;
      // Float-Tolerance: BHD hat 3 Dezimalen → unter 0.005 BHD = ein Halb-Fil = effektiv null.
      const wasFullyPaid = newPaid >= inv.grossAmount - 0.005;
      const prevStatus = inv.status;
      const newStatus: InvoiceStatus = wasFullyPaid ? 'FINAL' : 'PARTIAL';

      db.run(`UPDATE invoices SET paid_amount = ?, tip_amount = ?, status = ?, updated_at = ? WHERE id = ?`,
        [newPaid, tip, newStatus, now, invoiceId]);
      if (prevStatus !== newStatus) trackStatusChange('invoices', invoiceId, prevStatus, newStatus);

      // INVOICE-NUMBER-FREEZE — voll bezahlt: Endnummer sicherstellen, HÖCHSTENS einmal im Leben
      // der Rechnung (Kreise PINV → INV/SINV, RPINV → RINV/SRINV; Sonder-Wahl nur beim ersten Mal).
      // Früher hing das am Status: eine zurückgefallene und erneut bezahlte Rechnung zog eine
      // zweite Nummer. Die Vergabe protokolliert sich selbst (Feld invoice_number).
      const fin = wasFullyPaid ? ensureFinalInvoiceNumber(invoiceId, now, specialMarkOnFinal) : null;
      // v0.3.2 — Display-Nummer fuer die danach erzeugte Card-Fee-Beschreibung
      // festhalten (nutzt die finale Nummer + Status, nicht den Pre-Payment-Stand).
      finalInvoiceLabel = formatInvoiceDisplay({
        invoiceNumber: fin ? fin.invoiceNumber : inv.invoiceNumber,
        status: newStatus,
        specialMark: fin ? fin.specialMark : !!inv.specialMark,
        numberFinalizedAt: fin ? now : inv.numberFinalizedAt,
      });
      // LAN-Sync (Gruppe 3): recordPayment war nur bei Voll-Zahlung gesynct → Teilzahlung / gleicher
      // Status liess paid_amount/status/invoice_number auf B stale. EIN autoritativer Invoice-Full-Row-
      // Snapshot nach dem finalen UPDATE (paid_amount/tip/status/invoice_number/special_mark).
      trackChange('invoices', invoiceId, 'update', {});

      if (wasFullyPaid) {
        // L-03: invoice.paid NUR beim echten Uebergang -> FINAL emittieren. Sonst
        // feuert es bei jeder Zusatz-/Tip-Zahlung auf einen bereits FINALen Beleg
        // erneut, und der einzige Consumer (customer-KPI-Handler) zaehlt Revenue/
        // Profit/PurchaseCount doppelt (Produkt-/Task-Logik dort ist schon idempotent).
        if (prevStatus !== 'FINAL') {
          emitInvoicePaid(invoiceId, { amount: newPaid, tip });
        }
        eventBus.emit('payment.received', 'payment', paymentId, { invoiceId, amount });
      }
    }

    // Plan §Sales §11 + §Expenses §8: Card-Fee wird automatisch als Expense gebucht.
    // v0.3.2 — NACH der Finalisierung, damit expenseDescription die finale
    // Invoice-Nummer traegt (finalInvoiceLabel). created_at bleibt `now` und
    // matcht damit weiterhin den payments-Insert (bankingStore Card-Fee-Netting).
    if (method === 'card' && amount > 0) {
      // v0.7.26 — Auto-CardFees ueber den SSOT-Helper (brand-genaue Rate 2,2%/2,5%).
      // created_at = `now` matcht den payments-Insert → bankingStore nettet die
      // Bank-Zeile korrekt. Label nutzt die finale Invoice-Nummer (No: 000009/PINV-…).
      bookCardFee({
        branchId, userId, amount, brand: cardBrandValue ?? 'normal',
        relatedModule: 'invoice', relatedEntityId: invoiceId,
        label: finalInvoiceLabel || invoiceId.slice(0, 8), createdAt: now,
        ...(receivedAt !== now ? { occurredAt: receivedAt } : {}),
      });
    }

    // Slice 3 — Ueberschuss als redeembares Store-Guthaben (source_type='overpayment',
    // source_id=paymentId → deletePayment/deleteInvoice/cancel raeumen es per paymentId ab).
    // Der CR-CUSTOMER_CREDIT-Ledger-Gegenpart entsteht im postInvoicePayment-Split unten.
    if (overpayExcess > 0.005 && inv0) {
      const overCreditId = uuid();
      db.run(
        `INSERT INTO customer_credits (id, branch_id, customer_id, source_type, source_id, amount, used_amount, status, note, created_at, created_by)
         VALUES (?, ?, ?, 'overpayment', ?, ?, 0, 'OPEN', ?, ?, ?)`,
        [overCreditId, branchId, inv0.customerId, paymentId, overpayExcess, `Ueberzahlung ${inv0.invoiceNumber}`, now, userId]
      );
      trackInsert('customer_credits', overCreditId, { customerId: inv0.customerId, amount: overpayExcess, sourcePaymentId: paymentId });
    }

    saveDatabase();
    trackInsert('payments', paymentId, { invoiceId, amount, method });
    trackPayment('invoices', invoiceId, amount, method);

    // ZIEL.md §3a — Ledger-Posting für Customer-Zahlung.
    const invForLedger = freshInvoice(invoiceId);
    if (invForLedger) {
      const doPost = () => {
        if (hasLedgerEntries('PAYMENT', paymentId)) return;
        postInvoicePayment(
          {
            id: paymentId,
            invoiceId,
            amount,
            method: method as PaymentMethod,
            receivedAt,
            notes,
            createdAt: now,
          },
          invForLedger.customerId,
          openRemainder,
          opts?.apSupplierId ? { apSupplierId: opts.apSupplierId } : opts?.partnerId ? { partnerId: opts.partnerId } : {},
        );
      };
      // Slice 2 — innerhalb einer Ambient-Ledger-Tx (editInvoice / applyCreditToInvoice)
      // MUSS ein Post-Fehler propagieren, damit der aeussere try/catch zurueckrollt (echte
      // Atomaritaet — sonst committet die Tx trotz fehlender DR/CR-Beine). Standalone bleibt
      // safePost tolerant: ein Ledger-Bug soll den Verkaufsfluss nicht blockieren. Slice 3:
      // bei Ueberzahlung haben wir oben ownTx geoeffnet → inLedgerTransaction() ist true →
      // doPost() wirft → der untenstehende catch rollt payment+credit+Beine atomar zurueck.
      if (inLedgerTransaction()) doPost();
      else safePost(`postInvoicePayment(${paymentId})`, doPost);
    }

    if (ownTx) commitLedgerTransaction();
    } catch (e) {
      // Slice 3 — nur der ownTx-Ueberzahlungspfad rollt hier zurueck; sonst reicht der Fehler
      // unveraendert durch (Nicht-Ueberzahlung lief wie bisher ohne eigene Tx).
      if (ownTx) { rollbackLedgerTransaction(); get().loadInvoices(); }
      throw e;
    }

    get().loadInvoices();
    return paymentId;
  },

  // Credit-Modell Slice 3 — Einlösung von Store-Guthaben gegen eine Invoice.
  // Spiegel zum Supplier-'credit'-Muster, aber mit echtem used_amount-Tracking
  // (das die Slice-2-deleteReturn-Teardown-Logik korrekt hält). Ablauf:
  //   1. Cap = min(amount, Invoice-Rest (gross−paid), verfügbares Guthaben).
  //   2. FIFO OPEN-customer_credits konsumieren (used_amount↑, status→USED bei Voll-Verbrauch).
  //   3. recordPayment(method='credit') bucht via cashAccountFor('credit')→CUSTOMER_CREDIT
  //      automatisch DR CUSTOMER_CREDIT / CR AR — kein Geldfluss, reiner Liability/AR-Abbau.
  // Domain (used_amount) und Ledger (CUSTOMER_CREDIT-Saldo) bleiben dadurch spiegelgleich.
  applyCreditToInvoice: (invoiceId, amount, note, opts) => {
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    const db = getDatabase();
    const inv = get().getInvoice(invoiceId);
    if (!inv) return 0;
    if (inv.status === 'CANCELLED') return 0;
    const customerId = inv.customerId;
    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }
    const now = new Date().toISOString();

    // Cap auf den noch offenen Invoice-Rest — verhindert Tip/Über-Zahlung mit Guthaben.
    const remainingOnInvoice = Math.max(0, inv.grossAmount - inv.paidAmount);
    const toApply = Math.min(amount, remainingOnInvoice);
    if (toApply <= 0.005) return 0;

    // FIFO über OPEN-Credits (älteste zuerst) — erst NUR planen (read-only), welche Rows
    // in welcher Höhe konsumiert werden; geschrieben wird ausschliesslich in der Tx unten.
    const offen = query(
      `SELECT id, amount, used_amount FROM customer_credits
        WHERE branch_id = ? AND customer_id = ? AND status = 'OPEN'
        ORDER BY created_at ASC`,
      [branchId, customerId]
    );
    // CUSTOMER ACCOUNT C — nur die gewählten Guthaben, in ihrer Reihenfolge (ein nicht mehr offenes fällt still heraus;
    // der Aufrufer prüft den verrechneten Betrag).
    const credits = opts?.creditIds
      ? opts.creditIds.map((cid) => offen.find((c) => c.id === cid)).filter((c): c is Record<string, unknown> => !!c)
      : offen;
    const applied: Array<{ creditId: string; take: number; newUsed: number; newStatus: string }> = [];
    let remaining = toApply;
    let consumed = 0;
    for (const c of credits) {
      if (remaining <= 0.005) break;
      const total = Number(c.amount || 0);
      const used = Number(c.used_amount || 0);
      const avail = total - used;
      if (avail <= 0.005) continue;
      const take = Math.min(avail, remaining);
      const newUsed = used + take;
      const newStatus = newUsed >= total - 0.005 ? 'USED' : 'OPEN';
      applied.push({ creditId: c.id as string, take, newUsed, newStatus });
      remaining -= take;
      consumed += take;
    }
    if (consumed <= 0.005) return 0;

    // Slice 2 — ATOMAR: Credit-Konsum (used_amount↑) + credit_applications-Link-Rows +
    // Payment-Insert + Ledger-Leg (DR CUSTOMER_CREDIT / CR AR) in EINER Transaktion.
    // recordPayment laeuft jetzt tx-aware: sein Ledger-Post WIRFT (statt safePost-Schluck),
    // sodass ein Fehler hier den vollstaendigen Rollback ausloest — kein halb-verbrauchtes
    // Guthaben ohne Gegenbuchung mehr. paymentId fix vorgegeben, damit die Link-Rows darauf
    // keyen. Alle trackUpdate/trackInsert laufen IN der Tx (atomar; Rollback → 0 Changelog).
    const paymentId = opts?.paymentId ?? uuid();
    beginLedgerTransaction();
    try {
      for (const a of applied) {
        db.run(`UPDATE customer_credits SET used_amount = ?, status = ? WHERE id = ?`,
          [a.newUsed, a.newStatus, a.creditId]);
        trackUpdate('customer_credits', a.creditId, { usedAmount: a.newUsed, status: a.newStatus });
        const appId = uuid();
        db.run(`INSERT INTO credit_applications (id, branch_id, payment_id, credit_id, amount, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`,
          [appId, branchId, paymentId, a.creditId, a.take, now]);
        trackInsert('credit_applications', appId, { paymentId, creditId: a.creditId, amount: a.take });
      }
      // Verrechneten Betrag als Invoice-Payment method='credit' verbuchen (feste paymentId).
      get().recordPayment(invoiceId, consumed, 'credit', note || 'Store-Guthaben verrechnet', opts?.specialMarkOnFinal, undefined, paymentId, undefined, opts?.times);
      commitLedgerTransaction();
    } catch (e) {
      rollbackLedgerTransaction();
      get().loadInvoices();
      throw e;
    }
    get().loadInvoices();
    return consumed;
  },

  setSpecialMark: (invoiceId, special) => {
    // INVOICE-NUMBER-FREEZE — mit der Endnummer steht auch das Sonder-Kennzeichen fest (es ist Teil
    // der angezeigten Nummer); danach ist es nicht mehr umstellbar.
    if (query('SELECT 1 FROM invoices WHERE id = ? AND number_finalized_at IS NOT NULL', [invoiceId]).length > 0) {
      throw new Error('The invoice number is final — its normal/special marking can no longer be changed.');
    }
    const db = getDatabase();
    const now = new Date().toISOString();
    db.run(`UPDATE invoices SET special_mark = ?, updated_at = ? WHERE id = ?`,
      [special ? 1 : 0, now, invoiceId]);
    saveDatabase();
    trackUpdate('invoices', invoiceId, { specialMark: special });
    get().loadInvoices();
  },

  deleteInvoice: (id) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    // CONSIGNMENT-INTEGRITY — die Verkaufsrechnung einer Kommission verschwindet nicht an „Cancel Sale" vorbei
    // (Kommission bliebe verkauft, der Einkauf beim Einlieferer offen).
    assertNotConsignmentSaleInvoice(id, 'It cannot be deleted on its own.');
    // VAT-PERIOD-LOCK — eine gemeldete Rechnung verschwindet nicht aus einem eingereichten Quartal.
    assertInvoiceNotInClosedVatQuarter(id);
    // CUSTOMER ACCOUNT B1 — eine Rechnung mit wirksamer Verrechnung wird nicht gelöscht: das Darlehen öffnet nur der
    // sichere Weg wieder („Remove offset" bzw. Storno, je EINE Transaktion) — nie dieser Löschpfad.
    if (invoiceHasActiveOffsets(id)) {
      throw new InvoiceActionRejected(INVOICE_HAS_OFFSET,
        'This invoice is settled by an offset (loan, store credit or purchase) — remove the offset first (the counter item opens again), then delete.');
    }
    // Bestandsschutz VOR jedem Write: eine stornierte Rechnung hat ihre Lose schon zurueckgegeben,
    // eine Retoure/Gutschrift hat Ware schon zurueckgebucht — der Lot-Restore unten gaebe dasselbe
    // Stueck ein zweites Mal frei (Phantom-Bestand, erneut verkaufbar).
    const delRow = query(`SELECT status FROM invoices WHERE id = ?`, [id])[0];
    if (delRow && String(delRow.status) === 'CANCELLED') {
      throw new Error('Cannot delete a cancelled invoice — its stock was already returned when it was cancelled.');
    }
    const delLinked = Number(query(
      `SELECT (SELECT COUNT(*) FROM sales_returns WHERE invoice_id = ? AND status != 'REJECTED')
            + (SELECT COUNT(*) FROM credit_notes WHERE invoice_id = ? AND status != 'CANCELLED') AS c`,
      [id, id]
    )[0]?.c || 0);
    if (delLinked > 0) {
      throw new Error('Cannot delete an invoice with a return or credit note. Cancel the return / credit note first.');
    }
    // v0.8.124 (Owner) — endgültig gelöscht wird NUR ein Entwurf ohne Zahlung, Buchung und relevante
    // Verknüpfung. Ausgestellte und stornierte Rechnungen bleiben erhalten (Korrektur = Storno). Die Nummer
    // kommt aus dem Zähler (document_sequences) und wird nie wiederverwendet.
    assertInvoiceDeletableDraft(id, delRow ? String(delRow.status) : '');
    // Vor dem Cancel die Auto-Expenses fuer Reverse-Posting einsammeln.
    const linkedExpenses = query(
      `SELECT id, expense_number, branch_id, category, amount, paid_amount, payment_method,
              expense_date, description, related_module, related_entity_id, supplier_id, status, created_at
         FROM expenses WHERE related_module = 'invoice' AND related_entity_id = ? AND status != 'CANCELLED'`,
      [id]
    );
    // Auto-erzeugte Expenses (Card-Fees etc.) cancellen, damit Cashflow konsistent bleibt.
    db.run(
      `UPDATE expenses SET status = 'CANCELLED'
       WHERE related_module = 'invoice' AND related_entity_id = ? AND status != 'CANCELLED'`,
      [id]
    );
    // M-12 Prerequisite — Payment-IDs VOR dem payments-Delete einsammeln, damit ihre
    // Ledger-Legs (DR CASH/BANK/BENEFIT / CR AR) unten mit-reversiert werden koennen.
    // Sonst bleibt das Geldkonto im Ledger stehen waehrend bankingStore die geloeschte
    // Row fallen laesst → Geldkonto-Drift (balanceOf != bankingStore).
    const linkedPaymentIds = query(
      `SELECT id FROM payments WHERE invoice_id = ?`, [id]
    ).map(r => r.id as string);
    // LAN-Sync (task_37973706) — Child-Row-IDs VOR den destruktiven Writes einsammeln.
    // Der Sync-Replay cascaded NICHT (flaches DELETE … WHERE id, kein FK-Cascade), daher muss
    // jede lokal geloeschte/geaenderte Row einzeln getrackt werden — sonst behalten andere
    // Clients Orphans (invoice_lines/payments) bzw. Geist-Referenzen (order_lines/orders).
    const linkedLineIds = query(
      `SELECT id FROM invoice_lines WHERE invoice_id = ?`, [id]
    ).map(r => r.id as string);
    // Slice 3 — BLOCK VOR jedem destruktiven Write: ist das Ueberzahlungs-Guthaben einer
    // dieser Zahlungen schon (teil-)eingeloest, darf die Invoice nicht geloescht werden.
    for (const pid of linkedPaymentIds) assertOverpaymentCreditUnused(pid);
    // Slice 3b — dieselbe Sperre fuer ein durch einen frueheren Edit erzeugtes Ueberzahlungs-
    // Guthaben (source_type='invoice_edit', source_id=id): schon eingeloest → nicht loeschbar.
    assertGrantedCreditUnused('invoice_edit', id,
      'Cannot delete this invoice because store credit from an edit overpayment has already been used. Reverse that credit usage first.');
    // Phase 3 — Stock-Lots restoren bevor invoice_lines weg sind.
    // Phase 7 Sync: betroffene Produkte sammeln, am Ende sync.
    const deleteProductsToSync = new Set<string>();
    for (const line of invoiceStockLines(id)) {
      // STOCK-LOT-INTEGRITY — mit Nachweis exakt dieser Bestand; Altzeile wie bisher nur ihr Los.
      if (line.stockTaken !== null) giveBackStock(line.productId, line.lotId, line.stockTaken, now);
      else if (line.lotId) restoreLot(line.lotId, line.qty);
      else releaseLegacyDeduction(line.id, line.productId, now);
      if (line.productId) deleteProductsToSync.add(line.productId);
    }
    // BULK METAL V1 — Bulk-Zeilen: exakt zurück, bevor die Zeilen verschwinden (die Bewegung behält die Kennungen).
    restoreBulkInvoiceLines(id, bulkCtxOfInvoice(id, now));
    db.run(`DELETE FROM invoice_lines WHERE invoice_id = ?`, [id]);
    for (const pid of deleteProductsToSync) {
      syncProductQuantity(pid);
      // M-05 — wie im Cancel-Branch: 'reserved' → 'in_stock' wenn der Lot wieder
      // Bestand hat. Sonst bleibt das Produkt nach Invoice-Delete unverkaeuflich.
      unreserveProductIfRestored(pid);
    }
    db.run(`DELETE FROM payments WHERE invoice_id = ?`, [id]);
    // Order ↔ Invoice entkoppeln BEVOR die Invoice geloescht wird — sql.js
    // erzwingt ON DELETE SET NULL nicht zuverlaessig, sonst bleiben
    // order_lines.invoice_id / orders.invoice_id als Geist-Referenz stehen und
    // die Order ist dauerhaft gesperrt (Zeilen-Delete/-Edit verlangt einen
    // Invoice-Storno, den es nicht mehr gibt).
    const linkedOrderLineIds = query(
      `SELECT id FROM order_lines WHERE invoice_id = ?`, [id]
    ).map(r => r.id as string);
    const linkedOrderIds = query(
      `SELECT id FROM orders WHERE invoice_id = ?`, [id]
    ).map(r => r.id as string);
    // v0.8.124 — das Angebot geht wie beim Storno zurück auf 'sent' (sonst Geist-Verweis auf die gelöschte Rechnung).
    const linkedOfferIds = query(`SELECT id FROM offers WHERE invoice_id = ?`, [id]).map(r => r.id as string);
    db.run(`UPDATE order_lines SET invoice_id = NULL WHERE invoice_id = ?`, [id]);
    db.run(`UPDATE orders SET invoice_id = NULL WHERE invoice_id = ?`, [id]);
    db.run(`UPDATE offers SET status = 'sent', invoice_id = NULL, updated_at = ? WHERE invoice_id = ?`, [now, id]);
    db.run(`DELETE FROM invoices WHERE id = ?`, [id]);
    saveDatabase();
    // LAN-Sync (task_37973706) — Child-Deletes + entkoppelte Order-Refs + stornierte
    // Card-Fee-Expenses propagieren. Children-first vor dem Invoice-Delete; alle Ops sind
    // idempotent (DELETE/UPDATE … WHERE id), die Reihenfolge ist fuer die Korrektheit unkritisch.
    for (const lineId of linkedLineIds) trackDelete('invoice_lines', lineId);
    for (const payId of linkedPaymentIds) trackDelete('payments', payId);
    for (const olId of linkedOrderLineIds) trackChange('order_lines', olId, 'update', {});
    for (const ordId of linkedOrderIds) trackChange('orders', ordId, 'update', {});
    for (const offId of linkedOfferIds) trackChange('offers', offId, 'update', {});
    for (const er of linkedExpenses) trackChange('expenses', er.id as string, 'update', {});
    trackDelete('invoices', id);

    // Ledger: Invoice-Reverse + jeden zugehoerigen CardFee-Expense reverten,
    // sonst bleiben Geist-Eintraege bestehen die nie wieder geclearbar sind.
    safePost(`postInvoiceCancelled(${id}) [delete]`, () => {
      if (!hasLedgerEntries('INVOICE', id)) return;
      if (hasReversalFor('INVOICE', id)) return;
      postInvoiceCancelled({ id } as Invoice);
      // PURCHASE-EDIT D1 — die Einstandskorrekturen gehen mit (Beleg bleibt als REVERSED stehen).
      reverseCostCorrectionsOfInvoice(id, new Date().toISOString(), 'invoice deleted');
    });
    for (const er of linkedExpenses) {
      const expId = er.id as string;
      const expForReverse: Expense = {
        id: expId,
        expenseNumber: er.expense_number as string,
        branchId: er.branch_id as string,
        category: (er.category as Expense['category']) || 'CardFees',
        amount: Number(er.amount || 0),
        paidAmount: Number(er.paid_amount || 0),
        paymentMethod: (er.payment_method as 'cash' | 'bank') || 'bank',
        expenseDate: er.expense_date as string,
        description: er.description as string,
        relatedModule: 'invoice',
        relatedEntityId: id,
        supplierId: (er.supplier_id as string) || undefined,
        status: er.status as Expense['status'],
        createdAt: er.created_at as string,
      };
      safePost(`postExpenseCancelled(${expId}) [invoice-delete]`, () => {
        if (!hasLedgerEntries('EXPENSE', expId)) return;
        if (hasReversalFor('EXPENSE', expId)) return;
        postExpenseCancelled(expForReverse);
      });
    }

    // M-12 Prerequisite — die Geld-Legs jeder geloeschten Zahlung mit-reversieren,
    // damit CASH/BANK/BENEFIT im Ledger dem bankingStore folgt (geguardet + idempotent).
    for (const pid of linkedPaymentIds) {
      safePost(`postInvoicePaymentReversed(${pid}) [invoice-delete]`, () => {
        if (!hasLedgerEntries('PAYMENT', pid)) return;
        if (hasReversalFor('PAYMENT', pid)) return;
        postInvoicePaymentReversed(pid);
      });
    }

    // Slice 2 — verbrauchtes Store-Guthaben jeder 'credit'-Zahlung zurueckgeben
    // (used_amount-=Anteil, status→OPEN, Link-Rows weg). No-op fuer Nicht-credit-
    // Zahlungen; credit_applications keyt auf payment_id und ueberlebt den
    // payments-DELETE oben (kein FK-Cascade).
    for (const pid of linkedPaymentIds) restoreCreditForPayment(pid);
    // CUSTOM-ORDER K2 — angerechnete Anzahlungen gehen an ihre Order zurück (offen, kein Geld bewegt).
    for (const pid of linkedPaymentIds) restoreOrderDepositForPayment(pid);
    // Slice 3 — beim Ueberzahlen ERZEUGTES Guthaben dieser Zahlungen abraeumen (Ledger-
    // CR-Bein via reverseSource('PAYMENT') oben schon gedreht; hier nur die Domain-Row).
    for (const pid of linkedPaymentIds) clawbackOverpaymentCredit(pid);
    // Slice 3b — ein durch einen frueheren Edit erzeugtes Ueberzahlungs-Guthaben abraeumen
    // (Ledger-CR-Bein via postInvoiceCancelled→reverseSource('INVOICE') oben schon gedreht;
    // hier nur die invoice_edit-Domain-Row).
    clawbackGrantedCredit('invoice_edit', id);

    get().loadInvoices();
  },

  // Liest alle Payments einer Invoice.
  getInvoicePayments: (invoiceId) => {
    try {
      const rows = query(
        `SELECT id, amount, method, received_at, notes FROM payments WHERE invoice_id = ? ORDER BY received_at ASC, created_at ASC`,
        [invoiceId]
      );
      return rows.map(r => ({
        id: r.id as string,
        amount: (r.amount as number) || 0,
        method: r.method as string,
        receivedAt: r.received_at as string,
        notes: r.notes as string | undefined,
      }));
    } catch { return []; }
  },

  // Plan §Edit: bestehende Payment ändern. Recalc paid_amount + Status der Invoice.
  //
  // Slice 1 (Zahlungsmodell-Bundle) — Ledger-konsistent: Aenderung von Betrag,
  // Methode ODER Empfangsdatum reversiert BEIDE Legs (Geld + Auto-Card-Fee) und
  // bucht sie mit den neuen Werten in EINER SQL-Transaktion neu (gleiche paymentId
  // → Multi-Cycle-Idempotenz via hasReversalFor; created_at unveraendert → das
  // bankingStore-Card-Fee-Netting ueber created_at bleibt intakt). Reine
  // notes-Aenderungen laufen den Leichtgewicht-Pfad ohne Ledger-Churn.
  updatePayment: (paymentId, invoiceId, data) => {
    const db = getDatabase();
    const now = new Date().toISOString();

    // Volle Alt-Row lesen: `data` traegt nur die von der UI geaenderten Felder
    // (pro-Feld-onBlur), card_brand + created_at fehlen dort grundsaetzlich,
    // werden aber fuer Repost (Betrag/Methode) und Card-Fee-Netting gebraucht.
    const oldRows = query(
      `SELECT amount, method, card_brand, notes, received_at, created_at FROM payments WHERE id = ?`,
      [paymentId]
    );
    if (oldRows.length === 0) return; // Payment existiert nicht (mehr).
    const old = oldRows[0];
    const oldAmount = Number(old.amount) || 0;
    const oldMethod = String(old.method);
    const oldCardBrand = (old.card_brand as string | null) ?? null;
    const oldNotes = (old.notes as string | null) ?? null;
    const oldReceivedAt = String(old.received_at);
    const oldCreatedAt = String(old.created_at);

    const newAmount = data.amount !== undefined ? data.amount : oldAmount;
    const newMethod = data.method !== undefined ? String(data.method) : oldMethod;
    const newNotes = data.notes !== undefined ? (data.notes ?? null) : oldNotes;
    const newReceivedAt = data.receivedAt !== undefined ? String(data.receivedAt) : oldReceivedAt;

    // 'credit' (Store-Guthaben-Einloesung) hier nicht editierbar — ein generischer
    // Repost wuerde CUSTOMER_CREDIT ohne used_amount-Buchhaltung bewegen. Kommt im
    // dedizierten Credit-Slice.
    // CUSTOM-ORDER K2 — die Anrechnung einer Anzahlung ist kein Geld: sie ändert nur ihre Order bzw. ein Storno.
    if (newMethod === 'order_deposit' || oldMethod === 'order_deposit') {
      throw new Error('This payment is an applied order deposit — remove it (it returns to the order) instead of editing it.');
    }
    // CUSTOMER ACCOUNT B1 — eine Verrechnung mit einem Darlehen ist kein Geld: nur als Ganzes aufheben, nie ändern.
    if (newMethod === DEBT_OFFSET_METHOD || oldMethod === DEBT_OFFSET_METHOD) {
      throw new Error('This payment is an offset with a loan — remove the offset (the loan opens again) instead of editing it.');
    }
    // B2/B3 — ebenso die Verrechnung mit einem Einkauf: nur als Ganzes aufheben (der Einkauf ist danach wieder offen).
    // v0.8.101 S4 — ebenso die Verrechnung mit einem Partnerguthaben.
    if (newMethod === 'partner_offset' || oldMethod === 'partner_offset') {
      throw new Error('This payment is an offset with a partner balance — remove the offset (the partner balance opens again) instead of editing it.');
    }
    if (newMethod === INVOICE_PURCHASE_OFFSET_METHOD || oldMethod === INVOICE_PURCHASE_OFFSET_METHOD) {
      throw new Error('This payment is an offset with a purchase — remove the offset (the purchase opens again) instead of editing it.');
    }
    if (newMethod === 'credit' || oldMethod === 'credit') {
      throw new Error('Credit-Zahlungen koennen hier nicht bearbeitet werden.');
    }
    if (newMethod === 'card' && newAmount <= 0) {
      // Karten-Repost braucht amount > 0 (postInvoicePayment wirft sonst).
      throw new Error('Eine Karten-Zahlung muss groesser als 0 sein.');
    }

    const amountChanged = data.amount !== undefined && newAmount !== oldAmount;
    const methodChanged = data.method !== undefined && newMethod !== oldMethod;
    const receivedAtChanged = data.receivedAt !== undefined && newReceivedAt !== oldReceivedAt;

    // v0.8.123 — ein WECHSEL DES ZAHLUNGSWEGS folgt derselben Regel wie „Change payment method" an allen Masken:
    // Grund Pflicht, Rückbuchung und Neubuchung am ORIGINALTAG, Kartengebühr und Agentenanteil mit, Sperren
    // (Stichtag, gemeldetes Quartal), Audit. Nie zusammen mit Betrag oder Datum (je ein eigener Schritt).
    if (methodChanged) {
      if (amountChanged || receivedAtChanged || data.notes !== undefined) {
        throw new PaymentMethodChangeRejected('PAYMENT_METHOD_CHANGE_ALONE',
          'Change the payment method on its own (with a reason) — not together with the amount, the date or the note.');
      }
      const ziel = newMethod === 'bank_transfer' ? 'bank' : newMethod;
      const req = {
        kind: 'invoice' as const, paymentId, newMethod: ziel as MoneyMethod,
        ...(ziel === 'card' ? { cardBrand: (data.cardBrand ?? 'normal') as 'normal' | 'amex' | 'debit' } : {}),
        reason: String(data.reason ?? ''),
      };
      beginLedgerTransaction();
      try {
        changePaymentMethodInHouse(req, { branchId: currentBranchId(), userId: currentUserId(), now });
        saveDatabase();                    // deferred bis zum aeusseren COMMIT
        commitLedgerTransaction();
      } catch (e) {
        rollbackLedgerTransaction();
        throw e;
      }
      get().loadInvoices();
      return;
    }
    // Geld-Leg-Ledger haengt an Betrag/Methode (Konto+Hoehe) UND received_at
    // (occurred_at-Datierung) → alle drei loesen Reverse+Repost aus.
    const moneyLegChanged = amountChanged || methodChanged || receivedAtChanged;
    // Card-Fee haengt NUR an Betrag/Methode (nicht am Datum) — eine reine
    // received_at-Korrektur laesst die Fee unveraendert (created_at bleibt gleich).
    const cardFeeChanged = amountChanged || methodChanged;
    // v0.8.88 — eine Zahlung umdatieren: weder IN ein zugemachtes Quartal noch HERAUS (beides änderte Kasse/Bank und
    // Hauptbuch der gemeldeten Periode rückwirkend) — auch auf einer Teilzahlungs-Rechnung.
    if (receivedAtChanged) {
      const filiale = String(query('SELECT branch_id FROM invoices WHERE id = ?', [invoiceId])[0]?.branch_id ?? '');
      assertPaymentDateNotInClosedVatQuarter(filiale, newReceivedAt);
      assertPaymentDateNotInClosedVatQuarter(filiale, oldReceivedAt);
    }

    // Slice 3 — eine Zahlung in/weiter-in eine Ueberzahlung zu editieren wird (vorerst)
    // blockiert: updatePayment reverst+reposted OHNE Ueberzahlungs-Split → triebe AR negativ
    // und legte kein customer_credits an. Stattdessen Zahlung loeschen + neu erfassen
    // (recordPayment splittet die Ueberzahlung korrekt in Store-Guthaben). Reine notes-Edits
    // (kein moneyLegChanged) laufen oben durch.
    if (moneyLegChanged) {
      const invForOverpay = get().getInvoice(invoiceId);
      if (invForOverpay && (invForOverpay.paidAmount - oldAmount + newAmount) > invForOverpay.grossAmount + 0.005) {
        throw new Error('Editing a payment into an overpayment is not supported. Delete the payment and record a new one (the overpayment becomes store credit).');
      }
      // Slice 3b — Phantom-Schutz (analog deletePayment): hat die Invoice ein Ueberzahlungs-
      // Guthaben aus einem Edit (source_type='invoice_edit'), wuerde eine Geld-Leg-Aenderung
      // die Edit-Bilanz unterlaufen (Guthaben unbacked). Korrektur ueber Re-Edit/Storno.
      const editCreditRows = query(
        `SELECT 1 FROM customer_credits WHERE source_type = 'invoice_edit' AND source_id = ? LIMIT 1`,
        [invoiceId]
      );
      if (editCreditRows.length > 0) {
        throw new Error('This invoice has store credit from a previous edit overpayment. Re-edit the invoice to adjust its total, or cancel it — do not edit individual payments.');
      }
      // Dasselbe fuer das beim Zahlen ERZEUGTE Ueberzahlungs-Guthaben (source_type='overpayment',
      // source_id = irgendeine Zahlung dieser Rechnung): der Repost unten splittet nicht neu —
      // AR bliebe offen und das Guthaben einloesbar. Korrektur: Zahlung loeschen + neu erfassen.
      const overpayCreditRows = query(
        `SELECT 1 FROM customer_credits
          WHERE source_type = 'overpayment'
            AND source_id IN (SELECT id FROM payments WHERE invoice_id = ?) LIMIT 1`,
        [invoiceId]
      );
      if (overpayCreditRows.length > 0) {
        throw new Error('This invoice has store credit from an overpayment. Delete the overpaying payment and record it again instead of editing payment amounts.');
      }
    }

    // ── Leichtgewicht-Pfad: nichts am Geld-Leg → nur Notiz persistieren. ──
    if (!moneyLegChanged) {
      if (data.notes !== undefined) {
        db.run(`UPDATE payments SET notes = ? WHERE id = ?`, [newNotes, paymentId]);
        saveDatabase();
        trackUpdate('payments', paymentId, { notes: newNotes });
        get().loadInvoices();
      }
      return;
    }

    // card_brand bei 'card' setzen (alten Brand erhalten, sonst 'normal' — die
    // Edit-UI hat keinen Brand-Selektor; die Amex-Unschaerfe bei cash→card ist
    // bewusst dokumentiert und gehoert in einen spaeteren UI-Slice).
    const newCardBrandValue: CardBrand | null =
      newMethod === 'card' ? normalizeCardBrand(oldMethod === 'card' ? oldCardBrand : null) : null;

    const branchId = currentBranchId();
    const userId = currentUserId();
    // v0.8.87 — wird die Gebühr einer Debitzahlung neu gebucht, muss ihr Satz da sein — VOR dem Rücknehmen.
    if (cardFeeChanged && newCardBrandValue) assertCardFeeConfigured(branchId, newCardBrandValue);
    const inv = freshInvoice(invoiceId);
    const customerId = inv?.customerId;
    // INVOICE-EDIT S4 — macht die geänderte Zahlung die Rechnung voll bezahlt, ist das der Übergang
    // auf FINAL wie beim Zahlen: `invoice.paid` nach dem Commit (vorher fehlte er hier ganz).
    let becameFinal = false;

    // D3-Guard: zwei Karten-Fees mit IDENTISCHEM created_at koennte das
    // bankingStore-Netting (keyt auf created_at, nicht payment_id) nicht
    // disambiguieren. In diesem seltenen Kollisionsfall NICHT raten → Card-Fee-
    // Schritt ueberspringen + warnen (Geld-Leg keyt auf paymentId, bleibt korrekt).
    // Echte Loesung (Fee per payment_id) = spaeteres Bundle.
    const feeCountRow = query(
      `SELECT COUNT(*) AS n FROM expenses
       WHERE category = 'CardFees' AND related_module = 'invoice' AND related_entity_id = ?
         AND status != 'CANCELLED' AND created_at = ?`,
      [invoiceId, oldCreatedAt]
    );
    const feeCollision = Number(feeCountRow[0]?.n || 0) > 1;
    const touchCardFee = cardFeeChanged && !feeCollision;
    if (cardFeeChanged && feeCollision) {
      console.warn(`[updatePayment] card-fee created_at collision on invoice ${invoiceId} — skipping card-fee re-book for payment ${paymentId}`);
    }

    // VAT-PERIOD-LOCK — Betrag, Art oder Datum einer Zahlung ändern, was der Export zeigt (Monat,
    // Zahlungsnotiz, FINAL oder nicht). Verglichen wird vor dem Commit.
    const vatBefore = vatFingerprint(invoiceId);
    beginLedgerTransaction();
    try {
      // STEP A — Card-Fee reversieren, wenn sie sich aendert. Unbedingtes Reverse-
      // vor-Rebook macht die Pro-Feld-UI-Sequenz self-healing: erst jede aktive Fee
      // auf oldCreatedAt stornieren, dann (nur bei finaler Karte) neu buchen.
      // reverseCardFees ist idempotent (no-op ohne aktive Fee).
      if (touchCardFee) {
        reverseCardFees('invoice', invoiceId, oldCreatedAt);
      }

      // STEP B — Geld-Leg der alten Zahlung reversieren (geguardet, Multi-Cycle-safe).
      if (hasLedgerEntries('PAYMENT', paymentId) && !hasReversalFor('PAYMENT', paymentId)) {
        postInvoicePaymentReversed(paymentId, now);
      }

      // STEP C — payments-Row auf die neuen Werte setzen (inkl. card_brand).
      db.run(
        `UPDATE payments SET amount = ?, method = ?, card_brand = ?, notes = ?, received_at = ? WHERE id = ?`,
        [newAmount, newMethod, newCardBrandValue, newNotes, newReceivedAt, paymentId]
      );

      // Invoice paid_amount/tip/status nach dem Recompute neu setzen (unveraendert
      // zur alten Logik — nur jetzt INNERHALB der Transaktion).
      const sumRow = query(`SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE invoice_id = ?`, [invoiceId]);
      const newPaid = Number(sumRow[0]?.paid || 0);
      if (inv) {
        const tip = Math.max(0, newPaid - inv.grossAmount);
        const newStatus: InvoiceStatus = newPaid >= inv.grossAmount - 0.005 ? 'FINAL'
          : newPaid > 0 ? 'PARTIAL'
          : statusWithoutPayment(inv.status);
        db.run(`UPDATE invoices SET paid_amount = ?, tip_amount = ?, status = ?, updated_at = ? WHERE id = ?`,
          [newPaid, tip, newStatus, now, invoiceId]);
        if (newStatus !== inv.status) trackStatusChange('invoices', invoiceId, inv.status, newStatus);
        becameFinal = newStatus === 'FINAL' && inv.status !== 'FINAL';
        // INVOICE-NUMBER-FREEZE — voll bezahlt nach der Änderung: Endnummer höchstens einmal.
        if (newStatus === 'FINAL') ensureFinalInvoiceNumber(invoiceId, now);
        // LAN-Sync (Gruppe 3): paid_amount/status/tip nach Recompute → EIN Full-Row-Snapshot.
        trackChange('invoices', invoiceId, 'update', {});
      }

      // STEP D — Geld-Leg mit den NEUEN Werten neu buchen (gleiche paymentId →
      // Multi-Cycle-Idempotenz greift). occurred_at = newReceivedAt.
      if (newAmount > 0) {
        if (!customerId) throw new Error('updatePayment: customerId fehlt — Repost nicht moeglich.');
        postInvoicePayment(
          {
            id: paymentId,
            invoiceId,
            amount: newAmount,
            method: newMethod as PaymentMethod,
            receivedAt: newReceivedAt,
            notes: newNotes ?? undefined,
            createdAt: oldCreatedAt,
          },
          customerId
        );
      }

      // STEP E — Card-Fee neu buchen, wenn die FINALE Methode 'card' ist.
      // created_at = oldCreatedAt → bankingStore-Netting bleibt intakt.
      if (touchCardFee && newMethod === 'card' && newAmount > 0) {
        const label = inv
          ? formatInvoiceDisplay({ invoiceNumber: inv.invoiceNumber, status: inv.status, specialMark: !!inv.specialMark })
          : invoiceId.slice(0, 8);
        bookCardFee({
          branchId, userId, amount: newAmount, brand: newCardBrandValue ?? 'normal',
          relatedModule: 'invoice', relatedEntityId: invoiceId,
          label, createdAt: oldCreatedAt,
        });
      }

      saveDatabase();                    // deferred bis zum aeusseren COMMIT
      trackUpdate('payments', paymentId, data);
      assertVatUnchanged(branchId, vatBefore, vatFingerprint(invoiceId));
      commitLedgerTransaction();
    } catch (e) {
      rollbackLedgerTransaction();
      get().loadInvoices();
      throw e;
    }

    if (becameFinal) emitInvoicePaid(invoiceId);
    get().loadInvoices();
  },

  // Payment löschen + Invoice paid_amount/Status neu berechnen.
  deletePayment: (paymentId, invoiceId, opts) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    // VAT-PERIOD-LOCK — eine Zahlung einer gemeldeten FINAL-Rechnung zu löschen nähme sie aus dem
    // eingereichten Quartal (oder verschöbe ihren Monat).
    assertInvoiceNotInClosedVatQuarter(invoiceId);
    // …und umgekehrt: bleibt die Rechnung ohne diese Zahlung voll bezahlt (Überzahlung), rückt ihr
    // Abschlusstag auf die bisher vorletzte Zahlung — die darf nicht in einem zugemachten Quartal liegen.
    {
      const rest = query('SELECT amount, received_at FROM payments WHERE invoice_id = ? AND id != ?', [invoiceId, paymentId]);
      const kopf = query('SELECT branch_id, gross_amount FROM invoices WHERE id = ?', [invoiceId])[0];
      const summe = rest.reduce((s, p) => s + Number(p.amount || 0), 0);
      if (kopf && rest.length > 0 && summe >= Number(kopf.gross_amount || 0) - 0.005) {
        const letzte = rest.map((p) => String(p.received_at)).sort().pop()!;
        assertNotFinalizingIntoClosedVatQuarter(String(kopf.branch_id ?? ''), letzte);
      }
    }
    // Slice 1 (Symmetrie zu updatePayment): method + created_at VOR dem DELETE
    // erfassen, um danach die Auto-Card-Fee dieser Zahlung mit-zu-reversieren.
    const delRows = query(`SELECT method, created_at FROM payments WHERE id = ?`, [paymentId]);
    const delMethod = delRows.length ? String(delRows[0].method) : '';
    const delCreatedAt = delRows.length ? String(delRows[0].created_at) : '';
    // Slice 3 — BLOCK VOR dem DELETE: ist das Ueberzahlungs-Guthaben dieser Zahlung schon
    // (teil-)eingeloest, darf sie nicht reversiert werden (sonst zerstoertes Guthaben).
    assertOverpaymentCreditUnused(paymentId);
    // Slice 3b — Phantom-Schutz: hat die Invoice ein Ueberzahlungs-Guthaben aus einem Edit
    // (source_type='invoice_edit', source_id=invoiceId), haengt es an der Edit-Bilanz, nicht
    // an einer einzelnen Zahlung. Diese Zahlung zu loeschen wuerde das Guthaben unbacked
    // lassen (Geld weg, Guthaben bleibt). Korrektur laeuft ueber Re-Edit (Brutto anheben →
    // clawback) oder Storno — daher hier blocken statt still ein Phantom zu hinterlassen.
    const editCreditRows = query(
      `SELECT 1 FROM customer_credits WHERE source_type = 'invoice_edit' AND source_id = ? LIMIT 1`,
      [invoiceId]
    );
    if (editCreditRows.length > 0) {
      throw new Error('This invoice has store credit from a previous edit overpayment. Re-edit the invoice to raise its total, or cancel it — do not delete individual payments.');
    }
    db.run(`DELETE FROM payments WHERE id = ?`, [paymentId]);

    const sumRow = query(`SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE invoice_id = ?`, [invoiceId]);
    const newPaid = Number(sumRow[0]?.paid || 0);
    const inv = get().getInvoice(invoiceId);
    if (inv) {
      const tip = 0; // Slice 3 — Ueberschuss ist Store-Guthaben, kein tip (Scope A)
      // Owner 09.11.2026 — die letzte Zahlung (echt oder Verrechnung) entfernt: ausgestellt bleibt ausgestellt und offen.
      const newStatus: InvoiceStatus = newPaid >= inv.grossAmount - 0.005 ? 'FINAL'
        : newPaid > 0 ? 'PARTIAL'
        : statusWithoutPayment(inv.status);
      db.run(`UPDATE invoices SET paid_amount = ?, tip_amount = ?, status = ?, updated_at = ? WHERE id = ?`,
        [newPaid, tip, newStatus, now, invoiceId]);
      if (newStatus !== inv.status) trackStatusChange('invoices', invoiceId, inv.status, newStatus);
      // INVOICE-NUMBER-FREEZE — voll bezahlt nach dem Löschen (Überzahlung): Endnummer höchstens einmal.
      if (newStatus === 'FINAL') ensureFinalInvoiceNumber(invoiceId, now);
      // LAN-Sync (Gruppe 3): paid_amount/status/tip nach Recompute waren ungetrackt → B stale.
      trackChange('invoices', invoiceId, 'update', {});
    }
    saveDatabase();
    trackDelete('payments', paymentId);

    // M-12 Prerequisite — die Geld-Legs dieser Zahlung im Ledger mit-reversieren,
    // sonst bleibt CASH/BANK/BENEFIT stehen obwohl die payment-Row weg ist (geguardet).
    safePost(`postInvoicePaymentReversed(${paymentId}) [payment-delete]`, () => {
      if (!hasLedgerEntries('PAYMENT', paymentId)) return;
      if (hasReversalFor('PAYMENT', paymentId)) return;
      postInvoicePaymentReversed(paymentId);
    });

    // Slice 3 — beim Ueberzahlen ERZEUGTES Guthaben dieser Zahlung abraeumen (Ledger-CR-Bein
    // via reverseSource('PAYMENT') oben schon gedreht; hier nur die Domain-Row).
    clawbackOverpaymentCredit(paymentId);

    // Slice 2 — war es eine 'credit'-Zahlung, das verbrauchte Store-Guthaben zurueckgeben
    // (used_amount-=Anteil, status→OPEN, Link-Rows weg). Schliesst die Asymmetrie zu
    // updatePayment (das credit-Edits blockt): deletePayment behandelt credit jetzt korrekt
    // statt das Guthaben still zu verlieren.
    if (delMethod === 'credit') {
      restoreCreditForPayment(paymentId);
      // CUSTOMER ACCOUNT C — gehörte die Anrechnung zu einer Verrechnung (STL), steht diese jetzt auf REVERSED.
      restoreStoreCreditOffsetForPayment(paymentId, { reason: opts?.offsetReason });
    }
    if (delMethod === 'order_deposit') restoreOrderDepositForPayment(paymentId);
    // CUSTOMER ACCOUNT B1 — eine Verrechnung mit einem Darlehen: das Darlehen wieder öffnen (Gegenzeile), die Verrechnung
    // auf REVERSED. Prüft, dass die Gegenbuchung oben steht; sonst geht der ganze Vorgang zurück.
    if (delMethod === DEBT_OFFSET_METHOD) restoreDebtOffsetForPayment(paymentId, { reason: opts?.offsetReason });
    // B2/B3 — eine Verrechnung mit einem Einkauf: die Einkaufszeile wird storniert (voided_at), Rest/Status des Einkaufs neu,
    // die Verrechnung auf REVERSED. Prüft, dass die Gegenbuchung oben steht; sonst geht der ganze Vorgang zurück.
    if (delMethod === INVOICE_PURCHASE_OFFSET_METHOD) restorePurchaseOffsetForPayment(paymentId, { reason: opts?.offsetReason });
    // v0.8.101 S4 — eine Verrechnung mit einem Partnerguthaben: die Auszahlung per Verrechnung wird storniert, das Guthaben ist
    // wieder auszahlbar, die Verrechnung auf REVERSED. Prüft, dass die Gegenbuchung oben steht; sonst geht alles zurück.
    if (delMethod === 'partner_offset') restorePartnerOffsetForPayment(paymentId, { reason: opts?.offsetReason });

    // Slice 1 — die Auto-Card-Fee dieser Zahlung mit-stornieren, sonst bleibt eine
    // verwaiste CardFees-Expense (DR EXPENSES / CR CARD_CLEARING) stehen. Bei
    // created_at-Kollision (mehrere Karten-Fees gleichen Zeitstempels) bewusst NICHT
    // raten → ueberspringen + warnen (Geld-Leg keyt auf paymentId, bleibt korrekt).
    if (delMethod === 'card' && delCreatedAt) {
      const feeCountRow = query(
        `SELECT COUNT(*) AS n FROM expenses
         WHERE category = 'CardFees' AND related_module = 'invoice' AND related_entity_id = ?
           AND status != 'CANCELLED' AND created_at = ?`,
        [invoiceId, delCreatedAt]
      );
      const n = Number(feeCountRow[0]?.n || 0);
      if (n === 1) {
        reverseCardFees('invoice', invoiceId, delCreatedAt);
      } else if (n > 1) {
        console.warn(`[deletePayment] card-fee created_at collision on invoice ${invoiceId} — skipping card-fee reversal for deleted payment ${paymentId}`);
      }
    }

    get().loadInvoices();
  },
}));

/**
 * CENTRAL-UI-PARITY R1 — die gemeinsame Ladefunktion fuer Rechnungen samt ihren Zeilen.
 *
 * Ohne Zustandsspeicher, ohne `currentBranchId()`. Die Zeilen werden hier mitgelesen, weil eine
 * Rechnung ohne ihre Zeilen in keiner Ansicht etwas taugt — genau wie vorher.
 */
export function loadInvoicesFor(ctx: BusinessReadContext): { invoices: Invoice[] } {
  const rows = query('SELECT * FROM invoices WHERE branch_id = ? ORDER BY created_at DESC', [ctx.branchId]);
  // PURCHASE-EDIT D1 — die Einstandskorrekturen in EINER Abfrage je Ebene (die Liste bleibt eine Liste).
  const corrByInvoice = costCorrectionsByInvoice();
  const corrByLine = corrByInvoice.size > 0 ? costCorrectionsByLine() : new Map<string, number>();
  // MIXED-INVOICE P1c — die Überzahlung aus einer Korrektur: Rückzahlungsanspruch (samt Auszahlungen) oder Guthaben.
  const refundClaims = refundClaimsByInvoice(ctx.branchId);
  const editCredits = new Map(query(
    `SELECT id, source_id, amount, used_amount FROM customer_credits
      WHERE branch_id = ? AND source_type = 'invoice_edit' AND status IN ('OPEN', 'USED')`,
    [ctx.branchId],
  ).map((r) => [String(r.source_id), r]));
  // P1c — die retournierte Menge je Zeile (die Maske schützt sie und zeigt nur den Rest korrigierbar).
  const returnedByLine = new Map(query(
    `SELECT srl.invoice_line_id AS lid, COALESCE(SUM(srl.quantity), 0) AS q
       FROM sales_return_lines srl JOIN sales_returns sr ON sr.id = srl.return_id
      WHERE sr.branch_id = ? AND sr.status != 'REJECTED' AND srl.invoice_line_id IS NOT NULL
      GROUP BY srl.invoice_line_id`,
    [ctx.branchId],
  ).map((r) => [String(r.lid), Number(r.q) || 0]));
  const invoices = rows.map((r) => {
    const inv = rowToInvoice(r);
    const lineRows = query('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position', [inv.id]);
    inv.lines = lineRows.map(rowToLine);
    for (const l of inv.lines) { const q = returnedByLine.get(l.id); if (q) l.returnedQty = q; }
    const c = corrByInvoice.get(inv.id);
    if (c) {
      inv.costCorrection = c;
      for (const l of inv.lines) { const lc = corrByLine.get(l.id); if (lc) l.costCorrection = lc; }
    }
    const rc = refundClaims.get(inv.id);
    const ec = editCredits.get(inv.id);
    if (rc) {
      inv.editOverpay = { kind: 'refund', creditId: rc.creditId, amount: rc.amount, open: rc.open, paidOut: rc.paidOut, payouts: rc.payouts };
    } else if (ec) {
      const amount = Number(ec.amount) || 0;
      inv.editOverpay = { kind: 'credit', creditId: String(ec.id), amount,
        open: Math.max(0, Math.round((amount - (Number(ec.used_amount) || 0)) * 1000) / 1000), paidOut: 0, payouts: [] };
    }
    return inv;
  });
  return { invoices };
}
