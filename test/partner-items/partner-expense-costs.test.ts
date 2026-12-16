// ════════════════════════════════════════════════════════════════════════════
// PARTNER-ITEMS S3 (v0.8.101) — tatsächlicher Zahler artikelbezogener Kosten (LATAIF, Partner direkt, beide teilweise)
// und Werkstattgold an gemeinsamen Artikeln. Harness aus partner-ownership.test.ts.
// Run: node test/partner-items/partner-direct-payer.test.ts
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

function verkauf(db: Db, productId: string, lotId: string, price: number, pay: 'none' | 'part' | 'full', qty = 1): { inv: string; il: string } {
  // Wie die Maske: mit gewähltem Los reist dessen Einstand als purchasePrice mit.
  const unitCost = n(db, 'SELECT unit_cost FROM stock_lots WHERE id = ?', [lotId]);
  const inv = imHaus(() => useInvoiceStore.getState().createDirectInvoice('cust-1', [{
    productId, quantity: qty, unitPrice: price, purchasePrice: unitCost, taxScheme: 'ZERO', vatRate: 0, vatAmount: 0,
    lineTotal: price * qty, lotId,
  }] as never, 'P').id);
  reload();
  const brutto = n(db, 'SELECT gross_amount FROM invoices WHERE id = ?', [inv]);
  if (pay !== 'none') imHaus(() => useInvoiceStore.getState().recordPayment(inv, pay === 'full' ? brutto : brutto / 2, 'cash'));
  reload();
  return { inv, il: s(db, 'SELECT id FROM invoice_lines WHERE invoice_id = ?', [inv]) };
}


const cmd2 = await import('../../src/core/bridge/partner-item-commands.ts');
const plc = await import('../../src/core/bridge/purchase-lifecycle-commands.ts');
const { createReturnInHouse } = await import('../../src/core/returns/return-house.ts');
const { returnToSupplierInHouse, cancelPurchaseInHouse } = await import('../../src/core/purchases/purchase-lifecycle-house.ts');
const { localHouseCtx, applyCreditToPurchaseInHouse } = await import('../../src/core/payables/payables-house.ts');
const { shiftOwnRepairCost } = await import('../../src/core/repairs/repair-cost-booking.ts');
const { runExclusive } = await import('../../src/core/bridge/command-scheduler.ts');
void CTX; void cmd; void loadPartnersFor; void bankTransactionsFor; void purchaseRules;

// ════════════════════════════════════════════════════════════════════════════
// S3 — tatsächlicher Zahler einer artikelbezogenen Kostenstelle (Owner E1): LATAIF ganz, Partner ganz direkt an die
// Werkstatt, beide teilweise; zwei Partner; Storno; nicht zuordenbare Kosten; PC2 + Wiederholung; Werkstattgold (E2).
// Buchung der Direktzahlung: Soll A/P (Werkstatt) / Haben PARTNER_ITEM_BALANCE (Partner) — kein Geldkonto von LATAIF.
// ════════════════════════════════════════════════════════════════════════════
const repairs = await import('../../src/core/repairs/repair-house.ts');
const payables = await import('../../src/core/payables/payables-house.ts');
const pcmds = await import('../../src/core/bridge/payables-commands.ts');
const registry = await import('../../src/core/bridge/command-registry.ts');
const goldSettle = await import('../../src/core/gold/gold-settle.ts');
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
const losKosten = (lot: string): number => r3(n(DB, 'SELECT unit_cost FROM stock_lots WHERE id = ?', [lot]));
async function reparatur(pid: string, lotId: string | undefined, kosten: number, scope: 'OWN' | 'CUSTOMER' = 'OWN'): Promise<string> {
  return (await repairs.createRepairOnPrimary(scope === 'OWN'
    ? { repairScope: 'OWN', productId: pid, ...(lotId ? { lotId } : {}), issueDescription: 'Service', repairType: 'external', workshopSupplierId: 'sup-1', estimatedCost: kosten } as never
    : { repairScope: 'CUSTOMER', customerId: 'cust-1', issueDescription: 'Service', chargeToCustomer: 300, taxScheme: 'ZERO', repairType: 'external', workshopSupplierId: 'sup-1', estimatedCost: kosten,
        itemCategoryId: 'cat-w', itemBrand: 'Rolex', itemModel: 'X', itemReference: 'R' } as never)).id;
}
const status = (id: string, st: string) => repairs.updateRepairStatusOnPrimary(id, st as never);
const ausgabe = (repairId: string): string => s(DB, "SELECT expense_id FROM repair_lines WHERE repair_id = ? AND status = 'OPEN' LIMIT 1", [repairId]);
const exp = (id: string) => DB.exec('SELECT paid_amount, status, payment_method FROM expenses WHERE id = ?', [id])[0].values[0];
const zahlt = (exId: string, amount: number, method: string, partnerId?: string) =>
  imHaus(() => payables.recordExpensePaymentInHouse(exId, amount, method, localHouseCtx(), partnerId ? { partnerId } : {}));
