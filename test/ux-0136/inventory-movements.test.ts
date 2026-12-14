// UX-0136 Nr. 8 — Lagerbewegungen im Zeitraum (Owner 14.12.2026): aus Belegen, Current Cost, eigen/Kommission getrennt.
// Run: node test/ux-0136/inventory-movements.test.ts
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
import { registerHooks } from 'node:module';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('@/')) return next(pathToFileURL(resolvePath(repo, 'src', spec.slice(2) + '.ts')).href, ctx);
    return next(spec, ctx);
  },
});
const { inventoryMovements, adjustmentSignedQty } = await import('../../src/core/reports/inventory-movements.ts');
const src = (p: string) => readFileSync(resolvePath(repo, p), 'utf8');
let pass = 0, fail = 0;
function check(name: string, cond: boolean) { if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name); } }

const products = [
  { id: 'a', name: 'Rolex A', purchasePrice: 1000, sourceType: 'OWN', categoryId: 'w' },
  { id: 'b', name: 'Ring B', purchasePrice: 50, sourceType: 'OWN', categoryId: 'j' },
  { id: 'c', name: 'Consign C', purchasePrice: 400, sourceType: 'CONSIGNMENT', categoryId: 'w' },
  { id: 'svc', name: 'Repair', purchasePrice: 0, sourceType: 'OWN', categoryId: 'cat-repair-service-x' },
];
const base = {
  products,
  invoices: [
    { id: 'i1', invoiceNumber: 'INV-1', status: 'FINAL', issuedAt: '2026-12-05T10:00:00', createdAt: '2026-12-05', lines: [{ id: 'l1', productId: 'a', quantity: 1 }, { id: 'l2', productId: 'svc', quantity: 1 }] },
    { id: 'i2', invoiceNumber: 'INV-2', status: 'PARTIAL', issuedAt: '2026-12-06T10:00:00', createdAt: '2026-12-06', lines: [{ id: 'l3', productId: 'c', quantity: 1 }] },
    { id: 'i3', invoiceNumber: 'INV-3', status: 'DRAFT', createdAt: '2026-12-07T10:00:00', lines: [{ id: 'l4', productId: 'b', quantity: 1 }] },
    { id: 'i4', invoiceNumber: 'INV-4', status: 'CANCELLED', issuedAt: '2026-12-07T10:00:00', createdAt: '2026-12-07', lines: [{ id: 'l5', productId: 'b', quantity: 1 }] },
    { id: 'i5', invoiceNumber: 'INV-5', status: 'FINAL', issuedAt: '2026-11-30T10:00:00', createdAt: '2026-11-30', lines: [{ id: 'l6', productId: 'b', quantity: 3 }] },
  ],
  purchases: [
    { id: 'p1', purchaseNumber: 'PUR-1', status: 'UNPAID', purchaseDate: '2026-12-02', createdAt: '2026-12-02', lines: [{ id: 'pl1', productId: 'b', quantity: 4 }, { id: 'pl2', productId: 'bulk-gold', quantity: 1 }] },
    { id: 'p2', purchaseNumber: 'PUR-2', status: 'CANCELLED', purchaseDate: '2026-12-02', createdAt: '2026-12-02', lines: [{ id: 'pl3', productId: 'a', quantity: 1 }] },
  ],
  salesReturns: [
    { id: 'r1', returnNumber: 'RET-1', invoiceId: 'i1', status: 'APPROVED', returnDate: '2026-12-08', lines: [{ id: 'rl1', productId: 'a', quantity: 1 }] },
    { id: 'r2', returnNumber: 'RET-2', invoiceId: 'i1', status: 'REQUESTED', returnDate: '2026-12-08', lines: [{ id: 'rl2', productId: 'a', quantity: 1 }] },
  ],
  purchaseReturns: [
    { id: 'x1', returnNumber: 'PRET-1', purchaseId: 'p1', status: 'CONFIRMED', returnDate: '2026-12-09', lines: [{ id: 'xl1', productId: 'b', quantity: 1 }] },
    { id: 'x2', returnNumber: 'PRET-2', purchaseId: 'p1', status: 'DRAFT', returnDate: '2026-12-09', lines: [{ id: 'xl2', productId: 'b', quantity: 1 }] },
  ],
  adjustments: [
    { id: 'd1', adjustmentNumber: 'ADJ-1', productId: 'b', direction: 'ISSUE', quantity: 2, qtyBefore: 5, qtyAfter: 3, status: 'POSTED', businessDate: '2026-12-10' },
    { id: 'd2', adjustmentNumber: 'ADJ-2', productId: 'b', direction: 'RECEIPT', quantity: 1, qtyBefore: 3, qtyAfter: 4, status: 'CANCELLED', businessDate: '2026-12-10' },
    { id: 'd3', adjustmentNumber: 'ADJ-3', productId: 'a', direction: 'CORRECTION', quantity: 1, qtyBefore: 1, qtyAfter: 2, status: 'POSTED', businessDate: '2026-12-11' },
  ],
  range: { from: '2026-12-01', to: '2026-12-31' },
};
const out = inventoryMovements(base);
const sec = (k: string) => out.find((s) => s.kind === k)!;

