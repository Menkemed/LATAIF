// RECOVERY (§15.3) — Primary-only-Geschäftstabellen im Server-Log: Trigger-Markierung, Eintrag in der Vorgangsgruppe,
// Bestand einmal, Wiederaufbau einer leeren DB NUR aus dem Server. Run: node test/b2-sync/r1-primary-mirror-recovery.test.ts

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
    try { out[t] = JSON.stringify(db.exec(`SELECT * FROM ${t} ORDER BY ${mirror.syncKeyOf(t)}`)[0]?.values ?? []); } catch { /* Tabelle fehlt */ }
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

const mirror = await import('../../src/core/sync/primary-mirror.ts');
const ic = await import('../../src/core/products/item-costs.ts');
const { useAuthStore } = await import('../../src/stores/authStore.ts');
useAuthStore.setState({ session: { userId: 'user-test', branchId: 'branch-main', role: 'ADMIN' } as never });
const MIRRORED = mirror.SYNC_MIRRORED_TABLES.map((m) => m.table);
/** Wie am Primary: die Trigger der Spiegelung (database.ts legt sie beim Start an). */
const mitTriggern = (): void => { for (const s of mirror.syncMirrorTriggers()) db.run(s); };
const marken = (): number => n(db, 'SELECT COUNT(*) FROM sync_mirror_dirty');
const tabelle = (t: string): string => JSON.stringify(db.exec(`SELECT * FROM ${t} ORDER BY ${mirror.syncKeyOf(t)}`)[0]?.values ?? []);
const vat = (id: string, q: number): void => db.run(
  `INSERT INTO vat_filings (id, branch_id, year, quarter, filed_at, filed_by, note, invoice_count, snapshot_json, created_at)
   VALUES (?, 'branch-main', 2026, ?, ?, 'user-test', 'Q', 0, '{}', ?)`, [id, q, NOW, NOW]);

// ══ R1 in einer Transaktion: Markierung → Eintrag derselben Gruppe, vor dem COMMIT ═══════════════════════════════
{
  await frisch(); reset(); mitTriggern();
  posting.beginLedgerTransaction();
  vat('vf-1', 1);
  sync.trackChange('customers', 'cust-1', 'update', {});
  ok(marken() === 1, 'R1 der Trigger markiert die Zeile in derselben Anweisung');
  posting.commitLedgerTransaction();
  const r = zeilen();
  ok(r.length === 2 && gruppen(r).length === 1 && r.every((x) => x.group_size === 2) && r.some((x) => x.table_name === 'vat_filings' && x.record_id === 'vf-1') && marken() === 0,
    'R1 vat_filings-Eintrag in DERSELBEN Vorgangsgruppe (Größe 2), Markierung verbraucht');
  // Rollback: Markierung und Eintrag fallen mit
  posting.beginLedgerTransaction(); vat('vf-2', 2); posting.rollbackLedgerTransaction();
  ok(marken() === 0 && zeilen().length === 2 && n(db, "SELECT COUNT(*) FROM vat_filings WHERE id = 'vf-2'") === 0, 'R2 Rollback: keine Zeile, keine Markierung, kein Eintrag');
  // Changelog scheitert beim Abschluss → die ganze Handlung zurück (F-132-1 gilt auch für gespiegelte Tabellen)
  db.run(`CREATE TEMP TRIGGER r1_block BEFORE INSERT ON sync_changelog WHEN NEW.table_name = 'vat_filings' BEGIN SELECT RAISE(ABORT, 'R1 blocked'); END`);
  let nein = '';
  posting.beginLedgerTransaction();
  try { vat('vf-3', 3); sync.trackChange('customers', 'cust-2', 'update', {}); posting.commitLedgerTransaction(); }
  catch (x) { nein = String((x as Error).message); posting.rollbackLedgerTransaction(); }
  db.run('DROP TRIGGER r1_block');
  ok(nein.includes('SYNC_TRACK_FAILED') && n(db, "SELECT COUNT(*) FROM vat_filings WHERE id = 'vf-3'") === 0 && zeilen().length === 2 && marken() === 0,
    `R3 Eintrag scheitert beim Abschluss → VAT-Sperre, Kunde und Changelog unverändert (${nein.slice(0, 40)})`);
  // ohne Transaktion: Markierung bleibt dauerhaft, der Push trägt sie als Einzelgruppe nach
  vat('vf-4', 4);
  ok(marken() === 1 && zeilen().length === 2, 'R4 ohne Transaktion: Markierung steht, noch kein Eintrag');
  await bisLeer();
  const e = zeilen("table_name = 'vat_filings' AND record_id = 'vf-4'");
  ok(e.length === 1 && e[0].group_size === 1 && marken() === 0 && (server.log as GRow[]).some((x) => x.record_id === 'vf-4'), 'R4 Push: als Einzelgruppe nachgetragen und gesendet');
}

