// B2.2 G0 — Transaktionsgrundlage: markSold atomar, Push nur festgeschriebener Änderungen (F-B2-6), Spur-Vertrag.
// Run: node test/b2-sync/g0-transaction-foundation.test.ts   (Negativkontrolle mit altem Code: G0_NEG=1)
// Gerüst aus self-echo-protection.test.ts (echte Befehle und Stores, sql.js, gestellter Server).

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

const NEG = process.env.G0_NEG === '1';
let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); leise('  x ' + m); } };
/** Schutz-Prüfung: mit dem alten Code (G0_NEG) MUSS sie scheitern. */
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

// ══ B2.2 G0 — Transaktionsgrundlage ════════════════════════════════════════════════════════════════════════════
const tx = await import('../../src/core/db/transaction-context.ts');
const { runOnPrimary } = await import('../../src/core/data/primary-action.ts');
const { atomar } = await import('../../src/core/payables/payables-house.ts');
const pause = (ms = 15): Promise<void> => new Promise((r) => setTimeout(r, ms));
const cl = (): number => n(db, 'SELECT COUNT(*) FROM sync_changelog');
const srvHat = (needle: string): boolean => server.log.some((r) => r.data.includes(needle));

// Mitschnitt: jeder Changelog-Eintrag mit „in welcher äußersten Transaktion".
let mitschnitt: Array<{ t: string; ep: number }> = []; let episode = 0; let inTx = 0; let wirfBei: RegExp | null = null;
function instrumentieren(): void {
  const orig = db.run.bind(db);
  (db as { run: Db['run'] }).run = (sql: string, p?: unknown[]) => {
    const s = String(sql).trim();
    if (wirfBei && wirfBei.test(s)) { wirfBei = null; throw new Error('G0 eingespeister Fehler'); }
    if (/^BEGIN\b/i.test(s)) { episode++; inTx = episode; }
    const r = orig(sql, p);
    if (/^INSERT INTO sync_changelog/.test(s)) mitschnitt.push({ t: String((p ?? [])[0] ?? ''), ep: tx.isTransactionActive() ? inTx : 0 });
    if (/^(COMMIT|ROLLBACK)\b/i.test(s)) inTx = 0;
    return r;
  };
}
async function kommission(): Promise<string> {
  const con = await cmdC.runConsignmentCreate(deps(), identity('consignments.create'),
    { consignorId: 'cust-2', product: { brand: 'Patek', name: 'Nautilus', categoryId: 'cat-w' }, agreedPrice: 1000, payout: { model: 'percent', commissionRate: 20 } });
  if (con.kind !== 'ok') throw new Error('Kommission: ' + JSON.stringify(con));
  useConsignmentStore.getState().loadConsignments();
  return (con as { value: { consignmentId: string } }).value.consignmentId;
}
const kom = (id: string): Record<string, unknown> => {
  const r = db.exec('SELECT * FROM consignments WHERE id = ?', [id])[0];
  return r ? Object.fromEntries(r.columns.map((c, i) => [c, r.values[0][i]])) : {};
};

