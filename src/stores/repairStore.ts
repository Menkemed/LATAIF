import { create } from 'zustand';
// CENTRAL-C3A — der durable Nummerngeber. `getNextNumber` rechnete ueber den Bestand und gab
// die Nummer einer geloeschten Zeile erneut aus.
import { ensureLegacySequence, legacySpec } from '@/core/db/legacy-sequences';
import type { SqlDb } from '@/core/sync/apply-change';
import { v4 as uuid } from 'uuid';
import type { Repair, RepairStatus, RepairLine, RepairLineStatus, RepairWorkType } from '@/core/models/types';
import { newRepairHeaderCostIssue, repairCostParts } from '@/core/repairs/repair-cost';
import { decideRepairType, type RepairTypeDecision } from '@/core/repairs/repair-type-rule';
import {
  assertCostCorrectionOpen, assertRepairCostUnsettled, hasOwnWork, ownRepairCapitalized, repairBookedCosts, ownWorkBookedAt, repairCostCategory, repairHeaderCostsBooked, reverseOwnWork,
  shiftOwnRepairCost, syncOwnWork, syncRepairHeaderCosts, repairCapitalizes,
  repairHeaderFeeKeptInDb, repairHeaderFeeWorkshop, changeRepairLineCostDateInHouse, type RepairCostDateChanged,
} from '@/core/repairs/repair-cost-booking';
import { assertRepairCostDay, lineCostDayFor, newLineCostDay, REPAIR_COST_DATE_REQUIRED } from '@/core/repairs/repair-cost-date';
import { canonicalRepairStatus, REPAIR_CUSTOMER_PAID_FROM, REPAIR_TAX_SCHEMES } from '@/core/models/types';
// CENTRAL-UI-PARITY R5C — die Regel „abrechenbar" und der Rechnungsvermerk: EINE Quelle für
// Liste, Detailseite und Fernbefehl.
import {
  RepairActionRejected, repairInvoiceBlocker, repairInvoiceDate, repairInvoiceNotes, repairPickupTimestamp,
  type RepairInvoiceOptions,
  type RepairCreatePlan,
} from '@/core/repairs/repair-rules';
import { reopenRepairTargets, repairTransitionFacts } from '@/core/repairs/repair-status-flow';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId, getNextDocumentNumber } from '@/core/db/helpers';
import { eventBus } from '@/core/events/event-bus';
import { formatRepairLineNumber } from '@/core/repairs/line-numbering';
import { trackInsert, trackUpdate, trackDelete, trackStatusChange } from '@/core/sync/track';
import { deleteExpensePaymentsTracked } from '@/core/finance/expense-payment-delete';
import { trackChange } from '@/core/sync/sync-service';   // sync-only (kein Audit) — deleteRepair-Cascade (Gold-Buckets + repair_lines)
import { trackProductRow } from '@/core/lots/lot-queries';
import { assertGoldPayablesRemovable } from '@/core/gold/gold-settle';
import { useInvoiceStore } from '@/stores/invoiceStore';
import {
  postRepairPayment,
  postExpense,
  postExpensePayment,
  postExpenseCancelled,
  reverseSource,
  hasLedgerEntries,
  hasReversalFor,
} from '@/core/ledger/posting';
import { ledgerPostOrLog } from '@/core/ledger/posting';
import { expenseHasActiveCreditSettlement, SUPPLIER_CREDIT_LOCK_MESSAGE } from '@/core/finance/expenseSettlement';
import type { Expense } from '@/core/models/types';
import { bookCardFee, reverseCardFees } from '@/core/finance/card-fee-booking';
import { assertCardFeeConfigured, normalizeCardBrand } from '@/core/finance/card-fees';
// CENTRAL-UI-PARITY — auf einem Rechner ohne Datenbank holt derselbe Aufruf den Stand vom Primary.
import { hydrateFromPrimary } from '@/core/data/primary-source';
import { stonesOrThrow } from '@/core/products/stones';
import { businessTimestamp, isBusinessDate } from '@/core/utils/business-date';
// CENTRAL-UI-PARITY R1 — der Ausweis der Leseanfrage reist als Parameter, nicht als globaler
// Zustand: am Primary aus der eigenen Sitzung, aus der Ferne aus dem geprueften Absender.
import { localReadContext, type BusinessReadContext } from '@/core/data/read-context';

// ZIEL.md §3a — Posting-Service ist der einzige Schreibpfad für Finanzbuchungen.
function safePost(label: string, fn: () => void): void {
  ledgerPostOrLog(label, fn);   // RELEASE B — in einer Transaktion weiterreichen
}

// ── SSOT: Repair-Kundenzahlung ↔ Ledger (Slice 4 / v0.7.26) ──────────────────
// Bindet das Formular-Feld `customer_paid_from` (cash/bank/card/benefit) als
// VOLLE Zahlung von `charge_to_customer` ans zentrale Ledger an — idempotent.
// Modell: gesetztes customerPaidFrom = "Kunde hat den vollen Charge per dieser
// Methode bezahlt" (binär; deckt sich mit der Analytics-Annahme).
//
// Idempotenz via gespeicherter sourceId (customer_payment_ledger_id):
//   • reverse, wenn die zuvor gebuchte Zahlung wegfällt oder sich (Betrag/Methode/
//     Brand) ändert — inkl. Karten-Gebühr.
//   • (re)post die gewünschte Zahlung, wenn neu oder geändert.
// Nicht gebucht (→ reverse-only) bei: scope OWN, charge<=0, kein customerPaidFrom,
// ODER invoiceId gesetzt (dann ist die Invoice SSOT für das Geld — verhindert
// Doppelzählung bei Repair→Invoice-Konvertierung).
//
// CR-Seite = REVENUE (kein VAT-Split — wie postRepairPayment bereits modelliert).
// Karten-Zahlung bucht zusätzlich bookCardFee('repair'); Banking nettet die Gebühr.
// prevBrand: der Karten-Brand VOR diesem Update (aus updateRepair-`before`-Snapshot).
// Noetig, weil customer_card_brand vom Formular-Update bereits ueberschrieben wird —
// sonst bliebe eine reine Brand-Aenderung (normal↔amex) unentdeckt und die Gebuehr
// (2,2% vs 2,5%) wuerde nicht neu gebucht.
function syncRepairCustomerPayment(repairId: string, prevBrand?: string | null): void {
  const db = getDatabase();
  let branchId: string; let userId: string;
  try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }
  try { userId = currentUserId(); } catch { userId = 'system'; }

  const rows = query(
    `SELECT customer_id, repair_number, repair_scope, invoice_id, charge_to_customer,
            customer_paid_from, customer_card_brand,
            customer_paid_amount, customer_payment_method, customer_payment_ledger_id
       FROM repairs WHERE id = ?`,
    [repairId]
  );
  if (!rows.length) return;
  const r = rows[0];

  const charge = Number(r.charge_to_customer) || 0;
  const paidFrom = (r.customer_paid_from as string | null) || null;
  const scope = (r.repair_scope as string | null) || null;
  const invoiceId = (r.invoice_id as string | null) || null;
  const VALID: readonly string[] = REPAIR_CUSTOMER_PAID_FROM;

  // Gewünschter (Soll-)Zustand:
  const eligible = !invoiceId && scope !== 'OWN' && charge > 0 && !!paidFrom && VALID.includes(paidFrom);
  const desiredAmount = eligible ? charge : 0;
  const desiredMethod = eligible ? (paidFrom as 'cash' | 'bank' | 'card' | 'benefit') : null;
  const desiredBrand = desiredMethod === 'card'
    ? normalizeCardBrand((r.customer_card_brand as string | null) || undefined)
    : null;

  // Gebuchter (Ist-)Zustand:
  const postedId = (r.customer_payment_ledger_id as string | null) || null;
  const postedAmount = Number(r.customer_paid_amount) || 0;
  const postedMethod = (r.customer_payment_method as string | null) || null;
  // Posted-Brand = der zuvor gebuchte Brand (prevBrand), NICHT die bereits ueberschriebene
  // Spalte. Fallback auf die Spalte, falls kein prevBrand uebergeben wurde.
  const postedBrand = normalizeCardBrand(
    (prevBrand !== undefined ? prevBrand : (r.customer_card_brand as string | null)) || undefined
  );

  const changed = !!postedId && (
    Math.abs(postedAmount - desiredAmount) > 0.0005 ||
    postedMethod !== desiredMethod ||
    (desiredMethod === 'card' && postedBrand !== desiredBrand)
  );
  const needReverse = !!postedId && (desiredAmount <= 0 || changed);
  const needPost = desiredAmount > 0 && (!postedId || changed);
  if (!needReverse && !needPost) return;

  const now = new Date().toISOString();
  const payDate = now.split('T')[0];

  if (needReverse && postedId) {
    safePost(`reverseRepairPayment(${postedId})`, () => {
      if (hasLedgerEntries('REPAIR_PAYMENT', postedId) && !hasReversalFor('REPAIR_PAYMENT', postedId)) {
        reverseSource('REPAIR_PAYMENT', postedId, now);
      }
    });
    if (postedMethod === 'card') reverseCardFees('repair', repairId);
    db.run(
      `UPDATE repairs SET customer_payment_ledger_id = NULL, customer_paid_amount = 0,
         customer_payment_status = 'UNPAID', updated_at = ? WHERE id = ?`,
      [now, repairId]
    );
    trackUpdate('repairs', repairId, { repairPaymentReversed: postedId });
  }

  if (needPost && desiredMethod) {
    const payId = uuid();
    safePost(`postRepairPayment(${payId})`, () => {
      if (hasLedgerEntries('REPAIR_PAYMENT', payId)) return;
      postRepairPayment({
        id: payId, repairId, amount: desiredAmount, method: desiredMethod,
        paidAt: payDate, customerId: (r.customer_id as string) || undefined,
      });
    });
    if (desiredMethod === 'card' && desiredBrand) {
      bookCardFee({
        branchId, userId, amount: desiredAmount, brand: desiredBrand,
        relatedModule: 'repair', relatedEntityId: repairId,
        label: (r.repair_number as string) || repairId.slice(0, 8), createdAt: now,
      });
    }
    const status = desiredAmount >= charge - 0.005 ? 'PAID' : 'PARTIALLY_PAID';
    db.run(
      `UPDATE repairs SET customer_payment_ledger_id = ?, customer_paid_amount = ?,
         customer_payment_method = ?, customer_payment_date = ?, customer_payment_status = ?,
         updated_at = ? WHERE id = ?`,
      [payId, desiredAmount, desiredMethod, payDate, status, now, repairId]
    );
    trackUpdate('repairs', repairId, { repairPaymentPosted: payId, amount: desiredAmount, method: desiredMethod });
  }

  saveDatabase();
}

/**
 * v0.8.123 — Würde dieses Speichern den Weg einer schon gebuchten Kundenzahlung ändern? Verglichen wird mit der
 * DATENBANK: nur ein Feld, das sich gegenüber der Zeile wirklich ändert (das Formular schickt alle Felder mit), und nur
 * gegen den gebuchten Weg (`customer_payment_method`). „None" (Zahlung entfernen) bleibt der bisherige Weg.
 */
export function repairBookedMethodChangeIssue(repairId: string, data: Partial<Repair>): { code: string; message: string } | null {
  if (data.customerPaidFrom === undefined && data.customerCardBrand === undefined) return null;
  const r = query(
    `SELECT customer_payment_ledger_id, customer_payment_method, customer_card_brand, customer_paid_from, invoice_id
       FROM repairs WHERE id = ?`, [repairId])[0];
  if (!r || !r.customer_payment_ledger_id || r.invoice_id) return null;
  const posted = String(r.customer_payment_method ?? '');
  if (!posted) return null;
  const neu = data.customerPaidFrom !== undefined ? (data.customerPaidFrom ?? null) : ((r.customer_paid_from as string | null) ?? null);
  const message = 'The customer payment of this repair is already booked — change its method with „Change method" (correction on the original day, reason required). Nothing was changed.';
  const feldGeaendert = data.customerPaidFrom !== undefined && (data.customerPaidFrom ?? null) !== ((r.customer_paid_from as string | null) ?? null);
  if (neu && feldGeaendert && neu !== posted) return { code: 'REPAIR_PAYMENT_METHOD_VIA_CHANGE_METHOD', message };
  if (neu === 'card' && posted === 'card' && data.customerCardBrand !== undefined) {
    const vorher = normalizeCardBrand((r.customer_card_brand as string | null) || undefined);
    if (normalizeCardBrand((data.customerCardBrand as string | null) || undefined) !== vorher) {
      return { code: 'REPAIR_PAYMENT_METHOD_VIA_CHANGE_METHOD', message };
    }
  }
  return null;
}

// Hybrid-Margin-Bug: Bei Hybrid fließen BEIDE Kostenarten ein — der interne Anteil
// (internalCost) und der externe Workshop-Anteil (estimatedCost). Bei pure
// internal/external wird der relevante Cost-Wert vom Form bereits in internalCost
// gespiegelt, deshalb reicht dort internalCost allein.
//
// Plan repair-multi-supplier: optionaler `lineTotal`-Param erfasst die SUM aller
// OPEN repair_lines.cost_amount fuer Multi-Line-Repairs. Wenn >0, ersetzt er
// die Legacy-estimatedCost-Logik. Call-Sites die noch ohne Lines arbeiten
// (Default=0) verhalten sich rueckwaerts-kompatibel.
export function computeRepairTotalCost(
  r: Pick<Repair, 'repairType' | 'internalCost' | 'estimatedCost'> & { workshopSupplierId?: string | null },
  lineTotal = 0,
  opts?: { headerFeeKept?: boolean },
): number {
  // POST-PARITY PP-13/PP-14 — EINE Ableitung für Marge, Einstand eigener Ware und Rechnungseinstand
  // (`repairCostParts`): eigene Arbeit (bei „external" ist internalCost der Spiegel), jede offene Zeile,
  // ohne Zeilen die Gebühr einer verknüpften Werkstatt. Jeder Teil ist genau eine Ausgabe.
  return repairCostParts(r, lineTotal, opts).total;
}

/** Die Gesamtkosten aus der Datenbank: offene Zeilen und die neben ihnen weiter geltende Altgebühr. */
export function repairTotalCostInHouse(
  r: Pick<Repair, 'id' | 'repairType' | 'internalCost' | 'estimatedCost'> & { workshopSupplierId?: string | null },
): number {
  let headerFeeKept = false;
  try { headerFeeKept = repairHeaderFeeKeptInDb(r.id); } catch { /* ohne Datenbank: wie sumOpenRepairLineCosts */ }
  return computeRepairTotalCost(r, sumOpenRepairLineCosts(r.id), { headerFeeKept });
}

// Helper fuer das Multi-Line-Total — wird sowohl in Store-internen Aufrufen
// als auch von externen Konsumenten (ProductDetail, RepairDetail) genutzt.
/**
 * REPAIR-TYPE FINAL CORRECTION — die gespeicherte Art nach einer Änderung der Arbeit (`decideRepairType`): die Fakten
 * aus der Zeile, den offenen ARBEITSzeilen (ohne Material) und dem Protokoll („je auf Sent to workshop").
 */