const apWerkstatt = (): number => saldo('ACCOUNTS_PAYABLE', 'sup-1');
const banking = (): string => S(bankTransactionsFor({ tenantId: 'tenant-1', branchId: 'branch-main', userId: 'u', role: 'ADMIN' } as never, [])
  .filter((t: { relatedModule?: string }) => t.relatedModule === 'expense').map((t: { id: string; amount: number }) => [t.id, t.amount]));
const PB40 = [{ partnerId: 'pa-b', sharePct: 40 }];

// ════════════════════════════════════════════════════════════════════════════
// PARTNER P6 + BEFUND 2e (Owner 16.12.2026) — Aufwands-Zusatzkosten gemeinsamer Artikel (Regressionstest; ersetzt die Probe).
// Eigene Reparatur NACH dem Stichtag `repairs.own_cost_expense_since` (Aufwand, kein Einstand) und „Additional Costs"
// (`item_cost_entries`) werden nach den Anteilen geteilt: vor dem Verkauf als geschuldeter Anteil, beim „Settle sale" als
// Gewinnabzug — nie beides. Zahler: LATAIF, Partner direkt, beide; Zahlung vor/nach „ready". Margin-VAT-Basis unverändert.
// Altform (aktivierend) und Stichtag `partners.expense_cost_share_since` (P1) unverändert.
// Run: node test/partner-items/partner-expense-costs.test.ts
// ════════════════════════════════════════════════════════════════════════════
const itemCosts = await import('../../src/core/products/item-costs.ts');
const PB50 = [{ partnerId: 'pa-b', sharePct: 50 }];
const setting = (key: string, v: string | null): void => {
  DB.run('DELETE FROM settings WHERE key = ?', [key]);
  if (v !== null) DB.run(`INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main',?,?,'system',?)`, [key, v, NOW]);
};
const REP = 'repairs.own_cost_expense_since';
const PART = 'partners.expense_cost_share_since';
const kat = (ex: string): string => s(DB, 'SELECT category FROM expenses WHERE id = ?', [ex]);
const jetzt = (): string => new Date().toISOString();
const heute = (): string => jetzt().slice(0, 10);
function verkaufMargin(productId: string, lotId: string, price: number): { inv: string; il: string } {
  const unitCost = n(DB, 'SELECT unit_cost FROM stock_lots WHERE id = ?', [lotId]);
  const inv = imHaus(() => useInvoiceStore.getState().createDirectInvoice('cust-1', [{
    productId, quantity: 1, unitPrice: price, purchasePrice: unitCost, taxScheme: 'MARGIN', vatRate: 10, vatAmount: 0,
    lineTotal: price, lotId,
  }] as never, 'P').id);
  reload();
  imHaus(() => useInvoiceStore.getState().recordPayment(inv, n(DB, 'SELECT gross_amount FROM invoices WHERE id = ?', [inv]), 'cash'));
  reload();
  return { inv, il: s(DB, 'SELECT id FROM invoice_lines WHERE invoice_id = ?', [inv]) };
}
const gewinnanteil = (il: string): number => r3(n(DB,
  "SELECT COALESCE(SUM(amount),0) FROM item_partner_movements WHERE invoice_line_id = ? AND partner_id = 'pa-b' AND kind IN ('PROFIT_SHARE','PROFIT_CORRECTION') AND cancelled_at IS NULL", [il]));
