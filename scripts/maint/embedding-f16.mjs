// ════════════════════════════════════════════════════════════════════════════
// AI-OPT Phase 2 (v0.8.117) — KI-Embeddings in `products.image_embedding` von JSON-Text auf Float16-BLOB umstellen.
//
//   pruefen    --db <lataif.db>                       Zählung je Format, Bytes (nur lesen)
//   umstellen  --db <lataif.db> --bestaetigen <name>   JSON → Float16 (immer mit Verdichten)
//   zurueck    --db <lataif.db> --bestaetigen <name>   Float16 → JSON (Rückweg für v0.8.116 ohne Sicherung)
//   [--produktiv-freigabe]                            nötig für E:\LATAIF\Data (prüft dann zusätzlich: keine lataif.exe läuft)
//
// DATEISICHERHEIT — die Datenbankdatei wird NIE an Ort und Stelle verändert:
//   1. Arbeitskopie `<db>.f16-arbeit` (frisch kopiert, alte Reste werden verworfen)
//   2. Umstellung in EINER Transaktion auf der Kopie (synchronous=FULL, Rollback-Journal), danach VACUUM
//   3. Prüfung der Kopie: integrity_check; jede andere Spalte/Tabelle unverändert; jeder Vektor wertgleich (≤ 1e-3,
//      gemessen 0); Formatzählung stimmt
//   4. Kopie auf die Platte zwingen (fsync)
//   5. Original byte-gleich nach `<db>.vor-f16-<zeit>` kopieren (fsync) — bleibt liegen
//   6. atomarer Tausch: rename(Arbeitskopie → <db>) — ersetzt in EINEM Schritt (gleiches Laufwerk)
// Bricht der Vorgang irgendwo ab (Absturz, Strom, Schreibfehler), liegt unter <db> entweder die alte oder die neue
// vollständige Datei — nie eine halbe. Ein Rest `.f16-arbeit` wird beim nächsten Lauf verworfen.
// Nur die eine Spalte ändert sich: kein updated_at, kein Änderungsprotokoll, kein Audit. Keine KI-Anfrage (das Werkzeug
// kennt keinen Schlüssel und keine Netzadresse); die App findet danach jedes Embedding gültig vor und rechnet nichts nach.
// Test-Schalter (nur Proben): LATAIF_F16_ABBRUCH_NACH=<n> (Fehler in der Transaktion nach n Zeilen),
// LATAIF_F16_ABSTURZ=<stufe> mit stufe ∈ umgestellt | geprueft | gesichert (harter Prozessabbruch an dieser Stelle).
// ════════════════════════════════════════════════════════════════════════════
import { DatabaseSync } from 'node:sqlite';
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { decodeEmbedding, encodeEmbedding, embeddingFormat } from '../../src/core/ai/embedding-codec.ts';
import { wartungBeginnen } from './datenordner-sperre.mjs';

export const WERKZEUG_VERSION = 'embedding-f16 2 (LATAIF v0.8.117)';
const args = process.argv.slice(2);
const mode = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const flag = (k) => args.includes(k);
const file = opt('--db') ? resolve(opt('--db')) : null;
const out = (o) => { console.log(JSON.stringify({ werkzeug: WERKZEUG_VERSION, ...o }, null, 1)); };
// P1: die Wartungssperre (falls genommen) fällt bei jedem geordneten Abbruch weg — die Datenbank ist dann immer die
// alte oder die neue vollständige Datei. Ein harter Absturz lässt sie liegen; der nächste Lauf übernimmt sie (verwaist).
let sperre = null;
const fail = (m, extra = {}) => { try { sperre?.beenden(); } catch { /* */ } out({ ok: false, abbruch: m, ...extra }); process.exit(1); };
const absturz = (stufe) => { if (process.env.LATAIF_F16_ABSTURZ === stufe) process.exit(9); };

