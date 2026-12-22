// „Correct sale date" einer Sammelrechnung: Mehrfachkorrektur (22. → 17. → 19. → 17.) und Partnerartikel; Abgleich gegen eine Welt ohne Korrektur.
// Run: node test/agent-share/combined-sale-date-partner.test.ts
/* eslint-disable @typescript-eslint/no-unused-vars -- übernommener Harness (combined-sale-date.test.ts). */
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
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX } = await import('../../src/core/bridge/command-ledger.ts');
const { resetDurabilityStateForTest } = await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { installWriteGuard } = await import('../../src/core/db/write-guard.ts');
const { SKU_SEQUENCES_DDL } = await import('../../src/core/products/sku-sequence.ts');
await import('../../src/core/bridge/read-commands.ts');
await import('../../src/core/bridge/customer-commands.ts');
await import('../../src/core/bridge/product-commands.ts');
await import('../../src/core/bridge/invoice-lifecycle-commands.ts');
await import('../../src/core/bridge/return-commands.ts');
const life = (await import('../_transfer-tax-scheme.ts')).fernMitArtikelSteuer(await import('../../src/core/bridge/lifecycle-commands.ts'));
const cmdS = await import('../../src/core/bridge/service-commands.ts');
const fin = await import('../../src/core/bridge/financial-commands.ts');
const shareCmd = await import('../../src/core/bridge/agent-share-commands.ts');
const registry = await import('../../src/core/bridge/command-registry.ts');
const perms = await import('../../src/core/bridge/command-permissions.ts');
const posting = await import('../../src/core/ledger/posting.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema } = await import('../../src/core/db/media-schema.ts');
const { useInvoiceStore } = await import('../../src/stores/invoiceStore.ts');
const { useProductStore } = await import('../../src/stores/productStore.ts');
const { useCustomerStore } = await import('../../src/stores/customerStore.ts');
const { useAgentStore } = await import('../../src/stores/agentStore.ts');
const { useCreditNoteStore } = await import('../../src/stores/creditNoteStore.ts');
const share = await import('../../src/core/agents/agent-share.ts');
const shareHouse = await import('../../src/core/agents/agent-share-house.ts');
const house = (await import('../_transfer-tax-scheme.ts')).hausMitArtikelSteuer(await import('../../src/core/agents/transfer-house.ts'));
const rules = await import('../../src/core/agents/transfer-rules.ts');
const statement = await import('../../src/core/pdf/agent-settlement-statement.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const NOW = '2026-11-20T10:00:00.000Z';
const TODAY = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
const near = (a: number, b: number, eps = 0.0015): boolean => Math.abs(a - b) < eps;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;

interface Db {
  run(sql: string, p?: unknown[]): unknown;
  exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
  export(): Uint8Array;
}
let DB: Db;
const one = (sql: string, p: unknown[] = []): unknown => DB.exec(sql, p)[0]?.values?.[0]?.[0];
const n = (sql: string, p: unknown[] = []): number => Number(one(sql, p) ?? 0);
const s = (sql: string, p: unknown[] = []): string => String(one(sql, p) ?? '');
/** Saldo (Soll − Haben) eines Kontos, optional je Gegenpartei. */
const bal = (account: string, cp?: string): number => n(
  `SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),0) FROM ledger_entries WHERE account = ?${cp ? ' AND counterparty_id = ?' : ''}`,
  cp ? [account, cp] : [account]);
const balanced = (): boolean => near(n(`SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),0) FROM ledger_entries`), 0, 0.005);
const payable = (): number => -bal('COMMISSION_PAYABLE_AGENT');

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
  useInvoiceStore.getState().loadInvoices();
  useAgentStore.getState().loadAgents();
  useAgentStore.getState().loadTransfers();
}

function freshDb(): Db {
  const db = new SQL.Database() as unknown as Db;
  db.run(src('src/core/db/schema.sql'));
  for (const stmt of MIGRATIONS) { try { db.run(stmt); } catch { /* schon da */ } }
  for (const stmt of A1_UPGRADE_SQL) { try { db.run(stmt); } catch { /* schon da */ } }
  db.run(COMMAND_LEDGER_DDL);
  db.run(COMMAND_LEDGER_INDEX);
  db.run(SKU_SEQUENCES_DDL);
  db.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
  db.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-w','branch-main','W','w','#000',?,?)", [NOW, NOW]);
  for (const [id, first] of [['cust-1', 'Endkunde'], ['cust-2', 'Agent']]) {
    db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level,
        preferences, customer_type, sales_stage, created_at, updated_at)
      VALUES (?,'branch-main',?,'Test','BH','en',0,'[]','collector','active',?,?)`, [id, first, NOW, NOW]);
  }
  applyMediaSchema(db as never);
  setTestDatabase(db as never);
  installWriteGuard(db as never);
  DB = db;
  reload();
  return db;
}

function seedProduct(id: string, cost: number, scheme: 'MARGIN' | 'VAT_10' | 'ZERO'): void {
  DB.run(
    `INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition,
       scope_of_delivery, purchase_price, purchase_currency, planned_sale_price, stock_status,
       tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
     VALUES (?,?,'cat-w','Rolex',?,?,1,'Pre-Owned','[]',?,'BHD',250,'in_stock',?,0,'[]','{}','OWN',?,?)`,
    [id, 'branch-main', 'M ' + id, 'SKU-' + id, cost, scheme, NOW, NOW],
  );
  DB.run(
    `INSERT INTO stock_lots (id, branch_id, product_id, unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
     VALUES (?,?,?,?,1,1,'ACTIVE',?,?)`,
    ['lot-' + id, 'branch-main', id, cost, NOW, NOW],
  );
  useProductStore.getState().loadProducts();
}

let seq = 0;
const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
const ACTOR = { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN' };
const identity = (op: string, fixed?: string) => {
  const x = fixed ?? String(++seq);
  return { commandId: ID(x), ...ACTOR, op, payloadHash: 'h' + x };
};
const deps = () => ({
  db: DB as never,
  begin: posting.beginLedgerTransaction,
  commit: posting.commitLedgerTransaction,
  rollback: posting.rollbackLedgerTransaction,
  durableSave: async () => {},
  now: () => NOW,
});
const code = (o: unknown): string => (o as { code?: string }).code ?? '';
const val = (o: unknown): Record<string, unknown> => (o as { value: Record<string, unknown> }).value;
const trev = (id: string): number => n('SELECT revision FROM agent_transfers WHERE id = ?', [id]);
function must(out: unknown, what: string): Record<string, unknown> {
  if ((out as { kind: string }).kind !== 'ok') throw new Error(`setup ${what} failed: ` + JSON.stringify(out));
  return val(out);
}
function imHaus<T>(fn: () => T): T {
  posting.beginLedgerTransaction();
  try { const out = fn(); posting.commitLedgerTransaction(); return out; }
  catch (e) { posting.rollbackLedgerTransaction(); throw e; }
}
function wirft(fn: () => unknown): string {
  try { fn(); return ''; } catch (e) { return (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e)); }
}

interface Welt { tid: string; invId: string; productId: string }
interface WeltOpts {
  model?: 'split' | 'full'; scheme?: 'MARGIN' | 'VAT_10' | 'ZERO'; our?: number; cost?: number; sale?: number;
  deductVat?: boolean; deductCardFees?: boolean; shopPct?: number; convert?: boolean; productId?: string; fresh?: boolean;
}
/** Transfer an den Agenten (cust-2), verkauft, dann „I collected" an den Endkunden (cust-1) — über die PC2-Befehle. */
async function welt(o: WeltOpts = {}): Promise<Welt> {
  if (o.fresh !== false) { resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb(); }
  const productId = o.productId ?? 'p1';
  seedProduct(productId, o.cost ?? 130, o.scheme ?? 'MARGIN');
  const model = o.model ?? 'split';
  const created = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), {
    customerId: 'cust-2', productId, agentPrice: o.our ?? 130, settlementModel: model, transferredAt: '2026-11-20',
    ...(model === 'split' ? { excessSplitPct: o.shopPct ?? 50 } : {}),
  }), 'transfer');
  const tid = String(created.transferId);
  must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: tid, salePrice: o.sale ?? 250, expectedRevision: trev(tid) }), 'sold');
  if (o.convert === false) return { tid, invId: '', productId };
  const conv = must(await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'), {
    transferId: tid, customerId: 'cust-1', expectedRevision: trev(tid), collection: 'CUSTOMER',
    deductVat: o.deductVat === true, deductCardFees: o.deductCardFees === true,
  }), 'convert');
  reload();
  return { tid, invId: String(conv.invoiceId), productId };
}
const st = (tid: string) => share.shareStateOfTransfer(tid);
const pay = (inv: string, amount: number, method: string, brand?: 'normal' | 'amex') =>
  imHaus(() => { useInvoiceStore.getState().loadInvoices(); return useInvoiceStore.getState().recordPayment(inv, amount, method, undefined, false, brand); });
const fees = (inv: string): number => n(
  "SELECT COALESCE(SUM(amount),0) FROM expenses WHERE category = 'CardFees' AND related_module = 'invoice' AND related_entity_id = ? AND COALESCE(status,'PAID') != 'CANCELLED'", [inv]);
const invVat = (inv: string): number => n('SELECT COALESCE(SUM(vat_amount),0) FROM invoice_lines WHERE invoice_id = ?', [inv]);

const { setOpeningCutoffForTest } = await import('../../src/core/ledger/correction-dates.ts');
const DAY = '2026-11-26';
const correct = (tid: string, day: string, reason = 'agent sold on the 26th', rev?: number) =>
  imHaus(() => house.correctTransferSaleDateInHouse(tid, day, reason, 'branch-main', { expectedRevision: rev }));
/** Saldo eines Kontos bis einschließlich Tag (Buchungstag = occurred_at). */
const balBis = (account: string, day: string, cp?: string): number => n(
  `SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),0) FROM ledger_entries
    WHERE account = ? AND substr(occurred_at,1,10) <= ?${cp ? ' AND counterparty_id = ?' : ''}`,
  cp ? [account, day, cp] : [account, day]);
const liveDays = (mod: string, id: string): string[] => DB.exec(
  `SELECT DISTINCT substr(e1.occurred_at,1,10) FROM ledger_entries e1 WHERE e1.source_module = ? AND e1.source_id = ?
     AND e1.reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`, [mod, id])[0]?.values.map((v) => String(v[0])) ?? [];


const combined = await import('../../src/core/agents/combined-sale-date.ts');
const row = (sql: string, p: unknown[] = []): Record<string, unknown> => {
  const r = DB.exec(sql, p)[0]; return r ? Object.fromEntries(r.columns.map((c, i) => [c, r.values[0][i]])) : {};
};
const all = (sql: string, p: unknown[] = []): string => JSON.stringify(DB.exec(sql, p)[0]?.values ?? []);
const D17 = '2026-12-17', D22 = '2026-12-22';

// ── Partnerartikel (Harness wie test/partner-items) ──
const { useSupplierStore } = await import('../../src/stores/supplierStore.ts');
const { usePurchaseStore } = await import('../../src/stores/purchaseStore.ts');
const { usePartnerStore } = await import('../../src/stores/partnerStore.ts');
const { useAuthStore } = await import('../../src/stores/authStore.ts');
useAuthStore.setState({ session: { userId: 'user-test', branchId: 'branch-main', role: 'ADMIN' } as never });
const purchaseHouse = await import('../../src/core/purchases/purchase-house.ts');
const partnerHouse = await import('../../src/core/partners/item-participation-house.ts');
const partnerSave = await import('../../src/core/partners/item-participation-save.ts');
const itemCosts = await import('../../src/core/products/item-costs.ts');
const payables = await import('../../src/core/payables/payables-house.ts');
const { reconciliationSnapshotFor } = await import('../../src/core/reports/reconciliation-snapshot.ts');
const { loadSalesData } = await import('../../src/core/reports/sales-metrics-loader.ts');
const { computeSalesMetrics } = await import('../../src/core/reports/sales-metrics.ts');
const nbr = await import('../../src/core/tax/nbr-export.ts');

const D19 = '2026-12-19', D20 = '2026-12-20', D21 = '2026-12-21';
const HAUS = { branchId: 'branch-main', userId: 'user-test', now: new Date().toISOString(), role: 'ADMIN' };
type Shares = Array<{ partnerId: string; sharePct: number }>;
interface Misch { tids: string[]; inv: string; linien: Record<string, string> }
const PRODUKTE = [
  { id: 'eigen', price: 1000, sale: 1500, scheme: 'MARGIN', shares: undefined as Shares | undefined },
  { id: 'ein', price: 1000, sale: 1500, scheme: 'MARGIN', shares: [{ partnerId: 'pa-b', sharePct: 40 }] as Shares },
  { id: 'zwei', price: 800, sale: 1100, scheme: 'VAT_10', shares: [{ partnerId: 'pa-b', sharePct: 30 }, { partnerId: 'pa-c', sharePct: 20 }] as Shares },
] as const;
const REIHE = PRODUKTE.map((p) => p.id);
const zahle = (inv: string, amount: number, method: string, tag?: string) => imHaus(() => { useInvoiceStore.getState().loadInvoices();
  return useInvoiceStore.getState().recordPayment(inv, amount, method, undefined, false, undefined, undefined, undefined, tag ? { receivedAt: tag + 'T12:00:00.000Z' } as never : undefined); });

/** Eigener Artikel + Artikel mit einem und mit zwei Partnern; Zusatzkosten; Einlagen und eine Rückzahlung VOR dem Verkauf. */
async function mischung(sold: string | string[], invoiceDate: string): Promise<Misch> {
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  DB.run("INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES ('sup-1','branch-main','Lieferant',1,?,?)", [NOW, NOW]);
  for (const [id, name] of [['pa-b', 'Bashir'], ['pa-c', 'Chalid']]) {
    DB.run("INSERT INTO partners (id, branch_id, name, share_percentage, active, created_at, updated_at) VALUES (?, 'branch-main', ?, 0, 1, ?, ?)", [id, name, NOW, NOW]);
  }
  const linien: Record<string, string> = {};
  for (const p of PRODUKTE) {
    DB.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition, scope_of_delivery, purchase_price, purchase_currency,
        planned_sale_price, stock_status, tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
      VALUES (?,'branch-main','cat-w','Rolex',?,?,0,'Pre-Owned','[]',0,'BHD',2000,'sold',?,0,'[]','{}','OWN',?,?)`, [p.id, 'M ' + p.id, 'SKU-' + p.id, p.scheme, NOW, NOW]);
    useSupplierStore.getState().loadSuppliers(); usePurchaseStore.getState().loadPurchases(); usePartnerStore.getState().loadPartners(); reload();
    const k = await purchaseHouse.createPurchaseOnPrimary({ supplierId: 'sup-1', purchaseDate: '2026-12-01', taxScheme: 'ZERO', paymentAmount: p.price, paymentMethod: 'bank', notes: '', staffId: '',
      lines: [{ mode: 'existing', productId: p.id, brand: 'Rolex', name: 'M ' + p.id, sku: 'SKU-' + p.id, categoryId: 'cat-w', quantity: 1, unitPrice: p.price, ...(p.shares ? { partnerShares: p.shares } : {}) }] } as never);
    linien[p.id] = s('SELECT id FROM purchase_lines WHERE purchase_id = ?', [k.id]);
    DB.run('UPDATE products SET tax_scheme = ? WHERE id = ?', [p.scheme, p.id]);
  }
  const bewege = (artikel: string, partnerId: string, kind: 'CONTRIBUTION' | 'PAYOUT', amount: number, date: string) =>
    partnerSave.recordItemMovementOnPrimary({ purchaseLineId: linien[artikel], partnerId, kind, amount, method: 'bank', date } as never);
  await bewege('ein', 'pa-b', 'CONTRIBUTION', 400, '2026-12-02');
  await bewege('zwei', 'pa-b', 'CONTRIBUTION', 240, '2026-12-02');
  await bewege('zwei', 'pa-c', 'CONTRIBUTION', 100, '2026-12-03');           // Teilzahlung des Partners: 60 offen
  let akt = 0;
  const kost = (artikel: string, amount: number, supplier: boolean) => imHaus(() => itemCosts.changeItemCostsInHouse({ action: 'add', actionId: `ice-kombi-${++akt}-xxxx`, productIds: [artikel],
    category: 'SHIPPING', description: 'Kost', amount, entryDate: D17, ...(supplier ? { supplierId: 'sup-1' } : {}), paidNow: !supplier, paymentMethod: 'cash' } as never, { ...HAUS, now: new Date().toISOString() } as never));
  const direkt = kost('ein', 30, true); kost('zwei', 20, false); kost('eigen', 10, false);
  imHaus(() => payables.recordExpensePaymentInHouse(direkt.expenseId!, 30, 'partner', payables.localHouseCtx(), { partnerId: 'pa-b' } as never));   // Partner zahlt die Kost direkt
  await bewege('ein', 'pa-b', 'PAYOUT', 5, '2026-12-16');                     // schon geleistete Partnerzahlung
  reload();
  const tids: string[] = [];
  for (const [i, p] of PRODUKTE.entries()) {
    const c = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), { customerId: 'cust-2', productId: p.id, agentPrice: p.sale, settlementModel: 'full', transferredAt: D17 }), 'transfer');
    const tid = String(c.transferId); tids.push(tid);
    must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: tid, salePrice: p.sale, expectedRevision: trev(tid), soldDate: Array.isArray(sold) ? sold[i] : sold }), 'sold');
  }
  const conv = must(await life.runConvertTransfers(deps(), identity('transfers.convert_many_to_invoice'),
    { transfers: tids.map((id) => ({ id, expectedRevision: trev(id) })), customerId: 'cust-2', invoiceDate }), 'convert many');
  reload();
  return { tids, inv: String(conv.invoiceId), linien };
}
const fix = (w: Misch, invoiceDate: string, days: string | string[]) => { reload(); return imHaus(() => combined.correctCombinedSaleDatesInHouse({ invoiceId: w.inv, invoiceDate,
  saleDates: Object.fromEntries(w.tids.map((id, i) => [id, Array.isArray(days) ? days[i] : days])), reason: 'agent sold on the 17th' }, 'branch-main')); };

