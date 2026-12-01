// P3 — Duplikat-Scan mit Paar-Cache (src/core/ai/duplicate-scan.ts). KEINE KI-Anfrage: `fetch` und der
// Fotovergleich sind gestubbt. Optional (falls vorhanden) wird Stufe 1 auf einer KOPIE der Produktions-DB
// gegen die bisherige Schleife aus SettingsPage (v0.8.118) verglichen — gleiche Kandidaten.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath, join } from 'node:path';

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
const ls = new Map<string, string>([['lataif_openai_key', 'sk-test-not-real']]);
const storage = { getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => { ls.set(k, v); }, removeItem: (k: string) => { ls.delete(k); } };
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage };
let fetchAntwort = '{"isMatch":true,"confidence":"high","reason":"same"}';
let fetches = 0;
(globalThis as { fetch?: unknown }).fetch = async () => { fetches++; return new Response(JSON.stringify({ choices: [{ message: { content: fetchAntwort } }] }), { status: 200 }); };

const AI = await import('../../src/core/ai/ai-service.ts');
const DS = await import('../../src/core/ai/duplicate-scan.ts');
const C = await import('../../src/core/ai/embedding-codec.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const foto = (tag: string) => 'data:image/jpeg;base64,' + Buffer.from('JPEG-' + tag).toString('base64');

/** Die Schleife aus SettingsPage v0.8.118 (Referenz für „Regeln unverändert"). */
function altStufe1(items: Array<{ id: string; categoryId?: string; modelId?: string; serial?: string; embedding: number[] }>) {
  const out: Array<{ a: string; b: string; cosine: number }> = [];
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const a = items[i], b = items[j];
    if (a.categoryId !== b.categoryId) continue;
    if (a.modelId && a.modelId === b.modelId) continue;
    const sa = String(a.serial ?? '').trim().toUpperCase(), sb = String(b.serial ?? '').trim().toUpperCase();
    if (sa && sb && sa !== sb) continue;
    const cos = AI.cosineSimilarity(a.embedding, b.embedding);
    if (cos >= 0.75) out.push({ a: a.id, b: b.id, cosine: cos });
  }
  return out.sort((x, y) => y.cosine - x.cosine);
}
let seed = 3; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

// 1 Stufe 1: Regeln unverändert
{
  const basis = Array.from({ length: 6 }, () => Array.from({ length: 16 }, () => rnd() - 0.5));
  const items = Array.from({ length: 120 }, (_, i) => ({
    id: 'p' + i, categoryId: ['w', 'j'][i % 2], modelId: i % 9 === 0 ? 'm1' : i % 11 === 0 ? 'm2' : undefined,
    serial: i % 5 === 0 ? 'S' + (i % 3) : i % 7 === 0 ? ' s1 ' : '',
    embedding: basis[i % 6].map((x) => x + (rnd() - 0.5) * 0.3),
  }));
  const neu = DS.stage1Candidates(items), alt = altStufe1(items);
  ok(neu.length > 50 && JSON.stringify(neu) === JSON.stringify(alt), `1 synthetisch: Kandidaten identisch mit der bisherigen Schleife (${neu.length})`);
  ok(!neu.some((p) => p.a === 'p0' && p.b === 'p9'), '1 gleiche Modellgruppe nie Kandidat');
}
// 1b auf einer Kopie der Produktions-DB (falls vorhanden)
const PROD = 'E:/LATAIF/Data/lataif.db';
if (existsSync(PROD)) {
  const box = mkdtempSync(join(tmpdir(), 'lataif-dupscan-'));
  try {
    copyFileSync(PROD, join(box, 'k.db'));
    const initSqlJs = createRequire(join(repo, 'package.json'))('sql.js');
    const SQL = await initSqlJs();
    const db = new SQL.Database(readFileSync(join(box, 'k.db')));
    const r = db.exec(`SELECT p.id, p.category_id, p.attributes, p.image_embedding FROM products p WHERE p.image_embedding IS NOT NULL`)[0];
    let modelle = new Map<string, string>();
    try { const m = db.exec('SELECT product_id, model_key FROM product_models')[0]; modelle = new Map((m?.values ?? []).map((v: unknown[]) => [String(v[0]), String(v[1])])); } catch { /* ältere Kopie ohne Modelltabelle */ }
    db.close();
    const items = r.values.map((v: unknown[]) => { let a: Record<string, unknown> = {}; try { a = JSON.parse(String(v[2] || '{}')); } catch { /* */ }
      return { id: String(v[0]), categoryId: v[1] as string, modelId: modelle.get(String(v[0])), serial: String(a.serial_number ?? ''), embedding: C.decodeEmbedding(v[3]) as number[] }; }).filter((x: { embedding: unknown }) => x.embedding);
    const t0 = performance.now(); const neu = DS.stage1Candidates(items); const ms = performance.now() - t0;
    const alt = altStufe1(items);
    ok(JSON.stringify(neu) === JSON.stringify(alt), `1b Produktionskopie: ${items.length} Artikel, ${neu.length} Kandidaten — identisch (${Math.round(ms)} ms)`);
    console.log(`  Produktionskopie: ${items.length} mit Vektor, ${neu.length} Kandidaten, Stufe 1 ${Math.round(ms)} ms; ≥0,80: ${neu.filter((p) => p.cosine >= 0.8).length}, ≥0,85: ${neu.filter((p) => p.cosine >= 0.85).length}, ≥0,88: ${neu.filter((p) => p.cosine >= 0.88).length}`);
  } finally { rmSync(box, { recursive: true, force: true }); }
}

