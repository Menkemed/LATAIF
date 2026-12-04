// v0.8.124 — Rechnungsstatus-Anzeige, PDF-Titel, Listenfilter und die gemeinsame Agentenübersicht (rein, ohne DB).
// Referenzfälle aus der Produktion (nur als Zahlen nachgebaut): PINV-2026-000058 storniert 190 BHD;
// TRF-2026-00030 / PINV-2026-000059 „I collected" — Our Price 130, Verkauf 250, Agentenanteil 60, unbezahlt.
// Run: node test/v0124/invoice-agent-overview.test.ts
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier.startsWith('@/')) {
      const p = resolvePath(repo, 'src', specifier.slice(2));
      return { url: pathToFileURL(existsSync(p) ? p : p + '.ts').href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
} as never);

const st = await import('../../src/core/invoices/invoice-display-status.ts');
const { agentOverview } = await import('../../src/core/agents/agent-overview.ts');
const { approvalRowMoney, approvalStatusLabel } = await import('../../src/core/agents/approval-rows.ts');
const { agentStatementFigures } = await import('../../src/core/pdf/agent-settlement-statement.ts');

let PASS = 0, FAIL = 0;
const ok = (c: unknown, m: string) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; console.log('  x ' + m); } };
const inv = (status: string, grossAmount: number, paidAmount: number) => ({ status, grossAmount, paidAmount });

// ══ A — Anzeige-Status ══
{
  ok(st.invoiceDisplayStatus(inv('PARTIAL', 250, 0)) === 'Unpaid', 'A1 PARTIAL ohne Zahlung → Unpaid (nicht „Partial")');
  ok(st.invoiceDisplayStatus(inv('PARTIAL', 250, 100)) === 'Partially Paid', 'A2 PARTIAL teilweise → Partially Paid');
  ok(st.invoiceDisplayStatus(inv('FINAL', 250, 250)) === 'Paid', 'A3 FINAL voll → Paid');
  ok(st.invoiceDisplayStatus(inv('DRAFT', 250, 0)) === 'Draft', 'A4 DRAFT → Draft');
  ok(st.invoiceDisplayStatus(inv('CANCELLED', 190, 0)) === 'Cancelled', 'A5 CANCELLED (PINV-58) → Cancelled');
  ok(st.invoiceDisplayStatus(inv('RETURNED', 250, 250)) === 'Returned', 'A6 RETURNED → Returned');
  ok(st.invoiceDisplayStatus(inv('PARTIAL', 250, 0), 'PARTIAL_RETURN') === 'Partially Returned', 'A7 Teilretoure → Partially Returned');
  ok(st.invoiceDisplayStatus(inv('PARTIAL', 250, 0), 'NONE', 250) === 'Credited', 'A8 voll gutgeschrieben → Credited');
  ok(st.invoiceDisplayStatus(inv('PARTIAL', 250, 150), 'NONE', 100) === 'Paid', 'A9 Rest nach Gutschrift bezahlt → Paid');
}

// ══ B — PDF-Titel (Owner) ══
{
  ok(st.invoicePdfTitle(inv('PARTIAL', 250, 0)) === 'UNPAID INVOICE', 'B1 keine Zahlung → UNPAID INVOICE');
  ok(st.invoicePdfTitle(inv('PARTIAL', 250, 0.004)) === 'UNPAID INVOICE', 'B1b Rundungsrest < 0,005 → UNPAID INVOICE');
  ok(st.invoicePdfTitle(inv('PARTIAL', 250, 100)) === 'ADVANCE PAYMENT INVOICE', 'B2 teilweise → ADVANCE PAYMENT INVOICE');
  ok(st.invoicePdfTitle(inv('FINAL', 250, 250)) === 'TAX INVOICE', 'B3 voll → TAX INVOICE');
  ok(st.invoicePdfTitle(inv('DRAFT', 250, 0)) === 'PROFORMA INVOICE', 'B4 Entwurf → PROFORMA INVOICE (unverändert)');
  ok(st.invoicePdfTitle(inv('CANCELLED', 190, 0)) === 'TAX INVOICE', 'B5 storniert → TAX INVOICE (+ Stempel CANCELLED, unverändert)');
}

