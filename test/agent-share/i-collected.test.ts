// ════════════════════════════════════════════════════════════════════════════
// v0.8.121 — Agent Sale „I collected from customer": Verhaltenstest an echten Zeilen einer sql.js-Datenbank.
// Run: node test/agent-share/i-collected.test.ts
//
//   • Referenzfall TRF-2026-00030 (Einstand 130, Our Price 130, Verkauf 250, Split 50/50): Kundenrechnung 250,
//     Margin-VAT 10,909, Agentenanteil ohne Abzüge 60 — Aufwand an Verbindlichkeit, sofort mit der Rechnung;
//   • Split, Full, alle Abzugskombinationen, MARGIN/VAT_10/ZERO, Kartengebühren (normal, Amex, gemischt);
//   • Teilzahlungen, Überzahlung → Rückforderung, Rückzahlung, Verrechnung (manuell), Storno;
//   • Retouren/Teilerstattungen, Undo Convert, atomarer Rückbau (Convert und Zahlung);
//   • Regression „Agent collected" (alter PC2-Rumpf), PC2-Weg mit Wiederholung (keine Doppelbuchung).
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

// ── 0) Die reine Rechnung ────────────────────────────────────────────────
{
  const base = { settlementModel: 'split' as const, ourPrice: 130, shopPct: 50, invoiceGross: 250, invoiceVat: 10.909, cardFees: 5.5 };
  ok(share.computeAgentShare({ ...base, deductVat: false, deductCardFees: false }).share === 60, 'PURE Referenz 250/130/50 → 60');
  ok(near(share.computeAgentShare({ ...base, deductVat: true, deductCardFees: false }).share, r3((120 - 10.909) / 2)), 'PURE Deduct VAT');
  ok(near(share.computeAgentShare({ ...base, deductVat: false, deductCardFees: true }).share, r3((120 - 5.5) / 2)), 'PURE Deduct Card Fees');
  ok(near(share.computeAgentShare({ ...base, deductVat: true, deductCardFees: true }).share, r3((120 - 10.909 - 5.5) / 2)), 'PURE beide Abzüge');
  ok(share.computeAgentShare({ ...base, settlementModel: 'full', deductVat: true, deductCardFees: true }).share === 0, 'PURE Full-Modell: kein Agentenanteil');
  ok(share.computeAgentShare({ ...base, invoiceGross: 120, deductVat: false, deductCardFees: false }).share === 0, 'PURE unter Our Price: 0, nie negativ');
  ok(share.computeAgentShare({ ...base, shopPct: 70, deductVat: false, deductCardFees: false }).share === 36, 'PURE bestehender Split-Prozentsatz (70 % Shop → 30 % Agent)');
  ok(share.computeAgentShare({ ...base, invoiceVat: 200, deductVat: true, deductCardFees: false }).share === 0, 'PURE Abzüge größer als Überschuss → 0');
}

// ── 1) Referenzfall TRF-2026-00030 ───────────────────────────────────────
{
  const w = await welt();
  ok(near(n('SELECT gross_amount FROM invoices WHERE id = ?', [w.invId]), 250), 'REF Kundenrechnung 250 (voller Verkaufspreis)');
  ok(s('SELECT customer_id FROM invoices WHERE id = ?', [w.invId]) === 'cust-1', 'REF Rechnung an den Endkunden');
  ok(near(invVat(w.invId), 10.909), `REF Margin-VAT 10,909 (${invVat(w.invId)})`);
  ok(!/agent|TRF-|approval/i.test(s('SELECT COALESCE(notes, \'\') FROM invoices WHERE id = ?', [w.invId])), 'REF keine Agentenangaben auf der Kundenrechnung');
  ok(near(st(w.tid).share, 60) && near(st(w.tid).outstanding, 60), `REF Agentenanteil 60 sofort mit der Rechnung (${JSON.stringify(st(w.tid))})`);
  ok(near(payable(), 60) && near(bal('AGENT_COMMISSION'), 60), 'REF Provision als Aufwand 60 an Verbindlichkeit 60');
  ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 0), 'REF die alte Verkaufsforderung an den Agenten ist zurückgenommen');
  ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-1'), 250), 'REF der Endkunde schuldet 250 (vor Zahlung)');
  ok(near(bal('COGS'), 130), `REF Wareneinsatz genau einmal 130 (${bal('COGS')})`);
  ok(n("SELECT COUNT(*) FROM invoices WHERE status != 'CANCELLED'") === 1, 'REF genau eine Rechnung, kein doppelter Umsatz');
  ok(s("SELECT mode FROM agent_transfer_collection WHERE transfer_id = ?", [w.tid]) === 'CUSTOMER', 'REF Abrechnungsart CUSTOMER am Transfer');
  ok(!s("SELECT customer_id FROM agents WHERE id = (SELECT agent_id FROM agent_transfers WHERE id = ?)", [w.tid]).includes('cust-1'), 'REF der Agent wird nicht zum Endkunden umgehängt');
  ok(balanced(), 'REF Hauptbuch ausgeglichen');
  // Kundenzahlung: Agentenschuld bleibt unverändert (unabhängig von Zahlungen).
  pay(w.invId, 250, 'cash');
  ok(near(st(w.tid).share, 60) && n("SELECT COUNT(*) FROM agent_share_movements WHERE transfer_id = ? AND kind = 'SHARE'", [w.tid]) === 1,
    'REF Barzahlung ändert den Anteil nicht (keine Differenzbuchung)');
  // Lesen am PC2: dieselben Zahlen über store.agents.get.
  const t = useAgentStore.getState().transfers.find((x) => x.id === w.tid)!;
  ok(t.collectionMode === 'CUSTOMER' && near(t.agentShare?.outstanding ?? -1, 60), 'READ Transfer trägt Abrechnungsart und Anteil (PC2 liest dasselbe)');
  const fig = statement.agentStatementFigures(useAgentStore.getState().transfers);
  ok(near(fig.payable, 60) && near(fig.receivable, 0), 'STATEMENT Verbindlichkeit 60, keine Forderung — getrennt');
  ok(/Agent Settlement Statement/.test(statement.agentStatementHtml({
    agent: useAgentStore.getState().agents[0], transfers: useAgentStore.getState().transfers, movements: useAgentStore.getState().shareMovements,
    itemLabel: () => 'Rolex', invoiceLabel: () => 'INV-1',
  })), 'STATEMENT druckbar (HTML)');
}

// ── 2) Abzugskombinationen × VAT-Arten ─────────────────────────────────────
for (const scheme of ['MARGIN', 'VAT_10', 'ZERO'] as const) {
  for (const [dv, dc] of [[false, false], [true, false], [false, true], [true, true]] as const) {
    const w = await welt({ scheme, deductVat: dv, deductCardFees: dc });
    pay(w.invId, 250, 'card', 'normal');
    const vat = invVat(w.invId), fee = fees(w.invId);
    const want = r3(Math.max(0, 120 - (dv ? vat : 0) - (dc ? fee : 0)) * 0.5);
    ok(fee > 0, `${scheme} Karte erzeugt Kartengebühr (${fee})`);
    ok(near(st(w.tid).share, want), `${scheme} vat=${dv} fee=${dc}: Anteil ${st(w.tid).share} = ${want}`);
    ok(near(payable(), want) && near(bal('AGENT_COMMISSION'), want), `${scheme} vat=${dv} fee=${dc}: Hauptbuch = Anteil`);
    ok(near(bal('COGS'), 130) && balanced(), `${scheme} vat=${dv} fee=${dc}: Wareneinsatz einmal, ausgeglichen`);
    if (scheme === 'ZERO') ok(near(vat, 0), 'ZERO keine VAT');
    if (scheme === 'VAT_10') ok(near(vat, r3(250 / 11)), `VAT_10 VAT = 250/11 (${vat})`);
  }
}