const invarianten = (tag: string): void => {
  ok(ausgeglichen(), `${tag}: Hauptbuch ausgeglichen`);
  ok(gap('PARTNER_ITEM_BALANCE') === 0 && gap('ACCOUNTS_PAYABLE') === 0, `${tag}: Partnerkonto und A/P Hauptbuch = Bestand`);
};
let aktion = 0;
const kost = (productId: string, amount: number, opts: { supplier?: boolean; paidNow?: boolean; category?: string } = {}) =>
  imHaus(() => itemCosts.changeItemCostsInHouse({
    action: 'add', actionId: `ice-action-${++aktion}-xxxx`, productIds: [productId], category: opts.category ?? 'SHIPPING',
    description: 'Kost ' + aktion, amount, entryDate: heute(), ...(opts.supplier ? { supplierId: 'sup-1' } : {}),
    paidNow: opts.paidNow === true, paymentMethod: 'cash',
  }, { branchId: 'branch-main', userId: 'user-test', now: jetzt(), role: 'ADMIN' }));

type Zahler = 'LATAIF' | 'PARTNER' | 'BEIDE';
async function reparaturFall(pid: string, zahler: Zahler, wann: 'WAEHREND' | 'NACH_READY', modus: 'NEU' | 'ALT') {
  setting(REP, modus === 'NEU' ? '2000-01-01T00:00:00.000Z' : '2999-01-01T00:00:00.000Z');
  const a = await kauf(pid, 1000, PB50, 1, 1000);
  const lot = lotOf(DB, a.line);
  await move(a.line, 'CONTRIBUTION', 500);
  const rid = await reparatur(pid, lot, 100);
  const angelegt = { open: open(a.line), pending: view(a.line)!.repairPending };
  await status(rid, 'in_progress');
  const ex = ausgabe(rid);
  const bezahlen = (): void => {
    if (zahler === 'LATAIF') zahlt(ex, 100, 'cash');
    else if (zahler === 'PARTNER') zahlt(ex, 100, 'partner', 'pa-b');
    else { zahlt(ex, 60, 'cash'); zahlt(ex, 40, 'partner', 'pa-b'); }
  };
  if (wann === 'WAEHREND') bezahlen();
  const waehrend = { open: open(a.line), pending: view(a.line)!.repairPending };
  await status(rid, 'ready');
  if (wann === 'NACH_READY') bezahlen();
  const ready = { open: open(a.line), pending: view(a.line)!.repairPending, los: losKosten(lot) };
  const v = verkaufMargin(pid, lot, 1500);
  const vat = r3(n(DB, 'SELECT vat_amount FROM invoice_lines WHERE id = ?', [v.il]));
  const snap = r3(n(DB, 'SELECT purchase_price_snapshot FROM invoice_lines WHERE id = ?', [v.il]));
  await save.settleSaleOnPrimary(v.il);
  return { line: a.line, lot, ex, angelegt, waehrend, ready, vat, snap, anteil: gewinnanteil(v.il), ende: open(a.line), kat: kat(ex), il: v.il };
}

