// Sammelrechnung aus Approval-Verkäufen: Rechnungsdatum beim Anlegen und „Correct sale date" danach (unbezahlt/teilbezahlt).
// Run: node test/agent-share/combined-sale-date.test.ts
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
const NEU = '2026-11-26', ALT = '2026-11-30';   // sicher vergangene Tage, egal wann der Test läuft
interface Sammel { tids: string[]; inv: string }
/** Zwei/drei Verkäufe des Agenten (Übergabe 20.11.), dann EINE Rechnung über den PC2-Befehl. */
async function sammel(o: { sold?: string[]; invoiceDate?: string | null; transferred?: string } = {}): Promise<Sammel> {
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  const sold = o.sold ?? [ALT, ALT, ALT];
  const schemes = ['MARGIN', 'VAT_10', 'ZERO'] as const;
  const tids: string[] = [];
  for (let i = 0; i < sold.length; i++) {
    seedProduct('p' + i, 130, schemes[i % 3]);
    const c = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'),
      { customerId: 'cust-2', productId: 'p' + i, agentPrice: 200, settlementModel: 'full', transferredAt: o.transferred ?? '2026-11-20' }), 't');
    const tid = String(c.transferId); tids.push(tid);
    must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: tid, salePrice: 200, expectedRevision: trev(tid), soldDate: sold[i] }), 'sold');
  }
  const conv = must(await many(tids, o.invoiceDate === undefined ? ALT : o.invoiceDate), 'convert many');
  reload();
  return { tids, inv: String(conv.invoiceId) };
}
const many = (tids: string[], invoiceDate: string | null) => life.runConvertTransfers(deps(), identity('transfers.convert_many_to_invoice'),
  { transfers: tids.map((id) => ({ id, expectedRevision: trev(id) })), customerId: 'cust-2', ...(invoiceDate ? { invoiceDate } : {}) });
const fix = (w: Sammel, invoiceDate: string, days: string | string[], extra: Record<string, unknown> = {}) =>
  imHaus(() => combined.correctCombinedSaleDatesInHouse({ invoiceId: w.inv, invoiceDate,
    saleDates: Object.fromEntries(w.tids.map((id, i) => [id, Array.isArray(days) ? days[i] : days])), reason: 'sold then, entered later', ...extra } as never, 'branch-main'));
/** Summe eines Kontos an jedem Tag einer Quelle — für „nirgends doppelt". */
const stand = (account: string, day: string) => balBis(account, day);
/** Alles, was sich NICHT ändern darf. */
const fest = (w: Sammel): string => [
  all('SELECT id, invoice_number, customer_id, status, gross_amount, net_amount, vat_amount, paid_amount, due_at, created_at, final_issued_at, number_finalized_at, margin_snapshot, purchase_price_snapshot, notes FROM invoices ORDER BY id'),
  all('SELECT * FROM invoice_lines ORDER BY id'), all('SELECT * FROM payments ORDER BY id'), all('SELECT * FROM stock_lots ORDER BY id'),
  all('SELECT id, quantity, stock_status, purchase_price FROM products ORDER BY id'), all('SELECT id, transferred_at, status, settlement_amount, invoice_id, created_at, actual_sale_price FROM agent_transfers ORDER BY id'),
  all('SELECT * FROM customer_credits'), all('SELECT * FROM agent_share_movements'), all('SELECT * FROM item_partner_movements'),
  all("SELECT * FROM ledger_entries WHERE source_module = 'PAYMENT' ORDER BY id"), w.inv].join('|');
const konten = (): string => all("SELECT account, counterparty_id, SUM(CASE WHEN direction='DEBIT' THEN CAST(ROUND(amount*1000) AS INTEGER) ELSE -CAST(ROUND(amount*1000) AS INTEGER) END) f FROM ledger_entries GROUP BY 1,2 HAVING f != 0 ORDER BY 1,2");
const allesTab = ['invoices', 'agent_transfers', 'ledger_entries', 'audit_log', 'sync_changelog', 'payments', 'invoice_lines', 'products', 'stock_lots'];
const dump = (): string => allesTab.map((t) => all('SELECT * FROM ' + t + ' ORDER BY rowid')).join('|');

