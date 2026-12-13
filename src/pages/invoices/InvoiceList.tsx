import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Receipt, Download, Table } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { StatusDot } from '@/components/ui/StatusDot';
import { Modal } from '@/components/ui/Modal';
import { NumberTypeDialog } from '@/components/ui/NumberTypeDialog';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { Input } from '@/components/ui/Input';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useSalesReturnStore } from '@/stores/salesReturnStore';
import { useOfferStore } from '@/stores/offerStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useProductStore } from '@/stores/productStore';
import { useEmployeeStore } from '@/stores/employeeStore';
import { exportCsv } from '@/core/utils/export-file';
import { exportNbrVatReport, invoiceFinalizationDate } from '@/core/tax/nbr-export';
import { invoiceDocumentDate } from '@/core/invoices/invoice-document-date';
import { sortInvoicesByDisplayedDate } from '@/core/invoices/invoice-list-order';
import { matchesDeep } from '@/core/utils/deep-search';
import { Bhd } from '@/components/ui/Bhd';
import { useSharedRead } from '@/core/data/shared-read';
import { useSharedWrites } from '@/core/data/shared-write';
import { invoicePaymentBody, recordInvoicePaymentOnPrimary } from '@/core/invoices/invoice-payment-house';
import { businessDateIssue, latestBusinessDate, todayIso } from '@/core/utils/business-date';
import { WriteError } from '@/components/shared/WriteError';
import { invoiceListExtrasFor } from '@/core/data/page-reads';
import { useListState } from '@/hooks/useListNav';
import { invoiceDisplayStatus, invoiceMatchesFilter, invoiceRemaining, INVOICE_LIST_FILTERS, INVOICE_STATUS_STYLE, type InvoiceDisplayStatus, type InvoiceListFilter } from '@/core/invoices/invoice-display-status';
import { customerFullName } from '@/core/customers/customer-name';
import { dayInRange } from '@/core/reports/report-period-lists';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { SortHeader } from '@/components/shared/SortHeader';
import { sortRows, NO_SORT, type SortState } from '@/core/utils/list-sort';

function fmtDate(iso?: string): string {
  if (!iso) return '\u2014';
  return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
}

// v0.8.124 — Anzeige-Status, Filter und offener Betrag aus EINER gemeinsamen Logik
// (core/invoices/invoice-display-status.ts): dieselbe wie Detail, Artikel, Mitarbeiter und PDF-Titel.
type DisplayStatus = InvoiceDisplayStatus;
const deriveDisplayStatus = (inv: { status: string; grossAmount: number; paidAmount: number },
  returnState: 'NONE' | 'PARTIAL_RETURN' | 'RETURNED'): DisplayStatus => invoiceDisplayStatus(inv, returnState);

const STATUS_STYLE: Record<DisplayStatus, { fg: string; bg: string }> = INVOICE_STATUS_STYLE;

