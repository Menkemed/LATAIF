// ════════════════════════════════════════════════════════════════════════════
// v0.8.123 — „Change payment method": Verhaltenstest an echten Zeilen einer sql.js-Datenbank (Testdaten, nie Produktion).
// Run: node test/payment-method/payment-method-change.test.ts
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
    customerId: 'cust-2', productId, agentPrice: o.our ?? 130, settlementModel: model,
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


// ════════════════════════════════════════════════════════════════════════════
// v0.8.123 — „Change payment method": gemeinsamer Korrekturkern, fünf Adapter (Einkauf, Ausgabe, Rechnung, Reparatur,
// Anzahlung). Gegenbuchung + Neubuchung am ORIGINALTAG, Kartengebühr, Agentenanteil, Audit, Sync, Sperren, Rückbau.
// ════════════════════════════════════════════════════════════════════════════
const pm = await import('../../src/core/payments/payment-method-change.ts');
const pmCmd = await import('../../src/core/bridge/payment-method-commands.ts');
const { usePurchaseStore } = await import('../../src/stores/purchaseStore.ts');
const { useSupplierStore } = await import('../../src/stores/supplierStore.ts');
const { useExpenseStore } = await import('../../src/stores/expenseStore.ts');
const { useRepairStore } = await import('../../src/stores/repairStore.ts');
const { useOrderStore } = await import('../../src/stores/orderStore.ts');
const { useOrderPaymentStore } = await import('../../src/stores/orderPaymentStore.ts');
const { setOpeningCutoffForTest } = await import('../../src/core/ledger/correction-dates.ts');

const DAY = '2026-12-01';
const CTX = () => ({ branchId: 'branch-main', userId: 'user-test', now: new Date().toISOString() });
const change = (req: Record<string, unknown>) => imHaus(() => pm.changePaymentMethodInHouse(req as never, CTX()));
const ledgerCount = (): number => n('SELECT COUNT(*) FROM ledger_entries');
const changelog = (table: string, id?: string): number => n(
  `SELECT COUNT(*) FROM sync_changelog WHERE table_name = ?${id ? ' AND record_id = ?' : ''}`, id ? [table, id] : [table]);
/** Netto (Soll − Haben) eines Kontos für EINE Zahlungsquelle, optional an einem Tag. */
const net = (account: string, mod: string, id: string, day?: string): number => n(
  `SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),0) FROM ledger_entries
    WHERE account = ? AND source_module = ? AND source_id = ?${day ? ' AND substr(occurred_at,1,10) = ?' : ''}`,
  day ? [account, mod, id, day] : [account, mod, id]);
const days = (mod: string, id: string): string[] =>
  DB.exec('SELECT DISTINCT substr(occurred_at,1,10) FROM ledger_entries WHERE source_module = ? AND source_id = ?', [mod, id])[0]?.values.map((v) => String(v[0])) ?? [];
const activeFees = (mod: string, doc: string): number => n(
  "SELECT COUNT(*) FROM expenses WHERE category = 'CardFees' AND related_module = ? AND related_entity_id = ? AND COALESCE(status,'PAID') != 'CANCELLED'", [mod, doc]);
const feeSum = (mod: string, doc: string): number => n(
  "SELECT COALESCE(SUM(amount),0) FROM expenses WHERE category = 'CardFees' AND related_module = ? AND related_entity_id = ? AND COALESCE(status,'PAID') != 'CANCELLED'", [mod, doc]);
const setRate = (key: string, value: string): void => {
  DB.run('INSERT OR REPLACE INTO settings (branch_id, key, value, category, updated_at) VALUES (?, ?, ?, ?, ?)', ['branch-main', key, value, 'finance', NOW]);
};
/** Nichts geschrieben? (Hauptbuch, Audit, Änderungsprotokoll gleich) */
function snapshot(): string {
  return [ledgerCount(), n('SELECT COUNT(*) FROM audit_log'), n('SELECT COUNT(*) FROM sync_changelog'),
    n("SELECT COUNT(*) FROM expenses WHERE COALESCE(status,'') = 'CANCELLED'")].join('/');
}

function seedSupplier(): void {
  DB.run("INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES ('sup-1','branch-main','Lieferant A',1,?,?)", [NOW, NOW]);
  useSupplierStore.getState().loadSuppliers();
}
/** PUR-50 nachgestellt (Testdaten): Einkauf 01.12.2026, 1,075 BHD, sofort per Bank bezahlt. */
function pur50(): { pid: string; payId: string } {
  const p = imHaus(() => usePurchaseStore.getState().createPurchase({
    supplierId: 'sup-1', purchaseDate: DAY,
    lines: [{
      newProduct: { categoryId: 'cat-w', brand: 'Test', name: 'Teil', sku: `SKU-${Math.random().toString(36).slice(2, 8)}`, taxScheme: 'MARGIN', plannedSalePrice: 2 } as never,
      quantity: 1, unitPrice: 1.075, taxScheme: 'ZERO' as const, vatRate: 0,
    }],
    initialPayment: { amount: 1.075, method: 'bank' as const },
  } as never));
  usePurchaseStore.getState().loadPurchases();
  return { pid: p.id, payId: s('SELECT id FROM purchase_payments WHERE purchase_id = ?', [p.id]) };
}
const prev = (table: string, id: string): number => n(`SELECT revision FROM ${table} WHERE id = ?`, [id]);

