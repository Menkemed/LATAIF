// ════════════════════════════════════════════════════════════════════════════
// PARTNER-INTEGRATION 3 (17.12.2026) — Partnerzahlung beim Anlegen des Einkaufs. Harness aus partner-direct-purchase.test.ts.
// Run: npx tsx test/partner-items/partner-purchase-create-payment.test.ts
/* eslint-disable @typescript-eslint/no-unused-vars -- übernommener Harness (nicht jeder Helfer wird hier gebraucht). */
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
const { tauriState } = await import('../bridge/_tauri-shim.ts');
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX } = await import('../../src/core/bridge/command-ledger.ts');
const { resetDurabilityStateForTest } = await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { installWriteGuard } = await import('../../src/core/db/write-guard.ts');
const { SKU_SEQUENCES_DDL } = await import('../../src/core/products/sku-sequence.ts');
const posting = await import('../../src/core/ledger/posting.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema } = await import('../../src/core/db/media-schema.ts');
await import('../../src/core/automation/automation-handlers.ts');
const { useInvoiceStore } = await import('../../src/stores/invoiceStore.ts');
const { useProductStore } = await import('../../src/stores/productStore.ts');
const { useCustomerStore } = await import('../../src/stores/customerStore.ts');
const { useSupplierStore } = await import('../../src/stores/supplierStore.ts');
const { usePurchaseStore, loadPurchasesFor } = await import('../../src/stores/purchaseStore.ts');
const { usePartnerStore, loadPartnersFor } = await import('../../src/stores/partnerStore.ts');
const { useAuthStore } = await import('../../src/stores/authStore.ts');
const { bankTransactionsFor } = await import('../../src/stores/bankingStore.ts');
const purchaseHouse = await import('../../src/core/purchases/purchase-house.ts');
const purchaseRules = await import('../../src/core/purchases/purchase-create.ts');
const cmd = await import('../../src/core/bridge/commercial-commands.ts');
const rules = await import('../../src/core/partners/item-participation.ts');
const house = await import('../../src/core/partners/item-participation-house.ts');
const save = await import('../../src/core/partners/item-participation-save.ts');
const { reconciliationSnapshotFor } = await import('../../src/core/reports/reconciliation-snapshot.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const S = (v: unknown): string => JSON.stringify(v);
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const NOW = '2026-09-26T10:00:00.000Z';

interface Db {
  run(sql: string, p?: unknown[]): unknown;
  exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
}
const one = (db: Db, sql: string, p: unknown[] = []): unknown => db.exec(sql, p)[0]?.values?.[0]?.[0];
const n = (db: Db, sql: string, p: unknown[] = []): number => Number(one(db, sql, p) ?? 0);
const s = (db: Db, sql: string, p: unknown[] = []): string => String(one(db, sql, p) ?? '');

function realMigrations(): string[] {
  const dbSrc = src('src/core/db/database.ts');
  const start = dbSrc.indexOf('const migrations: string[] = [');
  const end = dbSrc.indexOf('\n  ];', start);
  return [...dbSrc.slice(start, end).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
}
const MIGRATIONS = realMigrations();

function reload(): void {
  useProductStore.getState().loadProducts();
  useCustomerStore.getState().loadCustomers();
  useSupplierStore.getState().loadSuppliers();
  useInvoiceStore.getState().loadInvoices();
  usePurchaseStore.getState().loadPurchases();
  usePartnerStore.getState().loadPartners();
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
  db.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
  db.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-w','branch-main','Watch','w','#000',?,?)", [NOW, NOW]);
  db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level,
      preferences, customer_type, sales_stage, created_at, updated_at)
    VALUES ('cust-1','branch-main','Ali','Hassan','BH','en',0,'[]','collector','active',?,?)`, [NOW, NOW]);
  db.run("INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES ('sup-1','branch-main','Lieferant',1,?,?)", [NOW, NOW]);
  for (const [id, name, active] of [['pa-b', 'Bashir', 1], ['pa-c', 'Chalid', 1], ['pa-off', 'Old Partner', 0]] as Array<[string, string, number]>) {
    db.run(`INSERT INTO partners (id, branch_id, name, share_percentage, active, created_at, updated_at)
      VALUES (?, 'branch-main', ?, 0, ?, ?, ?)`, [id, name, active, NOW, NOW]);
  }
  for (const pid of ['pw1', 'pw2', 'pw3', 'pw4', 'pw5']) {
    db.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition,
        scope_of_delivery, purchase_price, purchase_currency, planned_sale_price, stock_status,
        tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
      VALUES (?,'branch-main','cat-w','Rolex',?,?,0,'Pre-Owned','[]',0,'BHD',1300,'sold','ZERO',0,'[]','{}','OWN',?,?)`,
    [pid, 'Sub ' + pid, 'SKU-' + pid, NOW, NOW]);
  }
  applyMediaSchema(db as never);
  setTestDatabase(db as never);
  installWriteGuard(db as never);
  reload();
  tauriState.reset();
  return db;
}
useAuthStore.setState({ session: { userId: 'user-test', branchId: 'branch-main', role: 'ADMIN' } as never });

