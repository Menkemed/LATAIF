// B2.1a — Schutz vor eigenen, bereits überholten Echos.
//
// Der Server liefert beim Pull ALLE Einträge zurück, auch die, die diese Datenbank selbst geschoben hat
// (kein Herkunftsfeld im Log). Ein solches Echo ist ein ÄLTERER Schnappschuss eines Datensatzes, den diese
// Datenbank inzwischen womöglich weiter geändert hat — noch nicht geschoben (Rückstand > 100, Speichern
// während des Laufs, zu groß für den Push) oder schon geschoben, aber im Log später. Blind angewendet setzt
// es den neueren Stand zurück und senkt die Fassung (F-B2-1/F-B2-2).
//
// Der Nachweis „eigen und überholt" stützt sich NICHT auf den Inhalt allein, nicht auf die Herkunft und nicht
// auf Uhrzeit oder Fassungsnummer, sondern auf drei Dinge zusammen:
//   1. Diese Datenbank hat einen Eintrag mit genau diesem Inhalt GESCHOBEN, und sein Echo steht noch aus
//      (`echo_pending = 1`, gesetzt erst nach der Annahme durch den Server, verbraucht vom ersten passenden
//      Echo — in der Reihenfolge des Ausgangskorbs, genau wie der Server die Einträge ablegt).
//   2. Für denselben Datensatz gibt es in DIESER Datenbank einen späteren eigenen Changelog-Eintrag
//      (Laufnummer `id`, AUTOINCREMENT — die Reihenfolge der eigenen Schreibvorgänge, keine Uhr).
//   3. Beides steht in derselben Datei wie die Daten: nach dem Wiederherstellen einer älteren Sicherung
//      gibt es weder die Markierung noch den späteren Eintrag — dann wird wie bisher angewendet.
// Was nicht so belegt ist, wird angewendet wie bisher (fremde Einträge unverändert, Option 1).

export interface OwnEchoDb {
  run(sql: string, params?: unknown[]): unknown;
  exec(sql: string, params?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
}

// Spalte `sync_changelog.echo_pending` und Index `idx_sync_changelog_record`: schema.sql + Migrationen in database.ts.

/** Nach der Annahme durch den Server: geschoben, Echo ausstehend. */
export const MARK_PUSHED_SQL = `UPDATE sync_changelog SET synced = 1, echo_pending = 1 WHERE id = ?`;

export type OwnEcho = 'unproven' | 'own-current' | 'own-superseded';

export interface EchoCandidate { table_name: string; record_id: string; action: string; data?: string | null }

/**
 * Entscheidet für EINEN abgeholten Eintrag (in der Anwende-Transaktion aufrufen — die Markierung wird mit
 * dem Anwenden und dem Stand zusammen festgeschrieben oder zurückgerollt).
 *  - 'unproven':       kein ausstehendes eigenes Echo mit diesem Inhalt → wie bisher anwenden.
 *  - 'own-current':    eigenes Echo, kein späterer eigener Eintrag → wie bisher anwenden (meist ohne Wirkung).
 *  - 'own-superseded': eigenes Echo, dieser Datensatz wurde hier danach weiter geändert (oder gelöscht /
 *                      neu angelegt) → NICHT anwenden; der neuere Stand steht schon in dieser Datenbank.
 */
export function claimOwnEcho(db: OwnEchoDb, c: EchoCandidate, rawData?: string | null): OwnEcho {
  const data = rawData ?? c.data ?? '';
  const hit = db.exec(
    `SELECT id FROM sync_changelog
      WHERE echo_pending = 1 AND synced = 1 AND table_name = ? AND record_id = ? AND action = ? AND data = ?
      ORDER BY id ASC LIMIT 1`,
    [c.table_name, c.record_id, c.action, data],
  );
  const own = hit[0]?.values?.[0]?.[0];
  if (own === undefined || own === null) return 'unproven';
  db.run(`UPDATE sync_changelog SET echo_pending = 0 WHERE id = ?`, [own]);
  const later = db.exec(
    `SELECT 1 FROM sync_changelog WHERE table_name = ? AND record_id = ? AND id > ? LIMIT 1`,
    [c.table_name, c.record_id, own],
  );
  return later.length > 0 && later[0].values.length > 0 ? 'own-superseded' : 'own-current';
}
