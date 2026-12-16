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
// BEFUND 2e (16.12.2026) — Verhaltensprobe, KEIN Gate (Dateiname *.probe.ts, nicht im Node-Sweep).
// Eigene Reparatur an einem gemeinsamen Los (Partner 50/50) NACH dem Stichtag `repairs.own_cost_expense_since`
// (Kosten = Betriebsaufwand, kein Einstand) — bezahlt von LATAIF, vom Partner direkt oder von beiden; Zahlung vor und nach
// „ready". Gemessen: offener Ausgleich, Sperre, Los-Einstand, Margin-VAT-Basis, Gewinnanteil, Hauptbuch. Kontrolle: Altform.
// Run: node test/partner-items/partner-repair-expense-2e.probe.ts
// ════════════════════════════════════════════════════════════════════════════
const PB50 = [{ partnerId: 'pa-b', sharePct: 50 }];
const stichtag = (v: string): void => {
  DB.run("DELETE FROM settings WHERE key = 'repairs.own_cost_expense_since'");
  DB.run(`INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main','repairs.own_cost_expense_since',?,'system',?)`, [v, NOW]);
};
const kat = (ex: string): string => s(DB, 'SELECT category FROM expenses WHERE id = ?', [ex]);
const sperre = async (line: string): Promise<string> => code(() => move(line, 'PAYOUT', 1));
const zeilen: string[] = [];
const notiz = (fall: string, stufe: string, line: string, lot: string): void => {
  const v = view(line)!;
  zeilen.push(`${fall.padEnd(26)} ${stufe.padEnd(22)} open=${String(open(line)).padStart(8)}  pending=${v.repairPending ? 'J' : 'N'}  los=${losKosten(lot)}  PIB=${saldo('PARTNER_ITEM_BALANCE', 'pa-b')}`);
};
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

type Zahler = 'LATAIF' | 'PARTNER' | 'BEIDE';
interface Ergebnis { openNachReady: number; openWaehrend: number; sperreWaehrend: string; sperreNachReady: string; los: number;
  marginVat: number; snapshot: number; gewinnanteil: number; openNachAbrechnung: number; kategorie: string; ausgeglichen: boolean; gapPib: number; gapAp: number }

async function fall(pid: string, zahler: Zahler, wann: 'WAEHREND' | 'NACH_READY', modus: 'NEU' | 'ALT'): Promise<Ergebnis> {
  stichtag(modus === 'NEU' ? '2000-01-01T00:00:00.000Z' : '2999-01-01T00:00:00.000Z');
  const name = `${modus}/${zahler}/${wann}`;
  const a = await kauf(pid, 1000, PB50, 1, 1000);
  const lot = lotOf(DB, a.line);
  await move(a.line, 'CONTRIBUTION', 500);
  notiz(name, '0 nach Einkauf+Einlage', a.line, lot);
  const rid = await reparatur(pid, lot, 100);
  notiz(name, '1 Reparatur angelegt', a.line, lot);
  await status(rid, 'in_progress');
  const ex = ausgabe(rid);
  const bezahlen = (): void => {
    if (zahler === 'LATAIF') zahlt(ex, 100, 'cash');
    else if (zahler === 'PARTNER') zahlt(ex, 100, 'partner', 'pa-b');
    else { zahlt(ex, 60, 'cash'); zahlt(ex, 40, 'partner', 'pa-b'); }
  };
  if (wann === 'WAEHREND') bezahlen();
  notiz(name, '2 in Arbeit', a.line, lot);
  const openWaehrend = open(a.line);
  const sperreWaehrend = await sperre(a.line);
  await status(rid, 'ready');
  if (wann === 'NACH_READY') {
    try { bezahlen(); } catch (e) { zeilen.push(`${name.padEnd(26)} Zahlung nach ready: ${String((e as { code?: unknown }).code ?? e)}`); }
  }
  notiz(name, '3 ready', a.line, lot);
  const openNachReady = open(a.line);
  const sperreNachReady = openNachReady > 0 ? await sperre(a.line) : '(kein Guthaben)';
  const losNachReady = losKosten(lot);
  const v = verkaufMargin(pid, lot, 1500);
  const marginVat = r3(n(DB, 'SELECT vat_amount FROM invoice_lines WHERE id = ?', [v.il]));
  const snapshot = r3(n(DB, 'SELECT purchase_price_snapshot FROM invoice_lines WHERE id = ?', [v.il]));
  await save.settleSaleOnPrimary(v.il);
  const gewinnanteil = r3(n(DB, "SELECT COALESCE(SUM(amount),0) FROM item_partner_movements WHERE invoice_line_id = ? AND partner_id = 'pa-b' AND kind IN ('PROFIT_SHARE','PROFIT_CORRECTION') AND cancelled_at IS NULL", [v.il]));
  notiz(name, '4 verkauft+abgerechnet', a.line, lot);
  return { openNachReady, openWaehrend, sperreWaehrend, sperreNachReady, los: losNachReady, marginVat, snapshot, gewinnanteil,
    openNachAbrechnung: open(a.line), kategorie: kat(ex), ausgeglichen: ausgeglichen(), gapPib: gap('PARTNER_ITEM_BALANCE'), gapAp: gap('ACCOUNTS_PAYABLE') };
}

