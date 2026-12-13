// ════════════════════════════════════════════════════════════════════════════
// REPORT-PERIOD-LISTS (13.12.2026) — Datumsfilter der Rechnungsliste + anklickbare Einzellisten der Business Reports.
// Run: node test/report-period-lists/report-period-lists.test.ts
//
//   P1 localDayOf: Ortszeit-Kalendertag, reines Datum unverschoben, ungültig → ''
//   P2 dayInRange: Grenzen inklusive, offene Grenzen, ohne Datum bei aktivem Filter → false
//   P3 finalInvoicesInPeriod = genau die Rechnungen, die computeSalesMetrics zählt (Anzahl + Brutto)
//   P4 expensesInPeriod: Stornierte raus, Periode inklusive, „Today" lokal; Summen je Kategorie
//   P5 Verdrahtung: Rechnungsliste filtert auf das angezeigte Datum, Reports nutzen die Listen, Ausgabenliste kennt ?focus=
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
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

const { localDayOf, dayInRange, finalInvoicesInPeriod, expensesInPeriod, expenseTotalsByCategory } =
  await import('../../src/core/reports/report-period-lists.ts');
const { computeSalesMetrics } = await import('../../src/core/reports/sales-metrics.ts');

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// ── P1
console.log('P1 localDayOf');
const local = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).toISOString();
check('P1a lokale Mitternacht bleibt derselbe Tag', localDayOf(local(2026, 12, 13, 0, 5)) === '2026-12-13', localDayOf(local(2026, 12, 13, 0, 5)));
check('P1b späte Uhrzeit bleibt derselbe Tag', localDayOf(local(2026, 12, 13, 23, 55)) === '2026-12-13');
check('P1c reines Datum unverschoben', localDayOf('2026-11-01') === '2026-11-01');
check('P1d leer/ungültig → ""', localDayOf('') === '' && localDayOf(null) === '' && localDayOf('kein datum') === '');

// ── P2
console.log('P2 dayInRange');
check('P2a ohne Grenzen: alles, auch ohne Datum', dayInRange(undefined, '', '') && dayInRange(local(2020, 1, 1), '', ''));
check('P2b untere Grenze inklusive', dayInRange(local(2026, 12, 1, 0, 1), '2026-12-01', '2026-12-31'));
check('P2c obere Grenze inklusive (23:59)', dayInRange(local(2026, 12, 31, 23, 59), '2026-12-01', '2026-12-31'));
check('P2d Vortag draussen', !dayInRange(local(2026, 11, 30, 23, 59), '2026-12-01', '2026-12-31'));
check('P2e Folgetag draussen', !dayInRange(local(2027, 1, 1, 0, 0), '2026-12-01', '2026-12-31'));
check('P2f nur „von"', dayInRange(local(2030, 5, 5), '2026-12-01', '') && !dayInRange(local(2026, 11, 5), '2026-12-01', ''));
check('P2g nur „bis"', dayInRange(local(2019, 5, 5), '', '2026-12-01') && !dayInRange(local(2026, 12, 2), '', '2026-12-01'));
check('P2h ohne Datum bei aktivem Filter → nicht drin', !dayInRange('', '2026-12-01', ''));

// ── P3
console.log('P3 finalInvoicesInPeriod = computeSalesMetrics');
const line = (unitPrice: number) => ({ unitPrice, quantity: 1, purchasePriceSnapshot: 50, lineTotal: unitPrice, vatAmount: 0, taxScheme: 'ZERO', vatRate: 0 });
const inv = (id: string, status: string, issuedAt: string | undefined, gross: number) => ({
  id, status, issuedAt, createdAt: issuedAt || '2026-01-01T00:00:00.000Z', grossAmount: gross, netAmount: gross, vatAmount: 0, paidAmount: gross,
  lines: [line(gross)],
});
const invoices = [
  inv('a', 'FINAL', '2026-12-05T10:00:00.000Z', 100),
  inv('b', 'FINAL', '2026-12-10T10:00:00.000Z', 200),
  inv('c', 'PARTIAL', '2026-12-06T10:00:00.000Z', 300),
  inv('d', 'FINAL', '2026-10-01T10:00:00.000Z', 400),
  inv('e', 'CANCELLED', '2026-12-07T10:00:00.000Z', 500),
  inv('f', 'DRAFT', '2026-12-08T10:00:00.000Z', 600),
];
const period = { from: '2026-12-01', to: '2026-12-31T23:59:59' };
const list = finalInvoicesInPeriod(invoices, period);
const m = computeSalesMetrics(invoices as never, [], period);
check('P3a nur FINAL in der Periode (a, b)', list.map(i => i.id).join(',') === 'b,a', list.map(i => i.id).join(','));
check('P3b Anzahl = KPI „Invoices (FINAL)"', list.length === m.count, `${list.length} vs ${m.count}`);
check('P3c Brutto der Liste = KPI „Gross Revenue" (ohne Returns)', Math.abs(list.reduce((s, i) => s + i.grossAmount, 0) - m.gross) < 1e-9);
const all = finalInvoicesInPeriod(invoices, { from: '1970-01-01', to: '2100-01-01' });
check('P3d „All": alle FINAL, neueste zuerst', all.map(i => i.id).join(',') === 'b,a,d');