// ── 1) Neue Sammelrechnung ──
{
  const w = await sammel({ sold: [NEU, NEU, NEU], invoiceDate: NEU });
  ok(s('SELECT issued_at FROM invoices WHERE id = ?', [w.inv]) === NEU + 'T00:00:00.000Z', 'NEU Rechnungsdatum gewählt');
  ok(JSON.stringify(liveDays('INVOICE', w.inv)) === JSON.stringify([NEU]) && near(balBis('ACCOUNTS_RECEIVABLE', NEU, 'cust-2'), 600), 'NEU Rechnung am gewählten Tag, Forderung 600 (nicht 1200)');
  ok(near(balBis('COGS', NEU), 390) && near(bal('COGS'), 390) && balanced(), 'NEU Wareneinsatz einmal');
  ok(s('SELECT created_at FROM invoices WHERE id = ?', [w.inv]).slice(0, 10) === new Date().toISOString().slice(0, 10), 'NEU created_at = tatsächlicher Zeitpunkt');
}
{
  const w = await sammel({ sold: [NEU, ALT], invoiceDate: ALT });
  ok(s('SELECT sold_at FROM agent_transfers WHERE id = ?', [w.tids[0]]).slice(0, 10) === NEU, 'NEU verschiedene Tage: Verkaufstage bleiben');
  ok(near(stand('ACCOUNTS_RECEIVABLE', '2026-11-28'), 200) && near(stand('ACCOUNTS_RECEIVABLE', ALT), 400) && balanced(), 'NEU verschiedene Tage: Saldo je Tag richtig');
}
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest();
  const w = await sammel({ sold: [NEU, ALT], invoiceDate: ALT });
  must(await life.runUndoTransferConvert?.(deps(), identity('transfers.undo_convert'), { transferId: w.tids[0], expectedRevision: trev(w.tids[0]) }) ?? { kind: 'ok', value: imHaus(() => house.undoTransferConversionInHouse(w.tids[0], 'branch-main')) }, 'undo');
  const v = n('SELECT COUNT(*) FROM invoices');
  const frueh = await many(w.tids, '2026-11-29');
  ok(frueh.kind !== 'ok' && /INVOICE_DATE_BEFORE_SALE/.test(JSON.stringify(frueh)) && n('SELECT COUNT(*) FROM invoices') === v, 'NEU vor dem LETZTEN Verkaufstag abgewiesen');
  const zuk = await many(w.tids, '2099-01-01');
  ok(zuk.kind !== 'ok' && /FUTURE/.test(JSON.stringify(zuk)), 'NEU Zukunft abgewiesen');
  ok(wirft(() => life.parseConvertTransfers({ transfers: [{ id: 'a', expectedRevision: 1 }], customerId: 'c', invoiceDate: '30.11.2026' })) === 'INVALID_PAYLOAD', 'NEU falsches Format abgewiesen');
  const alt = await many(w.tids, null);
  ok(alt.kind === 'ok' && s('SELECT issued_at FROM invoices WHERE id = ?', [String(val(alt).invoiceId)]).slice(0, 10) === new Date().toISOString().slice(0, 10), 'PC2 alter Rumpf ohne Datum: heute');
  const b = rules.transferConvertManyBody([{ id: 'a', revision: 1 }], { customerId: 'c' });
  ok(!('invoiceDate' in b) && rules.transferConvertManyBody([{ id: 'a', revision: 1 }], { customerId: 'c' }, {}, NEU).invoiceDate === NEU, 'PC2 Datum reist nur bei Wahl mit');
}

