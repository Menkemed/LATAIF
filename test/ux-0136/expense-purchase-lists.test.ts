// UX-0136 — Expenses + Purchases: Datumsfilter, Summen der gefilterten Liste, sortierbare Spalten.
// Run: node test/ux-0136/expense-purchase-lists.test.ts
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (p: string) => readFileSync(resolvePath(repo, p), 'utf8');
let pass = 0, fail = 0;
function check(name: string, cond: boolean) { if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name); } }

const ex = src('src/pages/expenses/ExpenseList.tsx');
check('E1 Datumsfilter auf das Ausgabedatum, bleibt beim Zurückgehen', ex.includes("useListState<string>('dateFrom', '')") && ex.includes('dayInRange(e.expenseDate, dateFrom, dateTo)') && ex.includes('testId="expenses"'));
check('E2 Summen der angezeigten Ausgaben, stornierte ausgenommen', ex.includes("const listTotals = useMemo(() => filtered.filter(e => e.status !== 'CANCELLED')") && ex.includes('data-expense-amount-sum'));
check('E3 Paid/Remaining aus derselben Abrechnung wie die Zeile (inkl. Guthaben)', ex.includes('paid: s.paid + (st?.settled || 0), remaining: s.remaining + (st?.remaining || 0)'));
check('E4 sortierbare Spalten', ["['NUMBER', 'number']", "['DATE', 'date']", "['AMOUNT', 'amount']", "['REMAINING', 'remaining']"].every(s => ex.includes(s)) && ex.includes("useListState<SortState>('sort', NO_SORT)"));
check('E5 ?focus öffnet weiterhin die Ausgabe', ex.includes("searchParams.get('focus')"));

const pu = src('src/pages/purchases/PurchaseList.tsx');
check('P1 Datumsfilter auf das Einkaufsdatum, bleibt beim Zurückgehen', pu.includes("useListState<string>('dateFrom', '')") && pu.includes('dayInRange(p.purchaseDate || p.createdAt, dateFrom, dateTo)'));
check('P2 Summen der angezeigten Einkäufe, stornierte ausgenommen', pu.includes("filtered.filter(p => p.status !== 'CANCELLED').reduce(") && pu.includes('data-purchase-total-sum'));
check('P3 sortierbare Spalten', ["['NUMBER', 'number']", "['SUPPLIER', 'supplier']", "['TOTAL', 'total']", "['STATUS', 'status']"].every(s => pu.includes(s)));
check('P4 Kopfzeile „outstanding" unverändert über alle Einkäufe', pu.includes('subtitle={`${purchases.length} purchases · ${fmt(totalOutstanding)} BHD outstanding`}'));

console.log(`\nUX-0136 EXPENSE/PURCHASE LISTS: ${pass} ok, ${fail} fail`);
if (fail > 0) process.exit(1);
