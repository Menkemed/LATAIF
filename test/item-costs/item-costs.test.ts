// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ADDITIONAL COSTS & ITEM HISTORY (Owner 11.12.2026) — Zusatzkosten nur als Ausgabe, Verteilung auf mehrere Artikel,
// Arbeit ohne Kosten, Verknüpfung, Ändern/Entfernen, Reparaturen ohne Doppelbuchung (E1-Stichtag), Teil-/Vollverkauf,
// unveränderter Einkaufspreis/Lagerwert/Los, Gewinn ohne Doppelzählung, Rechte, Periodensperren, Rollback, Primary == PC2.
// Gerüst wie test/stock-adjustment (echte sql.js-Datenbank, echte Migrationen, Hausfolgen, Hauptbuch, Fernbefehl).
// Run: node test/item-costs/item-costs.test.ts
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@tauri-apps/api/core') {
      return { url: pathToFileURL(resolvePath(repo, 'test/bridge/_tauri-shim.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/core/db/database' || specifier === '../db/database.ts') {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    }
    if ((specifier === './database' || specifier === '../db/database') && context.parentURL) {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    }
    if (specifier === '../auth/auth' && context.parentURL && context.parentURL.includes('/db/helpers')) {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_auth-shim.ts')).href, shortCircuit: true };
    }
    if (specifier.startsWith('@/')) {
      const p = resolvePath(repo, 'src', specifier.slice(2));
      return { url: pathToFileURL(existsSync(p) ? p : p + '.ts').href, shortCircuit: true };
    }
    if (specifier.startsWith('.') && context.parentURL) {
      const p = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(p) && existsSync(p + '.ts')) return { url: pathToFileURL(p + '.ts').href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
} as never);

const store = new Map<string, string>([
  ['lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'user-test' })],
  ['lataif_sync_url', 'http://127.0.0.1:9/sync'],
  ['lataif_sync_token', 'test-token'],
]);
const storage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
};
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage, confirm: () => true };

const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });

const { setTestDatabase } = await import('../sync/_db-shim.ts');
const { tauriState } = await import('../bridge/_tauri-shim.ts');
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX } = await import('../../src/core/bridge/command-ledger.ts');
const { resetDurabilityStateForTest } = await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { installWriteGuard } = await import('../../src/core/db/write-guard.ts');
const { SKU_SEQUENCES_DDL } = await import('../../src/core/products/sku-sequence.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema } = await import('../../src/core/db/media-schema.ts');
const posting = await import('../../src/core/ledger/posting.ts');
await import('../../src/core/automation/automation-handlers.ts');
const { useProductStore } = await import('../../src/stores/productStore.ts');
const { useSupplierStore } = await import('../../src/stores/supplierStore.ts');
const { useExpenseStore } = await import('../../src/stores/expenseStore.ts');
const { useAuthStore } = await import('../../src/stores/authStore.ts');
const payables = await import('../../src/core/payables/payables-house.ts');
const ic = await import('../../src/core/products/item-costs.ts');
const { computeSalesMetrics } = await import('../../src/core/reports/sales-metrics.ts');
const { loadSalesData } = await import('../../src/core/reports/sales-metrics-loader.ts');
const booking = await import('../../src/core/repairs/repair-cost-booking.ts');
const { nbrQuarterOfDate } = await import('../../src/core/tax/vat-period-lock.ts');
await import('../../src/core/bridge/item-cost-commands.ts');
const { executeCommand, ALLOWED_MUTATIONS } = await import('../../src/core/bridge/command-registry.ts');
const { STORE_READ_OPS } = await import('../../src/core/bridge/store-read-ops.ts').catch(() => ({ STORE_READ_OPS: undefined })) as { STORE_READ_OPS?: readonly string[] };

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const S = (v: unknown): string => JSON.stringify(v);
const NOW = '2026-11-25T10:00:00.000Z';
const DAY = '2026-11-20';

interface Db { run(sql: string, p?: unknown[]): unknown; exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }> }
const one = (db: Db, sql: string, p: unknown[] = []): unknown => db.exec(sql, p)[0]?.values?.[0]?.[0];
const n = (db: Db, sql: string, p: unknown[] = []): number => Number(one(db, sql, p) ?? 0);
const s = (db: Db, sql: string, p: unknown[] = []): string => String(one(db, sql, p) ?? '');
const rows = (db: Db, sql: string, p: unknown[] = []): unknown[][] => db.exec(sql, p)[0]?.values ?? [];
const saldo = (db: Db, acc: string): number => Math.round(n(db, `SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE -amount END), 0) FROM ledger_entries WHERE account = ?`, [acc]) * 1000) / 1000;

