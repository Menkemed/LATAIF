// B2-I1 — dauerhafte Änderungskennung (Client): Vergabe, Senden, Markieren nur nach Einzelbestätigung, Altbestand.
// Run: node test/b2-sync/i1-change-identity.test.ts   (Negativkontrolle mit altem Code: I1_NEG=1)
// Gerüst aus self-echo-protection.test.ts; der gestellte Server folgt dem Vertrag von routes.rs (cargo test b2_i1).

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
    const changes = server.log.filter((r) => r.id > since).slice(0, 1000).map(({ change_id: _cid, ...r }) => ({ ...r }));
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

const NEG = process.env.I1_NEG === '1';
let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); leise('  x ' + m); } };
/** Schutz-Prüfung: mit dem alten Code (I1_NEG) MUSS sie scheitern. */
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

// ══ B2-I1 — dauerhafte Änderungskennung (Client) gegen den gestellten Server mit dem Vertrag von routes.rs ═════════
// Der Server-Teil (Eindeutigkeit, Idempotenz, Konflikt, Einzelbestätigung erst nach COMMIT) ist in Rust bewiesen:
// cargo test --lib b2_i1. Hier: was der Primary mitschreibt, sendet und erst nach Einzelbestätigung als gesendet zählt.
const { isTransactionActive } = await import('../../src/core/db/transaction-context.ts');
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Zeile = { id: number; change_id: string | null; synced: number; data: string };
const zeilen = (): Zeile[] => (db.exec('SELECT id, change_id, synced, data FROM sync_changelog ORDER BY id')[0]?.values ?? [])
  .map((v) => ({ id: Number(v[0]), change_id: v[1] === null ? null : String(v[1]), synced: Number(v[2]), data: String(v[3]) }));