function imHaus<T>(fn: () => T): T {
  posting.beginLedgerTransaction();
  try { const out = fn(); posting.commitLedgerTransaction(); return out; }
  catch (e) { posting.rollbackLedgerTransaction(); throw e; }
}
async function code(p: () => unknown): Promise<string> {
  try { await p(); return ''; } catch (e) { return String((e as { code?: unknown }).code ?? 'THROWN:' + String(e)); }
}
const CTX = { branchId: 'branch-main', userId: 'user-test', now: NOW };
type PI = import('../../src/core/purchases/purchase-create.ts').PurchaseCreateInput;
const EINKAUF = (lines: PI['lines'], pay = 0): PI => ({
  supplierId: 'sup-1', purchaseDate: '2026-09-20', taxScheme: 'ZERO', lines,
  paymentAmount: pay, paymentMethod: 'bank', notes: '', staffId: '',
});
const ZEILE = (productId: string, price = 1000, partnerShares?: Array<{ partnerId: string; sharePct: number }>, qty = 1): PI['lines'][number] => ({
  mode: 'existing', productId, brand: 'Rolex', name: 'Sub ' + productId, sku: 'SKU-' + productId, categoryId: 'cat-w',
  quantity: qty, unitPrice: price, ...(partnerShares ? { partnerShares } : {}),
});
const lineOf = (db: Db, purchaseId: string, productId: string): string =>
  s(db, 'SELECT id FROM purchase_lines WHERE purchase_id = ? AND product_id = ?', [purchaseId, productId]);
const lotOf = (db: Db, purchaseLineId: string): string => s(db, 'SELECT id FROM stock_lots WHERE purchase_line_id = ?', [purchaseLineId]);
const open = (lineId: string, partnerId = 'pa-b'): number => house.partnerItemOpen(lineId, partnerId, 'branch-main');
const bal = (account: string): number => {
  const db = DB;
  return n(db, `SELECT COALESCE(SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END), 0) FROM ledger_entries WHERE account = ?`, [account]);
};
const move = (lineId: string, kind: 'CONTRIBUTION' | 'PAYOUT', amount: number, partnerId = 'pa-b', method: 'cash' | 'bank' | 'benefit' = 'bank') =>
  save.recordItemMovementOnPrimary({ purchaseLineId: lineId, partnerId, kind, amount, method, date: '2026-09-21' });

