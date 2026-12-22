// ═══════════════════════════════════════════════════════════
// LATAIF — Central Financial Ledger: Posting Service
// ZIEL.md §3a — Single Source of Truth, Double-Entry, Immutable.
//
// Dies ist der EINZIGE Schreibpfad für finanzwirksame Vorgänge.
// Domain-Tabellen (invoices, payments, credit_notes, ...) bleiben
// als operative Records, sind aber NICHT die Wahrheit für Geld.
//
// Invarianten:
//   - Pro transaction_id gilt SUM(DEBIT) === SUM(CREDIT).
//   - Einträge sind immutable (kein UPDATE, kein DELETE).
//   - Korrektur ausschliesslich via reversing entries (reverses_entry_id).
//   - amount ist immer >= 0; direction ('DEBIT'|'CREDIT') gibt das Vorzeichen.
//   - entry_no ist pro branch_id monoton, gap-frei (vergeben durch ledger_sequence).
// ═══════════════════════════════════════════════════════════

import { v4 as uuid } from 'uuid';
import { computePaymentSplit } from '@/core/ledger/payment-split';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { currentBranchId, currentUserId, query } from '@/core/db/helpers';
import { trackChange } from '@/core/sync/sync-service';
import { isClientMode } from '@/core/bridge/client-mode';
import {
  isTransactionActive,
  enterTransaction,
  leaveNestedTransaction,
  consumePendingSave,
  markSavePending,
  resetTransactionContext,
  isRollbackOnly,
  markRollbackOnly,
  leaveFailedNestedLevel,
  pushLedgerLevel,
  popLedgerLevel,
  topLedgerLevelOwnsSql,
  ledgerLevelOpen,
  takeOuterCommitEffects,
  runEffects,
  transactionDepth,
  TransactionRollbackOnly,
} from '@/core/db/transaction-context';
import { markTransactionUnhealthy } from '@/core/db/transaction-health';
import type { Invoice, Payment, CreditNote, PaymentMethod, Purchase, PurchasePayment, Expense, ExpensePayment, BankTransfer, Debt, DebtPayment, CanonicalLoanDirection, CashSource, ScrapPaymentMethod } from '@/core/models/types';
import { canonicalLoanDirection, capitalizedExpenseAccount } from '@/core/models/types';
import { capitalizedLineCost } from '@/core/lots/lot-cost';
import { hasCostCorrectionTable } from '@/core/purchases/cost-correction-read';

/** POST-PARITY PP-14 — die Zeile einer Reparaturrechnung (Artikel `svc-repair-<Filiale>`): ihre Kosten sind
 * bereits als Dienstleistungs-Einstand gebucht (Soll COGS bei der Kostenentstehung) — kein zweiter Wareneinsatz,
 * und NIE Haben INVENTORY für Kundenware. */
function isRepairServiceLine(productId: string | null | undefined): boolean {
  return String(productId ?? '').startsWith('svc-repair-');
}

// ── Kontenrahmen (siehe ZIEL.md §3a) ──────────────────────────

export type LedgerAccount =
  | 'CASH'
  | 'BANK'
  | 'CARD_CLEARING'
  // Benefit: BenefitPay App-Transfers (BHD), eigenes Asset-Konto.
  // Separat von Bank ausgewiesen, damit App-Zahlungen vom regulären
  // Banking unterschieden werden können.
  | 'BENEFIT'
  | 'ACCOUNTS_RECEIVABLE'
  | 'ACCOUNTS_PAYABLE'
  | 'REVENUE'
  | 'COGS'
  | 'INVENTORY'
  // BULK METAL V1 — Bestandsverlust (Schwund, Close Lot): Aufwand, Soll-Natur. Kein COGS.
  | 'INVENTORY_LOSS'
  | 'VAT_OUTPUT'
  | 'VAT_INPUT'
  | 'MARGIN_VAT'
  | 'REFUNDS'
  | 'CARD_FEES'
  | 'SUPPLIER_CREDIT'
  // Customer-Credit: allgemeines Store-Guthaben das WIR dem Kunden schulden (aus
  // Sales-Return 'credit', Order-Storno, Gold-Conversion, spaeter Opening-Credit).
  // CREDIT-natur (Liability) — Spiegel zum Asset SUPPLIER_CREDIT. NICHT verwechseln
  // mit CUSTOMER_DEPOSITS (Anzahlung auf eine konkrete Order/Ware).
  | 'CUSTOMER_CREDIT'
  // Customer-Deposits: Anzahlung vom Kunden vor Rechnungserstellung. Verbindlichkeit
  // (CREDIT-natur) — wir schulden Ware. Wird beim Convert-to-Invoice gegen AR verrechnet.
  | 'CUSTOMER_DEPOSITS'
  // Gold-Credit-Clearing: Bruecke Buch B (Gold-Gewicht) → Buch A (BHD). Wird beim
  // Konvertieren eines customer_gold_credit in BHD-Store-Guthaben mit DEBIT bebucht
  // (Gegenseite CR CUSTOMER_CREDIT). Asset/DEBIT-natur, KEIN P&L/INVENTORY. Haelt den
  // BHD-Wert des in Buch B (out→external) ausgebuchten Gold-Obligos auditierbar; spaetere
  // Aufloesung wenn das Gold tatsaechlich monetarisiert wird. „Gold bleibt Gold, Geld bleibt Geld."
  | 'GOLD_CREDIT_CLEARING'
  // CUSTOM-ORDER K1 — Goldschuld beim Lieferanten (wir schulden Gramm), bewertet mit den Goldkosten der
  // Order-Zeile: entsteht Soll INVENTORY / Haben GOLD_LIABILITY, sobald das Gold da ist; jede Begleichung löst
  // ihren Anteil auf. CREDIT-natur, getrennt von ACCOUNTS_PAYABLE (BHD-Schuld) — sonst stünde dasselbe Gold doppelt offen.
  | 'GOLD_LIABILITY'
  // Loans-Receivable: wir haben Geld verliehen (we_lend / MONEY_GIVEN). Asset, DEBIT-natur.
  | 'LOAN_RECEIVABLE'
  // Loans-Payable: wir haben Geld geliehen (we_borrow / MONEY_RECEIVED). Liability, CREDIT-natur.
  | 'LOAN_PAYABLE'
  | 'COMMISSION_PAYABLE_AGENT'
  | 'COMMISSION_PAYABLE_CONSIGNOR'
  | 'PARTNER_EQUITY'
  | 'EXPENSES_OPERATING'
  | 'TAX_PAID'
  | 'INTERNAL_TRANSFER'
  // v0.7.0 — Storno-Gebuehr / verfallene Anzahlung beim Order-Cancel. Income,
  // separat von REVENUE damit Business-Reports Sale vs. Storno trennen koennen.
  | 'CANCELLATION_FEE_INCOME'
  // M-12 Phase 1 — Eigenkapital-Gegenkonto fuer Opening-Balances (Geschaeftsstart-
  // Bestand auf CASH/BANK/BENEFIT). CREDIT-natur (Equity); wird NIE als Cash-Konto
  // gelesen, dient nur als Gegenbuchung damit balanceOf('CASH'/...) das Opening enthaelt.
  | 'OPENING_BALANCE_EQUITY'
  // PARTNER-ITEMS — Artikelbeteiligung eines Partners (gemeinsamer Einkauf). CREDIT-natur: positiv =
  // die Firma schuldet dem Partner (Beitrag + Gewinnanteil − Auszahlung). Getrennt vom
  // Gesellschafterkapital (PARTNER_EQUITY), das unberuehrt bleibt.
  | 'PARTNER_ITEM_BALANCE'
  // PARTNER-ITEMS — der Gewinnanteil des Partners an einem abgerechneten Verkauf (Aufwand, DEBIT-natur;
  // ein Verlustanteil steht im Haben). Der Artikelgewinn selbst bleibt nach den Regeln des ERP gebucht.
  | 'PARTNER_ITEM_PROFIT_SHARE'
  // AGENT SALE „I collected from customer" (Owner 03.12.2026, v0.8.121) — der Anteil des Agenten an einem Verkauf, den
  // WIR beim Endkunden kassieren (Aufwand, DEBIT-natur). Gegenkonto: COMMISSION_PAYABLE_AGENT (Gegenpartei AGENT).
  | 'AGENT_COMMISSION';

export type LedgerDirection = 'DEBIT' | 'CREDIT';

export type SourceModule =
  | 'INVOICE'
  | 'PAYMENT'
  | 'CREDIT_NOTE'
  | 'REFUND'
  | 'PURCHASE'
  | 'PURCHASE_PAYMENT'
  | 'PURCHASE_RETURN'
  // v0.8.124 — Rückzahlung an den Lieferanten beim Storno einer echten Einkaufsrückgabe: eigene Kennung
  // (`purchase_returns.refund_repaid_id`), eigener Weg; Soll A/P, Haben Kasse/Bank/Benefit. Per „Change method" korrigierbar.
  | 'PURCHASE_RETURN_REPAYMENT'
  | 'EXPENSE'
  | 'EXPENSE_PAYMENT'
  | 'ORDER_PAYMENT'
  | 'LOAN'
  | 'LOAN_PAYMENT'
  | 'REPAIR_PAYMENT'
  | 'AGENT_SETTLEMENT'
  | 'AGENT_TRANSFER_SOLD'
  | 'CONSIGNMENT_PAYOUT'
  | 'METAL_PAYMENT'
  | 'BANK_TRANSFER'
  | 'PARTNER_TX'
  // PARTNER-ITEMS — Beitrag, Auszahlung, Gewinnanteil einer Artikelbeteiligung (item_partner_movements.id).
  | 'PARTNER_ITEM'
  | 'TAX_PAYMENT'
  | 'STOCK_ADJUST'
  | 'SCRAP_TRADE'
  // Waren-Seite einer Sales-Return: dreht den Wareneinsatz (COGS) der Original-
  // Invoice-Line zurueck, wenn die Ware real wieder Bestand wird (Disposition
  // IN_STOCK). Eigener sourceModule, gekeyt auf returnId — bewusst NICHT unter
  // CREDIT_NOTE, weil repostCreditNoteFromCnId CN-Eintraege reverst+neu-postet.
  | 'SALES_RETURN_COGS'
  // POST-PARITY PP-13/PP-14 — eigene Arbeit / eigener Bestand einer Reparatur (aktivierte Eigenleistung),
  // gekeyt auf die Kostenzeile „In-house" bzw. auf die Reparatur (eigene Kosten ohne Zahlweg).
  | 'REPAIR_OWN_WORK'
  // v0.7.0 — Order-Cancel Geld-Handling (Refund / Forfeit / Credit). 'credit'
  // reklassifiziert die Anzahlung DR CUSTOMER_DEPOSITS / CR CUSTOMER_CREDIT
  // (Credit-Modell) → einloesbar ueber denselben CUSTOMER_CREDIT-Pfad wie Return-Guthaben.
  | 'ORDER_CANCEL'
  // Slice 4a — Order-Ueberzahlung: zahlt der Kunde mehr als agreedPrice, wird der
  // Ueberschuss DR CUSTOMER_DEPOSITS / CR CUSTOMER_CREDIT reklassiert (gekeyt auf orderId,
  // reverse-and-repost-faehig via reconcileOrderOverpayCredit). Einloesbar ueber denselben
  // CUSTOMER_CREDIT-Pfad wie ORDER_CANCEL/Return-Guthaben.
  | 'ORDER_OVERPAY'
  // Slice 4b — Purchase-Ueberzahlung: zahlt man dem Lieferanten mehr als total_amount, wird
  // der Ueberschuss DR SUPPLIER_CREDIT / CR ACCOUNTS_PAYABLE reklassiert (Asset/DEBIT-natur,
  // NICHT spiegelbildlich zur Customer-Seite). Gekeyt auf purchaseId, reverse-and-repost via
  // reconcilePurchaseOverpayCredit. Einloesbar ueber den 'credit'-Payment-Pfad (DR AP / CR SUPPLIER_CREDIT).
  | 'PURCHASE_OVERPAY'
  // Standalone Supplier-Prepayment/-Credit: Geld an einen Lieferanten ueber dessen offene Posten
  // hinaus (z.B. PaySupplierModal-Ueberschuss bei nur offenen Expenses). DR SUPPLIER_CREDIT / CR cash.
  // NICHT dokument-gebunden (supplier_credits source_purchase_id IS NULL AND source_return_id IS NULL).
  // Gekeyt auf die supplier_credits-Row-id; Reverse via deleteStandaloneSupplierCredit (Refund).
  | 'SUPPLIER_PREPAYMENT'
  // CUSTOM-ORDER Kostenkorrektur — sinkt eine Order-Kostenzeile unter das schon an den Lieferanten Bezahlte, wird die
  // Überzahlung DR SUPPLIER_CREDIT / CR ACCOUNTS_PAYABLE reklassiert (dieselbe Paarung wie PURCHASE_OVERPAY). Gekeyt auf
  // supplier_credits.id (Zeile ohne source_purchase_id/source_return_id): Guthaben (status OPEN, verrechenbar) oder
  // Rückforderung (status REFUND_DUE, „Record Repayment"). Die Originalzahlungen bleiben unverändert.
  | 'ORDER_COST_OVERPAY'
  // CONSIGNMENT D3 — ein tatsächlicher Geldeingang auf ein Lieferanten-Guthaben aus einer Retoure (die offene
  // Rückforderung an den Einlieferer): DR CASH|BANK|BENEFIT / CR SUPPLIER_CREDIT — dieselbe Kontenpaarung wie der
  // „Refund Credit" (reverseSource SUPPLIER_PREPAYMENT), nur als eigener, teilbarer Beleg mit Tag und Weg.
  // Gekeyt auf supplier_credit_refunds.id.
  | 'SUPPLIER_CREDIT_REFUND'
  // MIXED-INVOICE P1c — die tatsächliche Auszahlung auf einen offenen Rückzahlungsanspruch eines Kunden (Überzahlung
  // nach einer Rechnungskorrektur, Wahl „Refund"): DR CUSTOMER_CREDIT / CR CASH|BANK|BENEFIT am Tag der Auszahlung.
  // Spiegel von SUPPLIER_CREDIT_REFUND. Gekeyt auf customer_credit_refunds.id.
  | 'CUSTOMER_CREDIT_REFUND'
  // M-12 Phase 1 — Opening-Balance-Seed aus settings.finance.opening_*. Idempotent
  // gekeyt auf `opening:<branchId>`.
  | 'OPENING_BALANCE'
  // Credit-Modell — Konvertierung eines customer_gold_credit (Buch B, Gewicht) in
  // BHD-Store-Guthaben: DR GOLD_CREDIT_CLEARING / CR CUSTOMER_CREDIT. Gekeyt auf die
  // customer_credits-Row-id. Kein Reverse-Pfad (Gold-Conversion ist FULFILLED-terminal).
  | 'GOLD_CONVERSION'
  // PURCHASE-EDIT D1 — die Einstandskorrektur eines schon verkauften Stücks: der Wareneinsatz der
  // Rechnungszeile wird um die Differenz berichtigt (INVENTORY ↔ COGS), die Rechnung selbst bleibt.
  // Gekeyt auf die cost_corrections-Zeile, source_line_id = die Rechnungszeile. Kein VAT-Konto.
  | 'COST_CORRECTION'
  // CUSTOM-ORDER K1 — der Wert einer Goldschuld aus einer Order (Soll INVENTORY / Haben GOLD_LIABILITY),
  // gekeyt auf gold_payables.id. Zurückgedreht über reverseSource, solange nichts davon beglichen ist.
  | 'GOLD_PAYABLE'
  // AGENT SALE „I collected" — eine Bewegung des Agentenanteils (Anteil/Differenz, Auszahlung, Rückzahlung,
  // Verrechnung), gekeyt auf agent_share_movements.id.
  | 'AGENT_SHARE';

export type CounterpartyType =
  | 'CUSTOMER'
  | 'SUPPLIER'
  | 'AGENT'
  | 'PARTNER'
  | 'INTERNAL';

// ── Eintrag-Shape ──────────────────────────────────────────────

export interface LedgerEntryInput {
  account: LedgerAccount;
  direction: LedgerDirection;
  amount: number; // immer >= 0
  counterpartyType?: CounterpartyType;
  counterpartyId?: string;
  sourceLineId?: string;
  taxSchemeSnapshot?: string;
  vatRateSnapshot?: number;
  metadata?: Record<string, unknown>;
}

export interface PostContext {
  occurredAt: string;             // Geschäftsdatum (z.B. invoice.issuedAt)
  sourceModule: SourceModule;
  sourceId: string;
  reversesEntryId?: string;       // bei Korrektur-Buchung
  branchId?: string;              // Default: currentBranchId()
  userId?: string;                // Default: currentUserId()
  currency?: string;              // Default: 'BHD'
}

export interface PostingResult {
  transactionId: string;
  entryIds: string[];
}

// ── Rundung BHD: 3 Dezimalstellen (siehe ZIEL.md §5) ──────────

const ROUND = (n: number) => Math.round(n * 1000) / 1000;
const EPSILON = 0.001;

// ── Sequenz-Helper: nächste entry_no pro Branch reservieren ───

function reserveEntryNos(branchId: string, count: number): number[] {
  const db = getDatabase();
  const now = new Date().toISOString();
  db.run(
    `INSERT OR IGNORE INTO ledger_sequence (branch_id, next_no, updated_at) VALUES (?, 1, ?)`,
    [branchId, now]
  );
  db.run(
    `UPDATE ledger_sequence SET next_no = next_no + ?, updated_at = ? WHERE branch_id = ?`,
    [count, now, branchId]
  );
  const r = db.exec(
    `SELECT next_no FROM ledger_sequence WHERE branch_id = ?`,
    [branchId]
  );
  const newNext = (r[0]?.values?.[0]?.[0] as number) ?? (count + 1);
  const firstClaimed = newNext - count;
  return Array.from({ length: count }, (_, i) => firstClaimed + i);
}

// ── Low-Level: atomare Buchung ────────────────────────────────

// v0.4.2 — Ledger-Entries fuer die LAN-Spiegelung trackn. Ohne das wuerde der
// zweite Rechner Domain-Daten bekommen, aber ein leeres/falsches Ledger.
// trackChange snapshottet die volle Zeile; der andere Rechner uebernimmt sie
// via applyUpsert und postet NICHT neu → keine Doppelbuchung. trackChange ist
// ein No-op wenn kein Sync konfiguriert ist.
// F-132-1 — ein Changelog-Fehler wird nicht mehr verschluckt: die Buchung scheitert mit ihm (Rollback der Klammer).
function trackLedgerEntries(entryIds: string[]): void {
  for (const id of entryIds) trackChange('ledger_entries', id, 'insert', {});
}

// ── Ambient-Transaktion (Multi-Step-Atomicity) ────────────────
//
// Normalerweise umschliesst jede Posting-Funktion (postEntries / reverseSource /
// reverseByTransaction) ihre INSERTs mit einem eigenen BEGIN/COMMIT + saveDatabase.
// Fuer einen zusammengesetzten Vorgang, der mehrere Buchungen + Domain-Mutationen
// als EINE Einheit braucht (z.B. editInvoice: reverse + lines + repost + payment),
// oeffnet der Aufrufer hier EINE umschliessende SQLite-Transaktion. Solange sie
// aktiv ist (depth > 0), unterdruecken die Posting-Funktionen ihren eigenen
// BEGIN/COMMIT/saveDatabase — alles laeuft in der aeusseren Transaktion und wird
// bei einem Fehler per ROLLBACK atomar verworfen (kein persistierter Zwischenstand,
// da saveDatabase erst beim aeusseren commit laeuft).
//
// sql.js erlaubt KEINE verschachtelten BEGINs → der depth-Zaehler stellt sicher,
// dass nur die aeusserste Klammer BEGIN/COMMIT/ROLLBACK ausfuehrt.
// Die Ambient-Transaktions-Mechanik (txDepth/pendingSave) liegt jetzt im
// unabhängigen transaction-context — gemeinsamer Zustand mit database.saveDatabase(),
// das den Export während einer offenen Tx zentral aufschiebt. Diese vier Funktionen
// bleiben kompatible Wrapper; bestehende Caller (cancelReturn, editInvoice) bleiben unverändert.

export function inLedgerTransaction(): boolean {
  return isTransactionActive();
}

/**
 * RELEASE B — eine Pflichtbuchung im Hauptbuch. In einer offenen Transaktion wird ein Fehler
 * WEITERGEREICHT: die äußere Klammer rollt den ganzen Vorgang zurück, die Maske sieht das Nein.
 * Außerhalb einer Transaktion (alte, noch ungeklammerte Wege) bleibt es beim Protokollieren.
 */
export function ledgerPostOrLog(label: string, fn: () => void): void {
  if (inLedgerTransaction()) {
    // Dieselbe Meldung wie der Wächter (watchLedgerPosts): die Maske sieht ein klares Nein, die Ursache steht dabei.
    try { fn(); } catch (err) {
      throw new Error(`${label}: a ledger posting failed inside this action — the whole action is undone (${err instanceof Error ? err.message : String(err)})`, { cause: err });
    }
    return;
  }
  try { fn(); } catch (err) {
    console.error(`[ledger] ${label} failed:`, err);
  }
}

/** RELEASE B — in einem `catch` um eine Pflichtbuchung: in einer Transaktion nicht verschlucken. */
export function rethrowInLedgerTx(err: unknown): void {
  if (inLedgerTransaction()) throw err;
}

