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

// ══ B2-G1.0 → RELEASE B — die Lücken aus §11.3, jetzt als SOLL ═══════════════════════════════════════════════
// Jeder Fall geht den Weg der Primary-Maske (`…OnPrimary` aus store-actions-on-primary.ts) und prüft Geschäftsdaten,
// Hauptbuch und Changelog gemeinsam: Erfolg vollständig; Fehler mitten im Vorgang → nichts bleibt, die Maske sieht
// das Nein. Der IST-Zustand vor dem Fix ist im Commit d353a21e belegt (10 Befunde).
const { useRecurringExpenseStore } = await import('../../src/stores/recurringExpenseStore.ts');
const { useOrderPaymentStore } = await import('../../src/stores/orderPaymentStore.ts');
const { getOrCreateOwnShopCustomerId, getOrCreateRepairServiceProductId } = await import('../../src/stores/repairStore.ts');
const onP = await import('../../src/core/data/store-actions-on-primary.ts');
/** Beim n-ten passenden Schreibbefehl einmal scheitern (wie eine Plattenstörung / ein Constraint mitten im Vorgang). */
function scheitereBei(re: RegExp, nth = 1): () => boolean {
  const orig = db.run.bind(db); let k = 0; let geworfen = false;
  (db as { run: Db['run'] }).run = (sql: string, p?: unknown[]) => {
    if (!geworfen && re.test(sql) && ++k === nth) { geworfen = true; throw new Error('G10: Fehler mitten im Vorgang'); }
    return orig(sql, p);
  };
  return () => { (db as { run: Db['run'] }).run = orig; return geworfen; };
}
async function nein(p: Promise<unknown>): Promise<string> { try { await p; return ''; } catch (e) { return String((e as Error).message); } }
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
const kasse = (): number => Math.round(n(db, "SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),0) FROM ledger_entries WHERE account = 'CASH'") * 1000) / 1000;
const ledger = (): number => n(db, 'SELECT COUNT(*) FROM ledger_entries');
/** Stand für „nichts bleibt“: Changelog, Hauptbuch und die genannten Tabellen. */
const bild = (tabs: string[]): string => JSON.stringify([outbox(), ledger(), ...tabs.map((t) => db.exec(`SELECT * FROM ${t} ORDER BY 1`)[0]?.values ?? [])]);

