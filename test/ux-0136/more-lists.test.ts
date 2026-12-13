// UX-0136 — einheitlicher Datumsfilter auf Banking, Credit Notes, Offers, Orders, Approval-Transfers,
// Consignment-Items, Scrap Trades; Sortierung der Collection.
// Run: node test/ux-0136/more-lists.test.ts
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (p: string) => readFileSync(resolvePath(repo, p), 'utf8');
let pass = 0, fail = 0;
function check(name: string, cond: boolean) { if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name); } }

const pages: [string, string, string][] = [
  ['banking/BankingPage', 'banking', 'dayInRange(t.date || t.createdAt, dateFrom, dateTo)'],
  ['credit-notes/CreditNoteList', 'credit-notes', 'dayInRange(cn.issuedAt || cn.createdAt, dateFrom, dateTo)'],
  ['offers/OfferList', 'offers', 'dayInRange(o.createdAt, dateFrom, dateTo)'],
  ['orders/OrderList', 'orders', 'dayInRange(o.orderDate || o.createdAt, dateFrom, dateTo)'],
  ['agents/AgentList', 'approval-transfers', 'dayInRange(t.transferredAt || t.createdAt, dateFrom, dateTo)'],
  ['consignments/ConsignmentList', 'consignment-items', 'dayInRange(c.agreementDate || c.createdAt, dateFrom, dateTo)'],
  ['scrap-trades/ScrapTradeList', 'scrap-trades', 'dayInRange(t.tradeDate || t.createdAt, dateFrom, dateTo)'],
];
for (const [p, id, pred] of pages) {
  const s = src(`src/pages/${p}.tsx`);
  check(`L ${p}: DateRangeFilter, Zustand bleibt beim Zurückgehen, Filter auf das Belegdatum`,
    s.includes(`testId="${id}"`) && s.includes("useListState<string>('dateFrom', '')") && s.includes("useListState<string>('dateTo', '')") && s.includes(pred));
  check(`L ${p}: Abhängigkeiten enthalten dateFrom/dateTo`, /dateFrom, dateTo\]\);/.test(s));
}
const w = src('src/pages/watches/WatchList.tsx');
check('W1 Collection: Sortierung (Neu/Alt, Name, Preis), bleibt beim Zurückgehen', w.includes("useListState<string>('collectionSort', '')") && w.includes('data-collection-sort') && ['created:desc', 'name:asc', 'price:desc'].every(k => w.includes(`value="${k}"`)));
check('W2 Collection: Export/Inventur nutzen weiter die angezeigte Liste', w.includes('exportProductsToExcel(filtered, categories)'));

console.log(`\nUX-0136 MORE LISTS: ${pass} ok, ${fail} fail`);
if (fail > 0) process.exit(1);
