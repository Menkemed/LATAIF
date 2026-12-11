// ════════════════════════════════════════════════════════════════════════════
// POST-PARITY PP-13 + PP-14 — die Kosten einer Reparatur: EINE Domain, zwei Buchungsverträge.
//
// Vorher wirkte derselbe Werkstattbetrag über mehrere Wege: als Betriebsausgabe (Soll
// EXPENSES_OPERATING), im Einstand eigener Ware, im gespiegelten `internalCost` und im Wareneinsatz
// der Reparaturrechnung (Haben INVENTORY auch für Kundenware). Eigene Ware 300/100 ergab 100,
// Kundenware 300/100 ergab 0. Jetzt:
//
//   • Die Kosten zerfallen in drei Teile (`repairCostParts`, repair-cost.ts): eigene Arbeit, jede
//     offene Kostenzeile, und — nur ohne Zeilen mit verknüpfter Werkstatt (Altbestand) — die Gebühr.
//     JEDER Teil ist genau EINE Ausgabe: die Zeile bei „in Arbeit"/„an Werkstatt" bzw. beim Hinzufügen
//     danach (`commitRepairLineExpenses`), eigene Arbeit und Altgebühr bei „ready" (`syncRepairHeaderCosts`,
//     danach folgen sie jeder Änderung). Werkstatt → A/P an die Werkstatt; ohne Werkstatt → bezahlt über
//     `internal_paid_from`, sonst offen — dasselbe Muster wie die Werkstattgebühr des Hauses seit jeher.
//   • Das Konto folgt dem EIGENTUM (`repairCostAccount`, types.ts):
//       eigene Ware  → „Inventory"         → Soll INVENTORY; bei „ready" steigt der Einstand (Artikel + Los)
//                                            um genau diese Summe, der Verkauf bucht sie einmal als COGS aus;
//       Kundenware   → „RepairServiceCost" → Soll COGS (Dienstleistungs-Einstand), nie Bestand; die
//                                            Reparaturrechnung bucht dafür keinen zweiten Wareneinsatz.
//   • Die Zahlung ist nur Soll A/P / Haben Kasse/Bank. Rücknahmen werden VOR dem Schreiben geprüft:
//     beglichen → `REPAIR_COST_PAID`, abgerechnet → `REPAIR_ALREADY_INVOICED`, verkauft →
//     `REPAIR_COST_ALREADY_SOLD`, nie ein negativer Einstand.
// ════════════════════════════════════════════════════════════════════════════
import { getDatabase } from '@/core/db/database';
import { query, currentUserId } from '@/core/db/helpers';
import { trackUpdate } from '@/core/sync/track';
import { trackLotRow } from '@/core/lots/lot-queries';
import { computeExpenseSettlement, creditPaidForExpense, expenseHasActiveCreditSettlement } from '@/core/finance/expenseSettlement';
import { activeSourceDates, hasLedgerEntries, postExpense, postRepairOwnWork, reverseSource } from '@/core/ledger/posting';
import { createExpenseInHouse, updateExpenseInHouse } from '@/core/payables/payables-house';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { assertRepairCostDay, repairCostDayIssue } from './repair-cost-date';
import { canonicalRepairStatus, type Expense, type ExpenseCategory, type Repair } from '@/core/models/types';
import { repairCostParts, repairHeaderFeeKept } from './repair-cost';
import { REPAIR_LOT_REQUIRED, RepairActionRejected } from './repair-rules';
import { repairLotChoiceRequired } from '@/core/partners/item-participation-house';

const EPS = 0.0005;
const F = (n: unknown): number => Math.round((Number(n) || 0) * 1000);
const str = (v: unknown): string | undefined => (v === null || v === undefined || v === '' ? undefined : String(v));

/**
 * ADDITIONAL COSTS & ITEM HISTORY E1 (Owner 11.12.2026) — Kosten eigener Reparaturen sind künftig Betriebsaufwand („RepairCosts"),
 * nicht mehr Einstand. Stichtag: die Einstellung `repairs.own_cost_expense_since`, einmal beim ersten Start mit dieser Version
 * gesetzt (database.ts). Eine eigene Reparatur, die VOR dem Stichtag angelegt wurde, bleibt bis zu ihrem Ende in der alten
 * Buchungsform (Einstand) — nichts wird umgebucht. Ohne Stichtag (Datenbank vor dem ersten Start dieser Version) gilt die alte Form.
 */
