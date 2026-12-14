// UX-0136 Nr. 8 — gebuchte Bestandskorrekturen eines Zeitraums, nur lesen.
// Primary und Filialansicht lesen lokal; PC2 fragt den Primary über `stock_adjustments.period.get`
// (stock-adjustment-commands.ts), der genau diese Funktion mit der Filiale des geprüften Absenders ausführt.
import { query } from '@/core/db/helpers';
import type { AdjustmentLike } from '@/core/reports/inventory-movements';

export function postedStockAdjustmentsInPeriod(branchId: string, from: string, to: string): AdjustmentLike[] {
  const where = ['branch_id = ?', "status = 'POSTED'"];
  const params: unknown[] = [branchId];
  if (from) { where.push('business_date >= ?'); params.push(from); }
  if (to) { where.push('business_date <= ?'); params.push(`${to}￿`); }
  return query(`SELECT * FROM stock_adjustments WHERE ${where.join(' AND ')} ORDER BY business_date DESC`, params).map((r) => ({
    id: String(r.id), adjustmentNumber: String(r.adjustment_number), productId: String(r.product_id),
    direction: String(r.direction), quantity: Number(r.quantity) || 0,
    qtyBefore: Number(r.qty_before) || 0, qtyAfter: Number(r.qty_after) || 0,
    status: String(r.status), businessDate: String(r.business_date ?? ''),
  }));
}
