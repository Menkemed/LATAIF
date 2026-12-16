// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ADDITIONAL COSTS & ITEM HISTORY (Owner 11.12.2026) — was an einem Artikel gemacht wurde und was es gekostet hat.
//
// Vertrag:
//   • Jede Zusatzkost eines Artikels (Versand, Reparatur, Polishing, Ersatzteile, Sonstiges) ist AUSSCHLIESSLICH eine
//     Ausgabe (`expenses`, Soll Betriebsaufwand). Einkaufspreis, Lagerwert und Los-Einstand bleiben unverändert; die
//     Margen-VAT rechnet weiter nur mit dem Einkaufspreis. Die Kost mindert den tatsächlichen Gewinn, nicht die Marge.
//   • EINE Ausgabe kann mehreren Artikeln zugeordnet sein (gleichmäßig oder manuell, Summe = Ausgabebetrag, in Fils; der
//     Rest der gleichmäßigen Teilung steht auf dem letzten Artikel). Die Ausgabe wird genau einmal gebucht.
//   • Eine bestehende Ausgabe lässt sich verknüpfen (keine zweite Buchung). Reparaturkosten stehen über die Reparatur in der
//     Historie (keine zweite Zuordnung, keine doppelte Gewinnminderung).
//   • Arbeiten ohne Kosten (Polishing im Haus, Zifferblatt getauscht …) sind reine Einträge — keine Buchung.
//   • Erlaubt auch nach Teil- oder Vollverkauf. Keine Verteilung auf den Lagerwert.
//   • Hinzufügen, Ändern, Entfernen: Protokoll (audit_log), in der Transaktion des Aufrufers (Primary: `runOnPrimary`,
//     PC2: Fernbefehl `item_costs.change`). Die Tabelle ist primary-only und ohne Changelog wie cost_corrections (PC2 liest
//     über `item_costs.product.get`); die Ausgaben selbst gehen wie jede Ausgabe in den Changelog.
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { v4 as uuid } from 'uuid';
import { getDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId } from '@/core/db/helpers';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { canonicalRole, type ExpenseCategory } from '@/core/models/types';
import { runOnPrimary } from '@/core/data/primary-action';
import { isClientMode } from '@/core/bridge/client-mode';
import { useAuthStore } from '@/stores/authStore';
import { createExpenseInHouse } from '@/core/payables/payables-house';
import { expenseHasActiveCreditSettlement } from '@/core/finance/expenseSettlement';
import { repairCostDayIssue } from '@/core/repairs/repair-cost-date';
import { payloadHash } from '@/core/bulk/bulk-math';
import { hasLedgerEntries, reverseSource } from '@/core/ledger/posting';
import { trackUpdate } from '@/core/sync/track';
import { repairLotChoiceRequired } from '@/core/partners/item-participation-house';
import { setRemoved } from './item-cost-entries';
export { followExpenseAmount, releaseItemCostsOfExpense } from './item-cost-entries';

export const OP_ITEM_COSTS_CHANGE = 'item_costs.change';

export const ITEM_COST_CATEGORIES = ['SHIPPING', 'REPAIR', 'POLISHING', 'SPARE_PARTS', 'OTHER'] as const;
export type ItemCostCategory = typeof ITEM_COST_CATEGORIES[number];
export const ITEM_COST_CATEGORY_LABEL: Readonly<Record<ItemCostCategory, string>> = {
  SHIPPING: 'Transportation / Shipping', REPAIR: 'Repair', POLISHING: 'Polishing', SPARE_PARTS: 'Spare Parts', OTHER: 'Other',
};
/** Die Ausgabe-Kategorie der Buchung: bestehende Betriebsaufwand-Kategorien (keine aktivierende). */
export const ITEM_COST_EXPENSE_CATEGORY: Readonly<Record<ItemCostCategory, ExpenseCategory>> = {
  SHIPPING: 'Transport', REPAIR: 'RepairCosts', POLISHING: 'RepairCosts', SPARE_PARTS: 'RepairCosts', OTHER: 'Miscellaneous',
};
export const isItemCostCategory = (v: unknown): v is ItemCostCategory => (ITEM_COST_CATEGORIES as readonly unknown[]).includes(v);