check('M1 fünf Abschnitte in fester Reihenfolge', out.map((s) => s.kind).join() === 'PURCHASED,SOLD,CUSTOMER_RETURN,SUPPLIER_RETURN,ADJUSTMENT');
check('M2 Einkauf unabhängig vom Zahlungsstatus (UNPAID zählt), storniert nicht, Bulk-Metall nicht', sec('PURCHASED').rows.length === 1 && sec('PURCHASED').own.qty === 4 && sec('PURCHASED').own.total === 200);
check('M3 Verkauf: FINAL + PARTIAL zählen, DRAFT/CANCELLED/außerhalb nicht, Service-Artikel nicht', sec('SOLD').rows.map((r) => r.docLabel).sort().join() === 'INV-1,INV-2');
check('M4 Kommission getrennt summiert (Current Cost)', sec('SOLD').own.qty === 1 && sec('SOLD').own.total === 1000 && sec('SOLD').consignment.qty === 1 && sec('SOLD').consignment.total === 400);
check('M5 Kundenretoure erst ab Genehmigung; Link auf die Rechnung', sec('CUSTOMER_RETURN').rows.length === 1 && sec('CUSTOMER_RETURN').rows[0].docHref === '/invoices/i1');
check('M6 Lieferantenretoure erst ab Bestätigung; Link auf den Einkauf', sec('SUPPLIER_RETURN').rows.length === 1 && sec('SUPPLIER_RETURN').rows[0].docHref === '/purchases/p1');
check('M7 Korrekturen: nur gebuchte, Abgang negativ, Berichtigung nach Mengenänderung', sec('ADJUSTMENT').rows.length === 2 && sec('ADJUSTMENT').own.qty === -1 && sec('ADJUSTMENT').own.total === -100 + 1000);
check('M8 Vorzeichen', adjustmentSignedQty({ direction: 'ISSUE', quantity: 2, qtyBefore: 0, qtyAfter: 0 } as never) === -2 && adjustmentSignedQty({ direction: 'RECEIPT', quantity: 2, qtyBefore: 0, qtyAfter: 0 } as never) === 2);
const keys = out.flatMap((s) => s.rows.map((r) => r.key));
check('M9 keine doppelten Bewegungen (jede Belegzeile genau einmal)', new Set(keys).size === keys.length);
check('M10 Artikel und Belege anklickbar', out.every((s) => s.rows.every((r) => !!r.docHref && !!r.productId)));
const cat = inventoryMovements({ ...base, categoryId: 'w' });
check('M11 Kategoriefilter wirkt auf alle Abschnitte', cat.every((s) => s.rows.every((r) => r.productId === 'a' || r.productId === 'c')) && cat.find((s) => s.kind === 'PURCHASED')!.rows.length === 0);
const all = inventoryMovements({ ...base, range: { from: '', to: '' } });
check('M12 All Time nimmt auch Belege vor dem Monat', all.find((s) => s.kind === 'SOLD')!.rows.some((r) => r.docLabel === 'INV-5'));

