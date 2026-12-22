// CENTRAL-C3H — die zwölf Lebenszyklus-Aktionen, die den normalen Betrieb erst vollständig
// machen: Auftrag (3), Kommission (2), Reparatur (5), Agenten-Transfer → Rechnung (2).
//
// C3G hat sie ausdrücklich als `B_DEFERRED` klassifiziert und nicht halb gebaut. Der Befund
// dort war unangenehm konkret: **`orders.convert_to_invoice` war freigegeben, aber das Tor
// davor nicht.** Ein zweiter Rechner konnte einen Auftrag anlegen und ihn umwandeln — aber nicht
// auf „angekommen" setzen, und ohne das gibt es keine abrechenbare Position. Der freigegebene
// Weg endete in einer Sackgasse. Genau diese Sackgassen macht dieser Schnitt zu.
//
// Was für alle zwölf gilt — dieselben Zusagen wie in C3E/C3F/C3G:
//
//  1. **Es wird nichts nachgebaut.** Jede Operation ruft die Funktion, die auch der Mensch am
//     Primary auslöst. Lieferanten-Verbindlichkeiten, Kapitalisierung auf den Artikel,
//     Steuerschema, Nummernkreise, Bestandswirkung, Auszahlungsmodell, Guthaben aus
//     Überzahlung: alles bleibt dort.
//  2. **Kein freier Zielzustand.** Weder `orders.update_status` noch `repairs.update_status`
//     nimmt einen beliebigen Status entgegen. Beide fragen dieselbe geteilte Ableitung, die
//     auch die Bildschirme des Primary benutzen (`order-status-flow`, `repair-status-flow`) —
//     ein Sprung von „bestellt" direkt auf „abgeschlossen" überspränge die Stufe, an der die
//     Verbindlichkeiten gebucht werden.
//  3. **Der Store liest seine EIGENE Liste.** `updateStatus` (beide), `recordSale`,
//     `markReturned`, `createCombinedRepairInvoice`, `updateRepairLine`, `cancelRepairLine` und
//     beide Umwandlungen schlagen ihren Vorgang in der geladenen Liste ihres Stores nach. Ohne
//     ein `loadX()` davor täten sie STILL nichts. Dieselbe Fehlerklasse hat in C3G die
//     Forderung aus einem Agentenverkauf verschluckt; sie wird hier nicht wiederholt.
//  4. **Ändern braucht die gesehene FASSUNG**, verglichen INNERHALB der Transaktion.

import { OPEN_DEPOSIT_TOTAL_SQL } from '@/core/orders/order-deposit-sql';
import { query } from '@/core/db/helpers';
import { REPAIR_WORK_TYPES } from '@/core/models/types';
import { CARD_BRANDS, CardFeeNotConfigured, type CardBrand } from '@/core/finance/card-fees';
import { nextOrderStatus, isAllowedOrderAdvance } from '@/core/orders/order-status-flow';
import { repairStatusTargetsOfRow as statusTargetsOfRow } from '@/core/repairs/repair-transition-row';
import { RepairActionRejected, isRepairTaxScheme, repairInvoiceBlocker } from '@/core/repairs/repair-rules';
import { REPAIR_LINE_COST_MESSAGE, repairLineCostIssue } from '@/core/repairs/repair-work-source';
import {
  TRANSFER_TAX_SCHEMES, TransferActionRejected, transferConvertBlocker, type TransferBillTo, type TransferCollectionChoice,
  type TransferTaxScheme, type TransferTaxSchemes,
} from '@/core/agents/transfer-rules';
import { convertTransferInHouse, convertTransfersInHouse, type TransferConversion } from '@/core/agents/transfer-house';
import { VatPeriodFiled } from '@/core/tax/vat-period-lock';
import { assertHouseBranch } from './remote-create-support';
import {
  ConsignmentActionRejected, MAX_SALE_ITEMS, isConsignmentSaleTaxScheme, isConsignorPurchaseTaxScheme,
  type ConsignmentSaleTaxScheme, type ConsignorPurchaseTaxScheme,
} from '@/core/consignment/consignment-finance';
import { createMixedInvoiceInHouse, recordConsignmentSalesInHouse, type ConsignmentsSold } from '@/core/consignment/consignment-finance-house';
// MIXED-INVOICE P3 — die eigenen Zeilen der gemischten Rechnung: dieselbe Prüfung und Ableitung wie `invoices.create`.
import { InvoicePayloadError, asDomainVerdict, buildInvoiceLines, parseInvoicePayload } from './invoice-command';
import { invoiceCreatePayments, type InvoiceCreatePayment } from '@/core/invoices/invoice-create-house';
import { InvoiceActionRejected } from '@/core/invoices/invoice-cancel';
import { useOrderStore } from '@/stores/orderStore';
import { useOrderPaymentStore } from '@/stores/orderPaymentStore';
import { useConsignmentStore } from '@/stores/consignmentStore';
import { useRepairStore } from '@/stores/repairStore';
import { changeRepairLineCostDateInHouse } from '@/core/repairs/repair-cost-booking';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useProductStore } from '@/stores/productStore';
import { watchLedgerPosts } from '@/core/ledger/posting';
import {
  CommandNotEvaluated, CommandRejected, runRemoteCommand, type CommandOutcome, type EngineDeps,
} from './mutation-engine';
import { GoldRejected } from '@/core/gold/gold-settle';
import type { CommandIdentity } from './command-ledger';
import { registerCommand, type CommandActor } from './command-registry';
import {
  FinancialPayloadError, assertRevision, execFinancial, expectedRevisionOf,
  invoiceState, isPlain, onlyKnownFields, optString, optText, positive, reqString,
} from './financial-commands';
import type { OrderStatus, RepairStatus, RepairTaxScheme } from '@/core/models/types';

import { consignmentReturnBlocker, consignmentReturnMessage } from '@/core/consignment/consignment-return';
import { readCollection, plannedForCustomer } from '@/core/agents/agent-share';

export const OP_ORDERS_UPDATE_STATUS = 'orders.update_status';
export const OP_ORDERS_ADD_PAYMENT = 'orders.add_payment';
export const OP_ORDERS_DELETE_PAYMENT = 'orders.delete_payment';
export const OP_CONSIGNMENTS_RECORD_SALE = 'consignments.record_sale';
export const OP_CONSIGNMENTS_MARK_RETURNED = 'consignments.mark_returned';
export const OP_REPAIRS_UPDATE_STATUS = 'repairs.update_status';
export const OP_REPAIRS_CREATE_INVOICE = 'repairs.create_invoice';
export const OP_REPAIRS_ADD_LINE = 'repairs.add_line';
export const OP_REPAIRS_UPDATE_LINE = 'repairs.update_line';
export const OP_REPAIRS_CANCEL_LINE = 'repairs.cancel_line';
export const OP_TRANSFERS_CONVERT_TO_INVOICE = 'transfers.convert_to_invoice';
export const OP_TRANSFERS_CONVERT_MANY_TO_INVOICE = 'transfers.convert_many_to_invoice';

/** Die zwölf Namen dieses Schnitts — dieselbe Liste kennt auch Rust. */
export const C3H_LIFECYCLE_MUTATIONS = [
  OP_ORDERS_UPDATE_STATUS, OP_ORDERS_ADD_PAYMENT, OP_ORDERS_DELETE_PAYMENT,
  OP_CONSIGNMENTS_RECORD_SALE, OP_CONSIGNMENTS_MARK_RETURNED,
  OP_REPAIRS_UPDATE_STATUS, OP_REPAIRS_CREATE_INVOICE,
  OP_REPAIRS_ADD_LINE, OP_REPAIRS_UPDATE_LINE, OP_REPAIRS_CANCEL_LINE,
  OP_TRANSFERS_CONVERT_TO_INVOICE, OP_TRANSFERS_CONVERT_MANY_TO_INVOICE,
] as const;

const n = (v: unknown): number => Number(v ?? 0);
const s = (v: unknown): string => String(v ?? '');

// ══ AUFTRAG ═══════════════════════════════════════════════════════════════

/** Der Auftragszustand, wie ihn auch der Lesebefehl zeigt — vom Primary gerechnet. */
export function orderState(id: string): Record<string, unknown> {
  const r = query(
    'SELECT id, order_number, status, agreed_price, deposit_amount, remaining_amount, fully_paid, '
    + 'invoice_id, revision FROM orders WHERE id = ?', [id],
  )[0];
  const paid = query(
    OPEN_DEPOSIT_TOTAL_SQL.replace(' AS t ', ' AS s '), // CUSTOM-ORDER K2 — offen = nicht angerechnet
    [id],
  )[0];
  return {
    orderId: id,
    orderNumber: s(r?.order_number),
    status: s(r?.status),
    agreedPrice: n(r?.agreed_price),
    depositAmount: n(r?.deposit_amount),
    remainingAmount: n(r?.remaining_amount),
    fullyPaid: Number(r?.fully_paid ?? 0) === 1,
    paidAmount: n(paid?.s),
    invoiceId: s(r?.invoice_id),
    // Was als nächstes ginge — dieselbe Ableitung, die auch der Bildschirm benutzt.
    nextStatus: nextOrderStatus(s(r?.status)) ?? '',
    revision: n(r?.revision),
  };
}

function liveOrder(id: string, branchId: string): Record<string, unknown> {
  const o = query('SELECT id, status, customer_id, invoice_id FROM orders WHERE id = ? AND branch_id = ?', [id, branchId])[0];
  if (!o) throw new CommandRejected('ORDER_NOT_FOUND', 'no such order in this branch');
  if (s(o.status) === 'cancelled') {
    throw new CommandRejected('ORDER_CANCELLED', 'a cancelled order takes no further action');
  }
  return o;
}

// ── 1) Den Auftrag weiterschalten ─────────────────────────────────────────

export interface UpdateOrderStatusRequest {
  orderId: string;
  status: OrderStatus;
  expectedRevision: number;
}

/**
 * Der Zielzustand ist ein WUNSCH, und er wird gegen den echten Weg geprüft — nicht gesetzt.
 * `cancelled` steht bewusst nicht auf der Liste: ein Auftrag wird nicht weitergeschaltet,
 * sondern storniert, und dabei geht Geld zurück oder verfällt. Das ist eine eigene Entscheidung
 * mit eigener Oberfläche (`cancelOrderWithMoney`), und sie bleibt am Primary.
 */
