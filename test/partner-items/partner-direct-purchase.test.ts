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
// PARTNER ETAPPE 2 (Owner P2, 16.12.2026) — Partner zahlt den Einkauf (ganz/teilweise) DIREKT an den Lieferanten, und
// Einzahlungen über den eigenen Anteil hinaus. Kein Geld von LATAIF; A/P sinkt; Partnerguthaben = Zahlung − eigener Anteil.
// Storno über die Partnerbewegung (Zeile am Einkauf storniert), Sperren am Einkauf, keine doppelte Begleichung.
// Run: node test/partner-items/partner-direct-purchase.test.ts
// ════════════════════════════════════════════════════════════════════════════
const edit = await import('../../src/core/purchases/purchase-edit-house.ts');
const lifecycle = await import('../../src/core/purchases/purchase-lifecycle-house.ts');
const settled = await import('../../src/core/purchases/purchase-settled.ts');
DB.run(`INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main','accounting.opening_date','2026-01-01','system',?)`, [NOW]);
const PB50 = [{ partnerId: 'pa-b', sharePct: 50 }];
const ctxH = () => ({ branchId: 'branch-main', userId: 'user-test', now: new Date().toISOString() });
const direkt = (line: string, amount: number, extra: Record<string, unknown> = {}) =>
  save.recordItemMovementOnPrimary({ purchaseLineId: line, partnerId: 'pa-b', kind: 'CONTRIBUTION', amount, method: 'supplier', date: '2026-09-21', ...extra } as never);
const einzahlen = (line: string, amount: number, beyondShare?: boolean) =>
  save.recordItemMovementOnPrimary({ purchaseLineId: line, partnerId: 'pa-b', kind: 'CONTRIBUTION', amount, method: 'bank', date: '2026-09-21', ...(beyondShare ? { beyondShare } : {}) } as never);
const offen = (pid: string): number => r3(settled.purchaseSettlementOf(pid).openF / 1000);
const pStatus = (pid: string): string => s(DB, 'SELECT status FROM purchases WHERE id = ?', [pid]);
const apLief = (): number => saldo('ACCOUNTS_PAYABLE', 'sup-1');
const inv = (tag: string): void => {
  ok(ausgeglichen(), `${tag}: Hauptbuch ausgeglichen`);
  ok(gap('PARTNER_ITEM_BALANCE') === 0 && gap('ACCOUNTS_PAYABLE') === 0, `${tag}: Partnerkonto und A/P Hauptbuch = Bestand`);
};

// ── D1 Partner zahlt den GANZEN Einkauf direkt (50 %): Guthaben +500, Einkauf bezahlt, kein Geld von LATAIF ──
{
  const a = await kauf('pw21', 1000, PB50, 1, 0);
  const geldVor = geld(), apVor = apLief();
  ok(offen(a.id) === 1000 && open(a.line) === -500, `D1 vorher: Einkauf offen 1000, Partner schuldet 500 (${offen(a.id)}/${open(a.line)})`);
  ok(view(a.line)!.supplierOpen === 1000 && view(a.line)!.prefinanceMax === 1000, 'D1 Ansicht: Lieferant offen 1000, höchstens 1000');
  const r = await direkt(a.line, 1000);
  ok(open(a.line) === 500 && offen(a.id) === 0 && pStatus(a.id) === 'PAID', `D1 Partner zahlt 1000 direkt: LATAIF schuldet ihm 500, Einkauf PAID (${open(a.line)}/${offen(a.id)}/${pStatus(a.id)})`);
  ok(geld() === geldVor && r3(apVor - apLief()) === 1000, `D1 kein Geld von LATAIF, A/P Lieferant −1000 (${geld() - geldVor}/${r3(apVor - apLief())})`);
  ok(s(DB, "SELECT method || '/' || reference FROM purchase_payments WHERE purchase_id = ?", [a.id]) === 'offset/PARTNER-DIRECT', 'D1 Zeile am Einkauf: ohne Geld, PARTNER-DIRECT');
  ok(s(DB, 'SELECT method FROM item_partner_movements WHERE id = ?', [r.movementId]) === 'direct', 'D1 Partnerbewegung CONTRIBUTION/direct');
  inv('D1');
  // keine doppelte Begleichung
  ok(await code(() => direkt(a.line, 0.001)) === house.PARTNER_SUPPLIER_PAY_EXCEEDS_OPEN || await code(() => direkt(a.line, 0.001)) === rules.PARTNER_ITEM_NOTHING_OWED,
    'D1 nichts mehr offen beim Lieferanten → Nein');
  let c = '';
  try { imHaus(() => payables.recordPurchasePaymentInHouse(a.id, 1, 'bank', ctxH())); } catch (e) { c = String((e as { code?: unknown }).code); }
  ok(c === 'PURCHASE_OVERPAYMENT_WITH_CREDIT', `D1 LATAIF kann nicht zusätzlich zahlen (${c})`);
  // Sperren am Einkauf
  c = '';
  try { imHaus(() => lifecycle.cancelPurchaseInHouse(a.id, 'branch-main')); } catch (e) { c = String((e as { code?: unknown }).code); }
  ok(c === 'PURCHASE_HAS_OFFSET', `D1 Storno des Einkaufs gesperrt, solange die Direktzahlung lebt (${c})`);
  const ppId = s(DB, 'SELECT id FROM purchase_payments WHERE purchase_id = ?', [a.id]);
  c = '';
  try { imHaus(() => edit.voidPurchasePaymentInHouse(a.id, ppId, 'x', ctxH())); } catch (e) { c = String((e as { code?: unknown }).code); }
  ok(c === 'PAYMENT_IS_OFFSET', `D1 Zeile nicht am Einkauf stornierbar (${c})`);
  // Storno über die Partnerbewegung (P7) — alles zurück
  await save.cancelItemMovementOnPrimary(r.movementId);
  ok(open(a.line) === -500 && offen(a.id) === 1000 && pStatus(a.id) === 'UNPAID' && r3(apVor - apLief()) === 0,
    `D1 Storno: Partner schuldet wieder 500, Einkauf offen 1000, A/P zurück (${open(a.line)}/${offen(a.id)}/${pStatus(a.id)})`);
  ok(s(DB, 'SELECT CASE WHEN voided_at IS NULL THEN 0 ELSE 1 END FROM purchase_payments WHERE id = ?', [ppId]) === '1', 'D1 Zeile am Einkauf storniert, nicht gelöscht');
  inv('D1 Storno');
}

