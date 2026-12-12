// PERFORMANCE C1 — Aufbewahrungsvertrag der Foto-Aufträge: Schutzregeln, Idempotenz, keine Medien angefasst,
// Messung an einer Kopie der Produktionssicherung (Pfad über LATAIF_PERF_PROD_DB; ohne Angabe nur die Vertragsfälle).
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import initSqlJs from 'sql.js';
import { applyMediaSchema } from '../../src/core/db/media-schema.ts';
import {
  pruneFinishedIngestJobs, countPrunableIngestJobs, protectedIngestRequestIds, retentionCutoff, INGEST_JOB_RETENTION_DAYS,
} from '../../src/core/media/ingest-job-retention.ts';

const here = dirname(fileURLToPath(import.meta.url));
const WASM = join(here, '../../node_modules/sql.js/dist/sql-wasm.wasm');
let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const n = (db: any, sql: string, p: unknown[] = []): number => Number(db.exec(sql, p)[0]?.values?.[0]?.[0] ?? 0);

const SQL = await initSqlJs({ locateFile: () => WASM });
const NOW = new Date('2026-12-12T09:00:00.000Z');
const OLD = '2026-10-01T10:00:00.000Z', RECENT = '2026-12-05T10:00:00.000Z';

// ── Vertragsfälle ────────────────────────────────────────────────────────────────────────────────────────────────
{
  const db = new SQL.Database();
  db.run('CREATE TABLE tenants (id TEXT PRIMARY KEY)'); db.run('CREATE TABLE branches (id TEXT PRIMARY KEY, tenant_id TEXT)'); db.run('CREATE TABLE users (id TEXT PRIMARY KEY, tenant_id TEXT)');
  db.run("INSERT INTO tenants VALUES ('t1')"); db.run("INSERT INTO branches VALUES ('b1','t1')");
  applyMediaSchema(db);
  let k = 0;
  const job = (state: string, completed: string | null, entity: string, req?: string): string => {
    k++; const id = `job-${k}`;
    db.run(`INSERT INTO media_ingest_jobs (tenant_id, job_id, ingest_request_id, branch_id, requested_entity_type, requested_entity_id, requested_role,
            state, result_json, created_at, completed_at, updated_at) VALUES ('t1', ?, ?, 'b1', 'product', ?, 'stock_image', ?, '{"x":1}', ?, ?, ?)`,
      [id, req ?? `req-${k}`, entity, state, OLD, completed, OLD]);
    return id;
  };
  const altFertig = job('ready', OLD, 'p1');
  const neuFertig = job('ready', RECENT, 'p2');
  const offen = job('accepted', null, 'p3'); const geschwister = job('ready', OLD, 'p3');
  const fehl = job('failed', OLD, 'p4'); const quar = job('quarantined', OLD, 'p5'); const abgel = job('expired', OLD, 'p6');
  const nachweis = job('ready', OLD, 'p7', protectedIngestRequestIds()[0]);
  for (let i = 0; i < 7; i++) job('ready', OLD, `p-many-${i}`);
  // Medien, die an einem Auftrag „hängen könnten“ — dürfen nie verschwinden.
  const medien = (): string => ['media_objects', 'media_links', 'media_variants', 'media_blob_generations'].map((t) => n(db, `SELECT COUNT(*) FROM ${t}`)).join('/');
  const m0 = medien();
  const vorher = n(db, 'SELECT COUNT(*) FROM media_ingest_jobs');
  ok(countPrunableIngestJobs(db, NOW) === 8, `C1 freigegeben: nur alte erledigte ohne offenen Geschwister-Auftrag (${countPrunableIngestJobs(db, NOW)})`);
  ok(pruneFinishedIngestJobs(db, NOW, { limit: 3 }) === 3 && n(db, 'SELECT COUNT(*) FROM media_ingest_jobs') === vorher - 3, 'C1 Stapelgrenze wird eingehalten');
  let runden = 0; while (pruneFinishedIngestJobs(db, NOW, { limit: 3 }) > 0) runden++;
  const da = (id: string): boolean => n(db, 'SELECT COUNT(*) FROM media_ingest_jobs WHERE job_id = ?', [id]) === 1;
  ok(!da(altFertig) && runden === 2, 'C1 alter erledigter Auftrag gelöscht (in Stapeln)');
  ok(da(neuFertig), `C1 erledigter Auftrag jünger als ${INGEST_JOB_RETENTION_DAYS} Tage bleibt (Wiederholungsnachweis)`);
  ok(da(offen) && da(geschwister), 'C1 offener Auftrag bleibt — und sein erledigter Geschwister-Auftrag derselben Stelle auch');
  ok(da(fehl) && da(quar) && da(abgel), 'C1 fehlgeschlagen / Quarantäne / abgelaufen bleiben');
  ok(da(nachweis), 'C1 Nachweis-Auftrag der Galerie-Wartung bleibt');
  ok(medien() === m0, 'C1 keine Medien, Verknüpfungen, Varianten, Generationen angefasst');
  ok(pruneFinishedIngestJobs(db, NOW) === 0 && countPrunableIngestJobs(db, NOW) === 0, 'C1 zweiter Lauf: nichts mehr (idempotent)');
  // nach Abschluss des offenen Auftrags wird auch der Geschwister frei (später, beim nächsten Start)
  db.run(`UPDATE media_ingest_jobs SET state = 'ready', completed_at = ? WHERE job_id = ?`, [RECENT, offen]);
  ok(pruneFinishedIngestJobs(db, NOW) === 1 && !da(geschwister) && da(offen), 'C1 nach Abschluss des Stapels: nur der alte Geschwister geht');
  ok(retentionCutoff(NOW) === '2026-11-12T09:00:00.000Z', 'C1 Stichtag = jetzt − 30 Tage');
  // fehlende Tabelle (Alt-/Test-DB): Zählen still 0
  ok(countPrunableIngestJobs(new SQL.Database(), NOW) === 0, 'C1 ohne Tabelle: 0, kein Fehler');
}