async function rechnungMitZahlung(): Promise<{ invoiceId: string; paymentId: string }> {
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
const TAB_RECHNUNG = ['payments', 'invoices', 'invoice_lines', 'stock_lots', 'products'];

// ── C1 Rechnung: Zahlung löschen ──────────────────────────────────────────────────────────────────────────────
{
  await frisch();
  const { invoiceId, paymentId } = await rechnungMitZahlung();
  const vorher = bild(TAB_RECHNUNG);
  const aus = scheitereBei(/INSERT INTO ledger_entries/);
  const m = await nein(onP.deleteInvoicePaymentOnPrimary(paymentId, invoiceId));
  const geworfen = aus();
  ok(geworfen && m.includes('G10') && bild(TAB_RECHNUNG) === vorher,
    `C1 Hauptbuch-Storno scheitert → Fehler an die Maske, Zahlung, Rechnung, Hauptbuch und Changelog unverändert (${m.slice(0, 40)})`);
  const k0 = kasse(); const log0 = outbox();
  await onP.deleteInvoicePaymentOnPrimary(paymentId, invoiceId);
  ok(n(db, 'SELECT COUNT(*) FROM payments WHERE id = ?', [paymentId]) === 0 && kasse() === Math.round((k0 - 50) * 1000) / 1000
    && n(db, 'SELECT paid_amount FROM invoices WHERE id = ?', [invoiceId]) === 0 && changelog('payments', paymentId) >= 2 && outbox() > log0,
    `C1 Erfolg: Zahlung weg, Kasse ${k0}→${kasse()}, Rechnung offen, Löschung im Changelog`);
}
// ── Rechnung löschen (nur Entwurf; ausgestellt ist gesperrt) ─────────────────────────────────────────────────────
{
  await frisch();
  const { invoiceId } = await rechnungMitZahlung();
  const vorher = bild(TAB_RECHNUNG);
  const m = await nein(onP.deleteInvoiceOnPrimary(invoiceId));
  ok(m.includes('draft') && bild(TAB_RECHNUNG) === vorher, 'D1 ausgestellte Rechnung: Nein an die Maske, nichts geändert');
  const did = 'inv-g10-draft';
  einfuegen('invoices', { id: did, branch_id: 'branch-main', invoice_number: 'DRAFT-G10', customer_id: 'cust-1', status: 'DRAFT', gross_amount: 0, paid_amount: 0, created_at: NOW, updated_at: NOW });
  einfuegen('invoice_lines', { id: 'il-g10', invoice_id: did, product_id: 'p1', quantity: 1, unit_price: 10, line_total: 10, created_at: NOW });
  const vorher2 = bild(['invoices', 'invoice_lines']);
  const aus = scheitereBei(/DELETE FROM invoices/);
  const m2 = await nein(onP.deleteInvoiceOnPrimary(did));
  aus();
  ok(m2.includes('G10') && bild(['invoices', 'invoice_lines']) === vorher2, 'D1 Entwurf, Fehler beim Löschen → Kopf und Zeilen bleiben, kein Changelog');
  await onP.deleteInvoiceOnPrimary(did);
  ok(n(db, 'SELECT COUNT(*) FROM invoices WHERE id = ?', [did]) === 0 && n(db, 'SELECT COUNT(*) FROM invoice_lines WHERE invoice_id = ?', [did]) === 0
    && changelog('invoices', did) >= 1, 'D1 Entwurf Erfolg: Kopf und Zeilen weg, Löschung im Changelog');
}

// ── C2 Auftrag: Anzahlung buchen / löschen ─────────────────────────────────────────────────────────────────────
function auftrag(): string {
  const id = 'ord-g10';
  einfuegen('orders', { id, branch_id: 'branch-main', order_number: 'ORD-G10', customer_id: 'cust-1', status: 'pending', agreed_price: 1000, deposit_amount: 0, created_at: NOW, updated_at: NOW });
  return id;
}
const TAB_AUFTRAG = ['order_payments', 'orders'];
{
  await frisch();
  const orderId = auftrag();
  const vorher = bild(TAB_AUFTRAG);
  const aus = scheitereBei(/INSERT INTO ledger_entries/);
  const m = await nein(onP.addOrderPaymentOnPrimary({ orderId, amount: 100, paidAt: '2026-12-09', method: 'cash' } as never));
  aus();
  ok(m.includes('G10') && bild(TAB_AUFTRAG) === vorher, 'C2 Anzahlung: Hauptbuch scheitert → keine Anzahlung, kein Changelog, Fehler an die Maske');
  const pay = await onP.addOrderPaymentOnPrimary({ orderId, amount: 100, paidAt: '2026-12-09', method: 'cash' } as never);
  ok(n(db, 'SELECT COUNT(*) FROM order_payments WHERE id = ?', [pay.id]) === 1 && n(db, 'SELECT COUNT(*) FROM ledger_entries WHERE source_id = ?', [pay.id]) >= 2
    && changelog('order_payments', pay.id) === 1, 'C2 Erfolg: Anzahlung mit Hauptbuch und Changelog');
  const vorher2 = bild(TAB_AUFTRAG);
  const aus2 = scheitereBei(/INSERT INTO ledger_entries/);
  const m2 = await nein(onP.deleteOrderPaymentOnPrimary(pay.id, orderId));
  aus2();
  ok(m2.includes('G10') && bild(TAB_AUFTRAG) === vorher2, 'C2 Anzahlung löschen: Storno scheitert → Anzahlung bleibt, nichts im Changelog');
  await onP.deleteOrderPaymentOnPrimary(pay.id, orderId);
  ok(n(db, 'SELECT COUNT(*) FROM order_payments WHERE id = ?', [pay.id]) === 0 && kasse() === 0 && changelog('order_payments', pay.id) === 2,
    'C2 Anzahlung löschen Erfolg: weg, Kasse 0, Löschung im Changelog');
}

// ── C3 Kommission löschen ─────────────────────────────────────────────────────────────────────────────────────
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
  const vorher = bild(['consignments', 'products']);
  const aus = scheitereBei(/DELETE FROM consignments/);
  const m = await nein(onP.deleteConsignmentOnPrimary(cid));
  aus();
  ok(m.includes('G10') && bild(['consignments', 'products']) === vorher && one(db, 'SELECT stock_status FROM products WHERE id = ?', [pid]) === 'consignment',
    'C3 Fehler beim Löschen → Artikel bleibt Kommissionsware, Kommission aktiv, kein Changelog');
  await onP.deleteConsignmentOnPrimary(cid);
  ok(n(db, 'SELECT COUNT(*) FROM consignments WHERE id = ?', [cid]) === 0 && one(db, 'SELECT stock_status FROM products WHERE id = ?', [pid]) === 'in_stock'
    && changelog('consignments', cid) >= 2, 'C3 Erfolg: Kommission weg, Artikel eigener Bestand, beides im Changelog');
}