// ── 3) Kartengebühren: Amex und gemischte Zahlungen ───────────────────────
{
  const w = await welt({ deductCardFees: true });
  pay(w.invId, 250, 'card', 'amex');
  const amex = fees(w.invId);
  ok(near(amex, 6.25), `AMEX 2,5 % = 6,25 (${amex})`);
  ok(near(st(w.tid).share, r3((120 - amex) / 2)), `AMEX Anteil nach Amex-Gebühr (${st(w.tid).share})`);
  const m = await welt({ deductCardFees: true });
  pay(m.invId, 100, 'cash');
  ok(near(st(m.tid).share, 60), 'MIXED nach Barteil noch keine Gebühr');
  pay(m.invId, 150, 'card', 'normal');
  const f = fees(m.invId);
  ok(near(f, 3.3), `MIXED Gebühr nur auf den Kartenteil (${f})`);
  ok(near(st(m.tid).share, r3((120 - f) / 2)) && n("SELECT COUNT(*) FROM agent_share_movements WHERE transfer_id = ? AND kind = 'SHARE'", [m.tid]) === 2,
    'MIXED nur die Differenz wird gebucht (zweite SHARE-Bewegung)');
  ok(near(payable(), st(m.tid).share) && balanced(), 'MIXED keine doppelte Kostenbuchung');
}

// ── 4) Full-Modell, Agent collected (Regression), alter PC2 ───────────────
{
  const w = await welt({ model: 'full' });
  ok(st(w.tid).share === 0 && n('SELECT COUNT(*) FROM agent_share_movements') === 0 && near(payable(), 0),
    'FULL kein Agentenanteil, keine Buchung');
  ok(near(n('SELECT gross_amount FROM invoices WHERE id = ?', [w.invId]), 250), 'FULL Kundenrechnung trotzdem 250');

  const a = await welt({ convert: false });
  const settlement = n('SELECT settlement_amount FROM agent_transfers WHERE id = ?', [a.tid]);
  ok(near(settlement, 190), `AGENT Abrechnungsbetrag wie bisher 130 + 50 % von 120 = 190 (${settlement})`);
  // Alter PC2 (v0.8.101): Rumpf ohne collection-Felder → „Agent collected", exakt wie bisher.
  const old = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: a.tid, customerId: 'cust-2', expectedRevision: trev(a.tid) });
  ok(old.kind === 'ok', `AGENT alter Rumpf läuft (${code(old)})`);
  const inv = String(val(old).invoiceId);
  ok(near(n('SELECT gross_amount FROM invoices WHERE id = ?', [inv]), 190), 'AGENT Rechnung über den Abrechnungsbetrag (190) — unverändert');
  ok(n('SELECT COUNT(*) FROM agent_share_movements') === 0 && near(payable(), 0), 'AGENT keine VAT-/Gebührenabzüge, kein Agentenanteil');
  ok(s('SELECT COALESCE(mode, \'AGENT\') FROM agent_transfer_collection WHERE transfer_id = ?', [a.tid]) !== 'CUSTOMER', 'AGENT keine falsche Abrechnungsart');
  ok(n('SELECT COUNT(*) FROM agent_transfer_collection WHERE transfer_id = ?', [a.tid]) === 0, 'AGENT ohne Abzüge keine Abrechnungszeile (nichts geändert ⇒ nichts geschrieben)');
  pay(inv, 190, 'card', 'normal');
  ok(n('SELECT COUNT(*) FROM agent_share_movements') === 0, 'AGENT Kartenzahlung erzeugt keinen Agentenanteil');
  ok(wirft(() => life.parseConvertTransfer({ transferId: 't', customerId: 'c', expectedRevision: 1, deductVat: true })) !== '',
    'PAYLOAD Abzüge ohne „I collected" werden abgewiesen');
  ok(wirft(() => life.parseConvertTransfers({ transfers: [{ id: 't', expectedRevision: 1 }], customerId: 'c', collection: 'CUSTOMER' })) !== '',
    'PAYLOAD Sammelrechnung nimmt kein „I collected"');
  ok(rules.transferICollectedBlocker({ status: 'sold', invoiceId: null, actualSalePrice: 250 }, { combined: true })?.code === 'I_COLLECTED_NOT_COMBINED',
    'RULE Sammelrechnung für „I collected" nicht unterstützt');
}

// ── 5) Voraussetzungen ────────────────────────────────────────────────────
{
  const a = await welt({ convert: false });
  must(await fin.runMarkSettled(deps(), identity('transfers.mark_settled'), { transferId: a.tid, amount: 50, method: 'cash', expectedRevision: trev(a.tid) }), 'settle');
  const r = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: a.tid, customerId: 'cust-1', expectedRevision: trev(a.tid), collection: 'CUSTOMER' });
  ok(r.kind === 'rejected' && code(r) === 'I_COLLECTED_AGENT_PAID', `PRE Agentenzahlung wird nie still zur Endkundenzahlung (${code(r)})`);
  const b = await welt({ convert: false, productId: 'p2', fresh: false });
  const r2 = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: b.tid, customerId: 'cust-2', expectedRevision: trev(b.tid), collection: 'CUSTOMER' });
  ok(r2.kind === 'rejected' && code(r2) === 'I_COLLECTED_BILL_TO_AGENT', `PRE die Kundenrechnung geht nicht an den Agenten (${code(r2)})`);
  const r3x = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: b.tid, autoCustomer: true, expectedRevision: trev(b.tid), collection: 'CUSTOMER' });
  ok(r3x.kind === 'rejected' && code(r3x) === 'I_COLLECTED_NEEDS_END_CUSTOMER', `PRE kein Auto-Kunde aus dem Agenten (${code(r3x)})`);
}

