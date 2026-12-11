// RECOVERY (B2 §15.3) — Primary-only-Geschäftstabellen in den Server-Log.
//
// Diese Tabellen entstehen nur am Primary (Hausfolgen) und hatten nie einen Changelog-Eintrag: eine vollständige
// Sicherung (`lataif.db`) enthält sie, ein Wiederaufbau NUR aus dem Sync-Server verlor sie. Jetzt:
//   • ein Trigger je Tabelle und Operation markiert die geänderte Zeile in `sync_mirror_dirty` — in DERSELBEN
//     Anweisung wie die Änderung (also atomar mit ihr, gleich welcher Schreiber, auch künftige);
//   • beim äußersten Commit (Gruppenabschluss, vor dem SQL-COMMIT) wird jede Markierung über `trackChange` zu einem
//     Changelog-Eintrag der Vorgangsgruppe (Schnappschuss der aktuellen Zeile, neue Kennung) — Daten, Changelog und
//     Gruppe gehen gemeinsam oder gar nicht;
//   • Schreibvorgänge ohne Transaktion werden beim nächsten Push als Einzelgruppen nachgetragen (die Markierung steht
//     dauerhaft in derselben Datenbank, nichts geht verloren);
//   • der Bestand wird EINMAL als Schnappschuss eingereiht (neue Kennungen, keine erfundene Historie); beim Anwenden
//     ist das ein reines Upsert der Zeile — keine Buchung, keine Hausfolge wird erneut ausgeführt;
//   • Änderungen, die der Pull selbst anwendet (eigenes Echo, Wiederaufbau), werden nicht erneut eingereiht.
// Nicht gespiegelt: rein technische lokale Tabellen (Zähler, Empfangsquittungen, Wartung) — Liste unten ist abschließend.
// FINAL RECOVERY COVERAGE (§15.7): auch product_models (Schlüssel product_id) und agent_transfer_collection (transfer_id)
// — der Vertrag nennt je Tabelle ihre Schlüsselspalte (record_id_field); tax_payments (R6D gilt weiter für PC2/Anzeige,
// erweitert nur um die Wiederherstellung); der Altgold-Handel (Kopf, Positionen, Zahlungen; ein Vorgang = eine Gruppe) —
// seine Bildspalten images_purchase/images_sale reisen NIE (changelog-payload.ts CHANGELOG_OMIT): die Fotos sind Medien
// (media_links), am Empfänger bleiben vorhandene Spalten unberührt.

import SYNC_BUSINESS_SCHEMA from './sync-business-schema.json' with { type: 'json' };

/** Abgleich-Tabellen (Manifest): Nachtrags-Marken eines ungeklammerten Einzelschritts (F-132-1) gelten für jede davon. */
const SYNC_TABLES = new Set(Object.keys((SYNC_BUSINESS_SCHEMA as unknown as { tables: Record<string, unknown> }).tables));

/** Eine gespiegelte Tabelle mit den Operationen ihrer Schreiber (der Drift-Test liest genau diese Aufrufe). */
function syncMirror(table: string, ops: ReadonlyArray<'insert' | 'update' | 'delete'>, key = 'id'): { table: string; ops: ReadonlyArray<'insert' | 'update' | 'delete'>; key: string } {
  return { table, ops, key };
}
/** Die Schlüsselspalte einer Abgleich-Tabelle (Vertrag: record_id_field; Standard id). */
export function syncKeyOf(table: string): string {
  return (SYNC_BUSINESS_SCHEMA as unknown as { tables: Record<string, { record_id_field?: string }> }).tables[table]?.record_id_field ?? 'id';
}

export const SYNC_MIRRORED_TABLES = [
  syncMirror('vat_filings', ['insert', 'update', 'delete']),
  syncMirror('item_participations', ['insert', 'update', 'delete']),
  syncMirror('item_partner_movements', ['insert', 'update', 'delete']),
  syncMirror('purchase_edits', ['insert', 'update', 'delete']),
  syncMirror('cost_corrections', ['insert', 'update', 'delete']),
  syncMirror('supplier_credit_refunds', ['insert', 'update', 'delete']),
  syncMirror('customer_credit_refunds', ['insert', 'update', 'delete']),
  syncMirror('customer_credit_offsets', ['insert', 'update', 'delete']),
  syncMirror('agent_share_movements', ['insert', 'update', 'delete']),
  syncMirror('item_cost_entries', ['insert', 'update', 'delete']),
  // §15.7 — die übrigen geschäftsrelevanten Primary-only-Tabellen.
  syncMirror('tax_payments', ['insert', 'update', 'delete']),
  syncMirror('product_models', ['insert', 'update', 'delete'], 'product_id'),
  syncMirror('agent_transfer_collection', ['insert', 'update', 'delete'], 'transfer_id'),
  syncMirror('scrap_trades', ['insert', 'update', 'delete']),
  syncMirror('scrap_trade_lines', ['insert', 'update', 'delete']),
  syncMirror('scrap_trade_payments', ['insert', 'update', 'delete']),
] as const;

const OLD_OR_NEW: Record<string, string> = { insert: 'NEW', update: 'NEW', delete: 'OLD' };
const SQL_OP: Record<string, string> = { insert: 'INSERT', update: 'UPDATE', delete: 'DELETE' };

