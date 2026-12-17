// REPAIR-MOBILE-PARITY (Owner 17.12.) — New Repair Desktop/Mobile: Watch vorgewählt, keine Item Description,
// Mobile-Artikelfelder aus REPAIR_FIELDS, Weg Telefon → Primary → Desktop, Ändern, Kategorie-Wechsel.
// Run: node test/repair-mobile-parity/repair-mobile-parity.test.ts
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    // Gestellt wird nur die IPC-Grenze zu Rust (Zwischenablage) und die echte Testdatenbank.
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

const store = new Map<string, string>([
  ['lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'user-test' })],
  ['lataif_sync_url', 'http://127.0.0.1:9/sync'],
  ['lataif_sync_token', 'test-token'],
]);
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
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX } = await import('../../src/core/bridge/command-ledger.ts');
const { resetDurabilityStateForTest } = await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { installWriteGuard } = await import('../../src/core/db/write-guard.ts');
const { SKU_SEQUENCES_DDL } = await import('../../src/core/products/sku-sequence.ts');
const { ALLOWED_MUTATIONS } = await import('../../src/core/bridge/command-registry.ts');
await import('../../src/core/bridge/read-commands.ts');
await import('../../src/core/bridge/customer-commands.ts');
await import('../../src/core/bridge/product-commands.ts');
await import('../../src/core/bridge/invoice-lifecycle-commands.ts');
await import('../../src/core/bridge/return-commands.ts');
const life = await import('../../src/core/bridge/lifecycle-commands.ts');
const cmd = await import('../../src/core/bridge/service-commands.ts');
const posting = await import('../../src/core/ledger/posting.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema } = await import('../../src/core/db/media-schema.ts');
const { useInvoiceStore } = await import('../../src/stores/invoiceStore.ts');
const { useProductStore } = await import('../../src/stores/productStore.ts');
const { useCustomerStore } = await import('../../src/stores/customerStore.ts');
const { useRepairStore } = await import('../../src/stores/repairStore.ts');
const { useSupplierStore } = await import('../../src/stores/supplierStore.ts');
const house = await import('../../src/core/repairs/repair-house.ts');
const rules = await import('../../src/core/repairs/repair-rules.ts');
const { editBaselineRevision, shouldAdoptRecord } = await import('../../src/core/data/form-sync.ts');
const { R4C_MATRIX } = await import('../uiparity/_r4c-write-matrix.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const codeOf = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const NOW = '2026-09-10T10:00:00.000Z';

interface Db {
  run(sql: string, p?: unknown[]): unknown;
  exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
}
const one = (db: Db, sql: string, p: unknown[] = []): unknown => db.exec(sql, p)[0]?.values?.[0]?.[0];
const n = (db: Db, sql: string, p: unknown[] = []): number => Number(one(db, sql, p) ?? 0);
const s = (db: Db, sql: string, p: unknown[] = []): string => String(one(db, sql, p) ?? '');
function row(db: Db, sql: string, p: unknown[] = []): Record<string, unknown> {
  const r = db.exec(sql, p)[0];
  if (!r || r.values.length === 0) return {};
  return Object.fromEntries(r.columns.map((c, i) => [c, r.values[0][i]]));
}
const all = (db: Db, sql: string, p: unknown[] = []): string => JSON.stringify(db.exec(sql, p)[0]?.values ?? []);

function realMigrations(): string[] {
  const dbSrc = src('src/core/db/database.ts');
  const start = dbSrc.indexOf('const migrations: string[] = [');
  const end = dbSrc.indexOf('\n  ];', start);
  return [...dbSrc.slice(start, end).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
}
const MIGRATIONS = realMigrations();

/** Eine Zeile anlegen, deren Pflichtspalten ohne Vorgabe sinnvoll gefüllt werden. */
function insert(db: Db, table: string, values: Record<string, unknown>): void {
  const info = db.exec(`PRAGMA table_info(${table})`)[0];
  const cols = info.values.map((v) => ({
    name: String(v[1]), type: String(v[2] ?? ''), notnull: Number(v[3]) === 1, dflt: v[4], pk: Number(v[5]) > 0,
  }));
  const data: Record<string, unknown> = { ...values };
  for (const c of cols) {
    if (!c.notnull || c.dflt !== null || c.pk || data[c.name] !== undefined) continue;
    data[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : (/_at$|date/i.test(c.name) ? NOW : '');
  }
  const names = Object.keys(data).filter((k) => cols.some((c) => c.name === k));
  db.run(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map((k) => data[k]));
}

function reload(): void {
  useProductStore.getState().loadProducts();
  useProductStore.getState().loadCategories();
  useCustomerStore.getState().loadCustomers();
  useInvoiceStore.getState().loadInvoices();
  useRepairStore.getState().loadRepairs();
  useRepairStore.getState().loadRepairLines();
  useSupplierStore.getState().loadSuppliers();
}

function freshDb(): Db {
  resetDurabilityStateForTest();
  resetTransactionHealthForTest();
  const db = new SQL.Database() as unknown as Db;
  db.run(src('src/core/db/schema.sql'));
  for (const stmt of MIGRATIONS) { try { db.run(stmt); } catch { /* schon da */ } }
  for (const stmt of A1_UPGRADE_SQL) { try { db.run(stmt); } catch { /* schon da */ } }
  db.run(COMMAND_LEDGER_DDL);
  db.run(COMMAND_LEDGER_INDEX);
  db.run(SKU_SEQUENCES_DDL);
  for (const [id, name] of [['branch-main', 'Haupt'], ['branch-other', 'Andere']]) {
    db.run('INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES (?,?,?,?,?)', [id, 'tenant-1', name, NOW, NOW]);
  }
  for (const [id, branch] of [['cat-w', 'branch-main'], ['cat-watch', 'branch-main'], ['cat-foreign', 'branch-other']]) {
    db.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES (?,?,?,'w','#000',?,?)",
      [id, branch, id, NOW, NOW]);
  }
  for (const [id, first, branch] of [['cust-1', 'Ali', 'branch-main'], ['cust-2', 'Nora', 'branch-main'], ['cust-x', 'Fremd', 'branch-other']]) {
    db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level,
        preferences, customer_type, sales_stage, created_at, updated_at)
      VALUES (?,?,?,'Hassan','BH','en',0,'[]','collector','active',?,?)`, [id, branch, first, NOW, NOW]);
  }
  for (const [id, branch] of [['sup-1', 'branch-main'], ['sup-other', 'branch-other']]) {
    db.run('INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES (?,?,?,1,?,?)',
      [id, branch, 'Werkstatt ' + id, NOW, NOW]);
  }
  for (const [id, branch, st] of [['emp-1', 'branch-main', 'active'], ['emp-gone', 'branch-main', 'inactive'], ['emp-x', 'branch-other', 'active']]) {
    insert(db, 'employees', { id, branch_id: branch, name: 'M ' + id, employment_status: st, created_at: NOW, updated_at: NOW });
  }
  applyMediaSchema(db as never);
  setTestDatabase(db as never);
  installWriteGuard(db as never);
  for (const [id, branch, source, stock] of [
    ['p1', 'branch-main', 'OWN', 'in_stock'], ['p2', 'branch-main', 'OWN', 'in_stock'],
    ['p-cons', 'branch-main', 'CONSIGNMENT', 'consignment'], ['p-foreign', 'branch-other', 'OWN', 'in_stock'],
    ['svc-repair-branch-main', 'branch-main', 'OWN', 'in_stock'],
  ]) {
    db.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition,
        scope_of_delivery, purchase_price, purchase_currency, planned_sale_price, stock_status,
        tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
      VALUES (?,?,'cat-w','Rolex',?,?,1,'Pre-Owned','[]',100,'BHD',150,?,'VAT_10',0,'[]','{}',?,?,?)`,
    [id, branch, 'M ' + id, 'SKU-' + id, stock, source, NOW, NOW]);
    // Der Service-Artikel der Reparaturrechnung hat — wie im Haus — keine Lose.
    if (id.startsWith('svc-repair-')) continue;
    db.run(`INSERT INTO stock_lots (id, branch_id, product_id, unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
      VALUES (?,?,?,100,1,1,'ACTIVE',?,?)`, ['lot-' + id, branch, id, NOW, NOW]);
  }
  reload();
  tauriState.reset();
  return db;
}

const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
const ACTOR = { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN' };
const OWNER = { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test' };
const identity = (x: string, op: string, hash = 'h' + x) => ({ commandId: ID(x), ...ACTOR, op, payloadHash: hash });
const deps = (db: Db) => ({
  db: db as never,
  begin: posting.beginLedgerTransaction,
  commit: posting.commitLedgerTransaction,
  rollback: posting.rollbackLedgerTransaction,
  durableSave: async () => {},
  now: () => NOW,
});
const val = <T>(o: unknown): T => (o as { value: T }).value;
const code = (o: unknown): string => (o as { code?: string }).code ?? '';
const frozen = (o: unknown): boolean => (o as { frozen?: boolean }).frozen === true;
const rev = (db: Db, id: string): number => n(db, 'SELECT revision FROM repairs WHERE id = ?', [id]);

const bild = (seed: number): Uint8Array => Uint8Array.from({ length: 64 }, (_, i) => (seed * 37 + i * 11) & 0xff);
const alsDataUrl = (b: Uint8Array): string => `data:image/jpeg;base64,${Buffer.from(b).toString('base64')}`;
const ablegen = async (urls: string[]): Promise<string[]> =>
  urls.map((u) => stageForTest(Uint8Array.from(Buffer.from(u.split(',')[1], 'base64')), OWNER));

/** Die fachlich relevanten Spalten einer Reparatur — ohne Kennung, Nummern und Zeitpunkte. */
const COLS = [
  'repair_scope', 'customer_id', 'product_id', 'lot_id', 'item_category_id', 'item_attributes', 'tax_scheme',
  'item_brand', 'item_model', 'item_reference', 'item_serial', 'item_description', 'issue_description',
  'diagnosis', 'repair_type', 'external_vendor', 'workshop_supplier_id', 'estimated_cost', 'actual_cost',
  'internal_cost', 'charge_to_customer', 'margin', 'status', 'estimated_ready', 'notes', 'images', 'staff_id',
  'customer_paid_from', 'customer_card_brand', 'internal_paid_from', 'customer_paid_amount',
  'customer_payment_status', 'customer_payment_method',
].join(', ');
/** MEDIA-REPAIR — die Galerie einer Reparatur: Medienkennungen in ihrer Reihenfolge. */
const galerie = (db: Db, id: string): string[] =>
  (db.exec("SELECT media_id FROM media_links WHERE entity_type = 'repair' AND entity_id = ? AND deleted_at IS NULL ORDER BY sort_order", [id])[0]?.values ?? [])
    .map((v) => String(v[0]));
/** Die Bytes hinter einem Medium — fuer den Beweis, dass genau DIESES Foto haengt. */
const medienHash = (db: Db, mediaId: string): string =>
  String(db.exec(`SELECT g.stored_blob_hash FROM media_objects o
     JOIN media_blobs b ON b.tenant_id = o.tenant_id AND b.blob_id = o.master_blob_id
     JOIN media_blob_generations g ON g.tenant_id = b.tenant_id AND g.blob_id = b.blob_id AND g.generation_no = b.current_generation_no
    WHERE o.media_id = ?`, [mediaId])[0]?.values?.[0]?.[0] ?? '');

const bildDerReparatur = (db: Db, id: string) => ({
  galerie: JSON.stringify(galerie(db, id).map((m) => medienHash(db, m))),
  zeile: row(db, `SELECT ${COLS} FROM repairs WHERE id = ?`, [id]),
  arbeit: all(db, 'SELECT position, supplier_id, work_type, cost_amount, status FROM repair_lines WHERE repair_id = ? ORDER BY position', [id]),
  nummer: s(db, 'SELECT repair_number FROM repairs WHERE id = ?', [id]),
});
const buchungen = (db: Db): string =>
  all(db, 'SELECT account, direction, ROUND(SUM(amount), 3) FROM ledger_entries GROUP BY account, direction ORDER BY account, direction');
const kartengebuehren = (db: Db): string =>
  all(db, "SELECT category, status, ROUND(amount, 3) FROM expenses WHERE related_module = 'repair' ORDER BY category, status, amount");
const unterschiede = (a: Record<string, unknown>, b: Record<string, unknown>): string[] =>
  Object.keys({ ...a, ...b }).filter((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null))
    .map((k) => `${k}: ${JSON.stringify(a[k])} vs ${JSON.stringify(b[k])}`);


// Die Rümpfe genau so, wie die Handy-Datei sie baut.
const sb: Record<string, unknown> = {};
new Function('self', src('src-tauri/src/sync/mobile_repair_commands.js'))(sb);
const MR = sb.MobileRepair as {
  createBody(form: Record<string, unknown>, ids?: string[]): Record<string, unknown>;
  editBody(repair: Record<string, unknown>, form: Record<string, unknown>, plan?: unknown): Record<string, unknown>;
  applyAiSuggestions(form: Record<string, unknown>, s: unknown, cats?: unknown): number;
};

// ── REPAIR-MOBILE-PARITY (Owner 17.12.) ─────────────────────────────────────────────────────────
const schema = JSON.parse(src('src-tauri/src/sync/mobile_field_schema.json')) as { repairFields: Record<string, Array<{ key: string }>> };
const { buildRepairMobileFields } = await import('../../src/core/mobile/mobile-field-schema.ts');
const { REPAIR_FIELDS } = await import('../../src/core/models/repair-fields.ts');
const watchKeys = (schema.repairFields['cat-watch'] || []).map((f) => f.key);
ok(['dial', 'bezel', 'material', 'karat_color', 'case_diameter_mm', 'strap_type', 'year'].every((k) => watchKeys.includes(k)),
  `§S Mobile-Schema Watch: Dial, Bezel, Material … (${watchKeys.join(',')})`);
ok(JSON.stringify(schema.repairFields) === JSON.stringify(buildRepairMobileFields()), '§S Mobile-Felder = REPAIR_FIELDS (eine Definition, kein Drift)');
ok(Object.entries(REPAIR_FIELDS).every(([cat, defs]) => defs.filter((d) => !d.coreField && d.type !== 'stones' && d.key !== 'diamond_weight')
  .every((d) => (schema.repairFields[cat] || []).some((m) => m.key === d.key))), '§S jede Kategorie: alle flachen Desktop-Felder auch am Telefon');

const ui = src('src-tauri/src/sync/mobile_repair_ui.js'), html = src('src-tauri/src/sync/mobile_repair.html'), list = src('src/pages/repairs/RepairList.tsx');
ok(!html.includes('rpItemDescription') && !list.includes('ITEM DESCRIPTION (OPTIONAL)'), '§D „Item Description" aus New Repair (Desktop + Mobile) entfernt');
ok(/const DEFAULT_REPAIR_CATEGORY = 'cat-watch'/.test(list) && (list.match(/itemCategoryId: DEFAULT_REPAIR_CATEGORY/g) || []).length === 2
  && /RP_DEFAULT_CATEGORY = 'cat-watch'/.test(ui) && /\$\('rpCategory'\)\.value = RP_DEFAULT_CATEGORY/.test(ui), '§K Watch vorgewählt (Desktop Start + openNew, Mobile neu)');

{
  const db = freshDb();
  // 1) Anlegen am Telefon mit Watch-Merkmalen → Primary speichert in item_attributes → Desktop-Store liest sie.
  const attrs = { dial: 'Black', bezel: 'Ceramic', material: 'Solid Gold', karat_color: '18K Yellow', case_diameter_mm: 41, year: '' };
  const body = MR.createBody({ customerId: 'cust-1', issueDescription: 'Glas', receivedAt: '2026-09-10', itemCategoryId: 'cat-watch',
    itemBrand: 'Rolex', itemModel: 'Daytona', itemAttributes: attrs });
  ok(!('itemDescription' in body) && JSON.stringify(body.itemAttributes) === JSON.stringify({ dial: 'Black', bezel: 'Ceramic', material: 'Solid Gold', karat_color: '18K Yellow', case_diameter_mm: 41 }),
    `§M Rumpf: Merkmale ohne leere Werte, keine Beschreibung (${JSON.stringify(body.itemAttributes)})`);
  const out = await cmd.runRepairCreate(deps(db), identity('911', 'repairs.create'), body);
  const rid = String((out as { value?: { repairId?: string } }).value?.repairId ?? '');
  const gespeichert = JSON.parse(s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [rid]) || '{}');
  ok((out as { kind: string }).kind === 'ok' && gespeichert.dial === 'Black' && gespeichert.bezel === 'Ceramic' && gespeichert.material === 'Solid Gold' && gespeichert.case_diameter_mm === 41,
    `§M→P Primary speichert Dial/Bezel/Material/Durchmesser (${code(out)} ${JSON.stringify(gespeichert)})`);
  useRepairStore.getState().loadRepairs();
  const amRechner = useRepairStore.getState().repairs.find((r) => r.id === rid);
  ok(amRechner?.itemCategoryId === 'cat-watch' && amRechner?.itemAttributes?.dial === 'Black' && amRechner?.itemAttributes?.karat_color === '18K Yellow',
    '§P→D Desktop-Store liest dieselben Merkmale (Repair-Detail zeigt sie über REPAIR_FIELDS)');

  // Pflichtfelder gelten auch vom Telefon (Watch: Brand + Model) — wie am Rechner.
  const ohneMarke = await cmd.runRepairCreate(deps(db), identity('912', 'repairs.create'),
    MR.createBody({ customerId: 'cust-1', issueDescription: 'x', receivedAt: '2026-09-10', itemCategoryId: 'cat-watch', itemAttributes: { dial: 'Blue' } }));
  ok((ohneMarke as { kind: string }).kind !== 'ok', `§M Watch ohne Brand/Model: abgewiesen wie am Rechner (${code(ohneMarke)})`);

  // 2) Ändern: nur Dial geändert; ein am Telefon nicht gezeigtes Merkmal (Altbestand) bleibt — die Maske mischt über das Gelesene.
  db.run('UPDATE repairs SET item_description = ?, item_attributes = ? WHERE id = ?', ['Alte Beschreibung', JSON.stringify({ ...gespeichert, legacy_note: 'bleibt' }), rid]);
  useRepairStore.getState().loadRepairs();
  const gelesen = { id: rid, revision: rev(db, rid), itemCategoryId: 'cat-watch', issueDescription: 'Glas', itemDescription: 'Alte Beschreibung',
    itemAttributes: { ...gespeichert, legacy_note: 'bleibt' } };
  const neu = { ...gelesen.itemAttributes, dial: 'White' };
  const eb = MR.editBody(gelesen, { itemCategoryId: 'cat-watch', issueDescription: 'Glas', itemAttributes: neu });
  const up = await cmd.runRepairUpdate(deps(db), identity('913', 'repairs.update'), eb);
  const nach = JSON.parse(s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [rid]) || '{}');
  ok((up as { kind: string }).kind === 'ok' && nach.dial === 'White' && nach.bezel === 'Ceramic' && nach.legacy_note === 'bleibt'
    && s(db, 'SELECT item_description FROM repairs WHERE id = ?', [rid]) === 'Alte Beschreibung' && !('itemDescription' in eb),
    `§E Ändern: Dial geändert, Rest + Altmerkmal + gespeicherte Beschreibung bleiben (${code(up)} ${JSON.stringify(nach)})`);
  const gleich = MR.editBody({ ...gelesen, revision: rev(db, rid), itemAttributes: nach }, { itemCategoryId: 'cat-watch', issueDescription: 'Glas', itemAttributes: { ...nach } });
  ok(!('itemAttributes' in gleich), '§E unveränderte Merkmale reisen nicht');

  // 3) Kategorie-Wechsel am Telefon: neue Kategorie, Merkmale der alten fallen weg (wie am Rechner) — reist als {}.
  const wechsel = MR.editBody({ ...gelesen, revision: rev(db, rid), itemAttributes: nach }, { itemCategoryId: 'cat-w', issueDescription: 'Glas', itemAttributes: {} });
  const w = await cmd.runRepairUpdate(deps(db), identity('914', 'repairs.update'), wechsel);
  ok((w as { kind: string }).kind === 'ok' && JSON.stringify(wechsel.itemAttributes) === '{}'
    && s(db, 'SELECT item_category_id FROM repairs WHERE id = ?', [rid]) === 'cat-w' && s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [rid]) === '{}',
    `§K Kategorie-Wechsel: gespeichert, alte Merkmale geleert (${code(w)} ${s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [rid])})`);
}