export function beginLedgerTransaction(): void {
  // P1a — in einer gescheiterten Transaktion beginnt keine neue Ebene (enterTransaction wirft).
  const outermost = enterTransaction();
  pushLedgerLevel(outermost);
  if (outermost) {
    try {
      getDatabase().run('BEGIN');
    } catch (err) {
      // BEGIN fehlgeschlagen → Kontext sofort freigeben, sonst bliebe txDepth hängen.
      resetTransactionContext();
      throw err;
    }
    // Jede Ledger-Transaktion mutiert Daten → nach dem COMMIT ist genau EIN Save fällig.
    // Wichtig bei deaktiviertem Sync: dort löst kein trackChange→saveDatabase aus, ein
    // committeter Vorgang bliebe sonst unpersistiert → Datenverlust beim Neustart.
    markSavePending();
  }
}

/**
 * Nimmt die EIGENE SQL-Transaktion zurück (nur ihre Besitzerin ruft das auf) und wirft nie: der ursprüngliche Fehler bleibt der
 * gemeldete. „no transaction is active" heißt, SQLite hat schon selbst zurückgenommen. Jeder andere Fehlschlag lässt offen, ob noch
 * eine Transaktion läuft — dann sperrt transaction-health Schreiben, Speichern, Sync und PC2-Aufträge bis zum Neustart.
 * Ebenso, wenn schon das COMMIT keine Transaktion mehr fand: sie endete mittendrin, Späteres steht ohne Klammer im Speicher.
 */
function rollbackOwnSql(cause?: unknown): void {
  if (/cannot commit - no transaction is active/i.test(String(cause))) {
    markTransactionUnhealthy(String(cause), new Date().toISOString());
    return;
  }
  try { getDatabase().run('ROLLBACK'); }
  catch (rbErr) {
    if (/no transaction is active/i.test(String(rbErr))) return;
    console.error('[ledger] rollback failed, database locked until restart:', rbErr);
    markTransactionUnhealthy(String(rbErr), new Date().toISOString());
  }
}

/** P1a — eine gescheiterte Transaktion: die Ebene, der die SQL-Transaktion gehört, rollt selbst zurück. */
function failClosed(): never {
  const err = new TransactionRollbackOnly('an inner step failed');
  if (topLedgerLevelOwnsSql()) {
    resetTransactionContext();
    rollbackOwnSql();
  }
  throw err;
}

export function commitLedgerTransaction(): void {
  // P1a — eine gescheiterte Transaktion committet nie. Die Ebene, der die SQL-Transaktion gehört,
  // rollt hier selbst zurück (sonst bliebe sie offen, falls ihr Aufrufer keinen catch hat); eine
  // innere Ebene wirft nur — ihr catch (`rollbackLedgerTransaction`) gibt die Ebene ab.
  if (isRollbackOnly()) failClosed();

  // P1a — die äußerste Ebene: erst laufen die vorgemerkten Folgen (z. B. `invoice.paid`), IN der
  // Transaktion, nachdem alle Schritte gelungen sind. Ihre Schreibwirkungen (Artikel „sold", letzter Kauf,
  // Erinnerungen, Auftrag/Reparatur bezahlt) gehen mit DIESEM Commit und DIESEM Speichern — nie ohne die
  // Rechnung, nie verloren, nie bei einem Rollback. Macht eine Folge die Transaktion rollback-only, wird
  // nichts committet.
  if (transactionDepth() === 1 && topLedgerLevelOwnsSql()) {
    for (let fx = takeOuterCommitEffects(); fx.length > 0; fx = takeOuterCommitEffects()) runEffects(fx);
    if (isRollbackOnly()) failClosed();
  }

  // Senkt die Tiefe; nur die äußerste Ebene committet wirklich. Wirft bei depth 0.
  const outermost = leaveNestedTransaction();
  popLedgerLevel();
  if (!outermost) {
    // Die SQL-Transaktion gehört einem Koordinator ohne Ledger-Ebene (Medien, Sync-Anwendung): der
    // committet selbst und kennt die Folgen nicht — sie laufen dann wie bisher sofort, in seiner Transaktion.
    if (!ledgerLevelOpen()) runEffects(takeOuterCommitEffects());
    return;
  }

  // Äußerstes COMMIT. Schlägt es fehl, lässt SQLite die Transaktion offen — und der Zähler steht schon auf 0, das
  // rollbackLedgerTransaction des Aufrufers nähme also nichts mehr zurück. Der nächste einfache Schreibvorgang hinge sich
  // an, meldete Erfolg und verschwände beim Export. Deshalb hier selbst zurücknehmen; der COMMIT-Fehler geht unverändert weiter.
  try { getDatabase().run('COMMIT'); }
  catch (err) {
    resetTransactionContext();
    rollbackOwnSql(err);
    throw err;
  }

  // Ab hier ist der COMMIT ENDGÜLTIG. Ein anschließender Save-Fehler ist NICHT mehr
  // rückrollbar — daher hier bewusst NICHT mehr werfen (sonst falscher "Rollback"-Status).
  if (consumePendingSave()) {
    // txDepth ist jetzt 0 → saveDatabase() exportiert echt (genau einmal, außerhalb der Tx).
    // Bei Persist-Fehler bleibt die DB via drainSaves dirty und wird beim nächsten Save/Flush
    // erneut versucht; der Promise-Reject wird hier geschluckt (Daten sind bereits committed).
    saveDatabase().catch(err =>
      console.error('[ledger] post-commit save failed; committed data stays dirty for retry:', err)
    );
  }
}

export function rollbackLedgerTransaction(): void {
  // Kein aktiver Zustand (z.B. COMMIT war bereits durch) → Kontext dennoch sicher leeren.
  if (!isTransactionActive()) {
    resetTransactionContext();
    return;
  }
  // P1a — eine INNERE Ledger-Ebene (die SQL-Transaktion gehört einem Äußeren) rollt nicht selbst
  // zurück und setzt nichts zurück: sie macht die Transaktion rollback-only und gibt nur ihre Ebene ab.
  // Fängt der Äußere den Fehler, kann er weder weiterschreiben (Schreibwächter) noch committen.
  if (popLedgerLevel() === false) {
    markRollbackOnly('an inner step failed');
    leaveFailedNestedLevel();
    return;
  }
  // txDepth → 0 und pendingSave verwerfen (kein Phantom-Save/-Sync für zurückgerollte Daten).
  resetTransactionContext();
  rollbackOwnSql();
}

// CENTRAL-UI-PARITY R5F — gezählte Fehlschläge. Viele Wege fangen einen gescheiterten Post ab und
// protokollieren ihn nur (Drift statt Abbruch). Eine Hausfolge, die EINE Handlung ganz oder gar
// nicht ausführen muss, fragt diesen Zähler über `watchLedgerPosts` — und bricht dann ab.
let postFailures = 0;

/**
 * POST-PARITY R7B PP-6 — die gemeinsame Grenze aller Hauptbuch-Schreiber (`postEntries`,
 * `reverseSource`, `reverseTransaction`; jede `post*`-Funktion, jede Nachbuchung, jeder
 * Prüfstand und der Orphan-Storno laufen hier durch). Das Hauptbuch steht dort, wo die Datenbank
 * steht: auf einem Rechner ohne eigene Bücher schreibt keine Buchung — auch keine, die ein
 * Handler unerwartet erreicht. Der Riegel zählt als gescheiterte Buchung (`watchLedgerPosts`).
 */
function assertLedgerHere(): void {
  if (isClientMode()) {
    throw new Error('CLIENT_HAS_NO_BOOKS: this computer keeps no ledger — the action belongs to the main computer');
  }
}

/**
 * AGENT SALE „I collected" (v0.8.121) — wer wissen muss, dass eine Quelle gebucht oder zurückgedreht wurde (der
 * Agentenanteil hängt an Rechnung, Zahlung, Kartengebühr und Gutschrift). Der Hörer merkt sich nur etwas vor (am
 * Ende der äußersten Transaktion, `runAtOuterCommit`) — er bucht nicht selbst mitten in einer fremden Buchung.
 * Ein Fehler des Hörers bricht die Buchung NICHT ab (sie ist schon geschrieben); er wird gemeldet.
 */
export type LedgerSourceListener = (sourceModule: SourceModule, sourceId: string, metadata: ReadonlyArray<Record<string, unknown>>) => void;
const sourceListeners: LedgerSourceListener[] = [];
export function onLedgerSourceTouched(listener: LedgerSourceListener): void {
  if (!sourceListeners.includes(listener)) sourceListeners.push(listener);
}
function notifySourceTouched(sourceModule: SourceModule, sourceId: string, metadata: ReadonlyArray<Record<string, unknown>> = []): void {
  for (const l of sourceListeners) {
    try { l(sourceModule, sourceId, metadata); }
    catch (err) { console.error(`[ledger] source listener failed for ${sourceModule}/${sourceId}:`, err); }
  }
}

export function postEntries(entries: LedgerEntryInput[], ctx: PostContext): PostingResult {
  let out: PostingResult;
  try {
    assertLedgerHere();
    out = postEntriesOnce(entries, ctx);
  } catch (err) {
    postFailures++;
    throw err;
  }
  notifySourceTouched(ctx.sourceModule, ctx.sourceId, entries.map((e) => e.metadata ?? {}));
  return out;
}

/** Ein Wächter über eine Handlung: der Rückruf wirft, wenn darin eine Buchung scheiterte — auch eine abgefangene. */
export function watchLedgerPosts(what: string): () => void {
  const vorher = postFailures;
  return () => {
    if (postFailures !== vorher) {
      throw new Error(`${what}: a ledger posting failed inside this action — the whole action is undone`);
    }
  };
}