const partnerStand = (w: Misch): string => JSON.stringify([
  ['ein', 'pa-b'], ['zwei', 'pa-b'], ['zwei', 'pa-c']].map(([a, p]) => [a, p, r3(partnerHouse.partnerItemOpen(w.linien[a], p, 'branch-main'))]));
const partnerSicht = (w: Misch): string => JSON.stringify(partnerHouse.partnerItemsOverview('branch-main').map((p) =>
  [p.partnerId, p.openTotal, p.owedToPartner, p.owedByPartner, p.profitComputed, p.profitReleased, p.paidOut, p.contributed,
    p.items.filter((i) => Object.values(w.linien).includes(i.purchaseLineId)).length]));
/** Alles, was eine Datumskorrektur NIE ändern darf. */
const fest = (w: Misch): string => [
  all('SELECT id, invoice_number, customer_id, status, gross_amount, net_amount, vat_amount, paid_amount, due_at, created_at, final_issued_at, number_finalized_at, margin_snapshot, purchase_price_snapshot, notes FROM invoices ORDER BY id'),
  ...['invoice_lines', 'payments', 'stock_lots', 'item_participations', 'item_partner_movements', 'item_cost_entries', 'expenses', 'purchase_lines', 'customer_credits'].map((t) => all('SELECT * FROM ' + t + ' ORDER BY id')),
  all('SELECT id, quantity, stock_status, purchase_price FROM products ORDER BY id'),
  all('SELECT id, transferred_at, status, settlement_amount, invoice_id, created_at, actual_sale_price FROM agent_transfers ORDER BY id'),
  all("SELECT * FROM ledger_entries WHERE source_module NOT IN ('INVOICE','AGENT_TRANSFER_SOLD') ORDER BY id"), partnerStand(w), partnerSicht(w)].join('|');