// ── 6) Zahlungen, Überzahlung → Rückforderung, Rückzahlung, Retouren ───────
{
  const w = await welt();
  pay(w.invId, 250, 'cash');
  const d = deps();
  const p1 = await shareCmd.runShareMovement(d, identity('agents.share_movement', '9001'),
    { action: 'pay', transferId: w.tid, amount: 20, method: 'cash', date: TODAY });
  ok(p1.kind === 'ok' && near(st(w.tid).outstanding, 40), `PAY Teilzahlung 20 → offen 40 (${code(p1)})`);
  const again = await shareCmd.runShareMovement(d, identity('agents.share_movement', '9001'),
    { action: 'pay', transferId: w.tid, amount: 20, method: 'cash', date: TODAY });
  ok(again.kind === 'ok' && (again as { replayed?: boolean }).replayed === true
    && n("SELECT COUNT(*) FROM agent_share_movements WHERE kind = 'PAYMENT'") === 1, 'PAY Wiederholung derselben Kennung bucht nicht doppelt');
  const over = await shareCmd.runShareMovement(d, identity('agents.share_movement'), { action: 'pay', transferId: w.tid, amount: 41, method: 'bank', date: TODAY });
  ok(over.kind === 'rejected' && code(over) === 'AGENT_SHARE_OVERPAY', 'PAY mehr als offen: Nein');
  const fut = await shareCmd.runShareMovement(d, identity('agents.share_movement'), { action: 'pay', transferId: w.tid, amount: 1, method: 'bank', date: '2999-01-01' });
  ok(fut.kind === 'rejected' && code(fut) === 'AGENT_SHARE_DATE_FUTURE', 'PAY Zahlungsdatum in der Zukunft: Nein');
  const early = await shareCmd.runShareMovement(d, identity('agents.share_movement'), { action: 'pay', transferId: w.tid, amount: 1, method: 'bank', date: '2020-01-01' });
  ok(early.kind === 'rejected' && code(early) === 'CORRECTION_BEFORE_OPENING_CUTOFF', 'PAY vor dem Buchungsstichtag: Nein');
  must(await shareCmd.runShareMovement(d, identity('agents.share_movement'), { action: 'pay', transferId: w.tid, amount: 40, method: 'benefit', date: TODAY }), 'pay2');
  ok(near(st(w.tid).outstanding, 0) && near(payable(), 0) && near(bal('BENEFIT') + bal('CASH') + bal('BANK') - 250, -60),
    'PAY voll bezahlt: Verbindlichkeit 0, Geld 60 hinaus (Kasse/Benefit)');
  // Undo Convert ist jetzt gesperrt (Agentenauszahlung).
  ok(wirft(() => imHaus(() => house.undoTransferConversionInHouse(w.tid, 'branch-main'))) === 'I_COLLECTED_SHARE_SETTLED',
    'UNDO gesperrt nach Agentenauszahlung');
  // Teilretoure 50 → Rechnung 200 → Anteil 35 → Rückforderung 25.
  imHaus(() => useCreditNoteStore.getState().createCreditNote({
    invoiceId: w.invId, customerId: 'cust-1', totalAmount: 50, vatAmount: 0, cashRefundAmount: 50, receivableCancelAmount: 0, refundMethod: 'cash',
  }));
  ok(near(st(w.tid).share, 35) && near(st(w.tid).outstanding, -25), `RETURN Teilerstattung 50: Anteil 35, Rückforderung 25 (${JSON.stringify(st(w.tid))})`);
  ok(n("SELECT COUNT(*) FROM agent_share_movements WHERE kind = 'SHARE' AND amount < 0") === 1, 'RETURN nur Differenzbuchung (−25)');
  ok(near(bal('COMMISSION_PAYABLE_AGENT'), 25), 'RETURN Rückforderung sichtbar (Soll-Saldo 25 auf dem Agentenkonto)');
  const payMore = await shareCmd.runShareMovement(d, identity('agents.share_movement'), { action: 'pay', transferId: w.tid, amount: 1, method: 'cash', date: TODAY });
  ok(payMore.kind === 'rejected', 'RECLAIM keine weitere Auszahlung bei Überzahlung');
  must(await shareCmd.runShareMovement(d, identity('agents.share_movement'), { action: 'repay', transferId: w.tid, amount: 25, method: 'cash', date: TODAY }), 'repay');
  ok(near(st(w.tid).outstanding, 0) && near(bal('COMMISSION_PAYABLE_AGENT'), 0), 'REPAY Rückzahlung gleicht aus');
  ok(balanced(), 'REPAY ausgeglichen');
  // Storno einer Zahlung (mit Grund).
  const pid = s("SELECT id FROM agent_share_movements WHERE kind = 'PAYMENT' AND method = 'benefit'");
  ok(wirft(() => shareCmd.parseShareMovement({ action: 'reverse', movementId: pid, reason: '' })) === 'AGENT_SHARE_PAYLOAD_INVALID', 'REVERSE ohne Grund: Nein');
  must(await shareCmd.runShareMovement(d, identity('agents.share_movement'), { action: 'reverse', movementId: pid, reason: 'wrong method' }), 'reverse');
  ok(near(st(w.tid).outstanding, 40) && s('SELECT reverse_reason FROM agent_share_movements WHERE id = ?', [pid]) === 'wrong method',
    'REVERSE Zahlung storniert, offen wieder 40, Grund protokolliert');
  ok(n("SELECT COUNT(*) FROM audit_log WHERE entity_type = 'agent_share_movements'") >= 4, 'AUDIT jede Handlung im Protokoll');
  // Vollständige Retoure → Anteil 0.
  imHaus(() => useCreditNoteStore.getState().createCreditNote({
    invoiceId: w.invId, customerId: 'cust-1', totalAmount: 200, vatAmount: 0, cashRefundAmount: 200, receivableCancelAmount: 0, refundMethod: 'cash',
  }));
  // Stand: gezahlt 20 (die 40 storniert), vom Agenten zurückgezahlt 25 → nach voller Retoure schulden WIR dem Agenten 5.
  ok(near(st(w.tid).share, 0) && near(st(w.tid).outstanding, 5), `RETURN voll: Anteil 0, Saldo aus Zahlung/Rückzahlung bleibt nachvollziehbar (${JSON.stringify(st(w.tid))})`);
}

// ── 7) Abzüge nachträglich ändern (Primary == PC2), Fassung ───────────────
{
  const w = await welt();
  pay(w.invId, 250, 'card', 'normal');
  ok(near(st(w.tid).share, 60), 'FLAGS vorher 60');
  const stale = await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: w.tid, expectedRevision: trev(w.tid) - 1, deductVat: true, deductCardFees: true });
  ok(stale.kind === 'rejected' && code(stale) === 'RECORD_CHANGED', 'FLAGS alte Fassung: Nein');
  must(await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: w.tid, expectedRevision: trev(w.tid), deductVat: true, deductCardFees: true }), 'flags');
  const want = r3((120 - invVat(w.invId) - fees(w.invId)) / 2);
  ok(near(st(w.tid).share, want) && near(payable(), want), `FLAGS Neuberechnung nur als Differenz (${st(w.tid).share} = ${want})`);
  // Vor dem Verkauf/der Rechnung: Vorwahl, übernommen bei Create Invoice.
  const b = await welt({ convert: false, productId: 'p2', fresh: false });
  must(await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: b.tid, expectedRevision: trev(b.tid), deductVat: true, deductCardFees: false }), 'preflags');
  reload();
  const t = useAgentStore.getState().transfers.find((x) => x.id === b.tid)!;
  ok(t.deductVat === true && t.deductCardFees === false && t.collectionMode === 'AGENT', 'FLAGS Vorwahl am Transfer, Abrechnungsart unverändert AGENT');
  ok(n('SELECT COUNT(*) FROM agent_share_movements WHERE transfer_id = ?', [b.tid]) === 0, 'FLAGS Vorwahl bucht nichts');
  // Beim Anlegen (PC2-Rumpf) und beim Verkauf.
  seedProduct('p3', 100, 'MARGIN');
  const c = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), {
    customerId: 'cust-2', productId: 'p3', agentPrice: 120, settlementModel: 'split', excessSplitPct: 50, deductCardFees: true,
  }), 'create-flags');
  ok(share.readCollection(String(c.transferId)).deductCardFees === true && share.readCollection(String(c.transferId)).deductVat === false,
    'FLAGS beim Transfer gewählt');
  must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'),
    { transferId: String(c.transferId), salePrice: 200, expectedRevision: trev(String(c.transferId)), deductVat: true, deductCardFees: false }), 'sold-flags');
  ok(share.readCollection(String(c.transferId)).deductVat === true && share.readCollection(String(c.transferId)).deductCardFees === false,
    'FLAGS beim Verkauf übernommen');
}

