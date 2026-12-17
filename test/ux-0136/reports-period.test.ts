// ════════════════════════════════════════════════════════════════════════════
// UX-0136 Teil A/B — Kalenderzeiträume, Sortierung, Business Reports (Zustand, Filter je Report, Exporte, Schlüssel).
// Run: node test/ux-0136/reports-period.test.ts
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { calendarPeriodDays, matchingPeriodKey, dayRangeToIso, CALENDAR_PERIODS } = await import('../../src/core/utils/calendar-period.ts');
const { sortRows, nextSort, NO_SORT } = await import('../../src/core/utils/list-sort.ts');

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
const j = (x: unknown) => JSON.stringify(x);

console.log('C1 Kalenderzeiträume (Bezug: Mi 13.05.2026, 10:00 Ortszeit)');
const now = new Date(2026, 4, 13, 10, 0);
const eq = (k: string, from: string, to: string) => { const r = calendarPeriodDays(k as never, now); check(`C1 ${k} = ${from} … ${to}`, r.from === from && r.to === to, j(r)); };
eq('today', '2026-05-13', '2026-05-13');
eq('yesterday', '2026-05-12', '2026-05-12');
eq('this_week', '2026-05-11', '2026-05-17');
eq('this_month', '2026-05-01', '2026-05-31');
eq('last_month', '2026-04-01', '2026-04-30');
eq('this_quarter', '2026-04-01', '2026-06-30');
eq('last_quarter', '2026-01-01', '2026-03-31');
eq('this_year', '2026-01-01', '2026-12-31');
eq('last_year', '2025-01-01', '2025-12-31');
eq('all', '', '');
check('C1 Jahreswechsel: Last Month im Januar = Dezember Vorjahr', j(calendarPeriodDays('last_month', new Date(2027, 0, 5))) === j({ from: '2026-12-01', to: '2026-12-31' }));
check('C1 Last Quarter im Q1 = Q4 Vorjahr', j(calendarPeriodDays('last_quarter', new Date(2027, 1, 5))) === j({ from: '2026-10-01', to: '2026-12-31' }));
check('C1 Woche am Sonntag: Montag davor bis Sonntag', j(calendarPeriodDays('this_week', new Date(2026, 4, 17))) === j({ from: '2026-05-11', to: '2026-05-17' }));
check('C1 Februar Schaltjahr', calendarPeriodDays('this_month', new Date(2028, 1, 10)).to === '2028-02-29');
check('C1 alle 11 Zeiträume vorhanden', CALENDAR_PERIODS.map(p => p.key).join(',') === 'today,yesterday,this_week,this_month,last_month,this_quarter,last_quarter,this_year,last_year,all,custom');
check('C2 matchingPeriodKey erkennt This Month', matchingPeriodKey({ from: '2026-05-01', to: '2026-05-31' }, now) === 'this_month');
check('C2 eigene Grenzen → custom', matchingPeriodKey({ from: '2026-05-02', to: '2026-05-31' }, now) === 'custom');
check('C2 leer → all', matchingPeriodKey({ from: '', to: '' }, now) === 'all');
const iso = dayRangeToIso({ from: '2026-05-01', to: '2026-05-31' }, now);
check('C3 ISO-Grenzen = lokale Mitternacht / lokales Tagesende', new Date(iso.from).getTime() === new Date(2026, 4, 1).getTime() && new Date(iso.to).getTime() === new Date(2026, 4, 31, 23, 59, 59, 999).getTime());
check('C3 offene Grenzen: 1970 bis jetzt', j(dayRangeToIso({ from: '', to: '' }, now)) === j({ from: '1970-01-01', to: now.toISOString() }));