// ══ C — Listenfilter und offener Betrag ══
{
  const rows = [
    ['u', inv('PARTIAL', 100, 0)], ['p', inv('PARTIAL', 100, 40)], ['f', inv('FINAL', 100, 100)], ['d', inv('DRAFT', 100, 0)],
    ['c', inv('CANCELLED', 190, 0)], ['r', inv('RETURNED', 100, 100)],
  ] as const;
  const pick = (f: string) => rows.filter(([, i]) => st.invoiceMatchesFilter(f as never, st.invoiceDisplayStatus(i))).map(([k]) => k).join('');
  ok(pick('') === 'upfdr', `C1 All ohne Stornierte (${pick('')})`);
  ok(pick('OPEN') === 'up', `C2 Open = Unpaid + Partially Paid (${pick('OPEN')})`);
  ok(pick('UNPAID') === 'u' && pick('PARTIAL') === 'p' && pick('PAID') === 'f', 'C3 Unpaid / Partial / Paid getrennt');
  ok(pick('DRAFT') === 'd' && pick('RETURNED') === 'r' && pick('CANCELLED') === 'c', 'C4 Draft / Returned / Cancelled');
  ok(st.INVOICE_LIST_FILTERS.map((f) => f.label).join('|') === 'All|Open|Draft|Unpaid|Partial|Paid|Returned|Cancelled', 'C5 Filterleiste in Owner-Reihenfolge');
  ok(st.invoiceRemaining(inv('CANCELLED', 190, 0)) === null, 'C6 storniert (PINV-58): Remaining „—" (null), keine offene Forderung');
  ok(st.invoiceRemaining(inv('PARTIAL', 250, 100)) === 150 && st.invoiceRemaining(inv('FINAL', 250, 250)) === 0, 'C7 sonst Brutto − bezahlt');
}

// ══ D — Agentenübersicht: Referenzfall TRF-30 / PINV-59 ══
const T = (o: Record<string, unknown>) => ({ id: String(o.id), agentId: 'ag', productId: 'p', transferNumber: String(o.id), status: 'sold',
  agentPrice: 0, createdAt: '2026-11-26', updatedAt: '2026-11-26', ...o }) as never;
const invoices = new Map<string, { status: string; grossAmount: number; paidAmount: number }>([
  ['pinv59', inv('PARTIAL', 250, 0)],
]);
const lookup = (id: string) => invoices.get(id);
{
  const trf30 = T({ id: 'trf30', collectionMode: 'CUSTOMER', invoiceId: 'pinv59', agentPrice: 130, actualSalePrice: 250, settlementAmount: 190,
    settlementModel: 'split', agentShare: { share: 60, paid: 0, offset: 0, repaid: 0, outstanding: 60, hasSettlement: false } });
  const o = agentOverview([trf30], lookup);
  ok(o.totalGiven === 130 && o.totalSold === 250, `D1 Total Given 130, Total Sold 250 (war 190) (${o.totalGiven}/${o.totalSold})`);
  ok(o.agentReceivable === 0 && o.agentPayable === 60, `D2 Agent Receivable 0, Agent Payable 60 (${o.agentReceivable}/${o.agentPayable})`);
  ok(o.customerReceivable === 250, `D3 Customer Receivable 250 nur als Info, nicht beim Agenten (${o.customerReceivable})`);
  ok(o.receivedFromAgent === 0 && o.paidToAgent === 0, 'D4 keine Geldbewegungen vermischt (Kundenrechnung ist kein Agenteneingang)');
  const m = approvalRowMoney(trf30, invoices.get('pinv59') as never);
  ok(m.amountDue === null && m.paid === null && m.outstanding === null && m.salePrice === 250,
    'D5 Approval-Druck/Excel: keine 250 als Agentenforderung bei „I collected"');
  ok(approvalStatusLabel(trf30, invoices.get('pinv59') as never) === 'Sold (I collected)', 'D6 Status nicht „Unpaid" der Kundenrechnung');
  const f = agentStatementFigures([trf30], lookup);
  ok(f.receivable === 0 && f.payable === 60 && f.reclaim === 0, 'D7 Statement: dieselben Zahlen');
}

