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
const life = await import('../../src/core/bridge/lifecycle-commands.ts');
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
const house = await import('../../src/core/agents/transfer-house.ts');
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

// ── Z) Registrierung, Recht, Rust, Masken ─────────────────────────────────
{
  ok(registry.ALLOWED_MUTATIONS.includes('payments.change_method'), 'REG freigegeben (ALLOWED_MUTATIONS)');
  ok(/'payments\.change_method': owner\(/.test(src('src/core/bridge/command-permissions.ts')), 'REG Recht: nur ADMIN (owner)');
  ok(src('src-tauri/src/bridge.rs').includes('pub const OP_PAYMENTS_CHANGE_METHOD: &str = "payments.change_method";')
    && /OP_PAYMENTS_CHANGE_METHOD,\s*\n\s*\/\/[^\n]*\n\s*OP_PRODUCTS_BY_PHOTO_GET,/.test(src('src-tauri/src/bridge.rs')), 'REG Rust-Fernliste');
  ok(src('src/core/bridge/bridge-listener.ts').includes("import './payment-method-commands';"), 'REG Befehl am Primary geladen');
  for (const f of ['src/pages/invoices/InvoiceDetail.tsx', 'src/pages/purchases/PurchaseDetail.tsx', 'src/pages/expenses/ExpenseList.tsx', 'src/pages/repairs/RepairDetail.tsx', 'src/pages/orders/OrderDetail.tsx']) {
    ok(src(f).includes('<ChangePaymentMethod kind='), `UI Knopf an ${f.split('/').pop()}`);
  }
  ok(!/zahlungBerichtigen\(p\.id, \{ method:/.test(src('src/pages/invoices/InvoiceDetail.tsx')), 'UI Rechnung: keine Weg-Auswahl ohne Grund mehr');
  ok(/perm\.isOwner/.test(src('src/components/payments/ChangePaymentMethod.tsx')), 'UI nur für ADMIN sichtbar');
  void perms;
}

console.log(`\npayment-method-change: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