// ── M1 markSold: Kommission + Artikel in EINER Transaktion, Werte wie bisher ───────────────────────────────────────
{
  await frisch(); instrumentieren();
  const cid = await kommission();
  const pid = String(kom(cid).product_id);
  mitschnitt = [];
  useConsignmentStore.getState().markSold(cid, 1200, undefined, 'cash');
  const eps = new Set(mitschnitt.map((z) => z.ep));
  guard(mitschnitt.length === 2 && eps.size === 1 && !eps.has(0),
    `M1 markSold: beide Changelog-Einträge (Kommission, Artikel) in GENAU einer Transaktion (${JSON.stringify(mitschnitt)})`);
  const k = kom(cid);
  ok(k.status === 'sold' && Number(k.sale_price) === 1200 && Number(k.commission_amount) === 240 && Number(k.payout_amount) === 960 && k.sale_method === 'cash',
    `M1 Werte unverändert: sold, 1200, Kommission 240, Auszahlung 960, bar (${k.status}/${k.commission_amount}/${k.payout_amount})`);
  ok(String(one(db, 'SELECT stock_status FROM products WHERE id = ?', [pid])) === 'sold', 'M1 der Artikel ist verkauft');
  ok(!tx.isTransactionActive(), 'M1 danach ist keine Transaktion offen');
  const pay = await fin.runRecordPayout(deps(), identity('consignments.record_payout'),
    { consignmentId: cid, amount: 100, method: 'cash', expectedRevision: n(db, 'SELECT revision FROM consignments WHERE id = ?', [cid]) });
  ok(pay.kind === 'ok', 'M1 der Auszahlungsvertrag danach unverändert (Teilauszahlung mit Fassung)');
}
// ── M2 markSold scheitert am Artikel: nichts bleibt stehen ──────────────────────────────────────────────────────────
{
  await frisch(); instrumentieren();
  const cid = await kommission();
  const vorher = { k: JSON.stringify(kom(cid)), cl: cl() };
  wirfBei = /^UPDATE products SET\s+quantity = CASE/;
  let fehler = '';
  try { useConsignmentStore.getState().markSold(cid, 1200, undefined, 'cash'); } catch (e) { fehler = String((e as Error).message); }
  ok(fehler.includes('eingespeist'), `M2 der Fehler erreicht den Aufrufer (${fehler})`);
  guard(JSON.stringify(kom(cid)) === vorher.k, `M2 die Kommission ist NICHT „sold" geblieben (${kom(cid).status})`);
  guard(cl() === vorher.cl, `M2 kein verwaister Changelog-Eintrag (${vorher.cl} → ${cl()})`);
  guard(useConsignmentStore.getState().getConsignment(cid)?.status === 'active', 'M2 die Liste zeigt den zurückgenommenen Stand');
  ok(!tx.isTransactionActive(), 'M2 danach ist keine Transaktion offen');
}
// ── M3 markSold innerhalb einer offenen Klammer: Teil von ihr (Rollback außen nimmt alles zurück) ───────────────────
{
  await frisch(); instrumentieren();
  const cid = await kommission();
  const vorher = { k: JSON.stringify(kom(cid)), cl: cl() };
  posting.beginLedgerTransaction();
  useConsignmentStore.getState().markSold(cid, 1200, undefined, 'cash');
  ok(tx.isTransactionActive() && kom(cid).status === 'sold', 'M3 innen: geschrieben, die äußere Klammer ist noch offen');
  posting.rollbackLedgerTransaction();
  ok(JSON.stringify(kom(cid)) === vorher.k && cl() === vorher.cl, 'M3 der äußere Rollback nimmt Kommission, Artikel und Changelog zurück');
}

// ── F6 Push während einer offenen Transaktion über einen Wartepunkt (echter Primary-Weg `runOnPrimary`) ──────────────
async function offenerVorgang(werfen: boolean, waehrend: () => Promise<unknown>): Promise<{ waehrendFertig: boolean; err: string }> {
  let frei!: () => void; const tor = new Promise<void>((r) => { frei = r; });
  const op = runOnPrimary(async () => {
    lokal({ phone: '777' });                                                 // echter Store-Weg, schreibt Changelog
    const cid = await kommission();                                          // echter Hausbefehl, verschachtelt
    atomar(() => useConsignmentStore.getState().markSold(cid, 1300, undefined, 'cash'));
    await tor;                                                               // Wartepunkt mitten in der Transaktion
    if (werfen) throw new Error('G0 Abbruch nach dem Wartepunkt');
  }, () => {});
  await pause();
  if (!tx.isTransactionActive()) throw new Error('Vorgang nicht in der Transaktion angekommen');
  let waehrendFertig = false; let err = '';
  const w = waehrend().then(() => { waehrendFertig = true; }, (e) => { waehrendFertig = true; err = String((e as Error).message ?? e); });
  await pause(40);
  const fertigVorFreigabe = waehrendFertig;
  frei();
  await op.catch(() => {});
  await w;
  return { waehrendFertig: fertigVorFreigabe, err };
}
{
  // F6a der Lauf, wie ihn der Zeitgeber startet (`syncNow`): wartet auf die Spur, schiebt danach nichts Zurückgenommenes.
  await frisch();
  const r = await offenerVorgang(true, () => sync.syncNow());
  guard(!r.waehrendFertig, 'F6a der automatische Lauf wartet, solange die Transaktion offen ist');
  guard(!srvHat('"777"') && !srvHat('1300'), `F6a nach dem Rollback steht nichts davon auf dem Server (${server.log.length} Einträge)`);
  ok(kunde().phone === '111' && n(db, "SELECT COUNT(*) FROM sync_changelog WHERE data LIKE '%1300%'") === 0, 'F6a lokal ist alles zurückgenommen');
  await syncBisLeer();
  ok(!srvHat('"777"') && outbox() === 0, 'F6a auch spätere Läufe schieben keinen Phantom-Eintrag');
}
{
  // F6b derselbe Vorgang mit Commit: erst danach, dann vollständig.
  await frisch();
  const r = await offenerVorgang(false, () => sync.syncNow());
  ok(!r.waehrendFertig, 'F6b der Lauf wartet auch hier');
  await syncBisLeer();
  ok(srvHat('"777"') && srvHat('1300'), 'F6b nach dem Commit kommt der ganze Vorgang an');
}
{
  // F6c Push AM Zeitgeber vorbei, mitten in der offenen Transaktion (der Fall, den die Spur sonst verhindert).
  await frisch();
  const r = await offenerVorgang(true, () => sync.pushChanges());
  guard(!srvHat('"777"') && !srvHat('1300'), `F6c auch ein direkter Push schiebt nichts aus der offenen Transaktion (${server.log.length} Einträge)`);
  ok(NEG || /aktiven Transaktion/.test(r.err), `F6c …er bricht mit einem benannten Fehler ab (${r.err})`);
  ok(kunde().phone === '111', 'F6c lokal ist alles zurückgenommen');
}
{
  // F6d Absturz mitten im Wartepunkt: die Platte hat den Stand vor dem Vorgang, der Server nichts darüber hinaus.
  await frisch();
  const image = db.export();
  let frei!: () => void; const tor = new Promise<void>((r) => { frei = r; });
  const op = runOnPrimary(async () => { lokal({ phone: '888' }); await tor; }, () => {});
  await pause();
  const lauf = sync.syncNow();
  await pause(40);
  const vorAbsturz = server.log.length;
  // „Absturz": der Speicher ist weg, neu gestartet wird mit dem Bild der Platte.
  use(new SQL.Database(image) as unknown as Db); resetTransactionHealthForTest();
  frei(); await op.catch(() => {}); await lauf.catch(() => {});
  use(new SQL.Database(image) as unknown as Db); resetTransactionHealthForTest(); resetDurabilityStateForTest();
  await syncBisLeer();
  guard(vorAbsturz === 0 && !srvHat('"888"'), 'F6d nach dem Neustart steht nichts Unfestgeschriebenes auf dem Server');
  ok(kunde().phone === '111', 'F6d der Neustart zeigt den Stand der Platte');
}