// ── 8) Manuelle Verrechnung mit einer Agent-collected-Forderung ───────────
{
  const w = await welt();
  const a = await welt({ convert: false, productId: 'p2', fresh: false });
  const arAgentBefore = bal('ACCOUNTS_RECEIVABLE', 'cust-2');
  ok(near(arAgentBefore, 190), `OFFSET Forderung an den Agenten 190 (${arAgentBefore})`);
  const r = await shareCmd.runShareMovement(deps(), identity('agents.share_movement'),
    { action: 'offset', transferId: w.tid, targetTransferId: a.tid, amount: 30, date: TODAY });
  ok(r.kind === 'ok', `OFFSET läuft (${code(r)})`);
  ok(near(st(w.tid).outstanding, 30) && near(payable(), 30), 'OFFSET Agentenanteil um 30 gemindert');
  ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 160) && near(n('SELECT settlement_paid_amount FROM agent_transfers WHERE id = ?', [a.tid]), 30),
    'OFFSET Forderung an den Agenten um 30 gemindert, am Transfer als bezahlt');
  ok(n("SELECT COUNT(*) FROM ledger_entries WHERE source_module = 'AGENT_SHARE' AND account IN ('CASH','BANK','BENEFIT')") === 0, 'OFFSET ohne Geldbewegung');
  // Nie automatisch: die Rechnung allein hat nichts verrechnet (oben 0 OFFSET vor dem Befehl).
  const tooMuch = await shareCmd.runShareMovement(deps(), identity('agents.share_movement'),
    { action: 'offset', transferId: w.tid, targetTransferId: a.tid, amount: 31, date: TODAY });
  ok(tooMuch.kind === 'rejected', 'OFFSET mehr als offen: Nein');
  // Der verrechnete Transfer lässt sich nicht still umwandeln/löschen.
  const conv = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: a.tid, customerId: 'cust-2', expectedRevision: trev(a.tid) });
  ok(conv.kind === 'rejected' && code(conv) === 'TRANSFER_HAS_AGENT_OFFSET', `OFFSET Ziel nicht umwandelbar (${code(conv)})`);
  const mid = s("SELECT id FROM agent_share_movements WHERE kind = 'OFFSET'");
  must(await shareCmd.runShareMovement(deps(), identity('agents.share_movement'), { action: 'reverse', movementId: mid, reason: 'agent paid cash instead' }), 'rev-offset');
  ok(near(st(w.tid).outstanding, 60) && near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 190)
    && near(n('SELECT settlement_paid_amount FROM agent_transfers WHERE id = ?', [a.tid]), 0), 'OFFSET Storno stellt beide Seiten wieder her');
  ok(balanced(), 'OFFSET ausgeglichen');
  const other = statement.agentStatementFigures((reload(), useAgentStore.getState().transfers));
  ok(near(other.receivable, 190) && near(other.payable, 60), 'STATEMENT Forderung 190 und Verbindlichkeit 60 getrennt');
}

// ── 9) Undo Convert und Rechnungsstorno ───────────────────────────────────
{
  const w = await welt();
  const out = imHaus(() => house.undoTransferConversionInHouse(w.tid, 'branch-main'));
  reload();
  ok(out.invoiceReversed && near(st(w.tid).share, 0) && near(payable(), 0) && near(bal('AGENT_COMMISSION'), 0),
    `UNDO ohne Auszahlung: Rechnung storniert, Anteil 0 (${JSON.stringify(st(w.tid))})`);
  ok(share.readCollection(w.tid).mode === 'AGENT' && !s('SELECT COALESCE(invoice_id, \'\') FROM agent_transfers WHERE id = ?', [w.tid]),
    'UNDO Transfer wieder „sold" ohne Rechnung, Abrechnungsart zurück');
  ok(near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 190) && near(bal('ACCOUNTS_RECEIVABLE', 'cust-1'), 0), 'UNDO Verkaufsforderung an den Agenten wieder da');
  ok(near(bal('COGS'), 130) && balanced(), 'UNDO Wareneinsatz einmal, ausgeglichen');
  // Danach erneut „I collected": wieder 60, keine Altlast.
  must(await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: w.tid, customerId: 'cust-1', expectedRevision: trev(w.tid), collection: 'CUSTOMER' }), 'reconvert');
  ok(near(st(w.tid).share, 60) && near(payable(), 60) && near(bal('COGS'), 130), 'UNDO erneut umgewandelt: 60, kein doppelter Wareneinsatz');
}

// ── 10) Atomarer Rückbau ──────────────────────────────────────────────────
{
  const w = await welt({ convert: false });
  DB.run("CREATE TRIGGER t_boom BEFORE INSERT ON agent_share_movements BEGIN SELECT RAISE(ABORT, 'boom'); END;");
  const invBefore = n('SELECT COUNT(*) FROM invoices'), ledBefore = n('SELECT COUNT(*) FROM ledger_entries');
  const r = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: w.tid, customerId: 'cust-1', expectedRevision: trev(w.tid), collection: 'CUSTOMER' }).catch((e) => ({ kind: 'threw', e }));
  ok((r as { kind: string }).kind !== 'ok', `ATOMIC Convert scheitert am Agentenanteil (${(r as { kind: string }).kind})`);
  ok(n('SELECT COUNT(*) FROM invoices') === invBefore && n('SELECT COUNT(*) FROM ledger_entries') === ledBefore
    && !s('SELECT COALESCE(invoice_id, \'\') FROM agent_transfers WHERE id = ?', [w.tid])
    && n("SELECT COUNT(*) FROM agent_transfer_collection WHERE mode = 'CUSTOMER'") === 0,
    'ATOMIC keine Rechnung, keine Buchung, keine Abrechnungsart — alles zurückgerollt');
  DB.run('DROP TRIGGER t_boom');
  must(await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: w.tid, customerId: 'cust-1', expectedRevision: trev(w.tid), collection: 'CUSTOMER', deductCardFees: true }), 'convert-after');
  reload();
  const inv = s('SELECT invoice_id FROM agent_transfers WHERE id = ?', [w.tid]);
  DB.run("CREATE TRIGGER t_boom2 BEFORE INSERT ON agent_share_movements BEGIN SELECT RAISE(ABORT, 'boom'); END;");
  const payBefore = n('SELECT COUNT(*) FROM payments');
  const e = wirft(() => pay(inv, 250, 'card', 'normal'));
  ok(e !== '' && n('SELECT COUNT(*) FROM payments') === payBefore && fees(inv) === 0,
    `ATOMIC Kartenzahlung ohne passenden Agentenanteil wird nicht gespeichert (fail closed: ${e.slice(0, 60)})`);
  DB.run('DROP TRIGGER t_boom2');
  pay(inv, 250, 'card', 'normal');
  ok(near(st(w.tid).share, r3((120 - fees(inv)) / 2)) && balanced(), 'ATOMIC danach normal: Anteil nach Gebühr');
}