export function parseUpdateOrderStatus(raw: unknown): UpdateOrderStatusRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['orderId', 'status', 'expectedRevision']);
  const status = s(raw.status);
  if (status === '') throw new FinancialPayloadError('status is required');
  if (status === 'cancelled') {
    throw new FinancialPayloadError(
      'cancelling an order moves money — it is done on the primary, not from here');
  }
  return {
    orderId: reqString(raw.orderId, 'orderId'),
    status: status as OrderStatus,
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
}

export function runUpdateOrderStatus(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseUpdateOrderStatus(raw);
  return runRemoteCommand(deps, identity, () => {
    const o = liveOrder(req.orderId, identity.branchId);
    if (!isAllowedOrderAdvance(s(o.status), req.status)) {
      throw new CommandRejected('ORDER_TRANSITION_NOT_ALLOWED',
        `an order at "${s(o.status)}" does not go to "${req.status}" — the next step is `
        + `"${nextOrderStatus(s(o.status)) ?? '(none)'}"`);
    }
    assertRevision('orders', req.orderId, req.expectedRevision, 'ORDER_NOT_FOUND');
    const os = useOrderStore.getState();
    os.loadOrders();
    // Der Weg des Hauses: Positionen mitziehen, Wareneingang datieren und — an genau dieser
    // Stufe — die Lieferanten-Verbindlichkeiten der angekommenen Positionen buchen.
    // CUSTOM-ORDER K1 — eine dabei gescheiterte Buchung kippt den ganzen Befehl (vorher still geschluckt).
    const check = watchLedgerPosts('orders.update_status');
    os.updateStatus(req.orderId, req.status);
    check();
    const after = orderState(req.orderId);
    if (s(after.status) !== req.status) {
      throw new CommandNotEvaluated('ORDER_STATUS_NOT_APPLIED', `status is ${s(after.status)}`);
    }
    useProductStore.getState().loadProducts();
    return after;
  });
}

// ── 2) Eine Anzahlung buchen ──────────────────────────────────────────────

const ORDER_PAYMENT_METHODS = ['cash', 'card', 'bank', 'benefit', 'other'] as const;

export interface AddOrderPaymentRequest {
  orderId: string;
  amount: number;
  method: typeof ORDER_PAYMENT_METHODS[number];
  expectedRevision: number;
  paidAt?: string;
  reference?: string;
  note?: string;
  /** R5A — die Kartenart des Menschen. Die Gebuehr rechnet daraus das Haus, nicht der Client. */
  cardBrand?: CardBrand;
}

export function parseAddOrderPayment(raw: unknown): AddOrderPaymentRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  // R5A — `cardBrand` fehlte hier, und das war Geld: die Kartengebuehr haengt daran
  // (Amex 2,5 % gegen 2,2 %). Ohne das Feld buchte eine Amex-Zahlung vom zweiten Rechner die
  // Gebuehr des normalen Satzes. Gerechnet wird sie weiterhin ausschliesslich im Haus
  // (`bookCardFee` in `addPayment`); hier reist nur die Angabe des Menschen mit.
  onlyKnownFields(raw, ['orderId', 'amount', 'method', 'expectedRevision', 'paidAt', 'reference', 'note', 'cardBrand']);
  const method = s(raw.method);
  if (!(ORDER_PAYMENT_METHODS as readonly string[]).includes(method)) {
    throw new FinancialPayloadError(`unknown payment method: ${method || '(none)'}`);
  }
  const out: AddOrderPaymentRequest = {
    orderId: reqString(raw.orderId, 'orderId'),
    amount: positive(raw.amount, 'amount'),
    method: method as AddOrderPaymentRequest['method'],
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
  out.paidAt = optString(raw.paidAt, 'paidAt');
  out.reference = optString(raw.reference, 'reference');
  out.note = optString(raw.note, 'note');
  if (raw.cardBrand !== undefined && raw.cardBrand !== null) {
    // Dieselbe Liste, die auch die Gebuehrenrechnung des Hauses kennt — keine zweite daneben.
    const b = s(raw.cardBrand);
    if (!(CARD_BRANDS as readonly string[]).includes(b)) {
      throw new FinancialPayloadError(`unknown card brand: ${b}`);
    }
    out.cardBrand = b as CardBrand;
  }
  return out;
}

/** Die Urteile, die der Zahlungsweg eines Auftrags wirklich fällt. */
const ORDER_PAY_VERDICTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/already been \(partially\) redeemed|already redeemed/i, 'ORDER_CREDIT_ALREADY_USED'],
  [/positive number/i, 'INVALID_AMOUNT'],
];

function asVerdict(err: unknown, table: ReadonlyArray<readonly [RegExp, string]>): CommandRejected | null {
  const msg = err instanceof Error ? err.message : String(err);
  for (const [pattern, code] of table) if (pattern.test(msg)) return new CommandRejected(code, msg);
  return null;
}

export function runAddOrderPayment(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseAddOrderPayment(raw);
  return runRemoteCommand(deps, identity, () => {
    const o = liveOrder(req.orderId, identity.branchId);
    if (s(o.invoice_id) !== '') {
      // Nach der Umwandlung lebt das Geld in der Rechnung. Eine weitere Anzahlung hier wäre
      // ein zweiter Topf für denselben Vorgang.
      throw new CommandRejected('ORDER_ALREADY_INVOICED',
        'this order is already invoiced — payments go to the invoice now');
    }
    assertRevision('orders', req.orderId, req.expectedRevision, 'ORDER_NOT_FOUND');
    const before = n(orderState(req.orderId).paidAmount);
    const ops = useOrderPaymentStore.getState();
    ops.loadPayments(req.orderId);
    let created: { id: string };
    try {
      // Der Weg des Hauses: buchen, den Auftragssaldo neu ableiten, ins Buch stellen,
      // Kartengebühr rechnen und einen Überschuss über den vereinbarten Preis in Guthaben
      // umwidmen. Nichts davon wird hier gerechnet.
      created = ops.addPayment({
        orderId: req.orderId,
        amount: req.amount,
        method: req.method,
        cardBrand: req.cardBrand,
        paidAt: req.paidAt || new Date().toISOString().split('T')[0],
        reference: req.reference,
        note: req.note,
      });
    } catch (err) {
      // v0.8.87 — Debitzahlung ohne gespeicherten Satz.
      if (err instanceof CardFeeNotConfigured) throw new CommandRejected(err.code, err.message);
      const verdict = asVerdict(err, ORDER_PAY_VERDICTS);
      if (verdict) throw verdict;
      throw err;
    }
    const after = orderState(req.orderId);
    if (n(after.paidAmount) <= before) {
      throw new CommandNotEvaluated('ORDER_PAYMENT_NOT_APPLIED', 'nothing was booked');
    }
    useOrderStore.getState().loadOrders();
    return { ...after, paymentId: created.id, appliedAmount: n(after.paidAmount) - before };
  });
}

// ── 3) Eine Anzahlung zurücknehmen ────────────────────────────────────────

export interface DeleteOrderPaymentRequest {
  orderId: string;
  paymentId: string;
  expectedRevision: number;
}

