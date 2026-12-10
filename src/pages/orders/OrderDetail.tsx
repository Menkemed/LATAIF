import { ChangePaymentMethod } from '@/components/payments/ChangePaymentMethod';
import { deleteGoldPayableOnPrimary } from '@/core/data/store-actions-on-primary';
import { SettleOrderGoldModal } from '@/components/gold/SettleOrderGoldModal';
import { optionsWithStored } from '@/core/products/choice-value';
import { useEffect, useMemo, useState } from 'react';
import { useRecordDraft } from '@/core/forms/useRecordDraft';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, Edit3, Trash2, Save, XCircle, ShoppingBag, MessageCircle, Download, Plus } from 'lucide-react';
import { useGoBack } from '@/hooks/useGoBack';
import { useReturnToList } from '@/hooks/useListNav';
import { Button } from '@/components/ui/Button';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { Card } from '@/components/ui/Card';
import { StatusDot } from '@/components/ui/StatusDot';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { MessagePreviewModal } from '@/components/ai/MessagePreviewModal';
import { AddMaterialModal, type MaterialLineInput } from '@/components/work-orders/AddMaterialModal';
import { OrderLineEditModal, type OrderLineEditPatch } from '@/components/work-orders/OrderLineEditModal';
import { SourceItemsModal } from '@/components/work-orders/SourceItemsModal';
import { CancelOrderModal } from '@/components/work-orders/CancelOrderModal';
import { ORDER_STATUS_FLOW, nextOrderStatus } from '@/core/orders/order-status-flow';
import { useOrderStore, goldPayableSurvivesCancel, orderDeleteBlocker } from '@/stores/orderStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useSupplierStore } from '@/stores/supplierStore';
import { useGoldStore } from '@/stores/goldStore';
import { SettleGoldModal, type SettleGoldMode } from '@/components/repairs/SettleGoldModal';
import { useProductStore } from '@/stores/productStore';
import { formatProductMultiLine } from '@/core/utils/product-format';
import { useOrderPaymentStore } from '@/stores/orderPaymentStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useExpenseStore } from '@/stores/expenseStore';
import { computeExpenseSettlement } from '@/core/finance/expenseSettlement';
import { PayExpenseModal } from '@/components/expenses/PayExpenseModal';
import { watchLedgerPosts } from '@/core/ledger/posting';
import { runOnPrimary } from '@/core/data/primary-action';
import { orderCustomCostBasis } from '@/core/orders/order-invoice-lines';
import { convertOrderToInvoiceInHouse, type OrderConverted } from '@/core/orders/order-convert-house';
import { currentBranchId } from '@/core/db/helpers';
import { downloadPdf } from '@/core/pdf/pdf-generator';
import { usePermission } from '@/hooks/usePermission';
import type { Order, OrderLine, OrderStatus, TaxScheme, GoldPayable } from '@/core/models/types';
import { ConfirmTaxSchemeModal } from '@/components/shared/ConfirmTaxSchemeModal';
import { NumberTypeDialog } from '@/components/ui/NumberTypeDialog';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import { Bhd } from '@/components/ui/Bhd';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { addOrderPaymentOnPrimary, deleteOrderPaymentOnPrimary } from '@/core/data/store-actions-on-primary';
// CENTRAL-UI-PARITY R2D — die Anzeige liest ueber die gemeinsame Ladefunktion.
import { useSharedRead } from '@/core/data/shared-read';
import { useSharedWrites, nichtAmClient, fehlertext } from '@/core/data/shared-write';
import { updateOrderOnPrimary, updateOrderDatesOnPrimary } from '@/core/orders/order-house';
// CENTRAL-UI-PARITY R6D — „Add Cost" und das Löschen einer Kostenzeile: dieselbe Hausfolge wie der Fernbefehl.
import {
  addOrderCostOnPrimary, materialRowsFromModal, orderCostBody, orderCostRemoveBody, removeOrderCostOnPrimary,
  changeOrderCostOnPrimary, orderCostChangeBody,
  type OrderCostRemoveRequest, type OrderCostRequest, type OrderCostChangeRequest,
} from '@/core/gold/gold-house';
import { orderEditBody, orderDateOf } from '@/core/orders/order-edit';
import { latestBusinessDate, businessDateIssue } from '@/core/utils/business-date';
// CENTRAL-UI-PARITY R6F — Stornieren, Positionsstatus, „beim Supplier bestellt" und Positionsdialog:
// dieselbe Hausfolge wie der Fernbefehl (am Primary in EINER Klammer, auf PC2 als Befehl).
import {
  cancelOrderOnPrimary, markOrderLineOrderedOnPrimary, orderCancelBody, orderLineEditBody, orderLineOrderedBody,
  orderLineStatusBody, setOrderLineStatusOnPrimary, updateOrderLineOnPrimary,
  type OrderCancelRequest, type OrderLineEditRequest, type OrderLineOrderedRequest, type OrderLineStatusRequest,
  type OrderLineStatusTarget,
} from '@/core/orders/order-lifecycle-house';
import { stageRecordDataUrls, StagingUploadError } from '@/core/bridge/client-staging-upload';
import { WriteError } from '@/components/shared/WriteError';
import { orderDetailReadsFor, orderPaidTotalsFor } from '@/core/data/page-reads';
import { creditPaidFor } from '@/core/data/domain-reads';
import { productDisplayName } from '@/core/products/display-name';
// v0.8.87 — Kartenarten aus der EINEN Quelle (Normal / Amex / Debit).
import { CARD_BRANDS } from '@/core/finance/card-fees';
import { customerFullName } from '@/core/customers/customer-name';