// ── Nachweise (Owner 17.12.): Übertragungsweg, Steindaten/Altmerkmale beim Mobile Edit, Kategorie-Wechsel ──
{
  const page = src('src-tauri/src/sync/mobile_page.rs'), mod = src('src-tauri/src/sync/mod.rs'), rs = src('src-tauri/src/sync/mobile_field_schema.rs');
  const schemaStruct = rs.slice(rs.indexOf('struct SchemaFile') - 80, rs.indexOf('struct SchemaFile') + 200);
  ok(page.includes('window.__MOBILE_FIELD_SCHEMA__ = "##, include_str!("mobile_field_schema.json")') && /Html\(mobile_page::MOBILE_HTML\)/.test(mod)
    && /pub const MOBILE_HTML: &str = concat!\(/.test(page) && /const SCHEMA = \(window\.__MOBILE_FIELD_SCHEMA__/.test(page),
    '§T Übertragung: JSON wörtlich in die Seite (concat!/include_str!), unverändert ausgeliefert — Rust parst auf diesem Weg nichts');
  ok(!schemaStruct.includes('deny_unknown_fields'), '§T Rust-Validator (SchemaFile) verwirft unbekannte Schlüssel nicht (kein deny_unknown_fields)');
  const ui2 = src('src-tauri/src/sync/mobile_repair_ui.js');
  ok(!/rpAttrsGesperrt|data-rp-attrs-locked/.test(ui2) && !ui2.includes("'stones'") && !watchKeys.includes('stones')
    && !(schema.repairFields['cat-gold-jewelry'] || []).some((f) => f.key === 'stones' || f.key === 'diamond_weight'),
    '§ST Telefon: Steinliste wird nicht zur Bearbeitung angeboten (kein Feld), keine Sperre mehr nötig');

  const db = freshDb();
  db.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-gold-jewelry','branch-main','Gold','g','#000',?,?)", [NOW, NOW]);
  reload();
  const attrsOf = (id: string) => JSON.parse(s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [id]) || '{}');
  const versuch = async (f: () => Promise<unknown>): Promise<{ kind: string; code?: string }> => {
    try { return await f() as { kind: string }; } catch (e) { return { kind: 'rejected', code: (e as { code?: string }).code }; }
  };
  const steine = [{ type: 'diamond', qty: 3, carat: 0.8 }, { type: 'emerald', qty: 1, carat: 0.45 }];

  // 1) Anlegen mit Steinliste (dieselbe Regel am Primary wie am zweiten Rechner: der Auftrag läuft durch dieselbe Anlage).
  const out = await versuch(() => cmd.runRepairCreate(deps(db), identity('921', 'repairs.create'), {
    customerId: 'cust-1', issueDescription: 'Kette', receivedAt: '2026-09-10', itemCategoryId: 'cat-gold-jewelry',
    itemAttributes: { item_type: 'Necklace', karat: '18K Yellow', stones: steine } }));
  const rid = String((out as { value?: { repairId?: string } }).value?.repairId ?? '');
  const a1 = attrsOf(rid);
  ok(out.kind === 'ok' && Array.isArray(a1.stones) && a1.stones.length === 2 && a1.stones[0].type === 'diamond' && a1.stones[0].qty === 3,
    `§S1 Anlegen Gold-Diamond mit Steinliste: gespeichert (${out.code ?? out.kind} ${JSON.stringify(a1)})`);
  ok(rules.normalizeRepairCreate({ repairScope: 'CUSTOMER', customerId: 'cust-1', issueDescription: 'x', itemCategoryId: 'cat-gold-jewelry',
    itemAttributes: { item_type: 'Ring', stones: steine } } as never).itemAttributes.stones !== undefined, '§S1 Desktop-Anlage (dieselbe Regel des Hauses) nimmt die Steinliste an');
  // Erneut öffnen: der Desktop-Store liest dieselbe Liste.
  useRepairStore.getState().loadRepairs();
  const offen = useRepairStore.getState().repairs.find((r) => r.id === rid);
  ok(JSON.stringify((offen?.itemAttributes as Record<string, unknown> | undefined)?.stones) === JSON.stringify(a1.stones), '§S2 erneut geöffnet: Steinliste unverändert gelesen');

  // 2) Bearbeiten am Rechner (Steine ändern) — derselbe Weg wie am Primary und als Auftrag vom zweiten Rechner.
  const neueSteine = [{ type: 'diamond', qty: 5, carat: 1.1 }];
  const g0 = { id: rid, revision: rev(db, rid), itemCategoryId: 'cat-gold-jewelry', issueDescription: 'Kette', itemAttributes: a1 };
  const ed = await versuch(() => cmd.runRepairUpdate(deps(db), identity('922', 'repairs.update'),
    { id: rid, expectedRevision: g0.revision, itemCategoryId: 'cat-gold-jewelry', itemAttributes: { ...a1, stones: neueSteine } }));
  const a2 = attrsOf(rid);
  ok(ed.kind === 'ok' && a2.stones.length === 1 && a2.stones[0].qty === 5 && a2.item_type === 'Necklace', `§S3 Bearbeiten: Steine geändert, Rest bleibt (${ed.code ?? ed.kind} ${JSON.stringify(a2)})`);

  // 3) Mobile Edit: anderes Feld UND ein flaches Merkmal ändern — die Steinliste reist unverändert aus dem Gelesenen mit.
  db.run('UPDATE repairs SET item_attributes = ? WHERE id = ?', [JSON.stringify({ ...a2, alt_merkmal: 'x' }), rid]);
  const g1 = { id: rid, revision: rev(db, rid), itemCategoryId: 'cat-gold-jewelry', issueDescription: 'Kette', itemAttributes: { ...a2, alt_merkmal: 'x' } };
  const eb = MR.editBody(g1, { itemCategoryId: 'cat-gold-jewelry', issueDescription: 'Kette gerissen', itemAttributes: { ...g1.itemAttributes, karat: '21K Yellow' } });
  const mo = await versuch(() => cmd.runRepairUpdate(deps(db), identity('923', 'repairs.update'), eb));
  const a3 = attrsOf(rid);
  ok(mo.kind === 'ok' && JSON.stringify(a3.stones) === JSON.stringify(a2.stones) && a3.karat === '21K Yellow' && a3.alt_merkmal === 'x'
    && s(db, 'SELECT issue_description FROM repairs WHERE id = ?', [rid]) === 'Kette gerissen',
    `§S4 Mobile Edit: Karat + Problem geändert, Steinliste + Altmerkmal unverändert (${mo.code ?? mo.kind} ${JSON.stringify(a3)})`);
  const nurText = MR.editBody({ ...g1, revision: rev(db, rid), itemAttributes: a3, issueDescription: 'Kette gerissen' }, { itemCategoryId: 'cat-gold-jewelry', issueDescription: 'Kette gerissen, Öse', itemAttributes: { ...a3 } });
  const mo2 = await versuch(() => cmd.runRepairUpdate(deps(db), identity('926', 'repairs.update'), nurText));
  ok(mo2.kind === 'ok' && !('itemAttributes' in nurText) && JSON.stringify(attrsOf(rid).stones) === JSON.stringify(a2.stones),
    `§S4 Mobile Edit nur Text: keine Merkmale im Rumpf, Steine unverändert (${mo2.code ?? mo2.kind})`);

  // 4) Ungültige Steindaten und andere nicht flache Merkmale: abgewiesen, nichts geändert.
  const vorher = s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [rid]);
  const r1 = rev(db, rid);
  const bad1 = await versuch(() => cmd.runRepairUpdate(deps(db), identity('927', 'repairs.update'),
    { id: rid, expectedRevision: r1, itemAttributes: { ...a3, stones: [{ type: 'diamond', qty: -2 }] } }));
  const bad2 = await versuch(() => cmd.runRepairUpdate(deps(db), identity('928', 'repairs.update'),
    { id: rid, expectedRevision: r1, itemAttributes: { ...a3, extra: [1, 2] } }));
  const bad3 = await versuch(() => cmd.runRepairCreate(deps(db), identity('929', 'repairs.create'), {
    customerId: 'cust-1', issueDescription: 'x', receivedAt: '2026-09-10', itemCategoryId: 'cat-gold-jewelry', itemAttributes: { item_type: 'Ring', stones: 'drei Diamanten' } }));
  ok(bad1.code === 'STONES_INVALID' && bad2.code === 'INVALID_PAYLOAD' && bad3.code === 'STONES_INVALID' && s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [rid]) === vorher,
    `§S5 ungültige Steinzeile / anderes nicht flaches Merkmal / Steine als Text: abgewiesen, nichts geändert (${bad1.code} ${bad2.code} ${bad3.code})`);

  // 5) Kategorie-Wechsel: Steine bei einer Kategorie ohne Steinliste sind unzulässig; die Maske beginnt leer → nur neue Merkmale.
  const rest = await versuch(() => cmd.runRepairUpdate(deps(db), identity('930', 'repairs.update'),
    { id: rid, expectedRevision: rev(db, rid), itemCategoryId: 'cat-watch', itemBrand: 'Rolex', itemModel: 'GMT', itemAttributes: { stones: a3.stones } }));
  const rStand = rev(db, rid);
  const w = MR.editBody({ ...g1, revision: rStand, itemAttributes: attrsOf(rid), issueDescription: 'Kette gerissen, Öse' },
    { itemCategoryId: 'cat-watch', issueDescription: 'Kette gerissen, Öse', itemBrand: 'Rolex', itemModel: 'GMT', itemAttributes: { dial: 'Blue', material: 'Steel' } });
  const wo = await versuch(() => cmd.runRepairUpdate(deps(db), identity('924', 'repairs.update'), w));
  ok(rest.code === 'STONES_INVALID' && wo.kind === 'ok' && s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [rid]) === JSON.stringify({ dial: 'Blue', material: 'Steel' }),
    `§K Kategorie-Wechsel Gold → Watch: Steine dort abgewiesen (${rest.code}); Wechsel speichert nur Dial/Material (${wo.code ?? wo.kind} ${s(db, 'SELECT item_attributes FROM repairs WHERE id = ?', [rid])})`);
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — repair mobile parity: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