export const REPAIR_OWN_COST_EXPENSE_SINCE = 'repairs.own_cost_expense_since';
export function repairCapitalizes(repairId: string | null | undefined): boolean {
  if (!repairId) return false;
  const r = query('SELECT repair_scope, created_at FROM repairs WHERE id = ?', [repairId])[0];
  if (!r || r.repair_scope !== 'OWN') return false;
  const since = String(query('SELECT MIN(value) AS v FROM settings WHERE key = ?', [REPAIR_OWN_COST_EXPENSE_SINCE])[0]?.v ?? '');
  if (!since) return true;
  return String(r.created_at ?? '') < since;
}

/** Die Kategorie der Reparaturkosten: Kundenware → „RepairServiceCost" (COGS); eigene Ware → „RepairCosts" (Aufwand), nur eine
 *  alte, schon aktivierende eigene Reparatur (`repairCapitalizes`) weiter „Inventory". */
export function repairCostCategory(scope: string | null | undefined, repairId?: string | null): ExpenseCategory {
  if (scope !== 'OWN') return 'RepairServiceCost';
  return repairCapitalizes(repairId) ? 'Inventory' : 'RepairCosts';
}

/** Steht der Einstand dieser Reparatur schon im Artikel? Nur eine alte aktivierende eigene Reparatur, einmal bei „ready". */
export function ownRepairCapitalized(r: Pick<Repair, 'id' | 'repairScope' | 'completedAt' | 'status'>): boolean {
  return r.repairScope === 'OWN' && !!r.completedAt && canonicalRepairStatus(r.status) === 'READY' && repairCapitalizes(r.id);
}

/** Sind die Kopfkosten (eigene Arbeit, Altgebühr) gebucht? Einmal bei „ready" — danach folgen sie jeder Änderung. */
export function repairHeaderCostsBooked(r: Pick<Repair, 'status'>): boolean {
  const c = canonicalRepairStatus(r.status);
  return c === 'READY' || c === 'DELIVERED';
}

function openLineTotal(repairId: string): number {
  return Number(query(`SELECT COALESCE(SUM(cost_amount), 0) AS t FROM repair_lines WHERE repair_id = ? AND status = 'OPEN'`,
    [repairId])[0]?.t) || 0;
}

/**
 * REPAIR COST FINAL SAFETY — `repairHeaderFeeKept` aus der Datenbank. Owner 12.11.2026 — `statt`: Art/Werkstatt, wie sie
 * NACH einer Änderung gelten würden (die Zeilen bleiben dieselben) — für die Regel „keine neuen Kopfkosten".
 */
export function repairHeaderFeeKeptInDb(repairId: string, statt?: { repairType?: string | null; workshopSupplierId?: string | null }): boolean {
  const r = query('SELECT repair_type, workshop_supplier_id FROM repairs WHERE id = ?', [repairId])[0];
  if (!r) return false;
  const zeilen = query(`SELECT supplier_id, material_kind, material_details FROM repair_lines WHERE repair_id = ? AND status = 'OPEN'`, [repairId]);
  return repairHeaderFeeKept(
    statt ? { repairType: str(statt.repairType), workshopSupplierId: str(statt.workshopSupplierId) }
      : { repairType: str(r.repair_type), workshopSupplierId: str(r.workshop_supplier_id) },
    zeilen.map((l) => {
      let materialDetails: { headerFeeSeparate?: boolean } | null = null;
      try { materialDetails = l.material_details ? JSON.parse(String(l.material_details)) : null; } catch { /* kein Zeichen */ }
      return { supplierId: str(l.supplier_id), materialKind: str(l.material_kind), materialDetails };
    }),
  );
}

/** Die Werkstatt, deren Gebühr im Kopf JETZT gilt (Altbestand); sonst `null`. Vor einer Zeilenänderung zu lesen. */
export function repairHeaderFeeWorkshop(repairId: string): string | null {
  const r = query('SELECT repair_type, internal_cost, estimated_cost, workshop_supplier_id FROM repairs WHERE id = ?', [repairId])[0];
  if (!r) return null;
  const parts = repairCostParts({
    repairType: str(r.repair_type), internalCost: Number(r.internal_cost) || 0,
    estimatedCost: r.estimated_cost === null || r.estimated_cost === undefined ? null : Number(r.estimated_cost),
    workshopSupplierId: str(r.workshop_supplier_id),
  }, openLineTotal(repairId), { headerFeeKept: repairHeaderFeeKeptInDb(repairId) });
  return parts.fee > EPS ? (str(r.workshop_supplier_id) ?? null) : null;
}