// ── R1–R6 Aufwandsreparatur 100 (50/50): SOLL nach „ready" und nach der Abrechnung ─────────────
const SOLL: Record<Zahler, { ready: number; ende: number }> = {
  LATAIF: { ready: -50, ende: 677.273 },   // 500 Einlage + 177,273 Gewinn
  PARTNER: { ready: 50, ende: 777.273 },   // 600 + 177,273
  BEIDE: { ready: -10, ende: 717.273 },    // 540 + 177,273
};
let nr = 10;
for (const wann of ['WAEHREND', 'NACH_READY'] as const) {
  for (const zahler of ['LATAIF', 'PARTNER', 'BEIDE'] as const) {
    const tag = `R ${zahler}/${wann}`;
    const f = await reparaturFall('pw' + (nr++), zahler, wann, 'NEU');
    ok(f.kat === 'RepairCosts' && f.ready.los === 1000 && f.snap === 1000 && f.vat === 45.455,
      `${tag}: Aufwand, Los/Margin-Basis 1000, Margin-VAT 45,455 (${f.kat}/${f.ready.los}/${f.snap}/${f.vat})`);
    ok(!f.angelegt.pending && !f.waehrend.pending && !f.ready.pending, `${tag}: keine „ready"-Sperre für eine Aufwandsreparatur`);
    ok(f.ready.open === SOLL[zahler].ready, `${tag}: Saldo nach „ready" ${SOLL[zahler].ready} (${f.ready.open})`);
    if (wann === 'WAEHREND') ok(f.waehrend.open === SOLL[zahler].ready, `${tag}: schon „in Arbeit" derselbe Saldo — nichts verschwindet bei „ready" (${f.waehrend.open})`);
    ok(f.anteil === 177.273, `${tag}: Gewinnanteil (1500 − 45,455 − 1000 − 100)/2 = 177,273 (${f.anteil})`);
    ok(f.ende === SOLL[zahler].ende, `${tag}: Endsaldo ${SOLL[zahler].ende} — Reparatur genau einmal (${f.ende})`);
    invarianten(tag);
  }
}

// ── R7 Altform (aktivierend) unverändert ─────────────────────────────────────
{
  const f = await reparaturFall('pw16', 'LATAIF', 'WAEHREND', 'ALT');
  ok(f.kat === 'Inventory' && f.ready.los === 1100 && f.ready.open === -50 && f.anteil === 181.818 && f.ende === 681.818,
    `R7 Altform: Einstand 1100, Saldo −50, Anteil 181,818, Ende 681,818 (${f.kat}/${f.ready.los}/${f.ready.open}/${f.anteil}/${f.ende})`);
  invarianten('R7');
}

// ── R8 P1-Stichtag: Kosten vor `partners.expense_cost_share_since` bleiben LATAIF-Aufwand ──────────
{
  setting(PART, '2999-01-01T00:00:00.000Z');
  const f = await reparaturFall('pw17', 'LATAIF', 'WAEHREND', 'NEU');
  ok(f.ready.open === 0 && f.anteil === 227.273, `R8 vor dem Partner-Stichtag: nicht geteilt (Saldo 0, Anteil 227,273) (${f.ready.open}/${f.anteil})`);
  invarianten('R8');
  setting(PART, null);
}

