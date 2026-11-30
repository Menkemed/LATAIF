// ════════════════════════════════════════════════════════════════════════════
// v0.8.118 — Zahlungen einer Ausgabe löschen UND jede einzelne dem Abgleich melden.
//
// Vorher löschten vier Wege (Ausgabe löschen, Auftragsposition/Auftrag löschen, Reparaturzeile stornieren) die
// Zahlungen mit `DELETE … WHERE expense_id = ?`, meldeten dem Abgleich aber nur „Ausgabe gelöscht". Wurde danach
// ein noch offener „Zahlung angelegt"-Eintrag wieder eingespielt (eigenes Echo, Neuaufbau, später Abgleich), kam die
// Zahlung zurück — ohne Ausgabe (Befund EXP-2026-000033, 25.11.2026). Jetzt steht hinter jedem „angelegt" ein
// „gelöscht": jedes spätere oder wiederholte Einspielen endet in Server-Reihenfolge mit „gelöscht".
//
// Atomar: Löschen + Änderungsprotokoll + Audit je Zahlung in einem Sicherungspunkt (SAVEPOINT) — innerhalb der
// laufenden Transaktion des Aufrufers oder für sich. `trackChange` fängt einen Schreibfehler ab und zählt ihn nur;
// der Wächter `watchSyncTracks` macht daraus einen Fehler. Scheitert ein Schritt, ist keine Zahlung gelöscht und
// nichts gemeldet; der Fehler geht an den Aufrufer (der wie bisher zurückrollt). Buchungen fasst diese Funktion
// nicht an — die Rückbuchung bleibt beim Aufrufer, unverändert.
// ════════════════════════════════════════════════════════════════════════════
import { getDatabase } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import { trackDelete } from '@/core/sync/track';
import { watchSyncTracks } from '@/core/sync/sync-service';

const PUNKT = 'expense_payments_delete';

/** Löscht alle Zahlungen der Ausgabe, meldet jede dem Abgleich; gibt die Anzahl zurück. */
export function deleteExpensePaymentsTracked(expenseId: string): number {
  const ids = query('SELECT id FROM expense_payments WHERE expense_id = ? ORDER BY rowid', [expenseId]).map((r) => String(r.id));
  if (ids.length === 0) return 0;
  const db = getDatabase();
  const pruefe = watchSyncTracks('delete expense payments');
  db.run(`SAVEPOINT ${PUNKT}`);
  try {
    for (const id of ids) {
      db.run('DELETE FROM expense_payments WHERE id = ?', [id]);
      trackDelete('expense_payments', id);
    }
    pruefe(); // eine nicht geschriebene Meldung → alles zurück
    db.run(`RELEASE SAVEPOINT ${PUNKT}`);
  } catch (e) {
    try { db.run(`ROLLBACK TO SAVEPOINT ${PUNKT}`); db.run(`RELEASE SAVEPOINT ${PUNKT}`); } catch { /* Sicherungspunkt schon weg */ }
    throw e;
  }
  return ids.length;
}