export const ITEM_COST_ACTIONS = ['add', 'link', 'note', 'update', 'remove'] as const;
export type ItemCostAction = typeof ITEM_COST_ACTIONS[number];
export const ITEM_COST_KEYS = [
  'actionId', 'action', 'entryId', 'expectedRevision', 'productIds', 'split', 'shares', 'category', 'description', 'amount',
  'entryDate', 'supplierId', 'paymentMethod', 'paidNow', 'expenseId', 'reason',
] as const;

export class ItemCostRejected extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; this.name = 'ItemCostRejected'; }
}
const nein = (code: string, message: string): ItemCostRejected => new ItemCostRejected(code, message);

export interface ItemCostCtx { branchId: string; userId: string; now: string; role?: string }

export interface ItemCostInput {
  actionId?: unknown; action?: unknown; entryId?: unknown; expectedRevision?: unknown; productIds?: unknown; split?: unknown;
  shares?: unknown; category?: unknown; description?: unknown; amount?: unknown; entryDate?: unknown; supplierId?: unknown;
  paymentMethod?: unknown; paidNow?: unknown; expenseId?: unknown; reason?: unknown;
}
export interface ItemCostResult { action: ItemCostAction; entryIds: string[]; expenseId: string | null; expenseNumber: string | null }

const F = (n: unknown): number => Math.round((Number(n) || 0) * 1000);
const B = (f: number): number => f / 1000;
const txt = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function assertRole(ctx: ItemCostCtx): void {
  const r = canonicalRole(ctx.role);
  if (r !== 'ADMIN' && r !== 'MANAGER') throw nein('PERMISSION_DENIED', 'only an admin or a manager may record item costs');
}

function assertDay(day: string, ctx: ItemCostCtx, label: string): void {
  const issue = repairCostDayIssue(day, ctx.branchId, Date.parse(ctx.now) || Date.now(), label);
  if (issue) throw nein(issue.code, issue.message);
}

function productIn(productId: string, branchId: string): Record<string, unknown> {
  const p = query('SELECT id, branch_id, sku FROM products WHERE id = ?', [productId])[0];
  if (!p || String(p.branch_id) !== branchId) throw nein('ITEM_COST_PRODUCT_UNKNOWN', 'this item does not exist');
  return p;
}

/** Gleichmäßig in Fils: jeder bekommt den abgerundeten Teil, der letzte den Rest. Manuell: Summe muss genau stimmen. */
export function itemCostShares(totalF: number, productIds: readonly string[], split: unknown, shares: unknown): number[] {
  const n = productIds.length;
  if (split === 'manual') {
    if (!Array.isArray(shares) || shares.length !== n) throw nein('ITEM_COST_SHARES_INVALID', 'give one amount per item');
    const f = shares.map((s) => F(s));
    if (f.some((x) => !Number.isFinite(x) || x < 0)) throw nein('ITEM_COST_SHARES_INVALID', 'every share must be 0 or more');
    const sum = f.reduce((a, b) => a + b, 0);
    if (sum !== totalF) throw nein('ITEM_COST_SHARES_SUM', `the shares add up to ${B(sum).toFixed(3)}, the cost is ${B(totalF).toFixed(3)} — they must be equal`);
    return f;
  }
  const base = Math.floor(totalF / n);
  return productIds.map((_, i) => (i === n - 1 ? totalF - base * (n - 1) : base));
}

function readProducts(input: ItemCostInput, branchId: string): string[] {
  const raw = Array.isArray(input.productIds) ? input.productIds : [];
  const ids = raw.map((x) => txt(x)).filter(Boolean);
  if (ids.length === 0) throw nein('ITEM_COST_PRODUCT_REQUIRED', 'choose at least one item');
  if (new Set(ids).size !== ids.length) throw nein('ITEM_COST_PRODUCT_TWICE', 'an item is listed twice');
  for (const id of ids) productIn(id, branchId);
  return ids;
}

/**
 * Partner P6 — eine Kost gehört zum Los, das der Artikel gerade trägt. Mehrere Lose im Lager, eines davon gemeinsam mit einem
 * Partner gekauft: nicht eindeutig, wem sie anteilig zusteht — dann keine stille Zuordnung (wie bei der eigenen Reparatur).
 * Reine Notizen (ohne Betrag) sind nicht betroffen.
 */
