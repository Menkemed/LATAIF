// ════════════════════════════════════════════════════════════════════════════
// v0.8.114 — Rechnung zeigt die Description des Artikels voll (Ansicht, A5-Druck, Bon) und den AKTUELLEN Stand des
// Artikels; den eingefrorenen (D7) nur, wenn der Artikel aus dieser Zeile zurückgegeben oder danach neu verkauft wurde.
// Run: node test/invoice-a5/invoice-line-description.test.ts
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInvoiceA5Data, invoiceA5Html } from '../../src/core/pdf/invoice-a5.ts';
import { lineUsesFrozenProduct, linesForPrint, productDescriptionText } from '../../src/core/invoices/line-print-product.ts';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };

// Wie INV-12: verkauft, danach heute korrigiert (Snapshot = Stand vor der Korrektur).
const aktuell = { id: 'p1', brand: 'Van Cleef & Arpels', name: 'Vintage Flower', sku: 'VAN-BGJ-015', categoryId: 'cat-branded-gold-jewelry',
  attributes: { description: 'White Mop 5 Flower Light', item_type: 'Bracelet', karat: '18K Yellow', size: 'Medium' } };
const snap = { brand: 'Van Cleef & Arpels', name: 'Vintage alhambra Light', sku: 'VAN-BGJ-015', categoryId: 'cat-branded-gold-jewelry',
  attributes: { description: '5 motifs, MOP', item_type: 'Bracelet', karat: '18K Yellow', size: 'Medium' }, frozenAt: '2026-11-29T13:32:37Z' };
const line = { id: 'l1', productId: 'p1', quantity: 1, taxScheme: 'ZERO', vatRate: 0, vatAmount: 0, lineTotal: 330, productSnapshot: snap };
const inv = { id: 'i1', status: 'FINAL', createdAt: '2026-11-07T14:16:04Z', lines: [line] };
const later = { id: 'i2', status: 'FINAL', createdAt: '2026-12-01T10:00:00Z', lines: [{ id: 'l2', productId: 'p1' }] };
const druck = (lines: unknown[]) => buildInvoiceA5Data({
  company: { nameEn: 'X' } as never, invoice: { number: 'SINV-12', status: 'FINAL', grossAmount: 330, paidAmount: 330, lines: lines as never },
  customer: null, products: [aktuell], paymentMethods: [],
} as never);

// 1 Regel
ok(lineUsesFrozenProduct(line, inv, [inv], 0) === false, '1 verkauft + korrigiert, nicht zurückgegeben, kein Neuverkauf → aktueller Stand');
ok(lineUsesFrozenProduct(line, inv, [inv], 1) === true, '1 aus dieser Zeile zurückgegeben → eingefrorener Stand');
ok(lineUsesFrozenProduct(line, inv, [inv, later], 0) === true, '1 danach über eine andere Rechnung neu verkauft → eingefrorener Stand');
ok(lineUsesFrozenProduct(line, inv, [inv, { ...later, status: 'CANCELLED' }], 0) === false, '1 der spätere Verkauf wurde storniert → wieder aktueller Stand');
ok(lineUsesFrozenProduct({ ...line, productSnapshot: null }, inv, [inv, later], 3) === false, '1 ohne Snapshot immer aktueller Stand (nichts eingefroren)');
const frueher = { id: 'i0', status: 'FINAL', createdAt: '2026-10-01T10:00:00Z', lines: [{ id: 'l0', productId: 'p1' }] };
ok(lineUsesFrozenProduct(line, inv, [frueher, inv], 0) === false, '1 ein FRÜHERER Verkauf desselben Artikels zählt nicht');