console.log('S Sortierung');
const rows = [{ n: 'b', v: 2 }, { n: 'a', v: 10 }, { n: '', v: 5 }, { n: 'c', v: 2 }];
const acc = { n: (r: { n: string }) => r.n, v: (r: { v: number }) => r.v };
check('S1 ohne Schlüssel unverändert', sortRows(rows, NO_SORT, acc as never).map(r => r.n).join('|') === 'b|a||c');
check('S2 Zahl absteigend, stabil', sortRows(rows, { key: 'v', dir: 'desc' }, acc as never).map(r => r.n).join('|') === 'a||b|c');
check('S3 Text aufsteigend, leer am Ende', sortRows(rows, { key: 'n', dir: 'asc' }, acc as never).map(r => r.n).join('|') === 'a|b|c|');
check('S4 Text absteigend, leer weiter am Ende', sortRows(rows, { key: 'n', dir: 'desc' }, acc as never).map(r => r.n).join('|') === 'c|b|a|');
check('S5 Klickfolge desc → asc → aus', j(nextSort(NO_SORT, 'v')) === j({ key: 'v', dir: 'desc' }) && nextSort({ key: 'v', dir: 'desc' }, 'v').dir === 'asc' && nextSort({ key: 'v', dir: 'asc' }, 'v').key === '');

console.log('R Business Reports (Verdrahtung)');
const br = readFileSync(resolvePath(repo, 'src/pages/reports/BusinessReportsPage.tsx'), 'utf8');
check('R1 Report/Zeitraum/Filter über useListState (bleiben beim Zurückgehen)', ["useListState<ReportKey>('report'", "useListState<string>('periodFrom'", "useListState<string>('periodTo'", "useListState<string>('categoryFilter'", "useListState<string>('customerFilter'", "useListState<string>('supplierFilter'"].every(s => br.includes(s)));
check('R2 kein gleitender Zeitraum / kein Live-Modus mehr', !br.includes("setMonth(now.getMonth() - 1)") && !br.includes("setMode(") && br.includes('dayRangeToIso({ from: periodFrom, to: periodTo })'));
check('R3 Standard = This Month (Kalender)', br.includes("calendarPeriodDays('this_month').from") && br.includes("calendarPeriodDays('this_month').to"));
check('R4 Status-Filter entfernt (Sales/Profit/Tax nur FINAL)', !br.includes('statusFilter') && !br.includes('Any invoice status'));
check('R5 Lieferanten-Filter wirkt (Expenses + Payables)', br.includes('.filter(e => !supF || e.supplierId === supF)') && br.includes('(!supF || s.id === supF)'));
check('R6 Filter nur, wo sie wirken', br.includes('REPORT_FILTERS[active]') && /visibleFilters\.includes\('category'\)/.test(br) && /visibleFilters\.includes\('supplier'\)/.test(br));
check('R7 Kategorie-Filter: Profit-Liste = dieselben Zeilen wie die Kennzahl', br.includes('for (const l of categoryLinesOf(i)) {') && br.includes('profit += lineProfit(l) * rest; cost += lineCost(l) * rest;') && br.includes('invoices={profitListInvoices}'));
check('R8 Kategorie-Filter wirkt auf Inventory', br.includes('&& (!catF || p.categoryId === catF)'));
check('R9 Exporte enthalten die Einzellisten + Zeitraum/Filter im Titel', br.includes('const detail = buildDetailRows();') && br.includes('[...built.rows, [\'\'], ...detail]') && br.includes("${periodFrom || 'start'} – ${periodTo || 'today'}"));
check('R10 Stock by Category: eindeutiger Schlüssel (Kategorie-ID)', br.includes('<div key={c.id} className="flex justify-between items-center"') && !br.includes('<div key={c.name} className="flex justify-between items-center" style={{ padding: \'10px 0\', borderBottom: \'1px solid #E5E9EE\', fontSize: 13 }}>\n                <span style={{ color: \'#0F0F10\' }}>{c.name}</span>\n                <div className="flex gap-6">\n                  <span style={{ color: \'#6B7280\' }}>{c.count} items'));
check('R11 Tagesfelder vergleichen Ortszeit-Tage (kein UTC-Abschneiden)', !/periodRange\.(from|to)\.(slice|split)/.test(br) && br.includes('periodDays.from'));
check('R12 Sales-Liste: Summe nach Retouren = Gross Revenue (Owner 17.12.)', br.includes('Total of listed invoices (after returns) = Gross Revenue') && br.includes('nachRetoure(i).grossRest'));

console.log(`\nUX-0136 REPORTS: ${pass} ok, ${fail} fail`);
if (fail > 0) process.exit(1);