/** Die Trigger: je Tabelle und Operation einer (idempotent). Die Tabellen sync_mirror_dirty/_baseline stehen in database.ts. */
export function syncMirrorTriggers(): string[] {
  const out: string[] = [];
  for (const { table, ops, key } of SYNC_MIRRORED_TABLES) {
    for (const op of ops) {
      out.push(`CREATE TRIGGER IF NOT EXISTS trg_sync_mirror_${table}_${op} AFTER ${SQL_OP[op]} ON ${table}
        BEGIN INSERT INTO sync_mirror_dirty (table_name, record_id, action) VALUES ('${table}', ${OLD_OR_NEW[op]}.${key}, '${op}'); END`);
    }
  }
  return out;
}

interface MirrorDb {
  run(sql: string, p?: unknown[]): unknown;
  exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
}
type Track = (table: string, id: string, action: 'insert' | 'update' | 'delete', data: Record<string, unknown>) => void;

const has = (db: MirrorDb, sql: string, p: unknown[] = []): boolean => (db.exec(sql, p)[0]?.values?.length ?? 0) > 0;

/** Die höchste Markierung (vor dem Anwenden eines Pulls gemerkt; was danach entsteht, stammt vom Pull). */
export function syncMirrorMark(db: MirrorDb): number {
  try { return Number(db.exec('SELECT COALESCE(MAX(seq), 0) FROM sync_mirror_dirty')[0]?.values?.[0]?.[0] ?? 0); } catch { return 0; }
}
/** Markierungen, die das Anwenden eines Pulls erzeugt hat, verwerfen (in dessen Transaktion): kein Echo-Kreislauf. */
export function dropSyncMirrorAfter(db: MirrorDb, mark: number): void {
  try { db.run('DELETE FROM sync_mirror_dirty WHERE seq > ?', [mark]); } catch { /* Tabelle fehlt (Alt-/Test-DB) */ }
}

/**
 * Markierungen → Changelog-Einträge. Je Datensatz EIN Eintrag (letzter Stand): existiert die Zeile, ihr Schnappschuss
 * (`insert`, wenn sie in diesem Fenster entstand, sonst `update`); sonst `delete` — außer sie entstand und verschwand im
 * selben Fenster (dann hat der Server sie nie gesehen). `enabled = false` (kein Abgleich eingerichtet): nur aufräumen.
 */
export function flushSyncMirror(db: MirrorDb, track: Track, enabled: boolean): number {
  let rows: unknown[][];
  try { rows = db.exec('SELECT seq, table_name, record_id, action FROM sync_mirror_dirty ORDER BY seq')[0]?.values ?? []; }
  catch { return 0; }
  if (rows.length === 0) return 0;
  const maxSeq = Number(rows[rows.length - 1][0]);
  let n = 0;
  if (enabled) {
    const seen = new Map<string, { table: string; id: string; inserted: boolean }>();
    for (const [, t, id, a] of rows) {
      const k = `${t}\u0000${id}`;
      const e = seen.get(k) ?? { table: String(t), id: String(id), inserted: false };
      if (a === 'insert') e.inserted = true;
      seen.set(k, e);
    }
    for (const e of seen.values()) {
      if (!SYNC_TABLES.has(e.table)) continue;
      const exists = has(db, `SELECT 1 FROM ${e.table} WHERE ${syncKeyOf(e.table)} = ?`, [e.id]);
      if (exists) { track(e.table, e.id, e.inserted ? 'insert' : 'update', {}); n++; }
      else if (!e.inserted) { track(e.table, e.id, 'delete', {}); n++; }
    }
  }
  db.run('DELETE FROM sync_mirror_dirty WHERE seq <= ?', [maxSeq]);
  return n;
}

/**
 * Bestand EINMAL einreihen (nur mit eingerichtetem Abgleich): jede Zeile einer gespiegelten Tabelle, die noch keinen
 * Changelog-Eintrag hat, als `insert`-Markierung. Die Marke je Tabelle verhindert ein zweites Mal.
 */
export function queueSyncMirrorBaseline(db: MirrorDb, now: string): number {
  let total = 0;
  for (const { table, key } of SYNC_MIRRORED_TABLES) {
    try {
      if (has(db, 'SELECT 1 FROM sync_mirror_baseline WHERE table_name = ?', [table])) continue;
      db.run(
        `INSERT INTO sync_mirror_dirty (table_name, record_id, action)
         SELECT ?, ${key}, 'insert' FROM ${table}
          WHERE ${key} NOT IN (SELECT record_id FROM sync_changelog WHERE table_name = ?) ORDER BY ${key === 'id' ? 'rowid' : key}`,
        [table, table],
      );
      const k = Number(db.exec('SELECT changes()')[0]?.values?.[0]?.[0] ?? 0);
      db.run('INSERT INTO sync_mirror_baseline (table_name, queued_at, rows) VALUES (?, ?, ?)', [table, now, k]);
      total += k;
    } catch { /* Tabelle fehlt in dieser DB (Alt-/Test-DB) */ }
  }
  return total;
}
