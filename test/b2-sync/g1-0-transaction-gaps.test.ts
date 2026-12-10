// B2-G1.0 — Transaktionsinventar: bestätigte Lücken als Verhalten (Fehler mitten im Vorgang, ohne und mit Klammer).
// Run: node test/b2-sync/g1-0-transaction-gaps.test.ts   (Inventur: node test/b2-sync/g1-0-inventory.mjs)
// Gerüst aus i2-identity-pull.test.ts. Kein Produktivcode geändert — die Tests belegen den IST-Zustand.

import { readFileSync, existsSync, readdirSync } from 'node:fs';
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

const kv = new Map<string, string>();
const storage = {
  getItem: (k: string) => kv.get(k) ?? null,
  setItem: (k: string, v: string) => { kv.set(k, String(v)); },
  removeItem: (k: string) => { kv.delete(k); },
};
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage, dispatchEvent: () => true };
const leise = console.warn; console.warn = () => {}; console.info = () => {};

// ── Der Server: ein geordnetes Log ohne Herkunft (routes.rs: INSERT … ; SELECT … WHERE id > since ORDER BY id) ──
type LogRow = { id: number; table_name: string; record_id: string; branch_id: string; action: string; data: string; created_at: string; change_id?: string };
const server = {
  log: [] as LogRow[], fp: 'b21a'.repeat(8),
  ackLost: false, pullFails: false,
  onPull: null as null | (() => void),
};
(globalThis as { fetch?: unknown }).fetch = async (url: string, init?: { body?: string }) => {
  const u = String(url);
  if (u.includes('/api/sync/push')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { changes: Array<Omit<LogRow, 'id' | 'branch_id' | 'created_at'>> };
    // B2-I1 — wie der Server (routes.rs apply_legacy_push_batch_acked): dieselbe Kennung mit gleichem Inhalt ist eine
    // Wiederholung, mit anderem Inhalt ein Konflikt (409, der Stapel schreibt nichts); je Eintrag eine Bestätigung.
    const neu: LogRow[] = []; const results: unknown[] = []; const conflicts: string[] = [];
    for (const c of body.changes) {
      const ex = c.change_id ? [...server.log, ...neu].find((r) => r.change_id === c.change_id) : undefined;
      if (ex) {
        if (ex.table_name === c.table_name && ex.record_id === c.record_id && ex.action === c.action && ex.data === c.data) {
          results.push({ change_id: c.change_id, status: 'duplicate', server_id: ex.id });
        } else conflicts.push(String(c.change_id));
        continue;
      }
      const row: LogRow = { id: server.log.length + neu.length + 1, branch_id: 'branch-main', created_at: 'S', ...c };
      neu.push(row);
      results.push({ change_id: c.change_id ?? null, status: 'committed', server_id: row.id });
    }
    if (conflicts.length) return { ok: false, status: 409, json: async () => ({ error: 'SYNC_CHANGE_ID_CONFLICT', conflicts }) };
    server.log.push(...neu);
    if (server.ackLost) { server.ackLost = false; throw new TypeError('fetch failed (Antwort verloren)'); }
    return { ok: true, status: 200, json: async () => ({ synced: neu.length, results }) };
  }
  if (u.includes('/api/sync/pull')) {
    if (server.pullFails) { server.pullFails = false; throw new TypeError('fetch failed (Pull)'); }
    const since = Number(new URL(u).searchParams.get('since') ?? 0);
    const changes = server.log.filter((r) => r.id > since).slice(0, 1000).map(({ change_id: cid, ...r }) => (cid ? { ...r, change_id: cid } : { ...r }));
    const hook = server.onPull; server.onPull = null; if (hook) hook();   // Speichern WÄHREND des Laufs
    return { ok: true, status: 200, json: async () => ({ server_fingerprint: server.fp, changes,
      last_sync_id: changes.length ? changes[changes.length - 1].id : since, log_head: server.log.length }) };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });
