// ═══════════════════════════════════════════════════════════
// LATAIF — Banking Store (Plan §Banking)
// Cash↔Bank Transfers + Unified transaction log + live balances.
// Plan §Banking §5: 9 transaction types — SALES_IN, PURCHASE_OUT,
// EXPENSE_OUT, LOAN_IN, LOAN_OUT, PARTNER_INVESTMENT_IN,
// PARTNER_WITHDRAWAL_OUT, TRANSFER, REFUND.
// ═══════════════════════════════════════════════════════════

import { create } from 'zustand';
import type { PaymentKind } from '@/core/payments/payment-method-change';
import type { BankTransfer } from '@/core/models/types';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import { trackDelete } from '@/core/sync/track';
// CENTRAL-UI-PARITY R6D — die Umbuchung ist EINE Hausfolge (Zeile + Buchung, zusammen oder gar nicht).
import { createBankTransferInHouse, moneyAction } from '@/core/finance/money-house';
import { formatInvoiceDisplay } from '@/core/utils/invoiceNumber';
// CENTRAL-UI-PARITY — auf einem Rechner ohne Datenbank holt derselbe Aufruf den Stand vom Primary.
import { hydrateFromPrimary, readsFromPrimary } from '@/core/data/primary-source';
// CENTRAL-UI-PARITY R1 — der Ausweis der Leseanfrage reist als Parameter, nicht als globaler
// Zustand: am Primary aus der eigenen Sitzung, aus der Ferne aus dem geprueften Absender.
import { localReadContext, type BusinessReadContext } from '@/core/data/read-context';
import {
  postBankTransferReversed,
  hasLedgerEntries,
  hasReversalFor,
} from '@/core/ledger/posting';
import { ledgerPostOrLog } from '@/core/ledger/posting';

// ZIEL.md §3a — Posting-Service ist der einzige Schreibpfad für Finanzbuchungen.
// Buchungsfehler blockieren den operativen Domain-Insert NICHT.
function safePost(label: string, fn: () => void): void {
  ledgerPostOrLog(label, fn);   // RELEASE B — in einer Transaktion weiterreichen
}

export type BankAccount = 'cash' | 'bank' | 'benefit';

// Plan §Banking §5: 9 canonical types. REFUND wird per `flow` in 'in'/'out' unterschieden.
export type BankTransactionType =
  | 'SALES_IN'
  | 'PURCHASE_OUT'
  | 'EXPENSE_OUT'
  | 'LOAN_IN'
  | 'LOAN_OUT'
  | 'PARTNER_INVESTMENT_IN'
  | 'PARTNER_WITHDRAWAL_OUT'
  | 'TRANSFER'
  | 'REFUND'
  // Owner 12.11.2026 — Vorauszahlung an einen Lieferanten (Standalone-Guthaben, z. B. Überschuss aus „Pay Supplier").
  | 'SUPPLIER_PREPAYMENT_OUT';

export interface BankTransaction {
  id: string;
  // User-facing date (YYYY-MM-DD oder ISO). Bleibt für Display.
  date: string;
  // Insert-Timestamp aus der jeweiligen Quelle (created_at). Wird als Tiebreaker
  // für Sortierung benutzt — sonst landen mehrere Bookings vom selben Tag in
  // beliebiger Reihenfolge. Fallback auf date wenn nicht verfügbar.
  createdAt: string;
  type: BankTransactionType;
  account: BankAccount;
  amount: number;
  flow: 'in' | 'out';
  relatedModule: string;
  relatedEntityId?: string;
  description?: string;
  // v0.3.3 — Verfolg-Link auf die Detail-Seite des Quell-Dokuments. undefined
  // wenn es keine sinnvolle Zielseite gibt (z.B. interne Bank-Transfers).
  link?: string;
  /**
   * v0.8.123 — „Change method" an dieser Zeile: Art und Kennung der Zahlung für den gemeinsamen Kern, der gesehene
   * Weg und (wo der Beleg eine trägt) die gesehene Fassung. Nur echte Geldzahlungen, die der Kern berichtigen kann.
   */
  change?: { kind: PaymentKind; paymentId: string; method: string; revision?: number };
  /** v0.8.124 — „Correct Transfer“ (Von und Nach) an der Ausgangszeile einer internen Umbuchung: Kennung + gesehene Richtung. */
  correctTransfer?: { id: string; direction: string };
}

interface BankingStore {
  transfers: BankTransfer[];
  /** Die abgeleitete Bewegungsliste. Am Primary wird sie bei Bedarf gerechnet; ein Rechner ohne
   *  Datenbank bekommt sie mit der Fernauskunft und liest sie von hier. */
  transactions: BankTransaction[];
  loadTransfers: () => void;
  createTransfer: (data: { amount: number; direction: BankTransfer['direction']; transferDate?: string; notes?: string }) => BankTransfer;
  deleteTransfer: (id: string) => void;
  getTotals: () => { cashToBank: number; bankToCash: number };
  getTransactions: () => BankTransaction[];
  getBalances: () => { cash: number; bank: number; benefit: number };
}

function rowToTransfer(row: Record<string, unknown>): BankTransfer {
  return {
    id: row.id as string,
    branchId: row.branch_id as string,
    amount: (row.amount as number) || 0,
    direction: (row.direction as BankTransfer['direction']) || 'CASH_TO_BANK',
    transferDate: row.transfer_date as string,
    notes: row.notes as string | undefined,
    createdAt: row.created_at as string,
    createdBy: row.created_by as string | undefined,
  };
}

// Maps each BankTransfer.direction → {from, to} BankAccount.
// Single source of truth for parsing direction strings (kept in sync with
// TRANSFER_DIRECTION_MAP in ledger/posting.ts).
const TRANSFER_FLOW: Record<BankTransfer['direction'], { from: BankAccount; to: BankAccount; label: string }> = {
  CASH_TO_BANK:    { from: 'cash',    to: 'bank',    label: 'Cash → Bank'    },
  BANK_TO_CASH:    { from: 'bank',    to: 'cash',    label: 'Bank → Cash'    },
  CASH_TO_BENEFIT: { from: 'cash',    to: 'benefit', label: 'Cash → Benefit' },
  BENEFIT_TO_CASH: { from: 'benefit', to: 'cash',    label: 'Benefit → Cash' },
  BANK_TO_BENEFIT: { from: 'bank',    to: 'benefit', label: 'Bank → Benefit' },
  BENEFIT_TO_BANK: { from: 'benefit', to: 'bank',    label: 'Benefit → Bank' },
};

export function transferFlow(direction: BankTransfer['direction']) {
  return TRANSFER_FLOW[direction] || TRANSFER_FLOW.CASH_TO_BANK;
}

export function transferDirectionFor(from: BankAccount, to: BankAccount): BankTransfer['direction'] | null {
  for (const [dir, flow] of Object.entries(TRANSFER_FLOW)) {
    if (flow.from === from && flow.to === to) return dir as BankTransfer['direction'];
  }
  return null;
}

/**
 * B2/B3 SICHERHEIT B — das Geldkonto einer EINKAUFS-Zahlung, ausdrücklich: nur cash/bank/benefit. Eine unbekannte Zahlart
 * fällt nicht mehr still auf die Bank; sie zeigt das Konto, auf dem ihre LEBENDE Buchung steht (Altbestand), sonst gar nicht.
 * Keine Geldbewegung ('credit' Lieferantenguthaben, 'offset' Verrechnung) steht hier nie — die Abfrage schließt sie aus.
 */