/** Das Los, das die Reparaturkosten trägt: das gewählte, sonst das älteste aktive (FIFO wie der Verkauf). */
function costLot(productId: string, lotId: string | null | undefined): { id: string; qty: number; unitCost: number } | null {
  const rows = lotId
    ? query(`SELECT id, qty_remaining, unit_cost FROM stock_lots WHERE id = ? AND status != 'CANCELLED' AND qty_remaining > 0`, [lotId])
    : query(`SELECT id, qty_remaining, unit_cost FROM stock_lots
              WHERE product_id = ? AND status = 'ACTIVE' AND qty_remaining > 0
              ORDER BY acquired_at ASC, id ASC LIMIT 1`, [productId]);
  const r = rows[0];
  return r ? { id: String(r.id), qty: Number(r.qty_remaining) || 1, unitCost: Number(r.unit_cost) || 0 } : null;
}

/**
 * Verschiebt den Einstand des Artikels (`purchase_price`) und seines Loses (`unit_cost` je Stück) um
 * `delta`. Geprüft VOR dem Schreiben: ist das Stück verkauft (kein aktives Los mehr), steckt der Einstand
 * im Wareneinsatz — weder Zu- noch Abgang ist dann noch richtig (Nein); ein negativer Einstand ebenso.
 */
export function shiftOwnRepairCost(r: Pick<Repair, 'id' | 'productId' | 'lotId'>, delta: number, now: string, why: string): void {
  if (!r.productId || !Number.isFinite(delta) || Math.abs(delta) < EPS) return;
  const p = query('SELECT purchase_price, stock_status FROM products WHERE id = ?', [r.productId])[0];
  if (!p) throw new RepairActionRejected('PRODUCT_NOT_FOUND', 'the repaired item is no longer in stock records');
  // v0.8.101 S3 — gemischte Lose (eigen + gemeinsam mit Partner): ohne gewähltes Los keine stille FIFO-Zuordnung.
  if (!r.lotId && repairLotChoiceRequired(r.productId)) {
    throw new RepairActionRejected(REPAIR_LOT_REQUIRED,
      'this item has several stock lots and one of them was bought together with a partner — set the repaired lot on this repair first');
  }
  const lot = costLot(r.productId, r.lotId);
  const hasLots = Number(query('SELECT COUNT(*) AS c FROM stock_lots WHERE product_id = ?', [r.productId])[0]?.c) > 0;
  if (String(p.stock_status) === 'sold' || (hasLots && !lot)) {
    throw new RepairActionRejected('REPAIR_COST_ALREADY_SOLD',
      'the item is already sold — its cost is part of the cost of sales and is not changed any more');
  }
  if ((Number(p.purchase_price) || 0) + delta < -EPS || (lot && lot.unitCost + delta / lot.qty < -EPS)) {
    throw new RepairActionRejected('REPAIR_COST_NEGATIVE', 'taking this cost back would make the item cost negative');
  }
  const db = getDatabase();
  db.run(`UPDATE products SET purchase_price = COALESCE(purchase_price, 0) + ?, updated_at = ? WHERE id = ?`, [delta, now, r.productId]);
  trackUpdate('products', r.productId, { purchasePriceDelta: delta, fromRepair: r.id, reason: why });
  if (lot) {
    db.run(`UPDATE stock_lots SET unit_cost = unit_cost + ? WHERE id = ?`, [delta / lot.qty, lot.id]);
    trackLotRow(lot.id, 'update');
  }
}

// ── Eigene Arbeit / eigener Bestand: aktivierte Eigenleistung (keine Verbindlichkeit, kein Geldfluss) ──
// Die Kostenzeile „In-house" (Maske: „own labor / own stock … no A/P booking") und die eigenen Kosten ohne
// Zahlweg sind kein Zahlungsanspruch: `postRepairOwnWork` — Soll INVENTORY bzw. COGS / Haben EXPENSES_OPERATING.
// Mit Zahlweg (`internal_paid_from`) sind die eigenen Kosten dagegen real bezahlt: eine Ausgabe gegen Kasse/Bank.

