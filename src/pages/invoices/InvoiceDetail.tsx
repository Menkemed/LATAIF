import { ChangePaymentMethod } from '@/components/payments/ChangePaymentMethod';
import { paymentMethodDisplay, paymentMethodLabel } from '@/core/utils/payment-method-label';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom';
import { ArrowLeft, Edit3, XCircle, CreditCard, Printer, Download, Table, ExternalLink, ChevronDown, ArrowLeftRight } from 'lucide-react';
import { useGoBack } from '@/hooks/useGoBack';
import { useReturnToList } from '@/hooks/useListNav';
import { productDisplayName } from '@/core/products/display-name';
import { customerFullName } from '@/core/customers/customer-name';

// Butterfly icon as inline SVG — renders reliably in all webviews (no emoji font dependency).
const Butterfly = ({ size = 14, style }: { size?: number; style?: React.CSSProperties }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" style={{ display: 'inline-block', verticalAlign: '-0.125em', ...style }} aria-hidden="true">
    <path d="M12 8c-.5-2-2.2-4-5-4-2.5 0-4.5 2-4.5 4.5 0 1.4.6 2.6 1.6 3.4C2.6 12.5 2 13.6 2 15c0 2.5 2 4.5 4.5 4.5 3 0 4.8-2.3 5.5-4.5.7 2.2 2.5 4.5 5.5 4.5 2.5 0 4.5-2 4.5-4.5 0-1.4-.6-2.5-1.6-3.1 1-.8 1.6-2 1.6-3.4C22 6 20 4 17.5 4c-2.8 0-4.5 2-5 4zm-.5 2v8.5c0 .3-.2.5-.5.5s-.5-.2-.5-.5V10c0-.3.2-.5.5-.5s.5.2.5.5zm1.5 0v8.5c0 .3-.2.5-.5.5s-.5-.2-.5-.5V10c0-.3.2-.5.5-.5s.5.2.5.5zM9.5 5.5c.3 0 .5.2.5.5s-.2.5-.5.5-.5-.2-.5-.5.2-.5.5-.5zm5 0c.3 0 .5.2.5.5s-.2.5-.5.5-.5-.2-.5-.5.2-.5.5-.5z"/>
  </svg>
);
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StatusDot } from '@/components/ui/StatusDot';
import { Modal } from '@/components/ui/Modal';
import { NumberTypeDialog } from '@/components/ui/NumberTypeDialog';
import { formatInvoiceDisplay, formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { Input } from '@/components/ui/Input';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useEmployeeStore } from '@/stores/employeeStore';
import { StaffSelect } from '@/components/employees/StaffSelect';
import { useProductStore } from '@/stores/productStore';
import { useRepairStore } from '@/stores/repairStore';
import type { PaymentMethod, InvoiceLine, Product } from '@/core/models/types';
import { extraDescription, lineUsesFrozenProduct, linesForPrint } from '@/core/invoices/line-print-product';
import { buildInvoiceA5Data, printInvoiceA5 } from '@/core/pdf/invoice-a5';
import { invoicePrintFor, type InvoicePrintExtras } from '@/core/data/page-reads';
import { fetchFromPrimary, readsFromPrimary } from '@/core/data/primary-source';
import { useSharedRead } from '@/core/data/shared-read';
import { invoiceDocumentDate } from '@/core/invoices/invoice-document-date';
import { correctFinalInvoiceDateOnPrimary } from '@/core/invoices/final-date-correction';
import { correctInvoiceVatOnPrimary, vatSplitKeepingGross, VAT_SCHEMES } from '@/core/invoices/vat-correction';
import type { LineScheme } from '@/core/invoices/line-derivation';
import { usePartyBalances } from '@/core/parties/use-party-balances';
import { localReadContext } from '@/core/data/read-context';
import { invoiceA5Logos } from '@/core/pdf/invoice-a5-logos';
import { getProductSpecs } from '@/core/utils/product-format';
import { usePermission } from '@/hooks/usePermission';
import logoUrl from '@/assets/logo.png';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import { grossUnitPrice } from '@/core/returns/return-lines';
import { returnCreateBody, returnCreateInput, suggestReturnRefund } from '@/core/returns/return-create';
import { createReturnOnPrimary } from '@/core/returns/return-house';
import { INVOICE_CANCEL_REFUND_METHODS, invoiceCancelBlocker, invoiceCancelBody } from '@/core/invoices/invoice-cancel';
import { cancelInvoiceOnPrimary } from '@/core/invoices/invoice-cancel-house';
import { useSalesReturnStore } from '@/stores/salesReturnStore';
import { useSharedWrites, nichtAmClient, fehlertext } from '@/core/data/shared-write';
import { invoicePaymentBody, recordInvoicePaymentOnPrimary } from '@/core/invoices/invoice-payment-house';
import { REFUND_PAYOUT_METHODS, recordInvoiceRefundOnPrimary, type RefundPayoutMethod } from '@/core/invoices/invoice-refund';
import { businessDateIssue, latestBusinessDate, todayIso } from '@/core/utils/business-date';
import { invoiceButterflyBody, setInvoiceButterflyOnPrimary } from '@/core/invoices/invoice-flag-house';
import { allowedRepairStatusTargets } from '@/core/repairs/repair-status-flow';
import { RepairStatusDialog } from '@/components/repairs/RepairStatusDialog';
import { saveRepairStatus } from '@/components/repairs/repair-status-save';
import { effectiveMargin } from '@/core/reports/sales-metrics';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { deleteInvoiceOnPrimary, deleteInvoicePaymentOnPrimary, recordRefundPaymentOnPrimary } from '@/core/data/store-actions-on-primary';
import { WriteError } from '@/components/shared/WriteError';
import { useCreditNoteStore } from '@/stores/creditNoteStore';
import { computeCardFee, CARD_BRAND_OPTIONS } from '@/core/finance/card-fees';
import { currentBranchId } from '@/core/db/helpers';
import { exportCsv } from '@/core/utils/export-file';
import type { ProductDisposition } from '@/core/models/types';
import { RotateCcw } from 'lucide-react';
import { Bhd } from '@/components/ui/Bhd';
import { InvoiceOffsetList } from '@/components/invoices/SettleBalance';
import { SettleBalanceLauncher } from '@/components/parties/SettleBalanceLauncher';
import { reverseDebtOffsetOnPrimary } from '@/core/offsets/party-offsets';
import { NO_DEBT_OFFSET, type OffsetRef } from '@/core/offsets/party-offset-reads';
import { movesPieceStock } from '@/core/lots/stock-contract';
import { invoiceDisplayStatus, type InvoiceReturnState } from '@/core/invoices/invoice-display-status';

