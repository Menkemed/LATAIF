// ════════════════════════════════════════════════════════════════════════════
// VAT-PERIOD-LOCK — ein als eingereicht markiertes Quartal ist zu; ein offenes bleibt frei.
// Q2/2026 wird eingereicht (Rechnung A, im Mai voll bezahlt); Q3 bleibt offen (Rechnung B).
// Run: node --experimental-strip-types test/invoice-edit/vat-period-lock.test.ts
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
// MIXED-INVOICE P1b — die Quartale hier (Q1–Q3/2026) liegen VOR dem Eröffnungsstichtag (O1). Sie prüfen die
// VAT-Periodensperre, nicht O1 (das prüft test/p1b mit der echten Konstante).
const { setOpeningCutoffForTest } = await import('../../src/core/ledger/correction-dates.ts');
setOpeningCutoffForTest('2026-01-01');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema } = await import('../../src/core/db/media-schema.ts');
// Der echte invoice.paid-Handler (registriert sich beim Laden des Moduls).
await import('../../src/core/automation/automation-handlers.ts');
const { eventBus } = await import('../../src/core/events/event-bus.ts');
const { useInvoiceStore } = await import('../../src/stores/invoiceStore.ts');
const { useProductStore } = await import('../../src/stores/productStore.ts');
const { useCustomerStore } = await import('../../src/stores/customerStore.ts');
const { useSupplierStore } = await import('../../src/stores/supplierStore.ts');
const { useSalesReturnStore } = await import('../../src/stores/salesReturnStore.ts');
const { useCreditNoteStore } = await import('../../src/stores/creditNoteStore.ts');
const { useAgentStore } = await import('../../src/stores/agentStore.ts');
const { useConsignmentStore } = await import('../../src/stores/consignmentStore.ts');
const { useProductionStore } = await import('../../src/stores/productionStore.ts');
const { useAuthStore } = await import('../../src/stores/authStore.ts');
const cancelReturnHouse = await import('../../src/core/returns/return-cancel-house.ts');
const { cancelInvoiceInHouse } = await import('../../src/core/invoices/invoice-cancel-house.ts');
const { convertTransferInHouse, undoTransferConversionInHouse } = (await import('../_transfer-tax-scheme.ts')).hausMitArtikelSteuer(await import('../../src/core/agents/transfer-house.ts'));
const { createProductionInHouse } = await import('../../src/core/production/production-house.ts');
const { STOCK_UNAVAILABLE_MESSAGE } = await import('../../src/core/lots/lot-availability.ts');
const { classifyLegacyInvoiceLines, LEGACY_STOCK_LINES_MESSAGE } = await import('../../src/core/lots/stock-contract.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const S = (v: unknown): string => JSON.stringify(v);
const NOW = '2026-09-21T10:00:00.000Z';

interface Db {
  run(sql: string, p?: unknown[]): unknown;
  exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
}
const one = (db: Db, sql: string, p: unknown[] = []): unknown => db.exec(sql, p)[0]?.values?.[0]?.[0];
const n = (db: Db, sql: string, p: unknown[] = []): number => Number(one(db, sql, p) ?? 0);
const s = (db: Db, sql: string, p: unknown[] = []): string => String(one(db, sql, p) ?? '');
const all = (db: Db, sql: string, p: unknown[] = []): string => JSON.stringify(db.exec(sql, p)[0]?.values ?? []);

function realMigrations(): string[] {
  const dbSrc = src('src/core/db/database.ts');
  const start = dbSrc.indexOf('const migrations: string[] = [');
  const end = dbSrc.indexOf('\n  ];', start);
  return [...dbSrc.slice(start, end).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
}
const MIGRATIONS = realMigrations();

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
  useCustomerStore.getState().loadCustomers();
  useSupplierStore.getState().loadSuppliers();
  useInvoiceStore.getState().loadInvoices();
  useSalesReturnStore.getState().loadReturns();
  useCreditNoteStore.getState().loadCreditNotes();
  useAgentStore.getState().loadAgents();
  useAgentStore.getState().loadTransfers();
}

/** Artikel: `lotQty` = Einkaufslos mit dieser Menge; null = ohne Los, Menge `manualQty`. */
function product(db: Db, id: string, lotQty: number | null, manualQty = 0, extra: { status?: string; source?: string } = {}): void {
  db.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition,
      scope_of_delivery, purchase_price, purchase_currency, planned_sale_price, stock_status,
      tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
    VALUES (?,'branch-main','cat-w','Rolex',?,?,?,'Pre-Owned','[]',100,'BHD',150,?,'VAT_10',0,'[]','{}',?,?,?)`,
  [id, 'M ' + id, 'SKU-' + id, lotQty ?? manualQty, extra.status ?? 'in_stock', extra.source ?? 'OWN', NOW, NOW]);
  if (lotQty !== null) {
    db.run(`INSERT INTO stock_lots (id, branch_id, product_id, unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
      VALUES (?,'branch-main',?,100,?,?,'ACTIVE',?,?)`, ['lot-' + id, id, lotQty, lotQty, NOW, NOW]);
  }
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
  for (const [id, first] of [['cust-1', 'Ali'], ['cust-2', 'Nora']]) {
    db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level,
        preferences, customer_type, sales_stage, created_at, updated_at)
      VALUES (?,'branch-main',?,'Hassan','BH','en',0,'[]','collector','active',?,?)`, [id, first, NOW, NOW]);
  }
  db.run("INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES ('sup-1','branch-main','Lieferant',1,?,?)", [NOW, NOW]);
  applyMediaSchema(db as never);
  setTestDatabase(db as never);
  installWriteGuard(db as never);
  reload();
  tauriState.reset();
  return db;
}

useAuthStore.setState({ session: { userId: 'user-test', branchId: 'branch-main', role: 'ADMIN' } as never });
const OWNER_ACTOR = { userId: 'user-test', role: 'ADMIN' };

