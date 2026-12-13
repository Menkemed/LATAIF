// LIST-SORT — Sortierung per Klick auf einen Spaltenkopf (nur Anzeige). Leere Werte stehen immer am Ende,
// gleiche Werte behalten die bisherige Reihenfolge (stabil). Kein Sortierschlüssel = Reihenfolge unverändert.

export type SortDir = 'asc' | 'desc';
export interface SortState { key: string; dir: SortDir }
export const NO_SORT: SortState = { key: '', dir: 'desc' };

/** Nächster Zustand beim Klick auf `key`: neue Spalte → absteigend, gleiche Spalte → umdrehen, dann wieder aus. */
export function nextSort(cur: SortState, key: string): SortState {
  if (cur.key !== key) return { key, dir: 'desc' };
  if (cur.dir === 'desc') return { key, dir: 'asc' };
  return NO_SORT;
}

type SortValue = string | number | null | undefined;

export function sortRows<T>(rows: readonly T[], sort: SortState, accessors: Record<string, (row: T) => SortValue>): T[] {
  const acc = sort.key ? accessors[sort.key] : undefined;
  if (!acc) return [...rows];
  const sign = sort.dir === 'asc' ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i, v: acc(row) }))
    .sort((a, b) => {
      const ea = a.v === null || a.v === undefined || a.v === '';
      const eb = b.v === null || b.v === undefined || b.v === '';
      if (ea || eb) return ea === eb ? a.i - b.i : ea ? 1 : -1;
      const c = typeof a.v === 'number' && typeof b.v === 'number'
        ? a.v - b.v
        : String(a.v).localeCompare(String(b.v), undefined, { numeric: true, sensitivity: 'base' });
      return c !== 0 ? c * sign : a.i - b.i;
    })
    .map(x => x.row);
}
