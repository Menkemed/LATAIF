// Plan §Expenses + §Pay-Later — List + create modal mit Pay-Now/Later/Partial + Record-Payment
import { ChangePaymentMethod } from '@/components/payments/ChangePaymentMethod';
import { useEffect, useMemo, useState } from 'react';
import { usePermission } from '@/hooks/usePermission';
import { useSearchParams } from 'react-router-dom';
import { Wallet, Trash2, CreditCard, Repeat, Pause, Play, ChevronDown, ChevronUp } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { Card } from '@/components/ui/Card';
import { Bhd } from '@/components/ui/Bhd';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { useExpenseStore } from '@/stores/expenseStore';
import { useRecurringExpenseStore } from '@/stores/recurringExpenseStore';
import { useEmployeeStore } from '@/stores/employeeStore';
// v0.7.7 — Shared Pay-Modal. Vorher war das Pay-UI inline in dieser Datei;
// jetzt teilen ExpenseList / SupplierDetail / RepairDetail / OrderDetail
// dasselbe Modal damit eine Aenderung an der Payment-UX nur an einer Stelle
// passiert.
import { PayExpenseModal } from '@/components/expenses/PayExpenseModal';
import type { Expense, ExpenseCategory, RecurringExpenseTemplate } from '@/core/models/types';
import { isCapitalizedExpenseCategory } from '@/core/models/types';
import { matchesDeep } from '@/core/utils/deep-search';
// Slice B — Settlement-SSOT: settled = paid_amount (cash) + Σ credit-Einloesungen. paid_amount bleibt
// cash-only; ohne den credit-Anteil zeigte eine credit-beglichene Expense faelschlich "Unpaid".
import { computeExpenseSettlement } from '@/core/finance/expenseSettlement';
import { useSharedRead } from '@/core/data/shared-read';
import { creditPaidFor } from '@/core/data/domain-reads';
// CENTRAL-UI-PARITY R6D — Anlegen, Aendern, Pause/Resume sind je EINE Buchung (`expenses.create`,
// `expenses.update`, `expenses.template_create`, `expenses.template_update`): am Primary die
// Hausfolge in der Schreibreihenfolge, auf PC2 die Fernbuchung. Ein Modal schliesst NUR bei Erfolg.
import { useSharedWrites, fehlertext } from '@/core/data/shared-write';
import { readsFromPrimary } from '@/core/data/primary-source';
import { WriteError } from '@/components/shared/WriteError';
import { PAYABLES_OP } from '@/core/payables/payables-house';
import {
  runDueGeneratorOnPrimary, saveExpenseCreate, saveExpenseUpdate, saveTemplateCreate, saveTemplateUpdate, viaWrites,
} from '@/core/payables/payables-save';
import { useListState } from '@/hooks/useListNav';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { SortHeader } from '@/components/shared/SortHeader';
import { sortRows, NO_SORT, type SortState } from '@/core/utils/list-sort';
import { dayInRange } from '@/core/reports/report-period-lists';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

const CATEGORIES: { value: ExpenseCategory; label: string }[] = [
  { value: 'Rent',         label: 'Rent' },
  { value: 'Salary',       label: 'Salary' },
  { value: 'Utilities',    label: 'Utilities' },
  { value: 'CardFees',     label: 'Card Fees' },
  { value: 'RepairCosts',  label: 'Repair Costs' },
  { value: 'Transport',    label: 'Transport' },
  { value: 'Miscellaneous', label: 'Miscellaneous' },
];

type PayTiming = 'now' | 'later' | 'partial';
type DisplayStatus = 'Paid' | 'Partially Paid' | 'Unpaid' | 'Cancelled';

// Status aus der Settlement-SSOT (cash + credit), nicht aus paid_amount allein.
function deriveDisplayStatus(s: ReturnType<typeof computeExpenseSettlement>): DisplayStatus {
  if (s.status === 'CANCELLED') return 'Cancelled';
  if (s.status === 'PAID') return 'Paid';
  if (s.settled > 0) return 'Partially Paid';
  return 'Unpaid';
}

const STATUS_STYLE: Record<DisplayStatus, { fg: string; bg: string }> = {
  'Paid':            { fg: '#16A34A', bg: 'rgba(22,163,74,0.10)' },
  'Partially Paid':  { fg: '#FF8730', bg: 'rgba(255,135,48,0.10)' },
  'Unpaid':          { fg: '#DC2626', bg: 'rgba(220,38,38,0.08)' },
  'Cancelled':       { fg: '#6B7280', bg: 'rgba(107,114,128,0.10)' },
};