// ── K1 Additional Cost mit offenem Lieferanten: Partner zahlt direkt, Verkauf, Abrechnung ─────────
{
  setting(REP, '2000-01-01T00:00:00.000Z');
  const a = await kauf('pw18', 1000, PB50, 1, 1000);
  const lot = lotOf(DB, a.line);
  await move(a.line, 'CONTRIBUTION', 500);
  const r = kost('pw18', 30, { supplier: true });
  ok(open(a.line) === -15, `K1 Additional Cost 30: Partner schuldet 15 (${open(a.line)})`);
  ok(view(a.line)!.costDocs.some((d) => d.expenseId === r.expenseId && d.open === 30), 'K1 die offene Ausgabe steht zur Direktzahlung bereit');
  zahlt(r.expenseId!, 30, 'partner', 'pa-b');
  ok(open(a.line) === 15, `K1 Partner zahlt 30 direkt: LATAIF schuldet ihm 15 (${open(a.line)})`);
  invarianten('K1 vor Verkauf');
  const v = verkaufMargin('pw18', lot, 1500);
  ok(r3(n(DB, 'SELECT vat_amount FROM invoice_lines WHERE id = ?', [v.il])) === 45.455, 'K1 Margin-VAT unverändert 45,455');
  await save.settleSaleOnPrimary(v.il);
  ok(gewinnanteil(v.il) === 212.273 && open(a.line) === 742.273,
    `K1 Gewinn 1500 − 45,455 − 1000 − 30 = 424,545 → 212,273; Endsaldo 530 + 212,273 = 742,273 (${gewinnanteil(v.il)}/${open(a.line)})`);
  invarianten('K1');

  // ── K2 Kost NACH der Abrechnung: Nachabrechnung (P7), Auszahlung wartet, Differenz genau einmal ──
  const vorher = open(a.line);
  const r2 = kost('pw18', 20);
  ok(view(a.line)!.sales.some((x) => x.state === 'NEEDS_CORRECTION'), 'K2 spätere Kost ⇒ Abrechnung weicht ab');
  ok(await code(() => move(a.line, 'PAYOUT', 1)) === 'PARTNER_SALE_NEEDS_CORRECTION', 'K2 Auszahlung wartet auf die Nachabrechnung');
  await save.settleSaleOnPrimary(v.il);
  ok(gewinnanteil(v.il) === 202.273 && r3(vorher - open(a.line)) === 10,
    `K2 Nachabrechnung −10: Anteil 202,273, Saldo −10 genau einmal (${gewinnanteil(v.il)}/${r3(vorher - open(a.line))})`);
  invarianten('K2');

  // ── K3 Kost entfernt (Korrektur): zurück auf den Stand ohne sie ──
  imHaus(() => itemCosts.changeItemCostsInHouse({ action: 'remove', entryId: r2.entryIds[0], reason: 'Fehler' },
    { branchId: 'branch-main', userId: 'user-test', now: jetzt(), role: 'ADMIN' }));
  await save.settleSaleOnPrimary(v.il);
  ok(gewinnanteil(v.il) === 212.273 && open(a.line) === vorher, `K3 entfernt ⇒ Nachabrechnung +10, Saldo wie vor K2 (${gewinnanteil(v.il)}/${open(a.line)})`);
  invarianten('K3');
}

// ── K4 Gemischte Lose (eigen + gemeinsam im Lager): Kost nicht eindeutig ⇒ Nein; Notiz erlaubt ─────
{
  await kauf('pw19', 1000, PB50, 1, 1000);
  await kauf('pw19', 800, undefined, 1, 800);
  let c = '';
  try { kost('pw19', 10); } catch (e) { c = String((e as { code?: unknown }).code); }
  ok(c === 'ITEM_COST_JOINT_LOT_AMBIGUOUS', `K4 gemischte Lose: Kost abgewiesen (${c})`);
  let note = '';
  try {
    imHaus(() => itemCosts.changeItemCostsInHouse({ action: 'note', actionId: 'ice-note-pw19-xxxx', productIds: ['pw19'], category: 'POLISHING', description: 'Polished' },
      { branchId: 'branch-main', userId: 'user-test', now: jetzt(), role: 'ADMIN' }));
  } catch (e) { note = String((e as { code?: unknown }).code ?? e); }
  ok(note === '', `K4 Notiz ohne Betrag bleibt möglich (${note})`);
}

// ── K5 Übernahme durch LATAIF nach einer Kost: der Partner trägt seinen Anteil weiter ─────────────
{
  const a = await kauf('pw20', 1000, PB50, 1, 1000);
  await move(a.line, 'CONTRIBUTION', 500);
  kost('pw20', 40, { paidNow: true });
  const info = house.ownershipInfo(a.line, 'branch-main');
  await save.takeOverOnPrimary({ purchaseLineId: a.line, expectedValue: info.valueF / 1000 });
  ok(open(a.line) === 480, `K5 Übernahme: Kostenanteil 500 entfällt, Anteil 20 an der Kost bleibt ⇒ 500 − 20 = 480 (${open(a.line)})`);
  invarianten('K5');
}

console.log(`\npartner-expense-costs: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log('PARTNER_EXPENSE_COSTS_PROVED');
