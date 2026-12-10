// ════════════════════════════════════════════════════════════════════════════
// v0.8.122 — „Correct sale date": Verkaufstag eines Agentenverkaufs berichtigen, die Rechnungsnummer bleibt.
// Run: node test/agent-share/sale-date.test.ts
//
//   • Referenzfall TRF-2026-00030 / PINV-59 („I collected", 250, Anteil 60): Rechnung, Rechnungsbuchung und
//     Agentenanteil gehen periodengerecht auf den 26.11. (Gegenbuchung am Originaltag), Nummer und Beträge bleiben;
//   • „Agent collected" vor der Rechnung: Verkaufsforderung an den Agenten wandert auf den neuen Tag;
//   • Sperren: Zukunft, vor der Übergabe, Format, Grund, nicht verkauft, bezahlt, Anteil ausgezahlt, Sammelrechnung,
//     Fassung, Buchungsstichtag; derselbe Tag ändert nichts; Undo Convert danach sauber.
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

// ── 1) Referenzfall: „I collected", Rechnung unbezahlt → 26.11., Nummer bleibt ──────────────
{
  const w = await welt();
  const nummer = s('SELECT invoice_number FROM invoices WHERE id = ?', [w.invId]);
  const dueVor = s('SELECT due_at FROM invoices WHERE id = ?', [w.invId]);
  const issuedVor = s('SELECT issued_at FROM invoices WHERE id = ?', [w.invId]);
  const frist = Math.round((Date.parse(dueVor) - Date.parse(issuedVor.slice(0, 10))) / 86_400_000);
  const out = correct(w.tid, DAY, 'agent sold on the 26th', trev(w.tid));
  reload();
  ok(out.invoiceId === w.invId && out.invoiceRebooked && out.shareMoved === 1 && !out.saleRebooked, `REF Ergebnis (${JSON.stringify(out)})`);
  ok(s('SELECT invoice_number FROM invoices WHERE id = ?', [w.invId]) === nummer, 'REF Rechnungsnummer bleibt');
  ok(n("SELECT COUNT(*) FROM invoices WHERE status != 'CANCELLED'") === 1 && n('SELECT COUNT(*) FROM invoices') === 1, 'REF keine neue Rechnung, keine Stornorechnung');
  ok(s('SELECT issued_at FROM invoices WHERE id = ?', [w.invId]) === `${DAY}T00:00:00.000Z`, 'REF Rechnungsdatum 26.11.');
  const dueNeu = s('SELECT due_at FROM invoices WHERE id = ?', [w.invId]);
  ok(Math.round((Date.parse(dueNeu) - Date.parse(DAY)) / 86_400_000) === frist, `REF Fälligkeit um dieselben Tage (${dueVor} → ${dueNeu}, ${frist} Tage)`);
  ok(s('SELECT sold_at FROM agent_transfers WHERE id = ?', [w.tid]) === `${DAY}T12:00:00.000Z`, 'REF Verkaufstag am Transfer 26.11.');
  ok(near(n('SELECT gross_amount FROM invoices WHERE id = ?', [w.invId]), 250) && near(invVat(w.invId), 10.909), 'REF Beträge unverändert (250, VAT 10,909)');
  ok(JSON.stringify(liveDays('INVOICE', w.invId)) === JSON.stringify([DAY]), `REF Rechnungsbuchung lebt am 26.11. (${liveDays('INVOICE', w.invId)})`);
  ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-1'), 250) && near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 0), 'REF Forderung Endkunde 250, Agent 0');
  ok(near(bal('COGS'), 130) && near(bal('MARGIN_VAT'), -10.909) && near(bal('REVENUE'), -239.091), 'REF Wareneinsatz einmal, VAT und Umsatz wie vorher');
  ok(near(balBis('ACCOUNTS_RECEIVABLE', '2026-11-30', 'cust-1'), 250) && near(balBis('REVENUE', '2026-11-30'), -239.091),
    'REF periodengerecht: am 30.11. stehen Forderung und Umsatz schon');
  ok(near(balBis('ACCOUNTS_RECEIVABLE', '2026-11-25', 'cust-1'), 0) && near(balBis('COGS', '2026-11-25'), 0), 'REF vor dem 26.11. nichts');
  ok(near(st(w.tid).share, 60) && near(st(w.tid).outstanding, 60), `REF Agentenanteil weiter 60 offen (${JSON.stringify(st(w.tid))})`);
  ok(near(payable(), 60) && near(bal('AGENT_COMMISSION'), 60) && near(balBis('AGENT_COMMISSION', '2026-11-30'), 60), 'REF Anteil im Hauptbuch 60, am 26.11. gebucht');
  const mv = share.shareMovements({ transferId: w.tid });
  ok(mv.length === 2 && mv.filter((m) => m.reversedAt).length === 1 && mv.find((m) => !m.reversedAt)?.occurredAt.slice(0, 10) === DAY,
    `REF SHARE: alte Bewegung storniert, neue am 26.11. (${JSON.stringify(mv.map((m) => [m.occurredAt.slice(0, 10), m.amount, !!m.reversedAt]))})`);
  ok(mv.find((m) => !m.reversedAt)?.basis === mv.find((m) => m.reversedAt)?.basis, 'REF Grundlage des Anteils bleibt');
  ok(balanced(), 'REF Hauptbuch ausgeglichen');
  ok(n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'sold_at'", [w.tid]) === 1
    && n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'issued_at'", [w.invId]) === 1, 'REF Protokoll an Transfer und Rechnung');
  ok(n("SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'invoices' AND record_id = ? AND data LIKE ?", [w.invId, `%${DAY}%`]) >= 1,
    'REF Rechnung mit neuem Datum im Abgleich (PC2)');
  ok(n("SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'ledger_entries' AND action = 'insert' AND data LIKE ?", [`%"occurred_at":"${DAY}%`]) >= 5,
    'REF Neubuchungen am 26.11. als neue Zeilen im Abgleich');
  // Danach bezahlt: kein doppelter Anteil, keine zweite Berichtigung mehr.
  pay(w.invId, 250, 'cash');
  ok(near(st(w.tid).share, 60) && near(payable(), 60), 'REF Zahlung danach ändert den Anteil nicht');
  ok(wirft(() => correct(w.tid, '2026-11-25')) === 'SALE_DATE_INVOICE_PAID', 'REF bezahlte Rechnung: Datum nicht mehr hier änderbar');
  ok(balanced(), 'REF nach Zahlung ausgeglichen');
}

// ── 2) Derselbe Tag, zweimal hintereinander, Undo Convert danach ─────────────────────
{
  const w = await welt();
  correct(w.tid, DAY);
  const ledgerVor = n('SELECT COUNT(*) FROM ledger_entries');
  const o2 = correct(w.tid, DAY);
  ok(!o2.invoiceRebooked && o2.shareMoved === 0 && n('SELECT COUNT(*) FROM ledger_entries') === ledgerVor, 'SAME derselbe Tag bucht nichts');
  correct(w.tid, '2026-11-27');
  ok(JSON.stringify(liveDays('INVOICE', w.invId)) === '["2026-11-27"]' && near(st(w.tid).share, 60) && balanced(), 'TWICE zweite Berichtigung sauber');
  const u = await life.runUndoConvertTransfer?.(deps(), identity('transfers.undo_convert'), { transferId: w.tid, expectedRevision: trev(w.tid) });
  if (u) {
    ok(u.kind === 'ok', `UNDO danach möglich (${code(u)})`);
    reload();
    ok(near(st(w.tid).share, 0) && near(payable(), 0) && near(bal('ACCOUNTS_RECEIVABLE', 'cust-1'), 0) && balanced(), 'UNDO Anteil 0, Endkunde 0, ausgeglichen');
    ok(s('SELECT sold_at FROM agent_transfers WHERE id = ?', [w.tid]).startsWith('2026-11-27'), 'UNDO der berichtigte Verkaufstag bleibt am Transfer');
  } else {
    const r = imHaus(() => house.undoTransferConversionInHouse(w.tid, 'branch-main', trev(w.tid)));
    reload();
    ok(!!r && near(st(w.tid).share, 0) && near(payable(), 0) && near(bal('ACCOUNTS_RECEIVABLE', 'cust-1'), 0) && balanced(), 'UNDO Anteil 0, Endkunde 0, ausgeglichen');
    ok(s('SELECT sold_at FROM agent_transfers WHERE id = ?', [w.tid]).startsWith('2026-11-27'), 'UNDO der berichtigte Verkaufstag bleibt am Transfer');
  }
}

// ── 3) „Agent collected" vor der Rechnung: die Verkaufsforderung wandert ────────────────
{
  const w = await welt({ convert: false });
  const out = correct(w.tid, DAY);
  ok(out.saleRebooked && !out.invoiceId, `AGENT Verkaufsforderung neu gebucht (${JSON.stringify(out)})`);
  ok(JSON.stringify(liveDays('AGENT_TRANSFER_SOLD', w.tid)) === JSON.stringify([DAY]), 'AGENT Forderung lebt am 26.11.');
  ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 190) && near(balBis('ACCOUNTS_RECEIVABLE', '2026-11-30', 'cust-2'), 190), 'AGENT Agent schuldet 190 ab dem 26.11.');
  ok(near(bal('COGS'), 130) && balanced(), 'AGENT Wareneinsatz einmal, ausgeglichen');
  ok(n('SELECT COUNT(*) FROM agent_share_movements') === 0, 'AGENT kein Agentenanteil');
  const conv = must(await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: w.tid, customerId: 'cust-2', expectedRevision: trev(w.tid) }), 'convert');
  ok(near(n('SELECT gross_amount FROM invoices WHERE id = ?', [String(conv.invoiceId)]), 190) && near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 190) && near(bal('COGS'), 130) && balanced(),
    'AGENT danach umwandeln wie bisher');
}

