// ════════════════════════════════════════════════════════════════════════════
// CENTRAL-UI-PARITY R2D — die Abfragen, die bisher IN den Seiten standen.
//
// Zwölf Flächen holten ihre Zahlen selbst aus der Datenbank. Sie stehen jetzt hier: zustandsfrei,
// mit dem Ausweis der Anfrage als Parameter, und von der Seite wie von der Fernauskunft benutzt.
//
// Zwei Dinge sind dabei mehr als ein Umzug:
//
//   1. **Die Filialgrenze.** Ein gutes Dutzend dieser Abfragen hatte keine — sie fragten nach
//      einer Kennung („dieser Kunde", „dieser Artikel") und bekamen die Antwort ohne Rücksicht
//      darauf, wem die Zeile gehört. Solange nur der Primary fragte, konnte er ohnehin nur
//      eigene Kennungen kennen. Über das Netz wäre es die Preisgabe fremder Zahlen. Jede
//      Abfrage hier trägt die Grenze — meist über den Verbund (`JOIN`), weil die Kindzeile
//      selbst keine Filiale hat.
//   2. **Die Kennung ist Auswahl, nicht Erlaubnis.** Sie schränkt ein, was zurückkommt; wer
//      fragen darf, entscheidet allein der geprüfte Absender. Eine fremde Kennung ist deshalb
//      nicht „verboten", sondern schlicht leer.
// ════════════════════════════════════════════════════════════════════════════
import { openDepositSql } from '@/core/orders/order-deposit-sql';
import { orderBillingOf, orderLineGross, type OrderBilling, type OrderInvoiceFigure } from '@/core/orders/order-billing';
import { inboxGalleryMediaIds } from '@/core/purchases/inbox-media';
import { query } from '@/core/db/helpers';
import type { BusinessReadContext } from '@/core/data/read-context';
import { productDisplayName } from '../products/display-name.ts';
import { INVOICE_COMPANY_KEYS, invoiceCompany, type InvoiceA5Company } from '@/core/pdf/invoice-a5';
import { purchaseBoundOf } from '@/core/products/purchase-bound';
import { debtOffsetCandidatesFor, offsetsOfInvoice, type DebtOffsetChoice, type OffsetRef } from '@/core/offsets/party-offset-reads';
import { settleBalanceFor } from '@/core/offsets/party-settlement-reads';

const s = (v: unknown): string => (v as string) ?? '';
const n = (v: unknown): number => Number(v ?? 0) || 0;

// ── INVOICE-A5 — was der Beleg beim Drucken vom Primary braucht ───────────
//
// Die Firmendaten (CR, VAT, Telefon, E-Mail, Instagram, Bedingungen …) stehen in den Einstellungen
// des Primary, die Zahlungswege in seinen Zahlungen. PC2 hat beides nicht und hält auch keine Kopie:
// er fragt bei JEDEM Druck hier nach — eine Änderung in Settings gilt damit sofort an beiden Rechnern.
// Dieselbe Auskunft liefert auch die Zahlungsliste der Rechnungsseite (PAID aufklappen, „Manage payments").
export interface InvoicePrintExtras {
  company: InvoiceA5Company;
  paymentMethods: string[];
  /** Die Zahlungen dieser Rechnung, älteste zuerst — genau die Zeilen, die die Rechnungsseite listet. */
  payments: Array<{ id: string; amount: number; method: string; receivedAt: string; notes?: string }>;
  /** CUSTOMER ACCOUNT B1 — die Verrechnungen dieser Rechnung (Gegenbeleg, Stand) … */
  offsets: OffsetRef[];
  /** … und die Darlehen „We Borrowed" desselben Kunden, mit denen sie verrechnet werden kann (vom Primary geprüft). */
  debtOffset: DebtOffsetChoice;
  /** B2/B3 — wie viele Gegenposten (Store Credit, We Borrowed, Einkäufe) „Settle Balance" für diese offene Rechnung anbietet. */
  settleSources?: number;
}

export function invoicePrintFor(ctx: BusinessReadContext, invoiceId: string): InvoicePrintExtras {
  const keys = Object.values(INVOICE_COMPANY_KEYS);
  const werte = new Map(query(
    `SELECT key, value FROM settings WHERE branch_id = ? AND key IN (${keys.map(() => '?').join(', ')})`,
    [ctx.branchId, ...keys],
  ).map((r) => [s(r.key), s(r.value)] as const));
  // `payments` hat keine eigene Filiale — die Grenze kommt über die Rechnung.
  const payments = query(
    `SELECT p.id, p.amount, p.method, p.received_at, p.notes FROM payments p JOIN invoices i ON i.id = p.invoice_id
      WHERE p.invoice_id = ? AND i.branch_id = ? ORDER BY p.received_at ASC, p.created_at ASC`,
    [invoiceId, ctx.branchId],
  ).map((r) => ({ id: s(r.id), amount: n(r.amount), method: s(r.method), receivedAt: s(r.received_at), notes: (r.notes as string | null) || undefined }));
  return {
    company: invoiceCompany((k) => werte.get(k)), paymentMethods: payments.map((p) => p.method), payments,
    offsets: offsetsOfInvoice(invoiceId, ctx.branchId), debtOffset: debtOffsetCandidatesFor(ctx, invoiceId),
    settleSources: settleSourcesFor(ctx, invoiceId),
  };
}