// ── P4
console.log('P4 expensesInPeriod');
const exp = (id: string, category: string, amount: number, expenseDate: string, status?: string) => ({ id, category, amount, expenseDate, status }) as never;
const expenses = [
  exp('x1', 'Rent', 500, '2026-12-01'),
  exp('x2', 'Rent', 50, '2026-12-31', 'PAID'),
  exp('x3', 'Utilities', 30, '2026-12-15', 'CANCELLED'),
  exp('x4', 'Utilities', 70, '2026-11-30'),
  exp('x5', 'Inventory', 900, '2026-12-20', 'PENDING'),
];
const ep = expensesInPeriod(expenses, period) as Array<{ id: string }>;
check('P4a Periode inklusive, Stornierte raus, neueste zuerst', ep.map(e => e.id).join(',') === 'x2,x5,x1', ep.map(e => e.id).join(','));
const tot = expenseTotalsByCategory(ep as never) as Record<string, number>;
check('P4b Summen je Kategorie', tot.Rent === 550 && tot.Inventory === 900 && tot.Utilities === undefined, JSON.stringify(tot));
const todayFrom = new Date(2026, 11, 15).toISOString();       // lokale Mitternacht → in Bahrain der UTC-Vortag
const todayTo = new Date(2026, 11, 15, 18, 0).toISOString();
const today = expensesInPeriod([exp('t1', 'Rent', 1, '2026-12-14'), exp('t2', 'Rent', 1, '2026-12-15')], { from: todayFrom, to: todayTo }) as Array<{ id: string }>;
check('P4c „Today" = lokaler Kalendertag (kein UTC-Vortag)', today.map(e => e.id).join(',') === 't2', today.map(e => e.id).join(','));

// ── P5
console.log('P5 Verdrahtung');
const src = (p: string) => readFileSync(resolvePath(repo, p), 'utf8');
const il = src('src/pages/invoices/InvoiceList.tsx');
check('P5a Rechnungsliste: Filter auf das angezeigte Datum', /dayInRange\(invoiceDocumentDate\(i, nbrPaymentsByInvoice\.get\(i\.id\)\)\.date, dateFrom, dateTo\)/.test(il));
check('P5b Rechnungsliste: von/bis in der URL (?from / ?to)', il.includes("searchParams.get('from')") && il.includes("searchParams.get('to')"));
// UX-0136 — Felder und „Clear dates" kommen aus dem gemeinsamen DateRangeFilter.
check('P5c Rechnungsliste: Felder + „Clear dates"', il.includes('<DateRangeFilter from={dateFrom} to={dateTo} onChange={setDateRange}'));
const br = src('src/pages/reports/BusinessReportsPage.tsx');
check('P5d Reports: Rechnungsliste der Periode', br.includes('finalInvoicesInPeriod(filteredInvoices, periodRange)'));
check('P5e Reports: Profit-Liste nicht mehr „erste 20 aller Zeiten"', !br.includes(".filter(i => i.status === 'FINAL').slice(0, 20)"));
check('P5f Reports: Sales, Profit und Tax zeigen die Liste', (br.match(/<PeriodInvoiceList /g) || []).length === 3);
check('P5g Reports: Rechnung anklickbar', br.includes('navigate(`/invoices/${id}`)'));
check('P5h Reports: Expenses nach Periode, anklickbar', br.includes('expensesInPeriod(expenses, periodRange)') && br.includes('navigate(`/expenses?focus=${e.id}`)') && !br.includes('getTotalsByCategory()'));
check('P5i Reports: Bestand anklickbar', br.includes('navigate(`/collection/${it.id}`)'));
check('P5j Reports: Lieferant / Kunde anklickbar', br.includes('navigate(`/suppliers/${s.id}`)') && br.includes('navigate(`/clients/${c.id}`)'));
const el = src('src/pages/expenses/ExpenseList.tsx');
check('P5k Ausgabenliste: ?focus=<id> öffnet die Ausgabe', el.includes("searchParams.get('focus')") && /setEditId\(e\.id\); setEditForm\(\{ \.\.\.e \}\);\s+const next = new URLSearchParams\(searchParams\);\s+next\.delete\('focus'\)/.test(el));

console.log(`\nREPORT-PERIOD-LISTS: ${pass} ok, ${fail} fail`);
if (fail > 0) process.exit(1);
