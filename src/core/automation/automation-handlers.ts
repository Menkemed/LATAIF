// ═══════════════════════════════════════════════════════════
// LATAIF — Automation Handlers
// Event-driven task generation (closed-loop automation)
// ═══════════════════════════════════════════════════════════

import { v4 as uuid } from 'uuid';
import { eventBus } from '../events/event-bus';
import { getDatabase, saveDatabase } from '../db/database';
import { query, currentBranchId, currentUserId } from '../db/helpers';
import { trackProductRow } from '../lots/lot-queries';
import { trackChange } from '../sync/sync-service';   // sync-only (kein Audit) — Auto-Completion-Side-Effects (Orders/Repairs)
import type { DomainEvent, TaskType, TaskPriority } from '../models/types';
import { productDisplayName } from '../products/display-name.ts';
import { customerFullName } from '../customers/customer-name.ts';

function getBranchId(): string {
  try { return currentBranchId(); } catch { return 'branch-main'; }
}

function getUserId(): string | null {
  try { return currentUserId(); } catch { return null; }
}

function insertTask(opts: {
  title: string;
  description?: string;
  type: TaskType;
  priority: TaskPriority;
  dueAt?: string;
  linkedEntityType: string;
  linkedEntityId: string;
}): void {
  const db = getDatabase();
  const now = new Date().toISOString();
  const id = uuid();

  db.run(
    `INSERT INTO tasks (id, branch_id, title, description, type, priority, due_at, linked_entity_type, linked_entity_id, assigned_to, status, auto_generated, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)`,
    [id, getBranchId(), opts.title, opts.description || null, opts.type, opts.priority,
     opts.dueAt || null, opts.linkedEntityType, opts.linkedEntityId,
     getUserId(), now, getUserId()]
  );

  saveDatabase();
  // LAN-Sync: auto-generierte Task als Full-Row-Snapshot an Gerät B — der erzeugende
  // Event-Handler läuft auf B nicht (Full-Row-Replay erzeugt kein Domain-Event), sonst
  // erscheint die Task dort nie. Sync-only (kein Audit — wie alle übrigen automation-
  // Side-Effects); trackChange liest die volle Zeile via SELECT * und persistiert selbst.
  trackChange('tasks', id, 'insert', {});
}

