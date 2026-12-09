// B1.2 — Verdrahtung der Entwurfsregel (`edit-draft.ts`) für Masken, deren Formular eine Kopie des Datensatzes ist.
// Ersetzt dort den Effekt `useEffect(() => setForm({ ...record }), [record])`, der bei JEDEM Neuladen (eigene Handlung,
// Abgleich, anderer Rechner) das ganze Formular samt ungespeicherter Eingaben zurücksetzte.
import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { draftConflicts, rebaseDraftUpdater, type DraftConflict } from './edit-draft';

type Werte = Record<string, unknown>;

export function useRecordDraft<R extends object, F extends object>(
  record: R | undefined,
  editing: boolean,
  setForm: Dispatch<SetStateAction<F>>,
  toForm: (r: R) => F,
  /** Läuft, wenn die Maske NICHT bearbeitet wird und der Datensatz neu übernommen wird (z. B. Bildwunsch zurücksetzen). */
  onAdopt?: () => void,
  /** Felder, in denen `null` und `undefined` Verschiedenes bedeuten (siehe draftEdits). */
  strict: readonly string[] = [],
): { conflicts: (form: F) => DraftConflict[] } {
  const strictRef = useRef(strict); strictRef.current = strict;
  const basis = useRef<Werte | null>(null);
  const toFormRef = useRef(toForm); toFormRef.current = toForm;
  const onAdoptRef = useRef(onAdopt); onAdoptRef.current = onAdopt;
  useEffect(() => {
    if (!record) return;
    const fresh = toFormRef.current(record) as unknown as Werte;
    if (!editing) {
      basis.current = null;
      setForm(fresh as unknown as F);
      onAdoptRef.current?.();
      return;
    }
    // Eintritt ins Bearbeiten: der gerade gezeigte Datensatz ist der Ausgangsstand.
    if (!basis.current) basis.current = fresh;
    const b = basis.current;
    setForm((f) => rebaseDraftUpdater(fresh, b, strictRef.current)(f as unknown as Werte) as unknown as F);
  }, [record, editing, setForm]);
  return {
    conflicts: (form) => (record && basis.current
      ? draftConflicts(form as unknown as Werte, basis.current, toFormRef.current(record) as unknown as Werte, strictRef.current)
      : []),
  };
}
