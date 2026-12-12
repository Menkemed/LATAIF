// PERFORMANCE C2 — inkrementelle Stufe 1 des Duplikat-Scans: Ergebnis bitgleich zum vollen Scan in allen Änderungsarten
// (neu, geändert: Vektor/Kategorie/Modell/Seriennummer, gelöscht, Neustart, beschädigter/alter Stand, Schwelle), plus
// Messung (Prod-Kopie über LATAIF_PERF_PROD_DB: echte Vektoren; Skalierung 2.000/5.000 synthetisch aus ihnen).
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath, join } from 'node:path';
import initSqlJs from 'sql.js';
const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@tauri-apps/api/core') return { url: pathToFileURL(resolvePath(repo, 'test/bridge/_tauri-shim.ts')).href, shortCircuit: true };
    if (specifier.startsWith('@/')) { const p = resolvePath(repo, 'src', specifier.slice(2)); return { url: pathToFileURL(existsSync(p) ? p : (existsSync(p + '.ts') ? p + '.ts' : p + '.tsx')).href, shortCircuit: true }; }
    if (specifier.startsWith('.') && context.parentURL) {
      const p = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(p) && existsSync(p + '.ts')) return { url: pathToFileURL(p + '.ts').href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
} as never);
const DS = await import('../../src/core/ai/duplicate-scan.ts');
const C = await import('../../src/core/ai/embedding-codec.ts');
type Item = { id: string; categoryId?: string; modelId?: string; serial?: string; embedding: number[] };

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// Grundbestand: echte Vektoren der Prod-Kopie, sonst synthetisch (gebündelt, damit es Kandidaten gibt).
let rng = 12345; const rnd = (): number => { rng = (Math.imul(rng, 1103515245) + 12345) >>> 0; return rng / 4294967296; };
let base: Item[] = [];
const PROD = process.env.LATAIF_PERF_PROD_DB ?? '';
if (PROD && existsSync(PROD)) {
  const SQL = await initSqlJs({ locateFile: () => join(repo, 'node_modules/sql.js/dist/sql-wasm.wasm') });
  const db = new SQL.Database(readFileSync(PROD));
  const r = db.exec("SELECT p.id, p.category_id, p.image_embedding, p.attributes, m.model_key FROM products p LEFT JOIN product_models m ON m.product_id = p.id WHERE p.id NOT LIKE 'bulk-%'");
  for (const [id, cat, emb, attr, mk] of r[0]?.values ?? []) {
    const e = C.decodeEmbedding(emb); if (!e || e.length === 0) continue;
    let serial = ''; try { serial = String(JSON.parse(String(attr ?? '{}')).serial_number ?? ''); } catch { /* */ }
    base.push({ id: String(id), categoryId: String(cat), modelId: mk ? String(mk) : undefined, serial, embedding: e });
  }
  db.close();
} else {
  const centers = Array.from({ length: 40 }, () => Array.from({ length: 64 }, () => rnd() - 0.5));
  base = Array.from({ length: 400 }, (_, i) => ({ id: `s${i}`, categoryId: `c${i % 3}`, serial: i % 7 === 0 ? `SN${i % 5}` : '',
    modelId: i % 11 === 0 ? `m${i % 4}` : undefined, embedding: centers[i % 40].map((x) => x + (rnd() - 0.5) * 0.15) }));
}
const dims = base[0].embedding.length;
const clone = (xs: Item[]): Item[] => xs.map((x) => ({ ...x, embedding: x.embedding.slice() }));
console.log(`  Bestand: ${base.length} Artikel mit Vektor (${dims} Dimensionen)${PROD ? ' — Prod-Kopie' : ' — synthetisch'}`);

