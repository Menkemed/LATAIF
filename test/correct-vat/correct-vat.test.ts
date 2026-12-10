// ════════════════════════════════════════════════════════════════════════════
// Owner 10.12.2026 — „Correct VAT" (nur ADMIN, Pflichtgrund): Steuerart je Rechnungszeile berichtigen. Brutto, Forderung,
// Zahlungen, Nummer, Datum, Bestand bleiben; VAT/Netto/Gewinn/Agentenanteil neu; Hauptbuch Storno + Neubuchung; Sperren;
// Rollback; Primary == PC2 (Wiederholung ohne zweite Wirkung). Echte sql.js-Datenbank (Gerüst wie final-date-correction).
// Run: node test/correct-vat/correct-vat.test.ts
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
const { useSalesReturnStore } = await import('../../src/stores/salesReturnStore.ts');
const { useCreditNoteStore } = await import('../../src/stores/creditNoteStore.ts');
const { useAgentStore } = await import('../../src/stores/agentStore.ts');
const { useAuthStore } = await import('../../src/stores/authStore.ts');
const { invoiceFinalizationDate } = await import('../../src/core/tax/nbr-export.ts');
const { vatFingerprint } = await import('../../src/core/tax/vat-period-lock.ts');
const { invoiceDocumentDate } = await import('../../src/core/invoices/invoice-document-date.ts');
const { fullPaymentDate } = await import('../../src/core/invoices/finalization-date.ts');
const { buildInvoiceA5Data, invoiceDateText } = await import('../../src/core/pdf/invoice-a5.ts');
const { setOpeningCutoffForTest } = await import('../../src/core/ledger/correction-dates.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const NOW = '2026-09-21T10:00:00.000Z';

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
  useSalesReturnStore.getState().loadReturns();
  useCreditNoteStore.getState().loadCreditNotes();
  useAgentStore.getState().loadAgents();
  useAgentStore.getState().loadTransfers();
}