// ══ E — gemischt beim selben Agenten, Teilzahlung, Verrechnung, Rückforderung, Storno ══
{
  invoices.set('agInv', inv('PARTIAL', 200, 50));       // Agent collected → in eine Rechnung an den Agenten umgewandelt
  invoices.set('cancelled', inv('CANCELLED', 300, 0));  // stornierte Rechnung — zählt nirgends
  invoices.set('custPaid', inv('FINAL', 400, 400));
  const list = [
    T({ id: 'a1', collectionMode: 'AGENT', agentPrice: 80, actualSalePrice: 120, settlementAmount: 100, settlementPaidAmount: 40, settlementStatus: 'partial', agentOffsetReceived: 10 }),
    T({ id: 'a2', collectionMode: 'AGENT', invoiceId: 'agInv', agentPrice: 150, actualSalePrice: 200, settlementAmount: 200 }),
    T({ id: 'a3', collectionMode: 'AGENT', status: 'settled', agentPrice: 50, actualSalePrice: 70, settlementAmount: 70, settlementPaidAmount: 70, settlementStatus: 'paid' }),
    T({ id: 'c1', collectionMode: 'CUSTOMER', invoiceId: 'custPaid', agentPrice: 300, actualSalePrice: 400, settlementAmount: 350,
      agentShare: { share: 50, paid: 50, offset: 10, repaid: 0, outstanding: -10, hasSettlement: true } }),
    T({ id: 'x1', collectionMode: 'AGENT', invoiceId: 'cancelled', agentPrice: 200, actualSalePrice: 300, settlementAmount: 300 }),
    T({ id: 'o1', status: 'transferred', agentPrice: 90 }),
    T({ id: 'r1', status: 'returned', agentPrice: 999 }),
  ];
  const o = agentOverview(list, lookup);
  ok(o.totalGiven === 80 + 150 + 50 + 300 + 200 + 90, `E1 Total Given ohne zurückgegebene (${o.totalGiven})`);
  ok(o.totalSold === 120 + 200 + 70 + 400, `E2 Total Sold = gültige Verkaufspreise, stornierte Rechnung nicht (${o.totalSold})`);
  ok(o.agentReceivable === 60 + 150, `E3 Agent Receivable: offene Abrechnung 60 + offene Agentenrechnung 150 (${o.agentReceivable})`);
  ok(o.agentPayable === 0 && o.agentReclaim === 10, `E4 überzahlter Anteil → Reclaim 10, nicht Payable (${o.agentPayable}/${o.agentReclaim})`);
  ok(o.customerReceivable === 0, 'E5 bezahlte Kundenrechnung: keine Kundenforderung');
  ok(o.receivedFromAgent === 40 - 10 + 50 + 70 && o.offsetAgainstShare === 10, `E6 Eingang vom Agenten ohne Verrechnung (${o.receivedFromAgent}, offset ${o.offsetAgainstShare})`);
  ok(o.paidToAgent === 50 && o.repaidByAgent === 0, 'E7 Auszahlung an den Agenten getrennt');
  ok(o.itemsWithAgent === 1, 'E8 ein Stück noch beim Agenten');
  const m2 = approvalRowMoney(list[1], invoices.get('agInv') as never);
  ok(m2.amountDue === 200 && m2.paid === 50 && m2.outstanding === 150, 'E9 Approval: Agent-collected-Rechnung bleibt Forderung an den Agenten');
  const mx = approvalRowMoney(list[4], invoices.get('cancelled') as never);
  ok(mx.amountDue === null && mx.outstanding === null, 'E10 stornierte Rechnung: keine Forderung (keine Doppelzählung)');
  const f = agentStatementFigures(list, lookup);
  ok(f.receivable === o.agentReceivable && f.payable === o.agentPayable && f.reclaim === o.agentReclaim, 'E11 Statement = Übersicht');
  const fOhne = agentStatementFigures(list);
  ok(fOhne.receivable === 60, 'E12 Statement ohne Rechnungsstand: wie bisher nur die offenen Abrechnungen');
}

console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — v0.8.124 Rechnungsstatus + Agentenübersicht: ${PASS} passed, ${FAIL} failed`);
if (FAIL) process.exit(1);