function assertCostLotClear(productIds: readonly string[]): void {
  for (const id of productIds) {
    if (repairLotChoiceRequired(id)) {
      throw nein('ITEM_COST_JOINT_LOT_AMBIGUOUS',
        'this item has several pieces in stock and one of them was bought together with a partner — it is not clear which piece the cost belongs to. Nothing was saved.');
    }
  }
}

function entryRow(id: string): Record<string, unknown> | undefined {
  return query('SELECT * FROM item_cost_entries WHERE id = ?', [id])[0];
}

function insertEntry(e: {
  ctx: ItemCostCtx; actionId: string; hash: string; productId: string; category: ItemCostCategory; description: string; amountF: number;
  entryDate: string; supplierId: string | null; expenseId: string | null; origin: 'CREATED' | 'LINKED' | 'NOTE';
}): string {
  const id = uuid();
  getDatabase().run(
    `INSERT INTO item_cost_entries (id, branch_id, product_id, entry_date, category, description, amount, expense_id, supplier_id, origin,
       status, action_id, payload_hash, created_at, created_by, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, 1)`,
    [id, e.ctx.branchId, e.productId, e.entryDate, e.category, e.description || null, B(e.amountF), e.expenseId, e.supplierId, e.origin,
      e.actionId, e.hash, e.ctx.now, e.ctx.userId || null],
  );
  logAuditOrThrow({
    module: 'products', entityType: 'item_cost', entityId: e.productId, action: 'CREATE', field: 'item_cost',
    newValue: { entryId: id, category: e.category, amount: B(e.amountF), expenseId: e.expenseId, origin: e.origin, description: e.description },
    actor: { userId: e.ctx.userId, branchId: e.ctx.branchId },
  });
  return id;
}

/** Eine Ausgabe, die schon anderweitig gebunden ist, wird nicht verknüpft (sonst doppelte Gewinnminderung). */
function linkableExpense(expenseId: string, branchId: string): Record<string, unknown> {
  const x = query('SELECT * FROM expenses WHERE id = ?', [expenseId])[0];
  if (!x || String(x.branch_id) !== branchId) throw nein('ITEM_COST_EXPENSE_UNKNOWN', 'this expense does not exist');
  if (String(x.status) === 'CANCELLED') throw nein('ITEM_COST_EXPENSE_CANCELLED', 'a cancelled expense is not linked');
  const mod = txt(x.related_module);
  if (mod === 'repair') throw nein('ITEM_COST_EXPENSE_REPAIR', 'this is a repair cost — it already shows in the item history through its repair');
  if (mod && mod !== 'item_cost') throw nein('ITEM_COST_EXPENSE_BOUND', `this expense belongs to ${mod} — it is not an item cost`);
  if (x.category === 'Inventory' || x.category === 'RepairServiceCost' || x.category === 'Salary' || x.category === 'CardFees') {
    throw nein('ITEM_COST_EXPENSE_CATEGORY', `an expense of the category ${String(x.category)} is not an item cost`);
  }
  const used = Number(query(`SELECT COUNT(*) AS n FROM item_cost_entries WHERE expense_id = ? AND status = 'ACTIVE'`, [expenseId])[0]?.n) || 0;
  if (used > 0) throw nein('ITEM_COST_EXPENSE_LINKED', 'this expense is already assigned to items — change that assignment instead');
  return x;
}

function groupOf(entry: Record<string, unknown>): Record<string, unknown>[] {
  if (!entry.expense_id) return [entry];
  return query(`SELECT * FROM item_cost_entries WHERE expense_id = ? AND status = 'ACTIVE' ORDER BY created_at, id`, [String(entry.expense_id)]);
}