// ══ R5 Bestand: einmal einreihen, nicht doppelt, keine erfundene Historie ═════════════════════════════════════════
{
  await frisch(); reset();
  vat('vf-alt-1', 1); vat('vf-alt-2', 2);                      // Bestand von vor der Spiegelung (ohne Trigger)
  vat('vf-alt-3', 3);
  db.run('DELETE FROM sync_mirror_baseline');                  // Stand vor dem Update: noch nie eingereiht
  mitTriggern();
  await sync.pushChanges(); await bisLeer();
  const alt = zeilen("record_id IN ('vf-alt-1','vf-alt-2','vf-alt-3')");
  ok(alt.length === 3 && alt.every((x) => x.group_size === 1 && !!x.change_id) && n(db, 'SELECT COUNT(*) FROM sync_mirror_baseline') === MIRRORED.length,
    `R5 Bestand einmal als Schnappschuss (neue Kennungen, Einzelgruppen), Marke je Tabelle (${alt.length})`);
  db.run('DELETE FROM sync_mirror_baseline WHERE 0');
  await sync.pushChanges(); await sync.pushChanges();
  ok(zeilen("record_id IN ('vf-alt-1','vf-alt-2','vf-alt-3')").length === 3, 'R5 zweiter/dritter Lauf: nichts doppelt eingereiht');
}

// ══ R6 Wiederherstellung NUR aus dem Server: Additional Costs, VAT-Sperre, Korrekturen, Geldbelege, Hauptbuch ═════════
{
  await frisch(); reset(); mitTriggern();
  const d = deps();
  await cmdC.runPurchaseCreate(d, identity('purchases.create'), { supplierId: 'sup-1', taxScheme: 'VAT_10', lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] });
  const a = await ic.changeItemCostsOnPrimary({ actionId: 'r6-ic-1-xxxxxxxx', action: 'add', productIds: ['p1'], category: 'SHIPPING', description: 'DHL', amount: 45.5, entryDate: '2026-12-09', supplierId: 'sup-1' } as never, () => {});
  const b = await ic.changeItemCostsOnPrimary({ actionId: 'r6-ic-2-xxxxxxxx', action: 'note', productIds: ['p1'], category: 'POLISHING', description: 'Politur ohne Kosten', entryDate: '2026-12-09' } as never, () => {});
  posting.beginLedgerTransaction(); vat('vf-r6', 3); posting.commitLedgerTransaction();
  db.run(`INSERT INTO tax_payments (id, branch_id, year, quarter, amount, source, paid_at, created_at) VALUES ('tp-r6', 'branch-main', 2026, 3, 12, 'bank', ?, ?)`, [NOW, NOW]);   // §15.7: R6D erweitert — gespiegelt (nur Wiederherstellung)
  await bisLeer();
  ok(!!a && !!b && n(db, 'SELECT COUNT(*) FROM item_cost_entries') === 2 && outbox() === 0 && marken() === 0, 'R6 Primary: Zusatzkost + Arbeit ohne Kosten, VAT-Sperre — alles gesendet');
  ok((server.log as GRow[]).filter((x) => x.table_name === 'tax_payments' && x.record_id === 'tp-r6').length === 1 && marken() === 0, 'R6 tax_payments (§15.7, R6D nur für die Wiederherstellung erweitert): genau EIN Log-Eintrag, keine Restmarke');
  const vorher: Record<string, string> = {};
  for (const t of [...MIRRORED, 'expenses', 'ledger_entries', 'purchases', 'purchase_lines', 'stock_lots']) vorher[t] = tabelle(t);
  const ledgerVorher = n(db, 'SELECT COUNT(*) FROM ledger_entries');
  const log = [...server.log];
  // ── leere DB (nur Stammdaten wie jede neue Installation), Stand 0, Pull des ganzen Server-Logs ──
  freshDb(); mitTriggern(); server.log = log;
  // Die ausdrückliche Entscheidung „aus dem Server wiederaufbauen“: Stand 0 für DIESEN Server (ohne sie meldet der Pull
  // recovery-required und wendet nichts an — Schutz vor ungewolltem Wiedereinspielen, unverändert).
  const { writeCursor } = await import('../../src/core/sync/cursor-store.ts');
  writeCursor(db as never, server.fp, 0, NOW);
  await sync.syncNow();
  const abw = Object.keys(vorher).filter((t) => tabelle(t) !== vorher[t]);
  ok(abw.length === 0, `R6 Wiederaufbau aus dem Server: Primary-only-Tabellen, Ausgaben, Hauptbuch, Einkauf, Lose identisch (${abw.join(', ') || 'alle gleich'})`);
  ok(n(db, 'SELECT COUNT(*) FROM ledger_entries') === ledgerVorher, `R6 keine Doppelbuchung (${ledgerVorher} Hauptbuchzeilen, nichts neu gebucht)`);
  ok(n(db, 'SELECT COUNT(*) FROM item_cost_entries WHERE amount = 0') === 1 && n(db, "SELECT COUNT(*) FROM item_cost_entries WHERE expense_id IS NOT NULL") === 1,
    'R6 Zuordnung mit Ausgabe und Arbeit ohne Kosten kommen zurück');
  let gesperrt = ''; try { (await import('../../src/core/tax/vat-period-lock.ts')).assertNotFinalizingIntoClosedVatQuarter('branch-main', '2026-08-15T10:00:00.000Z'); } catch (x) { gesperrt = String((x as Error).message); }
  ok(gesperrt !== '', `R6 VAT-Periodensperre wirkt nach dem Wiederaufbau (${gesperrt.slice(0, 50)})`);
  ok(outbox() === 0 && marken() === 0 && n(db, 'SELECT COUNT(*) FROM sync_changelog') === 0, 'R6 kein Echo-Kreislauf: das Anwenden reiht nichts erneut ein');
  ok(n(db, 'SELECT COUNT(*) FROM sync_change_quarantine') === 0, 'R6 keine Quarantäne');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — RECOVERY Primary-only-Tabellen: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
