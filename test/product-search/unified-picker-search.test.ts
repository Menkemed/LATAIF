// ═════════════════════════════════════════════════════════════════════
// EINE Artikelsuche für alle Auswahlfelder (Owner 02.12.2026: „die Suche aus Add variant überall, auch in Collections").
//   • Regel: Anzeigename + Marke/Name/SKU/Zustand/Merkmale + Karat-Kurzform; jedes Wort für sich, Reihenfolge egal.
//   • Alle Artikel-Auswahlfelder benutzen productPickerSearchText + matchAllWords; Collections und Group items dieselbe Regel.
// Run: node test/product-search/unified-picker-search.test.ts
// ═════════════════════════════════════════════════════════════════════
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

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (f: string) => readFileSync(resolvePath(repo, f), 'utf8');

const PS = await import('../../src/core/products/product-search.ts');
const DS = await import('../../src/core/utils/deep-search.ts');
const VS = await import('../../src/core/products/variant-seed.ts');
const DN = await import('../../src/core/products/display-name.ts');
const CL = await import('../../src/core/utils/category-lookup.ts');

const cat = { id: 'cat-x', name: 'Branded', attributes: [
  { key: 'item_type', label: 'Item Type', type: 'select', showInList: true }, { key: 'size', label: 'Size', type: 'text', showInList: true },
  { key: 'karat', label: 'Karat & Color', type: 'select', showInList: true },
] };
CL.registerCategoryLookup((id: string) => (id === cat.id ? (cat as never) : undefined));
const p = { id: 'p-1', categoryId: 'cat-x', brand: 'Cartier', name: 'Love Bracelet', sku: 'CTR-JWL-012', condition: 'New',
  quantity: 1, stockStatus: 'in_stock', purchasePrice: 4321, attributes: { item_type: 'Bracelet', size: '17', karat: '18K White' } } as never;
const q = (s: string) => PS.productMatchesQuery(p, s);

// 1 — Regel
ok(q('Cartier Love WG') && q('wg cartier love') && q('love 18K WG') && q('18k wg'), '1 kombinierte Suche, Reihenfolge egal, Karat-Kurzform');
ok(!q('Cartier Love YG') && !q('Bulgari WG') && !q('Cartier Love 18'.replace('18', '19')), '2 falsche Farbe / Marke / Größe trifft nicht');
ok(q('ctr-jwl-012') && q('CTR JWL') && q('bracelet 17') && q('18K White'), '3 SKU, Merkmale und volle Karat-Schreibweise');
ok(q('') && q('  ') && q('ove brac'), '4 leere Eingabe trifft alles; Teilwort wie bisher');
ok(!q('4321'), '5 Einkaufspreis ist kein Suchtreffer (Feldgrenze von productSearchText bleibt)');
ok(PS.matchesAllWords('a b c', 'c a') && !PS.matchesAllWords('a b c', 'c d') && PS.matchesAllWords('Foo Bar', 'foo bar'), '6 matchesAllWords');
ok(PS.productPickerSearchText(p).includes(DN.productDisplayName(p).toLowerCase()), '7 Anzeigename ist im Suchtext');

// 8 — Collections: dieselbe Regel (Tiefensuche + Kategorie + Anzeigename + Karat-Kurzform)
const coll = (s: string) => DS.matchesDeepAllWords(p, s, [cat, DN.productDisplayName(p), ...VS.karatSearchTerms(p)]);
const proben = ['Cartier Love WG', 'wg cartier love', 'love 18K WG', 'ctr-jwl-012', 'bracelet 17', 'Cartier Love YG', 'Bulgari WG', ''];
ok(proben.every((s) => coll(s) === q(s)), '8 Collections und Auswahlfelder finden bei denselben Eingaben dasselbe');
const wl = src('src/pages/watches/WatchList.tsx');
ok(/matchesDeepAllWords\(p, searchQuery, \[categories\.find\(c => c\.id === p\.categoryId\), productDisplayName\(p\), \.\.\.karatSearchTerms\(p\)\]\)/.test(wl),
  '9 Collections-Suche mit Anzeigename und Karat-Kurzform');
ok(/matchesDeepAllWords\(p, q, \[categories\.find\(\(c\) => c\.id === p\.categoryId\), productDisplayName\(p\), \.\.\.karatSearchTerms\(p\)\]\)/.test(src('src/components/products/models/GroupItemsModal.tsx')),
  '10 Group items: dieselbe Suche wie Collections');

// 11 — Alle Artikel-Auswahlfelder
const picker: Array<[string, RegExp]> = [
  ['src/pages/invoices/InvoiceCreate.tsx', /options=\{productOptionsForLine\(l, idx\)\}\s+matchAllWords/],
  ['src/pages/orders/OrderCreate.tsx', /options=\{productOptionsForLine\(idx\)\}\s+matchAllWords/],
  ['src/pages/purchases/PurchaseCreate.tsx', /options=\{productOptions\}\s+matchAllWords/],
  ['src/pages/purchases/PurchaseEdit.tsx', /options=\{addProductOptions\} matchAllWords/],
  ['src/pages/repairs/RepairList.tsx', /options=\{ownProductOptions\}\s+matchAllWords/],
  ['src/components/work-orders/OrderLineEditModal.tsx', /options=\{productOptions\}\s+matchAllWords/],
  ['src/pages/offers/OfferList.tsx', /options=\{productOptions\}\s+matchAllWords/],
  ['src/pages/production/ProductionPage.tsx', /placeholder="Search inventory\.\.\."\s+matchAllWords/],
  ['src/components/invoices/ConsignmentInvoiceLines.tsx', /options=\{options\} matchAllWords/],
  ['src/components/purchases/VariantLine.tsx', /matchAllWords onChange/],
];
for (const [f, re] of picker) {
  const s = src(f);
  ok(re.test(s) && /productPickerSearchText\(/.test(s) && !/searchText: productSearchText\(/.test(s), `11 ${f.split('/').pop()}: gemeinsame Suche`);
}
ok(/productMatchesQuery\(p, transferSearch\)/.test(src('src/pages/agents/AgentList.tsx')), '12 Approval-Auswahl (Transfer): gemeinsame Suche');
const sel = src('src/components/ui/SearchSelect.tsx');
ok(/SearchMultiSelect\(\{[^)]*matchAllWords \}/.test(sel) && (sel.match(/textMatches\(`\$\{o\.label\}/g) || []).length === 2,
  '13 SearchSelect und SearchMultiSelect: dieselbe Treffer-Regel');

console.log(`\nunified-picker-search: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
