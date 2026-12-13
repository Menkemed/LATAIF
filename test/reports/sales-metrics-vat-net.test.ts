// ════════════════════════════════════════════════════════════════════════════
// SALES-METRICS-VAT (Owner 13.12.2026) — Net Revenue = Gross Revenue − sämtliche VAT, auch die interne Margin-VAT;
// Analytics → Finance zählt die Margin-VAT genau einmal. Business Reports (computeSalesMetrics über loadSalesData,
// derselbe Weg wie Executive Summary/AI) und Analytics (salesFor/financeFor, eigene SQL) müssen dieselbe Zahl zeigen.
// Geprüft: ZERO, VAT_10, MARGIN, gemischte Rechnung, Retoure/Credit Note (wirksam und nur beantragt), Vorsteuer,
// Zeitraumfilter, UNPAID/PARTIAL (zählen nirgends). Nachtrag: VAT-Aufschlüsselung (Standard/Margin/Total), Gewinn ohne
// jede VAT (Margin-VAT genau einmal abgezogen), Einstandskorrektur (Additional Costs/D1) weiter berücksichtigt.
// Nur künstliche Testdaten (In-Memory-sql.js). Run: node test/reports/sales-metrics-vat-net.test.ts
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

const store = new Map<string, string>([['lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'user-test' })]]);
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); }, removeItem: (k: string) => { store.delete(k); } };
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage, confirm: () => true };

const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });
const { setTestDatabase } = await import('../sync/_db-shim.ts');
const { resetDurabilityStateForTest } = await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX } = await import('../../src/core/bridge/command-ledger.ts');
const { SKU_SEQUENCES_DDL } = await import('../../src/core/products/sku-sequence.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema } = await import('../../src/core/db/media-schema.ts');
const { useAuthStore } = await import('../../src/stores/authStore.ts');
const { salesFor, financeFor } = await import('../../src/core/reports/analytics-snapshot.ts');
const { computeSalesMetrics } = await import('../../src/core/reports/sales-metrics.ts');
const { loadSalesData } = await import('../../src/core/reports/sales-metrics-loader.ts');
const { vatEngine } = await import('../../src/core/tax/vat-engine.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) { PASS++; console.log('  ✓ ' + m); } else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const NOW = '2026-10-20T10:00:00.000Z';
const eq = (a: number, b: number): boolean => Math.round(a * 1000) === Math.round(b * 1000);

interface Db { run(sql: string, p?: unknown[]): unknown; exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }> }
const dbSrc = src('src/core/db/database.ts');
const start = dbSrc.indexOf('const migrations: string[] = [');
const MIGRATIONS = [...dbSrc.slice(start, dbSrc.indexOf('\n  ];', start)).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
resetDurabilityStateForTest();
resetTransactionHealthForTest();
const DB = new SQL.Database() as unknown as Db;
DB.run(src('src/core/db/schema.sql'));
for (const s of MIGRATIONS) { try { DB.run(s); } catch { /* schon da */ } }
for (const s of A1_UPGRADE_SQL) { try { DB.run(s); } catch { /* schon da */ } }
DB.run(COMMAND_LEDGER_DDL); DB.run(COMMAND_LEDGER_INDEX); DB.run(SKU_SEQUENCES_DDL);
DB.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
DB.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
  VALUES ('cust-1','branch-main','Ahmed','Karimi','BH','en',0,'[]','collector','active',?,?)`, [NOW, NOW]);
applyMediaSchema(DB as never);
setTestDatabase(DB as never);
useAuthStore.setState({ session: { userId: 'user-test', branchId: 'branch-main', role: 'ADMIN' } as never });

// ── Testrechnungen: Zeilen wie der echte Schreibweg sie speichert ──
// VAT_10: unit_price = Netto, vat_amount = 10 %, line_total = Netto + VAT.
// ZERO:   unit_price = line_total, vat 0.
// MARGIN: unit_price = line_total (Kunde zahlt den Betrag; die Margin-VAT steckt darin), vat_amount = Margin-VAT.
interface Zeile { scheme: 'VAT_10' | 'ZERO' | 'MARGIN'; gross: number; cost: number }
function zeile(z: Zeile) {
  if (z.scheme === 'VAT_10') { const net = z.gross / 1.1; return { unit: net, vat: z.gross - net, total: z.gross, cost: z.cost }; }
  if (z.scheme === 'ZERO') return { unit: z.gross, vat: 0, total: z.gross, cost: z.cost };
  return { unit: z.gross, vat: vatEngine.marginVatOfLine(z.gross, z.cost, 1, 10), total: z.gross, cost: z.cost };
}
let nr = 0;
function rechnung(id: string, status: string, paid: number, issuedAt: string, zeilen: Zeile[]): void {
  const ls = zeilen.map(zeile);
  const net = ls.reduce((s, l) => s + l.unit, 0), vat = ls.reduce((s, l) => s + l.vat, 0);
  const gross = ls.reduce((s, l) => s + l.total, 0), cost = ls.reduce((s, l) => s + l.cost, 0);
  const schemes = new Set(zeilen.map((z) => z.scheme));
  DB.run(`INSERT INTO invoices (id, branch_id, invoice_number, customer_id, status, currency, net_amount, vat_rate_snapshot, vat_amount, gross_amount,
      tax_scheme_snapshot, purchase_price_snapshot, sale_price_snapshot, margin_snapshot, paid_amount, issued_at, created_at, updated_at)
    VALUES (?, 'branch-main', ?, 'cust-1', ?, 'BHD', ?, 10, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, 'SINV-' + (++nr), status, net, vat, gross, schemes.size === 1 ? [...schemes][0] : 'mixed', cost, net, net - cost, paid, issuedAt, issuedAt, issuedAt]);
  ls.forEach((l, i) => DB.run(`INSERT INTO invoice_lines (id, invoice_id, product_id, quantity, unit_price, purchase_price_snapshot, vat_rate, tax_scheme, vat_amount, line_total, position)
    VALUES (?, ?, 'prod-x', 1, ?, ?, 10, ?, ?, ?, ?)`, [`${id}-L${i}`, id, l.unit, l.cost, zeilen[i].scheme, l.vat, l.total, i + 1]));
}
const Q4 = '2026-11-10T10:00:00.000Z', Q3 = '2026-08-05T10:00:00.000Z';
rechnung('A-VAT10', 'FINAL', 110, Q4, [{ scheme: 'VAT_10', gross: 110, cost: 60 }]);          // Netto 100, VAT 10, Gewinn 40
rechnung('B-ZERO', 'FINAL', 200, Q4, [{ scheme: 'ZERO', gross: 200, cost: 150 }]);              // Netto 200, VAT 0, Gewinn 50
rechnung('C-MARGIN', 'FINAL', 1100, Q4, [{ scheme: 'MARGIN', gross: 1100, cost: 880 }]);        // Margin-VAT 20 → Netto 1080, Gewinn 220
rechnung('D-MIXED', 'FINAL', 605, Q3, [{ scheme: 'MARGIN', gross: 550, cost: 440 }, { scheme: 'VAT_10', gross: 55, cost: 30 }]); // VAT 10+5 → Netto 590
rechnung('E-UNPAID', 'PARTIAL', 0, Q4, [{ scheme: 'MARGIN', gross: 1100, cost: 500 }]);        // zählt nicht
rechnung('F-PARTIAL', 'PARTIAL', 500, Q4, [{ scheme: 'VAT_10', gross: 880, cost: 400 }]);       // zählt nicht (keine anteilige Erfassung)

