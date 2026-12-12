// PERFORMANCE C1 — automatische Bereinigung erledigter Foto-Aufträge (`media_ingest_jobs`).
//
// Aufbewahrungsvertrag (docs/ai/performance-c1-c3.md):
//   • gelöscht wird NUR ein Auftrag im Zustand `ready`, dessen Abschluss (`completed_at`) älter ist als
//     INGEST_JOB_RETENTION_DAYS. Ein erledigter Auftrag ist danach nur noch Journal: eine Wiederholung desselben
//     Auftrags (Handy-Bestätigung verloren, erneuter Speicherversuch, Wiederanlauf) kommt in Minuten, nicht Wochen;
//   • NIE: offene (`accepted` … `cleanup_pending`), fehlgeschlagene, in Quarantäne genommene oder abgelaufene Aufträge;
//   • NIE, solange für dieselbe Stelle (Mandant, Filiale, Datensatz, Rolle) ein offener Auftrag läuft — ein laufender
//     Stapel (Neuanlage, Galerie-Bearbeitung) prüft seine Geschwister;
//   • NIE die Nachweis-Aufträge der Galerie-Wartung (SUPERSEDED_EDIT_PLAN_CASES: abgelöster + ablösender Auftrag);
//   • Fotos und Mediendateien werden nicht angefasst: kein Medium, keine Verknüpfung, keine Generation, kein Blob hängt
//     an einem erledigten Auftrag (Sicherung, Freigabe alter Versionen und Wiederanlauf lesen nur offene Aufträge).
// `media_ingest_jobs` ist rein lokal (nicht im Abgleich) — kein Changelog. Läuft nur am Primary, in kleinen Stapeln,
// in einer Transaktion mit dauerhafter Sicherung (runOnPrimary); ein zweiter Lauf findet nichts mehr (idempotent).

import { SUPERSEDED_EDIT_PLAN_CASES } from './superseded-edit-plans.ts';

export const INGEST_JOB_RETENTION_DAYS = 30;
export const INGEST_JOB_PRUNE_BATCH = 500;

export interface RetentionDb {
  run(sql: string, p?: unknown[]): unknown;
  exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
}

const OPEN_STATES = "('accepted','awaiting_ai','ai_completed','finalizing','cleanup_pending')";

/** Die geschützten Aufträge der Galerie-Wartung (Beleg für „überholt“). */
export function protectedIngestRequestIds(): string[] {
  const out: string[] = [];
  for (const c of SUPERSEDED_EDIT_PLAN_CASES) {
    out.push(c.supersededByIngestRequestId);
    const own = String(c.jobId).replace(/^job-/, '');
    if (own) out.push(own);
  }
  return out;
}

function where(cutoffIso: string, prot: readonly string[]): { sql: string; params: unknown[] } {
  const ph = prot.length ? prot.map(() => '?').join(',') : "''";
  return {
    sql: `j.state = 'ready' AND j.completed_at IS NOT NULL AND j.completed_at < ?
      AND j.ingest_request_id NOT IN (${ph})
      AND NOT EXISTS (
        SELECT 1 FROM media_ingest_jobs o
         WHERE o.tenant_id = j.tenant_id AND o.state IN ${OPEN_STATES}
           AND IFNULL(o.branch_id, '') = IFNULL(j.branch_id, '')
           AND IFNULL(o.requested_entity_type, '') = IFNULL(j.requested_entity_type, '')
           AND IFNULL(o.requested_entity_id, '') = IFNULL(j.requested_entity_id, '')
           AND IFNULL(o.requested_role, '') = IFNULL(j.requested_role, ''))`,
    params: [cutoffIso, ...prot],
  };
}

export function retentionCutoff(now: Date, days = INGEST_JOB_RETENTION_DAYS): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/** Wie viele Aufträge der Vertrag heute freigibt (nur lesen). 0, wenn die Tabelle fehlt. */
export function countPrunableIngestJobs(db: RetentionDb, now: Date, days = INGEST_JOB_RETENTION_DAYS): number {
  try {
    const w = where(retentionCutoff(now, days), protectedIngestRequestIds());
    return Number(db.exec(`SELECT COUNT(*) FROM media_ingest_jobs j WHERE ${w.sql}`, w.params)[0]?.values?.[0]?.[0] ?? 0);
  } catch { return 0; }
}

/** Löscht höchstens `limit` freigegebene Aufträge (älteste zuerst). Gibt die Zahl zurück. Aufrufer klammert + sichert. */
export function pruneFinishedIngestJobs(db: RetentionDb, now: Date, opts: { days?: number; limit?: number } = {}): number {
  const w = where(retentionCutoff(now, opts.days ?? INGEST_JOB_RETENTION_DAYS), protectedIngestRequestIds());
  const limit = Math.max(1, Math.floor(opts.limit ?? INGEST_JOB_PRUNE_BATCH));
  const ids = (db.exec(`SELECT j.tenant_id, j.job_id FROM media_ingest_jobs j WHERE ${w.sql} ORDER BY j.completed_at, j.job_id LIMIT ${limit}`, w.params)[0]?.values ?? []);
  for (const [t, id] of ids) db.run(`DELETE FROM media_ingest_jobs WHERE tenant_id = ? AND job_id = ? AND state = 'ready'`, [t, id]);
  return ids.length;
}
