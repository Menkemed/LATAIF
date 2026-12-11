// FINAL CONTRACT CLOSEOUT (§15.5) — ungeklammerte Einzelschritte (Nachtrags-Marke), Gruppenprüfsumme (Abschluss, Senden,
// Server-Nachbau, Empfänger), keine Umgehung festgehaltener Gruppen, Cursor/Recovery, Recovery-Schnappschuss der 10 Tabellen.
// Run: node test/b2-sync/g3-contract-closeout.test.ts   (Harness wie r1-primary-mirror-recovery)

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
const gc = await import('../../src/core/sync/group-checksum.ts');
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
          // wie routes.rs §11.6: Prüfsumme über die gestagten Positionen; falsch → 400, der Stapel schreibt nichts
          const soll = gc.groupChecksum(String(c.group_id), Number(c.group_size), parts.map((p) => ({ group_seq: Number(p.group_seq), change_id: String(p.change_id), table_name: p.table_name, record_id: p.record_id, action: p.action, data: p.data })));
          if (soll !== (c as { group_checksum?: string }).group_checksum) { for (const p of body.changes) staging.delete(String(p.change_id)); return { ok: false, status: 400, json: async () => ({ error: 'SYNC_GROUP_INVALID' }) }; }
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


// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// FINAL CONTRACT CLOSEOUT (§15.5): ungeklammerte Einzelschritte, Gruppenprüfsumme, Umgehung gesperrter Gruppen, Cursor,
// Recovery-Schnappschuss. Server-Nachbau wie routes.rs (Staging + Prüfsumme); der echte Server: cargo b2_g2 + E2E.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const { writeCursor } = await import('../../src/core/sync/cursor-store.ts');
const { createHash } = await import('node:crypto');
const tx = (fn: () => void): void => { posting.beginLedgerTransaction(); try { fn(); posting.commitLedgerTransaction(); } catch (e) { posting.rollbackLedgerTransaction(); throw e; } };
const upd = (t: string, id: string): void => sync.trackChange(t, id, 'update', {});
const setName = (id: string, name: string): void => { db.run('UPDATE customers SET first_name = ? WHERE id = ?', [name, id]); };
const logOf = (t: string, id: string): GRow[] => (server.log as GRow[]).filter((r) => r.table_name === t && r.record_id === id);
const rowsOf = (gid: string) => (db.exec('SELECT group_seq, change_id, table_name, record_id, action, data FROM sync_changelog WHERE group_id = ?', [gid])[0]?.values ?? [])
  .map((v) => ({ group_seq: Number(v[0]), change_id: String(v[1]), table_name: String(v[2]), record_id: String(v[3]), action: String(v[4]), data: String(v[5]) }));
/** Empfänger: leere DB, Stand 0 für diesen Server, ganzer Log (wie ein Neuaufbau nur aus dem Server). */
async function empfaenger(): Promise<void> {
  const log = [...server.log];
  freshDb(); mitTriggern(); server.log = log;
  writeCursor(db as never, server.fp, 0, NOW);
  await sync.syncNow();
}
const quarantaene = (code: string): number => n(db, 'SELECT COUNT(*) FROM sync_change_quarantine WHERE reason_code = ?', [code]);
const cursor = (): number => n(db, 'SELECT last_sync_id FROM sync_cursor');