// ── Gleichheit in allen Änderungsarten ──────────────────────────────────────────────────────────────────────────
// wie IndexedDB: der Stand wird beim Sichern und Laden strukturiert kopiert (keine geteilte Referenz)
const mem = () => {
  const box: { v: unknown } = { v: undefined };
  return { box, s: { load: async () => (box.v === undefined ? undefined : structuredClone(box.v)), save: async (x: unknown) => { box.v = x === null ? undefined : structuredClone(x); return x !== null; } } };
};
const inc = (items: Item[], s: unknown, o?: { threshold?: number; full?: boolean }) => DS.stage1CandidatesIncremental(items, s as never, o);
{
  const { s, box } = mem();
  let items = clone(base);
  const r0 = await inc(items, s);
  ok(r0.stats.mode === 'full' && r0.stats.reason === 'no_state' && same(r0.pairs, DS.stage1Candidates(items)), `C2 erster Lauf voll, = voller Scan (${r0.pairs.length} Paare)`);
  const schritt = async (name: string, mutate: (xs: Item[]) => Item[], erwartet: 'incremental' | 'full' = 'incremental'): Promise<void> => {
    items = mutate(items);
    const r = await inc(items, s);
    const voll = DS.stage1Candidates(items);
    ok(r.stats.mode === erwartet && same(r.pairs, voll), `C2 ${name}: ${r.stats.mode} (${r.stats.changed} geändert, ${r.stats.removed} weg, ${r.stats.comparisons} Vergleiche) = voller Scan (${voll.length} Paare)`);
  };
  const neu = (k: number): Item => { const src = items[(k * 7) % items.length]; return { ...src, id: `neu-${k}`, embedding: src.embedding.map((x) => x + (rnd() - 0.5) * 0.002) }; };
  await schritt('neuer Artikel (Kopie-Foto)', (xs) => [neu(1), ...xs]);
  await schritt('drei neue Artikel', (xs) => [...xs, neu(2), neu(3), neu(4)]);
  await schritt('Vektor geändert (neues Foto)', (xs) => { const y = clone(xs); y[5].embedding = y[9].embedding.slice(); return y; });
  await schritt('Kategorie geändert', (xs) => { const y = clone(xs); y[12].categoryId = y[40 % y.length].categoryId + 'x'; return y; });
  await schritt('Modellgruppe gesetzt', (xs) => { const y = clone(xs); y[1].modelId = 'mk-neu'; y[0].modelId = 'mk-neu'; return y; });
  await schritt('Seriennummer geändert', (xs) => { const y = clone(xs); y[2].serial = 'SN-ANDERS'; return y; });
  await schritt('Artikel gelöscht', (xs) => xs.filter((_, i) => i !== 3 && i !== 20));
  await schritt('Reihenfolge geändert (Liste neu sortiert)', (xs) => [...xs].reverse());
  await schritt('nichts geändert', (xs) => xs);
  // Neustart: neuer Leser auf demselben gespeicherten Stand
  const s2 = { load: async () => structuredClone(box.v), save: s.save };
  const rR = await inc(items, s2);
  ok(rR.stats.mode === 'incremental' && rR.stats.changed === 0 && rR.stats.comparisons === 0 && same(rR.pairs, DS.stage1Candidates(items)), 'C2 nach Neustart: 0 Vergleiche, gleiches Ergebnis');
  // beschädigt / alte Version / andere Schwelle / auf Wunsch → voll
  box.v = { v: 's1v1', th: 0.75, ids: ['a'], fp: [], pa: new Uint32Array(0), pb: new Uint32Array(0), pc: new Float64Array(0) };
  ok((await inc(items, s)).stats.reason === 'no_state', 'C2 beschädigter Stand → voller Scan');
  box.v = { ...(box.v as object), pa: new Uint32Array([999999]), pb: new Uint32Array([0]), pc: new Float64Array([0.9]) };
  ok((await inc(items, s)).stats.reason === 'no_state', 'C2 Stand mit ungültigem Paar-Index → voller Scan');
  (box.v as { v: string }).v = 's1v0';
  ok((await inc(items, s)).stats.reason === 'version', 'C2 alte Version → voller Scan');
  const rT = await inc(items, s, { threshold: 0.8 });
  ok(rT.stats.reason === 'version' && same(rT.pairs, DS.stage1Candidates(items, 0.8)), 'C2 andere Schwelle → voller Scan, = voller Scan');
  ok((await inc(items, s, { full: true })).stats.reason === 'requested', 'C2 voller Scan auf Wunsch');
  await schritt('mehr als die Hälfte geändert', (xs) => xs.map((x, i) => (i % 3 === 0 ? x : { ...x, embedding: x.embedding.map((v) => v * 1.0001) })), 'full');
  ok(same((await inc(items, null)).pairs, DS.stage1Candidates(items)), 'C2 ohne Speicher (kein IndexedDB): voller Scan, gleiches Ergebnis');
  const rB = await inc([...items, { ...items[0] }], s);
  ok(rB.stats.reason === 'duplicate_ids' && !rB.stats.stored && box.v === undefined && (await inc(items, s)).stats.reason === 'no_state', 'C2 doppelte Kennung → voller Scan, kein Stand, nächster Lauf voll');
  const kaputt = { load: async () => { throw new Error('IDB weg'); }, save: async () => { throw new Error('IDB weg'); } };
  const rK = await inc(items, kaputt);
  ok(rK.stats.reason === 'no_state' && !rK.stats.stored && same(rK.pairs, DS.stage1Candidates(items)), 'C2 Speicherfehler → voller Scan, gleiches Ergebnis');
  ok(DS.browserStage1Store() === null, 'C2 ohne IndexedDB (Node) → kein Speicher, wie bisher');
}

