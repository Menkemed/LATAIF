// ════════════════════════════════════════════════════════════════════════════
// AI-OPT Phase 2 — Float16-Kodierung der Embeddings: Rundung, beide Formate, Beschädigung, Audit/Changelog,
// Umstellungswerkzeug (prüfen, umstellen, wiederholen, Abbruch → ROLLBACK, Rückweg, Produktionsschutz).
// Run: node test/ai-opt/embedding-codec.test.ts
// ════════════════════════════════════════════════════════════════════════════
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import * as C from '../../src/core/ai/embedding-codec.ts';
import { describeEmbedding } from '../../src/core/audit/audit-value.ts';
import { changelogPayload } from '../../src/core/sync/changelog-payload.ts';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const S = (v: unknown) => JSON.stringify(v);

// 1 Rundung: eigene Umrechnung = eingebaute (alle endlichen Halbwerte zurück; 100.000 Zufallswerte hin)
{
  const dv = new DataView(new ArrayBuffer(2));
  let ab = 0;
  for (let h = 0; h < 65536; h++) { if (((h >>> 10) & 31) === 31) continue; dv.setUint16(0, h, true); const a = dv.getFloat16(0, true), b = C.fromHalf(h); if (a !== b && !(a === 0 && b === 0)) ab++; }
  ok(ab === 0, `1 fromHalf = getFloat16 für alle 63.488 endlichen Halbwerte (${ab} Abweichungen)`);
  // Reserve-Rundung (WebView ohne eingebaute Routine) = eingebaute, auch in jedem Gleichstand und an den Grenzen
  let hin = 0, n = 0;
  const pruefe = (v: number) => { n++; dv.setFloat16(0, v, true); if (dv.getUint16(0, true) !== C.toHalf(v)) hin++; };
  for (let i = 0; i < 200000; i++) pruefe((Math.random() - 0.5) * [2e-8, 1e-5, 1e-3, 0.1, 2, 500, 60000][i % 7]);
  for (let h = 0; h < 0x7bff; h++) { const lo = C.fromHalf(h), hi = C.fromHalf(h + 1), mid = (lo + hi) / 2; pruefe(mid); pruefe(-mid); pruefe(lo); pruefe(mid * (1 + Number.EPSILON)); pruefe(mid * (1 - Number.EPSILON)); }
  for (const v of [0, -0, 5.96e-8, 2.98e-8, 2 ** -25, 2 ** -24, 6.103515625e-5, 65504, 65519.99, 1e-300, -65504]) pruefe(v);
  ok(hin === 0, `1 toHalf (Reserve) = eingebaute Rundung für ${n} Werte inkl. aller Gleichstände zwischen zwei Halbwerten (${hin} Abweichungen)`);
  // Kodieren mit der Reserve (eingebaute Routine ausgeblendet) ergibt dieselben Bytes
  const v = Array.from({ length: 1536 }, () => (Math.random() - 0.5) * 0.1);
  const mitNativ = C.encodeEmbedding(v);
  const orig = DataView.prototype.setFloat16;
  (DataView.prototype as unknown as { setFloat16?: unknown }).setFloat16 = undefined;
  let ohneNativ: Uint8Array;
  try { ohneNativ = C.encodeEmbedding(v); } finally { DataView.prototype.setFloat16 = orig; }
  ok(Buffer.compare(Buffer.from(mitNativ), Buffer.from(ohneNativ!)) === 0, '1 Kodieren ohne eingebaute Routine: byte-gleich');
}
// 2 Hin und zurück; Format; Größe
{
  const v = [0.00823974609375, -0.059356689453125, 0.02386474609375, 0, -0.0001220703125];
  const b = C.encodeEmbedding(v);
  ok(b.length === 4 + v.length * 2 && C.isF16Blob(b) && S(C.decodeEmbedding(b)) === S(v), '2 Werte der echten Embeddings (11 Bit) kommen exakt zurück');
  const v1536 = Array.from({ length: 1536 }, () => Math.random() - 0.5);
  const b1536 = C.encodeEmbedding(v1536);
  const d = C.decodeEmbedding(b1536)!;
  const maxErr = Math.max(...v1536.map((x, i) => Math.abs(x - d[i])));
  ok(b1536.length === 3076 && d.length === 1536 && maxErr <= 0.5 / 2048 + 1e-12, `2 1536 Dimensionen = 3.076 Byte; beliebige Werte höchstens eine halbe Stelle Float16 daneben (${maxErr.toExponential(2)})`);
  ok(C.embeddingFormat(b) === 'f16' && C.embeddingFormat(S(v)) === 'json' && C.embeddingFormat(null) === 'missing' && C.embeddingFormat('') === 'missing' && C.embeddingFormat('[]') === 'missing',
    '2 Formate werden sicher erkannt: Float16, JSON (Bestand), fehlend');
  ok(S(C.decodeEmbedding(S(v))) === S(v), '2 der bisherige JSON-Text wird weiter gelesen');
}
// 3 Beschädigt → nie ein Vektor
{
  const gut = C.encodeEmbedding([0.1, 0.2, 0.3]);
  const falscherKopf = gut.slice(); falscherKopf[0] = 0x00;
  const ungerade = new Uint8Array([...gut, 7]);
  const nurKopf = gut.slice(0, 4);
  const nan = gut.slice(); nan[4] = 0x00; nan[5] = 0x7e; // NaN
  const inf = gut.slice(); inf[4] = 0x00; inf[5] = 0x7c; // Inf
  ok([falscherKopf, ungerade, nurKopf, nan, inf].every((x) => C.decodeEmbedding(x) === null) && C.embeddingFormat(falscherKopf) === 'invalid' && C.embeddingFormat(nan) === 'invalid',
    '3 falscher Kopf, ungerade Länge, nur Kopf, NaN, Unendlich → ungültig (wird neu berechnet, nie benutzt)');
  ok(['[1,', '{"a":1}', 'abc', '[1,"x"]', '[1,null]'].every((x) => C.decodeEmbedding(x) === null), '3 kaputter JSON-Text → ungültig');
  let wirft = 0; for (const v of [[], [NaN], [Infinity], [70000]]) { try { C.encodeEmbedding(v); } catch { wirft++; } }
  ok(wirft === 4, '3 leere oder nicht darstellbare Vektoren werden nie gespeichert');
}
// 4 Audit und Änderungsprotokoll tragen nie das BLOB
{
  const v = Array.from({ length: 1536 }, (_, i) => Math.sin(i) / 40);
  const b = C.encodeEmbedding(v);
  const d = describeEmbedding(b);
  ok(!!d && d.dims === 1536 && /^[0-9a-f]{16}$/.test(d.digest), `4 Audit: Float16-BLOB → Beschreibung (Dimension + Fingerabdruck), nie Bytes (${S(d)})`);
  const p = changelogPayload('products', { id: 'p1', name: 'x', image_embedding: b });
  ok(!('image_embedding' in p) && p.name === 'x', '4 Änderungsprotokoll: image_embedding (BLOB) fällt weg');
}
// 5 Umstellungswerkzeug auf einer Test-Datenbank
{
  const W = mkdtempSync(join(tmpdir(), 'lataif-f16-'));
  const db = join(W, 'scratchpad-test.db');
  const d = new DatabaseSync(db);
  d.exec('CREATE TABLE products (id TEXT PRIMARY KEY, name TEXT, updated_at TEXT, image_hash TEXT, image_embedding TEXT)');
  const vec = (k: number) => Array.from({ length: 1536 }, (_, i) => Math.round(Math.sin(i * k) * 2048) / 32768);
  const ins = d.prepare('INSERT INTO products VALUES (?, ?, ?, ?, ?)');
  for (let i = 1; i <= 30; i++) ins.run('p' + i, 'Item ' + i, '2026-11-01', 'ai1|x|' + i, JSON.stringify(vec(i)));
  ins.run('fehlt', 'Ohne', '2026-11-01', null, null);
  ins.run('kaputt', 'Kaputt', '2026-11-01', null, '[0.1,');
  ins.run('schon', 'Schon F16', '2026-11-01', 'ai1|y', C.encodeEmbedding(vec(99)) as never);
  d.close();
  const tool = (args: string[], env: Record<string, string> = {}) => {
    try { return { code: 0, j: JSON.parse(execFileSync(process.execPath, [join(repo, 'scripts/maint/embedding-f16.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, ...env } })) }; }
    catch (e) { const x = e as { status: number; stdout: string }; return { code: x.status, j: JSON.parse(x.stdout || '{}') }; }
  };
  const sha = () => createHash('sha256').update(readFileSync(db)).digest('hex');
  const p = tool(['pruefen', '--db', db]);
  ok(p.code === 0 && p.j.json === 30 && p.j.f16 === 1 && p.j.missing === 1 && p.j.invalid === 1, `5 prüfen: 30 JSON, 1 Float16, 1 fehlend, 1 beschädigt (${S({ json: p.j.json, f16: p.j.f16, missing: p.j.missing, invalid: p.j.invalid })})`);
  const vorAbbruch = sha();
  const a = tool(['umstellen', '--db', db, '--bestaetigen', 'scratchpad-test.db'], { LATAIF_F16_ABBRUCH_NACH: '10' });
  ok(a.code === 1 && a.j.zurueckgerollt === true && sha() === vorAbbruch, '5 Abbruch nach 10 Zeilen: ROLLBACK, Datei byte-gleich');
  const ohne = tool(['umstellen', '--db', db]);
  ok(ohne.code === 1 && /--bestaetigen/.test(ohne.j.abbruch), '5 ohne Bestätigung: nichts');
  // Harter Prozessabbruch an jeder Stelle vor dem Tausch: die Datenbankdatei bleibt byte-gleich
  const { existsSync: da } = await import('node:fs');
  for (const stufe of ['umgestellt', 'geprueft', 'gesichert']) {
    const x = tool(['umstellen', '--db', db, '--bestaetigen', 'scratchpad-test.db'], { LATAIF_F16_ABSTURZ: stufe });
    ok(x.code === 9 && sha() === vorAbbruch, `5 Absturz „${stufe}": Prozess weg, Datenbankdatei byte-gleich mit vorher`);
  }
  ok(da(db + '.f16-arbeit'), '5 nach einem Absturz liegt höchstens eine Arbeitskopie daneben (die Datenbank bleibt die alte)');
  const u = tool(['umstellen', '--db', db, '--bestaetigen', 'scratchpad-test.db', '--verdichten']);
  ok(u.code === 0 && !da(db + '.f16-arbeit') && da(join(W, String(u.j.sicherungDesOriginals))) && u.j.sha256Original === vorAbbruch
    && createHash('sha256').update(readFileSync(join(W, String(u.j.sicherungDesOriginals)))).digest('hex') === vorAbbruch && u.j.andereDatenGleich === true && u.j.vektorenGleich === true,
    '5 nächster Lauf: Arbeitsrest verworfen, Original byte-gleich daneben gesichert, andere Daten und Vektoren geprüft gleich, atomar getauscht');
  ok(u.code === 0 && u.j.geaendert === 30 && u.j.maxAbweichung === 0 && u.j.integritaet === 'ok' && u.j.nachher.f16 === 31 && u.j.nachher.invalid === 1 && u.j.nachher.missing === 1,
    `5 umstellen: 30 umgestellt (Abweichung 0), beschädigt/fehlend unberührt, Integrität ok (${S({ g: u.j.geaendert, max: u.j.maxAbweichung })})`);
  const r = new DatabaseSync(db, { readOnly: true });
  const andere = r.prepare("SELECT COUNT(*) n FROM products WHERE updated_at != '2026-11-01' OR image_hash IS NULL AND id NOT IN ('fehlt','kaputt')").get() as { n: number };
  const gleich = (r.prepare('SELECT id, image_embedding e FROM products WHERE id LIKE ?').all('p%') as Array<{ id: string; e: Uint8Array }>).every((x) => S(C.decodeEmbedding(x.e)) === S(vec(Number(x.id.slice(1)))));
  r.close();
  ok(andere.n === 0 && gleich, '5 nur die eine Spalte geändert (updated_at, image_hash unberührt); jeder Vektor wertgleich');
  const w = tool(['umstellen', '--db', db, '--bestaetigen', 'scratchpad-test.db']);
  ok(w.code === 0 && w.j.geaendert === 0, '5 Wiederholung: nichts mehr zu tun');
  const z = tool(['zurueck', '--db', db, '--bestaetigen', 'scratchpad-test.db']);
  ok(z.code === 0 && z.j.geaendert === 31 && z.j.nachher.json === 31, '5 Rückweg: alle Float16 wieder JSON (für v0.8.116 ohne Sicherung)');
  const prod = tool(['umstellen', '--db', 'E:/LATAIF/Data/lataif.db', '--bestaetigen', 'lataif.db']);
  ok(prod.code === 1 && /(Produktionsordner|nicht da|-wal|-journal)/.test(String(prod.j.abbruch)), `5 Produktionsordner ohne eigene Freigabe verweigert (${prod.j.abbruch})`);
  rmSync(W, { recursive: true, force: true });
}
// 6 Quelltext: alle Schreibwege kodieren, alle Lesewege dekodieren
{
  const src = (p: string) => readFileSync(join(repo, p), 'utf8');
  const ps = src('src/stores/productStore.ts');
  ok(!/JSON\.stringify\(embedding\)/.test(ps) && (ps.match(/encodeEmbedding\(embedding\)/g) || []).length === 5 && /imageEmbedding: decodeEmbedding\(row\.image_embedding\)/.test(ps),
    '6 productStore: 5 Schreibwege Float16, Laden über decodeEmbedding');
  ok(/encodeEmbedding\(r\.embedding\)/.test(src('src/core/ai/photo-ai.ts')) && /decodeEmbedding\(rows\[0\]\.e\)/.test(src('src/core/ai/photo-ai.ts')), '6 Wiederverwendung liest/schreibt über die Kodierung');
  ok(/encodeEmbedding\(embedding\)/.test(src('src/components/sync/SyncDuplicateGuard.tsx')), '6 Sync-Wächter schreibt Float16 (sonst unverändert)');
}

console.log(`\nembedding-codec: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('EMBEDDING_CODEC_PROVED');
process.exit(0);
