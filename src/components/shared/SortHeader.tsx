// Spaltenkopf zum Sortieren (Klick: absteigend → aufsteigend → aus). Ohne `sortKey` nur Beschriftung.
import { nextSort, type SortState } from '@/core/utils/list-sort';

export function SortHeader({ label, sortKey, sort, onSort }: {
  label: string;
  sortKey?: string;
  sort: SortState;
  onSort: (s: SortState) => void;
}) {
  if (!sortKey) return <span className="text-overline">{label}</span>;
  const on = sort.key === sortKey;
  return (
    <button type="button" onClick={() => onSort(nextSort(sort, sortKey))} data-sort-header={sortKey}
      className="text-overline cursor-pointer" title="Sort"
      style={{ background: 'none', border: 'none', padding: 0, textAlign: 'left', color: on ? '#0F0F10' : undefined }}>
      {label}{on ? (sort.dir === 'desc' ? ' ▼' : ' ▲') : ''}
    </button>
  );
}