/** B2/B3 — die Zahl der Gegenposten, die „Settle Balance" für DIESE offene Rechnung anbietet (0: kein Knopf). */
function settleSourcesFor(ctx: BusinessReadContext, invoiceId: string): number {
  const inv = query('SELECT customer_id FROM invoices WHERE id = ? AND branch_id = ?', [invoiceId, ctx.branchId])[0];
  if (!inv?.customer_id) return 0;
  const r = settleBalanceFor(ctx, String(inv.customer_id));
  return r.invoices.some((i) => i.id === invoiceId) ? r.sources.length : 0;
}

// ── Übersicht: das Monatsziel ─────────────────────────────────────────────
export interface DashboardExtras { monthlyTarget: string }

export function dashboardExtrasFor(ctx: BusinessReadContext): DashboardExtras {
  const rows = query(
    `SELECT value FROM settings WHERE branch_id = ? AND key = 'finance.monthly_target'`,
    [ctx.branchId],
  );
  return { monthlyTarget: s(rows[0]?.value) };
}

// ── Rechnungsliste: Zahlungen und die Zahl der offenen Rechnungen ─────────
export interface InvoiceListExtras {
  payments: Array<{ invoiceId: string; amount: number; method: string; receivedAt: string }>;
  openCount: number;
}

export function invoiceListExtrasFor(ctx: BusinessReadContext): InvoiceListExtras {
  // `payments` hat keine eigene Filiale — sie hängt an der Rechnung, und die hat eine.
  const payRows = query(
    `SELECT p.invoice_id, p.amount, p.method, p.received_at
       FROM payments p JOIN invoices i ON i.id = p.invoice_id
      WHERE i.branch_id = ?`,
    [ctx.branchId],
  );
  const openRows = query(
    `SELECT COALESCE(SUM(CASE WHEN (i.gross_amount - i.paid_amount
         - COALESCE(cn_totals.cancel_amount, 0)) > 0.005 THEN 1 ELSE 0 END), 0) AS cnt
     FROM invoices i
     LEFT JOIN (
       -- R6E-CN: eine stornierte Gutschrift befreit keine Forderung mehr.
       SELECT invoice_id, SUM(receivable_cancel_amount) AS cancel_amount
       FROM credit_notes WHERE status != 'CANCELLED' GROUP BY invoice_id
     ) cn_totals ON cn_totals.invoice_id = i.id
     WHERE i.branch_id = ? AND i.status NOT IN ('CANCELLED', 'DRAFT', 'FINAL', 'RETURNED')`,
    [ctx.branchId],
  );
  return {
    payments: payRows.map((r) => ({
      invoiceId: s(r.invoice_id), amount: n(r.amount), method: s(r.method), receivedAt: s(r.received_at),
    })),
    openCount: n(openRows[0]?.cnt),
  };
}

// ── Auftragsliste: die Summe der noch nicht umgewandelten Anzahlungen ─────
// ORDER ↔ INVOICE (v0.8.99) — dazu `billing`: für jede Order mit aktiver Rechnung der aus der Rechnung abgeleitete Stand
// (Betrag, bezahlt, offen, Status; `order-billing.ts`). Nur gelesen, nichts gespeichert — Liste, Detail und PC2 (derselbe
// Lesebefehl `page.order_list.get`) zeigen denselben Stand, auch nach einem Neustart.
export interface OrderPaidTotals { totals: Array<{ orderId: string; paid: number }>; billing?: OrderBilling[] }

export function orderPaidTotalsFor(ctx: BusinessReadContext): OrderPaidTotals {
  const rows = query(
    // CUSTOM-ORDER K2 — offen = nicht angerechnet (auch teilweise; order-deposit-sql).
    `SELECT op.order_id, COALESCE(SUM(${openDepositSql('op')}), 0) AS t
       FROM order_payments op JOIN orders o ON o.id = op.order_id
      WHERE o.branch_id = ?
      GROUP BY op.order_id
     HAVING t > 0.0005`,
    [ctx.branchId],
  );
  const totals = rows.map((r) => ({ orderId: s(r.order_id), paid: n(r.t) }));
  return { totals, billing: orderBillingRows(ctx.branchId, new Map(totals.map((t) => [t.orderId, t.paid]))) };
}

