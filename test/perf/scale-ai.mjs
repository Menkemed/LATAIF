// ════════════════════════════════════════════════════════════════════════════
// P2 (01.12.2026) — Skalierungs-Baseline nach Float16 im App-Laufzeitsystem sql.js (WASM, wie die WebView).
//
//   node test/perf/scale-ai.mjs [--quelle <lataif.db>] [--groessen 500,5000,10000,50000] [--baseline]
//
// --quelle: eine Datenbank, von der NUR eine Kopie im Temp-Ordner geöffnet wird (Produktionskopie). Ohne Angabe
// wird E:\LATAIF\Data\lataif.db kopiert, falls vorhanden. Die Quelle wird nie geöffnet oder verändert.
// Je Größe ein eigener Kindprozess (saubere RAM-Zahlen). Synthetisch = die Kopie, deren Artikel (mit Float16-
// Embedding, leicht verrauscht, neue id/SKU) bis zur Zielgröße vervielfältigt werden — alle anderen Tabellen echt.
// Gemessen: Laden (Datei → sql.js), Artikel einlesen (+ Vektoren dekodieren), Speichern (export), RAM, Textsuche
// (im Speicher, wie die Collection), SQL-Suche, Collections-Seite, KI-Ähnlichkeitssuche (Top-10), Duplikat-Scan
// Stufe 1 (Paare/Zeit; über 5.000 hochgerechnet), Netzvolumen (Artikelliste an PC2 ohne Vektor, ein Changelog-
// Eintrag). KEINE KI-Anfrage.
// ════════════════════════════════════════════════════════════════════════════
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const reps = (n) => (n >= 50000 ? 3 : n >= 10000 ? 5 : 7);
const p50 = (a) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.floor(s.length / 2)] * 10) / 10; };
const t = (f) => { const t0 = performance.now(); const r = f(); return [performance.now() - t0, r]; };
const MB = (b) => Math.round(b / 1048576 * 10) / 10;

