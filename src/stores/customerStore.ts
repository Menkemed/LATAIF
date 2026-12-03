import { identityDocumentsFor } from '@/core/identity/identity-media';
import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { Customer, SalesStage, VIPLevel, CustomerType } from '@/core/models/types';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId } from '@/core/db/helpers';
import { eventBus } from '@/core/events/event-bus';
import { trackInsert, trackUpdate, trackDelete } from '@/core/sync/track';
import { customerBalance } from '@/core/ledger/queries';
import { computeSalesMetrics } from '@/core/reports/sales-metrics';
import { loadSalesData } from '@/core/reports/sales-metrics-loader';
// CENTRAL-UI-PARITY — auf einem Rechner ohne Datenbank holt derselbe Aufruf den Stand vom Primary.
import { hydrateFromPrimary } from '@/core/data/primary-source';
// CENTRAL-UI-PARITY R1 — der Ausweis der Leseanfrage reist als Parameter, nicht als globaler
// Zustand: am Primary aus der eigenen Sitzung, aus der Ferne aus dem geprueften Absender.
import { localReadContext, type BusinessReadContext } from '@/core/data/read-context';
import { assertCustomerVatIdentityUnchanged } from '@/core/tax/vat-period-lock';
import { customerFullName } from '../core/customers/customer-name.ts';

interface CustomerStore {
  customers: Customer[];
  selectedCustomer: Customer | null;
  loading: boolean;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  loadCustomers: () => void;
  getCustomer: (id: string) => Customer | undefined;
  selectCustomer: (id: string) => void;
  createCustomer: (data: Partial<Customer>) => Customer;
  updateCustomer: (id: string, data: Partial<Customer>) => void;
  deleteCustomer: (id: string) => void;
  // Plan §Customer §4: pro Kunde offene Beträge aggregieren.
  getOutstanding: (customerId: string) => { outstanding: number; invoiceCount: number; totalPaid: number; totalGross: number };
  // Credit-Modell: verfügbares Store-Guthaben des Kunden (Σ amount − used_amount über OPEN-Credits).
  getAvailableCredit: (customerId: string) => number;
  // M-01 — Kunden-Umsatz RECHNUNGSBASIERT aus der einen SSOT (User-Entscheid 2026-06-10):
  //  Revenue     = Σ gross der FINAL-Invoices − anteilige Cash-Refunds  (= computeSalesMetrics, All-Time)
  //  Profit      = Σ marginSnapshot − anteiliger Refund-Profit          (dieselbe Regel wie Sales-Report)
  //  Outstanding = Σ (gross − paid) PARTIAL/DRAFT Invoices + offene we_lend Loans
  //                + offene Approval-Sold-Transfers (counterparty CUSTOMER im Ledger)
  getCustomerStats: (customerId: string) => {
    revenue: number;
    profit: number;
    outstanding: number;            // total receivable = invoices + loans + transfers
    invoiceOutstanding: number;     // AR-Saldo aus dem Ledger (Invoice + Approval-Sold)
    loanOutstanding: number;        // only from we_lend debts
    invoiceCount: number;
    openInvoiceCount: number;
    openLoanCount: number;
    openTransferCount: number;      // offene Approval-Sold-Transfers ohne Invoice-Convert
  };
}

function rowToCustomer(row: Record<string, unknown>): Customer {
  return {
    revision: Number(row.revision ?? 1),
    id: row.id as string,
    firstName: (row.first_name as string | null) ?? '',
    lastName: (row.last_name as string | null) ?? '',
    company: row.company as string | undefined,
    phone: row.phone as string | undefined,
    whatsapp: row.whatsapp as string | undefined,
    email: row.email as string | undefined,
    country: (row.country as string) || 'BH',
    language: (row.language as string) || 'en',
    budgetMin: row.budget_min as number | undefined,
    budgetMax: row.budget_max as number | undefined,
    vipLevel: (row.vip_level as VIPLevel) || 0,
    preferences: JSON.parse((row.preferences as string) || '[]'),
    customerType: (row.customer_type as CustomerType) || 'collector',
    salesStage: (row.sales_stage as SalesStage) || 'lead',
    lastContactAt: row.last_contact_at as string | undefined,
    lastPurchaseAt: row.last_purchase_at as string | undefined,
    totalRevenue: (row.total_revenue as number) || 0,
    totalProfit: (row.total_profit as number) || 0,
    purchaseCount: (row.purchase_count as number) || 0,
    vatAccountNumber: row.vat_account_number as string | undefined,
    personalId: row.personal_id as string | undefined,
    notes: row.notes as string | undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    createdBy: row.created_by as string | undefined,
  };
}