export function parseDeleteOrderPayment(raw: unknown): DeleteOrderPaymentRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['orderId', 'paymentId', 'expectedRevision']);
  return {
    orderId: reqString(raw.orderId, 'orderId'),
    paymentId: reqString(raw.paymentId, 'paymentId'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
}

export function runDeleteOrderPayment(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseDeleteOrderPayment(raw);
  return runRemoteCommand(deps, identity, () => {
    liveOrder(req.orderId, identity.branchId);
    const p = query('SELECT id, order_id, converted_to_invoice FROM order_payments WHERE id = ?', [req.paymentId])[0];
    if (!p) throw new CommandRejected('PAYMENT_NOT_FOUND', 'no such order payment');
    if (s(p.order_id) !== req.orderId) {
      throw new CommandRejected('PAYMENT_NOT_ON_ORDER', 'this payment belongs to another order');
    }
    if (Number(p.converted_to_invoice ?? 0) === 1
      || query(`SELECT 1 FROM order_deposit_applications WHERE order_payment_id = ? AND status = 'ACTIVE' LIMIT 1`, [req.paymentId]).length > 0) {
      // Eine übergegangene Anzahlung gehört zur Rechnung. Sie hier zu löschen risse das Geld
      // aus einem Beleg, der es schon ausweist.
      throw new CommandRejected('PAYMENT_ALREADY_CONVERTED',
        'this deposit already moved to the invoice — correct it there');
    }
    assertRevision('orders', req.orderId, req.expectedRevision, 'ORDER_NOT_FOUND');
    const ops = useOrderPaymentStore.getState();
    ops.loadPayments(req.orderId);
    try {
      ops.deletePayment(req.paymentId, req.orderId);
    } catch (err) {
      const verdict = asVerdict(err, ORDER_PAY_VERDICTS);
      if (verdict) throw verdict;
      throw err;
    }
    if (query('SELECT id FROM order_payments WHERE id = ?', [req.paymentId])[0]) {
      throw new CommandNotEvaluated('PAYMENT_DELETE_INCOMPLETE', 'the payment is still there');
    }
    useOrderStore.getState().loadOrders();
    return { ...orderState(req.orderId), deletedPaymentId: req.paymentId };
  });
}

// ══ KOMMISSION ════════════════════════════════════════════════════════════

export function consignmentState(id: string): Record<string, unknown> {
  const r = query(
    'SELECT id, consignment_number, status, sale_price, commission_amount, payout_amount, '
    + 'payout_paid_amount, payout_status, invoice_id, product_id, revision FROM consignments WHERE id = ?', [id],
  )[0];
  const target = n(r?.payout_amount);
  const paid = n(r?.payout_paid_amount);
  return {
    consignmentId: id,
    consignmentNumber: s(r?.consignment_number),
    status: s(r?.status),
    salePrice: n(r?.sale_price),
    commissionAmount: n(r?.commission_amount),
    payoutAmount: target,
    payoutPaidAmount: paid,
    payoutOpenAmount: Math.max(0, target - paid),
    payoutStatus: s(r?.payout_status),
    invoiceId: s(r?.invoice_id),
    revision: n(r?.revision),
  };
}

// ── 4) Den Verkauf melden ─────────────────────────────────────────────────

export interface RecordSaleRequest {
  consignmentId: string;
  buyerId: string;
  salePrice: number;
  expectedRevision: number;
  saleDate?: string;
  notes?: string;
  acknowledgeShortfall?: boolean;
  /** MIXED-INVOICE E7 (Owner A) — Einzelrumpf (Handy): Bestätigung des negativen LATAIF-Ergebnisses unter VAT 10 %. */
  acknowledgeVatShortfall?: boolean;
  specialMark: boolean;
  /** MIXED-INVOICE P2 (D4) — Einzelrumpf: Steuerart der Rechnungszeile; fehlt = die des Artikels (sonst MARGIN). */
  taxScheme?: ConsignmentSaleTaxScheme;
  /** MIXED-INVOICE P2 (D2) — Einzelrumpf: Einkaufs-VAT des Einlieferers (ohne VAT / VAT 10 %); Pflicht (sonst CONSIGNOR_VAT_REQUIRED). */
  consignorTaxScheme?: ConsignorPurchaseTaxScheme;
  /**
   * CONSIGNMENT MULTI-SALE — der gemeinsame Verkauf: je Artikel Kommission, gesehene Fassung, Preis und Bestätigung.
   * Gesetzt, wenn der Rumpf `items` trägt; dann sind `consignmentId`/`salePrice`/`expectedRevision` die des ersten.
   */
  items?: Array<{
    consignmentId: string; expectedRevision: number; salePrice: number; acknowledgeShortfall: boolean;
    taxScheme?: ConsignmentSaleTaxScheme; consignorTaxScheme?: ConsignorPurchaseTaxScheme;
    /** MIXED-INVOICE E7 (Owner A) — Bestätigung des negativen LATAIF-Ergebnisses unter VAT 10 % (jeder Verkauf). */
    acknowledgeVatShortfall?: boolean;
  }>;
  /** CONSIGNMENT MULTI-SALE (D5) — Zahlungen beim Verkauf, dieselben Zeilen wie bei `invoices.create`. */
  payments?: InvoiceCreatePayment[];
  /**
   * MIXED-INVOICE P3 — die gemischte Rechnung aus der Maske „Direct Sale": die eigenen Zeilen als ABSICHT, geprüft wie
   * bei `invoices.create` (Einstand, Los und Steuer rechnet der Primary). Gesetzt (auch leer) = der gemischte Weg:
   * Rolle ADMIN/MANAGER im Haus, E7 je Kommissionszeile, Notiz und Mitarbeiter der Rechnung.
   */
  ownLines?: ReturnType<typeof parseInvoicePayload>['lines'];
  /** MIXED-INVOICE P3 — der Mitarbeiter der Rechnung (nur mit `ownLines`). */
  staffId?: string;
}

/**
 * R5F — `specialMark` ist jetzt eine Eingabe: „Record Sale" fragt im Nummerndialog IMMER nach dem
 * Belegkreis der entstehenden Rechnung, und der Mensch am zweiten Rechner wählt dasselbe. Was daraus
 * folgt (Kreis der Rechnung, Nummer beim Abschluss), entscheidet weiter `createDirectInvoice`.
 */
export function parseRecordSale(raw: unknown): RecordSaleRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  // CONSIGNMENT MULTI-SALE — der gemeinsame Verkauf (`items`) neben dem bisherigen Einzelrumpf; nie beides.
  if (raw.items !== undefined) return parseRecordSales(raw);
  onlyKnownFields(raw, ['consignmentId', 'buyerId', 'salePrice', 'expectedRevision', 'saleDate', 'notes', 'acknowledgeShortfall', 'acknowledgeVatShortfall', 'specialMark', 'payments', 'taxScheme', 'consignorTaxScheme']);
  if (raw.specialMark !== undefined && typeof raw.specialMark !== 'boolean') {
    throw new FinancialPayloadError('specialMark is yes or no');
  }
  if (raw.acknowledgeVatShortfall !== undefined && typeof raw.acknowledgeVatShortfall !== 'boolean') {
    throw new FinancialPayloadError('acknowledgeVatShortfall is yes or no');
  }
  // MIXED-INVOICE P2 (D2/D4) — auch der Einzelrumpf (Telefon) nennt die Steuerart der Rechnungszeile und die
  // Einkaufs-VAT des Einlieferers; dieselben Werte und Prüfungen wie je Artikel im gemeinsamen Verkauf.
  if (raw.taxScheme !== undefined && !isConsignmentSaleTaxScheme(raw.taxScheme)) {
    throw new FinancialPayloadError('taxScheme must be MARGIN, VAT_10 or ZERO');
  }
  if (raw.consignorTaxScheme !== undefined && !isConsignorPurchaseTaxScheme(raw.consignorTaxScheme)) {
    throw new FinancialPayloadError('consignorTaxScheme must be ZERO or VAT_10');
  }
  const out: RecordSaleRequest = {
    consignmentId: reqString(raw.consignmentId, 'consignmentId'),
    buyerId: reqString(raw.buyerId, 'buyerId'),
    salePrice: positive(raw.salePrice, 'salePrice'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
    specialMark: raw.specialMark === true,
    ...(raw.taxScheme !== undefined ? { taxScheme: raw.taxScheme as ConsignmentSaleTaxScheme } : {}),
    ...(raw.consignorTaxScheme !== undefined ? { consignorTaxScheme: raw.consignorTaxScheme as ConsignorPurchaseTaxScheme } : {}),
  };
  out.saleDate = optString(raw.saleDate, 'saleDate');
  out.notes = optText(raw.notes, 'notes');
  // Dieselbe Bedeutung wie am Bildschirm: ein Verkauf unter dem Boden des Einlieferers
  // erzeugt einen Verlust und braucht eine ausdrückliche Bestätigung. Sie bestätigt genau das.
  out.acknowledgeShortfall = raw.acknowledgeShortfall === true;
  // MIXED-INVOICE E7 (Owner A) — ebenso: ein negatives LATAIF-Ergebnis unter VAT 10 % bestätigt der Mensch ausdrücklich.
  if (raw.acknowledgeVatShortfall === true) out.acknowledgeVatShortfall = true;
  const payments = parseSalePayments(raw.payments);
  if (payments) out.payments = payments;
  return out;
}

/** CONSIGNMENT MULTI-SALE (D5) — die Zahlungszeilen nach derselben Regel wie bei `invoices.create` (rein, ohne Datenbank). */
function parseSalePayments(raw: unknown): InvoiceCreatePayment[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new FinancialPayloadError('payments must be a list');
  raw.forEach((p, i) => {
    if (!isPlain(p)) throw new FinancialPayloadError(`payment ${i + 1} must be an object`);
    onlyKnownFields(p, ['amount', 'method', 'cardBrand', 'paidDate']);
  });
  try {
    return invoiceCreatePayments({ payments: raw });
  } catch (err) {
    if (err instanceof InvoiceActionRejected) throw new FinancialPayloadError(err.message);
    throw err;
  }
}

/** CONSIGNMENT MULTI-SALE — der Rumpf des gemeinsamen Verkaufs: `items` (je Artikel mit seiner Fassung), Käufer, Tag, Zahlungen. */
function parseRecordSales(raw: Record<string, unknown>): RecordSaleRequest {
  // MIXED-INVOICE P3 — `ownLines` macht daraus die gemischte Rechnung; nur dann gibt es einen Mitarbeiter. E7 (Owner A)
  // gilt je Artikel bei JEDEM Verkauf.
  const gemischt = raw.ownLines !== undefined;
  onlyKnownFields(raw, ['items', 'buyerId', 'saleDate', 'notes', 'specialMark', 'payments', ...(gemischt ? ['ownLines', 'staffId'] : [])]);
  if (raw.specialMark !== undefined && typeof raw.specialMark !== 'boolean') {
    throw new FinancialPayloadError('specialMark is yes or no');
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) throw new FinancialPayloadError('items must be a non-empty list');
  if (raw.items.length > MAX_SALE_ITEMS) throw new FinancialPayloadError(`at most ${MAX_SALE_ITEMS} items in one sale`);
  const items = raw.items.map((it, i) => {
    if (!isPlain(it)) throw new FinancialPayloadError(`item ${i + 1} must be an object`);
    onlyKnownFields(it, ['consignmentId', 'expectedRevision', 'salePrice', 'acknowledgeShortfall', 'acknowledgeVatShortfall', 'taxScheme', 'consignorTaxScheme']);
    if (it.acknowledgeVatShortfall !== undefined && typeof it.acknowledgeVatShortfall !== 'boolean') {
      throw new FinancialPayloadError(`item ${i + 1} acknowledgeVatShortfall is yes or no`);
    }
    if (it.taxScheme !== undefined && !isConsignmentSaleTaxScheme(it.taxScheme)) {
      throw new FinancialPayloadError(`item ${i + 1} taxScheme must be MARGIN, VAT_10 or ZERO`);
    }
    if (it.consignorTaxScheme !== undefined && !isConsignorPurchaseTaxScheme(it.consignorTaxScheme)) {
      throw new FinancialPayloadError(`item ${i + 1} consignorTaxScheme must be ZERO or VAT_10`);
    }
    return {
      consignmentId: reqString(it.consignmentId, `item ${i + 1} consignmentId`),
      expectedRevision: expectedRevisionOf(it.expectedRevision),
      salePrice: positive(it.salePrice, `item ${i + 1} salePrice`),
      acknowledgeShortfall: it.acknowledgeShortfall === true,
      ...(it.taxScheme !== undefined ? { taxScheme: it.taxScheme as ConsignmentSaleTaxScheme } : {}),
      ...(it.consignorTaxScheme !== undefined ? { consignorTaxScheme: it.consignorTaxScheme as ConsignorPurchaseTaxScheme } : {}),
      ...(it.acknowledgeVatShortfall === true ? { acknowledgeVatShortfall: true } : {}),
    };
  });
  if (new Set(items.map((it) => it.consignmentId)).size !== items.length) {
    throw new FinancialPayloadError('the same consignment is listed twice');
  }
  const out: RecordSaleRequest = {
    consignmentId: items[0].consignmentId,
    buyerId: reqString(raw.buyerId, 'buyerId'),
    salePrice: items[0].salePrice,
    expectedRevision: items[0].expectedRevision,
    acknowledgeShortfall: items[0].acknowledgeShortfall,
    specialMark: raw.specialMark === true,
    items,
  };
  out.saleDate = optString(raw.saleDate, 'saleDate');
  out.notes = optText(raw.notes, 'notes');
  const payments = parseSalePayments(raw.payments);
  if (payments) out.payments = payments;
  if (gemischt) {
    if (!Array.isArray(raw.ownLines)) throw new FinancialPayloadError('ownLines must be a list');
    // Dieselbe strenge Prüfung wie `invoices.create` (verbotene und unbekannte Felder, Menge, Preis, Steuerart, Bulk).
    try {
      out.ownLines = raw.ownLines.length === 0 ? [] : parseInvoicePayload({ customerId: out.buyerId, lines: raw.ownLines }).lines;
    } catch (err) {
      if (err instanceof InvoicePayloadError) throw new FinancialPayloadError(`ownLines: ${err.message}`);
      throw err;
    }
    if (raw.staffId !== undefined) out.staffId = reqString(raw.staffId, 'staffId');
  }
  return out;
}

export function runRecordSale(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseRecordSale(raw);
  // CONSIGNMENT MULTI-SALE — ohne `items` der Einzelrumpf als ein Artikel; dieselbe Hausfolge für beide.
  const items = req.items ?? [{
    consignmentId: req.consignmentId, expectedRevision: req.expectedRevision, salePrice: req.salePrice,
    acknowledgeShortfall: req.acknowledgeShortfall === true,
    ...(req.acknowledgeVatShortfall ? { acknowledgeVatShortfall: true } : {}),
    ...(req.taxScheme ? { taxScheme: req.taxScheme } : {}),
    ...(req.consignorTaxScheme ? { consignorTaxScheme: req.consignorTaxScheme } : {}),
  }];
  return runRemoteCommand(deps, identity, () => {
    // MIXED-INVOICE P2 (D2) — jeder neue Einkauf beim Einlieferer braucht die ausdrücklich gewählte Einkaufs-VAT
    // (ohne VAT / VAT 10 %); still „ohne VAT" anzunehmen wäre eine unbegründete Einstufung. Ein älterer Rumpf ohne
    // diese Wahl (alte Handy-Seite) bucht NICHTS und bekommt ein klares Nein — neu laden, wählen, erneut senden.
    if (items.some((it) => !('consignorTaxScheme' in it && it.consignorTaxScheme))) {
      throw new CommandRejected('CONSIGNOR_VAT_REQUIRED',
        "choose the VAT of the consignor's purchase — no VAT or VAT 10 % (reload the page if this choice is missing)");
    }
    let result: ConsignmentsSold;
    const fassungen = (): void => {
      for (const it of items) assertRevision('consignments', it.consignmentId, it.expectedRevision, 'CONSIGNMENT_NOT_FOUND');
    };
    try {
      if (req.ownLines !== undefined) {
        // MIXED-INVOICE P3 — die gemischte Rechnung: die eigenen Zeilen rechnet der Primary aus der Absicht (wie
        // `invoices.create`; beim Anlegen gibt es keine gespeicherte Zeile), dann DIESELBE Hausfolge wie am Primary —
        // Rolle des geprüften Absenders, E7, Fassung jeder Kommission als letzter Wächter.
        const ownLines = buildInvoiceLines(req.ownLines.map((l) => ({ ...l, lineId: undefined, splitOf: undefined })));
        result = createMixedInvoiceInHouse({
          customerId: req.buyerId,
          ownLines,
          items: items.map((it) => ({
            consignmentId: it.consignmentId, salePrice: it.salePrice, acknowledgeShortfall: it.acknowledgeShortfall,
            ...('taxScheme' in it && it.taxScheme ? { taxScheme: it.taxScheme } : {}),
            ...('consignorTaxScheme' in it && it.consignorTaxScheme ? { consignorTaxScheme: it.consignorTaxScheme } : {}),
            ...('acknowledgeVatShortfall' in it && it.acknowledgeVatShortfall ? { acknowledgeVatShortfall: true } : {}),
          })),
          issuedDate: req.saleDate, notes: req.notes, specialMark: req.specialMark,
          ...(req.staffId ? { staffId: req.staffId } : {}),
          ...(req.payments ? { payments: req.payments } : {}),
        }, identity.branchId, { userId: identity.userId, role: (identity as CommandIdentity & { role?: string }).role }, fassungen);
      } else {
        // R5F — dieselbe Folge wie „Record Sale" am Primary: Einkauf beim Einlieferer (damit ein Los
        // entsteht), Rechnung an den Käufer im gewählten Kreis, bei Unterdeckung die Verlust-Ausgabe,
        // Status und Menge — in DIESER Transaktion. Die gesehene Fassung JEDER Kommission ist der letzte Wächter.
        result = recordConsignmentSalesInHouse({
          items: items.map((it) => ({
            consignmentId: it.consignmentId, salePrice: it.salePrice, acknowledgeShortfall: it.acknowledgeShortfall,
            ...('taxScheme' in it && it.taxScheme ? { taxScheme: it.taxScheme } : {}),
            ...('consignorTaxScheme' in it && it.consignorTaxScheme ? { consignorTaxScheme: it.consignorTaxScheme } : {}),
            ...('acknowledgeVatShortfall' in it && it.acknowledgeVatShortfall ? { acknowledgeVatShortfall: true } : {}),
          })),
          buyerId: req.buyerId, saleDate: req.saleDate, notes: req.notes, specialMark: req.specialMark,
          ...(req.payments ? { payments: req.payments } : {}),
        }, identity.branchId, fassungen);
      }
    } catch (e) {
      if (e instanceof ConsignmentActionRejected) throw new CommandRejected(e.code, e.message);
      if (e instanceof InvoiceActionRejected) throw new CommandRejected(e.code, e.message);
      // Ein unbrauchbarer Rumpf einer eigenen Zeile (fremdes Los, unbekannter Artikel) ist eine Antwort, kein Urteil.
      if (e instanceof InvoicePayloadError) throw new FinancialPayloadError(`ownLines: ${e.message}`);
      // Ein eigenes Stück nicht mehr auf Lager / beim Agenten — dasselbe fachliche Nein wie bei `invoices.create`.
      const verdict = asDomainVerdict(e);
      if (verdict) throw verdict;
      throw e;
    }
    const states = items.map((it) => consignmentState(it.consignmentId));
    const offen = states.find((st) => s(st.status) !== 'sold');
    if (offen) {
      throw new CommandNotEvaluated('SALE_NOT_APPLIED', `status is ${s(offen.status)}`);
    }
    useProductStore.getState().loadProducts();
    const first = result.items[0];
    return {
      ...states[0],
      invoiceId: result.invoiceId,
      purchaseId: first.purchaseId,
      consignorLossAmount: first.consignorLossAmount,
      invoice: invoiceState(result.invoiceId),
      ...(req.items ? {
        consignments: states,
        purchaseIds: result.items.map((it) => it.purchaseId),
      } : {}),
      ...(result.paymentIds.length > 0 ? { paymentIds: result.paymentIds } : {}),
    };
  });
}

// ── 5) Unverkauft zurück an den Einlieferer ───────────────────────────────

export interface MarkConsignmentReturnedRequest {
  consignmentId: string;
  expectedRevision: number;
}

export function parseMarkConsignmentReturned(raw: unknown): MarkConsignmentReturnedRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['consignmentId', 'expectedRevision']);
  return {
    consignmentId: reqString(raw.consignmentId, 'consignmentId'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
}

export function runMarkConsignmentReturned(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseMarkConsignmentReturned(raw);
  return runRemoteCommand(deps, identity, () => {
    const con = query('SELECT id, status FROM consignments WHERE id = ? AND branch_id = ?',
      [req.consignmentId, identity.branchId])[0];
    if (!con) throw new CommandRejected('CONSIGNMENT_NOT_FOUND', 'no such consignment in this branch');
    // Nur die UNVERKAUFTE Ware geht so zurück. Eine Rückgabe NACH dem Verkauf ist ein anderer
    // Vorgang mit Gutschrift und Storno (`markReturnedAfterSale`) — in C3G als Klasse C am
    // Primary geblieben, und daran ändert dieser Schnitt nichts.
    // R6B — dieselbe Regel wie der lokale Weg aller drei Einstiege (core/consignment/consignment-return).
    const nichtRueckgabe = consignmentReturnBlocker(con.status);
    if (nichtRueckgabe) throw new CommandRejected(nichtRueckgabe, consignmentReturnMessage(con.status));
    assertRevision('consignments', req.consignmentId, req.expectedRevision, 'CONSIGNMENT_NOT_FOUND');
    useConsignmentStore.getState().loadConsignments();
    useConsignmentStore.getState().markReturned(req.consignmentId);
    const after = consignmentState(req.consignmentId);
    if (s(after.status) !== 'returned') {
      throw new CommandNotEvaluated('RETURN_NOT_APPLIED', `status is ${s(after.status)}`);
    }
    useProductStore.getState().loadProducts();
    const prod = query('SELECT stock_status FROM products WHERE id = ?',
      [s(query('SELECT product_id FROM consignments WHERE id = ?', [req.consignmentId])[0]?.product_id)])[0];
    return { ...after, productStockStatus: s(prod?.stock_status) };
  });
}

// ══ REPARATUR ═════════════════════════════════════════════════════════════

export function repairState(id: string): Record<string, unknown> {
  const r = query(
    'SELECT id, repair_number, status, repair_type, repair_scope, internal_cost, charge_to_customer, '
    + 'margin, invoice_id, tax_scheme, revision FROM repairs WHERE id = ?', [id],
  )[0];
  const lineTotal = query(
    "SELECT COALESCE(SUM(cost_amount), 0) AS t FROM repair_lines WHERE repair_id = ? AND status = 'OPEN'", [id],
  )[0];
  return {
    repairId: id,
    repairNumber: s(r?.repair_number),
    status: s(r?.status),
    repairType: s(r?.repair_type),
    repairScope: s(r?.repair_scope),
    internalCost: n(r?.internal_cost),
    openLineTotal: n(lineTotal?.t),
    chargeToCustomer: n(r?.charge_to_customer),
    margin: r?.margin === null || r?.margin === undefined ? null : n(r.margin),
    invoiceId: s(r?.invoice_id),
    taxScheme: s(r?.tax_scheme),
    // Welche Schritte von hier aus wirklich gingen — dieselbe Ableitung wie am Bildschirm.
    allowedStatusTargets: statusTargetsOfRow(id),
    revision: n(r?.revision),
  };
}

function liveRepair(id: string, branchId: string): Record<string, unknown> {
  const r = query('SELECT id, repair_number, status, repair_type, repair_scope, invoice_id, charge_to_customer, customer_id '
    + 'FROM repairs WHERE id = ? AND branch_id = ?', [id, branchId])[0];
  if (!r) throw new CommandRejected('REPAIR_NOT_FOUND', 'no such repair in this branch');
  return r;
}

// ── 6) Die Reparatur weiterschalten ───────────────────────────────────────

export interface UpdateRepairStatusRequest {
  repairId: string;
  status: RepairStatus;
  expectedRevision: number;
  /** REPAIR-PICKUP-DATE — der tatsächliche Abholtag (JJJJ-MM-TT), nur bei „picked_up". */
  pickedUpDate?: string;
}

export function parseUpdateRepairStatus(raw: unknown): UpdateRepairStatusRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['repairId', 'status', 'expectedRevision', 'pickedUpDate']);
  const status = s(raw.status);
  if (status === '') throw new FinancialPayloadError('status is required');
  if (status === 'cancelled' || status === 'CANCELLED') {
    throw new FinancialPayloadError(
      'a repair is not cancelled from here — that path deletes records and stays on the primary');
  }
  const out: UpdateRepairStatusRequest = {
    repairId: reqString(raw.repairId, 'repairId'),
    status: status as RepairStatus,
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
  // REPAIR-PICKUP-DATE — der tatsächliche Abholtag (JJJJ-MM-TT), nur bei „picked_up"; geprüft wird er im Haus.
  if (raw.pickedUpDate !== undefined) {
    if (status !== 'picked_up') throw new FinancialPayloadError('pickedUpDate belongs to status "picked_up" only');
    if (typeof raw.pickedUpDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.pickedUpDate)) {
      throw new FinancialPayloadError('pickedUpDate must look like YYYY-MM-DD');
    }
    out.pickedUpDate = raw.pickedUpDate;
  }
  return out;
}