// ── 4) Sperren — nichts geändert ─────────────────────────────────────────────
{
  const w = await welt();
  const vor = n('SELECT COUNT(*) FROM ledger_entries') + '|' + s('SELECT issued_at FROM invoices WHERE id = ?', [w.invId]);
  const unver = () => n('SELECT COUNT(*) FROM ledger_entries') + '|' + s('SELECT issued_at FROM invoices WHERE id = ?', [w.invId]) === vor;
  ok(wirft(() => correct(w.tid, '2099-01-01')) === 'SALE_DATE_FUTURE' && unver(), 'NEIN Zukunft');
  ok(wirft(() => correct(w.tid, '2026-11-19')) === 'SALE_DATE_BEFORE_TRANSFER' && unver(), 'NEIN vor dem Übergabetag');
  ok(wirft(() => correct(w.tid, '26.11.2026')) === 'SALE_DATE_INVALID' && unver(), 'NEIN falsches Format');
  ok(wirft(() => correct(w.tid, DAY, ' ')) === 'REASON_REQUIRED' && unver(), 'NEIN ohne Grund');
  ok(wirft(() => correct(w.tid, DAY, 'reason', trev(w.tid) - 1)) === 'RECORD_CHANGED' && unver(), 'NEIN alte Fassung');
  ok(wirft(() => correct('gibt-es-nicht', DAY)) === 'TRANSFER_NOT_FOUND', 'NEIN unbekannter Transfer');
  setOpeningCutoffForTest('2026-11-30');
  ok(wirft(() => correct(w.tid, DAY)) === 'CORRECTION_BEFORE_OPENING_CUTOFF' && unver(), 'NEIN vor dem Buchungsstichtag');
  setOpeningCutoffForTest(null);
  // Gemeldetes Quartal (Q4/2026): weder Gegenbuchung noch Neubuchung darin.
  DB.run(`INSERT INTO vat_filings (id, branch_id, year, quarter, filed_at, filed_by, invoice_count, snapshot_json, created_at)
    VALUES ('vf-sd', 'branch-main', 2026, 4, ?, 'user-test', 0, '{}', ?)`, [new Date().toISOString(), new Date().toISOString()]);
  ok(wirft(() => correct(w.tid, '2026-11-27')) === 'VAT_PERIOD_FILED' && unver(), 'NEIN Quartal Q4/2026 gemeldet');
  DB.run(`DELETE FROM vat_filings WHERE id = 'vf-sd'`);
  imHaus(() => share.payAgentShare({ transferId: w.tid, amount: 10, method: 'cash', date: TODAY }));
  ok(wirft(() => correct(w.tid, DAY)) === 'SALE_DATE_SHARE_SETTLED', 'NEIN Agentenanteil schon (teil)ausgezahlt');
  // Alter Tag (Gegenbuchung) vor dem Stichtag, neuer Tag danach: ebenfalls Nein — alte Buchungen bleiben unberührt.
  {
    const a = await welt();
    imHaus(() => correct(a.tid, DAY));
    reload();
    const altTag = s('SELECT substr(issued_at,1,10) FROM invoices WHERE id = ?', [a.invId]);
    const vorA = n('SELECT COUNT(*) FROM ledger_entries');
    setOpeningCutoffForTest('2026-11-27');
    ok(altTag === DAY && wirft(() => correct(a.tid, '2026-11-28')) === 'CORRECTION_BEFORE_OPENING_CUTOFF' && n('SELECT COUNT(*) FROM ledger_entries') === vorA,
      `NEIN alter Buchungstag (${altTag}) vor dem Stichtag, auch wenn der neue Tag danach liegt`);
    setOpeningCutoffForTest(null);
  }

  const t = await welt({ convert: false, fresh: true });
  imHaus(() => useAgentStore.getState().markTransferSettled(t.tid, 50, 'cash'));
  reload();
  const c = wirft(() => correct(t.tid, DAY));
  ok(c === 'SALE_DATE_HAS_PAYMENTS' || c === 'SALE_DATE_NOT_SOLD', `NEIN Abrechnungszahlung am Transfer (${c})`);

  // Noch draußen (nicht verkauft).
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  seedProduct('p9', 130, 'MARGIN');
  const offen = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), { customerId: 'cust-2', productId: 'p9', agentPrice: 130, transferredAt: '2026-11-20' }), 'open');
  ok(wirft(() => correct(String(offen.transferId), DAY)) === 'SALE_DATE_NOT_SOLD', 'NEIN Transfer noch nicht verkauft');

  // Sammelrechnung.
  const a = await welt({ convert: false, productId: 'pa' });
  const b = await welt({ convert: false, productId: 'pb', fresh: false });
  const many = await life.runConvertTransfers(deps(), identity('transfers.convert_many_to_invoice'),
    { transfers: [{ id: a.tid, expectedRevision: trev(a.tid) }, { id: b.tid, expectedRevision: trev(b.tid) }], customerId: 'cust-2' });
  if (many.kind === 'ok') {
    ok(wirft(() => correct(a.tid, DAY)) === 'SALE_DATE_COMBINED_INVOICE', 'NEIN Sammelrechnung');
  } else {
    ok(false, `SETUP Sammelrechnung (${code(many)} ${JSON.stringify(many).slice(0, 200)})`);
  }
}