const konten = (): string => all("SELECT account, counterparty_id, SUM(CASE WHEN direction='DEBIT' THEN CAST(ROUND(amount*1000) AS INTEGER) ELSE -CAST(ROUND(amount*1000) AS INTEGER) END) f FROM ledger_entries GROUP BY 1,2 HAVING f != 0 ORDER BY 1,2");
const abgleich = (): string => JSON.stringify(reconciliationSnapshotFor({ branchId: 'branch-main' } as never).rows.filter((r) => Math.abs(Number(r.ledger) - Number(r.domain)) > 0.0015).map((r) => [r.account, r.ledger, r.domain]));
const TAGE = ['2026-12-16', D17, '2026-12-18', D19, D20, D21, D22];
/** Tagesverlauf aus Rechnung + Verkauf (ohne Einkäufe, Kosten, Partner): Forderung und Wareneinsatz genau einmal ab dem jeweiligen Tag. */
function tagesverlauf(w: Misch, verkauft: string[], rechnung: string, zahlungen: Array<[string, number]>, t: string): void {
  for (const d of TAGE) {
    const da = PRODUKTE.filter((_, i) => (verkauft[i] <= d) || rechnung <= d);
    const ar = da.reduce((a, p) => a + p.sale, 0) - zahlungen.filter(([z]) => z <= d).reduce((a, [, b]) => a + b, 0);
    ok(near(balBis('ACCOUNTS_RECEIVABLE', d, 'cust-2'), ar), `${t} ${d} Forderung ${balBis('ACCOUNTS_RECEIVABLE', d, 'cust-2')} soll ${ar}`);
    const wa = n(`SELECT COALESCE(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END),0) FROM ledger_entries WHERE account='COGS' AND source_module IN ('INVOICE','AGENT_TRANSFER_SOLD') AND substr(occurred_at,1,10) <= ?`, [d]);
    ok(near(wa, da.reduce((a, p) => a + p.price, 0)), `${t} ${d} Wareneinsatz ${wa}`);
  }
}
const bericht = (w: Misch) => {
  reload();
  const d = loadSalesData({ branchId: 'branch-main' });
  const pays = new Map([[w.inv, useInvoiceStore.getState().getInvoicePayments(w.inv)]]) as never;
  return { gesamt: JSON.stringify(computeSalesMetrics(d.invoices, d.salesReturns)), nbr: JSON.stringify(nbr.nbrMonthTotals(useInvoiceStore.getState().invoices, pays).map((m) => ({ ...m, invoiceIds: m.invoiceIds.length }))) };
};