export function runUpdateRepairStatus(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseUpdateRepairStatus(raw);
  return runRemoteCommand(deps, identity, () => {
    const r = liveRepair(req.repairId, identity.branchId);
    // Vorwärts — oder von „Returned" zurück (Reopen): aus den Fakten der Zeile und ihrer Kostenzeilen.
    const allowed = statusTargetsOfRow(req.repairId);
    if (!allowed.includes(req.status)) {
      throw new CommandRejected('REPAIR_TRANSITION_NOT_ALLOWED',
        `a repair at "${s(r.status)}" does not go to "${req.status}" — possible: `
        + `${allowed.length ? allowed.join(', ') : '(none, it is finished)'}`);
    }
    assertRevision('repairs', req.repairId, req.expectedRevision, 'REPAIR_NOT_FOUND');
    const rs = useRepairStore.getState();
    rs.loadRepairs();
    rs.loadRepairLines();
    // Der Weg des Hauses: je nach Stufe die Lieferanten-Forderungen der Arbeitszeilen buchen,
    // bei eigener Ware die Kosten auf den Artikel und sein Los kapitalisieren, die Marge
    // ableiten, den Artikel in den Bestand zurückgeben.
    // POST-PARITY PP-13 — Forderungen, Kapitalisierung und Status gemeinsam: scheitert eine (auch eine
    // abgefangene) Buchung, fällt die ganze Handlung zurück; ein Nein der Kostenregel ist ein Urteil.
    const buchung = watchLedgerPosts(OP_REPAIRS_UPDATE_STATUS);
    try {
      rs.updateStatus(req.repairId, req.status, req.pickedUpDate !== undefined ? { pickedUpDate: req.pickedUpDate } : {});
    } catch (err) {
      if (err instanceof RepairActionRejected) throw new CommandRejected(err.code, err.message);
      throw err;
    }
    buchung();
    const after = repairState(req.repairId);
    if (s(after.status) !== req.status) {
      throw new CommandNotEvaluated('REPAIR_STATUS_NOT_APPLIED', `status is ${s(after.status)}`);
    }
    useProductStore.getState().loadProducts();
    return after;
  });
}