const { setTestDatabase } = await import('../sync/_db-shim.ts');
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX } = await import('../../src/core/bridge/command-ledger.ts');
const { resetDurabilityStateForTest } = await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { installWriteGuard } = await import('../../src/core/db/write-guard.ts');
const { SKU_SEQUENCES_DDL } = await import('../../src/core/products/sku-sequence.ts');
const fin = await import('../../src/core/bridge/financial-commands.ts');
const cmdC = await import('../../src/core/bridge/commercial-commands.ts');
await import('../../src/core/bridge/service-commands.ts');
const { runInvoiceCreate } = await import('../../src/core/bridge/invoice-command.ts');
await import('../../src/core/bridge/command-registry.ts');
await import('../../src/core/bridge/read-commands.ts');
const { runCustomerUpdate } = await import('../../src/core/bridge/customer-commands.ts');
await import('../../src/core/bridge/product-commands.ts');
const { runInvoicePayment } = await import('../../src/core/bridge/invoice-lifecycle-commands.ts');
const posting = await import('../../src/core/ledger/posting.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema } = await import('../../src/core/db/media-schema.ts');
const { useInvoiceStore } = await import('../../src/stores/invoiceStore.ts');
const { useProductStore } = await import('../../src/stores/productStore.ts');
const { useCustomerStore } = await import('../../src/stores/customerStore.ts');
const { useConsignmentStore } = await import('../../src/stores/consignmentStore.ts');
const { usePurchaseStore } = await import('../../src/stores/purchaseStore.ts');
const sync = await import('../../src/core/sync/sync-service.ts');
const { claimOwnEcho } = await import('../../src/core/sync/own-echo.ts');
const ret = await import('../../src/core/storage/changelog-retention.ts');

const NEG = process.env.I2_NEG === '1';
let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); leise('  x ' + m); } };
/** Schutz-Prüfung: mit dem alten Code (I2_NEG) MUSS sie scheitern. */
const schutz: Array<{ m: string; c: boolean }> = [];
const guard = (c: unknown, m: string): void => { schutz.push({ m, c: !!c }); if (!NEG) ok(c, m); };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const NOW = '2026-12-09T10:00:00.000Z';

interface Db { run(sql: string, p?: unknown[]): unknown; exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>; export(): Uint8Array; close?(): void }
const one = (db: Db, sql: string, p: unknown[] = []): unknown => db.exec(sql, p)[0]?.values?.[0]?.[0];
const n = (db: Db, sql: string, p: unknown[] = []): number => Number(one(db, sql, p) ?? 0);