function fmt(v: number | undefined | null): string {
  if (v === undefined || v === null) return '0.000';
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

// CENTRAL-C3H — die Ableitung stand hier als Ausdruck; ein zweiter Rechner haette sie
// nachtippen muessen. Jetzt teilen sich Seite und Fernauftrag EINE Quelle.
const STATUS_FLOW = ORDER_STATUS_FLOW;

// v0.5.0 — Icon/Label fuer Order-Line-Kinds (Produkt + Custom-Komponenten).
const COST_KIND_META: Record<string, { icon: string; label: string }> = {
  labor: { icon: '🔨', label: 'Labor' },
  diamond: { icon: '💎', label: 'Diamond' },
  stone: { icon: '🔮', label: 'Stone' },
  gold: { icon: '🥇', label: 'Gold' },
  custom: { icon: '💍', label: 'Custom' },
  product: { icon: '📦', label: 'Product' },
};

const getNextStatus = nextOrderStatus;

function statusLabel(s: OrderStatus): string {
  return s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/** B1.2 — eine Seite je Datensatz: wechselt nur die id (Zurück/Vor, Verknüpfung), beginnt die Seite frisch — keine offene
 * Maske, kein Ausgangsstand und kein Entwurf des vorigen Datensatzes. */
export function OrderDetail() {
  const { id } = useParams<{ id: string }>();
  return <OrderDetailPage key={id ?? ''} />;
}

const auftragAlsForm = (o: Order): Partial<Order> => ({ ...o });

function OrderDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const goBack = useGoBack('/orders');
  // LIST NAVIGATION UX (v0.8.98) — nach dem Löschen: kam man direkt aus der Liste, zurück dorthin (Suche, Filter,
  // Position); sonst frisch zur Liste wie bisher.
  const returnToList = useReturnToList('/orders');
  const { orders, loadOrders, updateStatus, deleteOrder, getOrderLines, getBillableLines } = useOrderStore();
  const { categories, loadCategories } = useProductStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { suppliers, loadSuppliers } = useSupplierStore();
  const { goldPayables, loadGoldPayables } = useGoldStore();
  const { products, loadProducts } = useProductStore();
  // v0.7.7 — expenseStore: A/P-Chip-Klick auf einer Cost-Line oeffnet das Pay-
  // Modal in-place. Cross-Store-Reload triggert nach Submit den lineRefresh-Tick.
  const { expenses, loadExpenses } = useExpenseStore();
  const [payExpenseId, setPayExpenseId] = useState<string | null>(null);
  // CUSTOM-ORDER Kostenkorrektur — „Change Cost" bzw. Löschen einer schon (teil-)bezahlten Kostenzeile.
  const [costEdit, setCostEdit] = useState<{ line: OrderLine; mode: 'change' | 'delete' } | null>(null);
  const [costEditAmount, setCostEditAmount] = useState('');
  const [costEditChoice, setCostEditChoice] = useState<'' | 'credit' | 'refund'>('');
  // CUSTOM-ORDER Review — der Altweg (Order ohne Steuerart je Position) legt KEINEN Artikel mehr vor dem Dialog an:
  // der Dialog zeigt EINE Zeile (Bezeichnung, Brutto, Vorauswahl), angelegt wird erst in der Hausfolge.
  const [legacyLine, setLegacyLine] = useState<{ label: string; scheme: TaxScheme; gross: number } | null>(null);
  const [editing, setEditing] = useState(false);
  // CUSTOM-ORDER K4 — Auftragsdatum / Fertigstellung eines abgeschlossenen Auftrags korrigieren (nur diese zwei Felder).
  const [datesEdit, setDatesEdit] = useState<{ orderDate: string; completedOn: string } | null>(null);
  const [form, setForm] = useState<Partial<Order>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  // v0.7.0 — Delete einer paid Order laeuft via Cancel-Modal: erst Geld-Wahl.
  // R6F — danach KEIN Hard-Delete mehr (siehe handleCancel): der Auftrag bleibt als Beleg stehen.
  const [cancelFromDelete, setCancelFromDelete] = useState(false);
  const [confirmAdvance, setConfirmAdvance] = useState<OrderStatus | null>(null);
  const [showMessage, setShowMessage] = useState(false);
  const [showPayment, setShowPayment] = useState(false);
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState(new Date().toISOString().split('T')[0]);
  const [payMethod, setPayMethod] = useState('cash');
  // v0.7.26 — Karten-Brand fuer Order-Folgezahlung (nur bei method 'card').
  const [payCardBrand, setPayCardBrand] = useState<'normal' | 'amex' | 'debit'>('normal');
  const [payNote, setPayNote] = useState('');
  // v0.6.7 — VAT-Picker auch fuer persistierte Multi-Line-Orders, damit der User
  // beim Convert-to-Invoice pro Zeile umschalten kann (Custom-Quote eingeschlossen).
  const [showPersistedVatConfirm, setShowPersistedVatConfirm] = useState(false);
  const [pendingBillable, setPendingBillable] = useState<OrderLine[]>([]);
  // M-07 — Option 3: beim Convert kann der User den Auftrag direkt abschliessen.
  const [markCompleteOnConvert, setMarkCompleteOnConvert] = useState(false);
  // CUSTOM-ORDER K2 — Rechnungsdatum und Nummernart im SELBEN Dialog wie die Steuerart (vorher: Datum immer „jetzt").
  const [convertInvoiceDate, setConvertInvoiceDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [convertSpecialMark, setConvertSpecialMark] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  // 2026-05-16 — Pending action waiting for Number-Type selection.
  const [pendingNumberAction, setPendingNumberAction] = useState<((special: boolean) => Promise<void>) | null>(null);
  // v0.3.0 — bumpt nach Line-Status-Aenderung damit das Order-Items-Grid neu lädt
  const [lineRefresh, setLineRefresh] = useState(0);
  // Back-to-Back — Order-Line bearbeiten (Produkt/Menge/Preis/Beschreibung)
  const [editLine, setEditLine] = useState<OrderLine | null>(null);
  // Back-to-Back — Wareneingang-Auswahl-Modal
  const [sourceModalOpen, setSourceModalOpen] = useState(false);
  // Back-to-Back — "Beim Supplier bestellt" Mini-Modal (Supplier-Picker)
  const [markOrderedLine, setMarkOrderedLine] = useState<OrderLine | null>(null);
  const [markOrderedSupplier, setMarkOrderedSupplier] = useState('');
  // v0.5.0 — Add-Cost Modal (Labor/Diamond/Material-Kosten nachträglich erfassen)
  const [showAddCost, setShowAddCost] = useState(false);
  // v0.6.0 — Gold-Verbindlichkeit begleichen (Gold geben / in Geld umwandeln)
  const [settleGold, setSettleGold] = useState<{ mode: SettleGoldMode; payable: GoldPayable } | null>(null);
  // CUSTOM-ORDER K3a — BHD-Begleichung der Order-Goldschuld (Teil, Kurs, Tag).
  const [settleOrderGold, setSettleOrderGold] = useState<GoldPayable | null>(null);
  const { paymentsByOrder, loadPayments } = useOrderPaymentStore();
  const { invoices, loadInvoices } = useInvoiceStore();
  const perm = usePermission();

  useEffect(() => { loadOrders(); loadCustomers(); loadProducts(); loadCategories(); loadInvoices(); loadSuppliers(); loadGoldPayables(); loadExpenses(); }, [loadOrders, loadCustomers, loadProducts, loadCategories, loadInvoices, loadSuppliers, loadGoldPayables, loadExpenses]);
  useEffect(() => { if (id) loadPayments(id); }, [id, loadPayments]);

  const payments = useMemo(() => (id ? paymentsByOrder[id] || [] : []), [id, paymentsByOrder]);
  const totalPaid = useMemo(() => payments.reduce((s, p) => s + p.amount, 0), [payments]);

  // Slice B — Credit-Einloesungen je Expense gebuendelt (EINE GROUP-BY-Query, kein N+1). Der A/P-Chip
  // pro Kostenzeile rechnet settled = cash+credit, sonst zeigt eine credit-beglichene Zeile "Pay".
  const guthaben = useSharedRead('expenses.credit_paid.get', {}, creditPaidFor, { byExpense: {} }, [expenses]);
  // ORDER ↔ INVOICE (v0.8.99) — derselbe Lesebefehl wie die Auftragsliste: nach der Umwandlung Betrag und Zahlstand aus der Rechnung.
  const orderPaid = useSharedRead('page.order_list.get', {}, orderPaidTotalsFor, { totals: [] }, [id, invoices, payments]);
  const expenseCreditPaid = useMemo(() => new Map(Object.entries(guthaben.byExpense)), [guthaben]);
  // M-08 — angezeigter offener Saldo: konvertierte Order-Payments (Geld zur Invoice
  // gewandert) ausschliessen. totalPaid (roh) bleibt fuer Flow-Logik (Convert/Delete/Cancel).
  // CUSTOM-ORDER K2 — die Zeilen des Dialogs EINMAL je Auswahl (sonst setzte jede Datumsänderung die Steuerart zurück).
  const persistedVatLines = useMemo(() => pendingBillable.map(l => {
    const qty = Math.max(1, l.quantity || 1);
    const gross = l.materialKind === 'custom' || l.taxScheme !== 'VAT_10'
      ? Math.round((l.unitPrice || 0) * qty * 1000) / 1000
      : Math.round((l.unitPrice || 0) * qty * 1.1 * 1000) / 1000;
    return {
      id: l.id,
      label: l.description || (l.materialKind === 'custom' ? 'Custom Item' : 'Item'),
      currentScheme: (l.taxScheme as TaxScheme) || 'MARGIN',
      gross,
    };
  }), [pendingBillable]);
  // CUSTOM-ORDER K2 — offen = noch nicht auf eine Rechnung angerechnet (auch teilweise).
  const totalPaidActive = useMemo(() => payments.reduce((s, p) => s + (p.openAmount ?? (p.convertedToInvoice ? 0 : p.amount)), 0), [payments]);
  // v0.3.0 — Order-Lines fuer das Fulfillment-Grid (re-lädt bei lineRefresh)
  const orderLineList = useMemo(
    () => (id ? getOrderLines(id) : []),
    [id, getOrderLines, lineRefresh, orders] // eslint-disable-line react-hooks/exhaustive-deps
  );
  // v0.5.0 — kundenseitige Positionen (Order-Items-Grid + Invoicing) vs.
  // interne Kostenpositionen (Costs-Card). Trennung per is_customer_facing.
  const customerLines = useMemo(() => orderLineList.filter(l => l.isCustomerFacing !== false), [orderLineList]);
  const costLines = useMemo(() => orderLineList.filter(l => l.isCustomerFacing === false), [orderLineList]);
  // v0.6.0 Model B — Kostenbasis des fertigen Custom-Stuecks = Summe aller
  // internen Kostenpositionen (Labor + Diamond + Gold). Wird beim Convert als
  // purchasePrice (COGS) ins erzeugte Produkt kapitalisiert.
  const customCostBasis = useMemo(
    () => orderCustomCostBasis(orderLineList),
    [orderLineList]
  );
  // v0.6.0 — Gold-Verbindlichkeiten (Goldschmied-Gold) dieser Order.
  const orderGoldPayables = useMemo(
    () => goldPayables.filter(gp => gp.sourceOrderId === id),
    [goldPayables, id]
  );
  // R6F — die Vorschau des Stornos nach derselben Regel wie der Storno: reine Planung faellt weg,
  // geliefertes oder schon bewegtes Gold bleibt dem Goldschmied geschuldet.
  const goldOnCancel = useMemo(() => {
    const open = orderGoldPayables.filter(gp => gp.status === 'OPEN');
    const kept = open.filter(gp => goldPayableSurvivesCancel(gp.fulfilledGrams,
      orderLineList.find(l => l.id === gp.sourceOrderLineId)?.status));
    return { cancelled: open.length - kept.length, kept: kept.length };
  }, [orderGoldPayables, orderLineList]);
  // v0.5.0 — die kundenseitige Quote-Line (der Quoted Price) — falls vorhanden.
  const quoteLine = useMemo(() => customerLines.find(l => l.materialKind === 'custom'), [customerLines]);
  // Back-to-Back — pro customer-facing Zeile: gibt es einen aktiven (nicht
  // stornierten) Purchase, der sie beschafft hat? Reverse-Lookup ueber
  // purchase_lines.source_order_line_id.
  // CENTRAL-UI-PARITY R2D — welche Auftragszeile ueber welchen Einkauf beschafft wurde, kommt
  // aus der gemeinsamen Ladefunktion. Sie fragt nach dem AUFTRAG statt nach einer Liste von
  // Zeilenkennungen: so kann keine fremde Zeile mitgeschickt werden.
  const sourcedReads = useSharedRead(
    'page.order_detail.get', { orderId: id ?? '' },
    (ctx) => orderDetailReadsFor(ctx, id ?? ''),
    { sourced: [] },
    [customerLines, lineRefresh],
  );
  const sourcedMap = useMemo(() => {
    const map = new Map<string, { purchaseId: string; purchaseNumber: string }>();
    for (const r of sourcedReads.sourced) map.set(r.orderLineId, { purchaseId: r.purchaseId, purchaseNumber: r.purchaseNumber });
    return map;
  }, [sourcedReads]);
  // Back-to-Back — un-beschaffte Produkt-Posten: brauchen Wareneingang (Purchase).
  // v0.6.9 — PENDING-Zeilen mit vorhandenem Lager-Bestand werden NICHT als
  // sourceCandidates gezaehlt: das Produkt liegt im Regal, keine Bestellung noetig.
  // ORDERED-Zeilen brauchen IMMER einen Wareneingang (sie sind beim Supplier
  // bestellt). PENDING + noStock braucht einen (noch zu erstellen).
  const sourceCandidates = useMemo(
    () => customerLines.filter(l => {
      if (l.invoiceId || l.materialKind || sourcedMap.has(l.id)) return false;
      if (l.status === 'ORDERED') return true;
      if (l.status !== 'PENDING') return false;
      const lp = l.productId ? products.find(p => p.id === l.productId) : undefined;
      const noStock = !lp || (lp.quantity ?? 0) <= 0;
      return noStock;
    }),
    [customerLines, sourcedMap, products]
  );

  const order = useMemo(() => orders.find(o => o.id === id), [orders, id]);
  // CENTRAL-UI-PARITY R4C — dieselbe Maske, zwei Anschluesse hinter jeder Handlung.
  const w = useSharedWrites();
  const customer = useMemo(
    () => order ? customers.find(c => c.id === order.customerId) : undefined,
    [order, customers],
  );
  // Plan §Order: Produkt-Link kann via productId (Standard-Sourcing-Flow, item arrived in stock)
  // ODER via existingProductId (Existing-Item-Flow, Order referenziert direkt vorhandenes Produkt) sein.
  // Convert-to-Invoice braucht beides — sonst zeigt es bei Existing-Item-Orders faelschlich
  // "no product linked".
  const linkedProduct = useMemo(() => {
    if (!order) return undefined;
    const pid = order.productId || order.existingProductId;
    return pid ? products.find(p => p.id === pid) : undefined;
  }, [order, products]);

  // B1.2 — Neuladen setzt die offene Maske nicht mehr zurück: aktuelle Daten, darüber die Eingaben dieser Maske.
  const entwurf = useRecordDraft(order, editing, setForm, auftragAlsForm);

  if (!order) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ height: '100vh', background: '#FFFFFF' }}>
        <p style={{ color: '#6B7280' }}>Order not found</p>
      </div>
    );
  }

  const nextStatus = getNextStatus(order.status);
  const isCancelled = order.status === 'cancelled';
  const isCompleted = order.status === 'completed';
  const remaining = (order.agreedPrice || 0) - totalPaidActive;
  const fullyPaid = (order.agreedPrice || 0) > 0 && totalPaidActive >= (order.agreedPrice || 0);
  // ORDER ↔ INVOICE — Anzeige der Preisübersicht (die Abläufe Convert/Delete/Cancel rechnen weiter mit den Anzahlungen).
  const billing = (orderPaid.billing ?? []).find((b) => b.orderId === order.id);
  const shownPaid = billing ? billing.paid : totalPaidActive;
  const shownRemaining = billing ? billing.remaining : Math.max(0, remaining);
  const shownPaidUp = billing ? billing.status === 'PAID' : fullyPaid;

  async function handleAddPayment() {
    if (!id || !order) return;
    const amt = Number(payAmount);
    if (!amt || amt <= 0) { alert('Enter a valid amount.'); return; }
    // R5A — dieselbe Absicht, zwei Anschluesse. Die Kartenart reist mit; die Gebuehr rechnet
    // beide Male dasselbe Haus (`bookCardFee` in `addPayment`), nie dieser Bildschirm.
    const marke = payMethod === 'card' ? payCardBrand : undefined;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('recording a deposit (no revision loaded)'))); return; }
    if (!await w.ok('orders.add_payment', {
      local: async () => {
        await addOrderPaymentOnPrimary({
          orderId: id, amount: amt, paidAt: payDate, method: payMethod,
          cardBrand: marke, note: payNote || undefined,
        });
        return {};
      },
      remote: () => ({
        orderId: id, amount: amt, method: payMethod, expectedRevision: fassung,
        paidAt: payDate,
        ...(marke ? { cardBrand: marke } : {}),
        ...(payNote ? { note: payNote } : {}),
      }),
    })) return;
    loadOrders(); loadPayments(id);
    setPayAmount(''); setPayNote(''); setPayDate(new Date().toISOString().split('T')[0]);
    setShowPayment(false);
  }

  // v0.5.0 — Kostenpositionen nachträglich erfassen (Quote-first „cost-later").
  // Als ARRIVED angelegt → commitOrderLineExpenses bucht die A/P sofort; Goldschmied-Gold (Gold +
  // Lieferant) wird Gramm-Schuld statt Geld-A/P (v0.6.0), verknüpft mit ihrer Zeile (v0.6.5).
  // CENTRAL-UI-PARITY R6D — ALLE Positionen in EINER Buchung (vorher jede für sich, ein zweiter
  // Klick nach einem Fehler legte die ersten doppelt an); Regeln und Schreiben stehen im Haus.
  async function handleAddCosts(data: MaterialLineInput[]): Promise<boolean> {
    if (!id || !order) return false;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('adding order costs (no revision loaded)'))); return false; }
    const req: OrderCostRequest = { orderId: id, expectedRevision: fassung || undefined, rows: materialRowsFromModal(data) };
    if (!await w.ok('orders.add_cost', {
      local: () => addOrderCostOnPrimary(req),
      remote: () => orderCostBody(req),
    })) return false;
    loadOrders(); loadGoldPayables(); loadExpenses();
    setLineRefresh(k => k + 1);
    return true;
  }

  /** R6D — eine Kostenzeile löschen: Zeile, offene Gramm-Schuld und A/P-Ausgabe in EINER Buchung. */
  async function kostenzeileEntfernen(lineId: string) {
    if (!id || !order) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('removing a cost line (no revision loaded)'))); return; }
    const req: OrderCostRemoveRequest = { orderId: id, expectedRevision: fassung || undefined, lineId };
    if (!await w.ok('orders.remove_cost', {
      local: () => removeOrderCostOnPrimary(req),
      remote: () => orderCostRemoveBody(req),
    })) return;
    loadOrders(); loadGoldPayables(); loadExpenses();
    setLineRefresh(k => k + 1);
  }

  /** CUSTOM-ORDER Kostenkorrektur — was an der Lieferantenschuld einer Kostenzeile schon beglichen ist (bar + Guthaben). */
  function beglichenVon(l: OrderLine): number {
    if (!l.expenseId) return 0;
    const exp = expenses.find(e => e.id === l.expenseId);
    if (!exp || exp.status === 'CANCELLED') return 0;
    return computeExpenseSettlement(exp.amount, exp.paidAmount || 0, expenseCreditPaid.get(exp.id) || 0, exp.status).settled;
  }

  /** „Change Cost" / Löschen mit Überzahlung: dieselbe Hausfolge am Primary und von PC2 (orders.remove_cost). */
  async function kostenKorrigieren() {
    if (!id || !order || !costEdit) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('changing an order cost (no revision loaded)'))); return; }
    const choice = costEditChoice || undefined;
    if (costEdit.mode === 'change') {
      const neu = Number(costEditAmount);
      if (!(neu > 0)) { w.clear(); alert('Enter the new cost (more than 0). To drop the cost, delete the line.'); return; }
      const req: OrderCostChangeRequest = { orderId: id, expectedRevision: fassung || undefined, lineId: costEdit.line.id, newCost: neu, overpayChoice: choice };
      if (!await w.ok('orders.remove_cost', {
        local: () => changeOrderCostOnPrimary(req),
        remote: () => orderCostChangeBody(req),
      })) return;
    } else {
      const req: OrderCostRemoveRequest = { orderId: id, expectedRevision: fassung || undefined, lineId: costEdit.line.id, overpayChoice: choice };
      if (!await w.ok('orders.remove_cost', {
        local: () => removeOrderCostOnPrimary(req),
        remote: () => orderCostRemoveBody(req),
      })) return;
    }
    setCostEdit(null);
    loadOrders(); loadGoldPayables(); loadExpenses();
    setLineRefresh(k => k + 1);
  }

  // v0.5.0 — Order-Beleg (Quotation) — Bestellbestätigung für den Kunden bei Anlage.
  function handleDownloadOrderReceipt() {
    if (!order) return;
    const itemDesc = `${order.requestedBrand || ''} ${order.requestedModel || ''}`.trim() || 'Custom Order';
    downloadPdf({
      title: `Order Receipt — ${order.orderNumber}`,
      number: order.orderNumber,
      date: orderDateOf(order) || new Date().toISOString().split('T')[0],
      subtitle: 'Order confirmation / quotation',
      customer: customer
        ? { name: customerFullName(customer), company: customer.company, phone: customer.phone }
        : undefined,
      type: 'receipt',
      sections: [
        { title: 'Order', lines: [
          { label: 'Order Number', value: order.orderNumber },
          { label: 'Item', value: itemDesc },
          ...(order.requestedDetails ? [{ label: 'Details', value: order.requestedDetails }] : []),
          ...(order.expectedDelivery ? [{ label: 'Expected Delivery', value: order.expectedDelivery }] : []),
        ]},
        { title: 'Pricing', lines: [
          { label: 'Quoted / Agreed Price (approx.)', value: `${fmt(order.agreedPrice)} BHD`, bold: true },
          { label: 'Deposit Paid', value: `${fmt(totalPaidActive)} BHD` },
          { label: 'Remaining', value: `${fmt(Math.max(0, remaining))} BHD` },
        ]},
      ],
      footer: 'Thank you for your order. The quoted price is approximate and confirmed on the final invoice.',
    });
  }

  function handleDownloadReceipt(p: { id: string; amount: number; paidAt: string; method?: string; reference?: string; note?: string }) {
    if (!order) return;
    // Plan §Print — Item-Beschreibung mit allen Specs (vom verknüpften Produkt oder Order-Attributen).
    const linkedProduct = order.existingProductId ? products.find(pp => pp.id === order.existingProductId) : undefined;
    const itemDesc = linkedProduct
      ? formatProductMultiLine(linkedProduct, categories)
      : (() => {
          const head = `${order.requestedBrand || ''} ${order.requestedModel || ''}`.trim();
          const cat = categories.find(c => c.id === order.categoryId);
          if (!cat) return head;
          const lines: string[] = [head];
          for (const attr of cat.attributes || []) {
            if (attr.key === 'description') continue;
            const v = (order.attributes as Record<string, unknown> | undefined)?.[attr.key];
            if (v === undefined || v === null || v === '') continue;
            const formatted = attr.type === 'boolean' ? (v ? 'Yes' : 'No')
              : Array.isArray(v) ? v.join(', ')
              : attr.unit ? `${v} ${attr.unit}` : String(v);
            lines.push(`${attr.label}: ${formatted}`);
          }
          return lines.join('\n');
        })();
    downloadPdf({
      title: `Payment Receipt \u2014 ${order.orderNumber}`,
      number: `${order.orderNumber}-${p.id.slice(0, 6).toUpperCase()}`,
      date: p.paidAt,
      subtitle: `Receipt for payment on order ${order.orderNumber}`,
      customer: customer ? { name: customerFullName(customer), company: customer.company, phone: customer.phone } : undefined,
      type: 'receipt',
      sections: [
        { title: 'Order', lines: [
          { label: 'Order Number', value: order.orderNumber },
          { label: itemDesc, value: '' },
          ...(order.agreedPrice ? [{ label: 'Agreed Price', value: `${fmt(order.agreedPrice)} BHD` }] : []),
        ]},
        { title: 'Payment', lines: [
          { label: 'Amount Received', value: `${fmt(p.amount)} BHD`, bold: true },
          { label: 'Date', value: p.paidAt },
          ...(p.method ? [{ label: 'Method', value: p.method.replace('_', ' ') }] : []),
          ...(p.reference ? [{ label: 'Reference', value: p.reference }] : []),
          ...(p.note ? [{ label: 'Note', value: p.note }] : []),
        ]},
        { title: 'Balance', lines: [
          { label: 'Total Paid (incl. this)', value: `${fmt(totalPaidActive)} BHD` },
          ...(order.agreedPrice ? [{ label: 'Remaining', value: `${fmt(Math.max(0, order.agreedPrice - totalPaidActive))} BHD` }] : []),
        ]},
      ],
      footer: 'Thank you for your payment.',
    });
  }

  // CENTRAL-UI-PARITY R5E — „Save": die sechs Eingaben des Formulars. Marge und Rest leitet das Haus
  // ab; beim Sonderauftrag zieht es den Preis der Angebotszeile (core/orders/order-edit) — am Primary
  // wie fern, in EINER Klammer.
  async function handleSave() {
    if (!id || !order) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('editing this order (no revision loaded)'))); return; }
    // B1.2/B1.3 — dasselbe Feld wurde inzwischen woanders geändert: nie still überschreiben; und nach der Rückfrage
    // nie den inzwischen veralteten Klick-Stand schreiben.
    if (!(await entwurf.confirmSave(form))) return;
    if (!await w.ok('orders.update', {
      local: () => updateOrderOnPrimary(id, form),
      remote: () => orderEditBody(id, fassung, form),
    })) return;
    loadOrders();
    setEditing(false);
  }

  // CUSTOM-ORDER K4 — die Datumskorrektur: dieselbe Hausfolge am Primary und vom PC2 („orders.update", nur Datumsfelder).
  // Sie ändert Anzeige, Sortierung, Suche und Beleg — keine Buchung.
  async function saveDates() {
    if (!id || !order || !datesEdit) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('correcting the order dates (no revision loaded)'))); return; }
    const input: { orderDate?: string; completedOn?: string } = {};
    if (datesEdit.orderDate && datesEdit.orderDate !== orderDateOf(order)) input.orderDate = datesEdit.orderDate;
    if (datesEdit.completedOn && datesEdit.completedOn !== String(order.actualDelivery || '').slice(0, 10)) input.completedOn = datesEdit.completedOn;
    if (!input.orderDate && !input.completedOn) { setDatesEdit(null); return; }
    if (!await w.ok('orders.update', {
      local: () => updateOrderDatesOnPrimary(id, input),
      remote: () => ({ id, expectedRevision: fassung, ...input }),
    })) return;
    loadOrders();
    setDatesEdit(null);
  }

  /** R4C.2 — eine Anzahlung loeschen. Fassungsbasiert wie jede Geldhandlung am Auftrag. */
  async function anzahlungLoeschen(paymentId: string) {
    if (!id || !order) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('deleting a deposit (no revision loaded)'))); return; }
    if (!await w.ok('orders.delete_payment', {
      local: async () => { await deleteOrderPaymentOnPrimary(paymentId, id); return {}; },
      remote: () => ({ orderId: id, paymentId, expectedRevision: fassung }),
    })) return;
    loadOrders();
    loadPayments(id);
  }

  // R4C — der Statuswechsel ist bestandswirksam (Reservierung, Freigabe) und fassungsbasiert:
  // der Auftrag nennt die Fassung, die dieser Bildschirm gesehen hat.
  async function handleAdvance(status: OrderStatus) {
    if (!id || !order) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('changing the order status (no revision loaded)'))); return; }
    if (!await w.ok('orders.update_status', {
      // CUSTOM-ORDER K1 — am Primary in EINER Klammer: Status, Positionen und die dabei entstehenden Buchungen
      // (Lieferantenschuld, Goldwert) gelingen zusammen oder gar nicht.
      local: () => runOnPrimary(() => {
        const check = watchLedgerPosts('orders.update_status');
        updateStatus(id, status);
        check();
        return {};
      }, () => { loadOrders(); }),
      remote: () => ({ orderId: id, status, expectedRevision: fassung }),
    })) return;
    // Nach dem Erfolg frisch lesen — die naechste Handlung braucht die NEUE Fassung.
    loadOrders();
    setConfirmAdvance(null);
  }

  // Back-to-Back — Order-Position bearbeiten (Produkt/Menge/Preis/Beschreibung).
  // CENTRAL-UI-PARITY R6F — nur die Eingaben des Dialogs; Zeilensumme, Preis, Rest, Marge und ein neuer
  // Artikel entstehen im Haus in EINER Klammer. Der Dialog schliesst nur bei Erfolg.
  async function handleSaveOrderLine(patch: OrderLineEditPatch) {
    if (!id || !order || !editLine) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('editing an order line (no revision loaded)'))); return; }
    const req: OrderLineEditRequest = { orderId: id, lineId: editLine.id, expectedRevision: fassung || undefined, ...patch };
    // Auf dem zweiten Rechner reisen die Fotos eines neuen Artikels vorab in die Zwischenablage.
    let body: Record<string, unknown> | null = null;
    if (w.remote) {
      try { body = await orderLineEditBody(req, stageRecordDataUrls); }
      catch (e) { alert(e instanceof StagingUploadError ? e.message : String(e)); return; }
    }
    if (!await w.ok('orders.update_line', {
      local: () => updateOrderLineOnPrimary(req),
      remote: () => body as Record<string, unknown>,
    })) return;
    loadOrders(); loadProducts();
    setEditLine(null);
    setLineRefresh(k => k + 1);
  }

  // CENTRAL-UI-PARITY R6F — „Cancel Order": nur die Wahl der Maske. Betrag (die NICHT umgewandelten
  // Anzahlungen), Guthaben, Buchung, Gold, Kosten, Lagerstueck und Status rechnet das Haus.
  async function handleCancel(choice: 'refund' | 'credit' | 'forfeit', refundMethod?: 'cash' | 'bank' | 'benefit', note?: string) {
    if (!id || !order) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('cancelling this order (no revision loaded)'))); return; }
    const req: OrderCancelRequest = { orderId: id, expectedRevision: fassung || undefined, choice, refundMethod, note };
    if (!await w.ok('orders.cancel', {
      local: () => cancelOrderOnPrimary(req),
      remote: () => orderCancelBody(req),
    })) return;
    loadOrders(); loadPayments(id); loadGoldPayables(); loadProducts(); loadExpenses();
    setLineRefresh(k => k + 1);
    setConfirmCancel(false);
    // R6F — vorher folgte hier, wenn der Wizard ueber „Delete Order" kam, `deleteOrder`: es loeschte
    // den eben stornierten Auftrag samt Anzahlungen hart und nahm deren Buchungen ein ZWEITES Mal
    // zurueck (Rueckzahlung/Guthaben/Verfall PLUS Umkehr der Anzahlung). Der bezahlte Auftrag bleibt
    // jetzt als stornierter Beleg stehen — genau wie jeder andere Storno.
    setCancelFromDelete(false);
  }

  function handleDelete() {
    if (!id || !order) return;
    if (blockDeleteOnClient()) { setConfirmDelete(false); return; }
    // v0.7.0 — Delete einer paid Order: erst Geld klar machen (Modal).
    // R6F — ein bezahlter Auftrag wird dann storniert, nicht geloescht (siehe handleCancel).
    // Bei totalPaid=0 direkt loeschen wie heute.
    if (totalPaid > 0.005) {
      setConfirmDelete(false);
      w.clear();
      setConfirmCancel(true);  // Cancel-Wizard fuer Geld-Handling.
      setCancelFromDelete(true);
      return;
    }
    // R7A (PP-9) — geliefertes/bewegtes Gold oder eine bezahlte Kostenposition: nicht loeschen, stornieren.
    const blocked = orderDeleteBlocker(id);
    if (blocked) { setConfirmDelete(false); alert(blocked.message); return; }
    deleteOrder(id);
    returnToList();
  }

  // CENTRAL-UI-PARITY R6F — ein Statusknopf einer Position (auch „↺ Undo"): EIN Uebergang; die
  // Lieferanten-A/P einer angekommenen Position bucht das Haus in DERSELBEN Klammer.
  async function zeilenStatus(lineId: string, status: OrderLineStatusTarget) {
    if (!id || !order) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('changing a line status (no revision loaded)'))); return; }
    const req: OrderLineStatusRequest = { orderId: id, lineId, status, expectedRevision: fassung || undefined };
    const r = await w.save('orders.update_line_status', {
      local: () => setOrderLineStatusOnPrimary(req),
      remote: () => orderLineStatusBody(req),
    });
    if (r.kind !== 'ok') { alert(fehlertext(r)); return; }
    loadOrders(); loadExpenses();
    setLineRefresh(k => k + 1);
  }

  // CENTRAL-UI-PARITY R6F — „Bestellt markieren": ein reiner Marker (Status + geplanter Lieferant).
  async function alsBestelltMarkieren() {
    if (!id || !order || !markOrderedLine) return;
    const fassung = order.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('marking a line as ordered (no revision loaded)'))); return; }
    const req: OrderLineOrderedRequest = {
      orderId: id, lineId: markOrderedLine.id, supplierId: markOrderedSupplier || undefined, expectedRevision: fassung || undefined,
    };
    if (!await w.ok('orders.mark_line_ordered', {
      local: () => markOrderLineOrderedOnPrimary(req),
      remote: () => orderLineOrderedBody(req),
    })) return;
    loadOrders();
    setMarkOrderedLine(null);
    setLineRefresh(k => k + 1);
  }

  // Carry-over Logik wird sowohl vom direkten als auch vom Legacy-Pfad benötigt.
  // v0.3.1 — Deposit-Pool = die noch nicht convertierten order_payments. Beim
  // (Teil-)Convert wird hoechstens das Invoice-Total angerechnet (Cap). Ein
  // Ueberschuss (Deposit > diese Invoice) bleibt als frischer order_payments-
  // Eintrag stehen und fliesst beim naechsten Convert auf die naechste Invoice.
  // R5A — die Rechnung dahinter wohnt jetzt in `core/orders/order-payment-carryover`, damit der
  // Fernbefehl DIESELBE benutzen kann. Hier bleibt der Aufruf.

  // B5-B / CUSTOM-ORDER Review — die atomare Umwandlung (prüfen → Artikel → Rechnung → Verknüpfung → Anrechnung) läuft
  // für BEIDE Wege in der Hausfolge `convertOrderToInvoiceInHouse` (eine Klammer; jeder Fehler rollt alles zurück).

  async function handleCreateFinalInvoice() {
    if (!id || !order) return;

    // v0.3.0 — Partielles Invoicing: nur Lines die fertig (ARRIVED/DELIVERED)
    // + customer-facing + noch nicht invoiced sind werden gebillt.
    const billable = getBillableLines(id);
    if (billable.length === 0) {
      alert('Nothing ready to invoice. Mark order items as "Arrived" before creating an invoice.');
      return;
    }

    // v0.6.7 — Guard: Custom-Stuecke duerfen nicht ohne erfasste Kosten gebucht
    // werden. Ohne Kosten (customCostBasis = 0) wuerde der Convert die volle
    // Quoted-Summe als Marge buchen → COGS = 0, Marge falsch, Lager-Wert falsch.
    // Pflicht: erst Labor/Material/Gold ueber „Add Cost" erfassen.
    const hasCustomLine = billable.some(l => l.materialKind === 'custom');
    if (hasCustomLine && customCostBasis <= 0) {
      alert(
        'Custom piece has no costs recorded yet.\n\n' +
        'Please enter the actual costs (labor / material / gold) via "Add Cost" first — ' +
        'otherwise the full quoted amount is booked as margin (COGS = 0).'
      );
      return;
    }

    // v0.6.7 — Auch bei persistierten Lines den VAT-Picker zeigen, damit der
    // User pro Zeile (inkl. Custom-Quote) das Schema noch umstellen kann bevor
    // die Rechnung erzeugt wird. Vorher: stilles 1:1 Durchreichen.
    const allPersisted = billable.every(l => !!l.taxScheme);
    if (allPersisted) {
      setLegacyLine(null);
      setPendingBillable(billable);
      setConvertInvoiceDate(new Date().toISOString().slice(0, 10));
      setConvertSpecialMark(false);
      setShowPersistedVatConfirm(true);
      return;
    }
    // CUSTOM-ORDER Review — der Altweg (Auftrag ohne gespeichertes Schema): EINE Zeile über den vereinbarten Preis. Kein
    // Artikel und keine Order-Änderung vor dem Dialog; Primary und PC2 schicken dieselbe Absicht an die Hausfolge.
    const gross = (order.agreedPrice || 0) > 0 ? (order.agreedPrice || 0) : totalPaidActive;
    if (gross <= 0) { alert('Agreed price required.'); return; }
    const spec = order.customProductSpec || {};
    setLegacyLine({
      label: linkedProduct ? (productDisplayName(linkedProduct) || 'Custom Item') : (spec.name || order.requestedModel || order.requestedBrand || 'Custom Item'),
      scheme: ((linkedProduct?.taxScheme || spec.taxScheme || 'MARGIN') as TaxScheme),
      gross: Math.round(gross * 1000) / 1000,
    });
    setPendingBillable(billable);
    setConvertInvoiceDate(new Date().toISOString().slice(0, 10));
    setConvertSpecialMark(false);
    setShowPersistedVatConfirm(true);
  }

  // Direkter Convert-Pfad: Pro Order-Line wird eine Invoice-Line gebaut, mit
  // der in OrderCreate gewählten Scheme. order_lines.unit_price ist Netto pro Stück
  // (siehe OrderCreate.unitNetFromGross), daher: lineNet = unitPrice × qty,
  // dann vatEngine.calculateNet → vat + gross. Keine Doppelbesteuerung möglich,
  // weil wir nicht erneut auf einen schon-gross-Wert rechnen.
  async function convertWithPersistedSchemes(
    orderLines: OrderLine[],
    specialMark: boolean = false,
    perLineSchemes?: Record<string, TaxScheme>,
    invoiceDate?: string,
    legacyScheme?: TaxScheme,
  ) {
    if (!id || !order) return;

    // R5A — auf einem verbundenen Rechner ist die Umwandlung EINE Buchung: der Primary legt die
    // Rechnung an, verknuepft die Zeilen UND uebertraegt die Anzahlung, alles in derselben
    // Transaktion. Kein Nacheinander mehrerer Befehle — sonst gaebe es den Zustand „Rechnung da,
    // Geld liegt beim Auftrag", und genau der war die Luecke.
    if (w.remote) {
      const fassung = order.revision;
      if (!fassung) { alert(fehlertext(nichtAmClient('converting this order (no revision loaded)'))); return; }
      // CUSTOM-ORDER K2 — der Artikel eines Sonderstücks entsteht jetzt im Haus (SKU, Kategorie, Bilder), auch von PC2.
      const faellig = orderLines.filter(l => l.isCustomerFacing !== false);
      // Was der Mensch in den beiden Dialogen gewaehlt hat, reist mit — das Schema je Zeile, die
      // Nummernart und „abschliessen". Ohne das rechnete der Primary etwas anderes, als die Maske
      // gezeigt hat. Welche Zeilen abgerechnet werden, entscheidet weiterhin der Primary; stimmt
      // seine Menge nicht mit der gezeigten ueberein, lehnt er ab.
      const taxSchemes = Object.fromEntries(faellig.map(l => [
        l.id, (perLineSchemes?.[l.id] as TaxScheme | undefined) || (l.taxScheme as TaxScheme),
      ]));
      const r = await w.save<{ invoiceId?: string }>('orders.convert_to_invoice', {
        local: () => ({}),
        remote: () => ({
          orderId: id, expectedRevision: fassung, ...(legacyScheme ? { legacyScheme } : { taxSchemes }),
          specialMark: specialMark === true, markComplete: markCompleteOnConvert === true,
          ...(invoiceDate ? { invoiceDate } : {}),
        }),
      });
      if (r.kind !== 'ok') return;
      loadOrders(); loadPayments(id);
      if (r.value?.invoiceId) navigate(`/invoices/${r.value.invoiceId}`);
      return;
    }

    // CUSTOM-ORDER K2 — EINE Hausfolge in EINER Klammer (dieselbe wie der Fernbefehl): Artikel des Sonderstücks mit
    // SKU/Kategorie/Bildern, Rechnung zum gewählten Datum, Verknüpfung, „abschließen" und die Anrechnung der Anzahlung.
    // Jeder Fehler rollt alles zurück — keine Rechnung, kein Artikel, keine Anrechnung.
    const billableLines = orderLines.filter(l => l.isCustomerFacing !== false);
    if (billableLines.length === 0) {
      alert('Keine customer-facing Lines zum Invoicen.');
      return;
    }
    let out: OrderConverted;
    try {
      out = await runOnPrimary(() => {
        const check = watchLedgerPosts('orders.convert_to_invoice');
        const r = convertOrderToInvoiceInHouse({
          orderId: id,
          ...(legacyScheme ? { legacyScheme } : { taxSchemes: Object.fromEntries(billableLines.map(l => [l.id, (perLineSchemes?.[l.id] as TaxScheme | undefined) || (l.taxScheme as TaxScheme)])) }),
          specialMark: specialMark === true,
          markComplete: markCompleteOnConvert === true,
          ...(invoiceDate ? { invoiceDate } : {}),
        }, currentBranchId());
        check();
        return r;
      }, () => { loadOrders(); loadInvoices(); loadProducts(); loadPayments(id); });
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
      return;
    }
    navigate(`/invoices/${out.invoiceId}`);
  }

  function renderField(label: string, value: React.ReactNode, editField?: React.ReactNode) {
    return (
      <div className="flex justify-between items-center" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE' }}>
        <span style={{ fontSize: 13, color: '#6B7280' }}>{label}</span>
        {editing && editField ? editField : <span style={{ fontSize: 13, color: '#0F0F10' }}>{value || '\u2014'}</span>}
      </div>
    );
  }

  return (
    <div className="app-content" style={{ background: '#FFFFFF' }}>
      <div style={{ padding: '32px 48px 64px', maxWidth: 1500 }}>
        {/* R4C — der Ausgang jeder Handlung dieser Seite, an einer Stelle. */}
        <WriteError text={w.fehler || entwurf.notice} />

        {/* Header */}
        <div className="flex items-center justify-between" style={{ marginBottom: 32 }}>
          <button onClick={goBack}
            className="flex items-center gap-2 cursor-pointer transition-colors"
            style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 13 }}
            onMouseEnter={e => (e.currentTarget.style.color = '#0F0F10')}
            onMouseLeave={e => (e.currentTarget.style.color = '#6B7280')}
          >
            <ArrowLeft size={16} /> Back
          </button>
          <div className="flex gap-2">
            {editing ? (
              <>
                <Button variant="ghost" onClick={() => { setEditing(false); setForm({ ...order }); }}>Cancel</Button>
                <Button variant="primary" onClick={() => void handleSave()} disabled={w.busy} data-order-save><Save size={14} /> Save</Button>
              </>
            ) : (
              <>
                <Button variant="secondary" onClick={handleDownloadOrderReceipt}>
                  <Download size={14} /> Order Receipt
                </Button>
                {order.status === 'arrived' && customer && (
                  <Button variant="secondary" onClick={() => setShowMessage(true)}>
                    <MessageCircle size={14} /> AI Notify Arrival
                  </Button>
                )}
                {!isCancelled && !isCompleted && perm.canManageOrders && (
                  <Button variant="secondary" onClick={() => setEditing(true)}><Edit3 size={14} /> Edit</Button>
                )}
                <Button variant="ghost" onClick={() => setShowHistory(true)}>History</Button>
                {!isCancelled && !isCompleted && perm.canManageOrders && (
                  <Button variant="danger" onClick={() => { w.clear(); setCancelFromDelete(false); setConfirmCancel(true); }} data-order-cancel-open><XCircle size={14} /> Cancel Order</Button>
                )}
              </>
            )}
          </div>
        </div>

        {/* Hero */}
        <div className="animate-fade-in" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 32, marginBottom: 40 }}>
          {/* Icon / Order Visual */}
          <div className="rounded-xl flex items-center justify-center"
            style={{ height: 400, background: '#F2F7FA', border: '1px solid #E5E9EE' }}>
            <ShoppingBag size={64} strokeWidth={0.8} style={{ color: '#6B7280' }} />
          </div>

          {/* Key Info */}
          <div>
            <span className="font-mono" style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 8 }}>{order.orderNumber}</span>
            <span className="text-overline">{order.requestedBrand}</span>
            <h1 className="font-display" style={{ fontSize: 32, color: '#0F0F10', marginTop: 4, lineHeight: 1.2 }}>
              {order.requestedModel}
            </h1>
            {order.requestedReference && (
              <span className="font-mono" style={{ fontSize: 13, color: '#4B5563', display: 'block', marginTop: 8 }}>{order.requestedReference}</span>
            )}
            {order.requestedDetails && (
              <p style={{ fontSize: 13, color: '#6B7280', marginTop: 8, lineHeight: 1.6 }}>{order.requestedDetails}</p>
            )}

            <div className="flex items-center gap-4" style={{ marginTop: 12, flexWrap: 'wrap' }}>
              <StatusDot status={order.status} />
              {/* Kategorie-Badge wenn vorhanden */}
              {(() => {
                const cat = categories.find(c => c.id === order.categoryId);
                if (!cat) return null;
                return (
                  <span style={{
                    fontSize: 11, padding: '3px 12px', borderRadius: 999,
                    background: cat.color + '15', color: cat.color, border: `1px solid ${cat.color}30`,
                  }}>{cat.name}</span>
                );
              })()}
              {order.condition && (
                <span style={{ fontSize: 11, padding: '3px 10px', borderRadius: 999, background: 'rgba(15,15,16,0.06)', color: '#0F0F10', border: '1px solid #D5D9DE' }}>
                  {order.condition}
                </span>
              )}
              {order.existingProductId && (
                <span style={{ fontSize: 11, padding: '3px 10px', borderRadius: 999, background: 'rgba(126,170,110,0.1)', color: '#5A8552', border: '1px solid rgba(126,170,110,0.3)' }}>
                  Existing Item
                </span>
              )}
            </div>

            {/* Kategorie-Attribute strukturiert anzeigen */}
            {order.categoryId && order.attributes && Object.keys(order.attributes).length > 0 && (() => {
              const cat = categories.find(c => c.id === order.categoryId);
              if (!cat) return null;
              const attrs = order.attributes as Record<string, string | number | boolean | string[]>;
              const visible = cat.attributes.filter(a => attrs[a.key] !== undefined && attrs[a.key] !== '' && attrs[a.key] !== null);
              if (visible.length === 0) return null;
              return (
                <div style={{ marginTop: 16, padding: '12px 14px', background: '#FFFFFF', borderRadius: 8, border: '1px solid #E5E9EE' }}>
                  <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>{cat.name.toUpperCase()} DETAILS</span>
                  {visible.map(attr => {
                    const val = attrs[attr.key];
                    const display = typeof val === 'boolean' ? (val ? 'Yes' : 'No')
                      : Array.isArray(val) ? val.join(', ')
                      : String(val);
                    return (
                      <div key={attr.key} className="flex justify-between" style={{ padding: '4px 0', fontSize: 12 }}>
                        <span style={{ color: '#6B7280' }}>{attr.label}</span>
                        <span style={{ color: '#0F0F10' }}>{display}{attr.unit ? ` ${attr.unit}` : ''}</span>
                      </div>
                    );
                  })}
                </div>
              );
            })()}

            {customer && (
              <div style={{ marginTop: 16, padding: '12px 14px', background: '#FFFFFF', borderRadius: 8, border: '1px solid #E5E9EE' }}>
                <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 4 }}>Customer</span>
                <span style={{ fontSize: 14, color: '#0F0F10' }}>{customerFullName(customer)}</span>
                {customer.company && (
                  <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginTop: 2 }}>{customer.company}</span>
                )}
                {/* CUSTOM-ORDER Owner-Regel — nach der Umwandlung: den Kunden über die Rechnungskorrektur wechseln (Order,
                    Anzahlungen und Rechnung ziehen gemeinsam um) oder den Namen in den Stammdaten korrigieren. */}
                {order.invoiceId && perm.canManageOrders && (
                  <div className="flex gap-3" style={{ marginTop: 8 }}>
                    <button type="button" data-order-change-client className="cursor-pointer"
                      onClick={() => navigate(`/invoices/${order.invoiceId}/edit`)}
                      style={{ fontSize: 12, color: '#0F0F10', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>
                      Change client
                    </button>
                    <button type="button" data-order-edit-client className="cursor-pointer"
                      onClick={() => navigate(`/clients/${customer.id}`)}
                      style={{ fontSize: 12, color: '#6B7280', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>
                      Correct client name
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Pricing Summary */}
            <div style={{ marginTop: 28, borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
              {billing ? (
                <>
                  <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                    <span className="text-overline">INVOICE TOTAL</span>
                    <span className="font-display" data-order-invoice-total style={{ fontSize: 26, color: '#0F0F10' }}><Bhd v={billing.total}/> BHD</span>
                  </div>
                  <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                    <span className="text-overline">AGREED PRICE (ORIGINAL)</span>
                    <span className="font-mono" data-order-agreed style={{ fontSize: 14, color: '#6B7280' }}><Bhd v={order.agreedPrice}/> BHD</span>
                  </div>
                </>
              ) : (
                <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                  <span className="text-overline">AGREED PRICE</span>
                  <span className="font-display" style={{ fontSize: 26, color: '#0F0F10' }}><Bhd v={order.agreedPrice}/> BHD</span>
                </div>
              )}
              <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                <span className="text-overline">TOTAL PAID</span>
                <span className="font-display" data-order-paid style={{ fontSize: 20, color: shownPaidUp ? '#7EAA6E' : '#AA956E' }}>
                  <Bhd v={shownPaid}/> BHD
                </span>
              </div>
              <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                <span className="text-overline">REMAINING</span>
                <span className="font-mono" data-order-remaining style={{ fontSize: 16, color: shownRemaining <= 0.005 ? '#7EAA6E' : '#4B5563' }}><Bhd v={shownRemaining}/> BHD</span>
              </div>
              {billing && (
                <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                  <span className="text-overline">PAYMENT</span>
                  <span data-order-pay-status style={{ fontSize: 12, color: shownPaidUp ? '#16A34A' : '#4B5563' }}>
                    {billing.status === 'PAID' ? 'Paid' : billing.status === 'PARTIALLY_PAID' ? 'Partially Paid' : 'Unpaid'} · on invoice {billing.invoices.map((i) => i.invoiceNumber).join(', ')}
                  </span>
                </div>
              )}
            </div>

            {/* Status Advance */}
            {nextStatus && !isCancelled && !editing && perm.canManageOrders && (
              <div style={{ marginTop: 20 }}>
                <Button variant="primary" onClick={() => setConfirmAdvance(nextStatus)} fullWidth>
                  Advance to {statusLabel(nextStatus)}
                </Button>
              </div>
            )}
          </div>
        </div>

        {/* Edit-Item-Card — Kategorie + Brand/Name + dynamische Attribute (nur im Edit) */}
        {editing && (
          <div style={{ marginBottom: 24 }}>
            <Card>
              <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>ITEM &amp; CATEGORY</span>

              {/* Category-Selector */}
              <div style={{ marginTop: 12 }}>
                <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>CATEGORY</span>
                <div className="flex flex-wrap gap-2">
                  {categories.map(cat => {
                    const active = form.categoryId === cat.id;
                    return (
                      <button key={cat.id} type="button" onClick={() => setForm({
                        ...form,
                        categoryId: cat.id,
                        condition: active ? form.condition : (cat.conditionOptions?.[0] || ''),
                        attributes: active ? form.attributes : {},
                      })}
                        className="cursor-pointer rounded-lg"
                        style={{
                          padding: '8px 14px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 6,
                          border: `1px solid ${active ? cat.color : '#D5D9DE'}`,
                          color: active ? cat.color : '#6B7280',
                          background: active ? cat.color + '08' : 'transparent',
                        }}>
                        <span className="rounded-full" style={{ width: 6, height: 6, background: cat.color }} />
                        {cat.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 16 }}>
                <Input required label="BRAND" value={form.requestedBrand || ''}
                  onChange={e => setForm({ ...form, requestedBrand: e.target.value })} />
                <Input required label="NAME / MODEL" value={form.requestedModel || ''}
                  onChange={e => setForm({ ...form, requestedModel: e.target.value })} />
              </div>
              <div style={{ marginTop: 12 }}>
                <Input label="REFERENCE / SKU" value={form.requestedReference || ''}
                  onChange={e => setForm({ ...form, requestedReference: e.target.value })} />
              </div>

              {/* Dynamic Category Attributes */}
              {(() => {
                const cat = categories.find(c => c.id === form.categoryId);
                if (!cat || cat.attributes.length === 0) return null;
                const attrs = (form.attributes || {}) as Record<string, string | number | boolean | string[]>;
                function setAttr(k: string, v: string | number | boolean | string[]) {
                  setForm({ ...form, attributes: { ...attrs, [k]: v } });
                }
                return (
                  <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid #E5E9EE' }}>
                    <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>{cat.name.toUpperCase()} DETAILS</span>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 8 }}>
                      {cat.attributes.map(attr => {
                        if (attr.type === 'select' && attr.options) {
                          return (
                            <div key={attr.key}>
                              <span className="text-overline" style={{ marginBottom: 6 }}>{attr.label.toUpperCase()}</span>
                              <div className="flex flex-wrap gap-1" style={{ marginTop: 6 }}>
                                {optionsWithStored(attr.options, attrs[attr.key]).map(opt => (
                                  <button key={opt} type="button" onClick={() => setAttr(attr.key, opt)}
                                    className="cursor-pointer"
                                    style={{
                                      padding: '4px 10px', fontSize: 11, borderRadius: 999,
                                      border: `1px solid ${attrs[attr.key] === opt ? '#0F0F10' : '#D5D9DE'}`,
                                      color: attrs[attr.key] === opt ? '#0F0F10' : '#6B7280',
                                      background: attrs[attr.key] === opt ? 'rgba(15,15,16,0.06)' : 'transparent',
                                    }}>{opt}</button>
                                ))}
                              </div>
                            </div>
                          );
                        }
                        if (attr.type === 'boolean') {
                          return (
                            <div key={attr.key}>
                              <span className="text-overline" style={{ marginBottom: 6 }}>{attr.label.toUpperCase()}</span>
                              <div className="flex gap-2" style={{ marginTop: 6 }}>
                                {[true, false].map(v => (
                                  <button key={String(v)} type="button" onClick={() => setAttr(attr.key, v)}
                                    className="cursor-pointer rounded"
                                    style={{ padding: '6px 14px', fontSize: 12,
                                      border: `1px solid ${attrs[attr.key] === v ? '#0F0F10' : '#D5D9DE'}`,
                                      color: attrs[attr.key] === v ? '#0F0F10' : '#6B7280',
                                      background: attrs[attr.key] === v ? 'rgba(15,15,16,0.06)' : 'transparent',
                                    }}>{v ? 'Yes' : 'No'}</button>
                                ))}
                              </div>
                            </div>
                          );
                        }
                        return (
                          <Input key={attr.key}
                            label={attr.label.toUpperCase() + (attr.unit ? ` (${attr.unit})` : '')}
                            type={attr.type === 'number' ? 'number' : 'text'}
                            value={String(attrs[attr.key] || '')}
                            onChange={e => setAttr(attr.key, attr.type === 'number' ? Number(e.target.value) : e.target.value)} />
                        );
                      })}
                    </div>
                    {cat.conditionOptions.length > 0 && (
                      <div style={{ marginTop: 14 }}>
                        <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>CONDITION</span>
                        <div className="flex flex-wrap gap-2" style={{ marginTop: 6 }}>
                          {cat.conditionOptions.map(c => (
                            <button key={c} type="button" onClick={() => setForm({ ...form, condition: c })}
                              className="cursor-pointer rounded"
                              style={{ padding: '7px 14px', fontSize: 12,
                                border: `1px solid ${form.condition === c ? '#0F0F10' : '#D5D9DE'}`,
                                color: form.condition === c ? '#0F0F10' : '#6B7280',
                                background: form.condition === c ? 'rgba(15,15,16,0.06)' : 'transparent',
                              }}>{c}</button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
            </Card>
          </div>
        )}

        {/* Details Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>
          {/* Sourcing Card */}
          <Card>
            <span className="text-overline" style={{ marginBottom: 16 }}>SOURCING</span>
            <div style={{ marginTop: 16 }}>
              {editing ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <Input label="SUPPLIER NAME" value={form.supplierName || ''} onChange={e => setForm({ ...form, supplierName: e.target.value })} />
                  <Input label="SUPPLIER PRICE (BHD)" type="number" value={form.supplierPrice ?? ''} onChange={e => setForm({ ...form, supplierPrice: Number(e.target.value) || undefined })} />
                  <div>
                    <Input required label={quoteLine ? 'QUOTED PRICE (BHD)' : 'AGREED PRICE (BHD)'} type="number"
                      value={form.agreedPrice ?? ''}
                      onChange={e => setForm({ ...form, agreedPrice: Number(e.target.value) || undefined })}
                      disabled={!!quoteLine?.invoiceId} />
                    {quoteLine?.invoiceId && (
                      <span style={{ fontSize: 11, color: '#9CA3AF', marginTop: 4, display: 'block' }}>
                        Already in an invoice — price only editable after cancelling the invoice.
                      </span>
                    )}
                  </div>
                  <Input label="DEPOSIT AMOUNT (BHD)" type="number" value={form.depositAmount ?? ''} onChange={e => setForm({ ...form, depositAmount: Number(e.target.value) || 0 })} />
                </div>
              ) : (
                <>
                  {renderField('Supplier', order.supplierName)}
                  {renderField('Supplier Price', order.supplierPrice !== undefined ? `${fmt(order.supplierPrice)} BHD` : undefined)}
                  {renderField('Expected Margin', order.expectedMargin !== undefined
                    ? <span className="font-mono" style={{ color: (order.expectedMargin || 0) >= 0 ? '#7EAA6E' : '#AA6E6E' }}><Bhd v={order.expectedMargin}/> BHD</span>
                    : undefined)}
                </>
              )}
            </div>
          </Card>

          {/* Delivery & Details Card */}
          <Card>
            <span className="text-overline" style={{ marginBottom: 16 }}>DELIVERY & DETAILS</span>
            <div style={{ marginTop: 16 }}>
              {editing ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {/* ORDER-DATE — das Datum des Auftrags ist korrigierbar; Zahlungen behalten ihr eigenes Datum. */}
                  <div data-order-date-edit>
                    <Input label="ORDER DATE" type="date" value={form.orderDate || orderDateOf(order)} max={latestBusinessDate()}
                      onChange={e => setForm({ ...form, orderDate: e.target.value || undefined })} />
                  </div>
                  <Input label="EXPECTED DELIVERY" type="date" value={form.expectedDelivery || ''} onChange={e => setForm({ ...form, expectedDelivery: e.target.value })} />
                  <div>
                    <span className="text-overline" style={{ marginBottom: 6 }}>NOTES</span>
                    <textarea
                      value={form.notes || ''}
                      onChange={e => setForm({ ...form, notes: e.target.value })}
                      className="w-full outline-none transition-colors duration-300"
                      rows={3}
                      style={{ background: 'transparent', borderBottom: '1px solid #D5D9DE', padding: '8px 0', fontSize: 14, color: '#0F0F10', resize: 'vertical', marginTop: 6 }}
                    />
                  </div>
                </div>
              ) : (
                <>
                  {renderField('Order Date', orderDateOf(order))}
                  {renderField('Expected Delivery', order.expectedDelivery)}
                  {renderField('Actual Delivery', order.actualDelivery)}
                  {renderField('Deposit Date', order.depositDate)}
                  {/* CUSTOM-ORDER K4 — nach „Completed": nur Auftragsdatum und Fertigstellung korrigierbar. */}
                  {isCompleted && perm.canManageOrders && !datesEdit && (
                    <button type="button" data-order-dates-edit
                      onClick={() => setDatesEdit({ orderDate: orderDateOf(order), completedOn: String(order.actualDelivery || '').slice(0, 10) })}
                      className="cursor-pointer"
                      style={{ fontSize: 12, color: '#0F0F10', textDecoration: 'underline', background: 'none', border: 'none', padding: 0, margin: '6px 0 10px' }}>
                      Correct dates
                    </button>
                  )}
                  {datesEdit && (
                    <div data-order-dates-form style={{ display: 'flex', flexDirection: 'column', gap: 10, margin: '8px 0 14px', padding: 12, border: '1px solid #E5E9EE', borderRadius: 6 }}>
                      <Input label="ORDER DATE" type="date" data-order-dates-order value={datesEdit.orderDate} max={latestBusinessDate()}
                        onChange={e => setDatesEdit({ ...datesEdit, orderDate: e.target.value })} />
                      <Input label="COMPLETED ON" type="date" data-order-dates-completed value={datesEdit.completedOn} max={latestBusinessDate()}
                        onChange={e => setDatesEdit({ ...datesEdit, completedOn: e.target.value })} />
                      <p style={{ fontSize: 11, color: '#6B7280', margin: 0 }}>
                        Changes display, sorting, search and the receipt. Bookings (costs, gold, deposit, card fee) keep their own dates.
                      </p>
                      <div className="flex gap-2 justify-end">
                        <Button variant="ghost" onClick={() => setDatesEdit(null)}>Cancel</Button>
                        <Button variant="primary" data-order-dates-save disabled={w.busy} onClick={() => { void saveDates(); }}>Save dates</Button>
                      </div>
                    </div>
                  )}
                  {renderField('Created', order.createdAt?.split('T')[0])}
                  {renderField('Updated', order.updatedAt?.split('T')[0])}
                  {order.notes && (
                    <div style={{ marginTop: 16 }}>
                      <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Notes</span>
                      <p style={{ fontSize: 13, color: '#4B5563', lineHeight: 1.6 }}>{order.notes}</p>
                    </div>
                  )}
                </>
              )}
            </div>

            {editing && perm.canDeleteOrders && (
              <div className="flex gap-2" style={{ marginTop: 20 }}>
                <Button variant="danger" {...primaryOnlyDeleteProps()} onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={14} /> Delete Order
                </Button>
              </div>
            )}
          </Card>
        </div>

        {/* v0.3.0 — Order Items Grid mit Per-Line Fulfillment-Status (nur kundenseitige Lines) */}
        {!editing && customerLines.length > 0 && (
          <div style={{ marginTop: 24 }}>
            <Card>
              <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
                <span className="text-overline">ORDER ITEMS ({customerLines.length})</span>
                <div className="flex items-center gap-3">
                  {!isCancelled && perm.canManageOrders && sourceCandidates.length > 0 && (
                    <Button variant="secondary" onClick={() => setSourceModalOpen(true)}>
                      <Plus size={14} /> Wareneingang erfassen
                    </Button>
                  )}
                  {(() => {
                    const active = customerLines.filter(l => l.status !== 'CANCELLED');
                    const ready = active.filter(l => l.status === 'ARRIVED' || l.status === 'DELIVERED').length;
                    return (
                      <span style={{ fontSize: 11, color: '#6B7280' }}>
                        {ready} / {active.length} ready
                      </span>
                    );
                  })()}
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '0.6fr 1.7fr 0.5fr 0.6fr 1.3fr 1.2fr', gap: 10, fontSize: 12 }}>
                <span className="text-overline">KIND</span>
                <span className="text-overline">DESCRIPTION</span>
                <span className="text-overline" style={{ textAlign: 'right' }}>TOTAL</span>
                <span className="text-overline">INVOICE</span>
                <span className="text-overline">FULFILLMENT</span>
                <span className="text-overline">ACTIONS</span>
                {customerLines.map(l => {
                  const km = COST_KIND_META[l.materialKind || 'product'] || COST_KIND_META.product;
                  const costOnly = l.isCustomerFacing === false;
                  const cancelled = l.status === 'CANCELLED';
                  const dim = costOnly || cancelled;
                  const statusColors: Record<string, string> = {
                    PENDING: '#6B7280', ARRIVED: '#D97706', DELIVERED: '#16A34A', CANCELLED: '#DC2626',
                  };
                  return (
                    <div key={l.id} style={{ display: 'contents' }}>
                      <span style={{ fontSize: 12, padding: '10px 0', borderTop: '1px solid #E5E9EE', opacity: dim ? 0.5 : 1 }}>
                        {km.icon} {km.label}
                      </span>
                      <span style={{ fontSize: 13, color: '#0F0F10', padding: '10px 0', borderTop: '1px solid #E5E9EE',
                                     opacity: dim ? 0.5 : 1, textDecoration: cancelled ? 'line-through' : 'none' }}>
                        {l.description || '—'}
                        {costOnly && <span style={{ fontSize: 10, color: '#9CA3AF', marginLeft: 6 }}>(internal cost)</span>}
                      </span>
                      <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10', textAlign: 'right',
                                     padding: '10px 0', borderTop: '1px solid #E5E9EE', opacity: dim ? 0.5 : 1 }}>
                        {costOnly ? '—' : <Bhd v={l.lineTotal || 0}/>}
                      </span>
                      <span style={{ fontSize: 11, padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                        {l.invoiceId
                          ? <span style={{ color: '#3D7FFF', cursor: 'pointer', textDecoration: 'underline' }}
                              onClick={() => navigate(`/invoices/${l.invoiceId}`)}>invoiced</span>
                          : <span style={{ color: '#9CA3AF' }}>—</span>}
                      </span>
                      <div data-order-line={l.id} style={{ padding: '7px 0', borderTop: '1px solid #E5E9EE', display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {cancelled ? (
                          <span style={{ fontSize: 11, color: '#DC2626' }}>cancelled</span>
                        ) : l.status === 'ORDERED' ? (
                          // v0.6.8 — Bei ORDERED keine ARRIVED/DELIVERED-Buttons:
                          // der Statuswechsel laeuft ueber „Wareneingang erfassen"
                          // (echter Purchase). Nur ein Undo zurueck auf PENDING.
                          <>
                            <span style={{ fontSize: 10, padding: '3px 7px', borderRadius: 4,
                              background: 'rgba(217,119,6,0.1)', color: '#D97706', border: '1px solid rgba(217,119,6,0.3)' }}>
                              ORDERED
                            </span>
                            <span style={{ fontSize: 10, color: '#9CA3AF', alignSelf: 'center' }}>
                              → Wareneingang erfassen
                            </span>
                            <button type="button"
                              onClick={() => { void zeilenStatus(l.id, 'PENDING'); }}
                              disabled={w.busy}
                              data-order-line-status="PENDING" data-order-line-undo
                              style={{ fontSize: 10, padding: '3px 7px', borderRadius: 4, cursor: 'pointer',
                                border: '1px solid #D5D9DE', color: '#6B7280', background: 'transparent' }}
                              title="Bestellung beim Supplier zuruecknehmen — zurueck auf PENDING">↺ Undo</button>
                          </>
                        ) : (<>
                          {(['PENDING', 'ARRIVED', 'DELIVERED'] as const).map(st => (
                            <button
                              key={st}
                              type="button"
                              disabled={w.busy}
                              data-order-line-status={st}
                              onClick={() => {
                                if (l.status === st) return;
                                void zeilenStatus(l.id, st);
                              }}
                              style={{
                                fontSize: 10, padding: '3px 7px', borderRadius: 4, cursor: 'pointer',
                                border: `1px solid ${l.status === st ? statusColors[st] : '#D5D9DE'}`,
                                color: l.status === st ? '#FFFFFF' : '#6B7280',
                                background: l.status === st ? statusColors[st] : 'transparent',
                              }}
                            >{st}</button>
                          ))}
                        </>)}
                      </div>
                      <div style={{ padding: '7px 0', borderTop: '1px solid #E5E9EE', display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                        {!cancelled && !l.invoiceId && !isCancelled && perm.canManageOrders && (
                          <button type="button" onClick={() => { w.clear(); setEditLine(l); }}
                            data-order-line-edit
                            className="cursor-pointer flex items-center gap-1"
                            style={{ fontSize: 10, padding: '3px 7px', borderRadius: 4, border: '1px solid #D5D9DE', color: '#6B7280', background: 'transparent' }}
                            title="Position bearbeiten">
                            <Edit3 size={11} /> Edit
                          </button>
                        )}
                        {!cancelled && !l.invoiceId && !isCancelled && perm.canManageOrders
                          && l.status === 'PENDING' && !l.materialKind && !sourcedMap.has(l.id) && (() => {
                            const lp = l.productId ? products.find(p => p.id === l.productId) : undefined;
                            const stockQty = lp?.quantity ?? 0;
                            const noStock = !lp || stockQty <= 0;
                            // v0.6.9 — Produkt schon auf Lager: kein Bestell-Aufruf,
                            // stattdessen ein gruenes Auf-Lager-Badge. Bestellung ist
                            // optional und kann via Edit/Markieren manuell ausgeloest
                            // werden, wird aber UI-seitig nicht aktiv vorgeschlagen.
                            if (!noStock) {
                              return (
                                <span title={`Direkt aus dem Lager lieferbar (${stockQty} verfuegbar)`}
                                  style={{ fontSize: 10, padding: '3px 8px', borderRadius: 4,
                                    background: 'rgba(22,163,74,0.10)', color: '#16A34A',
                                    border: '1px solid rgba(22,163,74,0.35)' }}>
                                  ✓ Auf Lager · {stockQty} Stk
                                </span>
                              );
                            }
                            return (
                              <button type="button"
                                onClick={() => { w.clear(); setMarkOrderedLine(l); setMarkOrderedSupplier(l.orderedSupplierId || ''); }}
                                data-order-line-mark-ordered
                                className="cursor-pointer pulse-orange"
                                style={{ fontSize: 10, padding: '3px 7px', borderRadius: 4,
                                  border: '1px solid #D97706',
                                  color: '#FFFFFF',
                                  background: '#D97706' }}
                                title="Kein Bestand — beim Supplier bestellen">
                                ⚠ Beim Supplier bestellen
                              </button>
                            );
                          })()}
                        {sourcedMap.has(l.id) && (
                          <button type="button"
                            onClick={() => navigate(`/purchases/${sourcedMap.get(l.id)!.purchaseId}`)}
                            className="cursor-pointer"
                            style={{ fontSize: 10, padding: '3px 7px', borderRadius: 4,
                              border: '1px solid rgba(22,163,74,0.4)', color: '#16A34A', background: 'rgba(22,163,74,0.08)' }}
                            title="Zum verknuepften Purchase">
                            Sourced · {sourcedMap.get(l.id)!.purchaseNumber}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {/* v0.3.0 — Partielles Convert */}
              {!isCancelled && (() => {
                const billable = id ? getBillableLines(id) : [];
                // Noch offene customer-facing Lines (PENDING, nicht invoiced) —
                // wenn vorhanden, kann man fuers Kombinieren in EINE Invoice warten.
                const pending = customerLines.filter(l =>
                  !l.invoiceId && l.status === 'PENDING'
                ).length;
                return (
                  <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
                    {/* Combine-vs-Partial Entscheidungshilfe */}
                    {billable.length > 0 && pending > 0 && (
                      <div style={{
                        marginBottom: 10, padding: '8px 12px', borderRadius: 6, fontSize: 12,
                        background: 'rgba(217,119,6,0.06)', border: '1px solid rgba(217,119,6,0.3)',
                        color: '#92400E',
                      }}>
                        {pending} Item(s) noch nicht fertig (PENDING).
                        {' '}Fuer EINE kombinierte Invoice warten bis alles „Arrived" ist —
                        oder die {billable.length} fertigen jetzt als Teil-Invoice converten.
                      </div>
                    )}
                    {billable.length > 0 && pending === 0 && (
                      <div style={{
                        marginBottom: 10, padding: '8px 12px', borderRadius: 6, fontSize: 12,
                        background: 'rgba(22,163,74,0.06)', border: '1px solid rgba(22,163,74,0.3)',
                        color: '#16A34A',
                      }}>
                        ✓ Alle Items fertig — Convert erzeugt EINE kombinierte Invoice fuer alle {billable.length}.
                      </div>
                    )}
                    {billable.length > 0 && (
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, fontSize: 13, color: '#4B5563', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={markCompleteOnConvert}
                          onChange={e => setMarkCompleteOnConvert(e.target.checked)}
                        />
                        Auftrag mit dieser Rechnung als abgeschlossen markieren
                      </label>
                    )}
                    <div className="flex items-center justify-between">
                      <span style={{ fontSize: 12, color: '#6B7280' }}>
                        {billable.length > 0
                          ? `${billable.length} item(s) bereit zum Invoicen${pending > 0 ? ` · ${pending} noch PENDING` : ''}`
                          : 'Keine fertigen Items zum Invoicen — markiere Items als „Arrived".'}
                      </span>
                      <Button
                        variant="primary"
                        onClick={handleCreateFinalInvoice}
                        disabled={billable.length === 0}
                      >
                        Convert ready items ({billable.length})
                      </Button>
                    </div>
                  </div>
                );
              })()}
            </Card>
          </div>
        )}

        {/* v0.5.0 — Costs / Materials — Kosten nachträglich erfassen (Quote-first „cost-later") */}
        {!editing && (order.type === 'custom' || order.type === 'mixed' || costLines.length > 0) && (
          <div style={{ marginTop: 24 }}>
            <Card>
              <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
                <span className="text-overline">COSTS / MATERIALS ({costLines.length})</span>
                {!isCancelled && perm.canManageOrders && (
                  <Button variant="secondary" onClick={() => setShowAddCost(true)} data-order-add-cost-open>
                    <Plus size={14} /> Add Cost
                  </Button>
                )}
              </div>
              {costLines.length === 0 ? (
                <p style={{ fontSize: 13, color: '#6B7280', padding: '8px 0' }}>
                  Noch keine Kosten erfasst. Trag Labor-, Diamond- &amp; Material-Kosten ein, sobald das Stück fertig
                  ist — die A/P-Schuld an den Supplier wird dabei automatisch gebucht.
                </p>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: '0.7fr 1.2fr 1.5fr 0.8fr 0.9fr 0.9fr 64px', gap: 10, fontSize: 12 }}>
                  <span className="text-overline">KIND</span>
                  <span className="text-overline">SUPPLIER</span>
                  <span className="text-overline">DESCRIPTION</span>
                  <span className="text-overline" style={{ textAlign: 'right' }}>COST/CT</span>
                  <span className="text-overline" style={{ textAlign: 'right' }}>COST</span>
                  <span className="text-overline">A/P</span>
                  <span />
                  {costLines.map(l => {
                    const km = COST_KIND_META[l.materialKind || 'labor'] || COST_KIND_META.product;
                    const supName = l.materialDetails?.supplierName
                      || (l.supplierId ? suppliers.find(s => s.id === l.supplierId)?.name : undefined);
                    const totalCt = (l.materialDetails?.ct || 0) * (l.materialDetails?.qty || 0);
                    const perCt = (l.materialKind === 'diamond' || l.materialKind === 'stone') && totalCt > 0
                      ? (l.costAmount || 0) / totalCt : 0;
                    // v0.6.x — Goldschmied-Gold: Kostenzeile traegt absichtlich KEINEN
                    // supplierId (die Schuld lebt als Gramm-Verbindlichkeit). Nicht als
                    // "own cost" anzeigen — das ist eine Gold-Schuld an den Goldschmied.
                    const isGoldDebt = l.materialKind === 'gold' && !l.supplierId
                      && (l.materialDetails?.weightGrams || 0) > 0 && !!l.materialDetails?.supplierName;
                    return (
                      <div key={l.id} style={{ display: 'contents' }}>
                        <span style={{ fontSize: 12, padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>{km.icon} {km.label}</span>
                        <span style={{ fontSize: 12, color: supName ? '#0F0F10' : '#9CA3AF', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          {supName || '— own cost'}
                        </span>
                        <span style={{ fontSize: 13, color: '#0F0F10', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>{l.description || '—'}</span>
                        <span className="font-mono" style={{ fontSize: 12, color: '#6B7280', textAlign: 'right', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          {perCt > 0 ? <Bhd v={perCt}/> : '—'}
                        </span>
                        <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10', textAlign: 'right', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          <Bhd v={l.costAmount || 0}/>
                        </span>
                        <span style={{ fontSize: 11, padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          {(() => {
                            // v0.7.7 — A/P-Chip mit Live-Status aus expenses + Klick-zum-Zahlen.
                            // OrderLine.paymentStatus existiert nicht im Type (anders als RepairLine),
                            // daher hier zur Render-Zeit aus expenses.find() ableiten.
                            if (isGoldDebt) {
                              return <span style={{ color: '#7E5BEF' }} title="Goldschmied-Gold — Gramm-Schuld, siehe Gold-Verbindlichkeiten unten">Gold-Schuld</span>;
                            }
                            if (!l.supplierId) {
                              return <span style={{ color: '#9CA3AF' }}>own cost</span>;
                            }
                            if (!l.expenseId) {
                              return <span style={{ color: '#D97706' }}>pending</span>;
                            }
                            const exp = expenses.find(e => e.id === l.expenseId);
                            const settlement = exp
                              ? computeExpenseSettlement(exp.amount, exp.paidAmount || 0, expenseCreditPaid.get(exp.id) || 0, exp.status)
                              : null;
                            if (settlement && settlement.status === 'PAID') {
                              return <span style={{ color: '#16A34A' }} title="Supplier expense fully paid">✓ Paid</span>;
                            }
                            const isPartial = !!settlement && settlement.settled > 0;
                            return (
                              <button
                                onClick={() => setPayExpenseId(l.expenseId!)}
                                className="cursor-pointer"
                                style={{
                                  background: isPartial ? 'rgba(217,119,6,0.08)' : 'rgba(15,15,16,0.04)',
                                  border: `1px solid ${isPartial ? 'rgba(217,119,6,0.4)' : '#D5D9DE'}`,
                                  color: isPartial ? '#D97706' : '#0F0F10',
                                  fontSize: 11, padding: '3px 10px', borderRadius: 4,
                                }}
                                title="Click to record payment for this supplier expense">
                                {isPartial ? 'Partial · Pay' : 'Unpaid · Pay'}
                              </button>
                            );
                          })()}
                        </span>
                        {!isCancelled && perm.canManageOrders ? (
                          <span className="flex items-center justify-end gap-2" style={{ borderTop: '1px solid #E5E9EE', padding: '10px 0' }}>
                            {!isGoldDebt && (
                              <button
                                data-order-cost-edit={l.id}
                                disabled={w.busy}
                                onClick={() => { w.clear(); setCostEditAmount(String(l.costAmount || 0)); setCostEditChoice(''); setCostEdit({ line: l, mode: 'change' }); }}
                                className="cursor-pointer"
                                style={{ background: 'none', border: 'none', color: '#4B5563', padding: 0 }}
                                title="Change cost">
                                <Edit3 size={14} />
                              </button>
                            )}
                            <button
                              data-order-cost-remove={l.id}
                              disabled={w.busy}
                              onClick={async () => {
                                // Schon (teil-)bezahlt: die Maske fragt nach Guthaben oder Rückforderung (statt eines Neins).
                                if (beglichenVon(l) > 0.0005) {
                                  w.clear(); setCostEditChoice(''); setCostEdit({ line: l, mode: 'delete' });
                                  return;
                                }
                                if (!(await window.confirm('Diese Kostenposition löschen? Eine gebuchte A/P-Schuld wird storniert.'))) return;
                                void kostenzeileEntfernen(l.id);
                              }}
                              className="cursor-pointer"
                              style={{ background: 'none', border: 'none', color: '#DC2626', padding: 0 }}
                              title="Kostenposition löschen">
                              <Trash2 size={14} />
                            </button>
                          </span>
                        ) : <span style={{ borderTop: '1px solid #E5E9EE' }} />}
                      </div>
                    );
                  })}
                </div>
              )}
              {(() => {
                const totalCost = customCostBasis;
                const margin = (order.agreedPrice || 0) - totalCost;
                return (
                  <div className="flex items-center justify-between" style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
                    <span style={{ fontSize: 12, color: '#6B7280' }}>
                      Total Cost&nbsp;
                      <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={totalCost}/> BHD</span>
                    </span>
                    <span style={{ fontSize: 13, color: '#6B7280' }}>
                      Margin&nbsp;
                      <span className="font-mono" style={{ color: margin >= 0 ? '#16A34A' : '#DC2626' }}><Bhd v={margin}/> BHD</span>
                    </span>
                  </div>
                );
              })()}
            </Card>
          </div>
        )}

        {/* v0.6.0 — Gold-Verbindlichkeiten (Goldschmied-Gold) der Order */}
        {!editing && orderGoldPayables.length > 0 && (
          <div style={{ marginTop: 24 }}>
            <Card>
              <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>
                GOLD-VERBINDLICHKEITEN — GOLDSCHMIED ({orderGoldPayables.length})
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: '1.6fr 0.9fr 0.7fr 0.9fr 1.5fr', gap: 10, fontSize: 12 }}>
                <span className="text-overline">SUPPLIER</span>
                <span className="text-overline" style={{ textAlign: 'right' }}>OFFEN (G)</span>
                <span className="text-overline">KARAT</span>
                <span className="text-overline">STATUS</span>
                <span className="text-overline">BEGLEICHEN</span>
                {orderGoldPayables.map(gp => {
                  const supName = suppliers.find(s => s.id === gp.supplierId)?.name || gp.supplierId.slice(0, 8);
                  const remaining = Math.max(0, gp.weightGrams - gp.fulfilledGrams);
                  const open = gp.status === 'OPEN';
                  return (
                    <div key={gp.id} style={{ display: 'contents' }}>
                      <span style={{ fontSize: 13, color: '#0F0F10', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>🥇 {supName}</span>
                      <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10', textAlign: 'right', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                        {remaining.toFixed(3)} g
                      </span>
                      <span style={{ fontSize: 12, color: '#4B5563', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>{gp.karat}</span>
                      <span style={{ fontSize: 11, padding: '10px 0', borderTop: '1px solid #E5E9EE',
                        color: gp.status === 'FULFILLED' ? '#16A34A' : gp.status === 'CANCELLED' ? '#9CA3AF' : '#D97706' }}>
                        {gp.status}
                      </span>
                      <div style={{ padding: '7px 0', borderTop: '1px solid #E5E9EE', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {open && !isCancelled && perm.canManageOrders ? (
                          <>
                            {/* CUSTOM-ORDER K3a — die Goldschuld der Order wird in BHD zum Kurs beglichen (auch in Teilen);
                                die Begleichung mit eigenem Gold folgt mit K3b. */}
                            <button type="button" data-gold-settle-open="order_money" onClick={() => setSettleOrderGold(gp)}
                              className="cursor-pointer"
                              style={{ fontSize: 11, padding: '4px 10px', borderRadius: 4, border: '1px solid #6E8AAA', color: '#4B6A8A', background: 'transparent' }}>
                              Settle in BHD
                            </button>
                            <button type="button"
                              onClick={async () => {
                                if (blockDeleteOnClient()) return;
                                if (!(await window.confirm('Gold-Verbindlichkeit löschen? Nur nutzen wenn sie versehentlich/verwaist ist — die Kostenzeile selbst bleibt unberührt.'))) return;
                                try { await deleteGoldPayableOnPrimary(gp.id); }
                                catch (e) { alert(e instanceof Error ? e.message : String(e)); }
                              }}
                              className="cursor-pointer"
                              title="Verbindlichkeit löschen (nur offene)"
                              {...primaryOnlyDeleteProps()}
                              style={{ fontSize: 11, padding: '4px 8px', borderRadius: 4, border: '1px solid rgba(220,38,38,0.3)', color: '#DC2626', background: 'transparent' }}>
                              ✕
                            </button>
                          </>
                        ) : gp.status === 'FULFILLED' && !isCancelled && perm.canManageOrders ? (
                          // CUSTOM-ORDER K3a — eine beglichene Order-Goldschuld: die Begleichungen ansehen und (unbezahlt) zurücknehmen.
                          <button type="button" data-gold-settle-open="order_settlements" onClick={() => setSettleOrderGold(gp)}
                            className="cursor-pointer"
                            style={{ fontSize: 11, padding: '4px 10px', borderRadius: 4, border: '1px solid #D5D9DE', color: '#4B5563', background: 'transparent' }}>
                            Settlements
                          </button>
                        ) : <span style={{ fontSize: 11, color: '#9CA3AF' }}>—</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
              <p style={{ fontSize: 11, color: '#6B7280', marginTop: 10 }}>
                Gold das der Goldschmied beigesteuert hat — Gramm-Schuld. „Gold geben" begleicht aus eurem Bestand, „In Geld" wandelt in einen BHD-Betrag um (A/P an den Goldschmied).
              </p>
            </Card>
          </div>
        )}

        {/* Payments Card */}
        {!editing && !isCancelled && (
          <div style={{ marginTop: 24 }}>
            <Card>
              <div className="flex items-center justify-between" style={{ marginBottom: 16 }}>
                <span className="text-overline">PAYMENTS ({payments.length})</span>
                {/* ORDER ↔ INVOICE — ganz berechnet: gezahlt wird auf der Rechnung (keine neue Anzahlung, nichts doppelt). */}
                {billing?.fullyInvoiced ? (
                  billing.payInvoiceId ? (
                    <Button variant="secondary" data-order-pay-invoice onClick={() => navigate(`/invoices/${billing.payInvoiceId}`)}>
                      Pay on invoice
                    </Button>
                  ) : null
                ) : (
                  <Button variant="secondary" onClick={() => setShowPayment(true)}>
                    <Plus size={14} /> Add Payment
                  </Button>
                )}
              </div>
              {payments.length === 0 ? (
                <p style={{ fontSize: 13, color: '#6B7280', padding: '12px 0' }}>No payments recorded yet.</p>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1.2fr) auto auto', gap: 10, alignItems: 'center' }}>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>DATE</span>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>AMOUNT</span>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>METHOD</span>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>NOTE</span>
                  <span />
                  <span />
                  {payments.map(p => (
                    <div key={p.id} style={{ display: 'contents' }}>
                      <span style={{ fontSize: 13, color: '#0F0F10', paddingTop: 10, borderTop: '1px solid #E5E9EE' }}>{p.paidAt}</span>
                      <span className="font-mono" style={{ fontSize: 13, color: '#7EAA6E', paddingTop: 10, borderTop: '1px solid #E5E9EE' }}><Bhd v={p.amount}/> BHD</span>
                      <span style={{ fontSize: 13, color: '#4B5563', paddingTop: 10, borderTop: '1px solid #E5E9EE' }}>{p.method?.replace('_', ' ') || '\u2014'}</span>
                      <span style={{ fontSize: 12, color: '#6B7280', paddingTop: 10, borderTop: '1px solid #E5E9EE' }}>{p.note || '\u2014'}</span>
                      <button onClick={() => handleDownloadReceipt(p)}
                        className="cursor-pointer transition-colors" style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 12, paddingTop: 10, borderTop: '1px solid #E5E9EE', display: 'flex', alignItems: 'center', gap: 4 }}
                      ><Download size={12} /> PDF</button>
                      {/* CUSTOM-ORDER K2 — eine (auch teilweise) angerechnete Anzahlung trägt ihre Rechnung: kein Löschen hier. */}
                      {(p.convertedToInvoice || (p.openAmount !== undefined && p.openAmount < p.amount - 0.0005)) ? (
                        <span style={{ fontSize: 11, color: '#6B7280', paddingTop: 10, borderTop: '1px solid #E5E9EE' }}>Applied to invoice</span>
                      ) : (
                      <span style={{ display: 'flex', gap: 6, alignItems: 'flex-start', paddingTop: 10, borderTop: '1px solid #E5E9EE' }}>
                      {/* v0.8.123 — „Change method" (Owner, Grund, Originaltag). */}
                      <ChangePaymentMethod kind="order" paymentId={p.id} currentMethod={p.method} currentCardBrand={p.cardBrand ?? null}
                        revision={order?.revision} documentId={id} onDone={() => { loadOrders(); if (id) loadPayments(id); }} />
                      <button onClick={() => { if (id) void anzahlungLoeschen(p.id); }}
                        className="cursor-pointer transition-colors" style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 11 }}
                      >Delete</button>
                      </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {/* Plan §Order §Convert-to-Invoice:
                  - Convert nur bei Status=COMPLETED.
                  - Once-only: wenn invoiceId schon gesetzt → "Already converted" mit Link.
                  - linkedProduct ist Pflicht (createDirectInvoice braucht Produkt-Daten). */}
              {order.invoiceId ? (() => {
                const linkedInvoice = invoices.find(i => i.id === order.invoiceId);
                return (
                  <div style={{ marginTop: 16, padding: '10px 14px', background: 'rgba(110,138,170,0.06)', borderRadius: 8, border: '1px solid rgba(110,138,170,0.2)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <span style={{ fontSize: 13, color: '#4B5563' }}>
                      Already converted &mdash; <span className="font-mono" style={{ color: '#0F0F10' }}>{linkedInvoice ? formatInvoiceDisplayShort(linkedInvoice) : 'Invoice'}</span>
                    </span>
                    <Button variant="secondary" onClick={() => navigate(`/invoices/${order.invoiceId}`)}>See Invoice</Button>
                  </div>
                );
              })() : isCompleted && perm.canManageOrders && (
                <div style={{ marginTop: 16, padding: '12px 14px', background: 'rgba(126,170,110,0.06)', borderRadius: 8, border: '1px solid rgba(126,170,110,0.2)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ fontSize: 13, color: '#7EAA6E' }}>
                    {linkedProduct
                      ? 'Order completed. Create the final invoice.'
                      : 'Order completed. A product entry will be created automatically with the invoice.'}
                  </span>
                  <Button variant="primary" onClick={handleCreateFinalInvoice}>Create Invoice</Button>
                </div>
              )}
            </Card>
          </div>
        )}

        {/* Status Timeline */}
        {!editing && (
          <div style={{ marginTop: 32 }}>
            <Card>
              <span className="text-overline" style={{ marginBottom: 16 }}>STATUS TIMELINE</span>
              <div className="flex items-center gap-0" style={{ marginTop: 20, overflowX: 'auto' }}>
                {STATUS_FLOW.map((s, i) => {
                  const currentIdx = STATUS_FLOW.indexOf(order.status);
                  const isPast = i <= currentIdx;
                  const isCurrent = s === order.status;
                  return (
                    <div key={s} className="flex items-center" style={{ flex: 1 }}>
                      <div className="flex flex-col items-center" style={{ flex: 1 }}>
                        <div
                          className="rounded-full flex items-center justify-center"
                          style={{
                            width: isCurrent ? 28 : 20,
                            height: isCurrent ? 28 : 20,
                            background: isPast ? (isCurrent ? '#0F0F10' : 'rgba(15,15,16,0.15)') : '#E5E9EE',
                            border: `2px solid ${isPast ? '#0F0F10' : '#D5D9DE'}`,
                            transition: 'all 0.3s ease',
                          }}
                        >
                          {isPast && !isCurrent && (
                            <span style={{ fontSize: 10, color: '#0F0F10' }}>&#10003;</span>
                          )}
                        </div>
                        <span style={{
                          fontSize: 10,
                          color: isCurrent ? '#0F0F10' : isPast ? '#4B5563' : '#6B7280',
                          marginTop: 6,
                          textAlign: 'center',
                          fontWeight: isCurrent ? 600 : 400,
                          whiteSpace: 'nowrap',
                        }}>
                          {statusLabel(s)}
                        </span>
                      </div>
                      {i < STATUS_FLOW.length - 1 && (
                        <div style={{
                          height: 2,
                          flex: 1,
                          minWidth: 24,
                          background: i < currentIdx ? '#0F0F10' : '#E5E9EE',
                          marginTop: -16,
                        }} />
                      )}
                    </div>
                  );
                })}
              </div>
              {isCancelled && (
                <div className="flex items-center gap-2" style={{ marginTop: 16, padding: '10px 14px', background: 'rgba(170,110,110,0.06)', borderRadius: 8, border: '1px solid rgba(170,110,110,0.15)' }}>
                  <StatusDot status="cancelled" />
                  <span style={{ fontSize: 13, color: '#AA6E6E' }}>This order has been cancelled</span>
                </div>
              )}
            </Card>
          </div>
        )}
      </div>

      {/* Add Payment Modal */}
      <Modal open={showPayment} onClose={() => setShowPayment(false)} title="Add Payment" width={460}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Input required label="AMOUNT (BHD)" type="number" value={payAmount} onChange={e => setPayAmount(e.target.value)} autoFocus />
            <Input required label="PAYMENT DATE" type="date" value={payDate} onChange={e => setPayDate(e.target.value)} />
          </div>
          <div>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>METHOD</span>
            <div className="flex gap-2" style={{ marginTop: 8, flexWrap: 'wrap' }}>
              {['cash', 'bank_transfer', 'card', 'benefit', 'cheque'].map(m => (
                <button key={m} onClick={() => setPayMethod(m)}
                  className="cursor-pointer rounded transition-all duration-200"
                  style={{
                    padding: '6px 12px', fontSize: 12,
                    border: `1px solid ${payMethod === m ? '#0F0F10' : '#D5D9DE'}`,
                    color: payMethod === m ? '#0F0F10' : '#6B7280',
                    background: payMethod === m ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{m.replace('_', ' ').replace(/\b\w/g, c => c.toUpperCase())}</button>
              ))}
            </div>
            {/* v0.7.26 — Karten-Brand bei Card-Zahlung (Normal / Amex / Debit, je eigener Satz). */}
            {payMethod === 'card' && (
              <div className="flex gap-2" style={{ marginTop: 10 }}>
                {CARD_BRANDS.map(b => {
                  const on = payCardBrand === b;
                  return (
                    <button key={b} type="button" onClick={() => setPayCardBrand(b)}
                      className="cursor-pointer rounded"
                      style={{ padding: '6px 12px', fontSize: 12,
                        border: `1px solid ${on ? '#0F0F10' : '#D5D9DE'}`,
                        color: on ? '#0F0F10' : '#6B7280',
                        background: on ? 'rgba(15,15,16,0.06)' : 'transparent',
                      }}>{b === 'amex' ? 'Amex' : b === 'debit' ? 'Debit' : 'Normal'}</button>
                  );
                })}
              </div>
            )}
          </div>
          <Input label="NOTE (optional)" value={payNote} onChange={e => setPayNote(e.target.value)} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 8, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowPayment(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleAddPayment()} disabled={!payAmount || w.busy} data-save-order-payment>Save Payment</Button>
          </div>
        </div>
      </Modal>

      {/* v0.5.0 — Add Cost: shared Material-Modal (Labor + Diamond/Stone/Gold, Cost/Carat) */}
      <AddMaterialModal
        open={showAddCost}
        onClose={() => setShowAddCost(false)}
        onSubmitAll={handleAddCosts}
        busy={w.busy}
        submitError={w.fehler}
        showCustomerPrice={false}
        allowLabor={true}
        workshopOnlyKinds={['labor', 'gold']}
      />

      {/* Back-to-Back — Order-Position bearbeiten */}
      <OrderLineEditModal
        open={!!editLine}
        line={editLine}
        productLocked={!!(editLine && sourcedMap.has(editLine.id))}
        busy={w.busy}
        submitError={w.fehler}
        onClose={() => setEditLine(null)}
        onSave={handleSaveOrderLine}
      />

      {/* Back-to-Back — Wareneingang erfassen (Posten-Auswahl, gruppiert nach Supplier) */}
      <SourceItemsModal
        open={sourceModalOpen}
        orderId={id || ''}
        lines={sourceCandidates}
        onClose={() => { setSourceModalOpen(false); setLineRefresh(k => k + 1); }}
      />

      {/* Back-to-Back — "Beim Supplier bestellt" markieren (Supplier festhalten) */}
      <Modal open={!!markOrderedLine} onClose={() => setMarkOrderedLine(null)}
        title="Beim Supplier bestellt" width={440}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <p style={{ fontSize: 12, color: '#6B7280' }}>
            Markiert „{markOrderedLine?.description}" als beim Supplier bestellt. Waehle den
            Supplier — der Wareneingang gruppiert die Posten danach. Den Wareneingang
            (Kosten + Lager) erfasst du spaeter als Purchase.
          </p>
          <div data-order-line-mark-ordered-supplier>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>SUPPLIER (OPTIONAL)</span>
            <SearchSelect
              placeholder="Supplier waehlen — oder leer lassen"
              options={suppliers.filter(s => s.active).map(s => ({ id: s.id, label: s.name, subtitle: s.phone || '' }))}
              value={markOrderedSupplier}
              onChange={setMarkOrderedSupplier}
            />
          </div>
          <WriteError text={w.fehler} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setMarkOrderedLine(null)}>Abbrechen</Button>
            <Button variant="primary" onClick={() => { void alsBestelltMarkieren(); }} disabled={w.busy}
              data-order-line-mark-ordered-confirm>Bestellt markieren</Button>
          </div>
        </div>
      </Modal>

      {/* v0.6.0 — Gold-Verbindlichkeit begleichen (Gold geben / in Geld umwandeln) */}
      {settleOrderGold && (
        <SettleOrderGoldModal open payable={settleOrderGold} onClose={() => { setSettleOrderGold(null); loadGoldPayables(); loadOrders(); }} />
      )}
      {settleGold && (
        <SettleGoldModal
          open={true}
          mode={settleGold.mode}
          payable={settleGold.payable}
          onClose={() => { setSettleGold(null); loadGoldPayables(); }}
        />
      )}

      {/* CUSTOM-ORDER Kostenkorrektur — „Change Cost" / Löschen einer bezahlten Kostenzeile */}
      <Modal open={!!costEdit} onClose={() => { if (!w.busy) setCostEdit(null); }}
        title={costEdit?.mode === 'delete' ? 'Delete Cost Line' : 'Change Cost'} width={480}>
        {costEdit && (() => {
          const alt = costEdit.line.costAmount || 0;
          const neu = costEdit.mode === 'delete' ? 0 : (Number(costEditAmount) || 0);
          const bezahlt = beglichenVon(costEdit.line);
          const offen = Math.max(0, neu - bezahlt);
          const ueber = Math.max(0, Math.round((bezahlt - neu) * 1000) / 1000);
          return (
            <div data-order-cost-edit-form>
              <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 16px', marginBottom: 16, fontSize: 13 }}>
                <span style={{ color: '#6B7280' }}>Cost line</span>
                <span style={{ color: '#0F0F10', fontWeight: 500 }}>{costEdit.line.description || '—'}</span>
                <span style={{ color: '#6B7280' }}>Current cost</span>
                <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={alt}/> BHD</span>
                <span style={{ color: '#6B7280' }}>Paid to supplier</span>
                <span className="font-mono" style={{ color: '#0F0F10' }} data-order-cost-edit-paid><Bhd v={bezahlt}/> BHD</span>
              </div>
              {costEdit.mode === 'change' && (
                <div style={{ marginBottom: 16 }}>
                  <Input label="NEW COST (BHD)" type="number" value={costEditAmount} onChange={e => setCostEditAmount(e.target.value)} data-order-cost-edit-amount />
                </div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 16px', marginBottom: 16, fontSize: 13 }}>
                <span style={{ color: '#6B7280' }}>Open to supplier after</span>
                <span className="font-mono" style={{ color: '#0F0F10', fontWeight: 600 }} data-order-cost-edit-open><Bhd v={offen}/> BHD</span>
                {ueber > 0.0005 && (<>
                  <span style={{ color: '#B45309' }}>Overpaid</span>
                  <span className="font-mono" style={{ color: '#B45309', fontWeight: 600 }} data-order-cost-edit-overpay><Bhd v={ueber}/> BHD</span>
                </>)}
              </div>
              {ueber > 0.0005 && (
                <div style={{ display: 'grid', gap: 8, marginBottom: 16, fontSize: 13 }} data-order-cost-overpay-choice>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="radio" name="cost-overpay" checked={costEditChoice === 'credit'} onChange={() => setCostEditChoice('credit')} data-order-cost-overpay="credit" />
                    <span><strong>Supplier credit</strong> — keep <Bhd v={ueber}/> BHD as credit with the supplier (used against the next purchase or expense).</span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="radio" name="cost-overpay" checked={costEditChoice === 'refund'} onChange={() => setCostEditChoice('refund')} data-order-cost-overpay="refund" />
                    <span><strong>Claim back</strong> — the supplier owes <Bhd v={ueber}/> BHD back (open claim; record the repayment on the supplier).</span>
                  </label>
                </div>
              )}
              <WriteError text={w.fehler} />
              <div className="flex justify-end gap-3">
                <Button variant="ghost" onClick={() => setCostEdit(null)} disabled={w.busy}>Cancel</Button>
                <Button variant={costEdit.mode === 'delete' ? 'danger' : 'primary'} data-order-cost-edit-save
                  disabled={w.busy || (ueber > 0.0005 && !costEditChoice) || (costEdit.mode === 'change' && !(neu > 0))}
                  onClick={() => void kostenKorrigieren()}>
                  {w.busy ? 'Saving…' : costEdit.mode === 'delete' ? 'Delete Cost Line' : 'Save Cost'}
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* v0.7.7 — Pay-Expense Modal aus A/P-Chip-Klick. recordExpensePayment
          triggert Cross-Store-Reload, der lineRefresh-Tick bumpt nach Submit
          damit der Chip live auf "✓ Paid" flippt. */}
      <PayExpenseModal
        expenseId={payExpenseId}
        onClose={() => setPayExpenseId(null)}
        onPaid={() => setLineRefresh(k => k + 1)}
      />

      {customer && (
        <MessagePreviewModal
          open={showMessage}
          onClose={() => setShowMessage(false)}
          type="order_arrived"
          customerId={customer.id}
          customerName={customerFullName(customer)}
          customerPhone={customer.phone}
          customerWhatsapp={customer.whatsapp}
          productImage={linkedProduct?.images?.[0]}
          productLabel={`${order.requestedBrand} ${order.requestedModel}`.trim()}
          details={`Order ${order.orderNumber} has arrived.${remaining > 0 ? ` Remaining amount: ${remaining} BHD.` : ''}`}
          linkedEntityType="order"
          linkedEntityId={order.id}
        />
      )}

      {/* Confirm Status Advance Modal */}
      <Modal open={!!confirmAdvance} onClose={() => setConfirmAdvance(null)} title="Advance Status" width={400}>
        <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 20 }}>
          Advance order <strong style={{ color: '#0F0F10' }}>{order.orderNumber}</strong> to <strong style={{ color: '#0F0F10' }}>{confirmAdvance ? statusLabel(confirmAdvance) : ''}</strong>?
        </p>
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setConfirmAdvance(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => { if (confirmAdvance) void handleAdvance(confirmAdvance); }} disabled={w.busy}>Confirm</Button>
        </div>
      </Modal>

      {/* v0.7.0 — Cancel-Wizard mit Geld-Handling + Auto-Lifecycle-Info */}
      <CancelOrderModal
        open={confirmCancel}
        order={order}
        orderLines={orderLineList}
        // R6F — dieselbe Summe, die das Haus bucht: nur die NICHT umgewandelten Anzahlungen.
        totalPaid={totalPaidActive}
        sourcedLineIds={new Set(sourcedMap.keys())}
        openGoldPayableCount={goldOnCancel.cancelled}
        keptGoldPayableCount={goldOnCancel.kept}
        busy={w.busy}
        submitError={w.fehler}
        fromDelete={cancelFromDelete}
        // R7A (PP-8) — derselbe Ueberschuss, den die Ueberzahlungs-Gutschrift traegt (bezahlt − vereinbart).
        overpaymentCredit={Math.max(0, Math.round((totalPaidActive - (order.agreedPrice || 0)) * 1000) / 1000)}
        onCancel={() => { setConfirmCancel(false); setCancelFromDelete(false); }}
        onConfirm={(choice, refundMethod, note) => { void handleCancel(choice, refundMethod, note); }}
      />

      {/* v0.6.7 — VAT-Picker fuer persistierte Multi-Line-Orders (inkl. Custom-Quote). */}
      {/* CUSTOM-ORDER K2 — EIN Dialog: Steuerart je Zeile (die der Order ist nur Vorauswahl, Brutto bleibt),
          Rechnungsdatum (heute vorgeschlagen, wählbar) und Nummernart. */}
      <ConfirmTaxSchemeModal
        open={showPersistedVatConfirm}
        lines={legacyLine ? [{ id: 'legacy', label: legacyLine.label, currentScheme: legacyLine.scheme, gross: legacyLine.gross }] : persistedVatLines}
        onCancel={() => { setShowPersistedVatConfirm(false); setPendingBillable([]); setLegacyLine(null); }}
        onConfirm={(perLine) => {
          const billable = pendingBillable;
          const altweg = legacyLine;
          setShowPersistedVatConfirm(false);
          setPendingBillable([]);
          setLegacyLine(null);
          void convertWithPersistedSchemes(billable, convertSpecialMark, altweg ? undefined : perLine, convertInvoiceDate,
            altweg ? ((perLine.legacy as TaxScheme | undefined) || altweg.scheme) : undefined);
        }}
        title="Create Invoice"
        confirmLabel="Create Invoice"
        extras={{
          invoiceDate: convertInvoiceDate,
          maxDate: new Date().toISOString().slice(0, 10),
          onInvoiceDateChange: setConvertInvoiceDate,
          specialMark: convertSpecialMark,
          onSpecialMarkChange: setConvertSpecialMark,
          dateError: convertInvoiceDate ? (businessDateIssue(convertInvoiceDate, 'The invoice date') ?? '') : 'Choose an invoice date',
        }}
      />

      <NumberTypeDialog
        open={!!pendingNumberAction}
        variant="sales"
        onCancel={() => setPendingNumberAction(null)}
        onConfirm={(special) => {
          const act = pendingNumberAction;
          setPendingNumberAction(null);
          if (act) void act(special);
        }}
      />

      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete Order" width={400}>
        <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 20 }}>
          Delete <strong style={{ color: '#0F0F10' }}>{order.orderNumber}</strong>? This cannot be undone.
        </p>
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="danger" onClick={handleDelete}>Delete</Button>
        </div>
      </Modal>

      <HistoryDrawer
        open={showHistory}
        onClose={() => setShowHistory(false)}
        entityType="orders"
        entityId={order.id}
        title={`History · ${order.orderNumber}`}
      />
    </div>
  );
}
