// ════════════════════════════════════════════════════════════════════════════
// AI-OPT Phase 1 (1a–1d, 2) — Wiederverwendung je Fotoinhalt, gemeinsamer Lauf, keine veralteten Ergebnisse,
// lokales Zählwerk, PC2-Liste ohne Vektor, Duplikat-Scan auf dem Bildspeicher. Ohne echte KI (fetch gestubbt).
// Run: node test/ai-opt/photo-ai.test.ts
// ════════════════════════════════════════════════════════════════════════════
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath, join } from 'node:path';
import initSqlJs from 'sql.js';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@tauri-apps/api/core') return { url: pathToFileURL(resolvePath(repo, 'test/bridge/_tauri-shim.ts')).href, shortCircuit: true };
    if (specifier === '@/core/db/database' || specifier === '../db/database.ts') return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    if ((specifier === './database' || specifier === '../db/database') && context.parentURL) return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    if (specifier === '../auth/auth' && context.parentURL && context.parentURL.includes('/db/helpers')) return { url: pathToFileURL(resolvePath(repo, 'test/sync/_auth-shim.ts')).href, shortCircuit: true };
    if (specifier.startsWith('@/')) { const p = resolvePath(repo, 'src', specifier.slice(2)); return { url: pathToFileURL(existsSync(p) ? p : (existsSync(p + '.ts') ? p + '.ts' : p + '.tsx')).href, shortCircuit: true }; }
    if (specifier.startsWith('.') && context.parentURL) {
      const p = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(p) && existsSync(p + '.ts')) return { url: pathToFileURL(p + '.ts').href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
} as never);
const store = new Map<string, string>([['lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'u' })], ['lataif_openai_key', 'sk-test-not-real']]);
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
const usage: Array<Record<string, unknown>> = [];
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = {
  localStorage: storage,
  __TAURI_INTERNALS__: { invoke: async (cmd: string, args: Record<string, unknown>) => { if (cmd === 'ai_usage_record') usage.push(args); return null; } },
};

// ── KI gestubbt: zählt jede Anfrage; Beschreibung hängt vom Foto ab, Vektor von der Beschreibung ──
const calls: string[] = [];
let failNext = false;
let delayMs = 0;
(globalThis as { fetch?: unknown }).fetch = async (url: string, init: { body: string }) => {
  const u = String(url);
  calls.push(u.replace('https://api.openai.com', ''));
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  if (failNext) { failNext = false; return new Response('quota', { status: 500 }); }
  const body = JSON.parse(init.body);
  if (u.endsWith('/v1/embeddings')) {
    const t = String(body.input); const v = Array.from({ length: 8 }, (_, i) => ((t.charCodeAt(i % t.length) % 17) + 1) / 20);
    return new Response(JSON.stringify({ data: [{ embedding: v }], usage: { prompt_tokens: 90, total_tokens: 90 } }), { status: 200 });
  }
  const img = JSON.stringify(body.messages).length;
  return new Response(JSON.stringify({ choices: [{ message: { content: 'desc-' + img } }], usage: { prompt_tokens: 800, completion_tokens: 120 } }), { status: 200 });
};

const SQL = await initSqlJs({ locateFile: () => join(repo, 'node_modules/sql.js/dist/sql-wasm.wasm') });
const db = new SQL.Database();
db.run('CREATE TABLE products (id TEXT PRIMARY KEY, image_hash TEXT, image_description TEXT, image_embedding TEXT)');
for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) db.run('INSERT INTO products (id) VALUES (?)', [id]);
const shim = await import('../sync/_db-shim.ts');
shim.setTestDatabase(db as never);

const AI = await import('../../src/core/ai/ai-service.ts');
const PA = await import('../../src/core/ai/photo-ai.ts');
const VIEW = await import('../../src/core/ai/ai-usage-view.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const foto = (tag: string) => 'data:image/jpeg;base64,' + Buffer.from('JPEG-' + tag).toString('base64');
const speichere = (id: string, r: { aiKey: string; description: string; embedding: number[] }) => {
  const u = PA.photoAiUpdate(r as never); db.run(`UPDATE products SET ${u.sql} WHERE id = ?`, [...u.params, id] as never);
};

// 1 Schlüssel
{
  const a = await PA.photoAiKey(foto('A')); const a2 = await PA.photoAiKey(foto('A')); const b = await PA.photoAiKey(foto('B'));
  ok(a === a2 && a !== b, '1 gleiches Foto = gleicher Schlüssel, anderes Foto = anderer');
  ok(a.startsWith(`ai1|${AI.PHOTO_DESCRIBE_MODEL}|${AI.PHOTO_EMBED_MODEL}|${AI.PHOTO_PROMPT_VERSION}|`) && /\|[0-9a-f]{64}$/.test(a), `1 Schlüssel trägt Modelle, Prompt-Version und SHA-256 (${a.slice(0, 60)}…)`);
  ok(/^[0-9a-f]{8}$/.test(AI.PHOTO_PROMPT_VERSION), '1 Prompt-Version ist ein kurzer Fingerabdruck des Auftrags');
}
// 2 erstes Mal: EIN Lauf = 2 Anfragen, gezählt mit Tokens
{
  calls.length = 0; usage.length = 0;
  const r = await PA.embedPhoto(foto('A'), { productId: 'p1' });
  ok(!r.reused && calls.length === 2 && calls[0] === '/v1/chat/completions' && calls[1] === '/v1/embeddings', `2 neues Foto: Beschreibung + Embedding (${calls.join(',')})`);
  speichere('p1', r);
  ok(usage.length === 2 && usage[0].feature === 'photo_description' && usage[0].inputTokens === 800 && usage[0].outputTokens === 120 && usage[1].feature === 'photo_embedding' && usage[1].inputTokens === 90 && usage.every((u) => u.reused === false),
    `2 Zählwerk: je Anfrage Funktion, Modell, Tokens (${JSON.stringify(usage)})`);
}
// 3 dasselbe Foto an einem anderen Artikel (Modellvariante): 0 Anfragen, gleiches Ergebnis, als „gespart" gezählt
{
  calls.length = 0; usage.length = 0;
  const r = await PA.embedPhoto(foto('A'), { productId: 'p2' });
  const p1 = db.exec("SELECT image_description, image_embedding FROM products WHERE id='p1'")[0].values[0];
  // AI-OPT Phase 2 — gespeichert wird das Float16-BLOB; übernommen wird exakt der gespeicherte Vektor.
  const { decodeEmbedding, isF16Blob } = await import('../../src/core/ai/embedding-codec.ts');
  ok(isF16Blob(p1[1]) && r.reused && calls.length === 0 && r.description === p1[0] && JSON.stringify(r.embedding) === JSON.stringify(decodeEmbedding(p1[1])), '3 gleiches Foto: übernommen (aus dem Float16-BLOB), keine KI-Anfrage');
  ok(usage.length === 2 && usage.every((u) => u.reused === true), '3 Zählwerk: zwei gesparte Anfragen');
  speichere('p2', r);
}
// 4 keine veralteten Ergebnisse
{
  const key = await PA.photoAiKey(foto('C'));
  db.run("UPDATE products SET image_hash = ?, image_description = 'x', image_embedding = NULL WHERE id = 'p3'", [key]);
  ok(PA.reusablePhotoAi(key, 'p4') === null, '4 Schlüssel ohne Embedding (gerade verworfen) wird nie übernommen');
  const alt = key.replace(`|${AI.PHOTO_PROMPT_VERSION}|`, '|deadbeef|');
  db.run("UPDATE products SET image_hash = ?, image_description = 'alt', image_embedding = '[1,2]' WHERE id = 'p3'", [alt]);
  ok(PA.reusablePhotoAi(key, 'p4') === null, '4 Ergebnis eines anderen Auftrags (Prompt-Version) wird nie übernommen');
  const andereModell = key.replace(`|${AI.PHOTO_EMBED_MODEL}|`, '|text-embedding-3-large|');
  db.run("UPDATE products SET image_hash = ? WHERE id = 'p3'", [andereModell]);
  ok(PA.reusablePhotoAi(key, 'p4') === null, '4 Ergebnis eines anderen Modells wird nie übernommen');
  db.run("UPDATE products SET image_hash = NULL, image_description = 'manuell', image_embedding = '[1,2]' WHERE id = 'p3'");
  ok(PA.reusablePhotoAi(key, 'p4') === null, '4 Ergebnis ohne Schlüssel (Bestand vor v0.8.116) wird nie übernommen');
}
// 5 gleichzeitig dasselbe neue Foto (zwei Varianten): EIN Lauf
{
  calls.length = 0; usage.length = 0; delayMs = 30;
  const [a, b] = await Promise.all([PA.embedPhoto(foto('D'), { productId: 'p4' }), PA.embedPhoto(foto('D'), { productId: 'p5' })]);
  delayMs = 0;
  ok(calls.length === 2 && [a.reused, b.reused].filter(Boolean).length === 1 && JSON.stringify(a.embedding) === JSON.stringify(b.embedding),
    `5 gleichzeitig: ein gemeinsamer Lauf (${calls.length} Anfragen), beide mit demselben Ergebnis`);
}
// 6 Fehler und Wiederholung: kein Ergebnis, kein hängender Lauf; der nächste Versuch fragt erneut
{
  calls.length = 0; failNext = true;
  let fehler = '';
  try { await PA.embedPhoto(foto('E'), { productId: 'p6' }); } catch (e) { fehler = String((e as Error).message); }
  const r = await PA.embedPhoto(foto('E'), { productId: 'p6' });
  ok(/describeProductImage failed: 500/.test(fehler) && !r.reused && calls.length === 3, `6 Fehler wie bisher weitergereicht; Wiederholung fragt erneut (${fehler.slice(0, 40)}; ${calls.length})`);
}
// 7 Zählwerk-Auswertung
{
  const file = { months: { '2026-11': {
    'identify|gpt-4o': { calls: 2, reused: 0, input_tokens: 8000, output_tokens: 600 },
    'photo_description|gpt-4o-mini': { calls: 10, reused: 4, input_tokens: 9000, output_tokens: 1200 },
    'photo_embedding|text-embedding-3-small': { calls: 10, reused: 4, input_tokens: 900, output_tokens: 0 },
  } } };
  const rows = VIEW.aiUsageRows(file, '2026-11');
  const sum = rows.reduce((s, r) => s + VIEW.estimateUsd(r), 0);
  const erwartet = (8000 * 2.5 + 600 * 10 + 9000 * 0.15 + 1200 * 0.6 + 900 * 0.02) / 1e6;
  ok(rows.length === 3 && Math.abs(sum - erwartet) < 1e-12 && rows.find((r) => r.feature === 'photo_description')!.reused === 4, `7 Monatsübersicht und Kostenschätzung (${sum.toFixed(6)} USD)`);
  ok(VIEW.estimateUsd({ model: 'unknown', inputTokens: 1e6, outputTokens: 1e6 }) === 0, '7 unbekanntes Modell: keine erfundenen Kosten');
}
// 8 Quelltext: PC2-Liste ohne Vektor; Scan auf dem Bildspeicher; alle Foto-KI-Wege über embedPhoto mit Schlüssel
{
  const src = (p: string) => readFileSync(resolvePath(repo, p), 'utf8');
  const sr = src('src/core/bridge/store-read-commands.ts');
  ok(/const \{ imageEmbedding: _v, \.\.\.rest \} = p;/.test(sr) && /products, \.\.\.store\.loadCategoriesFor/.test(sr), '8 store.products.get: Artikel ohne imageEmbedding');
  const st = src('src/pages/settings/SettingsPage.tsx');
  ok(!/pairwiseVisualMatch\(pair\.a\.images\[0\]/.test(st) && /loadPrimaryPhotoDataUrl\(id\)/.test(st) && !/p\.imageEmbedding\.length > 0 && p\.images && p\.images\.length > 0/.test(st),
    '8 Duplikat-Scan: Fotos aus dem Bildspeicher, Artikel ohne Altbild nicht mehr ausgeschlossen');
  // P3: Stufe 1 liegt seit 01.12.2026 in core/ai/duplicate-scan.ts (Verhalten: test/ai-opt/duplicate-scan.test.ts)
  const ds = src('src/core/ai/duplicate-scan.ts');
  ok(/modelId: productModels\[p\.id\]/.test(st) && /serial_number/.test(st) && /a\.modelId && a\.modelId === b\.modelId/.test(ds) && /ser\[i\] && ser\[j\] && ser\[i\] !== ser\[j\]/.test(ds), '8 Duplikat-Scan: Modellstücke und verschiedene Seriennummern sind keine Kandidaten (Owner-Regel)');
  const ps = src('src/stores/productStore.ts');
  ok(!/computeImageEmbedding\(/.test(ps) && (ps.match(/embedPhoto\(/g) || []).length === 5 && (ps.match(/image_hash = \?, image_description = \?, image_embedding = \?/g) || []).length >= 5,
    '8 productStore: alle Foto-KI-Wege über embedPhoto, Schlüssel wird mitgespeichert');
  const co = src('src/core/media/coordinator.ts');
  ok(/hauptfotoGeaendert = vorherHash !== nachherHash/.test(co), '8 Bildweg: Verwerfen nur bei geändertem Hauptfoto-Inhalt');
}

// 9 v0.8.116 — Backfill: nur fehlende/ungültige Embeddings; Bildspeicher-Foto über die Artikel-Id; ohne Foto übersprungen
{
  const PS = await import('../../src/stores/productStore.ts');
  const BF = await import('../../src/core/ai/embedding-backfill.ts');
  ok(PS.embeddingTextValid('[0.1,0.2]') && !PS.embeddingTextValid(null) && !PS.embeddingTextValid('') && !PS.embeddingTextValid('[]') && !PS.embeddingTextValid('{kaputt') && !PS.embeddingTextValid('{"a":1}'),
    '9 gültig = lesbare, nicht-leere Liste; fehlend, leer, unlesbar = ungültig');
  db.run("INSERT INTO products (id, image_embedding) VALUES ('b-gut', '[0.5,0.5]'), ('b-kaputt', '[0.1,'), ('b-leer', NULL), ('b-ohnefoto', NULL)");
  ok(!PS.productEmbeddingMissing('b-gut') && PS.productEmbeddingMissing('b-kaputt') && PS.productEmbeddingMissing('b-leer'), '9 gültiges Embedding gilt als vorhanden, unlesbares als fehlend');
  const geladen: string[] = []; const gerechnet: string[] = [];
  const r = await BF.runEmbeddingBackfill(
    [{ id: 'b-gut', image: '' }, { id: 'b-kaputt', image: '' }, { id: 'b-leer', image: foto('alt') }, { id: 'b-ohnefoto', image: '' }],
    {
      stillMissing: PS.productEmbeddingMissing, claim: () => true, release: () => {},
      compute: async (img: string, id: string) => {
        const f = img || (id === 'b-ohnefoto' ? null : (geladen.push(id), foto('cas-' + id)));
        if (!f) throw new Error(BF.NO_PHOTO);
        gerechnet.push(id);
        return { description: 'd-' + id, embedding: [1, 2, 3], aiKey: 'ai1|x|y|z|' + id };
      },
      persist: (id: string, d: string, e: number[], k?: string) => { db.run('UPDATE products SET image_description = ?, image_embedding = ?, image_hash = ? WHERE id = ?', [d, JSON.stringify(e), k ?? null, id]); return true; },
    },
  );
  const gut = db.exec("SELECT image_embedding FROM products WHERE id='b-gut'")[0].values[0][0];
  ok(gut === '[0.5,0.5]' && !gerechnet.includes('b-gut'), '9 gültiges Embedding bleibt unverändert, kein KI-Aufruf');
  ok(geladen.join() === 'b-kaputt' && gerechnet.join() === 'b-kaputt,b-leer', `9 Bildspeicher-Foto über die Id geladen, Altbild direkt (${geladen.join()} / ${gerechnet.join()})`);
  ok(r.saved === 2 && r.skipped === 2 && r.errors === 0 && r.computed === 2 && r.outcome === 'done', `9 ohne Foto: übersprungen, kein Fehler (${JSON.stringify(r)})`);
}

console.log(`\nai-opt photo-ai: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('AI_OPT_PHOTO_AI_PROVED');
process.exit(0);
