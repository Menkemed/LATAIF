// B2-I2 — Pull mit Kennung, Eigenecho nach Kennung; B2.1a nur für historische Einträge; Apply-/Recovery-Vertrag.
// Run: node test/b2-sync/i2-identity-pull.test.ts   (Negativkontrolle mit altem Code: I2_NEG=1)
// Gerüst aus i1-change-identity.test.ts; der gestellte Server folgt routes.rs (cargo test b2_i).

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

// ══ B2-I2 — Pull mit Kennung, Eigenecho nach Kennung (B2.1a nur noch für historische Einträge) ════════════════════
// Der gestellte Server liefert die Kennung beim Pull wie routes.rs seit I2 (SELECT … operation_id; historisch ohne Schlüssel).
const oe = await import('../../src/core/sync/own-echo.ts') as Record<string, unknown>;
const cs = await import('../../src/core/sync/cursor-store.ts');
type Decide = (d: unknown, c: Record<string, unknown>, raw?: string | null) => string;
/** Die Entscheidung des Codes im Anwende-Schritt (alter Code: nur B2.1a). */
const decide: Decide = (oe.decideOwnEcho ?? oe.claimOwnEcho) as Decide;
type Zeile = { id: number; change_id: string | null; synced: number; echo: number; data: string; record_id: string };
const zeilen = (): Zeile[] => (db.exec('SELECT id, change_id, synced, echo_pending, data, record_id FROM sync_changelog ORDER BY id')[0]?.values ?? [])
  .map((v) => ({ id: Number(v[0]), change_id: v[1] === null ? null : String(v[1]), synced: Number(v[2]), echo: Number(v[3]), data: String(v[4]), record_id: String(v[5]) }));