function imHaus<T>(fn: () => T): T {
  posting.beginLedgerTransaction();
  try { const out = fn(); posting.commitLedgerTransaction(); return out; }
  catch (e) { posting.rollbackLedgerTransaction(); throw e; }
}
async function imHausAsync<T>(fn: () => Promise<T>): Promise<T> {
  posting.beginLedgerTransaction();
  try { const out = await fn(); posting.commitLedgerTransaction(); return out; }
  catch (e) { posting.rollbackLedgerTransaction(); throw e; }
}
function meldung(fn: () => unknown): string {
  try { fn(); return ''; } catch (e) { return String((e as { code?: unknown }).code ?? '') + '|' + (e as Error).message; }
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const LINE = (productId: string, qty = 1, price = 1000) => ({
  productId, quantity: qty, unitPrice: price, purchasePrice: 100, taxScheme: 'VAT_10', vatRate: 10,
  vatAmount: (price * qty) / 10, lineTotal: price * qty * 1.1,
});
function rechnung(lines: Array<ReturnType<typeof LINE>>, customerId = 'cust-1'): string {
  const id = imHaus(() => useInvoiceStore.getState().createDirectInvoice(customerId, lines as never, 'SLI').id);
  reload();
  return id;
}
function voll(invId: string): string {
  const db = current();
  const offen = n(db, 'SELECT gross_amount - paid_amount FROM invoices WHERE id = ?', [invId]);
  const pay = imHaus(() => useInvoiceStore.getState().recordPayment(invId, offen, 'cash'));
  reload();
  return pay;
}
const lock = await import('../../src/core/tax/vat-period-lock.ts');
const { VAT_PERIOD_FILED, VAT_QUARTER_ALREADY_FILED, markVatQuarterFiled, vatFingerprint } = lock;
const { runInvoiceUpdate, runInvoicePayment } = await import('../../src/core/bridge/invoice-lifecycle-commands.ts');
const { runUpdatePayment, runDeletePayment } = await import('../../src/core/bridge/financial-commands.ts');
const { reverseInvoiceInHouse } = await import('../../src/core/invoices/invoice-reversal.ts');
const { CUSTOMER_CHANGE_VAT_FILED } = await import('../../src/core/invoices/customer-change.ts');
const { runCustomerUpdate } = await import('../../src/core/bridge/customer-commands.ts');
const { carryOverOrderPaymentsToInvoice, assertOrderCarryOverMayFinalize } = await import('../../src/core/orders/order-payment-carryover.ts');

void OWNER_ACTOR; void imHausAsync; void tick; void useConsignmentStore; void useProductionStore; void useAgentStore;
void cancelReturnHouse; void cancelInvoiceInHouse; void convertTransferInHouse; void undoTransferConversionInHouse;
void createProductionInHouse; void STOCK_UNAVAILABLE_MESSAGE; void classifyLegacyInvoiceLines; void LEGACY_STOCK_LINES_MESSAGE;
void eventBus; void useCreditNoteStore; void voll; void insert; void rechnung; void S;

const DB = freshDb();
const current = (): Db => DB;
void current;
product(DB, 'pA', 3);
product(DB, 'pB', 2);
product(DB, 'pC', 1);
product(DB, 'pD', 1);
reload();

/** Testaufbau für eine ALTE Rechnung: angelegt, bevor ihr Quartal eingereicht/bezahlt wurde. Seit v0.8.93 lässt sich
 *  eine Rechnung mit Datum in einem zugemachten Quartal nicht mehr neu anlegen — für die Anlage sind Einreichungen und
 *  VAT-Zahlungen kurz beiseite, danach wieder da. */
function vorDerEinreichung<T>(fn: () => T): T {
  DB.run('UPDATE vat_filings SET year = -year'); DB.run('UPDATE tax_payments SET year = -year');
  try { return fn(); } finally { DB.run('UPDATE vat_filings SET year = -year'); DB.run('UPDATE tax_payments SET year = -year'); }
}
/** Rechnung anlegen und voll bezahlen; Zahlung und ihre Buchungen auf `am` legen (Testaufbau). */
function bezahlt(pid: string, ausgestellt: string, am: string, qty = 1): { inv: string; z: string; pay: string } {
  const inv = vorDerEinreichung(() => imHaus(() => useInvoiceStore.getState().createDirectInvoice('cust-1', [{ ...LINE(pid, qty, 1000), lotId: 'lot-' + pid }] as never, pid, ausgestellt).id));
  reload();
  const brutto = n(DB, 'SELECT gross_amount FROM invoices WHERE id = ?', [inv]);
  const pay = imHaus(() => useInvoiceStore.getState().recordPayment(inv, brutto, 'cash'));
  DB.run('UPDATE payments SET received_at = ? WHERE id = ?', [am, pay]);
  DB.run("UPDATE ledger_entries SET occurred_at = ? WHERE source_module = 'PAYMENT' AND source_id = ?", [am, pay]);
  // FINAL-INVOICE-DATE — die Zahlung wird hier direkt in der Datenbank zurückdatiert, also wie eine Endrechnung von
  // VOR dem festgehaltenen Datum (Altbestand, `final_issued_at` leer): ihr Datum kommt aus den Zahlungen, wie bisher.
  // Der Weg MIT festgehaltenem Datum ist in test/final-invoice-date geprüft.
  DB.run('UPDATE invoices SET final_issued_at = NULL WHERE id = ?', [inv]);
  reload();
  return { inv, z: s(DB, 'SELECT id FROM invoice_lines WHERE invoice_id = ?', [inv]), pay };
}
const A = bezahlt('pA', '2026-04-10', '2026-05-10T12:00:00.000Z', 2);   // Q2 — wird eingereicht
const B = bezahlt('pB', '2026-07-05', '2026-07-20T12:00:00.000Z');      // Q3 — offen
const C = bezahlt('pC', '2026-07-06', '2026-07-21T12:00:00.000Z');      // Q3 — offen, soll NICHT nach Q2 wandern
const D = bezahlt('pD', '2026-01-10', '2026-02-10T12:00:00.000Z');      // Q1 — VAT schon bezahlt
DB.run("INSERT INTO tax_payments (id, branch_id, year, quarter, amount, source, paid_at, created_at) VALUES ('tp-q1','branch-main',2026,1,100,'bank',?,?)", [NOW, NOW]);

function stand(inv: string): string {
  return S({
    inv: all(DB, 'SELECT customer_id, status, issued_at, ROUND(gross_amount, 3), paid_amount, invoice_number, notes FROM invoices WHERE id = ?', [inv]),
    lines: all(DB, 'SELECT id, quantity, unit_price, line_total, vat_amount FROM invoice_lines WHERE invoice_id = ? ORDER BY id', [inv]),
    pay: all(DB, 'SELECT id, amount, method, received_at, notes FROM payments WHERE invoice_id = ? ORDER BY id', [inv]),
    le: n(DB, 'SELECT COUNT(*) FROM ledger_entries'),
  });
}
const fp = (inv: string): string => vatFingerprint(inv)?.data ?? '';
function aendere(inv: string, z: string, pid: string, o: { preis?: number; qty?: number; notes?: string; customerId?: string; issuedAt?: string; confirm?: boolean } = {}): string {
  const m = meldung(() => imHaus(() => useInvoiceStore.getState().editInvoice(inv, {
    lines: [{ lineId: z, ...LINE(pid, o.qty ?? Number(one(DB, 'SELECT quantity FROM invoice_lines WHERE id = ?', [z])), o.preis ?? 1000), lotId: 'lot-' + pid }] as never,
    reason: 'VAT-Test', ...(o.notes !== undefined ? { notes: o.notes } : {}), ...(o.customerId ? { customerId: o.customerId } : {}),
    ...(o.issuedAt ? { issuedAt: o.issuedAt } : {}), ...(o.confirm ? { confirmCustomerChange: true } : {}),
  } as never)));
  reload();
  return m;
}
const code = (m: string): string => m.split('|')[0];

// ══ 1) Einreichen ══
{
  ok(vatFingerprint(A.inv)?.quarter === '2026-Q2' && vatFingerprint(B.inv)?.quarter === '2026-Q3' && vatFingerprint(D.inv)?.quarter === '2026-Q1',
    `SETUP A in Q2 (Mai), B/C in Q3, D in Q1 (${vatFingerprint(A.inv)?.month}/${vatFingerprint(B.inv)?.month}/${vatFingerprint(D.inv)?.month})`);
  const r = imHaus(() => markVatQuarterFiled({ branchId: 'branch-main', year: 2026, quarter: 2, userId: 'user-test' }));
  const row = DB.exec('SELECT filed_at, filed_by, invoice_count, snapshot_json FROM vat_filings WHERE year = 2026 AND quarter = 2')[0]?.values?.[0] ?? [];
  const snap = JSON.parse(String(row[3] ?? '{}'));
  ok(r.invoiceCount === 1 && String(row[1]) === 'user-test' && String(row[0]) === r.filedAt && snap.invoices?.[0]?.invoiceId === A.inv
    && JSON.stringify(snap.invoices[0]) === fp(A.inv),
    `1 Q2/2026 eingereicht: Zeitpunkt, Person und die gemeldete Rechnung A festgehalten (${r.invoiceCount} Rechnung, Monat ${snap.invoices?.[0]?.month})`);
  const m2 = meldung(() => imHaus(() => markVatQuarterFiled({ branchId: 'branch-main', year: 2026, quarter: 2 })));
  ok(code(m2) === VAT_QUARTER_ALREADY_FILED && n(DB, 'SELECT COUNT(*) FROM vat_filings') === 1,
    `1 …ein zweites Einreichen desselben Quartals: abgewiesen (${code(m2)})`);
  const ana = src('src/core/reports/analytics-snapshot.ts');
  ok(/filedAt: filedAtByKey\[k\] \?\? null/.test(ana) && /VAT filed \{q\.filedAt\.slice\(0, 10\)\}/.test(src('src/pages/analytics/AnalyticsPage.tsx')),
    'Q die Quartalsübersicht zeigt „VAT filed <Datum>", sonst den Knopf „Mark VAT filed"');
  ok(!/vat_filings|markVatQuarterFiled/.test(src('src/core/tax/nbr-export.ts')),
    'Q der NBR-Export ist unverändert und markiert nichts (ein Export ist keine Einreichung)');
}

// ══ 2) Offenes Quartal: alles wie bisher ══
{
  const m1 = aendere(B.inv, B.z, 'pB', { preis: 1200 });
  const m2 = aendere(C.inv, C.z, 'pC', { customerId: 'cust-2', confirm: true });
  const m3 = aendere(B.inv, B.z, 'pB', { preis: 1200, issuedAt: '2026-07-08' });
  ok(m1 === '' && m2 === '' && m3 === '' && s(DB, 'SELECT customer_id FROM invoices WHERE id = ?', [C.inv]) === 'cust-2',
    `2 Q3 offen: Preis, Kunde, Datum ändern geht (${m1}|${m2}|${m3})`);
  // B ist jetzt teilbezahlt (Preis erhöht) — der Rest heute bezahlt, bleibt im offenen Quartal.
  const offen = n(DB, 'SELECT gross_amount - paid_amount FROM invoices WHERE id = ?', [B.inv]);
  const m4 = meldung(() => imHaus(() => useInvoiceStore.getState().recordPayment(B.inv, offen, 'cash')));
  reload();
  ok(m4 === '' && s(DB, 'SELECT status FROM invoices WHERE id = ?', [B.inv]) === 'FINAL', `2 …Restzahlung im offenen Quartal geht (${m4})`);
}

// ══ 3) Eingereichtes Quartal: nur, was den Export nicht ändert ══
{
  const vor = stand(A.inv); const fpVor = fp(A.inv);
  const mNotiz = aendere(A.inv, A.z, 'pA', { notes: 'nur eine interne Notiz' });
  ok(mNotiz === '' && s(DB, 'SELECT notes FROM invoices WHERE id = ?', [A.inv]) === 'nur eine interne Notiz' && fp(A.inv) === fpVor,
    `3a Notiz geändert: erlaubt, Export unverändert (${mNotiz})`);
  const vor2 = stand(A.inv);
  const faelle: Array<[string, () => string, string]> = [
    ['Preis', () => aendere(A.inv, A.z, 'pA', { preis: 900 }), VAT_PERIOD_FILED],
    ['Menge', () => aendere(A.inv, A.z, 'pA', { qty: 1 }), VAT_PERIOD_FILED],
    ['Rechnungsdatum', () => aendere(A.inv, A.z, 'pA', { issuedAt: '2026-04-20' }), VAT_PERIOD_FILED],
    ['Kunde', () => aendere(A.inv, A.z, 'pA', { customerId: 'cust-2', confirm: true }), CUSTOMER_CHANGE_VAT_FILED],
    ['weitere Zahlung', () => { const m = meldung(() => imHaus(() => useInvoiceStore.getState().recordPayment(A.inv, 10, 'cash'))); reload(); return m; }, VAT_PERIOD_FILED],
    ['Zahlungsdatum', () => { const m = meldung(() => imHaus(() => useInvoiceStore.getState().updatePayment(A.pay, A.inv, { receivedAt: '2026-07-15T12:00:00.000Z' }))); reload(); return m; }, VAT_PERIOD_FILED],
    ['Zahlungsart', () => { const m = meldung(() => imHaus(() => useInvoiceStore.getState().updatePayment(A.pay, A.inv, { method: 'bank_transfer', reason: 'paid by transfer' } as never))); reload(); return m; }, VAT_PERIOD_FILED],
    ['Zahlung löschen', () => { const m = meldung(() => imHaus(() => useInvoiceStore.getState().deletePayment(A.pay, A.inv))); reload(); return m; }, VAT_PERIOD_FILED],
    ['Stornieren', () => { const m = meldung(() => imHaus(() => reverseInvoiceInHouse(A.inv, 'branch-main'))); reload(); return m; }, VAT_PERIOD_FILED],
  ];
  for (const [was, tu, erwartet] of faelle) {
    const m = tu();
    ok(code(m) === erwartet && stand(A.inv) === vor2 && fp(A.inv) === fpVor,
      `3b ${was}: abgewiesen (${code(m)}), Rechnung, Zahlungen, Buchungen und Export unverändert — „${m.split('|')[1]?.slice(0, 60)}…"`);
  }
  const mZNotiz = meldung(() => imHaus(() => useInvoiceStore.getState().updatePayment(A.pay, A.inv, { notes: 'Beleg nachgereicht' })));
  reload();
  ok(mZNotiz === '' && fp(A.inv) === fpVor, `3c Notiz einer Zahlung: erlaubt, Export unverändert (${mZNotiz})`);
  // Eine Retoure ist ein neuer Vorgang in der offenen Periode — der Export von A bleibt, wie er war.
  const mRet = meldung(() => imHaus(() => {
    const rs = useSalesReturnStore.getState();
    rs.loadReturns();
    const id = rs.createReturn({
      invoiceId: A.inv, refundMethod: 'cash', productDisposition: 'IN_STOCK', reason: 'VAT-Test',
      lines: [{ invoiceLineId: A.z, productId: 'pA', quantity: 1, unitPrice: 1100, vatAmount: 100 }],
    } as never).id;
    useSalesReturnStore.getState().loadReturns();
    useSalesReturnStore.getState().approveReturn(id);
  }));
  reload();
  ok(mRet === '' && fp(A.inv) === fpVor && n(DB, 'SELECT COUNT(*) FROM credit_notes WHERE invoice_id = ?', [A.inv]) === 1,
    `3d Retoure/Gutschrift auf A: erlaubt (entsteht in der offenen Periode), Export von A unverändert (${mRet})`);
  void vor;
}

// ══ 4) Nichts wandert unbemerkt HINEIN in ein eingereichtes Quartal ══
{
  const vorC = stand(C.inv); const fpC = fp(C.inv);
  const m = meldung(() => imHaus(() => useInvoiceStore.getState().updatePayment(
    s(DB, 'SELECT id FROM payments WHERE invoice_id = ?', [C.inv]), C.inv, { receivedAt: '2026-06-20T12:00:00.000Z' })));
  reload();
  ok(code(m) === VAT_PERIOD_FILED && stand(C.inv) === vorC && fp(C.inv) === fpC && vatFingerprint(C.inv)?.quarter === '2026-Q3',
    `4 Zahlungsdatum von C (Q3) in den Juni verlegt: abgewiesen, C bleibt in Q3 (${code(m)})`);
}

// ══ 5) Bezahltes Quartal (bisheriger Schutz) bleibt zu ══
{
  const vor = stand(D.inv);
  const m = aendere(D.inv, D.z, 'pD', { preis: 800 });
  ok(code(m) === VAT_PERIOD_FILED && stand(D.inv) === vor && /Q1\/2026 is already paid/.test(m),
    `5 Q1/2026 nur bezahlt (nicht markiert): Preisänderung weiter abgewiesen (${m.split('|')[1]?.slice(0, 50)})`);
}

// ══ 6) PC2 — dieselben Regeln, endgültige Absagen ══
{
  const d = {
    db: DB as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction,
    rollback: posting.rollbackLedgerTransaction, durableSave: async () => { /* test */ }, now: () => NOW,
  };
  const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
  const ident = (x: string, op: string) => ({ commandId: ID(x), tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN', op, payloadKind: 'x', payloadHash: 'h' + x });
  const rev = (): number => n(DB, 'SELECT revision FROM invoices WHERE id = ?', [A.inv]);
  const vor = stand(A.inv);
  // A hat seit 3d eine Retoure (Preis dort ohnehin gesperrt) — geprüft wird das Rechnungsdatum.
  const u = await runInvoiceUpdate(d as never, ident('a1', 'invoices.update') as never, {
    id: A.inv, expectedRevision: rev(), reason: 'PC2', customerId: 'cust-1', issuedDate: '2026-04-20',
    lines: [{ lineId: A.z, productId: 'pA', lotId: 'lot-pA', quantity: 2, unitPrice: 1000 }],
  });
  const p = await runInvoicePayment(d as never, ident('a2', 'invoices.record_payment') as never, { invoiceId: A.inv, amount: 10, method: 'cash' });
  const up = await runUpdatePayment(d as never, ident('a3', 'invoices.update_payment') as never, {
    invoiceId: A.inv, paymentId: A.pay, expectedRevision: rev(), receivedAt: '2026-07-15T12:00:00.000Z' });
  const dp = await runDeletePayment(d as never, ident('a4', 'invoices.delete_payment') as never, { invoiceId: A.inv, paymentId: A.pay, expectedRevision: rev() });
  reload();
  const alle = [u, p, up, dp] as Array<{ kind: string; code?: string; frozen?: boolean }>;
  ok(alle.every((x) => x.kind === 'rejected' && x.code === VAT_PERIOD_FILED && x.frozen === true) && stand(A.inv) === vor,
    `6 PC2 Rechnungsdatum / Zahlung / Zahlungsdatum / Zahlung löschen: endgültige Absagen (${alle.map((x) => `${x.kind}:${x.code}`).join(', ')})`);
  const notiz = await runInvoiceUpdate(d as never, ident('a5', 'invoices.update') as never, {
    id: A.inv, expectedRevision: rev(), reason: 'PC2 Notiz', customerId: 'cust-1', notes: 'PC2 Notiz',
    lines: [{ lineId: A.z, productId: 'pA', lotId: 'lot-pA', quantity: 2, unitPrice: 1000 }],
  });
  reload();
  ok(notiz.kind === 'ok' && s(DB, 'SELECT notes FROM invoices WHERE id = ?', [A.inv]) === 'PC2 Notiz',
    `6 …PC2 reine Notiz: erlaubt (${notiz.kind})`);
}

// ══ 7) Kundenstamm — Name/Firma/VAT-Konto/Personal-ID einer gemeldeten Rechnung ══
{
  const snap = JSON.parse(s(DB, 'SELECT snapshot_json FROM vat_filings WHERE year = 2026 AND quarter = 2'));
  const g = snap.invoices?.[0];
  ok(g?.customer?.name === 'Ali Hassan' && g?.customer?.vatAccountNumber === '' && g?.lines?.[0]?.[7] === 'Rolex M pA',
    `7 der Filing-Snapshot hält Kundenname, VAT-Konto und Artikelbezeichnung fest (${g?.customer?.name} / ${g?.lines?.[0]?.[7]})`);
  const kunde = (id: string): string => all(DB, 'SELECT first_name, last_name, company, vat_account_number, personal_id, phone FROM customers WHERE id = ?', [id]);
  const upd = (id: string, data: Record<string, unknown>): string => { const m = meldung(() => useCustomerStore.getState().updateCustomer(id, data as never)); reload(); return m; };
  const fpA = fp(A.inv); const vorK = kunde('cust-1');
  for (const [was, data] of [
    ['VAT-Nummer', { vatAccountNumber: 'VAT-200' }], ['Nachname', { lastName: 'Haddad' }],
    ['Firma', { company: 'Hassan Trading' }], ['Personal-ID', { personalId: '880101234' }],
  ] as Array<[string, Record<string, unknown>]>) {
    const m = upd('cust-1', data);
    ok(code(m) === VAT_PERIOD_FILED && kunde('cust-1') === vorK && fp(A.inv) === fpA,
      `7 Kunde von A (Q2 eingereicht): ${was} ändern abgewiesen, Stamm und Export unverändert — „${m.split('|')[1]?.slice(0, 70)}…"`);
  }
  const mTel = upd('cust-1', { phone: '+973 3300 1122', email: 'ali@example.com', notes: 'Stammkunde' });
  ok(mTel === '' && s(DB, 'SELECT phone FROM customers WHERE id = ?', ['cust-1']) === '+973 3300 1122' && fp(A.inv) === fpA,
    `7 …Telefon, E-Mail, Notiz: erlaubt, Export unverändert (${mTel})`);
  const mGanz = upd('cust-1', { firstName: 'Ali', lastName: 'Hassan', company: '', vatAccountNumber: '', personalId: '', phone: '+973 3300 1123' });
  ok(mGanz === '' && fp(A.inv) === fpA, `7 …ganze Maske mit unveränderten Namensfeldern (wie die Desktop-Maske sie schickt): erlaubt (${mGanz})`);
  const mOffen = upd('cust-2', { vatAccountNumber: 'VAT-777', lastName: 'Saleh' });
  ok(mOffen === '' && s(DB, 'SELECT vat_account_number FROM customers WHERE id = ?', ['cust-2']) === 'VAT-777',
    `7 Kunde nur mit Rechnungen im offenen Q3: VAT-Nummer und Name ändern geht (${mOffen})`);

  const d = {
    db: DB as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction,
    rollback: posting.rollbackLedgerTransaction, durableSave: async () => { /* test */ }, now: () => NOW,
  };
  const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
  const ident = (x: string, op: string) => ({ commandId: ID(x), tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN', op, payloadKind: 'x', payloadHash: 'h' + x });
  const vorPc2 = kunde('cust-1');
  const r1 = await runCustomerUpdate(d as never, ident('c1', 'customers.update') as never, { id: 'cust-1', vatAccountNumber: 'VAT-PC2' }) as { kind: string; code?: string; frozen?: boolean };
  const r2 = await runCustomerUpdate(d as never, ident('c2', 'customers.update') as never, { id: 'cust-1', phone: '+973 1111' }) as { kind: string };
  reload();
  ok(r1.kind === 'rejected' && r1.code === VAT_PERIOD_FILED && r1.frozen === true && r2.kind === 'ok'
    && s(DB, 'SELECT vat_account_number FROM customers WHERE id = ?', ['cust-1']) === ''
    && s(DB, 'SELECT phone FROM customers WHERE id = ?', ['cust-1']) === '+973 1111' && vorPc2 !== '',
    `7 PC2 customers.update: VAT-Nummer endgültig abgewiesen, Telefon geht (${r1.kind}:${r1.code}, ${r2.kind})`);
}

// ══ 8) Einreichen erst nach dem Quartal ══
{
  const jetzt = new Date();
  const lq = Math.ceil((jetzt.getMonth() + 1) / 3);
  const vorN = n(DB, 'SELECT COUNT(*) FROM vat_filings');
  const m1 = meldung(() => imHaus(() => markVatQuarterFiled({ branchId: 'branch-main', year: jetzt.getFullYear(), quarter: lq })));
  const m2 = meldung(() => imHaus(() => markVatQuarterFiled({ branchId: 'branch-main', year: 2099, quarter: 1 })));
  ok(code(m1) === lock.VAT_QUARTER_NOT_OVER && code(m2) === lock.VAT_QUARTER_NOT_OVER && n(DB, 'SELECT COUNT(*) FROM vat_filings') === vorN,
    `8 laufendes Quartal (Q${lq}/${jetzt.getFullYear()}) und künftiges: nicht einreichbar (${code(m1)})`);
  ok(/new Date\(\) >= new Date\(q\.year, q\.quarter \* 3, 1\)/.test(src('src/pages/analytics/AnalyticsPage.tsx')),
    '8 …der Knopf „Mark VAT filed" erscheint erst nach Quartalsende');
}

// ══ 9) Zahlung löschen: der Abschlusstag rückt nicht still in ein eingereichtes Quartal ══
{
  product(DB, 'pE', 1); reload();
  const E = bezahlt('pE', '2026-06-01', '2026-06-10T12:00:00.000Z');   // voll bezahlt im Juni …
  DB.run(`INSERT INTO payments (id, branch_id, invoice_id, amount, method, received_at, created_at)
          VALUES ('pay-e2','branch-main',?,5,'cash','2026-07-22T12:00:00.000Z',?)`, [E.inv, NOW]);   // … und eine Überzahlung im Juli
  reload();
  const vorE = stand(E.inv);
  ok(vatFingerprint(E.inv)?.quarter === '2026-Q3', `SETUP E steht wegen der Juli-Zahlung in Q3 (${vatFingerprint(E.inv)?.month})`);
  const m = meldung(() => imHaus(() => useInvoiceStore.getState().deletePayment('pay-e2', E.inv)));
  reload();
  ok(code(m) === VAT_PERIOD_FILED && stand(E.inv) === vorE && vatFingerprint(E.inv)?.quarter === '2026-Q3',
    `9 Juli-Zahlung löschen würde E in den eingereichten Juni schieben: abgewiesen, E unverändert (${code(m)})`);
}

// ══ 10) Umwandlungen, die heute abschließen, wenn das laufende Quartal zu ist (VAT schon bezahlt) ══
{
  const jetzt = new Date();
  const lq = Math.ceil((jetzt.getMonth() + 1) / 3);
  product(DB, 'pF', 1); product(DB, 'pG', 1); reload();
  // Die Auftragsrechnung besteht schon, bevor die VAT des laufenden Quartals bezahlt wird (danach ließe sie sich mit
  // heutigem Datum seit v0.8.93 gar nicht mehr anlegen).
  const inv = rechnung([{ ...LINE('pG', 1, 1000), lotId: 'lot-pG' } as never]);
  DB.run("INSERT INTO tax_payments (id, branch_id, year, quarter, amount, source, paid_at, created_at) VALUES ('tp-lauf','branch-main',?,?,1,'bank',?,?)",
    [jetzt.getFullYear(), lq, NOW, NOW]);
  reload();

  // Agent: Settle-Zahlungen decken die ganze Abrechnung → die neue Rechnung wäre heute FINAL.
  insert(DB, 'agents', { id: 'ag-1', branch_id: 'branch-main', name: 'Agent Eins', created_at: NOW, updated_at: NOW });
  insert(DB, 'agent_transfers', { id: 'tr-1', branch_id: 'branch-main', transfer_number: 'T-1', agent_id: 'ag-1', product_id: 'pF',
    agent_price: 1100, commission_rate: 0, status: 'sold', transferred_at: NOW, sold_at: NOW, actual_sale_price: 1100, settlement_amount: 1100 });
  DB.run("INSERT INTO agent_settlement_payments (id, transfer_id, amount, method, paid_at, created_at) VALUES ('asp-1','tr-1',1100,'cash','2026-09-01',?)", [NOW]);
  reload();
  const zaehl = (): string => S([n(DB, 'SELECT COUNT(*) FROM invoices'), n(DB, 'SELECT COUNT(*) FROM agent_settlement_payments'),
    n(DB, 'SELECT COUNT(*) FROM ledger_entries'), s(DB, "SELECT COALESCE(invoice_id, '') FROM agent_transfers WHERE id = 'tr-1'")]);
  const vorAg = zaehl();
  const mAg = meldung(() => imHaus(() => useAgentStore.getState().convertTransferToInvoice('tr-1', 'cust-1', { taxScheme: 'VAT_10' })));
  reload();
  ok(code(mAg) === VAT_PERIOD_FILED && zaehl() === vorAg,
    `10 Agent-Convert (eine Transaktion): abgewiesen und ganz zurückgerollt — keine Rechnung, Settle-Zahlungen und Buchungen unverändert (${code(mAg)})`);
  let teil = '';
  try { lock.assertMayFinalizeNow('branch-main', 1100, 500); } catch (e) { teil = (e as Error).message; }
  ok(teil === '', '10 …eine Teilzahlung, die nicht abschließt, bleibt erlaubt');

  // Auftrag: die Anzahlung deckt die Rechnung → Anrechnung würde heute abschließen.
  insert(DB, 'orders', { id: 'ord-1', branch_id: 'branch-main', customer_id: 'cust-1', order_number: 'O-1', agreed_price: 1100, created_at: NOW, updated_at: NOW });
  DB.run("INSERT INTO order_payments (id, order_id, amount, paid_at, method, created_at) VALUES ('op-1','ord-1',1100,'2026-09-01','cash',?)", [NOW]);
  const zOrd = (): string => S([n(DB, 'SELECT COUNT(*) FROM payments WHERE invoice_id = ?', [inv]),
    n(DB, "SELECT COALESCE(converted_to_invoice, 0) FROM order_payments WHERE id = 'op-1'"), n(DB, 'SELECT COUNT(*) FROM ledger_entries')]);
  const vorOrd = zOrd();
  const mPre = meldung(() => assertOrderCarryOverMayFinalize('ord-1', 1100, 1100));
  const mOrd = meldung(() => imHaus(() => carryOverOrderPaymentsToInvoice(inv, 'ord-1', 'O-1', 1100, 1100)));
  reload();
  ok(code(mPre) === VAT_PERIOD_FILED && code(mOrd) === VAT_PERIOD_FILED && zOrd() === vorOrd,
    `10 Auftrag → Rechnung: Anrechnung der Anzahlung abgewiesen, bevor sie umgebucht wird (${code(mOrd)})`);
  // CUSTOM-ORDER K2 — der Weg mit gespeicherten Steuerarten fragt in der Hausfolge (Primary + PC2) vor dem Anlegen.
  ok(/assertOrderCarryOverMayFinalize\(req\.orderId, probeGross/.test(src('src/core/orders/order-convert-house.ts'))
    // CUSTOM-ORDER Review — auch der Altweg (eine Zeile über den Preis) fragt seit dem Review in der Hausfolge vor dem Anlegen.
    && /assertOrderCarryOverMayFinalize\(req\.orderId, calc\.grossAmount/.test(src('src/core/orders/order-convert-house.ts'))
    && /VatPeriodFiled\) return new CommandRejected/.test(src('src/core/bridge/lifecycle-commands.ts'))
    && /VatPeriodFiled\) throw new CommandRejected\(VAT_PERIOD_FILED/.test(src('src/core/bridge/financial-commands.ts')),
    '10 …Auftragsansicht fragt vor dem Anlegen; PC2-Umwandlungen (Agent, Auftrag) geben das Nein als endgültiges Urteil weiter');
  DB.run("DELETE FROM tax_payments WHERE id = 'tp-lauf'");
}

// ══ 11) Artikelstamm — Marke/Name eines gemeldeten Artikels ══
{
  const { useProductStore: ps } = await import('../../src/stores/productStore.ts');
  const { runProductUpdate } = await import('../../src/core/bridge/product-commands.ts');
  const art = (id: string): string => all(DB, 'SELECT brand, name, planned_sale_price, notes FROM products WHERE id = ?', [id]);
  const fpA = fp(A.inv); const vor = art('pA');
  const upd = (id: string, data: Record<string, unknown>): string => { const m = meldung(() => ps.getState().updateProduct(id, data as never)); reload(); return m; };
  const mName = upd('pA', { name: 'Submariner Neu' });
  const mMarke = upd('pA', { brand: 'Tudor' });
  ok(code(mName) === VAT_PERIOD_FILED && code(mMarke) === VAT_PERIOD_FILED && art('pA') === vor && fp(A.inv) === fpA,
    `11 Artikel von A (Q2 eingereicht): Name/Marke umbenennen abgewiesen, Stamm und Export unverändert — „${mName.split('|')[1]?.slice(0, 70)}…"`);
  const dur = await ps.getState().editProductTextDurably('pA', { name: 'Submariner Neu' } as never);
  ok(dur.status === 'blocked' && (dur as { errorCode?: string }).errorCode === VAT_PERIOD_FILED && /Brand and name appear/.test(String((dur as { message?: string }).message)) && art('pA') === vor,
    `11 …der durable Desktop-/Handy-Textweg: ebenso abgewiesen, mit lesbarer Meldung (${dur.status})`);
  const mFrei = upd('pA', { plannedSalePrice: 1999, notes: 'Box nachgeliefert' });
  const mGleich = upd('pA', { brand: 'Rolex', name: 'M pA' });
  ok(mFrei === '' && mGleich === '' && n(DB, "SELECT planned_sale_price FROM products WHERE id = 'pA'") === 1999 && fp(A.inv) === fpA,
    `11 …Preis/Notiz ändern und unveränderte Bezeichnung mitschicken: erlaubt, Export unverändert (${mFrei}|${mGleich})`);
  const mOffen = upd('pB', { name: 'Datejust' });
  ok(mOffen === '' && s(DB, "SELECT name FROM products WHERE id = 'pB'") === 'Datejust',
    `11 Artikel nur im offenen Q3 verkauft: umbenennen geht (${mOffen})`);
  const d = {
    db: DB as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction,
    rollback: posting.rollbackLedgerTransaction, durableSave: async () => { /* test */ }, now: () => NOW,
  };
  const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
  const ident = (x: string, op: string) => ({ commandId: ID(x), tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN', op, payloadKind: 'x', payloadHash: 'h' + x });
  const r = await runProductUpdate(d as never, ident('p1', 'products.update') as never, { id: 'pA', name: 'Submariner PC2' }) as { kind: string; code?: string; frozen?: boolean; message?: string };
  reload();
  ok(r.kind === 'rejected' && r.code === VAT_PERIOD_FILED && r.frozen === true && /Brand and name appear/.test(String(r.message)),
    `11 PC2 products.update Umbenennung: endgültig abgewiesen mit Meldung (${r.kind}:${r.code})`);
  ok(s(DB, "SELECT name FROM products WHERE id = 'pA'") === 'M pA' && /productVatLabelRefusal\(plan\.productId/.test(src('src/core/media/mobile-upload-wiring.ts')),
    '11 …Name bleibt „M pA"; der Handy-Galerieweg prüft dieselbe Regel');
}

// ══ 12/13) VAT-Übersicht — dieselbe Grundlage wie der NBR-Export ══
{
  const { financeFor } = await import('../../src/core/reports/analytics-snapshot.ts');
  const { localReadContext } = await import('../../src/core/data/read-context.ts');
  const { recordTaxPaymentInHouse, TAX_OVERPAYMENT } = await import('../../src/core/finance/money-house.ts') as unknown as {
    recordTaxPaymentInHouse: (raw: unknown, ctx: unknown) => unknown; TAX_OVERPAYMENT: string };
  type Q = { year: number; quarter: number; vat: number; netVat: number; paid: number; filedAt: string | null; basis: string; liveVat: number };
  type F = { quarterly: Q[]; vatPartial: { count: number; gross: number; open: number; pendingVat: number } };
  const fin = (): F => financeFor(localReadContext()) as unknown as F;
  const zeile = (y: number, q: number): Q | undefined => fin().quarterly.find((r) => r.year === y && r.quarter === q);
  /** Unabhängig nachgerechnet (alle Testzeilen VAT_10): Zeilen-VAT der FINAL-Rechnungen ohne Butterfly,
   *  deren Vollzahlung (spätestes Zahlungsdatum, sonst Rechnungsdatum) im Zeitraum liegt. */
  const exportVat = (von: string, bis: string): number => n(DB, `
    SELECT COALESCE(SUM(l.vat_amount), 0) FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
     WHERE i.branch_id = 'branch-main' AND i.status = 'FINAL' AND COALESCE(i.butterfly, 0) = 0 AND l.tax_scheme = 'VAT_10'
       AND COALESCE((SELECT MAX(received_at) FROM payments p WHERE p.invoice_id = i.id), i.issued_at) >= ?
       AND COALESCE((SELECT MAX(received_at) FROM payments p WHERE p.invoice_id = i.id), i.issued_at) < ?`, [von, bis]);

  // Juni-Rechnung, erst im Juli voll bezahlt → Q3 (vorher stand sie nach Rechnungsdatum in Q2).
  product(DB, 'pJ', 1); reload();
  const J = bezahlt('pJ', '2026-06-20', '2026-07-03T12:00:00.000Z');
  const jVat = n(DB, 'SELECT SUM(vat_amount) FROM invoice_lines WHERE invoice_id = ?', [J.inv]);
  const snapQ2 = JSON.parse(s(DB, 'SELECT snapshot_json FROM vat_filings WHERE year = 2026 AND quarter = 2'));
  const q3 = zeile(2026, 3); const q2 = zeile(2026, 2);
  ok(!!q3 && q3.basis === 'live' && Math.abs(q3.vat - exportVat('2026-07-01', '2026-10-01')) < 0.001 && jVat > 0,
    `13a Juni-Rechnung, im Juli voll bezahlt: steht in Q3 (Q3 ${q3?.vat.toFixed(3)} = Exportrechnung ${exportVat('2026-07-01', '2026-10-01').toFixed(3)}, J trägt ${jVat})`);
  ok(!!q2 && Math.abs(q2.vat - Number(snapQ2.totals?.vat)) < 0.001 && !snapQ2.invoices.some((r: { invoiceId: string }) => r.invoiceId === J.inv),
    `13a …und nicht in Q2 (Q2 ${q2?.vat.toFixed(3)})`);

  // Teilbezahlte Rechnung: getrennt, nicht im Betrag.
  const teil = JSON.parse(all(DB, "SELECT id FROM invoices WHERE status = 'PARTIAL' AND COALESCE(butterfly, 0) = 0"));
  const teilVat = n(DB, "SELECT COALESCE(SUM(l.vat_amount), 0) FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id WHERE i.status = 'PARTIAL' AND COALESCE(i.butterfly, 0) = 0");
  const p = fin().vatPartial;
  const summeQuartale = fin().quarterly.filter((r) => r.basis === 'live').reduce((s2, r) => s2 + r.vat, 0);
  const summeExport = exportVat('2000-01-01', '2100-01-01') - Number(snapQ2.totals?.vat ?? 0);
  ok(p.count === teil.length && p.count >= 1 && Math.abs(p.pendingVat - teilVat) < 0.001,
    `13b teilbezahlt: ${p.count} Rechnung(en) getrennt ausgewiesen, VAT bei Vollzahlung ${p.pendingVat.toFixed(3)}, offen ${p.open.toFixed(3)}`);
  ok(Math.abs(summeQuartale - summeExport) < 0.001,
    `13b …und in keinem Quartalsbetrag (Summe der offenen Quartale ${summeQuartale.toFixed(3)} = Exportrechnung ohne Q2 ${summeExport.toFixed(3)})`);

  // Eingereichtes Quartal: festgehaltene Zahlen, auch wenn die Datenbank (am Schutz vorbei) abweicht.
  ok(Number(snapQ2.totals?.vat) > 0 && snapQ2.totals.invoiceCount === snapQ2.invoices.length,
    `13c die Einreichung hält die Summen fest (VAT ${snapQ2.totals?.vat}, ${snapQ2.totals?.invoiceCount} Rechnung)`);
  const vorLine = n(DB, 'SELECT vat_amount FROM invoice_lines WHERE id = ?', [A.z]);
  DB.run('UPDATE invoice_lines SET vat_amount = vat_amount + 50 WHERE id = ?', [A.z]);
  const q2b = zeile(2026, 2);
  ok(!!q2b && q2b.basis === 'filed' && Math.abs(q2b.vat - Number(snapQ2.totals.vat)) < 0.001 && Math.abs(q2b.liveVat - (Number(snapQ2.totals.vat) + 50)) < 0.001,
    `13c eingereichtes Q2: zeigt weiter ${q2b?.vat.toFixed(3)} (festgehalten), die heutige Rechnung ${q2b?.liveVat.toFixed(3)} steht daneben`);
  DB.run('UPDATE invoice_lines SET vat_amount = ? WHERE id = ?', [vorLine, A.z]);
  ok(/data-vat-filed-differs/.test(src('src/pages/analytics/AnalyticsPage.tsx')), '13c …die Übersicht zeigt eine Abweichung sichtbar an');

  // Bezahltes Altquartal ohne Snapshot: keine erfundenen Zahlen, Abweichung sichtbar.
  DB.run("INSERT INTO tax_payments (id, branch_id, year, quarter, amount, source, paid_at, created_at) VALUES ('tp-2025q4','branch-main',2025,4,50,'bank',?,?)", [NOW, NOW]);
  const q4alt = zeile(2025, 4); const q1 = zeile(2026, 1);
  ok(!!q4alt && q4alt.basis === 'live' && q4alt.vat === 0 && q4alt.paid === 50 && !q4alt.filedAt,
    '13d bezahltes Altquartal 2025 Q4 ohne Rechnungen/Snapshot: sichtbar mit VAT 0 und bezahlt 50 — keine erfundenen Zahlen');
  ok(!!q1 && q1.basis === 'live' && Math.abs(q1.vat - exportVat('2026-01-01', '2026-04-01')) < 0.001 && q1.paid === 100,
    `13d Q1/2026 (bezahlt, kein Snapshot): heutige Exportrechnung ${q1?.vat.toFixed(3)}, bezahlt ${q1?.paid}`);
  ok(/data-vat-paid-differs/.test(src('src/pages/analytics/AnalyticsPage.tsx')), '13d …eine abweichende Zahlung wird angezeigt');
  DB.run("DELETE FROM tax_payments WHERE id = 'tp-2025q4'");

  // Geschäftsjahr ab April: weiter Kalenderquartale.
  DB.run("DELETE FROM settings WHERE branch_id = 'branch-main' AND key = 'finance.fiscal_year_start_month'");
  DB.run("INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main','finance.fiscal_year_start_month','4','finance',?)", [NOW]);
  const q3a = zeile(2026, 3);
  ok(!!q3a && Math.abs(q3a.vat - exportVat('2026-07-01', '2026-10-01')) < 0.001 && !!zeile(2026, 2)?.filedAt,
    `13e Geschäftsjahr ab April: Q3 bleibt Juli–September (${q3a?.vat.toFixed(3)}), Q2 trägt die Einreichung`);
  ok(/Jan–Mar', 'Apr–Jun', 'Jul–Sep', 'Oct–Dec'/.test(src('src/pages/analytics/AnalyticsPage.tsx')), '13e …Kalendermonate je Quartal beschriftet');
  DB.run("DELETE FROM settings WHERE branch_id = 'branch-main' AND key = 'finance.fiscal_year_start_month'");

  // „Mark paid": offen ist genau NET OWED der neuen Grundlage.
  const q3p = zeile(2026, 3)!;
  const offen = Math.round((q3p.netVat - q3p.paid) * 1000) / 1000;
  const ctx = { branchId: 'branch-main', userId: 'user-test', tenantId: 'tenant-1' };
  const vorPay = n(DB, 'SELECT COUNT(*) FROM tax_payments');
  const mZuviel = meldung(() => imHaus(() => recordTaxPaymentInHouse({ year: 2026, quarter: 3, amount: offen + 1, source: 'bank', paidAt: '2026-10-10' }, ctx)));
  ok(code(mZuviel) === TAX_OVERPAYMENT && n(DB, 'SELECT COUNT(*) FROM tax_payments') === vorPay,
    `13f „Mark paid" Q3: mehr als NET OWED (${offen.toFixed(3)}) der Exportgrundlage abgewiesen (${code(mZuviel)})`);
  ok(/vatQuarterState\(q\)/.test(src('src/pages/analytics/AnalyticsPage.tsx')) && /financeFor\(/.test(src('src/core/finance/money-house.ts')),
    '13f …Anzeige und Buchung lesen dieselbe Quartalszeile (financeFor → vatQuarterState)');
  ok(!/vat-quarter-overview|nbrMonthTotals/.test(src('src/core/ledger/posting.ts')) && /export function nbrMonthTotals/.test(src('src/core/tax/nbr-export.ts')),
    '13g Hauptbuch unberührt; die Übersicht liest die Summen aus dem Export (nbrMonthTotals), keine zweite Steuerlogik');
}

// ══ 14) Butterfly — die Export-Zugehörigkeit einer gemeldeten Rechnung bleibt ══
{
  const { setInvoiceButterflyInHouse } = await import('../../src/core/invoices/invoice-flag-house.ts');
  const { runSetButterfly } = await import('../../src/core/bridge/invoice-flag-commands.ts');
  const bf = (id: string): number => n(DB, 'SELECT COALESCE(butterfly, 0) FROM invoices WHERE id = ?', [id]);
  const setzen = (id: string, an: boolean): string => { const m = meldung(() => imHaus(() => setInvoiceButterflyInHouse(id, an, 'branch-main'))); reload(); return m; };

  const vorA = stand(A.inv); const fpA = fp(A.inv);
  const mA = setzen(A.inv, true);
  ok(code(mA) === VAT_PERIOD_FILED && bf(A.inv) === 0 && stand(A.inv) === vorA && fp(A.inv) === fpA,
    `14a eingereichtes Q2: Butterfly AN nähme A aus dem Export — abgewiesen, Marke bleibt aus (${code(mA)})`);
  const mD = setzen(D.inv, true);
  ok(code(mD) === VAT_PERIOD_FILED && bf(D.inv) === 0 && /already paid/.test(mD),
    `14b VAT-bezahltes Q1: Butterfly AN abgewiesen („…already paid…")`);

  // Eine Rechnung, die schon Butterfly war (nie gemeldet), in Q2 voll bezahlt: AUS brächte sie HINEIN.
  product(DB, 'pK', 1); reload();
  const K = bezahlt('pK', '2026-05-02', '2026-05-20T12:00:00.000Z');
  DB.run('UPDATE invoices SET butterfly = 1 WHERE id = ?', [K.inv]); reload();
  ok(vatFingerprint(K.inv) === null && vatFingerprint(K.inv, { butterfly: false })?.quarter === '2026-Q2',
    'SETUP K: Butterfly, in Q2 voll bezahlt — steht nicht im Export (kein Fingerabdruck)');
  const mK = setzen(K.inv, false);
  ok(code(mK) === VAT_PERIOD_FILED && bf(K.inv) === 1,
    `14c eingereichtes Q2: Butterfly AUS brächte K in den Export — abgewiesen, Marke bleibt an (${code(mK)})`);

  // Offenes Quartal: frei in beide Richtungen.
  const m1 = setzen(B.inv, true); const an = bf(B.inv);
  const m2 = setzen(B.inv, false);
  ok(m1 === '' && an === 1 && m2 === '' && bf(B.inv) === 0, `14d offenes Q3: Butterfly an und wieder aus — erlaubt (${m1}|${m2})`);

  // Der alte Store-Weg prüft dasselbe.
  const mU = meldung(() => imHaus(() => useInvoiceStore.getState().updateInvoice(A.inv, { butterfly: true } as never)));
  reload();
  ok(code(mU) === VAT_PERIOD_FILED && bf(A.inv) === 0, `14e updateInvoice({ butterfly }) an A: ebenso abgewiesen (${code(mU)})`);

  // PC2: endgültiges Nein.
  const d = {
    db: DB as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction,
    rollback: posting.rollbackLedgerTransaction, durableSave: async () => { /* test */ }, now: () => NOW,
  };
  const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
  const ident = (x: string, op: string) => ({ commandId: ID(x), tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN', op, payloadKind: 'x', payloadHash: 'h' + x });
  const rev = n(DB, 'SELECT revision FROM invoices WHERE id = ?', [A.inv]);
  const r = await runSetButterfly(d as never, ident('b1', 'invoices.set_butterfly') as never, { invoiceId: A.inv, expectedRevision: rev, butterfly: true }) as { kind: string; code?: string; frozen?: boolean };
  const revB = n(DB, 'SELECT revision FROM invoices WHERE id = ?', [B.inv]);
  const rOk = await runSetButterfly(d as never, ident('b2', 'invoices.set_butterfly') as never, { invoiceId: B.inv, expectedRevision: revB, butterfly: true }) as { kind: string };
  reload();
  ok(r.kind === 'rejected' && r.code === VAT_PERIOD_FILED && r.frozen === true && bf(A.inv) === 0 && rOk.kind === 'ok' && bf(B.inv) === 1,
    `14f PC2 invoices.set_butterfly: an A endgültig abgewiesen (${r.kind}:${r.code}), an B (offen) erlaubt (${rOk.kind})`);
  const snapQ2 = JSON.parse(s(DB, 'SELECT snapshot_json FROM vat_filings WHERE year = 2026 AND quarter = 2'));
  ok(!snapQ2.invoices.some((x: { invoiceId: string }) => x.invoiceId === K.inv), '14g …der Q2-Snapshot enthält die Butterfly-Rechnung K nicht (wie der Export)');
}

// ══ 15) v0.8.93 — eine NEUE Rechnung mit Datum in einem zugemachten Quartal (Primary und PC2) ══
{
  const { runInvoiceCreate } = await import('../../src/core/bridge/invoice-command.ts');
  product(DB, 'pN', 4); reload();
  /** Alles, was ein Anlegen hinterlässt: Rechnungen, Zeilen, Buchungen, Nummernzähler, Bestand. */
  const spur = (): string => S([n(DB, 'SELECT COUNT(*) FROM invoices'), n(DB, 'SELECT COUNT(*) FROM invoice_lines'),
    n(DB, 'SELECT COUNT(*) FROM ledger_entries'), all(DB, 'SELECT doc_type, next_number FROM document_sequences ORDER BY doc_type'),
    n(DB, "SELECT qty_remaining FROM stock_lots WHERE id = 'lot-pN'")]);
  /** Die Bücher und Meldungen der zugemachten Quartale (Q1 VAT bezahlt, Q2 eingereicht) — vorher wie nachher. */
  const zu = (): string => S([all(DB, `SELECT account, direction, ROUND(SUM(amount), 3), COUNT(*) FROM ledger_entries
      WHERE occurred_at < '2026-07-01' GROUP BY account, direction ORDER BY account, direction`),
    s(DB, 'SELECT snapshot_json FROM vat_filings WHERE year = 2026 AND quarter = 2'), fp(A.inv), fp(D.inv),
    all(DB, 'SELECT * FROM invoices WHERE id IN (?, ?) ORDER BY id', [A.inv, D.inv])]);
  const neu = (datum?: string): string => meldung(() => imHaus(() => useInvoiceStore.getState().createDirectInvoice(
    'cust-1', [{ ...LINE('pN', 1, 1000), lotId: 'lot-pN' }] as never, 'neu', datum)));
  const vorSpur = spur(); const vorZu = zu();
  const mQ2 = neu('2026-05-15'); reload();
  const mQ2iso = neu('2026-06-15T10:00:00.000Z'); reload();
  const mQ1 = neu('2026-02-01'); reload();
  ok(code(mQ2) === VAT_PERIOD_FILED && /Q2\/2026 is already filed/.test(mQ2) && code(mQ2iso) === VAT_PERIOD_FILED
    && code(mQ1) === VAT_PERIOD_FILED && /Q1\/2026 is already paid/.test(mQ1),
    `15 Primary: Rechnungsdatum im eingereichten Q2 und im VAT-bezahlten Q1 → abgewiesen — „${mQ2.split('|')[1]?.slice(0, 80)}…"`);
  ok(spur() === vorSpur && zu() === vorZu,
    '15 …keine Rechnung, keine Zeile, keine Buchung, keine Nummer verbraucht, Bestand unverändert; Q1/Q2 bitgleich');
  const mQ3 = neu('2026-08-15'); reload();
  const mHeute = neu(); reload();
  const neue = all(DB, "SELECT substr(issued_at, 1, 10) FROM invoices WHERE notes = 'neu' ORDER BY issued_at");
  ok(mQ3 === '' && mHeute === '' && n(DB, "SELECT COUNT(*) FROM invoices WHERE notes = 'neu'") === 2 && zu() === vorZu,
    `15 Primary: Rechnungsdatum im offenen Q3 und heute (offen) → angelegt, Q1/Q2 unverändert (${neue})`);

  // PC2 (invoices.create): dieselbe Hausfolge, ein endgültiges Nein — auch bei der Wiederholung.
  const d = {
    db: DB as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction,
    rollback: posting.rollbackLedgerTransaction, durableSave: async () => { /* test */ }, now: () => NOW,
  };
  const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-000000000000`;
  const ident = (x: string) => ({ commandId: ID(x), tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN', op: 'invoices.create', payloadKind: 'x', payloadHash: 'h' + x });
  const rumpf = (issuedDate: string) => ({ customerId: 'cust-1', issuedDate, lines: [{ productId: 'pN', lotId: 'lot-pN', quantity: 1, unitPrice: 1000, scheme: 'auto' }] });
  type R = { kind: string; code?: string; frozen?: boolean; replayed?: boolean; message?: string };
  const vorPc2 = spur();
  const r1 = await runInvoiceCreate(d as never, ident('f151') as never, rumpf('2026-04-20')) as R;
  reload();
  const r1b = await runInvoiceCreate(d as never, ident('f151') as never, rumpf('2026-04-20')) as R;
  reload();
  ok(r1.kind === 'rejected' && r1.code === VAT_PERIOD_FILED && r1.frozen === true && /already filed/.test(String(r1.message))
    && r1b.kind === 'rejected' && r1b.code === VAT_PERIOD_FILED && r1b.replayed === true,
    `15 PC2 invoices.create mit Datum im eingereichten Q2: endgültig abgewiesen, Wiederholung bekommt dasselbe Nein (${r1.kind}:${r1.code}/${r1b.replayed})`);
  ok(spur() === vorPc2 && zu() === vorZu, '15 …und hinterlässt nichts (keine Rechnung, Buchung, Nummer); Q1/Q2 bitgleich');
  const r2 = await runInvoiceCreate(d as never, ident('f152') as never, rumpf('2026-08-20')) as R;
  reload();
  ok(r2.kind === 'ok' && n(DB, "SELECT COUNT(*) FROM invoices WHERE substr(issued_at, 1, 10) = '2026-08-20'") === 1 && zu() === vorZu,
    `15 PC2 invoices.create mit Datum im offenen Q3: angelegt (${r2.kind})`);
}

console.log(`\nvat-period-lock: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