export function ExpenseList() {
  const { expenses, loadExpenses, deleteExpense, getTotalsByCategory, getExpensePayments } = useExpenseStore();
  const {
    templates: recurringTemplates,
    loadTemplates: loadRecurringTemplates,
    deleteTemplate: deleteRecurringTemplate,
  } = useRecurringExpenseStore();
  // Ein Waechter je Buchung, EIN Zustand fuer die Seite (busy sperrt die Knoepfe).
  const w = useSharedWrites();
  // Der Grund eines Neins: im offenen Modal (`fehler`) bzw. ueber der Liste (Pause/Resume).
  const [fehler, setFehler] = useState('');
  const [listFehler, setListFehler] = useState('');
  const { employees, loadEmployees } = useEmployeeStore();
  const activeEmployees = useMemo(
    () => employees.filter(e => e.employmentStatus !== 'inactive'),
    [employees]
  );
  const [search, setSearch] = useListState('search', '');
  const [categoryFilter, setCategoryFilter] = useListState<ExpenseCategory | ''>('categoryFilter', '');
  // UX-0136 — Datumsfilter (Ausgabedatum) und Spaltensortierung, beide bleiben beim Zurückgehen.
  const [dateFrom, setDateFrom] = useListState<string>('dateFrom', '');
  const [dateTo, setDateTo] = useListState<string>('dateTo', '');
  const [sort, setSort] = useListState<SortState>('sort', NO_SORT);
  const [showNew, setShowNew] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Partial<Expense>>({});
  const [form, setForm] = useState<Partial<Expense>>({
    category: 'Rent',
    paymentMethod: 'bank',
    expenseDate: new Date().toISOString().split('T')[0],
  });
  const [payTimingWahl, setPayTiming] = useState<PayTiming>('now');
  // B2/B3 Sicherheitsabschluss — ohne Zahlungsrecht nur „Pay later" (die Ausgabe entsteht offen; zahlen darf, wer payments.* hat).
  const perm = usePermission();
  const payTiming: PayTiming = perm.canRecordPayments ? payTimingWahl : 'later';
  const [partialAmount, setPartialAmount] = useState<number>(0);

  // Recurring-Form-State.
  // dayOfMonth wird primaer aus form.expenseDate abgeleitet (nicht hardcoded auf 1).
  // User kann den Day-Wert nachtraeglich ueberschreiben — manuelle Aenderung wird via
  // recurringDayOverridden festgehalten, damit nachfolgende Date-Aenderungen nicht
  // wieder ueberschreiben.
  const [recurringEnabled, setRecurringEnabled] = useState(false);
  const [recurringDayOfMonth, setRecurringDayOfMonth] = useState<number>(1);
  const [recurringDayOverridden, setRecurringDayOverridden] = useState(false);
  const [recurringEndDate, setRecurringEndDate] = useState<string>('');
  const [templatesExpanded, setTemplatesExpanded] = useState(true);
  const [editTemplateId, setEditTemplateId] = useState<string | null>(null);
  const [editTemplateForm, setEditTemplateForm] = useState<Partial<RecurringExpenseTemplate>>({});

  // v0.4.6 — Direkt-Sprung: der Dashboard-Button "Add Expense" navigiert mit
  // ?new=1 hierher und oeffnet sofort das New-Expense-Modal.
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setShowNew(true);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);
  // Direkt-Sprung auf eine Ausgabe (?focus=<id>, z. B. aus Business Reports oder dem Mitarbeiter):
  // öffnet dieselbe Ansicht wie ein Klick auf die Zeile, sobald die Ausgabe geladen ist.
  const focusId = searchParams.get('focus') || '';
  useEffect(() => {
    if (!focusId) return;
    const e = expenses.find(x => x.id === focusId);
    if (!e) return;
    setFehler(''); setEditId(e.id); setEditForm({ ...e });
    const next = new URLSearchParams(searchParams);
    next.delete('focus');
    setSearchParams(next, { replace: true });
  }, [focusId, expenses, searchParams, setSearchParams]);
  const [confirmDeleteTemplate, setConfirmDeleteTemplate] = useState<string | null>(null);

  // v0.7.7 — Record-Payment-State: nur noch die ID, das Modal verwaltet
  // Amount/Method selbst und ruft recordExpensePayment direkt.
  const [payExpenseId, setPayExpenseId] = useState<string | null>(null);

  useEffect(() => {
    loadExpenses();
    loadRecurringTemplates();
    loadEmployees();
    // Generator on mount — falls App noch nicht gelaufen ist seit dem 1. R6D: am Primary in der
    // Schreibreihenfolge (nie in die offene Klammer eines Fernauftrags); PC2 fuehrt keine Buecher.
    if (!readsFromPrimary()) void runDueGeneratorOnPrimary().catch(() => { /* der naechste Lauf holt es nach */ });
  }, [loadExpenses, loadRecurringTemplates, loadEmployees]);

  // Tag aus form.expenseDate ableiten und in recurringDayOfMonth spiegeln —
  // ausser User hat den Day-Wert manuell ueberschrieben. Greift wenn Recurring
  // erst aktiviert wird ODER wenn das Datum geaendert wird.
  useEffect(() => {
    if (!recurringEnabled) return;
    if (recurringDayOverridden) return;
    const iso = form.expenseDate;
    if (!iso) return;
    const day = parseInt(iso.split('-')[2] || '0', 10);
    if (day >= 1 && day <= 31) setRecurringDayOfMonth(day);
  }, [recurringEnabled, recurringDayOverridden, form.expenseDate]);

  // Salary-Auto-Prefill: bei Wahl eines Employee die base_salary ins Amount-Feld
  // uebernehmen, wenn Amount noch leer/0 ist. employeeId wird zurueckgesetzt
  // wenn category != 'Salary' (sonst stehen bleiben würde Daten-Bug bei Switches).
  useEffect(() => {
    if (form.category !== 'Salary' && form.employeeId) {
      setForm(f => ({ ...f, employeeId: undefined }));
    }
  }, [form.category]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!form.employeeId) return;
    const emp = activeEmployees.find(e => e.id === form.employeeId);
    if (emp && emp.baseSalary != null && (!form.amount || form.amount <= 0)) {
      setForm(f => ({ ...f, amount: emp.baseSalary }));
    }
  }, [form.employeeId]); // eslint-disable-line react-hooks/exhaustive-deps

  const filteredUnsorted = useMemo(() => {
    let r = expenses;
    if (categoryFilter) r = r.filter(e => e.category === categoryFilter);
    if (dateFrom || dateTo) r = r.filter(e => dayInRange(e.expenseDate, dateFrom, dateTo));
    if (search) r = r.filter(e => matchesDeep(e, search));
    return r;
  }, [expenses, search, categoryFilter, dateFrom, dateTo]);

  // Credit-Einloesungen je Expense gebuendelt (EINE GROUP-BY-Query, kein N+1) → Settlement je Expense.
  // CENTRAL-UI-PARITY R4A — wie viel mit Guthaben beglichen wurde, kommt aus der gemeinsamen
  // Kernauskunft; die Abrechnung darauf (`computeExpenseSettlement`) rechnet nur.
  const guthaben = useSharedRead('expenses.credit_paid.get', {}, creditPaidFor, { byExpense: {} }, [expenses]);
  const creditPaidMap = useMemo(() => new Map(Object.entries(guthaben.byExpense)), [guthaben]);
  const settlementByExpense = useMemo(() => {
    const m = new Map<string, ReturnType<typeof computeExpenseSettlement>>();
    for (const e of expenses) {
      m.set(e.id, computeExpenseSettlement(e.amount, e.paidAmount || 0, creditPaidMap.get(e.id) || 0, e.status));
    }
    return m;
  }, [expenses, creditPaidMap]);

  const filtered = useMemo(() => sortRows(filteredUnsorted, sort, {
    number: (e) => e.expenseNumber,
    date: (e) => e.expenseDate,
    category: (e) => e.category,
    amount: (e) => e.amount,
    paid: (e) => settlementByExpense.get(e.id)?.settled ?? 0,
    remaining: (e) => settlementByExpense.get(e.id)?.remaining ?? 0,
    status: (e) => e.status === 'CANCELLED' ? 'Cancelled' : deriveDisplayStatus(settlementByExpense.get(e.id) || computeExpenseSettlement(e.amount, e.paidAmount || 0, 0, e.status)),
  }), [filteredUnsorted, sort, settlementByExpense]);
  // UX-0136 — Summen der ANGEZEIGTEN Ausgaben (stornierte zählen nicht, wie oben).
  const listFiltered = !!(categoryFilter || dateFrom || dateTo || search);
  const listTotals = useMemo(() => filtered.filter(e => e.status !== 'CANCELLED').reduce((s, e) => {
    const st = settlementByExpense.get(e.id);
    return { amount: s.amount + e.amount, paid: s.paid + (st?.settled || 0), remaining: s.remaining + (st?.remaining || 0) };
  }, { amount: 0, paid: 0, remaining: 0 }), [filtered, settlementByExpense]);

  const totals = getTotalsByCategory();
  const grandTotal = Object.values(totals).reduce((s, v) => s + v, 0);
  // v0.8.1 — kapitalisierte Kosten (Inventory: fließen in Lagerwert→COGS, types.ts
  // CAPITALIZED_EXPENSE_CATEGORIES) getrennt ausweisen: die Karten zeigen bewusst nur
  // operative Kategorien (kein Doppelzählen mit der Verkaufsmarge) — ohne den Split
  // widersprachen sich Header-Total (inkl. Inventory) und Karten-Summen (alle 0).
  const capitalizedTotal = Object.entries(totals)
    .filter(([cat]) => isCapitalizedExpenseCategory(cat))
    .reduce((s, [, v]) => s + v, 0);
  const operatingTotal = grandTotal - capitalizedTotal;
  // Settlement-SSOT: "paid" = cash+credit, "open" = Rest danach (sonst unter-meldet die Statistik
  // den echten Zahlungsstatus, wenn Credits eingeloest wurden).
  const totalPaid = expenses.filter(e => e.status !== 'CANCELLED')
    .reduce((s, e) => s + (settlementByExpense.get(e.id)?.settled || 0), 0);
  const totalUnpaid = expenses.filter(e => e.status !== 'CANCELLED')
    .reduce((s, e) => s + (settlementByExpense.get(e.id)?.remaining || 0), 0);

  // R6D — die Maske schickt die ABSICHT (Zahlweise, ggf. „jetzt bezahlt"), nicht das Ergebnis: die
  // Erstzahlung leitet der Primary ab. Eine Teilzahlung ausserhalb 0 < x ≤ Betrag wird abgewiesen
  // (vorher still auf den Betrag gekappt bzw. zu „later").
  async function handleCreate() {
    if (!form.amount || form.amount <= 0 || w.busy) return;
    setFehler('');
    if (form.category === 'Salary' && !form.employeeId) {
      setFehler('Salary expenses require an employee. Pick one or change the category.');
      return;
    }
    const today = new Date().toISOString().split('T')[0];
    let r;
    if (recurringEnabled) {
      // Recurring: Vorlage + die faelligen Monate (erste Instanz auf dem User-Datum = start_date,
      // danach day_of_month) in EINER Buchung.
      if (payTiming === 'partial') {
        setFehler('Partial payment is not available for recurring expenses — choose Pay now or Pay later.');
        return;
      }
      r = await saveTemplateCreate(viaWrites(w, PAYABLES_OP.EXPENSES_TEMPLATE_CREATE), {
        category: form.category || 'Rent',
        amount: form.amount,
        paymentMethod: form.paymentMethod || 'bank',
        payNowDefault: payTiming === 'now',
        description: form.description,
        dayOfMonth: recurringDayOfMonth,
        startDate: form.expenseDate || today,
        endDate: recurringEndDate || undefined,
        employeeId: form.employeeId,
      });
    } else {
      r = await saveExpenseCreate(viaWrites(w, PAYABLES_OP.EXPENSES_CREATE), {
        category: form.category,
        amount: form.amount,
        paymentMethod: form.paymentMethod || 'bank',
        expenseDate: form.expenseDate || today,
        description: form.description,
        timing: payTiming,
        partialAmount,
        employeeId: form.employeeId,
      });
    }
    if (r.kind !== 'ok') { setFehler(fehlertext(r)); return; }
    setForm({
      category: 'Rent',
      paymentMethod: 'bank',
      expenseDate: today,
    });
    setPayTiming('now');
    setPartialAmount(0);
    setRecurringEnabled(false);
    setRecurringDayOfMonth(1);
    setRecurringDayOverridden(false);
    setRecurringEndDate('');
    setShowNew(false);
  }

  // „Pause"/„Resume" — der ZIELWERT, kein Umschalter: eine Wiederholung schaltet nicht zurueck, und
  // Resume holt die Pausenmonate nicht nach.
  async function toggleTemplate(t: RecurringExpenseTemplate) {
    if (w.busy) return;
    setListFehler('');
    const r = await saveTemplateUpdate(viaWrites(w, PAYABLES_OP.EXPENSES_TEMPLATE_UPDATE), t, { active: !t.active });
    if (r.kind !== 'ok') setListFehler(fehlertext(r));
  }

  // „Edit Recurring Template → Save": nur das Geaenderte, nie `lastGeneratedPeriod` / `active`
  // aus dem Stand beim Oeffnen.
  async function saveTemplateEdit() {
    if (!editTemplateId || w.busy) return;
    const base = recurringTemplates.find(t => t.id === editTemplateId);
    if (!base) return;
    setFehler('');
    if (editTemplateForm.category === 'Salary' && !editTemplateForm.employeeId) {
      setFehler('Salary templates require an employee.');
      return;
    }
    const { active: _stand, lastGeneratedPeriod: _haus, ...formular } = editTemplateForm;
    void _stand; void _haus;
    const r = await saveTemplateUpdate(viaWrites(w, PAYABLES_OP.EXPENSES_TEMPLATE_UPDATE), base, formular);
    if (r.kind !== 'ok') { setFehler(fehlertext(r)); return; }
    setEditTemplateId(null);
  }

  // „Edit Expense → Save": nur die geaenderten Formularfelder, gegen die gesehene Fassung.
  async function saveExpenseEdit() {
    if (!editId || w.busy) return;
    const base = expenses.find(e => e.id === editId);
    if (!base) return;
    setFehler('');
    const r = await saveExpenseUpdate(viaWrites(w, PAYABLES_OP.EXPENSES_UPDATE), base, editForm);
    if (r.kind !== 'ok') { setFehler(fehlertext(r)); return; }
    setEditId(null);
  }

  function openPaymentModal(expenseId: string) {
    setPayExpenseId(expenseId);
  }

  return (
    <PageLayout
      title="Expenses"
      subtitle={capitalizedTotal > 0.005
        ? `${expenses.length} records · ${fmt(operatingTotal)} operating · ${fmt(capitalizedTotal)} capitalized (→ stock/COGS) · ${fmt(totalPaid)} paid · ${fmt(totalUnpaid)} open`
        : `${expenses.length} records · ${fmt(grandTotal)} total · ${fmt(totalPaid)} paid · ${fmt(totalUnpaid)} open`}
      showSearch onSearch={setSearch} searchValue={search} searchPlaceholder="Search description, number, reference..."
      actions={
        <div className="flex gap-2 items-center">
          <div className="flex gap-1" style={{ marginRight: 4 }}>
            <button onClick={() => setCategoryFilter('')}
              className="cursor-pointer transition-all"
              style={{
                padding: '6px 12px', borderRadius: 999, fontSize: 12,
                border: `1px solid ${!categoryFilter ? '#0F0F10' : 'transparent'}`,
                color: !categoryFilter ? '#0F0F10' : '#6B7280',
                background: !categoryFilter ? 'rgba(15,15,16,0.06)' : 'transparent',
              }}>All</button>
            {CATEGORIES.map(c => (
              <button key={c.value} onClick={() => setCategoryFilter(c.value)}
                className="cursor-pointer transition-all"
                style={{
                  padding: '6px 12px', borderRadius: 999, fontSize: 12,
                  border: `1px solid ${categoryFilter === c.value ? '#0F0F10' : 'transparent'}`,
                  color: categoryFilter === c.value ? '#0F0F10' : '#6B7280',
                  background: categoryFilter === c.value ? 'rgba(15,15,16,0.06)' : 'transparent',
                }}>{c.label}</button>
            ))}
            {/* v0.8.1 — Inventory (kapitalisiert) filterbar machen, sobald vorhanden:
                die Rows erschienen sonst nur unter „All" ohne erkennbare Kategorie. */}
            {(totals.Inventory || 0) > 0 && (
              <button onClick={() => setCategoryFilter('Inventory')}
                className="cursor-pointer transition-all"
                style={{
                  padding: '6px 12px', borderRadius: 999, fontSize: 12,
                  border: `1px solid ${categoryFilter === 'Inventory' ? '#0F0F10' : 'transparent'}`,
                  color: categoryFilter === 'Inventory' ? '#0F0F10' : '#6B7280',
                  background: categoryFilter === 'Inventory' ? 'rgba(15,15,16,0.06)' : 'transparent',
                }}>Inventory</button>
            )}
          </div>
          <Button variant="primary" onClick={() => { setFehler(''); setShowNew(true); }} data-expense-new-open>New Expense</Button>
        </div>
      }
    >
      <WriteError text={listFehler} />
      {/* Category summary — operative Kategorien; Inventory (kapitalisiert) als
          eigene, abgesetzte Karte nur wenn vorhanden (fließt in Lagerwert→COGS,
          zählt bewusst NICHT zu den Betriebskosten = kein Doppelzählen). */}
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${CATEGORIES.length + ((totals.Inventory || 0) > 0 ? 1 : 0)}, 1fr)`, gap: 12, marginBottom: 24 }}>
        {CATEGORIES.map(c => (
          <div key={c.value} style={{
            padding: '12px 14px', background: '#FFFFFF', border: '1px solid #E5E9EE', borderRadius: 12,
          }}>
            <span className="text-overline">{c.label}</span>
            <div className="font-display" style={{ fontSize: 18, color: '#0F0F10', marginTop: 4 }}>
              <Bhd v={totals[c.value] || 0}/>
            </div>
            <span style={{ fontSize: 10, color: '#6B7280' }}>BHD</span>
          </div>
        ))}
        {(totals.Inventory || 0) > 0 && (
          <div data-testid="inventory-capitalized-card" style={{
            padding: '12px 14px', background: 'rgba(61,127,255,0.04)', border: '1px dashed #3D7FFF', borderRadius: 12,
          }}>
            <span className="text-overline" style={{ color: '#3D7FFF' }}>Inventory</span>
            <div className="font-display" style={{ fontSize: 18, color: '#0F0F10', marginTop: 4 }}>
              <Bhd v={totals.Inventory || 0}/>
            </div>
            <span style={{ fontSize: 10, color: '#3D7FFF' }}>BHD · capitalized → stock/COGS</span>
          </div>
        )}
      </div>

      {/* Recurring Templates Section */}
      {recurringTemplates.length > 0 && (
        <Card noPadding style={{ marginBottom: 24 }}>
          <div
            className="cursor-pointer"
            onClick={() => setTemplatesExpanded(v => !v)}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '12px 16px', borderBottom: templatesExpanded ? '1px solid #E5E9EE' : 'none',
            }}
          >
            <div className="flex items-center gap-2">
              <Repeat size={14} style={{ color: '#715DE3' }} />
              <span style={{ fontSize: 13, fontWeight: 500, color: '#0F0F10' }}>Recurring expenses</span>
              <span style={{ fontSize: 11, color: '#6B7280' }}>
                · {recurringTemplates.filter(t => t.active).length} active · {recurringTemplates.filter(t => !t.active).length} paused
              </span>
            </div>
            {templatesExpanded ? <ChevronUp size={14} style={{ color: '#6B7280' }} /> : <ChevronDown size={14} style={{ color: '#6B7280' }} />}
          </div>

          {templatesExpanded && (
            <div>
              <div style={{
                display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,0.9fr) minmax(0,1.4fr) minmax(0,1fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.7fr)',
                gap: 12, padding: '10px 16px', borderBottom: '1px solid #E5E9EE',
              }}>
                {['CATEGORY', 'AMOUNT', 'DESCRIPTION', 'SCHEDULE', 'PAY MODE', 'STATUS', ''].map(h => (
                  <span key={h} className="text-overline">{h}</span>
                ))}
              </div>
              {recurringTemplates.map(t => (
                <div key={t.id} style={{
                  display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,0.9fr) minmax(0,1.4fr) minmax(0,1fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.7fr)',
                  gap: 12, padding: '12px 16px', alignItems: 'center',
                  borderBottom: '1px solid rgba(229,225,214,0.6)',
                  opacity: t.active ? 1 : 0.55,
                }}>
                  <span style={{ fontSize: 13, color: '#0F0F10' }}>
                    {CATEGORIES.find(c => c.value === t.category)?.label || t.category}
                    {t.employeeId && (
                      <span style={{ display: 'block', fontSize: 10, color: '#6B7280' }}>
                        {employees.find(e => e.id === t.employeeId)?.name || '—'}
                      </span>
                    )}
                  </span>
                  <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={t.amount}/></span>
                  <span style={{ fontSize: 12, color: '#4B5563', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.description || '—'}
                  </span>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>
                    Day {t.dayOfMonth} · monthly
                    {t.endDate && <div style={{ fontSize: 10, color: '#9CA3AF' }}>until {t.endDate}</div>}
                  </span>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>
                    {t.payNowDefault ? `Pay now · ${t.paymentMethod}` : 'Payable'}
                  </span>
                  <span style={{
                    padding: '3px 10px', borderRadius: 999, fontSize: 11, fontWeight: 500,
                    color: t.active ? '#16A34A' : '#6B7280',
                    background: t.active ? 'rgba(22,163,74,0.10)' : 'rgba(107,114,128,0.10)',
                    border: `1px solid ${t.active ? 'rgba(22,163,74,0.30)' : 'rgba(107,114,128,0.30)'}`,
                    width: 'fit-content',
                  }}>{t.active ? 'Active' : 'Paused'}</span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => void toggleTemplate(t)}
                      disabled={w.busy}
                      data-template-toggle={t.id}
                      data-template-active={t.active ? '1' : '0'}
                      title={t.active ? 'Pause' : 'Resume'}
                      className="cursor-pointer"
                      style={{
                        padding: '4px 6px', fontSize: 11, border: '1px solid #D5D9DE',
                        color: t.active ? '#FF8730' : '#16A34A', borderRadius: 4, background: 'none',
                      }}
                    >
                      {t.active ? <Pause size={12} /> : <Play size={12} />}
                    </button>
                    <button
                      onClick={() => { setFehler(''); setEditTemplateId(t.id); setEditTemplateForm({ ...t }); }}
                      data-template-edit={t.id}
                      title="Edit"
                      className="cursor-pointer"
                      style={{
                        padding: '4px 8px', fontSize: 10, border: '1px solid #D5D9DE',
                        color: '#4B5563', borderRadius: 4, background: 'none',
                      }}>Edit</button>
                    <button
                      onClick={() => setConfirmDeleteTemplate(t.id)}
                      title="Delete template"
                      {...primaryOnlyDeleteProps()}
                      className="cursor-pointer"
                      style={{ background: 'none', border: 'none', color: '#6B7280' }}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <DateRangeFilter from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t); }} testId="expenses">
        <span data-expense-date-count style={{ fontSize: 12, color: '#4B5563' }}>{filtered.length} expense{filtered.length === 1 ? '' : 's'} in this period</span>
      </DateRangeFilter>

      {filtered.length === 0 ? (
        <div style={{ padding: '60px 0', textAlign: 'center' }}>
          <Wallet size={36} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 12px' }} />
          <p style={{ fontSize: 13, color: '#6B7280' }}>
            {search || categoryFilter || dateFrom || dateTo ? 'No expenses match your filters.' : 'No expenses recorded yet.'}
          </p>
        </div>
      ) : (
        <Card noPadding>
          <div style={{
            display: 'grid', gridTemplateColumns: 'minmax(0,0.9fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1.6fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,1.1fr) minmax(0,0.5fr)',
            gap: 12, padding: '12px 16px', borderBottom: '1px solid #E5E9EE',
          }}>
            {([['NUMBER', 'number'], ['DATE', 'date'], ['CATEGORY', 'category'], ['DESCRIPTION', ''], ['AMOUNT', 'amount'], ['PAID', 'paid'], ['REMAINING', 'remaining'], ['STATUS', 'status'], ['', '']] as const).map(([h, k], i) => (
              <SortHeader key={h || `c${i}`} label={h} sortKey={k || undefined} sort={sort} onSort={setSort} />
            ))}
          </div>
          {filtered.map(e => {
            const settlement = settlementByExpense.get(e.id) || computeExpenseSettlement(e.amount, e.paidAmount || 0, 0, e.status);
            const remaining = settlement.remaining;
            const settled = settlement.settled;
            const displayStatus = deriveDisplayStatus(settlement);
            const statusStyle = STATUS_STYLE[displayStatus];
            const canPay = displayStatus === 'Unpaid' || displayStatus === 'Partially Paid';
            return (
              <div key={e.id} className="cursor-pointer transition-colors" style={{
                display: 'grid', gridTemplateColumns: 'minmax(0,0.9fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1.6fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,1.1fr) minmax(0,0.5fr)',
                gap: 12, padding: '12px 16px', alignItems: 'center',
                borderBottom: '1px solid rgba(229,225,214,0.6)',
              }}
              onClick={() => { setFehler(''); setEditId(e.id); setEditForm({ ...e }); }}
              data-expense-row={e.id}
              onMouseEnter={ev => (ev.currentTarget.style.background = 'rgba(15,15,16,0.03)')}
              onMouseLeave={ev => (ev.currentTarget.style.background = 'transparent')}>
                {/* v0.8.1 — ellipsis greift nicht auf Flex-Containern: Text in inneren
                    span, sonst wird die Nummer hart abgeschnitten (EXP-2026-0000…) und
                    verschiedene Nummern sehen identisch aus. Tooltip zeigt die volle. */}
                <span className="font-mono flex items-center gap-1" style={{ fontSize: 12, color: '#0F0F10', minWidth: 0 }} title={e.expenseNumber}>
                  {e.recurringTemplateId && <Repeat size={10} style={{ color: '#715DE3', flexShrink: 0 }} />}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.expenseNumber}</span>
                </span>
                <span style={{ fontSize: 12, color: '#4B5563' }}>{e.expenseDate}</span>
                <span style={{ fontSize: 12, color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{CATEGORIES.find(c => c.value === e.category)?.label || e.category}</span>
                <span style={{ fontSize: 12, color: '#4B5563', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.description || '—'}</span>
                <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={e.amount}/></span>
                <span className="font-mono" style={{ fontSize: 13, color: settled > 0 ? '#16A34A' : '#9CA3AF' }}><Bhd v={settled}/></span>
                <span className="font-mono" style={{ fontSize: 13, color: remaining > 0.005 ? '#DC2626' : '#9CA3AF' }}>
                  {remaining > 0.005 ? fmt(remaining) : '—'}
                </span>
                <div className="flex items-center gap-1" style={{ minWidth: 0 }}>
                  <span style={{
                    padding: '3px 10px', borderRadius: 999, fontSize: 11, fontWeight: 500,
                    color: statusStyle.fg, background: statusStyle.bg,
                    border: `1px solid ${statusStyle.fg}33`, whiteSpace: 'nowrap',
                  }}>{displayStatus}</span>
                  {canPay && (
                    <button onClick={(ev) => { ev.stopPropagation(); openPaymentModal(e.id); }}
                      data-expense-pay-open={e.id}
                      title="Record payment"
                      className="cursor-pointer" style={{
                        padding: '3px 6px', fontSize: 10, border: '1px solid #16A34A',
                        color: '#16A34A', borderRadius: 4, background: 'none',
                      }}><CreditCard size={11} /></button>
                  )}
                </div>
                <button {...primaryOnlyDeleteProps()} onClick={(ev) => { ev.stopPropagation(); setConfirmDelete(e.id); }} className="cursor-pointer"
                  style={{ background: 'none', border: 'none', color: '#6B7280' }}>
                  <Trash2 size={14} />
                </button>
              </div>
            );
          })}
          {listFiltered && (
            <div data-expense-list-totals style={{
              display: 'grid', gridTemplateColumns: 'minmax(0,0.9fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1.6fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,1.1fr) minmax(0,0.5fr)',
              gap: 12, padding: '12px 16px', alignItems: 'center', borderTop: '2px solid #E5E9EE', background: 'rgba(15,15,16,0.02)',
            }}>
              <span style={{ gridColumn: 'span 4', fontSize: 12, color: '#4B5563' }}>{filtered.length} listed · total of listed expenses (cancelled excluded)</span>
              <span className="font-mono" data-expense-amount-sum={listTotals.amount.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}><Bhd v={listTotals.amount}/></span>
              <span className="font-mono" data-expense-paid-sum={listTotals.paid.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: '#16A34A' }}><Bhd v={listTotals.paid}/></span>
              <span className="font-mono" data-expense-remaining-sum={listTotals.remaining.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: listTotals.remaining > 0.005 ? '#DC2626' : '#9CA3AF' }}><Bhd v={listTotals.remaining}/></span>
              <span /><span />
            </div>
          )}
        </Card>
      )}

      {/* New Expense Modal */}
      <Modal open={showNew} onClose={() => setShowNew(false)} title="New Expense" width={520}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>CATEGORY</span>
            <div className="flex flex-wrap gap-2" style={{ marginTop: 6 }}>
              {CATEGORIES.map(c => (
                <button key={c.value} onClick={() => setForm({ ...form, category: c.value })}
                  data-expense-category={c.value}
                  className="cursor-pointer rounded"
                  style={{
                    padding: '6px 12px', fontSize: 12,
                    border: `1px solid ${form.category === c.value ? '#0F0F10' : '#D5D9DE'}`,
                    color: form.category === c.value ? '#0F0F10' : '#6B7280',
                    background: form.category === c.value ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{c.label}</button>
              ))}
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            <Input required label="AMOUNT (BHD)" type="number" step="0.01" placeholder="0.00"
              value={form.amount ?? ''} onChange={e => setForm({ ...form, amount: parseFloat(e.target.value) || 0 })} data-expense-amount />
            <Input required label="DATE" type="date" value={form.expenseDate || ''} onChange={e => setForm({ ...form, expenseDate: e.target.value })} data-expense-date />
          </div>

          {/* Pay-Timing */}
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>PAYMENT TIMING</span>
            <div className="flex gap-2" style={{ marginTop: 6, flexWrap: 'wrap' }}>
              {(['now', 'later', 'partial'] as const).map(t => {
                const active = payTiming === t;
                const label = t === 'now' ? 'Pay now (full)' : t === 'later' ? 'Pay later' : 'Partial payment';
                return (
                  <button key={t} onClick={() => setPayTiming(t)}
                    disabled={t !== 'later' && !perm.canRecordPayments}
                    title={t !== 'later' && !perm.canRecordPayments ? 'Your role may not record payments — save as Pay later' : undefined}
                    data-expense-timing={t}
                    className="cursor-pointer rounded"
                    style={{
                      padding: '7px 14px', fontSize: 12,
                      border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                      color: active ? '#0F0F10' : '#6B7280',
                      background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                    }}>{label}</button>
                );
              })}
            </div>
            {payTiming === 'partial' && (
              <div style={{ marginTop: 10 }}>
                <Input label="PAID NOW (BHD)" type="number" step="0.01" placeholder="0.00"
                  value={partialAmount || ''} onChange={e => setPartialAmount(parseFloat(e.target.value) || 0)} data-expense-partial />
                <span style={{ fontSize: 11, color: '#6B7280', marginTop: 4, display: 'block' }}>
                  Remaining will be tracked as open in /payables until fully paid.
                </span>
              </div>
            )}
            {payTiming === 'later' && (
              <span style={{ fontSize: 11, color: '#FF8730', marginTop: 6, display: 'block' }}>
                ⚠ Wird als Unpaid in /payables erscheinen bis bezahlt.
              </span>
            )}
          </div>

          {payTiming !== 'later' && (
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>PAID FROM</span>
              <div className="flex gap-2" style={{ marginTop: 6 }}>
                {(['cash', 'bank', 'benefit'] as const).map(m => {
                  const active = form.paymentMethod === m;
                  return (
                    <button key={m} onClick={() => setForm({ ...form, paymentMethod: m })}
                      data-expense-method={m}
                      className="cursor-pointer rounded"
                      style={{
                        padding: '8px 16px', fontSize: 13,
                        border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                        color: active ? '#0F0F10' : '#6B7280',
                        background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                      }}>{m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : 'Benefit'}</button>
                  );
                })}
              </div>
            </div>
          )}

          <Input label="DESCRIPTION" placeholder="e.g. April office rent"
            value={form.description || ''} onChange={e => setForm({ ...form, description: e.target.value })} data-expense-description />

          {form.category === 'Salary' && (
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>EMPLOYEE *</span>
              {activeEmployees.length === 0 ? (
                <div style={{
                  padding: '10px 12px', borderRadius: 6,
                  border: '1px solid rgba(220,38,38,0.30)',
                  background: 'rgba(220,38,38,0.06)',
                  fontSize: 12, color: '#0F0F10',
                }}>
                  No active employees yet. <a href="/employees" style={{ color: '#3D7FFF' }}>Add an employee</a> first.
                </div>
              ) : (
                <select
                  value={form.employeeId || ''}
                  onChange={e => setForm({ ...form, employeeId: e.target.value || undefined })}
                  data-expense-employee
                  style={{
                    width: '100%', padding: '10px 12px', fontSize: 13,
                    border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF', color: '#0F0F10',
                  }}
                >
                  <option value="">— Select employee —</option>
                  {activeEmployees.map(emp => (
                    <option key={emp.id} value={emp.id}>
                      {emp.name}{emp.role ? ` · ${emp.role}` : ''}{emp.baseSalary != null ? ` · ${fmt(emp.baseSalary)} BHD` : ''}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {/* Recurring Section */}
          <div style={{
            padding: '12px 14px', borderRadius: 8,
            border: `1px solid ${recurringEnabled ? 'rgba(113,93,227,0.40)' : '#E5E9EE'}`,
            background: recurringEnabled ? 'rgba(113,93,227,0.04)' : 'transparent',
          }}>
            <label className="flex items-center gap-2 cursor-pointer" style={{ fontSize: 13, color: '#0F0F10' }}>
              <input
                type="checkbox"
                checked={recurringEnabled}
                onChange={e => setRecurringEnabled(e.target.checked)}
                data-expense-recurring
                style={{ accentColor: '#715DE3' }}
              />
              <Repeat size={13} style={{ color: '#715DE3' }} />
              Repeat monthly
              <span style={{ fontSize: 11, color: '#6B7280', marginLeft: 4 }}>
                (e.g. rent, salary, utilities)
              </span>
            </label>

            {recurringEnabled && (
              <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <Input
                  label="DAY OF MONTH (FOLLOWING MONTHS)" type="number" min="1" max="31"
                  value={recurringDayOfMonth || 1}
                  onChange={e => {
                    const v = Math.max(1, Math.min(31, parseInt(e.target.value) || 1));
                    setRecurringDayOfMonth(v);
                    setRecurringDayOverridden(true);
                  }}
                  data-template-day
                />
                <Input
                  label="END DATE (OPTIONAL)" type="date"
                  value={recurringEndDate}
                  onChange={e => setRecurringEndDate(e.target.value)}
                  data-template-end
                />
                <span style={{ gridColumn: '1 / -1', fontSize: 11, color: '#6B7280' }}>
                  First instance uses the <strong>Date</strong> above ({form.expenseDate || 'today'}).
                  Following months land on day {recurringDayOfMonth} (clamped if month is shorter — Feb 31 → 28/29).
                  Each month creates a new expense, {payTiming === 'now' ? 'paid immediately' : 'as a payable'}.
                </span>
              </div>
            )}
          </div>

          <WriteError text={fehler} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowNew(false)} disabled={w.busy}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleCreate()} disabled={w.busy || !form.amount || form.amount <= 0} data-expense-create-save>
              {w.busy ? 'Saving…' : recurringEnabled ? 'Create Recurring' : 'Create Expense'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Edit Recurring Template Modal */}
      <Modal open={!!editTemplateId} onClose={() => setEditTemplateId(null)} title="Edit Recurring Template" width={500}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>CATEGORY</span>
            <div className="flex flex-wrap gap-2" style={{ marginTop: 6 }}>
              {CATEGORIES.map(c => (
                <button key={c.value} onClick={() => setEditTemplateForm({ ...editTemplateForm, category: c.value })}
                  className="cursor-pointer rounded"
                  style={{
                    padding: '6px 12px', fontSize: 12,
                    border: `1px solid ${editTemplateForm.category === c.value ? '#0F0F10' : '#D5D9DE'}`,
                    color: editTemplateForm.category === c.value ? '#0F0F10' : '#6B7280',
                    background: editTemplateForm.category === c.value ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{c.label}</button>
              ))}
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Input label="AMOUNT (BHD)" type="number" step="0.01"
              value={editTemplateForm.amount ?? ''}
              onChange={e => setEditTemplateForm({ ...editTemplateForm, amount: parseFloat(e.target.value) || 0 })} data-template-edit-amount />
            <Input label="DAY OF MONTH" type="number" min="1" max="31"
              value={editTemplateForm.dayOfMonth ?? 1}
              onChange={e => setEditTemplateForm({ ...editTemplateForm, dayOfMonth: Math.max(1, Math.min(31, parseInt(e.target.value) || 1)) })} data-template-edit-day />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Input label="START DATE" type="date"
              value={editTemplateForm.startDate || ''}
              onChange={e => setEditTemplateForm({ ...editTemplateForm, startDate: e.target.value })} />
            <Input label="END DATE (OPTIONAL)" type="date"
              value={editTemplateForm.endDate || ''}
              onChange={e => setEditTemplateForm({ ...editTemplateForm, endDate: e.target.value })} />
          </div>
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>PAY MODE</span>
            <div className="flex gap-2" style={{ marginTop: 6 }}>
              {([
                { v: true,  label: 'Pay now (auto)' },
                { v: false, label: 'Pay later (Payable)' },
              ] as const).map(opt => {
                const active = (editTemplateForm.payNowDefault ?? false) === opt.v;
                return (
                  <button key={String(opt.v)} onClick={() => setEditTemplateForm({ ...editTemplateForm, payNowDefault: opt.v })}
                    className="cursor-pointer rounded"
                    style={{
                      padding: '7px 14px', fontSize: 12,
                      border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                      color: active ? '#0F0F10' : '#6B7280',
                      background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                    }}>{opt.label}</button>
                );
              })}
            </div>
          </div>
          {editTemplateForm.payNowDefault && (
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>PAID FROM</span>
              <div className="flex gap-2" style={{ marginTop: 6 }}>
                {(['cash', 'bank', 'benefit'] as const).map(m => {
                  const active = editTemplateForm.paymentMethod === m;
                  return (
                    <button key={m} onClick={() => setEditTemplateForm({ ...editTemplateForm, paymentMethod: m })}
                      className="cursor-pointer rounded"
                      style={{
                        padding: '8px 16px', fontSize: 13,
                        border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                        color: active ? '#0F0F10' : '#6B7280',
                        background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                      }}>{m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : 'Benefit'}</button>
                  );
                })}
              </div>
            </div>
          )}
          <Input label="DESCRIPTION"
            value={editTemplateForm.description || ''}
            onChange={e => setEditTemplateForm({ ...editTemplateForm, description: e.target.value })} />
          {editTemplateForm.category === 'Salary' && (
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>EMPLOYEE *</span>
              <select
                value={editTemplateForm.employeeId || ''}
                onChange={e => setEditTemplateForm({ ...editTemplateForm, employeeId: e.target.value || undefined })}
                style={{
                  width: '100%', padding: '10px 12px', fontSize: 13,
                  border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF', color: '#0F0F10',
                }}
              >
                <option value="">— Select employee —</option>
                {activeEmployees.map(emp => (
                  <option key={emp.id} value={emp.id}>
                    {emp.name}{emp.role ? ` · ${emp.role}` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
          <span style={{ fontSize: 11, color: '#6B7280' }}>
            Changes apply only to <strong>future</strong> instances. Existing expenses already created stay as-is.
          </span>
          <WriteError text={fehler} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setEditTemplateId(null)} disabled={w.busy}>Cancel</Button>
            <Button variant="primary" onClick={() => void saveTemplateEdit()} disabled={w.busy} data-template-save>
              {w.busy ? 'Saving…' : 'Save Changes'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Delete Template Confirmation */}
      <Modal open={!!confirmDeleteTemplate} onClose={() => setConfirmDeleteTemplate(null)} title="Delete recurring template?" width={420}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <p style={{ fontSize: 13, color: '#4B5563', margin: 0 }}>
            The template will stop generating new monthly expenses. Already-created expenses remain unchanged.
          </p>
          <p style={{ fontSize: 12, color: '#6B7280', margin: 0 }}>
            Tip: if it's just a temporary stop, use <strong>Pause</strong> instead — keeps the schedule and lets you resume later.
          </p>
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setConfirmDeleteTemplate(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => {
              if (blockDeleteOnClient()) { setConfirmDeleteTemplate(null); return; }
              if (confirmDeleteTemplate) deleteRecurringTemplate(confirmDeleteTemplate);
              setConfirmDeleteTemplate(null);
            }} style={{ background: '#DC2626' }}>Delete Template</Button>
          </div>
        </div>
      </Modal>

      {/* Edit Expense Modal */}
      <Modal open={!!editId} onClose={() => setEditId(null)} title="Edit Expense" width={500}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>CATEGORY</span>
            <div className="flex flex-wrap gap-2" style={{ marginTop: 6 }}>
              {CATEGORIES.map(c => (
                <button key={c.value} onClick={() => setEditForm({ ...editForm, category: c.value })}
                  className="cursor-pointer rounded"
                  style={{
                    padding: '6px 12px', fontSize: 12,
                    border: `1px solid ${editForm.category === c.value ? '#0F0F10' : '#D5D9DE'}`,
                    color: editForm.category === c.value ? '#0F0F10' : '#6B7280',
                    background: editForm.category === c.value ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{c.label}</button>
              ))}
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            <Input required label="AMOUNT (BHD)" type="number" step="0.01"
              value={editForm.amount ?? ''} onChange={e => setEditForm({ ...editForm, amount: parseFloat(e.target.value) || 0 })} data-expense-edit-amount />
            <Input required label="DATE" type="date" value={editForm.expenseDate || ''} onChange={e => setEditForm({ ...editForm, expenseDate: e.target.value })} data-expense-edit-date />
          </div>
          {editForm.id && (() => {
            // Settlement-SSOT: bezahlt = cash + credit — dieselbe Untergrenze, die das Haus beim Betrag prueft.
            const settled = settlementByExpense.get(editForm.id)?.settled ?? (editForm.paidAmount || 0);
            return (
              <div style={{ padding: '10px 12px', background: '#F2F7FA', borderRadius: 8, fontSize: 12, color: '#4B5563' }}>
                <div className="flex justify-between"><span>Paid:</span><span className="font-mono" style={{ color: '#16A34A' }}><Bhd v={settled}/> BHD</span></div>
                <div className="flex justify-between" style={{ marginTop: 4 }}><span>Remaining:</span><span className="font-mono" style={{ color: '#DC2626' }}>{fmt(Math.max(0, (editForm.amount || 0) - settled))} BHD</span></div>
              </div>
            );
          })()}
          {/* v0.8.123 — die Zahlungen dieser Ausgabe; der Weg einer Zahlung wird mit „Change method" berichtigt (Owner, Grund, Originaltag). */}
          {editForm.id && (() => {
            const pays = getExpensePayments(editForm.id);
            if (pays.length === 0) return null;
            const rev = (expenses.find(e => e.id === editForm.id) as { revision?: number } | undefined)?.revision;
            return (
              <div data-expense-payments>
                <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>PAYMENTS</span>
                {pays.map(p => (
                  <div key={p.id} data-expense-payment={p.id} className="flex justify-between items-start" style={{ padding: '6px 0', borderBottom: '1px solid #E5E9EE', fontSize: 12, gap: 8 }}>
                    <span>{String(p.paidAt).slice(0, 10)} · {String(p.method).toUpperCase()}</span>
                    <span className="flex items-start" style={{ gap: 8 }}>
                      <span className="font-mono"><Bhd v={p.amount}/> BHD</span>
                      <ChangePaymentMethod kind="expense" paymentId={p.id} currentMethod={p.method} revision={rev} onDone={() => loadExpenses()} />
                    </span>
                  </div>
                ))}
              </div>
            );
          })()}
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>PAID FROM</span>
            <div className="flex gap-2" style={{ marginTop: 6 }}>
              {(['cash', 'bank'] as const).map(m => {
                const active = editForm.paymentMethod === m;
                return (
                  <button key={m} onClick={() => setEditForm({ ...editForm, paymentMethod: m })}
                    data-expense-edit-method={m}
                    className="cursor-pointer rounded"
                    style={{
                      padding: '8px 16px', fontSize: 13,
                      border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                      color: active ? '#0F0F10' : '#6B7280',
                      background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                    }}>{m === 'cash' ? 'Cash' : 'Bank'}</button>
                );
              })}
            </div>
          </div>
          <Input label="DESCRIPTION"
            value={editForm.description || ''} onChange={e => setEditForm({ ...editForm, description: e.target.value })} data-expense-edit-description />
          <WriteError text={fehler} />
          <div className="flex justify-between gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="danger" {...primaryOnlyDeleteProps()} onClick={async () => {
              if (blockDeleteOnClient()) return;
              if (editId && await window.confirm('Delete this expense?')) {
                try { deleteExpense(editId); } catch (e) { alert((e as Error).message); return; }
                setEditId(null);
              }
            }}>Delete</Button>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setEditId(null)} disabled={w.busy}>Cancel</Button>
              <Button variant="primary" onClick={() => void saveExpenseEdit()} disabled={w.busy} data-expense-edit-save>
                {w.busy ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      {/* v0.7.7 — Pay-Expense Modal jetzt aus shared component.
          Ein UX/Bugfix passiert nur an einer Stelle (PayExpenseModal),
          alle vier Konsumenten (Expenses/Supplier/Repair/Order) sehen ihn. */}
      <PayExpenseModal
        expenseId={payExpenseId}
        onClose={() => setPayExpenseId(null)}
      />

      {/* Delete Confirm */}
      <Modal open={!!confirmDelete} onClose={() => setConfirmDelete(null)} title="Delete Expense" width={380}>
        <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 20 }}>
          Delete this expense? This cannot be undone.
        </p>
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setConfirmDelete(null)}>Cancel</Button>
          <Button variant="danger" onClick={() => { if (blockDeleteOnClient()) { setConfirmDelete(null); return; } if (confirmDelete) { try { deleteExpense(confirmDelete); } catch (e) { alert((e as Error).message); } setConfirmDelete(null); } }}>Delete</Button>
        </div>
      </Modal>
    </PageLayout>
  );
}