// ── P1) Referenzfall PUR-50 (Testdaten): Bank → Cash am 01.12. ────────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb(); seedSupplier();
  const { pid, payId } = pur50();
  const apBefore = bal('ACCOUNTS_PAYABLE', 'sup-1');
  const rows0 = ledgerCount();
  const clPay0 = changelog('purchase_payments', payId), clLed0 = changelog('ledger_entries');
  ok(near(net('BANK', 'PURCHASE_PAYMENT', payId, DAY), -1.075), 'PUR50 Ausgang: Bank −1,075 am 01.12.');
  // Pflichtgrund
  const snap = snapshot();
  ok(wirft(() => change({ kind: 'purchase', paymentId: payId, newMethod: 'cash', reason: '  ' })) === 'PAYMENT_METHOD_REASON_REQUIRED' && snapshot() === snap,
    'PUR50 ohne Grund: abgewiesen, nichts geschrieben');
  ok(wirft(() => change({ kind: 'purchase', paymentId: payId, newMethod: 'bank', reason: 'x' })) === 'PAYMENT_METHOD_UNCHANGED', 'PUR50 gleicher Weg: abgewiesen');
  ok(wirft(() => change({ kind: 'purchase', paymentId: payId, newMethod: 'card', reason: 'x' })) === 'PAYMENT_METHOD_INVALID', 'PUR50 Karte für Einkauf: abgewiesen');
  ok(wirft(() => change({ kind: 'purchase', paymentId: payId, newMethod: 'cash', reason: 'x', expectedRevision: prev('purchases', pid) + 5 })) === 'RECORD_CHANGED' && snapshot() === snap,
    'PUR50 veraltete Fassung: abgewiesen, nichts geschrieben');
  const out = change({ kind: 'purchase', paymentId: payId, newMethod: 'cash', reason: 'Bar bezahlt, falsch erfasst', expectedRevision: prev('purchases', pid) });
  ok(out.oldMethod === 'bank' && out.newMethod === 'cash' && out.ledgerRebooked === true, `PUR50 Ergebnis bank→cash (${JSON.stringify(out)})`);
  ok(near(net('BANK', 'PURCHASE_PAYMENT', payId, DAY), 0), 'PUR50 Bank am 01.12.: +1,075 Korrektur → netto 0');
  ok(near(net('CASH', 'PURCHASE_PAYMENT', payId, DAY), -1.075), 'PUR50 Cash am 01.12.: −1,075');
  ok(n("SELECT COUNT(*) FROM ledger_entries WHERE source_module='PURCHASE_PAYMENT' AND source_id=? AND account='BANK' AND direction='DEBIT' AND substr(occurred_at,1,10)=?", [payId, DAY]) === 1,
    'PUR50 genau eine Bank-Gegenbuchung +1,075 am 01.12.');
  ok(JSON.stringify(days('PURCHASE_PAYMENT', payId)) === JSON.stringify([DAY]), `PUR50 alle Buchungen am Originaltag (${days('PURCHASE_PAYMENT', payId)})`);
  ok(near(bal('ACCOUNTS_PAYABLE', 'sup-1'), apBefore), 'PUR50 Lieferantenschuld unverändert');
  ok(ledgerCount() === rows0 + 4, `PUR50 nur neue Zeilen (2 Gegen-, 2 Neubuchung) — alte unverändert (${ledgerCount() - rows0})`);
  const pr = DB.exec('SELECT id, amount, method, substr(paid_at,1,10) FROM purchase_payments WHERE purchase_id = ?', [pid])[0].values;
  ok(pr.length === 1 && pr[0][0] === payId && near(Number(pr[0][1]), 1.075) && pr[0][2] === 'cash' && pr[0][3] === DAY,
    'PUR50 Zahlung: Kennung, Betrag, Tag gleich — Weg cash');
  ok(n("SELECT COUNT(*) FROM purchase_edits WHERE purchase_id = ? AND kinds LIKE '%PAYMENT_METHOD%'", [pid]) === 1, 'PUR50 Bearbeitungsverlauf am Einkauf');
  ok(n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'payment_method' AND new_value LIKE '%cash%' AND new_value LIKE '%falsch erfasst%'", [payId]) === 1,
    'PUR50 Audit-Eintrag (neuer Weg + Grund)');
  ok(changelog('purchase_payments', payId) > clPay0 && changelog('ledger_entries') === clLed0 + 4, 'PUR50 Sync: Zahlung + 4 Buchungen im Änderungsprotokoll');
  ok(balanced(), 'PUR50 Hauptbuch ausgeglichen');
  // Wiederholte Korrekturen (mehrere Zyklen): cash → benefit → bank.
  change({ kind: 'purchase', paymentId: payId, newMethod: 'benefit', reason: 'zweiter Fehler' });
  change({ kind: 'purchase', paymentId: payId, newMethod: 'bank', reason: 'doch Bank' });
  ok(near(net('BANK', 'PURCHASE_PAYMENT', payId, DAY), -1.075) && near(net('CASH', 'PURCHASE_PAYMENT', payId, DAY), 0) && near(net('BENEFIT', 'PURCHASE_PAYMENT', payId, DAY), 0),
    'REPEAT drei Wechsel: nur der letzte Weg trägt das Geld');
  ok(JSON.stringify(days('PURCHASE_PAYMENT', payId)) === JSON.stringify([DAY]) && near(bal('ACCOUNTS_PAYABLE', 'sup-1'), apBefore) && balanced(),
    'REPEAT alles am 01.12., Schuld unverändert, ausgeglichen');
  // Sperren: Stichtag, gemeldetes Quartal.
  const snap2 = snapshot();
  setOpeningCutoffForTest('2026-12-02');
  ok(wirft(() => change({ kind: 'purchase', paymentId: payId, newMethod: 'cash', reason: 'x' })) === 'CORRECTION_BEFORE_OPENING_CUTOFF' && snapshot() === snap2, 'LOCK vor dem Buchungsstichtag');
  setOpeningCutoffForTest(null);
  DB.run(`INSERT INTO vat_filings (id, branch_id, year, quarter, filed_at, filed_by, invoice_count, snapshot_json, created_at)
    VALUES ('vf-pm', 'branch-main', 2026, 4, ?, 'user-test', 0, '{}', ?)`, [new Date().toISOString(), new Date().toISOString()]);
  ok(wirft(() => change({ kind: 'purchase', paymentId: payId, newMethod: 'cash', reason: 'x' })) === 'VAT_PERIOD_FILED' && snapshot() === snap2, 'LOCK Quartal Q4/2026 gemeldet');
  DB.run(`DELETE FROM vat_filings WHERE id = 'vf-pm'`);
  // Rückbau: Audit scheitert → nichts bleibt (Buchung, Zeile, Verlauf).
  DB.run('ALTER TABLE audit_log RENAME TO audit_log_off');
  const threw = wirft(() => change({ kind: 'purchase', paymentId: payId, newMethod: 'cash', reason: 'Rückbau' }));
  DB.run('ALTER TABLE audit_log_off RENAME TO audit_log');
  ok(threw !== '' && snapshot() === snap2 && s('SELECT method FROM purchase_payments WHERE id = ?', [payId]) === 'bank'
    && n("SELECT COUNT(*) FROM purchase_edits WHERE purchase_id = ?", [pid]) === 3, `ROLLBACK Fehler im Audit → alles zurück (${threw})`);
  // PC2: derselbe Auftrag, Wiederholung = eingefroren (keine Doppelbuchung).
  const idn = identity('payments.change_method', 'pm-1');
  const body = { kind: 'purchase', paymentId: payId, newMethod: 'cash', reason: 'PC2 Korrektur', expectedRevision: prev('purchases', pid) };
  const r1 = await pmCmd.runChangePaymentMethod(deps() as never, idn as never, body);
  const rowsAfter = ledgerCount();
  const r2 = await pmCmd.runChangePaymentMethod(deps() as never, idn as never, body);
  ok((r1 as { kind: string }).kind === 'ok' && (r2 as { replayed?: boolean }).replayed === true && ledgerCount() === rowsAfter,
    `PC2 Auftrag ok, Wiederholung eingefroren, keine Doppelbuchung (${JSON.stringify(r2).slice(0, 120)})`);
  ok(near(net('CASH', 'PURCHASE_PAYMENT', payId, DAY), -1.075) && near(net('BANK', 'PURCHASE_PAYMENT', payId, DAY), 0), 'PC2 Ergebnis = Primary-Ergebnis');
  const stale = await pmCmd.runChangePaymentMethod(deps() as never, identity('payments.change_method') as never, { ...body, newMethod: 'bank', expectedRevision: 1 });
  ok(code(stale) === 'RECORD_CHANGED', `PC2 veraltete Fassung → RECORD_CHANGED (${code(stale)})`);
  let pe = '';
  try { pmCmd.parseChangePaymentMethod({ ...body, extra: 1 }); } catch (e) { pe = (e as { code?: string }).code ?? ''; }
  ok(pe === 'PAYMENT_METHOD_PAYLOAD_INVALID', 'PC2 unbekanntes Feld abgewiesen');
  // Ausgeschlossen: Guthaben/Verrechnung.
  DB.run(`INSERT INTO purchase_payments (id, purchase_id, amount, method, paid_at, created_at) VALUES ('pp-credit', ?, 0.5, 'credit', ?, ?)`, [pid, DAY, NOW]);
  ok(wirft(() => change({ kind: 'purchase', paymentId: 'pp-credit', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY', 'EXCL Guthaben-Einlösung: keine Geldbewegung');
}

// ── E) Ausgabe ─────────────────────────────────────────────────────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  const e = useExpenseStore.getState().createExpense({ category: 'Miscellaneous', amount: 40, paymentMethod: 'bank', expenseDate: DAY, payNow: true } as never);
  const payId = s('SELECT id FROM expense_payments WHERE expense_id = ?', [e.id]);
  ok(near(net('BANK', 'EXPENSE_PAYMENT', payId, DAY), -40), 'EXP Ausgang Bank −40 am 01.12.');
  change({ kind: 'expense', paymentId: payId, newMethod: 'cash', reason: 'bar', expectedRevision: prev('expenses', e.id) });
  ok(near(net('BANK', 'EXPENSE_PAYMENT', payId, DAY), 0) && near(net('CASH', 'EXPENSE_PAYMENT', payId, DAY), -40), 'EXP Bank netto 0, Cash −40 am 01.12.');
  ok(s('SELECT payment_method FROM expenses WHERE id = ?', [e.id]) === 'cash' && s('SELECT method FROM expense_payments WHERE id = ?', [payId]) === 'cash', 'EXP Zahlung und Anzeige-Weg cash');
  ok(balanced() && JSON.stringify(days('EXPENSE_PAYMENT', payId)) === JSON.stringify([DAY]), 'EXP Originaltag, ausgeglichen');
  // Sync-Vertrag: jede Protokollzeile ist eine vom Server erlaubte Operation (sonst wiese er den ganzen Push ab).
  const man = JSON.parse(src('src/core/sync/sync-business-schema.json')).tables as Record<string, { allowed_operations: string[] }>;
  const bad = (DB.exec('SELECT DISTINCT table_name, action FROM sync_changelog')[0]?.values ?? []).filter(([t, a]) => !man[String(t)]?.allowed_operations.includes(String(a)));
  ok(bad.length === 0 && n("SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'expense_payments' AND record_id = ? AND action = 'insert'", [payId]) >= 1,
    `EXP Sync-Vertrag: nur erlaubte Operationen, expense_payments als insert (${JSON.stringify(bad)})`);
  useExpenseStore.getState().loadExpenses();
  const st = useExpenseStore.getState();
  ok((st.expensePayments ?? []).some((p) => p.id === payId && p.method === 'cash'), 'EXP Zahlungen reisen mit der Liste (PC2 liest dasselbe)');
}

// ── I) Rechnung: Karte ↔ Bar, Gebühren, Agentenanteil (I collected, Deduct Card Fees) ─────
{
  const w = await welt({ deductCardFees: true });
  const payId = pay(w.invId, 250, 'card', 'normal');
  const payDay = s('SELECT substr(received_at,1,10) FROM payments WHERE id = ?', [payId]);
  ok(near(fees(w.invId), 5.5) && near(st(w.tid).share, 57.25), `INV Start: Gebühr 5,5, Anteil 57,25 (${st(w.tid).share})`);
  const vat0 = invVat(w.invId);
  // Der alte Weg (updatePayment, Auswahl) ist auf dieselbe Regel umgestellt.
  const snap = snapshot();
  ok(wirft(() => imHaus(() => useInvoiceStore.getState().updatePayment(payId, w.invId, { method: 'cash' }))) === 'PAYMENT_METHOD_REASON_REQUIRED' && snapshot() === snap,
    'UPD updatePayment ohne Grund: abgewiesen, nichts geschrieben');
  ok(wirft(() => imHaus(() => useInvoiceStore.getState().updatePayment(payId, w.invId, { method: 'cash', amount: 200 }))) === 'PAYMENT_METHOD_CHANGE_ALONE' && snapshot() === snap,
    'UPD Weg + Betrag zusammen: abgewiesen');
  useInvoiceStore.getState().updatePayment(payId, w.invId, { method: 'cash', reason: 'Kunde zahlte bar' });
  ok(s('SELECT method FROM payments WHERE id = ?', [payId]) === 'cash' && s('SELECT card_brand FROM payments WHERE id = ?', [payId]) === '', 'INV card → cash (über updatePayment mit Grund)');
  ok(near(fees(w.invId), 0) && activeFees('invoice', w.invId) === 0, 'INV alte Kartengebühr storniert');
  ok(near(net('CARD_CLEARING', 'PAYMENT', payId), 0) && near(net('CASH', 'PAYMENT', payId, payDay), 250), 'INV Clearing netto 0, Cash +250 am Zahltag');
  ok(near(bal('EXPENSES_OPERATING'), 0), 'INV Gebührenaufwand zurückgenommen');
  ok(near(st(w.tid).share, 60), `INV Anteil ohne Gebühr neu: 60 (${st(w.tid).share})`);
  ok(near(invVat(w.invId), vat0), 'INV VAT unverändert');
  // Bereits bezahlter Anteil wird nicht blockiert → Rückforderung.
  imHaus(() => share.payAgentShare({ transferId: w.tid, amount: 60, method: 'cash', date: TODAY }));
  change({ kind: 'invoice', paymentId: payId, newMethod: 'card', cardBrand: 'amex', reason: 'doch Amex' });
  ok(near(fees(w.invId), 6.25) && activeFees('invoice', w.invId) === 1, `INV cash → Amex: eine Gebühr 6,25 (${fees(w.invId)})`);
  ok(near(st(w.tid).share, 56.875) && near(st(w.tid).outstanding, -3.125), `INV Anteil 56,875, bezahlt 60 → Rückforderung 3,125 (${JSON.stringify(st(w.tid))})`);
  ok(near(payable(), -3.125), `INV Hauptbuch: Agent schuldet 3,125 zurück (${payable()})`);
  // Amex → Debit: ohne Satz gesperrt, mit Satz neu gebucht (keine doppelte Gebühr).
  const snap3 = snapshot();
  ok(wirft(() => change({ kind: 'invoice', paymentId: payId, newMethod: 'card', cardBrand: 'debit', reason: 'Debit' })) === 'CARD_FEE_NOT_CONFIGURED' && snapshot() === snap3,
    'INV Debit ohne Satz: abgewiesen, nichts geschrieben');
  setRate('finance.card_fee_rate_debit', '1.0');
  change({ kind: 'invoice', paymentId: payId, newMethod: 'card', cardBrand: 'debit', reason: 'Debit' });
  ok(near(fees(w.invId), 2.5) && activeFees('invoice', w.invId) === 1, `INV Amex → Debit: eine Gebühr 2,5 (${fees(w.invId)})`);
  ok(near(net('CARD_CLEARING', 'PAYMENT', payId, payDay), 250) && near(net('CASH', 'PAYMENT', payId), 0), 'INV Geld wieder im Clearing, Cash netto 0');
  ok(near(st(w.tid).share, 58.75), `INV Anteil nach Debit-Gebühr 58,75 (${st(w.tid).share})`);
  ok(wirft(() => change({ kind: 'invoice', paymentId: payId, newMethod: 'card', cardBrand: 'debit', reason: 'x' })) === 'PAYMENT_METHOD_UNCHANGED', 'INV gleiche Karte: abgewiesen');
  ok(balanced() && near(invVat(w.invId), vat0) && near(bal('ACCOUNTS_RECEIVABLE', 'cust-1'), 0), 'INV ausgeglichen, VAT und Forderung unverändert');
  ok(JSON.stringify(days('PAYMENT', payId)) === JSON.stringify([payDay]), 'INV alle Geldbuchungen am Zahltag');
  // Geschützt: bereits (teilweise) erstattete Kartengebühr.
  DB.run(`INSERT INTO ledger_entries (id, branch_id, entry_no, transaction_id, occurred_at, recorded_at, account, direction, amount, currency, source_module, source_id, metadata_json, created_by, created_at)
    VALUES ('le-ref', 'branch-main', 900001, 'g-ref', ?, ?, 'EXPENSES_OPERATING', 'CREDIT', 0.1, 'BHD', 'REFUND', 'r-1', ?, 'user-test', ?)`,
    [NOW, NOW, JSON.stringify({ category: 'CardFeesRefund', invoiceId: w.invId }), NOW]);
  DB.run(`INSERT INTO ledger_entries (id, branch_id, entry_no, transaction_id, occurred_at, recorded_at, account, direction, amount, currency, source_module, source_id, metadata_json, created_by, created_at)
    VALUES ('le-ref2', 'branch-main', 900002, 'g-ref', ?, ?, 'CARD_CLEARING', 'DEBIT', 0.1, 'BHD', 'REFUND', 'r-1', '{}', 'user-test', ?)`, [NOW, NOW, NOW]);
  ok(wirft(() => change({ kind: 'invoice', paymentId: payId, newMethod: 'cash', reason: 'x' })) === 'CARD_FEE_REFUNDED', 'PROT erstattete Kartengebühr: abgewiesen');
  DB.run("DELETE FROM ledger_entries WHERE id IN ('le-ref','le-ref2')");
  // Ausgeschlossen: Anrechnung einer Anzahlung / Guthaben (kein Geld).
  DB.run(`INSERT INTO payments (id, branch_id, invoice_id, amount, method, received_at, created_at) VALUES ('pay-dep', 'branch-main', ?, 1, 'order_deposit', ?, ?)`, [w.invId, NOW, NOW]);
  DB.run(`INSERT INTO payments (id, branch_id, invoice_id, amount, method, received_at, created_at) VALUES ('pay-cr', 'branch-main', ?, 1, 'credit', ?, ?)`, [w.invId, NOW, NOW]);
  ok(wirft(() => change({ kind: 'invoice', paymentId: 'pay-dep', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY'
    && wirft(() => change({ kind: 'invoice', paymentId: 'pay-cr', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY', 'EXCL Anzahlungs-Anrechnung und Guthaben: abgewiesen');
}

// ── R) Reparatur: Karte → Bank ──────────────────────────────────────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  DB.run(`INSERT INTO repairs (id, branch_id, repair_number, customer_id, issue_description, received_at, status, internal_cost, created_at, updated_at)
    VALUES ('rep-1', 'branch-main', 'REP-1', 'cust-1', 'Band', ?, 'received', 0, ?, ?)`, [`${DAY}T09:00:00.000Z`, NOW, NOW]);
  useRepairStore.getState().loadRepairs();
  imHaus(() => useRepairStore.getState().updateRepair('rep-1', { chargeToCustomer: 100, customerPaidFrom: 'card', customerCardBrand: 'normal' } as never));
  const payId = s('SELECT customer_payment_ledger_id FROM repairs WHERE id = ?', ['rep-1']);
  const payDay = days('REPAIR_PAYMENT', payId)[0];
  ok(payId !== '' && near(net('CARD_CLEARING', 'REPAIR_PAYMENT', payId), 100) && near(feeSum('repair', 'rep-1'), 2.2), `REP Start: Karte 100, Gebühr 2,2 (${feeSum('repair', 'rep-1')})`);
  change({ kind: 'repair', paymentId: payId, newMethod: 'bank', reason: 'Überweisung', expectedRevision: prev('repairs', 'rep-1') });
  ok(near(net('CARD_CLEARING', 'REPAIR_PAYMENT', payId), 0) && near(net('BANK', 'REPAIR_PAYMENT', payId, payDay), 100), 'REP Clearing netto 0, Bank +100 am Zahltag');
  ok(activeFees('repair', 'rep-1') === 0, 'REP Kartengebühr storniert');
  ok(s('SELECT customer_paid_from FROM repairs WHERE id = ?', ['rep-1']) === 'bank' && s('SELECT customer_payment_method FROM repairs WHERE id = ?', ['rep-1']) === 'bank'
    && s('SELECT customer_payment_ledger_id FROM repairs WHERE id = ?', ['rep-1']) === payId, 'REP Formularfeld + gebuchter Weg bank, Kennung gleich');
  const rows = ledgerCount();
  useRepairStore.getState().loadRepairs();
  imHaus(() => useRepairStore.getState().updateRepair('rep-1', { notes: 'nur Notiz' } as never));
  ok(ledgerCount() === rows && activeFees('repair', 'rep-1') === 0, 'REP späteres Speichern des Formulars bucht nichts nach (kein Doppel)');
  ok(balanced(), 'REP ausgeglichen');
  DB.run("UPDATE repairs SET invoice_id = 'inv-x' WHERE id = 'rep-1'");
  ok(wirft(() => change({ kind: 'repair', paymentId: payId, newMethod: 'cash', reason: 'x' })) === 'PAYMENT_ON_INVOICE', 'REP abgerechnete Reparatur: auf der Rechnung ändern');
}

// ── O) Anzahlung am Auftrag: Karte → Bar ───────────────────────────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  DB.run(`INSERT INTO orders (id, branch_id, order_number, customer_id, requested_brand, requested_model, status, created_at, updated_at)
    VALUES ('ord-1', 'branch-main', 'ORD-1', 'cust-1', 'Rolex', 'Daytona', 'pending', ?, ?)`, [NOW, NOW]);
  useOrderStore.getState().loadOrders();
  const p = imHaus(() => useOrderPaymentStore.getState().addPayment({ orderId: 'ord-1', amount: 50, paidAt: DAY, method: 'card', cardBrand: 'normal' } as never));
  ok(near(net('CARD_CLEARING', 'ORDER_PAYMENT', p.id, DAY), 50) && near(feeSum('order', 'ord-1'), 1.1), `ORD Start: Karte 50, Gebühr 1,1 (${feeSum('order', 'ord-1')})`);
  const dep0 = bal('CUSTOMER_DEPOSITS', 'cust-1'), cr0 = bal('CUSTOMER_CREDIT', 'cust-1');
  change({ kind: 'order', paymentId: p.id, newMethod: 'cash', reason: 'bar', expectedRevision: prev('orders', 'ord-1') });
  ok(near(net('CARD_CLEARING', 'ORDER_PAYMENT', p.id), 0) && near(net('CASH', 'ORDER_PAYMENT', p.id, DAY), 50), 'ORD Clearing netto 0, Cash +50 am 01.12.');
  ok(activeFees('order', 'ord-1') === 0 && s('SELECT method FROM order_payments WHERE id = ?', [p.id]) === 'cash', 'ORD Gebühr storniert, Weg cash');
  ok(near(bal('CUSTOMER_DEPOSITS', 'cust-1'), dep0) && near(bal('CUSTOMER_CREDIT', 'cust-1'), cr0) && balanced(), 'ORD Kundenanzahlung/-guthaben unverändert, ausgeglichen');
  change({ kind: 'order', paymentId: p.id, newMethod: 'card', cardBrand: 'normal', reason: 'doch Karte' });
  ok(activeFees('order', 'ord-1') === 1 && near(feeSum('order', 'ord-1'), 1.1) && near(net('CARD_CLEARING', 'ORDER_PAYMENT', p.id, DAY), 50), 'ORD zurück auf Karte: genau eine Gebühr');
  DB.run("UPDATE order_payments SET converted_to_invoice = 1 WHERE id = ?", [p.id]);
  ok(wirft(() => change({ kind: 'order', paymentId: p.id, newMethod: 'cash', reason: 'x' })) === 'PAYMENT_ON_INVOICE', 'ORD auf die Rechnung übertragen: abgewiesen');
}

// ── N) Owner 04.12.2026 — alle übrigen echten Geldzahlungen (derselbe Kern) ─────────────
const scrapH = await import('../../src/core/metals/scrap-house.ts');
const money = await import('../../src/core/finance/money-house.ts');
const { useBankingStore } = await import('../../src/stores/bankingStore.ts');
const T0 = `${DAY}T00:00:00Z`;
/** Ein Fall: Ausgangsbuchung über die echte Buchungsfunktion, dann „Change method" mit den üblichen Beweisen. */
function fall(p: {
  tag: string; kind: string; id: string; mod: string; src?: string; from: string; to: string; fromAcc: string; toAcc: string;
  amount: number; sign: 1 | -1; table: string; col: string; rowId?: string; rev?: () => number; keep?: [string, string];
}): void {
  const sid = p.src ?? p.id;
  const keep0 = p.keep ? bal(p.keep[0], p.keep[1]) : 0;
  const rows0 = ledgerCount();
  ok(near(net(p.fromAcc, p.mod, sid, DAY), p.sign * p.amount), `${p.tag} Ausgang ${p.fromAcc} ${p.sign * p.amount} am 01.12.`);
  const snap = snapshot();
  ok(wirft(() => change({ kind: p.kind, paymentId: p.id, newMethod: p.to, reason: 'x', expectedMethod: p.to })) === 'RECORD_CHANGED' && snapshot() === snap,
    `${p.tag} gesehener Weg veraltet → RECORD_CHANGED, nichts geschrieben`);
  if (p.rev) {
    ok(wirft(() => change({ kind: p.kind, paymentId: p.id, newMethod: p.to, reason: 'x', expectedRevision: p.rev!() + 3 })) === 'RECORD_CHANGED' && snapshot() === snap,
      `${p.tag} veraltete Fassung → RECORD_CHANGED`);
  }
  ok(wirft(() => change({ kind: p.kind, paymentId: p.id, newMethod: p.to, reason: ' ' })) === 'PAYMENT_METHOD_REASON_REQUIRED', `${p.tag} ohne Grund abgewiesen`);
  const out = change({ kind: p.kind, paymentId: p.id, newMethod: p.to, reason: `${p.tag} falsch erfasst`, expectedMethod: p.from,
    ...(p.rev ? { expectedRevision: p.rev() } : {}) });
  ok(out.ledgerRebooked === true && out.oldMethod === p.from && out.newMethod === p.to, `${p.tag} Ergebnis ${p.from}→${p.to}`);
  ok(near(net(p.fromAcc, p.mod, sid, DAY), 0) && near(net(p.toAcc, p.mod, sid, DAY), p.sign * p.amount),
    `${p.tag} ${p.fromAcc} netto 0, ${p.toAcc} ${p.sign * p.amount} am 01.12. (${net(p.fromAcc, p.mod, sid, DAY)} / ${net(p.toAcc, p.mod, sid, DAY)})`);
  ok(JSON.stringify(days(p.mod, sid)) === JSON.stringify([DAY]), `${p.tag} alle Buchungen am Originaltag (${days(p.mod, sid)})`);
  ok(p.table === '-' || s(`SELECT ${p.col} FROM ${p.table} WHERE id = ?`, [p.rowId ?? p.id]) === p.to, `${p.tag} Zeile trägt den neuen Weg`);
  ok(!p.keep || near(bal(p.keep[0], p.keep[1]), keep0), `${p.tag} Gegenkonto unverändert`);
  ok(n("SELECT COUNT(*) FROM audit_log WHERE field_name = 'payment_method' AND new_value LIKE ?", [`%${p.tag} falsch erfasst%`]) === 1, `${p.tag} Audit mit Grund`);
  ok(ledgerCount() > rows0 && balanced(), `${p.tag} nur neue Zeilen, ausgeglichen`);
  ok(wirft(() => change({ kind: p.kind, paymentId: p.id, newMethod: p.to, reason: 'x' })) === 'PAYMENT_METHOD_UNCHANGED', `${p.tag} zweites Mal gleicher Weg: abgewiesen`);
}
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb(); seedSupplier();
  const P = posting;
  // Agentenabrechnung (Legacy, ohne Rechnung): Bank → Cash.
  seedProduct('p-ag', 50, 'MARGIN');
  DB.run(`INSERT INTO agents (id, branch_id, name, customer_id, created_at, updated_at) VALUES ('ag-1','branch-main','Agent A','cust-2',?,?)`, [NOW, NOW]);
  DB.run(`INSERT INTO agent_transfers (id, branch_id, transfer_number, agent_id, product_id, agent_price, commission_rate, status, transferred_at, created_at, updated_at)
    VALUES ('at-1','branch-main','TRF-1','ag-1','p-ag',150,0,'sold',?,?,?)`, [NOW, NOW, NOW]);
  DB.run(`INSERT INTO agent_settlement_payments (id, transfer_id, amount, method, paid_at, note, created_at) VALUES ('asp-1','at-1',120,'bank',?,'Final',?)`, [DAY, NOW]);
  imHaus(() => P.postAgentSettlementPayment({ id: 'asp-1', transferId: 'at-1', amount: 120, method: 'bank', paidAt: DAY }, 'cust-2'));
  fall({ tag: 'AGS', kind: 'agent_settlement', id: 'asp-1', mod: 'AGENT_SETTLEMENT', from: 'bank', to: 'cash', fromAcc: 'BANK', toAcc: 'CASH',
    amount: 120, sign: 1, table: 'agent_settlement_payments', col: 'method', rev: () => prev('agent_transfers', 'at-1'), keep: ['ACCOUNTS_RECEIVABLE', 'cust-2'] });
  ok(n("SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'agent_settlement_payments' AND record_id = 'asp-1' AND action = 'insert'") >= 1, 'AGS Sync: Zeile als insert (Vertrag: insert/delete)');
  DB.run("UPDATE agent_transfers SET invoice_id = 'inv-x' WHERE id = 'at-1'");
  ok(wirft(() => change({ kind: 'agent_settlement', paymentId: 'asp-1', newMethod: 'bank', reason: 'x' })) === 'PAYMENT_ON_INVOICE', 'AGS umgewandelt: auf der Rechnung ändern');
  DB.run("UPDATE agent_transfers SET invoice_id = NULL WHERE id = 'at-1'");

  // Agentenanteil: Auszahlung Cash → Benefit, Rückzahlung Bank → Cash; Verrechnung/Anteil ausgeschlossen.
  DB.run(`INSERT INTO agent_transfers (id, branch_id, transfer_number, agent_id, product_id, agent_price, commission_rate, status, transferred_at, created_at, updated_at)
    VALUES ('at-2','branch-main','TRF-2','ag-1','p-ag',150,0,'sold',?,?,?)`, [NOW, NOW, NOW]);
  for (const [id, kind, method, amt] of [['asm-pay', 'PAYMENT', 'cash', 30], ['asm-rep', 'REPAYMENT', 'bank', 5], ['asm-share', 'SHARE', null, 35]] as const) {
    DB.run(`INSERT INTO agent_share_movements (id, branch_id, transfer_id, agent_id, kind, amount, method, occurred_at, created_at)
      VALUES (?, 'branch-main', 'at-2', 'ag-1', ?, ?, ?, ?, ?)`, [id, kind, amt, method, T0, NOW]);
    imHaus(() => P.postAgentShareMovement({ id, agentId: 'ag-1', transferId: 'at-2', kind, amount: amt, method, occurredAt: T0 }));
  }
  fall({ tag: 'ASH', kind: 'agent_share', id: 'asm-pay', mod: 'AGENT_SHARE', from: 'cash', to: 'benefit', fromAcc: 'CASH', toAcc: 'BENEFIT',
    amount: 30, sign: -1, table: 'agent_share_movements', col: 'method', rev: () => prev('agent_transfers', 'at-2'), keep: ['COMMISSION_PAYABLE_AGENT', 'ag-1'] });
  fall({ tag: 'ASR', kind: 'agent_share', id: 'asm-rep', mod: 'AGENT_SHARE', from: 'bank', to: 'cash', fromAcc: 'BANK', toAcc: 'CASH',
    amount: 5, sign: 1, table: 'agent_share_movements', col: 'method', rev: () => prev('agent_transfers', 'at-2') });
  ok(wirft(() => change({ kind: 'agent_share', paymentId: 'asm-share', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY', 'ASH Anteil selbst: keine Geldbewegung');

  // Partner: Einlage Bank → Cash (Zahlstatus bleibt).
  DB.run(`INSERT INTO partners (id, branch_id, name, created_at, updated_at) VALUES ('pa-1','branch-main','Partner P',?,?)`, [NOW, NOW]);
  DB.run(`INSERT INTO partner_transactions (id, branch_id, partner_id, transaction_number, type, amount, method, transaction_date, created_at, payment_status)
    VALUES ('pt-1','branch-main','pa-1','PST-1','INVESTMENT',500,'bank',?,?,'PENDING')`, [DAY, NOW]);
  imHaus(() => P.postPartnerTransaction({ id: 'pt-1', partnerId: 'pa-1', type: 'INVESTMENT', amount: 500, method: 'bank', transactionDate: DAY, transactionNumber: 'PST-1' }));
  fall({ tag: 'PTX', kind: 'partner', id: 'pt-1', mod: 'PARTNER_TX', from: 'bank', to: 'cash', fromAcc: 'BANK', toAcc: 'CASH',
    amount: 500, sign: 1, table: 'partner_transactions', col: 'method', keep: ['PARTNER_EQUITY', 'pa-1'] });
  ok(s("SELECT payment_status FROM partner_transactions WHERE id = 'pt-1'") === 'PENDING', 'PTX Zahlstatus unverändert');

  // Partner-Artikelbeteiligung: Auszahlung Benefit → Bank; Verrechnung ausgeschlossen.
  DB.run(`INSERT INTO item_partner_movements (id, branch_id, purchase_id, purchase_line_id, partner_id, kind, amount, method, occurred_at, created_at)
    VALUES ('ipm-1','branch-main','pu-x','pl-x','pa-1','PAYOUT',80,'benefit',?,?)`, [T0, NOW]);
  imHaus(() => P.postItemPartnerMovement({ id: 'ipm-1', partnerId: 'pa-1', kind: 'PAYOUT', amount: 80, method: 'benefit', occurredAt: T0, purchaseLineId: 'pl-x' }));
  fall({ tag: 'IPM', kind: 'partner_item', id: 'ipm-1', mod: 'PARTNER_ITEM', from: 'benefit', to: 'bank', fromAcc: 'BENEFIT', toAcc: 'BANK',
    amount: 80, sign: -1, table: 'item_partner_movements', col: 'method', keep: ['PARTNER_ITEM_BALANCE', 'pa-1'] });
  DB.run(`INSERT INTO item_partner_movements (id, branch_id, purchase_id, purchase_line_id, partner_id, kind, amount, method, occurred_at, created_at)
    VALUES ('ipm-off','branch-main','pu-x','pl-x','pa-1','PAYOUT',10,'offset',?,?)`, [T0, NOW]);
  ok(wirft(() => change({ kind: 'partner_item', paymentId: 'ipm-off', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY', 'IPM Verrechnung: keine Geldbewegung');

  // Metallverkauf: Karte → Bank (ohne Kartengebühr, wie beim Erfassen) und Bank → Karte.
  DB.run(`INSERT INTO precious_metals (id, branch_id, metal_type, karat, weight_grams, status, created_at, updated_at)
    VALUES ('pm-1','branch-main','gold','21K',10,'sold',?,?)`, [NOW, NOW]);
  DB.run(`INSERT INTO metal_payments (id, metal_id, amount, method, paid_at, created_at) VALUES ('mp-1','pm-1',250,'card',?,?)`, [DAY, NOW]);
  imHaus(() => P.postMetalPayment({ id: 'mp-1', metalId: 'pm-1', amount: 250, method: 'card', paidAt: DAY }));
  const fees0 = n("SELECT COUNT(*) FROM expenses WHERE category = 'CardFees'");
  fall({ tag: 'MET', kind: 'metal', id: 'mp-1', mod: 'METAL_PAYMENT', from: 'card', to: 'bank', fromAcc: 'CARD_CLEARING', toAcc: 'BANK',
    amount: 250, sign: 1, table: 'metal_payments', col: 'method', rev: () => prev('precious_metals', 'pm-1') });
  ok(wirft(() => change({ kind: 'metal', paymentId: 'mp-1', newMethod: 'benefit', reason: 'x' })) === 'PAYMENT_METHOD_INVALID', 'MET Benefit gibt es beim Metallverkauf nicht');
  change({ kind: 'metal', paymentId: 'mp-1', newMethod: 'card', reason: 'doch Karte' });
  ok(n("SELECT COUNT(*) FROM expenses WHERE category = 'CardFees'") === fees0 && near(net('CARD_CLEARING', 'METAL_PAYMENT', 'mp-1', DAY), 250),
    'MET zurück auf Karte: keine Kartengebühr (Modul ohne Gebühr), Clearing 250');

  // Darlehen + Rückzahlung: Cash → Bank; Verrechnung ausgeschlossen; „Edit Loan" ändert das Konto nicht mehr still.
  DB.run(`INSERT INTO debts (id, branch_id, loan_number, direction, counterparty, customer_id, amount, source, status, created_at, updated_at)
    VALUES ('d-1','branch-main','LOA-1','MONEY_GIVEN','Endkunde','cust-1',300,'cash','OPEN',?,?)`, [T0, NOW]);
  imHaus(() => P.postLoanCreated({ id: 'd-1', loanNumber: 'LOA-1', direction: 'MONEY_GIVEN', counterparty: 'Endkunde', amount: 300, source: 'cash', createdAt: T0 } as never));
  DB.run(`INSERT INTO debt_payments (id, debt_id, amount, source, paid_at, created_at) VALUES ('dp-1','d-1',100,'benefit',?,?)`, [T0, NOW]);
  imHaus(() => P.postLoanPayment({ id: 'dp-1', debtId: 'd-1', amount: 100, source: 'benefit', paidAt: T0 } as never, 'MONEY_GIVEN'));
  const lr0 = bal('LOAN_RECEIVABLE');
  fall({ tag: 'LOA', kind: 'loan', id: 'd-1', mod: 'LOAN', from: 'cash', to: 'bank', fromAcc: 'CASH', toAcc: 'BANK',
    amount: 300, sign: -1, table: 'debts', col: 'source', rev: () => prev('debts', 'd-1') });
  fall({ tag: 'LOP', kind: 'loan_payment', id: 'dp-1', mod: 'LOAN_PAYMENT', from: 'benefit', to: 'cash', fromAcc: 'BENEFIT', toAcc: 'CASH',
    amount: 100, sign: 1, table: 'debt_payments', col: 'source', rev: () => prev('debts', 'd-1') });
  ok(near(bal('LOAN_RECEIVABLE'), lr0), 'LOA Darlehensforderung unverändert');
  ok(n("SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'debt_payments' AND record_id = 'dp-1' AND action = 'insert'") >= 1, 'LOP Sync: Zeile als insert (Vertrag: nur insert)');
  DB.run(`INSERT INTO debt_payments (id, debt_id, amount, source, paid_at, created_at) VALUES ('dp-off','d-1',10,'offset',?,?)`, [T0, NOW]);
  ok(wirft(() => change({ kind: 'loan_payment', paymentId: 'dp-off', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY', 'LOP Verrechnung: keine Geldbewegung');
  const snapL = snapshot();
  ok(wirft(() => imHaus(() => money.updateDebtInHouse({ debtId: 'd-1', source: 'benefit' } as never,
    { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test' } as never))) === 'DEBT_METHOD_VIA_CHANGE_METHOD' && snapshot() === snapL
    && s("SELECT source FROM debts WHERE id = 'd-1'") === 'bank', 'LOA „Edit Loan" Kontowechsel eines gebuchten Darlehens: abgewiesen, nichts geschrieben');

  // Steuerzahlung: Bank → Cash; Benefit gibt es nicht.
  DB.run(`INSERT INTO tax_payments (id, branch_id, year, quarter, amount, source, paid_at, created_at) VALUES ('tx-1','branch-main',2026,3,77,'bank',?,?)`, [T0, NOW]);
  imHaus(() => P.postTaxPayment({ id: 'tx-1', amount: 77, source: 'bank', paidAt: T0, year: 2026, quarter: 3 }));
  fall({ tag: 'TAX', kind: 'tax', id: 'tx-1', mod: 'TAX_PAYMENT', from: 'bank', to: 'cash', fromAcc: 'BANK', toAcc: 'CASH',
    amount: 77, sign: -1, table: 'tax_payments', col: 'source', keep: ['TAX_PAID', ''] });
  ok(wirft(() => change({ kind: 'tax', paymentId: 'tx-1', newMethod: 'benefit', reason: 'x' })) === 'PAYMENT_METHOD_INVALID', 'TAX Benefit: abgewiesen');

  // Kunden- und Lieferantenguthaben-Rückzahlung.
  DB.run(`INSERT INTO customer_credit_refunds (id, branch_id, customer_credit_id, customer_id, amount, method, paid_at, created_at)
    VALUES ('ccr-1','branch-main','cc-x','cust-1',45,'cash',?,?)`, [T0, NOW]);
  imHaus(() => P.postCustomerCreditRefund('ccr-1', 'cust-1', 45, 'cash', T0, { creditId: 'cc-x' }));
  fall({ tag: 'CCR', kind: 'customer_credit_refund', id: 'ccr-1', mod: 'CUSTOMER_CREDIT_REFUND', from: 'cash', to: 'benefit', fromAcc: 'CASH', toAcc: 'BENEFIT',
    amount: 45, sign: -1, table: 'customer_credit_refunds', col: 'method', keep: ['CUSTOMER_CREDIT', 'cust-1'] });
  DB.run(`INSERT INTO supplier_credit_refunds (id, branch_id, supplier_credit_id, supplier_id, amount, method, received_at, created_at)
    VALUES ('scr-1','branch-main','sc-x','sup-1',60,'bank',?,?)`, [T0, NOW]);
  imHaus(() => P.postSupplierCreditRefund('scr-1', 'sup-1', 60, 'bank', T0, { creditId: 'sc-x' }));
  fall({ tag: 'SCR', kind: 'supplier_credit_refund', id: 'scr-1', mod: 'SUPPLIER_CREDIT_REFUND', from: 'bank', to: 'cash', fromAcc: 'BANK', toAcc: 'CASH',
    amount: 60, sign: 1, table: 'supplier_credit_refunds', col: 'method', keep: ['SUPPLIER_CREDIT', 'sup-1'] });

  // Lieferanten-Vorauszahlung (Weg nur in der Buchung): Bank → Benefit; danach „Refund Credit" kehrt den NEUEN Weg um.
  DB.run(`INSERT INTO supplier_credits (id, branch_id, supplier_id, amount, used_amount, status, created_at) VALUES ('spp-1','branch-main','sup-1',90,0,'OPEN',?)`, [NOW]);
  imHaus(() => P.postStandaloneSupplierCredit('spp-1', 'sup-1', 90, 'bank', T0));
  fall({ tag: 'SPP', kind: 'supplier_prepayment', id: 'spp-1', mod: 'SUPPLIER_PREPAYMENT', from: 'bank', to: 'benefit', fromAcc: 'BANK', toAcc: 'BENEFIT',
    amount: 90, sign: -1, table: '-', col: '-', keep: ['SUPPLIER_CREDIT', 'sup-1'] });
  imHaus(() => P.reverseSource('SUPPLIER_PREPAYMENT', 'spp-1', NOW));
  ok(near(net('BENEFIT', 'SUPPLIER_PREPAYMENT', 'spp-1'), 0) && near(net('BANK', 'SUPPLIER_PREPAYMENT', 'spp-1'), 0) && balanced(),
    'SPP späterer Refund kehrt den berichtigten Weg um (Benefit), Bank bleibt netto 0');
  ok(wirft(() => change({ kind: 'supplier_prepayment', paymentId: 'spp-1', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NO_LEDGER', 'SPP erstattet: nichts mehr zu ändern');
  DB.run(`INSERT INTO supplier_credits (id, branch_id, supplier_id, source_purchase_id, amount, used_amount, status, created_at) VALUES ('spp-ov','branch-main','sup-1','pu-x',5,0,'OPEN',?)`, [NOW]);
  ok(wirft(() => change({ kind: 'supplier_prepayment', paymentId: 'spp-ov', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY', 'SPP Überzahlungsguthaben eines Einkaufs: kein Geld');

  // Altgold: zwei Ankaufs-Teilzahlungen (Cash 200, Benefit 300), Verkauf (Cash 300, Bank 600) — nur die Benefit-Zeile tauscht.
  const tr = imHaus(() => scrapH.createScrapTradeInHouse({
    sellerName: 'Verkäufer', buyerName: 'Käufer', tradeDate: DAY,
    lines: [{ weightGrams: 10, karat: '21K', purchasePrice: 500, salePrice: 900 }] as never,
    paymentsOut: [{ method: 'cash', amount: 200 }, { method: 'benefit', amount: 300 }],
    paymentsIn: [{ method: 'cash', amount: 300 }, { method: 'bank', amount: 600 }],
  }, 'branch-main'));
  const sp = (dir: string, m: string) => s('SELECT id FROM scrap_trade_payments WHERE scrap_trade_id = ? AND direction = ? AND method = ?', [tr.tradeId, dir, m]);
  const spOut = sp('OUT', 'benefit');
  const cash0 = net('CASH', 'SCRAP_TRADE', tr.tradeId, DAY), bank0 = net('BANK', 'SCRAP_TRADE', tr.tradeId, DAY), rev0 = bal('REVENUE');
  const snapS = snapshot();
  ok(wirft(() => change({ kind: 'scrap', paymentId: spOut, newMethod: 'bank', reason: 'x', expectedRevision: tr.version + 1 })) === 'RECORD_CHANGED' && snapshot() === snapS,
    'SGT veraltete Fassung → RECORD_CHANGED');
  const so = change({ kind: 'scrap', paymentId: spOut, newMethod: 'bank', reason: 'SGT Ankauf per Bank', expectedRevision: tr.version, expectedMethod: 'benefit' });
  ok(so.ledgerRebooked === true && near(net('BENEFIT', 'SCRAP_TRADE', tr.tradeId, DAY), 0) && near(net('BANK', 'SCRAP_TRADE', tr.tradeId, DAY), bank0 - 300)
    && near(net('CASH', 'SCRAP_TRADE', tr.tradeId, DAY), cash0), `SGT nur die Benefit-Teilzahlung → Bank, Cash-Zeilen unverändert (${net('BANK', 'SCRAP_TRADE', tr.tradeId, DAY)})`);
  ok(near(bal('REVENUE'), rev0) && JSON.stringify(days('SCRAP_TRADE', tr.tradeId)) === JSON.stringify([DAY]) && balanced(), 'SGT Spread unverändert, Originaltag, ausgeglichen');
  ok(s('SELECT method FROM scrap_trade_payments WHERE id = ?', [spOut]) === 'bank' && n('SELECT version FROM scrap_trades WHERE id = ?', [tr.tradeId]) === tr.version + 1
    && s('SELECT method FROM scrap_trade_payments WHERE id = ?', [sp('OUT', 'cash')]) === 'cash', 'SGT Teilzahlung bank, Fassung +1, andere Teilzahlung unverändert');
  const metas = (DB.exec(`SELECT account, metadata_json FROM ledger_entries WHERE source_module = 'SCRAP_TRADE' AND source_id = ? AND reverses_entry_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses_entry_id = ledger_entries.id)`, [tr.tradeId])[0]?.values ?? [])
    .map(([a, m]) => `${a}:${JSON.parse(String(m)).method ?? ''}`).sort();
  ok(JSON.stringify(metas) === JSON.stringify(['BANK:bank', 'BANK:bank', 'CASH:cash', 'CASH:cash', 'REVENUE:']), `SGT Metadaten je Zeile richtig (${metas})`);
  // Bearbeiten danach: kehrt die berichtigte Buchung mit um (keine Leiche).
  const afterEdit = imHaus(() => scrapH.updateScrapTradeInHouse(tr.tradeId, n('SELECT version FROM scrap_trades WHERE id = ?', [tr.tradeId]), {
    sellerName: 'Verkäufer', buyerName: 'Käufer', tradeDate: DAY,
    lines: [{ weightGrams: 10, karat: '21K', purchasePrice: 500, salePrice: 900 }] as never,
    paymentsOut: [{ method: 'cash', amount: 500 }], paymentsIn: [{ method: 'cash', amount: 900 }],
  }, 'branch-main'));
  ok(afterEdit.version > tr.version && near(net('BANK', 'SCRAP_TRADE', tr.tradeId), 0) && near(net('BENEFIT', 'SCRAP_TRADE', tr.tradeId), 0)
    && near(net('CASH', 'SCRAP_TRADE', tr.tradeId), 400) && balanced(), 'SGT späteres Bearbeiten kehrt auch die Korrektur um (keine Leiche)');

  // Banking: jede neue Art trägt ihre Korrekturdaten an der Zeile (Primary und PC2 lesen dieselbe Liste).
  const tx = useBankingStore.getState().getTransactions();
  const kinds = new Set(tx.filter((t) => t.change).map((t) => t.change!.kind));
  for (const k of ['agent_settlement', 'partner', 'partner_item', 'metal', 'loan', 'loan_payment', 'customer_credit_refund', 'supplier_credit_refund', 'scrap']) {
    ok(kinds.has(k as never), `BANK Zeile mit „Change method": ${k}`);
  }
  const lp = tx.find((t) => t.change?.kind === 'loan_payment');
  ok(!!lp && lp.change!.paymentId === 'dp-1' && lp.change!.method === 'cash' && lp.change!.revision === prev('debts', 'd-1'), 'BANK Rückzahlung: Kennung, Weg, Fassung');
  ok(!tx.some((t) => t.change?.paymentId === 'dp-off'), 'BANK Verrechnung ohne Knopf');

  // Sync-Vertrag über alle Arten: nur erlaubte Operationen im Änderungsprotokoll.
  const man = JSON.parse(src('src/core/sync/sync-business-schema.json')).tables as Record<string, { allowed_operations: string[] }>;
  const bad = (DB.exec('SELECT DISTINCT table_name, action FROM sync_changelog')[0]?.values ?? []).filter(([t, a]) => !man[String(t)]?.allowed_operations.includes(String(a)));
  ok(bad.length === 0, `ALL Sync-Vertrag: nur erlaubte Operationen (${JSON.stringify(bad)})`);

  // PC2: Pflichtfeld je Art — Fassung bei Belegen mit Fassung, sonst der gesehene Weg.
  const pe = (body: Record<string, unknown>): string => { try { pmCmd.parseChangePaymentMethod(body); return ''; } catch (e) { return (e as { code?: string }).code ?? 'x'; } };
  ok(pe({ kind: 'tax', paymentId: 'tx-1', newMethod: 'bank', reason: 'r' }) === 'PAYMENT_METHOD_PAYLOAD_INVALID'
    && pe({ kind: 'tax', paymentId: 'tx-1', newMethod: 'bank', reason: 'r', expectedMethod: 'cash' }) === '', 'PC2 Steuer: gesehener Weg Pflicht');
  ok(pe({ kind: 'loan', paymentId: 'd-1', newMethod: 'bank', reason: 'r', expectedMethod: 'cash' }) === 'PAYMENT_METHOD_PAYLOAD_INVALID'
    && pe({ kind: 'loan', paymentId: 'd-1', newMethod: 'bank', reason: 'r', expectedRevision: 2 }) === '', 'PC2 Darlehen: Fassung Pflicht');
  const r1 = await pmCmd.runChangePaymentMethod(deps() as never, identity('payments.change_method', 'pm-tax') as never,
    { kind: 'tax', paymentId: 'tx-1', newMethod: 'bank', reason: 'PC2 Steuer', expectedMethod: 'cash' });
  const rows1 = ledgerCount();
  const r2 = await pmCmd.runChangePaymentMethod(deps() as never, identity('payments.change_method', 'pm-tax') as never,
    { kind: 'tax', paymentId: 'tx-1', newMethod: 'bank', reason: 'PC2 Steuer', expectedMethod: 'cash' });
  ok((r1 as { kind: string }).kind === 'ok' && (r2 as { replayed?: boolean }).replayed === true && ledgerCount() === rows1
    && near(net('BANK', 'TAX_PAYMENT', 'tx-1', DAY), -77), 'PC2 Steuer zurück auf Bank, Wiederholung eingefroren');
  const st = await pmCmd.runChangePaymentMethod(deps() as never, identity('payments.change_method') as never,
    { kind: 'partner', paymentId: 'pt-1', newMethod: 'benefit', reason: 'r', expectedMethod: 'bank' });
  ok(code(st) === 'RECORD_CHANGED', `PC2 Partner mit veraltetem Weg → RECORD_CHANGED (${code(st)})`);
}

// ── N2) Owner 04.12.2026 (2) — Erstattungen (Auftragsstorno, Rückgaben), Kommission, Altgold-Sperre ─────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb(); seedSupplier();
  const P = posting;
  // Auftragsstorno → Erstattung per Bank, berichtigt auf Cash (Weg nur in der Buchung).
  DB.run(`INSERT INTO orders (id, branch_id, order_number, customer_id, requested_brand, requested_model, status, created_at, updated_at)
    VALUES ('ord-c', 'branch-main', 'ORD-C', 'cust-1', 'Rolex', 'Daytona', 'cancelled', ?, ?)`, [NOW, NOW]);
  imHaus(() => P.postOrderCancellationChoice({ orderId: 'ord-c', customerId: 'cust-1', totalPaid: 50, choice: 'refund', refundMethod: 'bank', occurredAt: T0 }));
  fall({ tag: 'OCR', kind: 'order_cancel_refund', id: 'ord-c', mod: 'ORDER_CANCEL', src: 'refund:ord-c', from: 'bank', to: 'cash', fromAcc: 'BANK', toAcc: 'CASH',
    amount: 50, sign: -1, table: '-', col: '-', rev: () => prev('orders', 'ord-c'), keep: ['CUSTOMER_DEPOSITS', 'cust-1'] });
  const ocMeta = JSON.parse(s(`SELECT metadata_json FROM ledger_entries e1 WHERE source_module = 'ORDER_CANCEL' AND source_id = 'refund:ord-c' AND account = 'CASH'
      AND reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`));
  ok(ocMeta.refundMethod === 'cash', `OCR Metadaten tragen den neuen Weg (${ocMeta.refundMethod})`);
  DB.run(`INSERT INTO orders (id, branch_id, order_number, customer_id, requested_brand, requested_model, status, created_at, updated_at)
    VALUES ('ord-o', 'branch-main', 'ORD-O', 'cust-1', 'Rolex', 'Daytona', 'pending', ?, ?),
           ('ord-k', 'branch-main', 'ORD-K', 'cust-1', 'Rolex', 'Daytona', 'cancelled', ?, ?)`, [NOW, NOW, NOW, NOW]);
  imHaus(() => P.postOrderCancellationChoice({ orderId: 'ord-k', customerId: 'cust-1', totalPaid: 30, choice: 'credit', occurredAt: T0 }));
  ok(wirft(() => change({ kind: 'order_cancel_refund', paymentId: 'ord-o', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_FOUND', 'OCR Auftrag nicht storniert: abgewiesen');
  ok(wirft(() => change({ kind: 'order_cancel_refund', paymentId: 'ord-k', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NO_LEDGER', 'OCR als Guthaben behalten: kein Geld');

  // Verkaufsrückgabe: Erstattung per Bank (Gutschrift) + vom Kunden getragene Kartengebühr (REFUND) → beide auf Cash.
  const srIns = (id: string, method: string, paid: number, status = 'COMPLETED'): void => DB.run(
    `INSERT INTO sales_returns (id, branch_id, return_number, invoice_id, customer_id, status, total_amount, return_date, refund_amount, refund_paid_amount, refund_method, created_at)
     VALUES (?, 'branch-main', ?, 'inv-x', 'cust-1', ?, 100, ?, 100, ?, ?, ?)`, [id, 'RET-' + id, status, DAY, paid, method, NOW]);
  const cnIns = (id: string, srId: string, method: string): void => DB.run(
    `INSERT INTO credit_notes (id, branch_id, credit_note_number, invoice_id, sales_return_id, customer_id, issued_at, total_amount, vat_amount, cash_refund_amount,
       receivable_cancel_amount, refund_method, status, created_at) VALUES (?, 'branch-main', ?, 'inv-x', ?, 'cust-1', ?, 100, 0, 100, 0, ?, 'ISSUED', ?)`,
    [id, 'CN-' + id, srId, T0, method, NOW]);
  srIns('sr-1', 'bank', 100); cnIns('cn-1', 'sr-1', 'bank');
  imHaus(() => P.postCreditNote({ id: 'cn-1', creditNoteNumber: 'CN-1', branchId: 'branch-main', invoiceId: 'inv-x', salesReturnId: 'sr-1', customerId: 'cust-1',
    issuedAt: T0, totalAmount: 100, vatAmount: 0, cashRefundAmount: 100, receivableCancelAmount: 0, refundMethod: 'bank', createdAt: NOW } as never, { occurredAt: T0 }));
  imHaus(() => P.postEntries([
    { account: 'BANK', direction: 'DEBIT', amount: 2, counterpartyType: 'CUSTOMER', counterpartyId: 'cust-1', metadata: { kind: 'card_fee_customer_refund' } },
    { account: 'EXPENSES_OPERATING', direction: 'CREDIT', amount: 2, metadata: { kind: 'card_fee_customer_refund' } },
  ] as never, { occurredAt: T0, sourceModule: 'REFUND', sourceId: 'cardfee-refund:sr-1:x' }));
  const snapB = snapshot();
  ok(wirft(() => change({ kind: 'sales_return_refund', paymentId: 'sr-1', newMethod: 'benefit', reason: 'x' })) === 'REFUND_CARD_FEE_LINKED' && snapshot() === snapB,
    'SRR Kunde trug Kartengebühr → Benefit abgewiesen, nichts geschrieben');
  fall({ tag: 'SRR', kind: 'sales_return_refund', id: 'sr-1', mod: 'CREDIT_NOTE', src: 'cn-1', from: 'bank', to: 'cash', fromAcc: 'BANK', toAcc: 'CASH',
    amount: 100, sign: -1, table: 'sales_returns', col: 'refund_method', rev: () => prev('sales_returns', 'sr-1'), keep: ['CUSTOMER_CREDIT', 'cust-1'] });
  ok(near(net('BANK', 'REFUND', 'cardfee-refund:sr-1:x'), 0) && near(net('CASH', 'REFUND', 'cardfee-refund:sr-1:x', DAY), 2)
    && JSON.stringify(days('REFUND', 'cardfee-refund:sr-1:x')) === JSON.stringify([DAY]), 'SRR getragene Kartengebühr wechselt mit (Cash +2 am 01.12., Bank netto 0)');
  ok(s("SELECT refund_method FROM credit_notes WHERE id = 'cn-1'") === 'cash' && near(bal('EXPENSES_OPERATING'), -2), 'SRR Gutschrift trägt den Weg, Gebühr-Erstattung unverändert');
  srIns('sr-c', 'card', 50); srIns('sr-k', 'credit', 50); srIns('sr-r', 'bank', 50, 'REJECTED'); srIns('sr-0', 'bank', 0);
  ok(wirft(() => change({ kind: 'sales_return_refund', paymentId: 'sr-c', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_CARD_REFUND', 'SRR Erstattung auf Karte: ausgeschlossen');
  ok(wirft(() => change({ kind: 'sales_return_refund', paymentId: 'sr-k', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY', 'SRR Guthaben: kein Geld');
  ok(wirft(() => change({ kind: 'sales_return_refund', paymentId: 'sr-r', newMethod: 'cash', reason: 'x' })) === 'DOCUMENT_CANCELLED', 'SRR abgelehnte Rückgabe: abgewiesen');
  ok(wirft(() => change({ kind: 'sales_return_refund', paymentId: 'sr-0', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NO_LEDGER', 'SRR noch nicht ausgezahlt: abgewiesen');

  // Einkaufsrückgabe: Erstattung + erstattete Zusatzkosten per Bank → beide Zeilen auf Benefit.
  const prIns = (id: string, method: string, status = 'COMPLETED'): void => DB.run(
    `INSERT INTO purchase_returns (id, branch_id, return_number, purchase_id, supplier_id, status, total_amount, return_date, refund_amount, added_cost_refund, refund_method, created_at)
     VALUES (?, 'branch-main', ?, 'pu-x', 'sup-1', ?, 80, ?, 70, 10, ?, ?)`, [id, 'PRT-' + id, status, DAY, method, NOW]);
  prIns('pr-1', 'bank');
  imHaus(() => P.postEntries([
    { account: 'BANK', direction: 'DEBIT', amount: 70, counterpartyType: 'SUPPLIER', counterpartyId: 'sup-1', metadata: { refundMethod: 'bank', side: 'refund-in' } },
    { account: 'BANK', direction: 'DEBIT', amount: 10, counterpartyType: 'SUPPLIER', counterpartyId: 'sup-1', metadata: { refundMethod: 'bank', side: 'added-cost-refund' } },
    { account: 'INVENTORY', direction: 'CREDIT', amount: 80 },
  ] as never, { occurredAt: T0, sourceModule: 'PURCHASE_RETURN', sourceId: 'pr-1' }));
  const inv0 = bal('INVENTORY');
  fall({ tag: 'PRR', kind: 'purchase_return_refund', id: 'pr-1', mod: 'PURCHASE_RETURN', from: 'bank', to: 'benefit', fromAcc: 'BANK', toAcc: 'BENEFIT',
    amount: 80, sign: 1, table: 'purchase_returns', col: 'refund_method' });
  ok(near(bal('INVENTORY'), inv0), 'PRR Lagerwert unverändert');
  prIns('pr-c', 'bank', 'CANCELLED'); prIns('pr-k', 'credit');
  ok(wirft(() => change({ kind: 'purchase_return_refund', paymentId: 'pr-c', newMethod: 'cash', reason: 'x' })) === 'DOCUMENT_CANCELLED', 'PRR stornierte Rückgabe: abgewiesen');
  ok(wirft(() => change({ kind: 'purchase_return_refund', paymentId: 'pr-k', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_MONEY', 'PRR Lieferantenguthaben: kein Geld');

  // Kommission (a): „Pay Out Consignor" ohne Rechnung, Cash → Bank; Eigentum/Abrechnung unberührt.
  seedProduct('p-con', 0, 'MARGIN');
  DB.run(`INSERT INTO consignments (id, branch_id, consignment_number, consignor_id, product_id, agreed_price, commission_rate, payout_amount, payout_status, payout_method,
     payout_date, status, agreement_date, created_at, updated_at) VALUES ('con-1', 'branch-main', 'CON-1', 'cust-1', 'p-con', 400, 15, 340, 'paid', 'cash', ?, 'paid_out', ?, ?, ?)`,
    [DAY, DAY, NOW, NOW]);
  imHaus(() => P.postConsignmentPayout({ id: 'cpo-1', consignmentId: 'con-1', consignorId: 'cust-1', amount: 340, method: 'cash', paidAt: T0 }));
  const conRow0 = s("SELECT status || '/' || payout_status || '/' || payout_amount || '/' || product_id FROM consignments WHERE id = 'con-1'");
  const exp0 = bal('EXPENSES_OPERATING');
  fall({ tag: 'CPO', kind: 'consignment_payout', id: 'cpo-1', mod: 'CONSIGNMENT_PAYOUT', from: 'cash', to: 'bank', fromAcc: 'CASH', toAcc: 'BANK',
    amount: 340, sign: -1, table: '-', col: '-', rev: () => prev('consignments', 'con-1') });
  ok(s("SELECT payout_method FROM consignments WHERE id = 'con-1'") === 'bank_transfer'
    && s("SELECT status || '/' || payout_status || '/' || payout_amount || '/' || product_id FROM consignments WHERE id = 'con-1'") === conRow0
    && near(bal('EXPENSES_OPERATING'), exp0), 'CPO nur der Weg (bank_transfer); Status, Betrag, Ware, Aufwand unverändert');
  const tx = useBankingStore.getState().getTransactions();
  const cpRow = tx.find((t) => t.change?.kind === 'consignment_payout');
  imHaus(() => P.reverseConsignmentPayouts('con-1', NOW));
  ok(near(net('BANK', 'CONSIGNMENT_PAYOUT', 'cpo-1'), 0) && near(net('CASH', 'CONSIGNMENT_PAYOUT', 'cpo-1'), 0) && balanced(),
    'CPO spätere Rücknahme kehrt den berichtigten Weg um (netto 0)');
  ok(wirft(() => change({ kind: 'consignment_payout', paymentId: 'cpo-1', newMethod: 'cash', reason: 'x' })) === 'PAYMENT_VOIDED', 'CPO zurückgenommen: abgewiesen');

  // Kommission (b): Zahlung am Einlieferer-Einkauf — als Einkauf gesperrt, als Kommission änderbar; normaler Einkauf nicht.
  const { pid: cpid, payId: cpay } = pur50();
  DB.run("UPDATE purchases SET source_consignment_id = 'con-1' WHERE id = ?", [cpid]);
  ok(wirft(() => change({ kind: 'purchase', paymentId: cpay, newMethod: 'cash', reason: 'x' })) === 'PAYMENT_CONSIGNMENT', 'CPB als Einkauf: abgewiesen (Kommission)');
  fall({ tag: 'CPB', kind: 'consignment_payout', id: cpay, mod: 'PURCHASE_PAYMENT', from: 'bank', to: 'cash', fromAcc: 'BANK', toAcc: 'CASH',
    amount: 1.075, sign: -1, table: 'purchase_payments', col: 'method', rev: () => prev('purchases', cpid), keep: ['ACCOUNTS_PAYABLE', 'sup-1'] });
  const { payId: npay } = pur50();
  ok(wirft(() => change({ kind: 'consignment_payout', paymentId: npay, newMethod: 'cash', reason: 'x' })) === 'PAYMENT_NOT_FOUND', 'CPB normaler Einkauf als Kommission: abgewiesen');

  // Banking: die neuen Arten tragen ihre Korrekturdaten (Primary und PC2 lesen dieselbe Liste).
  const kinds = new Set(tx.filter((t) => t.change).map((t) => t.change!.kind));
  for (const k of ['order_cancel_refund', 'sales_return_refund', 'purchase_return_refund', 'consignment_payout']) {
    ok(kinds.has(k as never), `BANK Zeile mit „Change method": ${k}`);
  }
  ok(!!cpRow && cpRow.change!.paymentId === 'cpo-1' && cpRow.change!.method === 'bank' && near(cpRow.amount, 340) && cpRow.date === DAY,
    'BANK Kommissionsauszahlung je Buchung: Kennung, Weg, Betrag, Tag');
  const oc = tx.find((t) => t.id === 'ocref-ord-c');
  ok(!!oc && oc.flow === 'out' && near(oc.amount, 50) && oc.change!.method === 'cash' && oc.change!.revision === prev('orders', 'ord-c'), 'BANK Auftragsstorno-Erstattung erscheint (Abfluss, Weg, Fassung)');
  ok(!tx.some((t) => t.change && ['sr-c', 'sr-k', 'pr-k'].includes(t.change.paymentId)), 'BANK Karte/Guthaben ohne Knopf');

  // Sync-Vertrag: nur erlaubte Operationen.
  const man = JSON.parse(src('src/core/sync/sync-business-schema.json')).tables as Record<string, { allowed_operations: string[] }>;
  const bad = (DB.exec('SELECT DISTINCT table_name, action FROM sync_changelog')[0]?.values ?? []).filter(([t, a]) => !man[String(t)]?.allowed_operations.includes(String(a)));
  ok(bad.length === 0, `N2 Sync-Vertrag: nur erlaubte Operationen (${JSON.stringify(bad)})`);
  ok(['sales_returns', 'credit_notes', 'purchase_returns', 'consignments'].every((t) => changelog(t) > 0), 'N2 Weg-Änderungen im Abgleich (Rückgaben, Gutschrift, Kommission)');

  // PC2: Pflichtfeld je Art.
  const pe = (body: Record<string, unknown>): string => { try { pmCmd.parseChangePaymentMethod(body); return ''; } catch (e) { return (e as { code?: string }).code ?? 'x'; } };
  for (const k of ['order_cancel_refund', 'sales_return_refund', 'consignment_payout']) {
    ok(pe({ kind: k, paymentId: 'x', newMethod: 'bank', reason: 'r', expectedMethod: 'cash' }) === 'PAYMENT_METHOD_PAYLOAD_INVALID'
      && pe({ kind: k, paymentId: 'x', newMethod: 'bank', reason: 'r', expectedRevision: 1 }) === '', `PC2 ${k}: Fassung Pflicht`);
  }
  ok(pe({ kind: 'purchase_return_refund', paymentId: 'x', newMethod: 'bank', reason: 'r' }) === 'PAYMENT_METHOD_PAYLOAD_INVALID'
    && pe({ kind: 'purchase_return_refund', paymentId: 'x', newMethod: 'bank', reason: 'r', expectedMethod: 'cash' }) === '', 'PC2 Einkaufsrückgabe: gesehener Weg Pflicht');
  ok(wirft(() => change({ kind: 'sales_return_refund', paymentId: 'sr-1', newMethod: 'card', reason: 'r' })) === 'PAYMENT_METHOD_INVALID', 'SRR neuer Weg Karte: kein erlaubter Weg');
  const rp = await pmCmd.runChangePaymentMethod(deps() as never, identity('payments.change_method', 'pm-prr') as never,
    { kind: 'purchase_return_refund', paymentId: 'pr-1', newMethod: 'bank', reason: 'PC2 zurück auf Bank', expectedMethod: 'benefit' });
  ok((rp as { kind: string }).kind === 'ok' && near(net('BANK', 'PURCHASE_RETURN', 'pr-1', DAY), 80) && near(net('BENEFIT', 'PURCHASE_RETURN', 'pr-1'), 0),
    'PC2 Einkaufsrückgabe zurück auf Bank (Fernbefehl)');
}

// ── SG) Altgold: der Weg einer GEBUCHTEN Teilzahlung nur über „Change method" ─────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  const base = { sellerName: 'V', buyerName: 'K', tradeDate: DAY, lines: [{ weightGrams: 10, karat: '21K', purchasePrice: 500, salePrice: 900 }] as never };
  const tr = imHaus(() => scrapH.createScrapTradeInHouse({ ...base, paymentsOut: [{ method: 'cash', amount: 500 }], paymentsIn: [{ method: 'cash', amount: 900 }] }, 'branch-main'));
  const ver = (): number => n('SELECT version FROM scrap_trades WHERE id = ?', [tr.tradeId]);
  const snapG = snapshot();
  ok(wirft(() => imHaus(() => scrapH.updateScrapTradeInHouse(tr.tradeId, ver(), { ...base, paymentsOut: [{ method: 'bank', amount: 500 }], paymentsIn: [{ method: 'cash', amount: 900 }] }, 'branch-main')))
    === scrapH.SCRAP_PAYMENT_METHOD_VIA_CHANGE_METHOD && snapshot() === snapG && ver() === tr.version, 'SG Bearbeiten: Weg einer gebuchten Ankaufszahlung ändern abgewiesen, nichts geschrieben');
  ok(wirft(() => imHaus(() => scrapH.updateScrapTradeInHouse(tr.tradeId, ver(), { ...base, paymentsOut: [{ method: 'cash', amount: 500 }], paymentsIn: [{ method: 'benefit', amount: 900 }] }, 'branch-main')))
    === scrapH.SCRAP_PAYMENT_METHOD_VIA_CHANGE_METHOD && snapshot() === snapG, 'SG Bearbeiten: Weg einer gebuchten Verkaufszahlung ändern abgewiesen');
  imHaus(() => scrapH.updateScrapTradeInHouse(tr.tradeId, ver(), { ...base, paymentsOut: [{ method: 'cash', amount: 300 }, { method: 'bank', amount: 200 }], paymentsIn: [{ method: 'cash', amount: 900 }] }, 'branch-main'));
  ok(near(net('CASH', 'SCRAP_TRADE', tr.tradeId), 600) && near(net('BANK', 'SCRAP_TRADE', tr.tradeId), -200) && balanced(), 'SG Betrag ändern + Teilzahlung hinzufügen: wie bisher');
  ok(/ScrapRejected\(SCRAP_PAYMENT_METHOD_VIA_CHANGE_METHOD/.test(src('src/core/metals/scrap-house.ts')) && /scrap_trades\.update|updateScrapTradeInHouse/.test(src('src/core/bridge/metal-commands.ts')),
    'SG Fernbefehl (auch alter PC2) läuft durch updateScrapTradeInHouse — dieselbe Sperre');
  ok(/lockedCount/.test(src('src/pages/scrap-trades/ScrapTradeForm.tsx')) && /data-scrap-pay-locked/.test(src('src/pages/scrap-trades/ScrapTradeForm.tsx')), 'SG Maske: Wege gebuchter Teilzahlungen gesperrt + Hinweis');
}

// ── RG) Reparatur: der Weg einer GEBUCHTEN Zahlung nur über „Change method" ─────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  DB.run(`INSERT INTO repairs (id, branch_id, repair_number, customer_id, issue_description, received_at, status, internal_cost, created_at, updated_at)
    VALUES ('rep-g', 'branch-main', 'REP-G', 'cust-1', 'Band', ?, 'received', 0, ?, ?)`, [`${DAY}T09:00:00.000Z`, NOW, NOW]);
  useRepairStore.getState().loadRepairs();
  imHaus(() => useRepairStore.getState().updateRepair('rep-g', { chargeToCustomer: 80, customerPaidFrom: 'card', customerCardBrand: 'normal' } as never));
  const payId = s("SELECT customer_payment_ledger_id FROM repairs WHERE id = 'rep-g'");
  ok(payId !== '' && near(net('CARD_CLEARING', 'REPAIR_PAYMENT', payId), 80), 'RG erstes Erfassen bucht wie bisher');
  useRepairStore.getState().loadRepairs();
  const snapR = snapshot();
  ok(wirft(() => imHaus(() => useRepairStore.getState().updateRepair('rep-g', { customerPaidFrom: 'cash' } as never))) === 'REPAIR_PAYMENT_METHOD_VIA_CHANGE_METHOD'
    && snapshot() === snapR && s("SELECT customer_paid_from FROM repairs WHERE id = 'rep-g'") === 'card', 'RG Formular Weg ändern: abgewiesen, nichts geschrieben');
  ok(wirft(() => imHaus(() => useRepairStore.getState().updateRepair('rep-g', { customerPaidFrom: 'card', customerCardBrand: 'amex' } as never))) === 'REPAIR_PAYMENT_METHOD_VIA_CHANGE_METHOD'
    && snapshot() === snapR, 'RG Formular Kartenart ändern: abgewiesen');
  const rowsR = ledgerCount();
  imHaus(() => useRepairStore.getState().updateRepair('rep-g', { customerPaidFrom: 'card', customerCardBrand: 'normal', notes: 'unverändert mitgeschickt' } as never));
  ok(ledgerCount() === rowsR && s("SELECT notes FROM repairs WHERE id = 'rep-g'") === 'unverändert mitgeschickt', 'RG unverändert mitgeschicktes Feld: Speichern geht');
  // Fernbefehl (auch ein alter PC2): dieselbe Funktion `updateRepair` — dieselbe Sperre.
  ok(/house\(\(\) => rs\.updateRepair\(req\.id, patch\)\)/.test(src('src/core/bridge/service-commands.ts')), 'RG repairs.update läuft durch updateRepair (Primary, PC2, alte Fernbefehle)');
  change({ kind: 'repair', paymentId: payId, newMethod: 'cash', reason: 'bar', expectedRevision: prev('repairs', 'rep-g') });
  ok(s("SELECT customer_paid_from FROM repairs WHERE id = 'rep-g'") === 'cash' && near(net('CASH', 'REPAIR_PAYMENT', payId), 80), 'RG „Change method" bleibt der Weg');
  useRepairStore.getState().loadRepairs();
  imHaus(() => useRepairStore.getState().updateRepair('rep-g', { customerPaidFrom: null } as never));
  ok(!s("SELECT customer_payment_ledger_id FROM repairs WHERE id = 'rep-g'") && near(net('CASH', 'REPAIR_PAYMENT', payId), 0) && balanced(), 'RG „None" (Zahlung entfernen) wie bisher');
  imHaus(() => useRepairStore.getState().updateRepair('rep-g', { customerPaidFrom: 'bank' } as never));
  ok(!!s("SELECT customer_payment_ledger_id FROM repairs WHERE id = 'rep-g'") && s("SELECT customer_payment_method FROM repairs WHERE id = 'rep-g'") === 'bank', 'RG erneutes erstes Erfassen wie bisher');
  ok(/zahlungGebucht/.test(src('src/pages/repairs/RepairDetail.tsx')) && /data-repair-paid-from-locked/.test(src('src/pages/repairs/RepairDetail.tsx')), 'RG Maske: Wege gesperrt + Hinweis');
}

// ── T) v0.8.124 „Correct Transfer": Von und Nach einer internen Umbuchung (Art bank_transfer) ─────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  const MC = { branchId: 'branch-main', userId: 'user-test' };
  const tf = imHaus(() => money.createBankTransferInHouse({ amount: 250, direction: 'CASH_TO_BANK', transferDate: DAY, notes: 'Einzahlung' } as never, MC as never));
  const live = (): number => n("SELECT COUNT(*) FROM ledger_entries e1 WHERE source_module='BANK_TRANSFER' AND source_id=? AND reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id=e1.id)", [tf.id]);
  const dir = (): string => s('SELECT direction FROM bank_transfers WHERE id = ?', [tf.id]);
  ok(near(net('CASH', 'BANK_TRANSFER', tf.id), -250) && near(net('BANK', 'BANK_TRANSFER', tf.id), 250) && live() === 2, 'T Ausgang: Kasse → Bank gebucht');
  const snapT = snapshot();
  // Ablehnungen ohne Wirkung.
  ok(wirft(() => change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'bank', newMethod: 'bank', reason: 'x', expectedMethod: 'CASH_TO_BANK' })) === 'TRANSFER_SAME_ACCOUNT' && snapshot() === snapT, 'T Von = Nach abgewiesen, nichts geschrieben');
  ok(wirft(() => change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'cash', newMethod: 'bank', reason: 'x', expectedMethod: 'CASH_TO_BANK' })) === 'PAYMENT_METHOD_UNCHANGED' && snapshot() === snapT, 'T unverändert abgewiesen');
  ok(wirft(() => change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'benefit', newMethod: 'bank', reason: '  ', expectedMethod: 'CASH_TO_BANK' })) !== '' && snapshot() === snapT, 'T ohne Grund abgewiesen');
  ok(wirft(() => change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'benefit', newMethod: 'bank', reason: 'x', expectedMethod: 'BANK_TO_CASH' })) === 'RECORD_CHANGED' && snapshot() === snapT, 'T gesehene Richtung veraltet → RECORD_CHANGED');
  ok(wirft(() => change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'card', newMethod: 'bank', reason: 'x', expectedMethod: 'CASH_TO_BANK' })) === 'PAYMENT_METHOD_INVALID' && snapshot() === snapT, 'T Karte kein Konto');
  setOpeningCutoffForTest('2026-12-02');
  ok(wirft(() => change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'benefit', newMethod: 'bank', reason: 'x', expectedMethod: 'CASH_TO_BANK' })) === 'CORRECTION_BEFORE_OPENING_CUTOFF' && snapshot() === snapT, 'T vor dem Buchungsstichtag gesperrt');
  setOpeningCutoffForTest(null);
  DB.run(`INSERT INTO vat_filings (id, branch_id, year, quarter, filed_at, filed_by, invoice_count, snapshot_json, created_at)
    VALUES ('vf-tf', 'branch-main', 2026, 4, ?, 'user-test', 0, '{}', ?)`, [new Date().toISOString(), new Date().toISOString()]);
  ok(wirft(() => change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'benefit', newMethod: 'bank', reason: 'x', expectedMethod: 'CASH_TO_BANK' })) === 'VAT_PERIOD_FILED' && snapshot() === snapT, 'T gemeldetes Quartal gesperrt');
  DB.run("DELETE FROM vat_filings WHERE id = 'vf-tf'");
  ok(wirft(() => change({ kind: 'bank_transfer', paymentId: 'gibt-es-nicht', newFromMethod: 'benefit', newMethod: 'bank', reason: 'x', expectedMethod: 'CASH_TO_BANK' })) === 'PAYMENT_NOT_FOUND', 'T unbekannte Umbuchung');
  // Rückbau: Audit scheitert → nichts bleibt.
  DB.run('ALTER TABLE audit_log RENAME TO audit_log_off');
  const thr = wirft(() => change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'benefit', newMethod: 'bank', reason: 'Rückbau', expectedMethod: 'CASH_TO_BANK' }));
  DB.run('ALTER TABLE audit_log_off RENAME TO audit_log');
  ok(thr !== '' && snapshot() === snapT && dir() === 'CASH_TO_BANK', 'T Fehler im Audit → alles zurück');
  // Primary: Von korrigieren (Benefit statt Kasse).
  const cl0 = changelog('bank_transfers', tf.id);
  const out = change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'benefit', newMethod: 'bank', reason: 'war Benefit', expectedMethod: 'CASH_TO_BANK' }) as Record<string, unknown>;
  ok(out.oldMethod === 'CASH_TO_BANK' && out.newMethod === 'BENEFIT_TO_BANK' && dir() === 'BENEFIT_TO_BANK', 'T Von korrigiert: BENEFIT_TO_BANK');
  ok(near(net('CASH', 'BANK_TRANSFER', tf.id), 0) && near(net('BENEFIT', 'BANK_TRANSFER', tf.id), -250) && near(net('BANK', 'BANK_TRANSFER', tf.id), 250) && live() === 2 && balanced(),
    'T Kasse neutral, Benefit −250, Bank +250 (kein Geld doppelt), genau zwei wirksame Zeilen');
  ok(JSON.stringify(days('BANK_TRANSFER', tf.id)) === JSON.stringify([DAY]), 'T alles am Originaltag (Gegen- und Neubuchung)');
  ok(near(n('SELECT amount FROM bank_transfers WHERE id = ?', [tf.id]), 250) && s('SELECT transfer_date FROM bank_transfers WHERE id = ?', [tf.id]).slice(0, 10) === DAY
    && s('SELECT notes FROM bank_transfers WHERE id = ?', [tf.id]) === 'Einzahlung', 'T Betrag, Datum, Notiz und Kennung bleiben');
  ok(changelog('bank_transfers', tf.id) === cl0 + 1 && s("SELECT action FROM sync_changelog WHERE table_name='bank_transfers' AND record_id=? ORDER BY rowid DESC LIMIT 1", [tf.id]) === 'insert',
    'T Abgleich: eine Meldung als insert (Upsert, Tabelle erlaubt nur insert/delete)');
  const aud = s("SELECT new_value FROM audit_log WHERE entity_type='bank_transfers' AND entity_id=? AND field_name='direction' ORDER BY rowid DESC LIMIT 1", [tf.id]);
  ok(/BENEFIT_TO_BANK/.test(aud) && /war Benefit/.test(aud), 'T Audit: Richtung + Grund');
  // Beide Seiten zugleich: Nach UND Von getauscht (Bank → Kasse).
  change({ kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'bank', newMethod: 'cash', reason: 'umgekehrt', expectedMethod: 'BENEFIT_TO_BANK' });
  ok(dir() === 'BANK_TO_CASH' && near(net('BANK', 'BANK_TRANSFER', tf.id), -250) && near(net('CASH', 'BANK_TRANSFER', tf.id), 250) && near(net('BENEFIT', 'BANK_TRANSFER', tf.id), 0)
    && live() === 2 && JSON.stringify(days('BANK_TRANSFER', tf.id)) === JSON.stringify([DAY]) && balanced(), 'T beide Konten in einem Schritt, Originaltag');
  // Banking zeigt die neue Richtung + den Knopf.
  useBankingStore.getState().loadTransfers();
  const tx = useBankingStore.getState().getTransactions() as Array<Record<string, unknown>>;
  const outLeg = tx.find((t) => t.id === `tf-${tf.id}-out`), inLeg = tx.find((t) => t.id === `tf-${tf.id}-in`);
  ok(outLeg?.account === 'bank' && inLeg?.account === 'cash' && (outLeg?.correctTransfer as { direction?: string } | undefined)?.direction === 'BANK_TO_CASH',
    'T Banking: Bank → Kasse, „Correct Transfer" an der Ausgangszeile');
  // PC2: derselbe Auftrag, Wiederholung eingefroren; Pflichtfelder.
  const idn = identity('payments.change_method', 'pm-tf');
  const body = { kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'cash', newMethod: 'benefit', reason: 'PC2', expectedMethod: 'BANK_TO_CASH' };
  const r1 = await pmCmd.runChangePaymentMethod(deps() as never, idn as never, body);
  const rows1 = ledgerCount();
  const r2 = await pmCmd.runChangePaymentMethod(deps() as never, idn as never, body);
  ok((r1 as { kind: string }).kind === 'ok' && (r2 as { replayed?: boolean }).replayed === true && ledgerCount() === rows1 && dir() === 'CASH_TO_BENEFIT',
    'T PC2 ok, Wiederholung eingefroren, keine Doppelbuchung');
  const stale = await pmCmd.runChangePaymentMethod(deps() as never, identity('payments.change_method') as never, { ...body, newMethod: 'bank' });
  ok(code(stale) === 'RECORD_CHANGED', `T PC2 veraltete Richtung → RECORD_CHANGED (${code(stale)})`);
  const pe = (b: Record<string, unknown>): string => { try { pmCmd.parseChangePaymentMethod(b); return ''; } catch (e) { return (e as { code?: string }).code ?? 'x'; } };
  ok(pe({ ...body, newFromMethod: undefined }) === 'PAYMENT_METHOD_PAYLOAD_INVALID' && pe({ ...body, expectedMethod: undefined }) === 'PAYMENT_METHOD_PAYLOAD_INVALID'
    && pe({ ...body, newMethod: 'card' }) === 'PAYMENT_METHOD_PAYLOAD_INVALID' && pe({ kind: 'purchase', paymentId: 'x', newMethod: 'cash', reason: 'r', expectedRevision: 1, newFromMethod: 'cash' }) === 'PAYMENT_METHOD_PAYLOAD_INVALID',
    'T PC2 Parser: Von/gesehene Richtung Pflicht, keine Karte, Von nur bei Umbuchung');
  // Die Maske baut den Auftrag mit paymentMethodChangeBody — er muss den Parser ohne Verlust passieren (E2E-Befund 04.12.).
  const pmHouse = await import('../../src/core/payments/payment-method-house.ts');
  const reqT = { kind: 'bank_transfer', paymentId: tf.id, newFromMethod: 'bank', newMethod: 'cash', reason: 'Maske', expectedMethod: 'CASH_TO_BENEFIT' };
  const rund = pmCmd.parseChangePaymentMethod(pmHouse.paymentMethodChangeBody(reqT as never)) as unknown as Record<string, unknown>;
  ok(rund.newFromMethod === 'bank' && rund.newMethod === 'cash' && rund.expectedMethod === 'CASH_TO_BENEFIT', 'T Maske → PC2-Auftrag → Parser: Von, Nach und Richtung kommen an');
  ok(/data-correct-transfer/.test(src('src/components/payments/CorrectTransfer.tsx')) && /perm\.isOwner/.test(src('src/components/payments/CorrectTransfer.tsx'))
    && /<CorrectTransfer /.test(src('src/pages/banking/BankingPage.tsx')), 'T UI: Knopf in Banking, nur ADMIN');
}

// ── Z) Registrierung, Recht, Rust, Masken ─────────────────────────────────
{
  ok(registry.ALLOWED_MUTATIONS.includes('payments.change_method'), 'REG freigegeben (ALLOWED_MUTATIONS)');
  ok(/'payments\.change_method': owner\(/.test(src('src/core/bridge/command-permissions.ts')), 'REG Recht: nur ADMIN (owner)');
  ok(src('src-tauri/src/bridge.rs').includes('pub const OP_PAYMENTS_CHANGE_METHOD: &str = "payments.change_method";')
    && /OP_PAYMENTS_CHANGE_METHOD,\s*\n(?:\s*\/\/[^\n]*\n\s*OP_ITEM_COSTS_CHANGE,\s*\n\s*OP_ITEM_COSTS_PRODUCT_GET,\s*\n)?\s*\/\/[^\n]*\n\s*OP_PRODUCTS_BY_PHOTO_GET,/.test(src('src-tauri/src/bridge.rs')), 'REG Rust-Fernliste');
  ok(src('src/core/bridge/bridge-listener.ts').includes("import './payment-method-commands';"), 'REG Befehl am Primary geladen');
  for (const f of ['src/pages/invoices/InvoiceDetail.tsx', 'src/pages/purchases/PurchaseDetail.tsx', 'src/pages/expenses/ExpenseList.tsx', 'src/pages/repairs/RepairDetail.tsx', 'src/pages/orders/OrderDetail.tsx']) {
    ok(/<ChangePaymentMethod[^>]*\bkind=/.test(src(f)), `UI Knopf an ${f.split('/').pop()}`);
  }
  ok(/'consignment_payout' : 'purchase'/.test(src('src/pages/purchases/PurchaseDetail.tsx')), 'UI Einkauf: Kommissions-Auszahlung als consignment_payout');
  ok(!/zahlungBerichtigen\(p\.id, \{ method:/.test(src('src/pages/invoices/InvoiceDetail.tsx')), 'UI Rechnung: keine Weg-Auswahl ohne Grund mehr');
  ok(/perm\.isOwner/.test(src('src/components/payments/ChangePaymentMethod.tsx')), 'UI nur für ADMIN sichtbar');
  for (const f of ['src/pages/banking/BankingPage.tsx', 'src/components/agents/AgentSharePanel.tsx', 'src/pages/analytics/AnalyticsPage.tsx']) {
    ok(src(f).includes('<ChangePaymentMethod kind='), `UI Knopf an ${f.split('/').pop()}`);
  }
  ok(pm.PAYMENT_KINDS.length === 23 && pm.PAYMENT_KINDS.every((k) => pm.ALLOWED_METHODS[k] && typeof pm.KIND_HAS_REVISION[k] === 'boolean'),
    'REG 23 Arten (v0.8.124: + Rückzahlung Lieferant, Umbuchung), je Wege + Fassungsregel');
  void perms;
}

console.log(`\npayment-method-change: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
