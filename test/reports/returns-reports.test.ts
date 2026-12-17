// RETURNS-REPORTS (Owner 17.12.2026) — Monatsreihe, Kennzeichnung und Zeilen-Retouren folgen derselben Regel wie
// computeSalesMetrics: nur wirksame Retouren (APPROVED/REFUNDED/CLOSED), Betrag totalAmount (nie die Auszahlung),
// Monat der Rechnung (auch bei Retoure/Auszahlung in einem späteren Monat), jede Retoure genau einmal.
// Run: npx tsx test/reports/returns-reports.test.ts
import {
  computeSalesMetrics, grossByInvoiceMonth, invoiceReturnState, returnedByInvoiceLine,
  type SalesMetricsInvoice, type SalesMetricsReturn,
} from '../../src/core/reports/sales-metrics.ts';

let pass = 0;
const fail: string[] = [];
const check = (c: unknown, m: string) => { if (c) pass++; else { fail.push(m); console.log('  x ' + m); } };
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

type Inv = SalesMetricsInvoice & { lines: Array<{ id: string; productId: string; quantity: number; taxScheme: string; vatAmount: number }> };
type Ret = SalesMetricsReturn & { lines: Array<{ invoiceLineId?: string; productId?: string; quantity: number; lineTotal: number }> };
const inv = (id: string, day: string, gross: number, lines: Inv['lines']): Inv => ({
  id, status: 'FINAL', grossAmount: gross, netAmount: gross, marginSnapshot: gross / 2, purchasePriceSnapshot: gross / 2, issuedAt: day, lines,
});
const ret = (invoiceId: string, total: number, lines: Ret['lines'], o: Partial<Ret> = {}): Ret => ({
  invoiceId, status: o.status ?? 'APPROVED', totalAmount: total, refundPaidAmount: o.refundPaidAmount ?? 0,
  refundPaidDate: o.refundPaidDate, returnDate: o.returnDate, lines,
});

// A: November, 2 Stück à 500, teilweise (1 Stück) retourniert, Erstattung erst im Dezember AUSGEZAHLT.
// B: November, 1 Stück 300, vollständig retourniert, Erstattung NICHT ausgezahlt.
// C: Dezember, 1 Stück 200, Retoure REQUESTED (keine Gutschrift) → zählt nicht.
// D: Dezember, 1 Stück 400, Retoure REJECTED (storniert) → zählt nicht.
const invoices: Inv[] = [
  inv('A', '2026-11-10', 1000, [{ id: 'A1', productId: 'pA', quantity: 2, taxScheme: 'ZERO', vatAmount: 0 }]),
  inv('B', '2026-11-20', 300, [{ id: 'B1', productId: 'pB', quantity: 1, taxScheme: 'ZERO', vatAmount: 0 }]),
  inv('C', '2026-12-05', 200, [{ id: 'C1', productId: 'pC', quantity: 1, taxScheme: 'ZERO', vatAmount: 0 }]),
  inv('D', '2026-12-06', 400, [{ id: 'D1', productId: 'pD', quantity: 1, taxScheme: 'ZERO', vatAmount: 0 }]),
];
const returns: Ret[] = [
  ret('A', 500, [{ invoiceLineId: 'A1', productId: 'pA', quantity: 1, lineTotal: 500 }], { status: 'REFUNDED', refundPaidAmount: 500, refundPaidDate: '2026-12-02', returnDate: '2026-12-01' }),
  ret('B', 300, [{ invoiceLineId: 'B1', productId: 'pB', quantity: 1, lineTotal: 300 }], { returnDate: '2026-12-03' }),
  ret('C', 200, [{ invoiceLineId: 'C1', quantity: 1, lineTotal: 200 }], { status: 'REQUESTED' }),
  ret('D', 400, [{ productId: 'pD', quantity: 1, lineTotal: 400 }], { status: 'REJECTED' }),
];

// 1) Monatsreihe = Summe der SSOT, Retoure im Monat der Rechnung
const all = computeSalesMetrics(invoices, returns);
const byM = grossByInvoiceMonth(invoices, returns);
check(close(byM['2026-11'], 500) && close(byM['2026-12'], 600), `Monate: Nov 1300−500−300 = 500, Dez 600 (${JSON.stringify(byM)})`);
check(close(Object.values(byM).reduce((a, b) => a + b, 0), all.gross), 'Summe der Monate = Gross Revenue (kein doppelter/fehlender Abzug)');
const nov = { from: '2026-11-01', to: '2026-11-30T23:59:59' }, dez = { from: '2026-12-01', to: '2026-12-31T23:59:59' };
check(close(computeSalesMetrics(invoices, returns, nov).gross, 500) && close(computeSalesMetrics(invoices, returns, dez).gross, 600),
  'Retoure/Auszahlung im späteren Monat mindert den Rechnungsmonat, nicht den Auszahlungsmonat');
check(close(grossByInvoiceMonth(invoices, returns, dez)['2026-12'], 600) && grossByInvoiceMonth(invoices, returns, dez)['2026-11'] === undefined,
  'Dezember-Bericht: keine Auszahlung vom 02.12. abgezogen');
// Auszahlung ändert nichts (kein zweiter Abzug)
const unbezahlt = returns.map((r) => ({ ...r, refundPaidAmount: 0, refundPaidDate: undefined }));
check(JSON.stringify(grossByInvoiceMonth(invoices, unbezahlt)) === JSON.stringify(byM), 'Erstattung bezahlt oder offen: gleiche Monatsreihe');

// 2) Kennzeichnung
check(invoiceReturnState(invoices[0], returns).state === 'PARTIALLY_RETURNED' && close(invoiceReturnState(invoices[0], returns).amount, 500), 'A: Partially returned 500');
check(invoiceReturnState(invoices[1], returns).state === 'RETURNED', 'B: Returned');
check(invoiceReturnState(invoices[2], returns).state === null, 'C (REQUESTED): keine Kennzeichnung');
check(invoiceReturnState(invoices[3], returns).state === null, 'D (REJECTED): keine Kennzeichnung');
const zwei = [...returns, ret('A', 500, [{ invoiceLineId: 'A1', quantity: 1, lineTotal: 500 }], { returnDate: '2026-12-10' })];
check(invoiceReturnState(invoices[0], zwei).state === 'RETURNED', 'A nach zweiter Teilretoure: Returned');

// 3) Zeilen-Retouren (Stückzahl, Top-Artikel, Kategorie-Gewinn)
const z = returnedByInvoiceLine(invoices, returns);
check(z.get('A1')?.qty === 1 && z.get('B1')?.qty === 1 && !z.has('C1') && !z.has('D1'), `zurück je Zeile: A1 1, B1 1, C/D nichts (${JSON.stringify([...z])})`);
const ohneZeile = [ret('A', 500, [{ productId: 'pA', quantity: 1, lineTotal: 500 }])];
check(returnedByInvoiceLine(invoices, ohneZeile).get('A1')?.qty === 1, 'ohne Zeilenbezug über den Artikel der Rechnung zugeordnet');
const offen = invoices.map((i) => (i.id === 'A' ? { ...i, status: 'PARTIAL' } : i));
check(!returnedByInvoiceLine(offen, returns).has('A1'), 'nicht voll bezahlte Rechnung (PAID-Regel): keine Zeilen-Retoure');

console.log(fail.length ? `FAIL — returns-reports: ${pass} passed, ${fail.length} failed` : `PASS — returns-reports: ${pass} passed, 0 failed`);
process.exit(fail.length ? 1 : 0);