export const useCustomerStore = create<CustomerStore>((set, get) => ({
  customers: [],
  selectedCustomer: null,
  loading: false,
  searchQuery: '',

  setSearchQuery: (q) => set({ searchQuery: q }),

  loadCustomers: () => {
    if (hydrateFromPrimary('store.customers.get', (d) => set(d as never))) return;
    try {
      set({ ...loadCustomersFor(localReadContext()), loading: false });
    } catch {
      set({ customers: [], loading: false });
    }
  },

  getCustomer: (id) => get().customers.find(c => c.id === id),

  selectCustomer: (id) => {
    const customer = get().customers.find(c => c.id === id) || null;
    set({ selectedCustomer: customer });
  },

  createCustomer: (data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const id = uuid();
    const customer: Customer = {
      id,
      firstName: data.firstName || '',
      lastName: data.lastName || '',
      company: data.company,
      phone: data.phone,
      whatsapp: data.whatsapp,
      email: data.email,
      country: data.country || 'BH',
      language: data.language || 'en',
      budgetMin: data.budgetMin,
      budgetMax: data.budgetMax,
      vipLevel: data.vipLevel || 0,
      preferences: data.preferences || [],
      customerType: data.customerType || 'collector',
      salesStage: data.salesStage || 'lead',
      totalRevenue: 0,
      totalProfit: 0,
      purchaseCount: 0,
      vatAccountNumber: data.vatAccountNumber,
      personalId: data.personalId,
      notes: data.notes,
      createdAt: now,
      updatedAt: now,
    };

    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }

    db.run(
      `INSERT INTO customers (id, branch_id, first_name, last_name, company, phone, whatsapp, email,
        country, language, budget_min, budget_max, vip_level, preferences, customer_type,
        sales_stage, notes, vat_account_number, personal_id, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, branchId, customer.firstName, customer.lastName, customer.company || null,
       customer.phone || null, customer.whatsapp || null, customer.email || null,
       customer.country, customer.language, customer.budgetMin || null, customer.budgetMax || null,
       customer.vipLevel, JSON.stringify(customer.preferences), customer.customerType,
       customer.salesStage, customer.notes || null, customer.vatAccountNumber || null,
       customer.personalId || null, now, now,
       (() => { try { return currentUserId(); } catch { return null; } })()]
    );

    saveDatabase();
    trackInsert('customers', id, { firstName: customer.firstName, lastName: customer.lastName, phone: customer.phone, email: customer.email });
    eventBus.emit('customer.created', 'customer', id, { name: customerFullName(customer) });
    get().loadCustomers();
    return customer;
  },

  updateCustomer: (id, data) => {
    // VAT-PERIOD-LOCK — Name/Firma/VAT-Konto/Personal-ID stehen im NBR-Export; nach der Einreichung
    // nicht mehr änderbar, wenn der Kunde auf einer gemeldeten Rechnung steht. Vor jedem Schreiben.
    assertCustomerVatIdentityUnchanged(id, data as Record<string, unknown>);
    const db = getDatabase();
    const now = new Date().toISOString();
    const fields: string[] = [];
    const values: unknown[] = [];

    // M-01: totalRevenue/totalProfit/purchaseCount sind hier bewusst NICHT mehr
    // schreibbar — CustomerDetail-Edit schrieb sonst die stalen Form-Werte zurueck
    // (Stale-Overwrite). Kunden-Umsatz lebt ausschliesslich in computeSalesMetrics.
    const fieldMap: Record<string, string> = {
      firstName: 'first_name', lastName: 'last_name', company: 'company',
      phone: 'phone', whatsapp: 'whatsapp', email: 'email',
      country: 'country', language: 'language', budgetMin: 'budget_min',
      budgetMax: 'budget_max', vipLevel: 'vip_level', customerType: 'customer_type',
      salesStage: 'sales_stage', notes: 'notes', lastContactAt: 'last_contact_at',
      lastPurchaseAt: 'last_purchase_at',
      vatAccountNumber: 'vat_account_number',
      personalId: 'personal_id',
    };

    for (const [key, val] of Object.entries(data)) {
      const col = fieldMap[key];
      if (col) {
        fields.push(`${col} = ?`);
        // Name-Spalten sind NOT NULL: ein geleerter (optionaler) Nachname wird '' — nie NULL.
        values.push(col === 'first_name' || col === 'last_name' ? String(val ?? '') : (val ?? null));
      }
    }

    if (data.preferences) {
      fields.push('preferences = ?');
      values.push(JSON.stringify(data.preferences));
    }

    fields.push('updated_at = ?');
    values.push(now);
    values.push(id);

    db.run(`UPDATE customers SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    trackUpdate('customers', id, data);
    eventBus.emit('customer.updated', 'customer', id, data);
    get().loadCustomers();
  },

  deleteCustomer: (id) => {
    // Referenz-Check vor Hard-Delete — sonst Orphan-Records in invoices/debts/returns/etc.
    const refs = query(
      `SELECT
         (SELECT COUNT(*) FROM invoices       WHERE customer_id = ?) AS invoices,
         (SELECT COUNT(*) FROM debts          WHERE customer_id = ?) AS debts,
         (SELECT COUNT(*) FROM sales_returns  WHERE customer_id = ?) AS returns,
         (SELECT COUNT(*) FROM consignments   WHERE consignor_id = ?) AS consignments,
         (SELECT COUNT(*) FROM orders         WHERE customer_id = ?) AS orders,
         (SELECT COUNT(*) FROM repairs        WHERE customer_id = ?) AS repairs,
         (SELECT COUNT(*) FROM opening_balance_items WHERE party_type = 'CUSTOMER' AND party_id = ?)
           + (SELECT COUNT(*) FROM opening_account_items WHERE counterparty_type = 'CUSTOMER' AND counterparty_id = ?) AS "opening balances"`,
      [id, id, id, id, id, id, id, id]
    );
    const r = refs[0] || {};
    // OPENING BALANCES S1 — ein Eröffnungsposten (auch storniert: Belegkette) hängt am Kunden.
    const linked = ['invoices', 'debts', 'returns', 'consignments', 'orders', 'repairs', 'opening balances']
      .map(k => ({ k, n: Number((r as Record<string, unknown>)[k] || 0) }))
      .filter(x => x.n > 0);
    if (linked.length > 0) {
      const detail = linked.map(x => `${x.n} ${x.k}`).join(', ');
      throw new Error(`Cannot delete customer with linked records: ${detail}. Cancel or reassign these first.`);
    }
    const db = getDatabase();
    // CUSTOMER-SUPPLIER-ROLE-LINK — die Lieferanten-Rolle derselben Person BLEIBT (eigene Kennung,
    // eigene Einkäufe und Verbindlichkeiten); nur ihr Verweis auf diesen Kunden wird gelöst.
    const rollen = query('SELECT id FROM suppliers WHERE linked_customer_id = ?', [id]);
    const jetzt = new Date().toISOString();
    for (const r of rollen) {
      db.run('UPDATE suppliers SET linked_customer_id = NULL, updated_at = ? WHERE id = ?', [jetzt, r.id]);
      trackUpdate('suppliers', String(r.id), { linkedCustomerId: null });
    }
    // CUSTOMER ACCOUNT A2 — ebenso der verknüpfte Partner: er bleibt mit seinen Beteiligungen, nur der Verweis geht.
    for (const r of query('SELECT id FROM partners WHERE linked_customer_id = ?', [id])) {
      db.run('UPDATE partners SET linked_customer_id = NULL, updated_at = ? WHERE id = ?', [jetzt, r.id]);
      trackUpdate('partners', String(r.id), { linkedCustomerId: null });
    }
    db.run('DELETE FROM customers WHERE id = ?', [id]);
    saveDatabase();
    trackDelete('customers', id);
    get().loadCustomers();
  },

  // Plan §Customer §4: aggregiert alle offenen Invoices (PARTIAL) pro Kunde.
  // Subtrahiert CN receivable_cancel_amount — deckt den Teil, der durch Return-CN
  // bereits schuldbefreit ist (kein Cash mehr ausstehend für diesen Betrag).
  getOutstanding: (customerId) => {
    try {
      const branchId = currentBranchId();
      const rows = query(
        `SELECT
           COALESCE(SUM(MAX(0, i.gross_amount - i.paid_amount
             - COALESCE(cn_totals.cancel_amount, 0))), 0) AS outstanding,
           COALESCE(SUM(i.gross_amount), 0) AS gross,
           COALESCE(SUM(i.paid_amount), 0) AS paid,
           COALESCE(SUM(CASE WHEN (i.gross_amount - i.paid_amount
             - COALESCE(cn_totals.cancel_amount, 0)) > 0.005 THEN 1 ELSE 0 END), 0) AS cnt
         FROM invoices i
         LEFT JOIN (
           -- R6E-CN: eine stornierte Gutschrift befreit keine Forderung mehr.
           SELECT invoice_id, SUM(receivable_cancel_amount) AS cancel_amount
           FROM credit_notes WHERE status != 'CANCELLED' GROUP BY invoice_id
         ) cn_totals ON cn_totals.invoice_id = i.id
         WHERE i.customer_id = ? AND i.branch_id = ? AND i.status IN ('PARTIAL', 'DRAFT')`,
        [customerId, branchId]
      );
      const r = rows[0] || {};
      return {
        outstanding: Number(r.outstanding || 0),
        invoiceCount: Number(r.cnt || 0),
        totalPaid: Number(r.paid || 0),
        totalGross: Number(r.gross || 0),
      };
    } catch {
      return { outstanding: 0, invoiceCount: 0, totalPaid: 0, totalGross: 0 };
    }
  },

  // Credit-Modell — verfügbares Store-Guthaben: Σ (amount − used_amount) über alle
  // OPEN-customer_credits des Kunden. Spiegel zu SupplierDetail.creditBalance, aber
  // sauberer (nutzt die used_amount-Spalte direkt statt aus Payment-Rows abzuleiten).
  // Liefert die einlösbare Summe für UI-Anzeige UND Backend-Cap in applyCreditToInvoice.
  getAvailableCredit: (customerId) => {
    try {
      return customerStoreCreditFor(localReadContext(), customerId);
    } catch {
      return 0;
    }
  },

  // M-01 — Revenue/Profit kommen aus der EINEN Umsatz-Wahrheit computeSalesMetrics
  // (rechnungsbasiert: Σ gross der FINAL-Invoices − anteilige Refunds, All-Time ohne
  // period). Vorher zahlungsbasiert (Σ payments − Σ refund_paid) → Tips/Überzahlungen
  // zählten ins LTV und die Zahl wich vom Sales-Report ab. FINAL-only bleibt
  // (User-Vorgabe 2026-04-29): PARTIAL/DRAFT/CANCELLED tragen NICHT bei.
  //  Outstanding = (gross − paid) der offenen Invoices + offene we_lend-Loans.
  getCustomerStats: (customerId) => {
    try {
      return customerStatsFor(localReadContext(), customerId) ?? EMPTY_CUSTOMER_STATS;
    } catch {
      return EMPTY_CUSTOMER_STATS;
    }
  },
}));