const registry = await import('../../src/core/bridge/command-registry.ts');
const DB = freshDb();
for (let i = 6; i <= 30; i++) {
  const pid = 'pw' + i;
  DB.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition,
      scope_of_delivery, purchase_price, purchase_currency, planned_sale_price, stock_status,
      tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
    VALUES (?,'branch-main','cat-w','Rolex',?,?,0,'Pre-Owned','[]',0,'BHD',1300,'sold','ZERO',0,'[]','{}','OWN',?,?)`,
  [pid, 'Sub ' + pid, 'SKU-' + pid, NOW, NOW]);
}
reload();
type Shares = Array<{ partnerId: string; sharePct: number }>;
const kauf = async (pid: string, price: number, shares: Shares | undefined, qty = 1, pay = 0) => {
  const id = (await purchaseHouse.createPurchaseOnPrimary(EINKAUF([ZEILE(pid, price, shares, qty)], pay))).id;
  return { id, line: lineOf(DB, id, pid) };
};
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const saldo = (account: string, cp?: string): number => r3(n(DB,
  `SELECT COALESCE(SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END), 0) FROM ledger_entries WHERE account = ?${cp ? ' AND counterparty_id = ?' : ''}`,
  cp ? [account, cp] : [account]));
const geld = (): number => r3(-(saldo('CASH') + saldo('BANK') + saldo('BENEFIT')));
const ausgeglichen = (): boolean => n(DB, "SELECT ROUND(COALESCE(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END),0), 3) FROM ledger_entries") === 0;
const gap = (account: string): number => {
  const row = reconciliationSnapshotFor({ branchId: 'branch-main' } as never).rows.find((x) => x.account === account);
  return row ? r3(Number(row.ledger) - Number(row.domain)) : NaN;
};
const view = (line: string, partnerId = 'pa-b') => house.partnerItemsOverview('branch-main', partnerId)[0]?.items.find((i) => i.purchaseLineId === line);

// ═════════════════════════════════════════════════════════════════
// PARTNER-INTEGRATION 3 (17.12.2026) — Partnerzahlung beim Anlegen des Einkaufs: Not paid yet / Paid to LATAIF /
// Paid directly to supplier, je Zeile eindeutig, in DERSELBEN Transaktion über die bestehende Partnerbewegung.
// ═════════════════════════════════════════════════════════════════
type PP = { partnerId: string; to: 'LATAIF' | 'SUPPLIER'; method?: 'cash' | 'bank' | 'benefit'; amount: number; date: string };
const PB50 = [{ partnerId: 'pa-b', sharePct: 50 }];
const Z = (pid: string, price: number, shares: Shares | undefined, pays?: PP[]): PI['lines'][number] =>
  ({ ...ZEILE(pid, price, shares), ...(pays ? { partnerPayments: pays } : {}) });
const anlegen = async (lines: PI['lines'], pay = 0) => (await purchaseHouse.createPurchaseOnPrimary(EINKAUF(lines, pay))).id;
const zaehle = (sql: string, p: unknown[] = []) => n(DB, sql, p);
const D = '2026-09-21';
DB.run(`INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main','accounting.opening_date','2026-01-01','system',?)`, [NOW]);

// P1 Not paid yet (Standard): nichts gebucht, Partner schuldet seinen Anteil — wie bisher.
{
  const id = await anlegen([Z('pw6', 1000, PB50)]);
  const line = lineOf(DB, id, 'pw6');
  ok(zaehle('SELECT COUNT(*) FROM item_partner_movements WHERE purchase_line_id = ?', [line]) === 0 && open(line) === -500,
    `P1 Not paid yet: keine Bewegung, Partner schuldet 500 (${open(line)})`);
}

// P2 Paid to LATAIF (bank) 500 = Anteil: CONTRIBUTION bank, Saldo 0, Geld +500 bei LATAIF, Lieferant unverändert offen.
{
  const g0 = geld();
  const id = await anlegen([Z('pw7', 1000, PB50, [{ partnerId: 'pa-b', to: 'LATAIF', method: 'bank', amount: 500, date: D }])]);
  const line = lineOf(DB, id, 'pw7');
  const m = DB.exec("SELECT kind, method, amount, occurred_at FROM item_partner_movements WHERE purchase_line_id = ?", [line])[0]?.values ?? [];
  ok(m.length === 1 && m[0][0] === 'CONTRIBUTION' && m[0][1] === 'bank' && Number(m[0][2]) === 500 && String(m[0][3]).startsWith(D),
    `P2 eine Einlage bank 500 am Zahlungstag (${S(m)})`);
  ok(open(line) === 0 && r3(geld() - g0) === 500, `P2 Saldo 0, Geld +500 (${open(line)} / ${r3(geld() - g0)})`);
  ok(r3(n(DB, 'SELECT remaining_amount FROM purchases WHERE id = ?', [id])) === 1000, 'P2 Lieferant bleibt offen 1000 (getrennte Lieferantenabrechnung)');
  ok(view(line)?.contributed === 500 && view(line)?.open === 0, 'P2 Partnerseite zeigt dieselben Werte');
}

// P3 Paid to LATAIF mehr als Anteil (700 von 1000, 50 %): Guthaben +200 (Vorfinanzierung, P2-Regel).
{
  const id = await anlegen([Z('pw8', 1000, PB50, [{ partnerId: 'pa-b', to: 'LATAIF', method: 'cash', amount: 700, date: D }])]);
  const line = lineOf(DB, id, 'pw8');
  ok(open(line) === 200, `P3 Überzahlung = Partnerguthaben +200 (${open(line)})`);
  const e = await code(() => anlegen([Z('pw9', 1000, PB50, [{ partnerId: 'pa-b', to: 'LATAIF', method: 'cash', amount: 1000.001, date: D }])]));
  ok(e === 'PARTNER_ITEM_OVERFUNDED' && zaehle("SELECT COUNT(*) FROM purchase_lines WHERE product_id = 'pw9'") === 0,
    `P3 mehr als der ganze Einkauf: abgewiesen, KEIN Einkauf angelegt (${e})`);
}

