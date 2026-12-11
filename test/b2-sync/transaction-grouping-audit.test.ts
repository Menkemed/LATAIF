// B2.2 — Audit: Wie liegen die Changelog-Einträge der echten Hausvorgänge in Transaktionen? (kein Fix)
// Run: node test/b2-sync/transaction-grouping-audit.test.ts
// Gerüst aus self-echo-protection.test.ts (echte Befehle des Hauses, sql.js-Datenbank, gestellter Server).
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

const NEG = process.env.B21A_NEG === '1';
let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); leise('  x ' + m); } };
/** Schutz-Prüfung: mit dem alten Code (B21A_NEG) MUSS sie scheitern. */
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

// ══ B2.2 Vorgangsgruppen — Messung an den ECHTEN Hausvorgängen ═════════════════════════════════════════════════
// Je Vorgang: wie viele Changelog-Einträge, in wie vielen äußersten Transaktionen, wie viele AUSSERHALB jeder
// Transaktion (die könnte heute keine gemeinsame Vorgangskennung bekommen, ohne den Vorgang selbst zu ändern).
const retCmd = await import('../../src/core/bridge/return-commands.ts');
const tx = await import('../../src/core/db/transaction-context.ts');
type Zeile = { t: string; ep: number };
let mitschnitt: Zeile[] = []; let episode = 0; let inTx = 0;
function instrumentieren(): void {
  const orig = db.run.bind(db);
  (db as { run: Db['run'] }).run = (sql: string, p?: unknown[]) => {
    const s = String(sql).trim();
    if (/^BEGIN\b/i.test(s)) { episode++; inTx = episode; }
    const r = orig(sql, p);
    if (/^INSERT INTO sync_changelog/.test(s)) mitschnitt.push({ t: String((p ?? [])[0] ?? ''), ep: tx.isTransactionActive() ? inTx : 0 });
    if (/^(COMMIT|ROLLBACK)\b/i.test(s)) inTx = 0;
    return r;
  };
}
const messung: Array<{ vorgang: string; zeilen: number; tx: number; ausserhalb: number; tabellen: string }> = [];
async function miss(vorgang: string, f: () => Promise<unknown> | unknown): Promise<unknown> {
  mitschnitt = [];
  const out = await f();
  const eps = new Set(mitschnitt.filter((z) => z.ep > 0).map((z) => z.ep));
  messung.push({ vorgang, zeilen: mitschnitt.length, tx: eps.size, ausserhalb: mitschnitt.filter((z) => z.ep === 0).length,
    tabellen: [...new Set(mitschnitt.map((z) => z.t))].join(',') });
  return out;
}
{
  await frisch(); instrumentieren();
  const d = deps();
  await miss('Einkauf anlegen (purchases.create)', () => cmdC.runPurchaseCreate(d, identity('purchases.create'), { supplierId: 'sup-1', taxScheme: 'VAT_10', lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] }));
  const inv = await miss('Rechnung anlegen (invoices.create)', () => runInvoiceCreate(d, identity('invoices.create'), { customerId: 'cust-1', lines: [{ productId: 'p1', quantity: 1, unitPrice: 150 }] }));
  const invoiceId = (inv as { value: { invoiceId: string } }).value.invoiceId;
  const gross = n(db, 'SELECT gross_amount FROM invoices WHERE id = ?', [invoiceId]);
  await miss('Zahlung (invoices.record_payment)', () => runInvoicePayment(d, identity('invoices.record_payment'), { invoiceId, amount: gross, method: 'cash' }));
  const line = String(one(db, 'SELECT id FROM invoice_lines WHERE invoice_id = ?', [invoiceId]));
  const rc = await miss('Rückgabe anlegen (returns.create)', () => retCmd.runCreateReturn(d, identity('returns.create'), {
    invoiceId, expectedRevision: n(db, 'SELECT revision FROM invoices WHERE id = ?', [invoiceId]), lines: [{ invoiceLineId: line, quantity: 1 }], refundMethod: 'cash' }));
  const rid = String((rc as { value?: { returnId?: string } }).value?.returnId ?? '');
  if (rid) await miss('Rückgabe erstatten (returns.refund)', () => retCmd.runRefundReturn(d, identity('returns.refund'), {
    returnId: rid, amount: n(db, 'SELECT total_amount FROM sales_returns WHERE id = ?', [rid]), expectedRevision: n(db, 'SELECT revision FROM sales_returns WHERE id = ?', [rid]) }));
  const con = await miss('Kommission anlegen (consignments.create)', () => cmdC.runConsignmentCreate(d, identity('consignments.create'),
    { consignorId: 'cust-2', product: { brand: 'Patek', name: 'Nautilus', categoryId: 'cat-w' }, agreedPrice: 1000, payout: { model: 'percent', commissionRate: 20 } }));
  const cid = (con as { value: { consignmentId: string } }).value.consignmentId;
  useConsignmentStore.getState().loadConsignments();
  await miss('Kommission verkaufen (Store markSold, Altweg ohne UI)', () => useConsignmentStore.getState().markSold(cid, 1200, undefined, 'cash'));
  await miss('Kommission auszahlen (consignments.record_payout)', () => fin.runRecordPayout(d, identity('consignments.record_payout'),
    { consignmentId: cid, amount: 100, method: 'cash', expectedRevision: n(db, 'SELECT revision FROM consignments WHERE id = ?', [cid]) }));
  const inv2 = await runInvoiceCreate(d, identity('invoices.create'), { customerId: 'cust-1', lines: [{ productId: 'p1', quantity: 1, unitPrice: 150 }] });
  const inv2Id = (inv2 as { value: { invoiceId: string } }).value.invoiceId;
  await runInvoicePayment(d, identity('invoices.record_payment'), { invoiceId: inv2Id, amount: 50, method: 'cash' });
  const payId = String(one(db, 'SELECT id FROM payments WHERE invoice_id = ? ORDER BY rowid DESC LIMIT 1', [inv2Id]));
  await miss('Zahlung stornieren (invoices.delete_payment)', () => fin.runDeletePayment(d, identity('invoices.delete_payment'),
    { invoiceId: inv2Id, paymentId: payId, expectedRevision: n(db, 'SELECT revision FROM invoices WHERE id = ?', [inv2Id]) }));
  await miss('Kundenmaske speichern (Store updateCustomer)', () => useCustomerStore.getState().updateCustomer('cust-1', { phone: '999' } as never));

  console.log('\n  Vorgang                                              Einträge  Tx  außerhalb  Tabellen');
  for (const m of messung) console.log(`  ${m.vorgang.padEnd(52)} ${String(m.zeilen).padStart(8)} ${String(m.tx).padStart(3)} ${String(m.ausserhalb).padStart(10)}  ${m.tabellen}`);
  const fach = messung.filter((m) => !/Kundenmaske/.test(m.vorgang));
  ok(fach.every((m) => m.zeilen > 0), 'GRP jeder gemessene Vorgang schreibt Changelog-Einträge');
  const mehrTx = fach.filter((m) => m.tx > 1).map((m) => m.vorgang);
  const draussen = fach.filter((m) => m.ausserhalb > 0).map((m) => `${m.vorgang} (${m.ausserhalb})`);
  console.log(`\n  Vorgänge über mehrere Transaktionen: ${mehrTx.join('; ') || '—'}`);
  console.log(`  Vorgänge mit Einträgen außerhalb jeder Transaktion: ${draussen.join('; ') || '—'}`);
  ok(true, `GRP BEFUND Grenzen: ${fach.length - mehrTx.length - draussen.length} von ${fach.length} Vorgängen liegen vollständig in genau EINER äußersten Transaktion`);
  const groesste = Math.max(...messung.map((m) => m.zeilen));
  ok(groesste < 100, `GRP der größte gemessene Vorgang hat ${groesste} Einträge (< 100er-Stapel; Sammelaktionen können größer sein)`);
}