/** Der abgeleitete Stand jeder Order mit mindestens einer aktiven (nicht stornierten) Rechnung. */
function orderBillingRows(branchId: string, offeneAnzahlung: ReadonlyMap<string, number>): OrderBilling[] {
  const links = query(
    `SELECT DISTINCT o.id AS order_id, o.agreed_price, i.id AS invoice_id, i.invoice_number, i.status, i.gross_amount, i.paid_amount
       FROM orders o
       JOIN invoices i ON i.branch_id = o.branch_id AND i.status NOT IN ('CANCELLED', 'DRAFT')
        AND (i.id = o.invoice_id OR i.id IN (SELECT ol.invoice_id FROM order_lines ol WHERE ol.order_id = o.id AND ol.invoice_id IS NOT NULL))
      WHERE o.branch_id = ?
      ORDER BY o.id, i.created_at, i.id`,
    [branchId],
  );
  if (links.length === 0) return [];
  const gutschrift = new Map(query(
    `SELECT cn.invoice_id, COALESCE(SUM(cn.receivable_cancel_amount), 0) AS c FROM credit_notes cn
       JOIN invoices i ON i.id = cn.invoice_id WHERE i.branch_id = ? AND cn.status != 'CANCELLED' GROUP BY cn.invoice_id`,
    [branchId],
  ).map((r) => [s(r.invoice_id), n(r.c)]));
  const jeOrder = new Map<string, { agreed: number; invoices: OrderInvoiceFigure[] }>();
  for (const l of links) {
    const id = s(l.order_id);
    const e = jeOrder.get(id) ?? { agreed: n(l.agreed_price), invoices: [] };
    e.invoices.push({ invoiceId: s(l.invoice_id), invoiceNumber: s(l.invoice_number), status: s(l.status),
      gross: n(l.gross_amount), paid: n(l.paid_amount), creditCancel: gutschrift.get(s(l.invoice_id)) ?? 0 });
    jeOrder.set(id, e);
  }
  // Kundenzeilen dieser Orders: verknüpft je Zeile? und der Wert der noch nicht berechneten (Teilumwandlung).
  const ids = [...jeOrder.keys()];
  const zeilen = query(
    `SELECT order_id, unit_price, quantity, tax_scheme, material_kind, invoice_id FROM order_lines
      WHERE order_id IN (${ids.map(() => '?').join(', ')}) AND COALESCE(is_customer_facing, 1) = 1 AND status <> 'CANCELLED'`,
    ids,
  );
  const rest = new Map<string, { linked: boolean; gross: number }>();
  for (const z of zeilen) {
    const id = s(z.order_id);
    const e = rest.get(id) ?? { linked: false, gross: 0 };
    if (z.invoice_id) e.linked = true;
    else e.gross += orderLineGross({ unitPrice: n(z.unit_price), quantity: n(z.quantity), taxScheme: z.tax_scheme as string | null, materialKind: z.material_kind as string | null });
    rest.set(id, e);
  }
  return ids.map((id) => {
    const e = jeOrder.get(id)!;
    const r = rest.get(id) ?? { linked: false, gross: 0 };
    return orderBillingOf({ orderId: id, agreedPrice: e.agreed, openDeposits: offeneAnzahlung.get(id) ?? 0, invoices: e.invoices,
      uninvoicedGross: r.gross, lineLinked: r.linked });
  });
}

// ── Gold-Modal: der Ladenbestand je Karat ─────────────────────────────────
export interface MetalStock { rows: Array<{ karat: string; grams: number }> }

// R6D — nur GOLD (vorher zählten Silber- und Platinzeilen mit gleichem Feingehalt mit), und die
// Summe ist die, die die Regel „nicht mehr als im Laden" prüft (`shopGoldStock`, Goldkern): alle
// Bestandszeilen des Karats, auch eine negative — was hier verfügbar steht, lässt die Regel zu.
export function metalStockByKaratFor(ctx: BusinessReadContext): MetalStock {
  const rows = query(
    `SELECT karat, COALESCE(SUM(weight_grams), 0) AS total
       FROM precious_metals
      WHERE branch_id = ? AND status = 'in_stock' AND metal_type = 'gold' AND karat IS NOT NULL
      GROUP BY karat
     HAVING total > 0
      ORDER BY karat DESC`,
    [ctx.branchId],
  );
  return { rows: rows.map((r) => ({ karat: s(r.karat), grams: n(r.total) })) };
}

// ── Belegnummern zu Kennungen ────────────────────────────────────────────
//
// Zwei Flächen brauchen dasselbe: aus einer Auftrags-, Reparatur- oder Kommissionskennung die
// Nummer, die der Mensch kennt. Eine Anfrage statt einer je Zeile — und die Filiale steht drin.
export interface RefNumbers {
  orders: Record<string, string>;
  repairs: Record<string, string>;
  consignments: Record<string, string>;
}

function numbersOf(
  branchId: string, table: string, numberCol: string, ids: readonly string[],
): Record<string, string> {
  const clean = [...new Set(ids.filter((x) => typeof x === 'string' && x))].slice(0, 500);
  if (clean.length === 0) return {};
  // Tabelle und Spalte stammen aus dieser Datei, niemals aus dem Rumpf einer Anfrage.
  const rows = query(
    `SELECT id, ${numberCol} AS num FROM ${table} WHERE branch_id = ? AND id IN (${clean.map(() => '?').join(',')})`,
    [branchId, ...clean],
  );
  const out: Record<string, string> = {};
  for (const r of rows) out[s(r.id)] = s(r.num);
  return out;
}

export function refNumbersFor(
  ctx: BusinessReadContext,
  ids: { orders?: readonly string[]; repairs?: readonly string[]; consignments?: readonly string[] },
): RefNumbers {
  return {
    orders: numbersOf(ctx.branchId, 'orders', 'order_number', ids.orders ?? []),
    repairs: numbersOf(ctx.branchId, 'repairs', 'repair_number', ids.repairs ?? []),
    consignments: numbersOf(ctx.branchId, 'consignments', 'consignment_number', ids.consignments ?? []),
  };
}