// ── C4 + E1 Ausgabenvorlage löschen ──────────────────────────────────────────────────────────────────────────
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
  ok(n(db, 'SELECT COUNT(*) FROM expenses WHERE recurring_template_id IS NULL') === 2 && changelog('expenses', 'exp-g10-a') === 1 && changelog('expenses', 'exp-g10-b') === 1
    && changelog('recurring_expense_templates', tid) === 1, 'E1 Vorlage gelöscht: jede geänderte Ausgabe steht im Changelog');
}
{
  await frisch();
  const tid = vorlageMitAusgaben();
  const vorher = bild(['recurring_expense_templates', 'expenses']);
  const aus = scheitereBei(/UPDATE expenses SET recurring_template_id = NULL/);
  let m = ''; try { useRecurringExpenseStore.getState().deleteTemplate(tid); } catch (e) { m = String(e); }
  aus();
  ok(m.includes('G10') && bild(['recurring_expense_templates', 'expenses']) === vorher, 'C4 Fehler im 2. Schritt → Vorlage bleibt, Ausgaben unverändert, kein Changelog');
}

// ── E2 Systemkunde / Systemartikel ─────────────────────────────────────────────────────────────────────────────
{
  await frisch();
  const id = getOrCreateOwnShopCustomerId('branch-main');
  ok(n(db, 'SELECT COUNT(*) FROM customers WHERE id = ?', [id]) === 1 && changelog('customers', id) === 1, 'E2 Systemkunde „Own Shop“ steht im Changelog');
  getOrCreateOwnShopCustomerId('branch-main');
  ok(changelog('customers', id) === 1, 'E2 zweiter Aufruf: kein doppelter Eintrag');
  const pid = getOrCreateRepairServiceProductId('branch-main');
  ok(n(db, 'SELECT COUNT(*) FROM products WHERE id = ?', [pid]) === 1 && changelog('products', pid) === 1, 'E3 Systemartikel „Repair Service“ steht im Changelog');
}

