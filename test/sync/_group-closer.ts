// ════════════════════════════════════════════════════════════════════════════
// Testgerüst: B2-G1-Gruppenabschluss für Medienkern-Tests mit EIGENEN sql.js-Datenbanken.
//
// In der App meldet `sync-service.ts` beim Laden den Abschluss an (`setSyncGroupCloser`). Er setzt
// `group_size` aller Einträge der Gruppe und prüft, dass die Zahl stimmt, sonst rollt die Transaktion
// zurück. Diese Tests laden `sync-service` nicht, weil es die App-Datenbank braucht. Sie öffnen ihre
// Datenbanken selbst. Ohne angemeldeten Abschluss bricht jede Gruppe ab („no closer is registered“).
//
// Hier gilt dieselbe Regel auf der Testdatenbank, die die Gruppe trägt: UPDATE group_size, dann
// COUNT == size, sonst Fehler. Nichts wird übersprungen oder abgeschwächt.
// ════════════════════════════════════════════════════════════════════════════
import { setSyncGroupCloser } from '../../src/core/db/transaction-context.ts';

type Db = { run(sql: string, p?: unknown[]): unknown; exec(sql: string, p?: unknown[]): Array<{ values: unknown[][] }> };
const dbs: Db[] = [];

/** Meldet eine Testdatenbank an (gibt sie unverändert zurück). */
export function track<T>(db: T): T { dbs.push(db as unknown as Db); return db; }

function count(db: Db, groupId: string): number {
  try {
    return Number(db.exec('SELECT COUNT(*) FROM sync_changelog WHERE group_id = ?', [groupId])[0]?.values?.[0]?.[0] ?? 0);
  } catch { return 0; } // geschlossene Datenbank oder ohne sync_changelog
}

setSyncGroupCloser((groupId, size) => {
  const traeger = dbs.filter((d) => count(d, groupId) > 0);
  if (traeger.length !== 1) throw new Error(`B2-G1 (Test): group ${groupId} found in ${traeger.length} databases`);
  const db = traeger[0];
  db.run('UPDATE sync_changelog SET group_size = ? WHERE group_id = ?', [size, groupId]);
  const n = count(db, groupId);
  if (n !== size) throw new Error(`B2-G1: sync group ${groupId} has ${n} entries, expected ${size} — the action is undone`);
});
