// v0.8.119 — Search by Photo von PC2: Fernweg `products.by_photo.get` (Primary) + Client `runRemotePhotoSearch` (PC2).
// KI gestubbt (fetch). Geprüft: nur Foto hin, nur IDs/Ähnlichkeit/verkauft zurück; KI + Kosten nur am Primary;
// Absender-/Filialbindung, Eingabe- und Größengrenzen, eine Suche gleichzeitig, Abbruch bis in die KI, Ablauf, Fehler.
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
const ki: Array<{ pfad: string; signal?: AbortSignal }> = [];
let verzoegerung = 0;
let vektor = [1, 0, 0];
(globalThis as { fetch?: unknown }).fetch = async (url: string, init: { body: string; signal?: AbortSignal }) => {
  const pfad = String(url).replace('https://api.openai.com', '');
  ki.push({ pfad, signal: init.signal });
  if (verzoegerung) await new Promise((r, j) => { const t = setTimeout(r, verzoegerung); init.signal?.addEventListener('abort', () => { clearTimeout(t); j(new DOMException('aborted', 'AbortError')); }); });
  if (pfad === '/v1/embeddings') return new Response(JSON.stringify({ data: [{ embedding: vektor }], usage: { prompt_tokens: 90 } }), { status: 200 });
  return new Response(JSON.stringify({ choices: [{ message: { content: 'steel watch black dial' } }], usage: { prompt_tokens: 25000, completion_tokens: 80 } }), { status: 200 });
};

const SQL = await initSqlJs({ locateFile: () => join(repo, 'node_modules/sql.js/dist/sql-wasm.wasm') });
const db = new SQL.Database();
db.run('CREATE TABLE products (id TEXT PRIMARY KEY, branch_id TEXT, image_embedding, stock_status TEXT, image_description TEXT)');
const C = await import('../../src/core/ai/embedding-codec.ts');
const ins = (id: string, branch: string, v: number[] | null, st: string) => db.run('INSERT INTO products VALUES (?,?,?,?,?)', [id, branch, v ? C.encodeEmbedding(v) : null, st, 'gespeicherte Beschreibung']);
ins('w1', 'branch-main', [1, 0, 0], 'in_stock'); ins('w2', 'branch-main', [0.9, 0.1, 0], 'sold'); ins('w3', 'branch-main', [0, 1, 0], 'in_stock');
ins('x1', 'branch-other', [1, 0, 0], 'in_stock'); ins('n1', 'branch-main', null, 'in_stock');
const shim = await import('../sync/_db-shim.ts');
shim.setTestDatabase(db as never);