// ── Kunde: Zahlungen, Erstattungen, zurückgebuchte Forderungen ────────────
export interface CustomerDetailReads {
  payments: Array<{
    id: string; amount: number; method: string; receivedAt: string; notes?: string;
    invoiceNumber: string; invoiceStatus: string; invoiceSpecialMark: boolean; invoiceId: string;
    invoiceNumberFinalizedAt?: string;
  }>;
  refunds: Array<{
    id: string; amount: number; method: string; receivedAt: string; returnNumber: string;
    invoiceId: string; invoiceNumber: string; invoiceStatus: string; invoiceSpecialMark: boolean;
    invoiceNumberFinalizedAt?: string;
    creditNoteId?: string;
  }>;
  creditNoteCancels: Record<string, number>;
  /** v0.8.91 — offene Auftragsanzahlungen des Kunden (getrennt von Rechnungsforderungen und Guthaben). */
  orderDeposits: CustomerOrderDeposits;
}

/**
 * v0.8.91 — die noch offenen Anzahlungen eines Kunden auf seine Aufträge: DIESELBE Regel wie die Abstimmung des
 * Kontos CUSTOMER_DEPOSITS (`domainCustomerDeposits`): Zahlungen, die noch nicht in eine Rechnung umgewandelt sind,
 * an einem nicht stornierten Auftrag, je Auftrag auf den vereinbarten Preis gedeckelt. Was darüber liegt, ist schon
 * Kundenguthaben (ORDER_OVERPAY) und zählt hier nicht. Ein Storno (Erstattung, Guthaben, Verfall), eine Umwandlung
 * oder eine gelöschte Zahlung nimmt die Anzahlung heraus.
 */
export interface CustomerOrderDeposits {
  orders: Array<{
    orderId: string; orderNumber: string; status: string; agreedPrice: number;
    /** Gezahlt, noch nicht verrechnet. */
    paid: number;
    /** Davon offene Anzahlung (höchstens der vereinbarte Preis). */
    open: number;
    /** Der Teil über dem vereinbarten Preis — liegt als Kundenguthaben, nicht hier. */
    toCredit: number;
    payments: Array<{ id: string; amount: number; method: string; cardBrand?: string; paidAt: string }>;
  }>;
  /** Σ open — derselbe Betrag, den das Hauptbuch für diesen Kunden auf CUSTOMER_DEPOSITS führt. */
  total: number;
}

export const EMPTY_ORDER_DEPOSITS: CustomerOrderDeposits = { orders: [], total: 0 };

export function customerOrderDepositsFor(ctx: BusinessReadContext, customerId: string): CustomerOrderDeposits {
  const rows = query(
    `SELECT o.id AS order_id, o.order_number, o.status, o.agreed_price,
            op.id AS payment_id, ${openDepositSql('op')} AS amount, op.method, op.card_brand, op.paid_at
       FROM orders o JOIN order_payments op ON op.order_id = o.id
      WHERE o.customer_id = ? AND o.branch_id = ? AND o.status != 'cancelled' AND ${openDepositSql('op')} > 0.0005
      ORDER BY o.created_at DESC, o.id, op.paid_at ASC, op.created_at ASC, op.id`,
    [customerId, ctx.branchId],
  );
  const byOrder = new Map<string, CustomerOrderDeposits['orders'][number]>();
  for (const r of rows) {
    const id = s(r.order_id);
    let o = byOrder.get(id);
    if (!o) {
      o = { orderId: id, orderNumber: s(r.order_number), status: s(r.status), agreedPrice: n(r.agreed_price), paid: 0, open: 0, toCredit: 0, payments: [] };
      byOrder.set(id, o);
    }
    o.payments.push({
      id: s(r.payment_id), amount: n(r.amount), method: s(r.method),
      ...(r.card_brand ? { cardBrand: s(r.card_brand) } : {}), paidAt: s(r.paid_at),
    });
    o.paid += n(r.amount);
  }
  const R3 = (x: number): number => Math.round(x * 1000) / 1000;
  const orders = [...byOrder.values()].map((o) => {
    const paid = R3(o.paid);
    const open = R3(Math.max(0, Math.min(paid, o.agreedPrice)));
    return { ...o, paid, open, toCredit: R3(Math.max(0, paid - o.agreedPrice)) };
  }).filter((o) => o.paid > 0.0005);
  return { orders, total: R3(orders.reduce((t, o) => t + o.open, 0)) };
}