// ── Reparatur löschen / Gutschrift löschen ─────────────────────────────────────────────────────────────────
{
  await frisch();
  einfuegen('repairs', { id: 'rep-g10', branch_id: 'branch-main', repair_number: 'REP-G10', customer_id: 'cust-1', status: 'RECEIVED', created_at: NOW, updated_at: NOW });
  einfuegen('repair_lines', { id: 'rl-g10', repair_id: 'rep-g10', description: 'Service', status: 'OPEN', created_at: NOW, updated_at: NOW });
  const vorher = bild(['repairs', 'repair_lines']);
  const aus = scheitereBei(/DELETE FROM repairs/);
  const m = await nein(onP.deleteRepairOnPrimary('rep-g10'));
  aus();
  ok(m.includes('G10') && bild(['repairs', 'repair_lines']) === vorher, 'R1 Reparatur löschen, Fehler → Kopf und Zeilen bleiben, kein Changelog');
  await onP.deleteRepairOnPrimary('rep-g10');
  ok(n(db, "SELECT COUNT(*) FROM repairs WHERE id = 'rep-g10'") === 0 && n(db, "SELECT COUNT(*) FROM repair_lines WHERE repair_id = 'rep-g10'") === 0
    && changelog('repairs', 'rep-g10') >= 1, 'R1 Erfolg: Reparatur und Zeilen weg, im Changelog');
}
{
  await frisch();
  const { invoiceId } = await rechnungMitZahlung();
  einfuegen('credit_notes', { id: 'cn-g10', branch_id: 'branch-main', credit_note_number: 'CN-G10', invoice_id: invoiceId, customer_id: 'cust-1', amount: 0, total_amount: 0, status: 'ISSUED', issued_at: NOW, created_at: NOW });
  const { useAuthStore } = await import('../../src/stores/authStore.ts');
  const alt = useAuthStore.getState().session;
  useAuthStore.setState({ session: { ...(alt ?? {}), role: 'ADMIN' } as never });
  const vorher = bild(['credit_notes', 'customer_credits']);
  const aus = scheitereBei(/DELETE FROM credit_notes|UPDATE credit_notes/);
  const m = await nein(onP.deleteCreditNoteOnPrimary('cn-g10'));
  aus();
  ok(m.includes('G10') && bild(['credit_notes', 'customer_credits']) === vorher, `G1 Gutschrift löschen, Fehler → nichts geändert, kein Changelog (${m.slice(0, 50)})`);
  await onP.deleteCreditNoteOnPrimary('cn-g10');
  ok(n(db, "SELECT COUNT(*) FROM credit_notes WHERE id = 'cn-g10' AND status != 'CANCELLED'") === 0 && changelog('credit_notes', 'cn-g10') >= 1, 'G1 Erfolg: Gutschrift entfernt, im Changelog');
  useAuthStore.setState({ session: alt });
}

