// ════════════════════════════════════════════════════════════════════════════
// v0.8.123 — „Change payment method": den Zahlweg einer erfassten Zahlung nachträglich berichtigen.
//
// EIN Kern für fünf Zahlungsarten (Adapter unten): Einkaufszahlung, Ausgabenzahlung, Rechnungszahlung, Reparatur-
// Kundenzahlung, Anzahlung eines Auftrags. Dieselbe Zahlung bleibt (Kennung, Betrag, Tag, Referenz, Erfassung); nur der
// Weg ändert sich. Das Hauptbuch folgt periodengerecht und ohne eine bestehende Zeile anzufassen:
//   • jede lebende Buchung der Zahlung wird an IHREM Tag gegengebucht (`mirrorOriginalDates`),
//   • dieselben Zeilen (Beträge, Gegenpartei, Aufteilung z. B. Forderung/Guthaben) werden am selben Tag neu gebucht —
//     nur das Geldkonto ist das des neuen Wegs (CASH / BANK / BENEFIT / CARD_CLEARING).
// Kartengebühr (Rechnung, Reparatur, Auftrag): die alte Gebühr dieser Zahlung wird an ihrem Tag gegengebucht und
// storniert, eine neue nach dem Satz der gewählten Karte (Normal / Amex / Debit) am Zahlungstag gebucht — nie zwei.
// Rechnung mit „I collected from customer" + „Deduct Credit Card Fees": der Agentenanteil wird nach der bestehenden
// Regel neu abgeglichen (Differenzbewegung am Zahlungstag; war schon mehr ausgezahlt, steht der Rest als Rückforderung).
//
// Fail-closed: Grund Pflicht, gesehene Fassung des Belegs, nur echte Geldwege (keine Guthaben-/Anzahlungs-/
// Verrechnungszeilen), kein Tag vor dem Buchungsstichtag oder in einem eingereichten/VAT-bezahlten Quartal (alter Tag
// der Buchungen = neuer Tag), keine teilweise zurückerstattete Kartengebühr. In der Transaktion des Aufrufers; jeder
// Fehler (auch eine abgefangene Buchung oder ein nicht geschriebener Abgleich-Eintrag) nimmt alles zurück.
// ════════════════════════════════════════════════════════════════════════════
import { v4 as uuid } from 'uuid';
import { getDatabase } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import { trackChange, watchSyncTracks } from '@/core/sync/sync-service';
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

export const PAYMENT_KINDS = ['purchase', 'expense', 'invoice', 'repair', 'order'] as const;
export type PaymentKind = typeof PAYMENT_KINDS[number];
/** Die echten Geldwege. */
export type MoneyMethod = 'cash' | 'bank' | 'benefit' | 'card';
export const MONEY_METHODS: readonly MoneyMethod[] = ['cash', 'bank', 'benefit', 'card'];

export class PaymentMethodChangeRejected extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; this.name = 'PaymentMethodChangeRejected'; }
}
const nein = (code: string, message: string) => new PaymentMethodChangeRejected(code, message);

