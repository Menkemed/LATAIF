// ════════════════════════════════════════════════════════════════════════════
// v0.8.125 — Consignment Payout vereinfacht (Owner-Entscheidung Lösung A).
// Run: node test/v0125/consignment-payout-a.test.ts
//
// Bei fest vereinbartem Einlieferer-Betrag trägt der automatisch erzeugte Einkauf IMMER die vereinbarte Auszahlung, unabhängig vom
// Verkaufspreis; keine ConsignorLoss-Ausgabe mehr; der Verlust ist der negative Rohertrag (Wareneinsatz = Auszahlung).
//   §1 Record Sale Gewinn / Null / Verlust (Primary + PC2) · §2 VAT tatsächlich (Margin, VAT 10 %, Einkaufs-VAT) · §3 gemischt, zwei
//   Artikel eines Einlieferers, Teil- und Vollzahlung · §4 Rechnungsänderung (Preis, Nachlass, Entfernen) · §5 Storno, Rückgabe ·
//   §6 Alt-Fall wie SINV-58/CON-6 umstellen (Primary + PC2) · §7 bezahlt, Periodensperre, geänderte Alt-Zeile, Fernrumpf · §8 Quelltext
// Kopf und Hilfen wie test/p4/mixed-invoice-correction.test.ts.
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@tauri-apps/api/core') return { url: pathToFileURL(resolvePath(repo, 'test/bridge/_tauri-shim.ts')).href, shortCircuit: true };
    if (specifier === '@/core/db/database' || specifier === '../db/database.ts') return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    if ((specifier === './database' || specifier === '../db/database') && context.parentURL) return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    if (specifier === '../auth/auth' && context.parentURL && context.parentURL.includes('/db/helpers')) return { url: pathToFileURL(resolvePath(repo, 'test/sync/_auth-shim.ts')).href, shortCircuit: true };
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
  ['lataif_sync_url', 'http://127.0.0.1:9/sync'], ['lataif_sync_token', 'test-token'],
]);
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); }, removeItem: (k: string) => { store.delete(k); } };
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
const perms = await import('../../src/core/bridge/command-permissions.ts');
await import('../../src/core/bridge/read-commands.ts');
// Der echte invoice.paid-Handler (Artikel „sold" bei Vollzahlung) — registriert sich beim Laden.
await import('../../src/core/automation/automation-handlers.ts');
const cmd = await import('../../src/core/bridge/commercial-commands.ts');
const life = await import('../../src/core/bridge/lifecycle-commands.ts');
const { runInvoiceCreate } = await import('../../src/core/bridge/invoice-command.ts');
const { createInvoiceOnPrimary } = await import('../../src/core/invoices/invoice-create-house.ts');
const { toInvoiceLine } = await import('../../src/core/invoices/line-derivation.ts');
const mixedMod = await import('../../src/core/invoices/mixed-invoice.ts');
const finance = await import('../../src/core/consignment/consignment-finance.ts');
const conHouse = await import('../../src/core/consignment/consignment-finance-house.ts');
const { computeConsignmentSale } = await import('../../src/core/consignment/economics.ts');
const { useInvoiceStore } = await import('../../src/stores/invoiceStore.ts');
const { useProductStore } = await import('../../src/stores/productStore.ts');
const { useCustomerStore } = await import('../../src/stores/customerStore.ts');
const { useConsignmentStore } = await import('../../src/stores/consignmentStore.ts');
const { usePurchaseStore } = await import('../../src/stores/purchaseStore.ts');
const { useSupplierStore } = await import('../../src/stores/supplierStore.ts');
const { useExpenseStore } = await import('../../src/stores/expenseStore.ts');
const { useAuthStore } = await import('../../src/stores/authStore.ts');
const { todayIso } = await import('../../src/core/utils/business-date.ts');

type MixIn = import('../../src/core/invoices/mixed-invoice.ts').MixedInvoiceInput;
type Line = MixIn['ownLines'][number];

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const S = (v: unknown): string => JSON.stringify(v);
const NOW = '2026-11-07T10:00:00.000Z';
const HEUTE = todayIso();

interface Db { run(sql: string, p?: unknown[]): unknown; exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }> }
const one = (db: Db, sql: string, p: unknown[] = []): unknown => db.exec(sql, p)[0]?.values?.[0]?.[0];
const n = (db: Db, sql: string, p: unknown[] = []): number => Math.round(Number(one(db, sql, p) ?? 0) * 1000) / 1000;
const s = (db: Db, sql: string, p: unknown[] = []): string => String(one(db, sql, p) ?? '');
const all = (db: Db, sql: string, p: unknown[] = []): string => S(db.exec(sql, p)[0]?.values ?? []);