export function purchasePaymentBankAccount(method: string | null | undefined, bookedAccount?: string | null): BankAccount | null {
  const m = String(method ?? '').toLowerCase();
  if (m === 'cash' || m === 'bank' || m === 'benefit') return m;
  if (m === 'credit' || m === 'offset') return null;
  const b = String(bookedAccount ?? '').toUpperCase();
  return b === 'CASH' ? 'cash' : b === 'BANK' ? 'bank' : b === 'BENEFIT' ? 'benefit' : null;
}

function accountFor(method: string | null | undefined): BankAccount {
  if (!method) return 'bank';
  const m = String(method).toLowerCase();
  if (m === 'cash') return 'cash';
  if (m === 'benefit') return 'benefit';
  // card, bank, bank_transfer → bank
  return 'bank';
}

// v0.3.3 — Verfolg-Link: Route auf die Detail-Seite des Quell-Dokuments einer
// Bank-Transaktion. Module mit eigener Detail-Page → Deep-Link; Module ohne
// Detail-Page → Listen-Seite (immer noch ein nuetzlicher Sprung). Bank-Transfers
// haben keine Zielseite (stehen auf der Banking-Page selbst) → kein Link.
function linkFor(relatedModule: string, relatedEntityId?: string): string | undefined {
  switch (relatedModule) {
    case 'invoice':        return relatedEntityId ? `/invoices/${relatedEntityId}` : undefined;
    case 'purchase':       return relatedEntityId ? `/purchases/${relatedEntityId}` : undefined;
    case 'order':          return relatedEntityId ? `/orders/${relatedEntityId}` : undefined;
    case 'repair':         return relatedEntityId ? `/repairs/${relatedEntityId}` : undefined;
    case 'consignment':    return relatedEntityId ? `/consignments/${relatedEntityId}` : undefined;
    case 'scrap_trade':    return relatedEntityId ? `/scrap-trades/${relatedEntityId}` : undefined;
    case 'agent_transfer': return relatedEntityId ? `/transfers/${relatedEntityId}` : undefined;
    case 'expense':        return '/expenses';
    case 'debt':           return '/debts';
    case 'partner':        return '/partners';
    case 'metal':          return '/metals';
    default:               return undefined; // transfer, sales/purchase_return: s. unten
  }
}

export const useBankingStore = create<BankingStore>((set, get) => ({
  transfers: [],
  transactions: [],

  loadTransfers: () => {
    if (hydrateFromPrimary('store.banking.get', (d) => set(d as never))) return;
    try {
      set(loadBankTransfersFor(localReadContext()));
    } catch { set({ transfers: [] }); }
  },

  createTransfer: (data) => {
    // R6D — vorher: Zeile, Speichern, Abgleich, und DANACH die Buchung mit verschlucktem Fehler
    // (eine Umbuchung ohne Buchung blieb stehen); Filiale im Zweifel 'branch-main'. Jetzt dieselbe
    // Hausfolge wie die Maske und `banking.transfer`, in einer Klammer. Ohne Datum: heute (wie bisher).
    const transfer = moneyAction((ctx) => createBankTransferInHouse({
      direction: data.direction,
      amount: data.amount,
      transferDate: data.transferDate || new Date().toISOString().split('T')[0],
      notes: data.notes,
    }, ctx));
    get().loadTransfers();
    return transfer;
  },

  deleteTransfer: (id) => {
    const before = get().transfers.find(t => t.id === id);
    const db = getDatabase();
    db.run(`DELETE FROM bank_transfers WHERE id = ?`, [id]);
    saveDatabase();
    trackDelete('bank_transfers', id);
    get().loadTransfers();

    // ZIEL.md §3a — Storno der Ledger-Buchung beim Löschen.
    if (before) {
      safePost(`postBankTransferReversed(${id})`, () => {
        if (!hasLedgerEntries('BANK_TRANSFER', id)) return;
        if (hasReversalFor('BANK_TRANSFER', id)) return;
        postBankTransferReversed(before);
      });
    }
  },

  getTotals: () => {
    let cashToBank = 0, bankToCash = 0;
    for (const t of get().transfers) {
      if (t.direction === 'CASH_TO_BANK') cashToBank += t.amount;
      else if (t.direction === 'BANK_TO_CASH') bankToCash += t.amount;
      // benefit-Richtungen werden im neuen TRANSFER-Block einzeln gezählt;
      // hier nur die zwei Legacy-Felder, damit Analytics-Page kompatibel bleibt.
    }
    return { cashToBank, bankToCash };
  },

  getTransactions: () => {
    // Am Primary bleibt es bei der bisherigen Rechnung AUF ABRUF — sie kostet gut ein Dutzend
    // Abfragen und soll nicht bei jedem Laden der Uebersicht mitlaufen. Auf einem Rechner ohne
    // Datenbank ist die Liste bereits mit der Auskunft angekommen.
    if (readsFromPrimary()) return get().transactions;
    try { return bankTransactionsFor(localReadContext(), get().transfers); } catch { return []; }
  },

  getBalances: () => {
    const txs = get().getTransactions();
    let cash = 0, bank = 0, benefit = 0;
    for (const t of txs) {
      const sign = t.flow === 'in' ? 1 : -1;
      if (t.account === 'cash') cash += sign * t.amount;
      else if (t.account === 'benefit') benefit += sign * t.amount;
      else bank += sign * t.amount;
    }
    return { cash, bank, benefit };
  },
}));

/** CENTRAL-UI-PARITY R2B — die Umbuchungen einer Filiale, zustandsfrei. */
export function loadBankTransfersFor(ctx: BusinessReadContext): { transfers: BankTransfer[] } {
  const rows = query(
    'SELECT * FROM bank_transfers WHERE branch_id = ? ORDER BY transfer_date DESC, created_at DESC',
    [ctx.branchId]
  );
  return { transfers: rows.map(rowToTransfer) };
}

/**
 * CENTRAL-UI-PARITY R2B — was die Bankseite zeigt: die Auskunft liefert beides auf einmal.
 *
 * Der Primary rechnet die Bewegungsliste weiterhin erst, wenn die Seite sie braucht. Fuer die
 * Ferne muss sie mitkommen, denn dort gibt es keine Datenbank, aus der man sie nachrechnen kann.
 */
export function loadBankingFor(ctx: BusinessReadContext): { transfers: BankTransfer[]; transactions: BankTransaction[] } {
  const { transfers } = loadBankTransfersFor(ctx);
  return { transfers, transactions: bankTransactionsFor(ctx, transfers) };
}

/**
 * CENTRAL-UI-PARITY R2B — die Bewegungsliste eines Kontos, als freie Funktion.
 *
 * Unveraendert in der Rechnung; sie nimmt ihre Filiale nur nicht mehr aus der Sitzung des
 * Primary, sondern aus dem Ausweis der Anfrage, und die Umbuchungen als Parameter statt aus
 * dem Zustandsspeicher.
 */
