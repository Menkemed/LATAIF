// v0.8.119 — Search by Photo (src/core/ai/photo-search.ts). KI gestubbt (fetch + Tauri-Zählwerk), keine echte Anfrage.
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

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
const store = new Map<string, string>([['lataif_openai_key', 'sk-test-not-real']]);
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
const usage: Array<Record<string, unknown>> = [];
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage, __TAURI_INTERNALS__: { invoke: async (cmd: string, a: Record<string, unknown>) => { if (cmd === 'ai_usage_record') usage.push(a); return null; } } };
const anfragen: Array<{ pfad: string; body: Record<string, unknown>; signal: boolean }> = [];
let vektor: number[] = [1, 0, 0];
let verzoegerung = 0;
(globalThis as { fetch?: unknown }).fetch = async (url: string, init: { body: string; signal?: AbortSignal }) => {
  const pfad = String(url).replace('https://api.openai.com', '');
  anfragen.push({ pfad, body: JSON.parse(init.body), signal: !!init.signal });
  if (verzoegerung) await new Promise((r, j) => { const t = setTimeout(r, verzoegerung); init.signal?.addEventListener('abort', () => { clearTimeout(t); j(new DOMException('aborted', 'AbortError')); }); });
  if (pfad === '/v1/embeddings') return new Response(JSON.stringify({ data: [{ embedding: vektor }], usage: { prompt_tokens: 90 } }), { status: 200 });
  return new Response(JSON.stringify({ choices: [{ message: { content: 'gold ring with diamonds' } }], usage: { prompt_tokens: 25000, completion_tokens: 90 } }), { status: 200 });
};