ok(eq(zeile({ scheme: 'MARGIN', gross: 1100, cost: 880 }).vat, 20), 'Vorbedingung: Margin-VAT = (1.100 − 880) × 10/110 = 20');

const bericht = (from?: string, to?: string) => {
  const d = loadSalesData({ branchId: 'branch-main' });
  return computeSalesMetrics(d.invoices, d.salesReturns, from && to ? { from, to } : undefined);
};
const analytics = () => ({ s: salesFor({ branchId: 'branch-main' } as never)! as unknown as Record<string, number>, f: financeFor({ branchId: 'branch-main' } as never)! as unknown as Record<string, number> });

console.log('1 Net Revenue = Gross − sämtliche VAT (ZERO, VAT_10, MARGIN, gemischt); UNPAID/PARTIAL zählen nicht');
let m = bericht();
const GROSS = 110 + 200 + 1100 + 605, VAT_ALL = 10 + 0 + 20 + 15, NET = GROSS - VAT_ALL;
ok(m.count === 4 && eq(m.gross, GROSS), `Business Reports: nur die 4 voll bezahlten Rechnungen, Gross ${GROSS} (${m.count} / ${m.gross})`);
ok(eq(m.net, NET), `Business Reports: Net Revenue ${NET} = ${GROSS} − ${VAT_ALL} VAT (vorher 2.000 = Margin-VAT 30 nicht abgezogen) (${m.net})`);
ok(eq(m.vat, 15) && eq(m.marginVat, 30) && eq(m.totalVat, VAT_ALL), `Business Reports: Standard VAT 15, Margin VAT 30, Total Sales VAT ${VAT_ALL} (${m.vat} / ${m.marginVat} / ${m.totalVat})`);
ok(eq(m.gross - m.totalVat, m.net), 'Gross Revenue − Total Sales VAT = Net Revenue');
const PROFIT = (40 + 50 + 220 + 130) - 30;
ok(eq(m.profit, PROFIT) && eq(m.cost, 60 + 150 + 880 + 470), `Gewinn ohne VAT: Marge 440 − Margin-VAT 30 = ${PROFIT}, einmal abgezogen; Einstand unverändert (${m.profit} / ${m.cost})`);
ok(eq(m.profit, m.net - m.cost), `Gewinn = Net Revenue − Einstand (${m.net} − ${m.cost})`);
let a = analytics();
ok(eq(a.s.grossRevenue, GROSS) && eq(a.s.netRevenue, NET) && eq(a.f.grossRevenue, GROSS) && eq(a.f.netRevenue, NET),
  `Analytics Sales und Finance: Gross ${GROSS}, Net ${NET} — gleich wie Business Reports (${a.s.netRevenue} / ${a.f.netRevenue})`);