// ── 2) Korrektur unbezahlt / teilbezahlt ──
for (const teil of [false, true]) {
  const N = teil ? 'TEIL' : 'OFFEN';
  const w = await sammel();
  if (teil) { pay(w.inv, 100, 'cash'); pay(w.inv, 50, 'bank_transfer'); reload(); }
  const vorFest = fest(w), vorKonten = konten(), vorLedger = n('SELECT COUNT(*) FROM ledger_entries');
  const altEin = all('SELECT * FROM ledger_entries ORDER BY rowid'), altAudit = all('SELECT * FROM audit_log ORDER BY rowid'), altSync = n('SELECT COUNT(*) FROM sync_changelog');
  const out = fix(w, NEU, NEU);
  ok(out.invoiceRebooked && out.sales.length === 3, N + ' Ergebnis');
  ok(fest(w) === vorFest, N + ' Nummer, Kunde, Zeilen, Zahlungen, Fälligkeit, created_at, Lager, Einstand unverändert');
  ok(konten() === vorKonten && balanced(), N + ' alle Kontosalden wie vorher');
  ok(s('SELECT issued_at FROM invoices WHERE id = ?', [w.inv]) === NEU + 'T00:00:00.000Z' && w.tids.every((t) => s('SELECT sold_at FROM agent_transfers WHERE id = ?', [t]) === NEU + 'T12:00:00.000Z'), N + ' Rechnungstag und Verkaufstage neu');
  ok(near(stand('ACCOUNTS_RECEIVABLE', '2026-11-25'), 0) && near(stand('ACCOUNTS_RECEIVABLE', NEU), 600) && near(stand('ACCOUNTS_RECEIVABLE', '2026-11-29'), 600) && near(stand('ACCOUNTS_RECEIVABLE', ALT), 600), N + ' an keinem Tag doppelt');
  ok(near(stand('COGS', '2026-11-28'), 390) && near(stand('COGS', ALT), 390), N + ' Wareneinsatz an keinem Tag doppelt');
  ok(all('SELECT * FROM ledger_entries ORDER BY rowid LIMIT ' + vorLedger) === altEin, N + ' alte Buchungen unberührt (nur angefügt)');
  ok(altAudit.slice(0, -1) === all('SELECT * FROM audit_log ORDER BY rowid').slice(0, altAudit.length - 1), N + ' alte Protokolle unberührt');
  const au = s("SELECT new_value FROM audit_log WHERE entity_id = ? AND field_name = 'issued_at' ORDER BY rowid DESC LIMIT 1", [w.inv]);
  const ao = s("SELECT old_value FROM audit_log WHERE entity_id = ? AND field_name = 'issued_at' ORDER BY rowid DESC LIMIT 1", [w.inv]);
  ok(au.includes('entered later') && au.includes(NEU) && ao.includes(ALT) && w.tids.every((t) => au.includes(t) && ao.includes(t)), N + ' Protokoll: Grund, alte/neue Tage, alle Artikel');
  ok(w.tids.every((t) => n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'sold_at'", [t]) === 1), N + ' Protokoll je Transfer');
  ok(n('SELECT COUNT(*) FROM sync_changelog') > altSync && n("SELECT COUNT(*) FROM sync_changelog WHERE table_name='invoices' AND record_id=? AND data LIKE ?", [w.inv, '%' + NEU + '%']) >= 1
    && w.tids.every((t) => n("SELECT COUNT(*) FROM sync_changelog WHERE table_name='agent_transfers' AND record_id=? AND data LIKE ?", [t, '%' + NEU + '%']) >= 1)
    && n("SELECT COUNT(*) FROM ledger_entries e WHERE NOT EXISTS (SELECT 1 FROM sync_changelog c WHERE c.table_name='ledger_entries' AND c.record_id=e.id)") === 0, N + ' Abgleich vollständig');
  // spätere Vollzahlung
  pay(w.inv, teil ? 450 : 600, 'cash'); reload();
  const r = row('SELECT status, final_issued_at, issued_at FROM invoices WHERE id = ?', [w.inv]);
  ok(r.status === 'FINAL' && String(r.final_issued_at).slice(0, 10) === new Date().toISOString().slice(0, 10) && String(r.issued_at).startsWith(NEU), N + ' Vollzahlung: Enddatum = Zahlungstag, Rechnungstag bleibt');
  ok(near(bal('ACCOUNTS_RECEIVABLE'), 0) && balanced(), N + ' nach Vollzahlung Forderung 0');
  const v = dump();
  ok(wirft(() => fix(w, '2026-11-27', '2026-11-27')) === 'SALE_DATE_INVOICE_FULLY_PAID' && dump() === v, N + ' voll bezahlt gesperrt');
}

// ── 3) Verschiedene Verkaufstage, nur Rechnungstag, Hin und Her, Undo ──
{
  const w = await sammel({ sold: ['2026-11-24', '2026-11-26', '2026-11-28'], invoiceDate: ALT });
  const k = konten();
  const check = (t: string, tage: string[], inv: string) => {
    for (const d of ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', ALT]) {
      const soll = d >= inv ? 600 : tage.filter((x) => x <= d).length * 200;
      ok(near(stand('ACCOUNTS_RECEIVABLE', d), soll) && near(stand('COGS', d), soll / 200 * 130), t + ' ' + d + ': ' + stand('ACCOUNTS_RECEIVABLE', d) + ' soll ' + soll);
    }
    ok(konten() === k && balanced(), t + ' Endsalden gleich');
  };
  check('VERSCH Start', ['2026-11-24', '2026-11-26', '2026-11-28'], ALT);
  ok(fix(w, '2026-11-28', ['2026-11-24', '2026-11-26', '2026-11-28']).sales.length === 0, 'VERSCH nur Rechnungstag: Verkaufstage bleiben');
  check('VERSCH Rechnung 28.', ['2026-11-24', '2026-11-26', '2026-11-28'], '2026-11-28');
  fix(w, '2026-11-26', ['2026-11-24', '2026-11-26', '2026-11-25']);
  check('VERSCH ein Artikel', ['2026-11-24', '2026-11-26', '2026-11-25'], '2026-11-26');
  fix(w, '2026-11-26', '2026-11-26');
  check('GLEICH', ['2026-11-26', '2026-11-26', '2026-11-26'], '2026-11-26');
  fix(w, '2026-11-29', ['2026-11-24', '2026-11-26', '2026-11-26']);
  check('ZURÜCK später', ['2026-11-24', '2026-11-26', '2026-11-26'], '2026-11-29');
  fix(w, '2026-11-29', ['2026-11-25', '2026-11-26', '2026-11-26']);
  check('NUR Verkaufstag', ['2026-11-25', '2026-11-26', '2026-11-26'], '2026-11-29');
  const nr = n('SELECT COUNT(*) FROM invoices');
  imHaus(() => house.undoTransferConversionInHouse(w.tids[0], 'branch-main'));
  ok(near(bal('ACCOUNTS_RECEIVABLE'), 600) && near(bal('COGS'), 390) && balanced() && n('SELECT COUNT(*) FROM invoices') === nr, 'UNDO danach: Forderung und Wareneinsatz einmal');
}

// ── 4) Sperren im Schreibpfad ──
{
  let w = await sammel();
  const nein = (code: string, fn: () => unknown, t: string) => { const v = dump(); const c = wirft(fn); ok(c === code && dump() === v, 'NEIN ' + t + ' (' + c + ')'); };
  nein('INVOICE_DATE_FUTURE', () => fix(w, '2099-01-01', NEU), 'Rechnung in der Zukunft');
  nein('SALE_DATE_FUTURE', () => fix(w, NEU, ['2099-01-01', NEU, NEU]), 'Verkauf in der Zukunft');
  nein('SALE_DATE_BEFORE_TRANSFER', () => fix(w, NEU, [NEU, '2026-11-19', NEU]), 'vor der Übergabe');
  nein('INVOICE_DATE_BEFORE_SALE', () => fix(w, NEU, [NEU, NEU, '2026-11-27']), 'Rechnung vor letztem Verkauf');
  nein('SALE_DATE_INVALID', () => fix(w, NEU, ['2026-02-30', NEU, NEU]), 'unmögliches Datum');
  nein('INVOICE_DATE_INVALID', () => fix(w, '26.11.2026', NEU), 'Format');
  nein('REASON_REQUIRED', () => fix(w, NEU, NEU, { reason: ' x ' }), 'ohne Grund');
  nein('SALE_DATE_UNCHANGED', () => fix(w, ALT, ALT), 'unverändert');
  nein('COMBINED_ITEMS_CHANGED', () => fix({ ...w, tids: w.tids.slice(0, 2) }, NEU, NEU), 'unvollständige Artikelliste');
  nein('RECORD_CHANGED', () => fix(w, NEU, NEU, { expected: { invoice: 999 } }), 'alte Fassung der Rechnung');
  nein('RECORD_CHANGED', () => fix(w, NEU, NEU, { expected: { transfers: { [w.tids[1]]: 999 } } }), 'alte Fassung eines Transfers');
  nein('INVOICE_NOT_FOUND', () => imHaus(() => combined.correctCombinedSaleDatesInHouse({ invoiceId: w.inv, invoiceDate: NEU, saleDates: {}, reason: 'grund' }, 'branch-x')), 'fremde Filiale');
  setOpeningCutoffForTest('2026-11-28');
  nein('CORRECTION_BEFORE_OPENING_CUTOFF', () => fix(w, NEU, NEU), 'vor dem Buchungsstichtag');
  setOpeningCutoffForTest(null);
  DB.run("UPDATE invoices SET due_at = '2026-11-25' WHERE id = ?", [w.inv]);
  nein('SALE_DATE_AFTER_DUE', () => fix(w, NEU, NEU), 'nach der Fälligkeit');
  w = await sammel();
  pay(w.inv, 10, 'cash'); DB.run("UPDATE payments SET received_at = '2026-11-25T10:00:00.000Z' WHERE invoice_id = ?", [w.inv]);
  nein('SALE_DATE_AFTER_PAYMENT', () => fix(w, NEU, NEU), 'nach einer Zahlung');
  w = await sammel();
  DB.run("UPDATE invoices SET final_issued_at = ? WHERE id = ?", [NOW, w.inv]);
  nein('SALE_DATE_INVOICE_FULLY_PAID', () => fix(w, NEU, NEU), 'schon einmal voll bezahlt');
  w = await sammel();
  DB.run("UPDATE invoices SET status = 'CANCELLED' WHERE id = ?", [w.inv]);
  nein('INVOICE_DATE_CANCELLED', () => fix(w, NEU, NEU), 'storniert');
  w = await sammel();
  DB.run("INSERT INTO vat_filings (id, branch_id, year, quarter, filed_at, filed_by, invoice_count, snapshot_json, created_at) VALUES ('vf','branch-main',2026,4,?,'user-test',0,'{}',?)", [NOW, NOW]);
  nein('VAT_PERIOD_FILED', () => fix(w, NEU, NEU), 'VAT-Quartal eingereicht');
  nein('VAT_PERIOD_FILED', () => fix(w, ALT, NEU), 'VAT-Quartal eingereicht, nur Verkaufstag');
  w = await sammel();
  pay(w.inv, 600, 'cash');
  nein('SALE_DATE_INVOICE_FULLY_PAID', () => fix(w, NEU, NEU), 'voll bezahlt');
}
{
  const w = await sammel();
  const linie = row('SELECT id, product_id, line_total FROM invoice_lines WHERE invoice_id = ? LIMIT 1', [w.inv]);
  const cols = (DB.exec('PRAGMA table_info(sales_returns)')[0].values as unknown[][]).filter((c) => c[3] === 1 && c[4] === null && c[5] === 0).map((c) => String(c[1]));
  const wert: Record<string, unknown> = { id: 'ret1', branch_id: 'branch-main', invoice_id: w.inv, customer_id: 'cust-2', status: 'REQUESTED', total_amount: linie.line_total, return_date: NEU, return_number: 'R1', created_at: NOW, updated_at: NOW };
  const c = [...new Set(['id', 'invoice_id', 'status', ...cols])];
  DB.run('INSERT INTO sales_returns (' + c.join(',') + ') VALUES (' + c.map(() => '?').join(',') + ')', c.map((x) => (wert[x] ?? 0) as never));
  const v = dump(); const code2 = wirft(() => fix(w, NEU, NEU));
  ok(code2 === 'SALE_DATE_INVOICE_HAS_RETURNS' && dump() === v, 'NEIN Retoure (' + code2 + ')');
}

// ── 5) Fehler mitten im Vorgang: alles zurück ──
for (const [was, trig] of [
  ['Protokoll des letzten Transfers', "CREATE TRIGGER boom BEFORE INSERT ON audit_log WHEN NEW.entity_type = 'agent_transfers' AND NEW.field_name = 'sold_at' BEGIN SELECT RAISE(ABORT, 'boom'); END"],
  ['Neubuchung', "CREATE TRIGGER boom BEFORE INSERT ON ledger_entries WHEN NEW.source_module = 'INVOICE' AND NEW.reverses_entry_id IS NULL BEGIN SELECT RAISE(ABORT, 'boom'); END"],
  ['Abgleich', "CREATE TRIGGER boom BEFORE INSERT ON sync_changelog WHEN NEW.table_name = 'invoices' BEGIN SELECT RAISE(ABORT, 'boom'); END"],
  ['Verkaufspaar', "CREATE TRIGGER boom BEFORE INSERT ON ledger_entries WHEN NEW.source_module = 'AGENT_TRANSFER_SOLD' AND NEW.reverses_entry_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'boom'); END"],
]) {
  const w = await sammel({ sold: [NEU, NEU, NEU], invoiceDate: ALT }); pay(w.inv, 100, 'cash');
  const v = dump(); DB.run(trig);
  const c = wirft(() => fix(w, '2026-11-28', '2026-11-27'));
  ok(c !== '' && dump() === v, 'ROLLBACK ' + was + ' (' + c.slice(0, 60) + ')');
  DB.run('DROP TRIGGER boom');
  ok(wirft(() => fix(w, '2026-11-28', '2026-11-27')) === '' && balanced(), 'ROLLBACK danach möglich: ' + was);
}

// ── 6) Der konkrete Fall (17.12. / 22.12.), sobald diese Tage vergangen sind ──
if (TODAY >= D22) {
  const w = await sammel({ sold: [D22, D22], invoiceDate: null, transferred: D17 });
  pay(w.inv, 100, 'cash');
  const f = fest(w), k = konten();
  fix(w, D17, D17);
  ok(fest(w) === f && konten() === k && near(stand('REVENUE', '2026-12-16'), 0) && near(stand('COGS', D17), 260) && near(stand('COGS', D22), 260), 'FALL 22.12. → 17.12. mit Teilzahlung');
}

// ── 7) Quelltext ──
{
  const h = src('src/core/agents/combined-sale-date.ts');
  ok(/isClientMode\(\)[\s\S]{0,200}TRANSFER_PRIMARY_ONLY/.test(h) && /runOnPrimary\(/.test(h), 'SRC nur am Primary, eine Transaktion, dauerhaft gespeichert');
  ok(!/created_at/i.test(src('src/components/agents/CombinedSaleDateModal.tsx')) && !/CREATED/.test(src('src/components/agents/CombinedSaleDateModal.tsx')), 'SRC Maske zeigt kein Erstellungsdatum');
}

console.log(fails.length === 0 ? 'PASS — combined sale date: ' + PASS + ' passed' : 'FAIL — combined sale date: ' + PASS + ' passed, ' + fails.length + ' failed');
process.exit(fails.length === 0 ? 0 : 1);