function postEntriesOnce(
  entries: LedgerEntryInput[],
  ctx: PostContext
): PostingResult {
  if (entries.length === 0) {
    throw new Error('postEntries: empty entries array');
  }

  // Bilanz-Check: SUM(DEBIT) === SUM(CREDIT)
  const debits = entries
    .filter(e => e.direction === 'DEBIT')
    .reduce((s, e) => s + ROUND(e.amount), 0);
  const credits = entries
    .filter(e => e.direction === 'CREDIT')
    .reduce((s, e) => s + ROUND(e.amount), 0);
  if (Math.abs(debits - credits) > EPSILON) {
    throw new Error(
      `postEntries: imbalance — debits=${debits} credits=${credits} (transaction must net to zero)`
    );
  }
  for (const e of entries) {
    if (!(e.amount >= 0)) {
      throw new Error(`postEntries: amount must be >= 0 (got ${e.amount} for ${e.account})`);
    }
  }

  const branchId = ctx.branchId ?? currentBranchId();
  const userId = ctx.userId ?? currentUserId();
  const currency = ctx.currency ?? 'BHD';
  const recordedAt = new Date().toISOString();
  const transactionId = uuid();
  const nos = reserveEntryNos(branchId, entries.length);

  const db = getDatabase();
  // Eigener BEGIN/COMMIT/saveDatabase nur ausserhalb einer Ambient-Transaktion.
  const ambient = inLedgerTransaction();
  if (!ambient) db.run('BEGIN');
  try {
    const entryIds: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const id = uuid();
      entryIds.push(id);
      db.run(
        `INSERT INTO ledger_entries (
          id, branch_id, tenant_id, entry_no, transaction_id,
          occurred_at, recorded_at,
          account, direction, amount, currency,
          counterparty_type, counterparty_id,
          source_module, source_id, source_line_id,
          reverses_entry_id, tax_scheme_snapshot, vat_rate_snapshot,
          metadata_json, created_by, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          branchId,
          nos[i],
          transactionId,
          ctx.occurredAt,
          recordedAt,
          e.account,
          e.direction,
          ROUND(e.amount),
          currency,
          e.counterpartyType ?? null,
          e.counterpartyId ?? null,
          ctx.sourceModule,
          ctx.sourceId,
          e.sourceLineId ?? null,
          ctx.reversesEntryId ?? null,
          e.taxSchemeSnapshot ?? null,
          e.vatRateSnapshot ?? null,
          e.metadata ? JSON.stringify(e.metadata) : null,
          userId,
          recordedAt,
        ]
      );
    }
    // F-132-1 — der Changelog gehört in DIESELBE Transaktion wie die Buchung (vor dem COMMIT): scheitert er, rollt alles zurück.
    trackLedgerEntries(entryIds);
    if (!ambient) {
      db.run('COMMIT');
      // Persist nach jeder erfolgreichen Buchung — sonst gehen Posts beim Browser-Reload verloren,
      // weil sql.js in-memory ist und localStorage nur via saveDatabase() aktualisiert wird.
      // In einer Ambient-Transaktion uebernimmt commitLedgerTransaction() das Persistieren.
      saveDatabase();
    }
    return { transactionId, entryIds };
  } catch (err) {
    // In einer Ambient-Transaktion macht der aeussere rollbackLedgerTransaction() den ROLLBACK.
    if (!ambient) rollbackOwnSql(err);
    throw err;
  }
}

// ── Idempotency-Helpers ───────────────────────────────────────

/**
 * Liefert true, wenn für (source_module, source_id) bereits Original-Buchungen
 * existieren (also nicht selbst eine Reversal-Buchung). Wire-Up ruft das auf,
 * um Doppel-Postings beim Replay/Re-Save zu vermeiden.
 */
export function hasLedgerEntries(sourceModule: SourceModule, sourceId: string): boolean {
  // Multi-Cycle-Pattern (Plan repair-multi-supplier): True genau dann, wenn
  // es ein ORIGINAL-Entry (reverses_entry_id IS NULL) gibt, das NOCH NICHT
  // reversed wurde. Stale Originale aus alten Zyklen werden ignoriert.
  const rows = query(
    `SELECT 1 FROM ledger_entries e1
     WHERE e1.source_module = ? AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM ledger_entries e2
         WHERE e2.reverses_entry_id = e1.id
       )
     LIMIT 1`,
    [sourceModule, sourceId]
  );
  return rows.length > 0;
}

/**
 * Liefert true, wenn der LETZTE Zyklus von (source_module, source_id) bereits
 * reversed wurde — also keine offenen Original-Entries mehr existieren. Wenn
 * es ueberhaupt keine Eintraege gibt, false (es gibt nichts zu reversen).
 *
 * Multi-Cycle-Pattern (Plan repair-multi-supplier): erlaubt mehrfache
 * sequenzielle Reverse-and-Repost-Zyklen, indem die Pruefung sich nur auf
 * den aktuellsten Zyklus bezieht. Frueher: blockierte jede zweite Reversal.
 */
export function hasReversalFor(sourceModule: SourceModule, sourceId: string): boolean {
  const anyOriginal = query(
    `SELECT 1 FROM ledger_entries
     WHERE source_module = ? AND source_id = ? AND reverses_entry_id IS NULL LIMIT 1`,
    [sourceModule, sourceId]
  );
  if (anyOriginal.length === 0) return false;
  // True = alle Originale reversed = "letzter Zyklus geschlossen"
  return !hasLedgerEntries(sourceModule, sourceId);
}

/**
 * Backfill-Skip-Check: hat (source_module, source_id) JEMALS einen Ledger-Eintrag erzeugt —
 * egal ob lebendes Original, reversiertes Original oder eine Reversal-Zeile? Im Gegensatz zu
 * hasLedgerEntries (nur lebendes, unreversiertes Original) heisst TRUE hier "wurde bereits
 * ledgerisiert" → der Backfill darf NICHT erneut posten. hasLedgerEntries ist fuer den Skip-Check
 * falsch: bei stornierten/reversierten Records (z.B. cancelPurchase reverst Purchase + Payment)
 * liefert es false → Backfill dupliziert die reversierten Buchungen (Reconciliation-Drift).
 * Legacy-Records aus der Zeit VOR der Ledgerisierung haben 0 Eintraege → false → werden gebucht.
 */
export function hasAnyLedgerEntries(sourceModule: SourceModule, sourceId: string): boolean {
  const rows = query(
    `SELECT 1 FROM ledger_entries WHERE source_module = ? AND source_id = ? LIMIT 1`,
    [sourceModule, sourceId]
  );
  return rows.length > 0;
}

// ── Domain-Mappings ───────────────────────────────────────────

function vatAccountFor(scheme: string | undefined): LedgerAccount {
  if (scheme === 'MARGIN') return 'MARGIN_VAT';
  return 'VAT_OUTPUT';
}

/**
 * Lädt das Tax-Scheme der Original-Invoice eines CN.
 * Gibt 'mixed' zurück, wenn die Invoice gemischt ist — Caller muss dann fallen
 * auf VAT_OUTPUT zurück (da CN keine Line-Granularität hat).
 */
function lookupInvoiceTaxScheme(invoiceId: string): string | undefined {
  const rows = query(
    `SELECT tax_scheme_snapshot FROM invoices WHERE id = ?`,
    [invoiceId]
  );
  return rows[0]?.tax_scheme_snapshot as string | undefined;
}

// method-Typ lokal um 'credit' geweitet (NICHT der geteilte PaymentMethod-Typ —
// das wuerde in ~12 Dateien rippeln). 'credit' = Einloesung von Store-Guthaben:
// das spaetere applyCreditToInvoice bucht damit DR CUSTOMER_CREDIT / CR AR.
// CUSTOM-ORDER K2 — 'order_deposit' = die Anrechnung einer Order-Anzahlung: Soll CUSTOMER_DEPOSITS (die Verbindlichkeit
// gegenüber dem Kunden erlischt), kein Geldkonto. Ohne diesen Fall fiele sie still auf BANK (default).
// CUSTOMER ACCOUNT B1 — 'debt_offset' = die Verrechnung mit einem Darlehen „We Borrowed" desselben Kunden: Soll LOAN_PAYABLE
// (LATAIFs Schuld gegenüber dem Kunden sinkt), kein Geldkonto. Die Rückzahlungszeile am Darlehen bucht nicht selbst.
// B2/B3 — 'purchase_offset' = die Verrechnung mit einem offenen Einkauf derselben Person: Soll ACCOUNTS_PAYABLE mit
// Gegenpartei LIEFERANT (postInvoicePayment setzt sie), kein Geldkonto. Die Zeile am Einkauf ('offset') bucht nicht selbst.
// v0.8.101 S4 (Owner 11.11.2026) — 'partner_offset' = die Verrechnung mit einem AUSZAHLBAREN Partnerguthaben derselben Person:
// Soll PARTNER_ITEM_BALANCE mit Gegenpartei PARTNER (postInvoicePayment setzt sie), Haben ACCOUNTS_RECEIVABLE (Kunde), kein
// Geldkonto. Die Auszahlungszeile am Partnerartikel (PAYOUT, Methode 'offset') bucht nicht selbst.
//
// B2/B3 SICHERHEITSABSCHLUSS (10.11.2026) — die bekannten Wege einer Rechnungszahlung. Eine NEUE Zahlung (`recordPayment`)
// mit einem anderen Wert wird abgewiesen, statt still auf BANK zu fallen. Bewusst NICHT hier im Buchungsweg: Umbuchungen und
// Nachbuchungen bestehender Zeilen (Altdaten) laufen unverändert weiter. 'other' bleibt wie bisher BANK (Owner-Frage).
export const INVOICE_PAYMENT_METHODS_KNOWN = [
  'cash', 'card', 'bank_transfer', 'benefit', 'other', 'credit', 'order_deposit', 'debt_offset', 'purchase_offset', 'partner_offset',
] as const;
export const INVOICE_PAYMENT_METHOD_UNKNOWN = 'INVOICE_PAYMENT_METHOD_UNKNOWN';
export function assertKnownInvoicePaymentMethod(method: unknown): void {
  if ((INVOICE_PAYMENT_METHODS_KNOWN as readonly unknown[]).includes(method)) return;
  const e = new Error(`unknown payment method "${String(method ?? '')}" — nothing was booked (never silently Bank)`);
  (e as Error & { code?: string }).code = INVOICE_PAYMENT_METHOD_UNKNOWN;
  throw e;
}
function cashAccountFor(method: PaymentMethod | 'credit' | 'order_deposit' | 'debt_offset' | 'purchase_offset' | 'partner_offset'): LedgerAccount {
  switch (method) {
    case 'order_deposit': return 'CUSTOMER_DEPOSITS';
    case 'debt_offset':   return 'LOAN_PAYABLE';
    case 'purchase_offset': return 'ACCOUNTS_PAYABLE';
    case 'partner_offset': return 'PARTNER_ITEM_BALANCE';
    case 'cash':          return 'CASH';
    case 'bank_transfer': return 'BANK';
    case 'card':          return 'CARD_CLEARING';
    // Benefit: BenefitPay App-Transfer, eigenes Konto separat von Bank.
    // Banking-Page zeigt Cash/Bank/Benefit als drei getrennte Balance-Cards.
    case 'benefit':       return 'BENEFIT';
    case 'credit':        return 'CUSTOMER_CREDIT';
    default:              return 'BANK';
  }
}

// ── Invoice (issued) ──────────────────────────────────────────
//
// Pro Line:
//   DEBIT  AR              by lineTotal
//   CREDIT REVENUE         by (lineTotal - vatAmount)
//   CREDIT VAT/MARGIN_VAT  by vatAmount   (übersprungen wenn 0)
//
// M-01 GRUNDSATZENTSCHEID (User, 2026-06-10): Das Ledger realisiert Revenue
// BEI ISSUE (Accrual — Forderung entsteht, Umsatz gebucht). Die Reports und
// alle Kunden-Anzeigen realisieren bewusst ANDERS: erst bei FINAL (voll
// bezahlt), via computeSalesMetrics (core/reports/sales-metrics.ts). Diese
// Differenz ist GEWOLLT und KEIN Bug — ein Umbau des Ledgers auf FINAL waere
// eine eigene Deferred-Revenue-Grundsatzentscheidung. Die Reconciliation
// vergleicht deshalb nur den source_module-INVOICE/CN-Anteil; Steuer-Export
// (nbr-export) nutzt eine dritte Regel: Periode = Tag der Vollzahlung.

// INVOICE-EDIT S3 — `opts.occurredAt`: Buchungsdatum einer KORREKTUR (Kundenwechsel). Standard
// bleibt das Rechnungsdatum; die Rechnung selbst (issued_at) ändert sich dadurch nicht.
export function postInvoiceIssued(invoice: Invoice, opts: { occurredAt?: string } = {}): PostingResult {
  if (!invoice.lines || invoice.lines.length === 0) {
    throw new Error(`postInvoiceIssued: invoice ${invoice.id} has no lines`);
  }
  const occurredAt = opts.occurredAt ?? invoice.issuedAt ?? invoice.createdAt;
  const entries: LedgerEntryInput[] = [];
  for (const line of invoice.lines) {
    const gross = ROUND(line.lineTotal);
    const vat = ROUND(line.vatAmount);
    const net = ROUND(gross - vat);

    entries.push({
      account: 'ACCOUNTS_RECEIVABLE',
      direction: 'DEBIT',
      amount: gross,
      counterpartyType: 'CUSTOMER',
      counterpartyId: invoice.customerId,
      sourceLineId: line.id,
      taxSchemeSnapshot: line.taxScheme,
      vatRateSnapshot: line.vatRate,
      metadata: { invoiceNumber: invoice.invoiceNumber, productId: line.productId },
    });
    if (net > 0) {
      entries.push({
        account: 'REVENUE',
        direction: 'CREDIT',
        amount: net,
        counterpartyType: 'CUSTOMER',
        counterpartyId: invoice.customerId,
        sourceLineId: line.id,
        taxSchemeSnapshot: line.taxScheme,
        vatRateSnapshot: line.vatRate,
        metadata: { invoiceNumber: invoice.invoiceNumber, productId: line.productId },
      });
    }
    if (vat > 0) {
      entries.push({
        account: vatAccountFor(line.taxScheme),
        direction: 'CREDIT',
        amount: vat,
        counterpartyType: 'CUSTOMER',
        counterpartyId: invoice.customerId,
        sourceLineId: line.id,
        taxSchemeSnapshot: line.taxScheme,
        vatRateSnapshot: line.vatRate,
        metadata: { invoiceNumber: invoice.invoiceNumber, productId: line.productId },
      });
    }
    // H-01 — Wareneinsatz (COGS) je Line: DR COGS / CR INVENTORY zum Cost-Snapshot.
    // purchasePriceSnapshot ist Cost PRO STUECK -> mal quantity. Ohne diese Buchung
    // bleibt der Ledger-Profit brutto (Revenue ohne Wareneinsatz) und INVENTORY
    // waechst monoton. Das Paar ist fuer sich balanciert (DR=CR), Reversal laeuft
    // automatisch ueber reverseSource('INVOICE') bei Cancel/Delete.
    const cogsQty = Math.max(1, line.quantity || 1);
    const cogsCost = ROUND((line.purchasePriceSnapshot || 0) * cogsQty);
    if (cogsCost > 0 && !isRepairServiceLine(line.productId)) {
      entries.push({
        account: 'COGS',
        direction: 'DEBIT',
        amount: cogsCost,
        sourceLineId: line.id,
        metadata: { invoiceNumber: invoice.invoiceNumber, productId: line.productId, kind: 'cogs' },
      });
      entries.push({
        account: 'INVENTORY',
        direction: 'CREDIT',
        amount: cogsCost,
        sourceLineId: line.id,
        metadata: { invoiceNumber: invoice.invoiceNumber, productId: line.productId, kind: 'cogs' },
      });
    }
  }
  return postEntries(entries, {
    occurredAt,
    sourceModule: 'INVOICE',
    sourceId: invoice.id,
    currency: invoice.currency,
  });
}

// ── Historischer COGS-Nachtrag (Weg A / #1) ───────────────────
//
// Fuer bereits-gepostete Invoices, die VOR der H-01-Aenderung nur AR/REVENUE/VAT
// hatten. Postet NUR das per-Line COGS/INVENTORY-Paar (gleiche Formel wie
// postInvoiceIssued) unter sourceModule='INVOICE' → wird von
// postInvoiceCancelled=reverseSource automatisch mit-storniert. KEIN Re-Run von
// postInvoiceIssued (das wuerde AR/REVENUE/VAT duplizieren). Gibt null zurueck,
// wenn keine Cost-Zeile existiert (Caller skippt). Idempotenz liegt beim Caller
// (COGS-Existenz-Check), damit re-runs keine doppelten Paare schreiben.
export function postInvoiceCogsBackfill(invoice: Invoice): PostingResult | null {
  if (!invoice.lines || invoice.lines.length === 0) return null;
  const occurredAt = invoice.issuedAt ?? invoice.createdAt;
  const entries: LedgerEntryInput[] = [];
  for (const line of invoice.lines) {
    const qty = Math.max(1, line.quantity || 1);
    const cost = ROUND((line.purchasePriceSnapshot || 0) * qty);
    if (cost > 0 && !isRepairServiceLine(line.productId)) {   // PP-14 — s. postInvoiceIssued
      entries.push({
        account: 'COGS',
        direction: 'DEBIT',
        amount: cost,
        sourceLineId: line.id,
        metadata: { invoiceNumber: invoice.invoiceNumber, productId: line.productId, kind: 'cogs', backfill: true },
      });
      entries.push({
        account: 'INVENTORY',
        direction: 'CREDIT',
        amount: cost,
        sourceLineId: line.id,
        metadata: { invoiceNumber: invoice.invoiceNumber, productId: line.productId, kind: 'cogs', backfill: true },
      });
    }
  }
  if (entries.length === 0) return null;
  return postEntries(entries, {
    occurredAt,
    sourceModule: 'INVOICE',
    sourceId: invoice.id,
    currency: invoice.currency,
  });
}

// ── Sales-Return: Wareneinsatz (COGS) zurueckdrehen ───────────
//
// Spiegel zum Verkaufs-Abgang: kommt die Ware real wieder in den Verkaufs-
// bestand (Disposition IN_STOCK), wird der seinerzeit gebuchte COGS proportional
// zur retournierten Menge zurueckgedreht (DR INVENTORY / CR COGS). Der Original-
// COGS wird aus dem Ledger der Invoice-Line gelesen (source_line_id) — gibt es
// keinen (Legacy / nicht gebackfillt), passiert nichts (Self-Guard, kein
// negatives COGS). Eigener sourceModule SALES_RETURN_COGS/returnId → reject/delete
// spiegelt ueber reverseSource('SALES_RETURN_COGS', returnId).

// Summe der nicht-reversierten Original-COGS einer Invoice-Line.
// INVOICE-EDIT S2 — "nicht reversiert" heißt: weder selbst eine Gegenbuchung NOCH eine schon
// gegengebuchte Originalbuchung. Seit ein Edit die Zeilen-ID behält, stehen unter derselben ID
// die alte (gegengebuchte) und die neue COGS-Buchung; ohne den zweiten Ausschluss zählte eine
// spätere Retoure den Wareneinsatz doppelt.
function getInvoiceLineCogs(invoiceLineId: string): number {
  const row = query(
    `SELECT COALESCE(SUM(e1.amount), 0) AS cogs
       FROM ledger_entries e1
      WHERE e1.source_module = 'INVOICE' AND e1.account = 'COGS'
        AND e1.source_line_id = ? AND e1.reverses_entry_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`,
    [invoiceLineId]
  )[0];
  return Number(row?.cogs || 0);
}

/**
 * PURCHASE-EDIT D1 — die wirksame Einstandsdifferenz JE STÜCK einer Rechnungszeile aus ihren
 * Einstandskorrekturen (Σ unit_delta der wirksamen). Eine Korrektur gilt jedem Stück, dessen
 * Wareneinsatz zu ihrem Zeitpunkt noch gebucht war — also genau jedem, das später noch
 * zurückkommen kann. Darum wird sie bei einer Retoure je Stück mitgedreht, nicht anteilig.
 */
export function costCorrectionUnitDelta(invoiceLineId: string): number {
  if (!hasCostCorrectionTable()) return 0;
  const row = query(
    `SELECT COALESCE(SUM(unit_delta), 0) AS d FROM cost_corrections WHERE invoice_line_id = ? AND status = 'ACTIVE'`,
    [invoiceLineId],
  )[0];
  return Number(row?.d || 0);
}

export function postSalesReturnCogs(
  returnId: string,
  lines: { invoiceLineId: string; productId?: string; quantity: number }[],
  occurredAt: string,
): PostingResult | null {
  const entries: LedgerEntryInput[] = [];
  for (const l of lines) {
    if (!l.invoiceLineId) continue;
    const origCogs = getInvoiceLineCogs(l.invoiceLineId);
    if (origCogs <= 0) continue; // nie gebucht → nichts zu reversieren
    const origQty = Number(
      query(`SELECT quantity FROM invoice_lines WHERE id = ?`, [l.invoiceLineId])[0]?.quantity || 0
    );
    // PURCHASE-EDIT D1 — dazu die Einstandskorrektur je zurückgenommenem Stück (das Stück kommt zum
    // berichtigten Los-Einstand zurück; die Rechnung trägt weiter ihren damaligen).
    const reverseCost = origQty > 0
      ? Math.max(0, ROUND(origCogs * (l.quantity || 0) / origQty + costCorrectionUnitDelta(l.invoiceLineId) * (l.quantity || 0)))
      : 0;
    if (reverseCost <= 0) continue;
    entries.push({
      account: 'INVENTORY',
      direction: 'DEBIT',
      amount: reverseCost,
      sourceLineId: l.invoiceLineId,
      metadata: { returnId, productId: l.productId, kind: 'cogs_reversal' },
    });
    entries.push({
      account: 'COGS',
      direction: 'CREDIT',
      amount: reverseCost,
      sourceLineId: l.invoiceLineId,
      metadata: { returnId, productId: l.productId, kind: 'cogs_reversal' },
    });
  }
  if (entries.length === 0) return null;
  return postEntries(entries, {
    occurredAt,
    sourceModule: 'SALES_RETURN_COGS',
    sourceId: returnId,
  });
}

// ── PURCHASE-EDIT D1 — Einstandskorrektur eines verkauften Stücks ─────────
//
// Der Einkauf wurde berichtigt (gegengebucht und neu gebucht) — für die Stücke, die schon verkauft
// sind, hat INVENTORY beim Verkauf den ALTEN Einstand abgegeben. Die Differenz wird hier ausgeglichen:
//   Einstand gesunken (amount < 0):  DEBIT INVENTORY / CREDIT COGS
//   Einstand gestiegen (amount > 0): DEBIT COGS / CREDIT INVENTORY
// Kein VAT-Konto, kein Kunde, keine Änderung an der Rechnung. Datum = Buchungsdatum der Korrektur.
export function postCostCorrection(input: {
  correctionId: string; correctionNumber: string; invoiceLineId: string; invoiceId: string; invoiceNumber: string;
  purchaseId: string; productId?: string; amount: number; occurredAt: string; economicDate: string;
}): PostingResult | null {
  const amount = ROUND(Math.abs(input.amount));
  if (amount <= 0) return null;
  const down = input.amount < 0;
  const metadata = {
    correctionNumber: input.correctionNumber, invoiceId: input.invoiceId, invoiceNumber: input.invoiceNumber,
    purchaseId: input.purchaseId, productId: input.productId, economicDate: input.economicDate, kind: 'cost_correction',
  };
  return postEntries([
    { account: down ? 'INVENTORY' : 'COGS', direction: 'DEBIT', amount, sourceLineId: input.invoiceLineId, metadata },
    { account: down ? 'COGS' : 'INVENTORY', direction: 'CREDIT', amount, sourceLineId: input.invoiceLineId, metadata },
  ], {
    occurredAt: input.occurredAt,
    sourceModule: 'COST_CORRECTION',
    sourceId: input.correctionId,
  });
}

// ── BULK METAL V1 — Schwund / Close Lot ───────────────────────
//
//   DEBIT  INVENTORY_LOSS  exakt der abgeschriebene Lot-Wert
//   CREDIT INVENTORY       derselbe Betrag
// Quelle STOCK_ADJUST / action_id der manuellen Aktion. Kein COGS, keine MwSt-Korrektur. Storno über
// reverseSource('STOCK_ADJUST', action_id).
export function postBulkWriteOff(input: {
  actionId: string; lotId: string; lotNo: string; weightMg: number; valueFils: number; reason: string;
  kind: 'WRITE_OFF' | 'CLOSE'; occurredAt: string; branchId?: string; userId?: string;
}): PostingResult {
  if (!Number.isSafeInteger(input.valueFils) || input.valueFils <= 0) {
    throw new Error('postBulkWriteOff: value must be a positive whole number of fils');
  }
  const amount = Number((input.valueFils / 1000).toFixed(3));
  const metadata = { lotId: input.lotId, lotNo: input.lotNo, weightMg: input.weightMg, reason: input.reason, kind: input.kind };
  return postEntries([
    { account: 'INVENTORY_LOSS', direction: 'DEBIT', amount, metadata },
    { account: 'INVENTORY', direction: 'CREDIT', amount, metadata },
  ], {
    occurredAt: input.occurredAt,
    sourceModule: 'STOCK_ADJUST',
    sourceId: input.actionId,
    branchId: input.branchId,
    userId: input.userId,
  });
}

// ── STOCK-ADJUSTMENT Phase 1 — Bestandsabgang eigener Stückware mit BELEGTEM Lagerwert ──
//
//   DEBIT  INVENTORY_LOSS  Einstand der entnommenen Lose (deren Einkauf INVENTORY belastet hat)
//   CREDIT INVENTORY       derselbe Betrag
// Quelle STOCK_ADJUST / id des Korrekturbelegs (wie die Edelmetall-Abschreibung). Kein COGS, keine MwSt-Korrektur.
// Storno über reverseSource('STOCK_ADJUST', id).
export function postStockAdjustmentLoss(input: {
  adjustmentId: string; adjustmentNumber: string; productId: string; amount: number; reason: string;
  occurredAt: string; branchId?: string; userId?: string;
}): PostingResult {
  const amount = ROUND(input.amount);
  if (!(amount > 0)) throw new Error('postStockAdjustmentLoss: amount must be > 0');
  const metadata = { adjustmentNumber: input.adjustmentNumber, productId: input.productId, reason: input.reason, kind: 'stock_adjustment_issue' };
  return postEntries([
    { account: 'INVENTORY_LOSS', direction: 'DEBIT', amount, metadata },
    { account: 'INVENTORY', direction: 'CREDIT', amount, metadata },
  ], {
    occurredAt: input.occurredAt,
    sourceModule: 'STOCK_ADJUST',
    sourceId: input.adjustmentId,
    branchId: input.branchId,
    userId: input.userId,
  });
}

// ── Payment (Customer-Zahlung gegen Invoice) ──────────────────
//
//   DEBIT  CASH/BANK/CARD_CLEARING  by amount
//   CREDIT ACCOUNTS_RECEIVABLE      by amount

// Slice 3 — Ueberzahlungs-Split. Die Implementierung liegt in `payment-split.ts`: ein reiner
// Kern ohne DB-/Store-Imports, damit ihn auch der Replay-Pfad (`backfill-payment-plan`) und ein
// Node-Gate benutzen koennen. Hier nur der Re-Export, damit sich fuer bestehende Aufrufer
// (postInvoicePayment, invoiceStore.recordPayment) nichts aendert — EINE Quelle bleibt EINE.
export { computePaymentSplit };

// INVOICE-EDIT S3 — `opts.occurredAt`: Buchungsdatum einer KORREKTUR (Kundenwechsel). Standard
// bleibt das Zahlungsdatum; die Zahlung selbst (received_at) ändert sich dadurch nicht.
export function postInvoicePayment(
  payment: Payment,
  customerId: string,
  openRemainder?: number,
  opts: { occurredAt?: string; apSupplierId?: string; partnerId?: string } = {}
): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postInvoicePayment: amount must be > 0 (got ${payment.amount})`);
  }
  const cashAcc = cashAccountFor(payment.method);
  const { arCredit, creditCredit } = computePaymentSplit(amount, openRemainder, payment.method);
  const meta = { invoiceId: payment.invoiceId, method: payment.method };
  // B2/B3 — die Verrechnung mit einem Einkauf mindert die Verbindlichkeit beim LIEFERANTEN des Einkaufs (sonst liefe
  // „AP je Lieferant" auseinander). Ohne Lieferant bucht sie nichts — nie still mit dem Kunden als Gegenpartei.
  const purchaseOffset = (payment.method as string) === 'purchase_offset';
  if (purchaseOffset && !opts.apSupplierId) {
    throw new Error('postInvoicePayment: a purchase offset needs the supplier of the purchase (apSupplierId) — nothing was booked');
  }
  // v0.8.101 S4 — ebenso die Verrechnung mit einem Partnerguthaben: Gegenpartei der Soll-Zeile ist der PARTNER.
  const partnerOffset = (payment.method as string) === 'partner_offset';
  if (partnerOffset && !opts.partnerId) {
    throw new Error('postInvoicePayment: a partner offset needs the partner (partnerId) — nothing was booked');
  }
  const entries: LedgerEntryInput[] = [
    {
      account: cashAcc,
      direction: 'DEBIT',
      amount,
      counterpartyType: purchaseOffset ? 'SUPPLIER' : partnerOffset ? 'PARTNER' : 'CUSTOMER',
      counterpartyId: purchaseOffset ? String(opts.apSupplierId) : partnerOffset ? String(opts.partnerId) : customerId,
      metadata: purchaseOffset || partnerOffset ? { ...meta, offset: true, noCash: true } : meta,
    },
  ];
  if (arCredit > 0) {
    entries.push({
      account: 'ACCOUNTS_RECEIVABLE',
      direction: 'CREDIT',
      amount: arCredit,
      counterpartyType: 'CUSTOMER',
      counterpartyId: customerId,
      metadata: meta,
    });
  }
  if (creditCredit > 0) {
    entries.push({
      account: 'CUSTOMER_CREDIT',
      direction: 'CREDIT',
      amount: creditCredit,
      counterpartyType: 'CUSTOMER',
      counterpartyId: customerId,
      metadata: { ...meta, overpayment: true },
    });
  }
  return postEntries(entries, {
    occurredAt: opts.occurredAt ?? payment.receivedAt,
    sourceModule: 'PAYMENT',
    sourceId: payment.id,
  });
}

// Slice 3b — Ueberzahlungs-Reklassifikation bei editInvoice. Wird eine gebuchte Rechnung
// unter den bereits gezahlten Betrag reduziert (oder per Delta ueberzahlt), liegt nach
// reverse+repost ein Ueberschuss auf ACCOUNTS_RECEIVABLE (negativ = Phantom-Forderung).
// Dieser Helfer bucht ihn um auf CUSTOMER_CREDIT (redeembare Verbindlichkeit) — reine
// Reklassifikation, KEIN Geldfluss (anders als postInvoicePayment, das ein Cash-Konto
// belastet). sourceModule='INVOICE' (gleiche Quelle wie postInvoiceIssued) → das naechste
// reverseSource('INVOICE', id) am Edit-/Cancel-/Delete-Start dreht dieses Bein automatisch
// mit zurueck (kein eigener Reverse-Pfad noetig).
export function postInvoiceOverpaymentCredit(
  invoiceId: string,
  customerId: string,
  amount: number,
  occurredAt: string
): PostingResult {
  const amt = ROUND(amount);
  if (amt <= 0) {
    throw new Error(`postInvoiceOverpaymentCredit: amount must be > 0 (got ${amount})`);
  }
  const meta = { invoiceId, overpayment: true };
  return postEntries(
    [
      {
        account: 'ACCOUNTS_RECEIVABLE',
        direction: 'DEBIT',
        amount: amt,
        counterpartyType: 'CUSTOMER',
        counterpartyId: customerId,
        metadata: meta,
      },
      {
        account: 'CUSTOMER_CREDIT',
        direction: 'CREDIT',
        amount: amt,
        counterpartyType: 'CUSTOMER',
        counterpartyId: customerId,
        metadata: meta,
      },
    ],
    { occurredAt, sourceModule: 'INVOICE', sourceId: invoiceId }
  );
}

// Reverse einer Invoice-Customer-Zahlung — bei deletePayment oder deleteInvoice.
// Spiegelt das etablierte postXReversed-Muster (Order/Loan/Repair/Metal/Agent/Partner).
// Ohne das blieb die PAYMENT-Bewegung (DR CASH/BANK/BENEFIT / CR AR) im Ledger stehen,
// waehrend bankingStore die geloeschte payment-Row fallen liess → Geldkonto-Drift (M-12).
export function postInvoicePaymentReversed(paymentId: string, occurredAt?: string): PostingResult {
  return reverseSource('PAYMENT', paymentId, occurredAt || new Date().toISOString());
}

