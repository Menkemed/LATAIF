// ════════════════════════════════════════════════════════════════════════════
// v0.8.123 — „Change payment method": den Zahlweg einer erfassten Zahlung nachträglich berichtigen.
//
// EIN Kern für ALLE echten Geldzahlungen (Adapter unten): Einkaufszahlung, Ausgabenzahlung, Rechnungszahlung,
// Reparatur-Kundenzahlung, Anzahlung eines Auftrags — und (Owner 04.12.2026) Agentenabrechnung, Agentenanteil
// (Auszahlung/Rückzahlung), Partnerbewegung, Partner-Artikelbeteiligung (Beitrag/Auszahlung), Metallverkauf, Darlehen,
// Darlehensrückzahlung, Steuerzahlung, Kunden- und Lieferantenguthaben-Rückzahlung, Lieferanten-Vorauszahlung und
// Altgold (Scrap Gold Ankauf/Verkauf je Teilzahlung). Dieselbe Zahlung bleibt (Kennung, Betrag, Tag, Referenz,
// Erfassung); nur der Weg ändert sich. Das Hauptbuch folgt periodengerecht und ohne eine bestehende Zeile anzufassen:
//   • jede lebende Buchung der Zahlung wird an IHREM Tag gegengebucht (`mirrorOriginalDates`),
//   • dieselben Zeilen (Beträge, Gegenpartei, Aufteilung z. B. Forderung/Guthaben) werden am selben Tag neu gebucht —
//     nur das Geldkonto ist das des neuen Wegs (CASH / BANK / BENEFIT / CARD_CLEARING). Trägt EINE Buchung mehrere
//     Geldzeilen (Altgold: je Teilzahlung eine), wird genau die Zeile dieser Teilzahlung getauscht (`pick`).
// Kartengebühr (Rechnung, Reparatur, Auftrag): die alte Gebühr dieser Zahlung wird an ihrem Tag gegengebucht und
// storniert, eine neue nach dem Satz der gewählten Karte (Normal / Amex / Debit) am Zahlungstag gebucht — nie zwei.
// Ein Modul ohne Kartengebühr (Metallverkauf) bucht auch nach der Änderung keine — wie sein Erfassungsweg.
// Rechnung mit „I collected from customer" + „Deduct Credit Card Fees": der Agentenanteil wird nach der bestehenden
// Regel neu abgeglichen (Differenzbewegung am Zahlungstag; war schon mehr ausgezahlt, steht der Rest als Rückforderung).
//
// Fail-closed: Grund Pflicht, gesehene Fassung des Belegs (ohne Fassungsspalte: der gesehene Weg), nur echte Geldwege
// (keine Guthaben-/Anzahlungs-/Verrechnungszeilen), kein Tag vor dem Buchungsstichtag oder in einem eingereichten/
// VAT-bezahlten Quartal (alter Tag der Buchungen = neuer Tag), keine teilweise zurückerstattete Kartengebühr. In der
// Transaktion des Aufrufers; jeder Fehler (auch eine abgefangene Buchung oder ein nicht geschriebener Abgleich-Eintrag)
// nimmt alles zurück.
// ════════════════════════════════════════════════════════════════════════════
import { v4 as uuid } from 'uuid';
import { getDatabase } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import { trackChange, watchSyncTracks } from '@/core/sync/sync-service';
import { trackInsert } from '@/core/sync/track';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import {
  activeSourceDates, hasLedgerEntries, postEntries, reverseSource, watchLedgerPosts,
  type LedgerAccount, type LedgerEntryInput, type SourceModule,
} from '@/core/ledger/posting';
import { correctionDateIssue, type CorrectionDate } from '@/core/ledger/correction-dates';
import { bookCardFee } from '@/core/finance/card-fee-booking';
import { assertCardFeeConfigured, normalizeCardBrand, type CardBrand } from '@/core/finance/card-fees';
import { reconcileAgentShare } from '@/core/agents/agent-share';
import { vatFingerprint, assertVatUnchanged } from '@/core/tax/vat-period-lock';

export const PAYMENT_KINDS = [
  'purchase', 'expense', 'invoice', 'repair', 'order',
  'agent_settlement', 'agent_share', 'partner', 'partner_item', 'metal', 'loan', 'loan_payment', 'tax',
  'customer_credit_refund', 'supplier_credit_refund', 'supplier_prepayment', 'scrap',
  // Owner 04.12.2026 (2) — Erstattungen aus Auftragsstorno, Verkaufs- und Einkaufsrückgabe; Kommissionsauszahlungen.
  'order_cancel_refund', 'sales_return_refund', 'purchase_return_refund', 'consignment_payout',
  // v0.8.124 (Owner 04.12.2026) — Rückzahlung an den Lieferanten beim Storno einer Einkaufsrückgabe (eigene Buchung) und
  // „Correct Transfer" (interne Umbuchung: Von UND Nach, `newFromMethod` + `newMethod`).
  'purchase_return_repayment', 'bank_transfer',
] as const;
export type PaymentKind = typeof PAYMENT_KINDS[number];
/** Die echten Geldwege. */
export type MoneyMethod = 'cash' | 'bank' | 'benefit' | 'card';
export const MONEY_METHODS: readonly MoneyMethod[] = ['cash', 'bank', 'benefit', 'card'];

const CBB: readonly MoneyMethod[] = ['cash', 'bank', 'benefit'];
/** Welche Wege je Art möglich sind — dieselbe Liste zeigt die Maske (`methodsFor`). Je Art der Erfassungsweg. */
export const ALLOWED_METHODS: Record<PaymentKind, readonly MoneyMethod[]> = {
  purchase: CBB, expense: CBB, invoice: MONEY_METHODS, repair: MONEY_METHODS, order: MONEY_METHODS,
  agent_settlement: CBB, agent_share: CBB, partner: CBB, partner_item: CBB,
  // `METAL_PAYMENT_METHODS` (Mark Sold): cash, bank, card — ohne Kartengebühr.
  metal: ['cash', 'bank', 'card'],
  loan: CBB, loan_payment: CBB,
  // „Record VAT Payment": Kasse oder Bank (`postTaxPayment` bucht genau diese zwei).
  tax: ['cash', 'bank'],
  customer_credit_refund: CBB, supplier_credit_refund: CBB, supplier_prepayment: CBB, scrap: CBB,
  order_cancel_refund: CBB, sales_return_refund: CBB, purchase_return_refund: CBB, consignment_payout: CBB,
  purchase_return_repayment: CBB, bank_transfer: CBB,
};
/** Arten mit Kartengebühr (die Kartenart bestimmt den Satz) — nur dort fragt die Maske nach der Karte. */
export const CARD_FEE_KINDS: readonly PaymentKind[] = ['invoice', 'repair', 'order'];
/**
 * Arten, deren Beleg eine Fassung (`revision`/`version`) trägt: dort ist am PC2 die gesehene Fassung Pflicht. Die
 * übrigen (ohne Fassungsspalte) prüfen den gesehenen Weg (`expectedMethod`) — eine inzwischen geänderte Zahlung wird
 * ebenso abgewiesen.
 */
export const KIND_HAS_REVISION: Record<PaymentKind, boolean> = {
  purchase: true, expense: true, invoice: true, repair: true, order: true,
  agent_settlement: true, agent_share: true, metal: true, loan: true, loan_payment: true, scrap: true,
  partner: false, partner_item: false, tax: false, customer_credit_refund: false, supplier_credit_refund: false,
  supplier_prepayment: false,
  order_cancel_refund: true, sales_return_refund: true, purchase_return_refund: false, consignment_payout: true,
  // Ohne Fassungsspalte: am PC2 zählt der gesehene Weg (Rückzahlung) bzw. die gesehene Richtung (Umbuchung, z. B. CASH_TO_BANK).
  purchase_return_repayment: false, bank_transfer: false,
};

export class PaymentMethodChangeRejected extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; this.name = 'PaymentMethodChangeRejected'; }
}
const nein = (code: string, message: string) => new PaymentMethodChangeRejected(code, message);

export interface PaymentMethodChangeRequest {
  kind: PaymentKind;
  paymentId: string;
  newMethod: MoneyMethod;
  /** Nur bei `card` (und nur bei Arten mit Kartengebühr): Normal / Amex / Debit (bestimmt den Gebührensatz). */
  cardBrand?: CardBrand | null;
  reason: string;
  /** Die Fassung des BELEGS (Einkauf, Ausgabe, Rechnung, Reparatur, Auftrag, Transfer, Darlehen …), die der Bildschirm sah. */
  expectedRevision?: number;
  /** Der Weg, den der Bildschirm sah (z. B. 'bank'). Bei Arten ohne Fassungsspalte die Fassung. Umbuchung: die Richtung. */
  expectedMethod?: string;
  /** v0.8.124 — nur `bank_transfer`: das neue Von-Konto (`newMethod` ist das neue Nach-Konto). */
  newFromMethod?: MoneyMethod;
}

export interface PaymentMethodChanged {
  kind: PaymentKind;
  paymentId: string;
  documentId: string;
  documentNumber: string;
  amount: number;
  paidDay: string;
  oldMethod: string;
  newMethod: string;
  oldCardBrand: CardBrand | null;
  newCardBrand: CardBrand | null;
  ledgerRebooked: boolean;
  cardFeeReversed: number;
  cardFeeBooked: boolean;
  agentShareDifference: number;
  revision: number;
}

export interface PaymentMethodCtx { branchId: string; userId: string; now: string }

// ── Adapter ────────────────────────────────────────────────────────────────

interface LiveRow {
  id: string; transaction_id: string; occurred_at: string; branch_id: string; account: string; direction: string; amount: number;
  counterparty_type: string | null; counterparty_id: string | null; source_line_id: string | null;
  tax_scheme_snapshot: string | null; vat_rate_snapshot: number | null; metadata_json: string | null;
}