const R: Record<string, Ergebnis> = {};
R['NEU/LATAIF/WAEHREND'] = await fall('pw10', 'LATAIF', 'WAEHREND', 'NEU');
R['NEU/PARTNER/WAEHREND'] = await fall('pw11', 'PARTNER', 'WAEHREND', 'NEU');
R['NEU/BEIDE/WAEHREND'] = await fall('pw12', 'BEIDE', 'WAEHREND', 'NEU');
R['NEU/LATAIF/NACH_READY'] = await fall('pw13', 'LATAIF', 'NACH_READY', 'NEU');
R['NEU/PARTNER/NACH_READY'] = await fall('pw14', 'PARTNER', 'NACH_READY', 'NEU');
R['NEU/BEIDE/NACH_READY'] = await fall('pw15', 'BEIDE', 'NACH_READY', 'NEU');
R['ALT/LATAIF/WAEHREND'] = await fall('pw16', 'LATAIF', 'WAEHREND', 'ALT');
R['ALT/PARTNER/WAEHREND'] = await fall('pw17', 'PARTNER', 'WAEHREND', 'ALT');

console.log('\n── Verlauf ──');
for (const z of zeilen) console.log(z);
console.log('\n── Ergebnis je Fall ──');
for (const [k, e] of Object.entries(R)) console.log(k.padEnd(24), S(e));

// Invarianten (müssen IMMER gelten)
for (const [k, e] of Object.entries(R)) {
  ok(e.ausgeglichen, `${k}: Hauptbuch ausgeglichen`);
  ok(e.gapPib === 0 && e.gapAp === 0, `${k}: Partnerkonto/A/P Hauptbuch = Bestand (${e.gapPib}/${e.gapAp})`);
}
for (const k of Object.keys(R).filter((x) => x.startsWith('NEU'))) {
  const e = R[k];
  ok(e.los === 1000 && e.snapshot === 1000, `${k}: Einstand/Margin-Basis bleibt 1000 (Los ${e.los}, Zeile ${e.snapshot})`);
  ok(e.marginVat === 45.455, `${k}: Margin-VAT (1500−1000)/11 = 45,455 (${e.marginVat})`);
  ok(e.kategorie === 'RepairCosts', `${k}: Reparatur ist Aufwand RepairCosts (${e.kategorie})`);
}
// Befund 2e — erwartetes FEHLverhalten (bestätigt den Befund, wenn diese Prüfungen GRÜN sind)
const B = (c: boolean, m: string): void => ok(c, 'BEFUND 2e: ' + m);
B(R['NEU/LATAIF/WAEHREND'].openWaehrend === -50 && R['NEU/LATAIF/WAEHREND'].openNachReady === 0,
  `LATAIF zahlt: während „in Arbeit" schuldet der Partner 50, nach „ready" 0 — Anteil verschwindet (${R['NEU/LATAIF/WAEHREND'].openWaehrend} → ${R['NEU/LATAIF/WAEHREND'].openNachReady})`);
B(R['NEU/PARTNER/WAEHREND'].openWaehrend === 50 && R['NEU/PARTNER/WAEHREND'].openNachReady === 100,
  `Partner zahlt 100 direkt: während 50, nach „ready" volle 100 als Anspruch (${R['NEU/PARTNER/WAEHREND'].openWaehrend} → ${R['NEU/PARTNER/WAEHREND'].openNachReady})`);
B(R['NEU/LATAIF/WAEHREND'].gewinnanteil === 227.273,
  `Gewinnanteil ohne Reparatur: (1500 − 45,455 − 1000)/2 = 227,273 statt 177,273 (${R['NEU/LATAIF/WAEHREND'].gewinnanteil})`);
B(R['NEU/LATAIF/WAEHREND'].sperreWaehrend === 'PARTNER_REPAIR_PENDING', `Auszahlung während „in Arbeit" gesperrt (${R['NEU/LATAIF/WAEHREND'].sperreWaehrend})`);

console.log(`\npartner-repair-expense-2e (Probe): ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log('BEFUND_2E_PROBE_DONE');
