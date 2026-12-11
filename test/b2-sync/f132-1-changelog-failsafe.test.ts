// F-132-1 — Changelog-Fehlersicherheit: ein verpflichtender Sync-Changelog-Eintrag, der nicht geschrieben werden kann,
// lässt die ganze Handlung scheitern (Geschäftsdaten, Hauptbuch und Changelog zurück), keine falsche Erfolgsmeldung.
// Run: node test/b2-sync/f132-1-changelog-failsafe.test.ts   (Gerüst aus g1-0-transaction-gaps.test.ts)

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

const txc = await import('../../src/core/db/transaction-context.ts');
/** Der Changelog verweigert jedes Schreiben (wie eine volle Platte / ein Constraint) — nur diese Tabelle. */
const changelogKaputt = (): (() => void) => {
  db.run(`CREATE TEMP TRIGGER f1321_block BEFORE INSERT ON sync_changelog BEGIN SELECT RAISE(ABORT, 'F1321: changelog unavailable'); END`);
  return () => db.run('DROP TRIGGER IF EXISTS f1321_block');
};
async function nein(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try { const r = await (typeof p === 'function' ? p() : p); return (r as { kind?: string })?.kind && (r as { kind: string }).kind !== 'ok' ? 'KIND:' + JSON.stringify(r) : ''; }
  catch (e) { return String((e as Error).message); }
}
const logAll = (): number => n(db, 'SELECT COUNT(*) FROM sync_changelog');
const ledger = (): number => n(db, 'SELECT COUNT(*) FROM ledger_entries');
const bild = (tabs: string[]): string => JSON.stringify([logAll(), ledger(), ...tabs.map((t) => db.exec(`SELECT * FROM ${t} ORDER BY 1`)[0]?.values ?? [])]);

// ── F1 Hausfolge in einer Transaktion (Einkauf mit Hauptbuch): Changelog scheitert → alles zurück, Nein an den Aufrufer ──
{
  await frisch();
  const tabs = ['purchases', 'purchase_lines', 'stock_lots', 'products', 'payments'];
  const vorher = bild(tabs);
  const heil = changelogKaputt();
  const m = await nein(cmdC.runPurchaseCreate(deps(), identity('purchases.create'),
    { supplierId: 'sup-1', taxScheme: 'VAT_10', lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] }));
  heil();
  ok(m !== '' && bild(tabs) === vorher, `F1 Einkauf, Changelog scheitert → Einkauf, Los, Artikel, Hauptbuch, Changelog unverändert; Nein (${m.slice(0, 70)})`);
  ok(!txc.isTransactionActive(), 'F1 keine offene Transaktion bleibt zurück');
  const r = await cmdC.runPurchaseCreate(deps(), identity('purchases.create'),
    { supplierId: 'sup-1', taxScheme: 'VAT_10', lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] });
  ok(r.kind === 'ok' && ledger() > 0 && logAll() > 0 && n(db, 'SELECT COUNT(*) FROM purchases') === 1,
    `F1 Erfolg danach: Einkauf, Hauptbuch und Changelog gemeinsam (${ledger()} Buchungen, ${logAll()} Einträge)`);
}

// ── F2 Zahlung auf eine Rechnung (verschachtelt: Rechnung + Zahlung + Hauptbuch): Changelog scheitert → nichts bleibt ──
{
  await frisch();
  const d = deps();
  await cmdC.runPurchaseCreate(d, identity('purchases.create'), { supplierId: 'sup-1', taxScheme: 'VAT_10', lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] });
  const inv = await runInvoiceCreate(d, identity('invoices.create'), { customerId: 'cust-1', lines: [{ productId: 'p1', quantity: 1, unitPrice: 150 }] });
  const invoiceId = (inv as { value: { invoiceId: string } }).value.invoiceId;
  const tabs = ['payments', 'invoices', 'invoice_lines', 'stock_lots', 'products'];
  const vorher = bild(tabs);
  const heil = changelogKaputt();
  const m = await nein(runInvoicePayment(d, identity('invoices.record_payment'), { invoiceId, amount: 50, method: 'cash' }));
  heil();
  ok(m !== '' && bild(tabs) === vorher, `F2 Zahlung, Changelog scheitert → Zahlung, Rechnung, Hauptbuch, Changelog unverändert (${m.slice(0, 60)})`);
  const p = await runInvoicePayment(d, identity('invoices.record_payment'), { invoiceId, amount: 50, method: 'cash' });
  ok(p.kind === 'ok' && n(db, 'SELECT COUNT(*) FROM payments WHERE invoice_id = ?', [invoiceId]) === 1
    && n(db, "SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'payments'") >= 1, 'F2 Erfolg danach: Zahlung mit Changelog');
}