// ── 7) Die Reparaturrechnung ──────────────────────────────────────────────

export interface CreateRepairInvoiceRequest {
  repairs: Array<{ repairId: string; expectedRevision: number }>;
  taxScheme?: RepairTaxScheme;
  specialMark: boolean;
  /** REPAIR-PICKUP-DATE — ausdrücklich gewählter Rechnungstag (JJJJ-MM-TT); ohne ihn der gemeinsame Abholtag, sonst heute. */
  invoiceDate?: string;
}

/** Höchstens so viele Reparaturen auf einer Sammelrechnung. */
const MAX_INVOICE_REPAIRS = 50;

/**
 * R5C — EINE Reparatur oder MEHRERE desselben Kunden auf EINE Rechnung: genau wie die Liste
 * (Auswahl + „Create Combined Invoice", das Kürzel je Zeile) und die Detailseite (mit der Wahl
 * ihrer beiden Dialoge: Steuer und Nummernart). Alle drei rufen am Primary dieselbe Hausfunktion
 * (`createCombinedRepairInvoice`); dieser Befehl ruft sie auch.
 *
 * Jede Reparatur reist mit ihrer GESEHENEN Fassung. Weder Betrag noch Steuerbetrag noch Zeilen
 * noch Nummer: den Betrag trägt die Reparatur (`chargeToCustomer`), den Einstand rechnet das Haus
 * (`repairInvoiceLineCost`), die Nummer zieht es selbst. `{ repairId, expectedRevision }` bleibt
 * als Form für genau eine Reparatur gültig.
 */
export function parseCreateRepairInvoice(raw: unknown): CreateRepairInvoiceRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['repairId', 'expectedRevision', 'repairs', 'taxScheme', 'specialMark', 'invoiceDate']);
  let repairs: CreateRepairInvoiceRequest['repairs'];
  if (raw.repairs !== undefined) {
    if (raw.repairId !== undefined || raw.expectedRevision !== undefined) {
      throw new FinancialPayloadError('name the repairs as a list OR as one — not both');
    }
    if (!Array.isArray(raw.repairs) || raw.repairs.length === 0) {
      throw new FinancialPayloadError('repairs must be a non-empty list');
    }
    if (raw.repairs.length > MAX_INVOICE_REPAIRS) {
      throw new FinancialPayloadError(`at most ${MAX_INVOICE_REPAIRS} repairs on one invoice`);
    }
    repairs = raw.repairs.map((x: unknown) => {
      if (!isPlain(x)) throw new FinancialPayloadError('each repair is { repairId, expectedRevision }');
      onlyKnownFields(x, ['repairId', 'expectedRevision']);
      return { repairId: reqString(x.repairId, 'repairId'), expectedRevision: expectedRevisionOf(x.expectedRevision) };
    });
    if (new Set(repairs.map((r) => r.repairId)).size !== repairs.length) {
      throw new FinancialPayloadError('the same repair twice is not an invoice');
    }
  } else {
    repairs = [{ repairId: reqString(raw.repairId, 'repairId'), expectedRevision: expectedRevisionOf(raw.expectedRevision) }];
  }
  if (raw.taxScheme !== undefined && !isRepairTaxScheme(raw.taxScheme)) {
    throw new FinancialPayloadError(`unknown tax scheme: ${String(raw.taxScheme)}`);
  }
  if (raw.specialMark !== undefined && typeof raw.specialMark !== 'boolean') {
    throw new FinancialPayloadError('specialMark is yes or no');
  }
  // R5C FINAL / v0.8.94 — die Steuerart fragen Detailseite UND Liste (auch über mehrere Reparaturen);
  // die Nummernart nur der Dialog der Detailseite: zusammen mit der Steuerart und für EINE Reparatur.
  // Eine Nummernart über mehrere wäre eine Handlung, die keine Maske des Hauses anbietet.
  const mitSteuerwahl = raw.taxScheme !== undefined;
  if (raw.specialMark !== undefined && !mitSteuerwahl) {
    throw new FinancialPayloadError('the number type is chosen together with the tax scheme (the dialogs of the detail page)');
  }
  if (raw.specialMark === true && repairs.length !== 1) {
    throw new FinancialPayloadError('the number type belongs to a single repair invoice (the detail page)');
  }
  return {
    repairs,
    taxScheme: raw.taxScheme as RepairTaxScheme | undefined,
    specialMark: raw.specialMark === true,
    ...(raw.invoiceDate !== undefined ? { invoiceDate: invoiceDateOf(raw.invoiceDate) } : {}),
  };
}

/** REPAIR-PICKUP-DATE — die Form des Rechnungstags; ob er zulässig ist (nicht künftig, offenes VAT-Quartal), prüft das Haus. */
function invoiceDateOf(v: unknown): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new FinancialPayloadError('invoiceDate must look like YYYY-MM-DD');
  return v;
}

export function runCreateRepairInvoice(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseCreateRepairInvoice(raw);
  return runRemoteCommand(deps, identity, () => {
    // R5C — die Rechnung entsteht in der Filiale der Sitzung; also nur für einen Ausweis DIESER Filiale.
    assertHouseBranch(identity);
    const ids = req.repairs.map((x) => x.repairId);
    const kunden = new Set<string>();
    for (const x of req.repairs) {
      const r = liveRepair(x.repairId, identity.branchId);
      // Dieselbe Regel wie der Knopf der Liste und der Detailseite (`repairInvoiceBlocker`): schon
      // abgerechnet, eigene Ware, kein Preis, kein Kunde, noch nicht fertig — keine dritte Fassung.
      const nein = repairInvoiceBlocker({
        repairNumber: s(r.repair_number), status: s(r.status), invoiceId: s(r.invoice_id),
        chargeToCustomer: n(r.charge_to_customer), repairScope: s(r.repair_scope), customerId: s(r.customer_id),
      });
      if (nein) throw new CommandRejected(nein.code, nein.message);
      assertRevision('repairs', x.repairId, x.expectedRevision, 'REPAIR_NOT_FOUND');
      kunden.add(s(r.customer_id));
    }
    if (kunden.size > 1) {
      throw new CommandRejected('REPAIRS_DIFFERENT_CUSTOMERS', 'All selected repairs must belong to the same client.');
    }
    const rs = useRepairStore.getState();
    rs.loadRepairs();
    rs.loadRepairLines();
    let created: { invoiceId: string };
    try {
      // GENAU der Weg des Hauses — derselbe für eine und für mehrere Reparaturen, mit der Wahl der
      // Dialoge. Der Einstand jeder Zeile ist `internalCost + offene Arbeitszeilen` (C3H).
      created = rs.createCombinedRepairInvoice(ids, {
        taxScheme: req.taxScheme, specialMark: req.specialMark,
        ...(req.invoiceDate !== undefined ? { invoiceDate: req.invoiceDate } : {}),
      });
    } catch (err) {
      if (err instanceof RepairActionRejected) throw new CommandRejected(err.code, err.message);
      // VAT-PERIOD-LOCK — ein Rechnungstag in einem eingereichten/bezahlten Quartal ist ein Urteil, keine Störung.
      if (err instanceof VatPeriodFiled) throw new CommandRejected(err.code, err.message);
      throw err;
    }
    const states = ids.map((id) => repairState(id));
    if (states.some((st) => s(st.invoiceId) !== created.invoiceId)) {
      // Nie beobachtet — aber eine Rechnung, an der nicht ALLE Reparaturen hängen, wird nicht als
      // Erfolg eingefroren.
      throw new CommandNotEvaluated('REPAIR_INVOICE_NOT_LINKED', 'not every repair carries the invoice');
    }
    useInvoiceStore.getState().loadInvoices();
    return { ...states[0], invoiceId: created.invoiceId, invoice: invoiceState(created.invoiceId), repairs: states };
  });
}