export interface PaymentMethodChangeRequest {
  kind: PaymentKind;
  paymentId: string;
  newMethod: MoneyMethod;
  /** Nur bei `card`: Normal / Amex / Debit (bestimmt den Gebührensatz). */
  cardBrand?: CardBrand | null;
  reason: string;
  /** Die Fassung des BELEGS (Einkauf, Ausgabe, Rechnung, Reparatur, Auftrag), die der Bildschirm gesehen hat. */
  expectedRevision?: number;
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

interface Loaded {
  documentId: string;
  documentNumber: string;
  docTable: 'purchases' | 'expenses' | 'invoices' | 'repairs' | 'orders';
  amount: number;
  /** Der gespeicherte Weg (roh, z. B. 'bank_transfer'). */
  rawMethod: string;
  method: MoneyMethod;
  cardBrand: CardBrand | null;
  paidDay: string;
  createdAt: string;
  sourceModule: SourceModule;
  /** Kartengebühr: Modul und Verknüpfung (created_at der Zahlung; bei der Reparatur alle Gebühren des Belegs). */
  feeModule: 'invoice' | 'order' | 'repair' | null;
  feeCreatedAt: string | null;
  allowed: readonly MoneyMethod[];
}

interface Adapter {
  label: string;
  load(paymentId: string, branchId: string): Loaded;
  /** Der gespeicherte Wert für den neuen Weg (z. B. Rechnung: 'bank_transfer'). */
  rowMethod(m: MoneyMethod): string;
  write(paymentId: string, l: Loaded, m: MoneyMethod, brand: CardBrand | null, now: string): void;
}

const F = (v: unknown) => Number(v ?? 0) || 0;
const dayOf = (v: unknown) => String(v ?? '').slice(0, 10);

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
      throw nein('PAYMENT_CONSIGNMENT', 'This is the automatic purchase of a consignment sale — correct it through the consignment.');
    }
    const raw = String(r.method ?? '');
    const m = moneyOf(raw);
    if (!m || m === 'card') throw notMoney(raw, 'purchase payment');
    return {
      documentId: String(r.purchase_id), documentNumber: String(r.purchase_number ?? ''), docTable: 'purchases',
      amount: F(r.amount), rawMethod: raw, method: m, cardBrand: null, paidDay: dayOf(r.paid_at), createdAt: String(r.created_at ?? ''),
      sourceModule: 'PURCHASE_PAYMENT', feeModule: null, feeCreatedAt: null, allowed: ['cash', 'bank', 'benefit'],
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
    const m = moneyOf(raw);
    if (!m || m === 'card') throw notMoney(raw, 'expense payment');
    return {
      documentId: String(r.expense_id), documentNumber: String(r.expense_number ?? ''), docTable: 'expenses',
      amount: F(r.amount), rawMethod: raw, method: m, cardBrand: null, paidDay: dayOf(r.paid_at), createdAt: String(r.created_at ?? ''),
      sourceModule: 'EXPENSE_PAYMENT', feeModule: null, feeCreatedAt: null, allowed: ['cash', 'bank', 'benefit'],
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
      amount: F(r.amount), rawMethod: raw, method: m, cardBrand: m === 'card' ? normalizeCardBrand(r.card_brand ?? undefined) : null,
      paidDay: dayOf(r.received_at), createdAt: String(r.created_at ?? ''),
      sourceModule: 'PAYMENT', feeModule: 'invoice', feeCreatedAt: String(r.created_at ?? ''), allowed: MONEY_METHODS,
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
      amount: F(r.customer_paid_amount), rawMethod: raw, method: m,
      cardBrand: m === 'card' ? normalizeCardBrand(r.customer_card_brand ?? undefined) : null,
      paidDay: dayOf(r.customer_payment_date), createdAt: String(r.updated_at ?? ''),
      sourceModule: 'REPAIR_PAYMENT', feeModule: 'repair', feeCreatedAt: null, allowed: MONEY_METHODS,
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
      amount: F(r.amount), rawMethod: raw, method: m, cardBrand: m === 'card' ? normalizeCardBrand(r.card_brand ?? undefined) : null,
      paidDay: dayOf(r.paid_at), createdAt: String(r.created_at ?? ''),
      sourceModule: 'ORDER_PAYMENT', feeModule: 'order', feeCreatedAt: String(r.created_at ?? ''), allowed: MONEY_METHODS,
    };
  },
  rowMethod: (m) => m,
  write(paymentId, _l, m, brand) {
    getDatabase().run('UPDATE order_payments SET method = ?, card_brand = ? WHERE id = ?', [m, m === 'card' ? brand : null, paymentId]);
    trackChange('order_payments', paymentId, 'update', {});
  },
};

const ADAPTERS: Record<PaymentKind, Adapter> = { purchase: PURCHASE, expense: EXPENSE, invoice: INVOICE, repair: REPAIR, order: ORDER };

// ── Hauptbuch ──────────────────────────────────────────────────────────────

interface LiveRow {
  id: string; transaction_id: string; occurred_at: string; branch_id: string; account: string; direction: string; amount: number;
  counterparty_type: string | null; counterparty_id: string | null; source_line_id: string | null;
  tax_scheme_snapshot: string | null; vat_rate_snapshot: number | null; metadata_json: string | null;
}

