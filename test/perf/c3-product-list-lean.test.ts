// PERFORMANCE C3 — schlanke Artikelliste: `loadProductsFor` liest die KI-Suchdaten (Vektor, Beschreibung) nicht mehr;
// alles andere bleibt Feld für Feld gleich wie vor C3 (Vergleichsstand dcb39505, per `git show`). Die Vektoren kommen
// bei Bedarf aus `loadProductEmbeddings` — dieselben Werte wie früher in der Liste (Filiale, ohne Bulk, nur gültige).
// Messung: synthetisch immer; Prod-Kopie über LATAIF_PERF_PROD_DB.
import { readFileSync, existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath, join } from 'node:path';
const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@tauri-apps/api/core') return { url: pathToFileURL(resolvePath(repo, 'test/bridge/_tauri-shim.ts')).href, shortCircuit: true };
    if (specifier === '@/core/db/database' || specifier === '../db/database.ts' || ((specifier === './database' || specifier === '../db/database') && context.parentURL)) {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    }
    if (specifier === '../auth/auth' && context.parentURL && context.parentURL.includes('/db/helpers')) {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_auth-shim.ts')).href, shortCircuit: true };
    }
    if (specifier.startsWith('@/')) { const p = resolvePath(repo, 'src', specifier.slice(2)); return { url: pathToFileURL(existsSync(p) ? p : (existsSync(p + '.ts') ? p + '.ts' : p + '.tsx')).href, shortCircuit: true }; }
    if (specifier.startsWith('.') && context.parentURL) {
      const p = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(p) && existsSync(p + '.ts')) return { url: pathToFileURL(p + '.ts').href, shortCircuit: true };
    }
    // Vergleichsstand liegt im Temp-Ordner: Pakete (zustand …) wie aus dem Projekt auflösen
    if (context.parentURL && context.parentURL.includes('lataif-c3-')) return nextResolve(specifier, { ...context, parentURL: pathToFileURL(resolvePath(repo, 'src/stores/productStore.ts')).href });
    return nextResolve(specifier, context);
  },
} as never);
const kv = new Map<string, string>();
const storage = { getItem: (k: string) => kv.get(k) ?? null, setItem: (k: string, v: string) => { kv.set(k, String(v)); }, removeItem: (k: string) => { kv.delete(k); } };
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage, dispatchEvent: () => true };
console.warn = () => {}; console.info = () => {};

const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });
const { setTestDatabase } = await import('../sync/_db-shim.ts');
const NEU = await import('../../src/stores/productStore.ts');
const PE = await import('../../src/core/ai/product-embeddings.ts');
const C = await import('../../src/core/ai/embedding-codec.ts');
const CM = await import('../../src/core/bridge/client-mode.ts');

// Vergleichsstand vor C3 (gleiche Module, nur die alte productStore.ts)
const box = mkdtempSync(join(tmpdir(), 'lataif-c3-'));
let ALT: typeof NEU | null = null;
try {
  let alt = execFileSync('git', ['show', 'dcb39505:src/stores/productStore.ts'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20 });
  alt = alt.replace("from '../core/products/display-name.ts'", "from '@/core/products/display-name'").replace("from '../core/products/stones.ts'", "from '@/core/products/stones'");
  writeFileSync(join(box, 'productStore.alt.ts'), alt);
  ALT = await import(pathToFileURL(join(box, 'productStore.alt.ts')).href) as typeof NEU;
} catch (e) { console.log('  (Vergleichsstand dcb39505 nicht lesbar: ' + String(e).slice(0, 80) + ')'); }

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const ohneKi = (p: Record<string, unknown>): Record<string, unknown> => { const { imageEmbedding: _a, imageDescription: _b, ...r } = p; void _a; void _b; return r; };
const zeit = (f: () => unknown, n = 10): number => { f(); const t = performance.now(); for (let i = 0; i < n; i++) f(); return (performance.now() - t) / n; };

function synthetisch(): unknown {
  const src = (p: string) => readFileSync(resolvePath(repo, p), 'utf8');
  const d = new SQL.Database();
  d.run(src('src/core/db/schema.sql'));
  const dbSrc = src('src/core/db/database.ts');
  const s = dbSrc.indexOf('const migrations: string[] = ['), e = dbSrc.indexOf('\n  ];', s);
  for (const m of dbSrc.slice(s, e).matchAll(/`([^`]*)`/g)) { try { d.run(m[1]); } catch { /* schon da */ } }
  const NOW = '2026-12-12T10:00:00.000Z';
  d.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
  d.run("INSERT INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-w','branch-main','W','w','#000',?,?)", [NOW, NOW]);
  let r = 7;
  for (let i = 0; i < 300; i++) {
    const id = i % 50 === 0 ? `bulk-${i}` : `p${i}`;
    const vec = Array.from({ length: 1536 }, () => { r = (Math.imul(r, 1103515245) + 12345) >>> 0; return r / 4294967296 - 0.5; });
    const emb = i % 7 === 0 ? null : (i % 11 === 0 ? JSON.stringify(vec) : (i % 13 === 0 ? 'kaputt' : C.encodeEmbedding(vec)));
    d.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition, scope_of_delivery, purchase_price,
       purchase_currency, planned_sale_price, stock_status, tax_scheme, days_in_stock, images, attributes, source_type, image_embedding, image_description, created_at, updated_at)
       VALUES (?, 'branch-main','cat-w','Rolex',?,?,1,'Pre-Owned','[]',100,'BHD',150,'in_stock','VAT_10',0,'[]',?, 'OWN', ?, ?, ?, ?)`,
      [id, `M ${i}`, `SKU-${i}`, JSON.stringify({ serial_number: `S${i}` }), emb, i % 3 ? `Beschreibung ${i} `.repeat(40) : null, NOW, `2026-12-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00.000Z`]);
  }
  return d;
}