/** Die Ausgabe, die nur für diese Kost angelegt wurde, geht mit ihr — unbezahlt storniert (Storno der Buchung), bezahlt nie. */
function cancelOwnExpense(expenseId: string, ctx: ItemCostCtx): void {
  const x = query('SELECT * FROM expenses WHERE id = ?', [expenseId])[0];
  if (!x || String(x.status) === 'CANCELLED') return;
  if ((Number(x.paid_amount) || 0) > 0 || expenseHasActiveCreditSettlement(expenseId)) {
    throw nein('ITEM_COST_PAID', `${String(x.expense_number)} is already paid — the cost stays; refund it in Expenses first`);
  }
  // Dieselbe Folge wie eine Reparatur-Kopfausgabe, die entfällt (repair-cost-booking adjustHeaderExpense): CANCELLED + Storno.
  getDatabase().run("UPDATE expenses SET status = 'CANCELLED' WHERE id = ?", [expenseId]);
  if (hasLedgerEntries('EXPENSE', expenseId)) reverseSource('EXPENSE', expenseId, ctx.now);
  trackUpdate('expenses', expenseId, { status: 'CANCELLED', fromItemCost: true });
}

// ── Die eine Hausfolge ───────────────────────────────────────────────────────────────────────────────────────────
export function changeItemCostsInHouse(input: ItemCostInput, ctx: ItemCostCtx): ItemCostResult {
  assertRole(ctx);
  const action = txt(input.action) as ItemCostAction;
  if (!(ITEM_COST_ACTIONS as readonly string[]).includes(action)) throw nein('ITEM_COST_ACTION_INVALID', 'unknown action');

  if (action === 'add' || action === 'link' || action === 'note') {
    const actionId = txt(input.actionId);
    if (actionId.length < 8 || actionId.length > 100) throw nein('ACTION_ID_REQUIRED', 'a stable action id is required');
    const hash = payloadHash({ ...input, actionId: undefined });
    const schon = query('SELECT * FROM item_cost_entries WHERE branch_id = ? AND action_id = ? ORDER BY created_at, id', [ctx.branchId, actionId]);
    if (schon.length > 0) {
      if (String(schon[0].payload_hash) !== hash) throw nein('ACTION_ID_REUSED', 'this action id was already used for something else');
      const ex = schon[0].expense_id ? String(schon[0].expense_id) : null;
      const num = ex ? String(query('SELECT expense_number FROM expenses WHERE id = ?', [ex])[0]?.expense_number ?? '') : null;
      return { action, entryIds: schon.map((r) => String(r.id)), expenseId: ex, expenseNumber: num };
    }
    const productIds = readProducts(input, ctx.branchId);
    if (action !== 'note') assertCostLotClear(productIds);
    const category = input.category;
    if (!isItemCostCategory(category)) throw nein('ITEM_COST_CATEGORY_INVALID', 'choose a category');
    const description = txt(input.description);
    if (!description) throw nein('ITEM_COST_DESCRIPTION_REQUIRED', 'describe the work or the cost');
    const supplierId = txt(input.supplierId) || null;
    if (supplierId && !query('SELECT id FROM suppliers WHERE id = ? AND branch_id = ?', [supplierId, ctx.branchId])[0]) {
      throw nein('ITEM_COST_SUPPLIER_UNKNOWN', 'this supplier does not exist');
    }

    if (action === 'note') {
      const entryDate = txt(input.entryDate) || ctx.now.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) throw nein('ITEM_COST_DATE_INVALID', 'the date is not valid');
      const ids = productIds.map((productId) => insertEntry({ ctx, actionId, hash, productId, category, description, amountF: 0, entryDate, supplierId, expenseId: null, origin: 'NOTE' }));
      return { action, entryIds: ids, expenseId: null, expenseNumber: null };
    }

    if (action === 'link') {
      const expenseId = txt(input.expenseId);
      const x = linkableExpense(expenseId, ctx.branchId);
      const shares = itemCostShares(F(x.amount), productIds, input.split, input.shares);
      const entryDate = String(x.expense_date ?? '').slice(0, 10);
      const ids = productIds.map((productId, i) => insertEntry({
        ctx, actionId, hash, productId, category, description, amountF: shares[i], entryDate, supplierId: supplierId ?? (x.supplier_id ? String(x.supplier_id) : null),
        expenseId, origin: 'LINKED',
      }));
      return { action, entryIds: ids, expenseId, expenseNumber: String(x.expense_number) };
    }

    // add — EINE neue Ausgabe (Betriebsaufwand), gebucht wie jede Ausgabe; Zuordnung auf die Artikel.
    const totalF = F(input.amount);
    if (!(totalF > 0)) throw nein('ITEM_COST_AMOUNT_INVALID', 'the cost must be more than 0 (use “work without cost” for free work)');
    const entryDate = txt(input.entryDate);
    assertDay(entryDate, ctx, 'The cost date');
    const shares = itemCostShares(totalF, productIds, input.split, input.shares);
    const paidNow = input.paidNow === true;
    const method = txt(input.paymentMethod) || 'bank';
    const skus = productIds.map((id) => String(query('SELECT sku FROM products WHERE id = ?', [id])[0]?.sku ?? '')).filter(Boolean);
    const created = createExpenseInHouse({
      category: ITEM_COST_EXPENSE_CATEGORY[category], amount: B(totalF), paymentMethod: method as never, expenseDate: entryDate,
      description: `${ITEM_COST_CATEGORY_LABEL[category]} · ${description}${skus.length ? ` · ${skus.join(', ')}` : ''}`,
      initialPaid: paidNow ? B(totalF) : 0, supplierId: supplierId ?? undefined,
      relatedModule: 'item_cost', relatedEntityId: productIds[0],
    }, { branchId: ctx.branchId, userId: ctx.userId, now: ctx.now });
    const ids = productIds.map((productId, i) => insertEntry({
      ctx, actionId, hash, productId, category, description, amountF: shares[i], entryDate, supplierId, expenseId: created.expenseId, origin: 'CREATED',
    }));
    return { action, entryIds: ids, expenseId: created.expenseId, expenseNumber: created.expenseNumber };
  }

  const entryId = txt(input.entryId);
  const entry = entryRow(entryId);
  if (!entry || String(entry.branch_id) !== ctx.branchId) throw nein('ITEM_COST_NOT_FOUND', 'this entry does not exist');
  if (String(entry.status) !== 'ACTIVE') throw nein('ITEM_COST_REMOVED', 'this entry was removed');
  if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== Number(entry.revision)) {
    throw nein('STALE_REVISION', 'this entry was changed in the meantime — reload and try again');
  }

  if (action === 'remove') {
    const reason = txt(input.reason);
    if (!reason) throw nein('ITEM_COST_REASON_REQUIRED', 'give a reason');
    const group = groupOf(entry);
    if (String(entry.origin) === 'CREATED' && entry.expense_id) cancelOwnExpense(String(entry.expense_id), ctx);
    setRemoved(group, ctx, reason);
    return { action, entryIds: group.map((r) => String(r.id)), expenseId: entry.expense_id ? String(entry.expense_id) : null, expenseNumber: null };
  }

  // update — Beschreibung, Kategorie, Lieferant, Datum (nur ohne Kosten) und die Aufteilung einer Ausgabe auf ihre Artikel.
  // Den Betrag der Ausgabe ändert die Ausgabe selbst (Expenses); die Zuordnung folgt ihr (`followExpenseAmount`).
  const before = { category: entry.category, description: entry.description, supplierId: entry.supplier_id, entryDate: entry.entry_date };
  const sets: string[] = []; const vals: unknown[] = [];
  if (input.category !== undefined) {
    if (!isItemCostCategory(input.category)) throw nein('ITEM_COST_CATEGORY_INVALID', 'choose a category');
    sets.push('category = ?'); vals.push(input.category);
  }
  if (input.description !== undefined) {
    const d = txt(input.description);
    if (!d) throw nein('ITEM_COST_DESCRIPTION_REQUIRED', 'describe the work or the cost');
    sets.push('description = ?'); vals.push(d);
  }
  if (input.supplierId !== undefined) { sets.push('supplier_id = ?'); vals.push(txt(input.supplierId) || null); }
  if (input.entryDate !== undefined) {
    if (entry.expense_id) throw nein('ITEM_COST_DATE_FROM_EXPENSE', 'the date of a cost is the date of its expense — change it in Expenses');
    const d = txt(input.entryDate);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw nein('ITEM_COST_DATE_INVALID', 'the date is not valid');
    sets.push('entry_date = ?'); vals.push(d);
  }
  const db = getDatabase();
  const changed: string[] = [];
  if (Array.isArray(input.shares) && entry.expense_id) {
    const group = groupOf(entry);
    const x = query('SELECT amount FROM expenses WHERE id = ?', [String(entry.expense_id)])[0];
    const f = itemCostShares(F(x?.amount), group.map((g) => String(g.id)), 'manual', input.shares);
    group.forEach((g, i) => {
      if (F(g.amount) === f[i]) return;
      db.run('UPDATE item_cost_entries SET amount = ?, revision = revision + 1, updated_at = ?, updated_by = ? WHERE id = ?', [B(f[i]), ctx.now, ctx.userId || null, String(g.id)]);
      logAuditOrThrow({ module: 'products', entityType: 'item_cost', entityId: String(g.product_id), action: 'UPDATE', field: 'item_cost.amount',
        oldValue: Number(g.amount) || 0, newValue: B(f[i]), actor: { userId: ctx.userId, branchId: ctx.branchId } });
      changed.push(String(g.id));
    });
  }
  if (sets.length > 0) {
    db.run(`UPDATE item_cost_entries SET ${sets.join(', ')}, revision = revision + 1, updated_at = ?, updated_by = ? WHERE id = ?`, [...vals, ctx.now, ctx.userId || null, entryId]);
    const after = entryRow(entryId)!;
    logAuditOrThrow({ module: 'products', entityType: 'item_cost', entityId: String(entry.product_id), action: 'UPDATE', field: 'item_cost',
      oldValue: before, newValue: { category: after.category, description: after.description, supplierId: after.supplier_id, entryDate: after.entry_date },
      actor: { userId: ctx.userId, branchId: ctx.branchId } });
    if (!changed.includes(entryId)) changed.push(entryId);
  }
  if (changed.length === 0) throw nein('ITEM_COST_NO_CHANGE', 'nothing was changed');
  return { action, entryIds: changed, expenseId: entry.expense_id ? String(entry.expense_id) : null, expenseNumber: null };
}

