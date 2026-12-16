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
// PARTNER ETAPPE 4 (Owner P5, 16.12.2026) — vollständige Artikelübernahme zum frei vereinbarten Preis.
// LATAIF: Differenz Preis − Einstand je Anteil als Gewinn/Verlust (TAKEOVER, gebucht wie Gewinnanteil), kein Verkauf.
// Partner: normale Rechnung an seinen verknüpften Kunden, gegen sein Partnerkonto bezahlt, sofort abgerechnet.
// Run: node test/partner-items/partner-takeover-price.test.ts
// ════════════════════════════════════════════════════════════════════════════
DB.run(`INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main','accounting.opening_date','2026-01-01','system',?)`, [NOW]);
const PB50 = [{ partnerId: 'pa-b', sharePct: 50 }];
const uebernahme = (line: string, extra: Record<string, unknown> = {}) => {
  const info = house.ownershipInfo(line, 'branch-main');
  return save.takeOverOnPrimary({ purchaseLineId: line, expectedValue: info.valueF / 1000, ...extra } as never);
};
const inv = (tag: string): void => {
  ok(ausgeglichen(), `${tag}: Hauptbuch ausgeglichen`);
  ok(gap('PARTNER_ITEM_BALANCE') === 0, `${tag}: Partnerkonto Hauptbuch = Bestand`);
};

// ── T1 LATAIF übernimmt zum vereinbarten Preis 1200 (Einstand 1000): Partner +100 ──
{
  const a = await kauf('pw21', 1000, PB50, 1, 1000);
  await move(a.line, 'CONTRIBUTION', 500);
  const lot = lotOf(DB, a.line);
  await uebernahme(a.line, { agreedPrice: 1200 });
  ok(open(a.line) === 600, `T1 500 Einlage + 100 Anteil an 200 Mehrpreis = 600 (${open(a.line)})`);
  ok(losKosten(lot) === 1000, 'T1 kein Neubewertung: Los bleibt 1000');
  ok(r3(-saldo('PARTNER_ITEM_PROFIT_SHARE')) === 100, `T1 Gewinnanteil gebucht 100 (${-saldo('PARTNER_ITEM_PROFIT_SHARE')})`);
  ok(view(a.line)!.movements.some((m) => m.kind === 'TAKEOVER' && /agreed price 1200\.000/.test(m.detail ?? '')), 'T1 Verlauf zeigt vereinbarten Preis');
  inv('T1');
  await move(a.line, 'PAYOUT', 600);
  ok(open(a.line) === 0, 'T1 Auszahlung 600');
}

// ── T2 LATAIF übernimmt unter Einstand (900): Partner trägt −50 ──
{
  const a = await kauf('pw22', 1000, PB50, 1, 1000);
  await move(a.line, 'CONTRIBUTION', 500);
  await uebernahme(a.line, { agreedPrice: 900 });
  ok(open(a.line) === 450, `T2 500 − 50 = 450 (${open(a.line)})`);
  inv('T2');
}

// ── T3 Übernahme zum Einstand wie bisher (ohne Preis): keine Buchung ──
{
  const a = await kauf('pw23', 1000, PB50, 1, 1000);
  await move(a.line, 'CONTRIBUTION', 500);
  const vor = r3(-saldo('PARTNER_ITEM_PROFIT_SHARE'));
  await uebernahme(a.line);
  ok(open(a.line) === 500 && r3(-saldo('PARTNER_ITEM_PROFIT_SHARE')) === vor, 'T3 ohne Preis: unverändert 500, keine Buchung');
}