// ── 12) Abschlussprüfung 03.12.: alter PC2, Rückforderung, Agentenzahlungen, Our Price ≠ Einkauf, VAT-Sperre ──
{
  // A) Alter PC2: ein für „I collected" vorgesehener Transfer (Abzüge gewählt) wird nicht still „Agent collected".
  const a = await welt({ convert: false });
  must(await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: a.tid, expectedRevision: trev(a.tid), deductVat: true, deductCardFees: false }), 'pc2-flags');
  const vorInv = n("SELECT COUNT(*) FROM invoices");
  const alt = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: a.tid, customerId: 'cust-2', expectedRevision: trev(a.tid) });
  ok(alt.kind === 'rejected' && code(alt) === 'TRANSFER_COLLECTION_CHOICE_REQUIRED', `PC2ALT Rumpf ohne Wahl bei gewählten Abzügen: Nein am Primary (${code(alt)})`);
  ok(n("SELECT COUNT(*) FROM invoices") === vorInv && near(bal('ACCOUNTS_RECEIVABLE', 'cust-2'), 190) && share.readCollection(a.tid).mode === 'AGENT',
    'PC2ALT nichts geändert (keine Rechnung, Forderung 190, Art AGENT)');
  const altMany = await life.runConvertTransfers(deps(), identity('transfers.convert_many_to_invoice'),
    { transfers: [{ id: a.tid, expectedRevision: trev(a.tid) }], customerId: 'cust-2' });
  ok(altMany.kind === 'rejected' && code(altMany) === 'TRANSFER_COLLECTION_CHOICE_REQUIRED', `PC2ALT Sammelrechnung ohne Wahl: Nein (${code(altMany)})`);
  ok(rules.transferConvertBody({ id: a.tid, revision: 1, deductVat: true }, { customerId: 'cust-2' }).collection === 'AGENT'
    && rules.transferConvertBody({ id: a.tid, revision: 1 }, { customerId: 'cust-2' }).collection === undefined
    && rules.transferConvertManyBody([{ id: a.tid, revision: 1, deductCardFees: true }], { customerId: 'cust-2' }).collection === 'AGENT',
    'PC2NEU der aktuelle PC2 nennt „Agent collected" ausdrücklich, nur wenn Abzüge gewählt sind (sonst Rumpf wie bisher)');
  ok(wirft(() => life.parseConvertTransfers({ transfers: [{ id: 't', expectedRevision: 1 }], customerId: 'c', collection: 'CUSTOMER' })) !== '',
    'PC2NEU Sammelrechnung nie „I collected"');
  const neu = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: a.tid, customerId: 'cust-2', expectedRevision: trev(a.tid), collection: 'AGENT' });
  ok(neu.kind === 'ok' && near(n('SELECT gross_amount FROM invoices WHERE id = ?', [String(val(neu).invoiceId)]), 190)
    && n('SELECT COUNT(*) FROM agent_share_movements') === 0 && near(payable(), 0),
    `PC2NEU bewusst „Agent collected": Rechnung 190 wie bisher, kein Anteil, Abzüge wirkungslos (${code(neu)})`);
  // Ohne Abzüge bleibt der alte Rumpf, wie er war (siehe 4) — kein Bruch für den alten PC2.
}
{
  // B) Rückforderung: Teilrückzahlung (Cash + Bank) und manuelle Verrechnung mit einem offenen Anteil desselben Agenten.
  const x = await welt();
  pay(x.invId, 250, 'cash');
  must(await shareCmd.runShareMovement(deps(), identity('agents.share_movement'), { action: 'pay', transferId: x.tid, amount: 60, method: 'cash', date: TODAY }), 'x-pay');
  imHaus(() => useCreditNoteStore.getState().createCreditNote({
    invoiceId: x.invId, customerId: 'cust-1', totalAmount: 50, vatAmount: 0, cashRefundAmount: 50, receivableCancelAmount: 0, refundMethod: 'cash',
  }));
  ok(near(st(x.tid).outstanding, -25), `RECLAIM nach Teilretoure: Agent schuldet 25 zurück (${st(x.tid).outstanding})`);
  const y = await welt({ productId: 'p2', fresh: false });
  ok(near(st(y.tid).outstanding, 60), 'RECLAIM zweiter Transfer: wir schulden 60');
  ok(n("SELECT COUNT(*) FROM agent_share_movements WHERE method = 'offset'") === 0, 'RECLAIM nie automatisch verrechnet');
  const zuviel = await shareCmd.runShareMovement(deps(), identity('agents.share_movement'),
    { action: 'offset_reclaim', transferId: x.tid, targetTransferId: y.tid, amount: 26, date: TODAY });
  ok(zuviel.kind === 'rejected' && code(zuviel) === 'AGENT_SHARE_NOTHING_TO_RECLAIM', `RECLAIM-OFFSET mehr als Rückforderung: Nein (${code(zuviel)})`);
  const payableVor = payable();
  const off = await shareCmd.runShareMovement(deps(), identity('agents.share_movement', '9301'),
    { action: 'offset_reclaim', transferId: x.tid, targetTransferId: y.tid, amount: 10, date: TODAY });
  ok(off.kind === 'ok' && near(st(x.tid).outstanding, -15) && near(st(y.tid).outstanding, 50), `RECLAIM-OFFSET 10: Rückforderung 15, offen 50 (${code(off)})`);
  ok(near(payable(), payableVor) && n("SELECT COUNT(*) FROM ledger_entries WHERE source_module = 'AGENT_SHARE' AND account IN ('CASH','BANK','BENEFIT') AND json_extract(metadata_json, '$.reclaimOffset') = 1") === 0
    && balanced(), 'RECLAIM-OFFSET ohne Geld, Agentensaldo unverändert, ausgeglichen');
  const nochmal = await shareCmd.runShareMovement(deps(), identity('agents.share_movement', '9301'),
    { action: 'offset_reclaim', transferId: x.tid, targetTransferId: y.tid, amount: 10, date: TODAY });
  ok(nochmal.kind === 'ok' && (nochmal as { replayed?: boolean }).replayed === true && near(st(x.tid).outstanding, -15),
    'RECLAIM-OFFSET Wiederholung derselben Kennung bucht nicht doppelt');
  // Storno von der Seite des Ziels storniert beide Zeilen.
  const ySeite = s("SELECT id FROM agent_share_movements WHERE transfer_id = ? AND method = 'offset'", [y.tid]);
  must(await shareCmd.runShareMovement(deps(), identity('agents.share_movement'), { action: 'reverse', movementId: ySeite, reason: 'agent paid cash' }), 'rev-pair');
  ok(near(st(x.tid).outstanding, -25) && near(st(y.tid).outstanding, 60)
    && n("SELECT COUNT(*) FROM agent_share_movements WHERE method = 'offset' AND reversed_at IS NOT NULL") === 2 && balanced(),
    'RECLAIM-OFFSET Storno: beide Seiten zurück, ausgeglichen');
  // Wieder verrechnen 10, dann Rest per Teilrückzahlungen Cash 5 + Bank 10 → abgeschlossen.
  must(await shareCmd.runShareMovement(deps(), identity('agents.share_movement'),
    { action: 'offset_reclaim', transferId: x.tid, targetTransferId: y.tid, amount: 10, date: TODAY }), 'off2');
  must(await shareCmd.runShareMovement(deps(), identity('agents.share_movement'), { action: 'repay', transferId: x.tid, amount: 5, method: 'cash', date: TODAY }), 'rp1');
  ok(near(st(x.tid).outstanding, -10), 'RECLAIM Teilrückzahlung Cash 5 → noch 10');
  must(await shareCmd.runShareMovement(deps(), identity('agents.share_movement'), { action: 'repay', transferId: x.tid, amount: 10, method: 'bank', date: TODAY }), 'rp2');
  ok(near(st(x.tid).outstanding, 0) && near(st(y.tid).outstanding, 50) && near(payable(), 50) && balanced(),
    'RECLAIM abgeschlossen (Verrechnung 10 + Cash 5 + Bank 10); am zweiten Transfer offen 50 = Verbindlichkeit 50');
  const zuruck = await shareCmd.runShareMovement(deps(), identity('agents.share_movement'), { action: 'repay', transferId: x.tid, amount: 1, method: 'cash', date: TODAY });
  ok(zuruck.kind === 'rejected', 'RECLAIM nach Abschluss keine weitere Rückzahlung');
  const figs = statement.agentStatementFigures((reload(), useAgentStore.getState().transfers));
  ok(near(figs.reclaim, 0) && near(figs.payable, 50), `STATEMENT nach Abschluss: Rückforderung 0, Verbindlichkeit 50 (${JSON.stringify({ r: figs.reclaim, p: figs.payable })})`);
}
{
  // C) Bereits erhaltene Agentenzahlung: kein Wechsel zu „I collected", nichts übernommen, nichts geändert.
  const a = await welt({ convert: false });
  must(await fin.runMarkSettled(deps(), identity('transfers.mark_settled'), { transferId: a.tid, amount: 50, method: 'cash', expectedRevision: trev(a.tid) }), 'settle');
  const vorher = JSON.stringify([n('SELECT COUNT(*) FROM invoices'), n('SELECT COUNT(*) FROM payments'), bal('ACCOUNTS_RECEIVABLE', 'cust-2'), bal('CASH'),
    n('SELECT settlement_paid_amount FROM agent_transfers WHERE id = ?', [a.tid])]);
  const r = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: a.tid, customerId: 'cust-1', expectedRevision: trev(a.tid), collection: 'CUSTOMER' });
  const nachher = JSON.stringify([n('SELECT COUNT(*) FROM invoices'), n('SELECT COUNT(*) FROM payments'), bal('ACCOUNTS_RECEIVABLE', 'cust-2'), bal('CASH'),
    n('SELECT settlement_paid_amount FROM agent_transfers WHERE id = ?', [a.tid])]);
  ok(code(r) === 'I_COLLECTED_AGENT_PAID' && vorher === nachher && n('SELECT COUNT(*) FROM agent_share_movements') === 0,
    `AGENTPAID Agentenzahlung wird keine Endkundenzahlung: Nein, nichts geändert (${vorher})`);
  const umgekehrt = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: a.tid, customerId: 'cust-2', expectedRevision: trev(a.tid) });
  ok(umgekehrt.kind === 'ok' && n("SELECT COUNT(*) FROM invoices WHERE customer_id = 'cust-1'") === 0,
    'AGENTPAID „Agent collected" bleibt möglich (Zahlung zieht wie bisher in die Agentenrechnung, nie zum Endkunden)');
  // Nach einer „I collected"-Rechnung lässt sich nicht still auf eine Agentenabrechnung zurückschalten (Abrechnung am Transfer).
  const w = await welt({ productId: 'p2', fresh: false });
  const settle = await fin.runMarkSettled(deps(), identity('transfers.mark_settled'), { transferId: w.tid, amount: 10, method: 'cash', expectedRevision: trev(w.tid) });
  ok(settle.kind === 'rejected' && near(st(w.tid).share, 60), `AGENTPAID an einem „I collected"-Transfer keine Agentenzahlung (${code(settle)})`);
}
{
  // D) Our Price ≠ tatsächlicher Einkauf: Anteil aus Our Price, Wareneinsatz und Margin-VAT aus dem Einkauf.
  const w = await welt({ our: 150, cost: 130 });
  ok(near(st(w.tid).share, 50) && near(bal('COGS'), 130) && near(invVat(w.invId), r3(120 / 11)) && near(n('SELECT gross_amount FROM invoices WHERE id = ?', [w.invId]), 250),
    `OURPRICE 150 / Einkauf 130: Anteil 50 (aus Our Price), Wareneinsatz 130, Margin-VAT 10,909 (${st(w.tid).share})`);
  const v = await welt({ our: 150, cost: 130, deductVat: true });
  ok(near(st(v.tid).share, r3((100 - r3(120 / 11)) / 2)), `OURPRICE mit Deduct VAT: Rechnungs-VAT 10,909 abgezogen → ${st(v.tid).share}`);
}
{
  // E) VAT-Sperre. Gemeldet wird nur eine FINAL-Rechnung (voll bezahlt). Undo Convert geht nur ohne Zahlung — also nie bei
  //    einer gemeldeten Rechnung; der Storno läuft über invoice-reversal (assertInvoiceNotInClosedVatQuarter).
  const vl = await import('../../src/core/tax/vat-period-lock.ts');
  const [jj, mm] = TODAY.split('-').map(Number);
  const w = await welt({ fresh: false, productId: 'p9' });
  pay(w.invId, 250, 'card', 'normal');
  const u = await welt({ fresh: false, productId: 'p8' });
  DB.run(`INSERT INTO vat_filings (id, branch_id, year, quarter, filed_at, filed_by, invoice_count, snapshot_json, created_at)
    VALUES ('vf-ic', 'branch-main', ?, ?, ?, 'user-test', 0, '{}', ?)`, [jj, Math.ceil(mm / 3), new Date().toISOString(), new Date().toISOString()]);
  const fp = vl.vatFingerprint(w.invId);
  ok(s('SELECT status FROM invoices WHERE id = ?', [w.invId]) === 'FINAL' && !!fp, 'VATLOCK voll bezahlt: FINAL, in der VAT-Meldung des eingereichten Quartals');
  const vor = JSON.stringify([st(w.tid), bal('AGENT_COMMISSION'), bal('COGS')]);
  const e = wirft(() => imHaus(() => house.undoTransferConversionInHouse(w.tid, 'branch-main')));
  ok(e === 'TRANSFER_INVOICE_PAID' && JSON.stringify([st(w.tid), bal('AGENT_COMMISSION'), bal('COGS')]) === vor,
    `VATLOCK Undo Convert einer gemeldeten Rechnung: Nein, nichts geändert (${e})`);
  // Neuberechnung des Anteils (Abzüge geändert) ändert nur Aufwand/Verbindlichkeit — die gemeldeten VAT-Daten bleiben gleich.
  must(await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: w.tid, expectedRevision: trev(w.tid), deductVat: true, deductCardFees: true }), 'vat-flags');
  ok(vl.vatFingerprint(w.invId)?.data === fp?.data && near(st(w.tid).share, r3((120 - invVat(w.invId) - fees(w.invId)) / 2)),
    'VATLOCK Neuberechnung im eingereichten Quartal: VAT-Meldung unverändert, nur der Anteil (Differenz)');
  // Unbezahlt = nicht gemeldet ⇒ Undo bleibt möglich, die Meldung ist nicht betroffen.
  ok(vl.vatFingerprint(u.invId) === null, 'VATLOCK unbezahlte „I collected"-Rechnung steht nicht in der VAT-Meldung');
  const out = imHaus(() => house.undoTransferConversionInHouse(u.tid, 'branch-main'));
  ok(out.invoiceReversed && near(st(u.tid).share, 0), 'VATLOCK Undo einer nicht gemeldeten Rechnung geht (Anteil 0)');
  ok(/assertInvoiceNotInClosedVatQuarter\(invoiceId\)/.test(src('src/core/invoices/invoice-reversal.ts')),
    'VATLOCK der Storno beim Undo prüft die VAT-Sperre (invoice-reversal)');
  DB.run("DELETE FROM vat_filings WHERE id = 'vf-ic'");
}

