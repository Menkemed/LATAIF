// ═════════════════════════════════════════════════════════════════
// B1.2 — Entwurf einer Bearbeitungsmaske über einem Datensatz, der im Hintergrund neu lädt.
//
// Dieselbe Regel wie die Artikelmaske (B1, `core/products/edit-pending.ts`), allgemein für Masken, deren Formular eine
// Kopie des Datensatzes ist (Kunde, Lieferant, Auftrag):
//   • Beim Eintritt ins Bearbeiten merkt sich die Maske ihren Ausgangsstand (`basis`).
//   • Ungespeichert ist, was der Benutzer gegenüber diesem Stand geändert hat — nicht mehr.
//   • Lädt der Datensatz neu, zeigt die Maske die AKTUELLEN Daten und legt nur diese Eingaben darüber. Gerechnet wird als
//     React-Updater auf dem NEUESTEN Formularstand (nie auf einem Render-Schnappschuss, siehe B1).
//   • Wurde dasselbe Feld auch woanders geändert, ist das ein Konflikt: die Maske behält die Eingabe, „Save" fragt
//     ausdrücklich, bevor es die neuere Änderung überschreibt (nie still).
// Rein, ohne Zustand; die Verdrahtung macht `useRecordDraft`.
// ═════════════════════════════════════════════════════════════════
import { sameValue } from '../products/edit-pending.ts';

type Werte = Record<string, unknown>;

/**
 * Die Eingaben: jedes Feld, in dem der neueste Formularstand vom Ausgangsstand abweicht. Leer, `null` und `undefined`
 * gelten als gleich — außer in `strict`: dort trägt der Unterschied eine Absicht (z. B. Lieferant `cprImage`: `undefined`
 * unverändert, `null` Dokument entfernen).
 */
export function draftEdits(latest: Werte, basis: Werte, strict: readonly string[] = []): Werte {
  const out: Werte = {};
  for (const k of new Set([...Object.keys(latest ?? {}), ...Object.keys(basis ?? {})])) {
    const anders = strict.includes(k) ? latest?.[k] !== basis?.[k] : !sameValue(latest?.[k], basis?.[k]);
    if (anders) out[k] = latest?.[k];
  }
  return out;
}

/** Eingaben ohne die Felder, die eine fachliche Sperre gerade festhält (dort gilt der Datensatz, nie die Eingabe). */
function ohneGesperrte(edits: Werte, locked: readonly string[]): Werte {
  if (locked.length === 0) return edits;
  const out: Werte = {};
  for (const [k, v] of Object.entries(edits)) if (!locked.includes(k)) out[k] = v;
  return out;
}

/** Updater: aktuelle Daten + die Eingaben darüber, gerechnet auf dem neuesten Formularstand. B1.3: `locked` — Felder,
 *  die eine fachliche Sperre (z. B. Payout-Modell nach gebuchter Marge) festhält: dort gewinnt der Datensatz. */
export function rebaseDraftUpdater<T extends Werte>(fresh: T, basis: Werte, strict: readonly string[] = [], locked: readonly string[] = []): (latest: T) => T {
  return (latest) => ({ ...fresh, ...ohneGesperrte(draftEdits(latest, basis, strict), locked) }) as T;
}

export interface DraftConflict { key: string; mine: unknown; was: unknown; now: unknown }

/** Felder, die der Benutzer geändert hat UND die inzwischen auch woanders (anders) geändert wurden. */
export function draftConflicts(latest: Werte, basis: Werte, fresh: Werte, strict: readonly string[] = [], locked: readonly string[] = []): DraftConflict[] {
  const out: DraftConflict[] = [];
  for (const [key, mine] of Object.entries(ohneGesperrte(draftEdits(latest, basis, strict), locked))) {
    const was = basis?.[key], now = fresh?.[key];
    if (!sameValue(now, was) && !sameValue(now, mine)) out.push({ key, mine, was, now });
  }
  return out;
}

const zeig = (v: unknown): string => (v === undefined || v === null || v === '' ? '(empty)' : typeof v === 'object' ? JSON.stringify(v) : String(v));
/** Text für die ausdrückliche Rückfrage vor dem Überschreiben. */
export function draftConflictQuestion(c: DraftConflict[]): string {
  return 'These fields were changed elsewhere while you were editing:\n'
    + c.map((x) => `• ${x.key}: now "${zeig(x.now)}" — yours "${zeig(x.mine)}"`).join('\n')
    + '\n\nSave your values and overwrite the newer ones?';
}

/** B1.3 — der Datensatz hat sich zwischen dem Klick auf „Save“ und dem Schreiben (offene Rückfrage) erneut geändert. */
export const DRAFT_STALE_NOTICE = 'This record changed again while you were deciding. The form now shows the newest data with your edits — check it and press Save again.';

/** B1.3 — hat sich der Datensatz (als Formular gesehen) seit dem Klick geändert? Ein Neuladen ohne andere Werte zählt nicht. */
export function recordChangedSince(nowForm: Werte, seenForm: Werte, strict: readonly string[] = []): boolean {
  return Object.keys(draftEdits(nowForm, seenForm, strict)).length > 0;
}

/**
 * B1.3 — die Entscheidung vor dem Schreiben: bei Konflikten ausdrücklich fragen; danach prüfen, dass der Datensatz während
 * der offenen Rückfrage nicht erneut geändert wurde ('stale': nicht schreiben — der Klick-Stand wäre für unberührte Felder
 * veraltet). Sperren prüft diese Funktion nicht: sie entscheidet nur, OB der Speicherweg (mit seinen Sperren) läuft.
 */
export async function confirmDraftSave(
  conflicts: DraftConflict[],
  ask: (question: string) => boolean | Promise<boolean>,
  changedSinceClick: () => boolean,
): Promise<'ok' | 'declined' | 'stale'> {
  if (conflicts.length > 0 && !(await ask(draftConflictQuestion(conflicts)))) return 'declined';
  return changedSinceClick() ? 'stale' : 'ok';
}
