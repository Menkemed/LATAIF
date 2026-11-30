// ════════════════════════════════════════════════════════════════════════════
// AI-OPT Phase 2 — KI-Embeddings in `products.image_embedding` von JSON-Text auf Float16-BLOB umstellen.
//
// Nur bei GESCHLOSSENER App (kein -wal/-journal neben der Datei). Nur die eine Spalte wird geändert —
// keine andere Spalte, kein updated_at, kein Änderungsprotokoll, kein Audit (das Embedding ist abgeleitete,
// rein lokale KI-Data und reist ohnehin nie im Abgleich mit).
//
//   pruefen    --db <lataif.db>                       Zählung je Format, Bytes (nur lesen)
//   umstellen  --db <lataif.db> --bestaetigen <name>   JSON → Float16, EINE Transaktion, wiederholbar
//              [--verdichten]                         danach VACUUM (gibt freie Seiten zurück; Größe messbar)
//   zurueck    --db <lataif.db> --bestaetigen <name>   Float16 → JSON (für einen Rückweg auf v0.8.116 ohne Sicherung)
//
// <name> = Dateiname der Datenbank (Schutz gegen Verwechseln). Der Produktionsordner E:\LATAIF\Data wird ohne
// --produktiv-freigabe verweigert (diese Phase: nur Kopien).
// Jede umgestellte Zeile wird vor dem Schreiben geprüft (dekodiert ≈ Original, max. Abweichung ≤ 1e-3) und nur
// geschrieben, wenn der alte Wert noch genau so dasteht. Ein Fehler beendet ohne Änderung (ROLLBACK).
// Test-Schalter: LATAIF_F16_ABBRUCH_NACH=<n> wirft nach n Zeilen (Abbruchprobe).
// ════════════════════════════════════════════════════════════════════════════
import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { decodeEmbedding, encodeEmbedding, embeddingFormat } from '../../src/core/ai/embedding-codec.ts';

const args = process.argv.slice(2);
const mode = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const flag = (k) => args.includes(k);
const file = opt('--db') ? resolve(opt('--db')) : null;
const out = (o) => { console.log(JSON.stringify(o, null, 1)); };
const fail = (m) => { out({ ok: false, abbruch: m }); process.exit(1); };

if (!['pruefen', 'umstellen', 'zurueck'].includes(mode)) fail('Modus: pruefen | umstellen | zurueck');
if (!file || !existsSync(file)) fail('--db fehlt oder Datei nicht da');
if (/^e:[\\/]lataif[\\/]data/i.test(file) && !flag('--produktiv-freigabe')) fail('Produktionsordner ohne --produktiv-freigabe verweigert');
for (const n of ['-wal', '-journal']) if (existsSync(file + n)) fail(`${basename(file)}${n} vorhanden — App läuft oder ist nicht sauber beendet`);

function zaehlen(db) {
  const z = { f16: 0, json: 0, missing: 0, invalid: 0, bytes: 0, zeilen: 0 };
  for (const r of db.prepare('SELECT image_embedding AS e FROM products').all()) {
    z.zeilen++;
    const f = embeddingFormat(r.e);
    z[f]++;
    if (r.e != null) z.bytes += typeof r.e === 'string' ? Buffer.byteLength(r.e) : r.e.length;
  }
  return z;
}

const lesend = mode === 'pruefen';
const db = new DatabaseSync(file, lesend ? { readOnly: true } : {});
const vorher = zaehlen(db);
if (lesend) { out({ ok: true, modus: mode, datei: basename(file), bytesDatei: statSync(file).size, ...vorher }); process.exit(0); }
if (opt('--bestaetigen') !== basename(file)) fail(`--bestaetigen ${basename(file)} fehlt`);

const abbruchNach = Number(process.env.LATAIF_F16_ABBRUCH_NACH || 0);
const bytesVor = statSync(file).size;
let geaendert = 0, maxFehler = 0;
const t0 = Date.now();
db.exec('BEGIN IMMEDIATE');
try {
  const upd = db.prepare('UPDATE products SET image_embedding = ? WHERE id = ? AND image_embedding = ?');
  const rows = db.prepare('SELECT id, image_embedding AS e FROM products WHERE image_embedding IS NOT NULL').all();
  for (const r of rows) {
    const f = embeddingFormat(r.e);
    if (mode === 'umstellen' && f !== 'json') continue;      // schon Float16, fehlend oder beschädigt: unberührt
    if (mode === 'zurueck' && f !== 'f16') continue;
    const vec = decodeEmbedding(r.e);
    let neu;
    if (mode === 'umstellen') {
      neu = encodeEmbedding(vec);
      const zurueckGelesen = decodeEmbedding(neu);
      if (!zurueckGelesen || zurueckGelesen.length !== vec.length) throw new Error('PRUEFUNG_LAENGE ' + r.id);
      for (let i = 0; i < vec.length; i++) { const d = Math.abs(zurueckGelesen[i] - vec[i]); if (d > maxFehler) maxFehler = d; if (d > 1e-3) throw new Error('PRUEFUNG_WERT ' + r.id); }
    } else {
      neu = JSON.stringify(vec);
    }
    const res = upd.run(neu, r.id, r.e);
    if (Number(res.changes) !== 1) throw new Error('ZEILE_GEAENDERT ' + r.id);
    geaendert++;
    if (abbruchNach && geaendert >= abbruchNach) throw new Error('ABBRUCHPROBE');
  }
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  const nachher = zaehlen(db);
  db.close();
  out({ ok: false, modus: mode, abbruch: String(e?.message || e), zurueckgerollt: true, vorher, nachher });
  process.exit(1);
}
const integ = db.prepare('PRAGMA integrity_check').get();
let bytesNach = statSync(file).size;
if (flag('--verdichten')) { db.exec('VACUUM'); bytesNach = statSync(file).size; }
const nachher = zaehlen(db);
db.close();
out({ ok: true, modus: mode, datei: basename(file), geaendert, maxAbweichung: maxFehler, ms: Date.now() - t0,
  integritaet: Object.values(integ)[0], vorher, nachher, bytesDateiVorher: bytesVor, bytesDateiNachher: bytesNach, verdichtet: flag('--verdichten') });