// ── D2 Teilzahlung: LATAIF zahlt 400 bar, Partner 300 direkt, Rest 300 offen; Verkauf und Abrechnung ──
{
  const a = await kauf('pw22', 1000, PB50, 1, 400);
  await direkt(a.line, 300);
  ok(offen(a.id) === 300 && pStatus(a.id) === 'PARTIALLY_PAID' && open(a.line) === -200,
    `D2 Einkauf offen 300, Partner −500 + 300 = −200 (${offen(a.id)}/${pStatus(a.id)}/${open(a.line)})`);
  ok(await code(() => direkt(a.line, 300.001)) === house.PARTNER_SUPPLIER_PAY_EXCEEDS_OPEN, 'D2 mehr als der offene Rest beim Lieferanten → Nein');
  imHaus(() => payables.recordPurchasePaymentInHouse(a.id, 300, 'bank', ctxH()));
  reload();
  ok(offen(a.id) === 0 && pStatus(a.id) === 'PAID', 'D2 LATAIF zahlt den Rest 300 → PAID');
  inv('D2');
}

// ── D3 Einzahlung über den eigenen Anteil hinaus (beyondShare) ──
{
  const a = await kauf('pw23', 1000, PB50, 1, 1000);
  ok(await code(() => einzahlen(a.line, 600)) === rules.PARTNER_ITEM_OVERFUNDED, 'D3 ohne „mehr als Anteil": höchstens 500');
  await einzahlen(a.line, 800, true);
  ok(open(a.line) === 300, `D3 mit „mehr als Anteil" 800: LATAIF schuldet ihm 300 (${open(a.line)})`);
  ok(await code(() => einzahlen(a.line, 200.001, true)) === rules.PARTNER_ITEM_OVERFUNDED, 'D3 höchstens der ganze Einstand (noch 200)');
  await move(a.line, 'PAYOUT', 300);
  ok(open(a.line) === 0, 'D3 Auszahlung des Überschusses möglich');
  inv('D3');
}

// ── D4 Direktzahlung, danach Verkauf + Abrechnung: Guthaben + Gewinnanteil, kein doppelter Kostenabzug ──
{
  const a = await kauf('pw24', 1000, PB50, 1, 0);
  const lot = lotOf(DB, a.line);
  await direkt(a.line, 1000);
  const v = verkauf(DB, 'pw24', lot, 1400, 'full');
  await save.settleSaleOnPrimary(v.il);
  // Gewinn 400 → 200; Kostenanteil 500 erstattet: 1000 (bezahlt) + 200 Gewinn = 1200 Anspruch
  ok(open(a.line) === 1200, `D4 nach Abrechnung: 1000 + 200 Gewinn = 1200 (${open(a.line)})`);
  inv('D4');
}

// ── D5 Rumpfprüfung: 'supplier' nur bei Einzahlung ──
{
  let c = '';
  try { rules.itemMovementInput({ purchaseLineId: 'x', partnerId: 'y', kind: 'PAYOUT', amount: 1, method: 'supplier', date: '2026-09-21' }); }
  catch (e) { c = String((e as { code?: unknown }).code); }
  ok(c === rules.PARTNER_ITEM_METHOD_INVALID, `D5 Auszahlung „an den Lieferanten" → Nein (${c})`);
}

console.log(`\npartner-direct-purchase: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log('PARTNER_DIRECT_PURCHASE_PROVED');