export function customerDetailReadsFor(ctx: BusinessReadContext, customerId: string): CustomerDetailReads {
  const payRows = query(
    `SELECT p.id, p.amount, p.method, p.received_at, p.notes, i.invoice_number, i.status, i.special_mark, i.number_finalized_at, i.id AS invoice_id
       FROM payments p JOIN invoices i ON i.id = p.invoice_id
      WHERE i.customer_id = ? AND i.branch_id = ?
      ORDER BY p.received_at DESC`,
    [customerId, ctx.branchId],
  );
  const refundRows = query(
    `SELECT sr.id, sr.return_number, sr.refund_paid_amount, sr.refund_method,
            sr.refund_paid_date, sr.invoice_id, i.invoice_number, i.status, i.special_mark, i.number_finalized_at,
            cn.id AS cn_id
       FROM sales_returns sr
       JOIN invoices i ON i.id = sr.invoice_id
       LEFT JOIN credit_notes cn ON cn.sales_return_id = sr.id
      WHERE sr.customer_id = ? AND sr.branch_id = ? AND sr.refund_paid_amount > 0
      ORDER BY sr.refund_paid_date DESC`,
    [customerId, ctx.branchId],
  );
  // Die Gutschrift-Summen je Rechnung dieses Kunden. Die Rechnungsliste kommt aus der
  // DATENBANK, nicht aus dem Rumpf: so kann niemand fremde Kennungen mitschicken.
  const cnRows = query(
    `SELECT cn.invoice_id, COALESCE(SUM(cn.receivable_cancel_amount), 0) AS cancel_amount
       FROM credit_notes cn JOIN invoices i ON i.id = cn.invoice_id
      WHERE i.customer_id = ? AND i.branch_id = ? AND cn.status != 'CANCELLED'
      GROUP BY cn.invoice_id`,
    [customerId, ctx.branchId],
  );
  const creditNoteCancels: Record<string, number> = {};
  for (const r of cnRows) creditNoteCancels[s(r.invoice_id)] = n(r.cancel_amount);

  return {
    payments: payRows.map((r) => ({
      id: s(r.id), amount: n(r.amount), method: s(r.method), receivedAt: s(r.received_at),
      notes: (r.notes as string | null) || undefined,
      invoiceNumber: s(r.invoice_number), invoiceStatus: s(r.status),
      invoiceSpecialMark: Number(r.special_mark) === 1, invoiceId: s(r.invoice_id),
      invoiceNumberFinalizedAt: (r.number_finalized_at as string | null) || undefined,
    })),
    refunds: refundRows.map((r) => ({
      id: s(r.id), amount: n(r.refund_paid_amount), method: s(r.refund_method) || 'cash',
      receivedAt: s(r.refund_paid_date), returnNumber: s(r.return_number),
      invoiceId: s(r.invoice_id), invoiceNumber: s(r.invoice_number), invoiceStatus: s(r.status),
      invoiceSpecialMark: Number(r.special_mark) === 1,
      invoiceNumberFinalizedAt: (r.number_finalized_at as string | null) || undefined,
      creditNoteId: (r.cn_id as string | null) || undefined,
    })),
    creditNoteCancels,
    orderDeposits: customerOrderDepositsFor(ctx, customerId),
  };
}

// ── Auftrag: welche Zeile ist über welchen Einkauf beschafft ──────────────
export interface OrderDetailReads {
  sourced: Array<{ orderLineId: string; purchaseId: string; purchaseNumber: string }>;
}

export function orderDetailReadsFor(ctx: BusinessReadContext, orderId: string): OrderDetailReads {
  const rows = query(
    `SELECT pl.source_order_line_id AS olid, pl.purchase_id AS pid, p.purchase_number AS pnum
       FROM purchase_lines pl
       JOIN purchases p ON p.id = pl.purchase_id
       JOIN order_lines ol ON ol.id = pl.source_order_line_id
       JOIN orders o ON o.id = ol.order_id
      WHERE o.id = ? AND o.branch_id = ? AND p.branch_id = ? AND p.status != 'CANCELLED'`,
    [orderId, ctx.branchId, ctx.branchId],
  );
  return { sourced: rows.map((r) => ({ orderLineId: s(r.olid), purchaseId: s(r.pid), purchaseNumber: s(r.pnum) })) };
}

// ── Lieferant: Zahlungen, Retouren, Ausgaben ─────────────────────────────
export interface SupplierDetailReads {
  payments: Array<{ id: string; purchaseNumber: string; amount: number; method: string; paidAt: string; reference?: string }>;
  returns: Array<{ id: string; returnNumber: string; totalAmount: number; returnDate: string; status: string; refundMethod?: string }>;
  expenses: Array<{
    id: string; expenseNumber: string; description: string; amount: number; paidAmount: number;
    creditPaid: number; expenseDate: string; status: string; relatedModule: string;
    relatedEntityId?: string; orderNumber?: string; repairNumber?: string;
  }>;
}

