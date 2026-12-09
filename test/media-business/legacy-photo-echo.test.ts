// ════════════════════════════════════════════════════════════════════════════
// ALTFOTO-ECHO — ein umgestellter Artikel bekommt sein eingebettetes Foto nicht zurück.
// Run: node test/media-business/legacy-photo-echo.test.ts
//   §E1 Fall 03.11. über die echte Verdrahtung  §E2 Echo/verzögerter Abgleich  §E3 bisheriger Vertrag
//   §E4 veraltetes Bearbeitungsformular  §E5 Verdrahtung der Leer-Wege
// (Gestell wie legacy-peer-sync.test.ts.)
// ════════════════════════════════════════════════════════════════════════════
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

const store = new Map<string, string>([['lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'user-test' })]]);
const storage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
};
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage };

const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });

const { setTestDatabase } = await import('../sync/_db-shim.ts');
const { tauriState, stageForTest } = await import('../bridge/_tauri-shim.ts');
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX, lookupCommand } = await import('../../src/core/bridge/command-ledger.ts');
const { resetDurabilityStateForTest } = await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { installWriteGuard } = await import('../../src/core/db/write-guard.ts');
const { SKU_SEQUENCES_DDL } = await import('../../src/core/products/sku-sequence.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema, MEDIA_ENTITY_SCOPE } = await import('../../src/core/db/media-schema.ts');
const posting = await import('../../src/core/ledger/posting.ts');
const { useCustomerStore } = await import('../../src/stores/customerStore.ts');
const { useProductStore } = await import('../../src/stores/productStore.ts');
const { useSupplierStore } = await import('../../src/stores/supplierStore.ts');
const { useScrapTradeStore } = await import('../../src/stores/scrapTradeStore.ts');
const orderHouse = await import('../../src/core/orders/order-house.ts');
const orderMedia = await import('../../src/core/orders/order-media.ts');
const scrapMedia = await import('../../src/core/metals/scrap-media.ts');
const metalActions = await import('../../src/core/metals/metal-actions.ts');
const metalCmd = await import('../../src/core/bridge/metal-commands.ts');
const commercial = await import('../../src/core/bridge/commercial-commands.ts');
const inboxMedia = await import('../../src/core/purchases/inbox-media.ts');
const lifecycleHouse = await import('../../src/core/purchases/purchase-lifecycle-house.ts');
const lifecycleCmd = await import('../../src/core/bridge/purchase-lifecycle-commands.ts');
const registry = await import('../../src/core/bridge/command-registry.ts');
const perms = await import('../../src/core/bridge/command-permissions.ts');
const pageReads = await import('../../src/core/data/page-reads.ts');
const pulled = await import('../../src/core/sync/pulled-record-images.ts');
const applyChange = await import('../../src/core/sync/apply-change.ts');
const repairHouse = await import('../../src/core/repairs/repair-house.ts');
const repairMedia = await import('../../src/core/repairs/repair-media.ts');
const docMedia = await import('../../src/core/office/document-media.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const codeOf = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const NOW = '2026-09-20T10:00:00.000Z';

interface Db { run(sql: string, p?: unknown[]): unknown; exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>; }
const one = (db: Db, sql: string, p: unknown[] = []): unknown => db.exec(sql, p)[0]?.values?.[0]?.[0];
const n = (db: Db, sql: string, p: unknown[] = []): number => Number(one(db, sql, p) ?? 0);
const s = (db: Db, sql: string, p: unknown[] = []): string => String(one(db, sql, p) ?? '');
const rows = (db: Db, sql: string, p: unknown[] = []): Array<Record<string, unknown>> => {
  const r = db.exec(sql, p)[0];
  return r ? r.values.map((v) => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))) : [];
};