const page = src('src/pages/reports/BusinessReportsPage.tsx');
check('P1 Report zeigt Bewegungen, Bestand und Lagerwert bleiben', page.includes('<MovementsPanel sections={movements}') && page.includes('STOCK VALUE (COST)') && page.includes('ITEMS IN STOCK (CURRENT)'));
check('P2 Exporte enthalten Summen und Einzelzeilen der Bewegungen', page.includes("['Movements in period (current cost)'") && page.includes("['Movement', 'Date', 'Document', 'Item', 'Stock', 'Qty', 'Current cost', 'Total']"));
// PC2-Parität (Owner 14.12.2026): Korrekturen über den Primary, dieselbe Funktion wie lokal; kein Hinweis mehr.
check('P3 Seite liest Korrekturen über stock_adjustments.period.get, lokal dieselbe Funktion, kein PC2-Hinweis',
  page.includes("useSharedRead<{ rows: AdjustmentLike[] }>('stock_adjustments.period.get', { from: periodDays.from, to: periodDays.to },")
  && page.includes('(ctx) => ({ rows: postedStockAdjustmentsInPeriod(ctx.branchId, periodDays.from, periodDays.to) })')
  && !page.includes('only listed on the main PC') && !page.includes('readsFromPrimary'));
const cmd = src('src/core/bridge/stock-adjustment-commands.ts');
const ops = src('src/core/bridge/store-read-ops.ts');
const rust = src('src-tauri/src/bridge.rs');
check('P6 Fernauskunft registriert: Lesevorgang, Filiale aus dem geprüften Absender, Tagesformat geprüft',
  /registerCommand\(OP_STOCK_ADJUSTMENTS_PERIOD_GET, \{\s*kind: 'read',/.test(cmd)
  && cmd.includes('const ctx = remoteReadContext(actor ?? (payload as Envelope | null)?.actor);')
  && cmd.includes('postedStockAdjustmentsInPeriod(ctx.branchId, day(input.from), day(input.to))')
  && cmd.includes("throw new BusinessError('INPUT_INVALID', 'from/to must be YYYY-MM-DD')"));
check('P7 Name auf beiden Erlaubnislisten (TS STORE_READ_OPS, Rust REMOTE_OPS) und kein Schreibbefehl',
  ops.includes("export const OP_STOCK_ADJUSTMENTS_PERIOD_GET = 'stock_adjustments.period.get';") && /STORE_READ_OPS[\s\S]*OP_STOCK_ADJUSTMENTS_PERIOD_GET,\s*\];/.test(ops)
  && rust.includes('pub const OP_STOCK_ADJUSTMENTS_PERIOD_GET: &str = "stock_adjustments.period.get";') && /OP_PRODUCTS_BY_PHOTO_GET,\s*\/\/[^\n]*\n\s*OP_STOCK_ADJUSTMENTS_PERIOD_GET,\s*\];/.test(rust)
  && !src('src/core/bridge/command-registry.ts').includes('stock_adjustments.period.get'));
check('P5 CSV beginnt wie Excel/PDF mit Report, Zeitraum und Filtern', page.includes('downloadCsv(`${base}.csv`, [[title], ...rows])'));
const read = src('src/core/reports/inventory-movements-read.ts');
check('P4 nur lesen (kein UPDATE/INSERT/DELETE)', /SELECT \* FROM stock_adjustments/.test(read) && !/UPDATE |INSERT |DELETE /.test(read));

console.log(`\nUX-0136 INVENTORY MOVEMENTS: ${pass} ok, ${fail} fail`);
if (fail > 0) process.exit(1);