// ── A) Mehrfachkorrektur 22. → 17. → 19. → 17. an einer gemischten, teilbezahlten Rechnung ──
let ende: { bericht: ReturnType<typeof bericht>; partner: string; konten: string } | null = null;
{
  const w = await mischung(D22, D22);
  ok(s('SELECT status FROM invoices WHERE id = ?', [w.inv]) !== '' && n('SELECT COUNT(*) FROM invoice_lines WHERE invoice_id = ?', [w.inv]) === 3, 'A gemischte Sammelrechnung eigen + Partner angelegt');
  ok(n("SELECT COUNT(*) FROM stock_lots WHERE qty_remaining > 0") === 0, 'A alle drei Stücke aus dem Lager');
  const teil = 500;
  zahle(w.inv, 300, 'cash', D22); zahle(w.inv, 200, 'bank_transfer', D22); reload();
  const zahlungen: Array<[string, number]> = [[D22, 300], [D22, 200]];
  const f0 = fest(w), k0 = konten(), a0 = abgleich(), b0 = bericht(w), nr0 = n('SELECT COUNT(*) FROM invoices');
  ok(a0 === '[]', 'A Bestandsabgleich vor der Korrektur sauber ' + a0);
  console.log('  Vorher: offen ' + r3(4100 - teil) + ' · Partner ' + partnerStand(w));
  tagesverlauf(w, [D22, D22, D22], D22, zahlungen, 'A Start');
  let schritt = 0;
  for (const tag of [D17, D19, D17]) {
    const t = `A ${++schritt}. Korrektur auf ${tag}`;
    const lv = n('SELECT COUNT(*) FROM ledger_entries'), alt = all('SELECT * FROM ledger_entries ORDER BY rowid'), av = n('SELECT COUNT(*) FROM audit_log'), auditAlt = all('SELECT * FROM audit_log ORDER BY rowid');
    const out = fix(w, tag, tag);
    ok(out.invoiceRebooked && out.sales.length === 3, t + ': Ergebnis');
    ok(fest(w) === f0, t + ': Nummer, Beträge, Teilzahlungen mit Daten, Fälligkeit, Lager, Einkauf, Kosten, Partnerkonten unverändert');
    ok(konten() === k0 && balanced() && abgleich() === '[]', t + ': alle Kontosalden gleich, Hauptbuch = Bestand ' + abgleich());
    ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 3600), t + ': Restforderung 3600');
    ok(s('SELECT issued_at FROM invoices WHERE id = ?', [w.inv]).startsWith(tag) && w.tids.every((x) => s('SELECT sold_at FROM agent_transfers WHERE id = ?', [x]).startsWith(tag)), t + ': Tage gesetzt');
    ok(JSON.stringify(liveDays('INVOICE', w.inv)) === JSON.stringify([tag]), t + ': Rechnung genau einmal gebucht');
    ok(n('SELECT COUNT(*) FROM invoices') === nr0, t + ': keine zusätzliche Rechnung');
    tagesverlauf(w, [tag, tag, tag], tag, zahlungen, t);
    ok(all('SELECT * FROM ledger_entries ORDER BY rowid LIMIT ' + lv) === alt, t + ': alte Buchungen unberührt');
    ok(all('SELECT * FROM audit_log ORDER BY rowid LIMIT ' + av) === auditAlt
      && n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'issued_at'", [w.inv]) === schritt
      && w.tids.every((x) => n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'sold_at'", [x]) === schritt), t + ': Protokoll lückenlos');
    ok(JSON.stringify(bericht(w)) === JSON.stringify(b0), t + ': Umsatz/Gewinn/NBR vor der Vollzahlung unverändert');
    ok(wirft(() => fix(w, tag, tag)) === 'SALE_DATE_UNCHANGED', t + ': dieselbe Korrektur noch einmal bucht nichts');
  }
  zahle(w.inv, 3600, 'cash', D22); reload();
  const r = row('SELECT status, issued_at, final_issued_at, gross_amount, paid_amount FROM invoices WHERE id = ?', [w.inv]);
  ok(r.status === 'FINAL' && String(r.issued_at).startsWith(D17) && String(r.final_issued_at).startsWith(D22) && near(Number(r.paid_amount), 4100), 'A Vollzahlung: FINAL, Rechnungstag 17., Enddatum = Zahlungstag 22. ' + JSON.stringify(r));
  ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 0) && balanced(), 'A Vollzahlung: Forderung 0');
  ok(wirft(() => fix(w, D19, D19)) === 'SALE_DATE_INVOICE_FULLY_PAID', 'A nach Vollzahlung gesperrt');
  const dez = loadSalesData({ branchId: 'branch-main', startISO: '2026-12-17T00:00:00.000Z', endISO: '2026-12-18T00:00:00.000Z' });
  ok(dez.invoices.length === 1 && loadSalesData({ branchId: 'branch-main', startISO: '2026-12-18T00:00:00.000Z' }).invoices.length === 0, 'A Umsatzbericht führt sie genau einmal, am 17.');
  // Gewinnaufteilung mit den Partnern
  for (const pid of ['ein', 'zwei']) await partnerSave.settleSaleOnPrimary(s('SELECT id FROM invoice_lines WHERE invoice_id = ? AND product_id = ?', [w.inv, pid]));
  ok(abgleich() === '[]' && balanced(), 'A Abrechnung mit Partnern: Hauptbuch = Bestand ' + abgleich());
  const anteile = all("SELECT partner_id, kind, amount FROM item_partner_movements WHERE kind = 'PROFIT_SHARE' ORDER BY partner_id, amount");
  console.log('  Gewinnanteile ' + anteile + ' · Partner danach ' + partnerStand(w));
  ende = { bericht: bericht(w), partner: partnerStand(w) + anteile + partnerSicht(w), konten: konten() };
  await partnerSave.recordItemMovementOnPrimary({ purchaseLineId: w.linien.ein, partnerId: 'pa-b', kind: 'PAYOUT', amount: 50, method: 'bank', date: D22 } as never);
  ok(abgleich() === '[]' && balanced(), 'A Auszahlung an den Partner danach möglich, abgeglichen');
}

