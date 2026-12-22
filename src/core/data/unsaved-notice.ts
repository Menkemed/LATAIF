// Am Primary: gebucht, aber (noch) nicht auf der Platte. Der Fehler des Speicherns allein („disk full") sagt dem Menschen
// nicht, dass ein zweites Eingeben falsch wäre. Nur der Text — gebucht, gespeichert und gesperrt wird unverändert.
import { DURABILITY_DEGRADED, DurabilityError, isDurabilityDegraded } from '@/core/bridge/durability-state';

export const NOT_SAVED_YET = 'NOT_SAVED_YET';

const mitCode = (code: string, message: string): Error => Object.assign(new Error(message), { code });

export async function withUnsavedNotice<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    const grund = e instanceof Error ? e.message : String(e);
    // Die Warteschlange hat gar nicht erst begonnen, weil Früheres noch nicht gespeichert ist.
    if (e instanceof DurabilityError) {
      throw mitCode(DURABILITY_DEGRADED, 'Earlier changes are not saved to disk yet, so nothing was done now. What you entered before is still there — do not enter it again. '
        + `Keep LATAIF open and check the disk. (${grund})`);
    }
    if (isDurabilityDegraded()) {
      throw mitCode(NOT_SAVED_YET, 'This was entered but is not saved to disk yet — do not enter it again. Keep LATAIF open and check the disk; '
        + `the next action tries to save it again. If LATAIF was closed in the meantime, check whether the entry is there. (${grund})`);
    }
    throw e;
  }
}
