// B2-G1/G2 — atomare Sync-Vorgangsgruppen: lokal je äußerster Transaktion, Server-Staging bis vollständig, Empfänger
// wendet Gruppen ganz oder gar nicht an. Run: node test/b2-sync/g2-change-groups.test.ts (Gerüst aus g1-0)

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

console.error = () => {};
const txc = await import('../../src/core/db/transaction-context.ts');
const { SYNC_GROUP_INCOMPLETE, SYNC_GROUP_MEMBER_QUARANTINED } = await import('../../src/core/sync/durable-cursor.ts');

// ── Der Server wie routes.rs (B2-G2): Gruppen > 1 ins Staging, vollständig → zusammenhängend in den Log ──
type GRow = LogRow & { group_id?: string; group_seq?: number; group_size?: number };
const staging = new Map<string, GRow>();     // change_id → Teil (dauerhaft, überlebt „Neustarts" des Clients)
let pushCalls = 0; let ackLostAfterCommit = false;
(globalThis as { fetch?: unknown }).fetch = async (url: string, init?: { body?: string }) => {
  const u = String(url);
  if (u.includes('/api/sync/push')) {
    pushCalls++;
    const body = JSON.parse(String(init?.body ?? '{}')) as { changes: GRow[] };
    if (body.changes.length > 100) return { ok: false, status: 413, json: async () => ({}) };
    const results: Array<{ change_id: unknown; status: string; server_id: number }> = []; const conflicts: string[] = [];
    const log = server.log as GRow[];
    for (const c of body.changes) {
      const ex = c.change_id ? log.find((r) => r.change_id === c.change_id) : undefined;
      if (ex) {
        if (ex.data === c.data && ex.record_id === c.record_id) results.push({ change_id: c.change_id, status: 'duplicate', server_id: ex.id });
        else conflicts.push(String(c.change_id));
        continue;
      }
      if (c.group_id && Number(c.group_size) > 1) {
        const st = staging.get(String(c.change_id));
        if (st) { results.push({ change_id: c.change_id, status: 'staged', server_id: 0 }); continue; }
        staging.set(String(c.change_id), { ...c, id: 0, branch_id: 'branch-main', created_at: 'S' });
        const parts = [...staging.values()].filter((s) => s.group_id === c.group_id).sort((a, b) => Number(a.group_seq) - Number(b.group_seq));
        if (parts.length === Number(c.group_size)) {
          for (const p of parts) { log.push({ ...p, id: log.length + 1 }); staging.delete(String(p.change_id)); }
          for (const r of results) if (r.status === 'staged') { const m = log.find((x) => x.change_id === r.change_id && x.group_id === c.group_id); if (m) { r.status = 'committed'; r.server_id = m.id; } }
          results.push({ change_id: c.change_id, status: 'committed', server_id: log.find((x) => x.change_id === c.change_id)!.id });
        } else results.push({ change_id: c.change_id, status: 'staged', server_id: 0 });
        continue;
      }
      const row: GRow = { ...c, id: log.length + 1, branch_id: 'branch-main', created_at: 'S' };
      log.push(row);
      results.push({ change_id: c.change_id ?? null, status: 'committed', server_id: row.id });
    }
    if (conflicts.length) return { ok: false, status: 409, json: async () => ({ error: 'SYNC_CHANGE_ID_CONFLICT', conflicts }) };
    if (ackLostAfterCommit) { ackLostAfterCommit = false; throw new TypeError('fetch failed (Antwort verloren)'); }
    return { ok: true, status: 200, json: async () => ({ results }) };
  }
  if (u.includes('/api/sync/pull')) {
    const since = Number(new URL(u).searchParams.get('since') ?? 0);
    const changes = (server.log as GRow[]).filter((r) => r.id > since).slice(0, 1000);
    return { ok: true, status: 200, json: async () => ({ server_fingerprint: server.fp, changes,
      last_sync_id: changes.length ? changes[changes.length - 1].id : since, log_head: server.log.length }) };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};
type CL = { id: number; table_name: string; record_id: string; group_id: string | null; group_seq: number | null; group_size: number | null; synced: number; change_id: string | null };
const zeilen = (where = '1=1', p: unknown[] = []): CL[] => {
  const r = db.exec(`SELECT id, table_name, record_id, group_id, group_seq, group_size, synced, change_id FROM sync_changelog WHERE ${where} ORDER BY id`, p)[0];
  return (r?.values ?? []).map((v) => Object.fromEntries(r!.columns.map((c, i) => [c, v[i]])) as CL);
};
const gruppen = (rows: CL[]): string[] => [...new Set(rows.map((r) => String(r.group_id)))];
async function bisLeer(max = 10): Promise<number> { let k = 0; for (; k < max; k++) { if (outbox() === 0 && zeilen('synced = 3').length === 0) break; await sync.pushChanges(); } return k; }
const reset = (): void => { staging.clear(); pushCalls = 0; ackLostAfterCommit = false; };

// ══ G1 lokal ═══════════════════════════════════════════════════════════════════════════════════════════════════
{
  await frisch(); reset();
  const d = deps();
  const r = await cmdC.runPurchaseCreate(d, identity('purchases.create'), { supplierId: 'sup-1', taxScheme: 'VAT_10', lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] });
  const rows = zeilen();
  const gs = gruppen(rows);
  ok(r.kind === 'ok' && rows.length > 2 && gs.length === 1 && rows.every((x, i) => x.group_seq === i + 1 && x.group_size === rows.length && !!x.change_id),
    `G1.1 Einkauf (Daten + Hauptbuch) = EINE Gruppe, Positionen 1..${rows.length}, Größe ${rows.length}`);
  posting.beginLedgerTransaction();
  sync.trackChange('customers', 'cust-1', 'update', {});
  posting.beginLedgerTransaction();       // verschachtelt
  sync.trackChange('customers', 'cust-2', 'update', {});
  posting.commitLedgerTransaction();
  ok(txc.openSyncGroupForTest()?.size === 2 && zeilen("table_name = 'customers'").every((x) => x.group_size === null), 'G1.2 verschachtelt: dieselbe offene Gruppe, vor dem äußeren Commit noch ohne Größe');
  posting.commitLedgerTransaction();
  const c = zeilen("table_name = 'customers'");
  ok(c.length === 2 && gruppen(c).length === 1 && c.every((x) => x.group_size === 2) && txc.openSyncGroupForTest() === null, 'G1.2 äußerer Commit schließt die Gruppe (Größe 2) atomar');
  sync.trackChange('customers', 'cust-1', 'update', {});
  const e = zeilen("table_name = 'customers'").at(-1)!;
  ok(e.group_size === 1 && e.group_seq === 1 && !c.some((x) => x.group_id === e.group_id), 'G1.3 ohne Transaktion: vollständige Einzelgruppe');
  const vorher = zeilen().length;
  posting.beginLedgerTransaction();
  sync.trackChange('customers', 'cust-1', 'update', {});
  posting.rollbackLedgerTransaction();
  ok(zeilen().length === vorher && txc.openSyncGroupForTest() === null, 'G1.4 Rollback: keine Zeile, keine offene Gruppe');
  // Abschluss erkennt eine unvollständige Gruppe → kein Commit
  posting.beginLedgerTransaction();
  let nein = '';
  try {
    sync.trackChange('customers', 'cust-1', 'update', {}); sync.trackChange('customers', 'cust-2', 'update', {});
    db.run("DELETE FROM sync_changelog WHERE id = (SELECT MAX(id) FROM sync_changelog)");
    posting.commitLedgerTransaction();
  } catch (x) { nein = String((x as Error).message); posting.rollbackLedgerTransaction(); }
  ok(nein.includes('B2-G1') && zeilen().length === vorher && !txc.isTransactionActive(), `G1.5 Abschluss zählt nach: fehlt ein Eintrag, rollt alles zurück (${nein.slice(0, 50)})`);
  // historische Zeilen bleiben ungruppiert und gehen ohne Gruppenangaben
  db.run(`INSERT INTO sync_changelog (table_name, record_id, branch_id, action, data, synced, created_at) VALUES ('customers','cust-2','branch-main','update','{"id":"cust-2"}',0,?)`, [NOW]);
  await bisLeer();
  const hist = (server.log as GRow[]).find((x) => !x.change_id);
  ok(outbox() === 0 && !!hist && hist.group_id === undefined, 'G1.6 historischer Eintrag: ohne Gruppe gesendet, nichts nachträglich gruppiert');
  ok(n(db, 'SELECT COUNT(*) FROM sync_changelog WHERE change_id IS NULL AND group_id IS NOT NULL') === 0, 'G1.6 keine erfundene Gruppe für Bestand');
}