/** Was für diese Quelle (Zeile oder Reparatur) als eigene Arbeit gebucht und nicht storniert ist. */
function ownWorkPosted(sourceId: string): number {
  return Number(query(`SELECT COALESCE(SUM(e1.amount), 0) AS t FROM ledger_entries e1
     WHERE e1.source_module = 'REPAIR_OWN_WORK' AND e1.source_id = ? AND e1.direction = 'DEBIT' AND e1.reverses_entry_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`, [sourceId])[0]?.t) || 0;
}
export function hasOwnWork(sourceId: string): boolean {
  return ownWorkPosted(sourceId) > EPS;
}
/** Ist die eigene Arbeit dieser Quelle schon GENAU in dieser Höhe gebucht (dann bucht `syncOwnWork` nichts)? */
export function ownWorkBookedAt(sourceId: string, amount: number): boolean {
  const posted = ownWorkPosted(sourceId);
  return posted > EPS && F(posted) === F(amount);
}
/**
 * Bringt die eigene Arbeit einer Quelle auf ihren Betrag — genau einmal, Änderung = Storno + Neubuchung.
 * Owner 12.11.2026 — `occurredAt`: das Kostendatum der Zeile (ohne Angabe wie bisher der Tag der Buchung).
 */
export function syncOwnWork(sourceId: string, repairId: string, scope: string | null | undefined, target: number, now: string, occurredAt?: string,
  opts: { mirror?: boolean } = {}): void {
  // E1 — eigene Arbeit an eigener Ware wird nur in einer alten (vor dem Stichtag angelegten) Reparatur auf INVENTORY umgegliedert; sonst
  // bleibt sie, was sie ist (Lohn/Material = Betriebsaufwand), und es wird nichts gebucht.
  if (scope === 'OWN' && !repairCapitalizes(repairId)) target = 0;
  const posted = ownWorkPosted(sourceId);
  if (F(posted) === F(target)) return;
  // Owner 19.11.2026 — eine KORREKTUR (Betrag einer gebuchten Zeile) nimmt die alte Buchung an ihrem eigenen Tag zurück
  // (`mirror`, vorher geprüft: `assertCostCorrectionOpen`); ohne die Option wie bisher am Tag der Änderung.
  if (posted > EPS) reverseSource('REPAIR_OWN_WORK', sourceId, now, opts.mirror ? { mirrorOriginalDates: true } : {});
  if (F(target) > 0) {
    postRepairOwnWork({ sourceId, repairId, account: scope === 'OWN' ? 'INVENTORY' : 'COGS', amount: target, occurredAt: occurredAt || now });
  }
}

/** Der Tag, an dem die lebende eigene Arbeit dieser Quelle gebucht ist (JJJJ-MM-TT) — oder ''. */
function ownWorkDay(sourceId: string): string {
  return String(query(`SELECT e1.occurred_at AS d FROM ledger_entries e1
     WHERE e1.source_module = 'REPAIR_OWN_WORK' AND e1.source_id = ? AND e1.direction = 'DEBIT' AND e1.reverses_entry_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)
     ORDER BY e1.occurred_at DESC LIMIT 1`, [sourceId])[0]?.d ?? '').slice(0, 10);
}
export function reverseOwnWork(sourceId: string, now: string, opts: { mirror?: boolean } = {}): void {
  if (ownWorkPosted(sourceId) > EPS) reverseSource('REPAIR_OWN_WORK', sourceId, now, opts.mirror ? { mirrorOriginalDates: true } : {});
}

/**
 * Owner 19.11.2026 — Kostenkorrekturen (Betrag ändern, nicht entstandene Kosten stornieren) stehen am URSPRÜNGLICHEN
 * Buchungstag. Jeder noch wirksame Buchungstag der genannten Quellen muss dafür offen sein: nicht vor dem Buchungsstichtag,
 * nicht in einem eingereichten/bezahlten VAT-Quartal. Sonst ein verständliches Nein — VOR jedem Schreiben.
 */
export function assertCostCorrectionOpen(
  sources: ReadonlyArray<{ module: 'EXPENSE' | 'REPAIR_OWN_WORK'; id: string | null | undefined }>,
  branchId: string, nowMs: number, what: string,
): void {
  for (const s of sources) {
    if (!s.id) continue;
    for (const d of activeSourceDates(s.module, s.id)) {
      const issue = repairCostDayIssue(String(d).slice(0, 10), branchId, nowMs, 'The original booking day of this cost');
      if (issue) {
        throw new RepairActionRejected(issue.code,
          `${issue.message}. ${what} would correct that booking on its original day — that period is locked; nothing was changed.`);
      }
    }
  }
}