// ── 8/9/10) Die Arbeitszeilen ─────────────────────────────────────────────

// R4C.4 — hier stand eine EIGENE Arbeitsart-Liste (labor|polish|plating|stone|diamond|gold|
// parts|other|material). Sie stammte aus der zurückgebauten Client-Hülle und hatte mit dem
// Wortschatz des Hauses genau EIN Wort gemeinsam: die normale Eingabe der Reparaturmaske
// ("service") wurde abgewiesen. Kein Altvertrag hing daran — `repair_lines.work_type` hat keine
// Prüfregel, und der einzige Altbestand-Einfüger schreibt "service". Also gilt jetzt die eine
// Liste des Hauses, hier gelesen statt abgeschrieben.
const WORK_TYPES = REPAIR_WORK_TYPES;

/**
 * REPAIR-REDESIGN — der Betrag einer Arbeitszeile: eine Zahl ab 0. Ob 0 genügt, entscheidet die Quelle der Zeile
 * (`repairLineCostIssue`: eigene Arbeit ja, Werkstatt nein) — dieselbe Regel wie am Primary und am Handy.
 */
function lineCost(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new FinancialPayloadError('costAmount must be a number of 0 or more');
  }
  return v;
}

function assertLineCost(supplierId: string | null | undefined, cost: number): void {
  const issue = repairLineCostIssue(supplierId, cost);
  if (issue) throw new CommandRejected(issue, REPAIR_LINE_COST_MESSAGE[issue]);
}

export interface AddRepairLineRequest {
  repairId: string;
  costAmount: number;
  expectedRevision: number;
  supplierId?: string;
  workType?: string;
  description?: string;
  dueDate?: string;
  notes?: string;
  costDate?: string;
}

/** Owner 12.11.2026 — ein Kostendatum ist ein Tag (JJJJ-MM-TT); ob er zulässig ist, entscheidet das Haus. */
function costDateOf(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new FinancialPayloadError('costDate must be a date (YYYY-MM-DD)');
  return v;
}

export function parseAddRepairLine(raw: unknown): AddRepairLineRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  // Owner 12.11.2026 — `costDate`: das Kostendatum der neuen Zeile (ohne Angabe: Annahmetag, wie die Maske vorbelegt).
  onlyKnownFields(raw, ['repairId', 'costAmount', 'expectedRevision', 'supplierId', 'workType', 'description', 'dueDate', 'notes', 'costDate']);
  const out: AddRepairLineRequest = {
    repairId: reqString(raw.repairId, 'repairId'),
    costAmount: lineCost(raw.costAmount),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
  out.supplierId = optString(raw.supplierId, 'supplierId');
  if (raw.workType !== undefined) {
    const w = s(raw.workType);
    if (!(WORK_TYPES as readonly string[]).includes(w)) throw new FinancialPayloadError(`unknown work type: ${w}`);
    out.workType = w;
  }
  out.description = optString(raw.description, 'description');
  out.dueDate = optString(raw.dueDate, 'dueDate');
  out.notes = optString(raw.notes, 'notes');
  out.costDate = costDateOf(raw.costDate);
  // `materialDetails` fehlt mit Absicht: Gold- und Steinzeilen hängen an eigenen
  // Gegenkonten (`gold_payables`), die der Bildschirm des Primary mit füllt. Eine halbe
  // Materialzeile aus der Ferne wäre eine Verbindlichkeit ohne Gegenstück.
  return out;
}

function assertLineWritable(repairId: string, branchId: string, expectedRevision: number): void {
  const r = liveRepair(repairId, branchId);
  if (s(r.invoice_id) !== '') {
    throw new CommandRejected('REPAIR_ALREADY_INVOICED',
      'this repair is already invoiced — its cost lines are frozen');
  }
  assertRevision('repairs', repairId, expectedRevision, 'REPAIR_NOT_FOUND');
}

export function runAddRepairLine(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseAddRepairLine(raw);
  return runRemoteCommand(deps, identity, () => {
    assertLineWritable(req.repairId, identity.branchId, req.expectedRevision);
    if (req.supplierId && !query('SELECT id FROM suppliers WHERE id = ?', [req.supplierId])[0]) {
      throw new CommandRejected('SUPPLIER_NOT_FOUND', 'no such supplier');
    }
    assertLineCost(req.supplierId, req.costAmount);
    const rs = useRepairStore.getState();
    rs.loadRepairs();
    rs.loadRepairLines();
    // Der Weg des Hauses: Zeile anlegen, Position vergeben, Summen der Reparatur neu ableiten
    // und — wenn die Arbeit schon läuft — die Lieferanten-Forderung sofort buchen.
    const buchung = watchLedgerPosts(OP_REPAIRS_ADD_LINE);   // POST-PARITY PP-13 — s. update_status
    let line: { id: string };
    try {
      line = rs.addRepairLine(req.repairId, {
        supplierId: req.supplierId,
        workType: req.workType as never,
        description: req.description,
        costAmount: req.costAmount,
        dueDate: req.dueDate,
        notes: req.notes,
        ...(req.costDate ? { costDate: req.costDate } : {}),
      });
    } catch (err) {
      if (err instanceof RepairActionRejected) throw new CommandRejected(err.code, err.message);
      throw err;
    }
    buchung();
    return { ...repairState(req.repairId), lineId: line.id };
  });
}

export interface UpdateRepairLineRequest {
  repairId: string;
  lineId: string;
  expectedRevision: number;
  costAmount?: number;
  supplierId?: string;
  workType?: string;
  description?: string;
  dueDate?: string;
  notes?: string;
  /** Owner 12.11.2026 — „Edit Cost Date": nur zusammen mit `reason`, ohne andere Felder. */
  costDate?: string;
  reason?: string;
}

export function parseUpdateRepairLine(raw: unknown): UpdateRepairLineRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['repairId', 'lineId', 'expectedRevision', 'costAmount', 'supplierId', 'workType', 'description', 'dueDate', 'notes', 'costDate', 'reason']);
  const out: UpdateRepairLineRequest = {
    repairId: reqString(raw.repairId, 'repairId'),
    lineId: reqString(raw.lineId, 'lineId'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
  if (raw.costAmount !== undefined) out.costAmount = lineCost(raw.costAmount);
  if (raw.supplierId !== undefined) out.supplierId = optString(raw.supplierId, 'supplierId') ?? '';
  if (raw.workType !== undefined) {
    const w = s(raw.workType);
    if (!(WORK_TYPES as readonly string[]).includes(w)) throw new FinancialPayloadError(`unknown work type: ${w}`);
    out.workType = w;
  }
  if (raw.description !== undefined) out.description = optString(raw.description, 'description') ?? '';
  if (raw.dueDate !== undefined) out.dueDate = optString(raw.dueDate, 'dueDate') ?? '';
  if (raw.notes !== undefined) out.notes = optString(raw.notes, 'notes') ?? '';
  // `status` fehlt mit Absicht: eine Zeile wird nicht per Feld storniert, sondern über
  // `repairs.cancel_line` — dort hängen Ausgabe und Buchung mit dran.
  const touched = ['costAmount', 'supplierId', 'workType', 'description', 'dueDate', 'notes']
    .filter((k) => (out as unknown as Record<string, unknown>)[k] !== undefined);
  if (raw.costDate !== undefined || raw.reason !== undefined) {
    if (touched.length > 0) throw new FinancialPayloadError('change the cost date on its own (with its reason), not together with other fields');
    out.costDate = costDateOf(raw.costDate);
    if (!out.costDate) throw new FinancialPayloadError('a reason needs the new cost date');
    if (typeof raw.reason !== 'string') throw new FinancialPayloadError('give a short reason for changing the cost date');
    out.reason = raw.reason;
    return out;
  }
  if (touched.length === 0) throw new FinancialPayloadError('an edit must change something');
  return out;
}

const LINE_EDIT_VERDICTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Zahlung bereits gebucht|Cancel \+ Replace/i, 'LINE_PAYMENT_BOOKED'],
  [/nicht gefunden|not found/i, 'LINE_NOT_FOUND'],
];

function liveRepairLine(lineId: string, repairId: string): Record<string, unknown> {
  const l = query('SELECT id, repair_id, status FROM repair_lines WHERE id = ?', [lineId])[0];
  if (!l) throw new CommandRejected('LINE_NOT_FOUND', 'no such work line');
  if (s(l.repair_id) !== repairId) {
    throw new CommandRejected('LINE_NOT_ON_REPAIR', 'this work line belongs to another repair');
  }
  return l;
}