// ── Stufe 2 mit Attrappen ──
const fotos = new Map<string, string | null>();
let aufrufe: string[] = [];
let modus: 'ok' | 'wirf' | 'ungueltig' = 'ok';
const check = async (a: string, b: string) => {
  aufrufe.push(`${a.length}:${b.length}`);
  if (modus === 'wirf') throw new Error('HTTP 500');
  if (modus === 'ungueltig') return { isMatch: false, confidence: 'low' as const, reason: 'AI response unparseable', valid: false };
  const gleich = a.slice(-6) === b.slice(-6);   // Attrappe: „gleich", wenn die letzten Zeichen gleich sind
  return { isMatch: gleich, confidence: gleich ? 'high' as const : 'low' as const, reason: gleich ? 'same dial' : 'different', valid: true };
};
// Standard: jeder Artikel ohne Modellgruppe/Seriennummer in derselben Kategorie (Regeln erlauben jedes Paar)
const offen = { get: (id: string) => ({ id, categoryId: 'w', embedding: [] as number[] }) } as unknown as ReadonlyMap<string, never>;
const deps = (cache: InstanceType<typeof DS.DuplicatePairCache>, items: ReadonlyMap<string, unknown> = offen) => ({ items: items as never, loadPhoto: async (id: string) => fotos.get(id) ?? null, check, cache, concurrency: 3 });
for (let i = 0; i < 10; i++) fotos.set('a' + i, foto('A' + i));
const paare = () => [] as Array<{ a: string; b: string; cosine: number }>;
const alle = paare(); for (let i = 0; i < 10; i++) for (let j = i + 1; j < 10; j++) alle.push({ a: 'a' + i, b: 'a' + j, cosine: 0.9 });