// ── Credit Note (Storno-Rechnung / Sales Return) ──────────────
//
// Logik: Der CN-Total wird in zwei Teile gespalten:
//   - cashRefundAmount  → echtes Geld zurück an Kunden
//   - receivableCancelAmount → nur Forderungs-Abbau (kein Cash)
//
// Buchung:
//   DEBIT  REVENUE      by (totalAmount - vatAmount)
//   DEBIT  VAT_OUTPUT   by vatAmount
//   CREDIT ACCOUNTS_RECEIVABLE  by receivableCancelAmount
//   CREDIT CASH/BANK    by cashRefundAmount

// INVOICE-EDIT S5 — `opts.occurredAt`: Buchungsdatum einer KORREKTUR (Kundenwechsel). Standard
// bleibt das Gutschriftsdatum; die Gutschrift selbst (issued_at) ändert sich dadurch nicht.
export function postCreditNote(cn: CreditNote, opts: { occurredAt?: string } = {}): PostingResult {
  const total = ROUND(cn.totalAmount);
  const vat = ROUND(cn.vatAmount);
  const net = ROUND(total - vat);
  const cashRefund = ROUND(cn.cashRefundAmount);
  const arCancel = ROUND(cn.receivableCancelAmount);

  if (Math.abs(cashRefund + arCancel - total) > EPSILON) {
    throw new Error(
      `postCreditNote ${cn.id}: cashRefund(${cashRefund}) + arCancel(${arCancel}) !== total(${total})`
    );
  }

  // v0.7.2 — Legacy-Schutz: Pre-v0.7.1 MARGIN-Invoices hatten KEINE MARGIN_VAT-
  // Ledger-Buchung (alter Convert-Pfad postete vatAmount=0). Die Backfill-Migration
  // hat zwar invoice_lines.vat_amount korrigiert, aber Ledger nicht angefasst. Wuerde
  // die CN jetzt MARGIN_VAT DEBIT buchen → Konto wird negativ ohne Gegenstueck.
  // Loesung: bei MARGIN-Original ohne MARGIN_VAT-Ledger-Entry den VAT-Anteil
  // stattdessen vollstaendig in REVENUE buchen — spiegelt den Original-Pfad.
  const origScheme = vat > 0 ? lookupInvoiceTaxScheme(cn.invoiceId) : null;
  const hasMarginVatLedger = origScheme === 'MARGIN'
    ? query(
        `SELECT 1 FROM ledger_entries
          WHERE source_module = 'INVOICE' AND source_id = ?
            AND account = 'MARGIN_VAT' AND reverses_entry_id IS NULL
          LIMIT 1`,
        [cn.invoiceId]
      ).length > 0
    : true;
  const isLegacyMargin = origScheme === 'MARGIN' && !hasMarginVatLedger;
  const revenueDebit = isLegacyMargin ? total : net;
  const vatDebit = isLegacyMargin ? 0 : vat;

  const entries: LedgerEntryInput[] = [];

  if (revenueDebit > 0) {
    entries.push({
      account: 'REVENUE',
      direction: 'DEBIT',
      amount: revenueDebit,
      counterpartyType: 'CUSTOMER',
      counterpartyId: cn.customerId,
      metadata: { creditNoteNumber: cn.creditNoteNumber, invoiceId: cn.invoiceId, legacyMargin: isLegacyMargin || undefined },
    });
  }
  if (vatDebit > 0 && origScheme) {
    // VAT-Konto richtet sich nach dem Tax-Scheme der Original-Invoice.
    // 'mixed' fällt auf VAT_OUTPUT zurück, weil CN keine Line-Granularität hat.
    const vatAcc = origScheme === 'MARGIN' ? 'MARGIN_VAT' : 'VAT_OUTPUT';
    entries.push({
      account: vatAcc,
      direction: 'DEBIT',
      amount: vatDebit,
      counterpartyType: 'CUSTOMER',
      counterpartyId: cn.customerId,
      taxSchemeSnapshot: origScheme,
      metadata: { creditNoteNumber: cn.creditNoteNumber, invoiceId: cn.invoiceId, originalScheme: origScheme },
    });
  }
  if (arCancel > 0) {
    entries.push({
      account: 'ACCOUNTS_RECEIVABLE',
      direction: 'CREDIT',
      amount: arCancel,
      counterpartyType: 'CUSTOMER',
      counterpartyId: cn.customerId,
      metadata: { creditNoteNumber: cn.creditNoteNumber, invoiceId: cn.invoiceId },
    });
  }
  if (cashRefund > 0) {
    // v0.7.2 — benefit explizit auf BENEFIT-Konto, sonst lief jede Benefit-Refund
    // auf BANK und das Banking-Page-Saldo war falsch.
    const refundAcc: LedgerAccount =
      cn.refundMethod === 'cash' ? 'CASH' :
      cn.refundMethod === 'card' ? 'CARD_CLEARING' :
      cn.refundMethod === 'benefit' ? 'BENEFIT' :
      // Store-Guthaben: kein Geldabfluss, sondern Liability die wir dem Kunden schulden.
      // (Aktiviert erst, wenn Slice 2 den createCreditNote-Throw entfernt.)
      cn.refundMethod === 'credit' ? 'CUSTOMER_CREDIT' :
      'BANK';
    entries.push({
      account: refundAcc,
      direction: 'CREDIT',
      amount: cashRefund,
      counterpartyType: 'CUSTOMER',
      counterpartyId: cn.customerId,
      metadata: {
        creditNoteNumber: cn.creditNoteNumber,
        invoiceId: cn.invoiceId,
        refundMethod: cn.refundMethod ?? 'bank',
      },
    });
  }

  return postEntries(entries, {
    occurredAt: opts.occurredAt ?? cn.issuedAt,
    sourceModule: 'CREDIT_NOTE',
    sourceId: cn.id,
  });
}

// ── Storno: Original-Buchung spiegeln ─────────────────────────
//
// Lädt alle bestehenden Einträge zu (sourceModule, sourceId) und
// schreibt eine spiegelverkehrte Buchung (DEBIT↔CREDIT) mit
// reverses_entry_id zum jeweiligen Original.

/**
 * MIXED-INVOICE P1b (E11) — `mirrorOriginalDates`: jede Originalbuchung wird auf IHREM eigenen Datum
 * gespiegelt (eine Gegentransaktion je Originaltransaktion), statt alles auf `occurredAt`. Eine Korrektur
 * wirkt so periodengerecht: an jedem Stichtag zwischen Original und Korrektur stehen weder doppelte noch
 * fehlende Werte. Ohne die Option bleibt alles wie bisher (ein Datum für alles, z. B. Storno heute).
 */
export interface ReverseOptions {
  mirrorOriginalDates?: boolean;
  /**
   * v0.8.101 — zusätzliche Kennzeichnung der Gegenbuchung (z. B. Erfassungsfehler oder echte Rückzahlung beim Storno einer
   * Lieferantenrückgabe). Wird zu `{ reversal: true }` hinzugefügt; die Felder `reversal`/`mirroredAt` bleiben die der Engine.
   */
  metadata?: Record<string, unknown>;
  /**
   * v0.8.124 — Zeilen, die NICHT gegengebucht werden (sie bleiben wirksam), z. B. der echte Geldeingang einer
   * Lieferantenerstattung, wenn die spätere Rückzahlung eine eigene Buchung bekommt. Ohne: alle Zeilen (wie bisher).
   */
  keepLive?: (row: { account: string; direction: string; metadata: Record<string, unknown> }) => boolean;
  /**
   * v0.8.124 — zusätzliche (nicht gespiegelte) Zeilen in DERSELBEN Gegenbuchungs-Transaktion, die die stehen gebliebenen
   * Zeilen ausgleichen. Die Summe muss mit `keepLive` aufgehen (geprüft).
   */
  extraEntries?: LedgerEntryInput[];
}

/** R5F.1 — auch ein gescheiterter Storno zählt (er schreibt ohne `postEntries` direkt). */
export function reverseSource(
  sourceModule: SourceModule,
  sourceId: string,
  occurredAt: string,
  opts: ReverseOptions = {},
): PostingResult {
  let out: PostingResult;
  try {
    assertLedgerHere();
    out = reverseSourceOnce(sourceModule, sourceId, occurredAt, opts);
  } catch (err) {
    postFailures++;
    throw err;
  }
  notifySourceTouched(sourceModule, sourceId);
  return out;
}

/** P1b — die Buchungstage der noch wirksamen Originale einer Quelle (für die Perioden- und Stichtagsprüfung). */
export function activeSourceDates(sourceModule: SourceModule, sourceId: string): string[] {
  return query(
    `SELECT DISTINCT e1.occurred_at AS d FROM ledger_entries e1
      WHERE e1.source_module = ? AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`,
    [sourceModule, sourceId],
  ).map((r) => String(r.d));
}

function reverseSourceOnce(
  sourceModule: SourceModule,
  sourceId: string,
  occurredAt: string,
  opts: ReverseOptions = {},
): PostingResult {
  if (hasReversalFor(sourceModule, sourceId)) {
    throw new Error(`reverseSource: ${sourceModule}/${sourceId} already reversed`);
  }
  const db = getDatabase();
  // Multi-Cycle-Safe: nur Originale die NICHT bereits eine Reversal haben.
  // So koennen mehrere Reverse-and-Repost-Zyklen sauber sequenziert werden.
  const r = db.exec(
    `SELECT e1.id, e1.account, e1.direction, e1.amount, e1.counterparty_type, e1.counterparty_id,
            e1.source_line_id, e1.tax_scheme_snapshot, e1.vat_rate_snapshot, e1.currency,
            e1.transaction_id, e1.occurred_at, e1.metadata_json
     FROM ledger_entries e1
     WHERE e1.source_module = ? AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id
       )`,
    [sourceModule, sourceId]
  );
  if (r.length === 0 || r[0].values.length === 0) {
    throw new Error(`reverseSource: no entries found for ${sourceModule}/${sourceId}`);
  }
  // v0.8.124 — stehen bleibende Zeilen herausnehmen; die Zusatzzeilen müssen sie genau ausgleichen.
  if (opts.keepLive) {
    const mdIdx0 = r[0].columns.indexOf('metadata_json');
    const accIdx0 = r[0].columns.indexOf('account');
    const dirIdx0 = r[0].columns.indexOf('direction');
    const amtIdx0 = r[0].columns.indexOf('amount');
    const kept: unknown[][] = [];
    r[0].values = r[0].values.filter((row) => {
      let md: Record<string, unknown> = {};
      try { md = row[mdIdx0] ? JSON.parse(String(row[mdIdx0])) : {}; } catch { md = {}; }
      const keep = opts.keepLive!({ account: String(row[accIdx0]), direction: String(row[dirIdx0]), metadata: md });
      if (keep) kept.push(row);
      return !keep;
    });
    const signed = (dir: string, amt: number) => (dir === 'DEBIT' ? amt : -amt);
    const keptNet = kept.reduce((s, row) => s + signed(String(row[dirIdx0]), Number(row[amtIdx0])), 0);
    const extraNet = (opts.extraEntries ?? []).reduce((s, e) => s + signed(e.direction, Number(e.amount)), 0);
    // Gegenbuchung der übrigen Zeilen hat die Summe −(gesamt − kept) = +kept (Original ist ausgeglichen); Zusatzzeilen müssen −kept bringen.
    if (Math.round((keptNet + extraNet) * 1000) !== 0) {
      throw new Error(`reverseSource: extra entries do not balance the kept lines of ${sourceModule}/${sourceId}`);
    }
    if (r[0].values.length === 0) throw new Error(`reverseSource: nothing left to reverse for ${sourceModule}/${sourceId}`);
  } else if (opts.extraEntries && opts.extraEntries.length > 0) {
    throw new Error('reverseSource: extraEntries need keepLive');
  }
  const cols = r[0].columns;
  const idIdx = cols.indexOf('id');
  const accIdx = cols.indexOf('account');
  const dirIdx = cols.indexOf('direction');
  const amtIdx = cols.indexOf('amount');
  const ctIdx = cols.indexOf('counterparty_type');
  const ciIdx = cols.indexOf('counterparty_id');
  const slIdx = cols.indexOf('source_line_id');
  const tsIdx = cols.indexOf('tax_scheme_snapshot');
  const vrIdx = cols.indexOf('vat_rate_snapshot');
  const curIdx = cols.indexOf('currency');
  const txIdx = cols.indexOf('transaction_id');
  const occIdx = cols.indexOf('occurred_at');

  // Wir schreiben EINE Reverse-Transaction mit allen gespiegelten Entries.
  // Für jede Originalzeile setzen wir reverses_entry_id; daher rufen wir
  // postEntries nicht direkt auf, sondern bauen die INSERTs selbst.
  // P1b — gespiegelt auf die Originaldaten: je Originaltransaktion EINE Gegentransaktion auf deren Tag.
  const branchId = currentBranchId();
  const userId = currentUserId();
  const recordedAt = new Date().toISOString();
  const transactionId = uuid();
  const rows = opts.mirrorOriginalDates
    ? [...r[0].values].sort((a, b) => String(a[occIdx]).localeCompare(String(b[occIdx])))
    : r[0].values;
  const extras = opts.extraEntries ?? [];
  const nos = reserveEntryNos(branchId, rows.length + extras.length);
  const currency = (rows[0][curIdx] as string) ?? 'BHD';
  const mirrorTx = new Map<string, string>();
  const txOf = (row: unknown[]): string => {
    if (!opts.mirrorOriginalDates) return transactionId;
    const orig = String(row[txIdx]);
    let t = mirrorTx.get(orig);
    if (!t) { t = mirrorTx.size === 0 ? transactionId : uuid(); mirrorTx.set(orig, t); }
    return t;
  };
  const dateOf = (row: unknown[]): string => (opts.mirrorOriginalDates ? String(row[occIdx]) : occurredAt);

  const ambient = inLedgerTransaction();
  if (!ambient) db.run('BEGIN');
  try {
    const entryIds: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const newId = uuid();
      entryIds.push(newId);
      const flipped = (row[dirIdx] as string) === 'DEBIT' ? 'CREDIT' : 'DEBIT';
      db.run(
        `INSERT INTO ledger_entries (
          id, branch_id, tenant_id, entry_no, transaction_id,
          occurred_at, recorded_at,
          account, direction, amount, currency,
          counterparty_type, counterparty_id,
          source_module, source_id, source_line_id,
          reverses_entry_id, tax_scheme_snapshot, vat_rate_snapshot,
          metadata_json, created_by, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId,
          branchId,
          nos[i],
          txOf(row),
          dateOf(row),
          recordedAt,
          row[accIdx],
          flipped,
          row[amtIdx],
          currency,
          row[ctIdx],
          row[ciIdx],
          sourceModule,
          sourceId,
          row[slIdx],
          row[idIdx],                     // reverses_entry_id → Original
          row[tsIdx],
          row[vrIdx],
          JSON.stringify({ ...(opts.metadata ?? {}), ...(opts.mirrorOriginalDates ? { reversal: true, mirroredAt: recordedAt } : { reversal: true }) }),
          userId,
          recordedAt,
        ]
      );
    }
    // v0.8.124 — die ausgleichenden Zusatzzeilen (keine Spiegelung: reverses_entry_id leer), in derselben Transaktion.
    for (let k = 0; k < extras.length; k++) {
      const e = extras[k];
      const newId = uuid();
      entryIds.push(newId);
      db.run(
        `INSERT INTO ledger_entries (
          id, branch_id, tenant_id, entry_no, transaction_id,
          occurred_at, recorded_at,
          account, direction, amount, currency,
          counterparty_type, counterparty_id,
          source_module, source_id, source_line_id,
          reverses_entry_id, tax_scheme_snapshot, vat_rate_snapshot,
          metadata_json, created_by, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        [newId, branchId, nos[rows.length + k], transactionId, occurredAt, recordedAt, e.account, e.direction, ROUND(e.amount), currency,
          e.counterpartyType ?? null, e.counterpartyId ?? null, sourceModule, sourceId, e.sourceLineId ?? null,
          e.taxSchemeSnapshot ?? null, e.vatRateSnapshot ?? null,
          JSON.stringify({ ...(opts.metadata ?? {}), ...(e.metadata ?? {}), reversalCounterpart: true }), userId, recordedAt],
      );
    }
    // F-132-1 — der Changelog gehört in DIESELBE Transaktion wie die Buchung (vor dem COMMIT): scheitert er, rollt alles zurück.
    trackLedgerEntries(entryIds);
    if (!ambient) {
      db.run('COMMIT');
      saveDatabase();
    }
    return { transactionId, entryIds };
  } catch (err) {
    if (!ambient) rollbackOwnSql(err);
    throw err;
  }
}

// ── Convenience: Invoice-Storno ───────────────────────────────

export function postInvoiceCancelled(invoice: Invoice): PostingResult {
  return reverseSource('INVOICE', invoice.id, new Date().toISOString());
}

// ── Reverse-by-Transaction ────────────────────────────────────
//
// Spiegelt eine konkrete Transaktion (transaction_id), egal welche
// (sourceModule, sourceId) sie hat. Wird gebraucht, wenn mehrere
// Transactions denselben source_id teilen (z.B. Migration: Original-Cash↔Revenue
// + neue Cash↔AR-Buchung mit gleicher source_id) und reverseSource()
// wegen hasReversalFor-Check blockt.
//
// Anders als reverseSource: kein source-weiter Reversal-Check, dafür ein
// strikter Check, dass GENAU diese transaction_id noch unreversed ist.

/** R5F.1 — auch ein gescheiterter Transaktions-Storno zählt (er schreibt direkt). */
export function reverseTransaction(transactionId: string, occurredAt: string): PostingResult {
  let out: PostingResult;
  try {
    assertLedgerHere();
    out = reverseTransactionOnce(transactionId, occurredAt);
  } catch (err) {
    postFailures++;
    throw err;
  }
  try {
    const src = query('SELECT DISTINCT source_module, source_id FROM ledger_entries WHERE transaction_id = ?', [transactionId]);
    for (const r of src) notifySourceTouched(String(r.source_module) as SourceModule, String(r.source_id));
  } catch (err) { console.error('[ledger] source lookup after reverseTransaction failed:', err); }
  return out;
}