// ── 4b) Mark sold mit Verkaufstag (PC2-Rumpf soldDate) ─────────────────────────────
{
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  seedProduct('p1', 130, 'MARGIN');
  const c = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), {
    customerId: 'cust-2', productId: 'p1', agentPrice: 130, settlementModel: 'split', excessSplitPct: 50, transferredAt: '2026-11-20' }), 't');
  const tid = String(c.transferId);
  const fut = await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: tid, salePrice: 250, expectedRevision: trev(tid), soldDate: '2099-01-01' });
  ok(fut.kind !== 'ok' && /FUTURE/.test(JSON.stringify(fut)) && s('SELECT status FROM agent_transfers WHERE id = ?', [tid]) === 'transferred', `SOLD Zukunft abgewiesen (${code(fut)})`);
  const vor = await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: tid, salePrice: 250, expectedRevision: trev(tid), soldDate: '2026-11-19' });
  ok(vor.kind !== 'ok' && /BEFORE_TRANSFER/.test(JSON.stringify(vor)), `SOLD vor der Übergabe abgewiesen (${code(vor)})`);
  const fmt = wirft(() => fin.parseMarkSold({ transferId: tid, salePrice: 250, expectedRevision: trev(tid), soldDate: '26.11.2026' }));
  ok(fmt === 'INVALID_PAYLOAD', `SOLD falsches Format abgewiesen (${fmt})`);
  must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: tid, salePrice: 250, expectedRevision: trev(tid), soldDate: DAY }), 'sold');
  ok(s('SELECT sold_at FROM agent_transfers WHERE id = ?', [tid]) === `${DAY}T12:00:00.000Z`, 'SOLD Verkaufstag 26.11. am Transfer');
  ok(JSON.stringify(liveDays('AGENT_TRANSFER_SOLD', tid)) === JSON.stringify([DAY]) && near(balBis('ACCOUNTS_RECEIVABLE', '2026-11-30', 'cust-2'), 190), 'SOLD Forderung 190 am 26.11. gebucht');
  ok(near(bal('COGS'), 130) && balanced(), 'SOLD Wareneinsatz einmal, ausgeglichen');

  // Create Invoice mit Rechnungsdatum („I collected"): nicht vor dem Verkaufstag, dann am gewählten Tag.
  const fruh = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'), {
    transferId: tid, customerId: 'cust-1', expectedRevision: trev(tid), collection: 'CUSTOMER', invoiceDate: '2026-11-25' });
  ok(fruh.kind !== 'ok' && /INVOICE_DATE_BEFORE_SALE/.test(JSON.stringify(fruh)), `CONVERT vor dem Verkaufstag abgewiesen (${code(fruh)})`);
  const conv = must(await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'), {
    transferId: tid, customerId: 'cust-1', expectedRevision: trev(tid), collection: 'CUSTOMER', invoiceDate: DAY }), 'convert');
  reload();
  const inv = String(conv.invoiceId);
  ok(s('SELECT issued_at FROM invoices WHERE id = ?', [inv]) === `${DAY}T00:00:00.000Z`, 'CONVERT Rechnungsdatum 26.11.');
  ok(JSON.stringify(liveDays('INVOICE', inv)) === JSON.stringify([DAY]) && near(balBis('ACCOUNTS_RECEIVABLE', '2026-11-30', 'cust-1'), 250), 'CONVERT Rechnung am 26.11. gebucht (250)');
  ok(share.shareMovements({ transferId: tid }).every((m) => m.occurredAt.slice(0, 10) === DAY) && near(balBis('AGENT_COMMISSION', '2026-11-30'), 60),
    'CONVERT Agentenanteil 60 am 26.11.');
  ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 0) && near(bal('COGS'), 130) && balanced(), 'CONVERT Agent 0, Wareneinsatz einmal, ausgeglichen');
  // Die Verkaufsforderung an den Agenten wird AM RECHNUNGSTAG zurückgenommen (nicht heute) — November ohne doppelten Erlös.
  const revTag = DB.exec(`SELECT DISTINCT substr(occurred_at,1,10) FROM ledger_entries WHERE source_module = 'AGENT_TRANSFER_SOLD' AND source_id = '${tid}' AND reverses_entry_id IS NOT NULL`)[0]?.values.map((v) => String(v[0])) ?? [];
  ok(JSON.stringify(revTag) === JSON.stringify([DAY]) && near(balBis('ACCOUNTS_RECEIVABLE', '2026-11-30', 'cust-2'), 0),
    `CONVERT Rücknahme der Agentenforderung am Rechnungstag (${JSON.stringify(revTag)}), Ende November Agent 0`);
  // Dasselbe für „Agent collected" (Rechnung an den Agenten).
  seedProduct('p4', 130, 'MARGIN');
  const c4 = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), { customerId: 'cust-2', productId: 'p4', agentPrice: 130, transferredAt: '2026-11-20' }), 't4');
  const t4 = String(c4.transferId);
  must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: t4, salePrice: 200, expectedRevision: trev(t4), soldDate: '2026-11-24' }), 'sold4');
  const conv4 = must(await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'), { transferId: t4, customerId: 'cust-2', expectedRevision: trev(t4), invoiceDate: DAY }), 'conv4');
  reload();
  const rev4 = DB.exec(`SELECT DISTINCT substr(occurred_at,1,10) FROM ledger_entries WHERE source_module = 'AGENT_TRANSFER_SOLD' AND source_id = '${t4}' AND reverses_entry_id IS NOT NULL`)[0]?.values.map((v) => String(v[0])) ?? [];
  ok(s('SELECT issued_at FROM invoices WHERE id = ?', [String(conv4.invoiceId)]) === `${DAY}T00:00:00.000Z` && JSON.stringify(rev4) === JSON.stringify([DAY]) && balanced(),
    `AGENT-COLLECTED Rechnung 26.11., Rücknahme der Verkaufsforderung am 26.11. (${JSON.stringify(rev4)})`);

  // Alter PC2-Rumpf (ohne Datum): heute, wie bisher.
  seedProduct('p2', 130, 'MARGIN');
  const c2 = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), { customerId: 'cust-2', productId: 'p2', agentPrice: 130 }), 't2');
  const t2 = String(c2.transferId);
  must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: t2, salePrice: 200, expectedRevision: trev(t2) }), 'sold2');
  ok(s('SELECT sold_at FROM agent_transfers WHERE id = ?', [t2]).slice(0, 10) === new Date().toISOString().slice(0, 10), 'OLD alter Rumpf: Verkauf heute');
  const conv2 = must(await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'), { transferId: t2, customerId: 'cust-2', expectedRevision: trev(t2) }), 'conv2');
  ok(s('SELECT issued_at FROM invoices WHERE id = ?', [String(conv2.invoiceId)]).slice(0, 10) === new Date().toISOString().slice(0, 10), 'OLD alter Rumpf: Rechnung heute');
  const many = wirft(() => life.runConvertTransfers(deps(), identity('transfers.convert_many_to_invoice'), { transfers: [], customerId: 'cust-2', invoiceDate: DAY }));
  ok(many !== '', `OLD Sammelrechnung kennt kein Rechnungsdatum (${many})`);
  setOpeningCutoffForTest('2026-11-30');
  seedProduct('p3', 130, 'MARGIN');
  const c3 = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), { customerId: 'cust-2', productId: 'p3', agentPrice: 130, transferredAt: '2026-11-20' }), 't3');
  const cut = await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: String(c3.transferId), salePrice: 200, expectedRevision: trev(String(c3.transferId)), soldDate: DAY });
  ok(cut.kind !== 'ok' && /CORRECTION_BEFORE_OPENING_CUTOFF/.test(JSON.stringify(cut)), `SOLD vor dem Buchungsstichtag abgewiesen (${code(cut)})`);
  setOpeningCutoffForTest(null);
}

// ── 5) Quelltext: nur am Primary, keine neue Fernbuchung ──────────────────────────
{
  const h = src('src/core/agents/transfer-house.ts');
  ok(/correctTransferSaleDateInHouse[\s\S]{0,400}isClientMode\(\)[\s\S]{0,200}TRANSFER_PRIMARY_ONLY/.test(h), 'SRC am PC2-Fenster abgewiesen (kein Datenbestand)');
  ok(!/correct_sale_date/.test(src('src/core/bridge/command-registry.ts')), 'SRC kein neuer Fernbefehl (Registry unverändert)');
  ok(/moveUnpaidInvoiceDate\(/.test(h) && /mirrorOriginalDates: true[\s\S]*postInvoiceIssued\(fresh\)/.test(src('src/core/invoices/invoice-date-move.ts')), 'SRC Rechnung: Gegenbuchung an den Originaltagen, Neubuchung zum neuen Tag');
}

console.log(fails.length === 0 ? `PASS — agent sale date: ${PASS} passed` : `FAIL — agent sale date: ${PASS} passed, ${fails.length} failed`);
process.exit(fails.length === 0 ? 0 : 1);
