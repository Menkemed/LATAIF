// B2.1a — Schutz vor eigenen überholten Echos: Verhaltensnachweis auf dem ECHTEN Ablauf.
// Run: node test/b2-sync/self-echo-protection.test.ts
//
// Echt: `syncNow` (Push höchstens 100, dann Pull, im exklusiven Platz), `pullChanges` mit Stand, Bildvorbereitung,
// `applyChangesAtomic` + Quarantäne, `applySyncChange`, `trackChange`, die Befehle des Hauses (Einkauf, Rechnung,
// Zahlung, Kommission, Kunde) mit Buchung und Lager. Gestellt: nur die Datenbankquelle (sql.js) und der Server
// (ein geordnetes Log wie `/api/sync/push|pull`, ohne Herkunft — genau wie routes.rs).
// Negativkontrolle: B21A_NEG=1 erwartet, dass die Schutz-Prüfungen mit dem alten Code ROT werden (s. Doku).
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
// B2-I2 — B2.1a gilt seit I2 nur noch für historische Einträge OHNE Kennung. Diese Suite prüft genau diesen Weg:
// ein temporärer Trigger nimmt jedem neuen Eintrag die Kennung (wie vor I1). E5 schaltet ihn ab (Kennungsweg).
const HIST_TRIGGER = `CREATE TEMP TRIGGER IF NOT EXISTS b21a_historisch AFTER INSERT ON sync_changelog WHEN NEW.change_id IS NOT NULL
  BEGIN UPDATE sync_changelog SET change_id = NULL WHERE id = NEW.id; END`;