const fremdeId = (i: number): string => `f0000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
/** Server-Log neu durchnummerieren (fremde Zeilen an eine Stelle setzen). */
const neuNummern = (): void => { server.log.forEach((r, i) => { r.id = i + 1; }); };
const fremd = (data: string, record = 'cust-1', cid?: string): LogRow => ({ id: 0, table_name: 'customers', record_id: record, branch_id: 'branch-main', action: 'update', data, created_at: 'F', ...(cid ? { change_id: cid } : {}) });
const pending = (): number => n(db, 'SELECT COUNT(*) FROM sync_changelog WHERE echo_pending = 1');
const HIST = `CREATE TEMP TRIGGER IF NOT EXISTS i2_historisch AFTER INSERT ON sync_changelog WHEN NEW.change_id IS NOT NULL
  BEGIN UPDATE sync_changelog SET change_id = NULL WHERE id = NEW.id; END`;

// ── K1 der Pull liefert die Kennung; der Primary ordnet eigene Echos nur über sie zu, ohne Inhaltsmarkierung ──────
{
  await frisch();
  lokal({ phone: 'A' });
  server.pullFails = true; await sync.syncNow();             // geschoben, Echo aus
  const [x] = zeilen();
  guard(x.synced === 1 && x.echo === 0 && x.change_id !== null, `K1 ein Eintrag mit Kennung trägt keine Inhaltsmarkierung (echo_pending ${x.echo})`);
  ok(server.log[0].change_id === x.change_id, 'K1 der Server hält die Kennung, der Pull liefert sie');
  ok(decide(db, { table_name: 'customers', record_id: 'cust-1', action: 'update', data: x.data, change_id: x.change_id }) === 'own-current', 'K1 eigenes Echo per Kennung erkannt (kein späterer eigener Eintrag → anwenden)');
  await syncBisLeer();
  ok(kunde().phone === 'A' && sync.getSyncStatus() !== 'error', 'K1 Lauf sauber, Stand A');
}
// ── K2 B2.1a-Lücke 1: fremder Eintrag mit identischem Inhalt wird nicht als eigener gezählt ─────────────────────────
{
  await frisch();
  lokal({ phone: 'A' });
  server.pullFails = true; await sync.syncNow();
  const [x] = zeilen();
  lokal({ phone: 'B' });                                      // neuerer eigener Stand (noch ungesendet)
  const y = { table_name: 'customers', record_id: 'cust-1', action: 'update', data: x.data, change_id: fremdeId(1) };
  const yHist = { table_name: 'customers', record_id: 'cust-1', action: 'update', data: x.data };
  // Ohne Kennung wäre der fremde Eintrag nicht vom eigenen zu unterscheiden; mit Kennung ist er fremd.
  /** Jede Entscheidung für sich (Markierungen zurückgerollt), damit keine die andere beeinflusst. */
  const fuerSich = (c: Record<string, unknown>): string => { db.run('SAVEPOINT k2'); try { return decide(db, c, x.data); } finally { db.run('ROLLBACK TO k2'); db.run('RELEASE k2'); } };
  const fY = fuerSich(y); const fYh = fuerSich(yHist); const fX = fuerSich({ ...y, change_id: x.change_id });
  guard(fY === 'unproven', `K2 fremder Eintrag (andere Kennung, gleicher Inhalt) gilt als fremd (${fY})`);
  guard(fYh === 'unproven', `K2 fremder historischer Eintrag gleichen Inhalts verbraucht keine eigene Markierung (${fYh})`);
  ok(fX === 'own-superseded', `K2 das eigene Echo bleibt danach eindeutig als eigenes, überholtes erkennbar (${fX})`);
  // Echter Lauf: der fremde Eintrag liegt VOR dem eigenen auf dem Server; das eigene, überholte Echo setzt B nicht zurück.
  server.log.unshift(fremd(x.data, 'cust-1', fremdeId(1))); neuNummern();
  await sync.syncNow();
  ok(zeilen().filter((r) => r.record_id === 'cust-1').every((r) => r.echo === 0), 'K2 keine Inhaltsmarkierung verbraucht oder übrig');
  await syncBisLeer();
  ok(kunde().phone === 'B', `K2 Endstand B (${kunde().phone})`);
}
// ── K3 B2.1a-Lücke 2: keine verbliebenen Markierungen beim ersten Kontakt / Serverwechsel ──────────────────────────
{
  await frisch();
  lokal({ phone: 'A' }); lokal({ phone: 'B' });
  server.pullFails = true; await sync.syncNow();             // an Server 1 geschoben, Echos nie geholt
  guard(pending() === 0, `K3 nach dem Push an Server 1 stehen keine Echo-Markierungen aus (${pending()})`);
  const [x] = zeilen();
  // Serverwechsel: Server 2 kennt diese Datenbank nicht; sein Anfang ist ein FREMDER Eintrag gleichen Inhalts wie A.
  server.fp = 'b2c2'.repeat(8); server.log = [{ ...fremd(x.data, 'cust-1', fremdeId(2)), id: 1 }];
  const start = cs.resolveCursorStart(db as never, server.fp, server.log as never, 1, NOW);
  guard(start.kind === 'recovery-required', `K3 der fremde Anfang wird nicht als eigener übersprungen (${start.kind})`);
  db.run('DELETE FROM sync_cursor WHERE server_fingerprint = ?', [server.fp]);
  server.fp = 'b21a'.repeat(8);
}
// ── K3h historischer Altbestand: übersprungene Echos verbrauchen beim Neuaufbau ihre Markierung ──────────────────────
{
  await frisch(); db.run(HIST);
  lokal({ phone: 'H1' }); lokal({ phone: 'H2' });
  server.pullFails = true; await sync.syncNow();
  ok(zeilen().every((r) => r.change_id === null && r.echo === 1), 'K3h historische Einträge: ohne Kennung, mit Markierung (B2.1a)');
  ok(server.log.every((r) => r.change_id === undefined), 'K3h …und ohne Kennung auf dem Server');
  db.run('DELETE FROM sync_cursor');                          // Erstkontakt (Stand verloren)
  await sync.syncNow();
  ok(n(db, 'SELECT COUNT(*) FROM sync_cursor') === 1, 'K3h der Anfang wird als eigener Ursprung belegt (Neuaufbau)');
  guard(pending() === 0, `K3h die übersprungenen Echos lassen keine Markierung zurück (${pending()})`);
  db.run('DROP TRIGGER IF EXISTS temp.i2_historisch');
}
// ── K4 B2.1a-Lücke 3 + verlorene Antwort: eine Server-Zeile, eindeutiges Echo, neuerer Stand bleibt ─────────────
{
  await frisch();
  lokal({ phone: 'A' });
  server.ackLost = true; await sync.syncNow();
  lokal({ phone: 'B' });
  const revB = Number(kunde().revision ?? 0);
  await syncBisLeer();
  ok(server.log.length === 2, `K4 nach verlorener Antwort keine doppelte Server-Zeile (${server.log.length}) — seit I1 geschlossen`);
  ok(kunde().phone === 'B' && Number(kunde().revision ?? 0) === revB, `K4 kein Zurücksetzen von Stand oder Fassung (${kunde().phone}, ${kunde().revision}/${revB})`);
  ok(pending() === 0 && zeilen().every((r) => r.synced === 1), 'K4 alles bestätigt, nichts ausstehend');
}
// ── R1 eine bekannte Kennung allein überspringt nicht (eigenes, aktuelles Echo wird angewendet) ──────────────────
{
  await frisch();
  lokal({ phone: 'A' });
  server.pullFails = true; await sync.syncNow();
  db.run("UPDATE customers SET phone = 'KAPUTT' WHERE id = 'cust-1'");   // ungetrackt verändert
  await syncBisLeer();
  ok(kunde().phone === 'A', `R1 das eigene aktuelle Echo wird angewendet, nicht übersprungen (${kunde().phone})`);
}
// ── R2 überholtes eigenes Echo überschreibt keinen neueren Stand — auch bei Speichern während des Laufs ──────────
{
  await frisch();
  lokal({ phone: 'A' });
  server.pullFails = true; await sync.syncNow();
  server.onPull = () => { lokal({ phone: 'C' }); };          // gespeichert WÄHREND des Abgleichs
  await sync.syncNow();
  const revC = Number(kunde().revision ?? 0);
  ok(kunde().phone === 'C', `R2 das Echo A setzt den während des Laufs gespeicherten Stand C nicht zurück (${kunde().phone})`);
  await syncBisLeer();
  ok(kunde().phone === 'C' && Number(kunde().revision ?? 0) === revC && server.log.length === 2, `R2 danach: C gesendet, Fassung ${revC} unverändert`);
}
// ── R3 Wiederherstellung: fehlende neuere Änderungen (unbekannte Kennung) werden angewendet ───────────────────────
{
  await frisch();
  lokal({ phone: 'A' }); await syncBisLeer();
  const sicherung = db.export();
  lokal({ phone: 'B' }); await syncBisLeer();
  use(new SQL.Database(sicherung) as unknown as Db); resetTransactionHealthForTest(); resetDurabilityStateForTest();
  ok(kunde().phone === 'A', 'R3 wiederhergestellt: Stand A');
  await syncBisLeer();
  ok(kunde().phone === 'B', `R3 die neuere Änderung B kommt zurück (${kunde().phone})`);
}
// ── R4 verworfene Zeitlinie: nach der Sicherung gesendete Änderungen gehen nicht verloren, neue Arbeit gilt ──────────
{
  await frisch();
  lokal({ phone: 'A' }, 'cust-2'); await syncBisLeer();
  const sicherung = db.export();
  lokal({ phone: 'D-verworfen' }, 'cust-2');
  server.pullFails = true; await sync.syncNow();             // gesendet, dann Wiederherstellung
  use(new SQL.Database(sicherung) as unknown as Db); resetTransactionHealthForTest(); resetDurabilityStateForTest();
  lokal({ phone: 'E-neu' });                                  // neue Arbeit (gleiche lokale Laufnummer, neue Kennung)
  await syncBisLeer();
  ok(kunde('cust-2').phone === 'D-verworfen', `R4 die Änderung aus der verworfenen Zeitlinie ist angekommen (${kunde('cust-2').phone})`);
  ok(kunde().phone === 'E-neu' && sync.getSyncStatus() !== 'error', `R4 die neue Arbeit gilt, kein Konflikt (${kunde().phone}, ${sync.getSyncStatus()})`);
}
// ── R5 unbekannte Kennung / Kennung eines anderen Datensatzes: nie „schon verarbeitet“ ───────────────────────────
{
  await frisch();
  lokal({ phone: 'A' }); await syncBisLeer();
  const [x] = zeilen();
  ok(decide(db, { table_name: 'customers', record_id: 'cust-2', action: 'update', data: x.data, change_id: x.change_id }) === 'unproven', 'R5 eigene Kennung, aber anderer Datensatz → nicht als eigen behandelt');
  const alt = { ...kunde(), phone: 'FREMD' };
  server.log.push({ ...fremd(JSON.stringify(alt), 'cust-1', fremdeId(5)), id: server.log.length + 1 });
  await syncBisLeer();
  ok(kunde().phone === 'FREMD', 'R5 ein Eintrag mit unbekannter Kennung wird angewendet');
}
// ── R6 gleicher Inhalt, verschiedene Änderungen: unterscheidbar ──────────────────────────────────────────────────
{
  await frisch();
  lokal({ phone: 'A' }); lokal({ phone: 'B' });
  const vor = zeilen();
  lokal({ phone: 'A' });
  db.run('UPDATE sync_changelog SET data = ? WHERE id = ?', [vor[0].data, zeilen()[2].id]);   // Inhalt exakt wie Eintrag 1
  server.pullFails = true; await sync.syncNow();
  const z = zeilen();
  ok(z[0].data === z[2].data && z[0].change_id !== z[2].change_id, 'R6 zwei eigene Änderungen gleichen Inhalts, zwei Kennungen');
  db.run('SAVEPOINT r6');
  const d1 = decide(db, { table_name: 'customers', record_id: 'cust-1', action: 'update', data: z[0].data, change_id: z[0].change_id }, z[0].data);
  const d3 = decide(db, { table_name: 'customers', record_id: 'cust-1', action: 'update', data: z[2].data, change_id: z[2].change_id }, z[2].data);
  db.run('ROLLBACK TO r6'); db.run('RELEASE r6');
  ok(d1 === 'own-superseded' && d3 === 'own-current', `R6 die erste ist überholt, die letzte aktuell (${d1}, ${d3})`);
  await syncBisLeer();
  ok(kunde().phone === 'A' && server.log.length === 3, 'R6 Endstand A, drei Server-Zeilen');
}
// ── R7 Löschen und Neuanlage ─────────────────────────────────────────────────────────────────────────────────────
{
  await frisch();
  const neu = (phone: string): void => {
    db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, phone, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
            VALUES ('c9','branch-main','Neu','X',?,'BH','en',0,'[]','collector','active',?,?)`, [phone, NOW, NOW]);
    sync.trackChange('customers', 'c9', 'insert', {});
  };
  const weg = (): void => { db.run(`DELETE FROM customers WHERE id = 'c9'`); sync.trackChange('customers', 'c9', 'delete', {}); };
  neu('1'); weg(); neu('3');
  server.pullFails = true; await sync.syncNow();
  await syncBisLeer();
  ok(kunde('c9').phone === '3', `R7 die Neuanlage überlebt die Echos von Anlage und Löschung (${kunde('c9').phone})`);
  weg(); await syncBisLeer();
  ok(Object.keys(kunde('c9')).length === 0, 'R7 die spätere Löschung bleibt');
}
// ── R8 Konsistenz: abgebrochenes Anwenden und Neustart — Entscheidung, Echo-Status und Stand bleiben zusammen ───────
{
  await frisch();
  lokal({ phone: 'A' }); lokal({ phone: 'B' }, 'cust-2');
  server.pullFails = true; await sync.syncNow();
  lokal({ phone: 'C' });
  const cur0 = n(db, 'SELECT MAX(last_sync_id) FROM sync_cursor');
  const orig = db.run.bind(db); let einmal = true;
  (db as { run: Db['run'] }).run = (sql: string, p?: unknown[]) => {
    if (einmal && /sync_cursor/.test(sql) && /UPDATE|INSERT/i.test(sql)) { einmal = false; throw new Error('disk I/O error'); }
    return orig(sql, p);
  };
  await sync.syncNow();
  (db as { run: Db['run'] }).run = orig;
  ok(!einmal && n(db, 'SELECT MAX(last_sync_id) FROM sync_cursor') === cur0 && kunde().phone === 'C' && pending() === 0,
    `R8 abgebrochenes Anwenden: Stand ${cur0} unverändert, nichts halb angewendet, keine Markierung`);
  const platte = db.export();
  use(new SQL.Database(platte) as unknown as Db); resetTransactionHealthForTest(); resetDurabilityStateForTest();
  await syncBisLeer();
  ok(kunde().phone === 'C' && kunde('cust-2').phone === 'B' && sync.getSyncStatus() !== 'error', `R8 nach Neustart und Wiederholung: C und B (${kunde().phone}, ${kunde('cust-2').phone})`);
  ok(n(db, 'SELECT MAX(last_sync_id) FROM sync_cursor') === server.log.length, 'R8 der Stand steht am Log-Ende');
}
// ── R9 gemischt: historische Einträge (B2.1a) und neue (Kennung) in einem Lauf ─────────────────────────────────────
{
  await frisch(); db.run(HIST);
  lokal({ phone: 'H' });
  db.run('DROP TRIGGER IF EXISTS temp.i2_historisch');
  lokal({ phone: 'N' }, 'cust-2');
  server.pullFails = true; await sync.syncNow();
  const z = zeilen();
  ok(z[0].change_id === null && z[0].echo === 1 && z[1].change_id !== null && z[1].echo === 0, 'R9 historisch mit Markierung, neu ohne');
  lokal({ phone: 'H2' });
  await syncBisLeer();
  ok(kunde().phone === 'H2' && kunde('cust-2').phone === 'N' && pending() === 0, `R9 beide Wege im selben Lauf, nichts zurückgesetzt, keine Markierung übrig (${kunde().phone})`);
}
// ── Verdrahtung ────────────────────────────────────────────────────────────────────────────────────────────────────
{
  const svc = src('src/core/sync/sync-service.ts');
  ok(/decideOwnEcho\(db, change, rawData\.get\(String\(change\.id\)\)\) === 'own-superseded'/.test(svc), 'WIRE das Anwenden entscheidet per decideOwnEcho (in der Anwende-Transaktion)');
  ok(/echo_pending = CASE WHEN change_id IS NULL THEN 1 ELSE 0 END/.test(src('src/core/sync/own-echo.ts')), 'WIRE die Inhaltsmarkierung nur für Einträge ohne Kennung');
  const R = src('src-tauri/src/sync/routes.rs');
  ok(/SELECT id, table_name, record_id, branch_id, action, data, created_at, operation_id,\s+group_id, group_seq, group_size, group_checksum\s+FROM sync_changelog\s+WHERE tenant_id = \?1 AND id > \?2/.test(R), 'WIRE der Server-Pull liest operation_id (B2-G2: und die Gruppe)');
  ok(/skip_serializing_if = "Option::is_none"\)\]\s*pub change_id: Option<String>,/.test(src('src-tauri/src/sync/models.rs')), 'WIRE historisch: Schlüssel fehlt, keine erfundene Kennung');
  ok(/if \(isTransactionActive\(\)\) throw new Error\('\[Sync\] push darf nicht in einer aktiven Transaktion laufen'\);/.test(svc), 'WIRE G0-Schutz bleibt');
}

const rot = schutz.filter((s) => !s.c);
if (NEG) {
  console.log(`\nNEGATIVKONTROLLE (alter Code): ${rot.length} von ${schutz.length} Schutzprüfungen ROT`);
  for (const s of schutz) console.log(`  ${s.c ? 'grün' : 'ROT '}  ${s.m}`);
  process.exit(rot.length > 0 ? 0 : 1);
}
console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2-I2 Pull mit Kennung, Eigenecho nach Kennung: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
