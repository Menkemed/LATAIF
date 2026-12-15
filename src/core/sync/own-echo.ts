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
// B2-I2 — die Echo-Markierung gilt nur noch für historische Einträge ohne Kennung; ein Eintrag mit Kennung wird beim
// Pull an seiner Kennung erkannt (`decideOwnEcho`) und braucht keine Markierung, die ein fremder Inhalt verbrauchen könnte.
export const MARK_PUSHED_SQL = `UPDATE sync_changelog SET synced = 1, echo_pending = CASE WHEN change_id IS NULL THEN 1 ELSE 0 END WHERE id = ?`;

export type OwnEcho = 'unproven' | 'own-current' | 'own-superseded';

/** B2-I2 — hat der Ausgangskorb die Kennungsspalte (I1)? Vor der Migration nicht; dann ist jeder Eintrag historisch. */
export function hasChangeIdColumn(db: Pick<OwnEchoDb, 'exec'>): boolean {
  try {
    return (db.exec('PRAGMA table_info(sync_changelog)')[0]?.values ?? []).some((v) => String(v[1]) === 'change_id');
  } catch { return false; }
}

export interface EchoCandidate { table_name: string; record_id: string; action: string; data?: string | null; change_id?: string | null }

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
  // B2-I2 — nur eigene Einträge OHNE Kennung können per Inhalt belegt werden (B2.1a bleibt der Weg für den Altbestand).
  const nurHistorisch = hasChangeIdColumn(db) ? 'AND change_id IS NULL ' : '';
  const hit = db.exec(
    `SELECT id FROM sync_changelog
      WHERE echo_pending = 1 AND synced = 1 ${nurHistorisch}AND table_name = ? AND record_id = ? AND action = ? AND data = ?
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

/**
 * B2-I2 — die Entscheidung für EINEN abgeholten Eintrag, nach seiner Kennung (in der Anwende-Transaktion aufrufen).
 *  - Mit Kennung: eigen ist er genau dann, wenn diese Kennung im eigenen Ausgangskorb steht — für DENSELBEN Datensatz
 *    (sonst wird nichts übersprungen). Kein Inhaltsvergleich, keine Markierung. Eine bekannte Kennung allein überspringt
 *    NICHT: nur wenn der Datensatz hier danach weiter geändert wurde ('own-superseded'), sonst wird angewendet.
 *    Eine unbekannte Kennung (fremd, oder aus einer nach einer Wiederherstellung verworfenen Zeitlinie) wird angewendet.
 *  - Ohne Kennung (historisch): unverändert B2.1a (`claimOwnEcho`), nur gegen eigene Einträge ohne Kennung.
 */
export function decideOwnEcho(db: OwnEchoDb, c: EchoCandidate, rawData?: string | null): OwnEcho {
  const cid = typeof c.change_id === 'string' && c.change_id ? c.change_id : null;
  if (cid === null || !hasChangeIdColumn(db)) return claimOwnEcho(db, c, rawData);
  const hit = db.exec(`SELECT id, table_name, record_id FROM sync_changelog WHERE change_id = ? LIMIT 1`, [cid]);
  const row = hit[0]?.values?.[0];
  if (!row) return 'unproven';
  if (String(row[1]) !== c.table_name || String(row[2]) !== c.record_id) return 'unproven';
  const later = db.exec(
    `SELECT 1 FROM sync_changelog WHERE table_name = ? AND record_id = ? AND id > ? LIMIT 1`,
    [c.table_name, c.record_id, row[0]],
  );
  return later.length > 0 && later[0].values.length > 0 ? 'own-superseded' : 'own-current';
}

/**
 * F-SYNC-REV — ein belegt EIGENES, aktuelles Echo ('own-current') wird weiter angewendet, darf die Fassung des Datensatzes
 * aber nicht SENKEN. Die Fassung eines Kopfes (orders, repairs, invoices, offers, sales_returns, agent_transfers …) steigt
 * auch durch Trigger seiner Positionen/Zahlungen — ohne eigenen Changelog-Eintrag für den Kopf. Das ältere eigene Echo
 * (z. B. Fassung 21) setzte den Kopf sonst zurück (Befund 16.12.: 24 → 21): die Fassung würde doppelt vergeben, eine
 * veraltete Änderung könnte wieder passen, eine gültige wird als „changed" abgewiesen.
 *
 * VOR `decideOwnEcho` aufrufen (nur lesend, in derselben Transaktion); die zurückgegebene Funktion NACH dem Anwenden. Sie
 * stellt nur die höhere Fassung wieder her (ein UPDATE mit anderer Fassung löst den Fassungs-Trigger nicht aus). Eigen ist
 * ein Eintrag nach denselben Belegen wie in `decideOwnEcho`/`claimOwnEcho` (Kennung im eigenen Ausgangskorb für denselben
 * Datensatz; historisch: ausstehendes Echo mit genau diesem Inhalt). Fremde Einträge, Löschungen und Tabellen ohne
 * `id`/`revision` bleiben unberührt; ein übersprungenes Echo ('own-superseded') ändert ohnehin nichts.
 */
export function keepRevisionForOwnEcho(db: OwnEchoDb, c: EchoCandidate, rawData?: string | null): () => void {
  const nichts = () => {};
  if (c.action === 'delete' || !/^[a-z_][a-z0-9_]*$/.test(c.table_name)) return nichts;
  const cid = typeof c.change_id === 'string' && c.change_id ? c.change_id : null;
  const mitKennung = cid !== null && hasChangeIdColumn(db);
  const eigen = mitKennung
    ? (db.exec(`SELECT 1 FROM sync_changelog WHERE change_id = ? AND table_name = ? AND record_id = ? LIMIT 1`, [cid, c.table_name, c.record_id])[0]?.values?.length ?? 0) > 0
    : (db.exec(
      `SELECT 1 FROM sync_changelog WHERE echo_pending = 1 AND synced = 1 ${hasChangeIdColumn(db) ? 'AND change_id IS NULL ' : ''}AND table_name = ? AND record_id = ? AND action = ? AND data = ? LIMIT 1`,
      [c.table_name, c.record_id, c.action, rawData ?? c.data ?? ''],
    )[0]?.values?.length ?? 0) > 0;
  if (!eigen) return nichts;
  const spalten = (db.exec(`PRAGMA table_info(${c.table_name})`)[0]?.values ?? []).map((v) => String(v[1]));
  if (!spalten.includes('id') || !spalten.includes('revision')) return nichts;
  const lies = (): number | null => {
    const v = db.exec(`SELECT revision FROM ${c.table_name} WHERE id = ? LIMIT 1`, [c.record_id])[0]?.values?.[0]?.[0];
    const n = v === undefined || v === null ? NaN : Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const vorher = lies();
  if (vorher === null) return nichts;
  return () => {
    const nachher = lies();
    if (nachher !== null && nachher < vorher) {
      db.run(`UPDATE ${c.table_name} SET revision = ? WHERE id = ?`, [vorher, c.record_id]);
    }
  };
}