function realMigrations(): string[] {
  const dbSrc = src('src/core/db/database.ts');
  const start = dbSrc.indexOf('const migrations: string[] = [');
  const end = dbSrc.indexOf('\n  ];', start);
  return [...dbSrc.slice(start, end).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
}
const MIGRATIONS = realMigrations();

function insert(db: Db, table: string, values: Record<string, unknown>): void {
  const info = db.exec(`PRAGMA table_info(${table})`)[0];
  const cols = info.values.map((v) => ({ name: String(v[1]), type: String(v[2] ?? ''), notnull: Number(v[3]) === 1, dflt: v[4], pk: Number(v[5]) > 0 }));
  const data: Record<string, unknown> = { ...values };
  for (const c of cols) {
    if (!c.notnull || c.dflt !== null || c.pk || data[c.name] !== undefined) continue;
    data[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : (/_at$|date/i.test(c.name) ? NOW : '');
  }
  const names = Object.keys(data).filter((k) => cols.some((c) => c.name === k));
  db.run(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map((k) => data[k]));
}

/** Artikel mit Los: Einkaufspreis `price`, `qty` Stück am Lager. */
function product(db: Db, id: string, price: number, qty = 1, sold = 0): void {
  db.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition,
      scope_of_delivery, purchase_price, purchase_currency, planned_sale_price, stock_status,
      tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
    VALUES (?,'branch-main','cat-w','Rolex',?,?,?,'Pre-Owned','[]',?,'BHD',5000,?,'MARGIN',0,'[]','{}','OWN',?,?)`,
  [id, 'Item ' + id, 'SKU-' + id, qty - sold, price, qty - sold > 0 ? 'in_stock' : 'sold', NOW, NOW]);
  db.run(`INSERT INTO stock_lots (id, branch_id, product_id, unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
    VALUES (?, 'branch-main', ?, ?, ?, ?, ?, ?, ?)`, ['lot-' + id, id, price, qty, qty - sold, qty - sold > 0 ? 'ACTIVE' : 'DEPLETED', NOW, NOW]);
}

function freshDb(): Db {
  resetDurabilityStateForTest();
  resetTransactionHealthForTest();
  const db = new SQL.Database() as unknown as Db;
  db.run(src('src/core/db/schema.sql'));
  for (const stmt of MIGRATIONS) { try { db.run(stmt); } catch { /* schon da */ } }
  for (const stmt of A1_UPGRADE_SQL) { try { db.run(stmt); } catch { /* schon da */ } }
  db.run(COMMAND_LEDGER_DDL);
  db.run(COMMAND_LEDGER_INDEX);
  db.run(SKU_SEQUENCES_DDL);
  db.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
  db.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-w','branch-main','Watch','w','#000',?,?)", [NOW, NOW]);
  db.run("INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES ('sup-1','branch-main','Kurier',1,?,?)", [NOW, NOW]);
  applyMediaSchema(db as never);
  setTestDatabase(db as never);
  installWriteGuard(db as never);
  // E1-Stichtag wie nach dem ersten Start dieser Version.
  db.run("INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main', ?, '2026-11-01T00:00:00.000Z', 'system', ?)",
    [booking.REPAIR_OWN_COST_EXPENSE_SINCE, NOW]);
  product(db, 'p1', 1000);
  product(db, 'p2', 2000);
  product(db, 'p3', 3000);
  useProductStore.getState().loadProducts();
  useSupplierStore.getState().loadSuppliers();
  tauriState.reset();
  return db;
}

const rolle = (role: string): void => { useAuthStore.setState({ session: { userId: 'user-test', branchId: 'branch-main', role } as never }); };
rolle('ADMIN');
let seq = 0;
const aid = (): string => `ic-action-${++seq}-xxxxxxxx`;
const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
let cmdSeq = 0;
const PC2 = { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-pc2', role: 'ADMIN' };
interface Aus { ok: boolean; code: string; v: Record<string, any> }

async function primary(input: Record<string, unknown>): Promise<Aus> {
  try { const v = await ic.changeItemCostsOnPrimary(input as never, () => {}); return { ok: true, code: '', v: v as never }; }
  catch (e) { return { ok: false, code: String((e as { code?: unknown }).code ?? (e as Error).message), v: {} }; }
}
async function pc2(input: Record<string, unknown>, role = 'ADMIN', commandId?: string): Promise<Aus> {
  const r = await executeCommand('item_costs.change', { input }, { ...PC2, role, commandId: commandId ?? ID(String(++cmdSeq)), payloadHash: 'ic-' + (commandId ?? cmdSeq) } as never) as { kind: string; code?: string; data?: Record<string, any>; result?: Record<string, any> };
  return { ok: r.kind === 'ok', code: r.code ?? '', v: (r.data ?? r.result ?? r) as never };
}
type Weg = 'P' | 'C';
const run = (weg: Weg, input: Record<string, unknown>): Promise<Aus> => (weg === 'P' ? primary(input) : pc2(input));
const read = (pid: string) => ic.itemCostsFor({ branchId: 'branch-main' }, pid);
/** Was eine abgewiesene oder zurückgerollte Handlung nicht verändern darf. */
const alles = (db: Db): string => S({
  p: rows(db, 'SELECT id, purchase_price, quantity FROM products ORDER BY id'), lots: rows(db, 'SELECT id, unit_cost, qty_remaining FROM stock_lots ORDER BY id'),
  e: rows(db, 'SELECT * FROM expenses ORDER BY id'), led: n(db, 'SELECT COUNT(*) FROM ledger_entries'), ic: rows(db, 'SELECT * FROM item_cost_entries ORDER BY id'),
  seq: rows(db, "SELECT * FROM document_sequences WHERE doc_type = 'EXP'"), audit: n(db, 'SELECT COUNT(*) FROM audit_log'),
});
const stamm = (db: Db): string => S({ p: rows(db, 'SELECT id, purchase_price FROM products ORDER BY id'), lots: rows(db, 'SELECT id, unit_cost FROM stock_lots ORDER BY id'), INV: saldo(db, 'INVENTORY') });

// ── §1 eine Zusatzkost, unbezahlt — Primary == PC2 ──────────────────────────────────────────────────────────────
{
  const bilder: Record<Weg, unknown> = { P: null, C: null };
  for (const weg of ['P', 'C'] as Weg[]) {
    const db = freshDb();
    const vor = stamm(db);
    const a = await run(weg, { actionId: aid(), action: 'add', productIds: ['p1'], category: 'SHIPPING', description: 'DHL to Geneva', amount: 45.5, entryDate: DAY, supplierId: 'sup-1' });
    const e = rows(db, 'SELECT category, amount, paid_amount, status, related_module, related_entity_id, supplier_id FROM expenses');
    const x = rows(db, 'SELECT product_id, category, amount, origin, status FROM item_cost_entries');
    ok(a.ok && S(e) === S([['Transport', 45.5, 0, 'PENDING', 'item_cost', 'p1', 'sup-1']]) && S(x) === S([['p1', 'SHIPPING', 45.5, 'CREATED', 'ACTIVE']]),
      `§1 ${weg} EINE Ausgabe „Transport" 45.5 (Bezug item_cost), EINE Zuordnung (${a.code} ${S(e)} ${S(x)})`);
    ok(saldo(db, 'EXPENSES_OPERATING') === 45.5 && saldo(db, 'ACCOUNTS_PAYABLE') === -45.5 && saldo(db, 'INVENTORY') === 0 && stamm(db) === vor,
      `§1 ${weg} Buchung Aufwand/A/P; Einkaufspreis, Los und INVENTORY unverändert`);
    const r = read('p1');
    ok(r.summary.purchasePrice === 1000 && r.summary.additionalExpenses === 45.5 && r.summary.totalItemCosts === 1045.5 && r.summary.inventoryValue === 1000 && r.summary.actualProfit === null,
      `§1 ${weg} Übersicht: Einkauf 1000, Zusatz 45.5, gesamt 1045.5, Lager 1000, Gewinn erst nach Verkauf (${S(r.summary)})`);
    ok(n(db, "SELECT COUNT(*) FROM audit_log WHERE entity_type = 'item_cost' AND action_type = 'CREATE'") === 1, `§1 ${weg} Protokoll: eine Zeile`);
    ok(n(db, "SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'expenses'") >= 1 && n(db, "SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'item_cost_entries'") === 0,
      `§1 ${weg} die Ausgabe reist mit dem Abgleich, die primary-only Zuordnung nicht`);
    ok(weg === 'P' || s(db, 'SELECT created_by FROM item_cost_entries') === 'user-pc2', `§1 ${weg} Akteur am PC2 ist der PC2-Benutzer`);
    bilder[weg] = { e, x, s: r.summary };
  }
  ok(S(bilder.P) === S(bilder.C), '§1 PARITÄT Primary == PC2');
}

// ── §2 bezahlt, Replay, Lesebefehl ──────────────────────────────────────────────────────────────────────────────
{
  const db = freshDb();
  const id = aid();
  const input = { actionId: id, action: 'add', productIds: ['p1'], category: 'POLISHING', description: 'Polish', amount: 30, entryDate: DAY, paidNow: true, paymentMethod: 'cash' };
  const a = await pc2(input, 'ADMIN', ID('900'));
  const b = await pc2(input, 'ADMIN', ID('900'));
  const c = await primary(input);
  ok(a.ok && b.ok && c.ok && n(db, 'SELECT COUNT(*) FROM expenses') === 1 && n(db, 'SELECT COUNT(*) FROM item_cost_entries') === 1,
    `§2 verlorene Antwort / gleiche action_id: genau EINE Ausgabe, EINE Zuordnung (${a.code}/${b.code}/${c.code})`);
  ok(S(rows(db, 'SELECT category, status, paid_amount FROM expenses')) === S([['RepairCosts', 'PAID', 30]]) && saldo(db, 'CASH') === -30 && saldo(db, 'EXPENSES_OPERATING') === 30,
    '§2 „Paid now" bar: Ausgabe bezahlt, Kasse −30, Aufwand 30 — einmal');
  const d = await primary({ ...input, amount: 31 });
  ok(!d.ok && d.code === 'ACTION_ID_REUSED', `§2 dieselbe action_id mit anderem Inhalt: Nein (${d.code})`);
  const rr = await executeCommand('item_costs.product.get', { actor: PC2, input: { productId: 'p1' } }, { ...PC2, commandId: ID('901'), payloadHash: 'r' } as never) as { kind: string; data?: unknown; result?: unknown };
  const got = (rr as { value?: { data?: unknown } }).value?.data;
  ok(rr.kind === 'ok' && S(got) === S(read('p1')), `§2 PC2 liest dieselbe Historie wie der Primary (${rr.kind})`);
  rolle('SALES');
  const e = await pc2({ ...input, actionId: aid() }, 'SALES');
  rolle('ADMIN');
  ok(!e.ok && e.code === 'PERMISSION_DENIED' && n(db, 'SELECT COUNT(*) FROM expenses') === 1, `§2 Recht: SALES darf nicht (${e.code})`);
}

// ── §3 mehrere Artikel: gleichmäßig, manuell, falsche Summe ────────────────────────────────────────────────────
{
  const db = freshDb();
  const a = await primary({ actionId: aid(), action: 'add', productIds: ['p1', 'p2', 'p3'], category: 'SHIPPING', description: 'One parcel', amount: 100, entryDate: DAY });
  const x = rows(db, 'SELECT product_id, amount FROM item_cost_entries ORDER BY created_at, product_id');
  const sum = x.reduce((t, r) => t + Math.round(Number(r[1]) * 1000), 0);
  ok(a.ok && n(db, 'SELECT COUNT(*) FROM expenses') === 1 && S(x.map((r) => r[1])) === S([33.333, 33.333, 33.334]) && sum === 100000,
    `§3 gleichmäßig 100 / 3 = 33.333 + 33.333 + 33.334 (Rest auf dem letzten, Fils) — EINE Ausgabe (${S(x)})`);
  ok(saldo(db, 'EXPENSES_OPERATING') === 100, '§3 gebucht genau einmal (100)');
  const vor = alles(db);
  const b = await primary({ actionId: aid(), action: 'add', productIds: ['p1', 'p2'], category: 'OTHER', description: 'x', amount: 50, entryDate: DAY, split: 'manual', shares: [20, 20] });
  ok(!b.ok && b.code === 'ITEM_COST_SHARES_SUM' && alles(db) === vor, `§3 manuell 20 + 20 ≠ 50: Nein (${b.code}), nichts geschrieben, keine Nummer verbraucht`);
  const c = await pc2({ actionId: aid(), action: 'add', productIds: ['p1', 'p2'], category: 'OTHER', description: 'x', amount: 50, entryDate: DAY, split: 'manual', shares: [30, 20] });
  ok(c.ok && S(rows(db, "SELECT amount FROM item_cost_entries WHERE description = 'x' ORDER BY product_id")) === S([[30], [20]]), `§3 manuell 30 + 20 = 50 (PC2) (${c.code})`);
  const d = await primary({ actionId: aid(), action: 'add', productIds: ['p1', 'p1'], category: 'OTHER', description: 'x', amount: 5, entryDate: DAY });
  ok(!d.ok && d.code === 'ITEM_COST_PRODUCT_TWICE', `§3 derselbe Artikel zweimal: Nein (${d.code})`);
  // Aufteilung nachträglich ändern (Summe muss bleiben)
  const first = s(db, "SELECT id FROM item_cost_entries WHERE description = 'One parcel' ORDER BY created_at, id LIMIT 1");
  const e = await primary({ action: 'update', entryId: first, shares: [50, 25, 25] });
  ok(e.ok && S(rows(db, "SELECT amount FROM item_cost_entries WHERE description = 'One parcel' ORDER BY created_at, id")) === S([[50], [25], [25]]) && saldo(db, 'EXPENSES_OPERATING') === 150,
    `§3 Aufteilung 50/25/25 geändert — Ausgabe und Buchung unverändert (${e.code})`);
  const f = await primary({ action: 'update', entryId: first, shares: [50, 25, 20] });
  ok(!f.ok && f.code === 'ITEM_COST_SHARES_SUM', `§3 neue Aufteilung mit falscher Summe: Nein (${f.code})`);
}

// ── §4 Arbeit ohne Kosten, Verknüpfen ──────────────────────────────────────────────────────────────────────────
{
  const db = freshDb();
  const led0 = n(db, 'SELECT COUNT(*) FROM ledger_entries');
  const a = await pc2({ actionId: aid(), action: 'note', productIds: ['p1'], category: 'POLISHING', description: 'Polished in house', entryDate: DAY });
  ok(a.ok && n(db, 'SELECT COUNT(*) FROM expenses') === 0 && n(db, 'SELECT COUNT(*) FROM ledger_entries') === led0
    && S(rows(db, 'SELECT amount, origin, expense_id FROM item_cost_entries')) === S([[0, 'NOTE', null]]),
    `§4 Arbeit ohne Kosten: Eintrag, KEINE Ausgabe, KEINE Buchung (${a.code})`);
  ok(read('p1').rows.some((r) => r.kind === 'WORK') && read('p1').summary.additionalExpenses === 0, '§4 in der Historie, ohne Betrag');
  const ctx = { branchId: 'branch-main', userId: 'user-test', now: NOW };
  const ex = payables.createExpenseInHouse({ category: 'Transport', amount: 80, paymentMethod: 'bank', expenseDate: DAY, initialPaid: 80, description: 'Courier' } as never, ctx);
  const led1 = n(db, 'SELECT COUNT(*) FROM ledger_entries');
  const b = await primary({ actionId: aid(), action: 'link', productIds: ['p1', 'p2'], category: 'SHIPPING', description: 'Courier both', expenseId: ex.expenseId });
  ok(b.ok && n(db, 'SELECT COUNT(*) FROM expenses') === 1 && n(db, 'SELECT COUNT(*) FROM ledger_entries') === led1
    && S(rows(db, "SELECT amount, origin FROM item_cost_entries WHERE origin = 'LINKED' ORDER BY product_id")) === S([[40, 'LINKED'], [40, 'LINKED']]),
    `§4 bestehende bezahlte Ausgabe verknüpft: keine zweite Ausgabe, keine Buchung, 40/40 (${b.code})`);
  const c = await primary({ actionId: aid(), action: 'link', productIds: ['p3'], category: 'SHIPPING', description: 'again', expenseId: ex.expenseId });
  ok(!c.ok && c.code === 'ITEM_COST_EXPENSE_LINKED', `§4 dieselbe Ausgabe zweimal zuordnen: Nein (${c.code})`);
  const inv = payables.createExpenseInHouse({ category: 'Inventory', amount: 10, paymentMethod: 'bank', expenseDate: DAY, initialPaid: 0 } as never, ctx);
  const d = await primary({ actionId: aid(), action: 'link', productIds: ['p3'], category: 'OTHER', description: 'inv', expenseId: inv.expenseId });
  ok(!d.ok && d.code === 'ITEM_COST_EXPENSE_CATEGORY', `§4 eine „Inventory"-Ausgabe ist keine Zusatzkost: Nein (${d.code})`);
  // Entfernen einer Verknüpfung: die Ausgabe bleibt
  const linked = s(db, "SELECT id FROM item_cost_entries WHERE origin = 'LINKED' LIMIT 1");
  const e = await primary({ action: 'remove', entryId: linked, reason: 'wrong items' });
  ok(e.ok && n(db, "SELECT COUNT(*) FROM item_cost_entries WHERE origin = 'LINKED' AND status = 'REMOVED'") === 2 && s(db, 'SELECT status FROM expenses WHERE id = ?', [ex.expenseId]) === 'PAID',
    `§4 Verknüpfung entfernt (für beide Artikel), die Ausgabe bleibt (${e.code})`);
  const f = await primary({ actionId: aid(), action: 'link', productIds: ['p3'], category: 'SHIPPING', description: 'right item', expenseId: ex.expenseId });
  ok(f.ok && S(rows(db, "SELECT amount FROM item_cost_entries WHERE product_id = 'p3' AND status = 'ACTIVE'")) === S([[80]]), '§4 danach neu zuordenbar (p3, 80)');
}

// ── §5 Ändern/Entfernen und die Ausgabe selbst ─────────────────────────────────────────────────────────────────
{
  const db = freshDb();
  const ctx = { branchId: 'branch-main', userId: 'user-test', now: NOW };
  const a = await primary({ actionId: aid(), action: 'add', productIds: ['p1', 'p2'], category: 'REPAIR', description: 'Glass', amount: 90, entryDate: DAY });
  const ex = s(db, 'SELECT id FROM expenses');
  const e1 = s(db, "SELECT id FROM item_cost_entries ORDER BY created_at, id LIMIT 1");
  const u = await pc2({ action: 'update', entryId: e1, description: 'Sapphire glass', category: 'SPARE_PARTS', expectedRevision: 1 });
  ok(a.ok && u.ok && S(rows(db, 'SELECT description, category, revision FROM item_cost_entries WHERE id = ?', [e1])) === S([['Sapphire glass', 'SPARE_PARTS', 2]])
    && n(db, "SELECT COUNT(*) FROM audit_log WHERE entity_type = 'item_cost' AND action_type = 'UPDATE'") >= 1,
    `§5 Beschreibung/Kategorie geändert (PC2), Fassung 2, Protokoll (${u.code})`);
  const st = await primary({ action: 'update', entryId: e1, description: 'old view', expectedRevision: 1 });
  ok(!st.ok && st.code === 'STALE_REVISION', `§5 veraltete Fassung: Nein (${st.code})`);
  // Betrag der Ausgabe in Expenses: die Zuordnungen folgen anteilig, Summe = neuer Betrag
  payables.updateExpenseInHouse(ex, { amount: 100 }, ctx);
  const sh = rows(db, 'SELECT amount FROM item_cost_entries ORDER BY created_at, id').map((r) => Number(r[0]));
  ok(S(sh) === S([50, 50]) && saldo(db, 'EXPENSES_OPERATING') === 100, `§5 Ausgabe 90 → 100: Zuordnungen 50/50, Buchung 100 (${S(sh)})`);
  payables.updateExpenseInHouse(ex, { amount: 100.001 }, ctx);
  const sh2 = rows(db, 'SELECT amount FROM item_cost_entries ORDER BY created_at, id').map((r) => Math.round(Number(r[0]) * 1000));
  ok(sh2[0] + sh2[1] === 100001, `§5 Rundung: Summe der Zuordnungen bleibt genau der Ausgabebetrag (${S(sh2)})`);
  // bezahlte selbst angelegte Ausgabe: Entfernen = Nein
  payables.recordExpensePaymentInHouse(ex, 100.001, 'bank', ctx);
  const vor = alles(db);
  const r1 = await primary({ action: 'remove', entryId: e1, reason: 'test' });
  ok(!r1.ok && r1.code === 'ITEM_COST_PAID' && alles(db) === vor, `§5 Entfernen einer BEZAHLTEN Kost: Nein (${r1.code}), nichts geschrieben`);
  // unbezahlt: Ausgabe storniert, Buchung gegengebucht
  const b = await primary({ actionId: aid(), action: 'add', productIds: ['p3'], category: 'OTHER', description: 'Box', amount: 12, entryDate: DAY });
  const bx = String(b.v.expenseId);
  const op0 = saldo(db, 'EXPENSES_OPERATING');
  const r2 = await pc2({ action: 'remove', entryId: String(b.v.entryIds[0]), reason: 'not needed' });
  ok(r2.ok && s(db, 'SELECT status FROM expenses WHERE id = ?', [bx]) === 'CANCELLED' && saldo(db, 'EXPENSES_OPERATING') === Math.round((op0 - 12) * 1000) / 1000
    && s(db, 'SELECT status FROM item_cost_entries WHERE id = ?', [String(b.v.entryIds[0])]) === 'REMOVED' && read('p3').rows.some((r) => r.status === 'REMOVED'),
    `§5 Entfernen unbezahlt (PC2): Ausgabe storniert, gegengebucht, Historie zeigt „entfernt" (${r2.code})`);
  // Ausgabe in Expenses gelöscht (unbezahlt): Zuordnungen enden mit Grund
  const c = await primary({ actionId: aid(), action: 'add', productIds: ['p3'], category: 'OTHER', description: 'Tag', amount: 3, entryDate: DAY });
  useExpenseStore.getState().deleteExpense(String(c.v.expenseId));
  ok(n(db, 'SELECT COUNT(*) FROM expenses WHERE id = ?', [String(c.v.expenseId)]) === 0
    && S(rows(db, 'SELECT status, expense_id FROM item_cost_entries WHERE id = ?', [String(c.v.entryIds[0])])) === S([['REMOVED', null]])
    && /deleted/.test(s(db, 'SELECT remove_reason FROM item_cost_entries WHERE id = ?', [String(c.v.entryIds[0])])),
    '§5 Ausgabe in Expenses gelöscht: Zuordnung endet (entfernt, Grund), kein toter Verweis');
}

// ── §6 Teil- und Vollverkauf: erlaubt, nichts am Bestand, Gewinn einmal gemindert ──────────────────────────────
{
  const db = freshDb();
  product(db, 'p4', 500, 3, 1);   // teilverkauft: 3 gekauft, 1 verkauft
  product(db, 'p5', 4000, 1, 1);  // voll verkauft
  insert(db, 'invoices', { id: 'inv-1', branch_id: 'branch-main', invoice_number: 'SINV-1', customer_id: 'cust-1', status: 'FINAL', gross_amount: 8000, net_amount: 8000, created_at: NOW });
  insert(db, 'invoice_lines', { id: 'il-1', invoice_id: 'inv-1', product_id: 'p4', quantity: 1, unit_price: 900, line_total: 900, vat_amount: 0, purchase_price_snapshot: 500, position: 1 });
  insert(db, 'invoice_lines', { id: 'il-2', invoice_id: 'inv-1', product_id: 'p5', quantity: 1, unit_price: 5000, line_total: 5000, vat_amount: 85.5, purchase_price_snapshot: 4000, position: 2 });
  const vor = stamm(db);
  const a = await primary({ actionId: aid(), action: 'add', productIds: ['p4', 'p5'], category: 'SHIPPING', description: 'Export', amount: 60, entryDate: DAY });
  ok(a.ok && stamm(db) === vor && S(rows(db, 'SELECT purchase_price_snapshot FROM invoice_lines ORDER BY id')) === S([[500], [4000]]),
    `§6 Kosten an teil- und voll verkauften Artikeln erlaubt; Einkauf, Lose, INVENTORY und Rechnungseinstand unverändert (${a.code})`);
  const r4 = read('p4'); const r5 = read('p5');
  ok(r4.summary.inventoryValue === 1000 && r4.summary.soldQuantity === 1 && r4.summary.actualProfit === 370,
    `§6 teilverkauft: Lager 2 × 500 = 1000; Gewinn 900 − 500 − 30 = 370 (${S(r4.summary)})`);
  ok(r5.summary.inventoryValue === 0 && r5.summary.actualProfit === 884.5,
    `§6 voll verkauft: Gewinn netto 4914.5 − 4000 − 30 = 884.5; Margen-VAT (85.5) unverändert (${S(r5.summary)})`);
  ok(Math.round((saldo(db, 'EXPENSES_OPERATING')) * 1000) / 1000 === 60, '§6 der Aufwand steht genau einmal im Hauptbuch (60)');
}

// ── §6b Release v0.8.135 (Owner-Beispiel): Gross 1550, Margin VAT 50 → Net 1500, Einstand 1000 → Gross Profit 500,
//     Additional Costs 100 → Actual Profit 400. Sämtliche VAT und die Zusatzkosten genau einmal abgezogen. ───────────
{
  const db = freshDb();
  product(db, 'p6', 1000, 1, 1);
  insert(db, 'invoices', { id: 'inv-6', branch_id: 'branch-main', invoice_number: 'SINV-6', customer_id: 'cust-1', status: 'FINAL', gross_amount: 1550, net_amount: 1550,
    vat_amount: 50, margin_snapshot: 550, purchase_price_snapshot: 1000, paid_amount: 1550, issued_at: NOW, created_at: NOW });
  insert(db, 'invoice_lines', { id: 'il-6', invoice_id: 'inv-6', product_id: 'p6', quantity: 1, unit_price: 1550, line_total: 1550, vat_amount: 50, tax_scheme: 'MARGIN', purchase_price_snapshot: 1000, position: 1 });
  const m0 = computeSalesMetrics(loadSalesData({ branchId: 'branch-main' }).invoices, []);
  ok(m0.gross === 1550 && m0.marginVat === 50 && m0.totalVat === 50 && m0.net === 1500 && m0.cost === 1000 && m0.profit === 500,
    `§6b Business Reports: Gross 1550 − Margin VAT 50 = Net 1500; − Einstand 1000 = Gross Profit 500 (${S(m0)})`);
  const a = await primary({ actionId: aid(), action: 'add', productIds: ['p6'], category: 'SHIPPING', description: 'Versand', amount: 100, entryDate: DAY });
  const r6 = read('p6');
  ok(a.ok && r6.summary.soldNetRevenue === 1500 && r6.summary.soldCost === 1000 && r6.summary.additionalExpenses === 100 && r6.summary.actualProfit === 400,
    `§6b Artikel: Net 1500 (ohne jede VAT) − Einstand 1000 − Additional Costs 100 = Actual Profit 400 (${S(r6.summary)})`);
  const m1 = computeSalesMetrics(loadSalesData({ branchId: 'branch-main' }).invoices, []);
  ok(m1.profit === 500 && m1.cost === 1000 && m1.net === 1500,
    `§6b Zusatzkosten nicht im Einstand/Gross Profit der Reports (kein zweiter Abzug): Gross Profit bleibt 500 (${m1.profit})`);
  ok(Math.round(saldo(db, 'EXPENSES_OPERATING') * 1000) / 1000 === 100 && n(db, "SELECT COUNT(*) FROM expenses WHERE status != 'CANCELLED'") === 1,
    '§6b Zusatzkosten genau einmal: eine Ausgabe, 100 im Betriebsaufwand; Actual Profit = Gross Profit − Additional Costs = 400');
  ok(S(rows(db, 'SELECT line_total, vat_amount, purchase_price_snapshot FROM invoice_lines')) === S([[1550, 50, 1000]]) && n(db, 'SELECT margin_snapshot FROM invoices') === 550,
    '§6b Rechnung unverändert (Zeile 1550 / Margin VAT 50 / Einstand 1000, Marge 550)');
}

// ── §7 Reparaturen: keine Doppelbuchung, E1-Stichtag, Altfall ──────────────────────────────────────────────────
{
  const db = freshDb();
  const ctx = { branchId: 'branch-main', userId: 'user-test', now: NOW };
  insert(db, 'repairs', { id: 'rep-new', branch_id: 'branch-main', repair_number: 'REP-1', repair_scope: 'OWN', product_id: 'p1', status: 'ready', issue_description: 'Service', created_at: '2026-11-10T09:00:00.000Z', received_at: '2026-11-10T09:00:00.000Z' });
  insert(db, 'repairs', { id: 'rep-old', branch_id: 'branch-main', repair_number: 'REP-0', repair_scope: 'OWN', product_id: 'p2', status: 'ready', issue_description: 'Old', created_at: '2026-10-20T09:00:00.000Z', received_at: '2026-10-20T09:00:00.000Z' });
  insert(db, 'repairs', { id: 'rep-cust', branch_id: 'branch-main', repair_number: 'REP-2', repair_scope: 'CUSTOMER', product_id: 'p1', status: 'ready', issue_description: 'Customer job', created_at: '2026-11-11T09:00:00.000Z' });
  ok(!booking.repairCapitalizes('rep-new') && booking.repairCapitalizes('rep-old') && !booking.repairCapitalizes('rep-cust')
    && booking.repairCostCategory('OWN', 'rep-new') === 'RepairCosts' && booking.repairCostCategory('OWN', 'rep-old') === 'Inventory'
    && booking.repairCostCategory('CUSTOMER', 'rep-cust') === 'RepairServiceCost',
    '§7 E1: neue eigene Reparatur → „RepairCosts" (Aufwand); vor dem Stichtag angelegte → wie bisher „Inventory"; Kunde unverändert');
  db.run('DELETE FROM settings WHERE key = ?', [booking.REPAIR_OWN_COST_EXPENSE_SINCE]);
  ok(booking.repairCapitalizes('rep-new'), '§7 ohne Stichtag (Datenbank vor dieser Version) gilt die alte Form');
  db.run("INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main', ?, '2026-11-01T00:00:00.000Z', 'system', ?)", [booking.REPAIR_OWN_COST_EXPENSE_SINCE, NOW]);
  const rx = payables.createExpenseInHouse({ category: 'RepairCosts', amount: 100, paymentMethod: 'bank', expenseDate: DAY, initialPaid: 0, supplierId: 'sup-1', relatedModule: 'repair', relatedEntityId: 'rep-new' } as never, ctx);
  payables.createExpenseInHouse({ category: 'Inventory', amount: 70, paymentMethod: 'bank', expenseDate: DAY, initialPaid: 0, supplierId: 'sup-1', relatedModule: 'repair', relatedEntityId: 'rep-old' } as never, ctx);
  payables.createExpenseInHouse({ category: 'RepairServiceCost', amount: 25, paymentMethod: 'bank', expenseDate: DAY, initialPaid: 0, supplierId: 'sup-1', relatedModule: 'repair', relatedEntityId: 'rep-cust' } as never, ctx);
  const r1 = read('p1'); const r2 = read('p2');
  ok(r1.summary.additionalExpenses === 100 && r1.rows.filter((r) => r.kind === 'REPAIR').length === 2
    && r1.rows.find((r) => r.repairId === 'rep-cust')?.counted === false && r1.rows.find((r) => r.repairId === 'rep-new')?.amount === 100,
    `§7 Reparaturkosten (100) stehen einmal in der Historie und mindern den Gewinn einmal; Kundenauftrag sichtbar, nicht gezählt (${S(r1.summary)})`);
  ok(r2.summary.additionalExpenses === 0 && r2.summary.capitalizedRepairs === 70 && r2.rows.find((r) => r.repairId === 'rep-old')?.capitalized === true,
    `§7 alte aktivierte Reparatur (70): als „im Einkaufspreis" gezeigt, NICHT noch einmal als Zusatzkost (${S(r2.summary)})`);
  const l = await primary({ actionId: aid(), action: 'link', productIds: ['p1'], category: 'REPAIR', description: 'dup', expenseId: rx.expenseId });
  ok(!l.ok && l.code === 'ITEM_COST_EXPENSE_REPAIR', `§7 eine Reparaturausgabe ein zweites Mal als Artikelkost zuordnen: Nein (${l.code})`);
  const ctxE = { branchId: 'branch-main', userId: 'user-test', now: NOW };
  let lock = '';
  try { payables.updateExpenseInHouse(rx.expenseId, { amount: 50 }, ctxE); } catch (e) { lock = String((e as { code?: string }).code ?? ''); }
  let del = '';
  try { useExpenseStore.getState().deleteExpense(rx.expenseId); } catch (e) { del = (e as Error).message; }
  ok(lock === 'EXPENSE_REPAIR_COST_LOCKED' && /repair line/.test(del), `§7 die „RepairCosts"-Ausgabe der Reparatur ändert/löscht nur die Reparatur (${lock})`);
}

// ── §8 Rechte, Periodensperren, Rollback ──────────────────────────────────────────────────────────────────────
{
  const db = freshDb();
  rolle('MANAGER');
  const m = await primary({ actionId: aid(), action: 'add', productIds: ['p1'], category: 'OTHER', description: 'Manager', amount: 5, entryDate: DAY });
  rolle('SALES');
  const vor = alles(db);
  const sa = await primary({ actionId: aid(), action: 'add', productIds: ['p1'], category: 'OTHER', description: 'Sales', amount: 5, entryDate: DAY });
  rolle('ADMIN');
  const mc = await pc2({ actionId: aid(), action: 'note', productIds: ['p1'], category: 'OTHER', description: 'Manager PC2' }, 'MANAGER');
  ok(m.ok && mc.ok && !sa.ok && sa.code === 'PERMISSION_DENIED', `§8 ADMIN und MANAGER ja (Primary + PC2), SALES nein (${m.code}/${mc.code}/${sa.code})`);
  ok(n(db, "SELECT COUNT(*) FROM expenses WHERE description LIKE '%Sales%'") === 0 && vor.length > 0, '§8 SALES: nichts geschrieben');
  const v2 = alles(db);
  const fr = await primary({ actionId: aid(), action: 'add', productIds: ['p1'], category: 'OTHER', description: 'Early', amount: 5, entryDate: '2026-10-01' });
  ok(!fr.ok && fr.code === 'REPAIR_COST_DATE_BEFORE_OPENING' && alles(db) === v2, `§8 Datum vor dem Buchungsstichtag: Nein (${fr.code}), nichts geschrieben`);
  const q = nbrQuarterOfDate(DAY)!;
  const [y, qq] = q.key.split('-Q');
  insert(db, 'tax_payments', { id: 'tp-1', branch_id: 'branch-main', year: Number(y), quarter: Number(qq), amount: 1, source: 'bank', paid_at: NOW });
  const v3 = alles(db);
  const ql = await pc2({ actionId: aid(), action: 'add', productIds: ['p1'], category: 'OTHER', description: 'Closed', amount: 5, entryDate: DAY });
  ok(!ql.ok && /PERIOD_FILED/.test(ql.code) && alles(db) === v3, `§8 Datum im bezahlten VAT-Quartal: Nein (${ql.code}), nichts geschrieben`);
  db.run('DELETE FROM tax_payments');
  // Rollback: die Zuordnung scheitert NACH Ausgabe und Buchung → alles zurück, für Primary und PC2
  for (const weg of ['P', 'C'] as Weg[]) {
    db.run("CREATE TRIGGER ic_fail BEFORE INSERT ON item_cost_entries BEGIN SELECT RAISE(ABORT, 'ic injected'); END;");
    const v = alles(db);
    const f = await run(weg, { actionId: aid(), action: 'add', productIds: ['p1', 'p2'], category: 'SHIPPING', description: 'Fail', amount: 20, entryDate: DAY });
    db.run('DROP TRIGGER ic_fail');
    ok(!f.ok && alles(db) === v, `§8 ${weg} Fehler nach Ausgabe/Buchung → vollständiger Rollback (Ausgabe, Buchung, Nummer, Protokoll) (${f.code})`);
  }
}

// ── §9 Verdrahtung ────────────────────────────────────────────────────────────────────────────────────────────
{
  const rs = src('src-tauri/src/bridge.rs');
  ok(ALLOWED_MUTATIONS.includes('item_costs.change') && /OP_ITEM_COSTS_CHANGE: &str = "item_costs\.change"/.test(rs) && /OP_ITEM_COSTS_PRODUCT_GET: &str = "item_costs\.product\.get"/.test(rs)
    && (!STORE_READ_OPS || STORE_READ_OPS.includes('item_costs.product.get')),
    '§9 Fernbefehl und Lesebefehl in Registry, Brücke (Rust) und Leseliste');
  ok(/item_costs\.change': admin\(/.test(src('src/core/bridge/command-permissions.ts')), '§9 Recht am Fernweg: ADMIN/MANAGER (isAdmin)');
  const pd = src('src/pages/watches/ProductDetail.tsx');
  ok(/<ItemCostsPanel productId=\{product\.id\}/.test(pd) && !/REPAIR HISTORY/.test(pd), '§9 ProductDetail: „Costs & History" ersetzt die Repair History (keine doppelte Liste)');
  ok(!/purchase_price/.test(src('src/core/products/item-costs.ts').split('// ── Lesen')[0].replace(/purchasePrice|purchase_price_snapshot/g, '')),
    '§9 die Schreibfolge fasst keinen Einkaufspreis an');
}

console.log(`\nitem-costs: ${PASS} passed, ${fails.length} failed`);
if (fails.length > 0) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('ADDITIONAL_COSTS_AND_ITEM_HISTORY_PROVED');
