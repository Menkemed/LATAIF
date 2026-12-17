// Plan §Reports — 8 strukturierte Reports mit Export
// SALES / PROFIT / TAX / INVENTORY / EXPENSE / PAYABLES / RECEIVABLES / PARTNER
import { useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { Download, BarChart3, TrendingUp, Percent, Package, Wallet, ShoppingCart, FileText, UserPlus, Users } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Bhd } from '@/components/ui/Bhd';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useProductStore } from '@/stores/productStore';
import { useExpenseStore } from '@/stores/expenseStore';
import { useSupplierStore } from '@/stores/supplierStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useSalesReturnStore } from '@/stores/salesReturnStore';
import { useEmployeeStore } from '@/stores/employeeStore';
import { useRepairStore } from '@/stores/repairStore';
import { exportCsv, exportExcel } from '@/core/utils/export-file';
import { computeSalesMetrics, effectiveCost, profitOfInvoice, grossByInvoiceMonth, invoiceReturnState, returnedByInvoiceLine } from '@/core/reports/sales-metrics';
import { isCapitalizedExpenseCategory } from '@/core/models/types';
import { vatEngine } from '@/core/tax/vat-engine';
import { usePartnerStore } from '@/stores/partnerStore';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useAgentStore } from '@/stores/agentStore';
import { useConsignmentStore } from '@/stores/consignmentStore';
import { useDebtStore } from '@/stores/debtStore';
import { useScrapTradeStore } from '@/stores/scrapTradeStore';
// CENTRAL-UI-PARITY R4A — Bestand und Forderungen ueber die gemeinsamen Kernauskuenfte.
import { useSharedRead } from '@/core/data/shared-read';
import { receivableRowsFor, lotAggregatesFor } from '@/core/data/domain-reads';
import { partnerOpenRows } from '@/core/partners/partner-open-balances';
import { customerFullName } from '@/core/customers/customer-name';
import { productDisplayName } from '@/core/products/display-name';
import { finalInvoicesInPeriod, expensesInPeriod, expenseTotalsByCategory } from '@/core/reports/report-period-lists';
import { useListState } from '@/hooks/useListNav';
import { calendarPeriodDays, dayRangeToIso } from '@/core/utils/calendar-period';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import type { InvoiceLine } from '@/core/models/types';
import { inventoryMovements, MOVEMENT_LABELS, type AdjustmentLike, type MovementSection } from '@/core/reports/inventory-movements';
import { postedStockAdjustmentsInPeriod } from '@/core/reports/inventory-movements-read';
// Fallback der Fernauskunft, solange die Antwort des Primary fehlt (gleiches Objekt, kein Neurechnen).
const NO_ADJUSTMENTS: { rows: AdjustmentLike[] } = { rows: [] };

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

type ReportKey = 'sales' | 'profit' | 'tax' | 'inventory' | 'expense' | 'payables' | 'receivables' | 'partner' | 'staff';

interface ReportDef {
  key: ReportKey;
  label: string;
  icon: typeof BarChart3;
  color: string;
}

const REPORTS: ReportDef[] = [
  { key: 'sales',       label: 'Sales',       icon: BarChart3,    color: '#0F0F10' },
  { key: 'profit',      label: 'Profit',      icon: TrendingUp,   color: '#16A34A' },
  { key: 'tax',         label: 'Tax (VAT)',   icon: Percent,      color: '#D97706' },
  { key: 'inventory',   label: 'Inventory',   icon: Package,      color: '#2563EB' },
  { key: 'expense',     label: 'Expenses',    icon: Wallet,       color: '#DC2626' },
  { key: 'payables',    label: 'Payables',    icon: ShoppingCart, color: '#D97706' },
  { key: 'receivables', label: 'Receivables', icon: FileText,     color: '#16A34A' },
  { key: 'partner',     label: 'Partners',    icon: UserPlus,     color: '#7C3AED' },
  { key: 'staff',       label: 'By Staff',    icon: Users,        color: '#0891B2' },
];

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}

function downloadCsv(filename: string, rows: string[][]) {
  const escape = (v: string) => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  const csv = rows.map(r => r.map(escape).join(',')).join('\n');
  exportCsv(filename, csv);
}