// ── 13) Vormerkung der Abrechnungsart (03.12., Finalisierung): unabhängig von den Abzügen, geschützt gegen den alten PC2 ──
{
  // A) „I collected" OHNE Abzüge bei New Transfer vorgemerkt — über den PC2-Befehl (aktueller PC2).
  resetDurabilityStateForTest(); resetTransactionHealthForTest(); freshDb();
  seedProduct('p1', 130, 'MARGIN');
  const c = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), {
    customerId: 'cust-2', productId: 'p1', agentPrice: 130, settlementModel: 'split', excessSplitPct: 50, collectionPlan: 'CUSTOMER',
  }), 'plan-create');
  const tid = String(c.transferId);
  const col = share.readCollection(tid);
  ok(col.plannedMode === 'CUSTOMER' && !col.deductVat && !col.deductCardFees && col.mode === 'AGENT' && !col.invoiceId,
    `PLAN New Transfer: „I collected" vorgemerkt, ohne Abzüge (${JSON.stringify(col)})`);
  must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'), { transferId: tid, salePrice: 250, expectedRevision: trev(tid) }), 'plan-sold');
  ok(share.readCollection(tid).plannedMode === 'CUSTOMER', 'PLAN alter Sold-Rumpf (ohne Vormerkung) lässt die Vormerkung stehen');
  // B) Alter PC2: Convert, Sammelrechnung und Agentenabrechnung — alles Nein am Primary, nichts geändert.
  const vor = JSON.stringify([n('SELECT COUNT(*) FROM invoices'), bal('ACCOUNTS_RECEIVABLE', 'cust-2'), trev(tid),
    n('SELECT settlement_paid_amount FROM agent_transfers WHERE id = ?', [tid]), n('SELECT COUNT(*) FROM ledger_entries')]);
  const alt = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: tid, customerId: 'cust-2', expectedRevision: trev(tid) });
  const altMany = await life.runConvertTransfers(deps(), identity('transfers.convert_many_to_invoice'),
    { transfers: [{ id: tid, expectedRevision: trev(tid) }], customerId: 'cust-2' });
  const altSettle = await fin.runMarkSettled(deps(), identity('transfers.mark_settled'),
    { transferId: tid, amount: 190, method: 'cash', expectedRevision: trev(tid) });
  ok(code(alt) === 'TRANSFER_COLLECTION_CHOICE_REQUIRED' && code(altMany) === 'TRANSFER_COLLECTION_CHOICE_REQUIRED',
    `PLAN alter PC2 ohne Abzüge: Convert/Sammelrechnung ohne Wahl abgewiesen (${code(alt)}, ${code(altMany)})`);
  ok(code(altSettle) === 'I_COLLECTED_PLANNED', `PLAN alter PC2: keine Agentenabrechnung auf einen „I collected"-Transfer (${code(altSettle)})`);
  ok(JSON.stringify([n('SELECT COUNT(*) FROM invoices'), bal('ACCOUNTS_RECEIVABLE', 'cust-2'), trev(tid),
    n('SELECT settlement_paid_amount FROM agent_transfers WHERE id = ?', [tid]), n('SELECT COUNT(*) FROM ledger_entries')]) === vor,
    'PLAN nichts geändert (Rechnungen, Forderung, Fassung, Zahlung, Hauptbuch)');
  // Am Primary selbst gilt dieselbe Hausregel (Agentenabrechnung).
  ok(wirft(() => imHaus(() => useAgentStore.getState().markTransferSettled(tid, 190, 'cash'))) === 'I_COLLECTED_PLANNED',
    'PLAN Primary: Agentenabrechnung ebenfalls gesperrt');
  // C) Aktueller PC2: der Rumpf nennt die Wahl, wenn vorgemerkt; eine Vormerkung „Agent collected" schlägt die Abzüge.
  ok(rules.transferConvertBody({ id: tid, revision: 1, collectionPlan: 'CUSTOMER' }, { customerId: 'cust-2' }).collection === 'AGENT'
    && rules.transferConvertBody({ id: tid, revision: 1, collectionPlan: 'AGENT', deductVat: true }, { customerId: 'cust-2' }).collection === undefined
    && rules.transferConvertManyBody([{ id: tid, revision: 1, collectionPlan: 'CUSTOMER' }], { customerId: 'cust-2' }).collection === 'AGENT'
    && rules.transferCreateBody({ customerId: 'c', productId: 'p', ourPrice: 1 }).collectionPlan === undefined,
    'PLAN Rümpfe: Wahl nur bei Vormerkung/Abzügen; ohne Vormerkung Rumpf wie bisher');
  // D) Vor der Rechnung änderbar (set_collection, Primary == PC2): auf „Agent collected" ⇒ der alte Rumpf läuft wieder.
  const rev0 = trev(tid);
  must(await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: tid, expectedRevision: trev(tid), deductVat: false, deductCardFees: false, collectionPlan: 'AGENT' }), 'plan-agent');
  ok(share.readCollection(tid).plannedMode === 'AGENT' && trev(tid) > rev0
    && n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'collection_plan'", [tid]) === 1,
    'PLAN geändert auf „Agent collected": Fassung steigt, Audit-Eintrag');
  const stale = await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: tid, expectedRevision: rev0, deductVat: false, deductCardFees: false, collectionPlan: 'CUSTOMER' });
  ok(stale.kind === 'rejected' && share.readCollection(tid).plannedMode === 'AGENT', `PLAN alte Fassung abgewiesen (${code(stale)})`);
  const altOk = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: tid, customerId: 'cust-2', expectedRevision: trev(tid) });
  ok(altOk.kind === 'ok' && near(n('SELECT gross_amount FROM invoices WHERE id = ?', [String(val(altOk).invoiceId)]), 190)
    && n('SELECT COUNT(*) FROM agent_share_movements') === 0,
    `PLAN „Agent collected" vorgemerkt: alter Rumpf rechnet wie bisher ab (190, kein Anteil) (${code(altOk)})`);
  const nach = await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: tid, expectedRevision: trev(tid), deductVat: false, deductCardFees: false, collectionPlan: 'CUSTOMER' });
  ok(nach.kind === 'rejected' && share.readCollection(tid).plannedMode === 'AGENT', `PLAN nach der Rechnung nicht mehr änderbar (${code(nach)})`);

  // E) Vormerkung beim Verkauf (mark_sold) setzen und wieder lösen; „I collected" setzt sie, Undo lässt sie stehen.
  const w = await welt({ convert: false, fresh: false, productId: 'p2' });
  ok(share.readCollection(w.tid).plannedMode === null && n('SELECT COUNT(*) FROM agent_transfer_collection WHERE transfer_id = ?', [w.tid]) === 0,
    'LEGACY ohne Vormerkung und Abzüge: keine Zeile, wie bisher');
  must(await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: w.tid, expectedRevision: trev(w.tid), deductVat: false, deductCardFees: false, collectionPlan: 'CUSTOMER' }), 'plan-c');
  useAgentStore.getState().loadTransfers();
  ok(useAgentStore.getState().getTransfer(w.tid)?.collectionPlan === 'CUSTOMER', 'PLAN reist mit dem Transfer (Store/PC2-Lesen)');
  must(await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: w.tid, expectedRevision: trev(w.tid), deductVat: false, deductCardFees: false, collectionPlan: null }), 'plan-null');
  ok(share.readCollection(w.tid).plannedMode === null, 'PLAN wieder „Not set"');
  must(await shareCmd.runSetCollection(deps(), identity('transfers.set_collection'),
    { transferId: w.tid, expectedRevision: trev(w.tid), deductVat: true, deductCardFees: false }), 'flags-only');
  ok(share.readCollection(w.tid).plannedMode === null && share.readCollection(w.tid).deductVat, 'PLAN Abzüge ohne Schlüssel collectionPlan: Vormerkung unverändert');
  must(await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: w.tid, customerId: 'cust-1', expectedRevision: trev(w.tid), collection: 'CUSTOMER', deductVat: true }), 'conv-c');
  ok(share.readCollection(w.tid).plannedMode === 'CUSTOMER' && share.readCollection(w.tid).mode === 'CUSTOMER', 'PLAN „I collected" abgerechnet ⇒ vorgemerkt CUSTOMER');
  imHaus(() => house.undoTransferConversionInHouse(w.tid, 'branch-main'));
  reload();
  ok(share.readCollection(w.tid).mode === 'AGENT' && share.readCollection(w.tid).plannedMode === 'CUSTOMER',
    'PLAN nach Undo Convert bleibt „I collected" vorgemerkt (alter PC2 weiter geschützt)');
  const altUndo = await life.runConvertTransfer(deps(), identity('transfers.convert_to_invoice'),
    { transferId: w.tid, customerId: 'cust-2', expectedRevision: trev(w.tid) });
  ok(code(altUndo) === 'TRANSFER_COLLECTION_CHOICE_REQUIRED', `PLAN nach Undo: alter PC2 weiter abgewiesen (${code(altUndo)})`);

  // F) Verkauf mit Vormerkung (mark_sold) über den PC2-Befehl.
  seedProduct('p3', 130, 'MARGIN');
  const c3 = must(await cmdS.runTransferCreate(deps(), identity('transfers.create'), {
    customerId: 'cust-2', productId: 'p3', agentPrice: 130, settlementModel: 'split', excessSplitPct: 50,
  }), 'p3');
  const t3 = String(c3.transferId);
  must(await fin.runMarkSold(deps(), identity('transfers.mark_sold'),
    { transferId: t3, salePrice: 250, expectedRevision: trev(t3), deductVat: false, deductCardFees: false, collectionPlan: 'CUSTOMER' }), 'sold-plan');
  ok(share.readCollection(t3).plannedMode === 'CUSTOMER', 'PLAN beim Verkauf gesetzt');

  // G) Rümpfe mit unbekannter Vormerkung: Nein.
  ok(wirft(() => cmdS.parseTransferCreate({ customerId: 'c', productId: 'p', agentPrice: 1, collectionPlan: 'X' })) !== ''
    && wirft(() => fin.parseMarkSold({ transferId: 't', salePrice: 1, expectedRevision: 1, collectionPlan: 'X' })) !== ''
    && wirft(() => shareCmd.parseSetCollection({ transferId: 't', expectedRevision: 1, deductVat: false, deductCardFees: false, collectionPlan: 'X' })) !== '',
    'PAYLOAD unbekannte Vormerkung abgewiesen');
  ok(realMigrations().some((m) => /ALTER TABLE agent_transfer_collection ADD COLUMN planned_mode TEXT/.test(m)),
    'SCHEMA planned_mode additiv (ALTER, bestehende Zeilen NULL = wie bisher)');
}