function repairTypeDecisionFor(
  repairId: string, workLines: ReadonlyArray<{ supplierId?: string | null }>, openLineTotal: number,
  workshopSupplierId: string | null, assignedWorkshopSupplierId: string | null, headerFeeKept: boolean,
): RepairTypeDecision {
  const r = query(`SELECT repair_type, repair_scope, status, return_from_status, invoice_id, internal_cost, estimated_cost,
      planned_workshop_supplier_id FROM repairs WHERE id = ?`, [repairId])[0] ?? {};
  const warDort = query(`SELECT 1 AS x FROM audit_log WHERE entity_type = 'repairs' AND entity_id = ? AND field_name = 'status'
      AND new_value = 'sent_to_workshop' LIMIT 1`, [repairId]).length > 0;
  // REPAIR COST FINAL SAFETY — der Nachweis eines Spiegels: der letzte Protokolleintrag der Anlage bzw. seine Löschung.
  const spiegel = query(`SELECT new_value AS v FROM audit_log WHERE entity_type = 'repairs' AND entity_id = ? AND field_name = 'internalCostMirrored'
      ORDER BY rowid DESC LIMIT 1`, [repairId])[0]?.v;
  return decideRepairType({
    currentType: r.repair_type as string | null, scope: r.repair_scope as string | null, status: r.status as string | null,
    returnFromStatus: r.return_from_status as string | null, invoiceId: r.invoice_id as string | null,
    internalCost: Number(r.internal_cost) || 0, estimatedCost: r.estimated_cost === null || r.estimated_cost === undefined ? null : Number(r.estimated_cost),
    workshopSupplierId, plannedWorkshopSupplierId: (r.planned_workshop_supplier_id as string | null) ?? null,
    assignedWorkshopSupplierId, headerFeeKept,
    workLines, openLineTotal, everSentToWorkshop: warDort,
    mirroredAmount: spiegel === undefined || spiegel === null ? null : Number(spiegel),
  });
}

/**
 * Der Spiegel in `internal_cost` (`decideRepairType.mirror`): schreiben und protokollieren — in DERSELBEN Klammer.
 * Antwort: ob sich `internal_cost` geändert hat (dann folgt nach „ready" die Kopfbuchung, s. Aufrufer).
 */
function applyRepairMirror(repairId: string, d: RepairTypeDecision, now: string): boolean {
  if (!d.mirror || d.internalCost === undefined) return false;
  const vorher = Number(query('SELECT internal_cost AS c FROM repairs WHERE id = ?', [repairId])[0]?.c) || 0;
  const geaendert = Math.abs(vorher - d.internalCost) > 0.0005;
  if (geaendert) getDatabase().run('UPDATE repairs SET internal_cost = ?, updated_at = ? WHERE id = ?', [d.internalCost, now, repairId]);
  trackUpdate('repairs', repairId, { internalCost: d.internalCost, internalCostMirror: d.mirror, internalCostMirrored: 0 });
  return geaendert;
}

/**
 * Solange die Altgebühr im Kopf gilt, ersetzt sie nur eine Arbeitszeile DIESER Werkstatt. Eine Arbeitszeile einer anderen
 * Werkstatt (Ersatz oder Zusatzarbeit?) lässt sich nicht sicher zuordnen: nichts raten. Material ist keine Arbeit und
 * bleibt zugelassen, auch vom selben Lieferanten (`headerFeeMaterialDetails`).
 */
function assertHeaderFeeLine(feeWorkshop: string | null, supplierId?: string | null, materialKind?: string | null): void {
  if (!feeWorkshop || !supplierId || supplierId === feeWorkshop) return;
  if (!materialKind || materialKind === 'labor') {
    throw new RepairActionRejected('REPAIR_HEADER_FEE_OPEN',
      'this repair still carries the workshop fee in its header — add that workshop\'s work line first, it replaces the fee');
  }
}

/**
 * REPAIR COST FINAL CLOSURE — das Zeichen `headerFeeSeparate` setzt nur das Haus: Material derselben Werkstatt NEBEN der
 * geltenden Altgebühr bekommt es, jede andere Zeile nicht (auch wenn es von außen mitgeschickt würde).
 */
function headerFeeMaterialDetails(
  details: RepairLine['materialDetails'], feeWorkshop: string | null, supplierId?: string | null, materialKind?: string | null,
): RepairLine['materialDetails'] {
  const { headerFeeSeparate: _ignoriert, ...rest } = details ?? {};
  const material = !!materialKind && materialKind !== 'labor';
  if (material && !!feeWorkshop && supplierId === feeWorkshop) return { ...rest, headerFeeSeparate: true };
  return details ? rest : details;
}

/** Ein Konflikt (Kosten, Status, abgerechnet) wird nicht still übergangen: er steht im Protokoll der Reparatur. */
function auditKeptRepairType(repairId: string, d: RepairTypeDecision): void {
  if (d.kept && d.kept !== 'HYBRID_KEPT') trackUpdate('repairs', repairId, { repairTypeKept: d.kept, repairTypeTarget: d.target });
}

export function sumOpenRepairLineCosts(repairId: string): number {
  try {
    const rows = query(
      `SELECT COALESCE(SUM(cost_amount), 0) AS total
         FROM repair_lines WHERE repair_id = ? AND status = 'OPEN'`,
      [repairId]
    );
    return (rows[0]?.total as number) || 0;
  } catch { return 0; }
}

// Plan §Repair §Workshop-as-Supplier — Late-Bind Reconciliation:
// Wenn der Workshop-Supplier auf einem External/Hybrid-Repair erst NACH dem READY-
// Uebergang per Edit gesetzt wird, hat die existierende RepairCosts-Expense
// supplier_id=NULL und (sofern bereits Ledger-Eintraege vorhanden) eine A/P-Buchung
// ohne Counterparty. Damit erscheint das Payable nicht im Supplier-Dashboard und
// supplierBalance() liefert 0.
//
// Diese Funktion zieht alles nach:
//   1. expenses.supplier_id wird gesetzt (+ optional Description angereichert).
//   2. Falls noch keine Ledger-Eintraege existieren -> postExpense laeuft frisch
//      mit Supplier-Counterparty.
//   3. Falls bereits Eintraege existieren (z.B. via Backfill) und noch nicht
//      reversed -> reverseSource + postExpense erneut mit korrektem Counterparty.
//   4. Existierende expense_payments (Teil/Vollzahlungen) werden analog re-posted,
//      damit auch die A/P-DEBIT-Seite den richtigen Supplier traegt.
//
// Limitation: reverseSource laesst nur EINEN Reversal pro Source zu. Mehrfache
// Supplier-Wechsel nach diesem Reconcile sind nicht abgedeckt — fuer den vom User
// gemeldeten Fall (NULL -> Supplier) reicht das. Multi-Step waere ein eigener Slice.
/**
 * v0.8.100 — das Geldkonto für die Umbuchung einer Ausgabenzahlung: das Konto der LEBENDEN Originalbuchung (eine Umbuchung
 * ändert nie Kasse/Bank/Benefit); ohne Buchung der bekannte Weg der Zeile; sonst `undefined` (nichts buchen, melden).
 */
export function expensePaymentRehomeMethod(paymentId: string, rowMethod: unknown): 'cash' | 'bank' | 'benefit' | undefined {
  const m = String(rowMethod ?? '');
  const live = query(
    `SELECT le.account FROM ledger_entries le WHERE le.source_module = 'EXPENSE_PAYMENT' AND le.source_id = ? AND le.direction = 'CREDIT'
       AND le.reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses_entry_id = le.id) LIMIT 1`,
    [paymentId],
  )[0];
  const ausKonto: Record<string, 'cash' | 'bank' | 'benefit'> = { CASH: 'cash', BANK: 'bank', BENEFIT: 'benefit' };
  if (live) return ausKonto[String(live.account)];
  return m === 'cash' || m === 'bank' || m === 'benefit' ? m : undefined;
}

function reconcileRepairSupplier(repairId: string, supplierId: string): void {
  const db = getDatabase();
  const now = new Date().toISOString();

  const expRows = query(
    `SELECT * FROM expenses WHERE related_module = 'repair' AND related_entity_id = ? AND status != 'CANCELLED'`,
    [repairId]
  );
  if (expRows.length === 0) return;

  const expRow = expRows[0];
  const expenseId = expRow.id as string;
  const previousSupplierId = (expRow.supplier_id as string | null) || null;
  if (previousSupplierId === supplierId) return;

  // Slice-A-Invariante: traegt die Expense eine aktive Credit-Einloesung (suppliergebunden),
  // darf ihr Supplier NICHT umgehaengt werden — harter Block VOR jedem Write (kein Re-Home des
  // Credit-Ledgers auf eine andere Supplier-Identitaet). In der Praxis nur NULL->B erreichbar
  // (NULL-Supplier-Expense kann keinen Credit haben), aber defensiv korrekt.
  if (expenseHasActiveCreditSettlement(expenseId)) {
    throw new Error(SUPPLIER_CREDIT_LOCK_MESSAGE);
  }

  // Description optional anreichern (nur wenn noch keine " · ..."-Sektion drin).
  let description = (expRow.description as string | null) || '';
  const sNameRow = query('SELECT name FROM suppliers WHERE id = ?', [supplierId]);
  const supplierName = sNameRow.length > 0 ? (sNameRow[0].name as string) : '';
  if (supplierName && !description.includes(supplierName)) {
    description = description.replace(/\s+·\s+.*$/, '') + ' · ' + supplierName;
  }

  db.run(
    `UPDATE expenses SET supplier_id = ?, description = ? WHERE id = ?`,
    [supplierId, description, expenseId]
  );
  saveDatabase();
  trackUpdate('expenses', expenseId, { supplierId, description });

  // Ledger neu ausrichten.
  const expense: Expense = {
    id: expenseId,
    expenseNumber: expRow.expense_number as string,
    branchId: expRow.branch_id as string,
    category: (expRow.category as Expense['category']) || 'RepairCosts',
    amount: Number(expRow.amount || 0),
    paidAmount: Number(expRow.paid_amount || 0),
    paymentMethod: (expRow.payment_method as 'cash' | 'bank') || 'bank',
    expenseDate: expRow.expense_date as string,
    description,
    relatedModule: 'repair',
    relatedEntityId: repairId,
    supplierId,
    status: (expRow.status as Expense['status']) || 'PENDING',
    createdAt: expRow.created_at as string,
  };

  safePost(`reconcileRepairSupplier:expense(${expenseId})`, () => {
    if (hasLedgerEntries('EXPENSE', expenseId) && !hasReversalFor('EXPENSE', expenseId)) {
      reverseSource('EXPENSE', expenseId, now);
    }
    postExpense(expense);
  });

  // Bestehende expense_payments mit umhaengen.
  const paymentRows = query(
    `SELECT * FROM expense_payments WHERE expense_id = ? ORDER BY created_at ASC`,
    [expenseId]
  );
  for (const pRow of paymentRows) {
    const payId = pRow.id as string;
    const payAmt = Number(pRow.amount || 0);
    if (payAmt <= 0) continue;
    const payMethod = String(pRow.method ?? '');
    // Credit-Einloesungen werden NIE auf einen anderen Supplier umgehaengt: eine AKTIVE
    // Credit-Einloesung wurde oben bereits per Block abgefangen; eine reversierte/inaktive
    // Credit-Row darf nicht ueber den Cash-Poster neu gebucht werden (postExpensePayment
    // wirft bei method='credit'). Cash/Bank/Benefit-Re-Home bleibt unveraendert.
    if (payMethod === 'credit') continue;
    // v0.8.100 — eine Umbuchung ändert nie das Geldkonto: es zählt das Konto der LEBENDEN Originalbuchung (vorher wurde eine
    // Zeile ohne/mit unbekannter Zahlart still auf Bank umgebucht, auch wenn sie als Kasse nachgebucht war). Ohne Buchung der
    // bekannte Weg der Zeile; ist keiner bekannt, wird nichts gebucht (gemeldet).
    const cashMethod = expensePaymentRehomeMethod(payId, payMethod);
    if (!cashMethod) {
      console.warn(`[reconcileRepairSupplier] payment ${payId}: money account unknown ("${payMethod}") — not moved, nothing was booked`);
      continue;
    }
    safePost(`reconcileRepairSupplier:payment(${payId})`, () => {
      if (hasLedgerEntries('EXPENSE_PAYMENT', payId) && !hasReversalFor('EXPENSE_PAYMENT', payId)) {
        reverseSource('EXPENSE_PAYMENT', payId, now);
      }
      postExpensePayment(
        {
          id: payId,
          expenseId,
          amount: payAmt,
          method: cashMethod,
          paidAt: pRow.paid_at as string,
          createdAt: (pRow.created_at as string) || now,
          note: (pRow.note as string | null) || undefined,
        },
        supplierId
      );
    });
  }

  eventBus.emit('repair.supplier_linked' as any, 'repair', repairId, {
    supplierId, expenseId,
  });
}