// 2 erster Scan: ein Aufruf je Paar; zweiter Scan: keiner, gleiches Ergebnis
ls.delete(DS.PAIR_CACHE_STORAGE_KEY);
{
  aufrufe = [];
  const r1 = await DS.runStage2(alle, deps(new DS.DuplicatePairCache(storage)));
  ok(aufrufe.length === 45 && r1.stats.calls === 45 && r1.stats.cacheHits === 0, `2 erster Scan: 45 Paare = 45 Aufrufe (${aufrufe.length})`);
  aufrufe = [];
  const r2 = await DS.runStage2(alle, deps(new DS.DuplicatePairCache(storage)));
  ok(aufrufe.length === 0 && r2.stats.cacheHits === 45, `2 zweiter Scan: 0 Aufrufe, 45 aus dem Cache (${aufrufe.length})`);
  ok(JSON.stringify(r1.confirmed.map((c) => c.a + c.b).sort()) === JSON.stringify(r2.confirmed.map((c) => c.a + c.b).sort()), '2 gleiches Ergebnis');
  const gr = ls.get(DS.PAIR_CACHE_STORAGE_KEY)!.length;
  ok(gr < 45 * 80, `2 kompakt gespeichert (${gr} Zeichen für 45 Urteile)`);
}
// 3 Foto eines Artikels geändert → nur dessen 9 Paare neu
{
  fotos.set('a3', foto('A3-neu'));
  aufrufe = [];
  const r = await DS.runStage2(alle, deps(new DS.DuplicatePairCache(storage)));
  ok(aufrufe.length === 9 && r.stats.cacheHits === 36, `3 neues Foto: genau 9 Paare neu geprüft, 36 aus dem Cache (${aufrufe.length})`);
}
// 4 Modell/Auftrag geändert → ganzer Cache verworfen
{
  aufrufe = [];
  const r = await DS.runStage2(alle, deps(new DS.DuplicatePairCache(storage, 'dp1|gpt-4o|deadbeef')));
  ok(aufrufe.length === 45 && r.stats.cacheHits === 0, '4 andere Version (Modell/Prompt): alles neu');
  ok(JSON.parse(ls.get(DS.PAIR_CACHE_STORAGE_KEY)!).v === 'dp1|gpt-4o|deadbeef', '4 alter Stand ersetzt');
  ok(DS.PAIR_CACHE_VERSION === `dp1|${AI.PAIRWISE_MODEL}|${AI.PAIRWISE_PROMPT_VERSION}` && /^[0-9a-f]{8}$/.test(AI.PAIRWISE_PROMPT_VERSION), `4 Version = Modell + Fingerabdruck des Auftrags (${DS.PAIR_CACHE_VERSION})`);
}
// 5 Fehler und ungültige Antworten werden nie gespeichert
ls.delete(DS.PAIR_CACHE_STORAGE_KEY);
{
  const zwei = alle.slice(0, 2);
  modus = 'wirf'; aufrufe = [];
  const r1 = await DS.runStage2(zwei, deps(new DS.DuplicatePairCache(storage)));
  ok(r1.stats.failed === 2 && r1.confirmed.length === 0, '5 Fehler: 2 fehlgeschlagen, kein Ergebnis');
  modus = 'ungueltig';
  const r2 = await DS.runStage2(zwei, deps(new DS.DuplicatePairCache(storage)));
  ok(r2.stats.calls === 2 && r2.stats.cacheHits === 0 && r2.stats.failed === 2, '5 danach erneut versucht (nichts gespeichert); unparseable = fehlgeschlagen');
  modus = 'ok'; aufrufe = [];
  const r3 = await DS.runStage2(zwei, deps(new DS.DuplicatePairCache(storage)));
  ok(r3.stats.calls === 2 && new DS.DuplicatePairCache(storage).size === 2, '5 erst ein gültiges Urteil wird gespeichert');
}
// 6 fehlendes Foto: kein Aufruf, nichts gespeichert
{
  fotos.set('x', null);
  const r = await DS.runStage2([{ a: 'x', b: 'a1', cosine: 0.9 }], deps(new DS.DuplicatePairCache(storage)));
  ok(r.stats.noPhoto === 1 && r.stats.calls === 0, '6 fehlendes Foto: übersprungen, kein Aufruf');
}
// 7 gleiche Fotos an zwei Artikeln gegen einen dritten → ein Aufruf im Scan; 8 byte-gleiche Fotos → kein Aufruf
ls.delete(DS.PAIR_CACHE_STORAGE_KEY);
{
  fotos.set('b1', foto('B')); fotos.set('b2', foto('B')); fotos.set('c', foto('C'));
  aufrufe = [];
  const r = await DS.runStage2([{ a: 'b1', b: 'c', cosine: 0.9 }, { a: 'b2', b: 'c', cosine: 0.9 }, { a: 'b1', b: 'b2', cosine: 0.99 }], deps(new DS.DuplicatePairCache(storage)));
  ok(aufrufe.length === 1 && (r.stats.sharedInScan + r.stats.cacheHits) === 1, `7 gleiche Fotopaare im Scan: 1 Aufruf (${aufrufe.length})`);
  ok(r.stats.identicalPhoto === 1 && r.confirmed.some((c) => c.a === 'b1' && c.b === 'b2' && c.reason === 'Identical photo'), '8 byte-gleiche Fotos: Duplikat ohne KI-Aufruf');
}
// 9 Speichergrenze (älteste fallen weg), beschädigter Speicher, voller Speicher
{
  let t = 0;
  const klein = new DS.DuplicatePairCache(storage, DS.PAIR_CACHE_VERSION, 5, () => ++t);
  for (let i = 0; i < 8; i++) klein.set('k' + i, { isMatch: false, confidence: 'low', reason: '' });
  ok(klein.size === 5 && klein.get('k0') === null && klein.get('k7') !== null, '9 höchstens MAX_ENTRIES, die am längsten ungenutzten fallen weg');
  ls.set(DS.PAIR_CACHE_STORAGE_KEY, '{kaputt');
  ok(new DS.DuplicatePairCache(storage).size === 0, '9 beschädigter Speicher → leer, kein Absturz');
  const voll = { getItem: () => null, setItem: () => { throw new Error('QuotaExceeded'); } };
  const r = await DS.runStage2(alle.slice(0, 3), deps(new DS.DuplicatePairCache(voll)));
  ok(r.stats.calls === 3 && r.confirmed !== undefined, '9 voller Speicher: Scan läuft trotzdem (nur ohne Cache)');
  ok(DS.MAX_ENTRIES * 200 < 5 * 1024 * 1024, `9 Obergrenze ${DS.MAX_ENTRIES} Urteile ≈ ${(DS.MAX_ENTRIES * 200 / 1048576).toFixed(1)} MB < 5 MB`);
}
// 10 pairwiseVisualMatch: Gültigkeit (gestubbter fetch, keine echte Anfrage)
{
  fetches = 0;
  fetchAntwort = '{"isMatch":true,"confidence":"high","reason":"same"}';
  const a = await AI.pairwiseVisualMatch(foto('1'), foto('2'));
  fetchAntwort = 'kein json';
  const b = await AI.pairwiseVisualMatch(foto('1'), foto('2'));
  fetchAntwort = '{"confidence":"high"}';
  const c = await AI.pairwiseVisualMatch(foto('1'), foto('2'));
  ok(a.valid && a.isMatch && !b.valid && !c.valid && fetches === 3, '10 gültig nur mit auswertbarem isMatch (Stub, 3 Attrappen-Anfragen)');
}
// 11 Einsparung bei realistischer Kandidatenzahl (wiederholter Scan, 3 Fotos geändert)
{
  ls.delete(DS.PAIR_CACHE_STORAGE_KEY);
  const n = 60; for (let i = 0; i < n; i++) fotos.set('r' + i, foto('R' + i));
  const kand: Array<{ a: string; b: string; cosine: number }> = []; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) kand.push({ a: 'r' + i, b: 'r' + j, cosine: 0.8 });
  const t1 = performance.now(); const r1 = await DS.runStage2(kand, deps(new DS.DuplicatePairCache(storage))); const ms1 = performance.now() - t1;
  for (const i of [1, 2, 3]) fotos.set('r' + i, foto('R' + i + '-neu'));
  const t2 = performance.now(); const r2 = await DS.runStage2(kand, deps(new DS.DuplicatePairCache(storage))); const ms2 = performance.now() - t2;
  ok(r1.stats.calls === kand.length && r2.stats.calls === 3 * (n - 1) - 3, `11 ${kand.length} Kandidaten: Scan 1 = ${r1.stats.calls} Aufrufe, Scan 2 (3 Fotos neu) = ${r2.stats.calls} (−${Math.round(100 - 100 * r2.stats.calls / kand.length)} %)`);
  console.log(`  Verwaltungsaufwand Cache: Scan 1 ${Math.round(ms1)} ms, Scan 2 ${Math.round(ms2)} ms für ${kand.length} Paare (ohne KI-Wartezeit)`);
}