let historisch = true;
function use(next: Db): Db {
  db = next; setTestDatabase(db as never); installWriteGuard(db as never);
  if (historisch) { try { db.run(HIST_TRIGGER); } catch { /* vor dem Schema: frisch() legt ihn nach */ } }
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
  freshDb(); if (historisch) db.run(HIST_TRIGGER); else db.run('DROP TRIGGER IF EXISTS temp.b21a_historisch');
  await sync.syncNow();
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

// ── Verdrahtung im echten Code ────────────────────────────────────────────────────────────────────────────────────
{
  const svc = src('src/core/sync/sync-service.ts');
  ok(/for \(const id of ids\) \{\s*db\.run\(MARK_PUSHED_SQL, \[id\]\);/.test(svc) && /SET synced = 1, echo_pending = CASE WHEN change_id IS NULL THEN 1 ELSE 0 END WHERE id = \?/.test(src('src/core/sync/own-echo.ts')),
    'WIRE der Push markiert das Echo erst NACH der Annahme durch den Server als ausstehend');
  ok(/applyChange: \(change\) => \{\s*const photo = prepared\.rejected\.get\(change\);[\s\S]{0,900}?if \(decideOwnEcho\(db, change, rawData\.get\(String\(change\.id\)\)\) === 'own-superseded'\) \{ ownSuperseded\+\+; return; \}\s*\/\/ M6-B2DE4[\s\S]{0,400}?applySyncChange\(db, change/.test(svc),
    'WIRE die Entscheidung fällt im Anwende-Schritt (nach der Foto-Prüfung, vor applySyncChange), also IN der Transaktion mit Quarantäne und Stand');
  ok(/const rawData = new Map\(changes\.map[\s\S]{0,120}\);\s*const prepared = await prepareRecordImages/.test(svc), 'WIRE verglichen wird der Inhalt, wie ihn der Server lieferte (vor der Bildvorbereitung)');
  ok(/ADD COLUMN echo_pending INTEGER NOT NULL DEFAULT 0/.test(src('src/core/db/database.ts')) && /echo_pending INTEGER NOT NULL DEFAULT 0/.test(src('src/core/db/schema.sql')),
    'WIRE Spalte im Schema und als Migration (Bestand 0 = nie Beleg)');
  ok(!/origin|device_id|install/.test(src('src/core/sync/own-echo.ts').replace(/\/\/.*$/gm, '')), 'WIRE keine Herkunftsfilterung, keine Uhr, keine Fassungsnummer in der Regel');
}

// ── E1 mehr als 100 ausstehende Änderungen ────────────────────────────────────────────────────────────────────────
{
  await frisch();
  lokal({ phone: '222' });                                  // Zeile 1 → geht im ersten Push mit
  for (let i = 0; i < 120; i++) lokal({ notes: 'f' + i }, 'cust-2');
  lokal({ phone: '333' });                                  // Zeile 122 → bleibt im ersten Lauf liegen
  const rev = Number(kunde().revision);
  await sync.syncNow();
  guard(kunde().phone === '333' && Number(kunde().revision) === rev,
    `E1 Rückstand > 100: das eigene Echo „222" setzt den ungesendeten Stand „333" nicht zurück, die Fassung bleibt (${kunde().phone}/${kunde().revision})`);
  await syncBisLeer();
  guard(kunde().phone === '333' && kunde('cust-2').notes === 'f119', 'E1 nach allen Läufen: neuester Stand bei beiden Kunden');
}
// ── E2 Speichern während eines laufenden Syncs ────────────────────────────────────────────────────────────────────
{
  await frisch();
  lokal({ phone: '333' });
  server.onPull = () => lokal({ phone: '444' });            // landet zwischen Push und Anwenden
  await sync.syncNow();
  guard(kunde().phone === '444', `E2 eine Speicherung während des Laufs bleibt stehen (${kunde().phone})`);
  await syncBisLeer();
  guard(kunde().phone === '444', 'E2 …auch nachdem sie selbst geschoben und zurückgekommen ist');
}
// ── E3 zu großer, nie sendbarer Eintrag (synced = 2) ─────────────────────────────────────────────────────────────
{
  await frisch();
  lokal({ phone: '222' });
  lokal({ notes: 'x'.repeat(33 * 1024 * 1024) });            // größer als der Primary annimmt
  await syncBisLeer();
  ok(n(db, 'SELECT COUNT(*) FROM sync_changelog WHERE synced = 2') === 1, 'E3 der große Eintrag bleibt hier (synced = 2)');
  guard(String(kunde().notes).length === 33 * 1024 * 1024, 'E3 das Echo des früheren Eintrags setzt den nie gesendeten Stand nicht zurück');
}
// ── E4 reale Vorgänge über die 100er-Grenze: an JEDER Schnittstelle bleibt der Gesamtstand genau erhalten ─────────
async function vorgaenge(): Promise<void> {
  const d = deps();
  const kauf = await cmdC.runPurchaseCreate(d, identity('purchases.create'), { supplierId: 'sup-1', taxScheme: 'VAT_10', lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] });
  if (kauf.kind !== 'ok') throw new Error('Einkauf: ' + JSON.stringify(kauf));
  const inv = await runInvoiceCreate(d, identity('invoices.create'), { customerId: 'cust-1', lines: [{ productId: 'p1', quantity: 1, unitPrice: 150 }] });
  if (inv.kind !== 'ok') throw new Error('Rechnung: ' + JSON.stringify(inv));
  const invoiceId = (inv as { value: { invoiceId: string } }).value.invoiceId;
  const gross = n(db, 'SELECT gross_amount FROM invoices WHERE id = ?', [invoiceId]);
  for (const amount of [50, gross - 50]) {
    const p = await runInvoicePayment(d, identity('invoices.record_payment'), { invoiceId, amount, method: 'cash' });
    if (p.kind !== 'ok') throw new Error('Zahlung: ' + JSON.stringify(p));
  }
  const con = await cmdC.runConsignmentCreate(d, identity('consignments.create'),
    { consignorId: 'cust-2', product: { brand: 'Patek', name: 'Nautilus', categoryId: 'cat-w' }, agreedPrice: 1000, payout: { model: 'percent', commissionRate: 20 } });
  if (con.kind !== 'ok') throw new Error('Kommission: ' + JSON.stringify(con));
  const cid = (con as { value: { consignmentId: string } }).value.consignmentId;
  useConsignmentStore.getState().loadConsignments();
  useConsignmentStore.getState().markSold(cid, 1200, undefined, 'cash');
  const pay = await fin.runRecordPayout(d, identity('consignments.record_payout'),
    { consignmentId: cid, amount: 100, method: 'cash', expectedRevision: n(db, 'SELECT revision FROM consignments WHERE id = ?', [cid]) });
  if (pay.kind !== 'ok') throw new Error('Auszahlung: ' + JSON.stringify(pay));
}
let vorgangZeilen = 0; let tabellen = '';
{
  await frisch(); await vorgaenge();
  vorgangZeilen = outbox();
  tabellen = (db.exec('SELECT DISTINCT table_name FROM sync_changelog ORDER BY 1')[0]?.values ?? []).map((v) => v[0]).join(',');
  ok(vorgangZeilen > 20 && /invoices/.test(tabellen) && /invoice_lines/.test(tabellen) && /payments/.test(tabellen) && /ledger_entries/.test(tabellen)
    && /stock_lots/.test(tabellen) && /purchases/.test(tabellen) && /consignments/.test(tabellen),
    `E4 die realen Vorgänge schreiben ${vorgangZeilen} Einträge in ${tabellen}`);
}
{
  const regressed: string[] = []; let geprueft = 0;
  for (let k = 1; k < vorgangZeilen; k++) {
    await frisch();
    for (let i = 0; i < 100 - k; i++) lokal({ notes: 'f' + i }, 'cust-2');   // die Grenze fällt nach k Vorgangseinträgen
    await vorgaenge();
    const vorher = stand();
    await sync.syncNow();                                    // erster Lauf: 100 geschoben, Rest liegt, Echos kommen
    const nachErstem = abweichend(vorher, stand());
    await syncBisLeer();
    const nachAllen = abweichend(vorher, stand());
    geprueft++;
    if (nachErstem.length || nachAllen.length) regressed.push(`k=${k}: ${[...new Set([...nachErstem, ...nachAllen])].join('/')}`);
  }
  guard(regressed.length === 0, `E4 an allen ${geprueft} Schnittstellen bleibt der Gesamtstand (Rechnung, Zeilen, Zahlung, Buchung, Einkauf, Lots, Kommission) nach jedem Lauf exakt erhalten${regressed.length ? ' — abweichend: ' + regressed.slice(0, 4).join('; ') : ''}`);
  if (NEG) ok(regressed.length > 0, `NEG E4 mit dem alten Code weichen Schnittstellen ab (${regressed.length}: ${regressed.slice(0, 2).join('; ')})`);
}
// ── E5 verlorene Push-Antwort, doppelte Einträge: keine Doppelwirkung ─────────────────────────────────────────────
{
  historisch = false;                                        // E5: der Kennungsweg (I1/I2)
  await frisch(); await vorgaenge();
  const vorher = stand();
  server.ackLost = true;                                     // der Server hat alles, die Antwort geht verloren
  await sync.syncNow();
  ok(outbox() > 0, 'E5 nach verlorener Antwort gilt nichts als geschoben');
  await syncBisLeer();
  const doppelt = server.log.length - vorgangZeilen;
  // B2-I1: die Wiederholung derselben Kennung legt keine zweite Server-Zeile mehr an (vorher: doppelt).
  ok(doppelt === 0, `E5 seit I1: der Server hat die Einträge NICHT doppelt (${doppelt} zusätzliche)`);
  ok(abweichend(vorher, stand()).length === 0, `E5 kein doppelter Beleg, keine doppelte Buchung, Bestand und Zahlungen unverändert (${abweichend(vorher, stand()).join(',')})`);
  historisch = true;
}
// ── E6 unterbrochener Pull, Neustart, abgebrochene Anwende-Transaktion ───────────────────────────────────────────
{
  await frisch();
  lokal({ phone: '222' }); lokal({ phone: '333' });
  server.pullFails = true;
  await sync.syncNow();                                      // Push durch, Pull scheitert
  ok(n(db, 'SELECT COUNT(*) FROM sync_changelog WHERE echo_pending = 1') === 2, 'E6 nach gescheitertem Pull stehen beide Echos aus');
  lokal({ phone: '444' });
  use(new SQL.Database(db.export()) as unknown as Db);       // Neustart aus der gespeicherten Datei
  const orig = db.run.bind(db); let einmal = true; let markiert = 0;
  (db as { run: Db['run'] }).run = (sql: string, p?: unknown[]) => {
    if (einmal && /SET echo_pending = 0/.test(sql) && ++markiert === 2) { einmal = false; throw new Error('disk I/O error'); }   // mitten im Stapel
    return orig(sql, p);
  };
  await sync.syncNow();                                      // Anwenden bricht ab → Rollback
  (db as { run: Db['run'] }).run = orig;
  ok(!einmal && n(db, 'SELECT COUNT(*) FROM sync_changelog WHERE echo_pending = 1') === 3, 'E6 der Abbruch rollt auch die Echo-Markierungen zurück (nichts verbraucht)');
  await syncBisLeer();
  guard(kunde().phone === '444', `E6 nach Neustart und Wiederholung steht der neueste Stand (${kunde().phone})`);
  const rest = db.exec('SELECT id, synced, data FROM sync_changelog WHERE echo_pending = 1')[0]?.values ?? [];
  ok(rest.length === 0, `E6 alle Echos verbraucht (${JSON.stringify(rest.map((r) => [r[0], r[1], String(r[2]).slice(0, 0)]))} log ${server.log.length})`);
}
// ── E7 Löschen, verspätetes Echo, Neuanlage ──────────────────────────────────────────────────────────────────────
{
  await frisch();
  const neu = (phone: string): void => {
    db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, phone, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
            VALUES ('c9','branch-main','Neu','X',?,'BH','en',0,'[]','collector','active',?,?)`, [phone, NOW, NOW]);
    sync.trackChange('customers', 'c9', 'insert', {});
  };
  const weg = (): void => { db.run(`DELETE FROM customers WHERE id = 'c9'`); sync.trackChange('customers', 'c9', 'delete', {}); };
  neu('1');
  server.onPull = () => weg();                               // gelöscht, während das Echo der Anlage unterwegs ist
  await sync.syncNow();
  guard(n(db, `SELECT COUNT(*) FROM customers WHERE id = 'c9'`) === 0, 'E7 ein verspätetes eigenes Anlage-Echo stellt den gelöschten Datensatz nicht wieder her');
  await syncBisLeer();
  ok(n(db, `SELECT COUNT(*) FROM customers WHERE id = 'c9'`) === 0, 'E7 …auch nach dem Echo der Löschung');
  neu('2'); weg(); neu('3');                                // Löschen und spätere Neuanlage, alles ungesendet
  server.onPull = () => lokal({ phone: '4' }, 'c9');
  await sync.syncNow();
  guard(String(one(db, `SELECT phone FROM customers WHERE id = 'c9'`)) === '4', `E7 die Neuanlage überlebt das Echo der früheren Löschung (${String(one(db, `SELECT phone FROM customers WHERE id = 'c9'`))})`);
  await syncBisLeer();
  ok(String(one(db, `SELECT phone FROM customers WHERE id = 'c9'`)) === '4', 'E7 Endstand nach allen Läufen');
}
// ── E8 identische Inhalte, A→B→A, Wiederherstellung (in und außerhalb der Aufbewahrung) ──────────────────────────
{
  await frisch();
  const setze = (phone: string, rev: number, at: string): void => {   // gleicher Inhalt aus verschiedenen Vorgängen
    db.run('UPDATE customers SET phone = ?, revision = ?, updated_at = ? WHERE id = ?', [phone, rev, at, 'cust-1']);
    sync.trackChange('customers', 'cust-1', 'update', {});
  };
  setze('A', 5, 'TA'); await syncBisLeer();
  setze('B', 6, 'TB'); await syncBisLeer();
  const sicherung = db.export();
  setze('A', 5, 'TA'); await syncBisLeer();                  // A → B → A: Inhalt wie der erste Eintrag
  ok(kunde().phone === 'A', 'E8 A→B→A am Primary');
  // Wiederherstellen der Sicherung (Daten und Stand in derselben Datei).
  use(new SQL.Database(sicherung) as unknown as Db);
  ok(kunde().phone === 'B', 'E8 Sicherung wiederhergestellt: Stand B');
  const echo = server.log[server.log.length - 1];
  const nurInhalt = n(db, `SELECT COUNT(*) FROM sync_changelog WHERE table_name = ? AND record_id = ? AND action = ? AND data = ?`, [echo.table_name, echo.record_id, echo.action, echo.data]) > 0
    && n(db, `SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'customers' AND record_id = 'cust-1' AND id > (SELECT MIN(id) FROM sync_changelog WHERE data = ?)`, [echo.data]) > 0;
  ok(nurInhalt, 'E8 eine Regel NUR nach Inhalt hielte den wiederherzustellenden Eintrag für ein überholtes eigenes Echo (A wie Eintrag 1, danach B)');
  await syncBisLeer();
  ok(kunde().phone === 'A', `E8 nach der Wiederherstellung wird die spätere eigene Änderung angewendet (${kunde().phone}) — die Markierung, nicht der Inhalt, entscheidet`);
  // außerhalb der Aufbewahrung: die Aufräumung (geplanter Weg) hat die geschobenen Zeilen der Sicherung entfernt.
  use(new SQL.Database(sicherung) as unknown as Db);
  const spaeter = new Date(Date.now() + 30 * 86400000).toISOString();
  const plan = ret.planClientChangelogRetention(db as never, spaeter, { minAgeDays: 7, keepRecent: 1 });
  const del = ret.clientRetentionDeleteStatement(plan, ret.retentionCutoffIso(spaeter, { minAgeDays: 7, keepRecent: 1 }));
  if (del) db.run(del.sql, del.params);
  ok(n(db, 'SELECT COUNT(*) FROM sync_changelog') === 1, 'E8 außerhalb der Aufbewahrung ist die ältere eigene Historie der Sicherung weg (geplante Aufräumung, heute nicht aktiv)');
  await syncBisLeer();
  ok(kunde().phone === 'A', 'E8 …auch dann wird die spätere Änderung nach der Wiederherstellung angewendet (ohne Beleg: wie bisher)');
}
// ── E9 Sicherung zwischen Push und Pull (Echos ausstehend), danach weitergearbeitet ───────────────────────────────
{
  await frisch();
  lokal({ phone: 'C' });
  server.pullFails = true; await sync.syncNow();             // geschoben, Echo aus
  const sicherung = db.export();
  await syncBisLeer();
  lokal({ phone: 'D' }); await syncBisLeer();                // Arbeit nach der Sicherung
  use(new SQL.Database(sicherung) as unknown as Db);
  ok(kunde().phone === 'C' && n(db, 'SELECT COUNT(*) FROM sync_changelog WHERE echo_pending = 1') === 1, 'E9 wiederhergestellt mit ausstehendem Echo');
  await syncBisLeer();
  ok(kunde().phone === 'D', `E9 die Arbeit nach der Sicherung kommt vollständig zurück (${kunde().phone})`);
}
// ── E10 fremde Einträge: Vertrag unverändert (Option 1) ──────────────────────────────────────────────────────────
{
  await frisch();
  lokal({ phone: '333' }); await syncBisLeer();
  const alt = { ...kunde(), phone: 'FREMD', revision: 1 };
  server.log.push({ id: server.log.length + 1, table_name: 'customers', record_id: 'cust-1', branch_id: 'branch-main', action: 'update', data: JSON.stringify(alt), created_at: 'S' });
  ok(claimOwnEcho(db as never, { table_name: 'customers', record_id: 'cust-1', action: 'update', data: JSON.stringify(alt) }) === 'unproven', 'E10 ein fremder Eintrag ist kein eigenes Echo');
  await sync.syncNow();
  ok(kunde().phone === 'FREMD', 'E10 fremde Einträge werden wie bisher angewendet (F-B2-3 bleibt offen, Schritt 2)');
}
// ── E11 Konflikterkennung durch PC2-Befehle bleibt verlässlich ───────────────────────────────────────────────────
{
  await frisch();
  const gesehen = Number(kunde().revision);                 // PC2 öffnet die Maske nach „222" (Fassung gesehen+1)
  lokal({ phone: '222' });
  server.onPull = () => lokal({ phone: '333' });            // Primary ändert weiter, während das Echo unterwegs ist
  await sync.syncNow();
  const nach = Number(kunde().revision);
  const pc2 = await runCustomerUpdate(deps() as never, identity('customers.update'), { id: 'cust-1', phone: 'PC2', expectedRevision: gesehen + 1 });
  guard(nach > gesehen + 1 && pc2.kind === 'rejected' && (pc2 as { code?: string }).code === 'RECORD_CHANGED',
    `E11 nach dem Lauf lehnt der PC2-Befehl mit veralteter Fassung ab (Fassung ${nach}, gesehen ${gesehen + 1}: ${JSON.stringify(pc2).slice(0, 80)})`);
  ok(kunde().phone === '333', 'E11 der neuere Stand bleibt');
}

console.warn = leise;
if (NEG) {
  const rot = schutz.filter((x) => !x.c);
  ok(rot.length >= 6, `NEG mit dem alten Code scheitern ${rot.length} von ${schutz.length} Schutz-Prüfungen:\n    - ${rot.map((x) => x.m.slice(0, 90)).join('\n    - ')}`);
  console.log('  rot:\n    - ' + rot.map((x) => x.m.slice(0, 110)).join('\n    - ')
    + '\n  grün (Endstand konvergiert auch alt):\n    - ' + schutz.filter((x) => x.c).map((x) => x.m.slice(0, 110)).join('\n    - '));
  console.log(`\n${rot.length >= 6 ? 'B21A_NEGATIVKONTROLLE_ROT' : 'NEGATIVKONTROLLE NICHT ROT'} (${rot.length}/${schutz.length})`);
}
console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2.1a Eigenecho-Schutz: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  x ' + f); process.exit(1); }
process.exit(0);