export function runUpdateRepairLine(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseUpdateRepairLine(raw);
  return runRemoteCommand(deps, identity, () => {
    assertLineWritable(req.repairId, identity.branchId, req.expectedRevision);
    const before = liveRepairLine(req.lineId, req.repairId);
    if (s(before.status) !== 'OPEN') {
      throw new CommandRejected('LINE_NOT_OPEN', `this work line is "${s(before.status)}"`);
    }
    if (req.supplierId && !query('SELECT id FROM suppliers WHERE id = ?', [req.supplierId])[0]) {
      throw new CommandRejected('SUPPLIER_NOT_FOUND', 'no such supplier');
    }
    if (req.costAmount !== undefined) {
      const lineSupplier = s(query('SELECT supplier_id FROM repair_lines WHERE id = ?', [req.lineId])[0]?.supplier_id);
      assertLineCost(req.supplierId !== undefined ? req.supplierId : lineSupplier, req.costAmount);
    }
    const buchung = watchLedgerPosts(OP_REPAIRS_UPDATE_LINE);   // POST-PARITY PP-13 — s. update_status
    if (req.costDate !== undefined) {
      // Owner 12.11.2026 — „Edit Cost Date": der Hausweg mit dem Menschen dieses Auftrags (Protokoll).
      try {
        changeRepairLineCostDateInHouse(req.lineId, req.costDate, req.reason, { branchId: identity.branchId, userId: identity.userId, now: deps.now() });
      } catch (err) {
        if (err instanceof RepairActionRejected) throw new CommandRejected(err.code, err.message);
        throw err;
      }
      buchung();
      return { ...repairState(req.repairId), lineId: req.lineId };
    }
    const rs = useRepairStore.getState();
    rs.loadRepairs();
    // Ohne diese Zeile findet `updateRepairLine` die Zeile in SEINER Liste nicht und wirft —
    // ein Fernauftrag hat keinen Bildschirm, der sie geladen hat.
    rs.loadRepairLines();
    const patch: Record<string, unknown> = {};
    for (const k of ['costAmount', 'supplierId', 'workType', 'description', 'dueDate', 'notes'] as const) {
      if (req[k] !== undefined) patch[k] = req[k];
    }
    try {
      rs.updateRepairLine(req.lineId, patch as never);
    } catch (err) {
      if (err instanceof RepairActionRejected) throw new CommandRejected(err.code, err.message);
      const verdict = asVerdict(err, LINE_EDIT_VERDICTS);
      if (verdict) throw verdict;
      throw err;
    }
    buchung();
    return { ...repairState(req.repairId), lineId: req.lineId };
  });
}

export interface CancelRepairLineRequest {
  repairId: string;
  lineId: string;
  expectedRevision: number;
  notes?: string;
}

export function parseCancelRepairLine(raw: unknown): CancelRepairLineRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['repairId', 'lineId', 'expectedRevision', 'notes']);
  const out: CancelRepairLineRequest = {
    repairId: reqString(raw.repairId, 'repairId'),
    lineId: reqString(raw.lineId, 'lineId'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
  out.notes = optString(raw.notes, 'notes');
  return out;
}

export function runCancelRepairLine(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseCancelRepairLine(raw);
  return runRemoteCommand(deps, identity, () => {
    assertLineWritable(req.repairId, identity.branchId, req.expectedRevision);
    liveRepairLine(req.lineId, req.repairId);
    const rs = useRepairStore.getState();
    rs.loadRepairs();
    rs.loadRepairLines();
    const buchung = watchLedgerPosts(OP_REPAIRS_CANCEL_LINE);   // POST-PARITY PP-13 — s. update_status
    try {
      // Der Weg des Hauses: die Zeile verschwindet, und mit ihr ihre Lieferanten-Ausgabe samt
      // Buchung. Das ist kein Löschen eines Belegs — die Reparatur bleibt, was sie war.
      rs.cancelRepairLine(req.lineId, req.notes);
    } catch (err) {
      // R6D — die Gold-Regel des Hauses (bereits ganz oder teilweise beglichene Gold-Schuld) ist ein Urteil.
      if (err instanceof GoldRejected) throw new CommandRejected(err.code, err.message);
      // PP-13 — bezahlte Werkstattkosten / verkaufter Artikel an eigener Ware: ebenso ein Urteil.
      if (err instanceof RepairActionRejected) throw new CommandRejected(err.code, err.message);
      const verdict = asVerdict(err, LINE_EDIT_VERDICTS);
      if (verdict) throw verdict;
      throw err;
    }
    buchung();
    if (query("SELECT id FROM repair_lines WHERE id = ? AND status = 'OPEN'", [req.lineId])[0]) {
      throw new CommandNotEvaluated('LINE_CANCEL_INCOMPLETE', 'the work line is still open');
    }
    return { ...repairState(req.repairId), cancelledLineId: req.lineId };
  });
}

// ══ AGENTEN-TRANSFER → RECHNUNG ═══════════════════════════════════════════

export function transferState(id: string): Record<string, unknown> {
  const r = query(
    'SELECT id, transfer_number, status, actual_sale_price, settlement_amount, settlement_paid_amount, '
    + 'settlement_status, invoice_id, agent_id, revision FROM agent_transfers WHERE id = ?', [id],
  )[0];
  const total = n(r?.settlement_amount);
  const paid = n(r?.settlement_paid_amount);
  return {
    transferId: id,
    transferNumber: s(r?.transfer_number),
    status: s(r?.status),
    actualSalePrice: n(r?.actual_sale_price),
    settlementAmount: total,
    settlementPaidAmount: paid,
    settlementOpenAmount: Math.max(0, total - paid),
    settlementStatus: s(r?.settlement_status),
    invoiceId: s(r?.invoice_id),
    agentId: s(r?.agent_id),
    revision: n(r?.revision),
  };
}

interface TransferRef { id: string; expectedRevision: number }

function parseTransferRefs(raw: Record<string, unknown>, field: string): TransferRef[] {
  const list = raw[field];
  if (!Array.isArray(list) || list.length === 0) {
    throw new FinancialPayloadError(`${field} must name at least one transfer`);
  }
  const seen = new Set<string>();
  return list.map((t, i) => {
    if (!isPlain(t)) throw new FinancialPayloadError(`${field}[${i}] must be an object`);
    onlyKnownFields(t, ['id', 'expectedRevision']);
    const id = reqString(t.id, `${field}[${i}].id`);
    if (seen.has(id)) throw new FinancialPayloadError(`${field} names ${id} twice`);
    seen.add(id);
    // JEDER Transfer nennt die Fassung, die dieser Client gesehen hat. Eine Sammelrechnung
    // über fünf Vorgänge, von denen sich einer bewegt hat, ist eine andere Rechnung.
    return { id, expectedRevision: expectedRevisionOf(t.expectedRevision) };
  });
}

/**
 * R5D — „BILL TO" der Masken: ein gewählter Kunde ODER `autoCustomer: true` („Auto-create from
 * agent"). Beim zweiten nennt der Client KEINE Angaben des Kunden: Name, Firma und Kontakte nimmt
 * das Haus vom Agenten, wie es ihn kennt. Beides zugleich ist keine Wahl der Maske.
 */
interface BillToFields { customerId?: string; autoCustomer?: true }

function parseBillTo(raw: Record<string, unknown>): BillToFields {
  if (raw.autoCustomer !== undefined) {
    if (raw.autoCustomer !== true) throw new FinancialPayloadError('autoCustomer can only be true');
    if (raw.customerId !== undefined) {
      throw new FinancialPayloadError('bill an existing client OR a new one from the agent — not both');
    }
    return { autoCustomer: true };
  }
  return { customerId: reqString(raw.customerId, 'customerId') };
}

const billToOf = (b: BillToFields): TransferBillTo =>
  (b.autoCustomer ? { autoCustomer: true } : { customerId: String(b.customerId) });

export interface ConvertTransferRequest extends BillToFields {
  transferId: string;
  expectedRevision: number;
  /** v0.8.121 — nur „I collected from customer" nennt sie; ein alter PC2 schickt sie nicht (= „Agent collected"). */
  collection?: TransferCollectionChoice;
  /** v0.8.121 — `collection: 'AGENT'` ausdrücklich gewählt (aktueller PC2); fehlt bei einem alten PC2. */
  agentChosen?: true;
  /** v0.8.122 — gewähltes Rechnungsdatum (JJJJ-MM-TT); fehlt = heute (alter PC2). */
  invoiceDate?: string;
  /** Owner 10.12.2026 — die gewählte Steuerart der Rechnungszeile; fehlt sie (alter PC2), lehnt die Hausfolge ab. */
  taxScheme?: TransferTaxScheme;
}

/**
 * v0.8.121 — Schutz gegen einen ALTEN PC2: ein Transfer, der für „I collected from customer" vorgemerkt ist (Vormerkung
 * `planned_mode` CUSTOMER — oder ohne Vormerkung: Abzüge gewählt), ist für „I collected" vorgesehen. Ein Rumpf OHNE ausdrückliche Wahl (`collection` fehlt — so schickt ein
 * PC2 vor v0.8.121) darf ihn nicht still als „Agent collected" abrechnen. Ein aktueller PC2 schickt in diesem Fall
 * `collection: 'AGENT'` (bewusst gewählt). Am Primary selbst fragt die Maske immer.
 */
export function assertCollectionChosen(transferIds: readonly string[], chosen: boolean): void {
  if (chosen) return;
  for (const id of transferIds) {
    const c = readCollection(id);
    if (plannedForCustomer(c)) {
      throw new CommandRejected('TRANSFER_COLLECTION_CHOICE_REQUIRED',
        'this transfer is marked for "I collected from customer" — this computer runs an older '
        + 'LATAIF that cannot ask who collected. Create the invoice on the main computer or update this computer. Nothing was changed.');
    }
  }
}

function optFlag(v: unknown, field: string): boolean {
  if (v === undefined) return false;
  if (typeof v !== 'boolean') throw new FinancialPayloadError(`${field} must be true or false`);
  return v;
}

/** „collection": fehlt = „Agent collected" (wie bisher); „CUSTOMER" = „I collected from customer" samt den beiden Abzügen. */
function parseCollection(raw: Record<string, unknown>): TransferCollectionChoice | undefined {
  if (raw.collection === undefined || raw.collection === 'AGENT') {
    if (raw.deductVat !== undefined || raw.deductCardFees !== undefined) {
      throw new FinancialPayloadError('deductVat / deductCardFees apply only to "I collected from customer"');
    }
    return undefined;
  }
  if (raw.collection !== 'CUSTOMER') throw new FinancialPayloadError('collection must be AGENT or CUSTOMER');
  return { mode: 'CUSTOMER', deductVat: optFlag(raw.deductVat, 'deductVat'), deductCardFees: optFlag(raw.deductCardFees, 'deductCardFees') };
}

export function parseConvertTransfer(raw: unknown): ConvertTransferRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['transferId', 'customerId', 'autoCustomer', 'expectedRevision', 'collection', 'deductVat', 'deductCardFees', 'invoiceDate', 'taxScheme']);
  if (raw.taxScheme !== undefined && !(TRANSFER_TAX_SCHEMES as readonly unknown[]).includes(raw.taxScheme)) {
    throw new FinancialPayloadError('taxScheme must be ZERO, MARGIN or VAT_10');
  }
  if (raw.invoiceDate !== undefined && (typeof raw.invoiceDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.invoiceDate))) {
    throw new FinancialPayloadError('invoiceDate must be a day (YYYY-MM-DD)');
  }
  const collection = parseCollection(raw);
  return {
    transferId: reqString(raw.transferId, 'transferId'),
    ...parseBillTo(raw),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
    ...(collection ? { collection } : {}),
    ...(raw.collection === 'AGENT' ? { agentChosen: true as const } : {}),
    ...(typeof raw.invoiceDate === 'string' ? { invoiceDate: raw.invoiceDate } : {}),
    ...(raw.taxScheme !== undefined ? { taxScheme: raw.taxScheme as TransferTaxScheme } : {}),
  };
}