// ── Messung vorher/nachher ──────────────────────────────────────────────────────────────────────────────────────
const zeit = async (f: () => unknown): Promise<number> => { const t = performance.now(); await f(); return performance.now() - t; };
const skaliert = (n: number): Item[] => Array.from({ length: n }, (_, i) => {
  const b = base[i % base.length];
  return { ...b, id: `${b.id}#${i}`, serial: b.serial ? `${b.serial}#${Math.floor(i / base.length)}` : '', modelId: b.modelId ? `${b.modelId}#${Math.floor(i / base.length)}` : undefined,
    embedding: i < base.length ? b.embedding : b.embedding.map((x) => x + (rnd() - 0.5) * 0.01) };
});
for (const n of [base.length, 2000, 5000]) {
  const items = n === base.length ? clone(base) : skaliert(n);
  const { s } = mem();
  const tVoll = await zeit(() => DS.stage1Candidates(items));
  await inc(items, s);                                               // Stand anlegen
  const plus = [...items, { ...items[1], id: 'neu-mess', embedding: items[1].embedding.map((x) => x + 0.001) }];
  let r!: Awaited<ReturnType<typeof DS.stage1CandidatesIncremental>>;
  const tInk = await zeit(async () => { r = await inc(plus, s); });
  let r0!: Awaited<ReturnType<typeof DS.stage1CandidatesIncremental>>;
  const tNull = await zeit(async () => { r0 = await inc(plus, s); });
  const gleich = same(r.pairs, DS.stage1Candidates(plus));
  console.log(`  MESSUNG C2 ${n} Artikel: voller Scan ${tVoll.toFixed(0)} ms → 1 neuer Artikel ${tInk.toFixed(1)} ms (${r.stats.comparisons} statt ${(plus.length * (plus.length - 1)) / 2} Vergleiche), unverändert ${tNull.toFixed(1)} ms; Ergebnis gleich: ${gleich}`);
  ok(gleich && r.stats.mode === 'incremental' && r0.stats.comparisons === 0, `C2 Messung ${n}: inkrementell, gleiches Ergebnis`);
}

console.log(`\n${fails.length ? 'FAIL' : 'PASS'} — PERFORMANCE C2 Duplikat-Scan: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