interface Loaded {
  documentId: string;
  documentNumber: string;
  /** Die Kopfzeile, die nach der Änderung berührt wird (Fassung/Abgleich) — null: keine. */
  docTable: HeaderTable | null;
  /** Wo die Fassung steht (Tabelle, Spalte, Zeile) — null: keine Fassungsspalte (dann zählt der gesehene Weg). */
  rev: { table: string; col: 'revision' | 'version'; id: string } | null;
  amount: number;
  /** Der gespeicherte Weg (roh, z. B. 'bank_transfer'). */
  rawMethod: string;
  method: MoneyMethod;
  cardBrand: CardBrand | null;
  paidDay: string;
  createdAt: string;
  sourceModule: SourceModule;
  /** Die Quelle im Hauptbuch (Standard: die Kennung der Zahlung; Altgold: das Geschäft). */
  sourceId: string;
  /** Kartengebühr: Modul und Verknüpfung (created_at der Zahlung; bei der Reparatur alle Gebühren des Belegs). */
  feeModule: 'invoice' | 'order' | 'repair' | null;
  feeCreatedAt: string | null;
  allowed: readonly MoneyMethod[];
  /** Trägt die Buchung mehrere Geldzeilen: die Zeilen DIESER Zahlung (sonst: genau eine Zeile mit dem alten Konto). Leer = unerwartet. */
  pick?: (rows: LiveRow[], from: LedgerAccount) => LiveRow[];
  /** Abhängige Buchungen (andere Quellen), deren Zeilen mit dem alten Geldkonto mitwechseln (z. B. die vom Kunden getragene Kartengebühr einer Erstattung). */
  deps?: Array<{ sourceModule: SourceModule; sourceId: string }>;
  /** Eine zusätzliche Prüfung des neuen Wegs (wirft ein Nein). */
  check?: (newMethod: MoneyMethod, depRows: LiveRow[]) => void;
  audit: { module: string; entityType: string; entityId: string };
}

interface Adapter {
  label: string;
  load(paymentId: string, branchId: string): Loaded;
  /** Der gespeicherte Wert für den neuen Weg (z. B. Rechnung: 'bank_transfer'). */
  rowMethod(m: MoneyMethod): string;
  write(paymentId: string, l: Loaded, m: MoneyMethod, brand: CardBrand | null, now: string): void;
  /** Den Kopf berühren (Fassung, Abgleich). Ohne: `updated_at` + Abgleich des `docTable`. */
  touch?(l: Loaded, now: string): void;
}

const F = (v: unknown) => Number(v ?? 0) || 0;
const dayOf = (v: unknown) => String(v ?? '').slice(0, 10);
const S = (v: unknown) => String(v ?? '');

/** Der Geldweg einer gespeicherten Zeile; null = kein Geld (Guthaben, Anzahlung, Verrechnung, Partner …). */
function moneyOf(raw: string): MoneyMethod | null {
  const m = raw.trim().toLowerCase();
  if (m === 'cash') return 'cash';
  if (m === 'bank' || m === 'bank_transfer') return 'bank';
  if (m === 'benefit') return 'benefit';
  if (m === 'card') return 'card';
  return null;
}

export function accountOf(m: MoneyMethod): LedgerAccount {
  switch (m) {
    case 'cash': return 'CASH';
    case 'bank': return 'BANK';
    case 'benefit': return 'BENEFIT';
    case 'card': return 'CARD_CLEARING';
  }
}

function notMoney(raw: string, what: string): PaymentMethodChangeRejected {
  return nein('PAYMENT_NOT_MONEY',
    `This ${what} is not a cash, bank, Benefit or card payment (${raw || 'no method'}) — a credit, deposit or offset is not changed here. Nothing was changed.`);
}

/** Der Geldweg einer Zeile, die nur Bargeld/Bank/Benefit kennt — sonst kein Geld. */
function moneyNoCard(raw: string, what: string): MoneyMethod {
  const m = moneyOf(raw);
  if (!m || m === 'card') throw notMoney(raw, what);
  return m;
}

const rev = (table: string, id: string, col: 'revision' | 'version' = 'revision') => ({ table, col, id });

/** Die Kopftabellen, die eine Zahlwegänderung berührt — geschlossen: eine neue braucht hier einen eigenen Fall. */
type HeaderTable = 'purchases' | 'expenses' | 'invoices' | 'repairs' | 'orders' | 'agent_transfers' | 'precious_metals' | 'debts';

/** Kopf berühren: `updated_at` + Abgleich (die Fassung steigt per Trigger). Jede Tabelle steht wörtlich im Abgleich, damit die
 *  Sync-Prüfung (Manifest-Drift) jeden Schreiber einzeln sieht und eine nicht freigegebene Tabelle auffällt. */
function touchHeader(table: HeaderTable, id: string, now: string): void {
  getDatabase().run(`UPDATE ${table} SET updated_at = ? WHERE id = ?`, [now, id]);
  switch (table) {
    case 'purchases': trackChange('purchases', id, 'update', {}); return;
    case 'expenses': trackChange('expenses', id, 'update', {}); return;
    case 'invoices': trackChange('invoices', id, 'update', {}); return;
    case 'repairs': trackChange('repairs', id, 'update', {}); return;
    case 'orders': trackChange('orders', id, 'update', {}); return;
    case 'agent_transfers': trackChange('agent_transfers', id, 'update', {}); return;
    case 'precious_metals': trackChange('precious_metals', id, 'update', {}); return;
    case 'debts': trackChange('debts', id, 'update', {}); return;
    default: { const unbekannt: never = table; throw new Error(`touchHeader: unknown header table ${String(unbekannt)}`); }
  }
}