const echtesFetch = globalThis.fetch as unknown as (u: string, i?: { body?: string }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
const bodies: string[] = [];
(globalThis as { fetch?: unknown }).fetch = async (u: string, i?: { body?: string }) => {
  if (String(u).includes('/api/sync/push')) bodies.push(String(i?.body ?? ''));
  return echtesFetch(u, i);
};
/** Den nächsten Push-Aufruf einmal umlenken. */
function naechsterPush(f: (u: string, i?: { body?: string }) => Promise<unknown>): void {
  const vorher = (globalThis as { fetch: unknown }).fetch as (u: string, i?: { body?: string }) => Promise<unknown>;
  (globalThis as { fetch?: unknown }).fetch = async (u: string, i?: { body?: string }) => {
    if (String(u).includes('/api/sync/push')) { (globalThis as { fetch?: unknown }).fetch = vorher; return f(u, i); }
    return vorher(u, i);
  };
}
const srvZeilen = (cid: string): number => server.log.filter((r) => r.change_id === cid).length;

// ── U1 jede neue Änderung bekommt ihre eigene Zufalls-UUID, in derselben Zeile ─────────────────────────────────────
{
  await frisch();
  for (let i = 0; i < 300; i++) lokal({ notes: 'u' + i }, i % 2 ? 'cust-1' : 'cust-2');
  const z = zeilen();
  const ids = z.map((r) => r.change_id);
  guard(z.length === 300 && ids.every((x) => x !== null && UUID4.test(x)), `U1 300 Einträge, jeder mit einer UUID v4 (${ids.filter((x) => x && UUID4.test(x)).length})`);
  guard(new Set(ids).size === 300, 'U1 alle Kennungen verschieden');
  ok(n(db, "SELECT COUNT(*) FROM sqlite_master WHERE name = 'idx_sync_changelog_change_id'") === 1, 'U1 lokal eindeutig (Teilindex)');
  let doppelt = false;
  try { db.run('INSERT INTO sync_changelog (table_name, record_id, branch_id, action, data, synced, created_at, change_id) VALUES (?,?,?,?,?,0,?,?)', ['customers', 'x', 'b', 'update', '{}', NOW, ids[0]]); } catch { doppelt = true; }
  ok(doppelt, 'U1 eine zweite Zeile mit derselben Kennung wird verweigert');
  await syncBisLeer();
  guard(ids.every((c) => c !== null && srvZeilen(c) === 1), 'U1 jede Kennung genau einmal auf dem Server');
}
// ── U2 Rollback: keine Kennung, kein Eintrag, nichts auf dem Server ───────────────────────────────────────────────
{
  await frisch();
  posting.beginLedgerTransaction();
  lokal({ phone: '555' });
  const innen = zeilen().length;
  posting.rollbackLedgerTransaction();
  ok(innen === 1 && zeilen().length === 0, `U2 der Rollback nimmt Eintrag samt Kennung zurück (${innen} → ${zeilen().length})`);
  await syncBisLeer();
  ok(!server.log.some((r) => r.data.includes('"555"')), 'U2 kein Phantom auf dem Server');
  ok(!isTransactionActive(), 'U2 keine offene Transaktion');
}
// ── U3 verlorene Antwort: dieselbe Kennung, eine Server-Zeile ─────────────────────────────────────────────────────
{
  await frisch();
  lokal({ phone: '222' }); lokal({ notes: 'zwei' });
  const vor = zeilen();
  server.ackLost = true;
  await sync.syncNow();
  ok(zeilen().every((r) => r.synced === 0), 'U3 ohne Antwort gilt nichts als gesendet');
  await syncBisLeer();
  const nach = zeilen();
  ok(JSON.stringify(nach.map((r) => r.change_id)) === JSON.stringify(vor.map((r) => r.change_id)), 'U3 die Kennungen bleiben über den Wiederholversuch gleich');
  guard(server.log.length === 2 && vor.every((r) => r.change_id !== null && srvZeilen(r.change_id) === 1), `U3 der Server hat jede Änderung genau einmal (${server.log.length} Zeilen)`);
  ok(nach.every((r) => r.synced === 1), 'U3 nach der Wiederholung ist alles bestätigt');
  ok(kunde().phone === '222' && kunde().notes === 'zwei', 'U3 der Stand bleibt');
}
// ── U4 Neustart: Server hat festgeschrieben, der Primary hat die Markierung nicht mehr gespeichert ────────────────
{
  await frisch();
  lokal({ phone: '333' }); lokal({ phone: '444' }, 'cust-2');
  const platte = db.export();                       // Stand der Platte: beide ungesendet, mit Kennung
  await sync.syncNow();
  const nachErstem = server.log.length;
  use(new SQL.Database(platte) as unknown as Db); resetTransactionHealthForTest(); resetDurabilityStateForTest();
  ok(zeilen().every((r) => r.synced === 0 && r.change_id !== null), 'U4 nach dem Neustart: dieselben Einträge, ungesendet, mit ihrer Kennung');
  await syncBisLeer();
  guard(server.log.length === nachErstem && nachErstem === 2, `U4 erneutes Senden legt keine zweite Zeile an (${nachErstem} → ${server.log.length})`);
  ok(zeilen().every((r) => r.synced === 1), 'U4 …und wird als Wiederholung bestätigt');
  ok(kunde().phone === '333' && kunde('cust-2').phone === '444', 'U4 Stand unverändert');
}
// ── U5 gleiche Kennung, anderer Inhalt: ausdrücklicher Konflikt, kein Überschreiben, nichts still verworfen ───────
{
  await frisch();
  lokal({ phone: '666' }); lokal({ notes: 'ok' }, 'cust-2');
  server.ackLost = true; await sync.syncNow();          // beide liegen auf dem Server, lokal noch ungesendet
  const [a, b] = zeilen();
  db.run('UPDATE sync_changelog SET data = ? WHERE id = ?', [a.data.replace('"666"', '"777"'), a.id]);   // lokal umgeschrieben
  const srvVorher = JSON.stringify(server.log);
  await sync.syncNow();
  const [a2, b2] = zeilen();
  guard(a2.synced === 2, `U5 der Konflikteintrag bleibt hier stehen, sichtbar gehalten (synced ${a2.synced})`);
  ok(sync.getSyncStatus() === 'error', `U5 der Lauf endet sichtbar mit Fehler (${sync.getSyncStatus()})`);
  guard(JSON.stringify(server.log) === srvVorher, 'U5 der Server überschreibt nichts und schreibt aus dem Konfliktstapel nichts');
  ok(b2.synced === 0, 'U5 der andere Eintrag ist noch nicht bestätigt (der Stapel schrieb nichts)');
  await syncBisLeer();
  ok(zeilen()[1].synced === 1 && srvZeilen(String(b.change_id)) === 1, 'U5 der nächste Lauf bestätigt den anderen Eintrag (Wiederholung)');
  ok(zeilen()[0].synced === 2 && server.log.filter((r) => r.data.includes('"777"')).length === 0, 'U5 der Konflikt bleibt gehalten, nie gesendet');
}
// ── U6 historische Einträge ohne Kennung, gemischt mit neuen ─────────────────────────────────────────────────────
{
  await frisch();
  db.run(`INSERT INTO sync_changelog (table_name, record_id, branch_id, action, data, synced, created_at)
          SELECT 'customers', id, branch_id, 'update', '{"id":"' || id || '","alt":1}', 0, ? FROM customers WHERE id = 'cust-2'`, [NOW]);
  lokal({ phone: '888' });
  bodies.length = 0;
  await syncBisLeer();
  const body = JSON.parse(bodies[0]) as { changes: Array<Record<string, unknown>> };
  ok(!('change_id' in body.changes[0]) && typeof body.changes[1].change_id === 'string', 'U6 der historische Eintrag geht ohne Kennung (Schlüssel fehlt), der neue mit');
  ok(zeilen()[0].change_id === null, 'U6 für den historischen Eintrag wird keine Kennung erfunden');
  ok(zeilen().every((r) => r.synced === 1) && server.log.length === 2, 'U6 beide werden einzeln bestätigt');
}
// ── U7 fehlgeschlagener Push / Antwort ohne Einzelbestätigung / falsche Zuordnung: nichts wird blind markiert ──────
{
  await frisch();
  lokal({ phone: '901' });
  naechsterPush(async () => ({ ok: false, status: 500, json: async () => ({}) }));
  await sync.syncNow();
  ok(zeilen()[0].synced === 0 && server.log.length === 0, 'U7 500: nichts markiert, nichts angekommen');
  naechsterPush(async (u, i) => { await echtesFetch(u, i); return { ok: true, status: 200, json: async () => ({ synced: 1 }) }; });
  await sync.syncNow();
  guard(zeilen()[0].synced === 0, 'U7 eine Antwort ohne Einzelbestätigung markiert nichts (die Änderung trägt eine Kennung)');
  naechsterPush(async (u, i) => { await echtesFetch(u, i); return { ok: true, status: 200, json: async () => ({ synced: 0, results: [{ change_id: '00000000-0000-4000-8000-000000000000', status: 'duplicate', server_id: 1 }] }) }; });
  await sync.syncNow();
  guard(zeilen()[0].synced === 0, 'U7 eine Bestätigung für eine andere Kennung markiert nichts');
  await syncBisLeer();
  ok(zeilen()[0].synced === 1 && server.log.length === 1, `U7 danach: genau eine Server-Zeile, bestätigt (${server.log.length})`);
}
// ── U8 Wiederherstellung einer älteren Sicherung: die Laufnummer wiederholt sich, die Kennung nie ──────────────────
{
  await frisch();
  const sicherung = db.export();
  lokal({ phone: '111-a' });
  const alt = zeilen()[0];
  await syncBisLeer();
  use(new SQL.Database(sicherung) as unknown as Db); resetTransactionHealthForTest(); resetDurabilityStateForTest();
  lokal({ phone: '111-b' });
  const neu = zeilen()[0];
  ok(neu.id === alt.id, `U8 die lokale Laufnummer wiederholt sich nach der Wiederherstellung (${alt.id} / ${neu.id})`);
  guard(neu.change_id !== null && alt.change_id !== null && neu.change_id !== alt.change_id, 'U8 …die Kennung nicht');
  await syncBisLeer();
  guard(sync.getSyncStatus() !== 'error' && srvZeilen(String(neu.change_id)) === 1 && srvZeilen(String(alt.change_id)) === 1,
    `U8 beide Änderungen stehen je einmal auf dem Server, kein Konflikt (${sync.getSyncStatus()})`);
  ok(kunde().phone === '111-b', `U8 der Stand nach der Wiederherstellung gilt (${kunde().phone})`);
}
// ── U9 Bestand ohne Spalte: die Migration ergänzt sie, erfindet nichts ───────────────────────────────────────────
{
  const d = new SQL.Database() as unknown as Db;
  d.run(`CREATE TABLE sync_changelog (id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL, record_id TEXT NOT NULL,
         branch_id TEXT NOT NULL, action TEXT NOT NULL, data TEXT NOT NULL, synced INTEGER DEFAULT 0, created_at TEXT NOT NULL)`);
  d.run(`INSERT INTO sync_changelog (table_name, record_id, branch_id, action, data, synced, created_at) VALUES ('customers','c','b','update','{}',1,'t')`);
  d.run(src('src/core/db/schema.sql'));
  for (const stmt of MIGRATIONS) { try { d.run(stmt); } catch { /* schon da */ } }
  const cols = (d.exec('PRAGMA table_info(sync_changelog)')[0]?.values ?? []).map((v) => String(v[1]));
  ok(cols.includes('change_id') && cols.includes('echo_pending'), 'U9 die Migration ergänzt change_id');
  ok(one(d, 'SELECT change_id FROM sync_changelog WHERE id = 1') === null, 'U9 die Bestandszeile bleibt ohne Kennung');
  ok(n(d, "SELECT COUNT(*) FROM sqlite_master WHERE name = 'idx_sync_changelog_change_id'") === 1, 'U9 der Teilindex entsteht');
}
// ── Verdrahtung ────────────────────────────────────────────────────────────────────────────────────────────────────
{
  const svc = src('src/core/sync/sync-service.ts');
  ok(/INSERT INTO sync_changelog \(table_name, record_id, branch_id, action, data, synced, created_at, change_id\)[\s\S]{0,200}?newChangeId\(\)\]/.test(svc)
    && /import \{ v4 as newChangeId \} from 'uuid';/.test(svc), 'WIRE trackChange erzeugt die Kennung im selben INSERT (uuid v4, CSPRNG)');
  const media = src('src/core/media/coordinator.ts');
  ok((media.match(/INSERT INTO sync_changelog \(table_name, record_id, branch_id, action, data, synced, created_at, change_id\)/g) ?? []).length === 2
    && !/INSERT INTO sync_changelog \(table_name, record_id, branch_id, action, data, synced, created_at\)/.test(media),
    'WIRE auch die beiden Schreiber im Medienkern vergeben eine Kennung');
  const alleSchreiber = (dir: string): string[] => readdirSync(resolvePath(repo, dir), { withFileTypes: true, recursive: true } as never)
    .filter((e: { isFile(): boolean; name: string }) => e.isFile() && /\.(ts|tsx)$/.test(e.name))
    .map((e: { parentPath?: string; path?: string; name: string }) => resolvePath(e.parentPath ?? e.path ?? '', e.name))
    .filter((f: string) => /INSERT INTO sync_changelog/.test(readFileSync(f, 'utf8')));
  const schreiber = alleSchreiber('src').map((f) => f.slice(resolvePath(repo, 'src').length + 1).replace(/\\/g, '/')).sort();
  ok(JSON.stringify(schreiber) === JSON.stringify(['core/media/coordinator.ts', 'core/sync/sync-service.ts']), `WIRE keine weiteren Changelog-Schreiber (${schreiber.join(', ')})`);
  ok(/if \(isTransactionActive\(\)\) throw new Error\('\[Sync\] push darf nicht in einer aktiven Transaktion laufen'\);/.test(svc), 'WIRE der G0-Schutz bleibt');
  ok(/claimOwnEcho\(db, change, rawData\.get\(String\(change\.id\)\)\) === 'own-superseded'/.test(svc) && /MARK_PUSHED_SQL, \[id\]/.test(svc), 'WIRE die B2.1a-Echo-Regel bleibt unverändert (I2 ersetzt sie erst)');
  ok(!/change_id/.test(src('src/core/sync/own-echo.ts')) && !/change_id/.test(src('src/core/sync/cursor-store.ts')), 'WIRE I2 nicht vorweggenommen: Echo und Erstkontakt noch ohne Kennung');
}

const rot = schutz.filter((s) => !s.c);
if (NEG) {
  console.log(`\nNEGATIVKONTROLLE (alter Code): ${rot.length} von ${schutz.length} Schutzprüfungen ROT`);
  for (const s of schutz) console.log(`  ${s.c ? 'grün' : 'ROT '}  ${s.m}`);
  process.exit(rot.length > 0 ? 0 : 1);
}
console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2-I1 dauerhafte Änderungskennung: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