/** Die Kennzahlen eines Kunden (Umsatz, Gewinn, offene Forderung). */
export interface CustomerStats {
  revenue: number;
  profit: number;
  outstanding: number;            // total receivable = invoices + loans + transfers
  invoiceOutstanding: number;     // AR-Saldo aus dem Ledger (Invoice + Approval-Sold)
  loanOutstanding: number;        // only from we_lend debts
  invoiceCount: number;
  openInvoiceCount: number;
  openLoanCount: number;
  openTransferCount: number;      // offene Approval-Sold-Transfers ohne Invoice-Convert
}

const EMPTY_CUSTOMER_STATS: CustomerStats = {
  revenue: 0, profit: 0, outstanding: 0, invoiceOutstanding: 0, loanOutstanding: 0,
  invoiceCount: 0, openInvoiceCount: 0, openLoanCount: 0, openTransferCount: 0,
};

/**
 * PARTY-BALANCES S0 — die Kennzahlen EINES Kunden in der Filiale des Ausweises, zustandsfrei.
 *
 * Dieselbe Rechnung am Primary (Maske) und für die Fernauskunft `parties.balances.get` (PC2): vorher
 * rechnete PC2 sie gegen eine Datenbank, die es dort nicht gibt, fing den Fehler ab und zeigte 0,000.
 * Ein Kunde einer anderen Filiale ist hier nicht vorhanden (`null`). Fehler werden NICHT verschluckt —
 * wer anzeigt, entscheidet, was „unbekannt" heißt.
 */