// ── F3 Ein Aufrufer fängt den Fehler ab → die Transaktion ist trotzdem rollback-only, nichts wird committet ──
{
  await frisch();
  const vorher = bild(['customers']);
  posting.beginLedgerTransaction();
  let committed = true;
  try {
    db.run("UPDATE customers SET notes = 'F3' WHERE id = 'cust-1'");
    const heil = changelogKaputt();
    try { sync.trackChange('customers', 'cust-1', 'update', {}); } catch { /* der Aufrufer schluckt (alter Fehler-Weg) */ }
    heil();
    ok(txc.isRollbackOnly(), 'F3 nach dem geschluckten Fehler ist die Transaktion rollback-only');
    posting.commitLedgerTransaction();
  } catch { committed = false; posting.rollbackLedgerTransaction(); }
  ok(!committed && bild(['customers']) === vorher && !txc.isTransactionActive(), 'F3 Commit verweigert, Kunde und Changelog unverändert');
}

// ── F4 Ohne Transaktion: der Fehler erreicht den Aufrufer (keine falsche Erfolgsmeldung) ──
{
  await frisch();
  const heil = changelogKaputt();
  const m = await nein(() => sync.trackChange('customers', 'cust-1', 'update', {}));
  heil();
  ok(m.includes('SYNC_TRACK_FAILED') && m.includes('F1321'), `F4 trackChange außerhalb einer Transaktion wirft SYNC_TRACK_FAILED (${m.slice(0, 60)})`);
  ok(logAll() === 0, 'F4 kein halber Eintrag');
}

// ── F5 Einzelbuchung ohne Klammer (postEntries): Changelog vor dem COMMIT → scheitert er, bleibt keine Buchung ──
{
  await frisch();
  const l0 = ledger();
  const heil = changelogKaputt();
  const m = await nein(() => posting.postEntries(
    [{ account: 'CASH', direction: 'DEBIT', amount: 5 }, { account: 'OWNER_EQUITY', direction: 'CREDIT', amount: 5 }] as never,
    { sourceModule: 'MANUAL', sourceId: 'f1321-5', occurredAt: NOW } as never));
  heil();
  ok(m !== '' && ledger() === l0 && logAll() === 0, `F5 Einzelbuchung, Changelog scheitert → keine Buchung, kein Eintrag (${m.slice(0, 60)})`);
  posting.postEntries(
    [{ account: 'CASH', direction: 'DEBIT', amount: 5 }, { account: 'OWNER_EQUITY', direction: 'CREDIT', amount: 5 }] as never,
    { sourceModule: 'MANUAL', sourceId: 'f1321-5', occurredAt: NOW } as never);
  ok(ledger() === l0 + 2 && n(db, "SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'ledger_entries'") === 2, 'F5 Erfolg: Buchung und Changelog gemeinsam');
}

// ── F6 Ohne eingerichteten Abgleich: kein Eintrag, kein Fehler (unverändert) ──
{
  await frisch();
  kv.delete('lataif_sync_url');
  const heil = changelogKaputt();
  const m = await nein(() => sync.trackChange('customers', 'cust-1', 'update', {}));
  heil();
  ok(m === '' && logAll() === 0, 'F6 ohne Abgleich: kein Eintrag, kein Fehler');
  ok(src('src/core/sync/sync-service.ts').includes("markRollbackOnly('a sync change-log entry could not be written')")
    && !src('src/core/ledger/posting.ts').includes("catch (err) { console.warn('[ledger] trackChange(ledger_entries) failed:'"),
  'F6 Quelle: rollback-only beim Fehlschlag, Hauptbuch-Tracking schluckt nicht mehr');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — F-132-1 Changelog-Fehlersicherheit: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