ok(eq(a.s.totalProfit, m.profit) && eq(a.f.profitAfterVat, m.profit), `Analytics: Total Profit und Profit after VAT = ${m.profit}, gleich wie Business Reports (${a.s.totalProfit} / ${a.f.profitAfterVat})`);
ok(eq(a.s.marginPct, (m.profit / NET) * 100), `Analytics: Margin % = Gewinn / Netto (${a.s.marginPct.toFixed(2)} %)`);

console.log('2 Analytics → Finance: Margin-VAT genau einmal; Vorsteuer');
ok(eq(a.f.totalVat, VAT_ALL), `Output-VAT ${VAT_ALL} = 10 + 20 + 10 + 5 (doppelt wären ${VAT_ALL + 30}) (${a.f.totalVat})`);
DB.run(`INSERT INTO purchases (id, branch_id, purchase_number, supplier_id, status, total_amount, paid_amount, remaining_amount, purchase_date, created_at, updated_at)
  VALUES ('pur-1','branch-main','PUR-1','sup-1','PAID',77,77,0,'2026-11-01',?,?)`, [NOW, NOW]);
DB.run(`INSERT INTO purchase_lines (id, purchase_id, quantity, unit_price, line_total, vat_amount) VALUES ('pl-1','pur-1',1,70,77,7)`);
a = analytics();
ok(eq(a.f.totalInputVat, 7) && eq(a.f.netVatOwed, VAT_ALL - 7) && eq(a.f.vatRefundDue, 0), `Vorsteuer 7 → Net VAT Owed ${VAT_ALL - 7} (${a.f.netVatOwed})`);
ok(eq(a.f.totalVat, VAT_ALL), 'Output-VAT unverändert durch Vorsteuer');

console.log('3 Retoure mit Credit Note (wirksam) und nur beantragte Retoure');
DB.run(`INSERT INTO sales_returns (id, branch_id, return_number, invoice_id, customer_id, status, total_amount, return_date, refund_paid_amount, created_at)
  VALUES ('ret-req','branch-main','RET-1','A-VAT10','cust-1','REQUESTED',55,'2026-11-12',0,?)`, [NOW]);
m = bericht();
ok(eq(m.net, NET) && eq(m.gross, GROSS), 'beantragte Retoure ohne Credit Note mindert nichts');
DB.run(`INSERT INTO sales_returns (id, branch_id, return_number, invoice_id, customer_id, status, total_amount, return_date, refund_paid_amount, created_at)
  VALUES ('ret-c','branch-main','RET-2','C-MARGIN','cust-1','REFUNDED',550,'2026-11-15',550,?)`, [NOW]);
m = bericht();
ok(eq(m.gross, GROSS - 550) && eq(m.net, NET - 540), `halbe Retoure auf MARGIN-Rechnung: Gross −550, Net −540 (= 1.080 × ½, Margin-VAT anteilig mit) (${m.net})`);
ok(eq(m.profit, PROFIT - 100) && eq(m.marginVat, 20) && eq(m.gross - m.totalVat, m.net), `Gewinn anteilig −100 (= (220 − 20) × ½), Margin-VAT anteilig 30 → 20, Gross − Total VAT = Net (${m.profit})`);
a = analytics();
ok(eq(a.s.netRevenue, m.net) && eq(a.f.netRevenue, m.net) && eq(a.f.grossRevenue, m.gross), `Analytics nach Retoure gleich wie Business Reports: Net ${a.f.netRevenue}`);
ok(eq(a.s.totalProfit, m.profit) && eq(a.f.profitAfterVat, m.profit), `Analytics-Gewinn nach Retoure gleich: ${a.f.profitAfterVat}`);