// ── Lesen: Historie + Kostenübersicht (Primary lokal, PC2 über `item_costs.product.get`) ────────────────────────────
export interface ItemHistoryRow {
  kind: 'COST' | 'WORK' | 'REPAIR'; id: string; date: string; category: string; description: string; amount: number;
  supplier: string | null; expenseId: string | null; expenseNumber: string | null; repairId: string | null; repairNumber: string | null;
  origin: string | null; status: 'ACTIVE' | 'REMOVED'; revision: number; shared: number; capitalized: boolean; removeReason: string | null;
  /** Reparatur: OWN (zählt zu den Artikelkosten) oder CUSTOMER (Kundenauftrag am Stück — nur Historie, keine Artikelkosten). */
  scope: 'OWN' | 'CUSTOMER' | null; counted: boolean; supplierId: string | null;
}
export interface ItemCostChoices {
  suppliers: Array<{ id: string; name: string }>;
  expenses: Array<{ id: string; number: string; date: string; category: string; amount: number; description: string }>;
  lookup: { id: string; sku: string } | null;
}
export interface ItemCostsRead {
  rows: ItemHistoryRow[];
  /** Nur auf Wunsch (Maske offen): Lieferanten, verknüpfbare Ausgaben, Artikel zur SKU — am PC2 ebenfalls vom Primary. */
  choices?: ItemCostChoices;
  summary: {
    purchasePrice: number; additionalExpenses: number; totalItemCosts: number; inventoryValue: number;
    soldQuantity: number; soldNetRevenue: number; soldCost: number; actualProfit: number | null; capitalizedRepairs: number;
  };
}