function reverseTransactionOnce(transactionId: string, occurredAt: string): PostingResult {
  const db = getDatabase();
  const r = db.exec(
    `SELECT id, account, direction, amount, counterparty_type, counterparty_id,
            source_module, source_id, source_line_id,
            tax_scheme_snapshot, vat_rate_snapshot, currency,
            reverses_entry_id
     FROM ledger_entries
     WHERE transaction_id = ?`,
    [transactionId]
  );
  if (r.length === 0 || r[0].values.length === 0) {
    throw new Error(`reverseTransaction: no entries for ${transactionId}`);
  }
  const cols = r[0].columns;
  const idIdx = cols.indexOf('id');
  const accIdx = cols.indexOf('account');
  const dirIdx = cols.indexOf('direction');
  const amtIdx = cols.indexOf('amount');
  const ctIdx = cols.indexOf('counterparty_type');
  const ciIdx = cols.indexOf('counterparty_id');
  const smIdx = cols.indexOf('source_module');
  const siIdx = cols.indexOf('source_id');
  const slIdx = cols.indexOf('source_line_id');
  const tsIdx = cols.indexOf('tax_scheme_snapshot');
  const vrIdx = cols.indexOf('vat_rate_snapshot');
  const curIdx = cols.indexOf('currency');
  const revIdx = cols.indexOf('reverses_entry_id');

  // Eine Tx ist hier per Definition als Reversal zu betrachten, wenn die Tx
  // selbst nur Reversal-Entries enthält. Wenn ein Mix (was nicht passieren
  // sollte), reversen wir die unreversed Original-Zeilen.
  const rows = r[0].values.filter(row => row[revIdx] === null);
  if (rows.length === 0) {
    throw new Error(`reverseTransaction: ${transactionId} has no original entries to reverse`);
  }

  // Prüfen, dass keine dieser Original-Zeilen bereits eine Reversal hat.
  for (const row of rows) {
    const origId = row[idIdx] as string;
    const existing = query(
      `SELECT 1 FROM ledger_entries WHERE reverses_entry_id = ? LIMIT 1`,
      [origId]
    );
    if (existing.length > 0) {
      throw new Error(`reverseTransaction: entry ${origId} already reversed`);
    }
  }

  const branchId = currentBranchId();
  const userId = currentUserId();
  const recordedAt = new Date().toISOString();
  const newTxId = uuid();
  const nos = reserveEntryNos(branchId, rows.length);
  const currency = (rows[0][curIdx] as string) ?? 'BHD';

  const ambient = inLedgerTransaction();
  if (!ambient) db.run('BEGIN');
  try {
    const entryIds: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const newId = uuid();
      entryIds.push(newId);
      const flipped = (row[dirIdx] as string) === 'DEBIT' ? 'CREDIT' : 'DEBIT';
      db.run(
        `INSERT INTO ledger_entries (
          id, branch_id, tenant_id, entry_no, transaction_id,
          occurred_at, recorded_at,
          account, direction, amount, currency,
          counterparty_type, counterparty_id,
          source_module, source_id, source_line_id,
          reverses_entry_id, tax_scheme_snapshot, vat_rate_snapshot,
          metadata_json, created_by, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId,
          branchId,
          nos[i],
          newTxId,
          occurredAt,
          recordedAt,
          row[accIdx],
          flipped,
          row[amtIdx],
          currency,
          row[ctIdx],
          row[ciIdx],
          row[smIdx],
          row[siIdx],
          row[slIdx],
          row[idIdx],
          row[tsIdx],
          row[vrIdx],
          JSON.stringify({ reversal: true, reverseTx: transactionId }),
          userId,
          recordedAt,
        ]
      );
    }
    // F-132-1 — der Changelog gehört in DIESELBE Transaktion wie die Buchung (vor dem COMMIT): scheitert er, rollt alles zurück.
    trackLedgerEntries(entryIds);
    if (!ambient) {
      db.run('COMMIT');
      saveDatabase();
    }
    return { transactionId: newTxId, entryIds };
  } catch (err) {
    if (!ambient) rollbackOwnSql(err);
    throw err;
  }
}

// ── Purchase (received goods) ─────────────────────────────────
//
// Pro Line:
//   DEBIT  INVENTORY        by (lineTotal - vatAmount)   netto Anschaffungskosten
//   DEBIT  VAT_INPUT        by vatAmount                 Vorsteuer (rückforderbar)
//   CREDIT ACCOUNTS_PAYABLE by lineTotal                 Schuld beim Lieferanten

// PURCHASE-EDIT — `opts.occurredAt`: Buchungsdatum einer KORREKTUR (Bearbeitung am offenen Tag). Standard
// bleibt das Einkaufsdatum; der Einkauf selbst (purchase_date) ändert sich dadurch nicht.
export function postPurchaseReceived(purchase: Purchase, opts: { occurredAt?: string } = {}): PostingResult {
  if (!purchase.lines || purchase.lines.length === 0) {
    throw new Error(`postPurchaseReceived: purchase ${purchase.id} has no lines`);
  }
  const occurredAt = opts.occurredAt ?? purchase.purchaseDate ?? purchase.createdAt;
  const entries: LedgerEntryInput[] = [];
  for (const line of purchase.lines) {
    const gross = ROUND(line.lineTotal);
    const vat = ROUND(line.vatAmount ?? 0);
    // LOT-VAT-COST — dieselbe Zahl, die das Los als Einstand trägt (`purchaseLotUnitCost`).
    const net = capitalizedLineCost(line.lineTotal, line.vatAmount);

    if (net > 0) {
      entries.push({
        account: 'INVENTORY',
        direction: 'DEBIT',
        amount: net,
        counterpartyType: 'SUPPLIER',
        counterpartyId: purchase.supplierId,
        sourceLineId: line.id,
        taxSchemeSnapshot: line.taxScheme,
        vatRateSnapshot: line.vatRate,
        metadata: { purchaseNumber: purchase.purchaseNumber, productId: line.productId },
      });
    }
    if (vat > 0) {
      entries.push({
        account: 'VAT_INPUT',
        direction: 'DEBIT',
        amount: vat,
        counterpartyType: 'SUPPLIER',
        counterpartyId: purchase.supplierId,
        sourceLineId: line.id,
        taxSchemeSnapshot: line.taxScheme,
        vatRateSnapshot: line.vatRate,
        metadata: { purchaseNumber: purchase.purchaseNumber, productId: line.productId },
      });
    }
    if (gross > 0) {
      entries.push({
        account: 'ACCOUNTS_PAYABLE',
        direction: 'CREDIT',
        amount: gross,
        counterpartyType: 'SUPPLIER',
        counterpartyId: purchase.supplierId,
        sourceLineId: line.id,
        taxSchemeSnapshot: line.taxScheme,
        vatRateSnapshot: line.vatRate,
        metadata: { purchaseNumber: purchase.purchaseNumber, productId: line.productId },
      });
    }
  }
  return postEntries(entries, {
    occurredAt,
    sourceModule: 'PURCHASE',
    sourceId: purchase.id,
  });
}

// F-PRC-03 — Gebuchter Netto/VAT-Split einer Purchase-Line aus dem Ledger.
// purchase_lines tragen keinen VAT; die Wahrheit ist die Original-PURCHASE-Buchung
// (INVENTORY=netto, VAT_INPUT=vat), gekeyt ueber source_line_id = purchase_line.id.
// Wird vom Purchase-Return genutzt, um die Vorsteuer korrekt mit zurueckzudrehen.
// Liefert {0,0}, wenn nie gebucht (legacy) -> Caller faellt auf reines INVENTORY zurueck.
// PURCHASE-EDIT B1 — „nicht reversiert" heißt wie bei `getInvoiceLineCogs`: weder selbst Gegenbuchung
// NOCH eine schon gegengebuchte Originalbuchung. Seit eine Bearbeitung den Einkauf mit derselben
// Zeilen-ID neu bucht, stehen darunter die alte (gegengebuchte) und die neue Buchung; ohne den zweiten
// Ausschluss zählte eine spätere Rückgabe Lager und Vorsteuer doppelt.
export function getPurchaseLineInputSplit(purchaseLineId: string): { net: number; vat: number } {
  const rows = query(
    `SELECT e1.account AS account, COALESCE(SUM(e1.amount), 0) AS amt
       FROM ledger_entries e1
      WHERE e1.source_module = 'PURCHASE' AND e1.source_line_id = ? AND e1.direction = 'DEBIT'
        AND e1.reverses_entry_id IS NULL AND e1.account IN ('INVENTORY', 'VAT_INPUT')
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)
      GROUP BY e1.account`,
    [purchaseLineId]
  );
  let net = 0, vat = 0;
  for (const r of rows) {
    if (r.account === 'INVENTORY') net = Number(r.amt) || 0;
    else if (r.account === 'VAT_INPUT') vat = Number(r.amt) || 0;
  }
  return { net, vat };
}

// ── Purchase Payment (Zahlung an Lieferanten) ─────────────────
//
//   DEBIT  ACCOUNTS_PAYABLE      by amount
//   CREDIT CASH/BANK/SUPPLIER_CR by amount
//
// 'credit'-Methode konsumiert vorhandenes Supplier-Credit-Guthaben:
//   AP runter ← SUPPLIER_CREDIT runter (beide DEBIT-natur, also CREDIT auf Credit).

// B2/B3 SICHERHEIT B — vorher fiel jede unbekannte Zahlart (auch eine leere) still auf BANK: das Hauptbuch zeigte
// Geld auf der Bank, das nie dort war. Jetzt nur die vier echten Wege; alles andere bucht NICHTS und sagt warum.
// Eine Verrechnungszeile ('offset', B2/B3) bucht nie selbst — ihre Buchung steht an der Rechnungszahlung.
export const PURCHASE_PAYMENT_METHOD_UNKNOWN = 'PURCHASE_PAYMENT_METHOD_UNKNOWN';
function purchaseCashAccountFor(method: PurchasePayment['method'] | string): LedgerAccount {
  switch (method) {
    case 'cash':    return 'CASH';
    case 'bank':    return 'BANK';
    case 'benefit': return 'BENEFIT';
    case 'credit':  return 'SUPPLIER_CREDIT';
    default: {
      const e = new Error(`postPurchasePayment: unknown purchase payment method "${String(method ?? '')}" — nothing was booked (never silently Bank)`);
      (e as Error & { code?: string }).code = PURCHASE_PAYMENT_METHOD_UNKNOWN;
      throw e;
    }
  }
}

// PURCHASE-EDIT D5 — `opts.occurredAt`: Buchungsdatum einer UMBUCHUNG (Lieferantenwechsel am offenen
// Tag). Standard bleibt das Zahlungsdatum; die Zahlung selbst (paid_at) ändert sich dadurch nicht.
export function postPurchasePayment(
  payment: PurchasePayment,
  supplierId: string,
  opts: { occurredAt?: string } = {},
): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postPurchasePayment: amount must be > 0 (got ${payment.amount})`);
  }
  const cashAcc = purchaseCashAccountFor(payment.method);
  return postEntries(
    [
      {
        account: 'ACCOUNTS_PAYABLE',
        direction: 'DEBIT',
        amount,
        counterpartyType: 'SUPPLIER',
        counterpartyId: supplierId,
        metadata: { purchaseId: payment.purchaseId, method: payment.method },
      },
      {
        account: cashAcc,
        direction: 'CREDIT',
        amount,
        counterpartyType: 'SUPPLIER',
        counterpartyId: supplierId,
        metadata: { purchaseId: payment.purchaseId, method: payment.method },
      },
    ],
    {
      occurredAt: opts.occurredAt ?? payment.paidAt,
      sourceModule: 'PURCHASE_PAYMENT',
      sourceId: payment.id,
    }
  );
}

// ── Convenience: Purchase-Storno ──────────────────────────────

export function postPurchaseCancelled(purchase: Purchase): PostingResult {
  return reverseSource('PURCHASE', purchase.id, new Date().toISOString());
}

// ── Expense (recorded, before/without payment) ────────────────
//
// Wir buchen IMMER zuerst gegen AP, auch wenn die Expense „payNow" ist.
// Die direkte Cash-Bewegung erfolgt separat als EXPENSE_PAYMENT.
// Vorteil: Storno einer Expense reverst NUR EXPENSES_OPERATING/AP — bereits
// geleistete Cash-Zahlungen bleiben gebucht (echtes Geld ist raus).
//
//   DEBIT  EXPENSES_OPERATING by amount
//   CREDIT ACCOUNTS_PAYABLE   by amount (counterparty: supplier wenn gesetzt)
//
// POST-PARITY PP-13/PP-14 — Reparaturkosten (`repairCostAccount`) buchen nach Eigentum: eigene Ware
// Soll INVENTORY (Einstand des Artikels, beim Verkauf genau einmal COGS), Kundenware Soll COGS
// (Dienstleistungs-Einstand; die Reparaturrechnung bucht keinen zweiten). Storno/Neubuchung
// (`reverseSource`) spiegeln das gebuchte Konto; Zahlungen bleiben Soll A/P / Haben Kasse/Bank.

export function postExpense(expense: Expense): PostingResult {
  const amount = ROUND(expense.amount);
  if (amount <= 0) {
    throw new Error(`postExpense: amount must be > 0 (got ${expense.amount})`);
  }
  const occurredAt = expense.expenseDate ?? expense.createdAt;
  const counterpartyType: CounterpartyType | undefined = expense.supplierId ? 'SUPPLIER' : undefined;
  return postEntries(
    [
      {
        account: capitalizedExpenseAccount(expense) ?? 'EXPENSES_OPERATING',
        direction: 'DEBIT',
        amount,
        counterpartyType,
        counterpartyId: expense.supplierId,
        metadata: {
          expenseNumber: expense.expenseNumber,
          category: expense.category,
          relatedModule: expense.relatedModule,
          relatedEntityId: expense.relatedEntityId,
        },
      },
      {
        account: 'ACCOUNTS_PAYABLE',
        direction: 'CREDIT',
        amount,
        counterpartyType,
        counterpartyId: expense.supplierId,
        metadata: { expenseNumber: expense.expenseNumber, category: expense.category },
      },
    ],
    {
      occurredAt,
      sourceModule: 'EXPENSE',
      sourceId: expense.id,
    }
  );
}

// ── Expense Payment ───────────────────────────────────────────
//
//   DEBIT  ACCOUNTS_PAYABLE  by amount
//   CREDIT CASH/BANK         by amount

// B2/B3 SICHERHEITSABSCHLUSS (10.11.2026) — wie bei Einkäufen (Sicherheit B): eine Ausgabe kennt nur Bar, Bank und Benefit
// (jede Schreibstelle prüft `PAY_METHODS`; 'credit' hat seinen eigenen Poster). Vorher fiel jeder andere Wert still auf
// BANK. Jetzt bucht ein unbekannter Weg NICHTS und sagt warum.
export const EXPENSE_PAYMENT_METHOD_UNKNOWN = 'EXPENSE_PAYMENT_METHOD_UNKNOWN';
function expenseCashAccountFor(method: ExpensePayment['method'] | string): LedgerAccount {
  switch (method) {
    case 'cash':    return 'CASH';
    case 'bank':    return 'BANK';
    case 'benefit': return 'BENEFIT';
    default: {
      const e = new Error(`postExpensePayment: unknown expense payment method "${String(method ?? '')}" — nothing was booked (never silently Bank)`);
      (e as Error & { code?: string }).code = EXPENSE_PAYMENT_METHOD_UNKNOWN;
      throw e;
    }
  }
}

export function postExpensePayment(
  payment: ExpensePayment,
  supplierId?: string
): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postExpensePayment: amount must be > 0 (got ${payment.amount})`);
  }
  // Slice A — harter Riegel: dieser Cash-Poster darf NIE eine Credit-Einloesung buchen. Ohne den
  // Riegel faellt method='credit' durch expenseCashAccountFor.default → BANK → falsche Bank-Buchung,
  // ohne SUPPLIER_CREDIT zu beruehren. Credit laeuft ausschliesslich ueber postExpenseSupplierCreditPayment.
  if (payment.method === 'credit') {
    throw new Error('postExpensePayment: method "credit" must use postExpenseSupplierCreditPayment (DR AP / CR SUPPLIER_CREDIT).');
  }
  const cashAcc = expenseCashAccountFor(payment.method);
  const counterpartyType: CounterpartyType | undefined = supplierId ? 'SUPPLIER' : undefined;
  return postEntries(
    [
      {
        account: 'ACCOUNTS_PAYABLE',
        direction: 'DEBIT',
        amount,
        counterpartyType,
        counterpartyId: supplierId,
        metadata: { expenseId: payment.expenseId, method: payment.method },
      },
      {
        account: cashAcc,
        direction: 'CREDIT',
        amount,
        counterpartyType,
        counterpartyId: supplierId,
        metadata: { expenseId: payment.expenseId, method: payment.method },
      },
    ],
    {
      occurredAt: payment.paidAt,
      sourceModule: 'EXPENSE_PAYMENT',
      sourceId: payment.id,
    }
  );
}

// ── Expense Supplier-Credit Redemption (Slice A) ──────────────
//
//   DEBIT  ACCOUNTS_PAYABLE  by amount   (offene Lieferanten-Verbindlichkeit der Expense sinkt)
//   CREDIT SUPPLIER_CREDIT   by amount   (einloesbares Guthaben sinkt — KEIN Cash/Bank/Benefit)
//
// Spiegelt postPurchasePayment(method='credit') (DR AP / CR SUPPLIER_CREDIT), aber als DEDIZIERTER
// Poster, damit expenseCashAccountFor/postExpensePayment strikt cash/bank/benefit-only bleiben und
// 'credit' nie durch den BANK-Default-Fallback rutschen kann. sourceModule='EXPENSE_PAYMENT',
// sourceId=paymentId → reverseSource('EXPENSE_PAYMENT', paymentId) dreht es beim Cancel/Delete
// methoden-agnostisch zurueck (Teardown identisch zur Cash-Zahlung).
export function postExpenseSupplierCreditPayment(
  paymentId: string,
  expenseId: string,
  supplierId: string,
  amount: number,
  occurredAt: string
): PostingResult {
  const amt = ROUND(amount);
  if (amt <= 0) {
    throw new Error(`postExpenseSupplierCreditPayment: amount must be > 0 (got ${amount})`);
  }
  const meta = { expenseId, kind: 'expense_credit_redemption' };
  return postEntries(
    [
      {
        account: 'ACCOUNTS_PAYABLE', direction: 'DEBIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata: meta,
      },
      {
        account: 'SUPPLIER_CREDIT', direction: 'CREDIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata: meta,
      },
    ],
    { occurredAt, sourceModule: 'EXPENSE_PAYMENT', sourceId: paymentId }
  );
}

// ── Convenience: Expense-Storno ───────────────────────────────

export function postExpenseCancelled(expense: Expense): PostingResult {
  return reverseSource('EXPENSE', expense.id, new Date().toISOString());
}

// ── CUSTOM-ORDER K1 — Wert einer Goldschuld aus einer Order ──────────────────
//   DEBIT  INVENTORY       by Goldkosten der Order-Zeile (Einstand des entstehenden Stücks)
//   CREDIT GOLD_LIABILITY  by dieselbe Summe, Gegenpartei der Lieferant (wir schulden ihm Gramm)
// Gekeyt auf gold_payables.id; die Begleichung löst ihren Anteil auf (K3a), ein Storno vor jeder
// Begleichung dreht genau diese Buchung zurück (reverseSource GOLD_PAYABLE).
export function postGoldPayableValue(args: {
  payableId: string; supplierId: string; amount: number; occurredAt: string;
  orderId: string; orderNumber: string; orderLineId: string; weightGrams: number; karat: string;
}): PostingResult {
  const amount = ROUND(args.amount);
  if (!(amount > 0)) throw new Error(`postGoldPayableValue: amount must be > 0 (got ${args.amount})`);
  const metadata = {
    orderId: args.orderId, orderNumber: args.orderNumber, orderLineId: args.orderLineId,
    weightGrams: args.weightGrams, karat: args.karat, kind: 'order_gold_value',
  };
  return postEntries(
    [
      { account: 'INVENTORY', direction: 'DEBIT', amount, metadata },
      { account: 'GOLD_LIABILITY', direction: 'CREDIT', amount, counterpartyType: 'SUPPLIER', counterpartyId: args.supplierId, metadata },
    ],
    { occurredAt: args.occurredAt, sourceModule: 'GOLD_PAYABLE', sourceId: args.payableId },
  );
}

// ── Bank Transfer (internal: cash ↔ bank) ─────────────────────
//
// X_TO_Y: DEBIT Y / CREDIT X (Empfangskonto soll, Quellkonto haben)
// 6 Richtungen über CASH ↔ BANK ↔ BENEFIT.
//
// Source ist BANK_TRANSFER — Cashflow-Reports können diese Quelle filtern,
// damit innerbetriebliche Verschiebungen nicht als externe Geldflüsse zählen.
// Counterparty: INTERNAL.

const TRANSFER_DIRECTION_MAP: Record<BankTransfer['direction'], { dr: LedgerAccount; cr: LedgerAccount }> = {
  CASH_TO_BANK:    { dr: 'BANK',    cr: 'CASH'    },
  BANK_TO_CASH:    { dr: 'CASH',    cr: 'BANK'    },
  CASH_TO_BENEFIT: { dr: 'BENEFIT', cr: 'CASH'    },
  BENEFIT_TO_CASH: { dr: 'CASH',    cr: 'BENEFIT' },
  BANK_TO_BENEFIT: { dr: 'BENEFIT', cr: 'BANK'    },
  BENEFIT_TO_BANK: { dr: 'BANK',    cr: 'BENEFIT' },
};

export function postBankTransfer(transfer: BankTransfer): PostingResult {
  const amount = ROUND(transfer.amount);
  if (amount <= 0) {
    throw new Error(`postBankTransfer: amount must be > 0 (got ${transfer.amount})`);
  }
  const occurredAt = transfer.transferDate ?? transfer.createdAt;
  const fromTo = TRANSFER_DIRECTION_MAP[transfer.direction];
  if (!fromTo) {
    throw new Error(`postBankTransfer: unknown direction ${transfer.direction}`);
  }

  return postEntries(
    [
      {
        account: fromTo.dr,
        direction: 'DEBIT',
        amount,
        counterpartyType: 'INTERNAL',
        metadata: { direction: transfer.direction, notes: transfer.notes },
      },
      {
        account: fromTo.cr,
        direction: 'CREDIT',
        amount,
        counterpartyType: 'INTERNAL',
        metadata: { direction: transfer.direction, notes: transfer.notes },
      },
    ],
    {
      occurredAt,
      sourceModule: 'BANK_TRANSFER',
      sourceId: transfer.id,
    }
  );
}

// ── Convenience: Bank-Transfer-Storno ─────────────────────────

export function postBankTransferReversed(transfer: BankTransfer): PostingResult {
  return reverseSource('BANK_TRANSFER', transfer.id, new Date().toISOString());
}

// ── Order Payment (Anzahlung vor Invoice-Erstellung) ─────────
//
// Kunde zahlt Deposit auf eine Order. Geld geht physisch ein, ist aber
// noch keine Bezahlung einer Rechnung — es ist eine Verbindlichkeit
// gegenüber dem Kunden (wir schulden Ware oder Refund).
//
//   DEBIT  CASH/BANK/CARD       by amount
//   CREDIT CUSTOMER_DEPOSITS    by amount
//
// Beim Convert-to-Invoice werden diese Order-Payments per
// reverseSource('ORDER_PAYMENT', id) zurück gespiegelt. Die parallel
// erzeugten invoice_payments posten dann normal (DEBIT cash, CREDIT AR).
// Net: Cash bleibt gleich (Reversal -X plus Invoice-Payment +X), die
// Customer-Deposits-Verbindlichkeit löst sich auf, und AR wird gemindert.

export interface OrderPaymentLike {
  id: string;
  orderId: string;
  amount: number;
  method?: string;          // 'cash' | 'bank' | 'card' | 'bank_transfer' | undefined
  paidAt: string;
}

function orderPaymentCashAccountFor(method?: string): LedgerAccount {
  const m = (method || 'cash').toLowerCase();
  if (m === 'cash') return 'CASH';
  if (m === 'card') return 'CARD_CLEARING';
  if (m === 'benefit') return 'BENEFIT';
  // 'bank', 'bank_transfer', sonstiges → BANK
  return 'BANK';
}

export function postOrderPayment(
  payment: OrderPaymentLike,
  customerId: string
): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postOrderPayment: amount must be > 0 (got ${payment.amount})`);
  }
  const cashAcc = orderPaymentCashAccountFor(payment.method);
  return postEntries(
    [
      {
        account: cashAcc,
        direction: 'DEBIT',
        amount,
        counterpartyType: 'CUSTOMER',
        counterpartyId: customerId,
        metadata: { orderId: payment.orderId, method: payment.method ?? 'cash' },
      },
      {
        account: 'CUSTOMER_DEPOSITS',
        direction: 'CREDIT',
        amount,
        counterpartyType: 'CUSTOMER',
        counterpartyId: customerId,
        metadata: { orderId: payment.orderId, method: payment.method ?? 'cash' },
      },
    ],
    {
      occurredAt: payment.paidAt,
      sourceModule: 'ORDER_PAYMENT',
      sourceId: payment.id,
    }
  );
}