console.log('3b Einstandskorrektur nach dem Verkauf (Additional Costs / Einkauf korrigiert, D1)');
DB.run(`INSERT INTO cost_corrections (id, branch_id, correction_number, purchase_id, purchase_line_id, edit_id, kind, invoice_id, invoice_line_id, quantity,
    old_unit_cost, new_unit_cost, unit_delta, amount, booking_date, economic_date, status, created_at)
  VALUES ('cc-1','branch-main','CC-1','pur-1','pl-1','ed-1','ENTRY_ERROR','D-MIXED','D-MIXED-L0',1,440,455,15,15,'2026-11-20','2026-08-05','ACTIVE',?)`, [NOW]);
m = bericht();
ok(eq(m.profit, PROFIT - 100 - 15) && eq(m.net, NET - 540), `Korrektur +15 Einstand: Gewinn −15, Umsatz/VAT unverändert (${m.profit})`);
a = analytics();
ok(eq(a.s.totalProfit, m.profit) && eq(a.f.profitAfterVat, m.profit), `Analytics berücksichtigt die Korrektur gleich (${a.f.profitAfterVat})`);

console.log('4 Zeitraumfilter');
const q4 = bericht('2026-10-01T00:00:00.000Z', '2026-12-31T23:59:59.999Z');
ok(q4.count === 3 && eq(q4.gross, 110 + 200 + 1100 - 550) && eq(q4.net, 100 + 200 + 1080 - 540), `Q4: A, B, C mit Retoure → Net ${q4.net}`);
const q3 = bericht('2026-07-01T00:00:00.000Z', '2026-09-30T23:59:59.999Z');
ok(q3.count === 1 && eq(q3.gross, 605) && eq(q3.net, 590), `Q3: gemischte Rechnung → Net 590 = 605 − 10 Margin-VAT − 5 VAT (${q3.net})`);
ok(eq(q3.vat, 5) && eq(q3.marginVat, 10) && eq(q3.totalVat, 15) && eq(q3.profit, 130 - 10 - 15), `Q3: Standard 5, Margin 10, Total 15; Gewinn 130 − 10 − 15 = 105 (${q3.profit})`);
ok(eq(q3.net + q4.net, m.net), 'Q3 + Q4 = Gesamt');

console.log('5 Abgrenzung: nichts außerhalb der Report-Berechnung geändert');
const stand = DB.exec("SELECT SUM(net_amount), SUM(vat_amount), SUM(gross_amount), SUM(margin_snapshot) FROM invoices")[0].values[0].map(Number);
bericht(); analytics();
const nachher = DB.exec("SELECT SUM(net_amount), SUM(vat_amount), SUM(gross_amount), SUM(margin_snapshot) FROM invoices")[0].values[0].map(Number);
ok(JSON.stringify(stand) === JSON.stringify(nachher), 'Rechnungen: gespeicherte Netto/VAT/Brutto/Marge unverändert (Reports lesen nur)');
ok(!/net_amount|netOfInvoice|NETTO_SQL/.test(src('src/core/tax/nbr-export.ts').replace(/\/\/.*$/gm, '')), 'NBR-Export benutzt die geänderte Netto-Regel nicht');
ok(/data-report-sales-vat/.test(src('src/pages/reports/BusinessReportsPage.tsx')) && /STANDARD VAT/.test(src('src/pages/reports/BusinessReportsPage.tsx')) && /MARGIN VAT"/.test(src('src/pages/reports/BusinessReportsPage.tsx')) && /TOTAL SALES VAT/.test(src('src/pages/reports/BusinessReportsPage.tsx')),
  'Business Reports zeigen Standard VAT, Margin VAT, Total Sales VAT');
ok(/profitOfInvoice\(i\)/.test(src('src/pages/reports/BusinessReportsPage.tsx')) && !/effectiveMargin\(/.test(src('src/pages/reports/BusinessReportsPage.tsx')), 'Business Reports (Mitarbeiter, Liste): Gewinn ohne VAT');
ok(/status = 'FINAL'/.test(src('src/core/reports/sales-metrics-loader.ts')) && /i\.status === 'FINAL'/.test(src('src/core/reports/sales-metrics.ts')), 'Zahlungsregel unverändert: nur FINAL (voll bezahlt) zählt');

console.log(`\nsales-metrics VAT net: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const x of fails) console.log('  FAIL ' + x); process.exit(1); }
console.log('SALES_METRICS_VAT_CORRECTION_PROVED');