function product(db: Db, id: string, qty: number): void {
  db.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition,
      scope_of_delivery, purchase_price, purchase_currency, planned_sale_price, stock_status,
      tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
    VALUES (?,'branch-main','cat-w','Rolex',?,?,?,'Pre-Owned','[]',100,'BHD',150,'in_stock','VAT_10',0,'[]','{}','OWN',?,?)`,
  [id, 'M ' + id, 'SKU-' + id, qty, NOW, NOW]);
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
  applyMediaSchema(db as never);
  setTestDatabase(db as never);
  installWriteGuard(db as never);
  for (let i = 1; i <= 30; i++) product(db, 'p' + i, 5);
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
function meldung(fn: () => unknown): string {
  try { fn(); return ''; } catch (e) { return String((e as { code?: unknown }).code ?? '') + '|' + (e as Error).message; }
}

const { vatEngine } = await import('../../src/core/tax/vat-engine.ts');
const { correctInvoiceVatInHouse, vatSplitKeepingGross } = await import('../../src/core/invoices/vat-correction.ts');
const { runVatCorrection, parseVatCorrection } = await import('../../src/core/bridge/invoice-lifecycle-commands.ts');
const { ALLOWED_MUTATIONS } = await import('../../src/core/bridge/command-registry.ts');
const { OPERATION_PERMISSIONS } = await import('../../src/core/bridge/command-permissions.ts');
const { reconcileAgentShare, shareStateOfTransfer, agentShareTarget } = await import('../../src/core/agents/agent-share.ts');

const db = freshDb();
db.run("INSERT INTO user_branches (user_id, branch_id, role, created_at) VALUES ('user-test','branch-main','ADMIN',?)", [NOW]);
db.run("INSERT INTO user_branches (user_id, branch_id, role, created_at) VALUES ('user-mgr','branch-main','MANAGER',?)", [NOW]);
db.run("INSERT INTO user_branches (user_id, branch_id, role, created_at) VALUES ('user-fake','branch-main','sales',?)", [NOW]);
setOpeningCutoffForTest('2025-01-01');
const HEUTE = new Date().toISOString();
const CTX = { branchId: 'branch-main', userId: 'user-test', now: HEUTE, role: 'ADMIN' };

type Scheme = 'ZERO' | 'MARGIN' | 'VAT_10';
/** Eine Zeile mit Kundenpreis (brutto) `gross`, Einstand 100 je Stück — gerechnet wie beim Anlegen. */
const ZEILE = (productId: string, scheme: Scheme, gross: number, cost = 100) => {
  const rate = scheme === 'ZERO' ? 0 : 10;
  const net = scheme === 'VAT_10' ? gross / 1.1 : gross;
  const c = vatEngine.calculateNet(net, cost, scheme, rate);
  return { productId, quantity: 1, unitPrice: c.netAmount, purchasePrice: cost, taxScheme: scheme, vatRate: rate,
    vatAmount: c.internalVatAmount ?? c.vatAmount, lineTotal: c.grossAmount };
};
let lauf = 0;
function rechnung(zeilen: Array<[Scheme, number, number?]>, issued = '2026-11-02'): string {
  const id = imHaus(() => useInvoiceStore.getState().createDirectInvoice('cust-1',
    zeilen.map(([sc, g, c]) => ZEILE('p' + ((++lauf % 29) + 1), sc, g, c)) as never, 'CV', issued).id);
  reload();
  return id;
}
function zahle(inv: string, betrag: number): void {
  imHaus(() => useInvoiceStore.getState().recordPayment(inv, betrag, 'cash', undefined, undefined, undefined, undefined, undefined,
    { receivedAt: '2026-11-10T12:00:00.000Z' }));
  reload();
}
const rev = (inv: string): number => n(db, 'SELECT revision FROM invoices WHERE id = ?', [inv]);
const zeilenIds = (inv: string): string[] =>
  (db.exec('SELECT id FROM invoice_lines WHERE invoice_id = ? ORDER BY position, id', [inv])[0]?.values ?? []).map((v) => String(v[0]));
const korrigiere = (inv: string, lines: Array<[string, Scheme]>, reason = 'scheme chosen wrongly', ctx = CTX, expectedRevision?: number) =>
  imHaus(() => correctInvoiceVatInHouse({ invoiceId: inv, lines: lines.map(([lineId, taxScheme]) => ({ lineId, taxScheme })), reason,
    expectedRevision: expectedRevision ?? rev(inv) }, ctx));
const nein = (fn: () => unknown): string => meldung(fn).split('|')[0];
/** Lebende Buchungen der Rechnung je Konto (Soll − Haben). */
const konten = (inv: string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const v of db.exec(`SELECT e1.account, SUM(CASE e1.direction WHEN 'DEBIT' THEN e1.amount ELSE -e1.amount END) FROM ledger_entries e1
      WHERE e1.source_module = 'INVOICE' AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id) GROUP BY e1.account`, [inv])[0]?.values ?? []) {
    out[String(v[0])] = Math.round(Number(v[1]) * 1000) / 1000;
  }
  return out;
};
const gesamtSaldo = (): number => Math.round(n(db, "SELECT SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END) FROM ledger_entries") * 1000) / 1000;
const kopf = (inv: string) => {
  const r = db.exec(`SELECT invoice_number, status, issued_at, final_issued_at, gross_amount, paid_amount, vat_amount, net_amount,
      margin_snapshot, tax_scheme_snapshot FROM invoices WHERE id = ?`, [inv])[0].values[0];
  return { nummer: String(r[0]), status: String(r[1]), issued: String(r[2]), final: r[3], gross: Number(r[4]), paid: Number(r[5]),
    vat: Number(r[6]), net: Number(r[7]), marge: Number(r[8]), scheme: String(r[9]) };
};
const zeile = (lineId: string) => {
  const r = db.exec('SELECT tax_scheme, vat_rate, vat_amount, unit_price, line_total, purchase_price_snapshot, quantity FROM invoice_lines WHERE id = ?', [lineId])[0].values[0];
  return { scheme: String(r[0]), rate: Number(r[1]), vat: Number(r[2]), unit: Number(r[3]), gross: Number(r[4]), cost: Number(r[5]), qty: Number(r[6]) };
};
const zahlungsBild = (inv: string): string => JSON.stringify(db.exec(
  `SELECT p.id, p.amount, p.method, p.received_at, (SELECT GROUP_CONCAT(account || ':' || direction || ':' || amount, ',') FROM ledger_entries
     WHERE source_module = 'PAYMENT' AND source_id = p.id) FROM payments p WHERE invoice_id = ? ORDER BY id`, [inv])[0]?.values ?? []);
const bestand = (): string => JSON.stringify(db.exec('SELECT id, quantity, stock_status FROM products ORDER BY id')[0]?.values ?? [])
  + JSON.stringify(db.exec('SELECT id, qty_remaining FROM stock_lots ORDER BY id')[0]?.values ?? []);
const changelog = (): number => n(db, 'SELECT COUNT(*) FROM sync_changelog');
/** Alles, was ein Nein unverändert lassen muss. */
const stand = (inv: string): string => JSON.stringify({
  z: (db.exec('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY id', [inv])[0]?.values ?? []),
  k: kopf(inv), r: rev(inv), l: n(db, 'SELECT COUNT(*) FROM ledger_entries'), e: n(db, 'SELECT COUNT(*) FROM invoice_edits'),
  a: n(db, 'SELECT COUNT(*) FROM audit_log'), c: changelog(),
});
const r3 = (x: number): number => Math.round(x * 1000) / 1000;

// ── V1 VAT 10 % → Margin, unbezahlt: Brutto bleibt, VAT/Netto/Gewinn neu, Hauptbuch Storno + Neubuchung ──────────────
{
  const A = rechnung([['VAT_10', 1100]]);
  const [L] = zeilenIds(A);
  const vor = kopf(A);
  const bestandVor = bestand();
  const kVor = konten(A);
  ok(kVor.VAT_OUTPUT === -100 && kVor.ACCOUNTS_RECEIVABLE === 1100, `V1 Ausgang: VAT 100 auf VAT_OUTPUT, Forderung 1100 (${JSON.stringify(kVor)})`);
  const r = korrigiere(A, [[L, 'MARGIN']]);
  reload();
  const z = zeile(L), k = kopf(A);
  const soll = vatEngine.marginVatOfLine(1100, 100, 1, 10);
  ok(z.scheme === 'MARGIN' && z.rate === 10 && z.vat === soll && z.gross === 1100 && z.unit === 1100,
    `V1 Zeile: Margin, VAT = Margen-VAT aus marginVatOfLine (${z.vat} = ${soll}), Brutto 1100, Netto je Stück 1100`);
  ok(k.gross === vor.gross && k.nummer === vor.nummer && k.issued === vor.issued && k.status === vor.status && k.paid === vor.paid,
    'V1 Brutto, Nummer, Datum, Status und Bezahltes unverändert');
  ok(r3(k.vat) === soll && r3(k.net) === 1100 && r3(k.marge) === 1000 && k.scheme === 'MARGIN',
    `V1 Kopf: VAT ${k.vat}, Netto ${k.net}, Marge ${k.marge}, Steuerart ${k.scheme}`);
  const kNach = konten(A);
  ok(kNach.ACCOUNTS_RECEIVABLE === 1100 && kNach.MARGIN_VAT === -soll && !kNach.VAT_OUTPUT && kNach.REVENUE === -r3(1100 - soll)
    && kNach.COGS === kVor.COGS && kNach.INVENTORY === kVor.INVENTORY,
  `V1 Hauptbuch: Forderung 1100 bleibt, Margin-VAT ${soll}, Umsatz ${r3(1100 - soll)}, Wareneinsatz gleich (${JSON.stringify(kNach)})`);
  ok(n(db, `SELECT COUNT(*) FROM ledger_entries e2 JOIN ledger_entries e1 ON e1.id = e2.reverses_entry_id
      WHERE e1.source_module = 'INVOICE' AND e1.source_id = ? AND substr(e2.occurred_at,1,10) = substr(e1.occurred_at,1,10)`, [A]) > 0
    && gesamtSaldo() === 0, 'V1 Storno am Tag der Originalbuchung, Hauptbuch ausgeglichen');
  ok(bestand() === bestandVor, 'V1 Bestand und Lose unverändert');
  ok(r.oldVat === 100 && r.newVat === soll && r.lines.length === 1 && r.lines[0].oldScheme === 'VAT_10' && r.revision === rev(A) && rev(A) > 0,
    `V1 Ergebnis: alte/neue VAT, Fassung ${r.revision}`);
  const ed = s(db, 'SELECT old_snapshot || new_snapshot || reason || edited_by FROM invoice_edits WHERE invoice_id = ?', [A]);
  ok(/"kind":"VAT"/.test(ed) && /"taxScheme":"VAT_10"/.test(ed) && /"taxScheme":"MARGIN"/.test(ed) && ed.includes('scheme chosen wrongly') && ed.includes('user-test'),
    'V1 Historie: invoice_edits mit alter/neuer Steuerart, VAT, Grund, Benutzer');
  ok(n(db, "SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'tax_scheme' AND new_value LIKE '%scheme chosen wrongly%' AND changed_by = 'user-test'", [A]) === 1,
    'V1 Audit mit Grund und Benutzer');
  ok(n(db, "SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'invoice_lines' AND record_id = ?", [L]) > 0
    && n(db, "SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'invoice_edits'") > 0
    && n(db, "SELECT COUNT(*) FROM sync_changelog WHERE table_name = 'invoices' AND record_id = ?", [A]) > 0,
  'V1 Changelog: Zeile, Kopf und Historie reisen mit');
}

// ── V2 Alle zulässigen Wechsel, Brutto auf den Fils gleich (auch krumme Beträge) ─────────────────────────────────────
{
  const S3: Scheme[] = ['ZERO', 'MARGIN', 'VAT_10'];
  let alle = true; const bad: string[] = [];
  for (const von of S3) for (const nach of S3) {
    if (von === nach) continue;
    for (const g of [1100, 333.333, 0.105, 12.345, 999.999]) {
      const I = rechnung([[von, g]]);
      const [L] = zeilenIds(I);
      const vorG = zeile(L).gross, vorK = kopf(I);
      korrigiere(I, [[L, nach]]);
      reload();
      const z = zeile(L), k = kopf(I);
      const erwartet = vatSplitKeepingGross(vorG, z.cost, 1, nach).vatAmount;
      const kn = konten(I);
      const okHier = z.scheme === nach && z.gross === vorG && k.gross === vorK.gross && z.vat === erwartet
        && kn.ACCOUNTS_RECEIVABLE === r3(vorG) && r3((kn.REVENUE ?? 0) + (kn.VAT_OUTPUT ?? 0) + (kn.MARGIN_VAT ?? 0)) === -r3(vorG)
        && (nach === 'ZERO' ? z.vat === 0 : true)
        && (nach === 'VAT_10' ? z.vat === vatEngine.calculateStandardVAT(vorG, 10).vatAmount : true);
      if (!okHier) { alle = false; bad.push(`${von}→${nach}@${g}: ${JSON.stringify({ z, k: k.gross, kn })}`); }
    }
  }
  ok(alle, `V2 6 Wechsel × 5 Beträge: Brutto/Forderung gleich, VAT nach der bestehenden Formel, Umsatz+VAT = Brutto ${bad.slice(0, 2).join(' ; ')}`);
  ok(gesamtSaldo() === 0, 'V2 Hauptbuch ausgeglichen');
}

// ── V3 Margin mit negativer Marge → VAT 0 ────────────────────────────────────────────────────────────────────────────
{
  const N = rechnung([['VAT_10', 110, 500]]);
  const [L] = zeilenIds(N);
  korrigiere(N, [[L, 'MARGIN']]);
  ok(zeile(L).vat === 0 && zeile(L).gross === 110 && konten(N).MARGIN_VAT === undefined && konten(N).REVENUE === -110,
    `V3 negative Marge (Einstand 500 > Brutto 110): Margin-VAT 0, Umsatz 110 (${JSON.stringify(konten(N))})`);
}

// ── V4 Gemischte Rechnung: nur die gewählte Zeile ändert sich; teilweise bezahlt; Zahlungen unberührt ────────────────
{
  const M = rechnung([['MARGIN', 500], ['VAT_10', 220], ['ZERO', 300]]);
  const [L1, L2, L3] = zeilenIds(M);
  zahle(M, 400);
  const vor2 = zeile(L2), vor3 = zeile(L3), vorK = kopf(M), pay = zahlungsBild(M);
  ok(vorK.status === 'PARTIAL' && vorK.scheme === 'mixed', `V4 Ausgang: teilweise bezahlt, gemischt (${vorK.status}, ${vorK.scheme})`);
  // Zeile 2 bleibt (gleiche Steuerart mitgeschickt), nur Zeile 1 wechselt.
  korrigiere(M, [[L1, 'ZERO'], [L2, 'VAT_10']]);
  reload();
  const k = kopf(M);
  ok(zeile(L1).scheme === 'ZERO' && zeile(L1).vat === 0 && JSON.stringify(zeile(L2)) === JSON.stringify(vor2) && JSON.stringify(zeile(L3)) === JSON.stringify(vor3),
    'V4 nur Zeile 1 berichtigt; Zeile 2 (unverändert mitgeschickt) und Zeile 3 bleiben, wie sie waren');
  ok(k.gross === vorK.gross && k.paid === vorK.paid && k.status === 'PARTIAL' && zahlungsBild(M) === pay,
    'V4 Brutto, Bezahltes, Status und die Zahlungen samt ihrer Buchungen unverändert');
  ok(r3(k.vat) === r3(vor2.vat + vor3.vat) && k.scheme === 'mixed', `V4 Kopf-VAT = Summe der Zeilen (${k.vat})`);
}

// ── V5 Voll bezahlt (FINAL): Nummer, Endrechnungsdatum und Zahlungen bleiben ─────────────────────────────────────────
{
  const F = rechnung([['ZERO', 1000]]);
  const [L] = zeilenIds(F);
  zahle(F, 1000);
  const vorK = kopf(F), pay = zahlungsBild(F);
  ok(vorK.status === 'FINAL', 'V5 Ausgang: voll bezahlt');
  korrigiere(F, [[L, 'VAT_10']]);
  reload();
  const k = kopf(F);
  ok(k.nummer === vorK.nummer && k.final === vorK.final && k.status === 'FINAL' && k.gross === 1000 && zahlungsBild(F) === pay,
    `V5 Endnummer ${k.nummer}, Endrechnungsdatum, Status, Brutto und Zahlungen unverändert`);
  ok(zeile(L).vat === vatEngine.calculateStandardVAT(1000, 10).vatAmount && r3(k.net) === r3(1000 - zeile(L).vat),
    `V5 VAT 10 % aus dem Brutto gezogen (${zeile(L).vat}), Netto ${k.net}`);
  ok(n(db, 'SELECT COUNT(*) FROM customer_credits') === 0 && n(db, "SELECT COUNT(*) FROM credit_notes") === 0,
    'V5 keine Credit Note, kein Guthaben');
}

// ── V6 Rechte, Grund, Fassung, keine Änderung — nichts geschrieben (auch kein Changelog) ────────────────────────────
{
  const B = rechnung([['VAT_10', 1100]]);
  const [L] = zeilenIds(B);
  const vor = stand(B);
  ok(nein(() => korrigiere(B, [[L, 'MARGIN']], 'x y z', { ...CTX, role: 'MANAGER', userId: 'user-mgr' })) === 'VAT_CORRECTION_PERMISSION_DENIED'
    && nein(() => korrigiere(B, [[L, 'MARGIN']], 'x y z', { ...CTX, role: 'ADMIN', userId: 'user-fake' })) === 'VAT_CORRECTION_PERMISSION_DENIED'
    && nein(() => korrigiere(B, [[L, 'MARGIN']], 'x y z', { ...CTX, role: undefined as never })) === 'VAT_CORRECTION_PERMISSION_DENIED',
  'V6 nur ADMIN (Sitzung UND user_branches)');
  ok(nein(() => korrigiere(B, [[L, 'MARGIN']], '  ')) === 'VAT_CORRECTION_REASON_REQUIRED', 'V6 ohne Grund → Nein');
  ok(nein(() => korrigiere(B, [[L, 'MARGIN']], 'typo', CTX, rev(B) - 1)) === 'INVOICE_CHANGED', 'V6 alte Fassung → Nein');
  ok(nein(() => korrigiere(B, [[L, 'VAT_10']])) === 'VAT_CORRECTION_UNCHANGED', 'V6 gleiche Steuerart → Nein (keine tatsächliche Änderung)');
  ok(nein(() => korrigiere(B, [['fremd', 'MARGIN']])) === 'VAT_CORRECTION_LINES_INVALID'
    && nein(() => korrigiere(B, [[L, 'MARGIN'], [L, 'ZERO']])) === 'VAT_CORRECTION_LINES_INVALID'
    && nein(() => korrigiere(B, [[L, 'VAT_5' as never]])) === 'VAT_CORRECTION_LINES_INVALID',
  'V6 fremde Zeile, doppelte Zeile, unbekannte Steuerart → Nein');
  ok(stand(B) === vor, 'V6 …nichts geschrieben: Zeilen, Kopf, Fassung, Hauptbuch, Historie, Audit, Changelog');
}

// ── V7 Sperren: Storno, Rückgabe, Gutschrift, Agentenanteil, Stichtag, eingereichtes Quartal ─────────────────────────
{
  const C = rechnung([['VAT_10', 1100]]);
  const [LC] = zeilenIds(C);
  db.run("UPDATE invoices SET status = 'CANCELLED' WHERE id = ?", [C]);
  ok(nein(() => korrigiere(C, [[LC, 'MARGIN']])) === 'VAT_CORRECTION_STATUS', 'V7 stornierte Rechnung → Nein');
  db.run("UPDATE invoices SET status = 'DRAFT' WHERE id = ?", [C]);
  ok(nein(() => korrigiere(C, [[LC, 'MARGIN']])) === 'VAT_CORRECTION_STATUS', 'V7 Entwurf → Nein');

  const R = rechnung([['VAT_10', 1100]]);
  const [LR] = zeilenIds(R);
  db.run(`INSERT INTO sales_returns (id, branch_id, return_number, invoice_id, customer_id, status, return_date, created_at)
          VALUES ('sr-1','branch-main','RET-1',?,'cust-1','REQUESTED',?,?)`, [R, NOW, NOW]);
  const vorR = stand(R);
  ok(nein(() => korrigiere(R, [[LR, 'MARGIN']])) === 'INVOICE_HAS_RETURNS' && stand(R) === vorR, 'V7 Rückgabe → Nein, nichts geschrieben');
  db.run("UPDATE sales_returns SET status = 'REJECTED' WHERE id = 'sr-1'");
  db.run(`INSERT INTO credit_notes (id, branch_id, credit_note_number, invoice_id, customer_id, issued_at, created_at)
          VALUES ('cn-1','branch-main','CN-1',?,'cust-1',?,?)`, [R, NOW, NOW]);
  ok(nein(() => korrigiere(R, [[LR, 'MARGIN']])) === 'INVOICE_HAS_RETURNS', 'V7 Gutschrift → Nein');
  db.run("DELETE FROM credit_notes WHERE id = 'cn-1'");

  const T = rechnung([['VAT_10', 1100]]);
  const [LT] = zeilenIds(T);
  setOpeningCutoffForTest('2026-11-05');
  ok(nein(() => korrigiere(T, [[LT, 'MARGIN']])) === 'CORRECTION_BEFORE_OPENING_CUTOFF', 'V7 Buchungstag vor dem Stichtag → Nein');
  setOpeningCutoffForTest('2025-01-01');
  db.run(`INSERT INTO vat_filings (id, branch_id, year, quarter, filed_at, invoice_count, snapshot_json, created_at)
          VALUES ('vf-q4','branch-main',2026,4,'2027-01-15T00:00:00.000Z',1,'[]','2027-01-15T00:00:00.000Z')`);
  const vorT = stand(T);
  ok(nein(() => korrigiere(T, [[LT, 'MARGIN']])) === 'VAT_PERIOD_FILED' && stand(T) === vorT, 'V7 eingereichtes Quartal → Nein, nichts geschrieben');
  db.run("DELETE FROM vat_filings WHERE id = 'vf-q4'");
  // Endrechnung in einem eingereichten Quartal, Buchungstage offen: der NBR-Export führt sie dort → Nein.
  const Q = rechnung([['VAT_10', 1100]], '2026-12-30');
  const [LQ] = zeilenIds(Q);
  imHaus(() => useInvoiceStore.getState().recordPayment(Q, 1100, 'cash', undefined, undefined, undefined, undefined, undefined,
    { receivedAt: '2027-01-03T12:00:00.000Z' }));
  reload();
  db.run(`INSERT INTO vat_filings (id, branch_id, year, quarter, filed_at, invoice_count, snapshot_json, created_at)
          VALUES ('vf-27q1','branch-main',2027,1,'2027-04-15T00:00:00.000Z',1,'[]','2027-04-15T00:00:00.000Z')`);
  ok(nein(() => korrigiere(Q, [[LQ, 'MARGIN']])) === 'VAT_PERIOD_FILED', 'V7 Endrechnung im eingereichten Quartal → Nein');
  db.run("DELETE FROM vat_filings WHERE id = 'vf-27q1'");
}

// ── V8 Agentenanteil („I collected", Deduct VAT): offen → neu gerechnet; ausgezahlt → Nein ───────────────────────────
{
  db.run(`INSERT INTO agents (id, branch_id, name, commission_rate, active, created_at, updated_at) VALUES ('ag-1','branch-main','Karim',0,1,?,?)`, [NOW, NOW]);
  const agentRechnung = (tid: string): string => {
    const I = rechnung([['VAT_10', 1100, 500]]);
    db.run(`INSERT INTO agent_transfers (id, branch_id, transfer_number, agent_id, product_id, agent_price, commission_rate, status,
              settlement_model, excess_split_pct, invoice_id, transferred_at, created_at, updated_at)
            VALUES (?, 'branch-main', ?, 'ag-1', 'p30', 600, 0, 'sold', 'split', 50, ?, ?, ?, ?)`, [tid, 'TRF-' + tid, I, NOW, NOW, NOW]);
    db.run(`INSERT INTO agent_transfer_collection (transfer_id, branch_id, mode, deduct_vat, deduct_card_fees, invoice_id, updated_at)
            VALUES (?, 'branch-main', 'CUSTOMER', 1, 0, ?, ?)`, [tid, I, NOW]);
    imHaus(() => reconcileAgentShare(tid));
    return I;
  };
  const I = agentRechnung('tr-1');
  const vorShare = shareStateOfTransfer('tr-1').share;
  ok(vorShare === r3((1100 - 600 - 100) / 2), `V8 Ausgang: Anteil (1100 − 600 − VAT 100) / 2 = ${vorShare}`);
  const [L] = zeilenIds(I);
  korrigiere(I, [[L, 'MARGIN']]);
  const mvat = vatEngine.marginVatOfLine(1100, 500, 1, 10);
  const nachShare = shareStateOfTransfer('tr-1').share;
  ok(nachShare === r3((1100 - 600 - mvat) / 2) && nachShare === agentShareTarget('tr-1').share,
    `V8 offener Anteil folgt der neuen VAT (${vorShare} → ${nachShare}, Margin-VAT ${mvat})`);
  ok(gesamtSaldo() === 0, 'V8 Hauptbuch ausgeglichen (Anteil als Differenz gebucht)');

  const J = agentRechnung('tr-2');
  db.run(`INSERT INTO agent_share_movements (id, branch_id, transfer_id, agent_id, kind, amount, method, occurred_at, created_at)
          VALUES ('asm-p','branch-main','tr-2','ag-1','PAYMENT',50,'cash',?,?)`, [NOW, NOW]);
  const [LJ] = zeilenIds(J);
  const vorJ = stand(J);
  ok(nein(() => korrigiere(J, [[LJ, 'MARGIN']])) === 'AGENT_SHARE_SETTLED' && stand(J) === vorJ, 'V8 ausgezahlter Anteil → Nein, nichts geschrieben');
  db.run("UPDATE agent_share_movements SET kind = 'OFFSET', target_transfer_id = 'tr-1' WHERE id = 'asm-p'");
  ok(nein(() => korrigiere(J, [[LJ, 'MARGIN']])) === 'AGENT_SHARE_SETTLED', 'V8 verrechneter Anteil → Nein');
}

// ── V9 Rollback: ein Fehler nach den ersten Schreibvorgängen nimmt ALLES zurück ──────────────────────────────────────
{
  const X = rechnung([['VAT_10', 1100]]);
  const [L] = zeilenIds(X);
  const vor = stand(X);
  db.run("CREATE TRIGGER cv_boom BEFORE INSERT ON invoice_edits BEGIN SELECT RAISE(ABORT, 'cv boom'); END");
  const m = meldung(() => korrigiere(X, [[L, 'MARGIN']]));
  db.run('DROP TRIGGER cv_boom');
  reload();
  ok(/cv boom/.test(m) && stand(X) === vor, `V9 Fehler bei der Historie → vollständiger Rollback (Zeile, Kopf, Hauptbuch, Changelog) (${m.slice(0, 40)})`);
  korrigiere(X, [[L, 'MARGIN']]);
  ok(zeile(L).scheme === 'MARGIN' && n(db, 'SELECT COUNT(*) FROM invoice_edits WHERE invoice_id = ?', [X]) === 1, 'V9 danach gelingt es genau einmal');
}

// ── V10 PC2: derselbe Weg, geprüft und gespeichert am Primary; Wiederholung = keine zweite Wirkung ─────────────────
{
  const ID = (x: string): string => `${x.padStart(8, '0')}-0000-4000-8000-0000000000cv`.replace('cv', 'ce');
  const ACTOR = { tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN' };
  const ident = (x: string, actor = ACTOR) => ({ commandId: ID(x), ...actor, op: 'invoices.correct_vat', payloadHash: 'cv' + x });
  let saves = 0;
  const deps = { db: db as never, begin: posting.beginLedgerTransaction, commit: posting.commitLedgerTransaction,
    rollback: posting.rollbackLedgerTransaction, durableSave: async () => { saves += 1; }, now: () => HEUTE };
  const P = rechnung([['VAT_10', 1100]]);
  const [L] = zeilenIds(P);
  const body = { invoiceId: P, lines: [{ lineId: L, taxScheme: 'MARGIN' }], reason: 'wrong scheme at convert', expectedRevision: rev(P) };
  const a = await runVatCorrection(deps as never, ident('1') as never, body);
  reload();
  ok(a.kind === 'ok' && zeile(L).scheme === 'MARGIN' && konten(P).MARGIN_VAT === -vatEngine.marginVatOfLine(1100, 100, 1, 10) && saves === 1,
    `V10 PC2 → Primary: dieselbe Wirkung wie am Primary (${a.kind})`);
  const editsVor = n(db, 'SELECT COUNT(*) FROM invoice_edits WHERE invoice_id = ?', [P]);
  const ledgerVor = n(db, 'SELECT COUNT(*) FROM ledger_entries');
  const b = await runVatCorrection(deps as never, ident('1') as never, body);
  ok(b.kind === 'ok' && (b as { replayed?: boolean }).replayed === true
    && n(db, 'SELECT COUNT(*) FROM invoice_edits WHERE invoice_id = ?', [P]) === editsVor && n(db, 'SELECT COUNT(*) FROM ledger_entries') === ledgerVor,
  'V10 Wiederholung derselben Kennung: dieselbe Antwort, nichts doppelt');
  const c = await runVatCorrection(deps as never, ident('2') as never, { ...body, expectedRevision: rev(P) });
  ok(c.kind === 'rejected' && (c as { code?: string }).code === 'VAT_CORRECTION_UNCHANGED', `V10 neue Kennung, gleiche Steuerart: Nein (${(c as { code?: string }).code})`);
  const Q = rechnung([['VAT_10', 1100]]);
  const [LQ] = zeilenIds(Q);
  const vorQ = stand(Q);
  const d = await runVatCorrection(deps as never, ident('3', { ...ACTOR, userId: 'user-mgr', role: 'MANAGER' }) as never,
    { invoiceId: Q, lines: [{ lineId: LQ, taxScheme: 'ZERO' }], reason: 'typo typo', expectedRevision: rev(Q) });
  ok(d.kind === 'rejected' && (d as { code?: string }).code === 'VAT_CORRECTION_PERMISSION_DENIED' && stand(Q) === vorQ,
    'V10 PC2 als MANAGER: Nein am Primary, nichts geschrieben');
  const roh = (x: unknown): string => { try { parseVatCorrection(x); return ''; } catch (e) { return String((e as { code?: string }).code ?? ''); } };
  ok(roh({ ...body, vatAmount: 1 }) === 'INVOICE_PAYLOAD_INVALID' && roh({ ...body, lines: [] }) === 'INVOICE_PAYLOAD_INVALID'
    && roh({ ...body, lines: [{ lineId: L, taxScheme: 'VAT_5' }] }) === 'INVOICE_PAYLOAD_INVALID'
    && roh({ ...body, lines: [{ lineId: L, taxScheme: 'ZERO', vatAmount: 0 }] }) === 'INVOICE_PAYLOAD_INVALID'
    && roh({ ...body, expectedRevision: undefined }) === 'INVOICE_PAYLOAD_INVALID',
  'V10 enger Rumpf: fremde Felder, leere Zeilen, unbekannte Steuerart, ohne Fassung → Nein');
  ok(ALLOWED_MUTATIONS.includes('invoices.correct_vat')
    && (OPERATION_PERMISSIONS as Record<string, { kind?: string } | null>)['invoices.correct_vat']?.kind === 'isOwner',
  'V10 freigegeben und nur für ADMIN (isOwner) eingetragen');
}

// ── V11 Statisch: keine zweite Rechenlogik, eine Hausfolge für beide Wege ───────────────────────────────────────────
{
  const code = src('src/core/invoices/vat-correction.ts');
  ok(/vatEngine\.calculateStandardVAT\(/.test(code) && /vatEngine\.marginVatOfLine\(/.test(code) && !/\/\s*1\.1\b|\*\s*10\s*\/\s*110/.test(code),
    'V11 VAT nur über vatEngine (calculateStandardVAT / marginVatOfLine), keine eigene Formel');
  ok(!/beginLedgerTransaction|commitLedgerTransaction|rollbackLedgerTransaction/.test(code.replace(/\/\/.*$/gm, '')),
    'V11 die Hausfolge öffnet/schließt keine Transaktion selbst (Klammer des Aufrufers)');
  const ui = src('src/pages/invoices/InvoiceDetail.tsx');
  ok(/w\.ok\('invoices\.correct_vat'/.test(ui) && /correctInvoiceVatOnPrimary\(/.test(ui) && /perm\.isOwner && \(invoice\.status === 'FINAL'/.test(ui),
    'V11 Maske: Primary-Hausfolge und PC2-Auftrag über denselben Schalter, nur für ADMIN sichtbar');
}

// ── V12 (v0.8.132) VAT-Export, Periodensperre, Consignor-Betrag ───────────────────────────────────────────────────
// Der NBR-/VAT-Export liest die Zeilen der Rechnung — nach Correct VAT führt er die berichtigte Aufteilung (keine eigene
// Exportlogik). Kommissionsdaten (Consignor-Betrag) berührt die Berichtigung nicht.
{
  const { liveVatQuarters } = await import('../../src/core/tax/vat-quarter-overview.ts');
  const F = rechnung([['VAT_10', 2200]]);
  const [L] = zeilenIds(F);
  zahle(F, 2200);
  const summe = () => { let std = 0, mar = 0; for (const q of liveVatQuarters('branch-main').values()) { std += q.standardVat; mar += q.marginVat; } return { std: r3(std), mar: r3(mar) }; };
  const kom = (): string => JSON.stringify(['consignments', 'consignment_payouts', 'consignment_sales'].map((t) => {
    try { return db.exec(`SELECT * FROM ${t} ORDER BY 1`)[0]?.values ?? []; } catch { return 'n/a'; }
  }));
  const vor = summe(), komVor = kom();
  korrigiere(F, [[L, 'MARGIN']]);
  reload();
  const nach = summe();
  const soll = vatEngine.marginVatOfLine(2200, 100, 1, 10);
  ok(r3(vor.std - nach.std) === 200 && r3(nach.mar - vor.mar) === soll,
    `V12 VAT-Export (liveVatQuarters = NBR-Export) führt die berichtigte Aufteilung: Standard −200, Margin +${soll} (${JSON.stringify([vor, nach])})`);
  ok(kom() === komVor, 'V12 Kommissionsdaten (Consignor-Betrag) unverändert');
  ok(!/consignment/i.test(src('src/core/invoices/vat-correction.ts').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')),
    'V12 die Hausfolge schreibt keine Kommissionstabelle');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — correct-vat: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