// ══ P2 Prüfsumme: Abschluss, Vektor, Senden ══════════════════════════════════════════════════════════════════════════
{
  for (const s of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'Ä€😀'.repeat(300)]) {
    const b = new TextEncoder().encode(s);
    if (gc.sha256HexSync(b) !== createHash('sha256').update(b).digest('hex')) { ok(false, `P2 SHA-256 weicht ab (Länge ${b.length})`); }
  }
  ok(true, 'P2 synchrones SHA-256 = node:crypto (Blockgrenzen 55/56/64, Mehrbyte-Zeichen)');
  const vektor = gc.groupChecksum('11111111-2222-4333-8444-555555555555', 2, [
    { group_seq: 2, change_id: '00000000-0000-4000-8000-000000000002', table_name: 'products', record_id: 'p2', action: 'delete', data: '{}' },
    { group_seq: 1, change_id: '00000000-0000-4000-8000-000000000001', table_name: 'products', record_id: 'p1', action: 'update', data: '{"id":"p1","name":"Ä\\nx"}' }]);
  ok(vektor === '6c0e7733c75ae2a51ce028d99a728f987d06d0dad707f663b837adbb6dbc549a' && src('src-tauri/src/sync/routes.rs').includes(vektor),
    'P2 kanonische Form: derselbe Vektor wie der Server (routes.rs g3_pruefsumme_gleich_wie_typescript)');

  await frisch(); reset();
  tx(() => { setName('cust-1', 'A1'); upd('customers', 'cust-1'); setName('cust-2', 'A2'); upd('customers', 'cust-2'); upd('products', 'p1'); });
  sync.trackChange('customers', 'cust-1', 'update', {});
  const r = zeilen(); const g = String(r[0].group_id);
  const sums = n(db, 'SELECT COUNT(DISTINCT group_checksum) FROM sync_changelog WHERE group_id = ?', [g]);
  const sum = String(one(db, 'SELECT group_checksum FROM sync_changelog WHERE group_id = ? LIMIT 1', [g]));
  ok(sums === 1 && sum === gc.groupChecksum(g, 3, rowsOf(g)), 'P2 Abschluss schreibt EINE Prüfsumme über die ganze Gruppe (in derselben Transaktion)');
  ok(one(db, 'SELECT group_checksum FROM sync_changelog WHERE id = ?', [r[3].id]) === null, 'P2 Einzelgruppe (Größe 1) ohne Prüfsumme');
  let gesendet: GRow[] = [];
  const f0 = globalThis.fetch as (u: string, i?: { body?: string }) => Promise<unknown>;
  (globalThis as { fetch?: unknown }).fetch = async (u: string, i?: { body?: string }) => { if (String(u).includes('/push')) gesendet = JSON.parse(String(i?.body)).changes; return f0(u, i); };
  await bisLeer();
  (globalThis as { fetch?: unknown }).fetch = f0;
  ok(gesendet.filter((c) => c.group_id === g).every((c) => (c as { group_checksum?: string }).group_checksum === sum) && server.log.length === 4,
    'P2 Push sendet die Prüfsumme je Teil; der Server prüft sie beim Abschluss und schreibt die Gruppe');
}

// ══ P2 Prüfsumme: nachträglich veränderte Gruppe verlässt den Primary nicht ═══════════════════════════════════════════
{
  await frisch(); reset();
  tx(() => { setName('cust-1', 'B1'); upd('customers', 'cust-1'); setName('cust-2', 'B2'); upd('customers', 'cust-2'); });
  const g = String(zeilen()[0].group_id);
  db.run("UPDATE sync_changelog SET data = replace(data, 'B2', 'XX') WHERE group_id = ? AND group_seq = 2", [g]);
  tx(() => { setName('cust-2', 'B3'); upd('customers', 'cust-2'); });                  // abhängig (derselbe Datensatz)
  tx(() => { upd('products', 'p1'); });                                                  // unabhängig
  await bisLeer();
  ok(logOf('customers', 'cust-1').length === 0 && logOf('customers', 'cust-2').length === 0 && logOf('products', 'p1').length === 1,
    'P2 veränderter Inhalt: Gruppe und abhängige Folgegruppe festgehalten, Unabhängiges geht');
  ok(sync.syncGroupStatus().blockedGroups === 2, `P2 sichtbar festgehalten (${sync.syncGroupStatus().blockedGroups} Gruppen)`);
}

