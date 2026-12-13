// Einheitlicher Datumsfilter für Listen: Kalenderzeitraum (Today … All Time) oder eigene Grenzen (von/bis).
// Gesteuert über `from`/`to` ('JJJJ-MM-TT', leer = offen). Die Felder halten ihren Entwurf selbst: beim Tippen
// des Jahres liefert das Feld Zwischenwerte (0002 → 0020 …); weitergegeben wird nur ein vollständiges Datum ab 1900.
import { useEffect, useState, type ReactNode } from 'react';
import { CALENDAR_PERIODS, calendarPeriodDays, matchingPeriodKey, type CalendarPeriodKey } from '@/core/utils/calendar-period';

const complete = (v: string) => !v || (/^\d{4}-\d{2}-\d{2}$/.test(v) && v >= '1900-01-01');

const fieldStyle = { padding: '5px 8px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF', color: '#0F0F10' } as const;

export function DateRangeFilter({ from, to, onChange, children, testId = 'list' }: {
  from: string;
  to: string;
  onChange: (from: string, to: string) => void;
  /** Zusatz rechts (z. B. Anzahl und Summen der gefilterten Liste), nur bei aktivem Filter gezeigt. */
  children?: ReactNode;
  testId?: string;
}) {
  const [fromDraft, setFromDraft] = useState(from);
  const [toDraft, setToDraft] = useState(to);
  const [customOpen, setCustomOpen] = useState(false);
  useEffect(() => { setFromDraft(from); }, [from]);
  useEffect(() => { setToDraft(to); }, [to]);
  const active = !!(from || to);
  const preset: CalendarPeriodKey = customOpen ? 'custom' : matchingPeriodKey({ from, to });

  const choose = (key: CalendarPeriodKey) => {
    if (key === 'custom') { setCustomOpen(true); return; }
    setCustomOpen(false);
    const r = calendarPeriodDays(key);
    onChange(r.from, r.to);
  };
  const edit = (which: 'from' | 'to', v: string) => {
    setCustomOpen(true);
    (which === 'from' ? setFromDraft : setToDraft)(v);
    if (!complete(v)) return;
    onChange(which === 'from' ? v : from, which === 'to' ? v : to);
  };

  return (
    <div data-date-range-filter={testId} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
      <span className="text-overline">DATE</span>
      <select value={preset} onChange={e => choose(e.target.value as CalendarPeriodKey)} data-date-range-preset aria-label="Period" style={fieldStyle}>
        {CALENDAR_PERIODS.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
      </select>
      {(preset === 'custom' || active) && (
        <>
          <input type="date" value={fromDraft} max={to || undefined} onChange={e => edit('from', e.target.value)}
            data-date-range-from aria-label="From date" style={fieldStyle} />
          <span style={{ fontSize: 12, color: '#6B7280' }}>{'→'}</span>
          <input type="date" value={toDraft} min={from || undefined} onChange={e => edit('to', e.target.value)}
            data-date-range-to aria-label="To date" style={fieldStyle} />
        </>
      )}
      {active && (
        <>
          {children}
          <button onClick={() => { setCustomOpen(false); onChange('', ''); }} data-date-range-clear className="cursor-pointer"
            style={{ padding: '4px 10px', fontSize: 12, borderRadius: 999, border: '1px solid #D5D9DE', background: 'transparent', color: '#6B7280' }}>
            {'✕'} Clear dates
          </button>
        </>
      )}
    </div>
  );
}