// ══ v0.8.132 — die übrigen C-Wege aus §11.3 / §12.3: Kunde, Schuld, Goldverbindlichkeit, Angebot, Artikel, Agenten-Transfer ══
// Derselbe Vertrag: Fehler mitten im Vorgang → nichts bleibt (Geschäftsdaten, Hauptbuch, Changelog), die Maske sieht das Nein;
// Erfolg → vollständig, im Changelog.
const { useAgentStore } = await import('../../src/stores/agentStore.ts');
const { useGoldStore } = await import('../../src/stores/goldStore.ts');
const S = (v: unknown): string => JSON.stringify(v);
{
  await frisch();
  einfuegen('customers', { id: 'cust-del', branch_id: 'branch-main', first_name: 'Del', last_name: 'X', phone: '9', country: 'BH', language: 'en',
    vip_level: 0, preferences: '[]', customer_type: 'collector', sales_stage: 'active', created_at: NOW, updated_at: NOW });
  db.run("UPDATE suppliers SET linked_customer_id = 'cust-del' WHERE id = 'sup-1'");
  useCustomerStore.getState().loadCustomers();
  const vorher = bild(['customers', 'suppliers']);
  const aus = scheitereBei(/DELETE FROM customers/);
  const m = await nein(onP.deleteCustomerOnPrimary('cust-del'));
  aus();
  ok(m.includes('G10') && bild(['customers', 'suppliers']) === vorher, 'K1 Kunde löschen, Fehler → Kunde und Lieferanten-Verweis bleiben, kein Changelog');
  await onP.deleteCustomerOnPrimary('cust-del');
  ok(n(db, "SELECT COUNT(*) FROM customers WHERE id = 'cust-del'") === 0 && one(db, "SELECT linked_customer_id FROM suppliers WHERE id = 'sup-1'") === null
    && changelog('customers', 'cust-del') >= 1 && changelog('suppliers', 'sup-1') >= 1, 'K1 Erfolg: Kunde weg, Verweis gelöst, beides im Changelog');
}
{
  await frisch();
  einfuegen('debts', { id: 'debt-1', branch_id: 'branch-main', customer_id: 'cust-1', amount: 300, status: 'open', direction: 'we_lent', created_at: NOW, updated_at: NOW });
  einfuegen('debt_payments', { id: 'dp-1', debt_id: 'debt-1', amount: 100, paid_at: NOW, created_at: NOW });
  const vorher = bild(['debts', 'debt_payments']);
  const aus = scheitereBei(/DELETE FROM debts WHERE/);
  const m = await nein(onP.deleteDebtOnPrimary('debt-1'));
  aus();
  ok(m.includes('G10') && bild(['debts', 'debt_payments']) === vorher, 'S1 Schuld löschen, Fehler nach den Zahlungen → Schuld und Zahlungen bleiben, Hauptbuch und Changelog unverändert');
  await onP.deleteDebtOnPrimary('debt-1');
  ok(n(db, "SELECT COUNT(*) FROM debts WHERE id = 'debt-1'") + n(db, "SELECT COUNT(*) FROM debt_payments WHERE debt_id = 'debt-1'") === 0
    && changelog('debts', 'debt-1') >= 1, 'S1 Erfolg: Schuld und Zahlungen weg, im Changelog');
}
{
  await frisch();
  einfuegen('gold_payables', { id: 'gp-1', branch_id: 'branch-main', status: 'OPEN', grams: 5, fulfilled_grams: 0, created_at: NOW, updated_at: NOW });
  useGoldStore.getState().loadGoldPayables();
  const vorher = bild(['gold_payables']);
  const aus = scheitereBei(/DELETE FROM gold_payables/);
  const m = await nein(onP.deleteGoldPayableOnPrimary('gp-1'));
  aus();
  ok(m.includes('G10') && bild(['gold_payables']) === vorher, `GV1 Goldverbindlichkeit löschen, Fehler → Verbindlichkeit bleibt, Nein an der Maske, nichts gebucht (${m.slice(0, 40)})`);
  await onP.deleteGoldPayableOnPrimary('gp-1');
  ok(n(db, "SELECT COUNT(*) FROM gold_payables WHERE id = 'gp-1'") === 0 && changelog('gold_payables', 'gp-1') >= 1, 'GV1 Erfolg: Verbindlichkeit weg, im Changelog');
}
{
  await frisch();
  einfuegen('offers', { id: 'off-1', branch_id: 'branch-main', offer_number: 'OFF-1', customer_id: 'cust-1', status: 'draft', created_at: NOW, updated_at: NOW });
  einfuegen('offer_lines', { id: 'ol-1', offer_id: 'off-1', product_id: 'p1', quantity: 1, unit_price: 150, position: 1 });
  db.run("UPDATE products SET stock_status = 'offered' WHERE id = 'p1'");
  const vorher = bild(['offers', 'offer_lines', 'products']);
  const aus = scheitereBei(/DELETE FROM offers WHERE/);
  const m = await nein(onP.deleteOfferOnPrimary('off-1'));
  aus();
  ok(m.includes('G10') && bild(['offers', 'offer_lines', 'products']) === vorher, 'A1 Angebot löschen, Fehler nach den Zeilen → Angebot, Zeilen und „offered" bleiben, kein Changelog');
  await onP.deleteOfferOnPrimary('off-1');
  ok(n(db, "SELECT COUNT(*) FROM offers WHERE id = 'off-1'") + n(db, "SELECT COUNT(*) FROM offer_lines WHERE offer_id = 'off-1'") === 0
    && one(db, "SELECT stock_status FROM products WHERE id = 'p1'") === 'in_stock' && changelog('offers', 'off-1') >= 1 && changelog('offer_lines', 'ol-1') >= 1,
  'A1 Erfolg: Angebot und Zeilen weg, Artikel zurück auf Lager, alles im Changelog');
}
{
  await frisch();
  for (const id of ['pd-1', 'pd-2']) {
    einfuegen('products', { id, branch_id: 'branch-main', category_id: 'cat-w', brand: 'X', name: id, sku: id.toUpperCase(), quantity: 1, condition: 'Pre-Owned',
      scope_of_delivery: '[]', purchase_price: 0, purchase_currency: 'BHD', stock_status: 'in_stock', tax_scheme: 'MARGIN', images: '[]', attributes: '{}', source_type: 'OWN', created_at: NOW, updated_at: NOW });
  }
  useProductStore.getState().loadProducts();
  const vorher = bild(['products']);
  let aus = scheitereBei(/DELETE FROM products WHERE/);
  const m = await nein(onP.deleteProductOnPrimary('pd-1'));
  aus();
  ok(m.includes('G10') && bild(['products']) === vorher, `P1 Artikel löschen, Fehler → Artikel bleibt, kein Changelog (${m.slice(0, 40)})`);
  aus = scheitereBei(/DELETE FROM products WHERE/, 2);
  const m2 = await nein(onP.deleteProductsOnPrimary(['pd-1', 'pd-2']));
  aus();
  ok(m2.includes('G10') && bild(['products']) === vorher, 'P2 mehrere Artikel löschen, Fehler beim zweiten → auch der erste bleibt, kein Changelog');
  const r = await onP.deleteProductsOnPrimary(['pd-1', 'pd-2', 'p1']);
  ok(S(r.deleted) === S(['pd-1', 'pd-2']) && r.blocked.length === 1 && r.blocked[0].id === 'p1' && changelog('products', 'pd-1') >= 1 && changelog('products', 'pd-2') >= 1,
    `P2 Erfolg: die freien gelöscht und im Changelog, der verknüpfte bleibt gesperrt (${S(r)})`);
  await nein(onP.deleteProductOnPrimary('p1'));
  ok(n(db, "SELECT COUNT(*) FROM products WHERE id = 'p1'") === 1, 'P1 Löschregel unverändert (Artikel mit Los bleibt)');
}
{
  await frisch();
  useAgentStore.getState().loadAgents(); useAgentStore.getState().loadTransfers();
  const t = useAgentStore.getState().createTransferForCustomer({ customerId: 'cust-2', productId: 'p1', ourPrice: 200 });
  useAgentStore.getState().loadAgents(); useAgentStore.getState().loadTransfers();
  const tabs = ['agent_transfers', 'products', 'agents', 'stock_lots'];
  const vorher = bild(tabs);
  let aus = scheitereBei(/UPDATE agent_transfers SET stock_lot_id/);
  const m = await nein(onP.markTransferSoldOnPrimary(t.id, 300, undefined, false));
  aus();
  ok(m.includes('G10') && bild(tabs) === vorher, `T1 Transfer verkauft, Fehler nach Status und Artikel → Status, Artikel, Los, Forderung, Changelog unverändert (${m.slice(0, 40)})`);
  await onP.markTransferSoldOnPrimary(t.id, 300, undefined, false);
  ok(one(db, 'SELECT status FROM agent_transfers WHERE id = ?', [t.id]) === 'sold' && changelog('agent_transfers', t.id) >= 2, 'T1 Erfolg: verkauft, im Changelog');
  const t2 = useAgentStore.getState().createTransferForCustomer({ customerId: 'cust-2', productId: 'p1', ourPrice: 200 });
  useAgentStore.getState().loadTransfers();
  const vorher2 = bild(tabs);
  aus = scheitereBei(/UPDATE products SET stock_status/);
  const m2 = await nein(onP.markTransferReturnedOnPrimary(t2.id));
  aus();
  ok(m2.includes('G10') && bild(tabs) === vorher2, 'T2 Transfer zurück, Fehler am Artikel → Transfer bleibt draußen, kein Changelog');
  await onP.markTransferReturnedOnPrimary(t2.id);
  ok(one(db, 'SELECT status FROM agent_transfers WHERE id = ?', [t2.id]) === 'returned' && changelog('agent_transfers', t2.id) >= 2, 'T2 Erfolg: zurück, im Changelog');
}

// ── Pflichtbuchung außerhalb einer Transaktion: alter Weg bleibt unverändert (nur Protokoll) ──────────────────────
{
  let lief = false;
  posting.ledgerPostOrLog('probe', () => { lief = true; throw new Error('x'); });
  let inTx = '';
  posting.beginLedgerTransaction();
  try { posting.ledgerPostOrLog('probe', () => { throw new Error('in-tx'); }); } catch (e) { inTx = String((e as Error).message); }
  posting.rollbackLedgerTransaction();
  ok(lief && inTx.includes('a ledger posting failed inside this action') && inTx.includes('in-tx'), 'S1 ledgerPostOrLog: außerhalb protokolliert, in einer Transaktion weitergereicht');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — RELEASE B Transaktions-/Changelog-Lücken (SOLL): ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