function realMigrations(): string[] {
  const dbSrc = src('src/core/db/database.ts');
  const start = dbSrc.indexOf('const migrations: string[] = [');
  const end = dbSrc.indexOf('\n  ];', start);
  return [...dbSrc.slice(start, end).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
}
const MIGRATIONS = realMigrations();

function freshDb(): Db {
  resetDurabilityStateForTest();
  resetTransactionHealthForTest();
  const db = new SQL.Database() as unknown as Db;
  db.run(src('src/core/db/schema.sql'));
  for (const stmt of MIGRATIONS) { try { db.run(stmt); } catch { /* schon da */ } }
  for (const stmt of A1_UPGRADE_SQL) { try { db.run(stmt); } catch { /* schon da */ } }
  db.run(COMMAND_LEDGER_DDL); db.run(COMMAND_LEDGER_INDEX); db.run(SKU_SEQUENCES_DDL);
  for (const [id, name] of [['branch-main', 'Haupt'], ['branch-other', 'Andere']]) {
    db.run('INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES (?,?,?,?,?)', [id, 'tenant-1', name, NOW, NOW]);
  }
  db.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-w','branch-main','Uhren','w','#000',?,?)", [NOW, NOW]);
  db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
    VALUES ('cust-1','branch-main','Ali','H','BH','en',0,'[]','collector','active',?,?)`, [NOW, NOW]);
  db.run("INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES ('sup-1','branch-main','L',1,?,?)", [NOW, NOW]);
  applyMediaSchema(db as never);
  setTestDatabase(db as never);
  installWriteGuard(db as never);
  useCustomerStore.getState().loadCustomers();
  useProductStore.getState().loadProducts();
  useSupplierStore.getState().loadSuppliers();
  tauriState.reset();
  return db;
}

const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
const ACTOR = { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN' };
const OWNER = { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test' };
const identity = (x: string, op: string) => ({ commandId: ID(x), ...ACTOR, op, payloadHash: 'h' + x });
const deps = (db: Db) => ({
  db: db as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction,
  rollback: posting.rollbackLedgerTransaction, durableSave: async () => {}, now: () => NOW,
});
const bild = (seed: number): Uint8Array => Uint8Array.from({ length: 64 }, (_, i) => (seed * 53 + i * 3) & 0xff);
const url = (b: Uint8Array): string => `data:image/jpeg;base64,${Buffer.from(b).toString('base64')}`;
const ablegen = (b: Uint8Array): string => stageForTest(b, OWNER);

const linksOf = (db: Db, type: string, id: string, role?: string): string[] =>
  (db.exec(
    `SELECT media_id FROM media_links WHERE entity_type = ? AND entity_id = ?${role ? ' AND media_role = ?' : ''} AND deleted_at IS NULL ORDER BY sort_order`,
    role ? [type, id, role] : [type, id],
  )[0]?.values ?? []).map((v) => String(v[0]));
const objekte = (db: Db): number => n(db, 'SELECT COUNT(*) FROM media_objects');
const dateien = (db: Db): number => n(db, 'SELECT COUNT(*) FROM media_blob_generations');
/** Ein geworfenes Nein ist auch ein Ausgang — hier wird es einer, statt den Lauf zu beenden. */
async function fern(fn: () => Promise<{ kind: string; code?: string }>): Promise<{ kind: string; code: string }> {
  try { const o = await fn(); return { kind: o.kind, code: String(o.code ?? '') }; }
  catch (e) { return { kind: 'thrown', code: String((e as { code?: unknown }).code ?? (e as Error).message) }; }
}

type Change = { table_name: string; record_id: string; action: string; data: string };
const chg = (table: string, id: string, action: string, data: Record<string, unknown>): Change =>
  ({ table_name: table, record_id: id, action, data: JSON.stringify(data) });
/** Genau der Weg des Abholens: vorbereiten (mit dem Media-Vertrag), dann die ECHTE Übernahme. */
async function abholen(db: Db, changes: Change[]): Promise<{ ignored: number; rejected: number }> {
  const stored = (table: string, id: string, column: string): unknown =>
    db.exec(`SELECT ${column} FROM ${table} WHERE id = ?`, [id])[0]?.values?.[0]?.[0];
  const p = await pulled.prepareRecordImages(changes, stored, pulled.syncMediaGovernance(db as never));
  for (const c of p.changes) applyChange.applySyncChange(db as never, c as never);
  return { ignored: p.ignoredLegacy, rejected: p.rejected.size };
}
const altbild = (seed: number): string => url(bild(seed));
const links = (db: Db, type: string, id: string): number =>
  n(db, 'SELECT COUNT(*) FROM media_links WHERE entity_type = ? AND entity_id = ? AND deleted_at IS NULL', [type, id]);

// ════════════════════════════════════════════════════════════════════════════
// ALTFOTO-ECHO — Artikel: umgestellt (Altspalte leer, Galerie im Medienkern) → kein Rückschreiben.
// ════════════════════════════════════════════════════════════════════════════
const { cutoverLegacyGallery } = await import('../../src/stores/productStore.ts');
const { ProductMediaCutoverService, canonicalRequestHash } = await import('../../src/core/media/product-media-cutover.ts');
const { getStockMediaOrchestrator } = await import('../../src/core/media/orchestrator.ts');
const SCOPE = { tenantId: 'tenant-1', branchId: 'branch-main' };
store.set('lataif_sync_url', 'http://127.0.0.1:1'); store.set('lataif_sync_token', 'test'); // Änderungen werden erfasst

function altArtikel(db: Db, id: string, imgs: string[]): void {
  db.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, condition, quantity, purchase_price, stock_status, tax_scheme, images, attributes, created_at, updated_at)
    VALUES (?, 'branch-main', 'cat-w', 'Alt', 'Artikel', ?, 'good', 1, 100, 'in_stock', 'MARGIN', ?, '{}', ?, ?)`, [id, 'SKU-' + id, JSON.stringify(imgs), NOW, NOW]);
}
const bilder = (db: Db, id: string): string => s(db, 'SELECT images FROM products WHERE id = ?', [id]);
const jobsN = (db: Db): number => n(db, 'SELECT COUNT(*) FROM media_ingest_jobs');
const clRows = (db: Db, id: string): Array<Record<string, unknown>> =>
  rows(db, "SELECT id, data FROM sync_changelog WHERE table_name = 'products' AND record_id = ? ORDER BY id", [id]);