export function itemCostChoices(ctx: { branchId: string }, lookupSku?: unknown): ItemCostChoices {
  const sku = typeof lookupSku === 'string' ? lookupSku.trim() : '';
  const hit = sku ? query('SELECT id, sku FROM products WHERE branch_id = ? AND (sku = ? OR id = ?) LIMIT 1', [ctx.branchId, sku, sku])[0] : undefined;
  return {
    suppliers: query('SELECT id, name FROM suppliers WHERE branch_id = ? AND COALESCE(active, 1) = 1 ORDER BY name', [ctx.branchId])
      .map((r) => ({ id: String(r.id), name: String(r.name ?? '') })),
    expenses: query(`SELECT x.id, x.expense_number, x.expense_date, x.category, x.amount, x.description FROM expenses x
        WHERE x.branch_id = ? AND x.status != 'CANCELLED' AND (x.related_module IS NULL OR x.related_module = '' OR x.related_module = 'item_cost')
          AND x.category NOT IN ('Inventory', 'RepairServiceCost', 'Salary', 'CardFees')
          AND NOT EXISTS (SELECT 1 FROM item_cost_entries c WHERE c.expense_id = x.id AND c.status = 'ACTIVE')
        ORDER BY x.expense_date DESC, x.expense_number DESC LIMIT 200`, [ctx.branchId])
      .map((r) => ({ id: String(r.id), number: String(r.expense_number ?? ''), date: String(r.expense_date ?? '').slice(0, 10), category: String(r.category ?? ''),
        amount: Number(r.amount) || 0, description: String(r.description ?? '') })),
    lookup: hit ? { id: String(hit.id), sku: String(hit.sku ?? '') } : null,
  };
}