// ══ B2.2 Ist-Vertrag (Code-Belege, auf denen der Architekturvorschlag aufbaut) ══════════════════════════════════
{
  const R = src('src-tauri/src/sync/routes.rs'), M = src('src-tauri/src/sync/models.rs'), MIG = src('src-tauri/src/sync/migrations.rs');
  const SVC = src('src/core/sync/sync-service.ts'), CUR = src('src/core/sync/cursor-store.ts');
  ok(/fn legacy_sync_caller_is_self\(claims: &Claims\) -> bool \{\s*claims\.sub == super::reauthorize::SELF_PRINCIPAL_ID/.test(R)
    && /if !legacy_sync_caller_is_self\(&claims\) \{\s*eprintln!\("\[sync\] push refused/.test(R),
    'IST nur der eigene Prozess des Primary darf schieben/holen (seit v0.8.59) — einziger Schreiber des Server-Logs');
  ok(/pub struct SyncPushChange \{\s*pub table_name: String,\s*pub record_id: String,\s*pub action: String,\s*pub data: String,[\s\S]{0,300}?#\[serde\(default\)\]\s*pub change_id: Option<String>,[\s\S]{0,400}?pub group_id: Option<String>,[\s\S]{0,100}?pub group_seq: Option<i64>,[\s\S]{0,100}?pub group_size: Option<i64>,[\s\S]{0,200}?pub group_checksum: Option<String>,\s*\}/.test(M),
    'I1 der Push-Eintrag trägt eine optionale Änderungskennung — G1/G2: und die Vorgangsgruppe; keine Fassung');
  ok(/Ok\(\(StatusCode::OK, Json\(serde_json::json!\(\{ "synced": count, "results": acks \}\)\)\)\)/.test(R), 'I1 die Push-Bestätigung nennt je Eintrag Kennung, Status und Server-Zeile');
  ok(/let tx = conn\.transaction_with_behavior\(rusqlite::TransactionBehavior::Immediate\)\?;[\s\S]{0,900}?INSERT INTO sync_changelog \(tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at\)/.test(R),
    'IST ein Push-Stapel wird in EINER Server-Transaktion angelegt (Einträge eines Stapels liegen zusammenhängend)');
  ok(/ADD COLUMN record_revision INTEGER;\s*ALTER TABLE sync_changelog ADD COLUMN operation_id TEXT;\s*ALTER TABLE sync_changelog ADD COLUMN protocol_version INTEGER;/.test(MIG)
    && /CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_changelog_change_identity\s*ON sync_changelog \(tenant_id, operation_id\) WHERE operation_id IS NOT NULL;/.test(MIG),
    'I1 operation_id trägt die Kennung, je Mandant eindeutig (Teilindex v0021); record_revision bleibt unbefüllt');
  ok(/pub created_at: String,[\s\S]{0,400}?skip_serializing_if = "Option::is_none"\)\]\s*pub change_id: Option<String>,[\s\S]{0,700}?pub group_size: Option<i64>,[\s\S]{0,200}?pub group_checksum: Option<String>,\s*\}/.test(M)
    && /SELECT id, table_name, record_id, branch_id, action, data, created_at, operation_id,\s+group_id, group_seq, group_size/.test(R),
    'I2 der Pull liefert die Kennung (operation_id) und die Gruppe (G2); historische Einträge ohne Schlüssel');
  ok(/\[c\.table_name, c\.record_id, c\.action, c\.data \?\? ''\]\.join/.test(CUR), 'IST der Nachweis „eigener Anfang" beim Erstkontakt ist inhaltsbasiert (ownKey)');
  ok(/if \(!isSyncConfigured\(\)\) return;/.test(SVC.slice(SVC.indexOf('export function trackChange'))) && /sync\.clearSyncConfig\(\);\s*sync\.stopAutoSync\(\);/.test(src('src/pages/settings/SettingsPage.tsx')),
    'IST BEFUND „Trennen" löscht die Sync-Konfiguration — danach schreibt trackChange KEINE Changelog-Einträge mehr (Lücke beim Wiederanschluss)');
  const push = SVC.slice(SVC.indexOf('export async function pushChanges'), SVC.indexOf('// ── Pull'));
  ok(/if \(isTransactionActive\(\)\) throw new Error\('\[Sync\] push darf nicht in einer aktiven Transaktion laufen'\);/.test(push), 'G0 der Push weist eine offene Transaktion ab (F-B2-6, zweite Linie neben der exklusiven Spur)');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2.2 Vorgangsgruppen-Audit: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