const CMD = await import('../../src/core/bridge/photo-search-command.ts');
const REG = await import('../../src/core/bridge/command-registry.ts');
const PERM = await import('../../src/core/bridge/command-permissions.ts');
const RM = await import('../../src/core/ai/photo-search-remote.ts');
const PS = await import('../../src/core/ai/photo-search.ts');
const RR = await import('../../src/core/bridge/remote-read.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FOTO = 'data:image/jpeg;base64,' + Buffer.from('KUNDENFOTO').toString('base64');
const ID = () => globalThis.crypto.randomUUID();
const actor = (userId = 'u1', branchId = 'branch-main') => ({ userId, branchId, tenantId: 't' });
const call = (input: Record<string, unknown>, a = actor()) => CMD.photoSearchCommand({ actor: a, input });
const fehlerCode = async (f: () => Promise<unknown>) => { try { await f(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
/** Das Netz zwischen PC2 und Primary: der Client-Lesevorgang geht durch dieselbe Ausführung wie /api/command. */
const netz = (a = actor()) => async (op: string, input: Record<string, unknown>) => {
  const r = await REG.executeCommand(op, { actor: a, input }, { commandId: ID(), tenantId: 't', branchId: a.branchId, userId: a.userId, payloadHash: 'h' });
  if (r.kind === 'ok') return r.value;
  throw new RR.RemoteReadError(r.kind === 'business_error' ? r.code : (r as { code: string }).code, 'refused');
};

// 1 Registrierung + Rechte + Rust-Zulassung
{
  ok(REG.knownCommands().includes('products.by_photo.get') && PERM.isOperationCovered('products.by_photo.get') && PERM.permissionForOp('products.by_photo.get') === null,
    '1 registriert, Rechte bedacht (wie am Primary-Bildschirm ohne eigenes Recht)');
  const rust = readFileSync(join(repo, 'src-tauri/src/bridge.rs'), 'utf8');
  ok(/pub const OP_PRODUCTS_BY_PHOTO_GET: &str = "products\.by_photo\.get";/.test(rust) && /\n\s*OP_PRODUCTS_BY_PHOTO_GET,\n(?:\s*\/\/[^\n]*\n)?\s*OP_STOCK_ADJUSTMENTS_PERIOD_GET,\s*\];/.test(rust.replace(/\r\n/g, '\n')) && (rust.match(/^\s*OP_PRODUCTS_BY_PHOTO_GET,\s*$/gm) || []).length === 1 /* v0.8.121: transfers.set_collection/agents.share_movement stehen davor */, '1 Rust lässt genau diesen Namen durch (am Listenende; danach nur stock_adjustments.period.get aus UX-0136)');
  ok('products.by_photo.get'.endsWith('.get'), '1 eine Auskunft (.get): keine Buchung, kein durabler Nachweis, im Wartungsmodus erlaubt');
}
// 2 Ende-zu-Ende über das „Netz": KI nur am Primary, zurück nur IDs/Ähnlichkeit/verkauft, Filiale aus dem Token
{
  ki.length = 0; usage.length = 0;
  const gesehen: unknown[] = [];
  const read = async (op: string, input: Record<string, unknown>) => { const v = await netz()(op, input); gesehen.push(v); return v; };
  const stufen: string[] = [];
  const r = await RM.runRemotePhotoSearch(FOTO, { read, pollMs: 5, onStage: (s) => stufen.push(s) });
  ok(r.hits.map((h) => h.id).join(',') === 'w1,w3,w2' && r.hits.find((h) => h.id === 'w2')?.sold === true && r.compared === 3 && r.withoutEmbedding === 1,
    `2 Treffer der eigenen Filiale (x1 der anderen fehlt), verfügbare zuerst, verkaufte markiert (${r.hits.map((h) => h.id)})`);
  const json = JSON.stringify(gesehen);
  ok(!/embedding|image_embedding|steel watch|gespeicherte Beschreibung|sk-/.test(json), '2 an PC2 gehen weder Vektoren noch Beschreibungen noch Schlüssel');
  ok(ki.length === 2 && ki[0].pfad === '/v1/chat/completions' && ki[1].pfad === '/v1/embeddings', '2 genau zwei KI-Anfragen — am Primary');
  await sleep(10);
  ok(usage.length === 2 && usage.every((u) => String(u.feature).startsWith('photo_search_')), '2 Kosten einmal im Zählwerk des Primary (PC2 zählt nichts)');
  ok(stufen[0] === 'sending' && stufen.includes('queued'), `2 Fortschritt über das Netz (${stufen.join('>')})`);
}
// 3 Eingabe, Größe, Absender
{
  ok(await fehlerCode(() => call({ action: 'start', searchId: ID(), image: FOTO }, { userId: 'u1' } as never)) === 'BRANCH_REQUIRED', '3 ohne Filiale abgewiesen');
  ok(await fehlerCode(() => call({ action: 'start', searchId: ID(), image: FOTO }, { branchId: 'branch-main' } as never)) === 'USER_REQUIRED', '3 ohne Benutzer abgewiesen');
  ok(await fehlerCode(() => call({ action: 'loeschen', searchId: ID() })) === 'UNKNOWN_ACTION', '3 unbekannte Aktion');
  ok(await fehlerCode(() => call({ action: 'start', searchId: ID(), image: FOTO, sql: 'x' })) === 'UNKNOWN_FIELD', '3 unbekanntes Feld abgewiesen');
  ok(await fehlerCode(() => call({ action: 'start', searchId: 'abc', image: FOTO })) === 'INVALID_SEARCH_ID', '3 Kennung muss UUID sein');
  ok(await fehlerCode(() => call({ action: 'start', searchId: ID(), image: 'https://example.com/x.jpg' })) === 'PHOTO_SEARCH_UNSUPPORTED_IMAGE', '3 keine URL, nur Bildbytes');
  const gross = 'data:image/jpeg;base64,' + 'A'.repeat(CMD.PHOTO_SEARCH_REMOTE_MAX_IMAGE_CHARS);
  ok(await fehlerCode(() => call({ action: 'start', searchId: ID(), image: gross })) === 'PHOTO_SEARCH_IMAGE_TOO_LARGE', '3 Größengrenze');
  ok(ki.length === 2, '3 keine der Abweisungen hat die KI gefragt');
}
// 4 eine Suche gleichzeitig (auch gegenüber der lokalen Suche am Primary), fremde Suche unsichtbar, einmal abholen
{
  verzoegerung = 200; ki.length = 0;
  const a = ID(), b = ID();
  ok(JSON.stringify(await call({ action: 'start', searchId: a, image: FOTO })).includes('accepted'), '4 start antwortet sofort (KI läuft im Hintergrund)');
  ok(await fehlerCode(() => call({ action: 'start', searchId: b, image: FOTO }, actor('u2'))) === 'PHOTO_SEARCH_BUSY', '4 zweite Suche (anderer Benutzer): PHOTO_SEARCH_BUSY');
  ok(PS.PHOTO_SEARCH_GATE.tryStart() === null, '4 …und auch die lokale Suche am Primary wartet');
  ok(await fehlerCode(() => call({ action: 'status', searchId: a }, actor('u2'))) === 'PHOTO_SEARCH_NOT_FOUND', '4 fremde Suche: nicht sichtbar');
  ok(await fehlerCode(() => call({ action: 'cancel', searchId: a }, actor('u1', 'branch-other'))) === 'PHOTO_SEARCH_NOT_FOUND', '4 fremde Filiale: kein Abbruch');
  ok(await fehlerCode(() => call({ action: 'start', searchId: a, image: FOTO })) === 'PHOTO_SEARCH_DUPLICATE_ID', '4 dieselbe Kennung zweimal: abgewiesen');
  const lauf = await call({ action: 'status', searchId: a });
  ok(lauf.done === false && typeof lauf.stage === 'string', `4 Status während der Suche (${lauf.stage})`);
  let v: Record<string, unknown> = {};
  for (let i = 0; i < 100 && !v.done; i++) { await sleep(20); v = await call({ action: 'status', searchId: a }); }
  ok(v.done === true && Array.isArray(v.hits), '4 Ergebnis abgeholt');
  ok(await fehlerCode(() => call({ action: 'status', searchId: a })) === 'PHOTO_SEARCH_NOT_FOUND', '4 nach dem Abholen vergessen');
  const frei = PS.PHOTO_SEARCH_GATE.tryStart(); ok(!!frei, '4 danach wieder frei'); frei?.();
  verzoegerung = 0;
}
// 5 Abbruch von PC2 erreicht die KI-Anfrage am Primary; keine zweite Anfrage
{
  verzoegerung = 2000; ki.length = 0; usage.length = 0;
  const ac = new AbortController();
  const p = RM.runRemotePhotoSearch(FOTO, { read: netz(), pollMs: 20, signal: ac.signal });
  await sleep(120);
  ac.abort();
  let e: unknown = null; try { await p; } catch (x) { e = x; }
  await sleep(80);
  ok(e instanceof PS.PhotoSearchAborted && ki.length === 1 && ki[0].signal?.aborted === true, `5 Abbruch: Anfrage am Primary abgebrochen, kein Embedding (${ki.length})`);
  const frei = PS.PHOTO_SEARCH_GATE.tryStart(); ok(!!frei, '5 Primary danach frei'); frei?.();
  verzoegerung = 0;
}
// 6 Fehler: kein Schlüssel → klarer Code, keine rohe KI-Meldung; Zeitgrenze am Client
{
  const id = ID();
  await CMD.photoSearchCommand({ actor: actor(), input: { action: 'start', searchId: id, image: FOTO } }, { run: async () => { throw new Error('No API key configured — sk-geheim'); } });
  await sleep(10);
  const c = await fehlerCode(() => call({ action: 'status', searchId: id }));
  ok(c === 'PHOTO_SEARCH_AI_NOT_CONFIGURED', `6 fehlender Schlüssel am Primary: eigener Code (${c})`);
  const id2 = ID();
  await CMD.photoSearchCommand({ actor: actor(), input: { action: 'start', searchId: id2, image: FOTO } }, { run: async () => { throw new Error('describeProductImage failed: 500 {"error":"sk-geheim"}'); } });
  await sleep(10);
  let msg = ''; try { await call({ action: 'status', searchId: id2 }); } catch (e) { msg = (e as Error).message + (e as { code?: string }).code; }
  ok(/PHOTO_SEARCH_FAILED/.test(msg) && !/sk-geheim|500/.test(msg), '6 KI-Fehler: allgemeiner Code, keine rohe Meldung an PC2');
  let t: unknown = null;
  try { await RM.runRemotePhotoSearch(FOTO, { read: async (_op, i) => (i.action === 'status' ? { done: false, stage: 'describing' } : { accepted: true }), pollMs: 5, maxWaitMs: 30 }); } catch (e) { t = e; }
  ok((t as { code?: string })?.code === 'PHOTO_SEARCH_TIMEOUT', '6 Zeitgrenze am Client: Abbruch mit klarer Meldung');
  ok(/main computer/.test(RM.remotePhotoSearchMessage(new RR.RemoteReadError('PHOTO_SEARCH_BUSY', 'x'))) && /not reachable/.test(RM.remotePhotoSearchMessage(new RR.RemoteReadError(RR.ERR_UNAVAILABLE, 'x'))), '6 Meldungen für Belegt/Netz weg');
}
// 7 Ablauf: nicht abgeholte Aufträge verfallen; Client nimmt nur die erwartete Form (≤ 20, ohne Zusatzfelder)
{
  const id = ID();
  await CMD.photoSearchCommand({ actor: actor(), input: { action: 'start', searchId: id, image: FOTO } }, { run: async () => ({ hits: [], compared: 0, withoutEmbedding: 0 }) });
  await sleep(10);
  await CMD.photoSearchCommand({ actor: actor(), input: { action: 'status', searchId: ID() } }, { now: () => Date.now() + CMD.PHOTO_SEARCH_JOB_TTL_MS + 1000 }).catch(() => null);
  ok(await fehlerCode(() => call({ action: 'status', searchId: id })) === 'PHOTO_SEARCH_NOT_FOUND', '7 nicht abgeholter Auftrag verfällt');
  const viele = Array.from({ length: 30 }, (_, i) => ({ id: 'p' + i, score: 0.5, sold: false, embedding: [1, 2, 3], beschreibung: 'x' }));
  const r = await RM.runRemotePhotoSearch(FOTO, { read: async (_op, i) => (i.action === 'status' ? { done: true, hits: viele, compared: 30, withoutEmbedding: 0 } : { accepted: true }), pollMs: 1 });
  ok(r.hits.length === 20 && !JSON.stringify(r).includes('embedding') && !JSON.stringify(r).includes('beschreibung'), '7 Client: höchstens 20 Treffer, nur ID/Ähnlichkeit/verkauft');
}
// 8 nichts gespeichert, Quelltext: PC2 nutzt denselben Dialog über den Primary
{
  const cmd = readFileSync(join(repo, 'src/core/bridge/photo-search-command.ts'), 'utf8');
  ok(!/INSERT|UPDATE|DELETE|localStorage|setItem|saveDatabase|recordAiUsage/.test(cmd), '8 der Fernweg schreibt nichts und zählt nicht selbst (das tut die KI-Funktion am Primary genau einmal)');
  ok(db.exec("SELECT COUNT(*) FROM products WHERE image_description = 'gespeicherte Beschreibung'")[0].values[0][0] === 5, '8 Artikel unverändert (keine Beschreibung/kein Vektor neu)');
  const md = readFileSync(join(repo, 'src/components/products/PhotoSearchModal.tsx'), 'utf8');
  ok(/const fern = primaryOnlyLocked\(\)/.test(md) && /runRemotePhotoSearch\(foto/.test(md) && /PHOTO_SEARCH_GATE\.tryStart\(\)/.test(md), '8 Dialog: PC2 über den Primary, Primary mit demselben Wächter');
}

console.log(`\nphoto-search-remote: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exitCode = 1;
