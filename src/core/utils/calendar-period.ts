// ════════════════════════════════════════════════════════════════════════════
// CALENDAR-PERIOD — einheitliche Kalenderzeiträume für Listen und Business Reports (nur Anzeige).
//
// Today, Yesterday, This Week, This Month, Last Month, This Quarter, Last Quarter, This Year, Last Year,
// All Time, Custom. Alle Grenzen sind KALENDERTAGE in Ortszeit ('JJJJ-MM-TT'), beide inklusive.
// Woche: Montag bis Sonntag. Monat/Quartal/Jahr: Kalender, nicht „die letzten 30 Tage".
// ════════════════════════════════════════════════════════════════════════════

export type CalendarPeriodKey =
  | 'today' | 'yesterday' | 'this_week' | 'this_month' | 'last_month'
  | 'this_quarter' | 'last_quarter' | 'this_year' | 'last_year' | 'all' | 'custom';

export const CALENDAR_PERIODS: { key: CalendarPeriodKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'this_week', label: 'This Week' },
  { key: 'this_month', label: 'This Month' },
  { key: 'last_month', label: 'Last Month' },
  { key: 'this_quarter', label: 'This Quarter' },
  { key: 'last_quarter', label: 'Last Quarter' },
  { key: 'this_year', label: 'This Year' },
  { key: 'last_year', label: 'Last Year' },
  { key: 'all', label: 'All Time' },
  { key: 'custom', label: 'Custom' },
];

export interface DayRange { from: string; to: string }

const p2 = (n: number) => String(n).padStart(2, '0');
/** Ortszeit-Kalendertag eines Date als 'JJJJ-MM-TT'. */
export function dayOf(d: Date): string {
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** Die Kalendertage eines Zeitraums. 'all' → beide leer (offen). 'custom' → die eigenen Grenzen. */
export function calendarPeriodDays(key: CalendarPeriodKey, now: Date = new Date(), custom: DayRange = { from: '', to: '' }): DayRange {
  const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  const day = (yy: number, mm: number, dd: number) => dayOf(new Date(yy, mm, dd));
  switch (key) {
    case 'today': return { from: day(y, m, d), to: day(y, m, d) };
    case 'yesterday': return { from: day(y, m, d - 1), to: day(y, m, d - 1) };
    case 'this_week': {
      const back = (now.getDay() + 6) % 7;            // Montag = 0
      return { from: day(y, m, d - back), to: day(y, m, d - back + 6) };
    }
    case 'this_month': return { from: day(y, m, 1), to: day(y, m + 1, 0) };
    case 'last_month': return { from: day(y, m - 1, 1), to: day(y, m, 0) };
    case 'this_quarter': { const q = Math.floor(m / 3) * 3; return { from: day(y, q, 1), to: day(y, q + 3, 0) }; }
    case 'last_quarter': { const q = Math.floor(m / 3) * 3 - 3; return { from: day(y, q, 1), to: day(y, q + 3, 0) }; }
    case 'this_year': return { from: day(y, 0, 1), to: day(y, 11, 31) };
    case 'last_year': return { from: day(y - 1, 0, 1), to: day(y - 1, 11, 31) };
    case 'all': return { from: '', to: '' };
    case 'custom': return { from: custom.from || '', to: custom.to || '' };
  }
}

/** Welcher feste Zeitraum genau diese Grenzen hat — sonst 'custom' (beide leer: 'all'). */
export function matchingPeriodKey(range: DayRange, now: Date = new Date()): CalendarPeriodKey {
  if (!range.from && !range.to) return 'all';
  for (const { key } of CALENDAR_PERIODS) {
    if (key === 'custom' || key === 'all') continue;
    const r = calendarPeriodDays(key, now);
    if (r.from === range.from && r.to === range.to) return key;
  }
  return 'custom';
}

/**
 * Für die Business Reports: dieselben Kalendertage als ISO-Grenzen (lokale Mitternacht bis lokales Tagesende),
 * damit die bestehenden Vergleiche `when >= from && when <= to` auf gespeicherten Zeitstempeln gelten.
 * Offene Grenzen: von 1970 bzw. bis jetzt.
 */
export function dayRangeToIso(range: DayRange, now: Date = new Date()): { from: string; to: string } {
  const parse = (s: string) => { const [yy, mm, dd] = s.split('-').map(Number); return { yy, mm: mm - 1, dd }; };
  const from = range.from ? (() => { const x = parse(range.from); return new Date(x.yy, x.mm, x.dd).toISOString(); })() : '1970-01-01';
  const to = range.to ? (() => { const x = parse(range.to); return new Date(x.yy, x.mm, x.dd, 23, 59, 59, 999).toISOString(); })() : now.toISOString();
  return { from, to };
}