// Reverse einen Order-Payment-Eintrag — bei Lösch oder Convert-to-Invoice.
export function postOrderPaymentReversed(orderPaymentId: string): PostingResult {
  return reverseSource('ORDER_PAYMENT', orderPaymentId, new Date().toISOString());
}

// v0.7.0 — Order-Cancel mit Geld-Handling. Drei Optionen:
//   refund   → Geld zurueck an Kunden:   CUSTOMER_DEPOSITS −X · CASH/BANK/BENEFIT −X
//   forfeit  → Storno-Gebuehr (Verfall): CUSTOMER_DEPOSITS −X · CANCELLATION_FEE_INCOME +X
//   credit   → Als Guthaben behalten — KEINE Ledger-Buchung. Die Liability bleibt
//              als CUSTOMER_DEPOSITS und der Caller schreibt einen Domain-Eintrag
//              in `customer_credits`, der beim naechsten Sale eingeloest wird.
export interface OrderCancellationChoice {
  orderId: string;
  customerId: string;
  totalPaid: number;
  choice: 'refund' | 'credit' | 'forfeit';
  refundMethod?: 'cash' | 'bank' | 'benefit';
  occurredAt?: string;
}

export function postOrderCancellationChoice(c: OrderCancellationChoice): PostingResult | null {
  const amount = ROUND(c.totalPaid);
  if (amount <= 0) return null;
  const now = c.occurredAt || new Date().toISOString();

  // Credit-Modell — 'credit' reklassifiziert die gehaltene Anzahlung von einer
  // order-spezifischen Verbindlichkeit (CUSTOMER_DEPOSITS) in allgemeines Store-
  // Guthaben (CUSTOMER_CREDIT). Beide CREDIT-natur (Liability) → reine Umklassifizierung,
  // KEIN P&L-, KEIN Cash/Bank-Effekt. Damit ist der order_cancel-Credit ueber denselben
  // CUSTOMER_CREDIT-Pfad einloesbar (applyCreditToInvoice: DR CUSTOMER_CREDIT / CR AR)
  // wie der Sales-Return-Credit — sonst zoege die Einloesung CUSTOMER_CREDIT negativ und
  // liesse CUSTOMER_DEPOSITS als Phantom stehen.
  if (c.choice === 'credit') {
    return postEntries(
      [
        {
          account: 'CUSTOMER_DEPOSITS', direction: 'DEBIT', amount,
          counterpartyType: 'CUSTOMER', counterpartyId: c.customerId,
          metadata: { orderId: c.orderId, kind: 'order_cancel_to_credit' },
        },
        {
          account: 'CUSTOMER_CREDIT', direction: 'CREDIT', amount,
          counterpartyType: 'CUSTOMER', counterpartyId: c.customerId,
          metadata: { orderId: c.orderId, kind: 'order_cancel_to_credit' },
        },
      ],
      { occurredAt: now, sourceModule: 'ORDER_CANCEL', sourceId: `credit:${c.orderId}` }
    );
  }

  if (c.choice === 'refund') {
    const method = c.refundMethod || 'cash';
    const cashAcc = orderPaymentCashAccountFor(method);
    return postEntries(
      [
        {
          account: 'CUSTOMER_DEPOSITS', direction: 'DEBIT', amount,
          counterpartyType: 'CUSTOMER', counterpartyId: c.customerId,
          metadata: { orderId: c.orderId, refundMethod: method, kind: 'order_cancel_refund' },
        },
        {
          account: cashAcc, direction: 'CREDIT', amount,
          counterpartyType: 'CUSTOMER', counterpartyId: c.customerId,
          metadata: { orderId: c.orderId, refundMethod: method, kind: 'order_cancel_refund' },
        },
      ],
      { occurredAt: now, sourceModule: 'ORDER_CANCEL', sourceId: `refund:${c.orderId}` }
    );
  }

  // forfeit
  return postEntries(
    [
      {
        account: 'CUSTOMER_DEPOSITS', direction: 'DEBIT', amount,
        counterpartyType: 'CUSTOMER', counterpartyId: c.customerId,
        metadata: { orderId: c.orderId, kind: 'cancellation_fee' },
      },
      {
        account: 'CANCELLATION_FEE_INCOME', direction: 'CREDIT', amount,
        counterpartyType: 'CUSTOMER', counterpartyId: c.customerId,
        metadata: { orderId: c.orderId, kind: 'cancellation_fee' },
      },
    ],
    { occurredAt: now, sourceModule: 'ORDER_CANCEL', sourceId: `forfeit:${c.orderId}` }
  );
}

// Slice 4a — Order-Ueberzahlung→Store-Guthaben. Zahlt der Kunde mehr als agreedPrice, liegt
// der Ueberschuss zunaechst voll auf CUSTOMER_DEPOSITS (postOrderPayment ist 2-Bein, bleibt
// unveraendert). Dieser Helfer reklassiert NUR den Ueberschuss DR CUSTOMER_DEPOSITS /
// CR CUSTOMER_CREDIT — reine Umklassifizierung (beide CREDIT-natur/Liability), KEIN Cash-/
// P&L-Effekt, einloesbar ueber denselben CUSTOMER_CREDIT-Pfad wie ORDER_CANCEL/Return-Guthaben.
// sourceModule='ORDER_OVERPAY', sourceId=orderId → reverse-and-repost-faehig (clawback-then-
// rebook in reconcileOrderOverpayCredit; reverseSource am Teardown). Spiegel zum
// postInvoiceOverpaymentCredit (3b) + postOrderCancellationChoice('credit').
export function postOrderOverpaymentCredit(
  orderId: string,
  customerId: string,
  amount: number,
  occurredAt: string
): PostingResult {
  const amt = ROUND(amount);
  if (amt <= 0) {
    throw new Error(`postOrderOverpaymentCredit: amount must be > 0 (got ${amount})`);
  }
  const meta = { orderId, kind: 'order_overpayment' };
  return postEntries(
    [
      {
        account: 'CUSTOMER_DEPOSITS', direction: 'DEBIT', amount: amt,
        counterpartyType: 'CUSTOMER', counterpartyId: customerId, metadata: meta,
      },
      {
        account: 'CUSTOMER_CREDIT', direction: 'CREDIT', amount: amt,
        counterpartyType: 'CUSTOMER', counterpartyId: customerId, metadata: meta,
      },
    ],
    { occurredAt, sourceModule: 'ORDER_OVERPAY', sourceId: orderId }
  );
}

// Slice 4b — Purchase-Ueberzahlung→Lieferanten-Guthaben. Zahlt man mehr als total_amount, liegt
// der Ueberschuss zunaechst als Phantom-Negativ-AP (postPurchasePayment ist 2-Bein DR AP / CR cash,
// bleibt unveraendert). Dieser Helfer reklassiert NUR den Ueberschuss:
//   DR SUPPLIER_CREDIT  (Asset/DEBIT-natur — hebt das einloesbare Guthaben)
//   CR ACCOUNTS_PAYABLE (hebt das Phantom-Negativ-AP zurueck auf 0)
// VORZEICHEN-WARNUNG: Das ist das GEGENTEIL der 4a-Customer-Form (DR DEPOSITS / CR CUSTOMER_CREDIT),
// weil SUPPLIER_CREDIT ein Asset ist, CUSTOMER_CREDIT eine Liability. Exakt der Reverse der
// Einloesung (purchaseCashAccountFor('credit')=SUPPLIER_CREDIT → DR AP / CR SUPPLIER_CREDIT).
// sourceModule='PURCHASE_OVERPAY', sourceId=purchaseId → reverse-and-repost-faehig (clawback-then-
// rebook in reconcilePurchaseOverpayCredit; reverseSource am cancelPurchase-Teardown).
export function postPurchaseOverpaymentCredit(
  purchaseId: string,
  supplierId: string,
  amount: number,
  occurredAt: string
): PostingResult {
  const amt = ROUND(amount);
  if (amt <= 0) {
    throw new Error(`postPurchaseOverpaymentCredit: amount must be > 0 (got ${amount})`);
  }
  const meta = { purchaseId, kind: 'purchase_overpayment' };
  return postEntries(
    [
      {
        account: 'SUPPLIER_CREDIT', direction: 'DEBIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata: meta,
      },
      {
        account: 'ACCOUNTS_PAYABLE', direction: 'CREDIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata: meta,
      },
    ],
    { occurredAt, sourceModule: 'PURCHASE_OVERPAY', sourceId: purchaseId }
  );
}

// CUSTOM-ORDER Kostenkorrektur — die Überzahlung einer gesenkten oder gelöschten Order-Kostenzeile:
//   DR SUPPLIER_CREDIT  (der Lieferant schuldet die Differenz: Guthaben oder Rückforderung)
//   CR ACCOUNTS_PAYABLE (die schon bezahlte, nun zu hohe Lieferantenschuld wird auf den neuen Betrag gebracht)
// Kein Geld fließt; die Originalzahlungen (EXPENSE_PAYMENT) bleiben. sourceId = supplier_credits.id.
export function postOrderCostOverpay(
  creditId: string,
  supplierId: string,
  amount: number,
  occurredAt: string,
  // MIXED-INVOICE P4 — dieselbe Buchung für die Überzahlung einer Verlust-Ausgabe aus einer Kommission (consignmentId statt Order).
  meta: { expenseId: string; orderId?: string; orderLineId?: string; consignmentId?: string; choice: 'credit' | 'refund' },
): PostingResult {
  const amt = ROUND(amount);
  if (amt <= 0) {
    throw new Error(`postOrderCostOverpay: amount must be > 0 (got ${amount})`);
  }
  const metadata = { ...meta, kind: meta.consignmentId ? 'consignor_loss_overpay' : 'order_cost_overpay' };
  return postEntries(
    [
      {
        account: 'SUPPLIER_CREDIT', direction: 'DEBIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata,
      },
      {
        account: 'ACCOUNTS_PAYABLE', direction: 'CREDIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata,
      },
    ],
    { occurredAt, sourceModule: 'ORDER_COST_OVERPAY', sourceId: creditId }
  );
}

// Standalone Supplier-Prepayment/-Credit (nicht dokument-gebunden). Im Gegensatz zu
// postPurchaseOverpaymentCredit (CR AP) geht hier das Geld DIREKT raus:
//   DR SUPPLIER_CREDIT   (Asset/DEBIT-natur — hebt das einloesbare Guthaben)
//   CR CASH|BANK|BENEFIT (das Geld verlaesst die Kasse)
// sourceModule='SUPPLIER_PREPAYMENT', sourceId=creditId (supplier_credits-Row). Einloesung gegen
// Purchases ueber den bestehenden 'credit'-Payment-Pfad (DR AP / CR SUPPLIER_CREDIT); Reverse via
// reverseSource('SUPPLIER_PREPAYMENT', creditId) = CR SUPPLIER_CREDIT / DR cash (Refund).
export function postStandaloneSupplierCredit(
  creditId: string,
  supplierId: string,
  amount: number,
  // Strikt cash/bank/benefit: ein standalone Credit wird mit echtem Geld gefundet. NICHT
  // ExpensePayment['method'] (das seit Slice A 'credit' enthaelt) — sonst koennte 'credit' ueber
  // expenseCashAccountFor.default still auf BANK gebucht werden. So faengt der Compiler jeden Misroute.
  method: 'cash' | 'bank' | 'benefit',
  occurredAt: string
): PostingResult {
  const amt = ROUND(amount);
  if (amt <= 0) {
    throw new Error(`postStandaloneSupplierCredit: amount must be > 0 (got ${amount})`);
  }
  const cashAcc = expenseCashAccountFor(method);
  const meta = { creditId, kind: 'supplier_prepayment' };
  return postEntries(
    [
      {
        account: 'SUPPLIER_CREDIT', direction: 'DEBIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata: meta,
      },
      {
        account: cashAcc, direction: 'CREDIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata: meta,
      },
    ],
    { occurredAt, sourceModule: 'SUPPLIER_PREPAYMENT', sourceId: creditId }
  );
}

// CONSIGNMENT D3 — Geld kommt auf ein Lieferanten-Guthaben (offene Rückforderung) zurück:
//   DR CASH|BANK|BENEFIT (das Geld kommt tatsächlich herein, am Tag des Eingangs)
//   CR SUPPLIER_CREDIT   (die Rückforderung sinkt um genau diesen Betrag)
// Dieselbe Kontenpaarung wie der „Refund Credit" eines Standalone-Guthabens (reverseSource SUPPLIER_PREPAYMENT) und —
// zusammengenommen mit der Lieferanten-Retoure „credit" (DR SUPPLIER_CREDIT) — dasselbe Ergebnis wie eine Retoure mit
// sofortigem Geldeingang (DR CASH). Kein AP, kein Aufwand, kein VAT. sourceId = supplier_credit_refunds.id.
export function postSupplierCreditRefund(
  refundId: string,
  supplierId: string,
  amount: number,
  // Strikt cash/bank/benefit — ein Eingang ist echtes Geld (wie postStandaloneSupplierCredit).
  method: 'cash' | 'bank' | 'benefit',
  occurredAt: string,
  meta: { creditId: string; consignmentId?: string | null },
): PostingResult {
  const amt = ROUND(amount);
  if (amt <= 0) {
    throw new Error(`postSupplierCreditRefund: amount must be > 0 (got ${amount})`);
  }
  const cashAcc = expenseCashAccountFor(method);
  const metadata = { creditId: meta.creditId, ...(meta.consignmentId ? { consignmentId: meta.consignmentId } : {}), kind: 'supplier_credit_refund' };
  return postEntries(
    [
      {
        account: cashAcc, direction: 'DEBIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata,
      },
      {
        account: 'SUPPLIER_CREDIT', direction: 'CREDIT', amount: amt,
        counterpartyType: 'SUPPLIER', counterpartyId: supplierId, metadata,
      },
    ],
    { occurredAt, sourceModule: 'SUPPLIER_CREDIT_REFUND', sourceId: refundId }
  );
}

// MIXED-INVOICE P1c — Geld geht an einen Kunden auf seinen offenen Rückzahlungsanspruch hinaus:
//   DR CUSTOMER_CREDIT   (der Anspruch sinkt um genau diesen Betrag)
//   CR CASH|BANK|BENEFIT (das Geld verlässt Kasse/Bank tatsächlich, am Tag der Auszahlung)
// Der Anspruch selbst entstand ohne Geldfluss (DR AR / CR CUSTOMER_CREDIT, `postInvoiceOverpaymentCredit`); erst
// hier bewegt sich Kasse/Bank. Kein AR, kein Erlös, kein VAT. sourceId = customer_credit_refunds.id.
export function postCustomerCreditRefund(
  refundId: string,
  customerId: string,
  amount: number,
  method: 'cash' | 'bank' | 'benefit',
  occurredAt: string,
  meta: { creditId: string; invoiceId?: string | null },
): PostingResult {
  const amt = ROUND(amount);
  if (amt <= 0) {
    throw new Error(`postCustomerCreditRefund: amount must be > 0 (got ${amount})`);
  }
  const cashAcc = expenseCashAccountFor(method);
  const metadata = { creditId: meta.creditId, ...(meta.invoiceId ? { invoiceId: meta.invoiceId } : {}), kind: 'customer_credit_refund' };
  return postEntries(
    [
      {
        account: 'CUSTOMER_CREDIT', direction: 'DEBIT', amount: amt,
        counterpartyType: 'CUSTOMER', counterpartyId: customerId, metadata,
      },
      {
        account: cashAcc, direction: 'CREDIT', amount: amt,
        counterpartyType: 'CUSTOMER', counterpartyId: customerId, metadata,
      },
    ],
    { occurredAt, sourceModule: 'CUSTOMER_CREDIT_REFUND', sourceId: refundId }
  );
}

// ── Gold-Conversion → Store-Guthaben ──────────────────────────
//
// Konvertiert ein customer_gold_credit (Buch B, Gewicht) in BHD-Store-Guthaben.
// Das Gold-Obligo wird in Buch B (recordGoldMovement out→external) ausgebucht;
// hier entsteht die BHD-Gegenbuchung in Buch A:
//
//   DEBIT  GOLD_CREDIT_CLEARING  by amountBhd   (Bruecke Buch B → Buch A)
//   CREDIT CUSTOMER_CREDIT       by amountBhd   (wir schulden Store-Guthaben)
//
// KEIN P&L, KEIN INVENTORY, KEIN Cash/Bank. sourceId = customer_credits-Row-id.
export function postGoldConversionCredit(
  creditId: string,
  customerId: string,
  amountBhd: number,
  occurredAt?: string
): PostingResult | null {
  const amount = ROUND(amountBhd);
  if (amount <= 0) return null;
  return postEntries(
    [
      {
        account: 'GOLD_CREDIT_CLEARING', direction: 'DEBIT', amount,
        counterpartyType: 'CUSTOMER', counterpartyId: customerId,
        metadata: { creditId, kind: 'gold_conversion' },
      },
      {
        account: 'CUSTOMER_CREDIT', direction: 'CREDIT', amount,
        counterpartyType: 'CUSTOMER', counterpartyId: customerId,
        metadata: { creditId, kind: 'gold_conversion' },
      },
    ],
    { occurredAt: occurredAt || new Date().toISOString(), sourceModule: 'GOLD_CONVERSION', sourceId: creditId }
  );
}

// ── Loan / Debt ───────────────────────────────────────────────
//
// Zwei Richtungen:
//   MONEY_GIVEN (we_lend):
//     DEBIT  LOAN_RECEIVABLE        by amount
//     CREDIT cashAccountFor(source) by amount   (Geld geht raus)
//
//   MONEY_RECEIVED (we_borrow):
//     DEBIT  cashAccountFor(source) by amount   (Geld kommt rein)
//     CREDIT LOAN_PAYABLE           by amount
//
// Beim Repayment dreht sich die Cash-Bewegung um, und die jeweilige
// Loan-Bilanz wird abgebaut.

function loanCashAccountFor(source: CashSource): LedgerAccount {
  if (source === 'cash') return 'CASH';
  if (source === 'benefit') return 'BENEFIT';
  return 'BANK';
}

export function postLoanCreated(debt: Debt): PostingResult {
  const amount = ROUND(debt.amount);
  if (amount <= 0) {
    throw new Error(`postLoanCreated: amount must be > 0 (got ${debt.amount})`);
  }
  const dir: CanonicalLoanDirection = canonicalLoanDirection(debt.direction);
  const cashAcc = loanCashAccountFor(debt.source);
  const occurredAt = debt.createdAt;

  const entries: LedgerEntryInput[] =
    dir === 'MONEY_GIVEN'
      ? [
          {
            account: 'LOAN_RECEIVABLE',
            direction: 'DEBIT',
            amount,
            metadata: { loanNumber: debt.loanNumber, counterparty: debt.counterparty, direction: 'MONEY_GIVEN' },
          },
          {
            account: cashAcc,
            direction: 'CREDIT',
            amount,
            metadata: { loanNumber: debt.loanNumber, counterparty: debt.counterparty, direction: 'MONEY_GIVEN' },
          },
        ]
      : [
          {
            account: cashAcc,
            direction: 'DEBIT',
            amount,
            metadata: { loanNumber: debt.loanNumber, counterparty: debt.counterparty, direction: 'MONEY_RECEIVED' },
          },
          {
            account: 'LOAN_PAYABLE',
            direction: 'CREDIT',
            amount,
            metadata: { loanNumber: debt.loanNumber, counterparty: debt.counterparty, direction: 'MONEY_RECEIVED' },
          },
        ];

  return postEntries(entries, {
    occurredAt,
    sourceModule: 'LOAN',
    sourceId: debt.id,
  });
}