if (process.argv[2] === '--kind') {
  // ── Kindprozess: eine Größe messen ──
  const [, , , dbPath, zielN] = process.argv;
  // Endungslose relative Importe (ai-service.ts) wie in test/ai-opt/photo-ai.test.ts auflösen; Tauri gestubbt.
  const { registerHooks } = await import('node:module');
  registerHooks({ resolve(spec, ctx, next) {
    if (spec === '@tauri-apps/api/core') return { url: pathToFileURL(join(repo, 'test/bridge/_tauri-shim.ts')).href, shortCircuit: true };
    if (spec.startsWith('@/')) { const q = join(repo, 'src', spec.slice(2)); return { url: pathToFileURL(existsSync(q) ? q : (existsSync(q + '.ts') ? q + '.ts' : q + '.tsx')).href, shortCircuit: true }; }
    if (spec.startsWith('.') && ctx.parentURL) { const q = resolve(dirname(fileURLToPath(ctx.parentURL)), spec); if (!existsSync(q) && existsSync(q + '.ts')) return { url: pathToFileURL(q + '.ts').href, shortCircuit: true }; }
    return next(spec, ctx);
  } });
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = { localStorage: globalThis.localStorage };
  const require = createRequire(join(repo, 'package.json'));
  const initSqlJs = require('sql.js');
  const C = await import(pathToFileURL(join(repo, 'src/core/ai/embedding-codec.ts')).href);
  const AI = await import(pathToFileURL(join(repo, 'src/core/ai/ai-service.ts')).href);
  const CP = await import(pathToFileURL(join(repo, 'src/core/sync/changelog-payload.ts')).href);
  const SQL = await initSqlJs();
  const N = Number(zielN);
  // a) Zielgröße herstellen (nicht gemessen)
  if (N > 0 && process.argv[5] === 'bauen') {
    const db = new SQL.Database(readFileSync(dbPath));
    const cols = db.exec('PRAGMA table_info(products)')[0].values.map((r) => r[1]);
    const basis = db.exec('SELECT * FROM products')[0];
    const ist = basis.values.length;
    const ix = Object.fromEntries(cols.map((c, i) => [c, i]));
    db.run('BEGIN');
    const st = db.prepare(`INSERT INTO products (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
    let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5;
    for (let k = ist; k < N; k++) {
      const r = [...basis.values[k % ist]];
      r[ix.id] = randomUUID();
      if (ix.sku !== undefined && r[ix.sku]) r[ix.sku] = `${r[ix.sku]}-S${k}`;
      if (ix.image_hash !== undefined) r[ix.image_hash] = null;
      const v = C.decodeEmbedding(r[ix.image_embedding]);
      if (v) r[ix.image_embedding] = C.encodeEmbedding(v.map((x) => x + rnd() * 0.02));
      st.run(r);
    }
    st.free(); db.run('COMMIT');
    writeFileSync(dbPath, Buffer.from(db.export())); db.close();
    if (process.argv[5] === 'bauen') { console.log('GEBAUT'); process.exit(0); }   // RAM sauber: Messen im nächsten Prozess
  }
  global.gc?.();
  const out = { n: 0, dateiMB: MB(statSync(dbPath).size) };
  const rss0 = process.memoryUsage().rss;
  // b) Laden: Datei lesen + sql.js öffnen (wie der App-Start)
  // RAM: nach dem ERSTEN Laden und dem ERSTEN Einlesen (Wiederholungen danach nur für die Zeit)
  { const d0 = new SQL.Database(readFileSync(dbPath)); global.gc?.(); out.ramNachLadenMB = MB(process.memoryUsage().rss - rss0); d0.close(); }
  const lad = []; let db = null;
  for (let i = 0; i < reps(N); i++) { db?.close(); const [ms, d] = t(() => new SQL.Database(readFileSync(dbPath))); lad.push(ms); db = d; }
  out.ladenMs = p50(lad);
  // c) Artikel einlesen (SELECT * + JSON-Attribute + Vektor dekodieren — die teuren Schritte von rowToProduct)
  let produkte = [];
  const ein = [];
  for (let i = 0; i < reps(N); i++) {
    const [ms, p] = t(() => {
      const r = db.exec('SELECT * FROM products')[0];
      const cols = r.columns;
      return r.values.map((v) => { const o = {}; cols.forEach((c, j) => { o[c] = v[j]; });
        let attributes = {}; try { attributes = JSON.parse(o.attributes || '{}'); } catch { /* */ }
        return { id: o.id, brand: o.brand, name: o.name, sku: o.sku, condition: o.condition, categoryId: o.category_id, attributes, createdAt: o.created_at,
          imageEmbedding: C.decodeEmbedding(o.image_embedding) ?? undefined }; });
    });
    ein.push(ms); produkte = p;
    if (i === 0) { global.gc?.(); out.ramNachEinlesenMB = MB(process.memoryUsage().rss - rss0); }
  }
  out.n = produkte.length; out.einlesenMs = p50(ein);
  global.gc?.();
  out.ramEndeMB = MB(process.memoryUsage().rss - rss0);
  // d) Speichern (Gesamtexport wie jedes Speichern der App)
  const sp = []; let bytes = 0;
  for (let i = 0; i < reps(N); i++) { const [ms, b] = t(() => db.export()); sp.push(ms); bytes = b.length; }
  out.speichernMs = p50(sp); out.exportMB = MB(bytes);
  // e) Textsuche im Speicher (Haystack Marke/Name/SKU/Zustand/Attributwerte, Teilwort) + Collections-Seite
  const hay = produkte.map((p) => [p.brand, p.name, p.sku, p.condition, ...Object.values(p.attributes || {}).filter((x) => typeof x !== 'object')].map((x) => String(x ?? '').toLowerCase()).join(' '));
  const suche = []; let treffer = 0;
  for (let i = 0; i < 7; i++) { const [ms, r] = t(() => produkte.filter((p, j) => hay[j].includes('rolex') || hay[j].includes('18k'))); suche.push(ms); treffer = r.length; }
  out.textsucheMs = p50(suche); out.textsucheTreffer = treffer;
  const sq = [];
  for (let i = 0; i < 7; i++) sq.push(t(() => db.exec("SELECT id FROM products WHERE lower(brand) LIKE '%rolex%' OR lower(name) LIKE '%rolex%' OR lower(sku) LIKE '%rolex%' ORDER BY created_at DESC LIMIT 50"))[0]);
  out.sqlSucheMs = p50(sq);
  const col = [];
  for (let i = 0; i < 7; i++) col.push(t(() => { const g = new Map(); for (const p of produkte) g.set(p.categoryId, (g.get(p.categoryId) || 0) + 1); return [...produkte].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 60); })[0]);
  out.collectionsSeiteMs = p50(col);
  // f) KI-Ähnlichkeitssuche: ein Vektor gegen alle (Top-10)
  const mitV = produkte.filter((p) => p.imageEmbedding);
  out.mitVektor = mitV.length;
  const q = mitV[0]?.imageEmbedding;
  const sim = [];
  for (let i = 0; i < 7 && q; i++) sim.push(t(() => mitV.map((p) => [p.id, AI.cosineSimilarity(q, p.imageEmbedding)]).sort((a, b) => b[1] - a[1]).slice(0, 10))[0]);
  out.aehnlichTop10Ms = q ? p50(sim) : null;
  // g) Duplikat-Scan Stufe 1 (gleiche Kategorie, Kosinus ≥ 0,75) — direkt bis 5.000, darüber hochgerechnet
  const jeKat = new Map(); for (const p of mitV) jeKat.set(p.categoryId, (jeKat.get(p.categoryId) || 0) + 1);
  const paare = [...jeKat.values()].reduce((s, k) => s + k * (k - 1) / 2, 0);
  out.scanPaare = paare;
  if (mitV.length <= 5200) {
    const [ms, kand] = t(() => { let k = 0; for (let i = 0; i < mitV.length; i++) for (let j = i + 1; j < mitV.length; j++) {
      if (mitV[i].categoryId !== mitV[j].categoryId) continue; if (AI.cosineSimilarity(mitV[i].imageEmbedding, mitV[j].imageEmbedding) >= 0.75) k++; } return k; });
    out.scanStufe1Ms = Math.round(ms); out.scanKandidaten = kand; out.scanNsJePaar = Math.round(ms * 1e6 / Math.max(1, paare));
  } else out.scanStufe1Ms = null;
  // h) Netzvolumen: Artikelliste an PC2 (store.products.get ohne Vektor) + ein Changelog-Eintrag (ohne Vektor)
  const roh = db.exec('SELECT * FROM products')[0];
  const zeilen = roh.values.map((v) => Object.fromEntries(roh.columns.map((c, j) => [c, v[j]])));
  // zeilenweise summiert (bei 50.000 wäre ein einzelner String > 512 MB)
  let ohne = 2, mit = 2;
  for (const r of zeilen) {
    const { image_embedding, ...rest } = r;
    ohne += Buffer.byteLength(JSON.stringify(rest)) + 1;
    mit += Buffer.byteLength(JSON.stringify({ ...rest, image_embedding: image_embedding ? Array.from(C.decodeEmbedding(image_embedding) || []) : null })) + 1;
  }
  out.pc2ListeMB = MB(ohne); out.pc2ListeMitVektorMB = MB(mit);
  const ein1 = zeilen.find((r) => r.image_embedding);
  out.changelogEintragB = ein1 ? Buffer.byteLength(JSON.stringify(CP.changelogPayload('products', ein1))) : null;
  db.close();
  console.log('ERGEBNIS ' + JSON.stringify(out));
  process.exit(0);
}

// ── Orchestrierung ──
const quelleArg = arg('--quelle', existsSync('E:/LATAIF/Data/lataif.db') ? 'E:/LATAIF/Data/lataif.db' : null);
if (!quelleArg) { console.error('keine Quelle'); process.exit(1); }
const groessen = arg('--groessen', '500,5000,10000,50000').split(',').map(Number);
const work = mkdtempSync(join(tmpdir(), 'lataif-scale-'));
const ergebnisse = [];
try {
  const basis = join(work, 'basis.db');
  copyFileSync(quelleArg, basis);   // die Quelle wird nur gelesen (Kopie)
  for (const g of [0, ...groessen]) {
    const f = join(work, `n${g}.db`);
    copyFileSync(basis, f);
    if (g > 0) {
      const b = spawnSync(process.execPath, ['--max-old-space-size=8192', fileURLToPath(import.meta.url), '--kind', f, String(g), 'bauen'], { encoding: 'utf8' });
      if (!/GEBAUT/.test(b.stdout || '')) { console.error(`Bau ${g} fehlgeschlagen:
${b.stderr}`); process.exitCode = 1; continue; }
    }
    const r = spawnSync(process.execPath, ['--expose-gc', '--max-old-space-size=8192', fileURLToPath(import.meta.url), '--kind', f, String(g), 'messen'], { encoding: 'utf8', maxBuffer: 1 << 26 });
    const z = (r.stdout || '').split('\n').find((l) => l.startsWith('ERGEBNIS '));
    if (!z) { console.error(`Größe ${g} fehlgeschlagen:\n${r.stderr}`); process.exitCode = 1; continue; }
    const e = { groesse: g === 0 ? 'produktionskopie' : g, ...JSON.parse(z.slice(9)) };
    ergebnisse.push(e);
    console.log(JSON.stringify(e));
    rmSync(f, { force: true });
  }
} finally { rmSync(work, { recursive: true, force: true }); }
// Hochrechnung Stufe 1 über 5.000 aus der gemessenen Zeit je Paar
const ns = ergebnisse.find((e) => e.scanNsJePaar && e.n >= 4000)?.scanNsJePaar ?? ergebnisse.find((e) => e.scanNsJePaar)?.scanNsJePaar;
for (const e of ergebnisse) if (e.scanStufe1Ms == null && ns) e.scanStufe1MsHochgerechnet = Math.round(e.scanPaare * ns / 1e6);
const outDir = join(repo, 'test', 'perf', 'artifacts'); mkdirSync(outDir, { recursive: true });
const datei = join(outDir, `scale-ai-${Date.now().toString(36)}.json`);
writeFileSync(datei, JSON.stringify({ erstellt: new Date().toISOString(), quelle: 'Kopie', ergebnisse }, null, 1));
console.log('json: ' + datei);
if (process.argv.includes('--baseline')) {
  const { mergeBaselineClass } = await import('./baseline.mjs');
  mergeBaselineClass('sqljs_scale', { buildProfile: 'node-harness', runtime: 'sql.js (WASM) in Node — gleiche Engine wie die App, ohne WebView/IPC',
    erstellt: new Date().toISOString(), note: 'P2 01.12.2026 nach Float16; Einzelwerte p50 je Größe; Stufe-1-Scan über 5.000 hochgerechnet', ergebnisse });
  console.log('baseline class sqljs_scale written');
}