// Plan §Reports §5: Excel export. HTML-table with Excel mime opens in Excel/Numbers.
function downloadExcel(filename: string, title: string, rows: string[][]) {
  const [header, ...body] = rows;
  const html = `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="UTF-8">
<style>table{border-collapse:collapse;font-family:Arial,sans-serif}th,td{border:1px solid #ccc;padding:6px 10px;font-size:12px}th{background:#F2F7FA}</style>
</head><body><h3>${escapeHtml(title)}</h3><table>
<thead><tr>${(header || []).map(c => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>
<tbody>${body.map(r => `<tr>${r.map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody>
</table></body></html>`;
  exportExcel(filename, html);
}

// Plan §Reports §5: PDF export. Opens formatted print view; Browser dialog → "Save as PDF".
function printPdf(title: string, rows: string[][]) {
  const [header, ...body] = rows;
  const w = window.open('', '_blank', 'width=900,height=700');
  if (!w) return;
  const now = new Date().toLocaleString('en-GB');
  w.document.write(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${escapeHtml(title)}</title>
<style>
  *{box-sizing:border-box}
  body{font-family:Arial,sans-serif;padding:40px;color:#0F0F10}
  h1{font-size:22px;font-weight:400;margin:0 0 4px}
  .sub{font-size:11px;color:#6B7280;margin-bottom:24px;letter-spacing:0.06em;text-transform:uppercase}
  table{width:100%;border-collapse:collapse;margin-top:8px}
  th,td{padding:8px 12px;font-size:12px;border-bottom:1px solid #E5E9EE;text-align:left}
  th{background:#F7F5EE;font-weight:500;font-size:10px;letter-spacing:0.08em;text-transform:uppercase;color:#6B7280}
  tbody tr:last-child{font-weight:500}
  .footer{margin-top:32px;font-size:10px;color:#6B7280;border-top:1px solid #E5E9EE;padding-top:12px}
  @media print{body{padding:20px}.no-print{display:none}}
</style></head><body>
<h1>${escapeHtml(title)}</h1>
<div class="sub">Generated ${now} · LATAIF</div>
<table>
<thead><tr>${(header || []).map(c => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>
<tbody>${body.map(r => `<tr>${r.map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody>
</table>
<div class="footer">LATAIF Business Report · ${escapeHtml(title)}</div>
<script>window.addEventListener('load',()=>{setTimeout(()=>window.print(),300)});</script>
</body></html>`);
  w.document.close();
}

type ExportFormat = 'csv' | 'xlsx' | 'pdf';

// UX-0136 — welche Filter in welchem Report wirken. Nur diese werden gezeigt und angewendet.
type ReportFilter = 'category' | 'customer' | 'supplier';
const REPORT_FILTERS: Record<ReportKey, ReportFilter[]> = {
  sales: ['customer'],
  profit: ['customer', 'category'],
  tax: ['customer'],
  inventory: ['category'],
  expense: ['supplier'],
  payables: ['supplier'],
  receivables: ['customer'],
  partner: [],
  staff: ['customer'],
};

// Gewinn/Einstand EINER Rechnungszeile — dieselbe Formel wie bisher im Kategorie-Zweig des Profit-Reports.
// PURCHASE-EDIT D1 — Einstand wirtschaftlich korrigiert; SALES-METRICS-VAT — Margin-VAT einmal abziehen.
function lineProfit(l: InvoiceLine): number {
  return (l.unitPrice - (l.purchasePriceSnapshot || 0)) * Math.max(1, l.quantity || 1) - (l.costCorrection || 0) - (l.taxScheme === 'MARGIN' ? (l.vatAmount || 0) : 0);
}
function lineCost(l: InvoiceLine): number {
  return (l.purchasePriceSnapshot || 0) * Math.max(1, l.quantity || 1) + (l.costCorrection || 0);
}

export function BusinessReportsPage() {
  const navigate = useNavigate();
  // UX-0136 — Report, Zeitraum und Filter bleiben beim Zurückgehen erhalten (wie Suche/Filter der Listen).
  const [active, setActive] = useListState<ReportKey>('report', 'sales');
  const [periodFrom, setPeriodFrom] = useListState<string>('periodFrom', () => calendarPeriodDays('this_month').from);
  const [periodTo, setPeriodTo] = useListState<string>('periodTo', () => calendarPeriodDays('this_month').to);
  const [categoryFilter, setCategoryFilter] = useListState<string>('categoryFilter', '');
  const [customerFilter, setCustomerFilter] = useListState<string>('customerFilter', '');
  const [supplierFilter, setSupplierFilter] = useListState<string>('supplierFilter', '');
  const visibleFilters = REPORT_FILTERS[active];
  // Nur die im aktiven Report wirksamen Filter zählen; die übrigen bleiben gemerkt, wirken hier aber nicht.
  const catF = visibleFilters.includes('category') ? categoryFilter : '';
  const custF = visibleFilters.includes('customer') ? customerFilter : '';
  const supF = visibleFilters.includes('supplier') ? supplierFilter : '';
  const activeFilterCount = [catF, custF, supF].filter(Boolean).length;

  // CENTRAL-UI-PARITY R4A — Bestand und Forderungen kommen aus den gemeinsamen Kernauskuenften;
  // die Berichte rechnen darauf und brauchen selbst keine Datenbank mehr.
  const bestand = useSharedRead('inventory.lot_aggregates.get', {}, lotAggregatesFor, { paare: [], fifo: [] }, []);
  const forderungen = useSharedRead('finance.receivables.get', {}, receivableRowsFor, { rows: [] }, []);

  // UX-0136 — Kalenderzeitraum (Ortszeit-Tage, beide inklusive) als ISO-Grenzen für die bestehenden Vergleiche.
  const periodRange = useMemo(() => dayRangeToIso({ from: periodFrom, to: periodTo }), [periodFrom, periodTo]);
  // Dieselbe Periode als Kalendertage — für Felder, die ein reines Datum speichern (Refund-, Handels-, Bulk-Tage).
  const periodDays = useMemo(() => ({ from: periodFrom || '0000-01-01', to: periodTo || '9999-12-31' }), [periodFrom, periodTo]);

  const { invoices, loadInvoices } = useInvoiceStore();
  const { products, categories, loadProducts, loadCategories } = useProductStore();
  const { expenses, loadExpenses } = useExpenseStore();
  const { suppliers, loadSuppliers } = useSupplierStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { partners, itemOverview, loadPartners } = usePartnerStore();
  const { purchases, loadPurchases, returns: purchaseReturns, loadReturns: loadPurchaseReturns } = usePurchaseStore();
  const { returns: salesReturns, loadReturns: loadSalesReturns } = useSalesReturnStore();
  const { employees, loadEmployees } = useEmployeeStore();
  const { repairs, loadRepairs } = useRepairStore();
  const { transfers, loadTransfers } = useAgentStore();
  const { consignments, loadConsignments } = useConsignmentStore();
  const { debts, loadDebts } = useDebtStore();
  const { trades: scrapTrades, loadTrades: loadScrapTrades } = useScrapTradeStore();

  useEffect(() => {
    loadInvoices(); loadProducts(); loadCategories();
    loadExpenses(); loadSuppliers(); loadCustomers(); loadPartners(); loadPurchases(); loadPurchaseReturns(); loadSalesReturns();
    loadEmployees(); loadRepairs(); loadTransfers(); loadConsignments(); loadDebts(); loadScrapTrades();
  }, [loadInvoices, loadProducts, loadCategories, loadExpenses, loadSuppliers, loadCustomers, loadPartners, loadPurchases, loadSalesReturns, loadEmployees, loadRepairs, loadTransfers, loadConsignments, loadDebts, loadScrapTrades]);

  // Plan §Reports §4+6: Zeitraum-Filter auf Invoice-Liste.
  const filteredInvoices = useMemo(() => {
    // UX-0136 — der Status-Filter entfällt: Sales/Profit/Tax/Staff zählen ohnehin nur FINAL (UNPAID/PARTIAL nie Umsatz).
    return invoices.filter(i => {
      if (custF && i.customerId !== custF) return false;
      const when = i.issuedAt || i.createdAt;
      if (!when) return true;
      return when >= periodRange.from && when <= periodRange.to;
    });
  }, [invoices, periodRange, custF]);

  // REPORT-PERIOD-LISTS — genau die FINAL-Rechnungen, die in Sales/Profit/Tax der Periode zählen (Liste unter dem Report).
  const periodFinalInvoices = useMemo(() => finalInvoicesInPeriod(filteredInvoices, periodRange), [filteredInvoices, periodRange]);
  // Profit mit Kategorie-Filter: nur die Zeilen dieser Kategorie; die Liste zeigt nur Rechnungen mit solchen Zeilen.
  const categoryLinesOf = useMemo(() => {
    const catById = new Map(products.map(p => [p.id, p.categoryId]));
    return (i: { lines: InvoiceLine[] }) => i.lines.filter(l => !!l.productId && catById.get(l.productId) === catF);
  }, [products, catF]);
  const profitListInvoices = useMemo(
    () => (catF ? periodFinalInvoices.filter(i => categoryLinesOf(i).length > 0) : periodFinalInvoices),
    [periodFinalInvoices, catF, categoryLinesOf]);
  // RETURNS-REPORTS (Owner 17.12.) — Kennzeichnung je Rechnung in den Listen (nur wirksame Retouren).
  const returnBadgeOf = (i: ReportInvoice): React.ReactNode => {
    const rs = invoiceReturnState(i, salesReturns);
    if (!rs.state) return null;
    return (
      <span data-report-invoice-returned={rs.state} title={`Returned ${rs.amount.toFixed(3)} BHD — the totals above deduct it`}
        style={{ fontSize: 11, padding: '1px 8px', borderRadius: 999, whiteSpace: 'nowrap', marginRight: 8,
          background: rs.state === 'RETURNED' ? '#FCEBEB' : '#FAEEDA', color: rs.state === 'RETURNED' ? '#A32D2D' : '#854F0B' }}>
        {rs.state === 'RETURNED' ? 'Returned' : 'Partially returned'} · <Bhd v={rs.amount}/>
      </span>
    );
  };
  // RETURNS-REPORTS Feinschliff (Owner 17.12.) — Betrag je Rechnung nach Retouren, nach DERSELBEN Regel wie die
  // Kennzahlen oben: Gross − Retourenbetrag; Profit/Cost anteilig (Betrag/Gross), mit Kategorie-Filter je Zeile nach
  // zurückgegebener Menge. So ergibt die Summe der Liste genau die Kennzahl.
  const zurueckByLine = useMemo(() => returnedByInvoiceLine(periodFinalInvoices, salesReturns), [periodFinalInvoices, salesReturns]);
  const nachRetoure = (i: ReportInvoice) => {
    const rs = invoiceReturnState(i, salesReturns);
    const g = i.grossAmount || 0;
    return { rs, grossRest: g - rs.amount, ratio: g > 0 ? rs.amount / g : 0 };
  };
  const profitCostOf = (i: ReportInvoice) => {
    const ls = catF ? categoryLinesOf(i) : null;
    const pr = ls ? ls.reduce((s, l) => s + lineProfit(l), 0) : profitOfInvoice(i);
    const co = ls ? ls.reduce((s, l) => s + lineCost(l), 0) : effectiveCost(i);
    let prRest = pr, coRest = co;
    if (ls) {
      prRest = 0; coRest = 0;
      for (const l of ls) {
        const rest = 1 - Math.min(1, (zurueckByLine.get(l.id)?.qty || 0) / Math.max(1, l.quantity || 1));
        prRest += lineProfit(l) * rest; coRest += lineCost(l) * rest;
      }
    } else {
      const { ratio } = nachRetoure(i);
      prRest = pr - pr * ratio; coRest = co - co * ratio;
    }
    return { ls, pr, co, prRest, coRest };
  };
  const strike = (v: number) => <span data-report-amount-before-return style={{ textDecoration: 'line-through', color: '#9CA3AF', marginRight: 6 }}><Bhd v={v}/></span>;
  const fullyReturnedCount = periodFinalInvoices.filter(i => invoiceReturnState(i, salesReturns).state === 'RETURNED').length;
  const customerNameOf = (customerId?: string | null): string => {
    const c = customerId ? customers.find(x => x.id === customerId) : undefined;
    return c ? customerFullName(c) || c.company || '\u2014' : '\u2014';
  };

  // ── Sales Report (Plan §Reports §A) — only FINAL count (Plan §Sales §3)
  // Refunds (cash gezahlt auf FINAL-Invoices, im Periode-Range) ziehen Gross/Net/VAT
  // proportional ab — sonst zeigt der Sales-Report inflated Umsatz.
  const salesReport = useMemo(() => {
    // Phase 2 — gross/net/vat/count aus dem zentralen SSOT computeSalesMetrics.
    // Regel (FINAL-only, Refunds anteilig ab, VAT nur VAT_10) lebt dort EINMAL.
    const m = computeSalesMetrics(filteredInvoices, salesReturns, periodRange);
    // RETURNS-REPORTS (Owner 17.12.) — Monatsreihe nach DERSELBEN Regel wie oben (wirksame Retoure, Betrag totalAmount,
    // Monat der Rechnung). Vorher: ausgezahlte Erstattung im Auszahlungsmonat — Summe wich vom Gross Revenue ab.
    const byMonth = grossByInvoiceMonth(filteredInvoices, salesReturns, periodRange);
    return {
      count: m.count,
      gross: m.gross,
      vat: m.vat,
      marginVat: m.marginVat,
      totalVat: m.totalVat,
      net: m.net,
      byMonth,
    };
  }, [filteredInvoices, salesReturns, periodRange]);

  // ── Profit Report (Plan §Reports §B) — optional Category-Filter via invoice_lines
  // Refunds: pro-rata Profit-Anteil abziehen wenn KEIN Category-Filter aktiv (Filter
  // bricht die Aggregation, bleibt unverändert — würde sonst falsch zuordnen).
  const profitReport = useMemo(() => {
    let profit = 0, cost = 0;
    if (catF) {
      // Kategorie-Filter: per-Line aggregieren (die SSOT-Funktion filtert nicht nach Kategorie). RETURNS-REPORTS
      // (Owner 17.12.): wirksame Retouren mindern die Zeile anteilig nach zurückgegebener Menge (Zeilenbezug der
      // Retoure) — vorher blieben sie hier unberücksichtigt. Dieselben Zeilen zeigt die Liste darunter.
      const zurueck = returnedByInvoiceLine(periodFinalInvoices, salesReturns);
      for (const i of periodFinalInvoices) {
        for (const l of categoryLinesOf(i)) {
          const q = Math.max(1, l.quantity || 1);
          const rest = 1 - Math.min(1, (zurueck.get(l.id)?.qty || 0) / q);
          profit += lineProfit(l) * rest; cost += lineCost(l) * rest;
        }
      }
    } else {
      // Phase 2 — profit/cost aus dem zentralen SSOT (FINAL-only, Refunds anteilig ab).
      const m = computeSalesMetrics(filteredInvoices, salesReturns, periodRange);
      profit = m.profit;
      cost = m.cost;
    }
    const margin = salesReport.gross > 0 ? (profit / salesReport.gross) * 100 : 0;
    return { profit, cost, margin };
  }, [filteredInvoices, periodFinalInvoices, salesReport.gross, catF, categoryLinesOf, salesReturns, periodRange]);

  // PARTNER-ITEMS — gemeinsam gekaufte Artikel in derselben Realisierungsregel (voll bezahlte
  // Rechnungen, Rechnungsdatum in der Periode). „Total Profit" oben behält seine Bedeutung und
  // enthält den VOLLEN Artikelgewinn; die Partneranteile werden hier einmal ausgewiesen — aus der
  // Verkaufsgrundlage, NICHT zusätzlich aus dem gebuchten Partneraufwand (kein Bericht liest das
  // Aufwandskonto der Partner-Gewinnanteile), damit nichts doppelt abgezogen wird.
  const jointProfit = useMemo(() => {
    const profitByLine = new Map<string, number>();
    let partnerShares = 0, released = 0;
    for (const p of itemOverview) for (const it of p.items) for (const s of it.sales) {
      if (s.invoiceStatus !== 'FINAL' || !s.issuedAt || s.issuedAt < periodRange.from || s.issuedAt > periodRange.to) continue;
      profitByLine.set(s.invoiceLineId, s.profit);
      partnerShares += s.partnerShare;
      released += s.released;
    }
    const itemProfit = [...profitByLine.values()].reduce((a, v) => a + v, 0);
    return { sales: profitByLine.size, itemProfit, partnerShares, lataifShare: itemProfit - partnerShares, released };
  }, [itemOverview, periodRange]);

  // ── Scrap Gold Spread (Plan §Reports §B+): zählt nur completed Trades im Zeitraum.
  // Spread (sale - purchase) wird als zusätzliches Income/Profit gezählt — niemals
  // der volle Sale Price. Brutto-Cashflows liegen in der scrap_trade_payments-Tabelle
  // (für Banking-View), aber Reports zeigen nur die Marge.
  const scrapReport = useMemo(() => {
    let spread = 0, weight = 0, count = 0, grossSale = 0, grossPurchase = 0;
    for (const t of scrapTrades) {
      if (t.status !== 'completed') continue;
      const when = (t.tradeDate || '').slice(0, 10);
      if (when && (when < periodDays.from || when > periodDays.to)) continue;
      spread += t.profit || 0;
      weight += t.weightGrams || 0;
      grossSale += t.salePrice || 0;
      grossPurchase += t.purchasePrice || 0;
      count++;
    }
    return { spread, weight, count, grossSale, grossPurchase };
  }, [scrapTrades, periodDays]);

  // ── Tax Report (Plan §Reports §C)
  const taxReport = useMemo(() => {
    const finalInvs = filteredInvoices.filter(i => i.status === 'FINAL');
    let vat10 = 0, marginVat = 0, zero = 0;
    for (const i of finalInvs) {
      for (const l of i.lines) {
        if (l.taxScheme === 'VAT_10') vat10 += l.vatAmount;
        // VAT-CONSISTENCY (v0.8.99) — je Zeile dieselbe Margen-VAT wie Haus, Hauptbuch und NBR-Export (auf Fils gerundet).
        else if (l.taxScheme === 'MARGIN') marginVat += vatEngine.marginVatOfLine(l.lineTotal, l.purchasePriceSnapshot, l.quantity, l.vatRate);
        else if (l.taxScheme === 'ZERO') zero += l.lineTotal;
      }
    }
    return { vat10, marginVat, zero };
  }, [filteredInvoices]);

  // ── Inventory Report (Plan §Reports §D)
  // Plan §Commission §5: nur OWN-Ware zählt als Asset.
  // Phase 7 Stock-Lots: Wert kommt aus stock_lots (Σ qty_remaining × unit_cost)
  // statt single product.purchase_price. Bei Multi-Lot-Produkten ist das die
  // einzige korrekte Bewertung. Count zaehlt jetzt auch Stueck (qty), nicht Produkte.
  const inventoryReport = useMemo(() => {
    // BULK METAL V1 — der Bulk-Systemartikel ist kein Stück; sein Wert kommt als eigene Zeile dazu.
    const items: { id: string; name: string; category: string; qty: number; value: number }[] = [];
    const inStock = products.filter(p =>
      (p.stockStatus === 'in_stock' || p.stockStatus === 'IN_STOCK') && p.sourceType === 'OWN' && !p.id.startsWith('bulk-')
      && (!catF || p.categoryId === catF)
    );
    const agg = new Map(bestand.paare);
    let totalCount = 0, totalValue = 0;
    const byCat: Record<string, { id: string; count: number; value: number; name: string }> = {};
    for (const p of inStock) {
      const c = categories.find(x => x.id === p.categoryId);
      const name = c?.name || 'Uncategorized';
      const a = agg.get(p.id);
      const qty = a ? a.totalQty : (p.quantity || 1);
      const val = a ? a.totalValue : p.purchasePrice * (p.quantity || 1);
      totalCount += qty;
      totalValue += val;
      const e = byCat[p.categoryId] || { id: p.categoryId || 'none', count: 0, value: 0, name };
      e.count += qty; e.value += val; e.name = name;
      byCat[p.categoryId] = e;
      items.push({ id: p.id, name: productDisplayName(p) || p.sku || p.id, category: name, qty, value: val });
    }
    items.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
    const bulkValue = (bestand.bulkValueFils ?? 0) / 1000;
    const rows = Object.values(byCat);
    // Bulk-Metall gehört keiner Kategorie — bei aktivem Kategorie-Filter nicht dazu.
    const bulkIn = !catF && bulkValue > 0;
    if (bulkIn) rows.push({ id: 'bulk-metal', count: 0, value: bulkValue, name: 'Bulk metal (by weight)' });
    const from = periodDays.from;
    const to = periodDays.to;
    const bulkLoss = (bestand.bulkLossByDay ?? []).filter(([d]) => d >= from && d <= to).reduce((s, [, v]) => s + v, 0) / 1000;
    return { count: totalCount, value: totalValue + (bulkIn ? bulkValue : 0), byCat: rows, bulkLoss: catF ? 0 : bulkLoss, items };
  }, [products, categories, bestand, periodDays, catF]);

  // UX-0136 Nr. 8 — Lagerbewegungen im Zeitraum, aus den Belegen, bewertet zum HEUTE gültigen Einkaufspreis.
  // Kein historischer Anfangs-/Endbestand; Zahlungsstatus egal. Bestandskorrekturen: Primary/Filialansicht lokal,
  // PC2 über `stock_adjustments.period.get` vom Primary — dieselbe Abfrage, also dasselbe Ergebnis.
  const adjustmentsRead = useSharedRead<{ rows: AdjustmentLike[] }>('stock_adjustments.period.get', { from: periodDays.from, to: periodDays.to },
    (ctx) => ({ rows: postedStockAdjustmentsInPeriod(ctx.branchId, periodDays.from, periodDays.to) }), NO_ADJUSTMENTS, [periodDays.from, periodDays.to]);
  const movements: MovementSection[] = useMemo(() => {
    const adjustments = adjustmentsRead.rows ?? [];
    return inventoryMovements({
      products: products.map(p => ({ id: p.id, name: productDisplayName(p) || p.sku || p.id, purchasePrice: p.purchasePrice || 0, sourceType: p.sourceType, categoryId: p.categoryId })),
      invoices, purchases, salesReturns, purchaseReturns, adjustments,
      range: periodDays, categoryId: catF || undefined,
    });
  }, [products, invoices, purchases, salesReturns, purchaseReturns, periodDays, catF, adjustmentsRead]);

  // ── Expense Report (Plan §Reports §E)
  const expenseReport = useMemo(() => {
    // REPORT-PERIOD-LISTS — der Expense-Report folgt jetzt der gewählten Periode (vorher: immer alle Ausgaben).
    // Dieselbe Regel wie getTotalsByCategory (stornierte zählen nicht), nur auf das Ausgabedatum der Periode.
    const list = expensesInPeriod(expenses, periodRange).filter(e => !supF || e.supplierId === supF);
    const totals = expenseTotalsByCategory(list);
    // v0.6.0 — Inventory-Kosten sind kapitalisierte Herstellkosten (COGS), keine
    // laufende Betriebsausgabe → vom operativen Total ausgeschlossen.
    const total = Object.entries(totals)
      .filter(([k]) => !isCapitalizedExpenseCategory(k))
      .reduce((s, [, v]) => s + v, 0);
    // By month — kapitalisierte Kategorien ausgeschlossen
    const byMonth: Record<string, number> = {};
    for (const e of list) {
      if (isCapitalizedExpenseCategory(e.category)) continue;
      const m = (e.expenseDate || '').substring(0, 7);
      byMonth[m] = (byMonth[m] || 0) + e.amount;
    }
    return { total, totals, byMonth, list };
  }, [expenses, periodRange, supF]);

  // ── Payables Report (Plan §Reports §F)
  const payablesReport = useMemo(() => {
    const bySupplier = suppliers.map(s => ({
      id: s.id,
      name: s.name,
      totalPurchases: s.totalPurchases || 0,
      totalPaid: s.totalPaid || 0,
      outstanding: s.outstandingBalance || 0,
    })).filter(s => s.outstanding > 0 && (!supF || s.id === supF));
    const total = bySupplier.reduce((s, x) => s + x.outstanding, 0);
    // PARTNER — offene Auszahlungen aus gemeinsam gekauften Artikeln: der offene Stand der Partnerlogik,
    // getrennt von den Lieferanten ausgewiesen (die Lieferantensumme bleibt, wie sie war).
    const byPartner: Record<string, { name: string; outstanding: number; count: number }> = {};
    // Mit Lieferanten-Filter keine Partnerzeilen (ein Partner ist kein Lieferant).
    for (const r of supF ? [] : partnerOpenRows(itemOverview)) {
      if (r.side !== 'PAYABLE') continue;
      const e = byPartner[r.partnerId] || { name: r.partnerName, outstanding: 0, count: 0 };
      e.outstanding += r.open; e.count += 1;
      byPartner[r.partnerId] = e;
    }
    const partners = Object.values(byPartner);
    return { total, bySupplier, byPartner: partners, partnerTotal: partners.reduce((s, x) => s + x.outstanding, 0) };
  }, [suppliers, itemOverview, supF]);

  // ── Receivables Report (Plan §Reports §G)
  // SSOT: receivablesBreakdown() deckt ALLE Forderungsquellen ab (Invoice,
  // Consignment, Approval-Sold ohne Invoice, offene Repairs), ist Credit-Note-
  // bereinigt und damit identisch zur Dashboard-RECEIVABLES-KPI. Die alte
  // Variante zählte nur PARTIAL-Invoices und unterschlug Approval/Consignment/Repair.
  const receivablesReport = useMemo(() => {
    // PARTNER — die Aufstellung enthält auch, was Partner schulden. Jede Zeile zählt genau einmal:
    // Kunden in der Kundensumme (unverändert), Partner getrennt darunter.
    const rows = forderungen.rows.filter((r) => r.source !== 'PARTNER');
    // UX-0136 — Kunden-Filter: nur die Zeilen dieses Kunden (Summe und Liste aus denselben Zeilen).
    const kundenzeilen = custF ? rows.filter((r) => r.customerId === custF) : rows;
    const byCustomer: Record<string, { id: string; name: string; outstanding: number; count: number }> = {};
    for (const r of kundenzeilen) {
      const e = byCustomer[r.customerId] || { id: r.customerId, name: r.customerName, outstanding: 0, count: 0 };
      e.outstanding += r.open; e.count += 1;
      byCustomer[r.customerId] = e;
    }
    const total = kundenzeilen.reduce((s, r) => s + r.open, 0);
    const byPartner: Record<string, { name: string; outstanding: number; count: number }> = {};
    // Mit Kunden-Filter keine Partnerzeilen.
    for (const r of custF ? [] : forderungen.rows) {
      if (r.source !== 'PARTNER') continue;
      const key = r.partnerId || r.customerName;
      const e = byPartner[key] || { name: r.customerName, outstanding: 0, count: 0 };
      e.outstanding += r.open; e.count += 1;
      byPartner[key] = e;
    }
    const partners = Object.values(byPartner);
    return { total, byCustomer: Object.values(byCustomer), byPartner: partners, partnerTotal: partners.reduce((s, x) => s + x.outstanding, 0) };
  }, [forderungen, custF]);

  // ── Partner Report (Plan §Reports §H)
  const partnerReport = useMemo(() => {
    const rows = partners.map(p => ({
      name: p.name,
      share: p.sharePercentage,
      invested: p.totalInvested || 0,
      withdrawn: p.totalWithdrawn || 0,
      profitShare: p.totalProfitShare || 0,
      balance: p.balance || 0,
    }));
    const totalBalance = rows.reduce((s, x) => s + x.balance, 0);
    return { rows, totalBalance };
  }, [partners]);

  // ── Staff Report ── Sales + Repairs + Purchases + Transfers + Consignments + Returns + Debts
  // pro Mitarbeiter im Periode-Range.
  // Unassigned (kein staff_id) wird als separate Zeile gefuehrt damit die Summen
  // mit den jeweiligen Modul-Reports uebereinstimmen.
  const staffReport = useMemo(() => {
    const inRange = (when: string | undefined | null): boolean => {
      if (!when) return false;
      return when >= periodRange.from && when <= periodRange.to;
    };
    const finalInvs = filteredInvoices.filter(i => i.status === 'FINAL');
    const repairsInRange    = repairs.filter(r => inRange(r.receivedAt || r.createdAt));
    const purchasesInRange  = purchases.filter(p => p.status !== 'CANCELLED' && inRange(p.purchaseDate || p.createdAt));
    const transfersInRange  = transfers.filter(t => inRange(t.transferredAt || t.createdAt));
    const consignsInRange   = consignments.filter(c => inRange(c.agreementDate || c.createdAt));
    const returnsInRange    = salesReturns.filter(r => inRange(r.returnDate || r.createdAt));
    const debtsInRange      = debts.filter(d => inRange(d.createdAt));

    type StaffRow = {
      id: string;
      name: string;
      role: string;
      revenue: number;
      profit: number;
      invoiceCount: number;
      repairCount: number;
      repairCharge: number;
      purchaseCount: number;
      purchaseSpend: number;
      transferCount: number;
      consignCount: number;
      returnCount: number;
      debtCount: number;
    };
    const map = new Map<string, StaffRow>();
    const ensure = (id: string, name: string, role: string): StaffRow => {
      const existing = map.get(id);
      if (existing) return existing;
      const row: StaffRow = {
        id, name, role,
        revenue: 0, profit: 0, invoiceCount: 0,
        repairCount: 0, repairCharge: 0,
        purchaseCount: 0, purchaseSpend: 0,
        transferCount: 0, consignCount: 0, returnCount: 0, debtCount: 0,
      };
      map.set(id, row);
      return row;
    };
    const resolve = (sid: string | undefined | null): StaffRow => {
      const id = sid || '__unassigned__';
      if (id === '__unassigned__') return ensure(id, 'Unassigned', '—');
      const e = employees.find(x => x.id === id);
      return ensure(id, e?.name || id.slice(0, 8), e?.role || '—');
    };

    for (const e of employees) ensure(e.id, e.name, e.role || '—');
    for (const i of finalInvs) {
      const e = resolve(i.staffId);
      e.revenue      += i.grossAmount || 0;
      e.profit       += profitOfInvoice(i);
      e.invoiceCount += 1;
    }
    for (const r of repairsInRange) {
      const e = resolve(r.staffId);
      e.repairCount  += 1;
      e.repairCharge += r.chargeToCustomer || 0;
    }
    for (const p of purchasesInRange) {
      const e = resolve(p.staffId);
      e.purchaseCount += 1;
      e.purchaseSpend += p.totalAmount || 0;
    }
    for (const t of transfersInRange) {
      const e = resolve(t.staffId);
      e.transferCount += 1;
    }
    for (const c of consignsInRange) {
      const e = resolve(c.staffId);
      e.consignCount += 1;
    }
    for (const r of returnsInRange) {
      const e = resolve(r.staffId);
      e.returnCount += 1;
    }
    for (const d of debtsInRange) {
      const e = resolve(d.staffId);
      e.debtCount += 1;
    }
    const rows = Array.from(map.values())
      .filter(r => r.invoiceCount > 0 || r.repairCount > 0 || r.purchaseCount > 0
                 || r.transferCount > 0 || r.consignCount > 0 || r.returnCount > 0 || r.debtCount > 0)
      .sort((a, b) => b.revenue - a.revenue);
    const totals = rows.reduce(
      (s, r) => ({
        revenue: s.revenue + r.revenue,
        profit: s.profit + r.profit,
        invoiceCount: s.invoiceCount + r.invoiceCount,
        repairCount: s.repairCount + r.repairCount,
        repairCharge: s.repairCharge + r.repairCharge,
        purchaseCount: s.purchaseCount + r.purchaseCount,
        purchaseSpend: s.purchaseSpend + r.purchaseSpend,
        transferCount: s.transferCount + r.transferCount,
        consignCount: s.consignCount + r.consignCount,
        returnCount: s.returnCount + r.returnCount,
        debtCount: s.debtCount + r.debtCount,
      }),
      {
        revenue: 0, profit: 0, invoiceCount: 0,
        repairCount: 0, repairCharge: 0,
        purchaseCount: 0, purchaseSpend: 0,
        transferCount: 0, consignCount: 0, returnCount: 0, debtCount: 0,
      }
    );
    return { rows, totals };
  }, [filteredInvoices, repairs, purchases, transfers, consignments, salesReturns, debts, periodRange, employees]);

  function buildReportRows(): { title: string; rows: string[][] } {
    switch (active) {
      case 'sales':
        return { title: 'Sales Report', rows: [
          ['Month', 'Gross Revenue'],
          ...Object.entries(salesReport.byMonth).sort().map(([m, v]) => [m, v.toFixed(2)]),
          ['', ''],
          ['Total Count', String(salesReport.count)],
          ['Total Gross', salesReport.gross.toFixed(2)],
          ['Standard VAT', salesReport.vat.toFixed(2)],
          ['Margin VAT', salesReport.marginVat.toFixed(2)],
          ['Total Sales VAT', salesReport.totalVat.toFixed(2)],
          ['Total Net', salesReport.net.toFixed(2)],
        ]};
      case 'profit':
        return { title: 'Profit Report', rows: [
          ['Metric', 'Value (BHD)'],
          ['Gross Revenue', salesReport.gross.toFixed(2)],
          ['Total Cost (Purchase)', profitReport.cost.toFixed(2)],
          ['Total Profit', profitReport.profit.toFixed(2)],
          ['Margin %', profitReport.margin.toFixed(2)],
          ['Jointly bought items — item profit', jointProfit.itemProfit.toFixed(2)],
          ['Jointly bought items — partner shares', jointProfit.partnerShares.toFixed(2)],
          ['Jointly bought items — LATAIF share', jointProfit.lataifShare.toFixed(2)],
          ['Total Profit after partner shares', (profitReport.profit - jointProfit.partnerShares).toFixed(2)],
        ]};
      case 'tax':
        return { title: 'Tax Report (VAT)', rows: [
          ['Tax Type', 'Amount (BHD)'],
          ['VAT 10% (visible)', taxReport.vat10.toFixed(2)],
          ['Margin VAT (internal)', taxReport.marginVat.toFixed(2)],
          ['Zero-Rated (0% revenue)', taxReport.zero.toFixed(2)],
        ]};
      case 'inventory':
        return { title: 'Inventory Report', rows: [
          ['Category', 'Items in stock', 'Value (BHD)'],
          ...inventoryReport.byCat.map(c => [c.name, String(c.count), c.value.toFixed(2)]),
          ['', '', ''],
          ['Total', String(inventoryReport.count), inventoryReport.value.toFixed(2)],
          ['', '', ''],
          ['Movements in period (current cost)', 'Qty own / consignment', 'Value own / consignment (BHD)'],
          ...movements.map(s => [MOVEMENT_LABELS[s.kind], `${s.own.qty} / ${s.consignment.qty}`, `${s.own.total.toFixed(2)} / ${s.consignment.total.toFixed(2)}`]),
        ]};
      case 'expense':
        return { title: 'Expense Report', rows: [
          ['Category', 'Amount (BHD)'],
          ...Object.entries(expenseReport.totals).map(([k, v]) => [
            isCapitalizedExpenseCategory(k) ? `${k} (capitalized — COGS, not operating)` : k,
            v.toFixed(2),
          ]),
          ['', ''],
          ['Operating Total', expenseReport.total.toFixed(2)],
        ]};
      case 'payables':
        return { title: 'Payables Report', rows: [
          ['Supplier', 'Purchases + Expenses', 'Paid', 'Outstanding'],
          ...payablesReport.bySupplier.map(s => [s.name, s.totalPurchases.toFixed(2), s.totalPaid.toFixed(2), s.outstanding.toFixed(2)]),
          ['', '', '', ''],
          ['Total outstanding', '', '', payablesReport.total.toFixed(2)],
          ...(payablesReport.byPartner.length ? [
            ['', '', '', ''],
            ['Partner (jointly bought items)', 'Open items', '', 'Outstanding'],
            ...payablesReport.byPartner.map(p => [p.name, String(p.count), '', p.outstanding.toFixed(2)]),
            ['We need to pay partners', '', '', payablesReport.partnerTotal.toFixed(2)],
          ] : []),
        ]};
      case 'receivables':
        return { title: 'Receivables Report', rows: [
          ['Customer', 'Open items', 'Outstanding'],
          ...receivablesReport.byCustomer.map(c => [c.name, String(c.count), c.outstanding.toFixed(2)]),
          ['', '', ''],
          ['Total outstanding', '', receivablesReport.total.toFixed(2)],
          ...(receivablesReport.byPartner.length ? [
            ['', '', ''],
            ['Partner (jointly bought items)', 'Open items', 'Outstanding'],
            ...receivablesReport.byPartner.map(p => [p.name, String(p.count), p.outstanding.toFixed(2)]),
            ['Partners need to pay us', '', receivablesReport.partnerTotal.toFixed(2)],
          ] : []),
        ]};
      case 'partner':
        return { title: 'Partner Report', rows: [
          ['Partner', 'Share %', 'Invested', 'Withdrawn', 'Profit share', 'Balance'],
          ...partnerReport.rows.map(r => [r.name, r.share.toFixed(2), r.invested.toFixed(2), r.withdrawn.toFixed(2), r.profitShare.toFixed(2), r.balance.toFixed(2)]),
          ['', '', '', '', '', ''],
          ['Total balance', '', '', '', '', partnerReport.totalBalance.toFixed(2)],
        ]};
      case 'staff':
        return { title: 'Activity by Staff', rows: [
          ['Staff', 'Role', 'Invoices', 'Revenue', 'Profit', 'Repairs', 'Repair Charge',
           'Purchases', 'Purchase Spend', 'Transfers', 'Consignments', 'Returns', 'Debts'],
          ...staffReport.rows.map(r => [
            r.name, r.role, String(r.invoiceCount),
            r.revenue.toFixed(2), r.profit.toFixed(2),
            String(r.repairCount), r.repairCharge.toFixed(2),
            String(r.purchaseCount), r.purchaseSpend.toFixed(2),
            String(r.transferCount), String(r.consignCount),
            String(r.returnCount), String(r.debtCount),
          ]),
          ['', '', '', '', '', '', '', '', '', '', '', '', ''],
          ['Total', '', String(staffReport.totals.invoiceCount),
           staffReport.totals.revenue.toFixed(2), staffReport.totals.profit.toFixed(2),
           String(staffReport.totals.repairCount), staffReport.totals.repairCharge.toFixed(2),
           String(staffReport.totals.purchaseCount), staffReport.totals.purchaseSpend.toFixed(2),
           String(staffReport.totals.transferCount), String(staffReport.totals.consignCount),
           String(staffReport.totals.returnCount), String(staffReport.totals.debtCount)],
        ]};
    }
  }

  // UX-0136 — die Einzellisten unter dem Report gehen mit in den Export (dieselben Zeilen wie auf dem Bildschirm).
  function buildDetailRows(): string[][] {
    const day = (iso?: string | null) => String(iso || '').slice(0, 10);
    const invRows = (list: typeof periodFinalInvoices, amount: (i: (typeof periodFinalInvoices)[number]) => string[], head: string[]) => [
      ['Date', 'Invoice #', 'Client', ...head],
      ...list.map(i => [day(i.issuedAt || i.createdAt), formatInvoiceDisplayShort(i), customerNameOf(i.customerId), ...amount(i)]),
    ];
    switch (active) {
      case 'sales': return invRows(periodFinalInvoices, i => [i.grossAmount.toFixed(3)], ['Gross']);
      case 'profit': return invRows(profitListInvoices, i => {
        const ls = catF ? categoryLinesOf(i) : null;
        const co = ls ? ls.reduce((s, l) => s + lineCost(l), 0) : effectiveCost(i);
        const pr = ls ? ls.reduce((s, l) => s + lineProfit(l), 0) : profitOfInvoice(i);
        return [co.toFixed(3), pr.toFixed(3)];
      }, ['Cost', 'Profit']);
      case 'tax': return invRows(periodFinalInvoices, i => {
        let v10 = 0, mv = 0;
        for (const l of i.lines) {
          if (l.taxScheme === 'VAT_10') v10 += l.vatAmount;
          else if (l.taxScheme === 'MARGIN') mv += vatEngine.marginVatOfLine(l.lineTotal, l.purchasePriceSnapshot, l.quantity, l.vatRate);
        }
        return [v10.toFixed(3), mv.toFixed(3)];
      }, ['VAT 10%', 'Margin VAT']);
      case 'expense': return [
        ['Date', 'Expense #', 'Category', 'Description', 'Amount'],
        ...expenseReport.list.map(e => [day(e.expenseDate), e.expenseNumber, e.category, e.description || '', e.amount.toFixed(3)]),
      ];
      case 'inventory': return [
        ['Item', 'Category', 'Qty', 'Value (cost)'],
        ...inventoryReport.items.map(it => [it.name, it.category, String(it.qty), it.value.toFixed(3)]),
        [],
        ['Movement', 'Date', 'Document', 'Item', 'Stock', 'Qty', 'Current cost', 'Total'],
        ...movements.flatMap(s => s.rows.map(r => [MOVEMENT_LABELS[s.kind], day(r.date), r.docLabel, r.productName, r.ownership === 'CONSIGNMENT' ? 'Consignment' : 'Own', String(r.qty), r.unitCost.toFixed(3), r.total.toFixed(3)])),
      ];
      default: return [];
    }
  }

  function handleExport(format: ExportFormat) {
    const built = buildReportRows();
    const detail = buildDetailRows();
    const rows = detail.length > 1 ? [...built.rows, [''], ...detail] : built.rows;
    const filterText = [
      catF ? `Category: ${categories.find(c => c.id === catF)?.name || catF}` : '',
      custF ? `Customer: ${customerNameOf(custF)}` : '',
      supF ? `Supplier: ${suppliers.find(s => s.id === supF)?.name || supF}` : '',
    ].filter(Boolean).join(' · ');
    const title = `${built.title} · ${periodFrom || 'start'} – ${periodTo || 'today'}${filterText ? ' · ' + filterText : ''}`;
    const base = `report_${active}`;
    // CSV trägt wie Excel/PDF Report, Zeitraum und Filter in der ersten Zeile — die Datei sagt, wofür sie steht.
    if (format === 'csv') downloadCsv(`${base}.csv`, [[title], ...rows]);
    else if (format === 'xlsx') downloadExcel(`${base}.xls`, title, rows);
    else printPdf(title, rows);
  }

  return (
    <PageLayout
      title="Reports"
      subtitle="Structured business reports — Plan §Reports §A–§H"
      actions={
        <div className="flex gap-2">
          <Button variant="ghost" onClick={() => handleExport('pdf')}><Download size={14} /> PDF</Button>
          <Button variant="ghost" onClick={() => handleExport('xlsx')}><Download size={14} /> Excel</Button>
          <Button variant="primary" onClick={() => handleExport('csv')}><Download size={14} /> CSV</Button>
        </div>
      }
    >
      {/* UX-0136 — ein Kalenderzeitraum für alle Reports (All Time = früher „Live"); bleibt beim Zurückgehen erhalten. */}
      <DateRangeFilter from={periodFrom} to={periodTo} testId="reports"
        onChange={(f, t) => { setPeriodFrom(f); setPeriodTo(t); }} />

      {/* Nur die Filter, die im gewählten Report wirken. */}
      {(visibleFilters.length > 0) && (
        <div style={{ display: 'flex', gap: 10, marginBottom: 24, flexWrap: 'wrap', alignItems: 'center' }} data-report-filters={visibleFilters.join(',')}>
          {visibleFilters.includes('category') && (
            <select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)} data-report-filter-category
              style={{ padding: '5px 10px', fontSize: 11, border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF' }}>
              <option value="">All categories</option>
              {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          {visibleFilters.includes('customer') && (
            <select value={customerFilter} onChange={e => setCustomerFilter(e.target.value)} data-report-filter-customer
              style={{ padding: '5px 10px', fontSize: 11, border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF' }}>
              <option value="">All customers</option>
              {customers.map(c => <option key={c.id} value={c.id}>{customerFullName(c)}</option>)}
            </select>
          )}
          {visibleFilters.includes('supplier') && (
            <select value={supplierFilter} onChange={e => setSupplierFilter(e.target.value)} data-report-filter-supplier
              style={{ padding: '5px 10px', fontSize: 11, border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF' }}>
              <option value="">All suppliers</option>
              {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
          {activeFilterCount > 0 && (
            <button onClick={() => { setCategoryFilter(''); setCustomerFilter(''); setSupplierFilter(''); }}
              style={{ fontSize: 11, color: '#6B7280', background: 'transparent', border: 'none', cursor: 'pointer' }}>Clear filters</button>
          )}
        </div>
      )}

{/* Tabs */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 24, overflowX: 'auto', paddingBottom: 4 }}>
        {REPORTS.map(r => (
          <button key={r.key} onClick={() => setActive(r.key)}
            className="cursor-pointer rounded-full transition-all"
            style={{
              padding: '8px 16px', fontSize: 13, flexShrink: 0,
              border: `1px solid ${active === r.key ? '#0F0F10' : '#E5E9EE'}`,
              background: active === r.key ? '#0F0F10' : '#FFFFFF',
              color: active === r.key ? '#FFFFFF' : '#0F0F10',
              display: 'flex', alignItems: 'center', gap: 6,
            }}
          >
            <r.icon size={14} /> {r.label}
          </button>
        ))}
      </div>

      {active === 'sales' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 }}>
            <MetricCard label="INVOICES (FINAL)" value={String(salesReport.count)}
              sub={fullyReturnedCount > 0 ? <span data-report-fully-returned-count={fullyReturnedCount} style={{ color: '#A32D2D' }}>incl. {fullyReturnedCount} fully returned</span> : undefined} />
            <MetricCard label="GROSS REVENUE" value={`${fmt(salesReport.gross)} BHD`} />
            <MetricCard label="NET REVENUE" value={`${fmt(salesReport.net)} BHD`} />
          </div>
          {/* SALES-METRICS-VAT — VAT transparent: Gross Revenue − Total Sales VAT = Net Revenue. */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 }} data-report-sales-vat>
            <MetricCard label="STANDARD VAT" value={`${fmt(salesReport.vat)} BHD`} />
            <MetricCard label="MARGIN VAT" value={`${fmt(salesReport.marginVat)} BHD`} />
            <MetricCard label="TOTAL SALES VAT" value={`${fmt(salesReport.totalVat)} BHD`} />
          </div>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>REVENUE BY MONTH</span>
            {Object.entries(salesReport.byMonth).sort().map(([m, v]) => (
              <div key={m} className="flex justify-between" style={{ padding: '8px 0', borderBottom: '1px solid #E5E9EE', fontSize: 13 }}>
                <span style={{ color: '#0F0F10' }}>{m}</span>
                <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={v}/> BHD</span>
              </div>
            ))}
            {Object.keys(salesReport.byMonth).length === 0 && <p style={{ color: '#6B7280', fontSize: 13 }}>No FINAL invoices yet.</p>}
          </Card>
          <PeriodInvoiceList title="INVOICES IN PERIOD (FINAL)" invoices={periodFinalInvoices} customerNameOf={customerNameOf}
            onOpen={id => navigate(`/invoices/${id}`)}
            amountOf={i => {
              const { rs, grossRest } = nachRetoure(i);
              return { label: 'Gross', extra: returnBadgeOf(i) ?? undefined,
                node: rs.state ? <>{strike(i.grossAmount)}<span data-report-amount-after-return><Bhd v={grossRest}/></span> BHD</> : <><Bhd v={i.grossAmount}/> BHD</> };
            }}
            footer={<ListTotal label="Total of listed invoices (after returns) = Gross Revenue"
              value={periodFinalInvoices.reduce((s, i) => s + nachRetoure(i).grossRest, 0)} />} />
        </div>
      )}

      {active === 'profit' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 }}>
            <MetricCard
              label="TOTAL PROFIT"
              value={`${fmt(profitReport.profit + scrapReport.spread)} BHD`}
              unit={scrapReport.count > 0 ? `incl. ${fmt(scrapReport.spread)} scrap` : undefined}
            />
            <MetricCard label="INVOICES COST" value={`${fmt(profitReport.cost)} BHD`} />
            <MetricCard label="MARGIN %" value={profitReport.margin.toFixed(1)} unit="%" />
          </div>

          {jointProfit.sales > 0 && (
            <Card>
              <span className="text-overline" style={{ marginBottom: 12, display: 'block' }} data-report-joint-profit>
                JOINTLY BOUGHT ITEMS · {jointProfit.sales} sale{jointProfit.sales === 1 ? '' : 's'}
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, fontSize: 12 }}>
                <div>
                  <div style={{ color: '#6B7280', marginBottom: 4 }}>Item profit (100 %, after card fees)</div>
                  <div style={{ fontWeight: 600 }} data-report-joint-item-profit={jointProfit.itemProfit.toFixed(3)}><Bhd v={jointProfit.itemProfit} /> BHD</div>
                </div>
                <div>
                  <div style={{ color: '#6B7280', marginBottom: 4 }}>Partner shares (agreed)</div>
                  <div style={{ fontWeight: 600 }} data-report-joint-partner-share={jointProfit.partnerShares.toFixed(3)}><Bhd v={jointProfit.partnerShares} /> BHD</div>
                  <div style={{ color: '#9CA3AF', fontSize: 11 }}>released <Bhd v={jointProfit.released} /></div>
                </div>
                <div>
                  <div style={{ color: '#6B7280', marginBottom: 4 }}>LATAIF share</div>
                  <div style={{ fontWeight: 600 }} data-report-joint-lataif-share={jointProfit.lataifShare.toFixed(3)}><Bhd v={jointProfit.lataifShare} /> BHD</div>
                </div>
                <div>
                  <div style={{ color: '#6B7280', marginBottom: 4 }}>Total profit after partner shares</div>
                  <div style={{ fontWeight: 600 }} data-report-profit-after-partners={(profitReport.profit - jointProfit.partnerShares).toFixed(3)}>
                    <Bhd v={profitReport.profit - jointProfit.partnerShares} /> BHD
                  </div>
                </div>
              </div>
              <div style={{ fontSize: 11, color: '#6B7280', marginTop: 10, fontStyle: 'italic' }}>
                „Total Profit" above includes the full profit of jointly bought items. Partner shares are deducted only here, once.
                {categoryFilter ? ' The category filter does not apply to this block.' : ''}
              </div>
            </Card>
          )}

          {scrapReport.count > 0 && (
            <Card>
              <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>
                SCRAP GOLD INCOME · {scrapReport.count} trade{scrapReport.count === 1 ? '' : 's'} · {scrapReport.weight.toFixed(1)} g
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, fontSize: 12 }}>
                <div>
                  <div style={{ color: '#6B7280', marginBottom: 4 }}>Gross Purchase</div>
                  <div style={{ fontWeight: 600 }}><Bhd v={scrapReport.grossPurchase} /> BHD</div>
                </div>
                <div>
                  <div style={{ color: '#6B7280', marginBottom: 4 }}>Gross Sale</div>
                  <div style={{ fontWeight: 600 }}><Bhd v={scrapReport.grossSale} /> BHD</div>
                </div>
                <div>
                  <div style={{ color: '#6B7280', marginBottom: 4 }}>Spread (Income)</div>
                  <div style={{ fontWeight: 600, color: scrapReport.spread >= 0 ? '#16A34A' : '#DC2626' }}>
                    {scrapReport.spread >= 0 ? '+' : ''}<Bhd v={scrapReport.spread} /> BHD
                  </div>
                </div>
                <div>
                  <div style={{ color: '#6B7280', marginBottom: 4 }}>Margin</div>
                  <div style={{ fontWeight: 600 }}>
                    {scrapReport.grossSale > 0
                      ? `${((scrapReport.spread / scrapReport.grossSale) * 100).toFixed(1)}%`
                      : '—'}
                  </div>
                </div>
              </div>
              <div style={{ fontSize: 11, color: '#6B7280', marginTop: 10, fontStyle: 'italic' }}>
                Nur der Spread (Sale − Purchase) zählt als Income — Brutto-Beträge sind nur Audit.
              </div>
            </Card>
          )}

          {/* REPORT-PERIOD-LISTS — vorher: die ersten 20 FINAL-Rechnungen aller Zeiten; jetzt alle der Periode, anklickbar. */}
          <PeriodInvoiceList title={catF ? 'FINAL INVOICES IN PERIOD (Profit of the selected category per Invoice)' : 'FINAL INVOICES IN PERIOD (Profit per Invoice)'}
            invoices={profitListInvoices} customerNameOf={customerNameOf}
            onOpen={id => navigate(`/invoices/${id}`)}
            amountOf={i => {
              const { ls, pr, co, prRest, coRest } = profitCostOf(i);
              const geaendert = Math.abs(pr - prRest) > 0.0005 || Math.abs(co - coRest) > 0.0005;
              return {
                label: 'Profit',
                extra: <>{returnBadgeOf(i)}<span style={{ color: '#6B7280' }}>Cost: {geaendert && strike(co)}<Bhd v={coRest}/>{!ls && i.costCorrection ? <span title="includes a cost correction from a purchase edit" style={{ color: '#B45309' }}> *</span> : null}</span></>,
                node: <span style={{ color: prRest >= 0 ? '#16A34A' : '#DC2626' }}>{geaendert && strike(pr)}<span data-report-amount-after-return>{prRest >= 0 ? '+' : ''}<Bhd v={prRest}/></span> BHD</span>,
              };
            }}
            footer={<ListTotal label="Total profit of listed invoices (after returns) = Total Profit (invoices)"
              value={profitListInvoices.reduce((s, i) => s + profitCostOf(i).prRest, 0)} />} />
        </div>
      )}

      {active === 'tax' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 }}>
            <MetricCard label="VAT 10% (VISIBLE)" value={`${fmt(taxReport.vat10)} BHD`} />
            <MetricCard label="MARGIN VAT (INTERNAL)" value={`${fmt(taxReport.marginVat)} BHD`} />
            <MetricCard label="ZERO-RATED REVENUE" value={`${fmt(taxReport.zero)} BHD`} />
          </div>
          <Card>
            <p style={{ fontSize: 13, color: '#6B7280' }}>Plan §Tax: VAT 10% ist sichtbar auf Rechnung, Margin-VAT wird intern gerechnet (nicht sichtbar für Kunden), Zero ist 0%.</p>
          </Card>
          <PeriodInvoiceList title="FINAL INVOICES IN PERIOD (VAT per Invoice)" invoices={periodFinalInvoices} customerNameOf={customerNameOf}
            onOpen={id => navigate(`/invoices/${id}`)}
            amountOf={i => {
              let v10 = 0, mv = 0;
              for (const l of i.lines) {
                if (l.taxScheme === 'VAT_10') v10 += l.vatAmount;
                else if (l.taxScheme === 'MARGIN') mv += vatEngine.marginVatOfLine(l.lineTotal, l.purchasePriceSnapshot, l.quantity, l.vatRate);
              }
              return {
                label: 'VAT',
                extra: <span style={{ color: '#6B7280' }}>VAT 10%: <Bhd v={v10}/> · Margin VAT: <Bhd v={mv}/></span>,
                node: <><Bhd v={v10 + mv}/> BHD</>,
              };
            }} />
        </div>
      )}

      {active === 'inventory' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 16 }}>
            <MetricCard label="ITEMS IN STOCK" value={String(inventoryReport.count)} />
            <MetricCard label="STOCK VALUE (COST)" value={`${fmt(inventoryReport.value)} BHD`} />
          </div>
          {inventoryReport.bulkLoss > 0 && (
            <MetricCard label="INVENTORY LOSS (BULK METAL) IN PERIOD" value={`−${fmt(inventoryReport.bulkLoss)} BHD`} />
          )}
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>STOCK BY CATEGORY</span>
            {inventoryReport.byCat.map(c => (
              <div key={c.id} className="flex justify-between items-center" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE', fontSize: 13 }}>
                <span style={{ color: '#0F0F10' }}>{c.name}</span>
                <div className="flex gap-6">
                  <span style={{ color: '#6B7280' }}>{c.count} items</span>
                  <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={c.value}/> BHD</span>
                </div>
              </div>
            ))}
          </Card>
          {/* REPORT-PERIOD-LISTS — der Bestand ist ein Stand von heute (die Periode gilt hier nur für den Bulk-Verlust). */}
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>ITEMS IN STOCK (CURRENT) · {inventoryReport.items.length}</span>
            <div style={{ maxHeight: 520, overflowY: 'auto' }}>
              {inventoryReport.items.length === 0 && <p style={{ color: '#6B7280', fontSize: 13 }}>No items in stock.</p>}
              {inventoryReport.items.map(it => (
                <ClickRow key={it.id} onClick={() => navigate(`/collection/${it.id}`)} dataAttr={{ 'data-report-stock-item': it.id }}>
                  <span style={{ color: '#0F0F10', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.name}</span>
                  <span style={{ color: '#6B7280', width: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.category}</span>
                  <span style={{ color: '#6B7280', width: 60, textAlign: 'right' }}>{it.qty} pc</span>
                  <span className="font-mono" style={{ color: '#0F0F10', width: 130, textAlign: 'right' }}><Bhd v={it.value}/> BHD</span>
                </ClickRow>
              ))}
            </div>
          </Card>
          <MovementsPanel sections={movements} onOpen={(href) => navigate(href)} />
        </div>
      )}

      {active === 'expense' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <MetricCard label="OPERATING EXPENSES" value={`${fmt(expenseReport.total)} BHD`} />
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>BY CATEGORY</span>
            {Object.entries(expenseReport.totals).map(([k, v]) => {
              const capitalized = isCapitalizedExpenseCategory(k);
              return (
                <div key={k} className="flex justify-between" style={{ padding: '8px 0', borderBottom: '1px solid #E5E9EE', fontSize: 13 }}>
                  <span style={{ color: '#0F0F10' }}>
                    {k}
                    {capitalized && <span style={{ fontSize: 11, color: '#6B7280' }}> · capitalized (COGS, not operating)</span>}
                  </span>
                  <span className="font-mono" style={{ color: capitalized ? '#6B7280' : '#DC2626' }}><Bhd v={v}/> BHD</span>
                </div>
              );
            })}
            {Object.keys(expenseReport.totals).length === 0 && <p style={{ color: '#6B7280', fontSize: 13 }}>No expenses in this period.</p>}
          </Card>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>EXPENSES IN PERIOD · {expenseReport.list.length}</span>
            <div style={{ maxHeight: 520, overflowY: 'auto' }}>
              {expenseReport.list.length === 0 && <p style={{ color: '#6B7280', fontSize: 13 }}>No expenses in this period.</p>}
              {expenseReport.list.map(e => (
                <ClickRow key={e.id} onClick={() => navigate(`/expenses?focus=${e.id}`)} dataAttr={{ 'data-report-expense': e.id }}>
                  <span style={{ color: '#6B7280', width: 90 }}>{fmtDay(e.expenseDate)}</span>
                  <span className="font-mono" style={{ color: '#0F0F10', width: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.expenseNumber}</span>
                  <span style={{ color: '#0F0F10', width: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.category}</span>
                  <span style={{ color: '#6B7280', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.description || ''}</span>
                  <span className="font-mono" style={{ color: isCapitalizedExpenseCategory(e.category) ? '#6B7280' : '#DC2626', width: 130, textAlign: 'right' }}><Bhd v={e.amount}/> BHD</span>
                </ClickRow>
              ))}
            </div>
          </Card>
        </div>
      )}

      {active === 'payables' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <MetricCard label="TOTAL OWED TO SUPPLIERS" value={`${fmt(payablesReport.total)} BHD`} />
          <Card>
            {payablesReport.bySupplier.length === 0
              ? <p style={{ fontSize: 13, color: '#6B7280' }}>No outstanding supplier balances.</p>
              : payablesReport.bySupplier.map(s => (
                <ClickRow key={s.id} onClick={() => navigate(`/suppliers/${s.id}`)} dataAttr={{ 'data-report-supplier': s.id }}>
                  <span style={{ color: '#0F0F10', flex: 1 }}>{s.name}</span>
                  <div className="flex gap-6">
                    <span style={{ color: '#6B7280' }}>of <Bhd v={s.totalPurchases}/> purchases + expenses</span>
                    <span className="font-mono" style={{ color: '#DC2626' }}>− <Bhd v={s.outstanding}/> BHD</span>
                  </div>
                </ClickRow>
              ))}
          </Card>
          {payablesReport.byPartner.length > 0 && (<>
            <MetricCard label="WE NEED TO PAY PARTNERS — JOINTLY BOUGHT ITEMS" value={`${fmt(payablesReport.partnerTotal)} BHD`} />
            <Card>
              {payablesReport.byPartner.map(p => (
                <div key={p.name} data-report-partner-payable className="flex justify-between items-center" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE', fontSize: 13 }}>
                  <span style={{ color: '#0F0F10' }}>{p.name}</span>
                  <div className="flex gap-6">
                    <span style={{ color: '#6B7280' }}>{p.count} open</span>
                    <span className="font-mono" style={{ color: '#DC2626' }}>− <Bhd v={p.outstanding}/> BHD</span>
                  </div>
                </div>
              ))}
            </Card>
          </>)}
        </div>
      )}

      {active === 'receivables' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <MetricCard label="TOTAL OUTSTANDING FROM CUSTOMERS" value={`${fmt(receivablesReport.total)} BHD`} />
          <Card>
            {receivablesReport.byCustomer.length === 0
              ? <p style={{ fontSize: 13, color: '#6B7280' }}>No open receivables.</p>
              : receivablesReport.byCustomer.map(c => (
                <ClickRow key={c.id || c.name} onClick={c.id ? () => navigate(`/clients/${c.id}`) : undefined} dataAttr={{ 'data-report-receivable-customer': c.id || '' }}>
                  <span style={{ color: '#0F0F10', flex: 1 }}>{c.name}</span>
                  <div className="flex gap-6">
                    <span style={{ color: '#6B7280' }}>{c.count} open</span>
                    <span className="font-mono" style={{ color: '#16A34A' }}><Bhd v={c.outstanding}/> BHD</span>
                  </div>
                </ClickRow>
              ))}
          </Card>
          {receivablesReport.byPartner.length > 0 && (<>
            <MetricCard label="PARTNERS NEED TO PAY US — JOINTLY BOUGHT ITEMS" value={`${fmt(receivablesReport.partnerTotal)} BHD`} />
            <Card>
              {receivablesReport.byPartner.map(p => (
                <div key={p.name} data-report-partner-receivable className="flex justify-between items-center" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE', fontSize: 13 }}>
                  <span style={{ color: '#0F0F10' }}>{p.name}</span>
                  <div className="flex gap-6">
                    <span style={{ color: '#6B7280' }}>{p.count} open</span>
                    <span className="font-mono" style={{ color: '#16A34A' }}><Bhd v={p.outstanding}/> BHD</span>
                  </div>
                </div>
              ))}
            </Card>
          </>)}
        </div>
      )}

      {active === 'partner' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <MetricCard label="TOTAL PARTNER CAPITAL" value={`${fmt(partnerReport.totalBalance)} BHD`} />
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>BY PARTNER</span>
            {partnerReport.rows.length === 0
              ? <p style={{ fontSize: 13, color: '#6B7280' }}>No partners yet.</p>
              : partnerReport.rows.map(r => (
                <div key={r.name} className="cursor-pointer transition-colors" onClick={() => navigate('/partners')}
                  onMouseEnter={e => (e.currentTarget.style.background = 'rgba(15,15,16,0.03)')}
                  onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                  style={{ padding: '12px 0', borderBottom: '1px solid #E5E9EE' }}>
                  <div className="flex justify-between items-center" style={{ marginBottom: 4 }}>
                    <span style={{ fontSize: 14, color: '#0F0F10' }}>{r.name}</span>
                    <span style={{ fontSize: 12, color: '#6B7280' }}>{r.share}% share</span>
                  </div>
                  <div className="flex gap-6" style={{ fontSize: 11, color: '#6B7280' }}>
                    <span>Invested: <span className="font-mono" style={{ color: '#16A34A' }}><Bhd v={r.invested}/></span></span>
                    <span>Withdrawn: <span className="font-mono" style={{ color: '#DC2626' }}><Bhd v={r.withdrawn}/></span></span>
                    <span>Profit: <span className="font-mono" style={{ color: '#16A34A' }}><Bhd v={r.profitShare}/></span></span>
                    <span>Balance: <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={r.balance}/> BHD</span></span>
                  </div>
                </div>
              ))}
          </Card>
        </div>
      )}

      {active === 'staff' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 16 }}>
            <MetricCard label="TOTAL REVENUE" value={`${fmt(staffReport.totals.revenue)} BHD`} />
            <MetricCard label="TOTAL PROFIT"  value={`${fmt(staffReport.totals.profit)} BHD`} />
            <MetricCard label="INVOICES"      value={String(staffReport.totals.invoiceCount)} />
            <MetricCard label="REPAIRS"       value={String(staffReport.totals.repairCount)} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 16 }}>
            <MetricCard label="PURCHASES"    value={String(staffReport.totals.purchaseCount)} />
            <MetricCard label="PURCHASE SPEND" value={`${fmt(staffReport.totals.purchaseSpend)} BHD`} />
            <MetricCard label="TRANSFERS"    value={String(staffReport.totals.transferCount)} />
            <MetricCard label="CONSIGNMENTS" value={String(staffReport.totals.consignCount)} />
            <MetricCard label="RETURNS / DEBTS" value={`${staffReport.totals.returnCount} · ${staffReport.totals.debtCount}`} />
          </div>
          <Card noPadding>
            <div style={{
              display: 'grid', gridTemplateColumns: 'minmax(0,1.3fr) minmax(0,0.8fr) minmax(0,0.55fr) minmax(0,0.85fr) minmax(0,0.85fr) minmax(0,0.55fr) minmax(0,0.85fr) minmax(0,0.55fr) minmax(0,0.85fr) minmax(0,0.55fr) minmax(0,0.55fr) minmax(0,0.55fr) minmax(0,0.55fr)',
              gap: 10, padding: '12px 16px', borderBottom: '1px solid #E5E9EE',
            }}>
              {['STAFF', 'ROLE', 'INV', 'REVENUE', 'PROFIT', 'REP', 'REP CHARGE',
                'PUR', 'PUR SPEND', 'TRF', 'CON', 'RET', 'DEBT'].map(h => (
                <span key={h} className="text-overline">{h}</span>
              ))}
            </div>
            {staffReport.rows.length === 0 ? (
              <p style={{ padding: '32px 16px', fontSize: 13, color: '#6B7280', textAlign: 'center' }}>
                No staff activity in this period.
              </p>
            ) : (
              staffReport.rows.map(r => (
                <div key={r.id} data-report-staff={r.id}
                  className={r.id === '__unassigned__' ? undefined : 'cursor-pointer transition-colors'}
                  title={r.id === '__unassigned__' ? undefined : 'Open the invoices of this staff member'}
                  onClick={r.id === '__unassigned__' ? undefined : () => navigate(`/invoices?staff=${r.id}`)}
                  onMouseEnter={e => { if (r.id !== '__unassigned__') e.currentTarget.style.background = 'rgba(15,15,16,0.03)'; }}
                  onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                  style={{
                  display: 'grid', gridTemplateColumns: 'minmax(0,1.3fr) minmax(0,0.8fr) minmax(0,0.55fr) minmax(0,0.85fr) minmax(0,0.85fr) minmax(0,0.55fr) minmax(0,0.85fr) minmax(0,0.55fr) minmax(0,0.85fr) minmax(0,0.55fr) minmax(0,0.55fr) minmax(0,0.55fr) minmax(0,0.55fr)',
                  gap: 10, padding: '12px 16px', alignItems: 'center',
                  borderBottom: '1px solid rgba(229,225,214,0.6)',
                  opacity: r.id === '__unassigned__' ? 0.7 : 1,
                }}>
                  <span style={{ fontSize: 13, color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
                  <span style={{ fontSize: 12, color: '#6B7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.role}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}>{r.invoiceCount}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}><Bhd v={r.revenue}/></span>
                  <span className="font-mono" style={{ fontSize: 12, color: r.profit >= 0 ? '#16A34A' : '#DC2626' }}><Bhd v={r.profit}/></span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}>{r.repairCount}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}><Bhd v={r.repairCharge}/></span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#FF8730' }}>{r.purchaseCount}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}><Bhd v={r.purchaseSpend}/></span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#0E9F6E' }}>{r.transferCount}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#A855F7' }}>{r.consignCount}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#DC2626' }}>{r.returnCount}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#EAB308' }}>{r.debtCount}</span>
                </div>
              ))
            )}
          </Card>
        </div>
      )}
    </PageLayout>
  );
}

function fmtDay(iso?: string | null): string {
  if (!iso) return '\u2014';
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso + 'T00:00:00' : iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '\u2014';
}

// REPORT-PERIOD-LISTS — eine anklickbare Zeile (Hover wie in den Listen); ohne onClick nur Anzeige.
function ClickRow({ onClick, dataAttr, children }: { onClick?: () => void; dataAttr?: Record<string, string>; children: React.ReactNode }) {
  return (
    <div {...dataAttr} onClick={onClick}
      className={onClick ? 'cursor-pointer transition-colors' : undefined}
      onMouseEnter={e => { if (onClick) e.currentTarget.style.background = 'rgba(15,15,16,0.03)'; }}
      onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
      style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '9px 6px', borderBottom: '1px solid #E5E9EE', fontSize: 12 }}>
      {children}
    </div>
  );
}

type ReportInvoice = ReturnType<typeof useInvoiceStore.getState>['invoices'][number];

// REPORT-PERIOD-LISTS — die Rechnungen eines Reports in der Periode: Datum, Nummer, Kunde, Betrag; Klick öffnet die Rechnung.
function ListTotal({ label, value }: { label: string; value: number }) {
  return (
    <div data-report-list-total={value.toFixed(3)} style={{ display: 'flex', justifyContent: 'space-between', padding: '10px 6px 0', fontSize: 12, color: '#4B5563' }}>
      <span>{label}</span>
      <span className="font-mono" style={{ color: '#0F0F10', fontWeight: 600 }}><Bhd v={value}/> BHD</span>
    </div>
  );
}

function PeriodInvoiceList({ title, invoices, customerNameOf, onOpen, amountOf, footer }: {
  footer?: React.ReactNode;
  title: string;
  invoices: ReportInvoice[];
  customerNameOf: (customerId?: string | null) => string;
  onOpen: (id: string) => void;
  amountOf: (i: ReportInvoice) => { label: string; node: React.ReactNode; extra?: React.ReactNode };
}) {
  return (
    <Card>
      <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>{title} · {invoices.length}</span>
      <div style={{ maxHeight: 520, overflowY: 'auto' }} data-report-invoice-list>
        {invoices.length === 0 && <p style={{ color: '#6B7280', fontSize: 13 }}>No FINAL invoices in this period.</p>}
        {invoices.map(i => {
          const a = amountOf(i);
          return (
            <ClickRow key={i.id} onClick={() => onOpen(i.id)} dataAttr={{ 'data-report-invoice': i.id }}>
              <span style={{ color: '#6B7280', width: 90 }}>{fmtDay(i.issuedAt || i.createdAt)}</span>
              <span className="font-mono" style={{ color: '#0F0F10', width: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{formatInvoiceDisplayShort(i)}</span>
              <span style={{ color: '#0F0F10', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{customerNameOf(i.customerId)}</span>
              {a.extra}
              <span className="font-mono" title={a.label} style={{ color: '#0F0F10', width: 140, textAlign: 'right' }}>{a.node}</span>
            </ClickRow>
          );
        })}
      </div>
      {invoices.length > 0 && footer}
    </Card>
  );
}

// UX-0136 Nr. 8 — Lagerbewegungen im Zeitraum: je Abschnitt Summen eigener Bestand / Kommission und die Belegzeilen.
function MovementsPanel({ sections, onOpen }: { sections: MovementSection[]; onOpen: (href: string) => void }) {
  const link = { color: '#0F0F10', textDecoration: 'underline', textDecorationColor: '#D5D9DE', cursor: 'pointer' } as const;
  return (
    <Card>
      <span className="text-overline" style={{ marginBottom: 4, display: 'block' }}>STOCK MOVEMENTS IN PERIOD</span>
      <p style={{ color: '#6B7280', fontSize: 12, margin: '0 0 12px' }}>Valued at the current purchase price (current cost), not historical cost. Additional costs not included. Counted regardless of payment status.</p>
      {sections.map(s => (
        <div key={s.kind} data-report-movements={s.kind} style={{ marginBottom: 16 }}>
          <div className="flex justify-between items-center" style={{ padding: '8px 0', borderBottom: '1px solid #D5D9DE', fontSize: 13 }}>
            <span style={{ color: '#0F0F10', fontWeight: 600 }}>{MOVEMENT_LABELS[s.kind]} · {s.rows.length}</span>
            <span style={{ color: '#4B5563', fontSize: 12 }} data-report-movements-sum={`${s.own.qty}|${s.own.total.toFixed(3)}|${s.consignment.qty}|${s.consignment.total.toFixed(3)}`}>
              Own: {s.own.qty} pc · <span className="font-mono"><Bhd v={s.own.total}/> BHD</span>
              {'  '}│ Consignment: {s.consignment.qty} pc · <span className="font-mono"><Bhd v={s.consignment.total}/> BHD</span>
            </span>
          </div>
          {s.rows.length === 0 && <p style={{ color: '#6B7280', fontSize: 12, padding: '6px 0' }}>None in this period.</p>}
          <div style={{ maxHeight: 320, overflowY: 'auto' }}>
            {s.rows.map(r => (
              <ClickRow key={r.key} dataAttr={{ 'data-report-movement': r.key }}>
                <span style={{ color: '#6B7280', width: 84 }}>{fmtDay(r.date)}</span>
                <span style={{ width: 130 }}>{r.docHref ? <span style={link} onClick={() => onOpen(r.docHref!)}>{r.docLabel}</span> : r.docLabel}</span>
                <span style={{ flex: '1 1 160px', minWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.productId ? <span style={link} onClick={() => onOpen(`/collection/${r.productId}`)}>{r.productName}</span> : r.productName}</span>
                <span style={{ color: '#6B7280', width: 90 }}>{r.ownership === 'CONSIGNMENT' ? 'Consignment' : 'Own'}</span>
                <span style={{ color: '#6B7280', width: 50, textAlign: 'right' }}>{r.qty} pc</span>
                <span className="font-mono" style={{ color: '#6B7280', width: 110, textAlign: 'right' }}><Bhd v={r.unitCost}/></span>
                <span className="font-mono" style={{ color: '#0F0F10', width: 120, textAlign: 'right' }}><Bhd v={r.total}/> BHD</span>
              </ClickRow>
            ))}
          </div>
        </div>
      ))}
    </Card>
  );
}

function MetricCard({ label, value, unit, sub }: { label: string; value: string; unit?: string; sub?: React.ReactNode }) {
  return (
    <Card>
      <span className="text-overline" style={{ display: 'block', marginBottom: 6 }}>{label}</span>
      <div className="font-display" style={{ fontSize: 28, color: '#0F0F10' }}>
        {value}
        {unit && <span style={{ fontSize: 14, color: '#6B7280', marginLeft: 6 }}>{unit}</span>}
      </div>
      {sub && <div style={{ fontSize: 12, marginTop: 4 }}>{sub}</div>}
    </Card>
  );
}