// P4 Paid directly to supplier 600: Begleichung ohne Geld, Einkauf offen 400, Partner +100, kein LATAIF-Geld.
{
  const g0 = geld();
  const id = await anlegen([Z('pw10', 1000, PB50, [{ partnerId: 'pa-b', to: 'SUPPLIER', amount: 600, date: D }])]);
  const line = lineOf(DB, id, 'pw10');
  ok(r3(n(DB, 'SELECT remaining_amount FROM purchases WHERE id = ?', [id])) === 400 && open(line) === 100 && r3(geld() - g0) === 0,
    `P4 Einkauf offen 400, Partner +100, kein Geld bei LATAIF (${n(DB, 'SELECT remaining_amount FROM purchases WHERE id = ?', [id])}/${open(line)})`);
  ok(zaehle("SELECT COUNT(*) FROM purchase_payments WHERE purchase_id = ? AND reference = 'PARTNER-DIRECT'", [id]) === 1, 'P4 eine Zeile PARTNER-DIRECT am Einkauf');
  ok(ausgeglichen(), 'P4 Hauptbuch ausgeglichen');
}

// P5 gemischter Einkauf: eigene Zeile + zwei Partnerzeilen (zwei Partner auf Zeile 3) — Zuordnung eindeutig je Zeile.
{
  const id = await anlegen([
    Z('pw11', 300, undefined),
    Z('pw12', 1000, PB50, [{ partnerId: 'pa-b', to: 'LATAIF', method: 'benefit', amount: 250, date: D }]),
    Z('pw13', 2000, [{ partnerId: 'pa-b', sharePct: 30 }, { partnerId: 'pa-c', sharePct: 20 }],
      [{ partnerId: 'pa-c', to: 'LATAIF', method: 'cash', amount: 400, date: D }, { partnerId: 'pa-b', to: 'SUPPLIER', amount: 600, date: D }]),
  ]);
  const l12 = lineOf(DB, id, 'pw12'), l13 = lineOf(DB, id, 'pw13'), l11 = lineOf(DB, id, 'pw11');
  ok(open(l12) === -250 && open(l13) === 0 && open(l13, 'pa-c') === 0, `P5 Zeile 2 Bashir −250, Zeile 3 Bashir 0 / Chalid 0 (${open(l12)}/${open(l13)}/${open(l13, 'pa-c')})`);
  ok(zaehle('SELECT COUNT(*) FROM item_partner_movements WHERE purchase_line_id = ?', [l11]) === 0
    && zaehle('SELECT COUNT(*) FROM item_partner_movements WHERE purchase_line_id = ?', [l12]) === 1
    && zaehle('SELECT COUNT(*) FROM item_partner_movements WHERE purchase_line_id = ?', [l13]) === 2, 'P5 Bewegungen genau an ihren Zeilen');
  ok(r3(n(DB, 'SELECT remaining_amount FROM purchases WHERE id = ?', [id])) === 2700, 'P5 Lieferant offen 3300 − 600 direkt = 2700');
}

// P6 Regeln: Nicht-Partner, doppelt, ohne Methode, Datum vor Einkauf, Direkt > offen → kein Einkauf, nichts gebucht.
{
  const vorher = zaehle('SELECT COUNT(*) FROM purchases');
  const mv = zaehle('SELECT COUNT(*) FROM item_partner_movements');
  const c1 = await code(() => anlegen([Z('pw14', 1000, PB50, [{ partnerId: 'pa-c', to: 'LATAIF', method: 'bank', amount: 10, date: D }])]));
  const c2 = await code(() => anlegen([Z('pw14', 1000, PB50, [{ partnerId: 'pa-b', to: 'LATAIF', method: 'bank', amount: 10, date: D }, { partnerId: 'pa-b', to: 'SUPPLIER', amount: 10, date: D }])]));
  const c3 = await code(() => anlegen([Z('pw14', 1000, PB50, [{ partnerId: 'pa-b', to: 'LATAIF', amount: 10, date: D }])]));
  const c4 = await code(() => anlegen([Z('pw14', 1000, PB50, [{ partnerId: 'pa-b', to: 'LATAIF', method: 'bank', amount: 10, date: '2026-09-01' }])]));
  const c5 = await code(() => anlegen([Z('pw14', 1000, PB50, [{ partnerId: 'pa-b', to: 'SUPPLIER', amount: 900, date: D }])], 200));
  const c6 = await code(() => anlegen([Z('pw14', 1000, PB50, [{ partnerId: 'pa-b', to: 'LATAIF', method: 'bank', amount: NaN, date: D }])]));
  ok(c1 === 'PARTNER_PAYMENT_NOT_PARTNER' && c2 === 'PARTNER_PAYMENT_DUPLICATE' && c3 === 'PARTNER_PAYMENT_METHOD_INVALID'
    && c4 === 'PARTNER_PAYMENT_DATE_INVALID' && c5 === 'PARTNER_SUPPLIER_PAY_EXCEEDS_OPEN' && c6 === 'PARTNER_PAYMENT_AMOUNT_INVALID',
    `P6 Codes (${[c1, c2, c3, c4, c5, c6].join(',')})`);
  ok(zaehle('SELECT COUNT(*) FROM purchases') === vorher && zaehle('SELECT COUNT(*) FROM item_partner_movements') === mv && ausgeglichen(),
    'P6 gescheitert = kein Einkauf, keine Bewegung, Hauptbuch ausgeglichen (keine halbe Buchung)');
}