// 12 Varianten mit gemeinsamem Foto: Artikelregeln gelten vor jedem Bildurteil (P3-Abschluss)
{
  ls.delete(DS.PAIR_CACHE_STORAGE_KEY);
  const F = foto('VARIANTEN-FOTO');
  for (const id of ['v1', 'v2', 'v3', 'v4', 's1', 's2', 'u1']) fotos.set(id, F);   // alle dasselbe Bild
  const emb = [0.3, 0.2, 0.9, 0.1];
  const items = [
    { id: 'v1', categoryId: 'j', modelId: 'M-RING', embedding: emb }, { id: 'v2', categoryId: 'j', modelId: 'M-RING', embedding: emb },
    { id: 'v3', categoryId: 'j', modelId: 'M-RING', embedding: emb },
    { id: 's1', categoryId: 'w', serial: 'AB123', embedding: emb }, { id: 's2', categoryId: 'w', serial: 'ab999', embedding: emb },
    { id: 'u1', categoryId: 'j', embedding: emb },                                       // nicht gruppierte Variante
    { id: 'v4', categoryId: 'w', modelId: 'M-RING', embedding: emb },                    // andere Kategorie
  ];
  const map = new Map(items.map((i) => [i.id, i]));
  const kand = DS.stage1Candidates(items);
  const hat = (a: string, b: string) => kand.some((k) => (k.a === a && k.b === b) || (k.a === b && k.b === a));
  ok(!hat('v1', 'v2') && !hat('v1', 'v3') && !hat('v2', 'v3'), '12 Varianten derselben Modellgruppe mit identischem Foto: nie Kandidat');
  ok(!hat('s1', 's2'), '12 verschiedene Seriennummern mit identischem Foto: nie Kandidat');
  ok(!hat('v1', 'v4') && !hat('u1', 'v4'), '12 andere Kategorie: nie Kandidat');
  ok(hat('u1', 'v1') && hat('u1', 'v2'), '12 nicht gruppierte Variante gegen die Gruppe: Kandidat (wie bisher)');
  // Ein Aufrufer, der Stufe 1 umgeht, kann die Regeln trotzdem nicht übergehen: Stufe 2 prüft jedes Paar erneut.
  aufrufe = [];
  const roh = [{ a: 'v1', b: 'v2', cosine: 1 }, { a: 's1', b: 's2', cosine: 1 }, { a: 'v1', b: 'v4', cosine: 1 }, { a: 'v1', b: 'fehlt', cosine: 1 }];
  const r = await DS.runStage2(roh, deps(new DS.DuplicatePairCache(storage), map));
  ok(r.confirmed.length === 0 && r.stats.refusedByRules === 4 && r.stats.identicalPhoto === 0 && aufrufe.length === 0, `12 Stufe 2: Regelverstöße abgewiesen VOR Foto/Cache (${r.stats.refusedByRules}), kein Aufruf, kein Duplikat`);
  // Gespeichertes „gleich" für ein Fotopaar wird nicht auf Varianten übertragen
  fotos.set('g1', foto('G1')); fotos.set('g2', foto('G2'));
  const frei = new Map([['g1', { id: 'g1', categoryId: 'j', embedding: emb }], ['g2', { id: 'g2', categoryId: 'j', embedding: emb }]]);
  fetchAntwort = '';
  modus = 'ok';
  const cacheA = new DS.DuplicatePairCache(storage);
  await DS.runStage2([{ a: 'g1', b: 'g2', cosine: 0.9 }], deps(cacheA, frei));
  const gespeichert = ls.get(DS.PAIR_CACHE_STORAGE_KEY) ?? '';
  ok(!/g1|g2|v1|u1|s1|AB123/i.test(gespeichert), '12 Cache enthält keine Artikel-ID und keine Seriennummer — nur Bildurteile');
  fotos.set('w1', foto('G1')); fotos.set('w2', foto('G2'));
  const gruppe = new Map([['w1', { id: 'w1', categoryId: 'j', modelId: 'M2', embedding: emb }], ['w2', { id: 'w2', categoryId: 'j', modelId: 'M2', embedding: emb }]]);
  aufrufe = [];
  const r2 = await DS.runStage2([{ a: 'w1', b: 'w2', cosine: 0.9 }], deps(new DS.DuplicatePairCache(storage), gruppe));
  ok(r2.confirmed.length === 0 && r2.stats.cacheHits === 0 && r2.stats.refusedByRules === 1, '12 gleiche Fotos an zwei Varianten einer Gruppe: gespeichertes Bildurteil wird nicht angewandt');
  const vorher = new DS.DuplicatePairCache(storage).size;
  await DS.runStage2([{ a: 'u1', b: 'v1', cosine: 1 }], deps(new DS.DuplicatePairCache(storage), map));
  ok(new DS.DuplicatePairCache(storage).size === vorher, '12 Urteil „identisches Foto" wird nie gespeichert');
}

console.log(`\nduplicate-scan: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exitCode = 1;