/**
 * Owner 19.11.2026 — die noch gebuchten Kosten einer Reparatur (Werkstatt-/Kopfausgaben ohne Kartengebühr, eigene Arbeit an
 * Reparatur oder Zeile). Entstandene Kosten bleiben beim Storno als Firmenaufwand; was nicht entstanden ist, nimmt
 * „Cancel line" am ursprünglichen Tag zurück. Gelöscht wird eine Reparatur deshalb nur ohne gebuchte Kosten.
 */
export function repairBookedCosts(repairId: string): { count: number; amount: number } {
  const ausgaben = query(
    `SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS t FROM expenses
      WHERE related_module = 'repair' AND related_entity_id = ? AND status != 'CANCELLED' AND category != 'CardFees'`, [repairId])[0];
  let count = Number(ausgaben?.c) || 0;
  let amount = Number(ausgaben?.t) || 0;
  const quellen = [repairId, ...query('SELECT id FROM repair_lines WHERE repair_id = ?', [repairId]).map((r) => String(r.id))];
  for (const q of quellen) {
    const eigen = ownWorkPosted(q);
    if (eigen > EPS) { count += 1; amount += eigen; }
  }
  return { count, amount: Math.round(amount * 1000) / 1000 };
}

/** Eine schon (bar oder per Guthaben) beglichene Reparaturkosten-Ausgabe bleibt — ihre Zeile ist nicht mehr stornierbar. */
export function assertRepairCostUnsettled(expenseId: string | null | undefined): void {
  if (!expenseId) return;
  const e = query('SELECT COALESCE(paid_amount, 0) AS paid FROM expenses WHERE id = ?', [expenseId])[0];
  if ((Number(e?.paid) || 0) > 0 || expenseHasActiveCreditSettlement(expenseId)) {
    throw new RepairActionRejected('REPAIR_COST_PAID',
      'this repair cost is already paid — it stays; settle it with the workshop instead');
  }
}

function expenseOfRow(r: Record<string, unknown>): Expense {
  return {
    id: String(r.id), expenseNumber: String(r.expense_number ?? ''), branchId: String(r.branch_id ?? ''),
    category: r.category as ExpenseCategory, amount: Number(r.amount) || 0, paidAmount: Number(r.paid_amount) || 0,
    paymentMethod: (r.payment_method as Expense['paymentMethod']) || 'bank', expenseDate: String(r.expense_date ?? ''),
    description: str(r.description), relatedModule: str(r.related_module), relatedEntityId: str(r.related_entity_id),
    supplierId: str(r.supplier_id), status: (r.status as Expense['status']) || 'PENDING', createdAt: String(r.created_at ?? ''),
  };
}

/** Die Kopfkosten-Ausgaben der Reparatur: an keiner Zeile, in der Kategorie der Reparaturkosten. Ohne Werkstatt = eigene Arbeit, mit = Altgebühr. */
function headerExpenses(repairId: string): { own?: Record<string, unknown>; fee?: Record<string, unknown> } {
  const rows = query(
    `SELECT e.* FROM expenses e
      WHERE e.related_module = 'repair' AND e.related_entity_id = ? AND e.status != 'CANCELLED'
        AND e.category IN ('Inventory', 'RepairServiceCost', 'RepairCosts')
        AND NOT EXISTS (SELECT 1 FROM repair_lines l WHERE l.expense_id = e.id)
      ORDER BY e.created_at, e.id`, [repairId]);
  return { own: rows.find((e) => !e.supplier_id), fee: rows.find((e) => !!e.supplier_id) };
}

interface HeaderSpec { repairId: string; branchId: string; category: ExpenseCategory; now: string; paidFrom?: string; supplierId?: string; label: string }

