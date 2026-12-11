// ADDITIONAL COSTS & ITEM HISTORY — die Zuordnungszeilen und ihre Konsistenz mit der Ausgabe. Eigenes Modul ohne Abhängigkeit
// zu payables-house (das ruft followExpenseAmount / releaseItemCostsOfExpense in seiner Transaktion).
import { getDatabase } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import { logAuditOrThrow } from '@/core/audit/audit-log';

export interface ItemCostCtxLite { branchId: string; userId: string; now: string }
const F = (n: unknown): number => Math.round((Number(n) || 0) * 1000);
const B = (f: number): number => f / 1000;

export function setRemoved(rows: Record<string, unknown>[], ctx: ItemCostCtxLite, reason: string): void {
  const db = getDatabase();
  for (const r of rows) {
    db.run(`UPDATE item_cost_entries SET status = 'REMOVED', removed_at = ?, removed_by = ?, remove_reason = ?, revision = revision + 1, updated_at = ?
            WHERE id = ? AND status = 'ACTIVE'`, [ctx.now, ctx.userId || null, reason, ctx.now, String(r.id)]);
    logAuditOrThrow({
      module: 'products', entityType: 'item_cost', entityId: String(r.product_id), action: 'DELETE', field: 'item_cost',
      oldValue: { entryId: String(r.id), amount: Number(r.amount) || 0, expenseId: r.expense_id ?? null }, newValue: { reason },
      actor: { userId: ctx.userId, branchId: ctx.branchId },
    });
  }
}

// ── Konsistenz mit der Ausgabe (aus dem Expenses-Modul, in dessen Transaktion) ──────────────────────────────────────
/** Der Betrag der Ausgabe ändert sich: die Zuordnung folgt anteilig (Fils, Rest auf dem letzten Artikel). */
export function followExpenseAmount(expenseId: string, newAmount: number, now: string, userId?: string): void {
  const rows = query(`SELECT * FROM item_cost_entries WHERE expense_id = ? AND status = 'ACTIVE' ORDER BY created_at, id`, [expenseId]);
  if (rows.length === 0) return;
  const oldF = rows.reduce((a, r) => a + F(r.amount), 0);
  const newF = F(newAmount);
  if (oldF === newF) return;
  const db = getDatabase();
  let rest = newF;
  rows.forEach((r, i) => {
    const f = i === rows.length - 1 ? rest : (oldF > 0 ? Math.floor((F(r.amount) * newF) / oldF) : Math.floor(newF / rows.length));
    rest -= f;
    db.run('UPDATE item_cost_entries SET amount = ?, revision = revision + 1, updated_at = ?, updated_by = ? WHERE id = ?', [B(f), now, userId || null, String(r.id)]);
    logAuditOrThrow({ module: 'products', entityType: 'item_cost', entityId: String(r.product_id), action: 'UPDATE', field: 'item_cost.amount',
      oldValue: Number(r.amount) || 0, newValue: B(f), actor: { userId: userId || undefined } });
  });
}

/** Die Ausgabe wird gelöscht oder storniert: ihre Zuordnungen enden (Historie zeigt sie als entfernt). */
export function releaseItemCostsOfExpense(expenseId: string, now: string, reason: string, userId?: string): void {
  const rows = query(`SELECT * FROM item_cost_entries WHERE expense_id = ? AND status = 'ACTIVE'`, [expenseId]);
  if (rows.length === 0) return;
  setRemoved(rows, { branchId: String(rows[0].branch_id), userId: userId || '', now }, reason);
  // Die gelöschte Ausgabe gibt es nicht mehr: der Verweis wird gelöst (Fremdschlüssel), die Historie behält den Grund.
  getDatabase().run('UPDATE item_cost_entries SET expense_id = NULL WHERE expense_id = ?', [expenseId]);
}