// ── T4 Partner übernimmt zu 1300: Rechnung an seinen Kunden, gegen Partnerkonto, sofort abgerechnet ──
{
  const a = await kauf('pw24', 1000, PB50, 1, 1000);
  await move(a.line, 'CONTRIBUTION', 500);
  ok(await code(() => uebernahme(a.line, { agreedPrice: 1300, byPartnerId: 'pa-b' })) === 'PARTNER_TAKEOVER_NO_CLIENT', 'T4 ohne verknüpften Kunden → Nein');
  DB.run("UPDATE partners SET linked_customer_id = 'cust-1' WHERE id = 'pa-b'");
  const geldVor = geld();
  const r = await uebernahme(a.line, { agreedPrice: 1300, byPartnerId: 'pa-b' }) as { invoiceId?: string };
  reload();
  const invId = String(r.invoiceId ?? '');
  ok(!!invId && s(DB, 'SELECT customer_id FROM invoices WHERE id = ?', [invId]) === 'cust-1', 'T4 Rechnung an den verknüpften Kunden');
  ok(r3(n(DB, 'SELECT gross_amount FROM invoices WHERE id = ?', [invId])) === 1300, 'T4 Rechnungsbetrag = vereinbarter Preis');
  ok(n(DB, 'SELECT qty_remaining FROM stock_lots WHERE purchase_line_id = ?', [a.line]) === 0, 'T4 Stück verlässt das Lager');
  // Guthaben nach Abrechnung wäre 500 + 150 Gewinnanteil = 650 → nur 650 gegen sein Konto, 650 bleiben auf der Rechnung (keine künstliche Vollzahlung)
  ok(r3(n(DB, 'SELECT paid_amount FROM invoices WHERE id = ?', [invId])) === 650 && s(DB, 'SELECT status FROM invoices WHERE id = ?', [invId]) === 'PARTIAL', 'T4 nur 650 verrechnet, Rechnung teilbezahlt');
  ok(geld() === geldVor && view(a.line)!.sales.every((x) => x.state !== 'SETTLED'), 'T4 kein Geld bewegt, noch nicht abgerechnet (P4)');
  inv('T4a');
  imHaus(() => useInvoiceStore.getState().recordPayment(invId, 650, 'card'));
  reload();
  await save.settleSaleOnPrimary(s(DB, 'SELECT id FROM invoice_lines WHERE invoice_id = ?', [invId]));
  ok(open(a.line) === -7.15, `T4 Rest per Karte + abgerechnet → nur sein Anteil an der Kartengebühr bleibt (${open(a.line)})`);
  inv('T4b');
}

// ── T6 Überschuss: Partner hat 1000 vorfinanziert, übernimmt zu 600 (Verlust 400, sein Anteil 200): Guthaben 800 ≥ 600 ──
{
  const a = await kauf('pw25', 1000, PB50, 1, 1000);
  await save.recordItemMovementOnPrimary({ purchaseLineId: a.line, partnerId: 'pa-b', kind: 'CONTRIBUTION', amount: 1000, method: 'bank', beyondShare: true, date: '2026-09-21' } as never);
  const r = await uebernahme(a.line, { agreedPrice: 600, byPartnerId: 'pa-b' }) as { invoiceId?: string };
  reload();
  ok(['FINAL', 'PAID'].includes(s(DB, 'SELECT status FROM invoices WHERE id = ?', [String(r.invoiceId)])), 'T6 Rechnung voll gegen Konto');
  ok(view(a.line)!.sales.every((x) => x.state === 'SETTLED'), 'T6 sofort abgerechnet');
  ok(open(a.line) === 200, `T6 1000 − 600 − 200 Verlust = LATAIF schuldet 200 (${open(a.line)})`);
  inv('T6');
}

// ── T5 Eingabeprüfung ──
{
  let c = '';
  try { rules.ownershipChangeInput({ purchaseLineId: 'x', expectedValue: 1, byPartnerId: 'pa-b' }, false); } catch (e) { c = String((e as { code?: unknown }).code); }
  ok(c === rules.PARTNER_ITEM_AMOUNT_INVALID, `T5 Partnerübernahme ohne Preis → Nein (${c})`);
}

console.log(`\npartner-takeover-price: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log('PARTNER_TAKEOVER_PRICE_PROVED');