const AI = await import('../../src/core/ai/ai-service.ts');
const PS = await import('../../src/core/ai/photo-search.ts');
let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const FOTO = 'data:image/jpeg;base64,' + Buffer.from('KUNDENFOTO').toString('base64');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 1 Rang: 20 ähnlichste, verfügbare vor verkauften, Artikel ohne Embedding gezählt
{
  const items = Array.from({ length: 30 }, (_, i) => ({ id: 'p' + String(i).padStart(2, '0'), embedding: [1, i / 10, 0], stockStatus: i % 4 === 0 ? 'sold' : 'in_stock' }));
  items.push({ id: 'ohne', embedding: null as never, stockStatus: 'in_stock' }, { id: 'falsch', embedding: [1, 2] as never, stockStatus: 'in_stock' });
  const r = PS.rankPhotoSearch([1, 0, 0], items);
  ok(r.hits.length === 20 && r.compared === 30 && r.withoutEmbedding === 2, `1 höchstens 20 Treffer, 30 verglichen, 2 ohne Embedding (${r.hits.length}/${r.compared}/${r.withoutEmbedding})`);
  const ersteVerkaufte = r.hits.findIndex((h) => h.sold);
  ok(ersteVerkaufte > 0 && r.hits.slice(ersteVerkaufte).every((h) => h.sold) && r.hits.slice(0, ersteVerkaufte).every((h) => !h.sold), '1 verfügbare zuerst, verkaufte danach (markiert)');
  const top20 = items.filter((x) => Array.isArray(x.embedding) && x.embedding.length === 3).map((x) => x.id).slice(0, 20).sort();
  ok(JSON.stringify(r.hits.map((h) => h.id).sort()) === JSON.stringify(top20), '1 die 20 ähnlichsten (kein schwächerer verfügbarer verdrängt einen ähnlicheren verkauften)');
  const verf = r.hits.filter((h) => !h.sold).map((h) => h.score);
  ok(verf.every((s, i) => i === 0 || verf[i - 1] >= s), '1 innerhalb der Gruppe nach Ähnlichkeit');
  ok(PS.isSoldStatus('SOLD') && PS.isSoldStatus('consumed') && !PS.isSoldStatus('reserved') && !PS.isSoldStatus('IN_STOCK'), '1 verkauft = SOLD/verbraucht/abgeschrieben');
}
// 2 Ablauf mit den echten KI-Funktionen (gestubbt): 2 Anfragen, gleicher Auftrag wie Artikelfotos, Zählwerk photo_search_*
{
  // getApiKey migriert den Test-Schlüssel beim ersten Lesen (vorhandenes Verhalten) — erst danach den Stand nehmen
  AI.getApiKey(); await sleep(20);
  anfragen.length = 0; usage.length = 0;
  const vor = JSON.stringify([...store]);
  const stufen: string[] = [];
  vektor = [0, 1, 0];
  const r = await PS.runPhotoSearch(FOTO, { items: () => [{ id: 'a', embedding: [0, 1, 0], stockStatus: 'in_stock' }, { id: 'b', embedding: [1, 0, 0], stockStatus: 'in_stock' }], onStage: (s) => stufen.push(s), signal: new AbortController().signal });
  ok(r.hits[0].id === 'a' && r.hits[0].score > 0.99, '2 ähnlichster Artikel zuerst');
  ok(anfragen.length === 2 && anfragen[0].pfad === '/v1/chat/completions' && anfragen[1].pfad === '/v1/embeddings', `2 genau zwei KI-Anfragen, keine Nachprüfung (${anfragen.map((a) => a.pfad).join(',')})`);
  const msg = JSON.stringify(anfragen[0].body.messages);
  ok(anfragen[0].body.model === AI.PHOTO_DESCRIBE_MODEL && msg.includes(AI.PHOTO_DESCRIBE_PROMPT.slice(0, 60)) && anfragen[1].body.model === AI.PHOTO_EMBED_MODEL && anfragen[0].body.store === false,
    '2 derselbe Auftrag/dasselbe Modell wie die vorhandenen Artikel-Embeddings; store:false');
  ok(anfragen.every((a) => a.signal), '2 Abbruchsignal an beide Anfragen weitergegeben');
  await sleep(10);
  ok(usage.length === 2 && usage[0].feature === 'photo_search_description' && usage[0].inputTokens === 25000 && usage[1].feature === 'photo_search_embedding', `2 Kosten im KI-Zählwerk als photo_search_* (${JSON.stringify(usage.map((u) => u.feature))})`);
  ok(JSON.stringify(stufen) === JSON.stringify(['describing', 'embedding', 'comparing']), '2 Fortschritt in drei Stufen');
  ok(JSON.stringify([...store]) === vor, '2 nichts gespeichert (kein Foto, keine Beschreibung, kein Vektor im lokalen Speicher)');
}
// 3 Abbruch während der Beschreibung: keine zweite Anfrage, kein Ergebnis
{
  anfragen.length = 0; verzoegerung = 300;
  const ac = new AbortController();
  const p = PS.runPhotoSearch(FOTO, { items: () => [], signal: ac.signal });
  await sleep(50); ac.abort();
  let e: unknown = null; try { await p; } catch (x) { e = x; }
  ok(e instanceof PS.PhotoSearchAborted && anfragen.length === 1, `3 Abbruch: PhotoSearchAborted, Embedding nicht mehr angefragt (${anfragen.length})`);
  verzoegerung = 0;
}
// 4 Abbruch nach der Beschreibung (vor dem Embedding)
{
  anfragen.length = 0;
  const ac = new AbortController();
  let e: unknown = null;
  try { await PS.runPhotoSearch(FOTO, { items: () => [], signal: ac.signal, describe: async () => { ac.abort(); return 'x'; } }); } catch (x) { e = x; }
  ok(e instanceof PS.PhotoSearchAborted && anfragen.length === 0, '4 Abbruch zwischen den Stufen: kein Embedding');
}
// 5 Fehler: kein Teilergebnis; ungültiges Bild; leere Beschreibung
{
  let e1: unknown = null; try { await PS.runPhotoSearch(FOTO, { items: () => [], describe: async () => { throw new Error('describeProductImage failed: 500'); } }); } catch (x) { e1 = x; }
  ok(e1 instanceof Error && /500/.test((e1 as Error).message), '5 KI-Fehler wird gemeldet');
  let e2: unknown = null; try { await PS.runPhotoSearch('data:text/html;base64,AAAA', { items: () => [] }); } catch (x) { e2 = x; }
  ok(e2 instanceof Error && /UNSUPPORTED/.test((e2 as Error).message), '5 nur JPEG/PNG/WebP');
  let e3: unknown = null; try { await PS.runPhotoSearch(FOTO, { items: () => [], describe: async () => '  ', embed: async () => [1] }); } catch (x) { e3 = x; }
  ok(e3 instanceof Error && /EMPTY/.test((e3 as Error).message), '5 leere Beschreibung: kein Embedding, Fehler');
}
// 6 Schutz vor parallelen Suchen
{
  const g = new PS.PhotoSearchGate();
  const a = g.tryStart(); const b = g.tryStart();
  ok(!!a && b === null && g.busy, '6 zweite Suche während einer laufenden: abgewiesen');
  a!(); a!();
  ok(!g.busy && !!g.tryStart(), '6 nach Ende (auch doppelt freigegeben) wieder frei');
}
// 7 Verkleinern
{
  const t = PS.photoSearchTargetSize(4032, 3024);
  ok(t.width === 1600 && t.height === 1200 && JSON.stringify(PS.photoSearchTargetSize(800, 600)) === '{"width":800,"height":600}', '7 große Fotos auf 1600 px verkleinert, kleine unverändert');
}
// 8 Oberfläche (Quelltext): Knopf neben der Suchleiste, Hinweis, Detailkarten, nur Primary, nichts gespeichert
{
  const wl = readFileSync(resolvePath(repo, 'src/pages/watches/WatchList.tsx'), 'utf8');
  const pl = readFileSync(resolvePath(repo, 'src/components/layout/PageLayout.tsx'), 'utf8');
  const md = readFileSync(resolvePath(repo, 'src/components/products/PhotoSearchModal.tsx'), 'utf8');
  ok(/searchAddon=\{/.test(wl) && /Search by Photo/.test(wl) && /\{searchAddon\}/.test(pl), '8 Knopf „Search by Photo" neben der Collections-Suchleiste');
  ok(/disabled=\{photoSearchClient\}/.test(wl) && /photoSearchClient = primaryOnlyLocked\(\)/.test(wl) && /primaryOnlyText\('Search by Photo'\)/.test(wl), '8 PC2: Knopf gesperrt mit Hinweis (Embeddings nur am Primary)');
  ok(md.includes('PHOTO_SEARCH_HINT') && PS.PHOTO_SEARCH_HINT === 'For best results, use a front-facing photo.', '8 Hinweis „For best results, use a front-facing photo."');
  ok(/<ProductHoverCard product=\{p\}/.test(md) && /data-photo-search-sold/.test(md), '8 bestehende Detailkarten, verkaufte markiert');
  ok(!/localStorage|setItem|indexedDB|saveDatabase|query\(|run\(/.test(md + readFileSync(resolvePath(repo, 'src/core/ai/photo-search.ts'), 'utf8')), '8 weder Dialog noch Kern speichern etwas');
  ok(!/pairwiseVisualMatch/.test(md + readFileSync(resolvePath(repo, 'src/core/ai/photo-search.ts'), 'utf8')), '8 keine automatische KI-Nachprüfung');
}

console.log(`\nphoto-search: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exitCode = 1;