export function InvoiceList() {
  const navigate = useNavigate();
  const { invoices, loadInvoices } = useInvoiceStore();
  // CENTRAL-UI-PARITY R6B — „Pay" in der Liste ist dieselbe Buchung wie auf der Rechnung selbst.
  const w = useSharedWrites();
  const { loadReturns: loadSalesReturns, getInvoiceReturnSummary } = useSalesReturnStore();
  const { offers, loadOffers } = useOfferStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { employees, loadEmployees } = useEmployeeStore();
  const [searchParams, setSearchParams] = useSearchParams();
  // Plan §Filter — Dashboard-Klick → ?filter=PARTIAL etc. übernimmt initialen Filter.
  const [filterStatus, setFilterStatus] = useState(searchParams.get('filter') || '');
  const [searchQuery, setSearchQuery] = useListState('searchQuery', '');
  // UX-0136 — Sortierung per Spaltenkopf (bleibt beim Zurückgehen); ohne Auswahl die bisherige Datumsreihenfolge.
  const [sort, setSort] = useListState<SortState>('sort', NO_SORT);

  // Bei Filter-Änderung URL syncen (für Browser-Back/Forward + bookmarkable)
  useEffect(() => {
    const current = searchParams.get('filter') || '';
    if (current !== filterStatus) {
      const next = new URLSearchParams(searchParams);
      if (filterStatus) next.set('filter', filterStatus); else next.delete('filter');
      setSearchParams(next, { replace: true });
    }
  }, [filterStatus, searchParams, setSearchParams]);
  const [showFromOffer, setShowFromOffer] = useState(false);
  const { products, loadProducts } = useProductStore();
  const [showPayment, setShowPayment] = useState<string | null>(null);
  const [payAmount, setPayAmount] = useState(0);
  const [payMethod, setPayMethod] = useState('bank_transfer');
  // 2026-05-16 — Pending payment that triggers Final → Number-Type-Dialog.
  const [pendingFinalPayment, setPendingFinalPayment] = useState<{ invoiceId: string; amount: number; method: string; paidDate: string } | null>(null);
  // v0.8.88 — der Tag, an dem das Geld kam (heute vorgeschlagen, änderbar), und seine Meldung im Dialog.
  const [payDate, setPayDate] = useState(todayIso());
  const [payDateFehler, setPayDateFehler] = useState('');
  const [showNbrExport, setShowNbrExport] = useState(false);
  const [nbrYear, setNbrYear] = useState(new Date().getFullYear());
  const [nbrSelected, setNbrSelected] = useState<Set<string>>(new Set());
  const [nbrResult, setNbrResult] = useState<{ filename: string; invoiceCount: number; totals: { standardNet: number; standardVat: number; marginProfit: number; zeroRated: number } } | null>(null);

  // v0.7.23 — Alle Payments gebuendelt (eine Query). Liefert das Finalisierungs-
  // Datum (Tag der Vollzahlung = spaeteste Zahlung) fuer Kandidaten-Filter + Export.
  // CENTRAL-UI-PARITY R2D — Zahlungen und die Zahl der offenen Rechnungen kommen aus EINER
  // gemeinsamen Ladefunktion. Beide Abfragen lasen vorher ueber alle Filialen.
  const invoiceExtras = useSharedRead('page.invoice_list.get', {}, invoiceListExtrasFor,
    { payments: [], openCount: 0 }, [invoices]);

  const nbrPaymentsByInvoice = useMemo(() => {
    const map = new Map<string, { amount: number; method: string; receivedAt: string }[]>();
    for (const p of invoiceExtras.payments) {
      const arr = map.get(p.invoiceId) || [];
      arr.push({ amount: p.amount, method: p.method, receivedAt: p.receivedAt });
      map.set(p.invoiceId, arr);
    }
    return map;
  }, [invoiceExtras]);

  // v0.7.23 — NBR-Kandidaten: nur FINAL (voll bezahlt), gruppiert nach dem
  // Finalisierungs-JAHR (Tag der Vollzahlung) — exakt wie der Export. So zeigt der
  // Dialog nur, was auch wirklich exportiert wird (keine PARTIAL-Verwirrung).
  const nbrCandidates = useMemo(() => {
    return invoices.filter(inv => {
      if (inv.status !== 'FINAL') return false;
      const finIso = invoiceFinalizationDate(inv, nbrPaymentsByInvoice.get(inv.id));
      if (!finIso) return false;
      return new Date(finIso).getFullYear() === nbrYear;
    }).sort((a, b) => {
      const fa = invoiceFinalizationDate(a, nbrPaymentsByInvoice.get(a.id));
      const fb = invoiceFinalizationDate(b, nbrPaymentsByInvoice.get(b.id));
      return fa.localeCompare(fb);
    });
  }, [invoices, nbrYear, nbrPaymentsByInvoice]);

  // When modal opens or year/candidates change, default select all non-butterfly invoices
  useEffect(() => {
    if (!showNbrExport) return;
    setNbrSelected(new Set(nbrCandidates.filter(i => !i.butterfly).map(i => i.id)));
    setNbrResult(null);
  }, [showNbrExport, nbrCandidates]);

  useEffect(() => { loadInvoices(); loadOffers(); loadCustomers(); loadProducts(); loadSalesReturns(); loadEmployees(); }, [loadInvoices, loadOffers, loadCustomers, loadProducts, loadSalesReturns, loadEmployees]);

  // CN-aware open count — subtrahiert receivable_cancel damit zurückgebuchte Forderungen nicht als "open" zählen.
  const openInvoiceCount = invoiceExtras.openCount;

  // URL-Param: /invoices?customer=:id → nur Invoices dieses Kunden anzeigen.
  const customerFilter = searchParams.get('customer') || '';
  const customerFilterName = useMemo(() => {
    if (!customerFilter) return '';
    const c = customers.find(cc => cc.id === customerFilter);
    return c ? customerFullName(c) || c.company || '' : '';
  }, [customerFilter, customers]);
  // Staff-Filter (?staff=:employeeId).
  const staffFilter = searchParams.get('staff') || '';
  const staffFilterName = useMemo(() => {
    if (!staffFilter) return '';
    return employees.find(e => e.id === staffFilter)?.name || '';
  }, [staffFilter, employees]);
  // Datumsfilter (?from=JJJJ-MM-TT&to=JJJJ-MM-TT) — auf das Datum, das die Zeile zeigt; beide Tage gehören dazu.
  const dateFrom = searchParams.get('from') || '';
  const dateTo = searchParams.get('to') || '';
  const dateFilterActive = !!(dateFrom || dateTo);
  // Der Entwurf beim Tippen liegt im DateRangeFilter; in die Adresse kommt nur ein vollständiges Datum.
  const setDateRange = (from: string, to: string) => {
    const next = new URLSearchParams(searchParams);
    if (from) next.set('from', from); else next.delete('from');
    if (to) next.set('to', to); else next.delete('to');
    setSearchParams(next, { replace: true });
  };

  const filtered = useMemo(() => {
    let r = invoices;
    if (customerFilter) r = r.filter(i => i.customerId === customerFilter);
    if (staffFilter) r = r.filter(i => i.staffId === staffFilter);
    if (dateFilterActive) r = r.filter(i => dayInRange(invoiceDocumentDate(i, nbrPaymentsByInvoice.get(i.id)).date, dateFrom, dateTo));
    // 'RETURNED'  → Invoices mit irgendeinem Sales-Return-Record (egal welcher refund-state)
    // 'returns'   → Sub-Filter: nur Invoices mit offenem Refund-Payable (Dashboard-Click "REFUND PAYABLE")
    // 'PARTIAL' / 'FINAL' → Returned-Invoices ausschliessen, damit sie nicht doppelt auftauchen
    if (filterStatus === 'RETURNED') {
      r = r.filter(inv => {
        const sum = getInvoiceReturnSummary(inv.id, inv.grossAmount, inv.paidAmount);
        return sum.returns.length > 0;
      });
    } else if (filterStatus === 'returns') {
      r = r.filter(inv => {
        const sum = getInvoiceReturnSummary(inv.id, inv.grossAmount, inv.paidAmount);
        return sum.outstandingRefund > 0.001;
      });
    } else {
      // v0.8.124 — All (ohne Stornierte) | Open | Draft | Unpaid | Partial | Paid | Cancelled: nach dem
      // ANGEZEIGTEN Status (Zahlung), nicht nach dem internen PARTIAL/FINAL. „Open" (Dashboard „Add Payment")
      // = genau die Rechnungen mit sichtbarem „Pay"-Button. Alte Links ?filter=FINAL zeigen „Paid".
      const f = (filterStatus === 'FINAL' ? 'PAID' : filterStatus) as InvoiceListFilter;
      r = r.filter(i => {
        const sum = getInvoiceReturnSummary(i.id, i.grossAmount, i.paidAmount);
        return invoiceMatchesFilter(f, deriveDisplayStatus(i, sum.returnState));
      });
    }
    if (searchQuery) {
      r = r.filter(inv => {
        const customer = customers.find(c => c.id === inv.customerId);
        const lineProducts = (inv.lines || []).map(l => products.find(p => p.id === l.productId)).filter(Boolean);
        return matchesDeep(inv, searchQuery, [customer, ...lineProducts]);
      });
    }
    // Nach dem Datum, das die Zeile zeigt (Endrechnung: Endrechnungsdatum), neueste zuerst — für jeden Filter.
    // Dieselben Zahlungen wie die Datumsspalte, damit Anzeige und Reihenfolge nie auseinanderlaufen.
    const byDate = sortInvoicesByDisplayedDate(r, (invId) => nbrPaymentsByInvoice.get(invId));
    // UX-0136 — gewählte Spalte; gleiche Werte behalten die Datumsreihenfolge (stabil).
    return sortRows(byDate, sort, {
      date: (i) => invoiceDocumentDate(i, nbrPaymentsByInvoice.get(i.id)).date,
      number: (i) => formatInvoiceDisplayShort(i),
      client: (i) => { const c = customers.find(x => x.id === i.customerId); return c ? customerFullName(c) || c.company || '' : ''; },
      total: (i) => i.grossAmount,
      paid: (i) => i.paidAmount,
      remaining: (i) => invoiceRemaining(i) ?? 0,
      status: (i) => deriveDisplayStatus(i, getInvoiceReturnSummary(i.id, i.grossAmount, i.paidAmount).returnState),
    });
  }, [invoices, filterStatus, searchQuery, customers, products, customerFilter, staffFilter, dateFilterActive, dateFrom, dateTo, getInvoiceReturnSummary, nbrPaymentsByInvoice, sort]);

  // UX-0136 — Summen der ANGEZEIGTEN Rechnungen (Rechnungsbeträge, kein buchhalterischer Umsatz).
  const listTotals = useMemo(() => filtered.reduce((s, i) => ({
    total: s.total + (i.grossAmount || 0),
    paid: s.paid + (i.paidAmount || 0),
    remaining: s.remaining + (invoiceRemaining(i) ?? 0),
  }), { total: 0, paid: 0, remaining: 0 }), [filtered]);
  const listFiltered = !!(dateFilterActive || filterStatus || searchQuery || customerFilter || staffFilter);

  const acceptedOffers = useMemo(() => offers.filter(o => o.status === 'accepted'), [offers]);

  function handleExportCsv() {
    // UX-0136 — exportiert genau die angezeigten Rechnungen (alle aktiven Filter, Suche, Sortierung).
    const rows = filtered.map(inv => {
      const c = customers.find(x => x.id === inv.customerId);
      const customerName = c ? `${customerFullName(c)}${c.company ? ' (' + c.company + ')' : ''}` : '';
      return {
        invoice_number: inv.invoiceNumber,
        // FINAL-INVOICE-DATE — dasselbe Datum wie Liste, Detailseite und PDF.
        date: invoiceDocumentDate(inv, nbrPaymentsByInvoice.get(inv.id)).date.split('T')[0],
        status: inv.status,
        customer: customerName,
        tax_scheme: inv.taxSchemeSnapshot,
        net: inv.netAmount.toFixed(3),
        vat_rate: inv.vatRateSnapshot ?? '',
        vat: inv.vatAmount.toFixed(3),
        gross: inv.grossAmount.toFixed(3),
        paid: inv.paidAmount.toFixed(3),
        currency: inv.currency,
      };
    });
    const headers = Object.keys(rows[0] || { invoice_number: '', date: '', status: '', customer: '', tax_scheme: '', net: '', vat_rate: '', vat: '', gross: '', paid: '', currency: '' });
    const escape = (v: unknown) => {
      const s = String(v ?? '');
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [headers.join(','), ...rows.map(r => headers.map(h => escape((r as Record<string, unknown>)[h])).join(','))].join('\n');
    exportCsv(`invoices-${new Date().toISOString().split('T')[0]}.csv`, csv);
  }

  function handleNbrExport() {
    const result = exportNbrVatReport(nbrYear, invoices, customers, products, Array.from(nbrSelected), nbrPaymentsByInvoice);
    setNbrResult(result);
  }

  function toggleNbrInvoice(id: string) {
    setNbrSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function handleCreateFromOffer(offerId: string) {
    // Plan §Sales §5: VAT-Scheme pro Zeile muss VOR der Rechnungserstellung wählbar sein.
    // Picker sitzt in OfferDetail — dorthin navigieren statt direkt Rechnung anzulegen.
    setShowFromOffer(false);
    navigate(`/offers/${offerId}`);
  }

  // CENTRAL-UI-PARITY R6B — beide Einstiege dieser Liste (Zahlung, und die Nummernwahl, wenn sie
  // die Rechnung schliesst) fahren `invoices.record_payment`: am Primary dieselbe Domaenenfunktion
  // wie bisher, fern dieselbe Buchung wie auf der Rechnungsseite. R6E — die Nummernwahl reist als
  // Wahl mit (`specialMarkOnFinal`); die Nummer vergibt der Primary.
  async function handlePayment() {
    if (!showPayment || payAmount <= 0) return;
    const inv = invoices.find(i => i.id === showPayment);
    if (!inv) return;
    // v0.8.88 — dieselbe Regel wie im Haus, hier nur früher gesagt: gültig, nicht künftig, nicht vor dem Rechnungsdatum.
    const rechnungstag = String(inv.issuedAt || inv.createdAt || '').slice(0, 10);
    const datumFehler = businessDateIssue(payDate, 'Payment date') || (!payDate ? 'Please choose the payment date' : '')
      || (payDate < rechnungstag ? `The payment date cannot be before the invoice date (${rechnungstag})` : '');
    setPayDateFehler(datumFehler);
    if (datumFehler) return;
    // INVOICE-NUMBER-FREEZE — der Dialog „normal oder Sonder" nur, solange noch keine Endnummer vergeben ist.
    const willGoFinal = inv.status !== 'FINAL' && !inv.numberFinalizedAt && (inv.paidAmount + payAmount) >= inv.grossAmount - 0.005;
    if (willGoFinal) {
      setPendingFinalPayment({ invoiceId: showPayment, amount: payAmount, method: payMethod, paidDate: payDate });
      return;
    }
    // v0.8.88 — dieselbe Hausfolge wie die schließende Zahlung (eine Transaktion, Tag, Prüfungen).
    const zahlung = { invoiceId: showPayment, amount: payAmount, method: payMethod, paidDate: payDate };
    if (!await w.ok('invoices.record_payment', {
      local: () => recordInvoicePaymentOnPrimary(zahlung),
      remote: () => invoicePaymentBody(zahlung),
    })) return;
    loadInvoices();
    setShowPayment(null);
    setPayAmount(0);
  }

  async function executeFinalPayment(specialMark: boolean) {
    const p = pendingFinalPayment;
    setPendingFinalPayment(null);
    if (!p) return;
    // R6E — dieselbe Hausfolge wie auf der Rechnungsseite, am Primary in EINER Transaktion.
    const zahlung = { invoiceId: p.invoiceId, amount: p.amount, method: p.method, specialMarkOnFinal: specialMark, paidDate: p.paidDate };
    if (!await w.ok('invoices.record_payment', {
      local: () => recordInvoicePaymentOnPrimary(zahlung),
      remote: () => invoicePaymentBody(zahlung),
    })) return;
    loadInvoices();
    setShowPayment(null);
    setPayAmount(0);
  }

  return (
    <PageLayout
      title="Invoices"
      subtitle={customerFilter
        ? `Filtered by client: ${customerFilterName || customerFilter} \u00b7 ${filtered.length} invoice${filtered.length === 1 ? '' : 's'}`
        : staffFilter
        ? `Filtered by staff: ${staffFilterName || staffFilter} \u00b7 ${filtered.length} invoice${filtered.length === 1 ? '' : 's'}`
        : `${invoices.length} invoices \u00b7 ${openInvoiceCount} open`}
      showSearch onSearch={setSearchQuery} searchValue={searchQuery} searchPlaceholder="Search by invoice #, client, product..."
      actions={
        <div className="flex gap-2">
          {customerFilter && (
            <button onClick={() => {
              const next = new URLSearchParams(searchParams);
              next.delete('customer');
              setSearchParams(next, { replace: true });
            }} className="cursor-pointer transition-colors flex items-center gap-1"
              style={{ padding: '6px 12px', fontSize: 12, borderRadius: 999, border: '1px solid #DC2626', background: 'rgba(220,38,38,0.06)', color: '#DC2626' }}>
              {'\u2715'} Clear client filter
            </button>
          )}
          {staffFilter && (
            <button onClick={() => {
              const next = new URLSearchParams(searchParams);
              next.delete('staff');
              setSearchParams(next, { replace: true });
            }} className="cursor-pointer transition-colors flex items-center gap-1"
              style={{ padding: '6px 12px', fontSize: 12, borderRadius: 999, border: '1px solid #715DE3', background: 'rgba(113,93,227,0.06)', color: '#715DE3' }}>
              {'\u2715'} Clear staff filter
            </button>
          )}
          {!staffFilter && employees.length > 0 && (
            <select
              value={staffFilter}
              onChange={e => {
                const next = new URLSearchParams(searchParams);
                if (e.target.value) next.set('staff', e.target.value); else next.delete('staff');
                setSearchParams(next, { replace: true });
              }}
              style={{
                padding: '6px 10px', fontSize: 12, borderRadius: 6,
                border: '1px solid #D5D9DE', background: '#FFFFFF', color: '#4B5563',
              }}
            >
              <option value="">Staff: all</option>
              {employees.filter(e => e.employmentStatus !== 'inactive').map(emp => (
                <option key={emp.id} value={emp.id}>{emp.name}</option>
              ))}
            </select>
          )}
          <div className="flex gap-1" style={{ marginRight: 8 }}>
            {INVOICE_LIST_FILTERS.map(({ key: s, label }) => {
              const active = filterStatus === s || (s === 'PAID' && filterStatus === 'FINAL');
              return (
                <button key={s} onClick={() => setFilterStatus(s)} data-invoice-filter={s || 'ALL'}
                  className="cursor-pointer" style={{
                    padding: '5px 10px', fontSize: 11, borderRadius: 999, border: 'none',
                    background: active ? 'rgba(15,15,16,0.08)' : 'transparent',
                    color: active ? '#0F0F10' : '#6B7280',
                  }}>{label}</button>
              );
            })}
          </div>
          <Button variant="ghost" onClick={handleExportCsv} disabled={filtered.length === 0} data-invoice-csv><Download size={14} /> CSV</Button>
          <Button variant="secondary" onClick={() => { setNbrResult(null); setShowNbrExport(true); }} disabled={invoices.length === 0}><Table size={14} /> NBR VAT</Button>
          <Button variant="secondary" onClick={() => navigate('/invoices/new')}>Direct Sale</Button>
          <Button variant="primary" onClick={() => setShowFromOffer(true)}>From Offer</Button>
        </div>
      }
    >
      {filterStatus === 'returns' && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '10px 16px', marginBottom: 12,
          background: 'rgba(220,38,38,0.06)',
          border: '1px solid rgba(220,38,38,0.20)',
          borderRadius: 6,
          fontSize: 13, color: '#0F0F10',
        }}>
          <span>Showing only invoices with <strong>refund payable</strong> (cash still owed back to client)</span>
          <button onClick={() => setFilterStatus('RETURNED')}
            style={{ fontSize: 12, color: '#3D7FFF', background: 'transparent', border: 'none', cursor: 'pointer' }}>
            View all returned →
          </button>
        </div>
      )}

      {/* UX-0136 — einheitlicher Datumsfilter (Kalenderzeitraum oder von/bis) auf das angezeigte Rechnungsdatum. */}
      <DateRangeFilter from={dateFrom} to={dateTo} onChange={setDateRange} testId="invoices">
        <span data-invoice-date-count style={{ fontSize: 12, color: '#4B5563' }}>
          {filtered.length} invoice{filtered.length === 1 ? '' : 's'} in this period
        </span>
      </DateRangeFilter>

{/* Table — Plan §Sales Übersicht: Net/VAT entfernt, Remaining + granulare Status + Refund-Status. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,0.9fr) minmax(0,1.1fr) minmax(0,1.5fr) minmax(0,1fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,1.3fr) minmax(0,1.2fr)', gap: 12, padding: '0 12px 10px' }}>
        {([['DATE', 'date'], ['INVOICE #', 'number'], ['CLIENT', 'client'], ['PHONE', ''], ['TOTAL', 'total'], ['PAID', 'paid'], ['REMAINING', 'remaining'], ['STATUS', 'status'], ['REFUND', '']] as const).map(([h, k]) => (
          <SortHeader key={h} label={h} sortKey={k || undefined} sort={sort} onSort={setSort} />
        ))}
      </div>
      <div style={{ borderTop: '1px solid #E5E9EE' }} />

      {filtered.length === 0 && (
        <div style={{ padding: '64px 0', textAlign: 'center' }}>
          <Receipt size={40} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 16px' }} />
          <p style={{ fontSize: 14, color: '#6B7280' }}>{dateFilterActive ? 'No invoices in this period.' : 'No invoices yet.'}</p>
        </div>
      )}

      {filtered.map(inv => {
        const customer = customers.find(c => c.id === inv.customerId);
        // v0.8.124 — storniert: kein offener Betrag („—", nie rot, nie in offenen Summen); der Rechnungsbetrag bleibt.
        const remaining = invoiceRemaining(inv) ?? 0;
        const sum = getInvoiceReturnSummary(inv.id, inv.grossAmount, inv.paidAmount);
        const displayStatus = deriveDisplayStatus(inv, sum.returnState);
        const statusStyle = STATUS_STYLE[displayStatus];
        const isOpenPayment = displayStatus === 'Partially Paid' || displayStatus === 'Unpaid';
        // Refund-Spalte: nur relevant wenn die Invoice mindestens einen Return hat.
        const hasReturns = sum.returns.length > 0;
        const refundLabel = !hasReturns ? '—'
          : sum.refundState === 'REFUNDED' ? (sum.outstandingRefund < 0.005 ? 'Settled' : 'Refunded')
          : sum.refundState === 'PARTIALLY_REFUNDED' ? 'Partial'
          : 'Pending';
        const refundStyle = !hasReturns
          ? { fg: '#9CA3AF', bg: 'transparent' }
          : sum.refundState === 'REFUNDED' ? { fg: '#16A34A', bg: 'rgba(22,163,74,0.10)' }
          : sum.refundState === 'PARTIALLY_REFUNDED' ? { fg: '#D97706', bg: 'rgba(217,119,6,0.10)' }
          : { fg: '#DC2626', bg: 'rgba(220,38,38,0.08)' };
        return (
          <div key={inv.id}
            className="cursor-pointer transition-colors"
            style={{
              display: 'grid', gridTemplateColumns: 'minmax(0,0.9fr) minmax(0,1.1fr) minmax(0,1.5fr) minmax(0,1fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,1.3fr) minmax(0,1.2fr)',
              gap: 12, padding: '14px 12px', alignItems: 'center',
              borderBottom: '1px solid rgba(229,225,214,0.6)',
            }}
            onClick={() => navigate(`/invoices/${inv.id}`)}
            onMouseEnter={e => (e.currentTarget.style.background = 'rgba(15,15,16,0.03)')}
            onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
          >
            {(() => {
              // Endrechnung: Datum der Endrechnung (erste Vollzahlung) — dasselbe wie Detailseite, PDF und NBR-Export;
              // das Datum der vorläufigen Rechnung steht klein darunter, wenn es abweicht. Vorläufig/offen: Rechnungstag.
              const d = invoiceDocumentDate(inv, nbrPaymentsByInvoice.get(inv.id));
              return (
                <span data-invoice-list-date={d.kind} style={{ fontSize: 12, color: '#4B5563', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  title={d.kind === 'final'
                    ? `Final invoice date — day of full payment. Provisional invoice dated ${fmtDate(d.issued)}`
                    : 'Invoice date'}>
                  {fmtDate(d.date)}
                  {d.differs && (
                    <span data-invoice-list-issued style={{ display: 'block', fontSize: 10, color: '#9CA3AF' }}>provisional {fmtDate(d.issued)}</span>
                  )}
                </span>
              );
            })()}
            <span className="font-mono flex items-center gap-1" style={{ fontSize: 12, color: '#0F0F10', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {formatInvoiceDisplayShort(inv)}
              {inv.butterfly && <span title="Butterfly (excluded from NBR export)" style={{ fontSize: 12 }}>&#x1F98B;</span>}
            </span>
            <span style={{ fontSize: 13, color: '#0F0F10', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {customer ? customerFullName(customer) || customer.company || '—' : '—'}
            </span>
            <span className="font-mono" style={{ fontSize: 12, color: '#4B5563', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {customer?.phone || customer?.whatsapp || '\u2014'}
            </span>
            <span className="font-mono" style={{ fontSize: 14, color: '#0F0F10' }}><Bhd v={inv.grossAmount}/></span>
            <span className="font-mono" style={{ fontSize: 13, color: inv.paidAmount >= inv.grossAmount - 0.005 ? '#16A34A' : '#4B5563' }}>
              <Bhd v={inv.paidAmount}/>
            </span>
            <span className="font-mono" data-invoice-remaining style={{ fontSize: 13, color: remaining > 0.005 ? '#DC2626' : '#9CA3AF' }}>
              {remaining > 0.005 ? <Bhd v={remaining}/> : '—'}
            </span>
            <div className="flex items-center gap-2" style={{ minWidth: 0 }}>
              <span
                title={displayStatus === 'Partially Returned'
                  ? `Returned ${sum.totalReturned.toFixed(2)} of ${inv.grossAmount.toFixed(2)} BHD`
                  : displayStatus}
                style={{
                  padding: '3px 10px', borderRadius: 999, fontSize: 11, fontWeight: 500,
                  color: statusStyle.fg, background: statusStyle.bg,
                  border: `1px solid ${statusStyle.fg}33`, whiteSpace: 'nowrap',
                }}>
                {displayStatus}
              </span>
              {isOpenPayment && (
                <button data-pay-invoice={inv.id} onClick={(e) => { e.stopPropagation(); w.clear(); setShowPayment(inv.id); setPayAmount(remaining); setPayDate(todayIso()); setPayDateFehler(''); }}
                  className="cursor-pointer" style={{
                    padding: '3px 8px', fontSize: 10, border: '1px solid #16A34A',
                    color: '#16A34A', borderRadius: 4, background: 'none',
                  }}>Pay</button>
              )}
            </div>
            {/* REFUND column */}
            <div style={{ minWidth: 0 }}>
              {hasReturns ? (
                <span
                  title={sum.outstandingRefund > 0.005
                    ? `Outstanding cash refund: ${sum.outstandingRefund.toFixed(2)} BHD · ${sum.totalRefundPaid.toFixed(2)} of ${sum.totalReturned.toFixed(2)} paid`
                    : `${sum.totalRefundPaid.toFixed(2)} of ${sum.totalReturned.toFixed(2)} BHD refunded`}
                  style={{
                    padding: '3px 10px', borderRadius: 999, fontSize: 11, fontWeight: 500,
                    color: refundStyle.fg, background: refundStyle.bg,
                    border: `1px solid ${refundStyle.fg}33`, whiteSpace: 'nowrap',
                  }}>
                  {refundLabel}
                </span>
              ) : (
                <span style={{ fontSize: 12, color: '#9CA3AF' }}>{refundLabel}</span>
              )}
            </div>
          </div>
        );
      })}

      {/* UX-0136 — Summen der angezeigten Rechnungen (Rechnungsbeträge, nicht Umsatz; Umsatz = Business Reports). */}
      {listFiltered && filtered.length > 0 && (
        <div data-invoice-list-totals style={{ display: 'grid', gridTemplateColumns: 'minmax(0,0.9fr) minmax(0,1.1fr) minmax(0,1.5fr) minmax(0,1fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,1.3fr) minmax(0,1.2fr)', gap: 12, padding: '12px 12px', alignItems: 'center', borderTop: '2px solid #E5E9EE', background: 'rgba(15,15,16,0.02)' }}>
          <span style={{ gridColumn: 'span 4', fontSize: 12, color: '#4B5563' }} title="Invoice amounts of the listed invoices — not accounting revenue (see Business Reports)">
            {filtered.length} listed · invoice amounts, not revenue
          </span>
          <span className="font-mono" data-invoice-total-sum={listTotals.total.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}><Bhd v={listTotals.total}/></span>
          <span className="font-mono" data-invoice-paid-sum={listTotals.paid.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: '#16A34A' }}><Bhd v={listTotals.paid}/></span>
          <span className="font-mono" data-invoice-remaining-sum={listTotals.remaining.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: listTotals.remaining > 0.005 ? '#DC2626' : '#9CA3AF' }}><Bhd v={listTotals.remaining}/></span>
          <span /><span />
        </div>
      )}

      {/* Create from Offer */}
      <Modal open={showFromOffer} onClose={() => setShowFromOffer(false)} title="Create Invoice from Offer" width={500}>
        <div>
          {acceptedOffers.length === 0 ? (
            <p style={{ fontSize: 13, color: '#6B7280', padding: '24px 0' }}>No offers available. Create an offer first.</p>
          ) : (
            <div style={{ maxHeight: 300, overflowY: 'auto' }}>
              {acceptedOffers.map(offer => {
                const customer = customers.find(c => c.id === offer.customerId);
                return (
                  <div key={offer.id}
                    className="cursor-pointer rounded transition-colors"
                    style={{ padding: '12px', marginBottom: 4, border: '1px solid #E5E9EE' }}
                    onClick={() => handleCreateFromOffer(offer.id)}
                    onMouseEnter={e => (e.currentTarget.style.borderColor = '#0F0F10')}
                    onMouseLeave={e => (e.currentTarget.style.borderColor = '#E5E9EE')}
                  >
                    <div className="flex justify-between" style={{ marginBottom: 4 }}>
                      <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}>{offer.offerNumber}</span>
                      <StatusDot status={offer.status} />
                    </div>
                    <div className="flex justify-between">
                      <span style={{ fontSize: 13, color: '#0F0F10' }}>
                        {customer ? customerFullName(customer) : '—'}
                      </span>
                      <span className="font-mono" style={{ fontSize: 14, color: '#0F0F10' }}><Bhd v={offer.total}/> BHD</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Modal>

      {/* Record Payment */}
      <Modal open={!!showPayment} onClose={() => setShowPayment(null)} title="Record Payment" width={400}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Input label="AMOUNT (BHD)" type="number" value={payAmount || ''} onChange={e => setPayAmount(Number(e.target.value))} data-invoice-list-pay-amount />
          <Input label="PAYMENT DATE" type="date" value={payDate} max={latestBusinessDate()}
            min={String((invoices.find(i => i.id === showPayment)?.issuedAt || invoices.find(i => i.id === showPayment)?.createdAt) ?? '').slice(0, 10)}
            onChange={e => { setPayDate(e.target.value); setPayDateFehler(''); }} data-invoice-list-pay-date />
          <div>
            <span className="text-overline" style={{ marginBottom: 8 }}>METHOD</span>
            <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
              {['bank_transfer', 'cash', 'card', 'benefit'].map(m => (
                <button key={m} onClick={() => setPayMethod(m)} data-invoice-list-pay-method={m}
                  className="cursor-pointer rounded" style={{
                    padding: '6px 14px', fontSize: 12,
                    border: `1px solid ${payMethod === m ? '#0F0F10' : '#D5D9DE'}`,
                    color: payMethod === m ? '#0F0F10' : '#6B7280',
                    background: payMethod === m ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{m.replace('_', ' ')}</button>
              ))}
            </div>
          </div>
          <WriteError text={payDateFehler || w.fehler} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowPayment(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handlePayment()} disabled={w.busy} data-invoice-list-pay>Record Payment</Button>
          </div>
        </div>
      </Modal>

      <Modal open={showNbrExport} onClose={() => setShowNbrExport(false)} title="NBR VAT Export" width={720}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxHeight: '72vh' }}>
          <p style={{ fontSize: 13, color: '#4B5563', lineHeight: 1.6 }}>
            Generates an Excel file with one sheet per month. Butterfly-flagged invoices are excluded by default — toggle them on if they should be reported.
          </p>

          <Input
            label="YEAR"
            type="number"
            value={nbrYear}
            onChange={e => setNbrYear(parseInt(e.target.value) || new Date().getFullYear())}
            step="1"
            min="2020"
            max="2100"
          />

          {/* Invoice Selection */}
          <div>
            <div className="flex justify-between items-center" style={{ marginBottom: 8 }}>
              <span className="text-overline">FINALIZED IN {nbrYear} · {nbrSelected.size}/{nbrCandidates.length} selected</span>
              <div className="flex gap-2">
                <button onClick={() => setNbrSelected(new Set(nbrCandidates.map(i => i.id)))}
                  className="cursor-pointer" style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 11 }}>Select all</button>
                <span style={{ color: '#9CA3AF', fontSize: 11 }}>·</span>
                <button onClick={() => setNbrSelected(new Set(nbrCandidates.filter(i => !i.butterfly).map(i => i.id)))}
                  className="cursor-pointer" style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 11 }}>Without butterfly</button>
                <span style={{ color: '#9CA3AF', fontSize: 11 }}>·</span>
                <button onClick={() => setNbrSelected(new Set())}
                  className="cursor-pointer" style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 11 }}>Clear</button>
              </div>
            </div>
            <div style={{ maxHeight: 280, overflowY: 'auto', border: '1px solid #E5E9EE', borderRadius: 8 }}>
              {nbrCandidates.length === 0 && (
                <p style={{ padding: 16, fontSize: 12, color: '#6B7280', textAlign: 'center' }}>No fully-paid (FINAL) invoices finalized in {nbrYear}.</p>
              )}
              {nbrCandidates.map(inv => {
                const cust = customers.find(c => c.id === inv.customerId);
                const checked = nbrSelected.has(inv.id);
                return (
                  <label key={inv.id} className="flex items-center gap-3 cursor-pointer"
                    style={{ padding: '8px 12px', borderBottom: '1px solid #E5E9EE', fontSize: 12 }}>
                    <input type="checkbox" checked={checked} onChange={() => toggleNbrInvoice(inv.id)} style={{ accentColor: '#0F0F10' }} />
                    <span className="font-mono" style={{ color: '#0F0F10', minWidth: 110 }}>{formatInvoiceDisplayShort(inv)}</span>
                    <span style={{ color: '#6B7280', minWidth: 72 }} title="Finalisiert am (Tag der Vollzahlung)">{invoiceFinalizationDate(inv, nbrPaymentsByInvoice.get(inv.id)).split('T')[0]}</span>
                    <span style={{ color: '#0F0F10', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {cust ? customerFullName(cust) : '—'}
                      {cust?.personalId && <span style={{ color: '#6B7280', marginLeft: 6 }}>({cust.personalId})</span>}
                    </span>
                    <span className="font-mono" style={{ color: '#4B5563', minWidth: 90, textAlign: 'right' }}>{inv.grossAmount.toFixed(2)}</span>
                    {inv.butterfly && <span title="Butterfly" style={{ fontSize: 12 }}>&#x1F98B;</span>}
                  </label>
                );
              })}
            </div>
          </div>

          {nbrResult && (
            <div style={{ padding: 14, background: 'rgba(126,170,110,0.06)', border: '1px solid rgba(126,170,110,0.2)', borderRadius: 8 }}>
              <p style={{ fontSize: 13, color: '#7EAA6E', marginBottom: 10 }}>Downloaded: {nbrResult.filename}</p>
              <div style={{ fontSize: 12, color: '#4B5563', lineHeight: 1.9 }}>
                <div className="flex justify-between"><span>Invoices included:</span><span className="font-mono">{nbrResult.invoiceCount}</span></div>
                <div className="flex justify-between"><span>Standard (net):</span><span className="font-mono">{nbrResult.totals.standardNet.toFixed(2)} BHD</span></div>
                <div className="flex justify-between"><span>Standard (VAT):</span><span className="font-mono">{nbrResult.totals.standardVat.toFixed(2)} BHD</span></div>
                <div className="flex justify-between"><span>Margin (profit):</span><span className="font-mono">{nbrResult.totals.marginProfit.toFixed(2)} BHD</span></div>
                <div className="flex justify-between"><span>Zero-rated:</span><span className="font-mono">{nbrResult.totals.zeroRated.toFixed(2)} BHD</span></div>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12, paddingTop: 8, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowNbrExport(false)}>Close</Button>
            <Button variant="primary" onClick={handleNbrExport} disabled={nbrSelected.size === 0}>Generate Excel ({nbrSelected.size})</Button>
          </div>
        </div>
      </Modal>

      <NumberTypeDialog
        open={!!pendingFinalPayment}
        variant={(() => {
          const inv = pendingFinalPayment ? invoices.find(i => i.id === pendingFinalPayment.invoiceId) : null;
          const n = inv?.invoiceNumber || '';
          return n.startsWith('RPINV-') || n.startsWith('RINV-') || n.startsWith('SRINV-') ? 'repair' : 'sales';
        })()}
        title="Final Number Type"
        onCancel={() => setPendingFinalPayment(null)}
        onConfirm={(special) => { void executeFinalPayment(special); }}
      />
    </PageLayout>
  );
}
