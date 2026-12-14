// B1.2 — Verdrahtung der Entwurfsregel (`edit-draft.ts`) für Masken, deren Formular eine Kopie des Datensatzes ist.
// Ersetzt dort den Effekt `useEffect(() => setForm({ ...record }), [record])`, der bei JEDEM Neuladen (eigene Handlung,
// Abgleich, anderer Rechner) das ganze Formular samt ungespeicherter Eingaben zurücksetzte.
// B1.3 — gesperrte Felder (fachliche Sperre: der Datensatz gewinnt) und `confirmSave`: Rückfrage bei gleichzeitig
// geändertem Feld UND danach die Prüfung, dass der Datensatz während der offenen Rückfrage nicht erneut geändert wurde
// (sonst schriebe „Save" den Schnappschuss des Klicks — für unberührte Felder einen inzwischen veralteten Stand).
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { DRAFT_STALE_NOTICE, confirmDraftSave, draftConflicts, rebaseDraftUpdater, recordChangedSince, type DraftConflict } from './edit-draft';

type Werte = Record<string, unknown>;

export interface RecordDraft<F> {
  /** Felder, die der Benutzer geändert hat und die inzwischen woanders anders geändert wurden. */
  conflicts: (form: F) => DraftConflict[];
  /**
   * Vor dem Schreiben aufrufen, NACH allen anderen Rückfragen von „Save": fragt bei Konflikten ausdrücklich nach und
   * prüft danach, dass der Datensatz seit dem Klick unverändert ist. `false` = nicht speichern (abgelehnt oder veraltet;
   * im zweiten Fall steht `notice`, und die Maske zeigt schon den neuesten Stand mit den Eingaben).
   */
  confirmSave: (form: F) => Promise<boolean>;
  /** Hinweis nach einer veralteten Rückfrage; leer sonst. */
  notice: string;
}

export function useRecordDraft<R extends object, F extends object>(
  record: R | undefined,
  editing: boolean,
  setForm: Dispatch<SetStateAction<F>>,
  toForm: (r: R) => F,
  /** Läuft, wenn die Maske NICHT bearbeitet wird und der Datensatz neu übernommen wird (z. B. Bildwunsch zurücksetzen). */
  onAdopt?: () => void,
  /** Felder, in denen `null` und `undefined` Verschiedenes bedeuten (siehe draftEdits). */
  strict: readonly string[] = [],
  /** Felder, die eine fachliche Sperre gerade festhält: dort gilt der Datensatz, eine Eingabe wird verworfen. */
  locked: readonly string[] = [],
): RecordDraft<F> {
  const strictRef = useRef(strict); strictRef.current = strict;
  const lockedRef = useRef(locked); lockedRef.current = locked;
  const basis = useRef<Werte | null>(null);
  const toFormRef = useRef(toForm); toFormRef.current = toForm;
  const onAdoptRef = useRef(onAdopt); onAdoptRef.current = onAdopt;
  // Der zuletzt gezeigte Datensatz — eine offene Rückfrage vergleicht ihren Klick-Stand damit.
  const recordRef = useRef(record); recordRef.current = record;
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!editing) setNotice('');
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
    setForm((f) => rebaseDraftUpdater(fresh, b, strictRef.current, lockedRef.current)(f as unknown as Werte) as unknown as F);
  }, [record, editing, setForm]);
  const conflicts = (form: F): DraftConflict[] => (record && basis.current
    ? draftConflicts(form as unknown as Werte, basis.current, toFormRef.current(record) as unknown as Werte, strictRef.current, lockedRef.current)
    : []);
  const geaendertSeit = (seen: R | undefined): boolean => {
    const now = recordRef.current;
    if (!seen || !now || now === seen) return false;
    return recordChangedSince(toFormRef.current(now) as unknown as Werte, toFormRef.current(seen) as unknown as Werte, strictRef.current);
  };
  const confirmSave = async (form: F): Promise<boolean> => {
    const seen = record;   // der Stand, den dieser Klick gesehen hat
    setNotice('');
    const r = await confirmDraftSave(conflicts(form), async (q) => await window.confirm(q), () => geaendertSeit(seen));
    if (r === 'stale') setNotice(DRAFT_STALE_NOTICE);
    return r === 'ok';
  };
  return { conflicts, confirmSave, notice };
}