// ── 11) Registry, Rechte, Rust, Doku-Anker ────────────────────────────────
{
  ok(registry.ALLOWED_MUTATIONS.includes('transfers.set_collection') && registry.ALLOWED_MUTATIONS.includes('agents.share_movement'),
    'REGISTRY beide Befehle freigegeben');
  ok(registry.knownCommands().includes('transfers.set_collection') && registry.knownCommands().includes('agents.share_movement'),
    'REGISTRY beide registriert (über die Transfer-Befehle)');
  ok('transfers.set_collection' in perms.OPERATION_PERMISSIONS && 'agents.share_movement' in perms.OPERATION_PERMISSIONS, 'PERM beide im Rechte-Katalog');
  const rust = src('src-tauri/src/bridge.rs');
  ok(/OP_TRANSFERS_SET_COLLECTION: &str = "transfers\.set_collection"/.test(rust) && /OP_AGENTS_SHARE_MOVEMENT: &str = "agents\.share_movement"/.test(rust),
    'RUST beide Namen bekannt');
  const contract = src('src/core/sync/sync-business-schema.json');
  // RECOVERY (§15.3): agent_share_movements reist jetzt über die Spiegelung in den Server-Log (Wiederaufbau nur aus dem Server);
  // agent_transfer_collection bleibt primary-only (Schlüssel transfer_id, nicht id).
  // §15.7 (FINAL RECOVERY COVERAGE): agent_transfer_collection reist jetzt ebenfalls (Schlüssel transfer_id = record_id_field).
  ok(/"agent_share_movements"/.test(contract) && /"agent_transfer_collection"[\s\S]*?"record_id_field": "transfer_id"/.test(contract), 'SYNC agent_share_movements und agent_transfer_collection (transfer_id) gespiegelt (Recovery)');
  ok(!/agent_share|AGENT_SHARE/.test(src('src/core/consignment/consignment-finance.ts')), 'CONSIGNMENT unberührt');
}

console.log(fails.length === 0 ? `PASS — agent share i-collected: ${PASS} passed` : `FAIL — agent share i-collected: ${PASS} passed, ${fails.length} failed`);
process.exit(fails.length === 0 ? 0 : 1);