// ── B) Vergleich: dieselbe Welt, von Anfang an am 17. — Endstand muss gleich sein ──
{
  const w = await mischung(D17, D17);
  zahle(w.inv, 300, 'cash', D22); zahle(w.inv, 200, 'bank_transfer', D22); zahle(w.inv, 3600, 'cash', D22); reload();
  for (const pid of ['ein', 'zwei']) await partnerSave.settleSaleOnPrimary(s('SELECT id FROM invoice_lines WHERE invoice_id = ? AND product_id = ?', [w.inv, pid]));
  const b = bericht(w), anteile = all("SELECT partner_id, kind, amount FROM item_partner_movements WHERE kind = 'PROFIT_SHARE' ORDER BY partner_id, amount");
  ok(JSON.stringify(b) === JSON.stringify(ende!.bericht), 'B Umsatz, Gewinn, NBR/VAT wie ohne jede Korrektur\n' + JSON.stringify(b) + '\n' + JSON.stringify(ende!.bericht));
  ok(b.nbr !== '[]' && /2026-12/.test(b.nbr), 'B NBR-Monat ist der Monat der Vollzahlung ' + b.nbr);
  ok(partnerStand(w) + anteile + partnerSicht(w) === ende!.partner, 'B Gewinnanteile und Partnersalden wie ohne Korrektur');
  ok(konten() === ende!.konten, 'B Kontosalden wie ohne Korrektur');
  console.log('  Bericht ' + b.gesamt + '\n  NBR ' + b.nbr);
}