// ══ P2 Empfänger: Inhalt, Reihenfolge, Vollständigkeit ═════════════════════════════════════════════════════════════════
{
  await frisch(); reset();
  tx(() => { setName('cust-1', 'C1'); upd('customers', 'cust-1'); setName('cust-2', 'C2'); upd('customers', 'cust-2'); });
  tx(() => { setName('cust-1', 'D1'); upd('customers', 'cust-1'); upd('products', 'p1'); });
  await bisLeer();
  const log = server.log as GRow[];
  ok(log.length === 4 && log.every((x) => typeof (x as { group_checksum?: string }).group_checksum === 'string'), 'P2 Log trägt die Prüfsumme (Pull liefert sie mit)');
  // Inhalt verfälscht (erste Gruppe), Reihenfolge vertauscht (zweite Gruppe)
  log[1] = { ...log[1], data: log[1].data.replace('C2', 'ZZ') };
  const [a, b] = [log[2], log[3]];
  log[2] = { ...a, group_seq: 2 }; log[3] = { ...b, group_seq: 1 };
  server.log = [log[0], log[1], log[3], log[2]].map((x, i) => ({ ...x, id: i + 1 }));
  await empfaenger();
  ok(quarantaene('SYNC_GROUP_CHECKSUM_MISMATCH') === 4, `P2 Empfänger: verfälschte und vertauschte Gruppe ganz in Quarantäne (${quarantaene('SYNC_GROUP_CHECKSUM_MISMATCH')})`);
  ok(String(one(db, "SELECT first_name FROM customers WHERE id = 'cust-1'")) === 'Ali' && String(one(db, "SELECT first_name FROM customers WHERE id = 'cust-2'")) === 'Nora',
    'P2 nichts davon angewandt (Kunden unverändert)');
  ok(cursor() === 4, `P2 Stand steht hinter den abgewiesenen Gruppen (keine Endlosschleife, kein Teilstand) (${cursor()})`);
}