/** Bringt EINE Kopfkosten-Ausgabe auf ihren Sollbetrag: anlegen, Betrag nachziehen (Storno + Neubuchung) oder stornieren. */
function adjustHeaderExpense(existing: Record<string, unknown> | undefined, target: number, s: HeaderSpec): void {
  if (!existing) {
    if (F(target) <= 0) return;
    const method = s.paidFrom === 'cash' || s.paidFrom === 'bank' || s.paidFrom === 'benefit' ? s.paidFrom : 'bank';
    let userId = '';
    try { userId = currentUserId(); } catch { /* ohne Sitzung schreibt der Haushaltsweg ohne Urheber */ }
    createExpenseInHouse({
      category: s.category, amount: target, paymentMethod: method, expenseDate: s.now.split('T')[0],
      description: s.label, initialPaid: s.paidFrom && !s.supplierId ? target : 0, supplierId: s.supplierId,
      relatedModule: 'repair', relatedEntityId: s.repairId,
    }, { branchId: s.branchId, userId, now: s.now });
    return;
  }
  const id = String(existing.id);
  const amount = Number(existing.amount) || 0;
  if (F(target) === F(amount)) return;
  const paid = Number(existing.paid_amount) || 0;
  const credit = creditPaidForExpense(id);
  if (F(target) < F(paid) + F(credit)) {
    throw new RepairActionRejected('REPAIR_COST_PAID', 'this repair cost is already paid — it cannot go below what is paid');
  }
  const db = getDatabase();
  if (F(target) <= 0) {
    db.run(`UPDATE expenses SET status = 'CANCELLED' WHERE id = ?`, [id]);
    if (hasLedgerEntries('EXPENSE', id)) reverseSource('EXPENSE', id, s.now);
    trackUpdate('expenses', id, { status: 'CANCELLED', fromRepair: s.repairId });
    return;
  }
  const status = computeExpenseSettlement(target, paid, credit, String(existing.status)).status;
  db.run(`UPDATE expenses SET amount = ?, status = ? WHERE id = ?`, [target, status, id]);
  if (hasLedgerEntries('EXPENSE', id)) reverseSource('EXPENSE', id, s.now);
  postExpense(expenseOfRow(query('SELECT * FROM expenses WHERE id = ?', [id])[0]));
  trackUpdate('expenses', id, { amount: target, status, fromRepair: s.repairId });
}

/**
 * Die Kopfkosten (eigene Arbeit, Altgebühr) auf den Stand der Reparatur bringen — bei „ready" zum
 * ersten Mal, danach nach jeder Änderung. Eigene Ware: der Einstand folgt um genau die Differenz
 * (`capitalize`, nur wenn schon kapitalisiert). Eine abgerechnete Reparatur ändert ihre Kosten nicht mehr.
 */
export function syncRepairHeaderCosts(repairId: string, now: string, opts: { capitalize: boolean }): void {
  const r = query(`SELECT id, branch_id, repair_number, repair_scope, repair_type, internal_cost, estimated_cost,
      workshop_supplier_id, internal_paid_from, invoice_id, product_id, lot_id FROM repairs WHERE id = ?`, [repairId])[0];
  if (!r) return;
  const parts = repairCostParts({
    repairType: str(r.repair_type), internalCost: Number(r.internal_cost) || 0,
    estimatedCost: r.estimated_cost === null || r.estimated_cost === undefined ? null : Number(r.estimated_cost),
    workshopSupplierId: str(r.workshop_supplier_id),
  }, openLineTotal(repairId), { headerFeeKept: repairHeaderFeeKeptInDb(repairId) });
  const { own, fee } = headerExpenses(repairId);
  const paidFrom = str(r.internal_paid_from);
  const absorbed = ownWorkPosted(repairId);
  const dOwn = parts.own - ((own ? Number(own.amount) || 0 : 0) + absorbed);
  const dFee = parts.fee - (fee ? Number(fee.amount) || 0 : 0);
  const feeMoved = !!fee && parts.fee > 0 && str(fee.supplier_id) !== str(r.workshop_supplier_id);
  // Die Buchungsform der eigenen Kosten folgt dem Zahlweg: bezahlt → Ausgabe gegen Kasse/Bank; ohne → Eigenleistung.
  const formMoved = (!!paidFrom && absorbed > EPS) || (!paidFrom && !!own);
  if (Math.abs(dOwn) < EPS && Math.abs(dFee) < EPS && !feeMoved && !formMoved) return;
  if (str(r.invoice_id)) {
    throw new RepairActionRejected('REPAIR_ALREADY_INVOICED',
      'this repair is already invoiced — its costs are part of the invoice and are not changed any more');
  }
  const scope = str(r.repair_scope) ?? 'CUSTOMER';
  const nr = str(r.repair_number) ?? '';
  const base = { repairId, branchId: str(r.branch_id) ?? '', category: repairCostCategory(scope, repairId), now, paidFrom: str(r.internal_paid_from) };
  if (paidFrom) {
    // Real bezahlt: EINE Ausgabe, bezahlt über den Zahlweg (Soll INVENTORY/COGS, über A/P gegen Kasse/Bank).
    syncOwnWork(repairId, repairId, scope, 0, now);
    adjustHeaderExpense(own, parts.own, { ...base, label: `${nr} · own work` });
  } else {
    // Ohne Zahlweg: aktivierte Eigenleistung — keine Verbindlichkeit, kein Geldfluss. Eine schon bezahlte
    // Ausgabe lässt sich nicht zurück in Eigenleistung verwandeln (`REPAIR_COST_PAID`).
    if (own) adjustHeaderExpense(own, 0, { ...base, label: `${nr} · own work` });
    syncOwnWork(repairId, repairId, scope, parts.own, now);
  }
  const workshop = { ...base, supplierId: str(r.workshop_supplier_id), label: `External repair ${nr}` };
  if (feeMoved) {
    adjustHeaderExpense(fee, 0, workshop);
    adjustHeaderExpense(undefined, parts.fee, workshop);
  } else {
    adjustHeaderExpense(fee, parts.fee, workshop);
  }
  if (opts.capitalize && scope === 'OWN') {
    shiftOwnRepairCost({ id: repairId, productId: str(r.product_id), lotId: str(r.lot_id) }, dOwn + dFee, now, 'header-cost');
  }
}