// ══ G2 große Gruppe (> 100), Teilübertragung, verlorene Antwort, Neustart ═════════════════════════════════════════════
{
  await frisch(); reset();
  posting.beginLedgerTransaction();
  for (let i = 0; i < 250; i++) sync.trackChange('customers', i % 2 ? 'cust-1' : 'cust-2', 'update', {});
  posting.commitLedgerTransaction();
  const g = zeilen()[0].group_id!;
  await sync.pushChanges();
  ok(zeilen('synced = 3').length === 100 && server.log.length === 0 && staging.size === 100, 'G2.1 erster Teil (100): gestagt, nichts im Server-Log, lokal synced = 3');
  // Neustart des Clients zwischen den Teilen: die DB wird neu geladen, der Fortschritt steht in ihr
  use(new SQL.Database(db.export()) as unknown as Db);
  txc.resetTransactionContext();
  await sync.pushChanges();
  ok(zeilen('synced = 3').length === 200 && server.log.length === 0, 'G2.2 nach Neustart: zweiter Teil gestagt, Log weiter leer (keine Teilanwendung)');
  ackLostAfterCommit = true;
  let fehler = ''; try { await sync.pushChanges(); } catch (x) { fehler = String((x as Error).message); }
  ok(fehler.includes('Antwort verloren') && server.log.length === 250 && staging.size === 0, 'G2.3 letzter Teil: Gruppe vollständig im Log, Antwort verloren');
  ok(zeilen('synced = 0').length === 50 && zeilen('synced = 3').length === 200, 'G2.3 lokal: nichts als erledigt markiert, was nicht bestätigt ist');
  await sync.pushChanges();
  ok(outbox() === 0 && zeilen('synced = 3').length === 0 && zeilen('synced = 1').length === 250, 'G2.4 Wiederholung: duplicate → die ganze Gruppe (auch die gestagten Teile) erledigt');
  const ids = (server.log as GRow[]).filter((x) => x.group_id === g).map((x) => x.id);
  ok(ids.length === 250 && ids.every((x, i) => i === 0 || x === ids[i - 1] + 1) && (server.log as GRow[]).every((x, i) => x.group_seq === i + 1),
    'G2.5 Server-Log: die Gruppe zusammenhängend, in Positionsreihenfolge, genau einmal');
  // Pull: das eigene Echo der 250 wird erkannt, nichts doppelt
  await sync.syncNow();
  ok(n(db, 'SELECT COUNT(*) FROM sync_change_quarantine') === 0, 'G2.6 Pull des eigenen Echos: keine Quarantäne');
}