if (!['pruefen', 'umstellen', 'zurueck'].includes(mode)) fail('Modus: pruefen | umstellen | zurueck');
if (!file || !existsSync(file)) fail('--db fehlt oder Datei nicht da');
const produktiv = /^[a-z]:[\\/]lataif[\\/]data([\\/]|$)/i.test(file);
if (produktiv && !flag('--produktiv-freigabe')) fail('Produktionsordner ohne --produktiv-freigabe verweigert');
for (const n of ['-wal', '-journal']) if (existsSync(file + n)) fail(`${basename(file)}${n} vorhanden — App läuft oder ist nicht sauber beendet`);
if (produktiv) {
  let laeuft = '';
  try { laeuft = execFileSync('tasklist', ['/FI', 'IMAGENAME eq lataif.exe', '/NH'], { encoding: 'utf8' }); } catch { fail('Prozessliste nicht lesbar — Abbruch'); }
  if (/lataif\.exe/i.test(laeuft)) fail('lataif.exe läuft — App vollständig schließen');
}

function zaehlen(db) {
  const z = { f16: 0, json: 0, missing: 0, invalid: 0, bytes: 0, zeilen: 0 };
  for (const r of db.prepare('SELECT image_embedding AS e FROM products').all()) {
    z.zeilen++; z[embeddingFormat(r.e)]++;
    if (r.e != null) z.bytes += typeof r.e === 'string' ? Buffer.byteLength(r.e) : r.e.length;
  }
  return z;
}
/** Fingerabdruck aller Tabellen; bei products ohne die Embedding-Spalte. */
function fingerabdruck(db) {
  const tabs = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const h = createHash('sha256');
  for (const t of tabs) {
    const cols = db.prepare(`PRAGMA table_info("${t}")`).all();
    const sel = cols.filter((c) => !(t === 'products' && c.name === 'image_embedding')).map((c) => `"${c.name}"`);
    const key = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => `"${c.name}"`);
    const order = key.length ? key.join(',') : sel.join(',');
    h.update(t);
    for (const r of db.prepare(`SELECT ${sel.join(',')} FROM "${t}" ORDER BY ${order}`).all()) {
      h.update(JSON.stringify(r, (k, v) => (v instanceof Uint8Array ? 'b:' + Buffer.from(v).toString('base64') : v)));
    }
  }
  return h.digest('hex');
}
const fsyncDatei = (p) => { const fd = openSync(p, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); } };

// ── pruefen ──
if (mode === 'pruefen') {
  const db = new DatabaseSync(file, { readOnly: true });
  const z = zaehlen(db); db.close();
  out({ ok: true, modus: mode, datei: basename(file), bytesDatei: statSync(file).size, ...z });
  process.exit(0);
}
if (opt('--bestaetigen') !== basename(file)) fail(`--bestaetigen ${basename(file)} fehlt`);

// ── 0 Wartungssperre im Datenordner der Datei: erst sperren, dann prüfen, dass keine App ihn hält ──
try {
  sperre = wartungBeginnen(dirname(file), { werkzeug: 'embedding-f16', stand: mode, datei: basename(file) },
    { uebernehmen: (alt) => alt?.werkzeug === 'embedding-f16' });
} catch (e) { fail(String(e?.message || e)); }

// ── 1 Arbeitskopie ──
const arbeit = file + '.f16-arbeit';
for (const rest of [arbeit, arbeit + '-journal', arbeit + '-wal']) if (existsSync(rest)) rmSync(rest, { force: true });
const shaOriginal = createHash('sha256').update(readFileSync(file)).digest('hex');
copyFileSync(file, arbeit);
const bytesVor = statSync(file).size;
const orig = new DatabaseSync(file, { readOnly: true });
const vorher = zaehlen(orig);
const abdruckVor = fingerabdruck(orig);
const vecVor = new Map(orig.prepare('SELECT id, image_embedding AS e FROM products').all().map((r) => [r.id, decodeEmbedding(r.e)]));
orig.close();