function liveRows(sourceModule: SourceModule, sourceId: string): LiveRow[] {
  return query(
    `SELECT e1.id, e1.transaction_id, e1.occurred_at, e1.branch_id, e1.account, e1.direction, e1.amount, e1.counterparty_type,
            e1.counterparty_id, e1.source_line_id, e1.tax_scheme_snapshot, e1.vat_rate_snapshot, e1.metadata_json
       FROM ledger_entries e1
      WHERE e1.source_module = ? AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)
      ORDER BY e1.occurred_at, e1.entry_no`, [sourceModule, sourceId]) as unknown as LiveRow[];
}

/** Gegenbuchung an den Originaltagen, dann dieselben Zeilen am selben Tag mit dem neuen Geldkonto. */
function rebookMoneyLeg(sourceModule: SourceModule, sourceId: string, rows: LiveRow[], from: LedgerAccount, to: LedgerAccount,
  newRowMethod: string, now: string, reason: string): void {
  reverseSource(sourceModule, sourceId, now, { mirrorOriginalDates: true, metadata: { paymentMethodChange: true, reason } });
  const byTx = new Map<string, LiveRow[]>();
  for (const r of rows) { const l = byTx.get(r.transaction_id) ?? []; l.push(r); byTx.set(r.transaction_id, l); }
  for (const tx of byTx.values()) {
    const lines: LedgerEntryInput[] = tx.map((r) => {
      let meta: Record<string, unknown> = {};
      try { meta = r.metadata_json ? JSON.parse(r.metadata_json) : {}; } catch { meta = {}; }
      if ('method' in meta) meta.method = newRowMethod;
      return {
        account: (r.account === from ? to : r.account) as LedgerAccount,
        direction: r.direction as LedgerEntryInput['direction'],
        amount: Number(r.amount),
        ...(r.counterparty_type ? { counterpartyType: r.counterparty_type as LedgerEntryInput['counterpartyType'] } : {}),
        ...(r.counterparty_id ? { counterpartyId: r.counterparty_id } : {}),
        ...(r.source_line_id ? { sourceLineId: r.source_line_id } : {}),
        ...(r.tax_scheme_snapshot ? { taxSchemeSnapshot: r.tax_scheme_snapshot } : {}),
        ...(r.vat_rate_snapshot !== null && r.vat_rate_snapshot !== undefined ? { vatRateSnapshot: Number(r.vat_rate_snapshot) } : {}),
        metadata: { ...meta, ...(r.account === from ? { paymentMethodChangedFrom: from } : {}) },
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

// ── Prüfen (rein lesend) ─────────────────────────────────────────────────────

export interface PaymentMethodPlan {
  loaded: Loaded;
  newMethod: MoneyMethod;
  newBrand: CardBrand | null;
  rows: LiveRow[];
  fees: FeeRow[];
  moneyLegChanges: boolean;
  feeChanges: boolean;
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
  if (req.expectedRevision !== undefined) {
    const rev = Number(query(`SELECT revision FROM ${l.docTable} WHERE id = ?`, [l.documentId])[0]?.revision ?? 0);
    if (rev !== req.expectedRevision) {
      throw nein('RECORD_CHANGED', `this record changed since you opened it (you saw ${req.expectedRevision}, it is now ${rev}) — reload and try again`);
    }
  }
  const newMethod = req.newMethod;
  if (!MONEY_METHODS.includes(newMethod) || !l.allowed.includes(newMethod)) {
    throw nein('PAYMENT_METHOD_INVALID', `A ${adapter.label} can be ${l.allowed.join(', ')} — not ${String(newMethod)}.`);
  }
  const newBrand: CardBrand | null = newMethod === 'card' ? normalizeCardBrand(req.cardBrand ?? undefined) : null;
  if (newMethod === l.method && newBrand === l.cardBrand && adapter.rowMethod(newMethod) === l.rawMethod) {
    throw nein('PAYMENT_METHOD_UNCHANGED', 'The payment already has this method.');
  }
  if (!(l.amount > 0)) throw nein('PAYMENT_AMOUNT_INVALID', 'This payment has no amount — nothing to change.');
  const rows = liveRows(l.sourceModule, req.paymentId);
  if (rows.length === 0) throw nein('PAYMENT_NO_LEDGER', 'This payment has no live accounting entry. It has to be reconciled first. Nothing was changed.');
  const from = accountOf(l.method);
  const to = accountOf(newMethod);
  const moneyLegChanges = from !== to;
  if (moneyLegChanges) {
    const hits = rows.filter((r) => r.account === from);
    const other = rows.filter((r) => r.account === to);
    if (hits.length !== 1 || other.length > 0) {
      throw nein('PAYMENT_LEDGER_UNEXPECTED', `The booking of this payment does not show exactly one ${from} line — it is not changed automatically. Nothing was changed.`);
    }
  }
  // Kartengebühr: alt (diese Zahlung) und neu.
  const fees = l.method === 'card' ? activeFees(l) : [];
  if (fees.length > 1) {
    throw nein('CARD_FEE_AMBIGUOUS', 'Several card fees belong to this payment — it is not changed automatically. Nothing was changed.');
  }
  if (l.method === 'card' && feeRefunded(l)) {
    throw nein('CARD_FEE_REFUNDED', 'Part of the card fee of this invoice was already refunded with a return — the payment method is not changed. Nothing was changed.');
  }
  const feeChanges = l.method === 'card' || newMethod === 'card';
  if (newMethod === 'card') {
    try { assertCardFeeConfigured(ctx.branchId, newBrand); }
    catch (e) { throw nein('CARD_FEE_NOT_CONFIGURED', e instanceof Error ? e.message : String(e)); }
  }
  // Stichtag und gemeldete Quartale: der Tag der Buchungen (Gegen- und Neubuchung) und der Gebühr.
  const dates: CorrectionDate[] = [
    ...rows.map((r) => ({ iso: r.occurred_at, what: `the ${adapter.label}` })),
    ...fees.flatMap((f) => activeSourceDates('EXPENSE', f.id).map((iso) => ({ iso, what: 'its card fee' }))),
  ];
  const issue = correctionDateIssue(ctx.branchId, dates);
  if (issue) throw nein((issue as { code?: string }).code ?? 'CORRECTION_DATE_LOCKED', issue.message);
  return { loaded: l, newMethod, newBrand, rows, fees, moneyLegChanges, feeChanges };
}

// ── Schreiben ────────────────────────────────────────────────────────────────

export function changePaymentMethodInHouse(req: PaymentMethodChangeRequest, ctx: PaymentMethodCtx): PaymentMethodChanged {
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
    rebookMoneyLeg(l.sourceModule, req.paymentId, rows, accountOf(l.method), accountOf(newMethod), newRowMethod, ctx.now, reason);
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
  // Die Ausgabe hat keine Spalte updated_at: ihr Kopf wird über den Anzeige-Weg berührt (Fassung weiter per Trigger).
  if (l.docTable === 'expenses') db.run('UPDATE expenses SET payment_method = payment_method WHERE id = ?', [l.documentId]);
  else db.run(`UPDATE ${l.docTable} SET updated_at = ? WHERE id = ?`, [ctx.now, l.documentId]);
  trackChange(l.docTable, l.documentId, 'update', {});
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
    module: { purchase: 'Purchase', expense: 'Expense', invoice: 'Invoice', repair: 'Repair', order: 'Order' }[req.kind],
    entityType: { purchase: 'purchase_payments', expense: 'expense_payments', invoice: 'payments', repair: 'repairs', order: 'order_payments' }[req.kind],
    entityId: req.kind === 'repair' ? l.documentId : req.paymentId,
    action: 'UPDATE', field: 'payment_method',
    oldValue: { method: l.rawMethod, cardBrand: l.cardBrand, amount: l.amount, paidDay: l.paidDay },
    newValue: { method: newRowMethod, cardBrand: newBrand, reason, paymentId: req.paymentId, document: l.documentNumber },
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
    revision: Number(query(`SELECT revision FROM ${l.docTable} WHERE id = ?`, [l.documentId])[0]?.revision ?? 0),
  };
}

/** Die gesehene Fassung des Belegs einer Zahlung (für den Bildschirm/den PC2-Auftrag). */
export function documentRevisionOf(kind: PaymentKind, paymentId: string, branchId: string): number {
  const l = ADAPTERS[kind].load(paymentId, branchId);
  return Number(query(`SELECT revision FROM ${l.docTable} WHERE id = ?`, [l.documentId])[0]?.revision ?? 0);
}
