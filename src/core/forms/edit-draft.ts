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

/** Updater: aktuelle Daten + die Eingaben darüber, gerechnet auf dem neuesten Formularstand. */
export function rebaseDraftUpdater<T extends Werte>(fresh: T, basis: Werte, strict: readonly string[] = []): (latest: T) => T {
  return (latest) => ({ ...fresh, ...draftEdits(latest, basis, strict) }) as T;
}

export interface DraftConflict { key: string; mine: unknown; was: unknown; now: unknown }

/** Felder, die der Benutzer geändert hat UND die inzwischen auch woanders (anders) geändert wurden. */
export function draftConflicts(latest: Werte, basis: Werte, fresh: Werte, strict: readonly string[] = []): DraftConflict[] {
  const out: DraftConflict[] = [];
  for (const [key, mine] of Object.entries(draftEdits(latest, basis, strict))) {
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