// ══ G2 viele Einzelgruppen (> 100 ausstehend) ═════════════════════════════════════════════════════════════════════
{
  await frisch(); reset();
  for (let i = 0; i < 230; i++) sync.trackChange('customers', 'cust-1', 'update', {});
  const k = await bisLeer();
  ok(outbox() === 0 && server.log.length === 230 && staging.size === 0 && k === 3, `G2.7 230 Einzelgruppen: in ${k} Läufen à ≤100, alle direkt im Log`);
}

// ══ G2 Festhalten: zu großer Eintrag → ganze Gruppe + abhängige spätere Gruppe; Unabhängiges geht ═══════════════════
{
  await frisch(); reset();
  posting.beginLedgerTransaction();
  sync.trackChange('customers', 'cust-1', 'update', {});
  db.run("UPDATE customers SET notes = ? WHERE id = 'cust-2'", ['x'.repeat(64)]);
  sync.trackChange('customers', 'cust-2', 'update', {});
  posting.commitLedgerTransaction();
  const groß = zeilen("record_id = 'cust-2'")[0];
  db.run('UPDATE sync_changelog SET data = ? WHERE id = ?', ['{"id":"cust-2","notes":"' + 'y'.repeat(33 * 1024 * 1024) + '"}', groß.id]);
  sync.trackChange('customers', 'cust-1', 'update', {});         // spätere Gruppe, derselbe Datensatz → abhängig
  sync.trackChange('products', 'p1', 'update', {});              // unabhängig
  await sync.pushChanges();
  const st = sync.syncGroupStatus();
  ok(zeilen('synced = 2').length === 3 && st.blockedGroups === 2, `G2.8 zu großer Eintrag: ganze Gruppe (2) + abhängige Gruppe (1) festgehalten, sichtbar (${JSON.stringify(st)})`);
  ok((server.log as GRow[]).length === 1 && (server.log as GRow[])[0].table_name === 'products' && staging.size === 0, 'G2.8 Unabhängiges geht, vom Festgehaltenen nichts beim Server (auch kein Teil)');
}

