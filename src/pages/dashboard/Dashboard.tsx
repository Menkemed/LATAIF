import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { TrendingUp, Package, Users, FileText, ShoppingCart, Plus, CreditCard, Wallet, AlertTriangle, Landmark, UserPlus, RefreshCw, Smartphone, Coins } from 'lucide-react';
import { useBankingStore } from '@/stores/bankingStore';
import { KPICard } from '@/components/ui/KPICard';
import { Card } from '@/components/ui/Card';
import { StatusDot } from '@/components/ui/StatusDot';
import { VIPBadge } from '@/components/ui/VIPBadge';
import { useProductStore } from '@/stores/productStore';
import { useOrderStore } from '@/stores/orderStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useAuthStore } from '@/stores/authStore';
import { useSupplierStore } from '@/stores/supplierStore';
import { usePartnerStore } from '@/stores/partnerStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useExpenseStore } from '@/stores/expenseStore';
import { useSalesReturnStore } from '@/stores/salesReturnStore';
import { useScrapTradeStore } from '@/stores/scrapTradeStore';
import { useDebtStore } from '@/stores/debtStore';
import { usePayablesStore, payablesTotal, overdueCount } from '@/stores/payablesStore';
import { GaugeChart } from '@/components/charts/GaugeChart';
import { PillBarChart } from '@/components/charts/PillBarChart';
import { TopProductsList, type TopProductItem } from '@/components/charts/TopProductsList';
import { CollectionProductThumb } from '@/components/products/CollectionProductThumb';
import { useMediaScope } from '@/hooks/useMediaScope';
import { isLoanGiven, canonicalLoanStatus, isCapitalizedExpenseCategory } from '@/core/models/types';
import { getSpotPrices, bhdPerGramFine, type SpotPrice } from '@/core/market/spot-prices';
import { computeSalesMetrics, computeSalesMetricsByCustomer } from '@/core/reports/sales-metrics';
import { useSharedRead } from '@/core/data/shared-read';
import { dashboardExtrasFor } from '@/core/data/page-reads';
// CENTRAL-UI-PARITY R4A — Salden und Forderungen ueber die gemeinsamen Kernauskuenfte.
import { ledgerBalancesFor, receivableRowsFor, LEERE_SALDEN } from '@/core/data/domain-reads';
import { lotAggregatesFor } from '@/core/data/domain-reads';
import { productDisplayName, productDisplayLines } from '@/core/products/display-name';
import { customerFullName } from '@/core/customers/customer-name';