const CONVERT_VERDICTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/already converted|already was converted|was already converted/i, 'TRANSFER_ALREADY_INVOICED'],
  [/only possible for sold or settled|is not sold/i, 'TRANSFER_NOT_SOLD'],
  [/Settlement amount must be positive/i, 'TRANSFER_NO_SETTLEMENT'],
  [/must belong to the same/i, 'TRANSFERS_NOT_SAME_AGENT'],
];

/**
 * Was für jeden der beiden Wege gleich gilt — geprüft, bevor irgendetwas läuft. Das Urteil selbst
 * fällt die GETEILTE Regel (`transferConvertBlocker`), die auch die Masken fragen; hier dazu die
 * gesehene Fassung.
 */
function assertConvertible(t: TransferRef, branchId: string, combined: boolean, iCollected = false): Record<string, unknown> {
  const row = query(
    'SELECT id, status, invoice_id, settlement_amount, agent_id FROM agent_transfers WHERE id = ? AND branch_id = ?',
    [t.id, branchId],
  )[0];
  if (!row) throw new CommandRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch');
  // „I collected": die eigene Regel (`transferICollectedBlocker`) prüft die Hausfunktion — hier nur die Fassung.
  if (iCollected) {
    assertRevision('agent_transfers', t.id, t.expectedRevision, 'TRANSFER_NOT_FOUND');
    return row;
  }
  const blocker = transferConvertBlocker({
    status: s(row.status) as never, invoiceId: s(row.invoice_id) || null, settlementAmount: n(row.settlement_amount),
  }, combined);
  if (blocker) throw new CommandRejected(blocker.code, blocker.message);
  assertRevision('agent_transfers', t.id, t.expectedRevision, 'TRANSFER_NOT_FOUND');
  return row;
}

/** Ein Nein der geteilten Folge — oder eines der Hausfunktion — ist ein eingefrorenes Urteil. */
function alsUrteil(err: unknown): unknown {
  if (err instanceof TransferActionRejected) return new CommandRejected(err.code, err.message);
  // VAT-PERIOD-LOCK — die Settle-Zahlungen schlössen die Rechnung in einem zugemachten Quartal ab.
  if (err instanceof VatPeriodFiled) return new CommandRejected(err.code, err.message);
  return asVerdict(err, CONVERT_VERDICTS) ?? err;
}

export function runConvertTransfer(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseConvertTransfer(raw);
  return runRemoteCommand(deps, identity, () => {
    // R5D — Kunde und Rechnung entstehen in der Filiale der Sitzung; also nur für DIESE Filiale.
    assertHouseBranch(identity);
    assertConvertible({ id: req.transferId, expectedRevision: req.expectedRevision }, identity.branchId, false, req.collection?.mode === 'CUSTOMER');
    if (req.collection?.mode !== 'CUSTOMER') assertCollectionChosen([req.transferId], req.agentChosen === true);
    let out: TransferConversion;
    try {
      // Dieselbe Folge wie „Create Invoice" am Primary (`convertTransferOnPrimary`): ggf. der neue
      // Kunde aus dem Agenten, dann der Weg des Hauses — eine Rechnung über den Abrechnungsbetrag,
      // die alte Forderung aus dem Verkauf zurückgenommen, bereits gezahlte Abrechnungsbeträge in
      // die Rechnung umgezogen. Alles in DIESER Transaktion.
      out = convertTransferInHouse(req.transferId, billToOf(req), identity.branchId, req.taxScheme, req.collection, req.invoiceDate);
    } catch (err) {
      throw alsUrteil(err);
    }
    const after = transferState(req.transferId);
    if (s(after.invoiceId) === '') {
      throw new CommandNotEvaluated('TRANSFER_INVOICE_NOT_LINKED', 'the transfer carries no invoice');
    }
    useInvoiceStore.getState().loadInvoices();
    return {
      ...after, invoiceId: out.invoiceId, customerId: out.customerId, customerCreated: out.customerCreated,
      invoice: invoiceState(out.invoiceId),
    };
  });
}

export interface ConvertTransfersRequest extends BillToFields {
  transfers: TransferRef[];
  /** v0.8.121 — `collection: 'AGENT'` ausdrücklich (eine Sammelrechnung ist immer „Agent collected"). */
  agentChosen?: true;
  /** Owner 10.12.2026 — die gewählte Steuerart je Transfer (vollständig; prüft die Hausfolge). */
  taxSchemes: TransferTaxSchemes;
  /** Gewähltes Rechnungsdatum (JJJJ-MM-TT); fehlt es (auch bei einem älteren PC2), gilt heute. */
  invoiceDate?: string;
}

export function parseConvertTransfers(raw: unknown): ConvertTransfersRequest {
  if (!isPlain(raw)) throw new FinancialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['transfers', 'customerId', 'autoCustomer', 'collection', 'taxSchemes', 'invoiceDate']);
  if (raw.taxSchemes !== undefined && (!isPlain(raw.taxSchemes)
    || Object.values(raw.taxSchemes).some((v) => !(TRANSFER_TAX_SCHEMES as readonly unknown[]).includes(v)))) {
    throw new FinancialPayloadError('taxSchemes must map each transfer to ZERO, MARGIN or VAT_10');
  }
  if (raw.collection !== undefined && raw.collection !== 'AGENT') {
    throw new FinancialPayloadError('a combined invoice is always "Agent collected" — collection must be AGENT');
  }
  return {
    transfers: parseTransferRefs(raw, 'transfers'),
    ...parseBillTo(raw),
    ...(raw.collection === 'AGENT' ? { agentChosen: true as const } : {}),
    taxSchemes: (isPlain(raw.taxSchemes) ? raw.taxSchemes : {}) as TransferTaxSchemes,
    ...(raw.invoiceDate !== undefined ? { invoiceDate: invoiceDateOf(raw.invoiceDate) } : {}),
  };
}

export function runConvertTransfers(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseConvertTransfers(raw);
  return runRemoteCommand(deps, identity, () => {
    assertHouseBranch(identity);
    // ALLE Voraussetzungen zuerst, für jeden Vorgang — die Hausfolge tut dasselbe, und beide Male
    // aus demselben Grund: eine halb gebaute Sammelrechnung wäre schlimmer als keine.
    const rows = req.transfers.map((t) => assertConvertible(t, identity.branchId, true));
    assertCollectionChosen(req.transfers.map((t) => t.id), req.agentChosen === true);
    const agentIds = new Set(rows.map((r) => s(r.agent_id)));
    if (agentIds.size > 1) {
      throw new CommandRejected('TRANSFERS_NOT_SAME_AGENT',
        'a combined invoice covers transfers of ONE agent');
    }
    let out: TransferConversion;
    try {
      out = convertTransfersInHouse(req.transfers.map((t) => t.id), billToOf(req), identity.branchId, req.taxSchemes, req.invoiceDate);
    } catch (err) {
      throw alsUrteil(err);
    }
    const after = req.transfers.map((t) => transferState(t.id));
    if (after.some((a) => s(a.invoiceId) === '')) {
      throw new CommandNotEvaluated('TRANSFER_INVOICE_NOT_LINKED', 'not every transfer carries the invoice');
    }
    useInvoiceStore.getState().loadInvoices();
    return {
      invoiceId: out.invoiceId,
      customerId: out.customerId,
      customerCreated: out.customerCreated,
      transfers: after,
      transferCount: after.length,
      invoice: invoiceState(out.invoiceId),
    };
  });
}

// ── Die Anmeldung ─────────────────────────────────────────────────────────

registerCommand(OP_ORDERS_UPDATE_STATUS, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runUpdateOrderStatus, OP_ORDERS_UPDATE_STATUS, p, a),
});
registerCommand(OP_ORDERS_ADD_PAYMENT, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runAddOrderPayment, OP_ORDERS_ADD_PAYMENT, p, a),
});
registerCommand(OP_ORDERS_DELETE_PAYMENT, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runDeleteOrderPayment, OP_ORDERS_DELETE_PAYMENT, p, a),
});
registerCommand(OP_CONSIGNMENTS_RECORD_SALE, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runRecordSale, OP_CONSIGNMENTS_RECORD_SALE, p, a),
});
registerCommand(OP_CONSIGNMENTS_MARK_RETURNED, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runMarkConsignmentReturned, OP_CONSIGNMENTS_MARK_RETURNED, p, a),
});
registerCommand(OP_REPAIRS_UPDATE_STATUS, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runUpdateRepairStatus, OP_REPAIRS_UPDATE_STATUS, p, a),
});
registerCommand(OP_REPAIRS_CREATE_INVOICE, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runCreateRepairInvoice, OP_REPAIRS_CREATE_INVOICE, p, a),
});
registerCommand(OP_REPAIRS_ADD_LINE, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runAddRepairLine, OP_REPAIRS_ADD_LINE, p, a),
});
registerCommand(OP_REPAIRS_UPDATE_LINE, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runUpdateRepairLine, OP_REPAIRS_UPDATE_LINE, p, a),
});
registerCommand(OP_REPAIRS_CANCEL_LINE, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runCancelRepairLine, OP_REPAIRS_CANCEL_LINE, p, a),
});
registerCommand(OP_TRANSFERS_CONVERT_TO_INVOICE, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runConvertTransfer, OP_TRANSFERS_CONVERT_TO_INVOICE, p, a),
});
registerCommand(OP_TRANSFERS_CONVERT_MANY_TO_INVOICE, {
  kind: 'mutation',
  handler: (p, a?: CommandActor) => execFinancial(runConvertTransfers, OP_TRANSFERS_CONVERT_MANY_TO_INVOICE, p, a),
});
// v0.8.121 — „I collected from customer": die Befehle des Agentenanteils gehoeren zu den Transfer-Befehlen (gleiche
// Gegenstelle); wer die Umwandlung kennt, kennt auch sie.
import './agent-share-commands';