const laeufe: Array<[string, unknown]> = [['synthetisch', synthetisch()]];
const PROD = process.env.LATAIF_PERF_PROD_DB ?? '';
if (PROD && existsSync(PROD)) laeufe.push(['Prod-Kopie', new SQL.Database(readFileSync(PROD))]);

for (const [name, db] of laeufe) {
  setTestDatabase(db as never);
  const ctx = { branchId: 'branch-main' } as never;
  const neu = NEU.loadProductsFor(ctx);
  ok(neu.products.every((p) => !('imageEmbedding' in p && (p as { imageEmbedding?: unknown }).imageEmbedding !== undefined) && (p as { imageDescription?: unknown }).imageDescription === undefined), `C3 ${name}: Liste ohne KI-Vektor und KI-Beschreibung`);
  const vektoren = PE.loadProductEmbeddings('branch-main');
  if (ALT) {
    const alt = ALT.loadProductsFor(ctx);
    ok(alt.products.length === neu.products.length && alt.products.every((p, i) => p.id === neu.products[i].id), `C3 ${name}: gleiche Artikel, gleiche Reihenfolge (${neu.products.length})`);
    ok(JSON.stringify(alt.products.map((p) => ohneKi(p as never))) === JSON.stringify(neu.products.map((p) => ohneKi(p as never))), `C3 ${name}: alle übrigen Felder identisch`);
    ok(JSON.stringify(alt.productModels) === JSON.stringify(neu.productModels), `C3 ${name}: Modellgruppen identisch`);
    const altV = new Map(alt.products.filter((p) => p.imageEmbedding && p.imageEmbedding.length > 0).map((p) => [p.id, p.imageEmbedding!]));
    ok(altV.size === vektoren.size && [...altV].every(([id, v]) => JSON.stringify(vektoren.get(id)) === JSON.stringify(v)), `C3 ${name}: Vektoren bei Bedarf = früher in der Liste (${vektoren.size})`);
    const tAlt = zeit(() => ALT!.loadProductsFor(ctx)), tNeu = zeit(() => NEU.loadProductsFor(ctx));
    const mbAlt = JSON.stringify(alt.products).length / 1e6, mbNeu = JSON.stringify(neu.products).length / 1e6;
    const tV = zeit(() => PE.loadProductEmbeddings('branch-main'));
    console.log(`  MESSUNG C3 ${name}: Artikelliste laden ${tAlt.toFixed(1)} → ${tNeu.toFixed(1)} ms; Liste im Speicher (JSON) ${mbAlt.toFixed(2)} → ${mbNeu.toFixed(2)} MB; Vektoren bei Bedarf ${tV.toFixed(1)} ms`);
    ok(tNeu < tAlt && mbNeu < mbAlt, `C3 ${name}: schneller und kleiner`);
  }
  ok(![...vektoren.keys()].some((id) => id.startsWith('bulk-')), `C3 ${name}: keine Bulk-Systemartikel`);
  const ids = [...vektoren.keys()].slice(0, 3);
  const teil = PE.loadProductEmbeddings('branch-main', ids);
  ok(teil.size === ids.length && ids.every((id) => teil.has(id)), `C3 ${name}: nur angefragte Artikel`);
  ok(PE.loadProductEmbeddings('branch-main', []).size === 0 && PE.loadProductEmbeddings('andere-filiale').size === 0, `C3 ${name}: leere Auswahl / fremde Filiale → nichts`);
  if (name === 'synthetisch') {
    ok(vektoren.size > 0 && !vektoren.has('p0') && !vektoren.has('p13') && vektoren.has('p11') && vektoren.has('p1'), 'C3 fehlend/unlesbar = kein Vektor; Float16 und Alt-JSON gelesen');
    CM.enterClientMode('http://primary.test:3001');
    ok(PE.loadProductEmbeddings('branch-main').size === 0, 'C3 PC2 (Client) → keine Vektoren, wie bisher');
    kv.clear();
    ok(!CM.isClientMode(), 'C3 Client-Modus zurückgesetzt');
  }
}
rmSync(box, { recursive: true, force: true });
console.log(`\n${fails.length ? 'FAIL' : 'PASS'} — PERFORMANCE C3 schlanke Artikelliste: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