// ══ P1 ungeklammerter Einzelschritt: Changelog scheitert → dauerhafte Nachtrags-Marke, nie ungetrackt ═══════════════
{
  await frisch(); reset(); mitTriggern();
  db.run(`CREATE TEMP TRIGGER p1_block BEFORE INSERT ON sync_changelog WHEN NEW.table_name = 'customers' BEGIN SELECT RAISE(ABORT, 'P1 blocked'); END`);
  let nein = '';
  try { lokal({ firstName: 'Einzel' }); } catch (x) { nein = String((x as Error).message); }        // customerStore.updateCustomer (Inventar Klasse B)
  let nein2 = '';
  db.run("DELETE FROM customers WHERE id = 'cust-2'");
  try { sync.trackChange('customers', 'cust-2', 'delete', { id: 'cust-2' }); } catch (x) { nein2 = String((x as Error).message); }
  db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, phone, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
          VALUES ('cust-tmp','branch-main','Tmp','X','1','BH','en',0,'[]','collector','active',?,?)`, [NOW, NOW]);
  try { sync.trackChange('customers', 'cust-tmp', 'insert', {}); } catch { /* erwartet */ }
  db.run("DELETE FROM customers WHERE id = 'cust-tmp'");
  try { sync.trackChange('customers', 'cust-tmp', 'delete', { id: 'cust-tmp' }); } catch { /* erwartet */ }
  db.run('DROP TRIGGER p1_block');
  ok(/SYNC_TRACK_FAILED/.test(nein) && /queued for sync/.test(nein) && /SYNC_TRACK_FAILED/.test(nein2), `P1 kein falscher Erfolg: der Aufrufer sieht das Nein (${nein.slice(0, 60)})`);
  ok(String(one(db, "SELECT first_name FROM customers WHERE id = 'cust-1'")) === 'Einzel' && outbox() === 0 && marken() === 4,
    `P1 Einzelschritt geschrieben, Changelog leer, aber ${marken()} dauerhafte Nachtrags-Marken (nicht ungetrackt) [${one(db, "SELECT first_name FROM customers WHERE id = 'cust-1'")}/${outbox()}/${nein}]`);
  await sync.syncNow(); await bisLeer();   // der regelmäßige Lauf (syncNow → pushChanges) trägt die Marken nach
  const c1 = logOf('customers', 'cust-1'); const c2 = logOf('customers', 'cust-2');
  ok(c1.length === 1 && c1[0].action === 'update' && c1[0].data.includes('Einzel') && c2.length === 1 && c2[0].action === 'delete',
    `P1 nächster Push trägt den Stand nach (Update mit aktueller Zeile, Löschung als delete)`);
  ok(logOf('customers', 'cust-tmp').length === 0 && marken() === 0, 'P1 angelegt und wieder gelöscht: nie gesendet, nichts wiederbelebt');
  await empfaenger();
  ok(String(one(db, "SELECT first_name FROM customers WHERE id = 'cust-1'")) === 'Einzel' && n(db, "SELECT COUNT(*) FROM customers WHERE id IN ('cust-2','cust-tmp')") === 0,
    'P1 Wiederaufbau aus dem Server = Stand des Primary');
}

// ══ P3 gesperrte Gruppe: keine Umgehung durch später entstandene abhängige Gruppen; Cursor + Recovery konsistent ════
{
  await frisch(); reset();
  tx(() => { setName('cust-1', 'E1'); upd('customers', 'cust-1'); setName('cust-2', 'E2'); upd('customers', 'cust-2'); });
  const gA = String(zeilen()[0].group_id);
  sync.blockSyncGroups(db as never, [gA]);                                              // A festgehalten (z. B. zu groß / Konflikt)
  tx(() => { setName('cust-1', 'F1'); upd('customers', 'cust-1'); upd('products', 'p1'); });     // C: NACH der Sperre, berührt cust-1
  tx(() => { db.run("UPDATE products SET name = 'D' WHERE id = 'p1'"); upd('products', 'p1'); }); // D: hängt an C (p1), transitiv
  tx(() => { db.run("UPDATE suppliers SET name = 'U' WHERE id = 'sup-1'"); upd('suppliers', 'sup-1'); }); // U: unabhängig
  await bisLeer();
  ok(server.log.length === 1 && server.log[0].table_name === 'suppliers', `P3 nur die unabhängige Gruppe geht (${server.log.map((x) => x.table_name).join(',')})`);
  ok(sync.syncGroupStatus().blockedGroups === 3 && outbox() === 0, `P3 A, C (direkt) und D (transitiv) festgehalten, nichts wartet unbemerkt (${sync.syncGroupStatus().blockedGroups})`);
  await sync.syncNow();
  ok(cursor() === server.log.length, `P3 Cursor = Server-Ende (${cursor()}/${server.log.length})`);
  const log = [...server.log];
  await empfaenger();
  ok(String(one(db, "SELECT first_name FROM customers WHERE id = 'cust-1'")) === 'Ali' && String(one(db, "SELECT name FROM products WHERE id = 'p1'")) === 'M p1'
     && String(one(db, "SELECT name FROM suppliers WHERE id = 'sup-1'")) === 'U' && cursor() === log.length,
    'P3 Wiederaufbau: weder A noch eine abhängige Folgegruppe, Unabhängiges da, Cursor am Ende — kein Mischstand');
}

// ══ P3 unvollständige Gruppe (mehrteilig, Abbruch): Empfänger sieht nichts, Cursor bleibt konsistent ════════════════
{
  await frisch(); reset();
  tx(() => { for (let k = 0; k < 150; k++) { setName('cust-1', 'G' + k); upd('customers', 'cust-1'); } });
  await sync.pushChanges();                                                               // erster Teil (100) → Staging
  ok(server.log.length === 0 && staging.size === 100 && zeilen('synced = 3').length === 100, 'P3 erster Teil gestagt, nichts im Log');
  tx(() => { setName('cust-1', 'H'); upd('customers', 'cust-1'); });                       // Folgegruppe auf denselben Datensatz
  const log0 = [...server.log];
  await empfaenger(); const c0 = cursor();
  ok(c0 === 0 && String(one(db, "SELECT first_name FROM customers WHERE id = 'cust-1'")) === 'Ali', 'P3 Empfänger während des Abbruchs: nichts, Cursor 0');
  // „Neustart" des Primary: zurück zu seiner DB ist hier nicht nötig — die Reihenfolge entscheidet die Auswahl nach id.
  void log0;
}
{
  await frisch(); reset();
  tx(() => { for (let k = 0; k < 150; k++) { setName('cust-1', 'G' + k); upd('customers', 'cust-1'); } });
  tx(() => { setName('cust-1', 'H'); upd('customers', 'cust-1'); });
  await sync.pushChanges();
  ok(server.log.length === 0, 'P3 Folgegruppe überholt die unvollständige Gruppe nicht (sie steht hinter ihr)');
  await bisLeer();
  ok(server.log.length === 151 && server.log[150].group_size === 1 && server.log.slice(0, 150).every((x, i) => x.group_seq === i + 1),
    'P3 nach Abschluss: Gruppe zusammenhängend, dann die Folgegruppe');
  await empfaenger();
  ok(String(one(db, "SELECT first_name FROM customers WHERE id = 'cust-1'")) === 'H' && cursor() === 151, 'P3 Empfänger: Endstand H, Cursor 151');
}

// ══ P5 Recovery-Schnappschuss der 16 Tabellen (§15.7: + tax_payments, product_models, agent_transfer_collection, Altgold): vollständig, wiederholbar, Unterbrechung, keine Wiederbelebung ════════
{
  await frisch(); reset();
  // Bestand VOR der Spiegelung (ohne Trigger, ohne Changelog) — je Tabelle 3 Zeilen, Pflichtspalten generisch befüllt.
  let serial = 0;
  const fill = (t: string, id: string): void => {
    serial++;
    const cols = db.exec(`PRAGMA table_info(${t})`)[0].values as unknown[][];
    const ddl = String(one(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [t]) ?? '');
    const erlaubt = (c: string): string | null => ddl.match(new RegExp(`CHECK\\s*\\(\\s*${c}\\s+IN\\s*\\(\\s*'([^']*)'`, 'i'))?.[1] ?? null;
    const names: string[] = []; const vals: unknown[] = [];
    for (const c of cols) {
      const [, name, type, notnull, dflt] = c as [number, string, string, number, unknown];
      if (name === mirror.syncKeyOf(t)) { names.push(name); vals.push(id); continue; }
      if ((!notnull || dflt !== null) && !(name.endsWith('_id') && !['branch_id', 'partner_id'].includes(name) && !erlaubt(name))) continue;
      names.push(name); vals.push(erlaubt(name) ?? (/INT|REAL|NUM/i.test(type) ? serial : name.endsWith('_json') ? '{}' : name === 'branch_id' ? 'branch-main' : /_at$|date/.test(name) ? NOW : 'x' + serial));
    }
    db.run(`INSERT INTO ${t} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`, vals);
  };
  const ids: Record<string, string[]> = {};
  for (const t of MIRRORED) { ids[t] = ['a', 'b', 'c'].map((s) => `${t}-${s}`); for (const id of ids[t]) fill(t, id); }
  mitTriggern();
  db.run('DELETE FROM sync_mirror_baseline');
  // ein Bestandsdatensatz hat schon einen Eintrag (Changelog) → der Schnappschuss reiht ihn nicht noch einmal ein
  sync.trackChange(MIRRORED[0], ids[MIRRORED[0]][0], 'insert', {});
  // Unterbrechung 1: Netz weg beim ersten Senden — Marken sind schon Einträge, nichts geht verloren
  const f0 = globalThis.fetch as (u: string, i?: { body?: string }) => Promise<unknown>;
  let weg = true;
  (globalThis as { fetch?: unknown }).fetch = async (u: string, i?: { body?: string }) => { if (weg && String(u).includes('/push')) { weg = false; throw new TypeError('fetch failed'); } return f0(u, i); };
  let fehler = ''; try { await sync.pushChanges(); } catch (x) { fehler = String((x as Error).message); }
  (globalThis as { fetch?: unknown }).fetch = f0;
  const queued = outbox();
  ok(fehler !== '' && queued === MIRRORED.length * 3 && n(db, "SELECT COUNT(*) FROM sync_changelog WHERE action = 'insert'") === MIRRORED.length * 3 && marken() === 0 && n(db, 'SELECT COUNT(*) FROM sync_mirror_baseline') === MIRRORED.length,
    `P5 Bestand einmal eingereiht (${queued} = 1 vorhandener + ${queued - 1} Schnappschuss), Unterbrechung verliert nichts`);
  // vor dem nächsten Senden: eine Bestandszeile gelöscht, eine geändert
  db.run(`DELETE FROM ${MIRRORED[1]} WHERE id = ?`, [ids[MIRRORED[1]][1]]);
  db.run(`UPDATE ${MIRRORED[2]} SET id = id WHERE id = ?`, [ids[MIRRORED[2]][2]]);
  // Unterbrechung 2: Antwort verloren NACH dem Schreiben am Server
  ackLostAfterCommit = true; try { await sync.pushChanges(); } catch { /* erwartet */ }
  await bisLeer(); await sync.pushChanges();
  // „Neustart": zweiter Durchlauf reiht nichts erneut ein
  const nochmal = mirror.queueSyncMirrorBaseline(db as never, NOW);
  await bisLeer();
  const proRecord = new Map<string, number>();
  for (const r of server.log as GRow[]) if (MIRRORED.includes(r.table_name) && r.action === 'insert') proRecord.set(`${r.table_name}/${r.record_id}`, (proRecord.get(`${r.table_name}/${r.record_id}`) ?? 0) + 1);
  const doppelt = [...proRecord.values()].filter((k) => k > 1).length;
  ok(nochmal === 0 && doppelt === 0, `P5 wiederholbar: kein zweites Einreihen, kein doppelter Eintrag im Server-Log (${doppelt})`);
  const del = logOf(MIRRORED[1], ids[MIRRORED[1]][1]);
  ok(del.length >= 1 && del[del.length - 1].action === 'delete', 'P5 gelöschter Bestandsdatensatz: zuletzt als delete im Log');
  const alle = MIRRORED.every((t) => ids[t].every((id) => id === ids[MIRRORED[1]][1] || logOf(t, id).length >= 1));
  ok(alle, 'P5 vollständig: jeder Bestandsdatensatz aller ${MIRRORED.length} Tabellen steht im Server-Log');
  const vorher: Record<string, string> = {}; for (const t of MIRRORED) vorher[t] = tabelle(t);
  await empfaenger();
  const abw = MIRRORED.filter((t) => tabelle(t) !== vorher[t]);
  ok(abw.length === 0 && n(db, `SELECT COUNT(*) FROM ${MIRRORED[1]} WHERE id = ?`, [ids[MIRRORED[1]][1]]) === 0,
    `P5 Wiederaufbau: alle ${MIRRORED.length} Tabellen identisch, gelöschte Zeile nicht wiederbelebt (${abw.join(',') || 'gleich'})`);
  ok(n(db, 'SELECT COUNT(*) FROM sync_change_quarantine') === 0 && outbox() === 0 && marken() === 0, 'P5 keine Quarantäne, kein Echo');
}