// ══ G2 Empfänger: Gruppe ganz oder gar nicht ═══════════════════════════════════════════════════════════════════════
{
  await frisch(); reset();
  const G = '5a5a5a5a-1111-4222-8333-444444444444'; const H = '6b6b6b6b-1111-4222-8333-444444444444'; const K = '7c7c7c7c-1111-4222-8333-444444444444';
  const cid = (x: number) => `0000000${x}-aaaa-4bbb-8ccc-dddddddddddd`;
  const c1 = kunde('cust-1'); const c2 = kunde('cust-2');
  const row = (id: number, rec: string, data: Record<string, unknown>, g: string, seq: number, size: number, table = 'customers'): GRow =>
    ({ id, table_name: table, record_id: rec, branch_id: 'branch-main', action: 'update', data: JSON.stringify(data), created_at: 'S', change_id: cid(id), group_id: g, group_seq: seq, group_size: size });
  server.log = [
    // Gruppe G: zwei Kunden, das zweite Mitglied vergiftet (unbekanntes Feld) → beide nicht angewandt
    row(1, 'cust-1', { ...c1, first_name: 'G-NEU' }, G, 1, 2),
    row(2, 'cust-2', { ...c2, bad_column_x: 1 }, G, 2, 2),
    // Gruppe H: gesund → angewandt
    row(3, 'cust-2', { ...c2, first_name: 'H-NEU' }, H, 1, 2),
    row(4, 'cust-1', { ...c1, last_name: 'H-NEU' }, H, 2, 2),
    // Gruppe K: unvollständig angekommen (Größe 3, nur 2) → ganz in Quarantäne
    row(5, 'cust-1', { ...c1, first_name: 'K-NEU' }, K, 1, 3),
    row(6, 'cust-2', { ...c2, first_name: 'K-NEU' }, K, 2, 3),
  ] as never;
  await sync.syncNow();
  const k1 = kunde('cust-1'); const k2 = kunde('cust-2');
  ok(k1.first_name !== 'G-NEU' && k1.first_name !== 'K-NEU', 'G2.9 vergiftete Gruppe: das gesunde Mitglied wird NICHT angewandt (keine Teilanwendung)');
  ok(k2.first_name === 'H-NEU' && k1.last_name === 'H-NEU', 'G2.9 gesunde Gruppe dazwischen: vollständig angewandt');
  const q = db.exec('SELECT change_id, reason_code FROM sync_change_quarantine ORDER BY change_id')[0]?.values ?? [];
  ok(q.length === 4 && q.some((v) => v[0] === 1 && v[1] === SYNC_GROUP_MEMBER_QUARANTINED) && q.some((v) => v[0] === 5 && v[1] === SYNC_GROUP_INCOMPLETE)
    && q.some((v) => v[0] === 6 && v[1] === SYNC_GROUP_INCOMPLETE), `G2.10 Quarantäne: ganze Gruppen sichtbar (${JSON.stringify(q)})`);
  ok(Number(kv.get('lataif_sync_last_id') ?? 0) === 6, 'G2.10 Stand rückt vor (Quarantäne ist erledigt, kein Endlos-Pull)');
}

// ══ Quellen: Server-Vertrag (Rust) ═══════════════════════════════════════════════════════════════════════════════
{
  const rs = src('src-tauri/src/sync/routes.rs');
  ok(rs.includes('INSERT OR IGNORE INTO sync_group_staging') && rs.includes('fn extend_to_group_end') && rs.includes('fn stalled_groups')
    && src('src-tauri/src/sync/migrations.rs').includes('V0022_LEGACY_CHANGE_GROUPS'), 'G2.11 Server: Staging, Pull-Fenster bis Gruppenende, GROUP_STALLED, Migration v22');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2-G1/G2 Vorgangsgruppen: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