// ── C) Verschiedene Verkaufstage je Artikel, unbezahlt und mit einer Zahlung, die Grenze setzt ──
{
  const w = await mischung([D19, D20, D22], D22);
  const f0 = fest(w), k0 = konten();
  tagesverlauf(w, [D19, D20, D22], D22, [], 'C Start');
  fix(w, D21, [D17, D20, D21]);
  tagesverlauf(w, [D17, D20, D21], D21, [], 'C verschieden');
  ok(fest(w) === f0 && konten() === k0 && abgleich() === '[]', 'C unbezahlt, verschiedene Tage: alles andere gleich');
  fix(w, D17, D17); zahle(w.inv, 100, 'cash', D20); reload();
  ok(wirft(() => fix(w, D21, D21)) === 'SALE_DATE_AFTER_PAYMENT', 'C nicht hinter eine vorhandene Zahlung');
  fix(w, D19, D19); tagesverlauf(w, [D19, D19, D19], D19, [[D20, 100]], 'C mit Zahlung am 20.');
}

// ── D) Bereits abgerechneter Partnergewinn: auch wenn eine Zahlung wieder gelöscht wird, bleibt die Korrektur gesperrt ──
{
  const w = await mischung(D22, D22);
  const p = zahle(w.inv, 4100, 'cash', D22); reload();
  await partnerSave.settleSaleOnPrimary(s("SELECT id FROM invoice_lines WHERE invoice_id = ? AND product_id = 'ein'", [w.inv]));
  const pid = s('SELECT id FROM payments WHERE invoice_id = ? LIMIT 1', [w.inv]); void p;
  imHaus(() => useInvoiceStore.getState().deletePayment(pid, w.inv)); reload();
  const v = fest(w); const c = wirft(() => fix(w, D17, D17));
  console.log('  D Status ' + s('SELECT status FROM invoices WHERE id = ?', [w.inv]) + ', final_issued_at ' + (s('SELECT final_issued_at FROM invoices WHERE id = ?', [w.inv]) || '-') + ' ⇒ ' + (c || 'erlaubt'));
  ok(c === 'SALE_DATE_INVOICE_FULLY_PAID' && fest(w) === v, 'D nach Partnerabrechnung + gelöschter Zahlung gesperrt (' + c + ')');
}

console.log(fails.length === 0 ? 'PASS — combined sale date partner: ' + PASS + ' passed' : 'FAIL — combined sale date partner: ' + PASS + ' passed, ' + fails.length + ' failed');
process.exit(fails.length === 0 ? 0 : 1);