// ── REPAIR COST DATE (Owner 12.11.2026) — „Edit Cost Date": das Kostendatum einer Zeile ändern, auch nach Zahlung ─────

export interface RepairCostDateChanged { lineId: string; repairId: string; from: string; to: string; rebooked: 'expense' | 'own_work' | 'none' }

/** Ist das eigene Stück dieser Reparatur schon verkauft? (Dieselbe Erkennung wie `shiftOwnRepairCost`.) */
function ownRepairItemSold(productId: string | undefined, lotId: string | undefined): boolean {
  if (!productId) return false;
  const p = query('SELECT stock_status FROM products WHERE id = ?', [productId])[0];
  if (!p) return false;
  if (String(p.stock_status) === 'sold') return true;
  const hasLots = Number(query('SELECT COUNT(*) AS c FROM stock_lots WHERE product_id = ?', [productId])[0]?.c) > 0;
  return hasLots && !costLot(productId, lotId);
}

/**
 * Das Kostendatum einer Zeile ändern — mit kurzem Pflichtgrund, auch nach Zahlung. Der Betrag, das Lager (Los-Einstand),
 * die Partneranteile und der Zahlungstag bleiben unverändert; nur der TAG der Kostenbuchung wandert:
 *   • Werkstatt/Material (Ausgabe): derselbe Weg wie „Ausgabe bearbeiten" — `updateExpenseInHouse` mit
 *     `mirrorOriginalDates`: die alte Buchung wird an IHREM Tag gegengebucht, die neue steht am neuen Tag;
 *   • In-house (aktivierte Eigenleistung): Gegenbuchung am alten Tag, Neubuchung am neuen Tag;
 *   • noch nicht gebucht (vor „In Progress", Goldschuld in Gramm): nur das Datum der Zeile.
 * Verständlich abgelehnt, VOR jedem Schreiben: abgerechnete Reparatur, stornierte Zeile, kein Grund, ungültiger/künftiger
 * Tag, alter oder neuer Tag in einer geschlossenen Periode (Eröffnung, eingereichtes VAT-Quartal), ein neuer Tag NACH
 * einer Zahlung dieser Kosten, oder das eigene Stück ist schon verkauft (sein Einstand steckt im Wareneinsatz).
 */