// P7 PC2: purchases.create mit Partnerzahlung — einmal gebucht, Wiederholung ohne zweite Wirkung; SALES ohne Zahlungsrecht abgewiesen.
{
  const ID = (k: number): string => `${String(k).padStart(8, '0')}-0000-4000-8000-0000000000e7`;
  const deps = () => ({ db: DB as never, begin: () => { setTestDatabase(DB as never); posting.beginLedgerTransaction(); },
    commit: posting.commitLedgerTransaction, rollback: posting.rollbackLedgerTransaction, durableSave: async () => {}, now: () => NOW });
  const ident = (k: number, role = 'ADMIN') => ({ commandId: ID(k), tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-pc2', role, op: 'purchases.create', payloadHash: 'h' + k });
  const body = { supplierId: 'sup-1', purchaseDate: '2026-09-20', taxScheme: 'ZERO', paymentAmount: 0, paymentMethod: 'bank',
    lines: [{ mode: 'existing', productId: 'pw15', quantity: 1, unitPrice: 1000, partnerShares: PB50,
      partnerPayments: [{ partnerId: 'pa-b', to: 'LATAIF', method: 'bank', amount: 500, date: D }] }] };
  const x1 = await cmd.runPurchaseCreate(deps() as never, ident(1) as never, body) as { kind: string };
  const x2 = await cmd.runPurchaseCreate(deps() as never, ident(1) as never, body) as { kind: string; replayed?: boolean };
  const line = s(DB, "SELECT id FROM purchase_lines WHERE product_id = 'pw15'");
  ok(x1.kind === 'ok' && x2.kind === 'ok' && zaehle("SELECT COUNT(*) FROM purchase_lines WHERE product_id = 'pw15'") === 1
    && zaehle('SELECT COUNT(*) FROM item_partner_movements WHERE purchase_line_id = ?', [line]) === 1 && open(line) === 0,
    `P7 PC2 genau einmal (Einkauf + Einlage), Wiederholung ohne Wirkung (${x1.kind}/${x2.kind}/${x2.replayed})`);
  const sales = await registry.executeCommand('purchases.create', { input: { ...body, lines: [{ ...body.lines[0], productId: 'pw16' }] } },
    { commandId: ID(9), tenantId: 'tenant-1', branchId: 'branch-main', userId: 'u', role: 'SALES', payloadHash: 'h9' } as never) as { kind: string; code?: string };
  ok(sales.kind === 'business_error' && sales.code === 'PERMISSION_DENIED' && zaehle("SELECT COUNT(*) FROM purchase_lines WHERE product_id = 'pw16'") === 0,
    `P7 SALES: PERMISSION_DENIED wie jede Zahlung (${sales.kind}/${sales.code})`);
  const bad = await code(async () => cmd.parsePurchaseCreate({ ...body, lines: [{ ...body.lines[0], partnerPayments: [{ partnerId: 'pa-b', to: 'X', amount: 1, date: D }] }] }));
  ok(bad !== '', `P7 Rumpf: unbekanntes Ziel abgewiesen (${bad})`);
}

ok(ausgeglichen(), 'Ende: Hauptbuch ausgeglichen');
ok(gap('PARTNER_ITEM_BALANCE') === 0 || Number.isNaN(gap('PARTNER_ITEM_BALANCE')), `Ende: PARTNER_ITEM_BALANCE Hauptbuch = Bestand (${gap('PARTNER_ITEM_BALANCE')})`);
console.log(`partner-purchase-create-payment: ${PASS}/${fails.length}`);
if (fails.length) process.exit(1);