const PURCHASE: Adapter = {
  label: 'purchase payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT pp.*, p.purchase_number, p.status AS doc_status, p.branch_id AS doc_branch, p.source_consignment_id, p.notes AS doc_notes
         FROM purchase_payments pp JOIN purchases p ON p.id = pp.purchase_id WHERE pp.id = ?`, [paymentId])[0];
    if (!r || String(r.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such purchase payment');
    if (String(r.doc_status) === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The purchase is cancelled — its payments are not changed.');
    if (r.voided_at) throw nein('PAYMENT_VOIDED', 'This payment is voided — its method is not changed.');
    if (r.source_consignment_id || /^Consignor payout/.test(String(r.doc_notes ?? ''))) {
      throw nein('PAYMENT_CONSIGNMENT', 'This is the payout of a consignment sale — change it as a consignment payout.');
    }
    const raw = String(r.method ?? '');
    const m = moneyNoCard(raw, 'purchase payment');
    return {
      documentId: String(r.purchase_id), documentNumber: String(r.purchase_number ?? ''), docTable: 'purchases',
      rev: rev('purchases', String(r.purchase_id)),
      amount: F(r.amount), rawMethod: raw, method: m, cardBrand: null, paidDay: dayOf(r.paid_at), createdAt: String(r.created_at ?? ''),
      sourceModule: 'PURCHASE_PAYMENT', sourceId: paymentId, feeModule: null, feeCreatedAt: null, allowed: ALLOWED_METHODS.purchase,
      audit: { module: 'Purchase', entityType: 'purchase_payments', entityId: paymentId },
    };
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    getDatabase().run('UPDATE purchase_payments SET method = ? WHERE id = ?', [m, paymentId]);
    trackChange('purchase_payments', paymentId, 'update', {});
  },
};

const EXPENSE: Adapter = {
  label: 'expense payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT ep.*, e.expense_number, e.status AS doc_status, e.branch_id AS doc_branch, e.category
         FROM expense_payments ep JOIN expenses e ON e.id = ep.expense_id WHERE ep.id = ?`, [paymentId])[0];
    if (!r || String(r.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such expense payment');
    if (String(r.doc_status) === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The expense is cancelled — its payments are not changed.');
    if (String(r.category) === 'CardFees') throw nein('PAYMENT_CARD_FEE', 'An automatic card fee follows its card payment — change that payment instead.');
    const raw = String(r.method ?? '');
    const m = moneyNoCard(raw, 'expense payment');
    return {
      documentId: String(r.expense_id), documentNumber: String(r.expense_number ?? ''), docTable: 'expenses',
      rev: rev('expenses', String(r.expense_id)),
      amount: F(r.amount), rawMethod: raw, method: m, cardBrand: null, paidDay: dayOf(r.paid_at), createdAt: String(r.created_at ?? ''),
      sourceModule: 'EXPENSE_PAYMENT', sourceId: paymentId, feeModule: null, feeCreatedAt: null, allowed: ALLOWED_METHODS.expense,
      audit: { module: 'Expense', entityType: 'expense_payments', entityId: paymentId },
    };
  },
  rowMethod: (m) => m,
  write(paymentId, l, m) {
    const db = getDatabase();
    db.run('UPDATE expense_payments SET method = ? WHERE id = ?', [m, paymentId]);
    // Der Sync-Vertrag kennt für expense_payments nur insert/delete (sync-business-schema.json): die volle Zeile als
    // insert — beim Empfänger ein Upsert (applyUpsert). Ein 'update' wiese der Server samt dem ganzen Push ab.
    trackChange('expense_payments', paymentId, 'insert', {});
    // `expenses.payment_method` = der Geldweg der letzten Geldzahlung (Anzeige/Banking-Kopf).
    const last = query(
      `SELECT method FROM expense_payments WHERE expense_id = ? AND method IN ('cash', 'bank', 'benefit')
        ORDER BY paid_at DESC, created_at DESC, rowid DESC LIMIT 1`, [l.documentId])[0];
    if (last) db.run('UPDATE expenses SET payment_method = ? WHERE id = ?', [String(last.method), l.documentId]);
  },
  touch(l) {
    // Die Ausgabe hat keine Spalte updated_at: ihr Kopf wird über den Anzeige-Weg berührt (Fassung weiter per Trigger).
    getDatabase().run('UPDATE expenses SET payment_method = payment_method WHERE id = ?', [l.documentId]);
    trackChange('expenses', l.documentId, 'update', {});
  },
};

const INVOICE: Adapter = {
  label: 'invoice payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT pm.*, i.invoice_number, i.status AS doc_status, i.branch_id AS doc_branch
         FROM payments pm JOIN invoices i ON i.id = pm.invoice_id WHERE pm.id = ?`, [paymentId])[0];
    if (!r || String(r.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such invoice payment');
    if (String(r.doc_status) === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The invoice is cancelled — its payments are not changed.');
    const raw = String(r.method ?? '');
    const m = moneyOf(raw);
    if (!m) throw notMoney(raw, 'invoice payment');
    return {
      documentId: String(r.invoice_id), documentNumber: String(r.invoice_number ?? ''), docTable: 'invoices',
      rev: rev('invoices', String(r.invoice_id)),
      amount: F(r.amount), rawMethod: raw, method: m, cardBrand: m === 'card' ? normalizeCardBrand(r.card_brand ?? undefined) : null,
      paidDay: dayOf(r.received_at), createdAt: String(r.created_at ?? ''),
      sourceModule: 'PAYMENT', sourceId: paymentId, feeModule: 'invoice', feeCreatedAt: String(r.created_at ?? ''), allowed: ALLOWED_METHODS.invoice,
      audit: { module: 'Invoice', entityType: 'payments', entityId: paymentId },
    };
  },
  rowMethod: (m) => (m === 'bank' ? 'bank_transfer' : m),
  write(paymentId, _l, m, brand) {
    getDatabase().run('UPDATE payments SET method = ?, card_brand = ? WHERE id = ?', [INVOICE.rowMethod(m), m === 'card' ? brand : null, paymentId]);
    trackChange('payments', paymentId, 'update', {});
  },
};

const REPAIR: Adapter = {
  label: 'repair payment',
  load(paymentId, branchId) {
    // Die Kundenzahlung einer Reparatur steht am Beleg; ihre Kennung ist die der Buchung (`customer_payment_ledger_id`).
    const r = query(
      `SELECT id, repair_number, status, branch_id, invoice_id, customer_paid_amount, customer_payment_method, customer_card_brand,
              customer_payment_date, customer_payment_ledger_id, updated_at
         FROM repairs WHERE customer_payment_ledger_id = ?`, [paymentId])[0];
    if (!r || String(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such repair payment');
    if (String(r.status ?? '').toUpperCase() === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The repair is cancelled — its payment is not changed.');
    if (r.invoice_id) throw nein('PAYMENT_ON_INVOICE', 'This repair is invoiced — the money is on the invoice; change the payment there.');
    const raw = String(r.customer_payment_method ?? '');
    const m = moneyOf(raw);
    if (!m) throw notMoney(raw, 'repair payment');
    return {
      documentId: String(r.id), documentNumber: String(r.repair_number ?? ''), docTable: 'repairs',
      rev: rev('repairs', String(r.id)),
      amount: F(r.customer_paid_amount), rawMethod: raw, method: m,
      cardBrand: m === 'card' ? normalizeCardBrand(r.customer_card_brand ?? undefined) : null,
      paidDay: dayOf(r.customer_payment_date), createdAt: String(r.updated_at ?? ''),
      sourceModule: 'REPAIR_PAYMENT', sourceId: paymentId, feeModule: 'repair', feeCreatedAt: null, allowed: ALLOWED_METHODS.repair,
      audit: { module: 'Repair', entityType: 'repairs', entityId: String(r.id) },
    };
  },
  rowMethod: (m) => m,
  write(_paymentId, l, m, brand, now) {
    // „Customer paid with" (Soll) und der gebuchte Weg (Ist) gemeinsam — sonst buchte das nächste Speichern der Maske neu.
    getDatabase().run(
      `UPDATE repairs SET customer_paid_from = ?, customer_payment_method = ?, customer_card_brand = ?, updated_at = ? WHERE id = ?`,
      [m, m, m === 'card' ? brand : null, now, l.documentId]);
  },
};

const ORDER: Adapter = {
  label: 'order down payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT op.*, o.order_number, o.status AS doc_status, o.branch_id AS doc_branch
         FROM order_payments op JOIN orders o ON o.id = op.order_id WHERE op.id = ?`, [paymentId])[0];
    if (!r || String(r.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such order payment');
    if (String(r.doc_status ?? '').toUpperCase() === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The order is cancelled — its payments are not changed.');
    if (Number(r.converted_to_invoice ?? 0) === 1) {
      throw nein('PAYMENT_ON_INVOICE', 'This down payment was carried over to the invoice — change the payment there.');
    }
    // CUSTOM-ORDER K2 — auch eine TEILWEISE angerechnete Anzahlung trägt bereits eine Rechnung: nicht automatisch ändern.
    if (r.open_amount !== null && r.open_amount !== undefined && F(r.open_amount) < F(r.amount) - 0.0005) {
      throw nein('PAYMENT_ON_INVOICE', 'Part of this down payment is already applied to an invoice — its method is not changed automatically.');
    }
    const raw = String(r.method ?? '') || 'cash';
    const m = moneyOf(raw);
    if (!m) throw notMoney(raw, 'order payment');
    return {
      documentId: String(r.order_id), documentNumber: String(r.order_number ?? ''), docTable: 'orders',
      rev: rev('orders', String(r.order_id)),
      amount: F(r.amount), rawMethod: raw, method: m, cardBrand: m === 'card' ? normalizeCardBrand(r.card_brand ?? undefined) : null,
      paidDay: dayOf(r.paid_at), createdAt: String(r.created_at ?? ''),
      sourceModule: 'ORDER_PAYMENT', sourceId: paymentId, feeModule: 'order', feeCreatedAt: String(r.created_at ?? ''), allowed: ALLOWED_METHODS.order,
      audit: { module: 'Order', entityType: 'order_payments', entityId: paymentId },
    };
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m, brand) {
    getDatabase().run('UPDATE order_payments SET method = ?, card_brand = ? WHERE id = ?', [m, m === 'card' ? brand : null, paymentId]);
    trackChange('order_payments', paymentId, 'update', {});
  },
};

// ── Owner 04.12.2026 — die übrigen echten Geldzahlungen ─────────────────────

/** Gemeinsamer Teil einer Zahlung ohne Kartengebühr. */
function plain(p: {
  documentId: string; documentNumber: string; docTable: HeaderTable | null; rev: Loaded['rev']; amount: unknown; raw: string;
  method: MoneyMethod; paidAt: unknown; createdAt: unknown; sourceModule: SourceModule; sourceId: string; kind: PaymentKind;
  audit: Loaded['audit']; pick?: Loaded['pick'];
}): Loaded {
  return {
    documentId: p.documentId, documentNumber: p.documentNumber, docTable: p.docTable, rev: p.rev,
    amount: F(p.amount), rawMethod: p.raw, method: p.method, cardBrand: null, paidDay: dayOf(p.paidAt), createdAt: S(p.createdAt),
    sourceModule: p.sourceModule, sourceId: p.sourceId, feeModule: null, feeCreatedAt: null, allowed: ALLOWED_METHODS[p.kind],
    audit: p.audit, ...(p.pick ? { pick: p.pick } : {}),
  };
}

/** Agentenabrechnung ohne Rechnung (Settle, Legacy-Pfad `agent_settlement_payments`). */
const AGENT_SETTLEMENT: Adapter = {
  label: 'agent settlement payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT asp.*, at.branch_id AS doc_branch, at.invoice_id AS doc_invoice, a.name AS agent_name
         FROM agent_settlement_payments asp JOIN agent_transfers at ON at.id = asp.transfer_id
         LEFT JOIN agents a ON a.id = at.agent_id WHERE asp.id = ?`, [paymentId])[0];
    if (!r || S(r.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such agent settlement payment');
    if (r.doc_invoice) throw nein('PAYMENT_ON_INVOICE', 'This agent transfer is invoiced — the money is on the invoice; change the payment there.');
    const raw = S(r.method);
    return plain({
      documentId: S(r.transfer_id), documentNumber: S(r.agent_name) || S(r.transfer_id).slice(0, 8), docTable: 'agent_transfers',
      rev: rev('agent_transfers', S(r.transfer_id)), amount: r.amount, raw, method: moneyNoCard(raw, 'agent settlement payment'),
      paidAt: r.paid_at, createdAt: r.created_at, sourceModule: 'AGENT_SETTLEMENT', sourceId: paymentId, kind: 'agent_settlement',
      audit: { module: 'Agent', entityType: 'agent_settlement_payments', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    getDatabase().run('UPDATE agent_settlement_payments SET method = ? WHERE id = ?', [m, paymentId]);
    // Sync-Vertrag: agent_settlement_payments nur insert/delete — die volle Zeile als insert (Upsert beim Empfänger).
    trackChange('agent_settlement_payments', paymentId, 'insert', {});
  },
};

/** Agentenanteil „I collected": Auszahlung an den Agenten (PAYMENT) oder seine Rückzahlung (REPAYMENT). */
const AGENT_SHARE: Adapter = {
  label: 'agent share payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT m.*, a.name AS agent_name FROM agent_share_movements m LEFT JOIN agents a ON a.id = m.agent_id WHERE m.id = ?`, [paymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such agent share payment');
    if (r.reversed_at) throw nein('PAYMENT_VOIDED', 'This agent share payment is reversed — its method is not changed.');
    if (S(r.kind) !== 'PAYMENT' && S(r.kind) !== 'REPAYMENT') throw notMoney(S(r.kind).toLowerCase(), 'agent share movement');
    const raw = S(r.method);
    return plain({
      documentId: S(r.transfer_id), documentNumber: S(r.agent_name) || S(r.transfer_id).slice(0, 8), docTable: 'agent_transfers',
      rev: rev('agent_transfers', S(r.transfer_id)), amount: r.amount, raw, method: moneyNoCard(raw, 'agent share payment'),
      paidAt: r.occurred_at, createdAt: r.created_at, sourceModule: 'AGENT_SHARE', sourceId: paymentId, kind: 'agent_share',
      audit: { module: 'Agent', entityType: 'agent_share_movements', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    // agent_share_movements steht nicht im Sync-Vertrag (wie beim Erfassen): abgeglichen werden Buchung und Transfer.
    getDatabase().run('UPDATE agent_share_movements SET method = ? WHERE id = ?', [m, paymentId]);
  },
};

/** Partner: Einlage, Entnahme, Gewinnausschüttung (`partner_transactions`). */
const PARTNER: Adapter = {
  label: 'partner transaction',
  load(paymentId, branchId) {
    const r = query('SELECT * FROM partner_transactions WHERE id = ?', [paymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such partner transaction');
    const raw = S(r.method);
    return plain({
      documentId: paymentId, documentNumber: S(r.transaction_number), docTable: null, rev: null, amount: r.amount, raw,
      method: moneyNoCard(raw, 'partner transaction'), paidAt: r.transaction_date, createdAt: r.created_at,
      sourceModule: 'PARTNER_TX', sourceId: paymentId, kind: 'partner',
      audit: { module: 'Partner', entityType: 'partner_transactions', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    // Der Zahlstatus (PENDING/PAID, „Confirm") bleibt — die Korrektur ändert nur den Weg.
    getDatabase().run('UPDATE partner_transactions SET method = ? WHERE id = ?', [m, paymentId]);
    trackChange('partner_transactions', paymentId, 'update', {});
  },
};

/** Partner-Artikelbeteiligung: Beitrag (CONTRIBUTION) oder Auszahlung (PAYOUT) mit echtem Geld. */
const PARTNER_ITEM: Adapter = {
  label: 'partner item payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT m.*, p.purchase_number FROM item_partner_movements m LEFT JOIN purchases p ON p.id = m.purchase_id WHERE m.id = ?`, [paymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such partner item payment');
    if (r.cancelled_at) throw nein('PAYMENT_VOIDED', 'This partner movement is cancelled — its method is not changed.');
    if (S(r.kind) !== 'CONTRIBUTION' && S(r.kind) !== 'PAYOUT') throw notMoney(S(r.kind).toLowerCase(), 'partner item movement');
    const raw = S(r.method);
    return plain({
      documentId: paymentId, documentNumber: S(r.purchase_number), docTable: null, rev: null, amount: r.amount, raw,
      method: moneyNoCard(raw, 'partner item payment'), paidAt: r.occurred_at, createdAt: r.created_at,
      sourceModule: 'PARTNER_ITEM', sourceId: paymentId, kind: 'partner_item',
      audit: { module: 'Partner', entityType: 'item_partner_movements', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    // item_partner_movements steht nicht im Sync-Vertrag (wie beim Erfassen): abgeglichen wird die Buchung.
    getDatabase().run('UPDATE item_partner_movements SET method = ? WHERE id = ?', [m, paymentId]);
  },
};

/** Metallverkauf („Mark Sold", `metal_payments`) — ohne Kartengebühr, wie der Erfassungsweg. */
const METAL: Adapter = {
  label: 'metal sale payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT mp.*, pm.branch_id AS doc_branch, pm.metal_type FROM metal_payments mp JOIN precious_metals pm ON pm.id = mp.metal_id WHERE mp.id = ?`,
      [paymentId])[0];
    if (!r || S(r.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such metal payment');
    const raw = S(r.method);
    const m = moneyOf(raw);
    if (!m) throw notMoney(raw, 'metal payment');
    return plain({
      documentId: S(r.metal_id), documentNumber: S(r.metal_type) || S(r.metal_id).slice(0, 8), docTable: 'precious_metals',
      rev: rev('precious_metals', S(r.metal_id)), amount: r.amount, raw, method: m, paidAt: r.paid_at, createdAt: r.created_at,
      sourceModule: 'METAL_PAYMENT', sourceId: paymentId, kind: 'metal',
      audit: { module: 'Metals', entityType: 'metal_payments', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    getDatabase().run('UPDATE metal_payments SET method = ? WHERE id = ?', [m, paymentId]);
    // Sync-Vertrag: metal_payments nur insert — die volle Zeile als insert (Upsert beim Empfänger).
    trackChange('metal_payments', paymentId, 'insert', {});
  },
};

/** Darlehen selbst (Geld gegeben / erhalten, `debts.source`). */
const LOAN: Adapter = {
  label: 'loan',
  load(paymentId, branchId) {
    const r = query('SELECT * FROM debts WHERE id = ?', [paymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such loan');
    if (S(r.status).toUpperCase() === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The loan is cancelled — its method is not changed.');
    const raw = S(r.source);
    return plain({
      documentId: paymentId, documentNumber: S(r.loan_number), docTable: null, rev: rev('debts', paymentId), amount: r.amount, raw,
      method: moneyNoCard(raw, 'loan'), paidAt: r.created_at, createdAt: r.created_at, sourceModule: 'LOAN', sourceId: paymentId, kind: 'loan',
      audit: { module: 'Loan', entityType: 'debts', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m, _b, now) {
    getDatabase().run('UPDATE debts SET source = ?, updated_at = ? WHERE id = ?', [m, now, paymentId]);
    trackChange('debts', paymentId, 'update', {});
  },
};

/** Darlehensrückzahlung (`debt_payments`) — keine Verrechnung. */
const LOAN_PAYMENT: Adapter = {
  label: 'loan repayment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT dp.*, d.branch_id AS doc_branch, d.status AS doc_status, d.loan_number FROM debt_payments dp JOIN debts d ON d.id = dp.debt_id WHERE dp.id = ?`,
      [paymentId])[0];
    if (!r || S(r.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such loan repayment');
    if (S(r.doc_status).toUpperCase() === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The loan is cancelled — its repayments are not changed.');
    const raw = S(r.source);
    return plain({
      documentId: S(r.debt_id), documentNumber: S(r.loan_number), docTable: 'debts', rev: rev('debts', S(r.debt_id)), amount: r.amount, raw,
      method: moneyNoCard(raw, 'loan repayment'), paidAt: r.paid_at, createdAt: r.created_at,
      sourceModule: 'LOAN_PAYMENT', sourceId: paymentId, kind: 'loan_payment',
      audit: { module: 'Loan', entityType: 'debt_payments', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    getDatabase().run('UPDATE debt_payments SET source = ? WHERE id = ?', [m, paymentId]);
    // Sync-Vertrag: debt_payments nur insert — die volle Zeile als insert (Upsert beim Empfänger).
    trackChange('debt_payments', paymentId, 'insert', {});
  },
};

/** Steuerzahlung („Record VAT Payment", `tax_payments`) — Kasse oder Bank. */
const TAX: Adapter = {
  label: 'tax payment',
  load(paymentId, branchId) {
    const r = query('SELECT * FROM tax_payments WHERE id = ?', [paymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such tax payment');
    const raw = S(r.source);
    return plain({
      documentId: paymentId, documentNumber: `${S(r.year)} Q${S(r.quarter)}`, docTable: null, rev: null, amount: r.amount, raw,
      method: moneyNoCard(raw, 'tax payment'), paidAt: r.paid_at, createdAt: r.created_at, sourceModule: 'TAX_PAYMENT', sourceId: paymentId,
      kind: 'tax', audit: { module: 'Tax', entityType: 'tax_payments', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    // tax_payments steht nicht im Sync-Vertrag (wie beim Erfassen): abgeglichen wird die Buchung.
    getDatabase().run('UPDATE tax_payments SET source = ? WHERE id = ?', [m, paymentId]);
  },
};

/** Auszahlung an einen Kunden auf seinen Rückzahlungsanspruch (`customer_credit_refunds`). */
const CUSTOMER_CREDIT_REFUND: Adapter = {
  label: 'customer credit refund',
  load(paymentId, branchId) {
    const r = query(
      `SELECT r.*, i.invoice_number FROM customer_credit_refunds r LEFT JOIN invoices i ON i.id = r.invoice_id WHERE r.id = ?`, [paymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such customer credit refund');
    const raw = S(r.method);
    return plain({
      documentId: paymentId, documentNumber: S(r.invoice_number) || S(r.reference), docTable: null, rev: null, amount: r.amount, raw,
      method: moneyNoCard(raw, 'customer credit refund'), paidAt: r.paid_at, createdAt: r.created_at,
      sourceModule: 'CUSTOMER_CREDIT_REFUND', sourceId: paymentId, kind: 'customer_credit_refund',
      audit: { module: 'Customer', entityType: 'customer_credit_refunds', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    getDatabase().run('UPDATE customer_credit_refunds SET method = ? WHERE id = ?', [m, paymentId]);
  },
};

/** Geldeingang auf ein Lieferanten-Guthaben (`supplier_credit_refunds`). */
const SUPPLIER_CREDIT_REFUND: Adapter = {
  label: 'supplier credit refund',
  load(paymentId, branchId) {
    const r = query('SELECT * FROM supplier_credit_refunds WHERE id = ?', [paymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such supplier credit refund');
    const raw = S(r.method);
    return plain({
      documentId: paymentId, documentNumber: S(r.reference), docTable: null, rev: null, amount: r.amount, raw,
      method: moneyNoCard(raw, 'supplier credit refund'), paidAt: r.received_at, createdAt: r.created_at,
      sourceModule: 'SUPPLIER_CREDIT_REFUND', sourceId: paymentId, kind: 'supplier_credit_refund',
      audit: { module: 'Supplier', entityType: 'supplier_credit_refunds', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    getDatabase().run('UPDATE supplier_credit_refunds SET method = ? WHERE id = ?', [m, paymentId]);
  },
};

const CASH_ACCOUNTS: Record<string, MoneyMethod> = { CASH: 'cash', BANK: 'bank', BENEFIT: 'benefit' };

/** Vorauszahlung an einen Lieferanten (Standalone-Guthaben `supplier_credits`). Der Weg steht nur in der Buchung. */
const SUPPLIER_PREPAYMENT: Adapter = {
  label: 'supplier prepayment',
  load(paymentId, branchId) {
    const r = query('SELECT * FROM supplier_credits WHERE id = ?', [paymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such supplier prepayment');
    if (r.source_purchase_id || r.source_return_id) throw notMoney('credit', 'supplier credit');
    const geld = liveRows('SUPPLIER_PREPAYMENT', paymentId).find((x) => CASH_ACCOUNTS[x.account]);
    if (!geld) throw nein('PAYMENT_NO_LEDGER', 'This supplier credit has no live cash, bank or Benefit booking (no prepayment, or already refunded). Nothing was changed.');
    const raw = CASH_ACCOUNTS[geld.account];
    return plain({
      documentId: paymentId, documentNumber: S(r.note).slice(0, 40), docTable: null, rev: null, amount: r.amount, raw, method: raw,
      paidAt: geld.occurred_at, createdAt: r.created_at, sourceModule: 'SUPPLIER_PREPAYMENT', sourceId: paymentId, kind: 'supplier_prepayment',
      audit: { module: 'Supplier', entityType: 'supplier_credits', entityId: paymentId },
    });
  },
  rowMethod: (m) => m,
  // Die Guthaben-Zeile trägt keinen Weg — nur die Buchung (oben) und das Audit.
  write() { /* nichts */ },
};

/** Altgold (Scrap Gold): eine Teilzahlung des Ankaufs (OUT, an den Verkäufer) oder Verkaufs (IN, vom Käufer). */
const SCRAP: Adapter = {
  label: 'scrap gold payment',
  load(paymentId, branchId) {
    const r = query(
      `SELECT stp.*, st.branch_id AS doc_branch, st.status AS doc_status, st.trade_number, st.trade_date
         FROM scrap_trade_payments stp JOIN scrap_trades st ON st.id = stp.scrap_trade_id WHERE stp.id = ?`, [paymentId])[0];
    if (!r || S(r.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such scrap gold payment');
    if (S(r.doc_status).toLowerCase() === 'cancelled') throw nein('DOCUMENT_CANCELLED', 'The trade is cancelled — its payments are not changed.');
    const raw = S(r.method);
    const art = S(r.direction) === 'OUT' ? 'purchase_out' : 'sale_in';
    const amount = F(r.amount);
    // Die Buchung des Geschäfts trägt je Teilzahlung eine Geldzeile: genau die dieser Teilzahlung (Richtung, Weg, Betrag).
    // Zwei gleiche Teilzahlungen sind gleichwertig — die erste passende.
    const pick = (rows: LiveRow[], from: LedgerAccount): LiveRow[] => {
      const hit = rows.find((x) => {
        if (x.account !== from || Math.abs(Number(x.amount) - amount) > 0.0005) return false;
        let meta: Record<string, unknown> = {};
        try { meta = x.metadata_json ? JSON.parse(x.metadata_json) : {}; } catch { meta = {}; }
        return meta.kind === art && String(meta.method ?? '') === raw;
      });
      return hit ? [hit] : [];
    };
    return plain({
      documentId: S(r.scrap_trade_id), documentNumber: S(r.trade_number), docTable: null,
      rev: rev('scrap_trades', S(r.scrap_trade_id), 'version'), amount, raw, method: moneyNoCard(raw, 'scrap gold payment'),
      paidAt: r.trade_date, createdAt: r.created_at, sourceModule: 'SCRAP_TRADE', sourceId: S(r.scrap_trade_id), kind: 'scrap',
      audit: { module: 'Scrap', entityType: 'scrap_trade_payments', entityId: paymentId }, pick,
    });
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m) {
    // scrap_trades / scrap_trade_payments stehen nicht im Sync-Vertrag (wie beim Erfassen): abgeglichen wird die Buchung.
    getDatabase().run('UPDATE scrap_trade_payments SET method = ? WHERE id = ?', [m, paymentId]);
  },
  touch(l, now) {
    // Kopf: die „primäre Methode" je Richtung (erste Teilzahlung, wie beim Speichern) und die Fassung.
    const first = (dir: 'OUT' | 'IN') => query(
      `SELECT method FROM scrap_trade_payments WHERE scrap_trade_id = ? AND direction = ? ORDER BY position, created_at LIMIT 1`,
      [l.documentId, dir])[0]?.method ?? null;
    getDatabase().run(
      `UPDATE scrap_trades SET payment_method_purchase = COALESCE(?, payment_method_purchase), payment_method_sale = COALESCE(?, payment_method_sale),
         updated_at = ?, version = version + 1, sync_status = 'pending' WHERE id = ?`,
      [first('OUT'), first('IN'), now, l.documentId]);
  },
};

// ── Owner 04.12.2026 (2) — Erstattungen und Kommissionsauszahlungen ──────────

/** Die eine lebende Geldzeile einer Buchung (Kasse/Bank/Benefit) in der gegebenen Richtung. */
function moneyRow(rows: LiveRow[], direction: 'DEBIT' | 'CREDIT'): LiveRow | null {
  const hits = rows.filter((x) => CASH_ACCOUNTS[x.account] && x.direction === direction);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Erstattung beim Storno eines Auftrags („Cancel order" → Refund). Der Weg steht nur in der Buchung
 * (`ORDER_CANCEL` / `refund:<Auftrag>`); Kennung der Zahlung = der Auftrag.
 */
const ORDER_CANCEL_REFUND: Adapter = {
  label: 'order cancellation refund',
  load(orderId, branchId) {
    const r = query('SELECT id, branch_id, order_number, status FROM orders WHERE id = ?', [orderId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such order');
    if (S(r.status).toLowerCase() !== 'cancelled') throw nein('PAYMENT_NOT_FOUND', 'This order is not cancelled — it has no cancellation refund.');
    const sourceId = `refund:${orderId}`;
    const geld = moneyRow(liveRows('ORDER_CANCEL', sourceId), 'CREDIT');
    if (!geld) throw nein('PAYMENT_NO_LEDGER', 'This order has no live cash, bank or Benefit refund booking (kept as credit or forfeited). Nothing was changed.');
    const raw = CASH_ACCOUNTS[geld.account];
    return plain({
      documentId: orderId, documentNumber: S(r.order_number), docTable: 'orders', rev: rev('orders', orderId), amount: geld.amount, raw,
      method: raw, paidAt: geld.occurred_at, createdAt: geld.occurred_at, sourceModule: 'ORDER_CANCEL', sourceId, kind: 'order_cancel_refund',
      audit: { module: 'Order', entityType: 'orders', entityId: orderId },
    });
  },
  rowMethod: (m) => m,
  // Der Auftrag trägt keinen Erstattungsweg — nur die Buchung (oben), der Kopf (Fassung) und das Audit.
  write() { /* nichts */ },
};

/**
 * Ausgezahlte Erstattung einer Verkaufsrückgabe (`sales_returns.refund_method`). Das Geld steht in der Gutschrift
 * (`CREDIT_NOTE`, eine Geldzeile). Die vom Kunden getragene Kartengebühr (`REFUND` `cardfee-refund:<Rückgabe>:…`,
 * Soll Kasse/Bank) wechselt mit. Eine Erstattung AUF die Karte bleibt ausgeschlossen: dort hängt die Gebühr am Weg.
 */
const SALES_RETURN_REFUND: Adapter = {
  label: 'sales return refund',
  load(returnId, branchId) {
    const r = query(
      'SELECT id, branch_id, return_number, status, refund_method, refund_paid_amount FROM sales_returns WHERE id = ?', [returnId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such sales return');
    if (S(r.status).toUpperCase() === 'REJECTED') throw nein('DOCUMENT_CANCELLED', 'The return is cancelled — its refund is not changed.');
    const raw = S(r.refund_method);
    if (raw === 'card') {
      throw nein('PAYMENT_CARD_REFUND',
        'This refund went back to the card — the processor fee refund depends on it, so it is not changed automatically. Nothing was changed.');
    }
    const m = moneyNoCard(raw, 'sales return refund');
    if (!(F(r.refund_paid_amount) > 0)) throw nein('PAYMENT_NO_LEDGER', 'No refund has been paid out on this return yet. Nothing was changed.');
    const cn = query(`SELECT id FROM credit_notes WHERE sales_return_id = ? AND status != 'CANCELLED' LIMIT 1`, [returnId])[0];
    if (!cn) throw nein('PAYMENT_NO_LEDGER', 'This return has no live credit note. Nothing was changed.');
    const cnId = S(cn.id);
    const geld = moneyRow(liveRows('CREDIT_NOTE', cnId), 'CREDIT');
    if (!geld) throw nein('PAYMENT_NO_LEDGER', 'The credit note of this return shows no single cash, bank or Benefit refund line. Nothing was changed.');
    const deps = query(
      `SELECT DISTINCT source_id FROM ledger_entries WHERE source_module = 'REFUND' AND source_id LIKE ?`, [`cardfee-refund:${returnId}:%`])
      .map((x) => ({ sourceModule: 'REFUND' as SourceModule, sourceId: S(x.source_id) }));
    return {
      ...plain({
        documentId: returnId, documentNumber: S(r.return_number), docTable: null, rev: rev('sales_returns', returnId), amount: geld.amount, raw,
        method: m, paidAt: geld.occurred_at, createdAt: geld.occurred_at, sourceModule: 'CREDIT_NOTE', sourceId: cnId, kind: 'sales_return_refund',
        audit: { module: 'Sales', entityType: 'sales_returns', entityId: returnId },
        pick: (rows, from) => rows.filter((x) => x.account === from && x.direction === 'CREDIT'),
      }),
      deps,
      check(newMethod, depRows) {
        // Die Gebühr trägt der Kunde nur bei Kasse/Bank (Weg ③ der Erstattung) — Benefit kennt diesen Weg nicht.
        if (depRows.length > 0 && newMethod === 'benefit') {
          throw nein('REFUND_CARD_FEE_LINKED',
            'The customer carried the card fee on this refund (cash/bank) — it cannot move to Benefit automatically. Nothing was changed.');
        }
      },
    };
  },
  rowMethod: (m) => m,
  write(returnId, l, m) {
    const db = getDatabase();
    db.run('UPDATE sales_returns SET refund_method = ? WHERE id = ?', [m, returnId]);
    trackChange('sales_returns', returnId, 'update', {});
    db.run('UPDATE credit_notes SET refund_method = ? WHERE id = ?', [m, l.sourceId]);
    trackChange('credit_notes', l.sourceId, 'update', {});
  },
  // Die Fassung steigt per Trigger mit dem Weg (oben); sales_returns hat kein updated_at.
  touch() { /* nichts */ },
};

/** Erstattung einer Lieferantenrückgabe in Geld (`purchase_returns.refund_method`; Erstattung + getrennt erstattete Zusatzkosten). */
const PURCHASE_RETURN_REFUND: Adapter = {
  label: 'purchase return refund',
  load(returnId, branchId) {
    const r = query(
      `SELECT id, branch_id, return_number, status, refund_method, refund_amount, COALESCE(added_cost_refund, 0) AS added
         FROM purchase_returns WHERE id = ?`, [returnId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such purchase return');
    if (S(r.status).toUpperCase() === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The return is cancelled — its refund is not changed.');
    const raw = S(r.refund_method);
    const m = moneyNoCard(raw, 'purchase return refund');
    return plain({
      documentId: returnId, documentNumber: S(r.return_number), docTable: null, rev: null, amount: F(r.refund_amount) + F(r.added), raw,
      method: m, paidAt: liveRows('PURCHASE_RETURN', returnId)[0]?.occurred_at ?? '', createdAt: '', sourceModule: 'PURCHASE_RETURN', sourceId: returnId,
      kind: 'purchase_return_refund', audit: { module: 'Purchase', entityType: 'purchase_returns', entityId: returnId },
      // Erstattung und getrennt erstattete Zusatzkosten kommen auf demselben Weg zurück — beide Zeilen wechseln.
      pick: (rows, from) => rows.filter((x) => x.account === from && x.direction === 'DEBIT'),
    });
  },
  rowMethod: (m) => m,
  write(returnId, _l, m) {
    getDatabase().run('UPDATE purchase_returns SET refund_method = ? WHERE id = ?', [m, returnId]);
    trackChange('purchase_returns', returnId, 'update', {});
  },
};

/**
 * v0.8.124 — die Rückzahlung an den Lieferanten beim Storno einer echten Einkaufsrückgabe (eigene Kennung
 * `purchase_returns.refund_repaid_id`, Quelle `PURCHASE_RETURN_REPAYMENT`: Soll A/P, Haben Geld). Der Beleg ist storniert —
 * das ist hier der Normalfall; geändert wird nur der Weg der Rückzahlung, nie die ursprüngliche Erstattung.
 */
const PURCHASE_RETURN_REPAYMENT: Adapter = {
  label: 'supplier repayment',
  load(repaymentId, branchId) {
    const r = query(
      `SELECT id, branch_id, return_number, status, refund_repaid_method, refund_repaid_amount, refund_repaid_id
         FROM purchase_returns WHERE refund_repaid_id = ?`, [repaymentId])[0];
    if (!r || S(r.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such supplier repayment');
    const raw = S(r.refund_repaid_method);
    return plain({
      documentId: S(r.id), documentNumber: S(r.return_number), docTable: null, rev: null, amount: r.refund_repaid_amount, raw,
      method: moneyNoCard(raw, 'supplier repayment'), paidAt: liveRows('PURCHASE_RETURN_REPAYMENT', repaymentId)[0]?.occurred_at ?? '',
      createdAt: '', sourceModule: 'PURCHASE_RETURN_REPAYMENT', sourceId: repaymentId, kind: 'purchase_return_repayment',
      audit: { module: 'Purchase', entityType: 'purchase_returns', entityId: S(r.id) },
    });
  },
  rowMethod: (m) => m,
  write(repaymentId, l, m) {
    getDatabase().run('UPDATE purchase_returns SET refund_repaid_method = ? WHERE id = ? AND refund_repaid_id = ?', [m, l.documentId, repaymentId]);
    trackChange('purchase_returns', l.documentId, 'update', {});
  },
  touch() { /* kein Kopf mit Fassung; die Zeile ist gemeldet */ },
};

/** v0.8.124 — „Correct Transfer" hat keinen Ein-Weg-Adapter (zwei Konten); der eigene Ablauf steht unten (`correctBankTransfer`). */
const BANK_TRANSFER_KIND: Adapter = {
  label: 'internal transfer',
  load() { throw nein('PAYMENT_KIND_INVALID', 'An internal transfer is corrected with "Correct Transfer" (from and to).'); },
  rowMethod: (m) => m,
  write() { /* nie */ },
};

/**
 * Kommission: NUR der Weg einer Auszahlung an den Einlieferer — Eigentum, Verkauf und Abrechnung bleiben unberührt.
 *  (a) Auszahlung ohne Rechnung („Pay Out Consignor"): Buchung `CONSIGNMENT_PAYOUT` mit eigener Kennung.
 *  (b) Verkauf mit Rechnung: die Zahlung am automatischen Einkauf beim Einlieferer (`purchase_payments`).
 */
const CONSIGNMENT_PAYOUT: Adapter = {
  label: 'consignment payout',
  load(paymentId, branchId) {
    const pp = query(
      `SELECT pp.*, p.purchase_number, p.status AS doc_status, p.branch_id AS doc_branch, p.source_consignment_id, p.notes AS doc_notes
         FROM purchase_payments pp JOIN purchases p ON p.id = pp.purchase_id WHERE pp.id = ?`, [paymentId])[0];
    if (pp) {
      if (S(pp.doc_branch) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such consignment payout');
      if (!pp.source_consignment_id && !/^Consignor payout/.test(S(pp.doc_notes))) {
        throw nein('PAYMENT_NOT_FOUND', 'This is not a consignment payout — change it as a purchase payment.');
      }
      if (S(pp.doc_status) === 'CANCELLED') throw nein('DOCUMENT_CANCELLED', 'The purchase is cancelled — its payments are not changed.');
      if (pp.voided_at) throw nein('PAYMENT_VOIDED', 'This payment is voided — its method is not changed.');
      const raw = S(pp.method);
      return plain({
        documentId: S(pp.purchase_id), documentNumber: S(pp.purchase_number), docTable: 'purchases', rev: rev('purchases', S(pp.purchase_id)),
        amount: pp.amount, raw, method: moneyNoCard(raw, 'consignment payout'), paidAt: pp.paid_at, createdAt: pp.created_at,
        sourceModule: 'PURCHASE_PAYMENT', sourceId: paymentId, kind: 'consignment_payout',
        audit: { module: 'Consignment', entityType: 'purchase_payments', entityId: paymentId },
      });
    }
    const rows = liveRows('CONSIGNMENT_PAYOUT', paymentId);
    if (rows.length === 0) {
      const any = query(`SELECT 1 FROM ledger_entries WHERE source_module = 'CONSIGNMENT_PAYOUT' AND source_id = ? LIMIT 1`, [paymentId]).length > 0;
      throw any ? nein('PAYMENT_VOIDED', 'This payout is reversed — its method is not changed.') : nein('PAYMENT_NOT_FOUND', 'no such consignment payout');
    }
    const geld = moneyRow(rows, 'CREDIT');
    if (!geld) throw nein('PAYMENT_LEDGER_UNEXPECTED', 'The booking of this payout shows no single cash, bank or Benefit line. Nothing was changed.');
    let meta: Record<string, unknown> = {};
    try { meta = geld.metadata_json ? JSON.parse(geld.metadata_json) : {}; } catch { meta = {}; }
    const conId = S(meta.consignmentId);
    const con = query('SELECT id, branch_id, consignment_number FROM consignments WHERE id = ?', [conId])[0];
    if (!con || S(con.branch_id) !== branchId) throw nein('PAYMENT_NOT_FOUND', 'no such consignment payout');
    const raw = CASH_ACCOUNTS[geld.account];
    return plain({
      documentId: conId, documentNumber: S(con.consignment_number), docTable: null, rev: rev('consignments', conId), amount: geld.amount, raw,
      method: raw, paidAt: geld.occurred_at, createdAt: geld.occurred_at, sourceModule: 'CONSIGNMENT_PAYOUT', sourceId: paymentId,
      kind: 'consignment_payout', audit: { module: 'Consignment', entityType: 'consignments', entityId: conId },
    });
  },
  rowMethod: (m) => m,
  write(paymentId, l, m, _b, now) {
    const db = getDatabase();
    if (l.sourceModule === 'PURCHASE_PAYMENT') {
      db.run('UPDATE purchase_payments SET method = ? WHERE id = ?', [m, paymentId]);
      trackChange('purchase_payments', paymentId, 'update', {});
      return;
    }
    // Die Kommission zeigt den Weg ihrer LETZTEN Auszahlung (`payout_method`, wie beim Auszahlen gesetzt).
    const letzte = query(
      `SELECT account FROM ledger_entries e1 WHERE source_module = 'CONSIGNMENT_PAYOUT' AND direction = 'CREDIT' AND reverses_entry_id IS NULL
          AND account IN ('CASH', 'BANK', 'BENEFIT') AND metadata_json LIKE ?
          AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)
        ORDER BY occurred_at DESC, created_at DESC LIMIT 1`, [`%"consignmentId":"${l.documentId}"%`])[0];
    const weg = letzte ? CASH_ACCOUNTS[S(letzte.account)] : m;
    db.run('UPDATE consignments SET payout_method = ?, updated_at = ? WHERE id = ?', [weg === 'bank' ? 'bank_transfer' : weg, now, l.documentId]);
    trackChange('consignments', l.documentId, 'update', {});
  },
  // (b) der Einkauf: updated_at + Abgleich (Fassung per Trigger); (a) die Kommission ist oben schon berührt.
  touch(l, now) { if (l.docTable) touchHeader(l.docTable, l.documentId, now); },
};

const ADAPTERS: Record<PaymentKind, Adapter> = {
  purchase: PURCHASE, expense: EXPENSE, invoice: INVOICE, repair: REPAIR, order: ORDER,
  agent_settlement: AGENT_SETTLEMENT, agent_share: AGENT_SHARE, partner: PARTNER, partner_item: PARTNER_ITEM, metal: METAL,
  loan: LOAN, loan_payment: LOAN_PAYMENT, tax: TAX, customer_credit_refund: CUSTOMER_CREDIT_REFUND,
  supplier_credit_refund: SUPPLIER_CREDIT_REFUND, supplier_prepayment: SUPPLIER_PREPAYMENT, scrap: SCRAP,
  order_cancel_refund: ORDER_CANCEL_REFUND, sales_return_refund: SALES_RETURN_REFUND, purchase_return_refund: PURCHASE_RETURN_REFUND,
  consignment_payout: CONSIGNMENT_PAYOUT,
  purchase_return_repayment: PURCHASE_RETURN_REPAYMENT, bank_transfer: BANK_TRANSFER_KIND,
};

// ── Hauptbuch ──────────────────────────────────────────────────────────────

function liveRows(sourceModule: SourceModule, sourceId: string): LiveRow[] {
  return query(
    `SELECT e1.id, e1.transaction_id, e1.occurred_at, e1.branch_id, e1.account, e1.direction, e1.amount, e1.counterparty_type,
            e1.counterparty_id, e1.source_line_id, e1.tax_scheme_snapshot, e1.vat_rate_snapshot, e1.metadata_json
       FROM ledger_entries e1
      WHERE e1.source_module = ? AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)
      ORDER BY e1.occurred_at, e1.entry_no`, [sourceModule, sourceId]) as unknown as LiveRow[];
}

/**
 * Gegenbuchung an den Originaltagen, dann dieselben Zeilen am selben Tag mit dem neuen Geldkonto. `swapId`: nur diese
 * Zeile wird getauscht (eine Buchung mit mehreren Geldzeilen); sonst jede Zeile mit dem alten Konto.
 */
function rebookMoneyLeg(sourceModule: SourceModule, sourceId: string, rows: LiveRow[], from: LedgerAccount, to: LedgerAccount,
  newRowMethod: string, now: string, reason: string, swapIds: readonly string[] | null): void {
  const swapSet = swapIds ? new Set(swapIds) : null;
  reverseSource(sourceModule, sourceId, now, { mirrorOriginalDates: true, metadata: { paymentMethodChange: true, reason } });
  const byTx = new Map<string, LiveRow[]>();
  for (const r of rows) { const l = byTx.get(r.transaction_id) ?? []; l.push(r); byTx.set(r.transaction_id, l); }
  for (const tx of byTx.values()) {
    const lines: LedgerEntryInput[] = tx.map((r) => {
      const swap = swapSet ? swapSet.has(r.id) : r.account === from;
      let meta: Record<string, unknown> = {};
      try { meta = r.metadata_json ? JSON.parse(r.metadata_json) : {}; } catch { meta = {}; }
      // Mit gezielten Zeilen tragen nur sie den neuen Weg (die anderen Teilzahlungen behalten ihren).
      if ('method' in meta && (swapSet ? swap : true)) meta.method = newRowMethod;
      if ('refundMethod' in meta && (swapSet ? swap : true)) meta.refundMethod = newRowMethod;
      return {
        account: (swap ? to : r.account) as LedgerAccount,
        direction: r.direction as LedgerEntryInput['direction'],
        amount: Number(r.amount),
        ...(r.counterparty_type ? { counterpartyType: r.counterparty_type as LedgerEntryInput['counterpartyType'] } : {}),
        ...(r.counterparty_id ? { counterpartyId: r.counterparty_id } : {}),
        ...(r.source_line_id ? { sourceLineId: r.source_line_id } : {}),
        ...(r.tax_scheme_snapshot ? { taxSchemeSnapshot: r.tax_scheme_snapshot } : {}),
        ...(r.vat_rate_snapshot !== null && r.vat_rate_snapshot !== undefined ? { vatRateSnapshot: Number(r.vat_rate_snapshot) } : {}),
        metadata: { ...meta, ...(swap ? { paymentMethodChangedFrom: from } : {}) },
      };
    });
    postEntries(lines, { occurredAt: tx[0].occurred_at, sourceModule, sourceId, branchId: tx[0].branch_id });
  }
}

interface FeeRow { id: string; amount: number; created_at: string; expense_number: string }

function activeFees(l: Loaded): FeeRow[] {
  if (!l.feeModule) return [];
  const params: unknown[] = [l.feeModule, l.documentId];
  let sql = `SELECT id, amount, created_at, expense_number FROM expenses
              WHERE category = 'CardFees' AND related_module = ? AND related_entity_id = ? AND status != 'CANCELLED'`;
  if (l.feeCreatedAt) { sql += ' AND created_at = ?'; params.push(l.feeCreatedAt); }
  return query(sql, params) as unknown as FeeRow[];
}

/** Wurde von der Kartengebühr dieser Rechnung schon etwas zurückerstattet (Retoure, Slice 5)? */
function feeRefunded(l: Loaded): boolean {
  if (l.feeModule !== 'invoice') return false;
  return query(
    `SELECT 1 FROM ledger_entries WHERE source_module = 'REFUND' AND metadata_json LIKE '%CardFeesRefund%' AND metadata_json LIKE ? LIMIT 1`,
    [`%${l.documentId}%`]).length > 0;
}

function revisionNow(l: Loaded): number {
  if (!l.rev) return 0;
  return Number(query(`SELECT ${l.rev.col} AS v FROM ${l.rev.table} WHERE id = ?`, [l.rev.id])[0]?.v ?? 0);
}

// ── Prüfen (rein lesend) ─────────────────────────────────────────────────────

export interface PaymentMethodPlan {
  loaded: Loaded;
  newMethod: MoneyMethod;
  newBrand: CardBrand | null;
  rows: LiveRow[];
  fees: FeeRow[];
  moneyLegChanges: boolean;
  feeChanges: boolean;
  /** Die getauschten Zeilen bei einer Buchung mit mehreren Geldzeilen. */
  swapIds: string[] | null;
  /** Abhängige Quellen mit ihren lebenden Zeilen (Konto = altes Geldkonto). */
  depRows: Array<{ sourceModule: SourceModule; sourceId: string; rows: LiveRow[] }>;
}

function cleanReason(raw: unknown): string {
  const r = typeof raw === 'string' ? raw.trim() : '';
  if (!r) throw nein('PAYMENT_METHOD_REASON_REQUIRED', 'Please enter a reason for changing the payment method.');
  if (r.length > 500) throw nein('PAYMENT_METHOD_REASON_TOO_LONG', 'The reason is too long (at most 500 characters).');
  return r;
}

export function planPaymentMethodChange(req: PaymentMethodChangeRequest, ctx: PaymentMethodCtx): PaymentMethodPlan {
  const adapter = ADAPTERS[req.kind];
  if (!adapter) throw nein('PAYMENT_KIND_INVALID', `unknown payment kind: ${String(req.kind)}`);
  cleanReason(req.reason);
  const l = adapter.load(req.paymentId, ctx.branchId);
  if (req.expectedRevision !== undefined && l.rev) {
    const now = revisionNow(l);
    if (now !== req.expectedRevision) {
      throw nein('RECORD_CHANGED', `this record changed since you opened it (you saw ${req.expectedRevision}, it is now ${now}) — reload and try again`);
    }
  }
  if (req.expectedMethod !== undefined && req.expectedMethod !== null && moneyOf(String(req.expectedMethod)) !== l.method) {
    throw nein('RECORD_CHANGED', `this payment changed since you opened it (you saw ${String(req.expectedMethod)}, it is now ${l.rawMethod}) — reload and try again`);
  }
  const newMethod = req.newMethod;
  if (!MONEY_METHODS.includes(newMethod) || !l.allowed.includes(newMethod)) {
    throw nein('PAYMENT_METHOD_INVALID', `A ${adapter.label} can be ${l.allowed.join(', ')} — not ${String(newMethod)}.`);
  }
  // Kartenart nur, wo sie den Gebührensatz bestimmt (Rechnung, Reparatur, Auftrag).
  const newBrand: CardBrand | null = newMethod === 'card' && l.feeModule ? normalizeCardBrand(req.cardBrand ?? undefined) : null;
  if (newMethod === l.method && newBrand === l.cardBrand && adapter.rowMethod(newMethod) === l.rawMethod) {
    throw nein('PAYMENT_METHOD_UNCHANGED', 'The payment already has this method.');
  }
  if (!(l.amount > 0)) throw nein('PAYMENT_AMOUNT_INVALID', 'This payment has no amount — nothing to change.');
  const rows = liveRows(l.sourceModule, l.sourceId);
  if (rows.length === 0) throw nein('PAYMENT_NO_LEDGER', 'This payment has no live accounting entry. It has to be reconciled first. Nothing was changed.');
  const from = accountOf(l.method);
  const to = accountOf(newMethod);
  const moneyLegChanges = from !== to;
  let swapIds: string[] | null = null;
  if (moneyLegChanges) {
    if (l.pick) {
      const hits = l.pick(rows, from);
      if (hits.length === 0) {
        throw nein('PAYMENT_LEDGER_UNEXPECTED', `The booking does not show the ${from} line of this payment — it is not changed automatically. Nothing was changed.`);
      }
      swapIds = hits.map((h) => h.id);
    } else {
      const hits = rows.filter((r) => r.account === from);
      const other = rows.filter((r) => r.account === to);
      if (hits.length !== 1 || other.length > 0) {
        throw nein('PAYMENT_LEDGER_UNEXPECTED', `The booking of this payment does not show exactly one ${from} line — it is not changed automatically. Nothing was changed.`);
      }
    }
  }
  // Abhängige Buchungen: ihre lebenden Zeilen mit dem alten Geldkonto wechseln mit.
  const depRows = (l.deps ?? [])
    .map((d) => ({ ...d, rows: liveRows(d.sourceModule, d.sourceId) }))
    .filter((d) => d.rows.some((r) => r.account === from));
  if (l.check) l.check(newMethod, depRows.flatMap((d) => d.rows));
  // Kartengebühr: alt (diese Zahlung) und neu — nur in Modulen mit Kartengebühr.
  const fees = l.method === 'card' ? activeFees(l) : [];
  if (fees.length > 1) {
    throw nein('CARD_FEE_AMBIGUOUS', 'Several card fees belong to this payment — it is not changed automatically. Nothing was changed.');
  }
  if (l.method === 'card' && feeRefunded(l)) {
    throw nein('CARD_FEE_REFUNDED', 'Part of the card fee of this invoice was already refunded with a return — the payment method is not changed. Nothing was changed.');
  }
  const feeChanges = !!l.feeModule && (l.method === 'card' || newMethod === 'card');
  if (newMethod === 'card' && l.feeModule) {
    try { assertCardFeeConfigured(ctx.branchId, newBrand); }
    catch (e) { throw nein('CARD_FEE_NOT_CONFIGURED', e instanceof Error ? e.message : String(e)); }
  }
  // Stichtag und gemeldete Quartale: der Tag der Buchungen (Gegen- und Neubuchung) und der Gebühr.
  const dates: CorrectionDate[] = [
    ...rows.map((r) => ({ iso: r.occurred_at, what: `the ${adapter.label}` })),
    ...depRows.flatMap((d) => d.rows.map((r) => ({ iso: r.occurred_at, what: 'its dependent booking' }))),
    ...fees.flatMap((f) => activeSourceDates('EXPENSE', f.id).map((iso) => ({ iso, what: 'its card fee' }))),
  ];
  const issue = correctionDateIssue(ctx.branchId, dates);
  if (issue) throw nein((issue as { code?: string }).code ?? 'CORRECTION_DATE_LOCKED', issue.message);
  return { loaded: l, newMethod, newBrand, rows, fees, moneyLegChanges, feeChanges, swapIds, depRows };
}

// ── Schreiben ────────────────────────────────────────────────────────────────

export function changePaymentMethodInHouse(req: PaymentMethodChangeRequest, ctx: PaymentMethodCtx): PaymentMethodChanged {
  if (req.kind === 'bank_transfer') return correctBankTransfer(req, ctx);
  const reason = cleanReason(req.reason);
  const plan = planPaymentMethodChange(req, ctx);
  const { loaded: l, newMethod, newBrand, rows } = plan;
  const adapter = ADAPTERS[req.kind];
  const pruefeBuchungen = watchLedgerPosts('change payment method');
  const pruefeAbgleich = watchSyncTracks('change payment method');
  const vatVorher = req.kind === 'invoice' ? vatFingerprint(l.documentId) : null;
  const db = getDatabase();
  const newRowMethod = adapter.rowMethod(newMethod);
  const paidAt = rows[0].occurred_at;

  // 1) Geld: Gegenbuchung an den Originaltagen + dieselben Zeilen mit dem neuen Konto.
  if (plan.moneyLegChanges) {
    rebookMoneyLeg(l.sourceModule, l.sourceId, rows, accountOf(l.method), accountOf(newMethod), newRowMethod, ctx.now, reason, plan.swapIds);
    // Abhängige Buchungen ebenso (Gegenbuchung am Originaltag, dieselben Zeilen mit dem neuen Konto).
    for (const d of plan.depRows) {
      rebookMoneyLeg(d.sourceModule, d.sourceId, d.rows, accountOf(l.method), accountOf(newMethod), newRowMethod, ctx.now, reason, null);
    }
  }

  // 2) Kartengebühr: die alte an ihrem Tag gegenbuchen und stornieren …
  let cardFeeReversed = 0;
  for (const f of plan.fees) {
    db.run(`UPDATE expenses SET status = 'CANCELLED', paid_amount = 0 WHERE id = ?`, [f.id]);
    trackChange('expenses', f.id, 'update', {});
    if (hasLedgerEntries('EXPENSE', f.id)) {
      reverseSource('EXPENSE', f.id, ctx.now, { mirrorOriginalDates: true, metadata: { paymentMethodChange: true, reason } });
    }
    cardFeeReversed += Number(f.amount) || 0;
  }

  // 3) Die Zahlung trägt den neuen Weg (Kennung, Betrag, Tag, Referenz bleiben).
  adapter.write(req.paymentId, l, newMethod, newBrand, ctx.now);

  // … und die neue nach dem Satz der gewählten Karte am Zahlungstag (dieselbe Verknüpfung über created_at).
  let cardFeeBooked = false;
  if (newMethod === 'card' && plan.feeChanges) {
    const createdAt = l.feeCreatedAt ?? plan.fees[0]?.created_at ?? ctx.now;
    const feeId = bookCardFee({
      branchId: ctx.branchId, userId: ctx.userId, amount: l.amount, brand: newBrand ?? 'normal',
      relatedModule: l.feeModule ?? req.kind, relatedEntityId: l.documentId, label: l.documentNumber || l.documentId.slice(0, 8),
      createdAt, occurredAt: paidAt,
    });
    cardFeeBooked = !!feeId;
  }

  // 4) Agentenanteil („I collected" + Deduct Credit Card Fees): Differenz am Zahlungstag nach der bestehenden Regel.
  let agentShareDifference = 0;
  if (req.kind === 'invoice' && plan.feeChanges) {
    let transfers: Record<string, unknown>[] = [];
    try {
      transfers = query(`SELECT transfer_id FROM agent_transfer_collection WHERE invoice_id = ? AND mode = 'CUSTOMER'`, [l.documentId]);
    } catch { transfers = []; }
    for (const t of transfers) agentShareDifference += reconcileAgentShare(String(t.transfer_id), paidAt);
  }

  // 5) Beleg: Fassung weiter, Abgleich; Verlauf mit Grund.
  if (adapter.touch) adapter.touch(l, ctx.now);
  else if (l.docTable) touchHeader(l.docTable, l.documentId, ctx.now);
  if (req.kind === 'purchase') {
    const editNo = Number(query('SELECT COUNT(*) AS c FROM purchase_edits WHERE purchase_id = ?', [l.documentId])[0]?.c ?? 0) + 1;
    db.run(
      `INSERT INTO purchase_edits (id, branch_id, purchase_id, edit_no, reason, kinds, correction_kind, old_snapshot, new_snapshot, edited_by, edited_at)
       VALUES (?, ?, ?, ?, ?, 'PAYMENT_METHOD', NULL, ?, ?, ?, ?)`,
      [uuid(), ctx.branchId, l.documentId, editNo, reason,
        JSON.stringify({ paymentId: req.paymentId, method: l.rawMethod }), JSON.stringify({ paymentId: req.paymentId, method: newRowMethod }),
        ctx.userId || null, ctx.now],
    );
  }
  logAuditOrThrow({
    module: l.audit.module, entityType: l.audit.entityType, entityId: l.audit.entityId,
    action: 'UPDATE', field: 'payment_method',
    oldValue: { method: l.rawMethod, cardBrand: l.cardBrand, amount: l.amount, paidDay: l.paidDay },
    newValue: { method: newRowMethod, cardBrand: newBrand, reason, paymentId: req.paymentId, kind: req.kind, document: l.documentNumber },
    actor: { branchId: ctx.branchId, userId: ctx.userId },
  });
  if (vatVorher) assertVatUnchanged(ctx.branchId, vatVorher, vatFingerprint(l.documentId));
  pruefeBuchungen();
  pruefeAbgleich();
  return {
    kind: req.kind, paymentId: req.paymentId, documentId: l.documentId, documentNumber: l.documentNumber, amount: l.amount,
    paidDay: l.paidDay, oldMethod: l.rawMethod, newMethod: newRowMethod, oldCardBrand: l.cardBrand, newCardBrand: newBrand,
    ledgerRebooked: plan.moneyLegChanges, cardFeeReversed: Math.round(cardFeeReversed * 1000) / 1000, cardFeeBooked,
    agentShareDifference: Math.round(agentShareDifference * 1000) / 1000,
    revision: revisionNow(l),
  };
}

/** Die gesehene Fassung des Belegs einer Zahlung (für den Bildschirm/den PC2-Auftrag); 0 = keine Fassungsspalte. */
export function documentRevisionOf(kind: PaymentKind, paymentId: string, branchId: string): number {
  if (kind === 'bank_transfer') return 0;
  return revisionNow(ADAPTERS[kind].load(paymentId, branchId));
}

// ── v0.8.124 — „Correct Transfer": Von und Nach einer internen Umbuchung ───────────────────────────────────────

const ACCOUNT_KEY: Record<'cash' | 'bank' | 'benefit', string> = { cash: 'CASH', bank: 'BANK', benefit: 'BENEFIT' };
/** Die Richtung aus Von/Nach (z. B. cash → bank = CASH_TO_BANK); dieselben sechs wie beim Erfassen. */
export function transferDirectionOf(from: MoneyMethod, to: MoneyMethod): string {
  return `${ACCOUNT_KEY[from as 'cash']}_TO_${ACCOUNT_KEY[to as 'cash']}`;
}
/** Von/Nach einer gespeicherten Richtung; null = unbekannt. */
export function transferEndsOf(direction: string): { from: MoneyMethod; to: MoneyMethod } | null {
  const m = /^(CASH|BANK|BENEFIT)_TO_(CASH|BANK|BENEFIT)$/.exec(String(direction ?? '').toUpperCase());
  if (!m || m[1] === m[2]) return null;
  return { from: m[1].toLowerCase() as MoneyMethod, to: m[2].toLowerCase() as MoneyMethod };
}

/**
 * Beide Konten einer Umbuchung in EINEM Schritt: die alte Buchung am Originaltag gegengebucht, dieselben zwei Zeilen
 * am Originaltag mit den neuen Konten neu gebucht. Kennung, Betrag, Datum und Notiz bleiben; nur `direction` wechselt.
 * Dieselben Regeln wie jede Wegkorrektur: Grund, gesehene Richtung, Stichtag/VAT-Sperre, Audit, Abgleich, nur ADMIN.
 */
function correctBankTransfer(req: PaymentMethodChangeRequest, ctx: PaymentMethodCtx): PaymentMethodChanged {
  const reason = cleanReason(req.reason);
  const t = query('SELECT * FROM bank_transfers WHERE id = ?', [req.paymentId])[0];
  if (!t || S(t.branch_id) !== ctx.branchId) throw nein('PAYMENT_NOT_FOUND', 'no such internal transfer');
  const oldDir = S(t.direction);
  const alt = transferEndsOf(oldDir);
  if (!alt) throw nein('PAYMENT_LEDGER_UNEXPECTED', `This transfer has an unknown direction (${oldDir}) — it is not changed automatically. Nothing was changed.`);
  if (req.expectedMethod !== undefined && req.expectedMethod !== null && String(req.expectedMethod).toUpperCase() !== oldDir.toUpperCase()) {
    throw nein('RECORD_CHANGED', `this transfer changed since you opened it (you saw ${String(req.expectedMethod)}, it is now ${oldDir}) — reload and try again`);
  }
  const from = req.newFromMethod;
  const to = req.newMethod;
  if (!from || !CBB.includes(from) || !CBB.includes(to)) {
    throw nein('PAYMENT_METHOD_INVALID', 'An internal transfer goes between cash, bank and Benefit — choose both accounts.');
  }
  if (from === to) throw nein('TRANSFER_SAME_ACCOUNT', 'From and To must be different accounts. Nothing was changed.');
  const newDir = transferDirectionOf(from, to);
  if (newDir === oldDir.toUpperCase()) throw nein('PAYMENT_METHOD_UNCHANGED', 'The transfer already goes this way.');
  const amount = Number(t.amount) || 0;
  if (!(amount > 0)) throw nein('PAYMENT_AMOUNT_INVALID', 'This transfer has no amount — nothing to change.');
  const rows = liveRows('BANK_TRANSFER', req.paymentId);
  if (rows.length === 0) throw nein('PAYMENT_NO_LEDGER', 'This transfer has no live accounting entry. Nothing was changed.');
  const dr = rows.filter((r) => r.direction === 'DEBIT');
  const cr = rows.filter((r) => r.direction === 'CREDIT');
  if (rows.length !== 2 || dr.length !== 1 || cr.length !== 1 || dr[0].account !== accountOf(alt.to) || cr[0].account !== accountOf(alt.from)
    || Math.round(Number(dr[0].amount) * 1000) !== Math.round(amount * 1000) || Math.round(Number(cr[0].amount) * 1000) !== Math.round(amount * 1000)) {
    throw nein('PAYMENT_LEDGER_UNEXPECTED', 'The booking of this transfer does not show exactly its two lines — it is not changed automatically. Nothing was changed.');
  }
  const issue = correctionDateIssue(ctx.branchId, rows.map((r) => ({ iso: r.occurred_at, what: 'the internal transfer' })));
  if (issue) throw nein((issue as { code?: string }).code ?? 'CORRECTION_DATE_LOCKED', issue.message);

  const pruefeBuchungen = watchLedgerPosts('correct transfer');
  const pruefeAbgleich = watchSyncTracks('correct transfer');
  // Alte Buchung am Originaltag neutralisieren, die korrigierte am selben Tag — beide Konten zugleich, nichts doppelt.
  reverseSource('BANK_TRANSFER', req.paymentId, ctx.now, { mirrorOriginalDates: true, metadata: { transferCorrection: true, reason } });
  const meta = (r: LiveRow): Record<string, unknown> => { try { return r.metadata_json ? JSON.parse(r.metadata_json) : {}; } catch { return {}; } };
  postEntries([
    { account: accountOf(to), direction: 'DEBIT', amount: Number(dr[0].amount), counterpartyType: 'INTERNAL',
      metadata: { ...meta(dr[0]), direction: newDir, transferCorrectedFrom: oldDir } },
    { account: accountOf(from), direction: 'CREDIT', amount: Number(cr[0].amount), counterpartyType: 'INTERNAL',
      metadata: { ...meta(cr[0]), direction: newDir, transferCorrectedFrom: oldDir } },
  ], { occurredAt: dr[0].occurred_at, sourceModule: 'BANK_TRANSFER', sourceId: req.paymentId, branchId: dr[0].branch_id });
  getDatabase().run('UPDATE bank_transfers SET direction = ? WHERE id = ?', [newDir, req.paymentId]);
  // `bank_transfers` erlaubt im Abgleich nur insert/delete — die geänderte Zeile geht als insert (beim Empfänger ein Upsert).
  trackInsert('bank_transfers', req.paymentId, { amount, direction: newDir });
  logAuditOrThrow({
    module: 'Banking', entityType: 'bank_transfers', entityId: req.paymentId, action: 'UPDATE', field: 'direction',
    oldValue: { direction: oldDir, amount, transferDate: S(t.transfer_date) },
    newValue: { direction: newDir, reason, kind: 'bank_transfer', paymentId: req.paymentId },
    actor: { branchId: ctx.branchId, userId: ctx.userId },
  });
  pruefeBuchungen();
  pruefeAbgleich();
  return {
    kind: 'bank_transfer', paymentId: req.paymentId, documentId: req.paymentId, documentNumber: '', amount,
    paidDay: dayOf(dr[0].occurred_at), oldMethod: oldDir, newMethod: newDir, oldCardBrand: null, newCardBrand: null,
    ledgerRebooked: true, cardFeeReversed: 0, cardFeeBooked: false, agentShareDifference: 0, revision: 0,
  };
}