export function postLoanPayment(payment: DebtPayment, direction: CanonicalLoanDirection): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postLoanPayment: amount must be > 0 (got ${payment.amount})`);
  }
  const cashAcc = loanCashAccountFor(payment.source);

  // MONEY_GIVEN repayment: counterparty zahlt zurück → cash REIN, LOAN_RECEIVABLE runter.
  // MONEY_RECEIVED repayment: wir zahlen zurück → cash RAUS, LOAN_PAYABLE runter.
  const entries: LedgerEntryInput[] =
    direction === 'MONEY_GIVEN'
      ? [
          {
            account: cashAcc,
            direction: 'DEBIT',
            amount,
            metadata: { debtId: payment.debtId, direction: 'MONEY_GIVEN' },
          },
          {
            account: 'LOAN_RECEIVABLE',
            direction: 'CREDIT',
            amount,
            metadata: { debtId: payment.debtId, direction: 'MONEY_GIVEN' },
          },
        ]
      : [
          {
            account: 'LOAN_PAYABLE',
            direction: 'DEBIT',
            amount,
            metadata: { debtId: payment.debtId, direction: 'MONEY_RECEIVED' },
          },
          {
            account: cashAcc,
            direction: 'CREDIT',
            amount,
            metadata: { debtId: payment.debtId, direction: 'MONEY_RECEIVED' },
          },
        ];

  return postEntries(entries, {
    occurredAt: payment.paidAt,
    sourceModule: 'LOAN_PAYMENT',
    sourceId: payment.id,
  });
}

// Loan-Storno: spiegelt nur die LOAN-Originalbuchung zurück.
// Bestehende Repayments bleiben gebucht — Reconciliation surface deren
// Diskrepanz, falls der Loan trotz erfolgter Rückzahlungen storniert wird.
export function postLoanCancelled(debt: Debt): PostingResult {
  return reverseSource('LOAN', debt.id, new Date().toISOString());
}

export function postLoanPaymentReversed(paymentId: string): PostingResult {
  return reverseSource('LOAN_PAYMENT', paymentId, new Date().toISOString());
}

// ── Tax Payment (Quartals-VAT-Abführung) ─────────────────────
//
//   DEBIT  TAX_PAID by amount
//   CREDIT CASH/BANK by amount

export interface TaxPaymentLike {
  id: string;
  amount: number;
  source: 'cash' | 'bank';
  paidAt: string;            // ISO
  year?: number;
  quarter?: number;
  note?: string;
}

export function postTaxPayment(payment: TaxPaymentLike): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postTaxPayment: amount must be > 0 (got ${payment.amount})`);
  }
  const cashAcc: LedgerAccount = payment.source === 'cash' ? 'CASH' : 'BANK';
  return postEntries(
    [
      {
        account: 'TAX_PAID',
        direction: 'DEBIT',
        amount,
        metadata: { year: payment.year, quarter: payment.quarter, note: payment.note },
      },
      {
        account: cashAcc,
        direction: 'CREDIT',
        amount,
        metadata: { year: payment.year, quarter: payment.quarter, note: payment.note },
      },
    ],
    {
      occurredAt: payment.paidAt,
      sourceModule: 'TAX_PAYMENT',
      sourceId: payment.id,
    }
  );
}

export function postTaxPaymentReversed(paymentId: string): PostingResult {
  return reverseSource('TAX_PAYMENT', paymentId, new Date().toISOString());
}

// ── Partner Transaction (Equity-Bewegung) ────────────────────
//
//   INVESTMENT          : DEBIT cash/bank      / CREDIT PARTNER_EQUITY
//   WITHDRAWAL          : DEBIT PARTNER_EQUITY / CREDIT cash/bank
//   PROFIT_DISTRIBUTION : DEBIT PARTNER_EQUITY / CREDIT cash/bank
//
// Wir machen keinen Unterschied zwischen WITHDRAWAL (Kapital-Rückgabe) und
// PROFIT_DISTRIBUTION (Gewinn-Auszahlung) auf Ledger-Ebene — beide reduzieren
// PARTNER_EQUITY und treiben Cash raus. Der semantische Unterschied (Capital vs.
// Profits) ist später via Sub-Account oder Reporting trennbar; für jetzt: gleich.

export type PartnerTxKind = 'INVESTMENT' | 'WITHDRAWAL' | 'PROFIT_DISTRIBUTION';

export interface PartnerTxLike {
  id: string;
  partnerId: string;
  type: PartnerTxKind;
  amount: number;
  method: 'cash' | 'bank' | 'benefit';
  transactionDate: string;
  transactionNumber?: string;
}

export function postPartnerTransaction(tx: PartnerTxLike): PostingResult {
  const amount = ROUND(tx.amount);
  if (amount <= 0) {
    throw new Error(`postPartnerTransaction: amount must be > 0 (got ${tx.amount})`);
  }
  const cashAcc: LedgerAccount = tx.method === 'cash' ? 'CASH' : tx.method === 'benefit' ? 'BENEFIT' : 'BANK';
  const meta = { partnerTxNumber: tx.transactionNumber, type: tx.type };

  const entries: LedgerEntryInput[] =
    tx.type === 'INVESTMENT'
      ? [
          {
            account: cashAcc,
            direction: 'DEBIT',
            amount,
            counterpartyType: 'PARTNER',
            counterpartyId: tx.partnerId,
            metadata: meta,
          },
          {
            account: 'PARTNER_EQUITY',
            direction: 'CREDIT',
            amount,
            counterpartyType: 'PARTNER',
            counterpartyId: tx.partnerId,
            metadata: meta,
          },
        ]
      : [
          {
            account: 'PARTNER_EQUITY',
            direction: 'DEBIT',
            amount,
            counterpartyType: 'PARTNER',
            counterpartyId: tx.partnerId,
            metadata: meta,
          },
          {
            account: cashAcc,
            direction: 'CREDIT',
            amount,
            counterpartyType: 'PARTNER',
            counterpartyId: tx.partnerId,
            metadata: meta,
          },
        ];

  return postEntries(entries, {
    occurredAt: tx.transactionDate,
    sourceModule: 'PARTNER_TX',
    sourceId: tx.id,
  });
}

export function postPartnerTransactionReversed(txId: string): PostingResult {
  return reverseSource('PARTNER_TX', txId, new Date().toISOString());
}

// ── Artikelbeteiligung eines Partners (PARTNER-ITEMS) ─────────
//
//   CONTRIBUTION : DEBIT cash/bank/benefit   / CREDIT PARTNER_ITEM_BALANCE   (Partner gibt der Firma Geld)
//   PAYOUT       : DEBIT PARTNER_ITEM_BALANCE / CREDIT cash/bank/benefit     (Firma zahlt dem Partner aus)
//   PROFIT_SHARE : Gewinn  DEBIT PARTNER_ITEM_PROFIT_SHARE / CREDIT PARTNER_ITEM_BALANCE
//                  Verlust DEBIT PARTNER_ITEM_BALANCE      / CREDIT PARTNER_ITEM_PROFIT_SHARE
//   PROFIT_CORRECTION : wie PROFIT_SHARE, nur die Differenz einer Nachabrechnung (am Tag der Korrektur)
//   SUPPLIER_RETURN   : wie PROFIT_SHARE — Anteil an Gewinn/Verlust einer Rückgabe an den Lieferanten
//                       (Erstattungswert − Einstand); die Rückgabe selbst bucht der Einkaufsrückgabeweg
//   OFFSET       : keine Buchung — Verrechnung zweier Artikel DESSELBEN Partners auf demselben Konto
//
// Einkauf, Lieferantenschuld, Umsatz, VAT und Wareneinsatz bleiben unveraendert — der Partner steht
// nur auf seinem eigenen Ausgleichskonto. Ein Gewinnanteil von 0 bucht nichts.

export interface ItemPartnerMovementLike {
  id: string;
  partnerId: string;
  kind: 'CONTRIBUTION' | 'PAYOUT' | 'PROFIT_SHARE' | 'PROFIT_CORRECTION' | 'SUPPLIER_RETURN' | 'TAKEOVER';
  /** CONTRIBUTION/PAYOUT: > 0. PROFIT_SHARE: vorzeichenbehaftet (Verlust < 0). */
  amount: number;
  method?: 'cash' | 'bank' | 'benefit' | null;
  occurredAt: string;
  purchaseLineId: string;
  invoiceLineId?: string | null;
}

export function postItemPartnerMovement(m: ItemPartnerMovementLike): PostingResult | null {
  const amount = ROUND(Math.abs(m.amount));
  const meta = { kind: m.kind, purchaseLineId: m.purchaseLineId, invoiceLineId: m.invoiceLineId ?? undefined };
  const leg = (account: LedgerAccount, direction: LedgerDirection): LedgerEntryInput => ({
    account, direction, amount, counterpartyType: 'PARTNER', counterpartyId: m.partnerId, metadata: meta,
  });
  let entries: LedgerEntryInput[];
  // Partner Etappe 4 — TAKEOVER zum vereinbarten Preis: Anteil an (Preis − Einstand), gebucht wie ein Gewinnanteil.
  if (m.kind === 'PROFIT_SHARE' || m.kind === 'PROFIT_CORRECTION' || m.kind === 'SUPPLIER_RETURN' || m.kind === 'TAKEOVER') {
    if (amount === 0) return null;
    entries = m.amount > 0
      ? [leg('PARTNER_ITEM_PROFIT_SHARE', 'DEBIT'), leg('PARTNER_ITEM_BALANCE', 'CREDIT')]
      : [leg('PARTNER_ITEM_BALANCE', 'DEBIT'), leg('PARTNER_ITEM_PROFIT_SHARE', 'CREDIT')];
  } else {
    if (amount <= 0 || m.amount <= 0) throw new Error(`postItemPartnerMovement: amount must be > 0 (got ${m.amount})`);
    const cashAcc: LedgerAccount | null = m.method === 'cash' ? 'CASH' : m.method === 'benefit' ? 'BENEFIT' : m.method === 'bank' ? 'BANK' : null;
    if (!cashAcc) throw new Error(`postItemPartnerMovement: ${m.kind} needs a cash source (got ${String(m.method)})`);
    entries = m.kind === 'CONTRIBUTION'
      ? [leg(cashAcc, 'DEBIT'), leg('PARTNER_ITEM_BALANCE', 'CREDIT')]
      : [leg('PARTNER_ITEM_BALANCE', 'DEBIT'), leg(cashAcc, 'CREDIT')];
  }
  return postEntries(entries, { occurredAt: m.occurredAt, sourceModule: 'PARTNER_ITEM', sourceId: m.id });
}

/**
 * v0.8.101 S3 (Owner E1, 11.11.2026) — ein beteiligter Partner bezahlt eine artikelbezogene Kostenstelle (Werkstatt) DIREKT:
 *   Soll ACCOUNTS_PAYABLE      Gegenpartei LIEFERANT (die Werkstattschuld von LATAIF sinkt)
 *   Haben PARTNER_ITEM_BALANCE Gegenpartei PARTNER   (LATAIF schuldet dem Partner diesen Betrag — wie ein Beitrag)
 * Kein Geldkonto: LATAIF zahlt nichts. Dasselbe Muster wie die Lieferantenguthaben-Anrechnung (Soll AP / Haben
 * SUPPLIER_CREDIT) und die Einkaufsverrechnung (Soll AP / Haben AR). Quelle: die Partnerbewegung (Storno = reverseSource).
 */
export function postPartnerDirectCost(m: {
  id: string; partnerId: string; supplierId: string; amount: number; occurredAt: string; purchaseLineId: string;
  /** Die Werkstattausgabe — oder (Partner Etappe 2) der Einkauf, dessen Lieferanten der Partner direkt bezahlt hat. */
  expenseId?: string; purchaseId?: string;
}): PostingResult {
  const amount = ROUND(m.amount);
  if (amount <= 0) throw new Error(`postPartnerDirectCost: amount must be > 0 (got ${m.amount})`);
  if (!m.supplierId || !m.partnerId) throw new Error('postPartnerDirectCost: supplier and partner are required — nothing was booked');
  if (!m.expenseId === !m.purchaseId) throw new Error('postPartnerDirectCost: exactly one of expense or purchase — nothing was booked');
  const meta = {
    kind: 'CONTRIBUTION', method: 'direct', purchaseLineId: m.purchaseLineId, noCash: true,
    ...(m.expenseId ? { expenseId: m.expenseId } : { purchaseId: m.purchaseId }),
  };
  return postEntries([
    { account: 'ACCOUNTS_PAYABLE', direction: 'DEBIT', amount, counterpartyType: 'SUPPLIER', counterpartyId: m.supplierId, metadata: meta },
    { account: 'PARTNER_ITEM_BALANCE', direction: 'CREDIT', amount, counterpartyType: 'PARTNER', counterpartyId: m.partnerId, metadata: meta },
  ], { occurredAt: m.occurredAt, sourceModule: 'PARTNER_ITEM', sourceId: m.id });
}

/**
 * v0.8.101 S5 (Owner E3) — eine GEBUCHTE Partnerforderung (Soll-Saldo auf PARTNER_ITEM_BALANCE, z. B. Rückforderung nach einer
 * Abrechnung) wird mit einer Verbindlichkeit von LATAIF gegenüber DERSELBEN Person verrechnet:
 *   Soll LOAN_PAYABLE (Kunde, „We Borrowed") bzw. ACCOUNTS_PAYABLE (Lieferant, offener Einkauf)
 *   Haben PARTNER_ITEM_BALANCE (Partner) — die Forderung an den Partner sinkt.
 * Kein Geldkonto. Quelle: die Partnerbewegung (Rückgängig = reverseSource).
 */
export function postPartnerReceivableOffset(m: {
  id: string; partnerId: string; amount: number; occurredAt: string; purchaseLineId: string;
  counter: { account: 'LOAN_PAYABLE' | 'ACCOUNTS_PAYABLE' | 'CUSTOMER_CREDIT'; counterpartyType: 'CUSTOMER' | 'SUPPLIER'; counterpartyId: string };
}): PostingResult {
  const amount = ROUND(m.amount);
  if (amount <= 0) throw new Error(`postPartnerReceivableOffset: amount must be > 0 (got ${m.amount})`);
  if (!m.partnerId || !m.counter.counterpartyId) throw new Error('postPartnerReceivableOffset: partner and counterparty are required — nothing was booked');
  const meta = { kind: 'CONTRIBUTION', method: 'offset', purchaseLineId: m.purchaseLineId, offset: true, noCash: true };
  return postEntries([
    { account: m.counter.account, direction: 'DEBIT', amount, counterpartyType: m.counter.counterpartyType, counterpartyId: m.counter.counterpartyId, metadata: meta },
    { account: 'PARTNER_ITEM_BALANCE', direction: 'CREDIT', amount, counterpartyType: 'PARTNER', counterpartyId: m.partnerId, metadata: meta },
  ], { occurredAt: m.occurredAt, sourceModule: 'PARTNER_ITEM', sourceId: m.id });
}

// ── Repair Payment (Customer-Charge ohne Invoice) ────────────
//
// Anwendungsfall: Kunde zahlt direkt für die Reparatur, OHNE dass eine Invoice
// erstellt wird. Wenn später eine Invoice gekoppelt wird, läuft die Bezahlung
// über invoice_payments (siehe bankingStore-Filter `if (r.invoice_id) continue`).
//
//   DEBIT  CASH/BANK/CARD by amount
//   CREDIT REVENUE        by amount
//
// VAT-Split nicht modelliert — Standalone-Repair-Cash geht direkt in REVENUE.
// Bei späterem Invoice-Convert müsste manuell reverst werden (Reconciliation surface).

export interface RepairPaymentLike {
  id: string;            // synthetisch — repair_payments-Tabelle existiert nicht,
                         // also UUID per Aufruf erzeugt; Reconciliation linkt via metadata.repairId.
  repairId: string;
  amount: number;
  method: 'cash' | 'bank' | 'card' | 'benefit';
  paidAt: string;
  customerId?: string;
}

function repairCashAccountFor(method: 'cash' | 'bank' | 'card' | 'benefit'): LedgerAccount {
  if (method === 'cash') return 'CASH';
  if (method === 'card') return 'CARD_CLEARING';
  if (method === 'benefit') return 'BENEFIT';
  return 'BANK';
}

export function postRepairPayment(payment: RepairPaymentLike): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postRepairPayment: amount must be > 0 (got ${payment.amount})`);
  }
  const cashAcc = repairCashAccountFor(payment.method);
  const cpType: CounterpartyType | undefined = payment.customerId ? 'CUSTOMER' : undefined;
  return postEntries(
    [
      {
        account: cashAcc,
        direction: 'DEBIT',
        amount,
        counterpartyType: cpType,
        counterpartyId: payment.customerId,
        metadata: { repairId: payment.repairId, method: payment.method },
      },
      {
        account: 'REVENUE',
        direction: 'CREDIT',
        amount,
        counterpartyType: cpType,
        counterpartyId: payment.customerId,
        metadata: { repairId: payment.repairId, method: payment.method },
      },
    ],
    {
      occurredAt: payment.paidAt,
      sourceModule: 'REPAIR_PAYMENT',
      sourceId: payment.id,
    }
  );
}

export function postRepairPaymentReversed(paymentId: string): PostingResult {
  return reverseSource('REPAIR_PAYMENT', paymentId, new Date().toISOString());
}

// ── POST-PARITY PP-13/PP-14 — eigene Arbeit / eigener Bestand einer Reparatur ─────────
//
// Die Kostenzeile „🏠 In-house / Own work" (Maske: „own labor / own stock … no A/P booking") und die
// eigenen Kosten ohne Zahlweg („INTERNAL PAID FROM: None") sind KEIN Zahlungsanspruch und KEIN Geldfluss:
// die Kosten stecken schon in gebuchten Betriebsausgaben (Lohn, Material). Die Reparatur aktiviert sie —
// aktivierte Eigenleistung, ohne Verbindlichkeit und ohne Kasse:
//   DEBIT  INVENTORY (eigene Ware: Einstand des Artikels) bzw. COGS (Kundenware: Dienstleistungs-Einstand)
//   CREDIT EXPENSES_OPERATING
// Gekeyt auf die Zeile bzw. die Reparatur; eine Änderung ist Storno + Neubuchung (`reverseSource`).
export function postRepairOwnWork(input: {
  sourceId: string; repairId: string; account: 'INVENTORY' | 'COGS'; amount: number; occurredAt: string;
}): PostingResult {
  const amount = ROUND(input.amount);
  if (amount <= 0) throw new Error(`postRepairOwnWork: amount must be > 0 (got ${input.amount})`);
  return postEntries(
    [
      { account: input.account, direction: 'DEBIT', amount, metadata: { repairId: input.repairId, kind: 'repair_own_work' } },
      { account: 'EXPENSES_OPERATING', direction: 'CREDIT', amount, metadata: { repairId: input.repairId, kind: 'repair_own_work' } },
    ],
    { occurredAt: input.occurredAt, sourceModule: 'REPAIR_OWN_WORK', sourceId: input.sourceId },
  );
}

// ── Metal Payment (Verkauf von Edelmetallen) ──────────────────
//
//   DEBIT  CASH/BANK/CARD by amount
//   CREDIT REVENUE        by amount
//
// Wie Repair-Payments: simplified, kein VAT-Split. Wenn Edelmetallverkäufe je
// VAT-pflichtig werden, separater Sub-Account.

export interface MetalPaymentLike {
  id: string;
  metalId: string;
  amount: number;
  method: string;        // 'cash' | 'bank' | 'card' | etc.
  paidAt: string;
}

function metalCashAccountFor(method: string): LedgerAccount {
  const m = (method || 'bank').toLowerCase();
  if (m === 'cash') return 'CASH';
  if (m === 'card') return 'CARD_CLEARING';
  if (m === 'benefit') return 'BENEFIT';
  return 'BANK';
}

export function postMetalPayment(payment: MetalPaymentLike): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postMetalPayment: amount must be > 0 (got ${payment.amount})`);
  }
  const cashAcc = metalCashAccountFor(payment.method);
  return postEntries(
    [
      {
        account: cashAcc,
        direction: 'DEBIT',
        amount,
        metadata: { metalId: payment.metalId, method: payment.method },
      },
      {
        account: 'REVENUE',
        direction: 'CREDIT',
        amount,
        metadata: { metalId: payment.metalId, method: payment.method },
      },
    ],
    {
      occurredAt: payment.paidAt,
      sourceModule: 'METAL_PAYMENT',
      sourceId: payment.id,
    }
  );
}

export function postMetalPaymentReversed(paymentId: string): PostingResult {
  return reverseSource('METAL_PAYMENT', paymentId, new Date().toISOString());
}

// ── Agent Settlement Payment (Legacy-Pfad ohne Invoice) ──────
//
// Anwendungsfall: Agent verkauft unsere Ware, behält Kommission, überweist uns
// das Settlement. Wenn KEINE Invoice gekoppelt ist (UI-Fallback), läuft die Cash-
// Bewegung direkt über agent_settlement_payments. Die Convert-to-Invoice-Logik
// reverst diese Buchungen, sobald eine Invoice angelegt wird (siehe
// agentStore.convertTransferToInvoice).
//
//   DEBIT  CASH/BANK by amount
//   CREDIT REVENUE   by amount
//
// Match bestehende bankingStore-Klassifizierung (SALES_IN). Kein VAT-Split —
// wenn das gewünscht ist, MUSS Convert-to-Invoice genutzt werden.

// AGENT_TRANSFER_SOLD: Beim "Sold"-Klick auf einen Approval-Transfer entsteht
// eine Forderung gegen den verknüpften Customer. Sichtbar im Customer-Ledger
// (customerBalance) und damit auch in Customer-Detail-KPIs / Dashboard.
// VAT-frei (informelle Forderung) — wenn formale VAT-Rechnung gewünscht ist,
// muss Convert-to-Invoice genutzt werden (siehe convertTransferToInvoice).
//
//   DEBIT  ACCOUNTS_RECEIVABLE  by amount  (counterparty: CUSTOMER)
//   CREDIT REVENUE              by amount  (counterparty: CUSTOMER)

export interface AgentTransferSoldLike {
  transferId: string;
  amount: number;
  soldAt: string;
  cost?: number;   // H-01-Geschwister: Wareneinsatz (Lot-Cost) fuer DR COGS / CR INVENTORY.
}