/** Wie v0.8.110: Umstellung immer mit `standard`, Leeren ohne Abgleich-Zeile. */
async function alteUmstellung(id: string): Promise<void> {
  const svc = new ProductMediaCutoverService({
    dbProvider: () => (globalThis as never as { __db: Db }).__db as never,
    orchestrator: await getStockMediaOrchestrator(),
    tenantId: SCOPE.tenantId, branchId: SCOPE.branchId, role: 'stock_image',
    computeRequestHash: (b: Uint8Array, sc: string) => canonicalRequestHash(b, sc, 'standard'),
    commitLegacyCleared: async (pid: string) => { (globalThis as never as { __db: Db }).__db.run(`UPDATE products SET images = '[]' WHERE id = ?`, [pid]); },
  } as never);
  await svc.ensureProductMediaCutover(id);
}

// §E1 Der Fall vom 03.11.: früher umgestellt (standard), dann Echo → heute über die ECHTE Verdrahtung umstellen
{
  const db = freshDb(); (globalThis as never as { __db: Db }).__db = db;
  const foto = altbild(101);
  altArtikel(db, 'p-e1', [foto]);
  await alteUmstellung('p-e1');
  ok(bilder(db, 'p-e1') === '[]' && links(db, 'product', 'p-e1') === 1, '§E1 Vorlauf: alte Umstellung (standard) fertig');
  db.run(`UPDATE products SET images = ? WHERE id = ?`, [JSON.stringify([foto]), 'p-e1']); // das Echo
  const j = jobsN(db); const prep = tauriState.prepareProfiles.length;
  const r = await cutoverLegacyGallery('p-e1', SCOPE);
  ok(r.action === 'resumed_and_cleared', `§E1 echte Verdrahtung stellt um (${r.action})`);
  ok(bilder(db, 'p-e1') === '[]' && links(db, 'product', 'p-e1') === 1 && jobsN(db) === j, '§E1 leer, eine Verknüpfung, kein neuer Job');
  ok(tauriState.prepareProfiles.length === prep, '§E1 kein erneuter Import (kein Vorbereiten im Bildspeicher)');
  const letzte = clRows(db, 'p-e1').pop();
  ok(!!letzte && JSON.parse(String(letzte.data)).images === '[]', '§E1 das Leeren ist als Abgleich-Zeile erfasst (Echo-Schutz)');
}