export function changeRepairLineCostDateInHouse(
  lineId: string, newDay: unknown, reason: unknown, ctx: { branchId?: string; userId?: string; now: string },
): RepairCostDateChanged {
  const l = query('SELECT id, repair_id, status, supplier_id, expense_id, cost_date, position FROM repair_lines WHERE id = ?', [lineId])[0];
  if (!l) throw new RepairActionRejected('LINE_NOT_FOUND', 'no such cost line');
  if (String(l.status) !== 'OPEN') throw new RepairActionRejected('LINE_NOT_OPEN', `this cost line is "${String(l.status)}" — its date is not changed`);
  const repairId = String(l.repair_id);
  const r = query('SELECT id, branch_id, repair_number, repair_scope, invoice_id, product_id, lot_id, received_at, created_at FROM repairs WHERE id = ?', [repairId])[0];
  if (!r) throw new RepairActionRejected('REPAIR_NOT_FOUND', 'no such repair');
  if (str(r.invoice_id)) {
    throw new RepairActionRejected('REPAIR_ALREADY_INVOICED', 'this repair is already invoiced — its cost lines are frozen, also their date');
  }
  const grund = typeof reason === 'string' ? reason.trim() : '';
  if (grund.length < 3) throw new RepairActionRejected('REPAIR_COST_DATE_REASON_REQUIRED', 'give a short reason for changing the cost date');
  if (grund.length > 200) throw new RepairActionRejected('REPAIR_COST_DATE_REASON_TOO_LONG', 'keep the reason short (at most 200 characters)');
  const branchId = ctx.branchId || str(r.branch_id) || '';
  const nowMs = Date.parse(ctx.now) || Date.now();
  const to = assertRepairCostDay(newDay, branchId, nowMs, 'The new cost date');

  const expenseId = str(l.expense_id);
  const exp = expenseId ? query("SELECT id, expense_date, status FROM expenses WHERE id = ? AND status != 'CANCELLED'", [expenseId])[0] : undefined;
  const eigenTag = ownWorkPosted(lineId) > EPS ? ownWorkDay(lineId) : '';
  const gebucht: RepairCostDateChanged['rebooked'] = exp ? 'expense' : eigenTag ? 'own_work' : 'none';
  const from = gebucht === 'expense' ? String(exp?.expense_date ?? '').slice(0, 10)
    : gebucht === 'own_work' ? eigenTag
    : (str(l.cost_date) ?? String(r.received_at || r.created_at || '').slice(0, 10));
  if (from === to) throw new RepairActionRejected('REPAIR_COST_DATE_UNCHANGED', `the cost date is already ${to}`);

  if (gebucht !== 'none') {
    // Die alte Buchung wird an IHREM Tag gegengebucht — auch dieser Tag muss offen sein.
    const alt = repairCostDayIssue(from, branchId, nowMs, 'The current cost date');
    if (alt && alt.code !== 'REPAIR_COST_DATE_INVALID') {
      throw new RepairActionRejected(alt.code, `${alt.message} — the booked cost is not moved out of it`);
    }
    // E1 — nur eine alte aktivierende Reparatur hat ihren Einstand im Wareneinsatz; Aufwand-Kosten dürfen auch nach dem Verkauf wandern.
    if (str(r.repair_scope) === 'OWN' && repairCapitalizes(repairId) && ownRepairItemSold(str(r.product_id), str(r.lot_id))) {
      throw new RepairActionRejected('REPAIR_COST_ALREADY_SOLD',
        'the repaired item is already sold — its cost is part of the cost of sales; the cost date is not changed any more');
    }
  }
  if (exp) {
    const ersteZahlung = String(query('SELECT MIN(substr(paid_at, 1, 10)) AS d FROM expense_payments WHERE expense_id = ?', [String(exp.id)])[0]?.d ?? '');
    if (ersteZahlung && to > ersteZahlung) {
      throw new RepairActionRejected('REPAIR_COST_DATE_AFTER_PAYMENT',
        `the cost was already paid on ${ersteZahlung} — the cost date cannot be after a payment (the payment date stays as it is)`);
    }
  }

  const db = getDatabase();
  if (exp) {
    updateExpenseInHouse(String(exp.id), { expenseDate: to }, { branchId, userId: ctx.userId || '', now: ctx.now }, undefined, { mirrorOriginalDates: true });
  } else if (gebucht === 'own_work') {
    const betrag = ownWorkPosted(lineId);
    reverseSource('REPAIR_OWN_WORK', lineId, ctx.now, { mirrorOriginalDates: true });
    postRepairOwnWork({ sourceId: lineId, repairId, account: str(r.repair_scope) === 'OWN' ? 'INVENTORY' : 'COGS', amount: betrag, occurredAt: to });
  }
  db.run('UPDATE repair_lines SET cost_date = ?, updated_at = ? WHERE id = ?', [to, ctx.now, lineId]);
  trackUpdate('repair_lines', lineId, { costDate: to, costDateFrom: from, reason: grund });
  logAuditOrThrow({
    module: 'repairs', entityType: 'repair_line', entityId: lineId, action: 'UPDATE', field: 'cost_date',
    oldValue: from, newValue: `${to} · ${grund}`,
    ...(ctx.userId || ctx.branchId ? { actor: { userId: ctx.userId, branchId } } : {}),
  });
  return { lineId, repairId, from, to, rebooked: gebucht };
}