export function supplierDetailReadsFor(ctx: BusinessReadContext, supplierId: string): SupplierDetailReads {
  const payRows = query(
    `SELECT pp.id, pp.amount, pp.method, pp.paid_at, pp.reference, p.purchase_number
       FROM purchase_payments pp JOIN purchases p ON p.id = pp.purchase_id
      WHERE p.supplier_id = ? AND p.branch_id = ? AND pp.voided_at IS NULL
      ORDER BY pp.paid_at DESC`,
    [supplierId, ctx.branchId],
  );
  const returnRows = query(
    `SELECT id, return_number, total_amount, return_date, status, refund_method
       FROM purchase_returns WHERE supplier_id = ? AND branch_id = ? ORDER BY return_date DESC`,
    [supplierId, ctx.branchId],
  );
  const expenseRows = query(
    `SELECT e.id, e.expense_number, e.description, e.amount, e.paid_amount, e.expense_date, e.status,
            e.related_module, e.related_entity_id,
            o.order_number AS order_number, r.repair_number AS repair_number,
            COALESCE((SELECT SUM(ep.amount) FROM expense_payments ep
                      WHERE ep.expense_id = e.id AND ep.method = 'credit'), 0) AS credit_paid
       FROM expenses e
       LEFT JOIN orders  o ON o.id = e.related_entity_id AND e.related_module = 'order'
       LEFT JOIN repairs r ON r.id = e.related_entity_id AND e.related_module = 'repair'
      WHERE e.supplier_id = ? AND e.branch_id = ?
        AND e.related_module IN ('repair', 'order') AND e.status != 'CANCELLED'
      ORDER BY e.expense_date DESC`,
    [supplierId, ctx.branchId],
  );
  return {
    payments: payRows.map((r) => ({
      id: s(r.id), purchaseNumber: s(r.purchase_number), amount: n(r.amount),
      method: s(r.method), paidAt: s(r.paid_at), reference: (r.reference as string | null) || undefined,
    })),
    returns: returnRows.map((r) => ({
      id: s(r.id), returnNumber: s(r.return_number), totalAmount: n(r.total_amount),
      returnDate: s(r.return_date), status: s(r.status),
      refundMethod: (r.refund_method as string | null) || undefined,
    })),
    expenses: expenseRows.map((r) => ({
      id: s(r.id), expenseNumber: s(r.expense_number), description: s(r.description),
      amount: n(r.amount), paidAmount: n(r.paid_amount), creditPaid: n(r.credit_paid),
      expenseDate: s(r.expense_date), status: s(r.status), relatedModule: s(r.related_module),
      relatedEntityId: (r.related_entity_id as string | null) || undefined,
      orderNumber: (r.order_number as string | null) || undefined,
      repairNumber: (r.repair_number as string | null) || undefined,
    })),
  };
}

// ── Artikel: Verkaufs-, Einkaufs- und Fertigungshistorie ─────────────────
export interface ProductDetailReads {
  sales: Array<{
    invoiceId: string; invoiceNumber: string; status: string; specialMark: boolean;
    numberFinalizedAt?: string;
    issuedAt: string; customerName: string; unitPrice: number; quantity: number; lineTotal: number;
    /** v0.8.124 — für den gemeinsamen Anzeige-Status (Zahlung statt internem PARTIAL/FINAL). */
    grossAmount: number; paidAmount: number;
  }>;
  purchases: Array<{
    purchaseId: string; purchaseNumber: string; status: string; purchaseDate: string;
    supplierName: string; unitPrice: number; quantity: number; lineTotal: number;
  }>;
  production: Array<{
    recordId: string; recordNumber: string; productionDate: string;
    direction: 'input' | 'output'; value: number;
    counterpart: Array<{ productId: string; label: string; value: number }>;
  }>;
  provenance: { supplier: string | null; paidFrom: string | null };
  /** PURCHASE-EDIT D13 — der Einkauf, dem Einkaufspreis und -datum gehören (dort zu korrigieren), oder null. */
  purchaseBound?: { purchaseId: string; purchaseNumber: string } | null;
  /**
   * CUSTOM-ORDER Review — woher der Artikel stammt, wenn er aus einer Order entstand: Art, Order und ALLE Rechnungen
   * mit ihm (auch stornierte) — so bleibt die Herkunft nach einem Rechnungsstorno nachvollziehbar.
   */
  origin?: ProductOrigin | null;
}

export interface ProductOrigin {
  type: 'CUSTOM_ORDER' | 'ORDER';
  orderId: string;
  orderNumber: string;
  invoices: Array<{ invoiceId: string; invoiceNumber: string; status: string; specialMark: boolean; numberFinalizedAt?: string; issuedAt: string }>;
}

/** Die Herkunft eines Artikels aus einer Order (gespeichert am Artikel; Altbestand: über die Verknüpfung der Order). */
export function productOriginOf(productId: string): ProductOrigin | null {
  const p = query('SELECT origin_type, origin_order_id, origin_order_number FROM products WHERE id = ?', [productId])[0];
  let type = s(p?.origin_type), orderId = s(p?.origin_order_id), orderNumber = s(p?.origin_order_number);
  if (!type || !orderId) {
    const o = query(
      `SELECT o.id, o.order_number, o.type, MAX(CASE WHEN ol.material_kind = 'custom' THEN 1 ELSE 0 END) AS custom
         FROM orders o LEFT JOIN order_lines ol ON ol.order_id = o.id AND ol.product_id = ?
        WHERE o.product_id = ? OR ol.id IS NOT NULL GROUP BY o.id ORDER BY o.created_at LIMIT 1`, [productId, productId])[0];
    if (!o) return null;
    type = Number(o.custom) === 1 || s(o.type) === 'custom' ? 'CUSTOM_ORDER' : 'ORDER';
    orderId = s(o.id); orderNumber = s(o.order_number);
  }
  const inv = query(
    `SELECT DISTINCT i.id, i.invoice_number, i.status, i.special_mark, i.number_finalized_at, i.issued_at
       FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id WHERE il.product_id = ? ORDER BY i.issued_at, i.created_at`, [productId]);
  return {
    type: type === 'ORDER' ? 'ORDER' : 'CUSTOM_ORDER', orderId, orderNumber,
    invoices: inv.map((r) => ({ invoiceId: s(r.id), invoiceNumber: s(r.invoice_number), status: s(r.status),
      specialMark: Number(r.special_mark) === 1, numberFinalizedAt: (r.number_finalized_at as string | null) || undefined, issuedAt: s(r.issued_at) })),
  };
}