// §E2 Echo nach der Umstellung: eigene ältere Zeile mit Foto + anderes Feld → Foto bleibt weg, Feld kommt durch
{
  const db = freshDb(); (globalThis as never as { __db: Db }).__db = db;
  const foto = altbild(102);
  altArtikel(db, 'p-e2', [foto]);
  await cutoverLegacyGallery('p-e2', SCOPE);
  ok(bilder(db, 'p-e2') === '[]' && links(db, 'product', 'p-e2') === 1, '§E2 umgestellt');
  const o = objekte(db), d = dateien(db);
  const aus = await abholen(db, [chg('products', 'p-e2', 'update', { id: 'p-e2', images: JSON.stringify([foto]), notes: 'späte Notiz' })]);
  ok(bilder(db, 'p-e2') === '[]', '§E2 das Echo bettet das Foto NICHT wieder ein');
  ok(s(db, 'SELECT notes FROM products WHERE id = ?', ['p-e2']) === 'späte Notiz', '§E2 das andere Feld derselben Änderung wird übernommen');
  ok(links(db, 'product', 'p-e2') === 1 && objekte(db) === o && dateien(db) === d, '§E2 kein neues Medium, Galerie unverändert');
  ok(aus.ignored === 1 && aus.rejected === 0, `§E2 gezählt, nichts in Quarantäne (${aus.ignored}/${aus.rejected})`);
  // verzögerter Abgleich: mehrere alte Zeilen hintereinander, als insert UND update
  const aus2 = await abholen(db, [
    chg('products', 'p-e2', 'insert', { id: 'p-e2', branch_id: 'branch-main', images: [foto], name: 'Artikel' }),
    chg('products', 'p-e2', 'update', { id: 'p-e2', images: JSON.stringify([foto]), image_description: 'alt' }),
  ]);
  ok(bilder(db, 'p-e2') === '[]' && aus2.ignored === 2, '§E2 verzögerte alte Zeilen (insert + update) bleiben ohne Foto');
  // die eigene Leer-Zeile zurück: kein Fall
  const aus3 = await abholen(db, [chg('products', 'p-e2', 'update', { id: 'p-e2', images: '[]' })]);
  ok(bilder(db, 'p-e2') === '[]' && aus3.ignored === 0, '§E2 das eigene „[]"-Echo ist kein Fall');
}

// §E3 Bisheriger Vertrag bleibt: noch eingebetteter Artikel, neuer Artikel, Artikel ohne Galerie
{
  const db = freshDb(); (globalThis as never as { __db: Db }).__db = db;
  const a = altbild(103), b = altbild(104);
  altArtikel(db, 'p-e3a', [a]);                       // nie umgestellt
  const aus = await abholen(db, [chg('products', 'p-e3a', 'update', { id: 'p-e3a', images: JSON.stringify([b]) })]);
  ok(JSON.parse(bilder(db, 'p-e3a')).length === 1 && aus.ignored === 0, '§E3 noch eingebetteter Artikel: Änderung wie bisher übernommen');
  await abholen(db, [chg('products', 'p-e3n', 'insert', { id: 'p-e3n', branch_id: 'branch-main', category_id: 'cat-w', brand: 'N', name: 'Neu', sku: 'SKU-N', quantity: 1, purchase_price: 10, condition: 'good', stock_status: 'in_stock', tax_scheme: 'MARGIN', attributes: '{}', images: JSON.stringify([a]), created_at: NOW, updated_at: NOW })]);
  ok(JSON.parse(bilder(db, 'p-e3n') || '[]').length === 1, '§E3 neuer Artikel eines Rechners behält sein Foto (nichts geht verloren)');
  altArtikel(db, 'p-e3o', []);                        // ohne Foto, ohne Galerie
  await abholen(db, [chg('products', 'p-e3o', 'update', { id: 'p-e3o', images: JSON.stringify([a]) })]);
  ok(JSON.parse(bilder(db, 'p-e3o')).length === 1, '§E3 Artikel ohne Galerie: wie bisher übernommen');
}

// §E4 Veraltetes Bearbeitungsformular (geöffnet vor der Umstellung) kann nichts zurückschreiben
{
  const db = freshDb(); (globalThis as never as { __db: Db }).__db = db;
  const foto = altbild(105);
  altArtikel(db, 'p-e4', [foto]);
  await cutoverLegacyGallery('p-e4', SCOPE);           // Umstellung läuft, während das Formular offen ist
  const l = links(db, 'product', 'p-e4'); const o = objekte(db);
  const r = await useProductStore.getState().editProductWithMedia('p-e4', { notes: 'aus altem Formular' } as never,
    { srcs: [foto], resolved: undefined, status: 'legacy' } as never) as { status: string };
  ok(r.status === 'cutover_reload', `§E4 altes Formular → nur Neuladen verlangt (${r.status})`);
  ok(bilder(db, 'p-e4') === '[]' && links(db, 'product', 'p-e4') === l && objekte(db) === o, '§E4 kein eingebettetes Foto, kein Duplikat');
  const t = await useProductStore.getState().editProductTextDurably('p-e4', { notes: 'nur Text' } as never) as { status: string };
  ok(bilder(db, 'p-e4') === '[]' && s(db, 'SELECT notes FROM products WHERE id = ?', ['p-e4']) === 'nur Text', `§E4 Textbearbeitung danach: gespeichert, Foto bleibt weg (${t.status})`);
  const letzte = clRows(db, 'p-e4').pop();
  ok(!!letzte && !String(letzte.data).includes('data:image'), '§E4 die neue Abgleich-Zeile trägt kein Foto');
}