export function itemCostsFor(ctx: { branchId: string }, productId: string, opts: { choices?: unknown; lookupSku?: unknown } = {}): ItemCostsRead {
  const p = query('SELECT id, branch_id, purchase_price, quantity FROM products WHERE id = ?', [productId])[0];
  const empty: ItemCostsRead = { rows: [], summary: { purchasePrice: 0, additionalExpenses: 0, totalItemCosts: 0, inventoryValue: 0, soldQuantity: 0, soldNetRevenue: 0, soldCost: 0, actualProfit: null, capitalizedRepairs: 0 } };
  if (!p || String(p.branch_id) !== ctx.branchId) return empty;
  const rows: ItemHistoryRow[] = [];
  let addF = 0;
  for (const e of query(`SELECT c.*, x.expense_number, s.name AS supplier_name,
        (SELECT COUNT(*) FROM item_cost_entries o WHERE o.expense_id = c.expense_id AND o.status = 'ACTIVE') AS shared
      FROM item_cost_entries c LEFT JOIN expenses x ON x.id = c.expense_id LEFT JOIN suppliers s ON s.id = c.supplier_id
      WHERE c.product_id = ? ORDER BY c.entry_date, c.created_at`, [productId])) {
    const active = String(e.status) === 'ACTIVE';
    if (active) addF += F(e.amount);
    rows.push({
      kind: String(e.origin) === 'NOTE' ? 'WORK' : 'COST', id: String(e.id), date: String(e.entry_date ?? ''), category: String(e.category),
      description: String(e.description ?? ''), amount: Number(e.amount) || 0, supplier: e.supplier_name ? String(e.supplier_name) : null,
      expenseId: e.expense_id ? String(e.expense_id) : null, expenseNumber: e.expense_number ? String(e.expense_number) : null,
      repairId: null, repairNumber: null, origin: String(e.origin), status: active ? 'ACTIVE' : 'REMOVED', revision: Number(e.revision) || 1,
      shared: Number(e.shared) || 0, capitalized: false, removeReason: e.remove_reason ? String(e.remove_reason) : null,
      scope: null, counted: active, supplierId: e.supplier_id ? String(e.supplier_id) : null,
    });
  }
  // Reparaturen dieses Artikels (die bisherige „Repair History", jetzt hier): eigene zählen mit ihren gebuchten Kosten (Ausgaben ohne Kartengebühr + eigene Arbeit). Aktivierte
  // Altkosten (Kategorie „Inventory" / eigene Arbeit auf INVENTORY) stehen schon im Einkaufspreis → nicht noch einmal gezählt.
  let capF = 0;
  for (const r of query(`SELECT r.id, r.repair_number, r.received_at, r.created_at, r.issue_description, r.status, r.repair_scope, s.name AS workshop
      FROM repairs r LEFT JOIN suppliers s ON s.id = r.workshop_supplier_id
      WHERE r.product_id = ? ORDER BY r.created_at`, [productId])) {
    const rid = String(r.id);
    const own = String(r.repair_scope ?? '') === 'OWN';
    const ex = query(`SELECT category, amount FROM expenses WHERE related_module = 'repair' AND related_entity_id = ? AND status != 'CANCELLED' AND category != 'CardFees'`, [rid]);
    const quellen = [rid, ...query('SELECT id FROM repair_lines WHERE repair_id = ?', [rid]).map((x) => String(x.id))];
    const ownWork = quellen.length === 0 ? [] : query(`SELECT e1.account, e1.amount FROM ledger_entries e1
        WHERE e1.source_module = 'REPAIR_OWN_WORK' AND e1.direction = 'DEBIT' AND e1.reverses_entry_id IS NULL
          AND e1.source_id IN (${quellen.map(() => '?').join(',')})
          AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`, quellen);
    let expF = 0; let rcapF = 0;
    for (const x of ex) { if (x.category === 'Inventory') rcapF += F(x.amount); else expF += F(x.amount); }
    for (const o of ownWork) { if (o.account === 'INVENTORY') rcapF += F(o.amount); else expF += F(o.amount); }
    if (own) { addF += expF; capF += rcapF; }
    rows.push({
      kind: 'REPAIR', id: rid, date: String(r.received_at ?? r.created_at ?? '').slice(0, 10), category: 'REPAIR',
      description: String(r.issue_description ?? ''), amount: B(expF + rcapF), supplier: r.workshop ? String(r.workshop) : null,
      expenseId: null, expenseNumber: null, repairId: rid, repairNumber: String(r.repair_number ?? ''), origin: String(r.status ?? ''),
      status: 'ACTIVE', revision: 0, shared: 0, capitalized: own && rcapF > 0, removeReason: null,
      scope: own ? 'OWN' : 'CUSTOMER', counted: own, supplierId: null,
    });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const lots = query(`SELECT COALESCE(SUM(qty_remaining * unit_cost), 0) AS v, COUNT(*) AS n FROM stock_lots WHERE product_id = ? AND status != 'CANCELLED'`, [productId])[0];
  const purchasePrice = Number(p.purchase_price) || 0;
  const inventoryValue = (Number(lots?.n) || 0) > 0 ? Number(lots?.v) || 0 : purchasePrice * Math.max(0, Number(p.quantity) || 0);
  const sold = query(`SELECT COALESCE(SUM(l.quantity), 0) AS q, COALESCE(SUM(l.line_total - COALESCE(l.vat_amount, 0)), 0) AS net,
        COALESCE(SUM(COALESCE(l.purchase_price_snapshot, 0) * l.quantity), 0) AS cost
      FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
      WHERE l.product_id = ? AND i.status IN ('FINAL', 'PARTIAL')`, [productId])[0];
  const soldQuantity = Number(sold?.q) || 0;
  const soldNetRevenue = Math.round((Number(sold?.net) || 0) * 1000) / 1000;
  const soldCost = Math.round((Number(sold?.cost) || 0) * 1000) / 1000;
  return {
    rows,
    ...(opts.choices === true ? { choices: itemCostChoices(ctx, opts.lookupSku) } : {}),
    summary: {
      purchasePrice, additionalExpenses: B(addF), totalItemCosts: B(F(purchasePrice) + addF), inventoryValue: Math.round(inventoryValue * 1000) / 1000,
      soldQuantity, soldNetRevenue, soldCost,
      actualProfit: soldQuantity > 0 ? B(F(soldNetRevenue) - F(soldCost) - addF) : null,
      capitalizedRepairs: B(capF),
    },
  };
}

// ── Primary-Anschluss der Maske ──────────────────────────────────────────────────────────────────────────────────
function localCtx(): ItemCostCtx {
  const session = useAuthStore.getState().session as { role?: string } | null | undefined;
  return { branchId: currentBranchId(), userId: currentUserId(), now: new Date().toISOString(), role: session?.role };
}
export function changeItemCostsOnPrimary(input: ItemCostInput, reload: () => void): Promise<ItemCostResult> {
  if (isClientMode()) return Promise.reject(nein('PRIMARY_ONLY', 'this computer records item costs through the main computer'));
  return runOnPrimary(() => changeItemCostsInHouse(input, localCtx()), reload);
}