// ── Messung an der Produktionskopie (vorher/nachher) ────────────────────────────────────────────────────────────
const PROD = process.env.LATAIF_PERF_PROD_DB ?? '';
if (PROD && existsSync(PROD)) {
  const bytes = readFileSync(PROD);
  const groesse = (db: any): number => { const c = new SQL.Database(db.export()); c.run('VACUUM'); const s = c.export().length; c.close(); return s; };
  const db = new SQL.Database(bytes);
  const fach = (): string => ['products', 'media_objects', 'media_links', 'media_variants', 'media_blob_generations', 'sync_changelog', 'ledger_entries']
    .map((t) => n(db, `SELECT COUNT(*) FROM ${t}`)).join('/');
  const f0 = fach();
  const jobs0 = n(db, 'SELECT COUNT(*) FROM media_ingest_jobs'); const rj0 = n(db, 'SELECT IFNULL(SUM(length(result_json)),0) FROM media_ingest_jobs');
  const offen0 = n(db, "SELECT COUNT(*) FROM media_ingest_jobs WHERE state <> 'ready'");
  const s0 = groesse(db);
  const t0 = performance.now(); let weg = 0, k; while ((k = pruneFinishedIngestJobs(db, NOW)) > 0) weg += k; const ms = performance.now() - t0;
  const s1 = groesse(db);
  const jobs1 = n(db, 'SELECT COUNT(*) FROM media_ingest_jobs'); const rj1 = n(db, 'SELECT IFNULL(SUM(length(result_json)),0) FROM media_ingest_jobs');
  console.log(`  MESSUNG C1 Prod-Kopie: Aufträge ${jobs0} → ${jobs1} (gelöscht ${weg} in ${ms.toFixed(1)} ms), result_json ${(rj0 / 1e6).toFixed(2)} → ${(rj1 / 1e6).toFixed(2)} MB, DB verdichtet ${(s0 / 1e6).toFixed(2)} → ${(s1 / 1e6).toFixed(2)} MB`);
  ok(weg > 0 && fach() === f0 && n(db, "SELECT COUNT(*) FROM media_ingest_jobs WHERE state <> 'ready'") === offen0, 'C1 Prod-Kopie: nur erledigte Aufträge weg; Artikel, Medien, Changelog, Hauptbuch unverändert');
  const prot = protectedIngestRequestIds();
  const rest = n(db, `SELECT COUNT(*) FROM media_ingest_jobs WHERE state = 'ready' AND completed_at < ? AND ingest_request_id NOT IN (${prot.map(() => '?').join(',')})`, [retentionCutoff(NOW), ...prot]);
  const geschuetzt = n(db, `SELECT COUNT(*) FROM media_ingest_jobs WHERE ingest_request_id IN (${prot.map(() => '?').join(',')})`, prot);
  ok(rest === 0 && geschuetzt === 4, `C1 Prod-Kopie: kein alter erledigter Auftrag übrig außer den 4 Wartungs-Nachweisen (${rest}/${geschuetzt})`);
}

console.log(`\n${fails.length ? 'FAIL' : 'PASS'} — PERFORMANCE C1 Foto-Aufträge: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