function fmtDate(iso?: string): string {
  if (!iso) return '\u2014';
  return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

const PAYMENT_METHODS: { value: PaymentMethod; label: string }[] = [
  { value: 'bank_transfer', label: 'Bank Transfer' },
  { value: 'cash', label: 'Cash' },
  { value: 'card', label: 'Card' },
  { value: 'benefit', label: 'Benefit' },
];

export function InvoiceDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const goBack = useGoBack('/invoices');
  // LIST NAVIGATION UX (v0.8.98) — nach dem Löschen: kam man direkt aus der Liste, zurück dorthin (Suche, Filter,
  // Position); sonst frisch zur Liste wie bisher.
  const returnToList = useReturnToList('/invoices');
  const [searchParams, setSearchParams] = useSearchParams();
  const { invoices, loadInvoices, applyCreditToInvoice, updatePayment } = useInvoiceStore();
  // CENTRAL-UI-PARITY R4C — dieselben Masken, zwei Anschluesse hinter jeder Geldhandlung.
  // Ein Waechter je Buchung; eine Anzeige fuer den Ausgang.
  const w = useSharedWrites();
  const { customers, loadCustomers } = useCustomerStore();
  const { employees, loadEmployees } = useEmployeeStore();
  const { products, loadProducts, categories, loadCategories } = useProductStore();
  const { repairs, loadRepairs } = useRepairStore();
  // REPAIR-PICKUP-DATE — die Abholung der verknüpften Reparaturen fragt den tatsächlichen Abholtag.
  const [abholFrage, setAbholFrage] = useState(false);
  const perm = usePermission();

  const [confirmDelete, setConfirmDelete] = useState(false);
  // Payments-Manage Modal
  const [paymentsModal, setPaymentsModal] = useState(false);
  // 2026-05-17: Default offen, damit User sofort sieht wann/wieviel bezahlt wurde.
  const [paidExpanded, setPaidExpanded] = useState(true);

  // Sales Return state
  const { returns: salesReturns, loadReturns: loadSalesReturns,
    getInvoiceReturnSummary, getReturnedQtyForLine, getInvoiceCardInfo,
    cancelReturn, getReturnCancelability } = useSalesReturnStore();
  const { creditNotes, loadCreditNotes } = useCreditNoteStore();
  const [showReturn, setShowReturn] = useState(false);
  const [returnLines, setReturnLines] = useState<Record<string, { include: boolean; quantity: number; unitPrice: number }>>({});
  const [returnRefundMethod, setReturnRefundMethod] = useState<'cash' | 'bank' | 'card' | 'benefit' | 'credit' | 'other'>('bank');
  const [returnDisposition, setReturnDisposition] = useState<ProductDisposition>('IN_STOCK');
  const [returnNotes, setReturnNotes] = useState('');
  const [returnReason, setReturnReason] = useState('');
  const [returnStaffId, setReturnStaffId] = useState<string>('');
  const [returnRefundNow, setReturnRefundNow] = useState(true); // Toggle: Refund sofort oder offen lassen

  // Plan §Returns Fix — Refund-Payment-Modal statt window.prompt()
  const [refundPayModal, setRefundPayModal] = useState<{ returnId: string; outstanding: number; cardPaid: number; cardBrand: 'normal' | 'amex' | 'debit' } | null>(null);
  const [refundPayAmount, setRefundPayAmount] = useState('');
  // MIXED-INVOICE P1c — die Auszahlung eines offenen Rückzahlungsanspruchs aus einer Rechnungskorrektur.
  const [refundOwedOpen, setRefundOwedOpen] = useState(false);
  const [refundOwedAmount, setRefundOwedAmount] = useState('');
  const [refundOwedMethod, setRefundOwedMethod] = useState<RefundPayoutMethod>('cash');
  const [refundOwedDate, setRefundOwedDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [refundPayMethod, setRefundPayMethod] = useState<'cash' | 'bank' | 'card' | 'benefit' | 'credit' | 'other'>('bank');
  // Slice 5 — bei cash/bank-Refund einer karten-gezahlten Invoice: Gebuehr abziehen (Kunde traegt)?
  const [refundDeductFee, setRefundDeductFee] = useState(false);

  // Cancel-Return-Modal (Owner-only Storno; behaelt Return als REJECTED, reverst alle Wirkungen)
  const [cancelReturnModal, setCancelReturnModal] = useState<{ returnId: string; returnNumber: string; needsStockWarning: boolean } | null>(null);
  const [cancelReturnReason, setCancelReturnReason] = useState('');

  // Payment modal
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('bank_transfer');
  // v0.7.26 — Karten-Brand (nur bei method === 'card'); steuert die Gebuehr (2,2% vs 2,5%).
  const [cardBrand, setCardBrand] = useState<'normal' | 'amex' | 'debit'>('normal');
  // 2026-05-16 — Pending payment that will trigger Final → Number-Type-Dialog.
  const [pendingFinalPayment, setPendingFinalPayment] = useState<{ amount: number; method: PaymentMethod; cardBrand?: 'normal' | 'amex' | 'debit'; paidDate: string } | null>(null);
  // v0.8.88 — der Tag, an dem das Geld kam (heute vorgeschlagen, änderbar); die Meldung bleibt im Dialog.
  const [paymentDate, setPaymentDate] = useState(todayIso());
  const [paymentFehler, setPaymentFehler] = useState('');
  // CUSTOMER ACCOUNT B1 — „Settle Balance": Verrechnung mit einem Darlehen „We Borrowed" desselben Kunden.
  const [settleOpen, setSettleOpen] = useState(false);

  // Cancel confirm
  const [confirmCancel, setConfirmCancel] = useState(false);
  // Owner 19.11.2026 — „Correct final date" (nur ADMIN): abschließende Zahlung + festes Endrechnungsdatum gemeinsam.
  const [finalDateOpen, setFinalDateOpen] = useState(false);
  const [finalDateValue, setFinalDateValue] = useState('');
  const [finalDateReason, setFinalDateReason] = useState('');
  // Owner 10.12.2026 — „Correct VAT" (ADMIN): Steuerart je Zeile, Pflichtgrund.
  const [vatFixOpen, setVatFixOpen] = useState(false);
  const [vatFixSchemes, setVatFixSchemes] = useState<Record<string, LineScheme>>({});
  const [vatFixReason, setVatFixReason] = useState('');
  const [cancelRefundMethod, setCancelRefundMethod] = useState<'cash' | 'bank' | 'benefit'>('bank');

  useEffect(() => { loadInvoices(); loadCustomers(); loadProducts(); loadCategories(); loadSalesReturns(); loadCreditNotes(); loadRepairs(); loadEmployees(); }, [loadInvoices, loadCustomers, loadProducts, loadCategories, loadSalesReturns, loadCreditNotes, loadRepairs, loadEmployees]);

  // v0.8.124 — derselbe Anzeige-Status wie Rechnungsliste, Artikel, Mitarbeiter und PDF-Titel
  // (core/invoices/invoice-display-status.ts): Draft · Unpaid · Partially Paid · Paid · (Partially) Returned ·
  // Credited · Cancelled. Der interne Status PARTIAL/FINAL bleibt unverändert.
  function derivedInvoiceLabel(inv: { status: string; grossAmount: number; paidAmount: number; id: string }): string {
    // R6E-CN — eine stornierte Gutschrift mindert nichts mehr (ihre Buchung ist umgekehrt).
    const credited = (creditNotes || []).filter(cn => cn.invoiceId === inv.id && cn.status !== 'CANCELLED').reduce((s, cn) => s + (cn.totalAmount || 0), 0);
    let returnState: InvoiceReturnState = 'NONE';
    try { returnState = getInvoiceReturnSummary(inv.id, inv.grossAmount, inv.paidAmount).returnState; } catch { /* ohne Retourenübersicht */ }
    return invoiceDisplayStatus(inv, returnState, credited);
  }

  const invoice = useMemo(() => invoices.find(i => i.id === id), [invoices, id]);

  // Die Zahlungen dieser Rechnung (PAID aufklappen, „Manage payments") — aus derselben Auskunft wie
  // der Druck: am Primary aus seiner Datenbank, auf PC2 vom Primary. `stand` ist nur der Schlüssel:
  // nach einer Zahlung oder Berichtigung (neue Fassung der Rechnung) fragt PC2 neu.
  const seitenAuskunft = useSharedRead<InvoicePrintExtras | null>(
    'page.invoice_print.get', { invoiceId: id ?? '', stand: `${invoice?.revision ?? 0}|${invoice?.paidAmount ?? 0}` },
    (ctx) => invoicePrintFor(ctx, id ?? ''), null, [id, invoices],
  );
  const zahlungen = seitenAuskunft?.payments ?? [];
  // CUSTOMER ACCOUNT B1 — aus derselben Auskunft: Verrechnungen dieser Rechnung und die möglichen Darlehen (am PC2 vom Primary).
  const offsetView = { debtOffset: seitenAuskunft?.debtOffset ?? NO_DEBT_OFFSET, offsets: seitenAuskunft?.offsets ?? [], settleSources: seitenAuskunft?.settleSources ?? 0 };

  // Plan §Sales — Save & Print: Detail-Page lädt, dann der A5-Beleg in den Druckdialog. Gedruckt wird
  // mit dem Stand beim Auslösen (Artikel und Kunde geladen), nicht mit dem des ersten Zeichnens.
  // Das Entfernen von `?print=1` löst diesen Effekt sofort noch einmal aus — der geplante Druck darf
  // daran NICHT hängen (sonst bräche ihn das Aufräumen ab). Er wird nur beim Verlassen der Seite verworfen.
  const druckRef = useRef<() => unknown>(() => {});
  const druckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (druckTimer.current) clearTimeout(druckTimer.current); }, []);
  useEffect(() => {
    if (invoice && searchParams.get('print') === '1' && (invoice.lines.length === 0 || products.length > 0)) {
      setSearchParams({}, { replace: true });
      if (druckTimer.current) clearTimeout(druckTimer.current);
      druckTimer.current = setTimeout(() => { druckTimer.current = null; void druckRef.current(); }, 400);
    }
  }, [invoice, searchParams, setSearchParams, products.length]);
  const customer = useMemo(() => invoice ? customers.find(c => c.id === invoice.customerId) : null, [invoice, customers]);

  // 2026-05-17: Hero-Linksspalte zeigt Produkt-Bilder (Mosaic-Grid) statt
  // generischem FileText-Icon. Erstes Bild pro invoice_line — Reihenfolge
  // wie Lines. Wenn KEINE Line ein Bild hat, wird die linke Spalte ganz
  // ausgeblendet und das Hero geht auf eine Spalte volle Breite.
  const lineImages = useMemo<string[]>(() => {
    if (!invoice) return [];
    return invoice.lines
      .map(l => products.find(p => p.id === l.productId)?.images?.[0])
      .filter((src): src is string => !!src);
  }, [invoice, products]);

  // Plan §Repair §Pickup-from-Invoice (User-Spec): wenn diese Invoice an Repairs
  // gekoppelt ist (auch eine Bulk-Invoice mit mehreren), voll bezahlt + mind. einer
  // noch nicht abgeholt → "Mark as Picked Up"-Button setzt ALLE verbundenen Repairs
  // gleichzeitig auf picked_up — Repair-Dashboard sieht das automatisch (gleicher Store).
  // ACHTUNG: Hooks MUESSEN vor dem early-return stehen (React Hook Rules) — sonst
  // "Rendered more hooks than during the previous render" beim Async-Invoice-Load.
  const linkedRepairs = useMemo(
    () => repairs.filter(r => r.invoiceId === invoice?.id),
    [repairs, invoice?.id],
  );
  const pendingRepairs = useMemo(
    () => linkedRepairs.filter(r => r.status !== 'picked_up' && r.status !== 'cancelled' && r.status !== 'returned' && r.status !== 'CANCELLED' && r.status !== 'DELIVERED'),
    [linkedRepairs],
  );
  // PARTY-BALANCES S0 — das Store-Guthaben des Kunden aus `parties.balances.get` (am PC2 vom Primary; vorher
  // dort still 0 → „Guthaben verrechnen" fehlte). Die Fassung der Rechnung frischt die Auskunft auf.
  const creditBalances = usePartyBalances(
    { customerIds: invoice?.customerId ? [invoice.customerId] : [] },
    [invoice?.paidAmount, invoice?.status], `${invoice?.revision ?? ''}:${invoice?.paidAmount ?? ''}`,
  );

  if (!invoice) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ height: '100vh', background: '#FFFFFF' }}>
        <p style={{ color: '#6B7280' }}>Invoice not found</p>
      </div>
    );
  }

  // Industry-Standard: Outstanding berücksichtigt Credit Notes — was per CN storniert wurde
  // ist keine Forderung mehr.
  // R6E-CN — nur wirksame Gutschriften; eine stornierte bleibt Historie ohne Wirkung auf den Rest.
  const creditedTotal = (creditNotes || []).filter(cn => cn.invoiceId === invoice.id && cn.status !== 'CANCELLED').reduce((s, cn) => s + (cn.totalAmount || 0), 0);
  const effectiveGross = Math.max(0, invoice.grossAmount - creditedTotal);
  const remaining = Math.max(0, effectiveGross - invoice.paidAmount);
  // v0.8.88 — die Untergrenze des Zahlungstags („Record Payment"): das Rechnungsdatum.
  const rechnungstag = String(invoice.issuedAt || invoice.createdAt || '').slice(0, 10);
  // FINAL-INVOICE-DATE — das Datum dieser Rechnung, wie Liste, PDF/Beleg, CSV und NBR es zeigen
  // (Endrechnung: Tag der ersten Vollzahlung; vorläufig: Rechnungstag).
  const belegDatum = invoiceDocumentDate(invoice, zahlungen);
  // Customer-Credit UI-Slice 1 — offenes Store-Guthaben des Kunden (Σ amount-used_amount,
  // OPEN). Plain const wie `remaining`: jeder Render liest frisch → nach Verrechnung aktuell.
  const availableCredit = creditBalances.customer(invoice.customerId)?.storeCredit ?? 0;
  const isDraft = invoice.status === 'DRAFT';
  const isCancelled = invoice.status === 'CANCELLED';
  const isPaid = invoice.status === 'FINAL';
  const isReturned = invoice.status === 'RETURNED';
  const canRecordPayment = !isDraft && !isCancelled && !isPaid && !isReturned && remaining > 0.005;
  // R5F.1 — dieselbe Regel wie das Haus: nicht storniert, nicht endgueltig, nicht zurueckgegeben.
  const canCancel = invoiceCancelBlocker(invoice.status) === null;

  // CENTRAL-UI-PARITY R6B — abgeholt wird nur, was das Haus wirklich abholen laesst: derselbe
  // Uebergang wie auf der Reparaturseite und in der Fernbuchung (`allowedRepairStatusTargets`).
  // Vorher sprang hier auch eine Reparatur „in Arbeit" direkt auf picked_up — und uebersprang
  // „ready", an dem Werkstatt-Forderung, Kapitalisierung und Marge haengen.
  const pickupReady = pendingRepairs.filter(r => allowedRepairStatusTargets(r.status, r.repairType, r.repairScope).includes('picked_up'));
  const pickupNotReady = pendingRepairs.filter(r => !pickupReady.includes(r));
  const canMarkRepairPickedUp = pickupReady.length > 0 && isPaid;

  // Eine Buchung je Reparatur (`repairs.update_status`), jede mit ihrer gesehenen Fassung — am
  // Primary dieselbe Hausfunktion wie die Reparaturseite (eine Klammer, zulässiger Schritt). Die erste, die nicht
  // glueckt, haelt an und sagt es. REPAIR-PICKUP-DATE — mit dem tatsächlichen Abholtag (für alle gleich); die schon
  // ausgestellte Rechnung bleibt, wie sie ist.
  async function markRepairsPickedUp(pickedUpDate: string) {
    for (const r of pickupReady) {
      if (await saveRepairStatus(w, r, 'picked_up', pickedUpDate) === null) break;
    }
    loadRepairs();
    setAbholFrage(false);
  }

  async function handleCancelInvoice() {
    if (!id || !invoice) return;
    // Plan §Sales §14 — CENTRAL-UI-PARITY R5F.1: EIN Vorgang (Retoure + Freigabe + Erstattung bzw.
    // Warenfreigabe, dann CANCELLED) in EINER Klammer, am Primary wie fern (`invoices.cancel`).
    // Die Seite sagt nur, welche Rechnung und welcher Erstattungsweg — alles andere rechnet das Haus.
    const fassung = invoice.revision;
    if (w.remote && !fassung) { w.clear(); alert(fehlertext(nichtAmClient('cancelling this invoice (no revision loaded)'))); return; }
    const input = { invoiceId: id, refundMethod: cancelRefundMethod };
    if (!await w.ok('invoices.cancel', {
      local: () => cancelInvoiceOnPrimary(input),
      remote: () => invoiceCancelBody(input, Number(fassung)),
    })) return;
    loadInvoices();
    loadSalesReturns();
    loadCreditNotes();
    setConfirmCancel(false);
  }

  async function handleDeleteInvoice() {
    if (!id) return;
    // R6B — Löschen bleibt am Primary (eigener Referenzvertrag, bewusst nie fern).
    if (blockDeleteOnClient()) { setConfirmDelete(false); return; }
    try {
      // RELEASE B — EINE Transaktion: ganz oder gar nicht (vorher ungeklammert).
      await deleteInvoiceOnPrimary(id);
    } catch (e) {
      // Die Sperren des Stores (Storno, Retoure/Gutschrift, eingelöstes Guthaben) sind ein Nein, kein Absturz.
      setConfirmDelete(false);
      alert(e instanceof Error ? e.message : String(e));
      return;
    }
    returnToList();
  }

  function openReturnModal() {
    if (!invoice) return;
    const init: Record<string, { include: boolean; quantity: number; unitPrice: number }> = {};
    for (const l of invoice.lines) {
      // CENTRAL-C3H — der Brutto-Stueckpreis kommt jetzt aus einer geteilten Ableitung; der
      // Fernauftrag rechnet ihn mit derselben Funktion, statt sie nachzutippen.
      const grossUnit = grossUnitPrice(l);
      // Default-Qty = noch verbleibende returnfähige Menge nach Abzug bereits zurückgegebener.
      const alreadyReturned = getReturnedQtyForLine(l.id);
      const remainingQty = Math.max(0, l.quantity - alreadyReturned);
      init[l.id] = { include: false, quantity: remainingQty, unitPrice: grossUnit };
    }
    setReturnLines(init);
    setReturnDisposition('IN_STOCK');
    // Owner 10.11.2026 (Variante C) — ganz mit Store-Guthaben bezahlt → „Store Credit" vorgeschlagen (nur Vorbelegung).
    setReturnRefundMethod(suggestReturnRefund(zahlungen).method);
    setReturnNotes('');
    setReturnReason('');
    setReturnRefundNow(true);
    // R5F.1 — auch der Mitarbeiter beginnt jede neue Retoure frisch (wie beim ersten Oeffnen:
    // „Unassigned"); sonst erbte eine zweite Retoure auf derselben Seite den vorigen.
    setReturnStaffId('');
    setShowReturn(true);
  }

  async function handleCreateSalesReturn() {
    if (!id || !invoice) return;
    // CENTRAL-UI-PARITY R5F — die Maske schickt ihre EINGABEN (Zeile + Menge, Weg, Warenfolge,
    // Grund, Notiz, Mitarbeiter, sofort/später). Preis und Steuer aus der Rechnungszeile, Deckel,
    // Gutschrift und Buchung rechnet das Haus; Retoure und Sofort-Erstattung (bei 'credit' IMMER)
    // in EINER Klammer — am Primary wie fern.
    const input = returnCreateInput(id, invoice.lines, returnLines, {
      refundMethod: returnRefundMethod, productDisposition: returnDisposition,
      reason: returnReason, notes: returnNotes, staffId: returnStaffId, refundNow: returnRefundNow,
    });
    if (input.lines.length === 0) {
      alert('Please select at least one position via the checkbox.');
      return;
    }
    const fassung = invoice.revision;
    if (w.remote && !fassung) { w.clear(); alert(fehlertext(nichtAmClient('creating a return (no revision loaded)'))); return; }
    if (!await w.ok('returns.create', {
      local: () => createReturnOnPrimary(input),
      remote: () => returnCreateBody(input, Number(fassung)),
    })) return;
    // Rechnung und Retouren frisch — paid_amount/Status nach der Erstattung.
    loadInvoices();
    loadSalesReturns();
    setShowReturn(false);
  }

  async function handleRecordPayment() {
    if (!id || !invoice) return;
    const amount = parseFloat(paymentAmount);
    if (isNaN(amount) || amount <= 0) return;
    // v0.8.88 — dieselbe Regel wie im Haus, hier nur früher gesagt: gültig, nicht künftig, nicht vor dem Rechnungsdatum.
    const datumFehler = businessDateIssue(paymentDate, 'Payment date') || (!paymentDate ? 'Please choose the payment date' : '')
      || (paymentDate < rechnungstag ? `The payment date cannot be before the invoice date (${fmtDate(rechnungstag)})` : '');
    setPaymentFehler(datumFehler);
    if (datumFehler) return;
    // Wird die Invoice mit dieser Zahlung final? → Number-Type-Dialog vorher.
    // INVOICE-NUMBER-FREEZE — der Dialog „normal oder Sonder" nur, solange noch keine Endnummer vergeben ist.
    const willGoFinal = invoice.status !== 'FINAL' && !invoice.numberFinalizedAt && (invoice.paidAmount + amount) >= invoice.grossAmount - 0.005;
    if (willGoFinal) {
      setPendingFinalPayment({ amount, method: paymentMethod, cardBrand: paymentMethod === 'card' ? cardBrand : undefined, paidDate: paymentDate });
      return;
    }
    // v0.8.88 — dieselbe Hausfolge wie die schließende Zahlung (eine Transaktion, Tag, Prüfungen).
    const zahlung = { invoiceId: id, amount, method: paymentMethod, cardBrand: paymentMethod === 'card' ? cardBrand : undefined, paidDate: paymentDate };
    if (!await w.ok('invoices.record_payment', {
      local: () => recordInvoicePaymentOnPrimary(zahlung),
      remote: () => invoicePaymentBody(zahlung),
    })) return;
    loadInvoices();
    setPaymentOpen(false);
    setPaymentAmount('');
    setPaymentMethod('bank_transfer');
  }

  async function executeFinalPayment(specialMark: boolean) {
    const pending = pendingFinalPayment;
    setPendingFinalPayment(null);
    if (!id || !pending) return;
    // R6E — die Nummernwahl reist als WAHL mit (`specialMarkOnFinal`); die Nummer selbst zieht der
    // Primary aus seinem Zähler (SINV/SRINV bzw. INV/RINV). Am Primary dieselbe Hausfolge in EINER
    // Transaktion — vorher lief diese Zahlung ohne Klammer (verschluckte Buchungsfehler).
    const zahlung = {
      invoiceId: id, amount: pending.amount, method: pending.method, cardBrand: pending.cardBrand,
      specialMarkOnFinal: specialMark, paidDate: pending.paidDate,
    };
    if (!await w.ok('invoices.record_payment', {
      local: () => recordInvoicePaymentOnPrimary(zahlung),
      remote: () => invoicePaymentBody(zahlung),
    })) return;
    loadInvoices();
    setPaymentOpen(false);
    setPaymentAmount('');
    setPaymentMethod('bank_transfer');
  }

  // R6E — der Butterfly-Schalter ist eine eigene, enge Buchung (`invoices.set_butterfly`) statt des
  // allgemeinen `updateInvoice`: am Primary die Hausfolge in der Schreibreihenfolge, fern mit der
  // gesehenen Fassung. Ein Fehler steht in `w.fehler` (oben auf der Seite).
  async function toggleButterfly() {
    if (!invoice) return;
    const next = !invoice.butterfly;
    const fassung = invoice.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('flagging this invoice (no revision loaded)'))); return; }
    const invId = invoice.id;
    if (!await w.ok('invoices.set_butterfly', {
      local: () => setInvoiceButterflyOnPrimary(invId, next, fassung),
      remote: () => invoiceButterflyBody(invId, next, fassung as number),
    })) return;
    loadInvoices();
  }

  // Customer-Credit UI-Slice 1 — Store-Guthaben auf die Rechnung verrechnen.
  // FIFO-Verbrauch + Cap auf den Rest passieren im Store (applyCreditToInvoice);
  // der posted intern recordPayment(method='credit') → DR CUSTOMER_CREDIT / CR AR.
  async function handleApplyCredit() {
    if (!id || !invoice) return;
    const toApply = Math.min(remaining, availableCredit);
    if (toApply <= 0.005) return;
    const fassung = invoice.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('applying credit (no revision loaded)'))); return; }
    if (!await w.ok('invoices.apply_credit', {
      local: () => { applyCreditToInvoice(id, toApply); return {}; },
      remote: () => ({ invoiceId: id, amount: toApply, expectedRevision: fassung }),
    })) return;
    loadInvoices();
    setPaymentOpen(false);
    setPaymentAmount('');
    setPaymentMethod('bank_transfer');
  }

  // ── R4C — eine Zahlung berichtigen bzw. loeschen ────────────────────────
  //
  // Beides ist fassungsbasiert: der Auftrag nennt die Fassung, die dieser Bildschirm gesehen
  // hat. Ohne sie waere jede Berichtigung ein blindes Ueberschreiben dessen, was der Primary
  // inzwischen getan hat.
  async function zahlungBerichtigen(paymentId: string, patch: Record<string, unknown>) {
    if (!id || !invoice) return;
    const fassung = invoice.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('editing a payment (no revision loaded)'))); return; }
    if (!await w.ok('invoices.update_payment', {
      local: () => { updatePayment(paymentId, id, patch as never); return {}; },
      remote: () => ({ invoiceId: id, paymentId, expectedRevision: fassung, ...patch }),
    })) return;
    loadInvoices();
  }

  // Owner 19.11.2026 — das Endrechnungsdatum berichtigen: am Primary die Hausfolge, am PC2 derselbe geprüfte Auftrag.
  // Geprüft und gespeichert wird am Primary (Recht ADMIN, Grund, Fassung, Stichtag, eingereichte Quartale, Nummernjahr).
  async function finalDatumKorrigieren() {
    if (!id || !invoice) return;
    const fassung = invoice.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('correcting the final invoice date (no revision loaded)'))); return; }
    const eingabe = { invoiceId: id, newDate: finalDateValue, reason: finalDateReason, expectedRevision: fassung ?? 0 };
    if (!await w.ok('invoices.correct_final_date', {
      local: () => correctFinalInvoiceDateOnPrimary(eingabe, () => loadInvoices()),
      remote: () => eingabe,
    })) return;
    setFinalDateOpen(false);
    setFinalDateReason('');
    loadInvoices();
  }

  // Owner 10.12.2026 — „Correct VAT": am Primary die Hausfolge, am PC2 derselbe geprüfte Auftrag (invoices.correct_vat).
  // Geprüft und gespeichert am Primary (ADMIN, Grund, Fassung, Sperren); Brutto, Zahlungen, Nummer und Datum bleiben.
  async function vatKorrigieren() {
    if (!id || !invoice) return;
    const fassung = invoice.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('correcting the VAT (no revision loaded)'))); return; }
    const lines = invoice.lines
      .filter((l) => vatFixSchemes[l.id] && vatFixSchemes[l.id] !== l.taxScheme)
      .map((l) => ({ lineId: l.id, taxScheme: vatFixSchemes[l.id] }));
    const eingabe = { invoiceId: id, lines, reason: vatFixReason, expectedRevision: fassung ?? 0 };
    if (!await w.ok('invoices.correct_vat', {
      local: () => correctInvoiceVatOnPrimary(eingabe, () => loadInvoices()),
      remote: () => eingabe,
    })) return;
    setVatFixOpen(false);
    setVatFixReason('');
    loadInvoices();
  }

  async function zahlungLoeschen(paymentId: string) {
    if (!id || !invoice) return;
    const fassung = invoice.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('deleting a payment (no revision loaded)'))); return; }
    if (!await w.ok('invoices.delete_payment', {
      local: async () => { await deleteInvoicePaymentOnPrimary(paymentId, id); return {}; },
      remote: () => ({ invoiceId: id, paymentId, expectedRevision: fassung }),
    })) return;
    loadInvoices();
  }

  // CUSTOMER ACCOUNT B1 — eine Verrechnung aufheben: die Rechnungszahlung geht (Gegenbuchung), das Darlehen ist wieder
  // offen (Gegenzeile), die Verrechnung bleibt als REVERSED stehen. Am Primary die Hausfolge, fern `invoices.delete_payment`.
  async function offsetEntfernen(o: OffsetRef) {
    if (!id || !invoice) return;
    const fassung = invoice.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('removing an offset (no revision loaded)'))); return; }
    if (!await window.confirm(`Remove offset ${o.offsetNumber}? The invoice is open again by ${o.amount.toFixed(3)} BHD and ${o.sourceLabel} is open again by the same amount. No cash moves.`)) return;
    if (!await w.ok('invoices.delete_payment', {
      local: () => reverseDebtOffsetOnPrimary(o.offsetId, 'offset removed'),
      remote: () => ({ invoiceId: id, paymentId: o.invoicePaymentId, expectedRevision: fassung }),
    })) return;
    loadInvoices();
  }

  /**
   * R4C.2 — die Auszahlung einer Erstattung. Fassungsbasiert: der Auftrag nennt die Fassung der
   * RETOURE, die dieser Bildschirm gesehen hat.
   */
  async function erstattungAuszahlen(returnId: string, amount: number, method: typeof refundPayMethod, deductCardFee: boolean) {
    const ret = salesReturns.find((r) => r.id === returnId);
    const fassung = ret?.revision;
    if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('paying out a refund (no revision loaded)'))); return; }
    if (!await w.ok('returns.record_refund_payment', {
      local: async () => { await recordRefundPaymentOnPrimary(returnId, amount, method, undefined, deductCardFee); return {}; },
      remote: () => ({ returnId, amount, method, expectedRevision: fassung, deductCardFee }),
    })) return;
    loadSalesReturns();
    loadInvoices();
    setRefundPayModal(null);
    setRefundPayAmount('');
    setRefundDeductFee(false);
  }

  /**
   * MIXED-INVOICE P1c — „Record refund": die tatsächliche Auszahlung auf den Rückzahlungsanspruch einer Korrektur. Erst
   * hier bewegt sich Kasse/Bank (Tag und Weg). Dieselbe Handlung „Erstattung auszahlen" wie bei einer Rückgabe.
   */
  async function rueckzahlungAuszahlen(creditId: string, amount: number, method: RefundPayoutMethod, date: string) {
    if (!invoice) return;
    const invId = invoice.id;
    if (!await w.ok('returns.record_refund_payment', {
      local: async () => { await recordInvoiceRefundOnPrimary({ creditId, amount, method, paidDate: date }, () => loadInvoices()); return {}; },
      remote: () => ({ invoiceId: invId, creditId, amount, method, date }),
    })) return;
    loadInvoices();
    setRefundOwedOpen(false);
  }

  // INVOICE-A5 — der Beleg zum Drucken (A5, „Tax Invoice"). „PDF" und „Print" öffnen denselben
  // Druckdialog (dort „Als PDF speichern"). Margin-Steuer steht wie bisher nicht auf dem Beleg.
  // Firmendaten und Zahlungswege kommen aus EINEM Lader: am Primary aus seiner Datenbank, auf PC2 bei
  // jedem Druck frisch vom Primary — PC2 hält keine eigene Firmen-Konfiguration.
  async function printInvoice() {
    if (!invoice) return;
    const extras = readsFromPrimary()
      ? (await fetchFromPrimary('page.invoice_print.get', { invoiceId: invoice.id })) as InvoicePrintExtras | null
      : invoicePrintFor(localReadContext(), invoice.id);
    if (!extras?.company) {
      alert('The invoice was not printed: the company information could not be loaded from the main computer. Please try again.');
      return;
    }
    printInvoiceA5(buildInvoiceA5Data({
      company: extras.company,
      invoice: {
        number: formatInvoiceDisplayShort(invoice), status: invoice.status, issuedAt: belegDatum.date, createdAt: invoice.createdAt,
        grossAmount: invoice.grossAmount, paidAmount: invoice.paidAmount,
        // v0.8.114 — aktueller Stand des Artikels; eingefroren nur nach Rückgabe oder späterem Neuverkauf.
        lines: linesForPrint(invoice, invoice.lines, invoices, getReturnedQtyForLine),
      },
      customer,
      products,
      paymentMethods: extras.paymentMethods,
      salesperson: employees.find((e) => e.id === invoice.staffId)?.name,
      logos: invoiceA5Logos(),
    }));
  }
  druckRef.current = printInvoice;

  // Internal VAT export as CSV (for NBR tax reporting)
  function handleExportVat() {
    if (!invoice) return;
    const header = 'Invoice,Date,Product,Tax Scheme,Unit Price (Net),Purchase Price,Margin,VAT Rate,VAT Amount,Line Total';
    const rows = invoice.lines.map(l => {
      const margin = l.taxScheme === 'MARGIN' ? l.unitPrice - l.purchasePriceSnapshot : 0;
      return [
        invoice.invoiceNumber,
        fmtDate(belegDatum.date),
        lineName(l).replace(/,/g, ' '),
        l.taxScheme,
        l.unitPrice.toFixed(3),
        l.purchasePriceSnapshot.toFixed(3),
        margin.toFixed(3),
        l.vatRate,
        l.vatAmount.toFixed(3),
        l.lineTotal.toFixed(3),
      ].join(',');
    });

    // Summary rows
    const marginVat = invoice.lines.filter(l => l.taxScheme === 'MARGIN').reduce((s, l) => s + l.vatAmount, 0);
    const stdVat = invoice.lines.filter(l => l.taxScheme === 'VAT_10').reduce((s, l) => s + l.vatAmount, 0);
    rows.push('');
    rows.push(`,,,,,,,,Total VAT,${invoice.vatAmount.toFixed(3)}`);
    if (marginVat > 0) rows.push(`,,,,,,,,Margin Scheme VAT,${marginVat.toFixed(3)}`);
    if (stdVat > 0) rows.push(`,,,,,,,,Standard VAT,${stdVat.toFixed(3)}`);
    rows.push(`,,,,,,,,Net Revenue,${invoice.netAmount.toFixed(3)}`);
    rows.push(`,,,,,,,,Gross Revenue,${invoice.grossAmount.toFixed(3)}`);

    const csv = [header, ...rows].join('\n');
    exportCsv(`${formatInvoiceDisplayShort(invoice).replace(/[^A-Za-z0-9.\-_]/g, '_')}_VAT.csv`, csv);
  }

  function openPaymentModal() {
    setPaymentAmount(String(remaining > 0 ? remaining.toFixed(2) : ''));
    setPaymentDate(todayIso());
    setPaymentFehler('');
    w.clear();
    setPaymentOpen(true);
  }

  /** BULK METAL V1 — eine Bulk-Zeile heißt wie ihre Beschreibung (der Systemartikel ist nicht in der Liste). */
  function lineName(l: InvoiceLine): string {
    if (l.bulkWeightMg) return l.description || 'Bulk metal';
    const p = lineProductOf(l);
    return p ? productDisplayName(p) : l.productId;
  }

  /** v0.8.114 — der Stand des Artikels, den diese Zeile zeigt: der aktuelle; der eingefrorene nur, wenn der
   *  Artikel aus dieser Zeile zurückgegeben oder danach über eine andere Rechnung neu verkauft wurde. */
  function lineProductOf(l: InvoiceLine): Product | undefined {
    const cur = products.find(p => p.id === l.productId);
    if (!invoice || !l.productSnapshot || !lineUsesFrozenProduct(l, invoice, invoices, getReturnedQtyForLine(l.id))) return cur;
    const snap = l.productSnapshot;
    return { ...(cur ?? {}), id: l.productId, brand: snap.brand ?? '', name: snap.name ?? '', sku: snap.sku ?? undefined,
      categoryId: snap.categoryId ?? cur?.categoryId ?? '', condition: snap.condition ?? undefined, attributes: snap.attributes ?? {} } as Product;
  }

  /** v0.8.114 — die Description des Artikels voll (nicht doppelt zur Zeilenbeschreibung). */
  function lineProductDescription(l: InvoiceLine): string {
    if (l.bulkWeightMg) return '';
    return extraDescription(lineProductOf(l)?.attributes, lineName(l), l.description);
  }

  function renderField(label: string, value: React.ReactNode) {
    return (
      <div className="flex justify-between items-center" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE' }}>
        <span style={{ fontSize: 13, color: '#6B7280' }}>{label}</span>
        <span style={{ fontSize: 13, color: '#0F0F10' }}>{value || '\u2014'}</span>
      </div>
    );
  }

  return (
    <div className="app-content" style={{ background: '#FFFFFF' }}>
      <div style={{ padding: '32px 48px 64px', maxWidth: 1500 }}>

        {/* R4C — der Ausgang jeder Geldhandlung dieser Seite, an einer Stelle. */}
        <WriteError text={w.fehler} />
        {/* REPAIR-PICKUP-DATE — der tatsächliche Abholtag der verknüpften Reparaturen (keine zweite Rechnung). */}
        {abholFrage && pickupReady.length > 0 && (
          <RepairStatusDialog
            repair={pickupReady[0]}
            target="picked_up"
            allowInvoice={false}
            busy={w.busy}
            error={w.fehler}
            note={[
              pickupReady.length > 1 ? `Applies to all ${pickupReady.length} linked repairs (${pickupReady.map(r => r.repairNumber).join(', ')}).` : '',
              pickupNotReady.length ? `Not ready yet — they stay as they are: ${pickupNotReady.map(r => r.repairNumber).join(', ')}.` : '',
            ].filter(Boolean).join(' ')}
            onClose={() => { setAbholFrage(false); w.clear(); }}
            onConfirm={(s) => void markRepairsPickedUp(s.pickedUpDate ?? '')}
          />
        )}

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
              <>
                {perm.canEditInvoices && !isCancelled && <Button variant="secondary" onClick={() => navigate(`/invoices/${invoice.id}/edit`)}><Edit3 size={14} /> Edit</Button>}
                {perm.canEditInvoices && !isCancelled && (
                  <Button
                    variant={invoice.butterfly ? 'primary' : 'ghost'}
                    data-invoice-butterfly={invoice.butterfly ? 'on' : 'off'}
                    disabled={w.busy}
                    onClick={() => { void toggleButterfly(); }}
                    title={invoice.butterfly ? 'Butterfly flag active — excluded from NBR export by default' : 'Flag as Butterfly (exclude from NBR export)'}
                  >
                    <Butterfly size={14} /> Butterfly{invoice.butterfly ? ' ✓' : ''}
                  </Button>
                )}
                <Button variant="secondary" onClick={() => { void printInvoice(); }}><Download size={14} /> PDF</Button>
                <Button variant="secondary" onClick={() => { void printInvoice(); }} className="no-print"><Printer size={14} /> Print</Button>
                <Button variant="ghost" onClick={() => setShowHistory(true)}>History</Button>
                {perm.isOwner && invoice.status === 'FINAL' && !!invoice.numberFinalizedAt && (
                  <Button variant="ghost" data-invoice-correct-final-date disabled={w.busy}
                    onClick={() => { w.clear(); setFinalDateValue(String(belegDatum.date || '').slice(0, 10)); setFinalDateReason(''); setFinalDateOpen(true); }}
                    title="Only if the date of the completing payment was recorded wrongly">
                    Correct final date
                  </Button>
                )}
                {perm.isOwner && (invoice.status === 'FINAL' || invoice.status === 'PARTIAL') && (
                  <Button variant="ghost" data-invoice-correct-vat disabled={w.busy}
                    onClick={() => {
                      w.clear(); setVatFixReason('');
                      setVatFixSchemes(Object.fromEntries(invoice.lines.map((l) => [l.id, l.taxScheme as LineScheme])));
                      setVatFixOpen(true);
                    }}
                    title="Only if the tax scheme of a line was chosen wrongly — the invoice amount stays the same">
                    Correct VAT
                  </Button>
                )}
                {perm.canExportData && <Button variant="ghost" onClick={handleExportVat}><Table size={14} /> VAT Export</Button>}
                {canRecordPayment && perm.canRecordPayments && <Button variant="primary" onClick={openPaymentModal}><CreditCard size={14} /> Record Payment</Button>}
                {/* B2/B3 — derselbe Dialog wie im Kundenkonto: Store Credit, We Borrowed und offene Einkäufe (normal/Kommission). */}
                {canRecordPayment && perm.canRecordPayments && offsetView.settleSources > 0 && (
                  <Button variant="secondary" data-settle-balance onClick={() => { w.clear(); setSettleOpen(true); }}><ArrowLeftRight size={14} /> Settle Balance</Button>
                )}
                {canMarkRepairPickedUp && (
                  <Button variant="primary" data-repair-pickup disabled={w.busy} onClick={() => { w.clear(); setAbholFrage(true); }}>
                    <ExternalLink size={14} /> Mark as Picked Up
                    {pickupReady.length > 1 ? ` (${pickupReady.length})` : ''}
                  </Button>
                )}
                {(() => {
                  // Plan §Returns Fix: Create Return erlauben auch bei PARTIAL (nicht nur FINAL).
                  // Blockieren wenn bereits voll zurückgegeben UND voll erstattet, oder wenn CANCELLED.
                  const sum = getInvoiceReturnSummary(invoice.id, invoice.grossAmount, invoice.paidAmount);
                  const fullyDone = sum.returnState === 'RETURNED' && sum.refundState === 'REFUNDED';
                  const canCreate = !isCancelled && !fullyDone && (invoice.status === 'FINAL' || invoice.status === 'PARTIAL');
                  if (!canCreate) return null;
                  return <Button variant="secondary" onClick={openReturnModal}><RotateCcw size={14} /> Create Return</Button>;
                })()}
                {canCancel && perm.canEditInvoices && <Button variant="danger" onClick={() => setConfirmCancel(true)}><XCircle size={14} /> Cancel</Button>}
                {/* v0.8.124 — Löschen nur für Entwürfe (ohne Zahlung/Buchung/Verknüpfung; der Store prüft hart). */}
                {perm.canDeleteInvoices && invoice.status === 'DRAFT' && !isPaid && <Button variant="danger" {...primaryOnlyDeleteProps()} onClick={() => setConfirmDelete(true)} data-invoice-delete>Delete</Button>}
              </>
          </div>
        </div>

        {/* Hero — 2-Spalten (Bilder | Daten) wenn Produkt-Bilder vorhanden,
            sonst 1-Spalten volle Breite. Bild-Grid: 1=full, 2=1x2, 3-4=2x2, ≥5=2x3 mit "+N more". */}
        <div className="animate-fade-in" style={{
          display: 'grid',
          gridTemplateColumns: lineImages.length > 0 ? '1fr 1fr' : '1fr',
          gap: 32, marginBottom: 40,
        }}>
          {lineImages.length > 0 && (
            <div className="rounded-xl"
              style={{
                height: 400, background: '#F2F7FA', border: '1px solid #E5E9EE',
                overflow: 'hidden',
                display: 'grid',
                gridTemplateColumns: lineImages.length === 1 ? '1fr' : '1fr 1fr',
                gridTemplateRows: lineImages.length <= 2 ? '1fr' : lineImages.length <= 4 ? '1fr 1fr' : '1fr 1fr 1fr',
                gap: 2,
              }}>
              {lineImages.slice(0, 6).map((src, i) => {
                const isLast = i === 5 && lineImages.length > 6;
                return (
                  <div key={i} style={{ position: 'relative', overflow: 'hidden', background: '#FFFFFF' }}>
                    <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    {isLast && (
                      <div style={{
                        position: 'absolute', inset: 0,
                        background: 'rgba(15,15,16,0.55)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        color: '#FFFFFF', fontSize: 18, fontWeight: 600,
                      }}>+{lineImages.length - 5} more</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Key Info */}
          <div>
            {/* Kopf (Owner 17.12.): Invoice Date rechts gegenüber der Rechnungsnummer, etwas kleiner — dasselbe Datum wie im Detailfeld. */}
            <div className="flex justify-between items-end" style={{ gap: 16 }}>
              <div>
                <span className="text-overline">INVOICE</span>
                <h1 className="font-display" style={{ fontSize: 32, color: '#0F0F10', marginTop: 4, lineHeight: 1.2 }}>{formatInvoiceDisplayShort(invoice)}</h1>
              </div>
              <div style={{ textAlign: 'right' }}>
                <span className="text-overline">INVOICE DATE</span>
                <div className="font-display" data-invoice-header-date={belegDatum.kind} style={{ fontSize: 22, color: '#0F0F10', marginTop: 4, lineHeight: 1.2, whiteSpace: 'nowrap' }}>{fmtDate(belegDatum.date)}</div>
              </div>
            </div>
            {customer && (
              <span style={{ fontSize: 15, color: '#4B5563', display: 'block', marginTop: 8 }}>
                {customerFullName(customer)}{customer.company ? ` \u2014 ${customer.company}` : ''}
              </span>
            )}
            <div className="flex items-center gap-4" style={{ marginTop: 12, flexWrap: 'wrap' }}>
              <StatusDot status={invoice.status} label={derivedInvoiceLabel(invoice)} />
              {/* Return-Status Badge — Final/Partial Return/Returned */}
              {(() => {
                const sum = getInvoiceReturnSummary(invoice.id, invoice.grossAmount, invoice.paidAmount);
                if (sum.returnState === 'RETURNED') {
                  return (
                    <span style={{ padding: '3px 10px', borderRadius: 999, fontSize: 11, fontWeight: 500,
                      color: '#DC2626', background: 'rgba(220,38,38,0.08)',
                      border: '1px solid rgba(220,38,38,0.3)' }}>RETURNED</span>
                  );
                }
                if (sum.returnState === 'PARTIAL_RETURN') {
                  return (
                    <span style={{ padding: '3px 10px', borderRadius: 999, fontSize: 11, fontWeight: 500,
                      color: '#D97706', background: 'rgba(217,119,6,0.08)',
                      border: '1px solid rgba(217,119,6,0.3)' }}>PARTIAL RETURN</span>
                  );
                }
                return null;
              })()}
              {invoice.butterfly && (
                <span title="Butterfly — excluded from NBR export"
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 4,
                    padding: '3px 10px', borderRadius: 999,
                    fontSize: 11, fontWeight: 500,
                    color: '#AA956E',
                    background: 'rgba(170,149,110,0.10)',
                    border: '1px solid rgba(170,149,110,0.35)',
                  }}>
                  <Butterfly size={12} /> Butterfly
                </span>
              )}
              <span className="font-mono" style={{ fontSize: 13, color: '#6B7280' }}>{invoice.currency}</span>
            </div>

            {/* Financial Summary */}
            <div style={{ marginTop: 28, borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
              <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                <span className="text-overline">NET AMOUNT</span>
                <span className="font-display" style={{ fontSize: 20, color: '#4B5563' }}><Bhd v={invoice.netAmount}/> BHD</span>
              </div>
              {invoice.taxSchemeSnapshot === 'mixed' ? (
                <>
                  {(() => {
                    const marginLines = invoice.lines.filter(l => l.taxScheme === 'MARGIN');
                    const standardLines = invoice.lines.filter(l => l.taxScheme === 'VAT_10');
                    const exemptLines = invoice.lines.filter(l => l.taxScheme === 'ZERO');
                    return <>
                      {marginLines.length > 0 && (
                        <div className="flex justify-between items-baseline" style={{ marginBottom: 6 }}>
                          <span className="text-overline" style={{ fontSize: 10 }}>VAT MARGIN SCHEME ({marginLines.length} items)</span>
                          <span className="font-mono" style={{ fontSize: 14, color: '#AA956E' }}><Bhd v={marginLines.reduce((s, l) => s + l.vatAmount, 0)}/> BHD</span>
                        </div>
                      )}
                      {standardLines.length > 0 && (
                        <div className="flex justify-between items-baseline" style={{ marginBottom: 6 }}>
                          <span className="text-overline" style={{ fontSize: 10 }}>VAT STANDARD 10% ({standardLines.length} items)</span>
                          <span className="font-mono" style={{ fontSize: 14, color: '#AA956E' }}><Bhd v={standardLines.reduce((s, l) => s + l.vatAmount, 0)}/> BHD</span>
                        </div>
                      )}
                      {exemptLines.length > 0 && (
                        <div className="flex justify-between items-baseline" style={{ marginBottom: 6 }}>
                          <span className="text-overline" style={{ fontSize: 10 }}>EXEMPT ({exemptLines.length} items)</span>
                          <span className="font-mono" style={{ fontSize: 14, color: '#6B7280' }}>0.00 BHD</span>
                        </div>
                      )}
                    </>;
                  })()}
                  <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                    <span className="text-overline">TOTAL VAT</span>
                    <span className="font-mono" style={{ fontSize: 16, color: '#AA956E' }}><Bhd v={invoice.vatAmount}/> BHD</span>
                  </div>
                </>
              ) : (
                <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                  <span className="text-overline">
                    {invoice.taxSchemeSnapshot === 'MARGIN' ? 'VAT (MARGIN SCHEME)' : invoice.taxSchemeSnapshot === 'VAT_10' ? `VAT (${invoice.vatRateSnapshot}%)` : 'VAT (ZERO)'}
                  </span>
                  <span className="font-mono" style={{ fontSize: 16, color: '#AA956E' }}><Bhd v={invoice.vatAmount}/> BHD</span>
                </div>
              )}
              <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                <span className="text-overline">GROSS TOTAL</span>
                <span className="font-display" style={{ fontSize: 26, color: '#0F0F10' }}><Bhd v={invoice.grossAmount}/> BHD</span>
              </div>
              <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 10, marginTop: 4 }}>
                {creditedTotal > 0 && (
                  <div className="flex justify-between items-baseline" style={{ marginBottom: 6 }}>
                    <span className="text-overline" style={{ color: '#FF8730' }}>CREDITED (CN)</span>
                    <span className="font-mono" style={{ fontSize: 14, color: '#FF8730' }}>−<Bhd v={creditedTotal}/> BHD</span>
                  </div>
                )}
                {(() => {
                  const payList = zahlungen;
                  const hasPayments = payList.length > 0;
                  return (
                    <div style={{ marginBottom: 6 }}>
                      <button
                        type="button"
                        onClick={() => hasPayments && setPaidExpanded(v => !v)}
                        disabled={!hasPayments}
                        style={{
                          width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                          background: 'transparent', border: 'none', padding: 0,
                          cursor: hasPayments ? 'pointer' : 'default',
                        }}
                        title={hasPayments ? (paidExpanded ? 'Hide payment breakdown' : 'Show payment breakdown') : ''}
                      >
                        <span className="flex items-center" style={{ gap: 6 }}>
                          <span className="text-overline">PAID</span>
                          {hasPayments && (
                            <ChevronDown size={11} color="#6B7280"
                              style={{ transform: paidExpanded ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.15s' }} />
                          )}
                        </span>
                        <span className="font-mono" style={{ fontSize: 16, color: '#7EAA6E' }}><Bhd v={invoice.paidAmount}/> BHD</span>
                      </button>
                      {hasPayments && paidExpanded && (
                        <div style={{
                          marginTop: 8, padding: '6px 10px',
                          background: '#F9FAFB', borderRadius: 6,
                          border: '1px solid #E5E9EE',
                        }}>
                          {payList.map(p => {
                            const methodLabel = paymentMethodDisplay(p.method);
                            return (
                              <div key={p.id} className="flex justify-between items-center" data-invoice-payment-method={p.method}
                                style={{ padding: '6px 0', borderBottom: '1px solid #EEF0F2' }}>
                                <div className="flex items-center" style={{ gap: 8, minWidth: 0 }}>
                                  <span style={{ fontSize: 11, color: '#4B5563' }}>{fmtDate(p.receivedAt)}</span>
                                  <span style={{
                                    padding: '1px 7px', borderRadius: 999,
                                    fontSize: 9, fontWeight: 500,
                                    background: 'rgba(110,138,170,0.1)', color: '#6E8AAA',
                                    border: '1px solid rgba(110,138,170,0.25)',
                                    textTransform: 'uppercase', letterSpacing: '0.04em',
                                  }}>{methodLabel}</span>
                                  {p.notes && <span style={{ fontSize: 10, color: '#9CA3AF', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.notes}</span>}
                                </div>
                                <span className="font-mono" style={{ fontSize: 12, color: '#16A34A' }}>+<Bhd v={p.amount}/> BHD</span>
                              </div>
                            );
                          })}
                          {perm.canRecordPayments && (
                            <div style={{ paddingTop: 6, textAlign: 'right' }}>
                              <button onClick={() => setPaymentsModal(true)} className="cursor-pointer"
                                style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 10, padding: 0 }}>
                                Manage payments →
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}
                <div className="flex justify-between items-baseline">
                  <span className="text-overline">REMAINING</span>
                  <span className="font-mono" style={{ fontSize: 16, color: remaining > 0 ? '#AA6E6E' : '#7EAA6E' }}><Bhd v={Math.max(0, remaining)}/> BHD</span>
                </div>
                <InvoiceOffsetList offsets={offsetView.offsets} canRemove={perm.canRecordPayments && !isCancelled} busy={w.busy}
                  onRemove={(o) => { void offsetEntfernen(o); }} />
                {/* MIXED-INVOICE P1c — was aus einer Überzahlung nach einer Korrektur steht: Guthaben oder Rückzahlungsanspruch. */}
                {invoice.editOverpay && invoice.editOverpay.kind === 'credit' && invoice.editOverpay.open > 0.0005 && (
                  <div className="flex justify-between items-baseline" style={{ marginTop: 6 }} data-invoice-overpay-credit>
                    <span className="text-overline">CUSTOMER CREDIT (OVERPAID)</span>
                    <span className="font-mono" style={{ fontSize: 14, color: '#7EAA6E' }}><Bhd v={invoice.editOverpay.open}/> BHD</span>
                  </div>
                )}
                {invoice.editOverpay && invoice.editOverpay.kind === 'refund' && (
                  <div style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, background: invoice.editOverpay.open > 0.0005 ? 'rgba(220,38,38,0.05)' : '#F2F7FA',
                    border: `1px solid ${invoice.editOverpay.open > 0.0005 ? 'rgba(220,38,38,0.25)' : '#E5E9EE'}` }} data-invoice-refund-owed>
                    <div className="flex justify-between items-baseline">
                      <span className="text-overline">{invoice.editOverpay.open > 0.0005 ? 'REFUND OWED TO CUSTOMER' : 'REFUNDED'}</span>
                      <span className="font-mono" style={{ fontSize: 14, color: invoice.editOverpay.open > 0.0005 ? '#DC2626' : '#6B7280' }}>
                        <Bhd v={invoice.editOverpay.open > 0.0005 ? invoice.editOverpay.open : invoice.editOverpay.amount}/> BHD
                      </span>
                    </div>
                    {invoice.editOverpay.payouts.map(p => (
                      <div key={p.id} className="flex justify-between" style={{ fontSize: 11, color: '#6B7280', marginTop: 4 }}>
                        <span>{fmtDate(p.paidAt)} · refund paid out · {p.method === 'cash' ? 'Cash' : p.method === 'bank' ? 'Bank' : 'Benefit'}</span>
                        <span className="font-mono">−<Bhd v={p.amount}/> BHD</span>
                      </div>
                    ))}
                    {invoice.editOverpay.open > 0.0005 && (
                      <div className="flex justify-between items-center" style={{ marginTop: 6, gap: 8 }}>
                        <span style={{ fontSize: 11, color: '#6B7280' }}>Open until paid out — cash and bank have not moved yet.</span>
                        {perm.canRecordPayments && (
                          <Button variant="secondary" data-invoice-record-refund onClick={() => {
                            setRefundOwedAmount(invoice.editOverpay!.open.toFixed(3)); setRefundOwedOpen(true);
                          }}>Record refund</Button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {(invoice.tipAmount || 0) > 0 && (
                  <div className="flex justify-between items-baseline" style={{ marginTop: 6 }}>
                    <span className="text-overline" style={{ color: '#0F0F10' }}>TIP</span>
                    <span className="font-mono" style={{ fontSize: 14, color: '#0F0F10' }}><Bhd v={invoice.tipAmount || 0}/> BHD</span>
                  </div>
                )}
              </div>
            </div>

            {/* Tax Scheme */}
            <div style={{ marginTop: 16, padding: '12px 14px', background: '#FFFFFF', borderRadius: 8, border: '1px solid #E5E9EE' }}>
              <div className="flex justify-between items-center" style={{ marginBottom: invoice.taxSchemeSnapshot === 'mixed' ? 8 : 0 }}>
                <span style={{ fontSize: 12, color: '#6B7280' }}>Tax Scheme</span>
                <span style={{ fontSize: 12, color: invoice.taxSchemeSnapshot === 'mixed' ? '#AA956E' : '#0F0F10' }}>
                  {invoice.taxSchemeSnapshot === 'MARGIN' ? 'Margin Scheme' : invoice.taxSchemeSnapshot === 'VAT_10' ? 'VAT 10%' : invoice.taxSchemeSnapshot === 'mixed' ? 'Mixed (per item)' : 'Zero'}
                </span>
              </div>
              {invoice.taxSchemeSnapshot === 'mixed' && (() => {
                const marginLines = invoice.lines.filter(l => l.taxScheme === 'MARGIN');
                const standardLines = invoice.lines.filter(l => l.taxScheme === 'VAT_10');
                const marginVat = marginLines.reduce((s, l) => s + l.vatAmount, 0);
                const standardVat = standardLines.reduce((s, l) => s + l.vatAmount, 0);
                return (
                  <>
                    {marginLines.length > 0 && (
                      <div className="flex justify-between" style={{ fontSize: 11, marginTop: 4 }}>
                        <span style={{ color: '#6B7280' }}>Margin Scheme ({marginLines.length} items)</span>
                        <span className="font-mono" style={{ color: '#AA956E' }}><Bhd v={marginVat}/> BHD VAT</span>
                      </div>
                    )}
                    {standardLines.length > 0 && (
                      <div className="flex justify-between" style={{ fontSize: 11, marginTop: 4 }}>
                        <span style={{ color: '#6B7280' }}>Standard VAT ({standardLines.length} items)</span>
                        <span className="font-mono" style={{ color: '#AA956E' }}><Bhd v={standardVat}/> BHD VAT</span>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>

        {/* Content Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>

          {/* Invoice Lines */}
          <Card>
            <span className="text-overline" style={{ marginBottom: 16 }}>INVOICE LINES</span>
            <div style={{ marginTop: 16 }}>
              {invoice.lines.length === 0 && (
                <p style={{ fontSize: 13, color: '#6B7280' }}>No line items</p>
              )}
              {invoice.lines.map((line, idx) => {
                const returnedQty = getReturnedQtyForLine(line.id);
                const lineQty = Math.max(1, line.quantity || 1);
                const fullyReturned = returnedQty >= lineQty;
                const partiallyReturned = returnedQty > 0 && returnedQty < lineQty;
                const lineProduct = lineProductOf(line);
                const lineDesc = lineProductDescription(line);
                const lineSpecs = getProductSpecs(lineProduct, categories);
                return (
                <div key={line.id} style={{
                  padding: '12px 0',
                  borderBottom: idx < invoice.lines.length - 1 ? '1px solid #E5E9EE' : 'none',
                  background: fullyReturned ? 'rgba(220,38,38,0.04)' : partiallyReturned ? 'rgba(217,119,6,0.04)' : 'transparent',
                  marginLeft: -8, marginRight: -8, paddingLeft: 8, paddingRight: 8, borderRadius: 6,
                }}>
                  <div className="flex justify-between items-start" style={{ marginBottom: 6 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <span style={{ fontSize: 13, color: '#0F0F10', fontWeight: 500, textDecoration: fullyReturned ? 'line-through' : 'none', textDecorationColor: '#DC2626' }}>
                        {(line.quantity || 1) > 1 && (
                          <span className="font-mono" style={{
                            marginRight: 8, padding: '1px 6px', borderRadius: 3,
                            fontSize: 11, color: '#AA956E',
                            background: 'rgba(170,149,110,0.1)',
                            border: '1px solid rgba(170,149,110,0.3)',
                          }}>{line.quantity}×</span>
                        )}
                        {lineName(line)}
                      </span>
                      {/* BULK METAL V1 — nur intern: Gewicht, Lot, COGS (nie auf dem Beleg). */}
                      {line.bulkWeightMg ? (
                        <span data-bulk-line-badge style={{ marginLeft: 8, padding: '2px 8px', borderRadius: 999, fontSize: 10, color: '#4B5563', background: '#F2F7FA', border: '1px solid #E5E9EE', cursor: 'pointer' }}
                          title="Bulk metal — open Bulk Metals" onClick={() => navigate('/bulk-metals')}>
                          BULK · {line.bulkLotNo ? `${line.bulkLotNo} · ` : ''}{(line.bulkWeightMg / 1000).toFixed(3)} g{perm.isAdmin && line.bulkCogsFils !== null && line.bulkCogsFils !== undefined ? ` · COGS ${(line.bulkCogsFils / 1000).toFixed(3)}` : ''}
                        </span>
                      ) : null}
                      {/* Return-Markierung am Line-Item */}
                      {returnedQty > 0 && (
                        <span style={{
                          marginLeft: 8, padding: '2px 8px', borderRadius: 999,
                          fontSize: 10, fontWeight: 500,
                          color: fullyReturned ? '#DC2626' : '#D97706',
                          background: fullyReturned ? 'rgba(220,38,38,0.1)' : 'rgba(217,119,6,0.1)',
                          border: `1px solid ${fullyReturned ? 'rgba(220,38,38,0.3)' : 'rgba(217,119,6,0.3)'}`,
                        }}>
                          {fullyReturned ? `RETURNED (${returnedQty}/${lineQty})` : `${returnedQty}/${lineQty} RETURNED`}
                        </span>
                      )}
                      {line.description && !line.bulkWeightMg && <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginTop: 2 }}>{line.description}</span>}
                      {lineDesc && <span data-invoice-line-description style={{ fontSize: 12, color: '#374151', display: 'block', marginTop: 2, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{lineDesc}</span>}
                      {/* Produkt-Specs (Brand/Model/SKU/Color/Karat/Size/...) — dass der
                          User sofort sieht WAS verkauft wurde, nicht nur den Namen. */}
                      {lineSpecs.length > 0 && (
                        <div style={{
                          display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                          columnGap: 16, rowGap: 1,
                          marginTop: 4, fontSize: 10, color: '#444',
                        }}>
                          {lineSpecs.map((s, i) => (
                            <div key={i} style={{ display: 'flex', gap: 4, lineHeight: 1.4 }}>
                              <span style={{ color: '#9CA3AF' }}>{s.label}:</span>
                              <span style={{ color: '#374151', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.value}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    <span className="font-mono" style={{ fontSize: 13, color: fullyReturned ? '#6B7280' : '#0F0F10', whiteSpace: 'nowrap', textDecoration: fullyReturned ? 'line-through' : 'none', marginLeft: 12 }}><Bhd v={line.lineTotal}/> BHD</span>
                  </div>
                  <div className="flex items-center gap-4" style={{ fontSize: 11, color: '#6B7280' }}>
                    <span style={{
                      fontSize: 9, padding: '1px 6px', borderRadius: 3, fontWeight: 500, letterSpacing: '0.04em',
                      background: line.taxScheme === 'MARGIN' ? 'rgba(170,149,110,0.1)' : line.taxScheme === 'VAT_10' ? 'rgba(110,138,170,0.1)' : 'rgba(107,107,115,0.1)',
                      color: line.taxScheme === 'MARGIN' ? '#AA956E' : line.taxScheme === 'VAT_10' ? '#6E8AAA' : '#6B7280',
                      border: `1px solid ${line.taxScheme === 'MARGIN' ? 'rgba(170,149,110,0.2)' : line.taxScheme === 'VAT_10' ? 'rgba(110,138,170,0.2)' : 'rgba(107,107,115,0.2)'}`,
                      textTransform: 'uppercase',
                    }}>{line.taxScheme === 'MARGIN' ? 'Margin' : line.taxScheme === 'VAT_10' ? 'Std 10%' : 'Exempt'}</span>
                    <span>Unit: <span className="font-mono" style={{ color: '#4B5563' }}><Bhd v={line.unitPrice}/></span></span>
                    {line.taxScheme === 'MARGIN' && (
                      <span>Margin: <span className="font-mono" style={{ color: '#4B5563' }}><Bhd v={line.unitPrice - line.purchasePriceSnapshot}/></span></span>
                    )}
                    <span>VAT: <span className="font-mono" style={{ color: '#AA956E' }}><Bhd v={line.vatAmount}/></span></span>
                  </div>
                </div>
                );
              })}
            </div>
          </Card>

          {/* Details & Margin */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
            {/* Details */}
            <Card>
              <span className="text-overline" style={{ marginBottom: 16 }}>DETAILS</span>
              <div style={{ marginTop: 16 }}>
                {renderField('Invoice Number', formatInvoiceDisplay(invoice))}
                {renderField('Status', <StatusDot status={invoice.status} label={derivedInvoiceLabel(invoice)} />)}
                {renderField('Invoice Date', <span data-invoice-detail-date={belegDatum.kind}>{fmtDate(belegDatum.date)}</span>)}
                {belegDatum.differs && renderField('Provisional', <span data-invoice-detail-provisional>{fmtDate(belegDatum.issued)}</span>)}
                {renderField('Created', fmtDate(invoice.createdAt))}
                {invoice.staffId && renderField('Staff',
                  (() => {
                    const e = employees.find(x => x.id === invoice.staffId);
                    return e ? (
                      <span style={{ cursor: 'pointer', color: '#3D7FFF', textDecoration: 'underline' }}
                        onClick={() => navigate(`/employees/${e.id}`)}>
                        {e.name}{e.role ? ` · ${e.role}` : ''}
                      </span>
                    ) : '—';
                  })()
                )}
                {invoice.offerId && renderField('Linked Offer', invoice.offerId.slice(0, 8) + '...')}

                {invoice.notes ? (
                  <div style={{ marginTop: 16 }}>
                    <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Notes</span>
                    <p style={{ fontSize: 13, color: '#4B5563', lineHeight: 1.6 }}>{invoice.notes}</p>
                  </div>
                ) : null}
              </div>
            </Card>

            {/* Margin Info */}
            <Card>
              <span className="text-overline" style={{ marginBottom: 16 }}>MARGIN ANALYSIS</span>
              <div style={{ marginTop: 16 }}>
                <div className="flex justify-between items-center" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE' }}>
                  <span style={{ fontSize: 13, color: '#6B7280' }}>Purchase Snapshot</span>
                  <span className="font-mono" style={{ fontSize: 13, color: '#4B5563' }}>
                    {invoice.purchasePriceSnapshot != null ? <><Bhd v={invoice.purchasePriceSnapshot}/> BHD</> : '\u2014'}
                  </span>
                </div>
                <div className="flex justify-between items-center" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE' }}>
                  <span style={{ fontSize: 13, color: '#6B7280' }}>Sale Snapshot</span>
                  <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}>
                    {invoice.salePriceSnapshot != null ? <><Bhd v={invoice.salePriceSnapshot}/> BHD</> : '\u2014'}
                  </span>
                </div>
                {/* PURCHASE-EDIT D1 \u2014 die Rechnung bleibt, wie sie war; eine Einstandskorrektur aus dem Einkauf
                    berichtigt den Gewinn wirtschaftlich (gebucht als eigener Beleg, die Steuerzahlen bleiben). */}
                {invoice.costCorrection ? (
                  <>
                    <div className="flex justify-between items-center" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE' }}>
                      <span style={{ fontSize: 13, color: '#6B7280' }}>Margin at sale</span>
                      <span className="font-mono" style={{ fontSize: 13, color: '#4B5563' }}>
                        {invoice.marginSnapshot != null ? <><Bhd v={invoice.marginSnapshot}/> BHD</> : '\u2014'}
                      </span>
                    </div>
                    <div className="flex justify-between items-center" data-testid="invoice-cost-correction" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE' }}>
                      <span style={{ fontSize: 13, color: '#B45309' }}>Margin from cost correction (purchase edit)</span>
                      <span className="font-mono" style={{ fontSize: 13, color: '#B45309' }}>
                        {-invoice.costCorrection > 0 ? '+' : ''}<Bhd v={-invoice.costCorrection}/> BHD
                      </span>
                    </div>
                  </>
                ) : null}
                <div className="flex justify-between items-center" style={{ padding: '10px 0' }}>
                  <span style={{ fontSize: 13, color: '#6B7280' }}>{invoice.costCorrection ? 'Corrected margin' : 'Margin'}</span>
                  <span className="font-mono" data-testid="invoice-effective-margin" style={{ fontSize: 15, color: effectiveMargin(invoice) >= 0 ? '#7EAA6E' : '#AA6E6E' }}>
                    {invoice.marginSnapshot != null ? <><Bhd v={effectiveMargin(invoice)}/> BHD</> : '\u2014'}
                  </span>
                </div>
                {invoice.costCorrection ? (
                  <div style={{ fontSize: 11, color: '#6B7280', marginTop: 4 }}>
                    The invoice itself is unchanged. A possible VAT effect is marked for the accountant and not added to any VAT return.
                  </div>
                ) : null}
              </div>
            </Card>

          </div>
        </div>

        {/* Returns + Refund Section — sichtbar wenn Returns existieren */}
        {(() => {
          const sum = getInvoiceReturnSummary(invoice.id, invoice.grossAmount, invoice.paidAmount);
          if (sum.returns.length === 0) return null;
          return (
            <div style={{ marginTop: 24 }}>
              <Card>
                <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
                  <span className="text-overline">RETURNS &amp; REFUNDS</span>
                  <div className="flex items-center gap-3">
                    <span style={{ fontSize: 11, color: '#6B7280' }}>
                      Return Status: <strong style={{ color: sum.returnState === 'RETURNED' ? '#DC2626' : '#D97706' }}>
                        {sum.returnState.replace(/_/g, ' ')}
                      </strong>
                    </span>
                    <span style={{ fontSize: 11, color: '#6B7280' }}>
                      Refund: <strong style={{
                        color: sum.refundState === 'REFUNDED' ? '#7EAA6E'
                          : sum.refundState === 'PARTIALLY_REFUNDED' ? '#D97706' : '#DC2626'
                      }}>
                        {sum.refundState.replace(/_/g, ' ')}
                      </strong>
                    </span>
                  </div>
                </div>
                {/* Summary numbers */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12, marginBottom: 16, padding: '12px 14px', background: '#F7F5EE', borderRadius: 8 }}>
                  <div>
                    <span style={{ fontSize: 10, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Return Amount</span>
                    <div className="font-mono" style={{ fontSize: 16, color: '#0F0F10', marginTop: 2 }}><Bhd v={sum.totalReturned}/> BHD</div>
                  </div>
                  <div>
                    <span style={{ fontSize: 10, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Refund Paid</span>
                    <div className="font-mono" style={{ fontSize: 16, color: '#7EAA6E', marginTop: 2 }}><Bhd v={sum.totalRefundPaid}/> BHD</div>
                  </div>
                  <div>
                    <span style={{ fontSize: 10, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Outstanding Refund</span>
                    <div className="font-mono" style={{ fontSize: 16, color: sum.outstandingRefund > 0 ? '#DC2626' : '#6B7280', marginTop: 2 }}><Bhd v={sum.outstandingRefund}/> BHD</div>
                  </div>
                </div>
                {/* Per-Return Details */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {sum.returns.map(r => {
                    // Cash-Outstanding pro Return: max das was Customer überzahlt hat,
                    // proportional auf diesen Return runtergebrochen, minus bereits gezahlt.
                    // Vereinfachung: wenn invoice-weite outstanding=0 ist, ist auch pro Return 0.
                    const ownedTotal = Math.max(0, r.totalAmount - (r.refundPaidAmount || 0));
                    const outstanding = sum.outstandingRefund <= 0.01 ? 0 : ownedTotal;
                    const lineProductNames = r.lines.map(l => {
                      const p = products.find(pp => pp.id === l.productId);
                      return p ? `${l.quantity}× ${productDisplayName(p)}` : `${l.quantity}× —`;
                    }).join(', ');
                    const linkedCN = creditNotes.find(cn => cn.salesReturnId === r.id);
                    return (
                      <div key={r.id} style={{ padding: '12px 14px', border: '1px solid #E5E9EE', borderRadius: 8 }}>
                        <div className="flex justify-between items-start" style={{ marginBottom: 8 }}>
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10', fontWeight: 500 }}>{r.returnNumber}</span>
                              {linkedCN && (
                                <Link to={`/credit-notes/${linkedCN.id}`} className="cursor-pointer flex items-center gap-1"
                                  style={{ fontSize: 11, color: '#FF8730', textDecoration: 'none', padding: '2px 8px', borderRadius: 999, border: '1px solid rgba(255,135,48,0.3)', background: 'rgba(255,135,48,0.06)' }}
                                  onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,135,48,0.12)')}
                                  onMouseLeave={e => (e.currentTarget.style.background = 'rgba(255,135,48,0.06)')}>
                                  {linkedCN.creditNoteNumber}
                                  <ExternalLink size={9} style={{ opacity: 0.7 }} />
                                </Link>
                              )}
                              {(() => {
                                // Wenn nichts auszuzahlen ist (Customer hat nicht gezahlt), aber Return existiert → SETTLED.
                                const effectiveStatus = outstanding <= 0.01 && r.refundStatus !== 'PARTIALLY_REFUNDED' ? 'SETTLED' : r.refundStatus;
                                const colorMap: Record<string, { fg: string; bg: string }> = {
                                  REFUNDED: { fg: '#7EAA6E', bg: 'rgba(126,170,110,0.1)' },
                                  SETTLED:  { fg: '#7EAA6E', bg: 'rgba(126,170,110,0.1)' },
                                  PARTIALLY_REFUNDED: { fg: '#D97706', bg: 'rgba(217,119,6,0.1)' },
                                  PENDING_REFUND: { fg: '#DC2626', bg: 'rgba(220,38,38,0.1)' },
                                  NOT_REFUNDED: { fg: '#DC2626', bg: 'rgba(220,38,38,0.1)' },
                                };
                                const { fg, bg } = colorMap[effectiveStatus] || colorMap.PENDING_REFUND;
                                return (
                                  <span title={effectiveStatus === 'SETTLED' ? 'No cash refund needed — customer never paid' : undefined}
                                    style={{ fontSize: 10, padding: '2px 8px', borderRadius: 999, color: fg, background: bg, border: `1px solid ${fg}30` }}>
                                    {effectiveStatus.replace(/_/g, ' ')}
                                  </span>
                                );
                              })()}
                            </div>
                            <span style={{ fontSize: 11, color: '#6B7280', display: 'block', marginTop: 2 }}>
                              Return Date: {r.returnDate} {r.refundPaidDate ? ` · Refund Date: ${r.refundPaidDate}` : ''}
                            </span>
                          </div>
                          <div style={{ textAlign: 'right' }}>
                            <span className="font-mono" style={{ fontSize: 14, color: '#DC2626' }}>−<Bhd v={r.totalAmount}/> BHD</span>
                            {r.refundPaidAmount > 0 && (
                              <span style={{ fontSize: 11, color: '#7EAA6E', display: 'block', marginTop: 2 }}>
                                Paid: <Bhd v={r.refundPaidAmount}/> {r.refundMethod ? `(${r.refundMethod})` : ''}
                              </span>
                            )}
                          </div>
                        </div>
                        {/* Returned items */}
                        <div style={{ fontSize: 11, color: '#4B5563', marginBottom: 6 }}>
                          <span style={{ color: '#6B7280' }}>Items: </span>{lineProductNames}
                        </div>
                        {r.reason && (
                          <div style={{ fontSize: 11, color: '#4B5563', marginBottom: 6 }}>
                            <span style={{ color: '#6B7280' }}>Reason: </span>{r.reason}
                          </div>
                        )}
                        {/* Action — Record Refund Payment (Plan §Returns Fix: Modal statt window.prompt) */}
                        {outstanding > 0 && perm.canRecordPayments && r.refundStatus !== 'REFUNDED' && (
                          <div className="flex gap-2 items-center" style={{ marginTop: 8 }}>
                            <span style={{ fontSize: 11, color: '#DC2626' }}>Outstanding: <span className="font-mono"><Bhd v={outstanding}/> BHD</span></span>
                            <button onClick={() => {
                              // Industry-Standard: Cash-Refund max = was Customer tatsächlich gezahlt hat.
                              const customerPaid = invoice.paidAmount || 0;
                              const cappedDefault = Math.min(outstanding, customerPaid);
                              // Slice 5 — Karten-Info der Original-Invoice fuer die 3-Wege-Refund-UI.
                              const ci = getInvoiceCardInfo(r.invoiceId);
                              setRefundPayModal({ returnId: r.id, outstanding: cappedDefault, cardPaid: ci.cardPaid, cardBrand: ci.brand });
                              setRefundPayAmount(cappedDefault.toFixed(3));
                              setRefundPayMethod((r.refundMethod as 'cash' | 'bank' | 'card' | 'benefit' | 'credit' | 'other') || 'bank');
                              setRefundDeductFee(false);
                            }}
                              className="cursor-pointer" style={{ padding: '4px 10px', fontSize: 11, border: '1px solid #7EAA6E', color: '#7EAA6E', borderRadius: 4, background: 'none' }}>
                              Record Refund Payment
                            </button>
                          </div>
                        )}
                        {/* Owner-only: einheitlicher Cancel-Pfad (Storno → REJECTED, alle Wirkungen reversiert) */}
                        {perm.isOwner && (() => {
                          const cb = getReturnCancelability(r.id);
                          return (
                            <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed #E5E9EE' }}>
                              {cb.canCancel ? (
                                <button data-return-cancel-open onClick={() => {
                                  w.clear();
                                  setCancelReturnModal({ returnId: r.id, returnNumber: r.returnNumber, needsStockWarning: cb.needsStockWarning });
                                  setCancelReturnReason('');
                                }}
                                  className="cursor-pointer" style={{ padding: '4px 10px', fontSize: 11, border: '1px solid #DC2626', color: '#DC2626', borderRadius: 4, background: 'none' }}>
                                  Cancel Return
                                </button>
                              ) : (
                                <span style={{ fontSize: 11, color: '#9CA3AF' }} title={cb.blockReason || undefined}>
                                  Cannot cancel: {cb.blockReason}
                                </span>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })}
                </div>
              </Card>
            </div>
          );
        })()}
      </div>

      {/* Manage Payments Modal */}
      <Modal open={paymentsModal} onClose={() => setPaymentsModal(false)} title={`Payments — ${formatInvoiceDisplayShort(invoice)}`} width={680}>
        {(() => {
          const list = zahlungen;
          if (list.length === 0) {
            return <p style={{ fontSize: 13, color: '#6B7280', padding: '20px 0' }}>No payments recorded yet.</p>;
          }
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <p style={{ fontSize: 12, color: '#6B7280' }}>
                Edit date or amount: click the fields and confirm with Enter. Change the method with Change method (with a reason; corrected on the original day). Delete on the right.
              </p>
              <div style={{ border: '1px solid #E5E9EE', borderRadius: 8, overflow: 'hidden' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1.5fr 0.5fr', gap: 8, padding: '8px 12px', background: '#F2F7FA', fontSize: 10, color: '#6B7280', textTransform: 'uppercase' }}>
                  <span>Date</span><span>Amount (BHD)</span><span>Method</span><span>Notes</span><span></span>
                </div>
                {list.map(p => (p.method === 'debt_offset' || offsetView.offsets.some(x => x.invoicePaymentId === p.id && x.status === 'ACTIVE')) ? (
                  // CUSTOMER ACCOUNT B1/C — eine Verrechnung (Darlehen oder Store Credit aus „Settle Balance") wird nicht geändert, nur als Ganzes aufgehoben.
                  <div key={p.id} data-manage-payment-offset style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1.5fr 0.5fr', gap: 8, padding: '8px 12px', borderTop: '1px solid #E5E9EE', alignItems: 'center', fontSize: 12 }}>
                    <span>{fmtDate(p.receivedAt)}</span>
                    <span className="font-mono"><Bhd v={p.amount}/></span>
                    <span>{paymentMethodLabel(p.method)}</span>
                    <span style={{ color: '#6B7280' }}>{p.notes || 'Offset – no cash'}</span>
                    {(() => {
                      const o = offsetView.offsets.find(x => x.invoicePaymentId === p.id && x.status === 'ACTIVE');
                      return o ? (
                        <button onClick={() => { void offsetEntfernen(o); }} title="Remove offset" data-manage-offset-remove
                          className="cursor-pointer" style={{ padding: '4px 8px', fontSize: 12, background: 'none', border: '1px solid #D5D9DE', borderRadius: 4, color: '#AA6E6E' }}>×</button>
                      ) : <span />;
                    })()}
                  </div>
                ) : (
                  <div key={p.id} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1.5fr 0.5fr', gap: 8, padding: '8px 12px', borderTop: '1px solid #E5E9EE', alignItems: 'center' }}>
                    <input type="date" defaultValue={(p.receivedAt || '').split('T')[0]}
                      onBlur={e => { if (e.target.value && id) void zahlungBerichtigen(p.id, { receivedAt: new Date(e.target.value).toISOString() }); }}
                      style={{ padding: '4px 6px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 4 }} />
                    <input type="number" step="0.001" defaultValue={p.amount}
                      onBlur={e => { if (id) void zahlungBerichtigen(p.id, { amount: parseFloat(e.target.value) || 0 }); }}
                      className="font-mono" style={{ padding: '4px 6px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 4 }} />
                    {/* v0.8.123 — der Weg wird nicht mehr per Auswahl geändert, sondern mit „Change method" (Owner, Grund, Originaltag). */}
                    <div data-manage-payment-method={p.id} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, alignItems: 'flex-start' }}>
                      <span>{paymentMethodLabel(p.method)}{(p as { cardBrand?: string | null }).cardBrand && p.method === 'card' ? ` (${(p as { cardBrand?: string | null }).cardBrand})` : ''}</span>
                      <ChangePaymentMethod kind="invoice" paymentId={p.id} currentMethod={p.method}
                        currentCardBrand={(p as { cardBrand?: string | null }).cardBrand ?? null}
                        revision={invoice.revision} onDone={() => loadInvoices()} />
                    </div>
                    <input defaultValue={p.notes || ''}
                      onBlur={e => { if (id) void zahlungBerichtigen(p.id, { notes: e.target.value }); }}
                      placeholder="Notes" style={{ padding: '4px 6px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 4 }} />
                    <button onClick={async () => { if (await window.confirm('Delete this payment? Status wird neu berechnet.')) { if (id) void zahlungLoeschen(p.id); } }}
                      className="cursor-pointer" style={{ padding: '4px 8px', fontSize: 12, background: 'none', border: '1px solid #D5D9DE', borderRadius: 4, color: '#AA6E6E' }}>×</button>
                  </div>
                ))}
              </div>
              <div className="flex justify-end" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
                <Button variant="primary" onClick={() => setPaymentsModal(false)}>Close</Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Record Payment Modal */}
      <Modal open={paymentOpen} onClose={() => setPaymentOpen(false)} title="Record Payment" width={440}>
        <div style={{ marginBottom: 20 }}>
          <p style={{ fontSize: 13, color: '#6B7280', marginBottom: 16 }}>
            Outstanding: <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={remaining}/> BHD</span>
          </p>
          <Input
            label="AMOUNT (BHD)"
            type="number"
            value={paymentAmount}
            onChange={e => setPaymentAmount(e.target.value)}
            step="0.01"
            min="0.01"
            max={String(remaining)}
          />
          <div style={{ marginTop: 16 }}>
            <Input
              label="PAYMENT DATE"
              type="date"
              value={paymentDate}
              min={rechnungstag}
              max={latestBusinessDate()}
              onChange={e => { setPaymentDate(e.target.value); setPaymentFehler(''); }}
              data-record-payment-date
            />
          </div>
          <div style={{ marginTop: 16 }}>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>PAYMENT METHOD</span>
            <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
              {PAYMENT_METHODS.map(m => (
                <button
                  key={m.value}
                  onClick={() => setPaymentMethod(m.value)}
                  className="cursor-pointer"
                  style={{
                    padding: '6px 14px', fontSize: 12, borderRadius: 6,
                    border: paymentMethod === m.value ? '1px solid #0F0F10' : '1px solid #D5D9DE',
                    background: paymentMethod === m.value ? 'rgba(15,15,16,0.08)' : 'transparent',
                    color: paymentMethod === m.value ? '#0F0F10' : '#6B7280',
                  }}
                >{m.label}</button>
              ))}
            </div>
            {/* v0.7.26 — Karten-Brand bei Card-Zahlung (Normal / Amex / Debit, je eigener Satz in Settings). */}
            {paymentMethod === 'card' && (
              <div className="flex gap-2" style={{ marginTop: 10 }}>
                {CARD_BRAND_OPTIONS.map(b => {
                  const on = cardBrand === b.id;
                  return (
                    <button key={b.id} type="button" onClick={() => setCardBrand(b.id)}
                      className="cursor-pointer"
                      style={{ padding: '6px 14px', fontSize: 12, borderRadius: 6,
                        border: on ? '1px solid #0F0F10' : '1px solid #D5D9DE',
                        background: on ? 'rgba(15,15,16,0.08)' : 'transparent',
                        color: on ? '#0F0F10' : '#6B7280',
                      }}>{b.label}</button>
                  );
                })}
              </div>
            )}
          </div>
          {/* Customer-Credit UI-Slice 1 — Store-Guthaben verrechnen. Bewusst KEIN
              PAYMENT_METHODS-Eintrag (PaymentMethod-Typ bleibt unberührt); eigener
              Pfad über applyCreditToInvoice (FIFO + Cap auf Rest im Store). */}
          {availableCredit > 0.005 && remaining > 0.005 && (
            <div data-testid="store-credit-block" style={{ marginTop: 16, padding: '12px 14px', background: '#F7F5EE', borderRadius: 8 }}>
              <div style={{ fontSize: 12, color: '#4B5563', marginBottom: 10 }}>
                Store-Guthaben verfügbar: <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={availableCredit}/> BHD</span>
              </div>
              <Button variant="secondary" fullWidth onClick={() => void handleApplyCredit()} disabled={w.busy} data-apply-credit>
                Guthaben verrechnen (<Bhd v={Math.min(remaining, availableCredit)}/> BHD)
              </Button>
            </div>
          )}
        </div>
        {(paymentFehler || (paymentOpen && w.fehler)) && (
          <p style={{ fontSize: 12, color: '#AA6E6E', marginBottom: 12 }} data-record-payment-error>{paymentFehler || w.fehler}</p>
        )}
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setPaymentOpen(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => void handleRecordPayment()} disabled={w.busy} data-record-payment>Confirm Payment</Button>
        </div>
      </Modal>

      {/* Cancel Confirmation Modal — Plan §Sales §14 */}
      <Modal open={confirmCancel} onClose={() => setConfirmCancel(false)} title="Cancel Invoice" width={460}>
        <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 12 }}>
          Cancel invoice <strong style={{ color: '#0F0F10' }}>{formatInvoiceDisplayShort(invoice)}</strong>?
        </p>
        <div style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12, color: '#4B5563', marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}>• Products will be released back to IN_STOCK ({invoice.lines.length} item{invoice.lines.length > 1 ? 's' : ''}).</div>
          {invoice.paidAmount > 0 ? (
            <div>• Refund of <strong style={{ color: '#0F0F10' }}>{invoice.paidAmount.toFixed(3)} BHD</strong> will be recorded as Sales Return.</div>
          ) : (
            <div>• No payment received, so no refund will be issued.</div>
          )}
        </div>
        {invoice.paidAmount > 0 && (
          <div style={{ marginBottom: 20 }}>
            <span className="text-overline" style={{ display: 'block', marginBottom: 6 }}>REFUND METHOD</span>
            <div className="flex gap-2">
              {INVOICE_CANCEL_REFUND_METHODS.map(m => (
                <button key={m} onClick={() => setCancelRefundMethod(m)}
                  className="cursor-pointer rounded" style={{
                    padding: '6px 14px', fontSize: 12,
                    border: `1px solid ${cancelRefundMethod === m ? '#0F0F10' : '#D5D9DE'}`,
                    color: cancelRefundMethod === m ? '#0F0F10' : '#6B7280',
                    background: cancelRefundMethod === m ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : 'Benefit'}</button>
              ))}
            </div>
          </div>
        )}
        <WriteError text={w.fehler} />
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setConfirmCancel(false)}>Keep Invoice</Button>
          <Button variant="danger" onClick={() => void handleCancelInvoice()} disabled={w.busy} data-invoice-cancel>Cancel Invoice</Button>
        </div>
      </Modal>

      {/* Owner 19.11.2026 — Correct final invoice date (ADMIN) */}
      <Modal open={finalDateOpen} onClose={() => { setFinalDateOpen(false); w.clear(); }} title="Correct final invoice date" width={480}>
        <p style={{ fontSize: 13, color: '#4B5563', marginBottom: 12 }}>
          Only when the date of the payment that completed <strong style={{ color: '#0F0F10' }}>{formatInvoiceDisplayShort(invoice)}</strong> was
          recorded wrongly. That payment and the final invoice date move together; the invoice number stays. List, detail page, PDF and
          NBR export then show the corrected date. Nothing is sent to the customer.
        </p>
        <div style={{ fontSize: 12, color: '#6B7280', marginBottom: 12 }} data-final-date-current>
          Current final date: <strong style={{ color: '#0F0F10' }}>{fmtDate(belegDatum.date)}</strong>
        </div>
        <Input label="CORRECT DATE *" type="date" value={finalDateValue} max={new Date().toISOString().slice(0, 10)}
          data-final-date-input onChange={e => setFinalDateValue(e.target.value)} />
        <div style={{ height: 12 }} />
        <Input label="REASON *" placeholder="what was recorded wrongly" value={finalDateReason}
          data-final-date-reason onChange={e => setFinalDateReason(e.target.value)} />
        <div style={{ fontSize: 11, color: '#6B7280', margin: '10px 0 16px' }}>
          Refused (nothing changes) if a day lies before the accounting opening date or in a filed/paid VAT quarter, if the completing
          payment is not unique. The invoice number never changes, also across the year end.
        </div>
        <WriteError text={w.fehler} />
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => { setFinalDateOpen(false); w.clear(); }}>Close</Button>
          <Button variant="primary" data-final-date-save disabled={w.busy || !finalDateValue || finalDateReason.trim().length < 3}
            onClick={() => void finalDatumKorrigieren()}>Correct date</Button>
        </div>
      </Modal>

      {/* Owner 10.12.2026 — Correct VAT (ADMIN) */}
      <Modal open={vatFixOpen} onClose={() => { setVatFixOpen(false); w.clear(); }} title="Correct VAT" width={600}>
        <p style={{ fontSize: 13, color: '#4B5563', marginBottom: 12 }}>
          Only when the tax scheme of a line of <strong style={{ color: '#0F0F10' }}>{formatInvoiceDisplayShort(invoice)}</strong> was
          chosen wrongly. The invoice amount, the customer balance, payments, number and date stay the same; only the VAT split, net
          revenue and profit follow the new scheme. No credit or debit note is created.
        </p>
        <div data-vat-fix-lines style={{ marginBottom: 12 }}>
          {invoice.lines.map((l) => {
            const p = products.find((x) => x.id === l.productId);
            const label = l.description || (p ? productDisplayName(p) : l.productId);
            const neu = vatFixSchemes[l.id] ?? (l.taxScheme as LineScheme);
            const split = vatSplitKeepingGross(l.lineTotal, l.purchasePriceSnapshot || 0, l.quantity || 1, neu);
            return (
              <div key={l.id} data-vat-fix-line={l.id} style={{ padding: '8px 0', borderBottom: '1px solid #E5E9EE' }}>
                <div className="flex justify-between" style={{ fontSize: 12, marginBottom: 6 }}>
                  <span style={{ color: '#0F0F10' }}>{label}</span>
                  <span className="font-mono" style={{ color: '#4B5563' }}>
                    <Bhd v={l.lineTotal} /> BHD · VAT <Bhd v={l.vatAmount} />{neu !== l.taxScheme && <> → <strong><Bhd v={split.vatAmount} /></strong></>}
                  </span>
                </div>
                <div className="flex gap-2">
                  {VAT_SCHEMES.map((s) => (
                    <button key={s} type="button" data-vat-fix-scheme={`${l.id}:${s}`} aria-pressed={neu === s}
                      onClick={() => setVatFixSchemes({ ...vatFixSchemes, [l.id]: s })}
                      style={{ padding: '5px 10px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
                        border: `1px solid ${neu === s ? '#0F0F10' : '#D5D9DE'}`, color: neu === s ? '#0F0F10' : '#6B7280',
                        background: neu === s ? 'rgba(15,15,16,0.06)' : 'transparent' }}>
                      {s === 'ZERO' ? 'Zero-rated (0 %)' : s === 'MARGIN' ? 'Margin scheme' : 'VAT 10 %'}{s === l.taxScheme ? ' (current)' : ''}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        <Input label="REASON *" placeholder="why the tax scheme was wrong" value={vatFixReason}
          data-vat-fix-reason onChange={e => setVatFixReason(e.target.value)} />
        <div style={{ fontSize: 11, color: '#6B7280', margin: '10px 0 16px' }}>
          Refused (nothing changes) for a cancelled invoice, an invoice with a return or credit note, an agent share already paid or
          offset, a booking day before the accounting opening date or an invoice in a filed/paid VAT quarter.
        </div>
        <WriteError text={w.fehler} />
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => { setVatFixOpen(false); w.clear(); }}>Close</Button>
          <Button variant="primary" data-vat-fix-save
            disabled={w.busy || vatFixReason.trim().length < 3 || !invoice.lines.some((l) => vatFixSchemes[l.id] && vatFixSchemes[l.id] !== l.taxScheme)}
            onClick={() => void vatKorrigieren()}>Correct VAT</Button>
        </div>
      </Modal>

      {/* Delete Confirmation */}
      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete Invoice" width={400}>
        <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 20 }}>
          Permanently delete <strong style={{ color: '#0F0F10' }}>{formatInvoiceDisplayShort(invoice)}</strong>? This cannot be undone.
        </p>
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="danger" onClick={handleDeleteInvoice}>Delete</Button>
        </div>
      </Modal>

      {/* Print Receipt — CUSTOMER-FACING (konform) */}
      <div className="print-receipt" style={{ display: 'none' }}>
        <style>{`@media print { .print-receipt { display: block !important; } .no-print, .app-content > div:first-child { display: none !important; } }`}</style>
        <div className="receipt-header">
          <img src={logoUrl} alt="Lataif Jewellery" style={{ width: '25%', maxWidth: 200, height: 'auto', display: 'block', margin: '0 auto 8px' }} />
          <p>Luxury Trading</p>
          <p>Manama, Bahrain</p>
        </div>
        <div className="receipt-meta">
          <div><span>Invoice:</span><span>{formatInvoiceDisplayShort(invoice)}</span></div>
          <div><span>Date:</span><span>{fmtDate(belegDatum.date)}</span></div>
          {customer && <div><span>Client:</span><span>{customerFullName(customer)}</span></div>}
        </div>
        <div className="receipt-lines">
          {invoice.lines.map(line => {
            // Plan §Print — Specs als 2-Spalten-Mini-Grid (kompakt + ästhetisch).
            const product = lineProductOf(line);
            const specs = getProductSpecs(product, categories);
            const receiptDesc = lineProductDescription(line);
            const DescLine = receiptDesc ? <div style={{ fontSize: '9px', color: '#333', marginTop: 2, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{receiptDesc}</div> : null;
            const SpecsGrid = specs.length > 0 ? (
              <div style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                columnGap: 16, rowGap: 1,
                marginTop: 4, fontSize: '9px',
                color: '#444',
              }}>
                {specs.map((s, i) => (
                  <div key={i} style={{ display: 'flex', gap: 4, lineHeight: 1.35, breakInside: 'avoid' }}>
                    <span style={{ color: '#999', minWidth: 0 }}>{s.label}:</span>
                    <span style={{ color: '#222', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.value}</span>
                  </div>
                ))}
              </div>
            ) : null;

            if (line.taxScheme === 'MARGIN') {
              return (
                <div key={line.id} className="receipt-line" style={{ flexDirection: 'column' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span className="receipt-line-name">{lineName(line)}</span>
                    <span><Bhd v={line.lineTotal}/> BHD</span>
                  </div>
                  {DescLine}
                  {SpecsGrid}
                </div>
              );
            }
            return (
              <div key={line.id} className="receipt-line" style={{ flexDirection: 'column' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span className="receipt-line-name">{lineName(line)}</span>
                  <span><Bhd v={line.lineTotal}/> BHD</span>
                </div>
                {DescLine}
                {SpecsGrid}
                <div style={{ fontSize: '9px', color: '#888', display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
                  <span>Net: <Bhd v={line.unitPrice}/></span>
                  <span>VAT 10%: <Bhd v={line.vatAmount}/></span>
                </div>
              </div>
            );
          })}
        </div>
        <div className="receipt-totals">
          {(() => {
            const stdLines = invoice.lines.filter(l => l.taxScheme === 'VAT_10');
            const stdVat = stdLines.reduce((s, l) => s + l.vatAmount, 0);
            const hasStandard = stdLines.length > 0;
            return <>
              {hasStandard && <div><span>VAT (10%):</span><span><Bhd v={stdVat}/> BHD</span></div>}
            </>;
          })()}
          <div className="receipt-grand-total"><span>TOTAL:</span><span><Bhd v={invoice.grossAmount}/> BHD</span></div>
          {invoice.paidAmount > 0 && <div><span>Paid:</span><span><Bhd v={invoice.paidAmount}/> BHD</span></div>}
          {remaining > 0 && <div><span>Due:</span><span><Bhd v={remaining}/> BHD</span></div>}
        </div>
        <div className="receipt-footer">
          <p>Thank you for your business</p>
        </div>
      </div>

      <HistoryDrawer
        open={showHistory}
        onClose={() => setShowHistory(false)}
        entityType="invoices"
        entityId={invoice.id}
        title={`History · ${formatInvoiceDisplayShort(invoice)}`}
      />

      {/* Plan §Returns Fix — Refund Payment Modal (statt browserprompt) */}
      <Modal open={!!refundPayModal} onClose={() => setRefundPayModal(null)} title="Record Refund Payment" width={420}>
        {refundPayModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ padding: 12, background: '#F2F7FA', borderRadius: 8, border: '1px solid #E5E9EE' }}>
              <span className="text-overline" style={{ marginBottom: 4, display: 'block' }}>OUTSTANDING</span>
              <div className="font-mono" style={{ fontSize: 18, color: '#DC2626' }}>
                <Bhd v={refundPayModal.outstanding}/> BHD
              </div>
            </div>
            <Input required label="AMOUNT (BHD)" type="number" step="0.001"
              value={refundPayAmount}
              onChange={e => setRefundPayAmount(e.target.value)} />
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>METHOD</span>
              <div className="flex gap-2 flex-wrap" style={{ marginTop: 6 }}>
                {/* L-01 — 'credit' (Store-Guthaben) entfernt bis sauber modelliert. */}
                {(['cash', 'bank', 'card', 'benefit', 'other'] as const).map(m => {
                  const active = refundPayMethod === m;
                  const label = m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : m === 'card' ? 'Card' : m === 'benefit' ? 'Benefit' : 'Other';
                  return (
                    <button key={m} type="button" onClick={() => setRefundPayMethod(m)}
                      className="cursor-pointer rounded"
                      style={{ padding: '8px 14px', fontSize: 12,
                        border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                        color: active ? '#0F0F10' : '#6B7280',
                        background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                      }}>{label}</button>
                  );
                })}
              </div>
            </div>
            {/* Slice 5 — 3-Wege-Karten-Refund: nur wenn die Original-Invoice per Karte gezahlt wurde. */}
            {refundPayModal.cardPaid > 0 && (() => {
              const baseAmt = Math.min(parseFloat(refundPayAmount) || 0, refundPayModal.cardPaid);
              let fee = 0;
              try { fee = computeCardFee(currentBranchId(), baseAmt, refundPayModal.cardBrand); } catch { fee = 0; }
              if (refundPayMethod === 'card') {
                return (
                  <div style={{ padding: 10, background: '#F2F7FA', borderRadius: 8, border: '1px solid #E5E9EE', fontSize: 12, color: '#4B5563' }}>
                    Original paid by {refundPayModal.cardBrand === 'amex' ? 'Amex' : 'card'}. The proportional processing fee{' '}
                    <b><Bhd v={fee}/> BHD</b> is refunded too (original card payment reversed).
                  </div>
                );
              }
              if (refundPayMethod === 'cash' || refundPayMethod === 'bank') {
                const net = Math.max(0, (parseFloat(refundPayAmount) || 0) - fee);
                return (
                  <label className="flex items-start gap-2" style={{ fontSize: 12, color: '#4B5563', cursor: 'pointer' }}>
                    <input type="checkbox" checked={refundDeductFee} onChange={e => setRefundDeductFee(e.target.checked)} style={{ marginTop: 2 }} />
                    <span>Deduct card fee <b><Bhd v={fee}/> BHD</b> from refund (customer bears it).{' '}
                      {refundDeductFee && <>Net paid out: <b><Bhd v={net}/> BHD</b></>}</span>
                  </label>
                );
              }
              return null;
            })()}
            <div className="flex justify-end gap-3" style={{ paddingTop: 8, borderTop: '1px solid #E5E9EE' }}>
              <Button variant="ghost" onClick={() => setRefundPayModal(null)}>Cancel</Button>
              <Button variant="primary" disabled={w.busy} data-record-refund onClick={() => {
                const amt = parseFloat(refundPayAmount);
                if (!amt || amt <= 0) return;
                const capped = Math.min(amt, refundPayModal.outstanding);
                // deductCardFee nur bei cash/bank relevant; bei 'card' erstattet der Store die Gebuehr ohnehin.
                void erstattungAuszahlen(refundPayModal.returnId, capped, refundPayMethod, refundDeductFee);
              }}>Record Payment</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* MIXED-INVOICE P1c — Auszahlung auf den Rückzahlungsanspruch aus einer Rechnungskorrektur. */}
      <Modal open={refundOwedOpen} onClose={() => setRefundOwedOpen(false)} title="Record Refund to Customer" width={440}>
        {invoice.editOverpay && invoice.editOverpay.kind === 'refund' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-invoice-refund-modal>
            <div style={{ padding: 12, background: '#F2F7FA', borderRadius: 8, border: '1px solid #E5E9EE' }}>
              <span className="text-overline" style={{ marginBottom: 4, display: 'block' }}>REFUND OWED</span>
              <div className="font-mono" style={{ fontSize: 18, color: '#DC2626' }}><Bhd v={invoice.editOverpay.open}/> BHD</div>
            </div>
            <Input required label="AMOUNT (BHD)" type="number" step="0.001" value={refundOwedAmount}
              onChange={e => setRefundOwedAmount(e.target.value)} data-invoice-refund-amount />
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>METHOD</span>
              <div className="flex gap-2 flex-wrap" style={{ marginTop: 6 }}>
                {REFUND_PAYOUT_METHODS.map(m => {
                  const active = refundOwedMethod === m;
                  return (
                    <button key={m} type="button" onClick={() => setRefundOwedMethod(m)} data-invoice-refund-method={m}
                      className="cursor-pointer rounded"
                      style={{ padding: '8px 14px', fontSize: 12, border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                        color: active ? '#0F0F10' : '#6B7280', background: active ? 'rgba(15,15,16,0.06)' : 'transparent' }}>
                      {m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : 'Benefit'}
                    </button>
                  );
                })}
              </div>
            </div>
            <Input label="PAID OUT ON" type="date" value={refundOwedDate} max={latestBusinessDate()}
              onChange={e => setRefundOwedDate(e.target.value)} data-invoice-refund-date />
            <div style={{ fontSize: 11, color: '#6B7280' }}>Cash/bank moves on this date. What is not paid out stays an open refund owed to the customer.</div>
            <div className="flex justify-end gap-3" style={{ paddingTop: 8, borderTop: '1px solid #E5E9EE' }}>
              <Button variant="ghost" onClick={() => setRefundOwedOpen(false)}>Cancel</Button>
              <Button variant="primary" disabled={w.busy} data-invoice-refund-confirm onClick={() => {
                const amt = parseFloat(refundOwedAmount);
                if (!amt || amt <= 0) return;
                void rueckzahlungAuszahlen(invoice.editOverpay!.creditId, Math.round(amt * 1000) / 1000, refundOwedMethod, refundOwedDate);
              }}>Confirm Refund</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Cancel Return Modal (Owner-only Storno → REJECTED, alle Wirkungen reversiert) */}
      <Modal open={!!cancelReturnModal} onClose={() => setCancelReturnModal(null)} title="Cancel Return" width={460}>
        {cancelReturnModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ fontSize: 13, color: '#4B5563' }}>
              Cancel return <b>{cancelReturnModal.returnNumber}</b>? This reverses its inventory, COGS, VAT,
              credit note and customer-credit effects. The return is kept as <b>REJECTED</b> (history preserved)
              and the invoice becomes editable again.
            </div>
            {cancelReturnModal.needsStockWarning && (
              <div style={{ padding: 10, background: 'rgba(217,119,6,0.08)', border: '1px solid rgba(217,119,6,0.3)', borderRadius: 8, fontSize: 12, color: '#92400E' }}>
                {'⚠'} This return used a <b>Keep-as-own / Return-to-owner</b> disposition. The stock reversal is
                best-effort; please verify inventory and consignment status manually afterwards.
              </div>
            )}
            <Input required label="REASON" value={cancelReturnReason} data-return-cancel-reason
              onChange={e => setCancelReturnReason(e.target.value)}
              placeholder="Why is this return being cancelled?" />
            {/* R6E — der Ausgang des Stornos, im Dialog selbst (die Seitenanzeige liegt hinter ihm). */}
            <WriteError text={w.fehler} />
            <div className="flex justify-end gap-3" style={{ paddingTop: 8, borderTop: '1px solid #E5E9EE' }}>
              <Button variant="ghost" onClick={() => setCancelReturnModal(null)}>Keep Return</Button>
              <Button variant="primary" data-return-cancel-confirm
                disabled={!cancelReturnReason.trim() || w.busy}
                onClick={async () => {
                  // R6E — EINE Buchung `returns.cancel`: am Primary die Hausfolge (Owner der Sitzung,
                  // EINE Klammer), auf PC2 der geprüfte Auftrag mit der gesehenen Fassung. Der Dialog
                  // schließt nur, wenn es wirklich geglückt ist.
                  const grund = cancelReturnReason.trim();
                  if (!grund) return;
                  const returnId = cancelReturnModal.returnId;
                  const fassung = salesReturns.find((x) => x.id === returnId)?.revision;
                  if (w.remote && !fassung) { alert(fehlertext(nichtAmClient('cancelling this return (no revision loaded)'))); return; }
                  if (!await w.ok('returns.cancel', {
                    local: () => cancelReturn(returnId, grund),
                    remote: () => ({ returnId, expectedRevision: fassung, reason: grund }),
                  })) return;
                  loadSalesReturns(); loadInvoices(); loadCreditNotes(); loadProducts();
                  setCancelReturnModal(null);
                  setCancelReturnReason('');
                }}
                style={{ background: '#DC2626' }}>
                Cancel Return
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Sales Return Modal (Plan §Returns) */}
      <Modal open={showReturn} onClose={() => setShowReturn(false)} title="Return from Customer (RET)" width={720}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <p style={{ fontSize: 12, color: '#6B7280' }}>
            Plan §Returns: Pick the positions the customer returns. The product gets the chosen status. Refund flows from Cash/Bank.
          </p>

          {/* Linked existing returns */}
          {salesReturns.filter(r => r.invoiceId === invoice.id).length > 0 && (
            <div style={{ padding: '10px 14px', background: '#F2F7FA', borderRadius: 8, border: '1px solid #E5E9EE' }}>
              <span className="text-overline" style={{ marginBottom: 4, display: 'block' }}>PREVIOUS RETURNS</span>
              {salesReturns.filter(r => r.invoiceId === invoice.id).map(r => (
                <div key={r.id} className="flex justify-between" style={{ fontSize: 12, padding: '4px 0' }}>
                  <span className="font-mono" style={{ color: '#0F0F10' }}>{r.returnNumber}</span>
                  <span style={{ color: '#6B7280' }}>{r.status}</span>
                  <span className="font-mono" style={{ color: '#DC2626' }}><Bhd v={r.totalAmount}/> BHD</span>
                </div>
              ))}
            </div>
          )}

          <div style={{ border: '1px solid #E5E9EE', borderRadius: 8, overflow: 'hidden' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '32px minmax(0,2fr) minmax(0,0.8fr) minmax(0,1fr) minmax(0,1fr)', gap: 10, padding: '10px 12px', background: '#F2F7FA', borderBottom: '1px solid #E5E9EE' }}>
              {['', 'PRODUCT', 'QTY', 'UNIT PRICE (incl. VAT)', 'TOTAL (incl. VAT)'].map(h => (
                <span key={h} className="text-overline" style={{ fontSize: 10 }}>{h}</span>
              ))}
            </div>
            {invoice.lines.map(l => {
              // Gross-Unit-Preis = das was der Kunde pro Stück gezahlt hat (inkl. VAT).
              const grossUnit = l.lineTotal / Math.max(1, l.quantity);
              // Restliche Return-Quantity nach Abzug bereits zurückgegebener — keine Doppel-Returns.
              const alreadyReturned = getReturnedQtyForLine(l.id);
              const remainingQty = Math.max(0, l.quantity - alreadyReturned);
              const fullyReturned = remainingQty <= 0.005;
              const r = returnLines[l.id] || { include: false, quantity: Math.min(1, remainingQty), unitPrice: grossUnit };
              if (fullyReturned) {
                // Vollständig zurückgegebene Lines werden als "✓ already returned" angezeigt — disabled.
                return (
                  <div key={l.id} style={{ display: 'grid', gridTemplateColumns: '32px minmax(0,2fr) minmax(0,0.8fr) minmax(0,1fr) minmax(0,1fr)', gap: 10, padding: '10px 12px', borderBottom: '1px solid #E5E9EE', alignItems: 'center', background: '#F8FAFC', opacity: 0.6 }}>
                    <input type="checkbox" checked={false} disabled style={{ cursor: 'not-allowed' }} />
                    <span style={{ fontSize: 12, color: '#6B7280', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {lineName(l)}
                      <span style={{ marginLeft: 8, fontSize: 10, color: '#16A34A', fontWeight: 500 }}>✓ already returned</span>
                    </span>
                    <span className="font-mono" style={{ fontSize: 11, color: '#9CA3AF' }}>{alreadyReturned} / {l.quantity}</span>
                    <span className="font-mono" style={{ fontSize: 11, color: '#9CA3AF' }}>—</span>
                    <span className="font-mono" style={{ fontSize: 11, color: '#9CA3AF' }}>—</span>
                  </div>
                );
              }
              return (
                <div key={l.id} style={{ display: 'grid', gridTemplateColumns: '32px minmax(0,2fr) minmax(0,0.8fr) minmax(0,1fr) minmax(0,1fr)', gap: 10, padding: '10px 12px', borderBottom: '1px solid #E5E9EE', alignItems: 'center' }}>
                  <input type="checkbox" checked={r.include} onChange={e => setReturnLines({ ...returnLines, [l.id]: { ...r, include: e.target.checked } })} />
                  <span style={{ fontSize: 12, color: '#0F0F10', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {lineName(l)}
                    {alreadyReturned > 0 && (
                      <span style={{ marginLeft: 8, fontSize: 10, color: '#FF8730' }}>({alreadyReturned} of {l.quantity} returned)</span>
                    )}
                  </span>
                  <input type="number" value={r.quantity} min={0} max={remainingQty} step={movesPieceStock(l.productId) ? 1 : 0.01}
                    onChange={e => {
                      const v = Math.max(0, Math.min(remainingQty, parseFloat(e.target.value) || 0));
                      setReturnLines({ ...returnLines, [l.id]: { ...r, quantity: v } });
                    }}
                    title={`Max ${remainingQty} (already returned: ${alreadyReturned})`}
                    className="font-mono" style={{ padding: '4px 8px', fontSize: 12, background: 'transparent', border: '1px solid #D5D9DE', borderRadius: 4, color: '#0F0F10', minWidth: 0, width: '100%' }} />
                  <input type="number" step="0.01" value={r.unitPrice} onChange={e => setReturnLines({ ...returnLines, [l.id]: { ...r, unitPrice: parseFloat(e.target.value) || 0 } })}
                    className="font-mono" style={{ padding: '4px 8px', fontSize: 12, background: 'transparent', border: '1px solid #D5D9DE', borderRadius: 4, color: '#0F0F10', minWidth: 0, width: '100%' }} />
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}><Bhd v={r.quantity * r.unitPrice}/></span>
                </div>
              );
            })}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>REFUND METHOD</span>
              <div className="flex gap-2" style={{ marginTop: 6, flexWrap: 'wrap' }}>
                {/* Customer-Credit UI-Slice 2 — 'credit' wieder aktiv (L-01 via Credit-Modell behoben):
                    createReturn→approveReturn→createCreditNote legt customer_credits-Row + CR CUSTOMER_CREDIT an.
                    Refund-Timing wird bei 'credit' auf sofort erzwungen (siehe handleCreateReturn). */}
                {(['cash', 'bank', 'card', 'benefit', 'credit', 'other'] as const).map(m => {
                  const active = returnRefundMethod === m;
                  const label = m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank Transfer' : m === 'card' ? 'Card' : m === 'benefit' ? 'Benefit' : m === 'credit' ? 'Store Credit' : 'Other';
                  return (
                    <button key={m} onClick={() => setReturnRefundMethod(m)} className="cursor-pointer rounded" data-return-refund-method={m} data-return-refund-active={active ? '1' : '0'}
                      style={{ padding: '7px 14px', fontSize: 12,
                        border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                        color: active ? '#0F0F10' : '#6B7280',
                        background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                      }}>{label}</button>
                  );
                })}
              </div>
              {(() => {
                // Variante C — woher die Zahlung kam, sagt die Maske; die Wahl bleibt beim Benutzer.
                const v = suggestReturnRefund(zahlungen);
                if (v.basis === 'none') return null;
                return (
                  <p data-return-refund-suggestion={v.basis} style={{ fontSize: 11, color: '#6B7280', margin: '6px 0 0' }}>
                    {v.basis === 'all_store_credit'
                      ? 'This invoice was paid with store credit — Store Credit is suggested. A money refund can still be chosen.'
                      : `Paid partly with store credit (${v.storeCredit.toFixed(3)} BHD) and partly otherwise (${v.other.toFixed(3)} BHD). A return has one refund method — choose it; Store Credit is not preselected because the refund cannot be assigned to the store-credit part.`}
                  </p>
                );
              })()}
            </div>

            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>PRODUCT DISPOSITION</span>
              {(() => {
                // Plan §Commission §13: wenn Consignment-Ware zurückkommt, zwei zusätzliche Optionen.
                const includedLineIds = Object.keys(returnLines).filter(k => returnLines[k].include);
                const includedProductIds = invoice.lines.filter(l => includedLineIds.includes(l.id)).map(l => l.productId);
                const hasConsignment = products.some(p => includedProductIds.includes(p.id) && p.sourceType === 'CONSIGNMENT');
                const options: { id: ProductDisposition; label: string; hint?: string }[] = [
                  { id: 'IN_STOCK', label: 'Back to Stock' },
                  { id: 'UNDER_REPAIR', label: 'Under Repair' },
                  { id: 'WRITE_OFF', label: 'Write Off' },
                ];
                if (hasConsignment) {
                  options.push({ id: 'RETURN_TO_OWNER', label: 'Return to Owner', hint: 'Plan §Commission §13A' });
                  options.push({ id: 'KEEP_AS_OWN', label: 'Keep (→ OWN)', hint: 'Plan §Commission §13B — purchase_price = sale_price' });
                }
                return (
                  <div className="flex gap-2" style={{ marginTop: 6, flexWrap: 'wrap' }}>
                    {options.map(d => {
                      const active = returnDisposition === d.id;
                      return (
                        <button key={d.id} onClick={() => setReturnDisposition(d.id)} className="cursor-pointer rounded"
                          title={d.hint}
                          style={{ padding: '7px 12px', fontSize: 11,
                            border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                            color: active ? '#0F0F10' : '#6B7280',
                            background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                          }}>{d.label}</button>
                      );
                    })}
                    {/* PARTNER-ITEMS — „Under Repair" nähme ein gemeinsam gekauftes Stück aus der Beteiligung. */}
                    {returnDisposition === 'UNDER_REPAIR' && (
                      <div style={{ fontSize: 11, color: '#6B7280', width: '100%', marginTop: 4 }} data-return-under-repair-hint>
                        Items bought jointly with a partner cannot use „Under Repair": choose „Back to Stock" and, if needed,
                        send the item to repair as own stock — or „Write Off" (the partner shares the loss). A customer who only
                        brings the watch in for repair is a Repair job, not a return.
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>

          <Input label="REASON FOR RETURN (optional)" placeholder="z.B. defekt, falsche Ware, Reklamation"
            value={returnReason} onChange={e => setReturnReason(e.target.value)} />
          <Input label="ADDITIONAL NOTES" placeholder="interne Vermerke" value={returnNotes} onChange={e => setReturnNotes(e.target.value)} />
          <StaffSelect value={returnStaffId} onChange={setReturnStaffId} helper="Who handled this return (optional)." />
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>REFUND TIMING</span>
            {returnRefundMethod === 'credit' ? (
              // UI-Slice 2: Store Credit entsteht sofort mit der Credit Note — kein
              // offener Refund möglich (handleCreateReturn erzwingt refundNow).
              <p data-testid="credit-timing-hint" style={{ fontSize: 12, color: '#6B7280', margin: 0, padding: '7px 0' }}>
                Store-Guthaben wird sofort gutgeschrieben — kein offener Refund.
              </p>
            ) : (
            <div className="flex gap-2">
              {[
                { id: true, label: 'Refund jetzt zahlen' },
                { id: false, label: 'Refund later (Status: Pending)' },
              ].map(o => (
                <button key={String(o.id)} onClick={() => setReturnRefundNow(o.id)}
                  className="cursor-pointer rounded"
                  style={{ padding: '7px 14px', fontSize: 12,
                    border: `1px solid ${returnRefundNow === o.id ? '#0F0F10' : '#D5D9DE'}`,
                    color: returnRefundNow === o.id ? '#0F0F10' : '#6B7280',
                    background: returnRefundNow === o.id ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{o.label}</button>
              ))}
            </div>
            )}
          </div>

          {(() => {
            const returnTotal = invoice.lines.reduce((s, l) => {
              const r = returnLines[l.id];
              if (r?.include) return s + r.quantity * r.unitPrice;
              return s;
            }, 0);
            const customerPaid = invoice.paidAmount || 0;
            const grossAmount = invoice.grossAmount || 0;
            // Industriestandard: Cash zurück nur wenn Customer NACH Return mehr gezahlt hat als er noch schuldet.
            const owedAfterReturn = Math.max(0, grossAmount - returnTotal);
            const cashRefund = Math.max(0, customerPaid - owedAfterReturn);
            const receivableCancel = Math.max(0, returnTotal - cashRefund);
            return (
              <div style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
                <div className="flex justify-between" style={{ marginBottom: 6 }}>
                  <span style={{ fontSize: 14, color: '#6B7280' }}>Return Total</span>
                  <span className="font-mono" style={{ fontSize: 16, color: '#DC2626' }}><Bhd v={returnTotal}/> BHD</span>
                </div>
                {returnTotal > 0 && (
                  <div style={{ fontSize: 11, color: '#6B7280', lineHeight: 1.6, padding: '8px 10px', background: '#F2F7FA', borderRadius: 6, marginTop: 8 }}>
                    <div className="flex justify-between"><span>Cash refund (back to customer)</span><span className="font-mono" style={{ color: cashRefund > 0 ? '#DC2626' : '#0F0F10' }}><Bhd v={cashRefund}/> BHD</span></div>
                    <div className="flex justify-between" style={{ marginTop: 2 }}><span>Receivable cancellation (Credit Note)</span><span className="font-mono" style={{ color: receivableCancel > 0 ? '#FF8730' : '#0F0F10' }}><Bhd v={receivableCancel}/> BHD</span></div>
                    {customerPaid === 0 && returnTotal > 0 && (
                      <div style={{ marginTop: 6, color: '#FF8730', fontStyle: 'italic' }}>
                        ℹ Customer hasn't paid yet — no cash flows back, only the receivable is cancelled via Credit Note.
                      </div>
                    )}
                    {customerPaid > 0 && cashRefund === 0 && returnTotal > 0 && (
                      <div style={{ marginTop: 6, color: '#FF8730', fontStyle: 'italic' }}>
                        ℹ Customer still owes <Bhd v={owedAfterReturn - customerPaid}/> BHD after the return — no cash refund, only Credit Note offsets the receivable.
                      </div>
                    )}
                    {cashRefund > 0 && cashRefund < returnTotal && (
                      <div style={{ marginTop: 6, color: '#FF8730', fontStyle: 'italic' }}>
                        ℹ Cash refund = surplus customer paid above remaining debt; rest is Credit Note.
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          <WriteError text={w.fehler} />
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setShowReturn(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleCreateSalesReturn()} data-return-save
              disabled={w.busy || !Object.values(returnLines).some(r => r.include)}>Confirm Return &amp; Refund</Button>
          </div>
        </div>
      </Modal>

      {settleOpen && invoice.customerId && (
        <SettleBalanceLauncher
          customerId={invoice.customerId}
          focus={{ invoiceId: invoice.id }}
          onClose={() => setSettleOpen(false)}
          onDone={() => { setSettleOpen(false); loadInvoices(); }}
        />
      )}

      <NumberTypeDialog
        open={!!pendingFinalPayment}
        variant={(() => {
          const n = invoice?.invoiceNumber || '';
          return n.startsWith('RPINV-') || n.startsWith('RINV-') || n.startsWith('SRINV-') ? 'repair' : 'sales';
        })()}
        title="Final Number Type"
        onCancel={() => setPendingFinalPayment(null)}
        onConfirm={executeFinalPayment}
      />
    </div>
  );
}
