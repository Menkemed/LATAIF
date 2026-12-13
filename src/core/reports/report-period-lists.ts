// ════════════════════════════════════════════════════════════════════════════
// REPORT-PERIOD-LISTS — Datumsfilter der Rechnungsliste und die Einzellisten unter den Business Reports
// (nur Anzeige, nichts wird gespeichert).
//
// • Rechnungsliste: Filter „von … bis …" auf den KALENDERTAG, den die Zeile zeigt (Endrechnung:
//   Endrechnungsdatum, sonst Rechnungstag) — dieselbe Ortszeit-Umrechnung wie Anzeige und Sortierung.
//   Beide Grenzen gehören dazu. Eine leere Grenze ist offen.
// • Reports: die Liste unter einem Report zeigt GENAU die Belege, die in seine Zahlen eingehen —
//   Sales/Profit/Tax: FINAL-Rechnungen mit derselben Periodenregel wie `computeSalesMetrics`;
//   Expenses: nicht stornierte Ausgaben mit Ausgabedatum in der Periode.
// ════════════════════════════════════════════════════════════════════════════
import type { Expense, ExpenseCategory } from '@/core/models/types';

/** Der angezeigte Kalendertag (Ortszeit, wie `toLocaleDateString`) als 'JJJJ-MM-TT'; ohne gültiges Datum ''. */
export function localDayOf(iso: string | null | undefined): string {
  if (!iso) return '';
  // Reines Datum ('2026-12-13') ist schon der Kalendertag — nicht über UTC verschieben.
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** true, wenn der Tag von `iso` in [from, to] liegt (beide 'JJJJ-MM-TT', leer = offen). Ohne Datum bei aktivem Filter: false. */
export function dayInRange(iso: string | null | undefined, from: string, to: string): boolean {
  if (!from && !to) return true;
  const day = localDayOf(iso);
  if (!day) return false;
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

export interface ReportPeriod { from: string; to: string }

interface PeriodInvoice { id: string; status: string; issuedAt?: string | null; createdAt?: string | null }

/** Wie `invoiceInPeriod` in sales-metrics: Rechnungstag (`issuedAt`, sonst `createdAt`), ohne Datum nicht ausgeschlossen. */
function invoiceInReportPeriod(inv: PeriodInvoice, period: ReportPeriod): boolean {
  const when = inv.issuedAt || inv.createdAt;
  if (!when) return true;
  return when >= period.from && when <= period.to;
}

/** Die FINAL-Rechnungen, die in Sales/Profit/Tax der Periode zählen — neueste zuerst. */
export function finalInvoicesInPeriod<T extends PeriodInvoice>(invoices: readonly T[], period: ReportPeriod): T[] {
  return invoices
    .filter(i => i.status === 'FINAL' && invoiceInReportPeriod(i, period))
    .sort((a, b) => String(b.issuedAt || b.createdAt || '').localeCompare(String(a.issuedAt || a.createdAt || ''))
      || String(b.id).localeCompare(String(a.id)));
}

type PeriodExpense = Pick<Expense, 'id' | 'category' | 'amount' | 'expenseDate' | 'status'>;

/** Nicht stornierte Ausgaben mit Ausgabedatum in der Periode — neueste zuerst. */
export function expensesInPeriod<T extends PeriodExpense>(expenses: readonly T[], period: ReportPeriod): T[] {
  // Periodengrenzen als Ortszeit-Kalendertag (z. B. „Today" = lokale Mitternacht, nicht der UTC-Vortag).
  const from = localDayOf(period.from);
  const to = localDayOf(period.to);
  return expenses
    .filter(e => e.status !== 'CANCELLED')
    .filter(e => { const d = String(e.expenseDate || '').slice(0, 10); return !!d && d >= from && d <= to; })
    .sort((a, b) => String(b.expenseDate || '').localeCompare(String(a.expenseDate || '')) || String(b.id).localeCompare(String(a.id)));
}

/** Summen je Kategorie aus genau dieser Ausgabenliste (wie `getTotalsByCategory`, aber für die Periode). */
export function expenseTotalsByCategory(expenses: readonly PeriodExpense[]): Record<ExpenseCategory, number> {
  const out: Partial<Record<ExpenseCategory, number>> = {};
  for (const e of expenses) {
    if (e.status === 'CANCELLED') continue;
    out[e.category] = (out[e.category] || 0) + e.amount;
  }
  return out as Record<ExpenseCategory, number>;
}