function getGreeting(): string {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

function fmt(v: number): string {
  return v.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

export function Dashboard() {
  const navigate = useNavigate();
  const { tenantId: mediaTenantId, branchId: mediaBranchId } = useMediaScope();
  const { products, categories, loadProducts, loadCategories, getStockValue, getStockByCategory } = useProductStore();
  // v0.6.9 — Need-to-Order Indikator (Sidebar + OrderList + Dashboard).
  const { orders, loadOrders, getOrderIdsNeedingPurchase } = useOrderStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { suppliers, loadSuppliers } = useSupplierStore();
  const { partners, loadPartners } = usePartnerStore();
  const { invoices, loadInvoices } = useInvoiceStore();
  const { purchases, loadPurchases } = usePurchaseStore();
  const { loadExpenses, getTotalsByCategory, expenses: allExpenses } = useExpenseStore();
  const { loadTransfers } = useBankingStore();
  const { returns: salesReturns, loadReturns: loadSalesReturns } = useSalesReturnStore();
  const { trades: scrapTrades, loadTrades: loadScrapTrades } = useScrapTradeStore();
  const { debts, loadDebts } = useDebtStore();
  const { payables, loadPayables } = usePayablesStore();
  const userName = useAuthStore(s => s.session?.user.name || '');
  const firstName = userName.split(' ')[0] || userName;

  // Live Spot-Prices (Gold + Silber) — von gold-api.com, Cache 5 Min
  const [spotGold, setSpotGold] = useState<SpotPrice | undefined>();
  const [spotSilver, setSpotSilver] = useState<SpotPrice | undefined>();
  const [spotStale, setSpotStale] = useState(false);
  const [spotLoading, setSpotLoading] = useState(false);

  async function refreshSpot(force = false) {
    setSpotLoading(true);
    try {
      const res = await getSpotPrices(force);
      setSpotGold(res.gold);
      setSpotSilver(res.silver);
      setSpotStale(res.stale);
    } finally {
      setSpotLoading(false);
    }
  }

  useEffect(() => {
    refreshSpot(false);
    const t = setInterval(() => refreshSpot(false), 5 * 60 * 1000);
    return () => clearInterval(t);
  }, []);

  // Plan §Dashboard §4: Zeitraumfilter — Heute / Woche / Monat / Jahr / Custom Range
  type Period = 'today' | 'week' | 'month' | 'year' | 'custom';
  const [period, setPeriod] = useState<Period>('month');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const periodStart = useMemo(() => {
    const now = new Date();
    if (period === 'today') return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    if (period === 'week') { const d = new Date(now); d.setDate(now.getDate() - 7); return d.toISOString(); }
    if (period === 'month') { const d = new Date(now); d.setMonth(now.getMonth() - 1); return d.toISOString(); }
    if (period === 'year') { const d = new Date(now); d.setFullYear(now.getFullYear() - 1); return d.toISOString(); }
    if (period === 'custom') return customFrom || '1970-01-01';
    return '1970-01-01';
  }, [period, customFrom]);
  const periodEnd = useMemo(() => {
    if (period === 'custom' && customTo) return customTo + 'T23:59:59';
    return new Date().toISOString();
  }, [period, customTo]);

  useEffect(() => {
    loadCategories(); loadProducts(); loadCustomers();
    loadSuppliers(); loadPartners(); loadInvoices(); loadPurchases(); loadExpenses();
    loadTransfers(); loadSalesReturns(); loadDebts(); loadPayables(); loadScrapTrades();
    loadOrders();
  }, [loadCategories, loadProducts, loadCustomers, loadSuppliers, loadPartners, loadInvoices, loadPurchases, loadExpenses, loadTransfers, loadSalesReturns, loadDebts, loadPayables, loadScrapTrades, loadOrders]);

  // v0.6.9 — Anzahl Orders die noch beim Supplier bestellt werden muessen.
  // products-Map als Argument fuer konsistenten Quantity-Check (gleiche Quelle wie UI-Badge).
  const needToOrderCount = useMemo(
    () => {
      const qtyMap = new Map(products.map(p => [p.id, p.quantity ?? 0]));
      return getOrderIdsNeedingPurchase(qtyMap).size;
    },
    [orders, products, getOrderIdsNeedingPurchase]
  );

  // CENTRAL-UI-PARITY R4A — die Losezahlen kommen aus der gemeinsamen Kernauskunft und werden
  // durchgereicht; die Bewertung selbst rechnet unveraendert.
  const bestand = useSharedRead('inventory.lot_aggregates.get', {}, lotAggregatesFor, { paare: [], fifo: [] }, [products]);
  // BULK METAL V1 — Bulk-Wert genau einmal im Lagerwert (nie als Stück).
  const bulkValue = (bestand.bulkValueFils ?? 0) / 1000;
  const lotAgg = useMemo(() => new Map(bestand.paare), [bestand]);
  const stock = useMemo(() => getStockValue(lotAgg), [products, getStockValue, lotAgg]);
  const stockByCat = useMemo(() => getStockByCategory(lotAgg), [products, categories, getStockByCategory, lotAgg]);

  const featured = useMemo(() => products.filter(p => p.stockStatus === 'in_stock').slice(0, 4), [products]);
  // M-01 — Top Clients aus der EINEN Umsatz-Wahrheit (rechnungsbasiert, all-time,
  // = computeSalesMetrics-Regel) statt aus stale customers.totalRevenue (nie
  // sync-getrackt, loechrige Inkremente). sys-Sentinels sind im Store schon gefiltert.
  const customerMetrics = useMemo(
    () => computeSalesMetricsByCustomer(invoices, salesReturns),
    [invoices, salesReturns]
  );
  const topClients = useMemo(
    () => customers
      .map(c => {
        const m = customerMetrics.get(c.id);
        return { ...c, revenue: m?.gross || 0, finalCount: m?.count || 0 };
      })
      .filter(c => c.revenue > 0)
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5),
    [customers, customerMetrics]
  );

  // Plan §Sales §3: Revenue und Profit NUR aus FINAL invoices. Plan §Dashboard §4: Zeitraumfilter.
  const finalInvoices = useMemo(() => invoices.filter(i => {
    if (i.status !== 'FINAL') return false;
    const when = i.issuedAt || i.createdAt;
    if (!when) return true;
    return when >= periodStart && when <= periodEnd;
  }), [invoices, periodStart, periodEnd]);
  // FINAL-Invoice-Lookup (von currentMonthRevenue + monthlyTarget genutzt fuer
  // die Refund-Zuordnung pro Monat).
  const finalInvoiceMap = useMemo(() => {
    const m = new Map<string, typeof invoices[number]>();
    for (const i of invoices) if (i.status === 'FINAL') m.set(i.id, i);
    return m;
  }, [invoices]);
  // M-15 — Revenue/Profit kommen aus dem zentralen SSOT computeSalesMetrics
  // (FINAL-only, Refunds anteilig ab, VAT nur VAT_10). Scrap-Spread wird SEPARAT
  // ausgewiesen (eigene KPI-Card), nicht mehr in den Umsatz gemischt.
  const salesMetrics = useMemo(
    () => computeSalesMetrics(invoices, salesReturns, { from: periodStart, to: periodEnd }),
    [invoices, salesReturns, periodStart, periodEnd]
  );
  // Scrap Gold Spread: nur completed Trades im Zeitraum. Pro Spec zählt
  // der Spread (Profit) als Income/Revenue — niemals der volle Sale Price.
  const scrapSpreadInPeriod = useMemo(() => {
    let sum = 0;
    for (const t of scrapTrades) {
      if (t.status !== 'completed') continue;
      const when = (t.tradeDate || '').slice(0, 10);
      const from = periodStart.slice(0, 10);
      const to = periodEnd.slice(0, 10);
      if (when && (when < from || when > to)) continue;
      sum += t.profit || 0;
    }
    return sum;
  }, [scrapTrades, periodStart, periodEnd]);

  // M-15: nur Rechnungs-Umsatz/-Profit aus dem SSOT, KEIN Scrap (eigene Card unten).
  const totalRevenue = salesMetrics.gross;
  const totalProfit = salesMetrics.profit;
  // BULK METAL V1 — Bestandsverlust (Schwund/Close) im Zeitraum: eigene Zeile, vom Gewinn abgezogen (kein COGS).
  const bulkLossInPeriod = useMemo(() => {
    const from = periodStart.slice(0, 10);
    const to = periodEnd.slice(0, 10);
    return (bestand.bulkLossByDay ?? []).filter(([d]) => d >= from && d <= to).reduce((s, [, v]) => s + v, 0) / 1000;
  }, [bestand, periodStart, periodEnd]);
  // Plan §Dashboard §3.A+B: durchschnittlicher Verkauf + Margin %
  const avgSale = useMemo(() => finalInvoices.length > 0 ? totalRevenue / finalInvoices.length : 0, [finalInvoices, totalRevenue]);
  const marginPct = useMemo(() => totalRevenue > 0 ? (totalProfit / totalRevenue) * 100 : 0, [totalRevenue, totalProfit]);

  // Payables & Receivables (Plan §Dashboard §E)
  // M-24 — SUPPLIER PAYABLES aus dem Ledger-SSOT, bewusst SUPPLIER-gefiltert
  // (counterpartyType): die Karte bleibt semantisch "wir schulden Lieferanten"
  // und deckt sich mit der /suppliers-Sicht (Purchases + Supplier-Expenses).
  // Volles balanceOf('AP') waere ein Hybrid zwischen dieser Karte und TOTAL
  // PAYABLES (Expense-Schulden OHNE Lieferant stecken dort). Lieferanten-
  // GUTHABEN (SUPPLIER_CREDIT, eigenes Asset-Konto) mindert AP nicht — wie
  // heute in der Domain-Anzeige (SupplierDetail zeigt es separat).
  // ⚠️ Wert korrekt erst nach einmaligem /ledger-backfill (M-12-Caveat).
  // CENTRAL-UI-PARITY R4A — die Hauptbuchsalden kommen aus der gemeinsamen Kernauskunft.
  // Vorher rief diese Seite `balanceOf` direkt; auf einem Rechner ohne Datenbank warf das
  // WAEHREND des Zeichnens, die Fehlergrenze sprang an, und danach sah jede Seite leer aus.
  const salden = useSharedRead('ledger.balances.get', {}, ledgerBalancesFor, LEERE_SALDEN,
    [invoices, purchases, allExpenses, salesReturns, suppliers, debts]);
  const supplierPayables = salden.supplierPayable;
  const partnerCapital = useMemo(
    () => partners.reduce((s, p) => s + (p.balance || 0), 0),
    [partners]
  );

  // M-12 Phase 2 — Cash/Bank/Benefit aus dem Ledger-SSOT (balanceOf) statt
  // settings-Opening + bankingStore-Aggregat. Das Opening lebt jetzt im Ledger
  // (postOpeningBalances / Backfill-Button auf /ledger-backfill) — NICHT mehr
  // separat aus settings addiert (sonst Doppelzählung). Karten-Geld liegt auf
  // CARD_CLEARING (brutto−Gebühr) und wird wie bisher in die Bank-Liquidität
  // eingerechnet (Parität zur alten bankingStore-Sicht). bankingStore bleibt die
  // Transaktions-Liste der Banking-Page.
  const accountBalances = { cash: salden.cash, bank: salden.bank, benefit: salden.benefit };

  // Plan §Dashboard §3.F: Total + Monthly + Top Kategorien.
  // v0.6.0 — kapitalisierte Kategorien (Inventory) zaehlen NICHT als laufende
  // Betriebsausgabe — sie sind COGS und stecken schon in der Invoice-Marge.
  const expenseTotals = getTotalsByCategory();
  const totalExpenses = Object.entries(expenseTotals)
    .filter(([c]) => !isCapitalizedExpenseCategory(c))
    .reduce((s, [, v]) => s + v, 0);
  const topExpenseCats = useMemo(() =>
    Object.entries(expenseTotals)
      .filter(([c, v]) => v > 0 && !isCapitalizedExpenseCategory(c))
      .sort(([, a], [, b]) => b - a)
      .slice(0, 3),
    [expenseTotals]
  );
  const monthlyExpenses = useMemo(() => {
    const prefix = new Date().toISOString().slice(0, 7);
    return allExpenses
      .filter(e => (e.expenseDate || '').startsWith(prefix) && !isCapitalizedExpenseCategory(e.category))
      .reduce((s, e) => s + e.amount, 0);
  }, [allExpenses]);

  // Plan §Dashboard §3.G: Partner Capital + offene Auszahlung + Gewinnanteile
  const partnerOpenWithdrawal = useMemo(() =>
    partners.reduce((s, p) => s + Math.max(0, -(p.balance || 0)), 0),
    [partners]
  );
  const partnerProfitShare = useMemo(() => {
    const totalShare = partners.reduce((s, p) => s + (p.sharePercentage || 0), 0);
    if (totalShare <= 0) return 0;
    return totalProfit * (totalShare / 100);
  }, [partners, totalProfit]);

  // M-24 — RECEIVABLES aus dem Ledger-SSOT: totalReceivables() = max(0,
  // balanceOf('ACCOUNTS_RECEIVABLE')) — Invoices@Issue + Approval-Sold − Payments
  // − CN-Cancel; gleiche Quelle wie CustomerDetail (customerBalance). Offene
  // REPAIRS leben NICHT im Ledger (postRepairPayment bucht erst bei Zahlung) und
  // werden als SEPARATE Info-Position ausgewiesen statt eingemischt — kehrt den
  // frueheren ZIEL.md-§3a-Entscheid ("Domain-Sum, damit Repairs erfasst sind")
  // nach dem M-24-User-Entscheid um (Ledger-Definition gewinnt + Info-Position).
  // Dokumentierte Abweichungen zur alten Domain-Summe: DRAFT-Invoices behalten
  // ihre AR im Ledger (Domain schloss sie aus); Tip-Ueberzahlungen druecken
  // per-Kunde-AR ins Minus und netten global (kein TIPS-Konto — Backlog).
  // ⚠️ Wert korrekt erst nach einmaligem /ledger-backfill (M-12-Caveat).
  const customerReceivables = salden.receivables;
  // Repairs-Info: offener Werkstatt-Forderungs-Anteil aus dem Domain-Breakdown
  // (REPAIR-Zeilen) — beschreibend neben der Ledger-Zahl, nie addiert.
  // Dieselbe Aufstellung, die auch die Forderungsseite zeigt — eine Quelle, kein Nachbau.
  const forderungen = useSharedRead('finance.receivables.get', {}, receivableRowsFor, { rows: [] },
    [invoices, salesReturns, partners]);
  const repairsOpen = useMemo(
    () => forderungen.rows.filter((r) => r.source === 'REPAIR').reduce((s, r) => s + r.open, 0),
    [forderungen],
  );
  // PARTNER — was Partner aus gemeinsam gekauften Artikeln schulden: wie die Reparaturen eine getrennte
  // Info-Position neben der Ledger-Zahl der Kundenforderungen, nie addiert (kein Doppelzählen).
  const partnersOwe = useMemo(
    () => forderungen.rows.filter((r) => r.source === 'PARTNER').reduce((s, r) => s + r.open, 0),
    [forderungen],
  );

  // Alerts (Plan §Dashboard §7)
  // M-24: Alert zeigt EXAKT dieselbe Ledger-Zahl wie die RECEIVABLES-Karte
  // (+ Repairs als getrennter Zusatz) — zwei verschiedene "outstanding"-Zahlen
  // nebeneinander waeren Support-Futter.
  const alerts: Array<{ key: string; level: 'urgent' | 'warn' | 'info'; text: string }> = [];
  if (customerReceivables > 0 || repairsOpen > 0) {
    const repairTxt = repairsOpen > 0 ? ` · plus ${fmt(repairsOpen)} BHD open repairs` : '';
    alerts.push({ key: 'open-inv', level: 'warn', text: `${fmt(customerReceivables)} BHD outstanding${repairTxt}` });
  }
  if (supplierPayables > 0) {
    alerts.push({ key: 'sup-debt', level: 'warn', text: `${fmt(supplierPayables)} BHD owed to suppliers` });
  }
  // v0.7.13 — Liquiditaets-Check inkludiert Benefit (BenefitPay App-Balance)
  // weil das fuer den User echt verfuegbare Liquiditaet ist, kein Card-Fee.
  if (accountBalances.cash + accountBalances.bank + accountBalances.benefit < 1000) {
    alerts.push({ key: 'low-cash', level: 'urgent', text: 'Total liquidity below 1,000 BHD' });
  }

  // Sales Overview Gauge — Auto-Target:
  //   override (settings.finance.monthly_target) → Custom target
  //   <2 completed months          → 20 000 BHD (Initial target)
  //   2–11 completed months        → MAX of last 12 months (Best month so far)
  //   ≥12 months & last year known → same month last year × 1.10 (Last year +10%)
  const currentMonthRevenue = useMemo(() => {
    const prefix = new Date().toISOString().slice(0, 7);
    const gross = invoices
      .filter(i => i.status === 'FINAL' && (i.issuedAt || i.createdAt || '').startsWith(prefix))
      .reduce((s, i) => s + i.grossAmount, 0);
    // Refund-Abzug für die laufende Monats-Achse — symmetrisch zu totalRevenue.
    const refundsThisMonth = salesReturns.reduce((s, r) => {
      const inv = finalInvoiceMap.get(r.invoiceId);
      if (!inv) return s;
      const paid = r.refundPaidAmount || 0;
      const when = r.refundPaidDate || r.returnDate || '';
      return when.startsWith(prefix) ? s + paid : s;
    }, 0);
    return gross - refundsThisMonth;
  }, [invoices, salesReturns, finalInvoiceMap]);

  // CENTRAL-UI-PARITY R2D — das eingestellte Monatsziel kommt aus der gemeinsamen
  // Ladefunktion: am Primary aus der eigenen Datenbank, sonst als Auskunft vom Primary.
  const dashboardExtras = useSharedRead('page.dashboard.get', {}, dashboardExtrasFor, { monthlyTarget: '' });

  const { monthlyTarget, monthlyTargetSource } = useMemo<{ monthlyTarget: number; monthlyTargetSource: string }>(() => {
    // 1) Manual override (per-branch)
    const raw = dashboardExtras.monthlyTarget;
    if (raw && raw.trim() !== '') {
      const v = parseFloat(raw);
      if (Number.isFinite(v) && v > 0) return { monthlyTarget: v, monthlyTargetSource: 'Custom target' };
    }

    // Build month-by-month NET totals for FINAL invoices (gross minus refunds in same month).
    // Sonst basiert das Ziel auf inflated Gross-Umsatz, der nie wirklich realisiert wurde.
    const sumsByMonth = new Map<string, number>();
    for (const inv of invoices) {
      if (inv.status !== 'FINAL') continue;
      const iso = inv.issuedAt || inv.createdAt;
      if (!iso) continue;
      const key = iso.slice(0, 7); // YYYY-MM
      sumsByMonth.set(key, (sumsByMonth.get(key) || 0) + (inv.grossAmount || 0));
    }
    for (const r of salesReturns) {
      const inv = finalInvoiceMap.get(r.invoiceId);
      if (!inv) continue;
      const paid = r.refundPaidAmount || 0;
      if (paid <= 0) continue;
      const when = r.refundPaidDate || r.returnDate;
      if (!when) continue;
      const key = when.slice(0, 7);
      sumsByMonth.set(key, (sumsByMonth.get(key) || 0) - paid);
    }
    const now = new Date();
    const currentKey = now.toISOString().slice(0, 7);
    const completedMonths = [...sumsByMonth.entries()]
      .filter(([k, v]) => k !== currentKey && v > 0)
      .map(([, v]) => v);

    // 2) <2 completed months → initial default
    if (completedMonths.length < 2) {
      return { monthlyTarget: 20000, monthlyTargetSource: 'Initial target' };
    }

    // 3) ≥12 months → same month last year × 1.10 if available
    if (completedMonths.length >= 12) {
      const lastYearSameMonth = new Date(now.getFullYear() - 1, now.getMonth(), 1).toISOString().slice(0, 7);
      const lyValue = sumsByMonth.get(lastYearSameMonth);
      if (lyValue && lyValue > 0) {
        return { monthlyTarget: Math.round(lyValue * 1.10), monthlyTargetSource: 'Last year +10%' };
      }
    }

    // 4) 2–11 months (or 12+ without prior-year data) → best month so far
    const best = Math.max(...completedMonths);
    return { monthlyTarget: best > 0 ? best : 20000, monthlyTargetSource: 'Best month so far' };
  }, [invoices, salesReturns, finalInvoiceMap]);

  const monthlyTargetPct = monthlyTarget > 0 ? (currentMonthRevenue / monthlyTarget) * 100 : 0;

  // Plan §Design v2 — Top Selling Products: Aggregation aus FINAL invoice_lines.
  const topSellingProducts = useMemo<TopProductItem[]>(() => {
    const sums = new Map<string, { revenue: number; units: number }>();
    for (const inv of invoices) {
      if (inv.status !== 'FINAL') continue;
      for (const line of inv.lines || []) {
        if (!line.productId) continue;
        const cur = sums.get(line.productId) || { revenue: 0, units: 0 };
        cur.revenue += line.lineTotal || 0;
        cur.units += line.quantity || 1;
        sums.set(line.productId, cur);
      }
    }
    return Array.from(sums.entries())
      .map(([pid, agg]) => {
        const p = products.find(pp => pp.id === pid);
        if (!p) return null;
        const cat = categories.find(c => c.id === p.categoryId);
        return {
          id: p.id,
          name: productDisplayName(p),
          subtitle: cat ? `${cat.name}${agg.units > 1 ? ` · ${agg.units}× sold` : ''}` : `${agg.units}× sold`,
          price: agg.revenue,
          product: { id: p.id, images: p.images || [] },
        } as TopProductItem;
      })
      .filter((x): x is TopProductItem => !!x)
      .sort((a, b) => b.price - a.price)
      .slice(0, 5);
  }, [invoices, products, categories]);

  // Top Clients als TopProductItem-Format (für gleiche List-Component)
  // M-01: revenue/finalCount aus der SSOT (rechnungsbasiert) statt customers.total_*.
  const topClientsList = useMemo<TopProductItem[]>(() =>
    topClients.slice(0, 5).map(c => ({
      id: c.id,
      name: customerFullName(c),
      subtitle: c.company || `${c.finalCount} purchases`,
      price: c.revenue,
    })),
    [topClients]
  );

  // Revenue-Insights Daten — letzte 12 Monate gross
  const monthlyRevenue = useMemo(() => {
    const months: Array<{ label: string; value: number }> = [];
    const now = new Date();
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const prefix = d.toISOString().slice(0, 7);
      const sum = invoices
        .filter(inv => inv.status === 'FINAL' && (inv.issuedAt || inv.createdAt || '').startsWith(prefix))
        .reduce((s, inv) => s + inv.grossAmount, 0);
      months.push({ label: d.toLocaleString('en-US', { month: 'short' }), value: sum });
    }
    return months;
  }, [invoices]);

  // Refund Payable = was wir dem Kunden noch CASH zurückzahlen müssen.
  // Falsch wäre `totalAmount - refundPaidAmount` (zählt auch via Credit Note neutralisierte
  // Forderungen mit). Richtig: `refundAmount - refundPaidAmount` — nur der gecappte Cash-Anteil
  // den der Refund-Flow als „muss zurück" markiert hat. Wenn der Kunde nie gezahlt hatte,
  // ist refundAmount = 0 → kein Eintrag im Payable-Topf (nur die Credit Note storniert die Forderung).
  const outstandingRefunds = useMemo(() =>
    salesReturns
      .filter(r => r.status !== 'REJECTED')
      .reduce((s, r) => s + Math.max(0, (r.refundAmount || 0) - (r.refundPaidAmount || 0)), 0),
    [salesReturns]
  );
  const openRefundCount = useMemo(() =>
    salesReturns.filter(r =>
      r.status !== 'REJECTED' &&
      (r.refundAmount || 0) - (r.refundPaidAmount || 0) > 0.005
    ).length,
    [salesReturns]
  );
  // Private Cash-Darlehen — KEIN Bezug zu Handel-Forderungen (Invoices/Repairs/
  // Consignments → das ist customerReceivables). Hier nur Bargeld-Loans.
  // M-24 — die SALDEN kommen aus dem Ledger-SSOT (balanceOf LOAN_RECEIVABLE/
  // LOAN_PAYABLE = amount − paid offener Loans; gleiche Quelle wie Exec-Summary).
  // max(0,·) wie vorher (Domain clampte pro Loan). Die COUNTS bleiben aus der
  // debts-Liste — das Ledger zaehlt keine offenen Loans. Deps wie accountBalances.
  // ⚠️ Salden korrekt erst nach einmaligem /ledger-backfill (M-12-Caveat).
  const loanBalances = { given: salden.loanGiven, taken: salden.loanTaken };
  const loansGiven = loanBalances.given;
  const loansTaken = loanBalances.taken;
  // Robust gegen Legacy-Direction ('we_lend'/'we_borrow') und Legacy-Status ('open'/'settled').
  const openLoanFilter = (d: typeof debts[number]) => {
    const s = canonicalLoanStatus(d.status, d.amount, d.paidAmount);
    return s === 'OPEN' || s === 'PARTIALLY_REPAID';
  };
  const loansGivenCount = useMemo(() =>
    debts.filter(d => isLoanGiven(d.direction) && openLoanFilter(d)).length,
    [debts]
  );
  const loansTakenCount = useMemo(() =>
    debts.filter(d => !isLoanGiven(d.direction) && openLoanFilter(d)).length,
    [debts]
  );

  const today = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

  // Find category for a product
  const getCat = (catId: string) => categories.find(c => c.id === catId);

  return (
    <div className="app-content" style={{ background: '#FFFFFF' }}>
      <div style={{ padding: '48px 48px 64px', maxWidth: 1400 }}>

        {/* Greeting + Quick Actions */}
        <div className="flex items-baseline justify-between animate-fade-in" style={{ marginBottom: 24 }}>
          <h1 className="text-display-m" style={{ color: '#0F0F10' }}>
            {getGreeting()}{firstName ? ', ' : ''}<span style={{ color: '#0F0F10' }}>{firstName}</span>
          </h1>
          <span style={{ fontSize: 13, color: '#6B7280' }}>{today}</span>
        </div>

        {/* Plan §Dashboard §6: Quick Actions */}
        <div className="flex gap-2 animate-fade-in" style={{ marginBottom: 32, flexWrap: 'wrap' }}>
          {[
            { label: 'New Sale', icon: Plus, to: '/invoices/new' },
            { label: 'New Purchase', icon: ShoppingCart, to: '/purchases/new' },
            { label: 'Add Expense', icon: Wallet, to: '/expenses?new=1' },
            { label: 'Add Payment', icon: CreditCard, to: '/invoices?filter=OPEN' },
            { label: 'Transfer', icon: Landmark, to: '/banking?new=1' },
            { label: 'New Partner', icon: UserPlus, to: '/partners?new=1' },
          ].map(a => (
            <button key={a.label} onClick={() => navigate(a.to)}
              className="cursor-pointer rounded-full transition-all"
              style={{
                padding: '8px 16px', fontSize: 12,
                background: '#FFFFFF', border: '1px solid #E5E9EE',
                color: '#0F0F10', display: 'flex', alignItems: 'center', gap: 6,
              }}
              onMouseEnter={e => (e.currentTarget.style.borderColor = '#0F0F10')}
              onMouseLeave={e => (e.currentTarget.style.borderColor = '#E5E9EE')}
            >
              <a.icon size={14} /> {a.label}
            </button>
          ))}
        </div>

        {/* Live Spot-Prices — Premium Lila-Card mit Two-Tone-Glow */}
        <div className="animate-fade-in" style={{
          position: 'relative',
          marginBottom: 32,
          padding: '24px 28px',
          borderRadius: 20,
          background: 'linear-gradient(135deg, #5B3DCC 0%, #715DE3 50%, #8B7AE8 100%)',
          border: '1px solid rgba(255,255,255,0.10)',
          display: 'grid',
          gridTemplateColumns: '1fr 1fr auto',
          gap: 28,
          alignItems: 'center',
          overflow: 'hidden',
          boxShadow: '0 16px 48px rgba(91,61,204,0.25)',
        }}>
          {/* Two-tone glow blob bottom-left (pink/magenta) */}
          <div style={{
            position: 'absolute',
            left: -80, bottom: -120,
            width: 320, height: 320,
            background: 'radial-gradient(circle, rgba(236,72,153,0.55) 0%, rgba(236,72,153,0) 70%)',
            filter: 'blur(20px)',
            pointerEvents: 'none',
          }} />
          {/* Cyan glow top-right für extra Tiefe */}
          <div style={{
            position: 'absolute',
            right: -100, top: -100,
            width: 280, height: 280,
            background: 'radial-gradient(circle, rgba(115,217,237,0.35) 0%, rgba(115,217,237,0) 70%)',
            filter: 'blur(30px)',
            pointerEvents: 'none',
          }} />

          {/* Gold */}
          <div style={{ position: 'relative', zIndex: 1 }}>
            <div className="flex items-center gap-2" style={{ marginBottom: 8 }}>
              <span style={{
                width: 10, height: 10, borderRadius: '50%',
                background: 'linear-gradient(135deg, #FFD580, #C6A36D)',
                boxShadow: '0 0 12px rgba(255,213,128,0.6)',
              }} />
              <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.75)', letterSpacing: '0.10em', textTransform: 'uppercase', fontWeight: 600 }}>Gold (XAU) Spot</span>
            </div>
            {spotGold ? (
              <div>
                <div style={{
                  fontFamily: 'Inter, sans-serif',
                  fontSize: 28, fontWeight: 700, color: '#FFFFFF',
                  letterSpacing: '-0.025em', lineHeight: 1.1,
                }}>
                  {bhdPerGramFine(spotGold.usdPerOunce).toFixed(3)} <span style={{ fontSize: 13, color: 'rgba(255,255,255,0.65)', fontWeight: 500 }}>BHD/g fine</span>
                </div>
                <div className="font-mono" style={{ fontSize: 11, color: 'rgba(255,255,255,0.55)', marginTop: 6 }}>
                  ${spotGold.usdPerOunce.toFixed(2)} /oz · ${spotGold.usdPerGram.toFixed(2)} /g
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.55)' }}>{spotLoading ? 'Loading…' : 'Unavailable'}</div>
            )}
          </div>

          {/* Silber */}
          <div style={{ position: 'relative', zIndex: 1 }}>
            <div className="flex items-center gap-2" style={{ marginBottom: 8 }}>
              <span style={{
                width: 10, height: 10, borderRadius: '50%',
                background: 'linear-gradient(135deg, #FFFFFF, #C0C0C8)',
                boxShadow: '0 0 12px rgba(255,255,255,0.5)',
              }} />
              <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.75)', letterSpacing: '0.10em', textTransform: 'uppercase', fontWeight: 600 }}>Silver (XAG) Spot</span>
            </div>
            {spotSilver ? (
              <div>
                <div style={{
                  fontFamily: 'Inter, sans-serif',
                  fontSize: 28, fontWeight: 700, color: '#FFFFFF',
                  letterSpacing: '-0.025em', lineHeight: 1.1,
                }}>
                  {bhdPerGramFine(spotSilver.usdPerOunce).toFixed(3)} <span style={{ fontSize: 13, color: 'rgba(255,255,255,0.65)', fontWeight: 500 }}>BHD/g fine</span>
                </div>
                <div className="font-mono" style={{ fontSize: 11, color: 'rgba(255,255,255,0.55)', marginTop: 6 }}>
                  ${spotSilver.usdPerOunce.toFixed(2)} /oz · ${spotSilver.usdPerGram.toFixed(2)} /g
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.55)' }}>{spotLoading ? 'Loading…' : 'Unavailable'}</div>
            )}
          </div>

          {/* Refresh + Status */}
          <div style={{ textAlign: 'right', position: 'relative', zIndex: 1 }}>
            <button onClick={() => refreshSpot(true)} disabled={spotLoading}
              className="cursor-pointer flex items-center gap-1.5"
              style={{
                padding: '8px 16px', borderRadius: 999, fontSize: 11,
                background: 'rgba(255,255,255,0.15)',
                border: '1px solid rgba(255,255,255,0.25)',
                color: '#FFFFFF',
                backdropFilter: 'blur(10px)',
                fontWeight: 500,
                transition: 'all 0.15s',
              }}
              onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.25)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.15)'; }}>
              <RefreshCw size={12} className={spotLoading ? 'animate-spin' : ''} />
              {spotLoading ? 'Loading' : 'Refresh'}
            </button>
            <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.55)', marginTop: 8 }}>
              {spotStale ? 'Cached (offline)' : (spotGold || spotSilver) ? `Updated ${new Date((spotGold || spotSilver)!.fetchedAt).toLocaleTimeString()}` : ''}
            </div>
          </div>
        </div>

        {/* Alerts (Plan §Dashboard §7) */}
        {alerts.length > 0 && (
          <div className="animate-fade-in" style={{ marginBottom: 28, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {alerts.map(a => (
              <div key={a.key} style={{
                padding: '10px 14px', borderRadius: 8,
                background: a.level === 'urgent' ? 'rgba(220,38,38,0.06)' : a.level === 'warn' ? 'rgba(217,119,6,0.06)' : 'rgba(37,99,235,0.06)',
                border: `1px solid ${a.level === 'urgent' ? 'rgba(220,38,38,0.2)' : a.level === 'warn' ? 'rgba(217,119,6,0.2)' : 'rgba(37,99,235,0.2)'}`,
                display: 'flex', alignItems: 'center', gap: 10,
              }}>
                <AlertTriangle size={14} style={{ color: a.level === 'urgent' ? '#DC2626' : a.level === 'warn' ? '#D97706' : '#2563EB', flexShrink: 0 }} />
                <span style={{ fontSize: 13, color: '#0F0F10' }}>{a.text}</span>
              </div>
            ))}
          </div>
        )}

        {/* Plan §Dashboard §4: Zeitraumfilter — Heute / Woche / Monat / Jahr / Custom Range */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 16, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="text-overline">PERIOD</span>
          {(['today', 'week', 'month', 'year', 'custom'] as const).map(p => (
            <button key={p} onClick={() => setPeriod(p)} style={{
              padding: '6px 14px', fontSize: 12, borderRadius: 999, cursor: 'pointer',
              border: '1px solid ' + (period === p ? '#715DE3' : '#E5E9EE'),
              background: period === p ? '#715DE3' : '#FFFFFF',
              color: period === p ? '#FFFFFF' : '#6B7280',
              fontWeight: period === p ? 600 : 500,
              transition: 'all 0.15s',
            }}>{p === 'today' ? 'Today' : p === 'week' ? 'Week' : p === 'month' ? 'Month' : p === 'year' ? 'Year' : 'Custom'}</button>
          ))}
          {period === 'custom' && (
            <>
              <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
                style={{ padding: '4px 8px', fontSize: 11, border: '1px solid #D5D9DE', borderRadius: 6 }} />
              <span style={{ fontSize: 11, color: '#6B7280' }}>→</span>
              <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
                style={{ padding: '4px 8px', fontSize: 11, border: '1px solid #D5D9DE', borderRadius: 6 }} />
            </>
          )}
        </div>

        {/* ── SECTION: PERFORMANCE ── */}
        <DashSection title="Performance" subtitle="Revenue, profit and stock for the selected period">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 20 }}>
            <KPICard label="REVENUE (FINAL)" value={fmt(totalRevenue)} unit={`BHD · ${finalInvoices.length} inv.`} icon={<TrendingUp size={16} />} accent="green" onClick={() => navigate('/invoices?filter=FINAL')} />
            <KPICard label="PROFIT" value={fmt(totalProfit - bulkLossInPeriod)} unit={`BHD · ${marginPct.toFixed(1)}% margin${bulkLossInPeriod > 0 ? ` · bulk loss −${fmt(bulkLossInPeriod)}` : ''}`} icon={<TrendingUp size={16} />} accent="purple" onClick={() => navigate('/business-reports')} />
            <KPICard label="SCRAP SPREAD" value={fmt(scrapSpreadInPeriod)} unit="BHD · gold trades" icon={<Coins size={16} />} accent="orange" onClick={() => navigate('/scrap-trades')} />
            <KPICard label="AVG SALE" value={fmt(avgSale)} unit="BHD per invoice" icon={<FileText size={16} />} onClick={() => navigate('/invoices')} />
            <KPICard
              label="STOCK VALUE"
              value={fmt(stock.purchaseTotal + bulkValue)}
              unit={`BHD · ${stock.count} items${bulkValue > 0 ? ` · incl. bulk metal ${fmt(bulkValue)}` : ''}`}
              icon={<Package size={16} />}
              accent="blue"
              onClick={() => navigate('/collection')}
            />
          </div>
        </DashSection>

        {/* ── SECTION: CASH FLOW ── */}
        <DashSection title="Cash Flow" subtitle="Cash, bank, Benefit and outstanding amounts">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 16 }}>
            <KPICard label="CASH" value={fmt(accountBalances.cash)} unit="BHD" icon={<Wallet size={16} />} accent="green" onClick={() => navigate('/banking')} />
            <KPICard label="BANK" value={fmt(accountBalances.bank)} unit="BHD" icon={<Landmark size={16} />} accent="blue" onClick={() => navigate('/banking')} />
            <KPICard label="BENEFIT" value={fmt(accountBalances.benefit)} unit="BHD" icon={<Smartphone size={16} />} accent="orange" onClick={() => navigate('/banking')} />
            {/* Die Hauptzahl ist die KUNDENforderung (Hauptbuch); Reparaturen und Partner stehen getrennt daneben. */}
            <KPICard label="CUSTOMER RECEIVABLES"
              value={fmt(customerReceivables)}
              unit={'BHD · invoices & approvals'
                + (repairsOpen > 0 ? ` · +${fmt(repairsOpen)} repairs` : '')
                + (partnersOwe > 0 ? ` · +${fmt(partnersOwe)} partners` : '')}
              icon={<FileText size={16} />} accent="orange"
              onClick={() => navigate('/receivables')} />
            <KPICard label="SUPPLIER PAYABLES" value={fmt(supplierPayables)} unit="BHD · purchases & supplier expenses" icon={<ShoppingCart size={16} />} accent="orange" onClick={() => navigate('/suppliers')} />
          </div>
        </DashSection>

        {/* ── SECTION: OPEN ITEMS / RISKS ── */}
        <DashSection title="Open Items" subtitle="Was Aufmerksamkeit braucht — Refunds, Verbindlichkeiten, Ausgaben">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 20 }}>
            {/* v0.6.9 — Need-to-Order Erinnerung: Orders ohne Bestand + noch nicht
                beim Supplier bestellt. Pulsierend orange wenn > 0. */}
            <KPICard label="NEED TO ORDER" value={String(needToOrderCount)}
              unit={needToOrderCount === 0 ? 'alle bestellt' : `order${needToOrderCount === 1 ? '' : 's'} ohne Supplier`}
              icon={<ShoppingCart size={16} />}
              accent={needToOrderCount > 0 ? 'orange' : 'none'}
              className={needToOrderCount > 0 ? 'pulse-orange' : undefined}
              onClick={() => navigate('/orders')} />
            <KPICard label="REFUND PAYABLE" value={fmt(outstandingRefunds)} unit={`BHD · ${openRefundCount} open returns`}
              icon={<FileText size={16} />} accent={outstandingRefunds > 0 ? 'urgent' : 'none'}
              onClick={() => navigate('/invoices?filter=returns')} />
            <KPICard label="TOTAL PAYABLES" value={fmt(payablesTotal(payables))}
              unit={`BHD · ${payables.length} open${overdueCount(payables) > 0 ? ` · ${overdueCount(payables)} overdue` : ''}`}
              icon={<AlertTriangle size={16} />}
              accent={overdueCount(payables) > 0 ? 'urgent' : (payablesTotal(payables) > 0 ? 'orange' : 'none')}
              onClick={() => navigate('/payables')} />
            <KPICard label="MONTHLY EXPENSES" value={fmt(monthlyExpenses)} unit={`BHD · ${fmt(totalExpenses)} total`}
              icon={<Wallet size={16} />} accent="orange" onClick={() => navigate('/expenses')} />
          </div>
        </DashSection>

        {/* ── SECTION: PRIVATE LOANS ── (Cash-Darlehen, NICHT Handel — getrennt von Receivables/Payables) */}
        <DashSection title="Private Loans" subtitle="Cash loans outside of trade — unrelated to invoices or suppliers">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 20 }}>
            <KPICard label="LOANS GIVEN"
              value={fmt(loansGiven)}
              unit={loansGivenCount === 0
                ? 'BHD · no open loans'
                : `BHD · ${loansGivenCount} open loan${loansGivenCount === 1 ? '' : 's'}`}
              icon={<TrendingUp size={16} />}
              accent={loansGiven > 0 ? 'green' : 'none'}
              onClick={() => navigate('/debts?direction=MONEY_GIVEN')} />
            <KPICard label="LOANS TAKEN"
              value={fmt(loansTaken)}
              unit={loansTakenCount === 0
                ? 'BHD · no open loans'
                : `BHD · ${loansTakenCount} open loan${loansTakenCount === 1 ? '' : 's'}`}
              icon={<AlertTriangle size={16} />}
              accent={loansTaken > 0 ? 'orange' : 'none'}
              onClick={() => navigate('/debts?direction=MONEY_RECEIVED')} />
          </div>
        </DashSection>

        {/* ── SECTION: PARTNER & CUSTOMERS ── */}
        <DashSection title="Partner & Customers" subtitle="Beteiligungen, Auszahlungen und Kunden-Bestand">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 20 }}>
            <KPICard label="PARTNER CAPITAL" value={fmt(partnerCapital)} unit={`BHD · ${partners.length} partners`} icon={<UserPlus size={16} />} accent="purple" onClick={() => navigate('/partners')} />
            <KPICard label="OPEN PARTNER PAYOUT" value={fmt(partnerOpenWithdrawal)} unit="BHD" icon={<UserPlus size={16} />} accent="orange" onClick={() => navigate('/partners')} />
            <KPICard label="PARTNER PROFIT SHARE" value={fmt(partnerProfitShare)} unit="BHD period" icon={<TrendingUp size={16} />} accent="green" onClick={() => navigate('/partners')} />
            <KPICard label="CUSTOMERS" value={fmt(customers.length)} unit={`${customers.filter(c => c.salesStage === 'active').length} active`} icon={<Users size={16} />} accent="blue" onClick={() => navigate('/clients')} />
          </div>
        </DashSection>

        {/* ── SECTION: SALES INSIGHTS ── */}
        <DashSection title="Sales Insights" subtitle="Monats-Ziel und 12-Monats-Verlauf">
        <div className="animate-fade-in"
          style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 20 }}>
          {/* Gauge */}
          <Card>
            <div className="flex justify-between items-center" style={{ marginBottom: 8 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: '#0F0F10' }}>Sales Overview</span>
              <span style={{ fontSize: 11, color: '#6B7280' }}>this month</span>
            </div>
            <GaugeChart
              percent={monthlyTargetPct}
              label={`${monthlyTargetPct.toFixed(1)}%`}
              sublabel="of monthly target"
            />
            <div className="flex justify-between" style={{ marginTop: 8, paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
              <div>
                <div style={{ fontSize: 11, color: '#6B7280' }}>Current</div>
                <div className="font-mono" style={{ fontSize: 16, fontWeight: 600, color: '#0F0F10' }}>{fmt(currentMonthRevenue)} BHD</div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 11, color: '#6B7280' }}>Target</div>
                <div className="font-mono" style={{ fontSize: 16, fontWeight: 600, color: '#0F0F10' }}>{fmt(monthlyTarget)} BHD</div>
                <div title="How the target is determined" style={{ fontSize: 10, color: '#6B7280', marginTop: 2, fontStyle: 'italic' }}>{monthlyTargetSource}</div>
              </div>
            </div>
            {/* Mini progress bar */}
            <div style={{ marginTop: 8, height: 6, background: '#E5E9EE', borderRadius: 999, overflow: 'hidden' }}>
              <div style={{
                width: `${Math.min(100, monthlyTargetPct)}%`, height: '100%',
                background: 'linear-gradient(90deg, #3D7FFF, #715DE3)', borderRadius: 999,
                transition: 'width 0.4s',
              }} />
            </div>
          </Card>

          {/* Revenue Insights */}
          <Card>
            <div className="flex justify-between items-start" style={{ marginBottom: 16 }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, color: '#0F0F10', marginBottom: 8 }}>Revenue Insights</div>
                <div className="flex items-baseline gap-3">
                  <span style={{ fontFamily: 'Inter', fontSize: 28, fontWeight: 700, color: '#0F0F10', letterSpacing: '-0.02em' }}>
                    {fmt(totalRevenue)}
                  </span>
                  <span style={{ fontSize: 13, color: '#6B7280' }}>BHD</span>
                  {marginPct > 0 && (
                    <span className="trend-pill trend-pill-up">↑ {marginPct.toFixed(1)}%</span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span style={{ fontSize: 11, color: '#3D7FFF' }}>● Earnings</span>
              </div>
            </div>
            <PillBarChart data={monthlyRevenue} height={180} formatValue={(v) => fmt(v)} />
          </Card>
        </div>
        </DashSection>

        {/* ── SECTION: TOP RANKINGS ── */}
        <DashSection title="Top Rankings" subtitle="Bestseller und wichtigste Kunden">
          <div className="animate-fade-in"
            style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20 }}>
            <TopProductsList
              title="Top Selling Products"
              items={topSellingProducts}
              mediaTenantId={mediaTenantId}
              mediaBranchId={mediaBranchId}
              emptyText="No sales yet — top products will appear here once you make sales."
            />
            <TopProductsList
              title="Top Clients"
              items={topClientsList}
              emptyText="No clients yet."
            />
          </div>
        </DashSection>

        {/* Plan §Dashboard §F: Top Expense Categories */}
        {topExpenseCats.length > 0 && (
          <div style={{ marginBottom: 40, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 20 }}>
            {topExpenseCats.map(([cat, v]) => (
              <div key={cat} style={{ padding: '14px 18px', background: '#FFFFFF', border: '1px solid #E5E9EE', borderRadius: 10 }}>
                <div style={{ fontSize: 11, color: '#6B7280', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: 4 }}>
                  Top expense · {cat}
                </div>
                <div className="font-mono" style={{ fontSize: 18, color: '#0F0F10' }}>{fmt(v)} <span style={{ fontSize: 12, color: '#6B7280' }}>BHD</span></div>
              </div>
            ))}
          </div>
        )}

        {/* Stock by Category */}
        {stockByCat.length > 0 && (
          <div className="animate-fade-in animate-stagger-3" style={{ marginBottom: 40 }}>
            <span className="text-overline" style={{ marginBottom: 16 }}>STOCK BY CATEGORY</span>
            <div style={{ display: 'flex', gap: 12, marginTop: 16 }}>
              {stockByCat.map(cat => (
                <div
                  key={cat.categoryId}
                  className="rounded-lg cursor-pointer transition-all duration-200"
                  style={{
                    padding: '14px 20px',
                    background: '#FFFFFF',
                    border: '1px solid #E5E9EE',
                    display: 'flex', alignItems: 'center', gap: 12,
                  }}
                  onClick={() => navigate('/collection')}
                  onMouseEnter={e => (e.currentTarget.style.borderColor = cat.color)}
                  onMouseLeave={e => (e.currentTarget.style.borderColor = '#E5E9EE')}
                >
                  <span className="rounded-full" style={{ width: 8, height: 8, background: cat.color }} />
                  <span style={{ fontSize: 13, color: '#0F0F10' }}>{cat.name}</span>
                  <span className="font-mono" style={{ fontSize: 13, color: '#4B5563' }}>{cat.count}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#6B7280' }}>{fmt(cat.value)} BHD</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Featured Collection */}
        {featured.length > 0 && (
          <div className="animate-fade-in animate-stagger-3" style={{ marginBottom: 56 }}>
            <div className="flex items-center justify-between" style={{ marginBottom: 24 }}>
              <span className="text-overline">FEATURED FROM COLLECTION</span>
              <button onClick={() => navigate('/collection')}
                className="cursor-pointer transition-colors"
                style={{ fontSize: 13, color: '#6B7280', background: 'none', border: 'none' }}
                onMouseEnter={e => (e.currentTarget.style.color = '#0F0F10')}
                onMouseLeave={e => (e.currentTarget.style.color = '#6B7280')}
              >view all &rarr;</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 20 }}>
              {featured.map(p => {
                const cat = getCat(p.categoryId);
                return (
                  <Card key={p.id} hoverable noPadding onClick={() => navigate(`/collection/${p.id}`)}>
                    <div className="flex items-center justify-center relative"
                      style={{ height: 160, background: '#F2F7FA', borderBottom: '1px solid #E5E9EE', overflow: 'hidden' }}>
                      <CollectionProductThumb
                        product={p}
                        tenantId={mediaTenantId}
                        branchId={mediaBranchId}
                        imgStyle={{ width: '100%', height: '100%', objectFit: 'contain' }}
                        iconSize={32}
                      />
                      {cat && (
                        <span className="absolute" style={{
                          top: 10, left: 10, fontSize: 10, padding: '2px 8px', borderRadius: 999,
                          background: cat.color + '15', color: cat.color, border: `1px solid ${cat.color}30`,
                        }}>{cat.name}</span>
                      )}
                    </div>
                    <div style={{ padding: '16px 20px 20px' }}>
                      <span className="text-overline">{productDisplayLines(p).overline}</span>
                      <h3 className="font-display" style={{ fontSize: 17, color: '#0F0F10', marginTop: 4, lineHeight: 1.3 }}>{productDisplayLines(p).title}</h3>
                      <div className="flex items-center justify-between" style={{ marginTop: 14 }}>
                        <span>
                          <span className="font-display" style={{ fontSize: 17, color: '#0F0F10' }}>{fmt(p.plannedSalePrice || p.purchasePrice)}</span>
                          <span style={{ fontSize: 10, color: '#6B7280', marginLeft: 3 }}>BHD</span>
                        </span>
                        <StatusDot status={p.stockStatus} />
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          </div>
        )}

        {/* Bottom Row */}
        <div className="animate-fade-in animate-stagger-4"
          style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20 }}>

          {/* Top Clients */}
          <Card>
            <div className="flex items-center justify-between" style={{ marginBottom: 20 }}>
              <span className="text-overline">TOP CLIENTS</span>
              <button onClick={() => navigate('/clients')}
                className="cursor-pointer transition-colors"
                style={{ fontSize: 13, color: '#6B7280', background: 'none', border: 'none' }}
                onMouseEnter={e => (e.currentTarget.style.color = '#0F0F10')}
                onMouseLeave={e => (e.currentTarget.style.color = '#6B7280')}
              >view all &rarr;</button>
            </div>
            {topClients.length === 0 && (
              <p style={{ fontSize: 13, color: '#6B7280', padding: '24px 0' }}>No clients yet.</p>
            )}
            {topClients.map(c => (
              <div key={c.id} className="flex items-center justify-between cursor-pointer rounded-md transition-colors"
                style={{ padding: '12px 8px', margin: '0 -8px' }}
                onClick={() => navigate(`/clients/${c.id}`)}
                onMouseEnter={e => (e.currentTarget.style.background = 'rgba(26,26,31,0.6)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}>
                <div className="flex items-center gap-3">
                  <div className="flex items-center justify-center rounded-full shrink-0"
                    style={{ width: 36, height: 36, background: '#E5E9EE', border: '1px solid #D5D9DE', fontSize: 11, color: '#4B5563', fontWeight: 500 }}>
                    {`${(c.firstName || '').charAt(0)}${(c.lastName || '').charAt(0)}`.toUpperCase() || '?'}
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span style={{ fontSize: 14, color: '#0F0F10' }}>{customerFullName(c)}</span>
                      <VIPBadge level={c.vipLevel} />
                    </div>
                    <span style={{ fontSize: 11, color: '#6B7280' }}>{c.finalCount} purchases</span>
                  </div>
                </div>
                <div className="text-right">
                  <div className="font-mono" style={{ fontSize: 14, color: '#0F0F10' }}>{fmt(c.revenue)}</div>
                  <div style={{ fontSize: 11, color: '#6B7280' }}>BHD</div>
                </div>
              </div>
            ))}
          </Card>

          {/* Quick Stats */}
          <Card>
            <span className="text-overline" style={{ marginBottom: 20 }}>QUICK OVERVIEW</span>
            {[
              { icon: <Users size={16} />, label: 'Total Clients', value: String(customers.length) },
              { icon: <Package size={16} />, label: 'Items in Stock', value: String(stock.count) },
              { icon: <TrendingUp size={16} />, label: 'Planned Stock Value', value: `${fmt(stock.saleTotal)} BHD` },
              { icon: <FileText size={16} />, label: 'Expected Margin', value: `${fmt(stock.saleTotal - stock.purchaseTotal)} BHD`, color: '#7EAA6E' },
            ].map((item, i) => (
              <div key={i} className="flex items-center justify-between"
                style={{ padding: '16px 0', borderBottom: i < 3 ? '1px solid #E5E9EE' : 'none' }}>
                <div className="flex items-center gap-3">
                  <span style={{ color: '#6B7280' }}>{item.icon}</span>
                  <span style={{ fontSize: 14, color: '#4B5563' }}>{item.label}</span>
                </div>
                <span className="font-mono" style={{ fontSize: 15, color: item.color || '#0F0F10' }}>{item.value}</span>
              </div>
            ))}
          </Card>
        </div>
      </div>
    </div>
  );
}

// Plan §Design v2 — Section-Wrapper für Dashboard mit Header + Subtitle + großzügigem Abstand.
function DashSection({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="animate-fade-in" style={{ marginBottom: 44 }}>
      <div style={{ marginBottom: 16 }}>
        <h2 style={{
          fontSize: 18, fontWeight: 600, color: '#0F0F10',
          letterSpacing: '-0.015em', lineHeight: 1.2,
        }}>{title}</h2>
        {subtitle && (
          <p style={{ fontSize: 12, color: '#6B7280', marginTop: 2 }}>{subtitle}</p>
        )}
      </div>
      {children}
    </section>
  );
}