function addDays(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

// ── product.created ──
// If no planned sale price, create a "Review pricing" task
// Also suggest matching customers (see closed-loop section below)
eventBus.on('product.created', (event: DomainEvent) => {
  const { plannedSalePrice, brand } = event.payload as { plannedSalePrice?: number; brand?: string; name?: string };
  if (!plannedSalePrice) {
    insertTask({
      title: 'Review pricing for new product',
      description: `Product "${productDisplayName(event.payload)}" was added without a planned sale price. Set pricing to enable margin tracking.`,
      type: 'price_check',
      priority: 'high',
      dueAt: addDays(1),
      linkedEntityType: 'product',
      linkedEntityId: event.entityId,
    });
  }

  // Suggest matching customers
  if (brand) {
    const branchId = getBranchId();
    const matchingCustomers = query(
      `SELECT id, first_name, last_name FROM customers WHERE branch_id = ? AND sales_stage IN ('active', 'qualified') AND preferences LIKE ?`,
      [branchId, `%${brand}%`]
    );
    if (matchingCustomers.length > 0) {
      const names = matchingCustomers.slice(0, 3).map(c => `${c.first_name} ${c.last_name}`).join(', ');
      insertTask({
        title: `Matching clients for new ${brand}`,
        description: `${matchingCustomers.length} client(s) prefer ${brand}: ${names}${matchingCustomers.length > 3 ? '...' : ''}. Consider preparing offers.`,
        type: 'follow_up',
        priority: 'medium',
        dueAt: addDays(1),
        linkedEntityType: 'product',
        linkedEntityId: event.entityId,
      });
    }
  }
});

// ── offer.sent / offer.accepted ──
// CENTRAL-UI-PARITY R6E — die Nachfass-Aufgabe (3 Tage) und die Aufgabe „Create invoice" schreibt
// jetzt die Hausfolge des Statuswechsels selbst (`core/offers/offer-house.ts`), in DERSELBEN
// Transaktion wie den Status. Hier liefen sie NACH dem Schreiben mit verschlucktem Fehler — und
// vom zweiten Rechner aus gar nicht, weil dort kein Ereignis entsteht.

// ── invoice.issued ──
// Create payment reminder (due in 14 days)
eventBus.on('invoice.issued', (event: DomainEvent) => {
  insertTask({
    title: 'Payment reminder',
    description: `Invoice ${event.payload.invoiceNumber || event.entityId} was issued. Follow up on payment if not received by due date.`,
    type: 'payment_reminder',
    priority: 'medium',
    dueAt: addDays(14),
    linkedEntityType: 'invoice',
    linkedEntityId: event.entityId,
  });
});

// (invoice.paid handler is in the closed-loop section below — handles products, customer KPIs, and task completion)

// ── repair.ready ──
// Create task "Notify customer for pickup"
eventBus.on('repair.ready', (event: DomainEvent) => {
  insertTask({
    title: 'Notify customer for pickup',
    description: `Repair ${event.payload.repairNumber || event.entityId} is ready. Contact the customer to arrange pickup.`,
    type: 'repair_ready',
    priority: 'high',
    dueAt: addDays(1),
    linkedEntityType: 'repair',
    linkedEntityId: event.entityId,
  });
});

// ── repair.picked_up ──
// Auto-close alle offenen Tasks für den Repair (Plan §Automation §3b).
eventBus.on('repair.picked_up', (event: DomainEvent) => {
  const db = getDatabase();
  const now = new Date().toISOString();
  const branchId = getBranchId();
  const open = query(
    `SELECT id FROM tasks
       WHERE branch_id = ? AND linked_entity_type = 'repair' AND linked_entity_id = ?
         AND status NOT IN ('completed', 'cancelled')`,
    [branchId, event.entityId]
  );
  for (const row of open) {
    db.run(`UPDATE tasks SET status = 'completed', completed_at = ? WHERE id = ?`, [now, row.id]);
  }
  if (open.length > 0) saveDatabase();
  // LAN-Sync: auto-geschlossene Repair-Tasks als Full-Row-Snapshot syncen — Handler läuft
  // auf B nicht. IDs stammen aus dem open-Select oben (vor dem UPDATE erfasst). Post-write.
  for (const row of open) trackChange('tasks', row.id as string, 'update', {});
});

// ── repair.created ──
// Create task "Diagnose repair"
eventBus.on('repair.created', (event: DomainEvent) => {
  insertTask({
    title: 'Diagnose repair',
    description: `New repair ${event.payload.repairNumber || event.entityId} received. Perform initial diagnosis and provide estimate.`,
    type: 'review',
    priority: 'medium',
    dueAt: addDays(2),
    linkedEntityType: 'repair',
    linkedEntityId: event.entityId,
  });
});

// ── consignment.created ──
// If expiry date set, create reminder task
eventBus.on('consignment.created', (event: DomainEvent) => {
  const { expiryDate } = event.payload as { expiryDate?: string };
  if (expiryDate) {
    // Create reminder 7 days before expiry, or now if expiry is less than 7 days out
    const expiry = new Date(expiryDate);
    const reminder = new Date(expiry);
    reminder.setDate(reminder.getDate() - 7);
    const dueAt = reminder > new Date() ? reminder.toISOString() : addDays(1);

    insertTask({
      title: 'Consignment expiry reminder',
      description: `Consignment ${event.payload.consignmentNumber || event.entityId} expires on ${expiryDate.split('T')[0]}. Review status and decide on renewal or return.`,
      type: 'consignment_expiry',
      priority: 'high',
      dueAt,
      linkedEntityType: 'consignment',
      linkedEntityId: event.entityId,
    });
  }
});

// ── order.arrived ──
// Create task "Notify customer"
eventBus.on('order.arrived', (event: DomainEvent) => {
  insertTask({
    title: 'Notify customer of order arrival',
    description: `Order ${event.payload.orderNumber || event.entityId} has arrived. Contact the customer to arrange collection and final payment.`,
    type: 'general',
    priority: 'high',
    dueAt: addDays(1),
    linkedEntityType: 'order',
    linkedEntityId: event.entityId,
  });
});

// ── customer.dormant ──
// Create reactivation task
eventBus.on('customer.dormant', (event: DomainEvent) => {
  insertTask({
    title: 'Reactivate dormant customer',
    description: `Customer ${customerFullName(event.payload)} has been marked dormant. Reach out with new arrivals or special offers.`,
    type: 'reactivation',
    priority: 'low',
    dueAt: addDays(3),
    linkedEntityType: 'customer',
    linkedEntityId: event.entityId,
  });
});

// ═══════════════════════════════════════════════════════════
// CLOSED-LOOP: Product status + stock updates
// ═══════════════════════════════════════════════════════════

// ── offer.created / offer.rejected ──
// CENTRAL-UI-PARITY R6E — „offered" beim Anlegen (und für neu hinzugefügte Positionen) und „zurück
// auf Lager" beim Ablehnen (und für entfernte Positionen) schreibt die Hausfolge des Angebots selbst
// (`core/offers/offer-house.ts`), zusammen mit dem Angebot oder gar nicht. Ein Handler hier liefe
// ein zweites Mal — und NACH dem Speichern, außerhalb der Transaktion.

// ── invoice.paid ──
// Mark products as "sold", update customer KPIs, update last_sale_price
eventBus.on('invoice.paid', (event: DomainEvent) => {
  const db = getDatabase();
  const now = new Date().toISOString();
  const branchId = getBranchId();

  // Get invoice data
  const invoiceRows = query(`SELECT * FROM invoices WHERE id = ?`, [event.entityId]);
  if (invoiceRows.length === 0) return;
  const invoice = invoiceRows[0];

  // Mark all invoice line products as "sold" — quantity-aware.
  // Bei Produkten mit quantity > 1 wird pro Line 1 Stück abgezogen; erst bei Bestand = 0 status='sold'.
  const invoiceLines = query(`SELECT id, product_id, unit_price, stock_taken, legacy_stock FROM invoice_lines WHERE invoice_id = ?`, [event.entityId]);
  for (const line of invoiceLines) {
    const pid = line.product_id;
    // STOCK-LOT-INTEGRITY — eine Zeile mit Nachweis hat ihren Bestand schon beim VERKAUF genommen
    // (auch 0: Leistung oder vom Agentenverkauf gehalten). Bezahlen nimmt nichts mehr — nur der
    // Status folgt: kein Bestand mehr → 'sold'.
    if (line.stock_taken !== null && line.stock_taken !== undefined) {
      db.run(
        `UPDATE products SET
           stock_status = CASE WHEN COALESCE(quantity,0) <= 0 AND stock_status IN ('reserved','consignment_reserved','in_stock','offered','consignment') THEN 'sold' ELSE stock_status END,
           last_sale_price = ?, updated_at = ? WHERE id = ?`,
        [line.unit_price, now, pid]
      );
      trackProductRow(pid as string);
      continue;
    }
    // M-06 — Lot-getrackte Produkte: quantity wird bereits von consumeLot +
    // syncProductQuantity beim Sale verwaltet. Hier NICHT nochmal abziehen, sonst
    // Doppelreduktion bei qty>1 (und nicht-idempotent gegen mehrfaches invoice.paid).
    const hasLots = (Number(query(
      `SELECT COUNT(*) c FROM stock_lots WHERE product_id = ? AND status != 'CANCELLED'`,
      [pid]
    )[0]?.c) || 0) > 0;
    // Altzeile, deren alter Abzug schon lief (Merker aus der Übergangs-Einordnung oder aus einem
    // früheren FINAL): KEIN zweiter Abzug — nur der Status.
    if (hasLots || line.legacy_stock === 'deducted' || line.legacy_stock === 'released') {
      // Nur Status ableiten: 'sold' wenn kein Lot-Bestand mehr, sonst unveraendert.
      db.run(
        `UPDATE products SET
           stock_status = CASE WHEN COALESCE(quantity,0) <= 0 THEN 'sold' ELSE stock_status END,
           last_sale_price = ?, updated_at = ? WHERE id = ?`,
        [line.unit_price, now, pid]
      );
      trackProductRow(pid as string);   // LAN-Sync Phase 1b
    } else {
      // Altzeile (vor dem Bestandsvertrag) eines Produkts ohne Lots, alter Abzug noch offen: der
      // alte Vertrag EINMAL (1 Stück, unabhängig von der Zeilenmenge) — und als Merker festgehalten,
      // damit ein erneutes FINAL nicht noch einmal abzieht. `stock_taken` bleibt NULL: die Zeile
      // behält ihre Alt-Semantik (Retoure/Storno tun nicht so, als wären `quantity` Stück genommen).
      db.run(`UPDATE invoice_lines SET legacy_stock = 'deducted' WHERE id = ?`, [line.id]);
      db.run(
        `UPDATE products SET
           quantity = CASE WHEN COALESCE(quantity,1) > 1 THEN COALESCE(quantity,1) - 1 ELSE 0 END,
           stock_status = CASE WHEN COALESCE(quantity,1) > 1 THEN stock_status ELSE 'sold' END,
           last_sale_price = ?, updated_at = ? WHERE id = ?`,
        [line.unit_price, now, pid]
      );
      trackProductRow(pid as string);   // LAN-Sync Phase 1b
    }
  }

  // Update customer KPIs — M-01: total_revenue/total_profit/purchase_count werden
  // NICHT mehr inkrementiert (stale Spalten, nie sync-getrackt; Kunden-Umsatz kommt
  // jetzt IMMER aus computeSalesMetrics ueber die Invoices). last_purchase_at/
  // last_contact_at bleiben — sie haben eigene Leser (Active-Clients, Inactive-VIPs).
  const customerId = invoice.customer_id as string;

  db.run(
    `UPDATE customers SET
      last_purchase_at = ?,
      last_contact_at = ?,
      updated_at = ?
    WHERE id = ?`,
    [now, now, now, customerId]
  );

  // Auto-upgrade sales stage if needed
  const custRows = query(`SELECT sales_stage FROM customers WHERE id = ?`, [customerId]);
  if (custRows.length > 0 && custRows[0].sales_stage !== 'active') {
    db.run(`UPDATE customers SET sales_stage = 'active', updated_at = ? WHERE id = ?`, [now, customerId]);
  }
  // LAN-Sync: Kunden-KPIs (last_purchase_at/last_contact_at/sales_stage) als Full-Row-
  // Snapshot syncen — Handler läuft auf B nicht. EIN trackChange nach beiden UPDATEs
  // genügt (Full-Row enthält finalen sales_stage). Post-write.
  trackChange('customers', customerId, 'update', {});

  saveDatabase();

  // Complete all open payment reminder tasks
  const openReminders = query(
    `SELECT id FROM tasks WHERE branch_id = ? AND linked_entity_type = 'invoice' AND linked_entity_id = ? AND type = 'payment_reminder' AND status != 'completed' AND status != 'cancelled'`,
    [branchId, event.entityId]
  );
  for (const row of openReminders) {
    db.run(`UPDATE tasks SET status = 'completed', completed_at = ? WHERE id = ?`, [now, row.id]);
    // LAN-Sync: erledigte payment_reminder-Task als Full-Row-Snapshot syncen. Post-write.
    // (insertTask trackt seit diesem Slice bereits die Erstellung → hier kommt nur die
    // update-Zeile dazu; applyUpsert auf B konvergiert insert→update idempotent.)
    trackChange('tasks', row.id as string, 'update', {});
  }
  if (openReminders.length > 0) saveDatabase();

  // Auto-complete linked Orders (Plan §Order §Auto): Voll bezahlte Rechnung für eine Order → Order completed.
  const linkedOrders = query(
    `SELECT id, status FROM orders WHERE invoice_id = ? AND status != 'cancelled' AND status != 'completed'`,
    [event.entityId]
  );
  for (const row of linkedOrders) {
    db.run(
      `UPDATE orders SET status = 'completed', fully_paid = 1,
         actual_delivery = COALESCE(actual_delivery, ?), updated_at = ? WHERE id = ?`,
      [now.split('T')[0], now, row.id]
    );
    // LAN-Sync: Auf Gerät B feuert dieser invoice.paid-Handler nicht (Full-Row-Replay
    // erzeugt kein Domain-Event). Den fertigen Order-Endzustand daher als Full-Row-
    // Snapshot mitschicken. Idempotent (WHERE-Guard oben). Post-write: Crash-Fenster
    // zwischen UPDATE und trackChange bleibt (wie bei allen bestehenden trackInsert).
    trackChange('orders', row.id as string, 'update', {});
  }
  if (linkedOrders.length > 0) saveDatabase();

  // Plan §8 #1 — Linked Repairs als PAID markieren wenn die Rechnung voll bezahlt ist.
  const linkedRepairs = query(
    `SELECT id, charge_to_customer FROM repairs WHERE invoice_id = ? AND customer_payment_status != 'PAID'`,
    [event.entityId]
  );
  for (const row of linkedRepairs) {
    const charge = (row.charge_to_customer as number) || 0;
    db.run(
      `UPDATE repairs SET customer_paid_amount = ?, customer_payment_status = 'PAID',
         customer_payment_date = ?, updated_at = ? WHERE id = ?`,
      [charge, now.split('T')[0], now, row.id]
    );
    // LAN-Sync: wie Orders — fertigen Repair-PAID-Zustand als Full-Row-Snapshot syncen,
    // da der Handler auf B nicht läuft. Idempotent (WHERE-Guard != 'PAID'). Post-write.
    trackChange('repairs', row.id as string, 'update', {});
  }
  if (linkedRepairs.length > 0) saveDatabase();
});

// ── agent_transfer.sold ──
// Update agent stats
eventBus.on('agent_transfer.sold', (event: DomainEvent) => {
  const db = getDatabase();
  const now = new Date().toISOString();
  const { actualPrice, commission } = event.payload as { actualPrice?: number; commission?: number };

  // Get agent ID from transfer
  const transferRows = query(`SELECT agent_id FROM agent_transfers WHERE id = ?`, [event.entityId]);
  if (transferRows.length === 0) return;
  const agentId = transferRows[0].agent_id as string;

  db.run(
    `UPDATE agents SET total_sales = total_sales + ?, total_commission = total_commission + ?, updated_at = ? WHERE id = ?`,
    [actualPrice || 0, commission || 0, now, agentId]
  );
  trackChange('agents', agentId, 'update', {});   // RELEASE B — Verkaufszähler vorher ungetrackt
  saveDatabase();
});

// (product.created customer matching is handled in the combined handler above)

// ═══════════════════════════════════════════════════════════
// STOCK VALUE: Lagerdauer berechnen (called periodically or on load)
// ═══════════════════════════════════════════════════════════

export function updateDaysInStock(): void {
  const db = getDatabase();
  const branchId = getBranchId();
  const now = new Date();

  const inStock = query(
    `SELECT id, purchase_date FROM products WHERE branch_id = ? AND stock_status = 'in_stock' AND purchase_date IS NOT NULL`,
    [branchId]
  );

  for (const p of inStock) {
    const purchaseDate = new Date(p.purchase_date as string);
    const days = Math.floor((now.getTime() - purchaseDate.getTime()) / (1000 * 60 * 60 * 24));
    db.run(`UPDATE products SET days_in_stock = ? WHERE id = ?`, [days, p.id]);
  }

  if (inStock.length > 0) saveDatabase();
}

// Export init function
export function initAutomation(): void {
  // Update days in stock on startup
  try { updateDaysInStock(); } catch { /* not authenticated yet */ }
  // Daily-Sweep (Plan §Automation §2): beim Start + alle 6h — Offers/Consignments expired, Reminder-Tasks.
  import('./daily-sweep').then(({ runDailySweep }) => {
    try { runDailySweep(); } catch { /* not authenticated yet */ }
    setInterval(() => {
      try { runDailySweep(); } catch { /* ignore */ }
    }, 6 * 60 * 60 * 1000);
  });
  console.log('[Automation] Handlers registered');
}
