// v0.8.128 — Modellkarte mit Mini-Bildern: je verschiedenem Foto der verfügbaren Stücke eines, Bezeichnung, Verdrahtung.
// Run: node test/products/variant-image-segments.test.ts
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@tauri-apps/api/core') return { url: pathToFileURL(resolvePath(repo, 'test/bridge/_tauri-shim.ts')).href, shortCircuit: true };
    if (specifier === '@/core/db/database' || specifier === '../db/database.ts') return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    if ((specifier === './database' || specifier === '../db/database') && context.parentURL) {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    }
    if (specifier === '../auth/auth' && context.parentURL && context.parentURL.includes('/db/helpers')) {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_auth-shim.ts')).href, shortCircuit: true };
    }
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

const { summarizeModel, variantImageSegments } = await import('../../src/core/products/product-models-view.ts');

let pass = 0;
const fail: string[] = [];
const ok = (c: unknown, m: string) => { if (c) pass++; else fail.push(m); };

const P = (id: string, size: string, status = 'in_stock', description = '') => ({ id, name: 'Vintage Flower', brand: 'VCA', sku: id, categoryId: 'c', stockStatus: status, quantity: 1, images: [], attributes: { size, description } }) as never;
const img: Record<string, string> = { a: 'h1', b: 'h2', c: 'h1', d: '', e: 'h3', f: 'h4', g: 'h5', h: 'h6', i: 'h7', j: 'h8', s: 'h9' };
const key = (p: { id: string }) => img[p.id] ?? '';
const ids = (r: Array<{ product: { id: string } }>) => r.map((x) => x.product.id).join();

// Gleiches Foto = ein Mini-Bild (das erste Stück in Größenfolge); ohne Foto zählt nicht; verkauft zählt nicht.
{
  const r = variantImageSegments(summarizeModel('m', [P('a', '1'), P('b', '2'), P('c', '3'), P('d', '4'), P('s', '5', 'sold')]), key);
  ok(ids(r) === 'a,b', 'zwei verschiedene Fotos → zwei Mini-Bilder, Duplikat/ohne Foto/verkauft raus: ' + ids(r));
  ok(r[0].label.startsWith('1'), 'ohne Description: Bezeichnung = Größe/Karat');
}
// Bezeichnung = Description („Pink stone").
{
  const r = variantImageSegments(summarizeModel('m', [P('a', '1', 'in_stock', 'Pink stone'), P('b', '2', 'in_stock', 'Black onyx')]), key);
  ok(r[0].label === 'Pink stone' && r[1].label === 'Black onyx', 'Bezeichnung = Description: ' + r.map((x) => x.label).join('|'));
}
// Nur ein verschiedenes Foto (auch bei mehreren Stücken) → leer = bisherige Darstellung.
{
  ok(variantImageSegments(summarizeModel('m', [P('a', '1'), P('c', '2')]), key).length === 0, 'gleiches Foto bei allen → bisherige Darstellung');
  ok(variantImageSegments(summarizeModel('m', [P('a', '1'), P('d', '2')]), key).length === 0, 'ein Foto + eines ohne Foto → bisherige Darstellung');
}
// Viele Varianten: alle verschiedenen Fotos (kein Abschneiden; die Leiste scrollt).
{
  const r = variantImageSegments(summarizeModel('m', ['a', 'b', 'e', 'f', 'g', 'h', 'i', 'j'].map((id, i) => P(id, String(i + 1)))), key);
  ok(r.length === 8, 'acht Fotos → acht Mini-Bilder (' + r.length + ')');
}
// Verdrahtung: Liste nutzt die Mini-Bilder; Klick je Mini-Bild/großem Bild öffnet genau dieses Stück; keine Umschaltung mehr.
{
  const wl = readFileSync(resolvePath(repo, 'src/pages/watches/WatchList.tsx'), 'utf8');
  const mc = readFileSync(resolvePath(repo, 'src/components/products/models/ModelCard.tsx'), 'utf8');
  ok(wl.includes('segments={variantImageSegments(sm, imageKeyOf)}') && wl.includes('onOpenVariant={(id) => navigate(`/collection/${id}`)}'), 'Liste: Mini-Bilder + Öffnen je Stück');
  ok(!wl.includes('lataif.modelSplit') && !/SplitImage|MosaicImage|segmentEdges/.test(mc), 'keine Designumschaltung/Altvarianten mehr');
  ok(mc.includes('onOpenVariant(seg.product.id)') && mc.includes('onOpenVariant(cur.product.id)') && mc.includes('onMouseEnter={() => setShown(i)}'), 'Hover zeigt, Klick öffnet genau das Stück');
  const hk = readFileSync(resolvePath(repo, 'src/hooks/useProductImageKeys.ts'), 'utf8');
  ok(hk.includes('mainImageKeysFor(') && !hk.includes('cardThumbsFor(') && wl.includes('useProductImageKeys(modelMembersShown,'),
    'Primary fragt nur die Modell-Mitglieder ab, ohne Vorschau-Suche (vorher ganze Filiale, ~80 ms WASM je Listenänderung)');
  ok(mc.includes('width: 44, height: 44') && mc.includes("overflowX: 'auto'") && mc.includes('height: 180'), 'Mini-Bilder 44 px, waagrecht scrollbar, Bildbereich 180 px unverändert');
}

console.log(fail.length ? `FAIL — ${pass} passed, ${fail.length} failed\n  - ${fail.join('\n  - ')}` : `PASS — model card gallery: ${pass} passed, 0 failed`);
if (fail.length) process.exitCode = 1;