const LEER_PRODUCT_DETAIL: ProductDetailReads = { sales: [], purchases: [], production: [], provenance: { supplier: null, paidFrom: null }, purchaseBound: null, origin: null };

export function productDetailReadsFor(ctx: BusinessReadContext, productId: string): ProductDetailReads {
  // Zuerst die Frage, wem der Artikel gehört. Gehört er nicht hierher, gibt es nichts —
  // und zwar bevor irgendeine Kindzeile gelesen wird.
  const own = query('SELECT id FROM products WHERE id = ? AND branch_id = ?', [productId, ctx.branchId]);
  if (own.length === 0) return LEER_PRODUCT_DETAIL;

  const saleRows = query(
    `SELECT i.id AS inv_id, i.invoice_number, i.status, i.special_mark, i.number_finalized_at, i.issued_at,
            i.gross_amount, i.paid_amount,
            c.first_name, c.last_name,
            il.unit_price, il.quantity, il.line_total
       FROM invoice_lines il
       JOIN invoices i ON i.id = il.invoice_id
       LEFT JOIN customers c ON c.id = i.customer_id
      WHERE il.product_id = ? AND i.branch_id = ?
        AND i.status IN ('FINAL', 'PARTIAL')
      ORDER BY i.issued_at DESC, i.created_at DESC`,
    [productId, ctx.branchId],
  );
  const purchaseRows = query(
    `SELECT p.id AS pur_id, p.purchase_number, p.status, p.purchase_date,
            s.name AS supplier_name,
            pl.unit_price, pl.quantity, pl.line_total
       FROM purchase_lines pl
       JOIN purchases p ON p.id = pl.purchase_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
      WHERE pl.product_id = ? AND p.branch_id = ?
        AND p.status NOT IN ('DRAFT', 'CANCELLED')
      ORDER BY p.purchase_date DESC, p.created_at DESC`,
    [productId, ctx.branchId],
  );

  const production: ProductDetailReads['production'] = [];
  const inputRows = query(
    `SELECT pi.record_id, pi.input_value, pr.record_number, pr.production_date
       FROM production_inputs pi
       JOIN production_records pr ON pr.id = pi.record_id
      WHERE pi.product_id = ? AND pr.branch_id = ?
      ORDER BY pr.production_date DESC, pr.created_at DESC`,
    [productId, ctx.branchId],
  );
  for (const r of inputRows) {
    const recId = s(r.record_id);
    const counter = query(
      `SELECT po.product_id, po.output_value, p.brand, p.name, p.category_id AS categoryId, p.attributes
         FROM production_outputs po
         LEFT JOIN products p ON p.id = po.product_id
        WHERE po.record_id = ?`,
      [recId],
    );
    production.push({
      recordId: recId, recordNumber: s(r.record_number) || '—', productionDate: s(r.production_date),
      direction: 'input', value: n(r.input_value),
      counterpart: counter.map((cr) => ({
        productId: s(cr.product_id),
        label: productDisplayName(cr) || '(deleted)',
        value: n(cr.output_value),
      })),
    });
  }
  const outputRows = query(
    `SELECT po.record_id, po.output_value, pr.record_number, pr.production_date
       FROM production_outputs po
       JOIN production_records pr ON pr.id = po.record_id
      WHERE po.product_id = ? AND pr.branch_id = ?
      ORDER BY pr.production_date DESC, pr.created_at DESC`,
    [productId, ctx.branchId],
  );
  for (const r of outputRows) {
    const recId = s(r.record_id);
    const counter = query(
      `SELECT pi.product_id, pi.input_value, pi.product_snapshot, p.brand, p.name, p.category_id AS categoryId, p.attributes
         FROM production_inputs pi
         LEFT JOIN products p ON p.id = pi.product_id
        WHERE pi.record_id = ?`,
      [recId],
    );
    production.push({
      recordId: recId, recordNumber: s(r.record_number) || '—', productionDate: s(r.production_date),
      direction: 'output', value: n(r.output_value),
      counterpart: counter.map((cr) => {
        let label = productDisplayName(cr);
        if (!label) {
          // Der Schnappschuss hält fest, was der Posten WAR — auch wenn der Artikel weg ist.
          try {
            const snap = JSON.parse(s(cr.product_snapshot) || '{}') as { brand?: string; name?: string };
            label = productDisplayName(snap);
          } catch { /* kein Schnappschuss */ }
        }
        return { productId: s(cr.product_id), label: label || '(deleted)', value: n(cr.input_value) };
      }),
    });
  }

  const lotRows = query(
    `SELECT DISTINCT s.name AS supplier_name, pp.method AS paid_method
       FROM stock_lots sl
       LEFT JOIN purchases p ON p.id = sl.purchase_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN purchase_payments pp ON pp.purchase_id = sl.purchase_id AND pp.voided_at IS NULL
      WHERE sl.product_id = ? AND sl.branch_id = ? AND sl.status != 'CANCELLED'`,
    [productId, ctx.branchId],
  );
  const suppliers = [...new Set(lotRows.map((r) => s(r.supplier_name)).filter(Boolean))];
  const methods = [...new Set(lotRows.map((r) => s(r.paid_method)).filter(Boolean))];

  return {
    sales: saleRows.map((r) => ({
      invoiceId: s(r.inv_id), invoiceNumber: s(r.invoice_number), status: s(r.status),
      specialMark: Number(r.special_mark) === 1, issuedAt: s(r.issued_at),
      numberFinalizedAt: (r.number_finalized_at as string | null) || undefined,
      customerName: [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || '—',
      unitPrice: n(r.unit_price), quantity: n(r.quantity) || 1, lineTotal: n(r.line_total),
      grossAmount: n(r.gross_amount), paidAmount: n(r.paid_amount),
    })),
    purchases: purchaseRows.map((r) => ({
      purchaseId: s(r.pur_id), purchaseNumber: s(r.purchase_number), status: s(r.status),
      purchaseDate: s(r.purchase_date), supplierName: s(r.supplier_name) || '—',
      unitPrice: n(r.unit_price), quantity: n(r.quantity) || 1, lineTotal: n(r.line_total),
    })),
    production,
    provenance: {
      supplier: suppliers.length > 0 ? suppliers.join(', ') : null,
      paidFrom: methods.length > 0
        ? methods.map((m) => (m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : m)).join(', ')
        : null,
    },
    purchaseBound: purchaseBoundOf(productId),
    origin: productOriginOf(productId),
  };
}

// ── Einkauf anlegen: die Vorlage aus Wareneingang oder Auftrag ───────────
export interface PurchaseCreatePrefill {
  /**
   * MEDIA-INBOX — `mediaIds` sind die Fotos des Eintrags im Medienspeicher; `images` bleibt der
   * Altbestand eines älteren Eintrags. Der Einkauf übernimmt das vorhandene Medium, statt die
   * Bytes noch einmal durch den Rechner zu schicken.
   */
  inbox: { images: string[]; mediaIds: string[]; note: string } | null;
  order: { orderNumber: string; customerName: string } | null;
  lines: Array<{ id: string; productId?: string; description: string; quantity: number }>;
}

export function purchaseCreatePrefillFor(
  ctx: BusinessReadContext,
  params: { inboxId?: string; orderId?: string; lineIds?: readonly string[] },
): PurchaseCreatePrefill {
  let inbox: PurchaseCreatePrefill['inbox'] = null;
  if (params.inboxId) {
    const rows = query('SELECT images, note FROM purchase_inbox WHERE id = ? AND branch_id = ?', [params.inboxId, ctx.branchId]);
    if (rows[0]) {
      let images: string[] = [];
      try {
        const parsed = JSON.parse(s(rows[0].images) || '[]') as unknown;
        if (Array.isArray(parsed)) images = parsed as string[];
      } catch { /* kein Bild */ }
      // MEDIA-INBOX — die Medienkennungen des Eintrags; `images` ist nur noch der Altbestand.
      inbox = { images, mediaIds: inboxGalleryMediaIds(params.inboxId), note: s(rows[0].note) };
    }
  }

  let order: PurchaseCreatePrefill['order'] = null;
  const lines: PurchaseCreatePrefill['lines'] = [];
  if (params.orderId) {
    const ordRows = query(
      `SELECT o.order_number AS onum, c.first_name AS fn, c.last_name AS ln
         FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
        WHERE o.id = ? AND o.branch_id = ?`,
      [params.orderId, ctx.branchId],
    );
    if (ordRows[0]) {
      order = {
        orderNumber: s(ordRows[0].onum),
        customerName: `${s(ordRows[0].fn)} ${s(ordRows[0].ln)}`.trim(),
      };
      const wanted = [...new Set((params.lineIds ?? []).filter((x) => typeof x === 'string' && x))].slice(0, 200);
      if (wanted.length > 0) {
        // Die Zeilen müssen zu GENAU diesem Auftrag gehören — eine fremde Zeilenkennung
        // bringt nichts mit, auch wenn sie im Rumpf steht.
        const rows = query(
          `SELECT ol.id, ol.product_id, ol.description, ol.quantity
             FROM order_lines ol
            WHERE ol.order_id = ? AND ol.id IN (${wanted.map(() => '?').join(',')})`,
          [params.orderId, ...wanted],
        );
        const byId = new Map(rows.map((r) => [s(r.id), r]));
        for (const wid of wanted) {
          const r = byId.get(wid);
          if (!r) continue;
          lines.push({
            id: s(r.id),
            productId: (r.product_id as string | null) || undefined,
            description: s(r.description),
            quantity: n(r.quantity) || 1,
          });
        }
      }
    }
  }
  return { inbox, order, lines };
}