function realMigrations(): string[] {
  const dbSrc = src('src/core/db/database.ts');
  const start = dbSrc.indexOf('const migrations: string[] = [');
  const end = dbSrc.indexOf('\n  ];', start);
  return [...dbSrc.slice(start, end).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
}
const MIGRATIONS = realMigrations();
const SCHEMA = JSON.parse(src('src/core/sync/sync-business-schema.json')) as { tables: Record<string, unknown> };
const SYNC_TABLES = Object.keys(SCHEMA.tables).sort();

let db: Db;
function use(next: Db): Db {
  db = next; setTestDatabase(db as never); installWriteGuard(db as never);
  useProductStore.getState().loadProducts(); useCustomerStore.getState().loadCustomers();
  useInvoiceStore.getState().loadInvoices(); useConsignmentStore.getState().loadConsignments();
  usePurchaseStore.getState().loadPurchases();
  return db;
}
function freshDb(): Db {
  resetDurabilityStateForTest(); resetTransactionHealthForTest();
  server.log = []; server.ackLost = false; server.pullFails = false; server.onPull = null;
  kv.clear();
  kv.set('lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'user-test' }));
  const d = new SQL.Database() as unknown as Db;
  d.run(src('src/core/db/schema.sql'));
  for (const stmt of MIGRATIONS) { try { d.run(stmt); } catch { /* schon da */ } }
  for (const stmt of A1_UPGRADE_SQL) { try { d.run(stmt); } catch { /* schon da */ } }
  d.run(COMMAND_LEDGER_DDL); d.run(COMMAND_LEDGER_INDEX); d.run(SKU_SEQUENCES_DDL);
  d.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
  d.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-w','branch-main','W','w','#000',?,?)", [NOW, NOW]);
  for (const [id, first] of [['cust-1', 'Ali'], ['cust-2', 'Nora']]) {
    d.run(`INSERT INTO customers (id, branch_id, first_name, last_name, phone, country, language, vip_level,
        preferences, customer_type, sales_stage, created_at, updated_at)
      VALUES (?,'branch-main',?,'Hassan','111','BH','en',0,'[]','collector','active',?,?)`, [id, first, NOW, NOW]);
  }
  d.run(`INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES ('sup-1','branch-main','Workshop',1,?,?)`, [NOW, NOW]);
  d.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition, scope_of_delivery, purchase_price,
       purchase_currency, planned_sale_price, stock_status, tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
     VALUES ('p1','branch-main','cat-w','Rolex','M p1','SKU-p1',3,'Pre-Owned','[]',100,'BHD',150,'in_stock','VAT_10',0,'[]','{}','OWN',?,?)`, [NOW, NOW]);
  d.run(`INSERT INTO stock_lots (id, branch_id, product_id, unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
     VALUES ('lot-p1','branch-main','p1',100,3,3,'ACTIVE',?,?)`, [NOW, NOW]);
  applyMediaSchema(d as never);
  // Ab hier wird getrackt (wie am Primary mit eingerichtetem Abgleich).
  kv.set('lataif_sync_url', 'http://primary.test'); kv.set('lataif_sync_token', 't');
  return use(d);
}
/** Wie am Primary im Betrieb: ein Stand für diesen Server existiert (erster, leerer Lauf → „fresh", Stand 0). */
async function frisch(): Promise<Db> {
  freshDb(); await sync.syncNow();
  if (n(db, 'SELECT COUNT(*) FROM sync_cursor') !== 1) throw new Error('kein Stand angelegt');
  return db;
}
const ACTOR = { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN' };
let cmdNo = 0;
const identity = (op: string) => { cmdNo++; const x = String(cmdNo); return { commandId: `${x.padStart(8, '0')}-0000-4000-8000-000000000000`, ...ACTOR, op, payloadHash: 'h' + x }; };
const deps = () => ({ db: db as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction,
  rollback: posting.rollbackLedgerTransaction, durableSave: async () => {}, now: () => NOW });
const kunde = (id = 'cust-1'): Record<string, unknown> => {
  const r = db.exec('SELECT * FROM customers WHERE id = ?', [id])[0];
  return r ? Object.fromEntries(r.columns.map((c, i) => [c, r.values[0][i]])) : {};
};
const lokal = (patch: Record<string, unknown>, id = 'cust-1'): void => useCustomerStore.getState().updateCustomer(id, patch as never);
const outbox = (): number => n(db, 'SELECT COUNT(*) FROM sync_changelog WHERE synced = 0');
async function syncBisLeer(max = 20): Promise<void> { for (let i = 0; i < max && outbox() > 0; i++) await sync.syncNow(); await sync.syncNow(); }
/** Alle Sync-Tabellen, Zeile für Zeile (der fachliche Gesamtstand). */
function stand(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of SYNC_TABLES) {
    try { out[t] = JSON.stringify(db.exec(`SELECT * FROM ${t} ORDER BY id`)[0]?.values ?? []); } catch { /* Tabelle fehlt */ }
  }
  return out;
}
const abweichend = (a: Record<string, string>, b: Record<string, string>): string[] => Object.keys(a).filter((t) => a[t] !== b[t]);

// ══ B2-G1.0 — bestätigte Transaktions- und Changelog-Lücken, als Verhalten (Fehler mitten im Vorgang) ══════════════
// Jeder Fall: (1) der Vorgang so, wie die Primary-Maske ihn aufruft (`useSharedWrites().ok(…, { local })` bzw. direkt
// im Klick — OHNE Klammer), mit einem Fehler am zweiten Schreibschritt → ein Teilstand bleibt; (2) derselbe Vorgang in
// einer äußeren Ledger-Transaktion → nichts bleibt. Die Inventur (g1-0-inventory.mjs) belegt den Aufrufweg.
const { useRecurringExpenseStore } = await import('../../src/stores/recurringExpenseStore.ts');
const { useOrderPaymentStore } = await import('../../src/stores/orderPaymentStore.ts');
const { getOrCreateOwnShopCustomerId } = await import('../../src/stores/repairStore.ts');
const BEFUND: string[] = [];
const befund = (c: unknown, m: string): void => { ok(c, m); if (c) BEFUND.push(m); };
/** Beim n-ten passenden Schreibbefehl einmal scheitern (wie eine Plattenstörung / ein Constraint mitten im Vorgang). */
function scheitereBei(re: RegExp, nth = 1): () => boolean {
  const orig = db.run.bind(db); let k = 0; let geworfen = false;
  (db as { run: Db['run'] }).run = (sql: string, p?: unknown[]) => {
    if (!geworfen && re.test(sql) && ++k === nth) { geworfen = true; throw new Error('G10: Fehler mitten im Vorgang'); }
    return orig(sql, p);
  };
  return () => { (db as { run: Db['run'] }).run = orig; return geworfen; };
}
/** Den Vorgang in einer äußeren Klammer (das, was G1/die Maske bräuchte). */
function inKlammer(fn: () => void): string {
  posting.beginLedgerTransaction();
  try { fn(); posting.commitLedgerTransaction(); return 'commit'; }
  catch (e) { posting.rollbackLedgerTransaction(); return 'rollback:' + String((e as Error).message).slice(0, 60); }
}
function einfuegen(t: string, w: Record<string, unknown>): void {
  const sp = (db.exec(`PRAGMA table_info(${t})`)[0]?.values ?? []).map((v) => ({ name: String(v[1]), type: String(v[2]), notnull: Number(v[3]), dflt: v[4], pk: Number(v[5]) }));
  const d: Record<string, unknown> = { ...w };
  for (const c of sp) {
    if (!c.notnull || c.dflt !== null || c.pk || d[c.name] !== undefined) continue;
    d[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : (/_at$|date/i.test(c.name) ? NOW : '');
  }
  const k = Object.keys(d).filter((x) => sp.some((c) => c.name === x));
  db.run(`INSERT INTO ${t} (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`, k.map((x) => d[x]));
}
const changelog = (t: string, id: string): number => n(db, 'SELECT COUNT(*) FROM sync_changelog WHERE table_name = ? AND record_id = ?', [t, id]);

// ── C1 Rechnung: Zahlung löschen (InvoiceDetail → w.ok local → invoiceStore.deletePayment) ──────────────────────────
async function rechnungMitZahlungen(): Promise<{ invoiceId: string; paymentId: string }> {
  const d = deps();
  const kauf = await cmdC.runPurchaseCreate(d, identity('purchases.create'), { supplierId: 'sup-1', taxScheme: 'VAT_10', lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] });
  if (kauf.kind !== 'ok') throw new Error('Einkauf');
  const inv = await runInvoiceCreate(d, identity('invoices.create'), { customerId: 'cust-1', lines: [{ productId: 'p1', quantity: 1, unitPrice: 150 }] });
  if (inv.kind !== 'ok') throw new Error('Rechnung');
  const invoiceId = (inv as { value: { invoiceId: string } }).value.invoiceId;
  const p = await runInvoicePayment(d, identity('invoices.record_payment'), { invoiceId, amount: 50, method: 'cash' });
  if (p.kind !== 'ok') throw new Error('Zahlung');
  useInvoiceStore.getState().loadInvoices();
  return { invoiceId, paymentId: String(one(db, 'SELECT id FROM payments WHERE invoice_id = ?', [invoiceId])) };
}
const kasse = (): number => Math.round(n(db, "SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),0) FROM ledger_entries WHERE account = 'CASH'") * 1000) / 1000;
{
  await frisch();
  const { invoiceId, paymentId } = await rechnungMitZahlungen();
  const k0 = kasse();
  const aus = scheitereBei(/INSERT INTO ledger_entries/);
  let fehler = '';
  try { useInvoiceStore.getState().deletePayment(paymentId, invoiceId); } catch (e) { fehler = String(e); }
  const geworfen = aus();
  befund(geworfen && fehler === '' && n(db, 'SELECT COUNT(*) FROM payments WHERE id = ?', [paymentId]) === 0 && kasse() === k0,
    `C1 Zahlung gelöscht, Hauptbuch-Storno gescheitert, KEIN Fehler an die Maske: Kasse bleibt ${k0} (Zahlungen 0) — Teilstand`);
  befund(changelog('payments', paymentId) >= 2 && n(db, 'SELECT paid_amount FROM invoices WHERE id = ?', [invoiceId]) === 0,
    'C1 …und der Teilstand steht schon im Changelog (Löschung + Rechnung), würde so gesendet');
}
{
  await frisch();
  const { invoiceId, paymentId } = await rechnungMitZahlungen();
  const k0 = kasse(); const log0 = outbox();
  const aus = scheitereBei(/INSERT INTO ledger_entries/);
  const r = inKlammer(() => useInvoiceStore.getState().deletePayment(paymentId, invoiceId));
  aus();
  // sql.js bricht die Transaktion bei einem gescheiterten Befehl NICHT ab, und safePost verschluckt den Fehler:
  // die Klammer allein heilt die Lücke nicht — sie committet denselben Teilstand.
  befund(r === 'commit' && n(db, 'SELECT COUNT(*) FROM payments WHERE id = ?', [paymentId]) === 0 && kasse() === k0 && outbox() > log0,
    `C1-K auch IN einer Klammer: safePost verschluckt den Fehler → Commit mit Teilstand (Voraussetzung G1: Fehler in Transaktion weiterreichen)`);
}

// ── C2 Auftrag: Anzahlung (OrderList → w.ok local → orderPaymentStore.addPayment) ──────────────────────────────────
function auftrag(): string {
  const id = 'ord-g10';
  einfuegen('orders', { id, branch_id: 'branch-main', order_number: 'ORD-G10', customer_id: 'cust-1', status: 'pending', agreed_price: 1000, deposit_amount: 0, created_at: NOW, updated_at: NOW });
  return id;
}
{
  await frisch();
  const orderId = auftrag();
  const aus = scheitereBei(/INSERT INTO ledger_entries/);
  let fehler = '';
  let pay: { id: string } | null = null;
  try { pay = useOrderPaymentStore.getState().addPayment({ orderId, amount: 100, paidAt: '2026-12-09', method: 'cash' } as never) as { id: string }; } catch (e) { fehler = String(e); }
  aus();
  befund(fehler === '' && pay !== null && n(db, 'SELECT COUNT(*) FROM order_payments WHERE order_id = ?', [orderId]) === 1 && n(db, "SELECT COUNT(*) FROM ledger_entries WHERE source_id = ?", [pay?.id]) === 0,
    'C2 Anzahlung gespeichert und gemeldet, Hauptbuch fehlt (Fehler verschluckt) — Teilstand ohne Hinweis');
}
{
  await frisch();
  const orderId = auftrag();
  const aus = scheitereBei(/INSERT INTO ledger_entries/);
  const r = inKlammer(() => { useOrderPaymentStore.getState().addPayment({ orderId, amount: 100, paidAt: '2026-12-09', method: 'cash' } as never); });
  aus();
  befund(r === 'commit' && n(db, 'SELECT COUNT(*) FROM order_payments WHERE order_id = ?', [orderId]) === 1,
    `C2-K auch IN einer Klammer: Commit mit Anzahlung ohne Hauptbuch (safePost)`);
}

// ── C3 Kommission löschen (ConsignmentDetail handleDelete → consignmentStore.deleteConsignment) ─────────────────────
async function kommission(): Promise<{ cid: string; pid: string }> {
  const con = await cmdC.runConsignmentCreate(deps(), identity('consignments.create'),
    { consignorId: 'cust-2', product: { brand: 'Patek', name: 'Nautilus', categoryId: 'cat-w' }, agreedPrice: 1000, payout: { model: 'percent', commissionRate: 20 } });
  if (con.kind !== 'ok') throw new Error('Kommission');
  const cid = (con as { value: { consignmentId: string } }).value.consignmentId;
  useConsignmentStore.getState().loadConsignments();
  return { cid, pid: String(one(db, 'SELECT product_id FROM consignments WHERE id = ?', [cid])) };
}
{
  await frisch();
  const { cid, pid } = await kommission();
  const aus = scheitereBei(/DELETE FROM consignments/);
  let fehler = '';
  try { useConsignmentStore.getState().deleteConsignment(cid); } catch (e) { fehler = String(e); }
  aus();
  befund(fehler !== '' && one(db, 'SELECT status FROM consignments WHERE id = ?', [cid]) === 'active' && one(db, 'SELECT stock_status FROM products WHERE id = ?', [pid]) === 'in_stock',
    'C3 Fehler beim Löschen: Kommission bleibt aktiv, der Artikel steht aber schon als eigener Bestand („in_stock“) — doppelt verkaufbar');
  befund(changelog('products', pid) >= 2, 'C3 …der Teilstand (Artikel in_stock) ist schon im Changelog');
}
{
  await frisch();
  const { cid, pid } = await kommission();
  const aus = scheitereBei(/DELETE FROM consignments/);
  const r = inKlammer(() => useConsignmentStore.getState().deleteConsignment(cid));
  aus();
  ok(r.startsWith('rollback') && one(db, 'SELECT stock_status FROM products WHERE id = ?', [pid]) === 'consignment', `C3-K in einer Klammer: Artikel bleibt Kommissionsware (${r})`);
}

// ── C4 + E1 Ausgaben: Vorlage löschen (ExpenseList → recurringExpenseStore.deleteTemplate) ──────────────────────────
function vorlageMitAusgaben(): string {
  const tid = 'tpl-g10';
  einfuegen('recurring_expense_templates', { id: tid, branch_id: 'branch-main', category: 'Rent', amount: 100, description: 'Miete', active: 1, created_at: NOW, updated_at: NOW });
  for (const e of ['exp-g10-a', 'exp-g10-b']) einfuegen('expenses', { id: e, branch_id: 'branch-main', category: 'Rent', amount: 100, recurring_template_id: tid, created_at: NOW, updated_at: NOW });
  return tid;
}
{
  await frisch();
  const tid = vorlageMitAusgaben();
  useRecurringExpenseStore.getState().deleteTemplate(tid);
  befund(n(db, 'SELECT COUNT(*) FROM expenses WHERE recurring_template_id IS NULL') === 2 && changelog('expenses', 'exp-g10-a') + changelog('expenses', 'exp-g10-b') === 0 && changelog('recurring_expense_templates', tid) === 1,
    'E1 Vorlage gelöscht: die Ausgaben werden geändert (Verweis NULL), ohne Changelog — nur die Löschung der Vorlage reist (Prod 8.4: 10 Ausgaben)');
}
{
  await frisch();
  const tid = vorlageMitAusgaben();
  const aus = scheitereBei(/UPDATE expenses SET recurring_template_id = NULL/);
  try { useRecurringExpenseStore.getState().deleteTemplate(tid); } catch { /* erwartet */ }
  aus();
  befund(n(db, 'SELECT COUNT(*) FROM recurring_expense_templates WHERE id = ?', [tid]) === 0 && n(db, 'SELECT COUNT(*) FROM expenses WHERE recurring_template_id = ?', [tid]) === 2,
    'C4 Fehler im zweiten Schritt: Vorlage weg, Ausgaben verweisen auf eine gelöschte Vorlage (hängender Verweis)');
}

// ── E2 Systemkunde „Own Shop“ wird ungetrackt angelegt (Reparatur für Ladenware) ─────────────────────────────────
{
  await frisch();
  const id = getOrCreateOwnShopCustomerId('branch-main');
  befund(n(db, 'SELECT COUNT(*) FROM customers WHERE id = ?', [id]) === 1 && changelog('customers', id) === 0,
    'E2 der Systemkunde entsteht ohne Changelog — auf PC2/Server/Neuaufbau fehlt der Kunde, auf den Reparaturen zeigen');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2-G1.0 Transaktionslücken (Verhalten): ${PASS} passed, ${fails.length} failed; ${BEFUND.length} Befunde belegt`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