// ══ §15.6 Kunden-Schnellanlage (QuickCustomerModal, Inventar Klasse B createCustomer): in der Primary-Klammer ══════════
{
  await frisch(); reset();
  const { runOnPrimary } = await import('../../src/core/data/primary-action.ts');
  const vorher = n(db, 'SELECT COUNT(*) FROM customers');
  const felder = { firstName: 'Schnell', lastName: 'Anlage', phone: '999' };
  db.run(`CREATE TEMP TRIGGER q_block BEFORE INSERT ON sync_changelog WHEN NEW.table_name = 'customers' BEGIN SELECT RAISE(ABORT, 'Q blocked'); END`);
  let nein = '';
  try { await runOnPrimary(() => ({ customerId: useCustomerStore.getState().createCustomer(felder as never).id }), () => {}); } catch (x) { nein = String((x as Error).message); }
  db.run('DROP TRIGGER q_block');
  ok(/SYNC_TRACK_FAILED/.test(nein) && n(db, 'SELECT COUNT(*) FROM customers') === vorher && marken() === 0 && outbox() === 0,
    '§15.6 Changelog scheitert → Kunde NICHT angelegt (kein Nachtrag nötig), die Maske sieht das Nein');
  await runOnPrimary(() => ({ customerId: useCustomerStore.getState().createCustomer(felder as never).id }), () => {});
  ok(n(db, "SELECT COUNT(*) FROM customers WHERE first_name = 'Schnell'") === 1 && outbox() === 1, '§15.6 erneuter Versuch legt genau EINEN Kunden an');
}