function realMigrations(): string[] {
  const dbSrc = src('src/core/db/database.ts');
  const a = dbSrc.indexOf('const migrations: string[] = ['); const b = dbSrc.indexOf('\n  ];', a);
  return [...dbSrc.slice(a, b).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
}
const MIGRATIONS = realMigrations();
function insert(db: Db, table: string, values: Record<string, unknown>): void {
  const cols = db.exec(`PRAGMA table_info(${table})`)[0].values.map((v) => ({ name: String(v[1]), type: String(v[2] ?? ''), notnull: Number(v[3]) === 1, dflt: v[4], pk: Number(v[5]) > 0 }));
  const data: Record<string, unknown> = { ...values };
  for (const c of cols) { if (!c.notnull || c.dflt !== null || c.pk || data[c.name] !== undefined) continue; data[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : (/_at$|date/i.test(c.name) ? NOW : ''); }
  const names = Object.keys(data).filter((k) => cols.some((c) => c.name === k));
  db.run(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map((k) => data[k]));
}
function reload(): void {
  useProductStore.getState().loadProducts(); useCustomerStore.getState().loadCustomers(); useInvoiceStore.getState().loadInvoices();
  useConsignmentStore.getState().loadConsignments(); usePurchaseStore.getState().loadPurchases(); useSupplierStore.getState().loadSuppliers();
  useExpenseStore.getState().loadExpenses();
}
function sitzung(role: string): void { useAuthStore.setState({ session: { userId: 'user-test', branchId: 'branch-main', role } as never }); }
function freshDb(): Db {
  resetDurabilityStateForTest(); resetTransactionHealthForTest();
  const db = new SQL.Database() as unknown as Db;
  db.run(src('src/core/db/schema.sql'));
  for (const st of MIGRATIONS) { try { db.run(st); } catch { /* da */ } }
  for (const st of A1_UPGRADE_SQL) { try { db.run(st); } catch { /* da */ } }
  db.run(COMMAND_LEDGER_DDL); db.run(COMMAND_LEDGER_INDEX); db.run(SKU_SEQUENCES_DDL);
  db.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
  db.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-w','branch-main','Watch','w','#000',?,?)", [NOW, NOW]);
  for (const [id, first] of [['cust-1', 'Ali'], ['cust-2', 'Nora'], ['cust-3', 'Sara']]) {
    db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
      VALUES (?,'branch-main',?,'Hassan','BH','en',0,'[]','collector','active',?,?)`, [id, first, NOW, NOW]);
  }
  insert(db, 'suppliers', { id: 'sup-1', branch_id: 'branch-main', name: 'Händler', created_at: NOW, updated_at: NOW });
  applyMediaSchema(db as never); setTestDatabase(db as never); installWriteGuard(db as never); reload(); tauriState.reset();
  sitzung('ADMIN');
  return db;
}
function imHaus<T>(fn: () => T): T { posting.beginLedgerTransaction(); try { const o = fn(); posting.commitLedgerTransaction(); return o; } catch (e) { posting.rollbackLedgerTransaction(); throw e; } }
const deps = (db: Db) => ({ db: db as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction, rollback: posting.rollbackLedgerTransaction,
  durableSave: async () => { /* test */ }, now: () => NOW });
let seq = 0;
const ident = (op: string, role = 'ADMIN', x?: string) => {
  const k = x ?? String(++seq).padStart(4, '0');
  return { commandId: `0000${k}-0000-4000-8000-000000000000`, tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-pc2', role, op, payloadHash: `h${k}` };
};
interface Ausgang { ok: boolean; code: string; value: Record<string, unknown>; replayed: boolean }
async function fern(p: () => Promise<unknown>): Promise<Ausgang> {
  try {
    const o = await p() as { kind: string; code?: string; value?: Record<string, unknown>; replayed?: boolean };
    return o.kind === 'ok' ? { ok: true, code: '', value: o.value ?? {}, replayed: o.replayed === true } : { ok: false, code: o.code ?? '?', value: {}, replayed: false };
  } catch (e) { return { ok: false, code: String((e as { code?: unknown }).code ?? 'THROWN:' + String(e)), value: {}, replayed: false }; }
}
async function primary(p: () => unknown): Promise<Ausgang> {
  try { return { ok: true, code: '', value: (await p() ?? {}) as Record<string, unknown>, replayed: false }; }
  catch (e) { return { ok: false, code: String((e as { code?: unknown }).code ?? 'THROWN:' + String(e)), value: {}, replayed: false }; }
}

// ── Die Welt: zwei eigene Artikel mit Einkauf, drei Kommissionen von zwei Einlieferern, ein Käufer ─────────────
function artikel(db: Db, id: string, name: string, scheme: string): void {
  db.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition, scope_of_delivery, purchase_price, purchase_currency,
      planned_sale_price, stock_status, tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
    VALUES (?,'branch-main','cat-w','Rolex',?,?,0,'Pre-Owned','[]',0,'BHD',1500,'in_stock',?,0,'[]','{}','OWN',?,?)`, [id, name, 'SKU-' + id, scheme, NOW, NOW]);
}
function einkauf(pid: string, menge: number, preis: number, vat10: boolean): void {
  imHaus(() => usePurchaseStore.getState().createPurchase({
    supplierId: 'sup-1', lines: [{ productId: pid, quantity: menge, unitPrice: preis, taxScheme: vat10 ? 'VAT_10' as const : 'ZERO' as const, vatRate: vat10 ? 10 : 0 }],
  }));
  reload();
}
async function kommission(db: Db, consignorId: string, name: string, payout: Record<string, unknown>): Promise<string> {
  const c = await fern(() => cmd.runConsignmentCreate(deps(db), ident('consignments.create') as never, {
    consignorId, product: { brand: 'Patek', name, categoryId: 'cat-w' }, agreedPrice: 1000, payout,
  }));
  if (!c.ok) throw new Error('setup consignment: ' + c.code);
  reload();
  return String(c.value.consignmentId ?? '');
}
const PCT = { model: 'percent', commissionRate: 20 };
const FIX = { model: 'consignor_fixed' };
interface Welt { db: Db; k1: string; k2: string; k3: string }
async function welt(): Promise<Welt> {
  const db = freshDb();
  artikel(db, 'own-1', 'Datejust eigen', 'MARGIN'); einkauf('own-1', 1, 2000, false);
  artikel(db, 'own-2', 'Goldkette eigen', 'VAT_10'); einkauf('own-2', 2, 550, true);
  const k1 = await kommission(db, 'cust-1', 'Nautilus', PCT);
  const k2 = await kommission(db, 'cust-1', 'Aquanaut', PCT);
  const k3 = await kommission(db, 'cust-3', 'Calatrava', FIX);
  return { db, k1, k2, k3 };
}
const losVon = (db: Db, pid: string): string => s(db, "SELECT id FROM stock_lots WHERE product_id = ? AND qty_remaining > 0 ORDER BY acquired_at, id LIMIT 1", [pid]);
/** Die eigene Zeile so, wie die Maske am Primary sie baut (Los, Einstand des Loses, Steuerart). */
function eigeneZeile(db: Db, pid: string, scheme: 'VAT_10' | 'ZERO' | 'MARGIN', net: number, qty = 1): Line {
  const lot = losVon(db, pid);
  return toInvoiceLine({ productId: pid, lotId: lot, quantity: qty, unitPrice: net, costBasis: n(db, 'SELECT unit_cost FROM stock_lots WHERE id = ?', [lot]), scheme: scheme }) as Line;
}
/** Dieselbe Zeile als ABSICHT, wie die Maske am zweiten Rechner sie schickt. */
function eigeneAbsicht(db: Db, pid: string, scheme: string, net: number, qty = 1): Record<string, unknown> {
  return { productId: pid, lotId: losVon(db, pid), quantity: qty, unitPrice: net, scheme };
}
const conRev = (db: Db, id: string): number => n(db, 'SELECT revision FROM consignments WHERE id = ?', [id]);
type Item = MixIn['items'][number];
function standardItems(w: Welt): Item[] {
  return [
    { consignmentId: w.k1, salePrice: 1200, acknowledgeShortfall: false, taxScheme: 'MARGIN', consignorTaxScheme: 'ZERO' },
    { consignmentId: w.k2, salePrice: 1100, acknowledgeShortfall: false, taxScheme: 'VAT_10', consignorTaxScheme: 'ZERO' },
    { consignmentId: w.k3, salePrice: 1050, acknowledgeShortfall: false, taxScheme: 'ZERO', consignorTaxScheme: 'VAT_10' },
  ];
}
interface Opt { items?: Item[]; payments?: MixIn['payments']; issuedDate?: string; notes?: string; staffId?: string; ownLines?: 'std' | 'none'; customerId?: string }
function amPrimary(w: Welt, o: Opt = {}): Promise<Ausgang> {
  setTestDatabase(w.db as never); reload();
  const ownLines = o.ownLines === 'none' ? [] : [eigeneZeile(w.db, 'own-1', 'MARGIN', 2500), eigeneZeile(w.db, 'own-2', 'VAT_10', 600)];
  return primary(() => conHouse.createMixedInvoiceOnPrimary({
    customerId: o.customerId ?? 'cust-2', ownLines, items: o.items ?? standardItems(w), issuedDate: o.issuedDate ?? HEUTE,
    notes: o.notes ?? 'Lieferung Freitag', ...(o.staffId ? { staffId: o.staffId } : {}), specialMark: false, ...(o.payments ? { payments: o.payments } : {}),
  }));
}
function rumpf(w: Welt, o: Opt = {}): Record<string, unknown> {
  const ownLines = o.ownLines === 'none' ? [] : [eigeneAbsicht(w.db, 'own-1', 'MARGIN', 2500), eigeneAbsicht(w.db, 'own-2', 'VAT_10', 600)];
  const items = o.items ?? standardItems(w);
  return mixedMod.mixedInvoiceBody({
    customerId: o.customerId ?? 'cust-2', items, issuedDate: o.issuedDate ?? HEUTE, notes: o.notes ?? 'Lieferung Freitag',
    ...(o.staffId ? { staffId: o.staffId } : {}), specialMark: false, ...(o.payments ? { payments: o.payments } : {}),
  }, ownLines, Object.fromEntries(items.map((it) => [it.consignmentId, conRev(w.db, it.consignmentId)])));
}
function amPC2(w: Welt, o: Opt = {}, role = 'ADMIN', x?: string): Promise<Ausgang> {
  setTestDatabase(w.db as never); reload();
  return fern(() => life.runRecordSale(deps(w.db), ident('consignments.record_sale', role, x) as never, rumpf(w, o)));
}
const zaehler = (db: Db): string => S([n(db, 'SELECT COUNT(*) FROM invoices'), n(db, 'SELECT COUNT(*) FROM invoice_lines'), n(db, 'SELECT COUNT(*) FROM purchases'),
  n(db, 'SELECT COUNT(*) FROM expenses'), n(db, 'SELECT COUNT(*) FROM ledger_entries'), n(db, 'SELECT COUNT(*) FROM payments'),
  all(db, 'SELECT status FROM consignments ORDER BY consignment_number'), all(db, 'SELECT product_id, qty_remaining FROM stock_lots ORDER BY product_id, id'),
  n(db, "SELECT COUNT(*) FROM audit_log WHERE field_name = 'mixed_invoice'")]);

// Was eine Rechnung fachlich ist — ohne Kennungen, Zeitstempel und Nummern (Primary und PC2 vergleichbar).
function bild(db: Db, invoiceId: string): Record<string, unknown> {
  const name = (pid: unknown): string => s(db, 'SELECT name FROM products WHERE id = ?', [pid]);
  const kopf = db.exec('SELECT customer_id, status, ROUND(net_amount,3), ROUND(vat_amount,3), ROUND(gross_amount,3), ROUND(paid_amount,3), tax_scheme_snapshot, notes, staff_id FROM invoices WHERE id = ?', [invoiceId])[0]?.values?.[0] ?? [];
  const zeilen = (db.exec(`SELECT product_id, quantity, ROUND(unit_price,3), ROUND(purchase_price_snapshot,3), tax_scheme, ROUND(vat_amount,3), ROUND(line_total,3), lot_id IS NOT NULL
      FROM invoice_lines WHERE invoice_id = ? ORDER BY position, rowid`, [invoiceId])[0]?.values ?? []).map((r) => [name(r[0]), ...r.slice(1)]);
  const einkaeufe = (db.exec(`SELECT p.supplier_id, ROUND(p.total_amount,3), ROUND(p.remaining_amount,3), p.status, p.purchase_date FROM purchases p
      WHERE p.supplier_id != 'sup-1' ORDER BY p.total_amount`)[0]?.values ?? []).map((r) => [s(db, 'SELECT name FROM suppliers WHERE id = ?', [r[0]]), ...r.slice(1)]);
  const elines = (db.exec(`SELECT pl.product_id, ROUND(pl.unit_price,3), pl.tax_scheme, ROUND(pl.vat_amount,3), ROUND(pl.line_total,3) FROM purchase_lines pl
      JOIN purchases p ON p.id = pl.purchase_id WHERE p.supplier_id != 'sup-1' ORDER BY pl.line_total, pl.product_id`)[0]?.values ?? []).map((r) => [name(r[0]), ...r.slice(1)]);
  const kons = (db.exec(`SELECT product_id, status, ROUND(sale_price,3), ROUND(commission_amount,3), ROUND(payout_amount,3), buyer_id, invoice_id = ? FROM consignments ORDER BY consignment_number`, [invoiceId])[0]?.values ?? [])
    .map((r) => [name(r[0]), ...r.slice(1)]);
  const konten = all(db, `SELECT account, ROUND(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE -amount END), 3) AS net FROM ledger_entries GROUP BY account HAVING ABS(net) > 0.0005 ORDER BY account`);
  const bestand = all(db, "SELECT p.name, p.quantity, p.stock_status FROM products p ORDER BY p.name");
  return { kopf, zeilen, einkaeufe, elines, kons, konten, bestand };
}
function balanced(db: Db): boolean {
  const t = db.exec(`SELECT transaction_id, SUM(CASE WHEN direction = 'DEBIT' THEN CAST(ROUND(amount * 1000) AS INTEGER) ELSE 0 END),
      SUM(CASE WHEN direction = 'CREDIT' THEN CAST(ROUND(amount * 1000) AS INTEGER) ELSE 0 END) FROM ledger_entries GROUP BY transaction_id`)[0]?.values ?? [];
  return t.length > 0 && t.every((r) => Number(r[1]) === Number(r[2]));
}
/** Lager im Hauptbuch == Wert der aktiven Lose; AP == offene Einkäufe + offene Ausgaben; AR == offene Rechnungen; ausgeglichen. */
function abgleich(db: Db): string[] {
  const k = Object.fromEntries((db.exec(`SELECT account, ROUND(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE -amount END), 3) FROM ledger_entries GROUP BY account`)[0]?.values ?? [])
    .map((r) => [String(r[0]), Number(r[1])]));
  const lose = n(db, "SELECT COALESCE(ROUND(SUM(qty_remaining * unit_cost), 3), 0) FROM stock_lots WHERE status = 'ACTIVE'");
  const ap = n(db, `SELECT ROUND(COALESCE((SELECT SUM(remaining_amount) FROM purchases WHERE status NOT IN ('CANCELLED','DRAFT')), 0)
    + COALESCE((SELECT SUM(amount - paid_amount) FROM expenses WHERE status != 'CANCELLED' AND supplier_id IS NOT NULL), 0), 3)`);
  const ar = n(db, "SELECT COALESCE(ROUND(SUM(gross_amount - paid_amount), 3), 0) FROM invoices WHERE status != 'CANCELLED'");
  const out: string[] = [];
  if (!balanced(db)) out.push('unbalanced');
  if (Math.abs((k.INVENTORY ?? 0) - lose) > 0.005) out.push(`INVENTORY ${k.INVENTORY ?? 0} vs lots ${lose}`);
  if (Math.abs(-(k.ACCOUNTS_PAYABLE ?? 0) - ap) > 0.005) out.push(`AP ${-(k.ACCOUNTS_PAYABLE ?? 0)} vs domain ${ap}`);
  if (Math.abs((k.ACCOUNTS_RECEIVABLE ?? 0) - ar) > 0.005) out.push(`AR ${k.ACCOUNTS_RECEIVABLE ?? 0} vs invoices ${ar}`);
  return out;
}
const invVon = (r: Ausgang): string => String(r.value.invoiceId ?? '');


// ════════════════════════════════════════════════════════════════════════════
// v0.8.125 — Consignment Payout Lösung A
// ════════════════════════════════════════════════════════════════════════════
const korr = await import('../../src/core/invoices/mixed-invoice-correction.ts');
const invLife = await import('../../src/core/bridge/invoice-lifecycle-commands.ts');
const { recordPurchasePaymentInHouse, recordExpensePaymentInHouse } = await import('../../src/core/payables/payables-house.ts');
const { cancelConsignmentSaleInHouse, returnConsignmentAfterSaleInHouse, localConsignmentActor } = await import('../../src/core/consignment/consignment-reversal-house.ts');
const { creditNoteReceivableCancel } = await import('../../src/core/invoices/edit-lines.ts');
const { vatEngine } = await import('../../src/core/tax/vat-engine.ts');
// Die Verkaufsfolge von v0.8.124 (unverändert aus 93c1e743): nur, um Alt-Fälle (Einkauf = Verkaufspreis + Verlust-Ausgabe) echt anzulegen.
const legacy = await import('./_legacy0124/consignmentStore.ts');
type Korr = import('../../src/core/invoices/mixed-invoice.ts').MixedCorrectionItem;
type KorrIn = import('../../src/core/invoices/mixed-invoice-correction.ts').MixedInvoiceCorrectionInput;
const ctxH = { branchId: 'branch-main', userId: 'user-test', now: NOW };

const konsProdukte = (db: Db, inv: string): string[] => (db.exec('SELECT product_id FROM consignments WHERE invoice_id = ?', [inv])[0]?.values ?? []).map((r) => String(r[0]));
function eigeneEdit(db: Db, inv: string): KorrIn['ownLines'] {
  const kp = new Set(konsProdukte(db, inv));
  return (db.exec(`SELECT id, product_id, lot_id, quantity, unit_price, purchase_price_snapshot, tax_scheme, vat_rate, vat_amount, line_total
      FROM invoice_lines WHERE invoice_id = ? ORDER BY position`, [inv])[0]?.values ?? [])
    .filter((r) => !kp.has(String(r[1])))
    .map((r) => ({ lineId: String(r[0]), productId: String(r[1]), lotId: String(r[2] ?? '') || undefined, quantity: Number(r[3]),
      unitPrice: Number(r[4]), purchasePrice: Number(r[5]), taxScheme: String(r[6]), vatRate: Number(r[7]), vatAmount: Number(r[8]), lineTotal: Number(r[9]) }));
}
function kommIst(db: Db, inv: string): Korr[] {
  return (db.exec(`SELECT c.id, il.line_total, il.tax_scheme FROM consignments c JOIN invoice_lines il ON il.invoice_id = c.invoice_id AND il.product_id = c.product_id
      WHERE c.invoice_id = ? ORDER BY il.position`, [inv])[0]?.values ?? [])
    .map((r) => ({ consignmentId: String(r[0]), salePrice: Math.round(Number(r[1]) * 1000) / 1000, taxScheme: String(r[2]) as Korr['taxScheme'] }));
}
function revisionen(db: Db, inv: string): { consignmentRevisions: Record<string, number>; purchaseRevisions: Record<string, number> } {
  const cids = (db.exec('SELECT id FROM consignments WHERE invoice_id = ?', [inv])[0]?.values ?? []).map((r) => String(r[0]));
  return {
    consignmentRevisions: Object.fromEntries(cids.map((id) => [id, conRev(db, id)])),
    purchaseRevisions: Object.fromEntries((db.exec("SELECT id, revision FROM purchases WHERE supplier_id != 'sup-1'")[0]?.values ?? []).map((r) => [String(r[0]), Number(r[1])])),
  };
}
interface KOpt { items?: (ist: Korr[]) => Korr[]; migrate?: string[]; lossOverpay?: Record<string, 'credit' | 'refund'>; notes?: string; issuedAt?: string; reason?: string }
function korrekturTeil(db: Db, inv: string, o: KOpt) {
  const ist = kommIst(db, inv);
  return {
    items: o.items ? o.items(ist) : ist, ...revisionen(db, inv),
    ...(o.lossOverpay ? { lossOverpay: o.lossOverpay } : {}),
    ...(o.migrate ? { migrateConsignorLoss: o.migrate } : {}),
  };
}
const invRev = (db: Db, inv: string): number => n(db, 'SELECT revision FROM invoices WHERE id = ?', [inv]);
function korrPrimary(w: Welt, inv: string, o: KOpt = {}): Promise<Ausgang> {
  setTestDatabase(w.db as never); reload();
  return primary(() => korr.correctMixedInvoiceOnPrimary({
    invoiceId: inv, expectedRevision: invRev(w.db, inv), reason: o.reason ?? 'Regel v0.8.125', ownLines: eigeneEdit(w.db, inv),
    ...(o.notes !== undefined ? { notes: o.notes } : {}), ...(o.issuedAt ? { issuedAt: o.issuedAt } : {}),
    consignment: korrekturTeil(w.db, inv, o),
  }));
}
function korrRumpf(w: Welt, inv: string, o: KOpt = {}, roh?: (b: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> {
  const kopf = w.db.exec('SELECT customer_id FROM invoices WHERE id = ?', [inv])[0]?.values?.[0] ?? [];
  const teil = mixedMod.mixedCorrectionBody(korrekturTeil(w.db, inv, o));
  return {
    id: inv, expectedRevision: invRev(w.db, inv), reason: o.reason ?? 'Regel v0.8.125', customerId: String(kopf[0]),
    lines: eigeneEdit(w.db, inv).map((l) => ({ lineId: l.lineId, productId: l.productId, lotId: l.lotId ?? null, quantity: l.quantity, unitPrice: l.unitPrice, scheme: l.taxScheme })),
    ...(o.notes !== undefined ? { notes: o.notes } : {}),
    consignment: roh ? roh(teil) : teil,
  };
}
function korrPC2(w: Welt, inv: string, o: KOpt = {}, role = 'ADMIN', roh?: (b: Record<string, unknown>) => Record<string, unknown>): Promise<Ausgang> {
  setTestDatabase(w.db as never); reload();
  return fern(() => invLife.runInvoiceUpdate(deps(w.db), ident('invoices.update', role) as never, korrRumpf(w, inv, o, roh)));
}
/** AP (Hauptbuch) == offene Einkäufe + offene Ausgaben; AR == offene Rechnungen − Gutschriften; Lager == Lose; ausgeglichen. */
function abgleichA(db: Db): string[] {
  const out = abgleich(db).filter((x) => !x.startsWith('AR '));
  const arLedger = n(db, "SELECT COALESCE(ROUND(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE -amount END), 3), 0) FROM ledger_entries WHERE account = 'ACCOUNTS_RECEIVABLE'");
  const offen = (db.exec("SELECT id, gross_amount - paid_amount FROM invoices WHERE status != 'CANCELLED'")[0]?.values ?? [])
    .reduce((x, r) => x + Number(r[1]) - creditNoteReceivableCancel(String(r[0])), 0);
  if (Math.abs(arLedger - offen) > 0.005) out.push(`AR ${arLedger} vs invoices ${offen}`);
  return out;
}
const BILANZ = ['CASH', 'BANK', 'CARD_CLEARING', 'BENEFIT', 'ACCOUNTS_RECEIVABLE', 'ACCOUNTS_PAYABLE', 'INVENTORY', 'VAT_OUTPUT', 'VAT_INPUT', 'MARGIN_VAT',
  'SUPPLIER_CREDIT', 'CUSTOMER_CREDIT', 'CUSTOMER_DEPOSITS', 'GOLD_CREDIT_CLEARING'];
/** Ergebnis (Gewinn) aus dem Hauptbuch: −Σ(Soll−Haben) aller Erfolgskonten. */
const gewinn = (db: Db): number => -n(db, `SELECT COALESCE(ROUND(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE -amount END), 3), 0) FROM ledger_entries
  WHERE account NOT IN (${BILANZ.map((b) => `'${b}'`).join(',')})`);
const konto = (db: Db, acc: string): number => n(db, `SELECT COALESCE(ROUND(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE -amount END), 3), 0) FROM ledger_entries WHERE account = ?`, [acc]);
const einkaufDer = (db: Db, cid: string): string => s(db, `SELECT p.id FROM purchases p WHERE p.status != 'CANCELLED'
  AND (p.source_consignment_id = ? OR EXISTS (SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.source_consignment_id = ?)) ORDER BY p.created_at LIMIT 1`, [cid, cid]);
/** Was dem Einlieferer einer Kommission insgesamt zusteht: offene Einkaufszeile(n) + offene ConsignorLoss-Ausgaben. */
const schuld = (db: Db, cid: string): number => n(db, `SELECT ROUND(COALESCE((SELECT SUM(p.remaining_amount) FROM purchases p WHERE p.status NOT IN ('CANCELLED','DRAFT')
    AND (p.source_consignment_id = ? OR EXISTS (SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.source_consignment_id = ?))), 0)
  + COALESCE((SELECT SUM(amount - paid_amount) FROM expenses WHERE category = 'ConsignorLoss' AND status != 'CANCELLED' AND related_entity_id = ?), 0), 3)`, [cid, cid, cid]);
const EIGEN_VORSTEUER = 100;   // die eigene Goldkette der Welt: 2 × 550 inkl. VAT 10 %
const verluste = (db: Db): number => n(db, "SELECT COUNT(*) FROM expenses WHERE category = 'ConsignorLoss'");
const zeileVon = (db: Db, inv: string, cid: string): string => all(db, `SELECT ROUND(il.purchase_price_snapshot,3), ROUND(il.line_total,3), il.tax_scheme, ROUND(il.vat_amount,3)
  FROM invoice_lines il JOIN consignments c ON c.product_id = il.product_id WHERE il.invoice_id = ? AND c.id = ?`, [inv, cid]);
const losVonKon = (db: Db, cid: string): number => n(db, `SELECT sl.unit_cost FROM stock_lots sl JOIN consignments c ON c.product_id = sl.product_id
  WHERE c.id = ? AND sl.status != 'CANCELLED' ORDER BY sl.created_at DESC LIMIT 1`, [cid]);
async function kommFix(db: Db, consignorId: string, name: string, agreed: number): Promise<string> {
  const c = await fern(() => cmd.runConsignmentCreate(deps(db), ident('consignments.create') as never, {
    consignorId, product: { brand: 'Cartier', name, categoryId: 'cat-w' }, agreedPrice: agreed, payout: { model: 'consignor_fixed' },
  }));
  if (!c.ok) throw new Error('setup consignment: ' + c.code);
  reload();
  return String(c.value.consignmentId ?? '');
}
type ItemA = MixIn['items'][number];
const it = (cid: string, preis: number, scheme: 'MARGIN' | 'VAT_10' | 'ZERO' = 'ZERO', vat: 'ZERO' | 'VAT_10' = 'ZERO', ack = true): ItemA =>
  ({ consignmentId: cid, salePrice: preis, acknowledgeShortfall: ack, taxScheme: scheme, consignorTaxScheme: vat });
/** Der Alt-Verkauf (v0.8.124): Einkauf = Verkaufspreis, Verlust-Ausgabe = Rest — wie SINV-2026-000058 / CON-2026-00006. */
function altVerkauf(w: Welt, items: ItemA[], own = true, datum = HEUTE): string {
  setTestDatabase(w.db as never); reload();
  legacy.useConsignmentStore.getState().loadConsignments();
  const r = imHaus(() => legacy.useConsignmentStore.getState().recordSales({
    items: items.map((x) => ({ consignmentId: x.consignmentId, salePrice: x.salePrice, acknowledgeShortfall: x.acknowledgeShortfall, taxScheme: x.taxScheme, consignorTaxScheme: x.consignorTaxScheme })),
    buyerId: 'cust-2', saleDate: datum,
    ...(own ? { mixed: { ownLines: [eigeneZeile(w.db, 'own-1', 'MARGIN', 2500), eigeneZeile(w.db, 'own-2', 'VAT_10', 600)] as never } } : {}),
  } as never));
  reload();
  return String((r as { invoiceId: string }).invoiceId);
}

// ══ §1 Record Sale: Gewinn, Nullmarge, Verlust (Primary und PC2 gleich) ══════════════════════════════════════
for (const [preis, gewinnErwartet] of [[1500, 500], [1000, 0], [700, -300]] as const) {
  const bilder: string[] = [];
  for (const weg of ['primary', 'pc2'] as const) {
    const w = await welt();
    const before = verluste(w.db);
    const items = [it(w.k3, preis)];
    if (preis < 1000) {
      const ohne = weg === 'primary' ? await amPrimary(w, { items: [it(w.k3, preis, 'ZERO', 'ZERO', false)], ownLines: 'none' })
        : await amPC2(w, { items: [it(w.k3, preis, 'ZERO', 'ZERO', false)], ownLines: 'none' });
      ok(!ohne.ok && n(w.db, 'SELECT COUNT(*) FROM invoices') === 0, `§1 ${weg} ${preis}: unter dem Boden ohne Bestätigung ⇒ Nein, nichts geschrieben (${ohne.code})`);
    }
    const r = weg === 'primary' ? await amPrimary(w, { items, ownLines: 'none' }) : await amPC2(w, { items, ownLines: 'none' });
    const inv = invVon(r);
    const pid = einkaufDer(w.db, w.k3);
    ok(r.ok && n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 1000 && verluste(w.db) === before,
      `§1 ${weg} Agreed 1.000 / verkauft ${preis}: Einkauf 1.000, keine ConsignorLoss-Ausgabe (${r.code || 'ok'} Einkauf ${n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid])})`);
    ok(zeileVon(w.db, inv, w.k3) === S([[1000, preis, 'ZERO', 0]]) && losVonKon(w.db, w.k3) === 1000,
      `§1 ${weg} ${preis}: Wareneinsatz der Zeile = Los = 1.000 (${zeileVon(w.db, inv, w.k3)})`);
    const cogs = konto(w.db, 'COGS'), rev = -konto(w.db, 'REVENUE');
    ok(Math.abs(rev - cogs - gewinnErwartet) < 0.0005 && n(w.db, 'SELECT commission_amount FROM consignments WHERE id = ?', [w.k3]) === gewinnErwartet
      && n(w.db, 'SELECT payout_amount FROM consignments WHERE id = ?', [w.k3]) === 1000,
      `§1 ${weg} ${preis}: Rohertrag ${gewinnErwartet} (Umsatz ${rev} − Wareneinsatz ${cogs}), Kommission ${gewinnErwartet}, Auszahlung 1.000`);
    ok(n(w.db, 'SELECT remaining_amount FROM purchases WHERE id = ?', [pid]) === 1000 && schuld(w.db, w.k3) === 1000 && abgleichA(w.db).length === 0,
      `§1 ${weg} ${preis}: Verbindlichkeit 1.000 ganz am Einkauf, Hauptbuch abgestimmt (${abgleichA(w.db).join('; ')})`);
    bilder.push(S(bild(w.db, inv)));
  }
  ok(bilder[0] === bilder[1], `§1 ${preis}: Primary und PC2 buchen dasselbe`);
}

// ══ §2 VAT tatsächlich: Margin, VAT 10 % auf dem Verkauf, VAT 10 % beim Einlieferer-Einkauf ══════════════════════
{
  // Margin mit Verlust: Einstand 1.000 > Preis 700 ⇒ Marge negativ ⇒ Margen-VAT 0 (vorher: Einstand 700 ⇒ Marge 0 ⇒ ebenfalls 0).
  const w = await welt();
  const r = await amPrimary(w, { items: [it(w.k3, 700, 'MARGIN')], ownLines: 'none' });
  const inv = invVon(r);
  ok(r.ok && zeileVon(w.db, inv, w.k3) === S([[1000, 700, 'MARGIN', 0]]) && konto(w.db, 'MARGIN_VAT') === 0,
    `§2 Margin 700 unter Agreed 1.000: Margen-VAT 0 (negative Marge), Wareneinsatz 1.000 (${zeileVon(w.db, inv, w.k3)})`);
  // Margin mit Gewinn: unverändert (1.500 − 1.000) / 11.
  const w2 = await welt();
  const r2 = await amPrimary(w2, { items: [it(w2.k3, 1500, 'MARGIN')], ownLines: 'none' });
  ok(r2.ok && zeileVon(w2.db, invVon(r2), w2.k3) === S([[1000, 1500, 'MARGIN', 45.455]]),
    `§2 Margin 1.500: Margen-VAT 45,455 wie bisher (${zeileVon(w2.db, invVon(r2), w2.k3)})`);
  // VAT 10 % auf dem Verkauf: die VAT hängt nur am Verkaufspreis (700/11 = 63,636), mit und ohne Verlust gleich.
  const w3 = await welt();
  const r3 = await amPrimary(w3, { items: [it(w3.k3, 700, 'VAT_10')], ownLines: 'none' });
  ok(r3.ok && zeileVon(w3.db, invVon(r3), w3.k3) === S([[1000, 700, 'VAT_10', 63.636]]),
    `§2 VAT 10 % 700: Ausgangs-VAT 63,636 aus dem Preis, unabhängig vom Einkauf (${zeileVon(w3.db, invVon(r3), w3.k3)})`);
  // Einlieferer mit Steuerrechnung (Einkaufs-VAT 10 %): Vorsteuer jetzt aus 1.000 (90,909) statt aus 700 (63,636) — die echte Änderung.
  const w4 = await welt();
  const r4 = await amPrimary(w4, { items: [it(w4.k3, 700, 'ZERO', 'VAT_10')], ownLines: 'none' });
  const pl = all(w4.db, `SELECT ROUND(pl.line_total,3), pl.tax_scheme, ROUND(pl.vat_amount,3) FROM purchase_lines pl WHERE pl.source_consignment_id = ? OR pl.purchase_id = ?`, [w4.k3, einkaufDer(w4.db, w4.k3)]);
  ok(r4.ok && pl === S([[1000, 'VAT_10', 90.909]]) && Math.abs(konto(w4.db, 'VAT_INPUT') - EIGEN_VORSTEUER - 90.909) < 0.0005 && losVonKon(w4.db, w4.k3) === 909.091
    && zeileVon(w4.db, invVon(r4), w4.k3) === S([[909.091, 700, 'ZERO', 0]]) && abgleichA(w4.db).length === 0,
    `§2 Einkaufs-VAT 10 %: Einkauf 1.000 inkl. 90,909 Vorsteuer (vorher 700 / 63,636), Los und Wareneinsatz netto 909,091 (${pl} ${konto(w4.db, 'VAT_INPUT')})`);
  // NBR: Margin-Zeile meldet die gespeicherte interne VAT; dieselbe Zahl wie die Engine aus Preis und Einstand.
  ok(vatEngine.marginVatOfLine(700, 1000, 1, 10) === 0 && vatEngine.marginVatOfLine(1500, 1000, 1, 10) === 45.455,
    '§2 NBR/Engine: Margen-VAT einer Zeile aus Preis und Einstand — negativ ⇒ 0, Gewinn ⇒ Gewinn/11');
}

// ══ §3 gemischte Rechnung, mehrere Artikel desselben Einlieferers, Teilzahlung und volle Auszahlung ══════════════
{
  const w = await welt();
  const k4 = await kommFix(w.db, 'cust-3', 'Tank', 600);
  const r = await amPrimary(w, { items: [it(w.k3, 700, 'MARGIN'), it(k4, 900, 'ZERO')] });
  const inv = invVon(r);
  const pid = einkaufDer(w.db, w.k3);
  ok(r.ok && pid === einkaufDer(w.db, k4) && n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 1600 && verluste(w.db) === 0,
    `§3 gemischt, zwei Artikel desselben Einlieferers (700 unter 1.000, 900 über 600): EIN Einkauf 1.600, keine Verlust-Ausgabe (${r.code || 'ok'})`);
  ok(n(w.db, "SELECT COUNT(*) FROM invoice_lines WHERE invoice_id = ?", [inv]) === 4 && abgleichA(w.db).length === 0,
    `§3 gemischt: eigene Zeilen unberührt, Hauptbuch abgestimmt (${abgleichA(w.db).join('; ')})`);
  setTestDatabase(w.db as never);
  imHaus(() => recordPurchasePaymentInHouse(pid, 400, 'cash', ctxH)); reload();
  ok(s(w.db, 'SELECT status FROM purchases WHERE id = ?', [pid]) === 'PARTIALLY_PAID' && n(w.db, 'SELECT remaining_amount FROM purchases WHERE id = ?', [pid]) === 1200
    && abgleichA(w.db).length === 0, `§3 Teilzahlung 400: Einkauf teilbezahlt, offen 1.200 (${s(w.db, 'SELECT status FROM purchases WHERE id = ?', [pid])})`);
  imHaus(() => recordPurchasePaymentInHouse(pid, 1200, 'cash', ctxH)); reload();
  ok(s(w.db, 'SELECT status FROM purchases WHERE id = ?', [pid]) === 'PAID' && n(w.db, 'SELECT remaining_amount FROM purchases WHERE id = ?', [pid]) === 0 && abgleichA(w.db).length === 0,
    `§3 volle Auszahlung: Einkauf bezahlt (1.600 = 1.000 + 600 vereinbart), AP 0`);
  // Supplier Account / Consignor Statement: die Schuld je Kommission = vereinbarte Auszahlung, keine zweite Zeile (Verlust).
  const { consignorSidesFor } = await import('../../src/core/consignment/consignor-side.ts');
  const seiten = consignorSidesFor([w.k3, k4] as never, 'branch-main' as never) as unknown;
  ok(!/ConsignorLoss|loss:/.test(S(seiten)), `§3 Einlieferer-Seite ohne Verlust-Ausgabe (${S(seiten).slice(0, 160)})`);
}

// ══ §4 Rechnungsänderung (neue Regel) ═════════════════════════════════════════════════════════════════════
{
  for (const weg of ['primary', 'pc2'] as const) {
    const w = await welt();
    const r = await amPrimary(w, { items: [it(w.k3, 700, 'MARGIN'), it(w.k1, 1200, 'MARGIN')] });
    const inv = invVon(r);
    const pid = einkaufDer(w.db, w.k3);
    const preis = (cid: string, p: number) => (ist: Korr[]) => ist.map((i) => (i.consignmentId === cid ? { ...i, salePrice: p, acknowledgeShortfall: true } : i));
    const a = weg === 'primary' ? await korrPrimary(w, inv, { items: preis(w.k3, 800) }) : await korrPC2(w, inv, { items: preis(w.k3, 800) });
    ok(a.ok && zeileVon(w.db, inv, w.k3) === S([[1000, 800, 'MARGIN', 0]]) && verluste(w.db) === 0
      && n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 1000 && abgleichA(w.db).length === 0,
      `§4 ${weg} Preis 700 → 800 (unter dem Boden): Einkauf bleibt Auszahlung 1.000 (Einlieferer cust-3), keine Verlust-Ausgabe (${a.code || 'ok'} ${zeileVon(w.db, inv, w.k3)} ${abgleichA(w.db).join('; ')})`);
    const b = weg === 'primary' ? await korrPrimary(w, inv, { items: preis(w.k3, 1300) }) : await korrPC2(w, inv, { items: preis(w.k3, 1300) });
    ok(b.ok && zeileVon(w.db, inv, w.k3) === S([[1000, 1300, 'MARGIN', 27.273]]) && verluste(w.db) === 0 && abgleichA(w.db).length === 0,
      `§4 ${weg} Preis → 1.300 (über dem Boden): Einkauf 1.000, Margen-VAT 27,273 (${b.code || 'ok'} ${zeileVon(w.db, inv, w.k3)})`);
    const c = weg === 'primary' ? await korrPrimary(w, inv, { items: preis(w.k3, 600) }) : await korrPC2(w, inv, { items: preis(w.k3, 600) });
    ok(c.ok && zeileVon(w.db, inv, w.k3) === S([[1000, 600, 'MARGIN', 0]]) && verluste(w.db) === 0 && abgleichA(w.db).length === 0,
      `§4 ${weg} Preisnachlass → 600 (Rabatt): Einkauf 1.000, Verlust 400 nur als negative Marge (${c.code || 'ok'})`);
    const d = weg === 'primary' ? await korrPrimary(w, inv, { items: (ist) => ist.filter((i) => i.consignmentId !== w.k3) })
      : await korrPC2(w, inv, { items: (ist) => ist.filter((i) => i.consignmentId !== w.k3) });
    ok(d.ok && s(w.db, 'SELECT status FROM consignments WHERE id = ?', [w.k3]) === 'active' && verluste(w.db) === 0 && abgleichA(w.db).length === 0,
      `§4 ${weg} Zeile entfernen: Kommission Active, ihre Zeile im Einkauf zurück, keine Ausgabe zu stornieren (${d.code || 'ok'} ${abgleichA(w.db).join('; ')})`);
  }
}

// ══ §5 Storno und Rückgabe nach dem Verkauf (neue Regel) ═══════════════════════════════════════════════════
{
  const w = await welt();
  const gwStart = gewinn(w.db);
  const r = await amPrimary(w, { items: [it(w.k3, 700, 'MARGIN')], ownLines: 'none' });
  const pid5 = einkaufDer(w.db, w.k3);
  const gw0 = gewinn(w.db);
  setTestDatabase(w.db as never); reload();
  const cs = await primary(() => imHaus(() => cancelConsignmentSaleInHouse(w.k3, localConsignmentActor(), 'branch-main')));
  reload();
  ok(r.ok && cs.ok && s(w.db, 'SELECT status FROM consignments WHERE id = ?', [w.k3]) === 'active' && s(w.db, 'SELECT status FROM purchases WHERE id = ?', [pid5]) === 'CANCELLED'
    && gewinn(w.db) === gwStart && Math.abs(gw0 - gwStart + 300) < 0.0005 && abgleichA(w.db).length === 0,
    `§5 Cancel Sale (Verlust 300): Einkauf storniert, AP 0, Ergebnis −300 → 0, Kommission Active (${cs.code || 'ok'} ${abgleichA(w.db).join('; ')})`);
  const w2 = await welt();
  const r2 = await amPrimary(w2, { items: [it(w2.k3, 700, 'MARGIN')], ownLines: 'none' });
  setTestDatabase(w2.db as never); reload();
  const ret = await primary(() => imHaus(() => returnConsignmentAfterSaleInHouse(w2.k3, { disposition: 'RETURN_TO_OWNER', refundMethod: 'cash' } as never, 'branch-main')));
  reload();
  ok(r2.ok && ret.ok && s(w2.db, 'SELECT status FROM consignments WHERE id = ?', [w2.k3]) === 'returned' && schuld(w2.db, w2.k3) === 0
    && abgleichA(w2.db).length === 0,
    `§5 Rückgabe an den Einlieferer nach dem Verkauf: Einlieferer-Seite zurück (Einkauf 1.000), AP 0, abgestimmt (${ret.code || 'ok'} ${abgleichA(w2.db).join('; ')})`);
}

// ══ §6 Alt-Fall wie SINV-58/CON-6 umstellen (Agreed 1.000, verkauft 700, Einkauf 700 + Ausgabe 300) ═══════════
{
  const bilder: string[] = [];
  for (const weg of ['primary', 'pc2'] as const) {
    const w = await welt();
    const inv = altVerkauf(w, [it(w.k3, 700, 'ZERO')]);
    const pid = einkaufDer(w.db, w.k3);
    const eid = s(w.db, "SELECT id FROM expenses WHERE category = 'ConsignorLoss'");
    const nummern = all(w.db, 'SELECT invoice_number, ROUND(gross_amount,3), ROUND(vat_amount,3), issued_at FROM invoices WHERE id = ?', [inv]);
    const einkaufKopf = all(w.db, 'SELECT purchase_number, purchase_date FROM purchases WHERE id = ?', [pid]);
    const apVor = schuld(w.db, w.k3), gwVor = gewinn(w.db), cogsVor = konto(w.db, 'COGS');
    ok(n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 700 && n(w.db, 'SELECT amount FROM expenses WHERE id = ?', [eid]) === 300
      && zeileVon(w.db, inv, w.k3) === S([[700, 700, 'ZERO', 0]]) && abgleichA(w.db).length === 0,
      `§6 ${weg} Ausgang Alt-Fall: Einkauf 700, ConsignorLoss 300, Wareneinsatz 700 (${zeileVon(w.db, inv, w.k3)})`);
    // Unberechtigt, falsch, ohne Umstellung: nichts ändert sich.
    const z0 = S([zaehler(w.db), all(w.db, 'SELECT ROUND(amount,3), status FROM expenses'), all(w.db, 'SELECT ROUND(total_amount,3) FROM purchases ORDER BY id')]);
    sitzung('MANAGER');
    const mgr = weg === 'primary' ? await korrPrimary(w, inv, { migrate: [w.k3] }) : await korrPC2(w, inv, { migrate: [w.k3] }, 'MANAGER');
    sitzung('ADMIN');
    ok(!mgr.ok && /CONSIGNOR_LOSS_MIGRATION_ADMIN/.test(mgr.code), `§6 ${weg} MANAGER ⇒ Nein (${mgr.code})`);
    const falsch = weg === 'primary' ? await korrPrimary(w, inv, { migrate: ['gibt-es-nicht'] }) : await korrPC2(w, inv, { migrate: ['gibt-es-nicht'] });
    ok(!falsch.ok && /CONSIGNOR_LOSS_NOT_LEGACY/.test(falsch.code), `§6 ${weg} fremde Kommission ⇒ Nein (${falsch.code})`);
    ok(S([zaehler(w.db), all(w.db, 'SELECT ROUND(amount,3), status FROM expenses'), all(w.db, 'SELECT ROUND(total_amount,3) FROM purchases ORDER BY id')]) === z0,
      `§6 ${weg} nach den Neins: nichts geändert`);
    // Eine Korrektur OHNE Umstellung (nur Notiz) lässt den Alt-Fall, wie er ist (alter PC2 schickt das Feld nicht).
    const notiz = weg === 'primary' ? await korrPrimary(w, inv, { notes: 'nur Notiz' }) : await korrPC2(w, inv, { notes: 'nur Notiz' });
    ok(notiz.ok && n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 700 && s(w.db, 'SELECT status FROM expenses WHERE id = ?', [eid]) !== 'CANCELLED',
      `§6 ${weg} Korrektur ohne Umstellung (wie ein alter PC2): Alt-Fall bleibt (${notiz.code || 'ok'})`);
    // Die Umstellung.
    const m = weg === 'primary' ? await korrPrimary(w, inv, { migrate: [w.k3], reason: 'CON-6: Regel v0.8.125' }) : await korrPC2(w, inv, { migrate: [w.k3], reason: 'CON-6: Regel v0.8.125' });
    ok(m.ok, `§6 ${weg} Umstellung durchgeführt (${m.code || 'ok'})`);
    ok(n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 1000 && all(w.db, 'SELECT purchase_number, purchase_date FROM purchases WHERE id = ?', [pid]) === einkaufKopf
      && s(w.db, 'SELECT status FROM purchases WHERE id = ?', [pid]) === 'UNPAID',
      `§6 ${weg} derselbe Einkauf (Nummer, Datum) trägt jetzt 1.000 (${all(w.db, 'SELECT purchase_number, ROUND(total_amount,3), purchase_date FROM purchases WHERE id = ?', [pid])})`);
    ok(s(w.db, 'SELECT status FROM expenses WHERE id = ?', [eid]) === 'CANCELLED' && n(w.db, "SELECT COUNT(*) FROM expenses WHERE category = 'ConsignorLoss' AND status != 'CANCELLED'") === 0,
      `§6 ${weg} ConsignorLoss 300 storniert, keine neue Ausgabe`);
    ok(all(w.db, 'SELECT invoice_number, ROUND(gross_amount,3), ROUND(vat_amount,3), issued_at FROM invoices WHERE id = ?', [inv]) === nummern,
      `§6 ${weg} Verkaufsrechnung: Nummer, Betrag, VAT, Datum unverändert`);
    ok(zeileVon(w.db, inv, w.k3) === S([[1000, 700, 'ZERO', 0]]) && losVonKon(w.db, w.k3) === 1000,
      `§6 ${weg} Wareneinsatz der Zeile und Los = 1.000 (${zeileVon(w.db, inv, w.k3)})`);
    ok(schuld(w.db, w.k3) === apVor && apVor === 1000 && gewinn(w.db) === gwVor && Math.abs(konto(w.db, 'COGS') - cogsVor - 300) < 0.0005,
      `§6 ${weg} Gesamtschuld 1.000 unverändert, Ergebnis unverändert (${gwVor} → ${gewinn(w.db)}), Verlust 300 jetzt im Wareneinsatz (${cogsVor} → ${konto(w.db, 'COGS')})`);
    // Originaltage: jede Gegen- und Neubuchung der Einlieferer-Seite auf dem Verkaufstag (= Ausgaben- und Einkaufsdatum).
    const tage = all(w.db, `SELECT DISTINCT substr(occurred_at, 1, 10) FROM ledger_entries WHERE source_id IN (?, ?)`, [eid, pid]);
    ok(tage === S([[HEUTE]]), `§6 ${weg} Buchungen am Originaltag (${tage})`);
    const audit = s(w.db, "SELECT new_value FROM audit_log WHERE field_name = 'mixed_invoice_correction' ORDER BY rowid DESC LIMIT 1");
    ok(audit.includes(`"lossMigrated":["${w.k3}"]`) && audit.includes('CON-6: Regel v0.8.125'), `§6 ${weg} Protokoll nennt die Umstellung und den Grund`);
    ok(abgleichA(w.db).length === 0, `§6 ${weg} Hauptbuch abgestimmt (${abgleichA(w.db).join('; ')})`);
    // Ein zweites Mal: nichts mehr umzustellen.
    const wieder = weg === 'primary' ? await korrPrimary(w, inv, { migrate: [w.k3] }) : await korrPC2(w, inv, { migrate: [w.k3] });
    ok(!wieder.ok && /CONSIGNOR_LOSS_NOT_LEGACY/.test(wieder.code), `§6 ${weg} zweite Umstellung ⇒ Nein (${wieder.code})`);
    bilder.push(S(bild(w.db, inv)));
  }
  ok(bilder[0] === bilder[1], '§6 Primary und PC2 stellen gleich um');
}
// §6b E2E-Befund 05.12.: der Eigentümer trägt die Alt-Rolle „owner" (= ADMIN). Er darf umstellen — am Primary und am PC2; „manager" nicht.
for (const weg of ['primary', 'pc2'] as const) {
  const w = await welt();
  const inv = altVerkauf(w, [it(w.k3, 700, 'ZERO')]);
  const pid = einkaufDer(w.db, w.k3);
  sitzung('manager');
  const mgr = weg === 'primary' ? await korrPrimary(w, inv, { migrate: [w.k3] }) : await korrPC2(w, inv, { migrate: [w.k3] }, 'manager');
  ok(!mgr.ok && /CONSIGNOR_LOSS_MIGRATION_ADMIN|ROLE|PERMISSION|FORBIDDEN/.test(mgr.code) && n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 700,
    `§6b ${weg} Rolle „manager" ⇒ Nein, nichts geändert (${mgr.code})`);
  sitzung('owner');
  const own = weg === 'primary' ? await korrPrimary(w, inv, { migrate: [w.k3], reason: 'Eigentümer' }) : await korrPC2(w, inv, { migrate: [w.k3], reason: 'Eigentümer' }, 'owner');
  sitzung('ADMIN');
  ok(own.ok && n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 1000 && n(w.db, "SELECT COUNT(*) FROM expenses WHERE category = 'ConsignorLoss' AND status = 'CANCELLED'") === 1,
    `§6b ${weg} Rolle „owner" (Eigentümer) ⇒ umgestellt: Einkauf 1.000, Ausgabe storniert (${own.code || 'ok'})`);
}

// ══ §7 Alt-Fall: bezahlte Ausgabe, Periodensperre, geänderte Alt-Zeile, Fernrumpf ═══════════════════════════════
{
  const w = await welt();
  const inv = altVerkauf(w, [it(w.k3, 700, 'ZERO')]);
  const eid = s(w.db, "SELECT id FROM expenses WHERE category = 'ConsignorLoss'");
  setTestDatabase(w.db as never);
  imHaus(() => recordExpensePaymentInHouse(eid, 50, 'cash', ctxH)); reload();
  const p = await korrPrimary(w, inv, { migrate: [w.k3] });
  ok(!p.ok && /CONSIGNOR_LOSS_MIGRATION_PAID/.test(p.code), `§7 teilbezahlte Alt-Ausgabe ⇒ keine Umstellung, Buchhalter (${p.code})`);
}
{
  // Periodensperre: Verkauf im Juli, Q3 als eingereicht markiert ⇒ die Umstellung (Buchungen am Originaltag) wird abgelehnt.
  const w = await welt();
  w.db.run("UPDATE consignments SET agreement_date = '2026-07-01'");
  const inv = altVerkauf(w, [it(w.k3, 700, 'ZERO')], false, '2026-07-15');
  insert(w.db, 'vat_filings', { id: 'vf-1', branch_id: 'branch-main', year: 2026, quarter: 3, filed_at: NOW, snapshot_json: '{}', created_at: NOW });
  const z0 = S([zaehler(w.db), all(w.db, 'SELECT ROUND(amount,3), status FROM expenses')]);
  const p = await korrPrimary(w, inv, { migrate: [w.k3] });
  ok(!p.ok && S([zaehler(w.db), all(w.db, 'SELECT ROUND(amount,3), status FROM expenses')]) === z0,
    `§7 VAT-Quartal Q3/2026 eingereicht ⇒ Umstellung am Originaltag abgelehnt, nichts geändert (${p.code})`);
}
{
  // Geänderte Alt-Zeile: folgt ohne Haken der neuen Regel (Einkauf = Auszahlung, Ausgabe storniert).
  const w = await welt();
  const inv = altVerkauf(w, [it(w.k3, 700, 'ZERO')]);
  const pid = einkaufDer(w.db, w.k3);
  const r = await korrPrimary(w, inv, { items: (ist) => ist.map((i) => (i.consignmentId === w.k3 ? { ...i, salePrice: 750, acknowledgeShortfall: true } : i)) });
  ok(r.ok && n(w.db, 'SELECT total_amount FROM purchases WHERE id = ?', [pid]) === 1000
    && n(w.db, "SELECT COUNT(*) FROM expenses WHERE category = 'ConsignorLoss' AND status != 'CANCELLED'") === 0 && abgleichA(w.db).length === 0,
    `§7 Alt-Zeile mit Preisänderung 700 → 750: Einkauf 1.000, Ausgabe storniert (${r.code || 'ok'} ${abgleichA(w.db).join('; ')})`);
}
{
  // Fernrumpf: streng.
  const w = await welt();
  const inv = altVerkauf(w, [it(w.k3, 700, 'ZERO')]);
  for (const [roh, was] of [
    [(b: Record<string, unknown>) => ({ ...b, migrateConsignorLoss: w.k3 }), 'kein Array'],
    [(b: Record<string, unknown>) => ({ ...b, migrateConsignorLoss: [w.k3, w.k3] }), 'doppelt'],
    [(b: Record<string, unknown>) => ({ ...b, migrateConsignorLoss: [''] }), 'leer'],
  ] as const) {
    const r = await korrPC2(w, inv, {}, 'ADMIN', roh);
    ok(!r.ok && n(w.db, "SELECT COUNT(*) FROM expenses WHERE status = 'CANCELLED'") === 0, `§7 Fernrumpf ${was} ⇒ Nein (${r.code})`);
  }
  ok(S(mixedMod.mixedCorrectionBody({ items: [], consignmentRevisions: {}, purchaseRevisions: {} })) === S({ items: [], consignmentRevisions: {}, purchaseRevisions: {} }),
    '§7 ohne Umstellung reist kein Feld (alter Primary versteht den Rumpf wie bisher)');
}

// ══ §8 Quelltext: keine ConsignorLoss-Ausgabe mehr beim Verkauf und bei der Korrektur ═══════════════════════════
{
  const store = src('src/stores/consignmentStore.ts'), k = src('src/core/invoices/mixed-invoice-correction.ts');
  ok(!/category: 'ConsignorLoss'/.test(store) && !/category: 'ConsignorLoss'/.test(k) && !/createExpense\(/.test(k),
    '§8 Verkauf und Korrektur legen keine ConsignorLoss-Ausgabe mehr an');
  ok(/consignorPurchaseAmount\(econ, salePrice\)/.test(store) && /return econ\.payout;/.test(src('src/core/invoices/mixed-invoice.ts')),
    '§8 Einkaufsbetrag an EINER Stelle: immer die vereinbarte Auszahlung');
}

console.log(fails.length ? `\nFAIL — v0.8.125 consignment payout A: ${PASS} passed, ${fails.length} failed` : `\nPASS — v0.8.125 consignment payout A: ${PASS} passed, 0 failed`);
if (fails.length) process.exit(1);