// ── 2 Umstellung in einer Transaktion auf der Kopie, danach verdichten ──
const abbruchNach = Number(process.env.LATAIF_F16_ABBRUCH_NACH || 0);
let geaendert = 0, maxFehler = 0;
const t0 = Date.now();
const db = new DatabaseSync(arbeit);
db.exec('PRAGMA journal_mode = DELETE');
db.exec('PRAGMA synchronous = FULL');
db.exec('BEGIN IMMEDIATE');
try {
  const upd = db.prepare('UPDATE products SET image_embedding = ? WHERE id = ? AND image_embedding = ?');
  for (const r of db.prepare('SELECT id, image_embedding AS e FROM products WHERE image_embedding IS NOT NULL').all()) {
    const f = embeddingFormat(r.e);
    if (mode === 'umstellen' && f !== 'json') continue;      // schon Float16, fehlend oder beschädigt: unberührt
    if (mode === 'zurueck' && f !== 'f16') continue;
    const vec = decodeEmbedding(r.e);
    const neu = mode === 'umstellen' ? encodeEmbedding(vec) : JSON.stringify(vec);
    const zurueckGelesen = decodeEmbedding(neu);
    if (!zurueckGelesen || zurueckGelesen.length !== vec.length) throw new Error('PRUEFUNG_LAENGE ' + r.id);
    for (let i = 0; i < vec.length; i++) { const d = Math.abs(zurueckGelesen[i] - vec[i]); if (d > maxFehler) maxFehler = d; if (d > 1e-3) throw new Error('PRUEFUNG_WERT ' + r.id); }
    if (Number(upd.run(neu, r.id, r.e).changes) !== 1) throw new Error('ZEILE_GEAENDERT ' + r.id);
    geaendert++;
    if (abbruchNach && geaendert >= abbruchNach) throw new Error('ABBRUCHPROBE');
  }
  db.exec('COMMIT');
} catch (e) {
  try { db.exec('ROLLBACK'); } catch { /* schon zu */ }
  db.close();
  rmSync(arbeit, { force: true }); rmSync(arbeit + '-journal', { force: true });
  fail(String(e?.message || e), { zurueckgerollt: true, originalUnveraendert: true, vorher });
}
db.exec('VACUUM');
absturz('umgestellt');

// ── 3 Prüfung der Kopie ──
const integ = Object.values(db.prepare('PRAGMA integrity_check').get())[0];
const nachher = zaehlen(db);
const abdruckNach = fingerabdruck(db);
let vektorFehler = 0;
for (const r of db.prepare('SELECT id, image_embedding AS e FROM products').all()) {
  const a = vecVor.get(r.id), b = decodeEmbedding(r.e);
  if (!a && !b) continue;
  if (!a || !b || a.length !== b.length || a.some((x, i) => Math.abs(x - b[i]) > 1e-3)) vektorFehler++;
}
db.close();
const zaehlungStimmt = mode === 'umstellen'
  ? nachher.f16 === vorher.f16 + vorher.json && nachher.json === 0 && nachher.missing === vorher.missing && nachher.invalid === vorher.invalid
  : nachher.json === vorher.json + vorher.f16 && nachher.f16 === 0 && nachher.missing === vorher.missing && nachher.invalid === vorher.invalid;
if (integ !== 'ok' || abdruckNach !== abdruckVor || vektorFehler !== 0 || !zaehlungStimmt) {
  rmSync(arbeit, { force: true });
  fail('PRUEFUNG_DER_KOPIE', { integritaet: integ, andereDatenGleich: abdruckNach === abdruckVor, vektorFehler, zaehlungStimmt, originalUnveraendert: true });
}
absturz('geprueft');

// ── 4–6 auf die Platte, Original sichern, atomar tauschen ──
fsyncDatei(arbeit);
const stempel = new Date().toISOString().replace(/[:.]/g, '-');
const sicherung = `${file}.vor-f16-${stempel}`;
copyFileSync(file, sicherung);
fsyncDatei(sicherung);
const shaSicherung = createHash('sha256').update(readFileSync(sicherung)).digest('hex');
if (shaSicherung !== shaOriginal) { rmSync(arbeit, { force: true }); fail('SICHERUNGSKOPIE_WEICHT_AB', { originalUnveraendert: true }); }
absturz('gesichert');
renameSync(arbeit, file);
try { const fd = openSync(dirname(file), 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* Windows: Ordner-fsync nicht möglich; rename ist dort atomar */ }
sperre.beenden(); sperre = null;
out({
  ok: true, modus: mode, datei: basename(file), geaendert, maxAbweichung: maxFehler, ms: Date.now() - t0,
  integritaet: integ, andereDatenGleich: true, vektorenGleich: true, vorher, nachher,
  bytesDateiVorher: bytesVor, bytesDateiNachher: statSync(file).size, sicherungDesOriginals: basename(sicherung),
  sha256Original: shaOriginal, sha256Neu: createHash('sha256').update(readFileSync(file)).digest('hex'),
});