// Plan §Repair §Own-Item: Sentinel-Customer pro Branch, der intern alle Own-Item-
// Repairs als customer_id-FK trägt. Wird in keinem UI-Customer-View gelistet
// (customerStore filtert sys-* heraus). Damit bleiben FK-Constraints sauber, ohne
// dass der User je einen "Own Shop"-Fake-Client sieht.
export function getOrCreateOwnShopCustomerId(branchId: string): string {
  const db = getDatabase();
  const id = `sys-own-shop-${branchId}`;
  const existing = query('SELECT id FROM customers WHERE id = ?', [id]);
  if (existing.length === 0) {
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO customers (id, branch_id, first_name, last_name, country, language,
        vip_level, preferences, customer_type, sales_stage,
        total_revenue, total_profit, purchase_count, notes, created_at, updated_at)
       VALUES (?, ?, 'Own', 'Shop', 'BH', 'en', 0, '[]', 'SYSTEM', 'lead', 0, 0, 0,
               'Internal sentinel — never shown in UI.', ?, ?)`,
      [id, branchId, now, now]
    );
    trackInsert('customers', id, { customerType: 'SYSTEM' });   // RELEASE B — vorher ungetrackt (B2-G1.0 E2)
    saveDatabase();
  }
  return id;
}

// Plan §Repair §Service-Invoice: Lazy-seeded "Repair Service"-Kategorie + ein
// virtuelles Service-Produkt pro Branch. Wird beim Convert-to-Invoice als Line-Item
// genutzt — Repairs sollen nicht wie Lager-Produkte gebucht werden.
// Idempotent: erster Aufruf erzeugt, alle weiteren liefern die ID.
export function getOrCreateRepairServiceProductId(branchId: string): string {
  const db = getDatabase();
  const now = new Date().toISOString();
  // 1. Spezial-Kategorie sicherstellen (eine pro Branch).
  const catId = `cat-repair-service-${branchId}`;
  const catExists = query('SELECT id FROM categories WHERE id = ?', [catId]);
  if (catExists.length === 0) {
    db.run(
      `INSERT INTO categories (id, branch_id, name, icon, color, attributes, scope_options, condition_options, active, sort_order, created_at, updated_at)
       VALUES (?, ?, 'Repair Service', 'Wrench', '#0EA5C5', '[]', '[]', '[]', 1, 99, ?, ?)`,
      [catId, branchId, now, now]
    );
  }
  // 2. Service-Produkt sicherstellen.
  const prodId = `svc-repair-${branchId}`;
  const prodExists = query('SELECT id FROM products WHERE id = ?', [prodId]);
  if (prodExists.length === 0) {
    db.run(
      `INSERT INTO products (id, branch_id, category_id, brand, name, sku, condition, scope_of_delivery,
        purchase_date, purchase_price, purchase_currency, stock_status, tax_scheme, expected_margin, days_in_stock,
        supplier_name, notes, images, attributes, source_type, created_at, updated_at, created_by)
       VALUES (?, ?, ?, '', 'Repair Service', NULL, '', '[]', NULL, 0, 'BHD', 'in_stock', 'VAT_10', NULL, 0,
               NULL, 'Internal service item — used for Repair invoices.', '[]', '{}', 'OWN', ?, ?, NULL)`,
      [prodId, branchId, catId, now, now]
    );
    trackProductRow(prodId);   // RELEASE B — Systemartikel vorher ungetrackt (categories ist keine Sync-Tabelle)
  }
  saveDatabase();
  return prodId;
}

/** Ab diesen Stufen ist eine Kostenzeile mit Betrag gebucht (Werkstatt = Ausgabe, im Haus = Eigenleistung). */
const REPAIR_COMMITTING_STAGES: readonly string[] = ['IN_PROGRESS', 'SENT_TO_WORKSHOP', 'READY', 'DELIVERED'];

// Plan repair-multi-supplier — Stage-based Commit:
// Postet fuer jede OPEN Line ohne Expense_id eine neue Expense + Ledger-Eintrag.
// Wird beim IN_PROGRESS/SENT_TO_WORKSHOP-Uebergang ausgefuehrt sowie wenn nach
// diesen Stages weitere Lines hinzugefuegt werden. Idempotent: ueberspringt
// Lines die bereits einen expense_id haben.
function commitRepairLineExpenses(repairId: string): void {
  const db = getDatabase();
  const now = new Date().toISOString();
  // Repair-Header laden fuer Description + Repair-Number
  const repairRows = query(
    `SELECT id, branch_id, repair_number, internal_paid_from, repair_scope FROM repairs WHERE id = ?`,
    [repairId]
  );
  if (repairRows.length === 0) return;
  const repair = repairRows[0];
  const repairNumber = repair.repair_number as string;
  const internalPaidFrom = repair.internal_paid_from as string | null;
  // POST-PARITY PP-13 — an eigener Ware ist die Werkstattschuld kapitalisiert (Soll INVENTORY), sonst Aufwand.
  const category = repairCostCategory(repair.repair_scope as string | null, repairId);
  const scope = (repair.repair_scope as string | null) ?? 'CUSTOMER';
  let branchId: string, userId: string;
  try { branchId = currentBranchId(); userId = currentUserId(); }
  catch { branchId = (repair.branch_id as string) || 'branch-main'; userId = 'user-owner'; }

  // OPEN-Lines mit Supplier ohne Expense
  const lineRows = query(
    `SELECT id, position, supplier_id, work_type, description, cost_amount, cost_date
       FROM repair_lines
       WHERE repair_id = ? AND status = 'OPEN' AND expense_id IS NULL
         AND cost_amount > 0
       ORDER BY position`,
    [repairId]
  );
  if (lineRows.length === 0) return;
  // Owner 12.11.2026 — jede Zeile bucht an IHREM Kostendatum (Altbestand ohne Datum: heute, wie bisher). VOR dem ersten
  // Schreiben geprüft: liegt ein Kostendatum inzwischen in einer geschlossenen Periode, wird nichts gebucht.
  for (const lr of lineRows) {
    // Eine Zeile im Haus, deren Eigenleistung schon in voller Höhe gebucht ist, bucht hier nichts (syncOwnWork ist dann
    // ein Nichts-tun) — ihr Kostendatum darf deshalb auch nichts sperren. Vorher wies eine längst gebuchte Zeile in einem
    // inzwischen geschlossenen Quartal jede weitere Zeile und „Sent to workshop" ab.
    if (!lr.supplier_id && ownWorkBookedAt(lr.id as string, (lr.cost_amount as number) || 0)) continue;
    if (lr.cost_date) assertRepairCostDay(lr.cost_date, (repair.branch_id as string) || '', Date.parse(now), `The cost date of line ${formatRepairLineNumber(repairNumber, (lr.position as number) || 0)}`);
  }

  for (const lr of lineRows) {
    const lineId = lr.id as string;
    const position = (lr.position as number) || 0;
    // POST-PARITY PP-13/PP-14 — JEDE Kostenzeile wirkt genau einmal: mit Werkstatt eine Ausgabe (A/P an sie);
    // im Haus („own labor / own stock … no A/P booking") KEINE Verbindlichkeit und kein Geldfluss, sondern
    // aktivierte Eigenleistung — Soll INVENTORY (eigene Ware) bzw. COGS (Kundenware) / Haben EXPENSES_OPERATING.
    const supplierId = (lr.supplier_id as string | null) || null;
    const workType = (lr.work_type as string) || 'service';
    const description = (lr.description as string) || '';
    const cost = (lr.cost_amount as number) || 0;
    const kostenTag = (lr.cost_date as string | null) || now.split('T')[0];
    if (cost <= 0) continue;
    if (!supplierId) { syncOwnWork(lineId, repairId, scope, cost, now, kostenTag); continue; }

    const expenseId = uuid();
    const expenseNumber = getNextDocumentNumber('EXP');
    const method = (internalPaidFrom as 'cash' | 'bank' | 'benefit' | null) || 'bank';
    const expStatus = 'PENDING' as const;
    const paidAmount = 0;

    // Supplier-Label fuer Description
    let supplierLabel = '';
    try {
      const sRow = supplierId ? query(`SELECT name FROM suppliers WHERE id = ?`, [supplierId]) : [];
      if (sRow.length > 0) supplierLabel = ' · ' + (sRow[0].name as string);
    } catch { /* */ }

    // v0.1.48 — Sub-Number REP-000023-L1 statt nur REP-000023 fuer Audit-Klarheit
    const lineLabel = formatRepairLineNumber(repairNumber, position);
    const desc = `${lineLabel} · ${workType}${description ? ' · ' + description : ''}${supplierLabel}`;
    db.run(
      `INSERT INTO expenses (id, branch_id, expense_number, category, amount, paid_amount, payment_method,
         expense_date, description, related_module, related_entity_id, supplier_id, status, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'repair', ?, ?, ?, ?, ?)`,
      [expenseId, branchId, expenseNumber, category, cost, paidAmount, method,
       kostenTag, desc, repairId, supplierId, expStatus, now, userId]
    );
    trackInsert('expenses', expenseId, {
      category, amount: cost, repairId, repairLineId: lineId,
      supplierId, status: expStatus,
    });

    // Line ↔ Expense linken
    db.run(
      `UPDATE repair_lines SET expense_id = ?, updated_at = ? WHERE id = ?`,
      [expenseId, now, lineId]
    );
    trackUpdate('repair_lines', lineId, { expenseId });

    // Ledger-Post (idempotent via hasLedgerEntries-Guard)
    const expenseRecord: Expense = {
      id: expenseId, expenseNumber, branchId, category,
      amount: cost, paidAmount, paymentMethod: method,
      expenseDate: kostenTag, description: desc,
      relatedModule: 'repair', relatedEntityId: repairId,
      supplierId: supplierId ?? undefined, status: expStatus, createdAt: now,
    };
    safePost(`postExpense(${expenseId}) [repair-line-commit]`, () => {
      if (hasLedgerEntries('EXPENSE', expenseId)) return;
      postExpense(expenseRecord);
    });
  }
  saveDatabase();
}

interface RepairStore {
  repairs: Repair[];
  repairLines: RepairLine[];      // Plan repair-multi-supplier — alle Lines aller Repairs (geladen via loadRepairLines)
  loading: boolean;
  loadRepairs: () => void;
  loadRepairLines: () => void;
  getRepair: (id: string) => Repair | undefined;
  getRepairLines: (repairId: string) => RepairLine[];
  /** `internalCostMirrored`: der Betrag, den die Anlage nachweislich selbst gespiegelt hat (`repair-rules`). */
  createRepair: (data: RepairCreatePlan) => Repair;
  updateRepair: (id: string, data: Partial<Repair>) => void;
  /** REPAIR-PICKUP-DATE — `opts.pickedUpDate` (JJJJ-MM-TT) nur bei „picked_up": der tatsächliche Abholtag. */
  updateStatus: (id: string, status: RepairStatus, opts?: { pickedUpDate?: string }) => void;
  /** REPAIR-REOPEN — eine zurückgegebene Reparatur auf eine zulässige Stufe zurück (`reopenRepairTargets`). */
  reopenRepair: (id: string, target: RepairStatus) => void;
  deleteRepair: (id: string) => void;
  getNextRepairNumber: () => string;
  generateVoucherCode: () => string;
  // Plan repair-multi-supplier — Line-CRUD
  addRepairLine: (repairId: string, data: Partial<RepairLine>) => RepairLine;
  updateRepairLine: (lineId: string, data: Partial<RepairLine>) => void;
  cancelRepairLine: (lineId: string, notes?: string) => void;
  /** Owner 12.11.2026 — „Edit Cost Date": das Kostendatum einer Zeile ändern (Pflichtgrund), auch nach Zahlung. */
  changeRepairLineCostDate: (lineId: string, costDate: string, reason: string) => RepairCostDateChanged;
  /** `assignedWorkshopSupplierId`: die Werkstatt im Kopf vor der ERSTEN Zeile (Gebühr/Altbestand) — nur `addRepairLine`. */
  recomputeRepairAggregates: (repairId: string, opts?: { assignedWorkshopSupplierId?: string | null; headerFeeWorkshopSupplierId?: string | null }) => void;
  // User-Spec §Repair Bulk-Invoice: mehrere READY-Repairs eines Customers in
  // EINE gemeinsame Multi-Line-Invoice. Validiert atomisch: alle ready, kein
  // invoiceId, alle gleicher Customer, charge>0. Linkt invoiceId auf jedem Repair.
  // R5C — auch der Einzelweg der Detailseite (mit Steuer- und Nummernwahl) laeuft hier.
  createCombinedRepairInvoice: (repairIds: string[], opts?: RepairInvoiceOptions) => { invoiceId: string };
}

function rowToRepairLine(row: Record<string, unknown>): RepairLine {
  let matDetails: import('@/core/models/types').MaterialDetails | undefined;
  try {
    const raw = row.material_details as string | null;
    if (raw) matDetails = JSON.parse(raw);
  } catch { /* */ }
  return {
    id: row.id as string,
    branchId: row.branch_id as string,
    repairId: row.repair_id as string,
    position: (row.position as number) || 1,
    supplierId: (row.supplier_id as string) || undefined,
    workType: (row.work_type as RepairWorkType) || undefined,
    description: (row.description as string) || undefined,
    costAmount: (row.cost_amount as number) || 0,
    expenseId: (row.expense_id as string) || undefined,
    status: ((row.status as string) || 'OPEN') as RepairLineStatus,
    dueDate: (row.due_date as string) || undefined,
    notes: (row.notes as string) || undefined,
    materialKind: (row.material_kind as RepairLine['materialKind']) || undefined,
    materialDetails: matDetails,
    costDate: (row.cost_date as string) || undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

// Reichert Lines mit Live-Payment-Daten aus der verlinkten expense an.
function enrichLineWithExpense(line: RepairLine): RepairLine {
  if (!line.expenseId) return line;
  try {
    const rows = query(
      `SELECT amount, paid_amount, status, expense_date FROM expenses WHERE id = ?`,
      [line.expenseId]
    );
    if (rows.length === 0) return line;
    const paidAmount = (rows[0].paid_amount as number) || 0;
    const amount = (rows[0].amount as number) || 0;
    const status = rows[0].status as string;
    let paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' = 'UNPAID';
    if (status === 'PAID' || paidAmount >= amount - 0.0001) paymentStatus = 'PAID';
    else if (paidAmount > 0) paymentStatus = 'PARTIALLY_PAID';
    // Owner 12.11.2026 — Altbestand ohne eigenes Kostendatum: der Tag der gebuchten Ausgabe.
    const costDate = line.costDate ?? (((rows[0].expense_date as string) || '').slice(0, 10) || undefined);
    return { ...line, paidAmount, paymentStatus, costDate };
  } catch { return line; }
}

function rowToRepair(row: Record<string, unknown>): Repair {
  let itemAttrs: Record<string, string | number | boolean> = {};
  try { itemAttrs = JSON.parse((row.item_attributes as string) || '{}'); } catch { /* */ }
  return {
    // R4C — die Fassung reist mit; ohne sie kann ein Auftrag nicht sagen, WORAUF er sich bezieht.
    revision: row.revision === undefined || row.revision === null ? undefined : Number(row.revision),
    id: row.id as string,
    repairNumber: row.repair_number as string,
    repairScope: ((row.repair_scope as string) === 'OWN' ? 'OWN' : 'CUSTOMER') as 'CUSTOMER' | 'OWN',
    customerId: row.customer_id as string,
    productId: row.product_id as string | undefined,
    lotId: (row.lot_id as string | null) || undefined,
    itemCategoryId: (row.item_category_id as string | null) || undefined,
    itemAttributes: itemAttrs,
    taxScheme: ((row.tax_scheme as string | null) === 'ZERO' ? 'ZERO' : 'VAT_10') as 'ZERO' | 'VAT_10',
    itemBrand: row.item_brand as string | undefined,
    itemModel: row.item_model as string | undefined,
    itemReference: row.item_reference as string | undefined,
    itemSerial: row.item_serial as string | undefined,
    itemDescription: row.item_description as string | undefined,
    issueDescription: row.issue_description as string,
    diagnosis: row.diagnosis as string | undefined,
    repairType: (row.repair_type as Repair['repairType']) || 'internal',
    externalVendor: row.external_vendor as string | undefined,
    workshopSupplierId: (row.workshop_supplier_id as string) || undefined,
    plannedWorkshopSupplierId: (row.planned_workshop_supplier_id as string | null) || undefined,
    plannedWorkType: (row.planned_work_type as RepairWorkType | null) || undefined,
    estimatedCost: row.estimated_cost as number | undefined,
    actualCost: row.actual_cost as number | undefined,
    internalCost: (row.internal_cost as number) || 0,
    chargeToCustomer: row.charge_to_customer as number | undefined,
    customerPaidFrom: (row.customer_paid_from as 'cash' | 'bank' | 'card' | 'benefit' | null) ?? null,
    customerCardBrand: (row.customer_card_brand as 'normal' | 'amex' | 'debit' | null) ?? null,
    internalPaidFrom: (row.internal_paid_from as 'cash' | 'bank' | null) ?? null,
    customerPaidAmount: (row.customer_paid_amount as number) || 0,
    customerPaymentStatus: (row.customer_payment_status as 'UNPAID' | 'PARTIALLY_PAID' | 'PAID') || 'UNPAID',
    customerPaymentMethod: (row.customer_payment_method as 'cash' | 'bank' | 'card' | null) ?? null,
    customerPaymentDate: row.customer_payment_date as string | undefined,
    customerPaymentLedgerId: (row.customer_payment_ledger_id as string | null) ?? null,
    margin: row.margin as number | undefined,
    status: (row.status as RepairStatus) || 'received',
    receivedAt: row.received_at as string,
    diagnosedAt: row.diagnosed_at as string | undefined,
    startedAt: row.started_at as string | undefined,
    completedAt: row.completed_at as string | undefined,
    pickedUpAt: row.picked_up_at as string | undefined,
    pickedUpRecordedAt: (row.picked_up_recorded_at as string | null) ?? undefined,
    returnFromStatus: (row.return_from_status as RepairStatus | null) ?? undefined,
    returnCompletedAt: (row.return_completed_at as string | null) ?? undefined,
    estimatedReady: row.estimated_ready as string | undefined,
    voucherCode: row.voucher_code as string,
    invoiceId: row.invoice_id as string | undefined,
    notes: row.notes as string | undefined,
    images: JSON.parse((row.images as string) || '[]'),
    staffId: (row.staff_id as string) || undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    createdBy: row.created_by as string | undefined,
  };
}

export const useRepairStore = create<RepairStore>((set, get) => ({
  repairs: [],
  repairLines: [],
  loading: false,

  loadRepairs: () => {
    if (hydrateFromPrimary('store.repairs.get', (d) => set(d as never))) return;
    try {
      set({ ...loadRepairsFor(localReadContext()), loading: false });
    } catch { set({ repairs: [], loading: false }); }
  },

  loadRepairLines: () => {
    if (hydrateFromPrimary('store.repairs.get', (d) => set(d as never))) return;
    try {
      set(loadRepairLinesFor(localReadContext()));
    } catch { set({ repairLines: [] }); }
  },

  getRepair: (id) => get().repairs.find(r => r.id === id),
  getRepairLines: (repairId) =>
    get().repairLines.filter(l => l.repairId === repairId).sort((a, b) => a.position - b.position),

  // CENTRAL-C3A — durabler Zaehler statt MAX(Bestand)+1.
  getNextRepairNumber: () => {
    ensureLegacySequence(getDatabase() as unknown as SqlDb, legacySpec('REP'), new Date().toISOString(), new Date().getFullYear());
    return getNextDocumentNumber('REP');
  },

  generateVoucherCode: () => {
    // 8-char alphanumeric
    return uuid().replace(/-/g, '').substring(0, 8).toUpperCase();
  },

  createRepair: (data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const id = uuid();
    let branchId: string, userId: string;
    try { branchId = currentBranchId(); userId = currentUserId(); }
    catch { branchId = 'branch-main'; userId = 'user-owner'; }

    const repairNumber = get().getNextRepairNumber();
    const voucherCode = get().generateVoucherCode();

    // Plan §Repair §Own-Item: bei OWN-scope keinen Client erzwingen, stattdessen
    // den per-branch Sentinel verwenden. Charge/Invoice gibt es nicht.
    const scope: 'CUSTOMER' | 'OWN' = data.repairScope === 'OWN' ? 'OWN' : 'CUSTOMER';
    if (scope === 'OWN' && !data.productId) {
      throw new Error('Own-item repair requires a linked product (productId).');
    }
    const effectiveCustomerId = scope === 'OWN'
      ? getOrCreateOwnShopCustomerId(branchId)
      : data.customerId;
    if (!effectiveCustomerId) {
      throw new Error('Customer repair requires a customerId.');
    }
    // OWN-scope: explizit NULL — kein Charge-Feld in der UI rendern lassen.
    const effectiveCharge = scope === 'OWN' ? null : (data.chargeToCustomer || null);

    // Owner 12.11.2026 — das Kostendatum der Zeilen, die die Anlage gleich mit anlegt (Werkstattgebühr, eigene Arbeit):
    // gewählt oder der Annahmetag — nie still „heute". Mit Betrag und ohne zulässigen Tag ein Nein VOR jedem Schreiben.
    // Owner 12.11.2026 — der Betrag der Werkstattzeile ist die Werkstattgebühr (`workshopFee`, getrennt vom Voranschlag);
    // ohne sie (alter direkter Aufruf) wie bisher der Betrag aus `estimatedCost`.
    const werkstattBetrag = data.workshopSupplierId && (data.repairType === 'external' || data.repairType === 'hybrid')
      ? (data.workshopFee !== undefined
        ? (Number(data.workshopFee) || 0)
        : (data.repairType === 'hybrid' ? (data.estimatedCost || 0) : (data.estimatedCost || data.internalCost || 0)))
      : 0;
    const anlageKostenTag = werkstattBetrag > 0 || data.inHouseWork
      ? lineCostDayFor(
          businessTimestamp(isBusinessDate(data.receivedAt) ? data.receivedAt : undefined, now).slice(0, 10), branchId,
          data.costDate, Date.parse(now), Math.max(werkstattBetrag, Number(data.inHouseWork?.costAmount) || 0))
      : null;

    db.run(
      `INSERT INTO repairs (id, branch_id, repair_number, customer_id, product_id, lot_id,
        item_category_id, item_attributes, tax_scheme,
        item_brand, item_model, item_reference, item_serial, item_description,
        issue_description, diagnosis, repair_type, external_vendor, workshop_supplier_id, planned_workshop_supplier_id, planned_work_type,
        estimated_cost, internal_cost, charge_to_customer,
        status, received_at, estimated_ready, voucher_code,
        notes, images, repair_scope, staff_id, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, branchId, repairNumber, effectiveCustomerId, data.productId || null, data.lotId || null,
       // STONES — die Steinliste normalisiert, Diamond Weight abgeleitet (wie beim Artikel).
       data.itemCategoryId || null, JSON.stringify(stonesOrThrow(data.itemCategoryId, (data.itemAttributes || {}) as Record<string, unknown>)), data.taxScheme || 'VAT_10',
       data.itemBrand || null, data.itemModel || null, data.itemReference || null,
       data.itemSerial || null, data.itemDescription || null,
       data.issueDescription || '', data.diagnosis || null,
       data.repairType || 'internal', data.externalVendor || null, data.workshopSupplierId || null,
       data.plannedWorkshopSupplierId || null, data.plannedWorkType || null,
       data.estimatedCost || null, data.internalCost || 0, effectiveCharge,
       // BUSINESS-DATE — der gewählte Tag der Annahme (nachträglich erfasst); ohne Angabe jetzt.
       businessTimestamp(isBusinessDate(data.receivedAt) ? data.receivedAt : undefined, now), data.estimatedReady || null, voucherCode,
       data.notes || null, JSON.stringify(data.images || []), scope, data.staffId || null, now, now, userId]
    );

    // If linked to a product, update its status
    if (data.productId) {
      db.run(`UPDATE products SET stock_status = 'in_repair', updated_at = ? WHERE id = ?`, [now, data.productId]);
      trackProductRow(data.productId);   // LAN-Sync Phase 1b
    }

    // Plan repair-multi-supplier: wenn das Form einen workshop_supplier_id +
    // estimatedCost mitgibt (Legacy-Form-Pfad), legen wir gleich eine
    // repair_lines-Zeile an damit der Datensatz konsistent ist (gleicher Effekt
    // wie die Backfill-Migration, nur fuer NEW-repairs).
    if (data.workshopSupplierId && (data.repairType === 'external' || data.repairType === 'hybrid')) {
      const lineId = uuid();
      const cost = werkstattBetrag;
      if (cost > 0) {
        db.run(
          `INSERT INTO repair_lines (id, branch_id, repair_id, position, supplier_id, work_type, cost_amount, status, cost_date, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, ?, 'OPEN', ?, ?, ?)`,
          [lineId, branchId, id, data.workshopSupplierId, data.workshopWorkType || 'service', cost, anlageKostenTag, now, now]
        );
        trackInsert('repair_lines', lineId, {
          repairId: id, supplierId: data.workshopSupplierId, costAmount: cost, workType: data.workshopWorkType || 'service', fromCreateRepair: true,
          costDate: anlageKostenTag ?? undefined,
        });
      }
    }

    saveDatabase();
    trackInsert('repairs', id, { repairNumber, customerId: data.customerId });
    if (Number(data.internalCostMirrored) > 0) trackUpdate('repairs', id, { internalCostMirrored: data.internalCostMirrored });
    eventBus.emit('repair.created', 'repair', id, { customerId: data.customerId, voucherCode });
    get().loadRepairs();
    get().loadRepairLines();

    // REPAIR-PREVIEW-PARITY — „In-house" angekreuzt: die eigene Arbeit steht gleich als Zeile da, über denselben Weg wie
    // „Add Work" (0.000 ist richtig und bucht nichts). So geht die gewählte Arbeitsart nicht verloren.
    if (data.inHouseWork) {
      get().addRepairLine(id, { workType: data.inHouseWork.workType, costAmount: data.inHouseWork.costAmount, costDate: anlageKostenTag ?? undefined });
    }

    return get().getRepair(id)!;
  },

  updateRepair: (id, data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    // Snapshot fuer Late-Bind-Detection (Workshop-Supplier nachtraeglich gesetzt).
    const before = get().getRepair(id);

    // Slice-A-Invariante: Workshop-Supplier-Wechsel blockieren, solange die verknuepfte
    // (aktive) Repair-Expense eine aktive Credit-Einloesung traegt. Wirft VOR jedem Write →
    // voller Rollback (Repair-Row + reconcile unberuehrt). Nur bei ECHTEM Wechsel pruefen
    // (handleSave schickt workshopSupplierId unveraendert mit). NULL->B bleibt erlaubt, da
    // eine NULL-Supplier-Expense keinen Credit tragen kann.
    if (
      data.workshopSupplierId !== undefined &&
      (before?.workshopSupplierId || null) !== ((data.workshopSupplierId as string | null) || null)
    ) {
      const linkedExp = query(
        `SELECT id FROM expenses WHERE related_module = 'repair' AND related_entity_id = ? AND status != 'CANCELLED'`,
        [id],
      );
      for (const e of linkedExp) {
        if (expenseHasActiveCreditSettlement(e.id as string)) {
          throw new Error(SUPPLIER_CREDIT_LOCK_MESSAGE);
        }
      }
    }

    // REPAIR-QUICK-EDIT — eine abgerechnete Reparatur ändert ihren Preis nicht mehr: er steht auf der Rechnung
    // (die Kosten sind dort schon eingefroren, PP-14). Vorher ging die Änderung still durch und lief der Rechnung davon.
    if (before?.invoiceId && data.chargeToCustomer !== undefined
      && Math.abs((Number(data.chargeToCustomer) || 0) - (Number(before.chargeToCustomer) || 0)) > 0.0005) {
      throw new RepairActionRejected('REPAIR_ALREADY_INVOICED',
        'this repair is already invoiced — its charge is on the invoice and is not changed here (correct it with Edit Invoice)');
    }

    // v0.8.123 (Owner 04.12.2026) — der Weg einer schon GEBUCHTEN Kundenzahlung ändert sich nur über „Change method"
    // (Originaltag, Grund, Audit). Das Formular buchte sonst am heutigen Tag neu. Erstes Erfassen, Entfernen („None")
    // und ein unverändert mitgeschicktes Feld bleiben wie bisher. Dieselbe Regel für „Save", Quick Edit und den
    // Fernbefehl (auch einen alten PC2) — ein Nein VOR jedem Schreiben.
    {
      const methodIssue = repairBookedMethodChangeIssue(id, data);
      if (methodIssue) throw new RepairActionRejected(methodIssue.code, methodIssue.message);
    }

    // Owner 12.11.2026 — NEUE Kopfkosten entstehen nicht mehr (eigene Kosten im Kopf, „Actual" von Hand, eine Werkstatt im
    // Kopf, deren Voranschlag als Gebühr bucht): neue Kosten sind Kostenzeilen mit Kostendatum. Altbestand bleibt änderbar.
    // Dieselbe Regel für „Save", Quick Edit und den Fernbefehl (auch einen alten PC2) — ein Nein VOR jedem Schreiben.
    if (before) {
      const nachher = { ...before, ...data } as Repair;
      const kopf = newRepairHeaderCostIssue(before, nachher, sumOpenRepairLineCosts(id),
        repairHeaderFeeKeptInDb(id),
        repairHeaderFeeKeptInDb(id, { repairType: nachher.repairType, workshopSupplierId: nachher.workshopSupplierId }));
      if (kopf) throw new RepairActionRejected(kopf.code, kopf.message);
    }

    // v0.8.87 — Kundenzahlung per Debitkarte ohne gespeicherten Satz: Nein VOR dem Update (die Gebühr bucht
    // syncRepairCustomerPayment danach aus genau diesen Spalten).
    const paidFromNachher = data.customerPaidFrom !== undefined ? data.customerPaidFrom : before?.customerPaidFrom;
    const brandNachher = data.customerCardBrand !== undefined ? data.customerCardBrand : before?.customerCardBrand;
    if (paidFromNachher === 'card') {
      let feeBranch = 'branch-main';
      try { feeBranch = currentBranchId(); } catch { /* default */ }
      assertCardFeeConfigured(feeBranch, normalizeCardBrand(brandNachher || undefined));
    }

    const fields: string[] = [];
    const values: unknown[] = [];

    const map: Record<string, string> = {
      customerId: 'customer_id', productId: 'product_id', lotId: 'lot_id',
      itemCategoryId: 'item_category_id', taxScheme: 'tax_scheme',
      itemBrand: 'item_brand', itemModel: 'item_model', itemReference: 'item_reference',
      itemSerial: 'item_serial', itemDescription: 'item_description',
      issueDescription: 'issue_description', diagnosis: 'diagnosis',
      repairType: 'repair_type', externalVendor: 'external_vendor',
      workshopSupplierId: 'workshop_supplier_id',
      plannedWorkshopSupplierId: 'planned_workshop_supplier_id',
      estimatedCost: 'estimated_cost', actualCost: 'actual_cost',
      internalCost: 'internal_cost', chargeToCustomer: 'charge_to_customer',
      customerPaidFrom: 'customer_paid_from', internalPaidFrom: 'internal_paid_from',
      customerCardBrand: 'customer_card_brand',
      margin: 'margin', status: 'status',
      receivedAt: 'received_at', diagnosedAt: 'diagnosed_at',
      startedAt: 'started_at', completedAt: 'completed_at',
      pickedUpAt: 'picked_up_at', estimatedReady: 'estimated_ready',
      invoiceId: 'invoice_id', notes: 'notes',
      repairScope: 'repair_scope',
      staffId: 'staff_id',
    };

    for (const [k, v] of Object.entries(data)) {
      const col = map[k];
      // v0.4.4 — sql.js kann `undefined` NICHT binden ("unknown type"-Fehler).
      // handleSave schickt immer alle Felder mit; leere sind undefined → zu null
      // normalisieren, sonst wirft db.run und der Save-Button "tut nichts".
      if (col) { fields.push(`${col} = ?`); values.push(v ?? null); }
    }
    if (data.itemAttributes !== undefined) {
      // STONES — gegen den gespeicherten Stand (ein abgeleitetes Diamond Weight fällt mit seinen Zeilen).
      const alt = query('SELECT item_category_id, item_attributes FROM repairs WHERE id = ?', [id])[0];
      let vorher: Record<string, unknown> | undefined;
      try { vorher = alt?.item_attributes ? JSON.parse(String(alt.item_attributes)) : undefined; } catch { vorher = undefined; }
      const kat = data.itemCategoryId ?? (alt?.item_category_id as string | undefined);
      fields.push('item_attributes = ?'); values.push(JSON.stringify(stonesOrThrow(kat, (data.itemAttributes || {}) as Record<string, unknown>, vorher)));
    }
    if (data.images !== undefined) {
      fields.push('images = ?'); values.push(JSON.stringify(data.images || []));
    }
    if (fields.length === 0) return;
    fields.push('updated_at = ?'); values.push(now); values.push(id);
    db.run(`UPDATE repairs SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    trackUpdate('repairs', id, data);

    // REPAIR COST FINAL SAFETY — wer `internal_cost` ändert, hat etwas erfasst: der Nachweis eines Spiegels endet.
    if (before && data.internalCost !== undefined
      && Math.abs((Number(data.internalCost) || 0) - (Number(before.internalCost) || 0)) > 0.0005
      && query(`SELECT 1 AS x FROM audit_log WHERE entity_type = 'repairs' AND entity_id = ? AND field_name = 'internalCostMirrored' LIMIT 1`, [id]).length > 0) {
      trackUpdate('repairs', id, { internalCostMirrored: 0 });
    }

    // REPAIR-TYPE FINAL CORRECTION — eine eingeplante Werkstatt ist (noch nicht ausgeführte) Werkstattarbeit: ändert
    // sich der Plan, gilt dieselbe Regel wie nach einer Arbeitszeile (nur kosten- und statusneutral, vor Marge/Kopfkosten).
    if (data.plannedWorkshopSupplierId !== undefined
      && (before?.plannedWorkshopSupplierId || null) !== ((data.plannedWorkshopSupplierId as string | null) || null)) {
      // Ohne geplante Werkstatt gibt es auch keine geplante Arbeitsart mehr.
      if (!data.plannedWorkshopSupplierId) db.run('UPDATE repairs SET planned_work_type = NULL WHERE id = ?', [id]);
      const offen = get().repairLines.filter((l) => l.repairId === id && l.status === 'OPEN');
      const ws = (query('SELECT workshop_supplier_id AS w FROM repairs WHERE id = ?', [id])[0]?.w as string | null) ?? null;
      // Ohne jede Zeile ist eine Werkstatt im Kopf die Gebühr beim Anlegen / Altbestand — Werkstattarbeit.
      const ohneZeile = Number(query('SELECT COUNT(*) AS n FROM repair_lines WHERE repair_id = ?', [id])[0]?.n) === 0;
      const gebuehrBleibt = repairHeaderFeeKeptInDb(id);
      const d = repairTypeDecisionFor(id, offen.filter((l) => !l.materialKind || l.materialKind === 'labor'),
        offen.reduce((s, l) => s + (l.costAmount || 0), 0), ws, ohneZeile || gebuehrBleibt ? ws : null, gebuehrBleibt);
      if (d.changed) {
        db.run('UPDATE repairs SET repair_type = ?, updated_at = ? WHERE id = ?', [d.type, now, id]);
        trackUpdate('repairs', id, { repairType: d.type, recomputedFromPlan: true });
      } else auditKeptRepairType(id, d);
      applyRepairMirror(id, d, now);
      saveDatabase();
    }

    // Plan §Repair §Workshop-as-Supplier: Wenn der Supplier auf einem External/
    // Hybrid-Repair erst NACH dem READY-Uebergang per Edit gesetzt wird, muss die
    // bereits angelegte RepairCosts-Expense + ihre Ledger-Buchungen auf den neuen
    // Supplier umgehaengt werden — sonst fehlt der A/P-Eintrag im Supplier-Saldo
    // und keine offene Forderung erscheint im Supplier-Dashboard.
    const supplierWasMissing = !before?.workshopSupplierId;
    const supplierNowSet = !!data.workshopSupplierId;
    const effectiveType = (data.repairType ?? before?.repairType) || 'internal';
    const isExternalOrHybrid = effectiveType === 'external' || effectiveType === 'hybrid';
    if (supplierWasMissing && supplierNowSet && isExternalOrHybrid) {
      reconcileRepairSupplier(id, data.workshopSupplierId as string);
    }

    // Slice 4 — Kundenzahlung ans Ledger synchronisieren (idempotent). Deckt auch
    // die Repair→Invoice-Konvertierung ab: updateRepair({invoiceId}) → sync sieht
    // invoiceId gesetzt → reversiert die Repair-Buchung (Invoice wird SSOT).
    // before?.customerCardBrand = Brand VOR dem Update (Brand-Aenderung erkennen).
    syncRepairCustomerPayment(id, before?.customerCardBrand ?? null);

    // POST-PARITY PP-13/PP-14 — nach „ready" folgen die gebuchten Kopfkosten (eigene Arbeit, Altgebühr)
    // jeder Änderung: Ausgabe und — bei eigener Ware — Einstand um genau die Differenz; beglichen,
    // abgerechnet oder verkauft ist ein Nein. Die Marge der Kundenreparatur rechnet dieselbe Ableitung
    // wie Einstand und Rechnung (die Maske schickt eine Schätzung ohne die Zeilen mit).
    if (before && repairHeaderCostsBooked(before)) {
      syncRepairHeaderCosts(id, now, { capitalize: ownRepairCapitalized(before) });
    }
    const m = query(`SELECT repair_scope, charge_to_customer, repair_type, internal_cost, estimated_cost, workshop_supplier_id, margin
      FROM repairs WHERE id = ?`, [id])[0];
    if (m && m.repair_scope !== 'OWN' && Number(m.charge_to_customer) > 0) {
      const margin = Number(m.charge_to_customer) - repairCostParts({
        repairType: m.repair_type as string, internalCost: Number(m.internal_cost) || 0,
        estimatedCost: m.estimated_cost === null ? null : Number(m.estimated_cost),
        workshopSupplierId: (m.workshop_supplier_id as string | null) ?? null,
      }, sumOpenRepairLineCosts(id), { headerFeeKept: repairHeaderFeeKeptInDb(id) }).total;
      if (Math.abs(margin - (Number(m.margin) || 0)) > 0.0005 || m.margin === null) {
        db.run('UPDATE repairs SET margin = ? WHERE id = ?', [margin, id]);
        trackUpdate('repairs', id, { margin, recomputedMargin: true });
      }
    }

    get().loadRepairs();
  },

  updateStatus: (id, status, opts = {}) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const repair = get().getRepair(id);
    if (!repair) return;
    // REPAIR-REOPEN — von „Returned" geht es nur über „Reopen" zurück (eigene Regeln, nichts Finanzielles).
    if (repair.status === 'returned') { get().reopenRepair(id, status); return; }
    if (opts.pickedUpDate !== undefined && status !== 'picked_up') {
      throw new RepairActionRejected('PICKUP_DATE_ONLY_ON_PICKUP', 'a pickup date belongs to "picked up" only');
    }

    const updates: Record<string, unknown> = { status, updated_at: now };

    switch (status) {
      case 'diagnosed': updates.diagnosed_at = now; break;
      case 'in_progress':
      case 'IN_PROGRESS': {
        updates.started_at = now;
        // Plan repair-multi-supplier — Stage-based Commit:
        // Sobald die Arbeit beginnt, werden die Supplier-Payables fuer alle
        // externen Lines gebucht. Per-Line-Expense + Ledger-Post.
        commitRepairLineExpenses(id);
        break;
      }
      case 'sent_to_workshop':
      case 'SENT_TO_WORKSHOP':
        if (!repair.startedAt) updates.started_at = now;
        // Identisch zu IN_PROGRESS — Supplier-Workshop-Forderungen jetzt sichtbar.
        commitRepairLineExpenses(id);
        break;
      case 'READY':
      case 'ready': {
        updates.completed_at = now;
        // POST-PARITY PP-13/PP-14 — bei „ready" werden die Kopfkosten (eigene Arbeit, Gebühr einer
        // verknüpften Werkstatt ohne Zeilen) genau EINMAL Ausgaben — nach Eigentum auf INVENTORY bzw.
        // COGS (`syncRepairHeaderCosts`). Die Zeilen haben ihre Ausgaben seit „in Arbeit". Dieselbe
        // Summe (`computeRepairTotalCost`) ist Einstand eigener Ware bzw. Marge der Kundenreparatur.
        const lineTotal = sumOpenRepairLineCosts(id);
        const firstReady = !repair.completedAt;
        if (firstReady) syncRepairHeaderCosts(id, now, { capitalize: false });
        const totalCost = computeRepairTotalCost(repair, lineTotal, { headerFeeKept: repairHeaderFeeKeptInDb(id) });

        if (repair.repairScope === 'OWN') {
          // OWN-Item: gesamter Repair-Cost auf Artikel + Los (das gewählte, sonst das älteste aktive —
          // FIFO wie der Verkauf). Idempotent: nur beim ersten Übergang nach READY (completedAt-Riegel).
          if (repair.productId && firstReady) {
            // E1 (Owner 11.12.2026) — nur eine alte aktivierende Reparatur hebt den Einstand; sonst bleibt er, die Kosten sind Aufwand.
            if (totalCost > 0 && repairCapitalizes(id)) shiftOwnRepairCost(repair, totalCost, now, 'ready');
            // Own-Item: kein Pickup-Schritt — Produkt geht direkt zurück in Bestand.
            db.run(
              `UPDATE products SET stock_status = 'in_stock', updated_at = ? WHERE id = ?`,
              [now, repair.productId]
            );
            trackProductRow(repair.productId);   // LAN-Sync Phase 1b
          }
        } else if (repair.chargeToCustomer) {
          // CUSTOMER-scope: die Marge aus derselben Kostensumme wie Rechnungseinstand und Ausgaben.
          updates.margin = repair.chargeToCustomer - totalCost;
        }
        break;
      }
      case 'picked_up':
      case 'DELIVERED': {
        // Plan §Repair §Pickup ↔ Payment (User-Spec): Pickup und Bezahlung sind
        // ORTHOGONAL — beide unabhängig setzbar. Kein Gate mehr; ein Klient kann
        // die Ware abholen, bevor die Invoice voll bezahlt ist (offene Forderung
        // bleibt sichtbar in der Invoice + Payables).
        // REPAIR-PICKUP-DATE — der TATSÄCHLICHE Abholtag (gewählt, sonst jetzt) und getrennt davon der Zeitpunkt der
        // Erfassung. Eine schon ausgestellte Rechnung bleibt, wie sie ist — die Abholung datiert nichts um.
        updates.picked_up_at = repairPickupTimestamp(opts.pickedUpDate, repair.receivedAt, now);
        updates.picked_up_recorded_at = now;
        if (repair.productId) {
          db.run(`UPDATE products SET stock_status = 'in_stock', updated_at = ? WHERE id = ?`, [now, repair.productId]);
          trackProductRow(repair.productId);   // LAN-Sync Phase 1b
        }
        break;
      }
      case 'returned':
      case 'cancelled':
      case 'CANCELLED': {
        // User-Spec §Repair Return: Ware ohne Reparatur an Kunden zurück. Terminal
        // wie picked_up — wenn ein Produkt verlinkt war, geht es zurück in den Bestand.
        // REPAIR-REOPEN — woher sie kam, bleibt gemerkt (der Return überschreibt `completed_at`): „Reopen" stellt es her.
        if (status === 'returned') {
          updates.return_from_status = repair.status;
          updates.return_completed_at = repair.completedAt ?? null;
        }
        updates.completed_at = now;
        if (repair.productId) {
          db.run(`UPDATE products SET stock_status = 'in_stock', updated_at = ? WHERE id = ?`, [now, repair.productId]);
          trackProductRow(repair.productId);   // LAN-Sync Phase 1b
        }
        break;
      }
    }

    const fields = Object.entries(updates).map(([k]) => `${k} = ?`);
    const values = Object.values(updates);
    values.push(id);
    db.run(`UPDATE repairs SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    trackUpdate('repairs', id, { status });
    // Die Historie: alter → neuer Status, mit dem handelnden Benutzer und dem Zeitpunkt (audit_log).
    trackStatusChange('repairs', id, repair.status, status);

    // Emit events
    const eventMap: Record<string, string> = {
      diagnosed: 'repair.diagnosed',
      in_progress: 'repair.started', IN_PROGRESS: 'repair.started',
      sent_to_workshop: 'repair.started', SENT_TO_WORKSHOP: 'repair.started',
      ready: 'repair.ready', READY: 'repair.ready',
      picked_up: 'repair.picked_up', DELIVERED: 'repair.picked_up',
      returned: 'repair.returned',
    };
    if (eventMap[status]) {
      eventBus.emit(eventMap[status] as any, 'repair', id, { status, customerId: repair.customerId });
    }

    get().loadRepairs();
    // Plan repair-multi-supplier: nach Stage-Commits (IN_PROGRESS/SENT_TO_WORKSHOP)
    // wurden Lines mit expense_id verlinkt — Store muss neu lesen damit subsequent
    // updateRepairLine / Detail-Page Anzeige die frischen expense_id-Werte sehen.
    get().loadRepairLines();
  },

  reopenRepair: (id, target) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const repair = get().getRepair(id);
    if (!repair) throw new RepairActionRejected('REPAIR_NOT_FOUND', 'no such repair');
    if (repair.status !== 'returned') {
      throw new RepairActionRejected('REPAIR_NOT_RETURNED', `repair ${repair.repairNumber} is not returned — nothing to reopen`);
    }
    // Dieselbe Regel wie Liste, Detailseite, PC2 und Handy — aus den Fakten der Zeile und ihrer Kostenzeilen.
    const ziele = reopenRepairTargets(repairTransitionFacts(repair, get().getRepairLines(id)));
    if (!ziele.includes(target)) {
      throw new RepairActionRejected('REPAIR_REOPEN_NOT_ALLOWED',
        `repair ${repair.repairNumber} cannot be reopened as "${target}" — possible: ${ziele.length ? ziele.join(', ') : '(none)'}`);
    }
    // Ein verknüpfter Artikel ging beim Return in den Bestand. Steht er noch dort, kommt er in die Reparatur zurück;
    // hat er sich seither bewegt (verkauft, reserviert …), ist das kein Fall für eine stille Korrektur.
    if (repair.productId) {
      const p = query('SELECT stock_status FROM products WHERE id = ?', [repair.productId])[0];
      if (p && String(p.stock_status) !== 'in_stock') {
        throw new RepairActionRejected('REPAIR_REOPEN_ITEM_MOVED',
          `the linked item is "${String(p.stock_status)}" since the return — the repair cannot be reopened automatically`);
      }
    }
    // „ready" braucht seinen Fertig-Zeitpunkt (Kopfkosten, Marge hängen daran): der gemerkte, sonst der vorhandene.
    // Jede frühere Stufe ist noch nicht fertig — „Mark Ready" bucht dann wie gewohnt.
    const completedAt = target === 'ready' ? (repair.returnCompletedAt || repair.completedAt || now) : null;
    db.run(
      `UPDATE repairs SET status = ?, completed_at = ?, return_from_status = NULL, return_completed_at = NULL, updated_at = ?
        WHERE id = ?`,
      [target, completedAt, now, id],
    );
    if (repair.productId) {
      db.run(`UPDATE products SET stock_status = 'in_repair', updated_at = ? WHERE id = ?`, [now, repair.productId]);
      trackProductRow(repair.productId);
    }
    saveDatabase();
    trackUpdate('repairs', id, { status: target, completedAt, reopenedFrom: 'returned' });
    trackStatusChange('repairs', id, 'returned', target);
    // Zurück auf „ready": die Kopfkosten (eigene Arbeit, Altgebühr) stehen dann gebucht — fehlten sie (ältere Rückgabe
    // vor „ready"), bucht der Abgleich genau die Differenz; waren sie gebucht, ändert er nichts. Rechnungen,
    // Zahlungen und Kostenzeilen bleiben unberührt.
    if (target === 'ready') syncRepairHeaderCosts(id, now, { capitalize: false });
    eventBus.emit('repair.reopened' as any, 'repair', id, { status: target, customerId: repair.customerId });
    get().loadRepairs();
    get().loadRepairLines();
  },

  deleteRepair: (id) => {
    const db = getDatabase();
    const repair = get().getRepair(id);
    // Eine Reparatur mit GELTENDER Rechnung (Entwurf, offen, bezahlt, zurückgegeben) wird nicht gelöscht: sonst bliebe die
    // Rechnung mit Erlös und Kosten-Snapshot verwaist, und die Werkstattkosten würden zurückgebucht. Erst die Rechnung
    // stornieren. VOR jedem Schreiben. (Nach einem Storno der Rechnung gilt wie bisher das normale Löschen.)
    // Aus der Datenbank gelesen, nicht aus dem Store-Zustand (der könnte älter sein als die Verknüpfung).
    const rechnung = query(
      `SELECT i.invoice_number, i.status FROM repairs r JOIN invoices i ON i.id = r.invoice_id WHERE r.id = ?`, [id])[0];
    if (rechnung && String(rechnung.status) !== 'CANCELLED') {
      throw new RepairActionRejected('REPAIR_ALREADY_INVOICED',
        `this repair is invoiced (${String(rechnung.invoice_number ?? '')}) — it cannot be deleted; cancel the invoice first`);
    }
    // POST-PARITY PP-13/PP-14 — beglichene Reparaturkosten sperren das Löschen (sonst bliebe die Zahlung
    // ohne Gegenstück); an EIGENER Ware nach „ready" wird der Einstand zurückgenommen (die Ausgaben
    // storniert der Rest wie bisher) — ein verkaufter Artikel sperrt.
    if (repair) {
      const linked = query(
        `SELECT id FROM expenses WHERE related_module = 'repair' AND related_entity_id = ? AND status != 'CANCELLED'
            AND category != 'CardFees'`, [id]);
      for (const e of linked) assertRepairCostUnsettled(e.id as string);
    }
    // Owner 19.11.2026 — beim Storno bleiben TATSÄCHLICH entstandene Werkstattkosten als Firmenaufwand; nicht entstandene nimmt
    // „Cancel line" am ursprünglichen Buchungstag zurück. Löschen nähme ALLE Kosten zurück (auch entstandene, und heute statt am
    // Kostentag) — deshalb nur noch ohne gebuchte Kosten. Aus der Datenbank, VOR jedem Schreiben.
    {
      const gebucht = repairBookedCosts(id);
      if (gebucht.count > 0) {
        const eigene = (repair?.repairScope ?? String(query('SELECT repair_scope FROM repairs WHERE id = ?', [id])[0]?.repair_scope ?? '')) === 'OWN';
        throw new RepairActionRejected('REPAIR_HAS_BOOKED_COSTS',
          `this repair has booked costs (${gebucht.amount.toFixed(3)} BHD) — deleting it would take back costs that may have been incurred. `
          + 'Cancel the cost lines whose work was not done (they are corrected on their original day); incurred costs stay as company expense — '
          + (eigene ? 'finish the repair instead of deleting it' : 'use “Return” instead of deleting it') + '. Nothing was changed.');
      }
    }
    if (repair) {
      if (ownRepairCapitalized(repair)) {
        shiftOwnRepairCost(repair, -repairTotalCostInHouse(repair), new Date().toISOString(), 'repair-deleted');
      }
      // Die aktivierte Eigenleistung (eigene Kosten, Zeilen im Haus) geht mit.
      const jetzt = new Date().toISOString();
      reverseOwnWork(id, jetzt);
      for (const l of query('SELECT id FROM repair_lines WHERE repair_id = ?', [id])) reverseOwnWork(l.id as string, jetzt);
    }
    // Restore product status if needed
    let restoredProductId: string | null = null;
    if (repair?.productId && repair.status !== 'picked_up') {
      db.run(`UPDATE products SET stock_status = 'in_stock', updated_at = ? WHERE id = ?`,
        [new Date().toISOString(), repair.productId]);
      restoredProductId = repair.productId;
    }
    // Auto-erzeugte Repair-Cost-Expenses VOR dem Cancel einsammeln, damit wir sie
    // anschliessend gezielt im Ledger reverten koennen.
    const linkedExpenses = query(
      `SELECT id, expense_number, branch_id, category, amount, paid_amount, payment_method,
              expense_date, description, related_module, related_entity_id, supplier_id, status, created_at
         FROM expenses WHERE related_module = 'repair' AND related_entity_id = ? AND status != 'CANCELLED'`,
      [id]
    );
    db.run(
      `UPDATE expenses SET status = 'CANCELLED'
       WHERE related_module = 'repair' AND related_entity_id = ? AND status != 'CANCELLED'`,
      [id]
    );

    // Slice 4 — die Repair-KUNDENZAHLUNG (REPAIR_PAYMENT-Quelle, KEIN Expense) vor
    // dem Loeschen erfassen, um sie danach zu reversieren. Die zugehoerige Karten-
    // Gebuehr (CardFees-Expense) wird bereits von der Expense-Reverse-Schleife unten
    // mit-reversiert — hier NICHT doppelt anfassen.
    const payRow = query(
      `SELECT customer_payment_ledger_id FROM repairs WHERE id = ?`, [id]
    );
    const payLedgerId = (payRow[0]?.customer_payment_ledger_id as string | null) || null;

    // repair_lines VOR dem Repair-Delete erfassen + explizit löschen — sonst verwaisen
    // sie auf Gerät B (sql.js erzwingt FK ON DELETE CASCADE nicht). Je Line als delete
    // syncen. Post-write: Crash-Fenster wie bei allen bestehenden trackDelete.
    const repairLineIds = query(`SELECT id FROM repair_lines WHERE repair_id = ?`, [id]).map(r => r.id as string);
    db.run(`DELETE FROM repair_lines WHERE repair_id = ?`, [id]);

    db.run(`DELETE FROM repairs WHERE id = ?`, [id]);
    saveDatabase();
    trackDelete('repairs', id);
    for (const lid of repairLineIds) trackChange('repair_lines', lid, 'delete', {});
    // LAN-Sync: das beim Restore freigegebene Produkt (stock_status='in_stock') als Full-Row-
    // Snapshot an Gerät B — sonst bleibt es dort auf 'in_repair' hängen. Reine Status-Änderung
    // (keine quantity-/Lot-/Ledger-Mutation; unbedingter in_stock-Restore unverändert). Post-write.
    if (restoredProductId) trackProductRow(restoredProductId);
    // LAN-Sync: die stornierten Repair-Expenses (status='CANCELLED') als Full-Row-Snapshot an
    // Gerät B — sonst bleibt die Workshop-Verbindlichkeit dort offen (Supplier-Saldo zu hoch).
    // IDs aus linkedExpenses (vor dem Bulk-UPDATE erfasst). Reine Status-Sync; das Ledger-
    // Reverse (postExpenseCancelled, Schleife unten) bleibt unverändert. Post-write.
    for (const er of linkedExpenses) trackChange('expenses', er.id as string, 'update', {});

    if (payLedgerId) {
      safePost(`reverseRepairPayment(${payLedgerId}) [repair-delete]`, () => {
        if (hasLedgerEntries('REPAIR_PAYMENT', payLedgerId) && !hasReversalFor('REPAIR_PAYMENT', payLedgerId)) {
          reverseSource('REPAIR_PAYMENT', payLedgerId, new Date().toISOString());
        }
      });
    }

    // Reverse fuer jeden zugehoerigen Workshop-Expense — sonst bleibt A/P-Buchung
    // im Ledger trotz geloeschtem Repair stehen (Supplier-Saldo zu hoch).
    for (const er of linkedExpenses) {
      const expId = er.id as string;
      const expForReverse: Expense = {
        id: expId,
        expenseNumber: er.expense_number as string,
        branchId: er.branch_id as string,
        category: (er.category as Expense['category']) || 'RepairCosts',
        amount: Number(er.amount || 0),
        paidAmount: Number(er.paid_amount || 0),
        paymentMethod: (er.payment_method as 'cash' | 'bank') || 'bank',
        expenseDate: er.expense_date as string,
        description: er.description as string,
        relatedModule: 'repair',
        relatedEntityId: id,
        supplierId: (er.supplier_id as string) || undefined,
        status: er.status as Expense['status'],
        createdAt: er.created_at as string,
      };
      safePost(`postExpenseCancelled(${expId}) [repair-delete]`, () => {
        if (!hasLedgerEntries('EXPENSE', expId)) return;
        if (hasReversalFor('EXPENSE', expId)) return;
        postExpenseCancelled(expForReverse);
      });
    }

    // Plan repair-multi-supplier — Cascade auf Gold-Buckets:
    // OPEN gold_payables + customer_gold_credits, die diesem Repair entstammen,
    // werden gecancelled (kein Ledger-Effekt — Gold ist nicht im BHD-Ledger).
    // FULFILLED Eintraege bleiben unangetastet (sind bereits abgeschlossen).
    const nowDel = new Date().toISOString();
    // IDs der betroffenen OPEN-Buckets VOR dem Bulk-UPDATE erfassen (Bulk-WHERE ist nicht
    // trackbar) → nach dem CANCELLED-UPDATE je Row als Full-Row-Snapshot syncen, sonst
    // bleiben die Buckets auf Gerät B als Phantom-OPEN stehen. Kein Ledger-Effekt (Gold
    // ist nicht im BHD-Ledger). Post-write: Crash-Fenster wie bestehende Sync-Sites.
    const cancelledPayableIds = query(
      `SELECT id FROM gold_payables WHERE source_repair_id = ? AND status = 'OPEN'`, [id]
    ).map(r => r.id as string);
    const cancelledCreditIds = query(
      `SELECT id FROM customer_gold_credits WHERE source_repair_id = ? AND status = 'OPEN'`, [id]
    ).map(r => r.id as string);
    db.run(
      `UPDATE gold_payables SET status = 'CANCELLED', notes = COALESCE(notes, '') || ' · Repair deleted',
         updated_at = ? WHERE source_repair_id = ? AND status = 'OPEN'`,
      [nowDel, id]
    );
    db.run(
      `UPDATE customer_gold_credits SET status = 'CANCELLED', notes = COALESCE(notes, '') || ' · Repair deleted',
         updated_at = ? WHERE source_repair_id = ? AND status = 'OPEN'`,
      [nowDel, id]
    );
    saveDatabase();
    for (const gid of cancelledPayableIds) trackChange('gold_payables', gid, 'update', {});
    for (const cid of cancelledCreditIds) trackChange('customer_gold_credits', cid, 'update', {});

    get().loadRepairs();
    get().loadRepairLines();
  },

  createCombinedRepairInvoice: (repairIds, opts = {}) => {
    if (!repairIds || repairIds.length === 0) {
      throw new RepairActionRejected('NO_REPAIRS_SELECTED', 'No repairs selected.');
    }
    if (new Set(repairIds).size !== repairIds.length) {
      throw new RepairActionRejected('REPAIR_LISTED_TWICE', 'A repair is listed twice.');
    }

    // Atomische Validation VOR jeder Mutation — sonst halb-erzeugte Invoice.
    // R5C — die Regel steht in `repair-rules` (`repairInvoiceBlocker`): dieselbe fuer die Liste,
    // das Kuerzel, die Detailseite und den Fernbefehl. Vorher fragte die Detailseite gar nicht nach
    // dem Status, und dieser Weg lehnte „abgeholt" ab, obwohl das Kuerzel der Liste es anbot.
    const reps = repairIds.map(rid => {
      const r = get().getRepair(rid);
      if (!r) throw new RepairActionRejected('REPAIR_NOT_FOUND', `Repair ${rid} not found.`);
      const nein = repairInvoiceBlocker(r);
      if (nein) throw new RepairActionRejected(nein.code, nein.message);
      return r;
    });

    const customerId = reps[0].customerId;
    if (reps.some(r => r.customerId !== customerId)) {
      throw new RepairActionRejected('REPAIRS_DIFFERENT_CUSTOMERS', 'All selected repairs must belong to the same client.');
    }
    if (opts.taxScheme !== undefined && !(REPAIR_TAX_SCHEMES as readonly string[]).includes(opts.taxScheme)) {
      throw new RepairActionRejected('INVALID_TAX_SCHEME', `Unknown tax scheme: ${String(opts.taxScheme)}.`);
    }
    // R5C FINAL / v0.8.94 — die Steuerart fragen Detailseite und Liste (gilt dann fuer alle Reparaturen
    // der Rechnung); die Nummernart nur der Dialog der Detailseite: zusammen mit der Steuerart und nur
    // fuer EINE Reparatur. Alles andere ist keine Handlung des Hauses.
    if (opts.taxScheme === undefined && opts.specialMark === true) {
      throw new RepairActionRejected('DIALOG_INCOMPLETE', 'The number type is chosen together with the tax scheme.');
    }
    if (opts.specialMark === true && reps.length !== 1) {
      throw new RepairActionRejected('DIALOG_IS_SINGLE', 'The number type is chosen on the detail page of a single repair.');
    }
    // v0.7.6 — das bestaetigte Schema wird an der Reparatur gespeichert, damit nachfolgende Ansichten
    // konsistent sind. Ohne Wahl gilt das gespeicherte je Reparatur.
    if (opts.taxScheme) {
      for (const r of reps) {
        if (r.taxScheme !== opts.taxScheme) get().updateRepair(r.id, { taxScheme: opts.taxScheme });
      }
    }

    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }
    const productId = getOrCreateRepairServiceProductId(branchId);

    // Pro Repair eine Invoice-Line — chargeToCustomer ist gross-incl-VAT je nach
    // taxScheme dekomponiert. So bleibt Mixed-Scheme (eine Repair VAT_10, andere
    // ZERO) korrekt aggregiert.
    //
    // Plan repair-multi-supplier: purchase_price der Invoice-Line MUSS alle
    // Cost-Bestandteile enthalten (internalCost + SUM externe Lines), sonst
    // ergibt die Gross-Margin auf dem Invoice ein zu hohes Profit (Bug-Fix
    // gegen das Stille-Drift-Risiko aus dem Plan-Review).
    const lines = reps.map(r => {
      const scheme = opts.taxScheme ?? (r.taxScheme === 'ZERO' ? 'ZERO' : 'VAT_10');
      const rate = scheme === 'VAT_10' ? 10 : 0;
      const gross = r.chargeToCustomer || 0;
      const net = scheme === 'VAT_10' ? gross / (1 + rate / 100) : gross;
      const vat = gross - net;
      // CENTRAL-C3H — dieselbe Ableitung, die jetzt auch der Einzelweg der Detailseite und der
      // Fernauftrag benutzen. Vorher stand sie nur hier, und der Einzelweg rechnete anders.
      // POST-PARITY PP-14 — der Einstand ist die EINE Kostensumme (vorher internalCost + Zeilen: bei
      // „external" zählte der Spiegel neben der Werkstattzeile). Gebucht ist sie schon (Soll COGS bei der
      // Kostenentstehung); die Rechnung trägt sie nur für Marge und Berichte.
      const fullCost = repairTotalCostInHouse(r);
      return {
        productId,
        unitPrice: net,
        purchasePrice: fullCost,
        taxScheme: scheme,
        vatRate: rate,
        vatAmount: vat,
        lineTotal: gross,
      };
    });

    // REPAIR-PICKUP-DATE — der Rechnungstag: gewählt, sonst der gemeinsame Abholtag, sonst heute; verschiedene
    // Abholtage ohne Wahl sind ein Nein (kein willkürlicher Tag). Die VAT-Periodensperre von `createDirectInvoice`
    // gilt unverändert — ein Tag in einem eingereichten/bezahlten Quartal wird dort abgelehnt.
    const rechnungstag = repairInvoiceDate(reps, opts.invoiceDate);

    // Der Vermerk nach der Zahl der Reparaturen; die Nummernart waehlt nur der Dialog der Detailseite.
    const invoice = useInvoiceStore.getState().createDirectInvoice(
      customerId,
      lines,
      repairInvoiceNotes(reps),
      rechnungstag,
      'repair',
      undefined,
      opts.specialMark === true,
    );

    // Pro Repair invoiceId koppeln. updateRepair lädt bereits neu am Ende.
    for (const r of reps) {
      get().updateRepair(r.id, { invoiceId: invoice.id });
    }

    eventBus.emit('repair.combined_invoice_created' as any, 'repair', reps[0].id, {
      invoiceId: invoice.id, repairIds: reps.map(r => r.id),
    });

    return { invoiceId: invoice.id };
  },

  // ─── Repair-Lines CRUD (Plan repair-multi-supplier) ───

  addRepairLine: (repairId, data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }
    // POST-PARITY PP-14 — eine abgerechnete Reparatur nimmt keine Kostenzeile mehr (ihr Rechnungseinstand steht).
    if (get().getRepair(repairId)?.invoiceId) {
      throw new RepairActionRejected('REPAIR_ALREADY_INVOICED', 'this repair is already invoiced — its cost lines are frozen');
    }

    // REPAIR COST FINAL SAFETY — die Altgebühr im Kopf bleibt, bis eine Arbeitszeile dieser Werkstatt sie ersetzt.
    const feeKopf = repairHeaderFeeWorkshop(repairId);
    assertHeaderFeeLine(feeKopf, data.supplierId, data.materialKind);

    // REPAIR-TYPE FINAL CORRECTION — vor der ersten Zeile ist eine Werkstatt im Kopf die Gebühr beim Anlegen / der
    // Altbestand (Werkstattarbeit); danach kommt `workshop_supplier_id` aus den Zeilen (stornierte werden gelöscht).
    const kopfWerkstatt = Number(query('SELECT COUNT(*) AS n FROM repair_lines WHERE repair_id = ?', [repairId])[0]?.n) === 0
      ? ((query('SELECT workshop_supplier_id AS w FROM repairs WHERE id = ?', [repairId])[0]?.w as string | null) ?? null)
      : null;
    // Next position = max existing + 1
    const existingRows = query(
      `SELECT COALESCE(MAX(position), 0) AS max_pos FROM repair_lines WHERE repair_id = ?`,
      [repairId]
    );
    const nextPos = (existingRows[0]?.max_pos as number || 0) + 1;
    const id = uuid();
    // v0.2.1 — Material-Lines (Diamond/Stone/Gold) bekommen material_kind +
    // material_details JSON. work_type wird 'material' wenn Material gesetzt ist.
    const zeilenDetails = headerFeeMaterialDetails(data.materialDetails, feeKopf, data.supplierId, data.materialKind);
    const matJson = zeilenDetails ? JSON.stringify(zeilenDetails) : null;
    // Owner 12.11.2026 — das Kostendatum: gewählt (geprüft) oder der Annahmetag (offen) — nie still „heute": mit Betrag
    // und ohne zulässige Vorgabe ein verständliches Nein, ohne Betrag kein Datum. VOR dem Schreiben.
    const kostenTag = newLineCostDay(repairId, branchId, data.costDate, Date.parse(now), Number(data.costAmount) || 0);
    db.run(
      `INSERT INTO repair_lines (id, branch_id, repair_id, position, supplier_id, work_type, description,
         cost_amount, expense_id, status, due_date, notes, material_kind, material_details, cost_date, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'OPEN', ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, branchId, repairId, nextPos,
        data.supplierId || null, data.workType || null, data.description || null,
        data.costAmount || 0, data.dueDate || null, data.notes || null,
        data.materialKind || null, matJson, kostenTag, now, now,
      ]
    );
    trackInsert('repair_lines', id, {
      repairId, supplierId: data.supplierId, costAmount: data.costAmount, workType: data.workType,
      materialKind: data.materialKind, costDate: kostenTag ?? undefined,
    });
    // REPAIR-REDESIGN — die eingeplante Werkstatt ist mit ihrer ersten Arbeitszeile erfüllt: der Plan endet hier
    // (sonst bliebe sie nach dem Stornieren der Zeile als „geplant" stehen). Material ist keine Werkstattarbeit.
    if (data.supplierId && !data.materialKind) {
      const plan = query('SELECT planned_workshop_supplier_id AS p FROM repairs WHERE id = ?', [repairId])[0]?.p;
      if (plan && plan === data.supplierId) {
        db.run('UPDATE repairs SET planned_workshop_supplier_id = NULL, planned_work_type = NULL, updated_at = ? WHERE id = ?', [now, repairId]);
        trackUpdate('repairs', repairId, { plannedWorkshopSupplierId: null, plannedFulfilledByLine: id });
      }
    }
    saveDatabase();
    get().loadRepairLines();
    get().recomputeRepairAggregates(repairId, { assignedWorkshopSupplierId: kopfWerkstatt ?? feeKopf, headerFeeWorkshopSupplierId: feeKopf });

    // Plan repair-multi-supplier — Stage-based Commit: wenn der Repair schon
    // ueber DRAFT/RECEIVED hinaus ist, wird die neue Line sofort als
    // Supplier-Forderung gebucht (analog zur READY-Auto-Expense).
    const repair = get().getRepair(repairId);
    if (repair) {
      const canon = canonicalRepairStatus(repair.status);
      if (REPAIR_COMMITTING_STAGES.includes(canon)) {
        commitRepairLineExpenses(repairId);
        get().loadRepairLines();
      }
      // POST-PARITY PP-13 — kommt an EIGENER Ware nach „ready" eine Zeile hinzu, geht ihr Betrag sofort
      // in den Einstand (die Kapitalisierung bei „ready" ist gelaufen) — sonst fiele er aus dem Gewinn.
      if (ownRepairCapitalized(repair) && (data.costAmount || 0) > 0) {
        shiftOwnRepairCost(repair, data.costAmount || 0, now, 'line-added-after-ready');
      }
    }
    return get().repairLines.find(l => l.id === id)!;
  },

  updateRepairLine: (lineId, data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const line = get().repairLines.find(l => l.id === lineId);
    if (!line) throw new Error(`Repair-Line ${lineId} nicht gefunden`);
    // POST-PARITY PP-14 — eine abgerechnete Reparatur ändert ihre Kostenzeilen nicht mehr.
    if (get().getRepair(line.repairId)?.invoiceId) {
      throw new RepairActionRejected('REPAIR_ALREADY_INVOICED', 'this repair is already invoiced — its cost lines are frozen');
    }
    // REPAIR-QUICK-EDIT — auch nicht von einer Werkstatt zur anderen: die gebuchte Ausgabe (A/P) steht beim ersten
    // Lieferanten; die Zeile umzuhängen ließe sie dort stehen. Dafür: Zeile stornieren, neu anlegen.
    if (data.supplierId !== undefined && line.expenseId && (data.supplierId || null) !== (line.supplierId || null)) {
      throw new RepairActionRejected('REPAIR_LINE_SOURCE_LOCKED',
        'the supplier of a booked line does not change — cancel the line and add a new one');
    }
    const feeKopf = repairHeaderFeeWorkshop(line.repairId);
    if (data.supplierId !== undefined) assertHeaderFeeLine(feeKopf, data.supplierId, line.materialKind);
    // POST-PARITY PP-13/PP-14 — die Kostenquelle einer gebuchten Zeile (Werkstatt ↔ im Haus) wechselt nicht:
    // Werkstatt = Ausgabe an sie, im Haus = aktivierte Eigenleistung. Dafür: Zeile stornieren, neu anlegen.
    const ownWorkLine = hasOwnWork(lineId);
    if (data.supplierId !== undefined && (line.expenseId || ownWorkLine)
      && !!(data.supplierId || null) !== !!(line.supplierId || null)) {
      throw new RepairActionRejected('REPAIR_LINE_SOURCE_LOCKED',
        'the cost source of a booked line does not change — cancel the line and add a new one');
    }

    // Salesforce-Stil: Wenn die linkierte Expense bereits eine Zahlung hat,
    // duerfen Cost/Supplier NICHT direkt geaendert werden — User muss Cancel+Replace.
    if (line.expenseId) {
      const expRows = query(
        `SELECT COALESCE(paid_amount, 0) AS paid FROM expenses WHERE id = ?`,
        [line.expenseId]
      );
      const paid = (expRows[0]?.paid as number) || 0;
      // Slice A: paid_amount ist cash-only — eine NUR per Supplier-Credit beglichene Line-Expense
      // haette paid_amount=0 und wuerde den Cost/Supplier-Freeze sonst umgehen. Aktive
      // Credit-Einloesung deshalb gleichwertig zu "Zahlung gebucht" behandeln.
      const creditActive = expenseHasActiveCreditSettlement(line.expenseId);
      const wantsCriticalChange = data.costAmount !== undefined && data.costAmount !== line.costAmount
        || (data.supplierId !== undefined && data.supplierId !== line.supplierId);
      if ((paid > 0 || creditActive) && wantsCriticalChange) {
        throw new Error(
          'Cost/Supplier dieser Zeile kann nicht editiert werden — Zahlung bereits gebucht. ' +
          'Nutze "Cancel + Replace" stattdessen.'
        );
      }
    }

    // Eine GEBUCHTE Zeile, deren Betrag sich ändert, wird an ihrem bisherigen Buchungstag neu gebucht (Ausgabe: expense_date,
    // im Haus: Kostendatum). Owner 19.11.2026 — die Korrektur steht am URSPRÜNGLICHEN Buchungstag: auch die Rücknahme der
    // alten Buchung (vorher: heute). Jeder noch wirksame Buchungstag muss deshalb offen sein (nicht vor dem Stichtag, kein
    // eingereichtes/bezahltes Quartal) — sonst ein Nein VOR jedem Schreiben.
    const korrigiertBetrag = data.costAmount !== undefined && (Number(data.costAmount) || 0) !== (Number(line.costAmount) || 0)
      && !!(line.expenseId || ownWorkLine);
    if (korrigiertBetrag) {
      const filiale = String(query('SELECT branch_id FROM repairs WHERE id = ?', [line.repairId])[0]?.branch_id ?? '');
      assertCostCorrectionOpen([{ module: 'EXPENSE', id: line.expenseId }, { module: 'REPAIR_OWN_WORK', id: ownWorkLine ? lineId : null }],
        filiale, Date.parse(now), 'Changing the amount');
    }

    // Owner 12.11.2026 — bekommt eine Zeile OHNE Kostendatum (angelegt mit 0.000) einen Betrag, braucht sie ihren Tag: der
    // Annahmetag, wenn er offen ist — sonst ein verständliches Nein (zuerst „Edit date"), nie still „heute". VOR jedem Schreiben.
    let kostenTagNeu: string | null = null;
    if (data.costAmount !== undefined && (Number(data.costAmount) || 0) > 0 && !((Number(line.costAmount) || 0) > 0) && !line.expenseId
      && !query('SELECT cost_date FROM repair_lines WHERE id = ?', [lineId])[0]?.cost_date) {
      let zweig: string;
      try { zweig = currentBranchId(); } catch { zweig = 'branch-main'; }
      try {
        kostenTagNeu = newLineCostDay(line.repairId, zweig, undefined, Date.parse(now), Number(data.costAmount) || 0);
      } catch (e) {
        if (e instanceof RepairActionRejected && e.code === REPAIR_COST_DATE_REQUIRED) {
          throw new RepairActionRejected(e.code, `${e.message} Set it with “Edit date” on this line first.`);
        }
        throw e;
      }
    }

    // Bekommt eine noch UNGEBUCHTE Zeile (angelegt mit 0.000, oder auf 0 gesetzt und damit storniert) in einer buchenden
    // Stufe einen Betrag, wird sie jetzt gebucht — wie eine Zeile, die in dieser Stufe hinzukommt (addRepairLine). Vorher
    // buchte nur eine schon gebuchte Zeile nach; eine 0.000-Zeile, die nach „Start" ihren Betrag bekam, blieb für immer
    // ungebucht (Marge/Einstand mit Kosten, Hauptbuch ohne). Ihr Kostendatum wird VOR jedem Schreiben geprüft.
    const repVorher = get().getRepair(line.repairId);
    const buchtJetzt = data.costAmount !== undefined && (Number(data.costAmount) || 0) > 0 && !line.expenseId && !ownWorkLine
      && (data.status ?? line.status) === 'OPEN' && !!repVorher && REPAIR_COMMITTING_STAGES.includes(canonicalRepairStatus(repVorher.status));
    if (buchtJetzt) {
      const tag = kostenTagNeu ?? (query('SELECT cost_date FROM repair_lines WHERE id = ?', [lineId])[0]?.cost_date as string | null | undefined);
      const filiale = String(query('SELECT branch_id FROM repairs WHERE id = ?', [line.repairId])[0]?.branch_id ?? '');
      if (tag) assertRepairCostDay(tag, filiale, Date.parse(now), 'The cost date of this line');
    }

    // POST-PARITY PP-13 — an EIGENER Ware nach „ready" steht der Betrag schon im Einstand: eine neue
    // Summe verschiebt ihn um die Differenz (nicht verkauft, nie negativ — sonst ein Nein vor jedem Schreiben).
    if (data.costAmount !== undefined && data.costAmount !== line.costAmount && line.status === 'OPEN') {
      const rep = get().getRepair(line.repairId);
      if (rep && ownRepairCapitalized(rep)) {
        shiftOwnRepairCost(rep, (data.costAmount || 0) - (line.costAmount || 0), now, 'line-cost-changed');
      }
    }

    const fields: string[] = [];
    const params: unknown[] = [];
    const map: Record<string, string> = {
      supplierId: 'supplier_id', workType: 'work_type', description: 'description',
      costAmount: 'cost_amount', dueDate: 'due_date', notes: 'notes', status: 'status',
    };
    // REPAIR COST FINAL CLOSURE — wird eine Materialzeile zum Lieferanten der geltenden Altgebühr, gilt dasselbe wie beim Anlegen.
    if (data.supplierId !== undefined && !!feeKopf && data.supplierId === feeKopf && !!line.materialKind && line.materialKind !== 'labor') {
      fields.push('material_details = ?');
      params.push(JSON.stringify(headerFeeMaterialDetails(line.materialDetails, feeKopf, data.supplierId, line.materialKind)));
    }
    for (const [k, v] of Object.entries(data)) {
      const col = map[k];
      if (col) { fields.push(`${col} = ?`); params.push(v === undefined ? null : v); }
    }
    if (fields.length === 0) return;
    if (kostenTagNeu) { fields.push('cost_date = ?'); params.push(kostenTagNeu); }
    fields.push('updated_at = ?'); params.push(now);
    params.push(lineId);
    db.run(`UPDATE repair_lines SET ${fields.join(', ')} WHERE id = ?`, params);
    trackUpdate('repair_lines', lineId, kostenTagNeu ? { ...data, costDate: kostenTagNeu } : data);

    // Wenn Cost veraendert + Line hat schon Expense aber NOCH KEINE Payment:
    // Expense.amount mit-aktualisieren + reverseSource+postExpense neu fuer
    // Ledger-Konsistenz (multi-cycle safe nach Patch).
    if (data.costAmount !== undefined && line.expenseId) {
      db.run(
        `UPDATE expenses SET amount = ? WHERE id = ?`,
        [data.costAmount, line.expenseId]
      );
      trackUpdate('expenses', line.expenseId, { amount: data.costAmount, fromRepairLineEdit: lineId });
      // Reverse alten Post (falls noch unreversed) + neu posten. Owner 19.11.2026 — die Rücknahme steht am Tag der alten
      // Buchung (oben geprüft), nicht heute: die Korrektur gehört in die Periode der Kosten.
      if (hasLedgerEntries('EXPENSE', line.expenseId)) {
        safePost(`reverseSource(EXPENSE,${line.expenseId}) [line-edit]`, () => {
          reverseSource('EXPENSE', line.expenseId!, now, { mirrorOriginalDates: true });
        });
      }
      // Re-Post mit neuem Betrag
      const expRow = query(`SELECT * FROM expenses WHERE id = ?`, [line.expenseId]);
      if (expRow.length > 0) {
        const r = expRow[0];
        const expenseRecord: Expense = {
          id: line.expenseId, expenseNumber: r.expense_number as string,
          branchId: r.branch_id as string, category: r.category as Expense['category'],
          amount: data.costAmount, paidAmount: (r.paid_amount as number) || 0,
          paymentMethod: r.payment_method as Expense['paymentMethod'],
          expenseDate: r.expense_date as string,
          description: r.description as string,
          relatedModule: r.related_module as string,
          relatedEntityId: r.related_entity_id as string,
          supplierId: (r.supplier_id as string) || undefined,
          status: r.status as Expense['status'],
          createdAt: r.created_at as string,
        };
        safePost(`postExpense(${line.expenseId}) [line-edit-repost]`, () => {
          if (hasLedgerEntries('EXPENSE', line.expenseId!)) return;
          postExpense(expenseRecord);
        });
      }
    }

    // POST-PARITY PP-13/PP-14 — eine gebuchte Zeile im Haus: die aktivierte Eigenleistung folgt dem Betrag.
    if (data.costAmount !== undefined && ownWorkLine) {
      // Owner 12.11.2026 — die Neubuchung steht am Kostendatum der Zeile (Altbestand: wie bisher heute).
      // Owner 19.11.2026 — die Rücknahme der alten Eigenleistung am Tag ihrer Buchung (oben geprüft).
      syncOwnWork(lineId, line.repairId, get().getRepair(line.repairId)?.repairScope, data.costAmount || 0, now, kostenTagNeu ?? line.costDate,
        { mirror: true });
    }
    // Die bisher ungebuchte Zeile jetzt buchen (derselbe idempotente Weg wie beim Start und bei addRepairLine).
    if (buchtJetzt) commitRepairLineExpenses(line.repairId);

    saveDatabase();
    get().loadRepairLines();
    get().recomputeRepairAggregates(line.repairId, { assignedWorkshopSupplierId: feeKopf, headerFeeWorkshopSupplierId: feeKopf });
  },

  changeRepairLineCostDate: (lineId, costDate, reason) => {
    let branchId = '', userId = '';
    try { branchId = currentBranchId(); userId = currentUserId(); } catch { /* der Rahmen kommt aus der Reparatur */ }
    const out = changeRepairLineCostDateInHouse(lineId, costDate, reason, { branchId, userId, now: new Date().toISOString() });
    saveDatabase();
    get().loadRepairLines();
    return out;
  },

  cancelRepairLine: (lineId, _notes) => {
    // v0.7.6 — Lifecycle: Cancel = komplettes Delete inkl. aller verknuepften
    // Records. User-Spec (analog deleteOrderLine): die Zeile verschwindet, mit
    // ihr die gold_payable(s) + die supplier-Expense. P&L-konsistent: kein
    // strikethrough-Zombie mehr, kein "Cancelled but ledger floating".
    const db = getDatabase();
    const now = new Date().toISOString();
    const line = get().repairLines.find(l => l.id === lineId);
    if (!line) return;
    if (line.status === 'CANCELLED') return;

    // POST-PARITY PP-13/PP-14 — eine abgerechnete Reparatur und eine schon beglichene Kostenzeile bleiben
    // (sonst verwaiste Zahlung bzw. falscher Rechnungseinstand); an EIGENER Ware nach „ready" wird der
    // Betrag aus dem Einstand zurückgenommen — alles geprüft VOR jedem Schreiben (verkauft → Nein).
    const rep = get().getRepair(line.repairId);
    if (rep?.invoiceId) {
      throw new RepairActionRejected('REPAIR_ALREADY_INVOICED', 'this repair is already invoiced — its cost lines are frozen');
    }
    assertRepairCostUnsettled(line.expenseId);
    const feeKopf = repairHeaderFeeWorkshop(line.repairId);

    // 1) Linked gold_payable(s) per line-level FK — OPEN/CANCELLED dürfen mitgehen,
    //    bereits FULFILLED-Schulden blockieren (sonst floatet die Settlement-Expense).
    // CENTRAL-UI-PARITY R6D — dieselbe Regel zu Ende gedacht (Goldkern): auch eine TEILWEISE
    // beglichene offene Schuld bleibt — ihr Gold hat den Bestand schon bewegt.
    const linkedGp = query(
      `SELECT id, status, fulfilled_grams FROM gold_payables WHERE source_repair_line_id = ?`,
      [lineId]
    );
    assertGoldPayablesRemovable(linkedGp, 'Zeile');
    // Owner 19.11.2026 — „Cancel line" nimmt NICHT entstandene Kosten zurück, und zwar am ursprünglichen Buchungstag (vorher:
    // heute). Jeder noch wirksame Buchungstag muss offen sein (Stichtag, eingereichtes/bezahltes Quartal) — VOR jedem Schreiben.
    {
      const filiale = String(query('SELECT branch_id FROM repairs WHERE id = ?', [line.repairId])[0]?.branch_id ?? '');
      assertCostCorrectionOpen([{ module: 'EXPENSE', id: line.expenseId }, { module: 'REPAIR_OWN_WORK', id: lineId }],
        filiale, Date.parse(now), 'Cancelling this line');
    }
    // POST-PARITY PP-13/PP-14 — erst NACH allen Prüfungen schreiben (sonst bliebe bei einem Nein der Gold-Regel
    // eine halbe Rücknahme stehen): Einstand eigener Ware zurück, aktivierte Eigenleistung der Zeile gegenbuchen.
    if (rep && ownRepairCapitalized(rep) && (line.costAmount || 0) > 0) {
      shiftOwnRepairCost(rep, -(line.costAmount || 0), now, 'line-cancelled');
    }
    reverseOwnWork(lineId, now, { mirror: true });
    for (const g of linkedGp) {
      db.run(`DELETE FROM gold_payables WHERE id = ?`, [g.id as string]);
      trackDelete('gold_payables', g.id as string);
    }

    // 2) Linkierte Expense reversen + loeschen (inkl. Payments, sonst orphan FKs).
    if (line.expenseId) {
      safePost(`reverseSource(EXPENSE,${line.expenseId}) [line-cancel]`, () => {
        if (hasReversalFor('EXPENSE', line.expenseId!)) return;
        // Owner 19.11.2026 — am Tag der Kostenbuchung (oben geprüft), nicht heute.
        reverseSource('EXPENSE', line.expenseId!, now, { mirrorOriginalDates: true });
      });
      deleteExpensePaymentsTracked(line.expenseId); // v0.8.118 — jede Zahlung dem Abgleich melden
      db.run(`DELETE FROM expenses WHERE id = ?`, [line.expenseId]);
      trackDelete('expenses', line.expenseId);
    }

    // 3) Die repair_line selbst loeschen (statt Status-Flag).
    db.run(`DELETE FROM repair_lines WHERE id = ?`, [lineId]);
    trackDelete('repair_lines', lineId);

    saveDatabase();
    get().loadRepairLines();
    get().recomputeRepairAggregates(line.repairId, { assignedWorkshopSupplierId: feeKopf, headerFeeWorkshopSupplierId: feeKopf });
  },

  // Salesforce-Pattern: legacy repairs.workshop_supplier_id + actual_cost werden
  // aus den OPEN Lines abgeleitet, damit alle bestehenden Read-Pfade
  // (supplierStore.getLedger, Reports, etc.) ohne Code-Aenderung weiter
  // funktionieren. Bei N Lines (>1) gilt: workshop_supplier_id=NULL, actual_cost=SUM.
  // v0.7.6 — repair_type wurde nur hochgestuft (Internal + Werkstattzeile → Hybrid, External + eigene Zeile → Hybrid,
  // Hybrid bleibt). REPAIR-TYPE FINAL CORRECTION — jetzt `decideRepairType` (aktive Arbeit statt Vorwahl); das alte
  // Verhalten bleibt der Rückfall, wann immer die neue Art Kosten oder Statusweg berühren würde.
  // REPAIR-REDESIGN FOLLOW-UP — Werkstatt und Hochstufung lesen NUR Arbeitszeilen (ohne `material_kind`, oder der
  // Lohnposten „labor" — dieselbe Abgrenzung wie die Werkstatt-Nutzung im Lieferantenstamm). Ein Materiallieferant
  // ist keine Werkstatt: er stuft nicht mehr auf „hybrid" hoch und steht nicht mehr in `workshop_supplier_id`; eigenes
  // Material stuft eine Fremdreparatur nicht hoch. `actual_cost` bleibt die Summe ALLER offenen Zeilen (Arbeit + Material).
  recomputeRepairAggregates: (repairId, opts) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const lines = get().repairLines.filter(l => l.repairId === repairId && l.status === 'OPEN');
    const workLines = lines.filter(l => !l.materialKind || l.materialKind === 'labor');
    const supplierIds = Array.from(new Set(workLines.map(l => l.supplierId).filter(Boolean) as string[]));
    const totalCost = lines.reduce((s, l) => s + (l.costAmount || 0), 0);
    // REPAIR COST FINAL SAFETY — galt VOR dieser Änderung die Altgebühr im Kopf, bleibt ihre Werkstatt, bis eine
    // Werkstatt-Arbeitszeile kommt. Dann endet die Gebühr (und mit ihr nach „ready" die Kopfbuchung, s. unten).
    const feeKopf = opts?.headerFeeWorkshopSupplierId ?? null;
    const gebuehrBleibt = !!feeKopf && supplierIds.length === 0;
    const newSupplierId = gebuehrBleibt ? feeKopf : (supplierIds.length === 1 ? supplierIds[0] : null);
    // Margin-Inputs lesen (L-13).
    const currentRow = query(
      'SELECT charge_to_customer, internal_cost, estimated_cost FROM repairs WHERE id = ?',
      [repairId]
    )[0];
    // REPAIR-TYPE FINAL CORRECTION — die Art folgt der AKTIVEN Arbeit (nicht der Vorwahl „In-house"):
    // nur eigene → internal, nur Werkstatt (auch eingeplant) → external, beides → hybrid. Gespeichert wird das nur,
    // wenn es gegenüber dem bisherigen Verhalten kosten- und statusgleich ist; sonst bleibt das bisherige Verhalten,
    // „hybrid" bleibt, und ein Konflikt steht im Protokoll (`decideRepairType`).
    const typEntscheid = repairTypeDecisionFor(repairId, workLines, totalCost, newSupplierId, opts?.assignedWorkshopSupplierId ?? null, gebuehrBleibt);
    const newType: Repair['repairType'] = typEntscheid.type;
    auditKeptRepairType(repairId, typEntscheid);
    // REPAIR COST FINAL SAFETY — ein nachgewiesener Spiegel wird beim Verlassen von „external" nicht zu eigenen Kosten.
    const vorSpiegel = get().getRepair(repairId);
    const spiegelGeaendert = applyRepairMirror(repairId, typEntscheid, now);
    const internalNachher = typEntscheid.internalCost ?? (Number(currentRow?.internal_cost) || 0);

    // L-13 — Margin nach Line-Edit mitfuehren, sonst liest Analytics (SUM(margin))
    // veraltet. Gleiche Kostenbasis + Guard wie der Status-Handler (Z.~844): nur
    // CUSTOMER-scope (charge>0), Kosten via computeRepairTotalCost (zaehlt internalCost).
    const charge = Number(currentRow?.charge_to_customer) || 0;
    const fields = ['workshop_supplier_id = ?', 'actual_cost = ?', 'repair_type = ?', 'updated_at = ?'];
    const values: (string | number | null)[] = [newSupplierId, totalCost, newType, now];
    let newMargin: number | undefined;
    if (charge > 0) {
      // POST-PARITY PP-14 — dieselbe Ableitung wie Rechnungseinstand und Ausgaben (mit der Werkstatt, die
      // die Zeilen nach diesem Nachziehen tragen), und auch bei Kosten 0 (sonst bliebe die alte Marge stehen).
      const costForMargin = computeRepairTotalCost(
        {
          repairType: newType,
          internalCost: internalNachher,
          estimatedCost: Number(currentRow?.estimated_cost) || 0,
          workshopSupplierId: newSupplierId,
        },
        totalCost,
        { headerFeeKept: gebuehrBleibt },
      );
      newMargin = charge - costForMargin;
      fields.push('margin = ?');
      values.push(newMargin);
    }
    values.push(repairId);
    db.run(`UPDATE repairs SET ${fields.join(', ')} WHERE id = ?`, values);
    trackUpdate('repairs', repairId, {
      workshopSupplierId: newSupplierId, actualCost: totalCost, repairType: newType,
      recomputedFromLines: true, ...(newMargin !== undefined ? { margin: newMargin } : {}),
    });
    // Nach „ready" sind die Kopfkosten gebucht: ändert sich `internal_cost` oder ersetzt eine Werkstatt-Arbeitszeile die
    // Altgebühr, folgt die Kopfbuchung um genau die Differenz (derselbe Abgleich wie beim Bearbeiten) — sonst stünde
    // die Gebühr als zweite Verbindlichkeit neben der Werkstattzeile.
    if ((spiegelGeaendert || (!!feeKopf && !gebuehrBleibt)) && vorSpiegel && repairHeaderCostsBooked(vorSpiegel)) {
      syncRepairHeaderCosts(repairId, now, { capitalize: ownRepairCapitalized(vorSpiegel) });
    }
    saveDatabase();
    get().loadRepairs();
  },
}));

/**
 * CENTRAL-UI-PARITY R2A — die gemeinsame Ladefunktion fuer Reparaturen.
 *
 * Zustandsfrei: kein `set`, kein `get`, kein `currentBranchId()`. Die Filiale kommt aus dem
 * Ausweis, den der Aufrufer mitbringt — am Primary aus der eigenen Sitzung, aus der Ferne aus dem
 * geprueften Absender.
 */
export function loadRepairsFor(ctx: BusinessReadContext): { repairs: Repair[] } {
  const rows = query('SELECT * FROM repairs WHERE branch_id = ? ORDER BY created_at DESC', [ctx.branchId]);
  return { repairs: rows.map(rowToRepair) };
}

/**
 * CENTRAL-UI-PARITY R2A — die gemeinsame Ladefunktion fuer die Arbeitszeilen der Reparaturen.
 *
 * Zustandsfrei: kein `set`, kein `get`, kein `currentBranchId()`. Die Filiale kommt aus dem
 * Ausweis, den der Aufrufer mitbringt — am Primary aus der eigenen Sitzung, aus der Ferne aus dem
 * geprueften Absender.
 */
export function loadRepairLinesFor(ctx: BusinessReadContext): { repairLines: RepairLine[] } {
  const rows = query('SELECT * FROM repair_lines WHERE branch_id = ? ORDER BY repair_id, position', [ctx.branchId]);
  return { repairLines: rows.map(rowToRepairLine).map(enrichLineWithExpense) };
}