export function customerStatsFor(ctx: BusinessReadContext, customerId: string): CustomerStats | null {
  if (!query('SELECT 1 FROM customers WHERE id = ? AND branch_id = ?', [customerId, ctx.branchId])[0]) return null;
  const { invoices, salesReturns } = loadSalesData({ customerId, branchId: ctx.branchId });
  const m = computeSalesMetrics(invoices, salesReturns);

  // Outstanding aus Invoices — subtrahiert CN receivable_cancel für korrekte Netto-Schuld.
  // open_cnt zählt nur Invoices mit tatsächlich offenen Beträgen (nach CN-Abzug).
  const openRow = query(
    `SELECT
       COALESCE(SUM(MAX(0, i.gross_amount - i.paid_amount
         - COALESCE(cn_totals.cancel_amount, 0))), 0) AS outstanding,
       COALESCE(SUM(CASE WHEN (i.gross_amount - i.paid_amount
         - COALESCE(cn_totals.cancel_amount, 0)) > 0.005 THEN 1 ELSE 0 END), 0) AS open_cnt
     FROM invoices i
     LEFT JOIN (
       -- R6E-CN: eine stornierte Gutschrift befreit keine Forderung mehr.
       SELECT invoice_id, SUM(receivable_cancel_amount) AS cancel_amount
       FROM credit_notes WHERE status != 'CANCELLED' GROUP BY invoice_id
     ) cn_totals ON cn_totals.invoice_id = i.id
     WHERE i.customer_id = ? AND i.branch_id = ? AND i.status IN ('PARTIAL', 'DRAFT')`,
    [customerId, ctx.branchId]
  );

  // Anzahl aktiver Invoices (für UI "X invoices"-Hinweis) — ohne stornierte/draft.
  const cntRow = query(
    `SELECT COUNT(*) AS cnt
     FROM invoices
     WHERE customer_id = ? AND branch_id = ? AND status NOT IN ('CANCELLED', 'DRAFT')`,
    [customerId, ctx.branchId]
  );

  // Approval-Transfers: offene Sold-Forderungen ohne Invoice-Convert.
  // Reduziert um bisherige Settle-Payments — wenn settlementPaidAmount < settlementAmount
  // ist die Forderung noch offen.
  const transferRow = query(
    `SELECT COUNT(*) AS cnt
     FROM agent_transfers at
     JOIN agents ag ON ag.id = at.agent_id
     WHERE ag.customer_id = ? AND at.branch_id = ?
       AND at.invoice_id IS NULL
       AND at.status IN ('sold','settled')
       AND COALESCE(at.settlement_amount, 0) - COALESCE(at.settlement_paid_amount, 0) > 0.005`,
    [customerId, ctx.branchId]
  );

  // Loans: offene we_lend-Beträge — Raten leben in debt_payments (Subselect).
  // CUSTOMER ACCOUNT A1.1 — „we lend" hat zwei Schreibweisen: die der Maske (we_lend) und die kanonische (MONEY_GIVEN,
  // `isLoanGiven`), die `createDebtInHouse` ebenso annimmt. Vorher fehlte ein kanonisch gespeichertes Darlehen hier.
  // Der Status wird wie `canonicalLoanStatus` ohne Groß-/Kleinschreibung gelesen (settled = REPAID).
  const loanRow = query(
    `SELECT COALESCE(SUM(d.amount - COALESCE(p.total_paid, 0)), 0) AS open_lent,
            COUNT(*) AS cnt
     FROM debts d
     LEFT JOIN (
       SELECT debt_id, SUM(amount) AS total_paid
       FROM debt_payments
       GROUP BY debt_id
     ) p ON p.debt_id = d.id
     WHERE d.customer_id = ? AND d.branch_id = ? AND d.direction IN ('we_lend', 'MONEY_GIVEN')
       AND UPPER(d.status) NOT IN ('CANCELLED', 'REPAID', 'SETTLED')`,
    [customerId, ctx.branchId]
  );

  const o = openRow[0] || {};
  // ZIEL.md §3a — invoiceOutstanding kommt aus dem zentralen Ledger.
  const invoiceOutstanding = Math.max(0, customerBalance(customerId, ctx.branchId));
  const loanOpen = Math.max(0, Number(loanRow[0]?.open_lent || 0));
  const loanCount = Number(loanRow[0]?.cnt || 0);
  const openTransferCount = Number(transferRow[0]?.cnt || 0);

  return {
    // User-Spec: Revenue darf negativ werden wenn Refunds > Rechnungssumme —
    // Kunde hat mehr zurückbekommen als die Rechnung trug (Goodwill-Refund).
    // KEIN Math.max(0,…)-Clamp, sonst wird der Refund unsichtbar (wie Sales-Report).
    revenue: m.gross,
    profit: m.profit,
    outstanding: invoiceOutstanding + loanOpen,
    invoiceOutstanding,
    loanOutstanding: loanOpen,
    invoiceCount: Number(cntRow[0]?.cnt || 0),
    openInvoiceCount: Number(o.open_cnt || 0),
    openLoanCount: loanCount,
    openTransferCount,
  };
}