export function bankTransactionsFor(ctx: BusinessReadContext, transfers: BankTransfer[]): BankTransaction[] {
  const branchId = ctx.branchId;
  const txs: BankTransaction[] = [];

  // Eine fehlerhafte Quell-Query (z.B. fehlende Spalte nach Schema-Drift) darf nicht
  // die ganze Banking-Page killen. Pro Block try/catch — bei Fehler nur loggen, weiter.
  const safeQuery = (label: string, sql: string, params: unknown[]): Record<string, unknown>[] => {
    try { return query(sql, params); }
    catch (err) {
      console.error(`[bankingStore] ${label} query failed:`, err);
      return [];
    }
  };

  // SALES_IN: invoice payments.
  // v0.3.2 — Card-Zahlungen NETTO zeigen: der Kartenprozessor zieht die Gebuehr
  // direkt ab, auf dem Bankkonto landet nur (Betrag − Card-Fee). Die zugehoerige
  // CardFees-Expense wird ueber den identischen created_at-Timestamp gematcht —
  // invoiceStore.recordPayment schreibt Payment + Fee-Expense mit demselben `now`.
  // Beschreibung nutzt formatInvoiceDisplay → exakt die Nummer die die Invoice
  // selbst anzeigt (No: 000009 / PINV-… ), nicht das rohe DB-Format.
  const payments = safeQuery('payments',
    `SELECT p.id, p.amount, p.method, p.received_at, p.invoice_id, p.created_at,
            i.invoice_number, i.status AS inv_status, i.special_mark AS inv_special, i.number_finalized_at AS inv_final_at,
            (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e
               WHERE e.category = 'CardFees' AND e.related_module = 'invoice'
                 AND e.related_entity_id = p.invoice_id
                 AND e.created_at = p.created_at
                 AND e.status != 'CANCELLED') AS card_fee
     FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id
     WHERE p.branch_id = ? AND COALESCE(p.method, '') NOT IN ('order_deposit', 'credit', 'debt_offset', 'purchase_offset', 'partner_offset')`,
    [branchId]
  );
  // CUSTOM-ORDER K2 — die Anrechnung einer Anzahlung ('order_deposit') bewegt kein Geld: das Geld steht als
  // Order-Zahlung am Zahlungstag (unten); hier nicht noch einmal.
  // CUSTOM-ORDER Review — ebenso die Verrechnung mit Kundenguthaben ('credit', Soll CUSTOMER_CREDIT / Haben AR): kein Geld,
  // sie stand bisher als Bankeingang da (accountFor → 'bank'). Das Geld des Guthabens kam früher (Überzahlung, Retoure) und
  // steht dort; eine Erstattung des Guthabens steht als customer_credit_refunds (unten). Wie D3 bei den Lieferanten.
  // CUSTOMER ACCOUNT B1 — ebenso die Verrechnung mit einem Darlehen ('debt_offset', Soll LOAN_PAYABLE / Haben AR): kein Geld.
  for (const p of payments) {
    const date = (p.received_at as string) || '';
    const method = (p.method as string) || '';
    const gross = (p.amount as number) || 0;
    const fee = method.toLowerCase() === 'card' ? ((p.card_fee as number) || 0) : 0;
    const invLabel = formatInvoiceDisplay({
      invoiceNumber: (p.invoice_number as string) || '',
      status: (p.inv_status as string) || undefined,
      specialMark: Number(p.inv_special) === 1,
      numberFinalizedAt: (p.inv_final_at as string | null) || undefined,
    });
    txs.push({
      id: `pay-${p.id}`,
      date,
      createdAt: (p.created_at as string) || date,
      type: 'SALES_IN',
      account: accountFor(method),
      amount: gross - fee,
      flow: 'in',
      relatedModule: 'invoice',
      relatedEntityId: p.invoice_id as string,
      description: `Payment · ${invLabel} · ${method}${fee > 0 ? ` (net of ${fee.toFixed(3)} card fee)` : ''}`,
    });
  }

  // PURCHASE_OUT: purchase payments
  const purchPay = safeQuery('purchase_payments',
    // CONSIGNMENT D3 — eine Verrechnung mit Lieferanten-Guthaben (method='credit') bewegt kein Geld: nicht in die Liste
    // (vorher als Bank-Abgang gezeigt; die Salden kamen schon immer aus dem Hauptbuch).
    // B2/B3 — ebenso die Verrechnung mit einer Kundenrechnung ('offset'): kein Geld. `booked_account` = Konto der lebenden
    // Buchung (nur für Altzeilen mit unbekannter Zahlart, siehe purchasePaymentBankAccount).
    `SELECT pp.id, pp.amount, pp.method, pp.paid_at, pp.purchase_id, p.purchase_number, pp.created_at AS created_at,
            (SELECT le.account FROM ledger_entries le WHERE le.source_module = 'PURCHASE_PAYMENT' AND le.source_id = pp.id
               AND le.direction = 'CREDIT' AND le.reverses_entry_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses_entry_id = le.id) LIMIT 1) AS booked_account
     FROM purchase_payments pp JOIN purchases p ON p.id = pp.purchase_id
     WHERE p.branch_id = ? AND pp.voided_at IS NULL AND COALESCE(pp.method, '') NOT IN ('credit', 'offset')`,
    [branchId]
  );
  for (const p of purchPay) {
    const account = purchasePaymentBankAccount(p.method as string, p.booked_account as string | null);
    if (!account) {
      console.warn('[banking] purchase payment with an unknown method and no live money booking is not shown as money:', p.id, p.method);
      continue;
    }
    const date = (p.paid_at as string) || '';
    txs.push({
      id: `ppay-${p.id}`,
      date,
      createdAt: (p.created_at as string) || date,
      type: 'PURCHASE_OUT',
      account,
      amount: (p.amount as number) || 0,
      flow: 'out',
      relatedModule: 'purchase',
      relatedEntityId: p.purchase_id as string,
      description: `Purchase payment · ${p.purchase_number || ''} · ${p.method}`,
    });
  }

  // EXPENSE_OUT: nur tatsächlich bezahlte Beträge (paid_amount > 0).
  // Pending-Expenses (Supplier-Payables, z.B. Repair-Workshop-Kosten) bewegen
  // noch kein Geld → dürfen nicht als Cashflow erscheinen.
  // v0.3.2 — Auto-CardFees-Expenses (related_module='invoice') sind bereits in
  // der SALES_IN-Zeile netto verrechnet → hier ausschliessen, sonst Doppel-
  // zaehlung falls die Fee-Expense je manuell als bezahlt markiert wird.
  const expenses = safeQuery('expenses',
    `SELECT id, COALESCE(paid_amount, 0)
              - COALESCE((SELECT SUM(pp.amount) FROM expense_payments pp WHERE pp.expense_id = expenses.id AND pp.method = 'partner'), 0) AS paid_amount,
            payment_method, expense_date, description, expense_number, category, created_at
     FROM expenses
     WHERE branch_id = ? AND COALESCE(paid_amount, 0) > 0
       AND (status != 'CANCELLED'
            -- CUSTOM-ORDER Kostenkorrektur: eine gelöschte, schon bezahlte Order-Kostenzeile — die Ausgabe ist storniert,
            -- ihre Zahlungen (echtes Geld) bleiben gebucht (die Überzahlung ist Guthaben/Rückforderung). Ein normales
            -- Storno nimmt die Zahlungsbuchungen zurück und bleibt hier draußen.
            OR EXISTS (SELECT 1 FROM expense_payments ep
                         JOIN ledger_entries le ON le.source_module = 'EXPENSE_PAYMENT' AND le.source_id = ep.id
                        WHERE ep.expense_id = expenses.id AND le.reverses_entry_id IS NULL
                          AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses_entry_id = le.id)))
       AND NOT (category = 'CardFees' AND related_module IN ('invoice', 'order', 'repair'))`,
    [branchId]
  );
  // Owner 12.11.2026 — eine Zeile JE ZAHLUNG (Tag = Zahlungstag, Konto = ihr Zahlweg): eine Ausgabe kann geteilt
  // (z. B. Cash + Bank) und an einem früheren Tag bezahlt sein. Vorher stand der ganze Betrag am Ausgabetag auf dem
  // zuletzt benutzten Zahlweg. Die Summe je Ausgabe bleibt genau wie bisher (paid_amount ohne Partnerzahlung); was keine
  // Zahlungszeile hat (Altbestand), bleibt EINE Zeile am Ausgabetag mit dem Zahlweg der Ausgabe.
  // Guthaben ('credit') und Partner-Direktzahlung ('partner') sind kein Geld von LATAIF.
  const expensePays = new Map<string, Record<string, unknown>[]>();
  for (const p of safeQuery('expense_payments',
    `SELECT ep.id, ep.expense_id, ep.amount, ep.method, ep.paid_at, ep.created_at
       FROM expense_payments ep JOIN expenses e ON e.id = ep.expense_id
      WHERE e.branch_id = ? AND COALESCE(ep.method, '') NOT IN ('partner', 'credit')
      ORDER BY ep.paid_at, ep.created_at, ep.id`,
    [branchId]
  )) {
    const k = String(p.expense_id);
    const list = expensePays.get(k);
    if (list) list.push(p); else expensePays.set(k, [p]);
  }
  const r3 = (x: number): number => Math.round(x * 1000) / 1000;
  for (const e of expenses) {
    // v0.8.101 S3 — nur das, was LATAIF selbst gezahlt hat; die Direktzahlung eines Partners bewegt kein Geld von LATAIF.
    let rest = r3(Number(e.paid_amount) || 0);
    if (!(rest > 0.0005)) continue;
    const date = (e.expense_date as string) || '';
    const description = `${e.expense_number || ''} · ${e.category || ''}${e.description ? ' · ' + e.description : ''}`;
    for (const p of expensePays.get(String(e.id)) ?? []) {
      if (!(rest > 0.0005)) break;
      const amount = r3(Math.min(Number(p.amount) || 0, rest));
      if (!(amount > 0.0005)) continue;
      rest = r3(rest - amount);
      const payDate = (p.paid_at as string) || date;
      txs.push({
        id: `exp-${e.id}-${p.id}`,
        date: payDate,
        createdAt: (p.created_at as string) || payDate,
        type: 'EXPENSE_OUT',
        account: accountFor(p.method as string),
        amount,
        flow: 'out',
        relatedModule: 'expense',
        relatedEntityId: e.id as string,
        description,
      });
    }
    if (!(rest > 0.0005)) continue;
    txs.push({
      id: `exp-${e.id}`,
      date,
      createdAt: (e.created_at as string) || date,
      type: 'EXPENSE_OUT',
      account: accountFor(e.payment_method as string),
      amount: rest,
      flow: 'out',
      relatedModule: 'expense',
      relatedEntityId: e.id as string,
      description,
    });
  }

  // Owner 12.11.2026 — SUPPLIER_PREPAYMENT: eine Vorauszahlung an einen Lieferanten (Standalone-Guthaben — z. B. der
  // Überschuss aus „Pay Supplier" ohne Einkauf, der ihn trägt) ist ein echter Geldabgang am Buchungstag; ihr „Refund
  // Credit" (die Gegenbuchung) ist ein echter Geldeingang. Vorher fehlten beide in der Liste, die Salden (Hauptbuch) nicht.
  // Aus dem HAUPTBUCH gelesen (je Cash/Bank/Benefit-Bein eine Zeile): die Guthaben-Zeile wird beim Refund gelöscht, das
  // Hauptbuch bleibt. Kein anderer Banking-Weg liest SUPPLIER_PREPAYMENT — keine doppelte Geldbewegung.
  const prepay = safeQuery('supplier_prepayments',
    `SELECT le.id, le.account, le.direction, le.amount, le.occurred_at, le.created_at, le.reverses_entry_id,
            le.counterparty_id AS supplier_id, s.name AS supplier_name, le.source_id, le.metadata_json,
            (SELECT COUNT(*) FROM ledger_entries r WHERE r.reverses_entry_id = le.id) AS reversed_count
       FROM ledger_entries le
       LEFT JOIN suppliers s ON s.id = le.counterparty_id
      WHERE le.branch_id = ? AND le.source_module = 'SUPPLIER_PREPAYMENT' AND le.account IN ('CASH', 'BANK', 'BENEFIT')`,
    [branchId]
  );
  for (const r of prepay) {
    const zurueck = String(r.direction) === 'DEBIT';
    const date = (r.occurred_at as string) || '';
    const lieferant = (r.supplier_name as string) || '';
    // v0.8.123 — eine Gegenbuchung aus „Change method" ist keine Rückzahlung, sondern die Korrektur des Wegs.
    const wegKorrektur = String(r.metadata_json ?? '').includes('"paymentMethodChange":true');
    const lebend = !zurueck && !r.reverses_entry_id && Number(r.reversed_count ?? 0) === 0;
    txs.push({
      id: `sprepay-${r.id}`,
      date,
      createdAt: (r.created_at as string) || date,
      type: zurueck ? 'REFUND' : 'SUPPLIER_PREPAYMENT_OUT',
      account: accountFor(String(r.account)),
      amount: (r.amount as number) || 0,
      flow: zurueck ? 'in' : 'out',
      relatedModule: 'supplier',
      relatedEntityId: (r.supplier_id as string) || undefined,
      description: zurueck
        ? (wegKorrektur ? `Supplier prepayment · method corrected · ${lieferant}` : `Supplier prepayment refunded · ${lieferant}`)
        : `Supplier prepayment (credit) · ${lieferant}`,
      link: r.supplier_id ? `/suppliers/${r.supplier_id}` : undefined,
      ...(lebend && r.source_id ? { change: { kind: 'supplier_prepayment' as const, paymentId: String(r.source_id), method: accountFor(String(r.account)) } } : {}),
    });
  }

  // LOAN_IN / LOAN_OUT: initial amount + repayments
  // Plan §Loan §3: MONEY_GIVEN → receivable (cash out at inception, in at repayment)
  //                MONEY_RECEIVED → payable (cash in at inception, out at repayment)
  const debts = safeQuery('debts',
    `SELECT id, direction, amount, source, counterparty, created_at, status, revision
     FROM debts WHERE branch_id = ?`,
    [branchId]
  );
  for (const d of debts) {
    const dir = String(d.direction || '').toUpperCase();
    const isGiven = dir === 'MONEY_GIVEN' || dir === 'WE_LEND';
    const date = (d.created_at as string) || '';
    txs.push({
      id: `debt-${d.id}`,
      date,
      createdAt: date,
      type: isGiven ? 'LOAN_OUT' : 'LOAN_IN',
      account: accountFor(d.source as string),
      amount: (d.amount as number) || 0,
      flow: isGiven ? 'out' : 'in',
      relatedModule: 'debt',
      relatedEntityId: d.id as string,
      description: `Loan ${isGiven ? 'given to' : 'received from'} ${d.counterparty || ''}`,
      ...(String(d.status ?? '').toUpperCase() !== 'CANCELLED'
        ? { change: { kind: 'loan' as const, paymentId: String(d.id), method: String(d.source ?? ''), revision: Number(d.revision ?? 0) } } : {}),
    });
  }
  const debtPay = safeQuery('debt_payments',
    `SELECT dp.id, dp.amount, dp.source, dp.paid_at, dp.debt_id, d.direction, d.counterparty, dp.created_at AS created_at,
            d.revision AS doc_revision, d.status AS doc_status
     FROM debt_payments dp JOIN debts d ON d.id = dp.debt_id
     WHERE d.branch_id = ? AND COALESCE(dp.source, '') NOT IN ('offset', 'offset_reversal')`,
    [branchId]
  );
  // CUSTOMER ACCOUNT B1 — Rückzahlungen durch Verrechnung (und ihre Aufhebung) sind kein Geld: nicht in Kasse/Bank.
  for (const p of debtPay) {
    const dir = String(p.direction || '').toUpperCase();
    const isGiven = dir === 'MONEY_GIVEN' || dir === 'WE_LEND';
    const date = (p.paid_at as string) || '';
    // Repayment: if we gave → we RECEIVE back; if we received → we PAY back
    txs.push({
      id: `dpay-${p.id}`,
      date,
      createdAt: (p.created_at as string) || date,
      type: isGiven ? 'LOAN_IN' : 'LOAN_OUT',
      account: accountFor(p.source as string),
      amount: (p.amount as number) || 0,
      flow: isGiven ? 'in' : 'out',
      relatedModule: 'debt',
      relatedEntityId: p.debt_id as string,
      description: `Loan repayment · ${p.counterparty || ''}`,
      ...(String(p.doc_status ?? '').toUpperCase() !== 'CANCELLED'
        ? { change: { kind: 'loan_payment' as const, paymentId: String(p.id), method: String(p.source ?? ''), revision: Number(p.doc_revision ?? 0) } } : {}),
    });
  }

  // PARTNER_INVESTMENT_IN / PARTNER_WITHDRAWAL_OUT / PARTNER_PROFIT_OUT
  const partnerTx = safeQuery('partner_transactions',
    `SELECT pt.id, pt.amount, pt.type, pt.method, pt.transaction_date, pt.partner_id, pt.transaction_number, pr.name, pt.created_at AS created_at
     FROM partner_transactions pt LEFT JOIN partners pr ON pr.id = pt.partner_id
     WHERE pt.branch_id = ?`,
    [branchId]
  );
  for (const p of partnerTx) {
    const type = String(p.type || '').toUpperCase();
    const isIn = type === 'INVESTMENT' || type === 'PARTNER_INVESTMENT';
    const date = (p.transaction_date as string) || '';
    txs.push({
      id: `pt-${p.id}`,
      date,
      createdAt: (p.created_at as string) || date,
      type: isIn ? 'PARTNER_INVESTMENT_IN' : 'PARTNER_WITHDRAWAL_OUT',
      account: accountFor(p.method as string),
      amount: (p.amount as number) || 0,
      flow: isIn ? 'in' : 'out',
      relatedModule: 'partner',
      relatedEntityId: p.partner_id as string,
      description: `${p.transaction_number || ''} · ${type} · ${p.name || ''}`,
      change: { kind: 'partner', paymentId: String(p.id), method: String(p.method ?? '') },
    });
  }

  // PARTNER-ITEMS — Geld zwischen Firma und Partner zu einem gemeinsam gekauften Artikel: Beitrag
  // (Partner → Firma) als „Partner In", Auszahlung als „Partner Out". Gewinnanteile bewegen kein Geld;
  // stornierte Bewegungen sind gegengebucht und fehlen hier wie eine gelöschte Partnerbewegung.
  const itemMoves = safeQuery('item_partner_movements',
    `SELECT m.id, m.kind, m.amount, m.method, m.occurred_at, m.partner_id, m.created_at, pr.name, p.purchase_number
       FROM item_partner_movements m
       LEFT JOIN partners pr ON pr.id = m.partner_id
       LEFT JOIN purchases p ON p.id = m.purchase_id
      WHERE m.branch_id = ? AND m.kind IN ('CONTRIBUTION', 'PAYOUT') AND m.cancelled_at IS NULL
        AND COALESCE(m.method, '') != 'offset'`,
    [branchId]
  );
  for (const m of itemMoves) {
    const isIn = m.kind === 'CONTRIBUTION';
    const date = (m.occurred_at as string) || '';
    txs.push({
      id: `ipm-${m.id}`,
      date,
      createdAt: (m.created_at as string) || date,
      type: isIn ? 'PARTNER_INVESTMENT_IN' : 'PARTNER_WITHDRAWAL_OUT',
      account: accountFor(m.method as string),
      amount: (m.amount as number) || 0,
      flow: isIn ? 'in' : 'out',
      relatedModule: 'partner',
      relatedEntityId: m.partner_id as string,
      description: `${isIn ? 'Item contribution' : 'Item payout'} · ${m.purchase_number || ''} · ${m.name || ''}`,
      change: { kind: 'partner_item', paymentId: String(m.id), method: String(m.method ?? '') },
    });
  }

  // TRANSFER: cash ↔ bank ↔ benefit (two legs so they balance)
  for (const t of transfers) {
    const tCreated = t.createdAt || t.transferDate;
    const flow = transferFlow(t.direction);
    const desc = `Transfer ${flow.label}`;
    txs.push({
      id: `tf-${t.id}-out`, date: t.transferDate, createdAt: tCreated, type: 'TRANSFER',
      account: flow.from, amount: t.amount, flow: 'out',
      relatedModule: 'transfer', relatedEntityId: t.id,
      description: desc,
      correctTransfer: { id: t.id, direction: t.direction },
    });
    txs.push({
      id: `tf-${t.id}-in`, date: t.transferDate, createdAt: tCreated, type: 'TRANSFER',
      account: flow.to, amount: t.amount, flow: 'in',
      relatedModule: 'transfer', relatedEntityId: t.id,
      description: desc,
    });
  }

  // CONSIGNOR PAYOUT (Plan §Commission §8): du schuldest Besitzer, Auszahlung ist Outflow.
  // Wird als EXPENSE_OUT kategorisiert (liability settlement).
  // v0.8.123 — je LEBENDE Auszahlungsbuchung eine Zeile (Tag, Konto und Betrag aus dem Hauptbuch, auch Teilauszahlungen),
  // mit „Change method"; nur eine vollständig bezahlte Kommission ohne solche Buchung (Altbestand) bleibt die Sammelzeile.
  const payoutRows = safeQuery('consignment_payout_entries',
    `SELECT e1.source_id, e1.account, e1.amount, e1.occurred_at, e1.created_at, c.id AS con_id, c.consignment_number, c.revision
       FROM ledger_entries e1
       JOIN consignments c ON e1.metadata_json LIKE '%"consignmentId":"' || c.id || '"%'
      WHERE e1.source_module = 'CONSIGNMENT_PAYOUT' AND e1.direction = 'CREDIT' AND e1.reverses_entry_id IS NULL
        AND e1.account IN ('CASH', 'BANK', 'BENEFIT') AND c.branch_id = ?
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`,
    [branchId]
  );
  const mitBuchung = new Set<string>();
  for (const p of payoutRows) {
    mitBuchung.add(p.con_id as string);
    const method = String(p.account).toLowerCase();
    txs.push({
      id: `cpay-${p.source_id}`,
      date: String(p.occurred_at ?? '').slice(0, 10),
      createdAt: (p.created_at as string) || String(p.occurred_at ?? ''),
      type: 'EXPENSE_OUT',
      account: accountFor(method),
      amount: (p.amount as number) || 0,
      flow: 'out',
      relatedModule: 'consignment',
      relatedEntityId: p.con_id as string,
      description: `Consignor payout · ${p.consignment_number || ''}`,
      change: { kind: 'consignment_payout', paymentId: String(p.source_id), method, revision: Number(p.revision ?? 0) },
    });
  }
  const payouts = safeQuery('consignment_payouts',
    `SELECT id, consignment_number, payout_amount, payout_method, payout_date, updated_at
     FROM consignments WHERE branch_id = ? AND payout_status = 'paid' AND payout_amount > 0`,
    [branchId]
  ).filter((p) => !mitBuchung.has(p.id as string));
  for (const p of payouts) {
    const date = (p.payout_date as string) || '';
    txs.push({
      id: `cpay-${p.id}`,
      date,
      createdAt: (p.updated_at as string) || date,
      type: 'EXPENSE_OUT',
      account: accountFor(p.payout_method as string),
      amount: (p.payout_amount as number) || 0,
      flow: 'out',
      relatedModule: 'consignment',
      relatedEntityId: p.id as string,
      description: `Consignor payout · ${p.consignment_number || ''}`,
    });
  }

  // REFUND_OUT: sales returns — nutze refund_paid_amount damit Teilzahlungen
  // via recordRefundPayment() auch im Cashflow auftauchen (Plan §Returns Fix).
  // Fix 2026-05: sales_returns hat KEIN updated_at — vorher silent empty wegen
  // safeQuery-Schluck. Nur created_at + refund_paid_date.
  // L-01: refund_method='credit' ausschliessen — Store-Guthaben ist KEIN Geldabfluss
  // (bucht CR CUSTOMER_CREDIT, kein Cash/Bank). Sonst Phantom-Bank-Zeile im Log
  // (accountFor('credit')→'bank'). Analog zur purchase_returns-Query.
  const salesRet = safeQuery('sales_returns',
    `SELECT id, refund_amount, refund_paid_amount, refund_paid_date, refund_method, return_date, return_number, invoice_id, created_at, revision,
            (SELECT cn.id FROM credit_notes cn WHERE cn.sales_return_id = sales_returns.id LIMIT 1) AS credit_note_id
     FROM sales_returns WHERE branch_id = ? AND status != 'REJECTED'
       AND (refund_paid_amount > 0 OR refund_amount > 0)
       AND COALESCE(refund_method, '') != 'credit'`,
    [branchId]
  );
  for (const r of salesRet) {
    const paid = (r.refund_paid_amount as number) || 0;
    const amount = paid > 0 ? paid : ((r.refund_amount as number) || 0);
    if (amount <= 0) continue;
    const date = (r.refund_paid_date as string) || (r.return_date as string) || '';
    txs.push({
      id: `sret-${r.id}`,
      date,
      createdAt: (r.created_at as string) || date,
      type: 'REFUND',
      account: accountFor(r.refund_method as string),
      amount,
      flow: 'out',
      relatedModule: 'sales_return',
      relatedEntityId: r.id as string,
      description: `Sales refund · ${r.return_number || ''}`,
      // v0.3.3 — Sales-Refund verlinkt auf die Credit Note (das eigentliche
      // Refund-Dokument). Fallback auf die Quell-Invoice falls (noch) keine
      // Credit Note zum Return existiert.
      link: (r.credit_note_id as string)
        ? `/credit-notes/${r.credit_note_id}`
        : ((r.invoice_id as string) ? `/invoices/${r.invoice_id}` : undefined),
      // v0.8.123 — ausgezahlte Erstattung (Kasse/Bank/Benefit; eine Karten-Erstattung bleibt, wie sie ist).
      ...(paid > 0 && ['cash', 'bank', 'benefit'].includes(String(r.refund_method ?? ''))
        ? { change: { kind: 'sales_return_refund' as const, paymentId: String(r.id), method: String(r.refund_method), revision: Number(r.revision ?? 0) } } : {}),
    });
  }

  // REFUND_IN: purchase returns with refund_amount > 0 (money back from supplier). CONSIGNMENT D3 — eine Erstattung als
  // Lieferanten-Guthaben (refund_method='credit', die offene Rückforderung) ist KEIN Geldeingang (wie L-01 bei den
  // Kundenretouren); das Geld erscheint erst mit dem tatsächlichen Eingang (supplier_credit_refunds, unten).
  const purchRet = safeQuery('purchase_returns',
    // v0.8.101 — dazu die getrennt erstatteten Zusatzkosten (Reparatur …): auch sie kommen als Geld vom Lieferanten zurück.
    `SELECT id, refund_amount + COALESCE(added_cost_refund, 0) AS refund_amount, refund_method, return_date, return_number, purchase_id, created_at, status
     FROM purchase_returns WHERE branch_id = ? AND refund_amount + COALESCE(added_cost_refund, 0) > 0
       -- v0.8.101 „Cancel return": war das Geld echt geflossen und ging beim Storno an den Lieferanten zurück (REVERSED), bleibt
       -- der Eingang stehen (Historie) und die Rückzahlung erscheint unten als eigener Ausgang. Ein ERFASSUNGSFEHLER (ENTRY_ERROR,
       -- nie geflossen) erscheint wie eine stornierte Zahlung gar nicht als Geld; Hauptbuch und Protokoll behalten Buchung und Korrektur.
       AND (status != 'CANCELLED' OR COALESCE(refund_repaid_amount, 0) > 0)
       AND COALESCE(refund_method, '') != 'credit'`,
    [branchId]
  );
  for (const r of purchRet) {
    const date = (r.return_date as string) || '';
    txs.push({
      id: `pret-${r.id}`,
      date,
      createdAt: (r.created_at as string) || date,
      type: 'REFUND',
      account: accountFor(r.refund_method as string),
      amount: (r.refund_amount as number) || 0,
      flow: 'in',
      relatedModule: 'purchase_return',
      relatedEntityId: r.id as string,
      description: `Purchase refund · ${r.return_number || ''}`,
      // v0.3.3 — Refund hat keine eigene Detail-Page → auf die Quell-Purchase verlinken.
      link: (r.purchase_id as string) ? `/purchases/${r.purchase_id}` : undefined,
      // v0.8.123 — Erstattung in Geld einer nicht stornierten Rückgabe.
      ...(String(r.status ?? '').toUpperCase() !== 'CANCELLED' && ['cash', 'bank', 'benefit'].includes(String(r.refund_method ?? ''))
        ? { change: { kind: 'purchase_return_refund' as const, paymentId: String(r.id), method: String(r.refund_method) } } : {}),
    });
  }

  // v0.8.123 — REFUND_OUT: Erstattung beim Storno eines Auftrags (die lebende Geldzeile der Buchung `refund:<Auftrag>`).
  // Vorher fehlte dieser Geldabgang in der Liste (der Saldo kam schon immer aus dem Hauptbuch).
  const orderRefunds = safeQuery('order_cancel_refunds',
    `SELECT o.id, o.order_number, o.revision, e1.account, e1.amount, e1.occurred_at, e1.created_at
       FROM ledger_entries e1 JOIN orders o ON e1.source_id = 'refund:' || o.id
      WHERE e1.source_module = 'ORDER_CANCEL' AND e1.direction = 'CREDIT' AND e1.reverses_entry_id IS NULL
        AND e1.account IN ('CASH', 'BANK', 'BENEFIT') AND o.branch_id = ?
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`,
    [branchId]
  );
  for (const r of orderRefunds) {
    const method = String(r.account).toLowerCase();
    txs.push({
      id: `ocref-${r.id}`,
      date: String(r.occurred_at ?? '').slice(0, 10),
      createdAt: (r.created_at as string) || String(r.occurred_at ?? ''),
      type: 'REFUND',
      account: accountFor(method),
      amount: (r.amount as number) || 0,
      flow: 'out',
      relatedModule: 'order',
      relatedEntityId: r.id as string,
      description: `Order cancellation refund · ${r.order_number || ''}`,
      change: { kind: 'order_cancel_refund', paymentId: String(r.id), method, revision: Number(r.revision ?? 0) },
    });
  }

  // v0.8.101 — REFUND_OUT: die bestätigte Rückzahlung an den Lieferanten beim Storno einer Lieferantenrückgabe (Tag, Weg, Betrag).
  const purchRetRepaid = safeQuery('purchase_returns',
    // v0.8.124 — Weg und Kennung der Rückzahlung (eigene Buchung); ältere Stornos ohne: der Erstattungsweg (wie bisher).
    `SELECT id, refund_repaid_amount, refund_repaid_reference, refund_method, refund_repaid_method, refund_repaid_id, cancelled_at, return_number, purchase_id
       FROM purchase_returns WHERE branch_id = ? AND status = 'CANCELLED' AND COALESCE(refund_repaid_amount, 0) > 0`,
    [branchId]
  );
  for (const r of purchRetRepaid) {
    const at = (r.cancelled_at as string) || '';
    txs.push({
      id: `pret-repay-${r.id}`,
      date: at.slice(0, 10),
      createdAt: at,
      type: 'REFUND',
      account: accountFor(String(r.refund_repaid_method || r.refund_method || '')),
      amount: (r.refund_repaid_amount as number) || 0,
      flow: 'out',
      relatedModule: 'purchase_return',
      relatedEntityId: r.id as string,
      description: `Refund repaid to supplier · ${r.return_number || ''} cancelled${r.refund_repaid_reference ? ` · ref ${r.refund_repaid_reference}` : ''}`,
      link: (r.purchase_id as string) ? `/purchases/${r.purchase_id}` : undefined,
      // v0.8.124 — nur eine Rückzahlung mit eigener Buchung ist per „Change method“ korrigierbar.
      ...(r.refund_repaid_id && ['cash', 'bank', 'benefit'].includes(String(r.refund_repaid_method ?? ''))
        ? { change: { kind: 'purchase_return_repayment' as const, paymentId: String(r.refund_repaid_id), method: String(r.refund_repaid_method) } } : {}),
    });
  }

  // CONSIGNMENT D3 — REFUND_IN: der tatsächliche spätere Geldeingang auf eine Rückforderung (Tag, Weg, Betrag).
  const creditRefunds = safeQuery('supplier_credit_refunds',
    `SELECT r.id, r.amount, r.method, r.received_at, r.created_at, r.consignment_id, pr.return_number, pr.purchase_id,
            sc.note AS credit_note, r.supplier_id AS supplier_id
       FROM supplier_credit_refunds r
       LEFT JOIN supplier_credits sc ON sc.id = r.supplier_credit_id
       LEFT JOIN purchase_returns pr ON pr.id = sc.source_return_id
      WHERE r.branch_id = ?`,
    [branchId]
  );
  for (const r of creditRefunds) {
    const date = (r.received_at as string) || '';
    txs.push({
      id: `scref-${r.id}`,
      date,
      createdAt: (r.created_at as string) || date,
      type: 'REFUND',
      account: accountFor(r.method as string),
      amount: (r.amount as number) || 0,
      flow: 'in',
      relatedModule: 'purchase_return',
      relatedEntityId: r.id as string,
      // CUSTOM-ORDER Kostenkorrektur — eine Rückforderung aus einer Order-Kostenzeile hat keine Retoure: Text und Ziel vom Guthaben.
      description: `Repayment received · ${r.return_number || r.credit_note || ''}`,
      change: { kind: 'supplier_credit_refund', paymentId: String(r.id), method: String(r.method ?? '') },
      link: (r.consignment_id as string) ? `/consignments/${r.consignment_id}`
        : ((r.purchase_id as string) ? `/purchases/${r.purchase_id}` : ((r.supplier_id as string) ? `/suppliers/${r.supplier_id}` : undefined)),
    });
  }

  // MIXED-INVOICE P1c — REFUND_OUT: die tatsächliche Auszahlung auf einen Rückzahlungsanspruch eines Kunden (Überzahlung
  // nach einer Rechnungskorrektur). Der Anspruch selbst ist kein Geldfluss — erst diese Auszahlung (Tag, Weg, Betrag).
  const customerRefunds = safeQuery('customer_credit_refunds',
    `SELECT r.id, r.amount, r.method, r.paid_at, r.created_at, r.invoice_id, i.invoice_number
       FROM customer_credit_refunds r
       LEFT JOIN invoices i ON i.id = r.invoice_id
      WHERE r.branch_id = ?`,
    [branchId]
  );
  for (const r of customerRefunds) {
    const date = (r.paid_at as string) || '';
    txs.push({
      id: `ccref-${r.id}`,
      date,
      createdAt: (r.created_at as string) || date,
      type: 'REFUND',
      account: accountFor(r.method as string),
      amount: (r.amount as number) || 0,
      flow: 'out',
      relatedModule: 'invoice',
      relatedEntityId: (r.invoice_id as string) || (r.id as string),
      description: `Refund to customer · ${r.invoice_number || ''}`,
      change: { kind: 'customer_credit_refund', paymentId: String(r.id), method: String(r.method ?? '') },
      link: (r.invoice_id as string) ? `/invoices/${r.invoice_id}` : undefined,
    });
  }

  // Plan §8 #9 — Order-Payments (Anzahlungen + Zahlungen vor Invoice-Erstellung)
  // v0.7.26 — Karten-Anzahlungen NETTO zeigen (Brutto − gebuchte CardFee), analog
  // zu den Invoice-Zahlungen. Match ueber CardFees/related_module='order' + den
  // identischen created_at-Timestamp (bookCardFee schreibt denselben `now`).
  const orderPay = safeQuery('order_payments',
    `SELECT op.id, op.amount, op.method, op.paid_at, op.order_id, o.order_number,
            COALESCE(op.converted_to_invoice, 0) AS converted, op.created_at AS created_at,
            (SELECT COUNT(*) FROM order_deposit_applications oda WHERE oda.order_payment_id = op.id) AS applications,
            (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e
               WHERE e.category = 'CardFees' AND e.related_module = 'order'
                 AND e.related_entity_id = op.order_id
                 AND e.created_at = op.created_at
                 AND e.status != 'CANCELLED') AS card_fee
       FROM order_payments op JOIN orders o ON o.id = op.order_id
       WHERE o.branch_id = ?`,
    [branchId]
  );
  for (const p of orderPay) {
    // Bereits in Invoice konvertiert? Dann dort schon gezählt — skip.
    // CUSTOM-ORDER K2 — nur der Altbestand (vor K2 umgewandelt: zurückgedreht + neu als Rechnungszahlung gebucht).
    // Eine angerechnete Anzahlung bleibt der Geldeingang am Zahlungstag.
    if (Number(p.converted) === 1 && Number(p.applications ?? 0) === 0) continue;
    const date = (p.paid_at as string) || '';
    const method = (p.method as string) || '';
    const gross = (p.amount as number) || 0;
    const fee = method.toLowerCase() === 'card' ? ((p.card_fee as number) || 0) : 0;
    txs.push({
      id: `opay-${p.id}`,
      date,
      createdAt: (p.created_at as string) || date,
      type: 'SALES_IN',
      account: accountFor(method),
      amount: gross - fee,
      flow: 'in',
      relatedModule: 'order',
      relatedEntityId: p.order_id as string,
      description: `Order payment · ${p.order_number || ''} · ${method}${fee > 0 ? ` (net of ${fee.toFixed(3)} card fee)` : ''}`,
    });
  }

  // Plan §8 #9 — Repair Customer-Payments (direkt auf repair.customer_paid_amount).
  // Abzüglich bereits in einer verknüpften Invoice gezählter Beträge (invoice_id gesetzt & FINAL).
  const repairPay = safeQuery('repair_payments',
    `SELECT r.id, r.repair_number, r.customer_paid_amount, r.customer_payment_method, r.customer_payment_date, r.invoice_id, r.updated_at,
       (SELECT COALESCE(SUM(e.amount),0) FROM expenses e
          WHERE e.category = 'CardFees' AND e.related_module = 'repair'
            AND e.related_entity_id = r.id AND e.status != 'CANCELLED') AS card_fee
       FROM repairs r WHERE r.branch_id = ? AND r.customer_paid_amount > 0`,
    [branchId]
  );
  for (const r of repairPay) {
    // Wenn an eine Invoice gekoppelt → Zahlung läuft via invoice.payments (doppelt vermeiden).
    if (r.invoice_id) continue;
    const date = (r.customer_payment_date as string) || '';
    // v0.7.26 — Karten-Zahlung netto: gebuchte CardFee abziehen (Processor zieht sofort ab).
    const method = (r.customer_payment_method as string) || '';
    const gross = (r.customer_paid_amount as number) || 0;
    const fee = method.toLowerCase() === 'card' ? ((r.card_fee as number) || 0) : 0;
    txs.push({
      id: `rpay-${r.id}`,
      date,
      createdAt: (r.updated_at as string) || date,
      type: 'SALES_IN',
      account: accountFor(method),
      amount: gross - fee,
      flow: 'in',
      relatedModule: 'repair',
      relatedEntityId: r.id as string,
      description: `Repair charge · ${r.repair_number || ''}${fee > 0 ? ` (net of ${fee.toFixed(3)} card fee)` : ''}`,
    });
  }

  // Plan §8 #9 — Metal Payments (Verkauf von Edelmetallen).
  const metalPay = safeQuery('metal_payments',
    `SELECT mp.id, mp.amount, mp.method, mp.paid_at, mp.metal_id, pm.metal_type, mp.created_at AS created_at, pm.revision AS doc_revision
       FROM metal_payments mp LEFT JOIN precious_metals pm ON pm.id = mp.metal_id
       WHERE pm.branch_id = ?`,
    [branchId]
  );
  for (const p of metalPay) {
    const date = (p.paid_at as string) || '';
    txs.push({
      id: `mpay-${p.id}`,
      date,
      createdAt: (p.created_at as string) || date,
      type: 'SALES_IN',
      account: accountFor(p.method as string),
      amount: (p.amount as number) || 0,
      flow: 'in',
      relatedModule: 'metal',
      relatedEntityId: p.metal_id as string,
      description: `Metal sale · ${p.metal_type || 'precious_metal'}`,
      change: { kind: 'metal', paymentId: String(p.id), method: String(p.method ?? ''), revision: Number(p.doc_revision ?? 0) },
    });
  }

  // Plan §8 #9 — Agent Settlement Payments: Der Agent verkauft unsere Ware
  // und zahlt uns den Erlös abzüglich Kommission aus → Geld kommt REIN.
  // WICHTIG: Nur Transfers OHNE Invoice einbeziehen — wenn eine Invoice
  // existiert, läuft der Cashflow über die Invoice-Payments (in `payments`-
  // Tabelle, oben schon als SALES_IN gezählt). Sonst Doppelbuchung.
  const agentPay = safeQuery('agent_settlement_payments',
    `SELECT asp.id, asp.amount, asp.method, asp.paid_at, asp.transfer_id, at.agent_id, a.name AS agent_name, asp.created_at AS created_at,
            at.revision AS doc_revision
       FROM agent_settlement_payments asp
       JOIN agent_transfers at ON at.id = asp.transfer_id
       LEFT JOIN agents a ON a.id = at.agent_id
       WHERE at.branch_id = ? AND at.invoice_id IS NULL`,
    [branchId]
  );
  for (const p of agentPay) {
    const date = (p.paid_at as string) || '';
    txs.push({
      id: `apay-${p.id}`,
      date,
      createdAt: (p.created_at as string) || date,
      type: 'SALES_IN',
      account: accountFor(p.method as string),
      amount: (p.amount as number) || 0,
      flow: 'in',
      relatedModule: 'agent_transfer',
      relatedEntityId: p.transfer_id as string,
      description: `Agent settlement received · ${p.agent_name || p.transfer_id}`,
      change: { kind: 'agent_settlement', paymentId: String(p.id), method: String(p.method ?? ''), revision: Number(p.doc_revision ?? 0) },
    });
  }

  // Scrap Gold Trade Payments — Split-Payments pro Trade. Jeder OUT-Split
  // wird zu PURCHASE_OUT (Geld an Seller), jeder IN-Split zu SALES_IN
  // (Geld vom Buyer). Excluded: cancelled trades.
  const scrapPay = safeQuery('scrap_trade_payments',
    `SELECT stp.id, stp.scrap_trade_id, stp.direction, stp.method, stp.amount, stp.created_at,
            st.trade_number, st.trade_date, st.seller_name, st.buyer_name, st.status, st.version AS doc_revision
       FROM scrap_trade_payments stp
       JOIN scrap_trades st ON st.id = stp.scrap_trade_id
      WHERE st.branch_id = ? AND st.status != 'cancelled'`,
    [branchId]
  );
  for (const p of scrapPay) {
    const isOut = (p.direction as string) === 'OUT';
    const counterparty = isOut ? (p.seller_name as string) : (p.buyer_name as string);
    const date = (p.trade_date as string) || '';
    txs.push({
      id: `sgt-${p.id}`,
      date,
      createdAt: (p.created_at as string) || date,
      type: isOut ? 'PURCHASE_OUT' : 'SALES_IN',
      account: accountFor(p.method as string),
      amount: (p.amount as number) || 0,
      flow: isOut ? 'out' : 'in',
      relatedModule: 'scrap_trade',
      relatedEntityId: p.scrap_trade_id as string,
      description: isOut
        ? `Scrap purchase · ${p.trade_number || ''} · ${counterparty || ''}`
        : `Scrap sale · ${p.trade_number || ''} · ${counterparty || ''}`,
      change: { kind: 'scrap', paymentId: String(p.id), method: String(p.method ?? ''), revision: Number(p.doc_revision ?? 0) },
    });
  }

  // Sort: primär nach Datum (neueste zuerst), sekundär nach Insert-Timestamp.
  // Fix 2026-05: date-Felder kommen aus verschiedenen DB-Spalten — manche sind
  // YYYY-MM-DD, manche voller ISO-String. Beim String-Compare würde '2026-05-06'
  // gegen '2026-05-06T22:33:00Z' falsche Ergebnisse geben. Daher: primär die
  // ersten 10 Zeichen (Datum-Anteil), sekundär createdAt als voller Timestamp.
  txs.sort((a, b) => {
    const dA = (a.date || '').slice(0, 10);
    const dB = (b.date || '').slice(0, 10);
    const d = dB.localeCompare(dA);
    if (d !== 0) return d;
    const cA = a.createdAt || a.date || '';
    const cB = b.createdAt || b.date || '';
    return cB.localeCompare(cA);
  });
  // v0.3.3 — Verfolg-Link pro Transaktion ableiten (sales/purchase_return
  // haben ihren Link oben schon gesetzt → nicht ueberschreiben).
  for (const t of txs) {
    if (!t.link) t.link = linkFor(t.relatedModule, t.relatedEntityId);
  }
  return txs;
}