// §E6 Duplikat-Zusammenführen (`mergeIntoExisting`, erreichbar über Settings → Duplicates und den Sync-Duplikat-Dialog):
// es kopiert nur, was in der Altspalte der QUELLE steht. Eine umgestellte Quelle hat dort `[]` → kein Foto kann
// zurück. Gegenprobe: eine NIE umgestellte Quelle bringt ihr Altbild mit (zeigt, dass die Prüfung anschlägt).
{
  const db = freshDb(); (globalThis as never as { __db: Db }).__db = db;
  const inl = (id: string): boolean => clRows(db, id).some((r) => String(r.data).includes('data:image')) || bilder(db, id).includes('data:');
  // a) umgestellte Quelle → umgestelltes Ziel
  altArtikel(db, 'p-e6q', [altbild(106)]); altArtikel(db, 'p-e6z', [altbild(107)]);
  await cutoverLegacyGallery('p-e6q', SCOPE); await cutoverLegacyGallery('p-e6z', SCOPE);
  useProductStore.getState().loadProducts();
  const cl0 = n(db, 'SELECT COUNT(*) FROM sync_changelog');
  useProductStore.getState().mergeIntoExisting('p-e6q', 'p-e6z');
  ok(bilder(db, 'p-e6z') === '[]' && links(db, 'product', 'p-e6z') === 1 && !inl('p-e6z'), '§E6a umgestellt → umgestellt: Ziel bleibt ohne Altbild, eigene Galerie, Changelog ohne Foto');
  ok(n(db, 'SELECT COUNT(*) FROM products WHERE id = ?', ['p-e6q']) === 0 && n(db, 'SELECT COUNT(*) FROM sync_changelog') > cl0, '§E6a Zusammenführen selbst gelaufen (Quelle weg, erfasst)');
  // b) umgestellte Quelle → Ziel ohne Galerie: Galerie wandert, Altspalte bleibt leer
  altArtikel(db, 'p-e6r', [altbild(108)]); altArtikel(db, 'p-e6y', []);
  await cutoverLegacyGallery('p-e6r', SCOPE);
  useProductStore.getState().loadProducts();
  useProductStore.getState().mergeIntoExisting('p-e6r', 'p-e6y');
  ok(bilder(db, 'p-e6y') === '[]' && links(db, 'product', 'p-e6y') === 1 && !inl('p-e6y'), '§E6b umgestellt → ohne Galerie: Galerie übernommen, kein Altbild, Changelog ohne Foto');
  // c) Gegenprobe: nie umgestellte Quelle (Altbild noch in der Zeile) → die Prüfung schlägt an
  altArtikel(db, 'p-e6s', [altbild(109)]); altArtikel(db, 'p-e6x', []);
  useProductStore.getState().loadProducts();
  useProductStore.getState().mergeIntoExisting('p-e6s', 'p-e6x');
  ok(inl('p-e6x'), '§E6c Gegenprobe: eine noch eingebettete Quelle überträgt ihr Altbild (Prüfung ist scharf)');
}

// §E5 Verdrahtung: beide Leer-Wege erfassen die Änderung und prüfen die Datei
{
  const w = codeOf(src('src/core/storage/legacy-media-wiring.ts'));
  const p = codeOf(src('src/stores/productStore.ts'));
  ok(/trackUpdate\('products', productId, \{ images: \[\] \}\)/.test(w) && /verifyStoredMedia:/.test(w), '§E5 Speicherwartung: Leeren erfasst + Dateiprüfung');
  ok(/trackUpdate\('products', pid, \{ images: \[\] \}\)/.test(p) && /verifyStoredMedia:/.test(p), '§E5 Bearbeiten-Umstellung: Leeren erfasst + Dateiprüfung');
}

console.log(`\nALTFOTO-ECHO Artikel: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('LEGACY_PHOTO_ECHO_GUARD_PROVED');