/**
 * Credit-Modell — verfügbares Store-Guthaben: Σ (amount − used_amount) über alle OPEN-customer_credits des
 * Kunden in der Filiale des Ausweises. Dieselbe Summe für die Anzeige (auch am PC2) und den Deckel beim Einlösen.
 */
export function customerStoreCreditFor(ctx: BusinessReadContext, customerId: string): number {
  const rows = query(
    `SELECT COALESCE(SUM(amount - used_amount), 0) AS avail
       FROM customer_credits
      WHERE branch_id = ? AND customer_id = ? AND status = 'OPEN'`,
    [ctx.branchId, customerId]
  );
  return Math.max(0, Number(rows[0]?.avail || 0));
}

/**
 * CENTRAL-UI-PARITY R1 — die gemeinsame Ladefunktion fuer Kunden.
 *
 * Ohne Zustandsspeicher, ohne `currentBranchId()`: der Ausweis kommt als Parameter. Die
 * Sentinel-Kunden (`sys-…`) bleiben aussen vor, weil sie in keiner Oberflaeche gelistet werden —
 * dieselbe Regel wie vorher, nur an einer Stelle statt an zweien.
 */
export function loadCustomersFor(ctx: BusinessReadContext): { customers: Customer[] } {
  const rows = query(
    `SELECT * FROM customers WHERE branch_id = ? AND id NOT LIKE 'sys-%' ORDER BY updated_at DESC`,
    [ctx.branchId],
  );
  const customers = rows.map(rowToCustomer);
  // MEDIA-IDENTITY §10 — die Ausweisdokumente in EINER Abfrage dazu, als Referenzen. Eine Liste
  // bleibt damit eine Liste: keine Bytes, keine Daten-URLs, keine Abfrage je Kunde.
  const docs = identityDocumentsFor('customer', customers.map((c) => c.id), ctx.branchId);
  for (const c of customers) c.identity = docs.get(c.id) ?? null;
  return { customers };
}