// ══ §15.7 FINAL RECOVERY COVERAGE: tax_payments, product_models, agent_transfer_collection, Altgold-Handel ══════════════
{
  await frisch(); reset(); mitTriggern();
  const scrap = await import('../../src/core/metals/scrap-house.ts');
  const { applySyncChange } = await import('../../src/core/sync/apply-change.ts');
  const SECHS = ['tax_payments', 'product_models', 'agent_transfer_collection', 'scrap_trades', 'scrap_trade_lines', 'scrap_trade_payments'];
  ok(SECHS.every((t) => MIRRORED.includes(t)) && mirror.syncKeyOf('product_models') === 'product_id' && mirror.syncKeyOf('agent_transfer_collection') === 'transfer_id',
    'P7 die 6 Tabellen sind gespiegelt; Schlüssel product_id / transfer_id aus dem Vertrag');
  const eingabe = (k: number) => ({
    sellerName: 'Verkäufer', buyerName: 'Käufer', tradeDate: '2026-12-09',
    lines: [{ weightGrams: 10, karat: '21K', purchasePrice: 100, salePrice: 120 + k }, { weightGrams: 5, karat: '18K', purchasePrice: 40, salePrice: 50 }],
    paymentsOut: [{ method: 'cash', amount: 100 }, { method: 'bank', amount: 40 }], paymentsIn: [{ method: 'cash', amount: 170 + k }],
  });
  const scrapZeilen = (): number => n(db, 'SELECT COUNT(*) FROM scrap_trades') + n(db, 'SELECT COUNT(*) FROM scrap_trade_lines') + n(db, 'SELECT COUNT(*) FROM scrap_trade_payments');
  const ledger0 = n(db, 'SELECT COUNT(*) FROM ledger_entries');

  // Rollback: der Changelog-Eintrag einer Zahlung scheitert → der ganze Altgold-Beleg ist nicht da (keine Teilbuchung).
  db.run(`CREATE TEMP TRIGGER p7_block BEFORE INSERT ON sync_changelog WHEN NEW.table_name = 'scrap_trade_payments' BEGIN SELECT RAISE(ABORT, 'P7 blocked'); END`);
  let nein = ''; try { tx(() => { scrap.createScrapTradeInHouse(eingabe(0) as never, 'branch-main'); }); } catch (x) { nein = String((x as Error).message); }
  db.run('DROP TRIGGER p7_block');
  ok(nein !== '' && scrapZeilen() === 0 && marken() === 0 && n(db, "SELECT COUNT(*) FROM sync_changelog WHERE table_name LIKE 'scrap%'") === 0
     && n(db, 'SELECT COUNT(*) FROM ledger_entries') === ledger0, 'P7 Rollback: Beleg, Positionen, Zahlungen, Buchungen, Marken — nichts bleibt');

  // Anlegen: Kopf + 2 Positionen + 3 Zahlungen in EINER Gruppe; keine Bildspalte reist.
  let r!: { tradeId: string; version: number };
  tx(() => { r = scrap.createScrapTradeInHouse(eingabe(0) as never, 'branch-main') as never; });
  await bisLeer();
  const sl = (server.log as GRow[]).filter((x) => x.table_name.startsWith('scrap_'));
  const sg = new Set(sl.map((x) => x.group_id));
  ok(sl.length === 6 && sg.size === 1 && Number(sl[0].group_size) >= 6, `P7 Altgold-Beleg: Kopf, Positionen, Zahlungen in EINER Gruppe (${sl.length} Teile, ${sg.size} Gruppe)`);
  ok(!(server.log as GRow[]).some((x) => /images_(purchase|sale)/.test(String(x.data))), 'P7 keine Bildspalte im Server-Log');

  // Ändern (Positionen/Zahlungen werden ersetzt), Alt-Bildwert lokal, die übrigen 3 Tabellen über ihre echten Schlüssel.
  tx(() => { r = scrap.updateScrapTradeInHouse(r.tradeId, r.version, eingabe(5) as never, 'branch-main') as never; });
  db.run(`UPDATE scrap_trade_lines SET images_purchase = '["legacy-foto"]' WHERE scrap_trade_id = ?`, [r.tradeId]);
  tx(() => {
    db.run(`INSERT INTO tax_payments (id, branch_id, year, quarter, amount, source, paid_at, created_at) VALUES ('tp-7', 'branch-main', 2026, 3, 12, 'bank', ?, ?)`, [NOW, NOW]);
    db.run(`INSERT INTO product_models (product_id, model_key) VALUES ('p-m1', 'mk-1'), ('p-m2', 'mk-1')`);
    db.run(`INSERT INTO agent_transfer_collection (transfer_id, branch_id, mode, updated_at) VALUES ('at-1', 'branch-main', 'CUSTOMER', ?)`, [NOW]);
  });
  tx(() => {
    db.run(`UPDATE tax_payments SET source = 'cash' WHERE id = 'tp-7'`);
    db.run(`INSERT OR REPLACE INTO product_models (product_id, model_key) VALUES ('p-m2', 'mk-2')`);
    db.run(`DELETE FROM product_models WHERE product_id = 'p-m1'`);
    db.run(`INSERT INTO agent_transfer_collection (transfer_id, branch_id, mode, deduct_vat, updated_at) VALUES ('at-1', 'branch-main', 'CUSTOMER', 1, ?)
            ON CONFLICT(transfer_id) DO UPDATE SET deduct_vat = excluded.deduct_vat`, [NOW]);
  });
  await bisLeer();
  ok(!(server.log as GRow[]).some((x) => /legacy-foto|images_(purchase|sale)/.test(String(x.data))), 'P7 Alt-Bildwert reist auch beim Nachtrag nicht');
  ok(logOf('product_models', 'p-m1').some((x) => x.action === 'delete') && logOf('agent_transfer_collection', 'at-1').length >= 2 && logOf('tax_payments', 'tp-7').length >= 2,
    'P7 Einträge tragen die echte Schlüsselspalte als record_id (product_id / transfer_id / id)');

  // Wiederaufbau NUR aus dem Server-Log: alle 6 Tabellen gleich (ohne Bildspalten), gelöschte Zeile nicht wiederbelebt.
  const ohneBild = (t: string): string => {
    const cols = (db.exec(`PRAGMA table_info(${t})`)[0].values as unknown[][]).map((c) => String(c[1])).filter((c) => !/^images_/.test(c));
    return JSON.stringify(db.exec(`SELECT ${cols.join(',')} FROM ${t} ORDER BY ${mirror.syncKeyOf(t)}`)[0]?.values ?? []);
  };
  const vorher: Record<string, string> = {}; for (const t of SECHS) vorher[t] = ohneBild(t);
  const lineId = String(one(db, 'SELECT id FROM scrap_trade_lines ORDER BY id LIMIT 1'));
  await empfaenger();
  const abw = SECHS.filter((t) => ohneBild(t) !== vorher[t]);
  ok(abw.length === 0 && n(db, "SELECT COUNT(*) FROM product_models WHERE product_id = 'p-m1'") === 0 && n(db, 'SELECT COUNT(*) FROM scrap_trade_lines') === 2
     && n(db, 'SELECT COUNT(*) FROM scrap_trade_payments') === 3, `P7 Wiederaufbau: 6 Tabellen identisch, Beleg vollständig, gelöschte Zeile bleibt weg (${abw.join(',') || 'gleich'})`);
  ok(n(db, "SELECT COUNT(*) FROM scrap_trade_lines WHERE images_purchase LIKE '%legacy%'") === 0 && n(db, 'SELECT COUNT(*) FROM sync_change_quarantine') === 0 && outbox() === 0 && marken() === 0,
    'P7 keine Bilddaten übertragen, keine Quarantäne, kein Echo');
  const ledgerEmpf = n(db, 'SELECT COUNT(*) FROM ledger_entries');

  // Vorhandene Medien-/Bildwerte am Empfänger bleiben; ein zweites Einspielen derselben Einträge bucht nichts doppelt.
  db.run(`UPDATE scrap_trade_lines SET images_purchase = '["media:keep"]' WHERE id = ?`, [lineId]);
  applySyncChange(db as never, { table_name: 'scrap_trade_lines', record_id: lineId, action: 'update', data: JSON.stringify({ id: lineId, notes: 'neu' }) } as never);
  ok(one(db, 'SELECT images_purchase FROM scrap_trade_lines WHERE id = ?', [lineId]) === '["media:keep"]' && one(db, 'SELECT notes FROM scrap_trade_lines WHERE id = ?', [lineId]) === 'neu',
    'P7 Einspielen lässt die vorhandene Bild-/Medienspalte unberührt');
  const zaehl = (): string => SECHS.map((t) => n(db, `SELECT COUNT(*) FROM ${t}`)).join('/');
  const z0 = zaehl();
  for (const x of server.log as GRow[]) if (SECHS.includes(x.table_name)) applySyncChange(db as never, x as never);
  ok(zaehl() === z0 && n(db, 'SELECT COUNT(*) FROM ledger_entries') === ledgerEmpf, `P7 doppeltes Einspielen: keine Doppelzeile, keine Buchung (${z0})`);
  let bild = ''; try { applySyncChange(db as never, { table_name: 'scrap_trades', record_id: r.tradeId, action: 'update', data: JSON.stringify({ id: r.tradeId, images_sale: '["data:x"]' }) } as never); } catch (x) { bild = String((x as Error).message); }
  ok(bild !== '' && n(db, "SELECT COUNT(*) FROM scrap_trades WHERE images_sale LIKE '%data:x%'") === 0, 'P7 ein Eintrag MIT Bildspalte wird abgewiesen (Vertrag), nichts gesetzt');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2 Vertragsabschluss (§15.5): ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
