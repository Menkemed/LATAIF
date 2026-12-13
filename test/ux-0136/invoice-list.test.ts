// UX-0136 — Rechnungsliste: einheitlicher Datumsfilter, CSV = angezeigte Liste, Summen, sortierbare Spalten.
// Run: node test/ux-0136/invoice-list.test.ts
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const il = readFileSync(resolvePath(repo, 'src/pages/invoices/InvoiceList.tsx'), 'utf8');
let pass = 0, fail = 0;
function check(name: string, cond: boolean) { if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name); } }

const csv = il.slice(il.indexOf('function handleExportCsv()'), il.indexOf('function handleNbrExport()'));
check('I1 CSV exportiert die angezeigte Liste (alle Filter, Suche, Sortierung)', csv.includes('const rows = filtered.map(inv => {') && !csv.includes('invoices.map('));
check('I2 CSV-Knopf nur aktiv, wenn etwas angezeigt wird', il.includes('disabled={filtered.length === 0} data-invoice-csv'));
check('I3 Summen Total/Paid/Remaining aus der angezeigten Liste', il.includes('const listTotals = useMemo(() => filtered.reduce(') && il.includes('data-invoice-total-sum') && il.includes('data-invoice-paid-sum') && il.includes('data-invoice-remaining-sum'));
check('I4 Summen als Rechnungsbeträge gekennzeichnet, nicht Umsatz', il.includes('invoice amounts, not revenue'));
check('I5 Remaining-Summe nutzt dieselbe Regel wie die Zeile (storniert = 0)', il.includes('remaining: s.remaining + (invoiceRemaining(i) ?? 0)'));
check('I6 sortierbare Spalten Datum, Nummer, Kunde, Total, Paid, Remaining, Status', ["['DATE', 'date']", "['INVOICE #', 'number']", "['CLIENT', 'client']", "['TOTAL', 'total']", "['PAID', 'paid']", "['REMAINING', 'remaining']", "['STATUS', 'status']"].every(s => il.includes(s)));
check('I7 Sortierung bleibt beim Zurückgehen', il.includes("useListState<SortState>('sort', NO_SORT)"));
check('I8 Datumsfilter = gemeinsamer DateRangeFilter, Grenzen in der Adresse', il.includes('<DateRangeFilter from={dateFrom} to={dateTo} onChange={setDateRange}') && il.includes("if (from) next.set('from', from)"));
check('I9 NBR-Export unverändert (alle FINAL des Jahres, nicht die Liste)', il.includes('exportNbrVatReport(nbrYear, invoices, customers, products, Array.from(nbrSelected), nbrPaymentsByInvoice)'));

console.log(`\nUX-0136 INVOICE LIST: ${pass} ok, ${fail} fail`);
if (fail > 0) process.exit(1);