// ── Spur-Vertrag: jede Transaktion über einen Wartepunkt liegt in der exklusiven Spur, der Lauf auch ─────────────────
{
  const files: string[] = [];
  const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = resolvePath(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(e.name)) files.push(p); } };
  walk(resolvePath(repo, 'src'));
  const BEGIN = /beginLedgerTransaction\(|enterTransaction\(|run\(\s*['"`]BEGIN|exec\(\s*['"`]BEGIN|SAVEPOINT/;
  const END = /commitLedgerTransaction\(|rollbackLedgerTransaction\(|run\(\s*['"`](COMMIT|ROLLBACK)|exec\(\s*['"`](COMMIT|ROLLBACK)|RELEASE|\bexit\(\)|leave\(/;
  const funde: string[] = [];
  for (const f of files) {
    const L = readFileSync(f, 'utf8').split('\n');
    for (let i = 0; i < L.length; i++) {
      if (!BEGIN.test(L[i]) || /^\s*(\/\/|\*)/.test(L[i]) || /import |export function|function (begin|enter)/.test(L[i])) continue;
      for (let j = i + 1; j < Math.min(L.length, i + 400); j++) {
        if (END.test(L[j]) && !/^\s*(\/\/|\*)/.test(L[j])) break;
        if (/\bawait\b/.test(L[j]) && !/^\s*(\/\/|\*)/.test(L[j])) { funde.push(f.slice(resolvePath(repo, 'src').length + 1).replace(/\\/g, '/')); break; }
      }
    }
  }
  const ERLAUBT = ['core/consignment/consignment-create.ts', 'core/data/primary-action.ts', 'core/office/office-rules.ts', 'core/repairs/repair-house.ts'];
  ok(funde.every((f) => ERLAUBT.includes(f)), `SPUR keine neue Transaktion über einen Wartepunkt außerhalb der bekannten Klammern (${funde.join(', ')})`);
  ok(/export function createConsignmentOnPrimary[\s\S]{0,200}?return runExclusive\(async \(\) => \{\s*const port[\s\S]{0,80}?beginLedgerTransaction\(\);/.test(src('src/core/consignment/consignment-create.ts')), 'SPUR Kommission anlegen (Primary): Transaktion in der Spur');
  ok(/return runExclusive\(async \(\) => \{\s*beginLedgerTransaction\(\);/.test(src('src/core/data/primary-action.ts')), 'SPUR runOnPrimary: Transaktion in der Spur');
  ok(/function amPrimary<T>[\s\S]{0,120}?return runExclusive\(async \(\) => \{\s*beginLedgerTransaction\(\);/.test(src('src/core/repairs/repair-house.ts')), 'SPUR Reparatur (Primary): Transaktion in der Spur');
  const doc = src('src/stores/documentStore.ts');
  ok((doc.match(/officeAction\(/g) ?? []).length === 2 && (doc.match(/=> runExclusive\(async \(\) => \{\s*(const content = await fileToBase64\(file\);\s*)?const r = await officeAction\(/g) ?? []).length === 2,
    'SPUR officeAction (Belege, Texterkennung): beide Aufrufer in der Spur');
  ok(/createProductWithMedia: \(data, retryProductId, receiptIntent, source, ctx\) => runExclusiveUnless\(ctx\?\.alreadySerialised/.test(src('src/stores/productStore.ts')),
    'SPUR Artikelanlage mit Fotos (Zwischenstand über Wartepunkte, Rücknahme per Hand) in der Spur');
  ok(/const \{ pushed, pulled, opsApplied \} = await runExclusive\(async \(\) => \{\s*const pushed = await pushChanges\(\);/.test(src('src/core/sync/sync-service.ts')), 'SPUR der Sync-Lauf (Push, Pull) in derselben Spur');
}

// ── Single-Writer: alle erreichbaren Schreibwege in den Server-Log ─────────────────────────────────────────────────
{
  const dir = resolvePath(repo, 'src-tauri/src/sync');
  const prodTeil = (s: string): string => { const i = s.search(/^#\[cfg\(test\)\]\s*\n\s*mod /m); return i < 0 ? s : s.slice(0, i); };
  const schreiber: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.rs'))) {
    const s = readFileSync(resolvePath(dir, f), 'utf8');
    if (/^#!\[cfg\(test\)\]/.test(s)) continue;
    const p = prodTeil(s);
    if (/INSERT INTO sync_changelog/.test(p)) schreiber.push(f + ':' + (p.match(/INSERT INTO sync_changelog/g) ?? []).length);
  }
  // B2-I1: zwei INSERT-Formen (historisch ohne Kennung / mit Kennung), beide in derselben Funktion.
  // B2-G2: +2 in derselben Funktion — Einzelgruppe mit Angaben, vollständige Gruppe aus dem Staging.
  ok(schreiber.join(',') === 'routes.rs:4', `SW genau EIN produktiver Schreibweg in den Server-Log (${schreiber.join(', ')})`);
  const R = prodTeil(src('src-tauri/src/sync/routes.rs'));
  const acked = R.slice(R.indexOf('pub fn apply_legacy_push_batch_acked('), R.indexOf('fn is_json_content_type'));
  ok((R.match(/apply_legacy_push_batch_acked\(/g) ?? []).length === 3 && (acked.match(/INSERT INTO sync_changelog/g) ?? []).length === 4
    && /async fn sync_push_apply[\s\S]{0,4000}?let outcome = apply_legacy_push_batch_acked\(/.test(R),
    'SW …beide liegen in apply_legacy_push_batch_acked, aufgerufen von sync_push (und dem Zähl-Wrapper)');
  ok((R.match(/"\/sync\/push"/g) ?? []).length === 1 && /async fn sync_push\([\s\S]{0,700}?if !legacy_sync_caller_is_self\(&claims\)/.test(R),
    'SW eine Route, zuerst die Prüfung „nur der eigene Prozess"');
  ok(/let is_self_token = state\.self_token\.as_deref\(\) == Some\(token\);/.test(src('src-tauri/src/sync/auth.rs'))
    && /if claims\.sub == SELF_PRINCIPAL_ID && is_self_token \{/.test(src('src-tauri/src/sync/reauthorize.rs')),
    'SW „self-desktop" gilt nur mit dem Token, das der Prozess selbst hält (kein Anmelde-, PC2- oder Handy-Token)');
}

const rot = schutz.filter((s) => !s.c);
if (NEG) {
  console.log(`\nNEGATIVKONTROLLE (alter Code): ${rot.length} von ${schutz.length} Schutzprüfungen ROT`);
  for (const s of schutz) console.log(`  ${s.c ? 'grün' : 'ROT '}  ${s.m}`);
  process.exit(rot.length > 0 ? 0 : 1);
}
console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2.2 G0 Transaktionsgrundlage: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