export function postAgentTransferSold(transfer: AgentTransferSoldLike, customerId: string): PostingResult {
  const amount = ROUND(transfer.amount);
  if (amount <= 0) {
    throw new Error(`postAgentTransferSold: amount must be > 0 (got ${transfer.amount})`);
  }
  if (!customerId) {
    throw new Error('postAgentTransferSold: customerId required to post receivable.');
  }
  const entries: LedgerEntryInput[] = [
    {
      account: 'ACCOUNTS_RECEIVABLE',
      direction: 'DEBIT',
      amount,
      counterpartyType: 'CUSTOMER',
      counterpartyId: customerId,
      metadata: { transferId: transfer.transferId },
    },
    {
      account: 'REVENUE',
      direction: 'CREDIT',
      amount,
      counterpartyType: 'CUSTOMER',
      counterpartyId: customerId,
      metadata: { transferId: transfer.transferId },
    },
  ];
  // H-01-Geschwister: Wareneinsatz (COGS) auch beim Agent-Direktverkauf buchen.
  // Ohne diese Buchung bleibt der Ledger-Profit brutto und INVENTORY waechst.
  // Paar ist fuer sich balanciert; Reversal laeuft automatisch ueber
  // reverseSource('AGENT_TRANSFER_SOLD') (returned/delete/convert).
  const cogsCost = ROUND(transfer.cost || 0);
  if (cogsCost > 0) {
    entries.push({
      account: 'COGS',
      direction: 'DEBIT',
      amount: cogsCost,
      metadata: { transferId: transfer.transferId, kind: 'cogs' },
    });
    entries.push({
      account: 'INVENTORY',
      direction: 'CREDIT',
      amount: cogsCost,
      metadata: { transferId: transfer.transferId, kind: 'cogs' },
    });
  }
  return postEntries(entries, {
    occurredAt: transfer.soldAt,
    sourceModule: 'AGENT_TRANSFER_SOLD',
    sourceId: transfer.transferId,
  });
}

export function postAgentTransferSoldReversed(transferId: string, occurredAt?: string): PostingResult {
  return reverseSource('AGENT_TRANSFER_SOLD', transferId, occurredAt || new Date().toISOString());
}

export interface AgentSettlementPaymentLike {
  id: string;
  transferId: string;
  amount: number;
  method: 'cash' | 'bank' | 'benefit';
  paidAt: string;
}

// AGENT_SETTLEMENT: Cash/Bank-Eingang vom Agent — reduziert die offene Forderung
// (counterparty: CUSTOMER). Greift nur sauber, wenn vorher AGENT_TRANSFER_SOLD
// gepostet wurde. Für historische Settlements ohne Sold-Post: Backfill über
// backfill.ts: AGENT_TRANSFER_SOLD posted dann nachträglich die fehlende Forderung.
//
//   DEBIT  CASH/BANK            by amount
//   CREDIT ACCOUNTS_RECEIVABLE  by amount  (counterparty: CUSTOMER)

export function postAgentSettlementPayment(payment: AgentSettlementPaymentLike, customerId: string): PostingResult {
  const amount = ROUND(payment.amount);
  if (amount <= 0) {
    throw new Error(`postAgentSettlementPayment: amount must be > 0 (got ${payment.amount})`);
  }
  if (!customerId) {
    throw new Error('postAgentSettlementPayment: customerId required to reduce receivable.');
  }
  // v0.7.2 — benefit auf BENEFIT-Konto statt fallback BANK.
  const cashAcc: LedgerAccount =
    payment.method === 'cash' ? 'CASH' :
    payment.method === 'benefit' ? 'BENEFIT' :
    'BANK';
  return postEntries(
    [
      {
        account: cashAcc,
        direction: 'DEBIT',
        amount,
        counterpartyType: 'CUSTOMER',
        counterpartyId: customerId,
        metadata: { transferId: payment.transferId, method: payment.method },
      },
      {
        account: 'ACCOUNTS_RECEIVABLE',
        direction: 'CREDIT',
        amount,
        counterpartyType: 'CUSTOMER',
        counterpartyId: customerId,
        metadata: { transferId: payment.transferId, method: payment.method },
      },
    ],
    {
      occurredAt: payment.paidAt,
      sourceModule: 'AGENT_SETTLEMENT',
      sourceId: payment.id,
    }
  );
}

export function postAgentSettlementPaymentReversed(paymentId: string): PostingResult {
  return reverseSource('AGENT_SETTLEMENT', paymentId, new Date().toISOString());
}

// ── AGENT SALE „I collected from customer" (Owner 03.12.2026, v0.8.121) ─────────────
//
// WIR kassieren beim Endkunden (normale Kundenrechnung über den vollen Verkaufspreis); der Agent hat einen Anteil
// am Überschuss über Our Price. Dieser Anteil ist Aufwand und Verbindlichkeit gegenüber dem AGENTEN:
//
//   SHARE (+x)  DEBIT AGENT_COMMISSION         / CREDIT COMMISSION_PAYABLE_AGENT   (Anteil entsteht / steigt)
//   SHARE (−x)  DEBIT COMMISSION_PAYABLE_AGENT / CREDIT AGENT_COMMISSION           (Anteil sinkt — nur die Differenz)
//   PAYMENT     DEBIT COMMISSION_PAYABLE_AGENT / CREDIT CASH|BANK|BENEFIT          (Pay agent share)
//   REPAYMENT   DEBIT CASH|BANK|BENEFIT        / CREDIT COMMISSION_PAYABLE_AGENT   (Agent zahlt Zuvielgezahltes zurück)
//   OFFSET      DEBIT COMMISSION_PAYABLE_AGENT / CREDIT ACCOUNTS_RECEIVABLE (Kunde des Agenten) — manuelle Verrechnung
//               mit einer offenen „Agent collected"-Forderung an denselben Agenten; kein Geldkonto.
//
// Ein Soll-Saldo auf COMMISSION_PAYABLE_AGENT (Gegenpartei AGENT) ist eine Rückforderung an den Agenten.
// Quelle: 'AGENT_SHARE' / agent_share_movements.id; Storno einer Auszahlung/Verrechnung = reverseSource.

export interface AgentShareMovementLike {
  id: string;
  agentId: string;
  transferId: string;
  kind: 'SHARE' | 'PAYMENT' | 'REPAYMENT' | 'OFFSET' | 'RECLAIM_OFFSET';
  /** SHARE: vorzeichenbehaftet (Differenz). PAYMENT/REPAYMENT/OFFSET/RECLAIM_OFFSET: > 0. */
  amount: number;
  method?: 'cash' | 'bank' | 'benefit' | null;
  occurredAt: string;
  /** OFFSET: die Gegenpartei der verrechneten Forderung (der Kunde des Agenten) und der Vorgang dazu. */
  receivableCustomerId?: string | null;
  targetTransferId?: string | null;
}

export function postAgentShareMovement(m: AgentShareMovementLike): PostingResult | null {
  const amount = ROUND(Math.abs(m.amount));
  if (!m.agentId) throw new Error('postAgentShareMovement: agentId required — nothing was booked');
  const meta = { kind: m.kind, transferId: m.transferId, ...(m.targetTransferId ? { targetTransferId: m.targetTransferId } : {}) };
  const agentLeg = (account: LedgerAccount, direction: LedgerDirection): LedgerEntryInput => ({
    account, direction, amount, counterpartyType: 'AGENT', counterpartyId: m.agentId, metadata: meta,
  });
  let entries: LedgerEntryInput[];
  if (m.kind === 'SHARE') {
    if (amount === 0) return null;
    entries = m.amount > 0
      ? [agentLeg('AGENT_COMMISSION', 'DEBIT'), agentLeg('COMMISSION_PAYABLE_AGENT', 'CREDIT')]
      : [agentLeg('COMMISSION_PAYABLE_AGENT', 'DEBIT'), agentLeg('AGENT_COMMISSION', 'CREDIT')];
  } else {
    if (!(amount > 0) || !(m.amount > 0)) throw new Error(`postAgentShareMovement: ${m.kind} amount must be > 0 (got ${m.amount})`);
    if (m.kind === 'RECLAIM_OFFSET') {
      // Rückforderung (transferId) mit offenem Anteil (targetTransferId) desselben Agenten verrechnet: beide Seiten auf
      // COMMISSION_PAYABLE_AGENT, kein Geldkonto — der Agentensaldo bleibt gleich, die Spur je Vorgang steht im Hauptbuch.
      if (!m.targetTransferId) throw new Error('postAgentShareMovement: a reclaim offset needs the transfer with the open share — nothing was booked');
      entries = [
        { ...agentLeg('COMMISSION_PAYABLE_AGENT', 'DEBIT'), metadata: { ...meta, transferId: m.targetTransferId, targetTransferId: m.transferId, reclaimOffset: true, noCash: true } },
        { ...agentLeg('COMMISSION_PAYABLE_AGENT', 'CREDIT'), metadata: { ...meta, reclaimOffset: true, noCash: true } },
      ];
    } else if (m.kind === 'OFFSET') {
      if (!m.receivableCustomerId) throw new Error('postAgentShareMovement: an offset needs the customer of the receivable — nothing was booked');
      entries = [
        agentLeg('COMMISSION_PAYABLE_AGENT', 'DEBIT'),
        { account: 'ACCOUNTS_RECEIVABLE', direction: 'CREDIT', amount, counterpartyType: 'CUSTOMER', counterpartyId: m.receivableCustomerId,
          metadata: { ...meta, offset: true, noCash: true } },
      ];
    } else {
      const cashAcc: LedgerAccount | null = m.method === 'cash' ? 'CASH' : m.method === 'bank' ? 'BANK' : m.method === 'benefit' ? 'BENEFIT' : null;
      if (!cashAcc) throw new Error(`postAgentShareMovement: ${m.kind} needs cash, bank or benefit (got ${String(m.method)})`);
      const cashLeg: LedgerEntryInput = { account: cashAcc, direction: m.kind === 'PAYMENT' ? 'CREDIT' : 'DEBIT', amount,
        counterpartyType: 'AGENT', counterpartyId: m.agentId, metadata: { ...meta, method: m.method } };
      entries = m.kind === 'PAYMENT'
        ? [agentLeg('COMMISSION_PAYABLE_AGENT', 'DEBIT'), cashLeg]
        : [cashLeg, agentLeg('COMMISSION_PAYABLE_AGENT', 'CREDIT')];
    }
  }
  return postEntries(entries, { occurredAt: m.occurredAt, sourceModule: 'AGENT_SHARE', sourceId: m.id });
}

// ── Consignment Payout (Auszahlung an Consignor) ─────────────
//
// Wir haben Ware fremder Personen (Consignor) verkauft, die Buyer-Invoice hat
// die volle salePrice als REVENUE gebucht. Beim Payout an den Consignor müssen
// wir die nicht-uns-gehörende Hälfte raus aus dem System nehmen.
//
//   DEBIT  EXPENSES_OPERATING by amount  (Pseudo-Aufwand: Geld fließt raus, ist nicht unser Erlös)
//   CREDIT CASH/BANK          by amount
//
// Ergebnis: REVENUE − EXPENSES_OPERATING ergibt die echte Marge (= Kommission).
// Match bestehende bankingStore-Klassifizierung (EXPENSE_OUT).

export interface ConsignmentPayoutLike {
  id: string;             // synthetisch — consignment_payouts existiert nicht als eigene Tabelle
  consignmentId: string;
  consignorId?: string;   // customer_id des Consignors
  amount: number;
  method: 'cash' | 'bank' | 'benefit';
  paidAt: string;
}

export function postConsignmentPayout(payout: ConsignmentPayoutLike): PostingResult {
  const amount = ROUND(payout.amount);
  if (amount <= 0) {
    throw new Error(`postConsignmentPayout: amount must be > 0 (got ${payout.amount})`);
  }
  // v0.7.2 — benefit auf BENEFIT-Konto statt fallback BANK.
  const cashAcc: LedgerAccount =
    payout.method === 'cash' ? 'CASH' :
    payout.method === 'benefit' ? 'BENEFIT' :
    'BANK';
  const cpType: CounterpartyType | undefined = payout.consignorId ? 'CUSTOMER' : undefined;
  return postEntries(
    [
      {
        account: 'EXPENSES_OPERATING',
        direction: 'DEBIT',
        amount,
        counterpartyType: cpType,
        counterpartyId: payout.consignorId,
        metadata: { consignmentId: payout.consignmentId, kind: 'consignor_payout', method: payout.method },
      },
      {
        account: cashAcc,
        direction: 'CREDIT',
        amount,
        counterpartyType: cpType,
        counterpartyId: payout.consignorId,
        metadata: { consignmentId: payout.consignmentId, kind: 'consignor_payout', method: payout.method },
      },
    ],
    {
      occurredAt: payout.paidAt,
      sourceModule: 'CONSIGNMENT_PAYOUT',
      sourceId: payout.id,
    }
  );
}

export function postConsignmentPayoutReversed(payoutId: string): PostingResult {
  return reverseSource('CONSIGNMENT_PAYOUT', payoutId, new Date().toISOString());
}

// M-22: Reversiert ALLE noch aktiven CONSIGNMENT_PAYOUT-Buchungen eines Consignments.
// Die Payout-source_ids sind synthetisch (uuid) und werden nirgends persistiert — wir
// finden sie ueber die metadata (jeder Payout-Entry traegt consignmentId). So bleiben
// beim Teardown (cancelSale / deleteConsignment) kein Pseudo-Aufwand + Cash-Abgang
// haengen. Guarded ueber hasReversalFor -> idempotent. Gibt Anzahl reversierter Payouts.
export function reverseConsignmentPayouts(consignmentId: string, occurredAt: string): number {
  const db = getDatabase();
  const r = db.exec(
    `SELECT DISTINCT source_id FROM ledger_entries
      WHERE source_module = 'CONSIGNMENT_PAYOUT' AND reverses_entry_id IS NULL
        AND metadata_json LIKE ?`,
    [`%"consignmentId":"${consignmentId}"%`]
  );
  if (!r.length || !r[0].values.length) return 0;
  let count = 0;
  for (const row of r[0].values) {
    const sid = row[0] as string;
    if (hasReversalFor('CONSIGNMENT_PAYOUT', sid)) continue;
    try {
      reverseSource('CONSIGNMENT_PAYOUT', sid, occurredAt);
      count++;
    } catch (e) {
      console.warn(`[reverseConsignmentPayouts] skip ${sid}:`, e);
    }
  }
  return count;
}

// ── Scrap Gold Quick Trade ───────────────────────────────────
//
// Brutto-Booking mit Spread-Income: Echte Cash-Bewegungen pro Split
// gehen ins Ledger, dazu nur der Spread als REVENUE (bzw. EXPENSES_OPERATING
// bei Verlust). So sind reale Cash-Flows in Banking sichtbar, und der
// Profit-Report sieht nur den Spread, nicht den vollen Sale Price.
//
// Beispiel: Purchase 200 cash + 300 benefit (= 500), Sale 300 cash + 600 bank (= 900)
//   DEBIT  CASH    300   (sale-split 1: vom Buyer)
//   DEBIT  BANK    600   (sale-split 2: vom Buyer)
//   CREDIT CASH    200   (purchase-split 1: zum Seller)
//   CREDIT BENEFIT 300   (purchase-split 2: zum Seller)
//   CREDIT REVENUE 400   (Spread)
//
// Bei Verlust (z.B. Purchase 1000, Sale 950):
//   DEBIT  cash[sale-splits]
//   DEBIT  EXPENSES_OPERATING (|spread|)
//   CREDIT cash[purchase-splits]
//
// Bei Zero-Spread: nur Cash-Verschiebung, keine REVENUE-Zeile.

export interface ScrapPaymentSplit {
  method: ScrapPaymentMethod;
  amount: number;
}

export interface ScrapTradePostInput {
  id: string;
  tradeDate: string;
  paymentsOut: ScrapPaymentSplit[];   // zum Seller (Purchase)
  paymentsIn: ScrapPaymentSplit[];    // vom Buyer (Sale)
}

function scrapCashAccountFor(method: ScrapPaymentMethod): LedgerAccount {
  if (method === 'cash') return 'CASH';
  if (method === 'benefit') return 'BENEFIT';
  return 'BANK';
}

export function postScrapTrade(trade: ScrapTradePostInput): PostingResult | null {
  const sumIn = trade.paymentsIn.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const sumOut = trade.paymentsOut.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const spread = ROUND(sumIn - sumOut);

  const entries: LedgerEntryInput[] = [];

  // Cash-IN-Splits (vom Buyer → unsere Konten)
  for (const split of trade.paymentsIn) {
    const amt = ROUND(split.amount);
    if (amt <= 0) continue;
    entries.push({
      account: scrapCashAccountFor(split.method),
      direction: 'DEBIT',
      amount: amt,
      metadata: { scrapTradeId: trade.id, kind: 'sale_in', method: split.method },
    });
  }

  // Cash-OUT-Splits (zum Seller → aus unseren Konten)
  for (const split of trade.paymentsOut) {
    const amt = ROUND(split.amount);
    if (amt <= 0) continue;
    entries.push({
      account: scrapCashAccountFor(split.method),
      direction: 'CREDIT',
      amount: amt,
      metadata: { scrapTradeId: trade.id, kind: 'purchase_out', method: split.method },
    });
  }

  // Spread als REVENUE (gain) bzw. EXPENSES_OPERATING (loss)
  if (spread > EPSILON) {
    entries.push({
      account: 'REVENUE',
      direction: 'CREDIT',
      amount: spread,
      metadata: { scrapTradeId: trade.id, kind: 'spread_income' },
    });
  } else if (spread < -EPSILON) {
    entries.push({
      account: 'EXPENSES_OPERATING',
      direction: 'DEBIT',
      amount: -spread,
      metadata: { scrapTradeId: trade.id, kind: 'spread_loss' },
    });
  }

  if (entries.length === 0) return null;

  return postEntries(entries, {
    occurredAt: trade.tradeDate,
    sourceModule: 'SCRAP_TRADE',
    sourceId: trade.id,
  });
}

export function postScrapTradeReversed(tradeId: string): PostingResult {
  return reverseSource('SCRAP_TRADE', tradeId, new Date().toISOString());
}

// ── M-12 Phase 1 — Opening-Balances (settings → Ledger) — seit B1 EINGEFROREN ──────
//
// Früher: buchte settings.finance.opening_* (Cash/Bank/Benefit) als DR CASH/BANK/BENEFIT / CR OPENING_BALANCE_EQUITY
// auf den 01.01.2000 und drehte bei jeder Settings-Änderung die alte Buchung still um und buchte neu (über den
// Backfill-Knopf). Für die offizielle Buchhaltung ab 15.10.2026 ist das eine stille rückwirkende Änderung — und ein
// negativer Wert ergab eine unausgeglichene Buchung.
//
// B1 OPENING ACCOUNTING: die vorhandene Buchung vom 01.01.2000 bleibt unverändert stehen (sie ist Teil des
// Hauptbuchsaldos vor dem Stichtag). Diese Funktion bucht, storniert und ändert NICHTS mehr: stimmen Settings und
// Hauptbuch überein, ist nichts zu tun (false); weichen sie ab, weist sie ab (LEGACY_OPENING_FROZEN) — ohne Teilschritt.
// Den Stand am Stichtag erfasst der Owner als gezählten Stand unter Settings → Opening Balances
// (core/accounting/opening-accounting.ts); gebucht wird erst in B2 nach den Antworten des Buchhalters.
export const LEGACY_OPENING_FROZEN = 'LEGACY_OPENING_FROZEN';

export class LegacyOpeningFrozen extends Error {
  readonly code = LEGACY_OPENING_FROZEN;
  constructor(message: string) { super(message); this.name = 'LegacyOpeningFrozen'; }
}

export function postOpeningBalances(branchId?: string, _userId?: string): boolean {
  const bId = branchId ?? currentBranchId();
  const sourceId = `opening:${bId}`;
  const rows = query(
    `SELECT key, value FROM settings
       WHERE branch_id = ? AND key IN
         ('finance.opening_cash','finance.opening_bank','finance.opening_benefit')`,
    [bId]
  );
  const soll: Record<string, number> = { CASH: 0, BANK: 0, BENEFIT: 0 };
  for (const r of rows) {
    const v = Number(r.value);
    const acc = r.key === 'finance.opening_cash' ? 'CASH' : r.key === 'finance.opening_bank' ? 'BANK' : 'BENEFIT';
    soll[acc] = Number.isFinite(v) ? Math.round(v * 1000) : Number.NaN;
  }
  const netRows = query(
    `SELECT account, COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN CAST(ROUND(amount * 1000) AS INTEGER) ELSE -CAST(ROUND(amount * 1000) AS INTEGER) END), 0) AS net
       FROM ledger_entries
      WHERE branch_id = ? AND source_module = 'OPENING_BALANCE' AND source_id = ?
        AND account IN ('CASH','BANK','BENEFIT')
      GROUP BY account`,
    [bId, sourceId]
  );
  const ist: Record<string, number> = { CASH: 0, BANK: 0, BENEFIT: 0 };
  for (const r of netRows) ist[String(r.account)] = Number(r.net) || 0;
  const abweichend = (['CASH', 'BANK', 'BENEFIT'] as const).filter((a) => soll[a] !== ist[a]);
  if (abweichend.length === 0) return false; // unverändert → nichts zu tun
  throw new LegacyOpeningFrozen(
    `the settings opening (${abweichend.join(', ')}) differs from the opening booked on 01.01.2000 — it is no longer booked or rebooked; `
    + 'record the counted balance as of the cutoff under Settings → Opening Balances (nothing was changed)'
  );
}