// 2 Druck (A5): aktueller Name + volle Description als eigene Zeile
{
  const d = druck(linesForPrint(inv, [line], [inv], () => 0));
  const l = d.lines[0];
  ok(l.description.includes('Vintage Flower') && l.note === 'White Mop 5 Flower Light', `2 Druck zeigt den aktuellen Namen und die volle Description (${l.description} / ${l.note})`);
  ok(l.details.join(' · ') === 'Bracelet · Size: Medium · 18K Yellow Gold', `2 die übrigen Angaben unverändert (${l.details.join(' · ')})`);
  const html = invoiceA5Html(d);
  ok(html.includes('<div class="d-note">White Mop 5 Flower Light</div>') && /\.d-note \{[^}]*white-space: normal/.test(html), '2 HTML: eigene Zeile, darf umbrechen');
  const zur = druck(linesForPrint(inv, [line], [inv], () => 1)).lines[0];
  ok(zur.description.includes('Vintage alhambra Light') && zur.note === '5 motifs, MOP', '2 nach Rückgabe: Druck zeigt den Stand vom Verkauf');
  const lang = 'Mother of Pearl, five motifs, 18K yellow gold, vintage clasp with safety chain, certificate included';
  const l3 = druck([{ ...line, productSnapshot: null }]).lines[0];
  ok(l3.note === 'White Mop 5 Flower Light', '2 ohne Snapshot: aktueller Artikel');
  const langP = buildInvoiceA5Data({ company: { nameEn: 'X' } as never, invoice: { number: 'S', status: 'FINAL', grossAmount: 1, paidAmount: 1, lines: [{ ...line, productSnapshot: null }] as never },
    customer: null, products: [{ ...aktuell, attributes: { ...aktuell.attributes, description: lang } }], paymentMethods: [] } as never).lines[0];
  ok(langP.note === lang, '2 lange Description wird NICHT gekürzt');
  const gleich = druck([{ ...line, productSnapshot: null, description: 'White Mop 5 Flower Light' }]).lines[0];
  ok(!gleich.note && gleich.details[0] === 'White Mop 5 Flower Light', '2 gleich der Zeilenbeschreibung → nicht doppelt');
  const ohne = buildInvoiceA5Data({ company: { nameEn: 'X' } as never, invoice: { number: 'S', status: 'FINAL', grossAmount: 1, paidAmount: 1, lines: [{ ...line, productSnapshot: null }] as never },
    customer: null, products: [{ ...aktuell, attributes: { karat: '18K Yellow' } }], paymentMethods: [] } as never).lines[0];
  ok(ohne.note === undefined && !invoiceA5Html({ ...druck([]), lines: [ohne] } as never).includes('class="d-note"'), '2 ohne Description keine leere Zeile');
}
{
  const ohneMarke = buildInvoiceA5Data({ company: { nameEn: 'X' } as never, invoice: { number: 'S', status: 'FINAL', grossAmount: 1, paidAmount: 1, lines: [{ ...line, productId: 'g', productSnapshot: null }] as never },
    customer: null, products: [{ id: 'g', brand: '', name: '', categoryId: 'cat-gold-jewelry', attributes: { item_type: 'Ring', description: 'DOUBLE RING', karat: '18K White' } }], paymentMethods: [] } as never).lines[0];
  ok(!ohneMarke.note && /Double Ring/i.test(ohneMarke.description), `3 ohne Marke/Modell steht die Description schon im Namen → nicht doppelt (${ohneMarke.description} / ${ohneMarke.note})`);
}
ok(productDescriptionText('{"description":"  Onyx \\n 5 motifs "}') === 'Onyx 5 motifs' && productDescriptionText(null) === '', '3 Description auch aus JSON-Text, Leerraum zusammengefasst');

// 4 Ansicht und Bon nutzen dieselbe Regel und zeigen die Description voll
{
  const s = src('src/pages/invoices/InvoiceDetail.tsx');
  ok(/lines: linesForPrint\(invoice, invoice\.lines, invoices, getReturnedQtyForLine\)/.test(s), '4 A5-Druck bekommt die Zeilen nach der Regel');
  ok(/const lineProduct = lineProductOf\(line\);/.test(s) && /const product = lineProductOf\(line\);/.test(s), '4 Ansicht und Bon nehmen den Artikel nach derselben Regel');
  ok(/data-invoice-line-description style=\{\{[^}]*whiteSpace: 'pre-wrap'/.test(s) && !/data-invoice-line-description[^\n]*ellipsis/.test(s), '4 Ansicht: Description voll, ohne Kürzung');
  ok(/\{DescLine\}\n?\s*\{SpecsGrid\}/.test(s.replace(/\r\n/g, '\n')), '4 Bon: Description unter dem Namen');
  ok(!/getProductName\(/.test(s), '4 kein Namensweg mehr am Artikel vorbei');
}

console.log(`\ninvoice-line-description: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('INVOICE_LINE_DESCRIPTION_PROVED');
process.exit(0);
