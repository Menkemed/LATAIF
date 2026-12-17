// Plan §Sales — Full-Page Invoice Create + Edit (User-Spec).
// Sections: Customer / Products / Tax / Pricing / Payment / Invoice Type / Summary / Actions.
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2, Save, Printer, X, Phone, ChevronDown } from 'lucide-react';
import { useGoBack } from '@/hooks/useGoBack';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { usePartnerTags } from '@/components/partners/PartnerTag';
import { partnerTagText } from '@/core/partners/partner-tags';
import { productPickerSearchText } from '@/core/products/product-search';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import { NumberTypeDialog } from '@/components/ui/NumberTypeDialog';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { QuickCustomerModal } from '@/components/customers/QuickCustomerModal';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useProductStore } from '@/stores/productStore';
import { useOrderStore } from '@/stores/orderStore';
import { useEmployeeStore } from '@/stores/employeeStore';
import { calcInvoiceLine, toInvoiceLine, unitNetKeepingGross } from '@/core/invoices/line-derivation';
import { OVERPAY_CHOICE_REQUIRED, REFUND_PAYOUT_METHODS, type OverpayChoice, type RefundPayoutMethod } from '@/core/invoices/invoice-refund';
import { formatLotLabel, type StockLot } from '@/core/lots/lot-queries';
import { assignLots, lotRestFor, pickableFor, usedByProduct, type PickLine } from '@/core/stock/pick-availability';
import { Bhd } from '@/components/ui/Bhd';
import { LineProductDetails, lineHasDetails } from '@/components/products/LineProductDetails';
import { checkEditReason, EDIT_REASON_REQUIRED_MESSAGE } from '@/core/invoices/edit-reason';
import { keptLineLotShortMessage } from '@/core/invoices/edit-lines';
import { useSharedRead } from '@/core/data/shared-read';
import { useSharedWrite, fehlertext, nichtAmClient } from '@/core/data/shared-write';
import { lotAggregatesFor, productLotsBatchFor, LEERE_LOSE } from '@/core/data/domain-reads';
import { createInvoiceOnPrimary, invoiceCreatePaymentsBody, MAX_CREATE_PAYMENTS, type InvoiceCreatePayment } from '@/core/invoices/invoice-create-house';
import { editInvoiceOnPrimary } from '@/core/invoices/invoice-edit-house';
// v0.8.87 — Kartenarten (Normal / Amex / Debit) und die Datumsregel aus je EINER Quelle.
import { CARD_BRAND_OPTIONS, cardFeeConfigured, computeCardFee, type CardBrand } from '@/core/finance/card-fees';
import { customerFullName } from '@/core/customers/customer-name';

const DEBIT_FEE_MISSING = 'Debit card fee is not set yet. Enter it in Settings → Tax / VAT → Card Processing Fee (0 % is allowed).';
import { businessDateIssue, latestBusinessDate } from '@/core/utils/business-date';
import { currentBranchId } from '@/core/db/helpers';
import { productDisplayName } from '@/core/products/display-name';
// BULK METAL V1 — Bulk-Zeile: Absicht (Lot, Gewicht, Typ, Preis); Zeile rechnet das Haus mit dem Zeilenvertrag.
import { BulkInvoiceLineRow, previewBulkCogs, resolvedBulkScheme, type BulkInvoiceDraft } from '@/components/bulk/BulkInvoiceLineRow';
import { bulkLotsForSaleFor, type BulkLotForSale } from '@/core/bulk/bulk-reads';
import { bulkAmountsFromGross, formatMg, parseBhdToFils, parseGramsToMg, type BulkType } from '@/core/bulk/bulk-math';
// MIXED-INVOICE P3 — Kommissionsartikel auf derselben Rechnung (nur ADMIN/MANAGER), gebucht über die Verkaufsfolge.
import { usePermission } from '@/hooks/usePermission';
import { useConsignmentStore } from '@/stores/consignmentStore';
import {
  ConsignmentInvoiceLines, consignmentRowsIssue, useConsignmentCorrectionPlan, useConsignmentInvoiceRows, type ConsignmentDraft,
} from '@/components/invoices/ConsignmentInvoiceLines';
import { useConsignorSchemes } from '@/components/invoices/consignor-schemes';
import { createMixedInvoiceOnPrimary } from '@/core/consignment/consignment-finance-house';
import {
  CONSIGNOR_OVERPAY_CHOICE_REQUIRED, mixedCorrectionBody, mixedInvoiceBody, type ConsignorOverpayChoice, type MixedInvoiceCorrection,
  type MixedInvoiceInput, type SaleScheme,
} from '@/core/invoices/mixed-invoice';
import { correctMixedInvoiceOnPrimary } from '@/core/invoices/mixed-invoice-correction';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useExpenseStore } from '@/stores/expenseStore';
import type { Consignment, Product } from '@/core/models/types';
import type { ConsignorPurchaseTaxScheme } from '@/core/consignment/consignment-finance';
// Die Maske rechnet die Kommissionszeile mit derselben Funktion wie die Buchung (`consignmentLineAmounts`) und prüft E7 mit
// `consignmentVatShortfall` — beides in `ConsignmentInvoiceLines`.

type Scheme = 'auto' | 'VAT_10' | 'ZERO' | 'MARGIN';
type Method = 'cash' | 'bank_transfer' | 'card' | 'benefit';

/** v0.8.87 — eine Zahlungszeile beim Anlegen: Weg, Kartenart, Betrag (Text, wie getippt), Tag. */
interface PayRow {
  key: number;
  method: Method;
  cardBrand: CardBrand;
  amountText: string;
  date: string;
  /** Der Mensch hat den Tag selbst gewählt — dann folgt er dem Rechnungsdatum nicht mehr. */
  dateTouched: boolean;
}
const payAmountOf = (r: PayRow): number => { const v = parseFloat(r.amountText); return Number.isFinite(v) ? v : 0; };

interface DraftLine {
  /** INVOICE-EDIT S2 — beim Ändern: die gespeicherte Rechnungszeile, die diese Zeile fortsetzt. */
  lineId?: string;
  productId: string;
  scheme: Scheme;
  quantity: number;
  unitPrice: number; // Netto pro Stück
  lotId?: string;    // Phase 3 — explizite Lot-Auswahl pro Line; auto bei Pick.
  /** INVOICE-EDIT S2 — was die gespeicherte Zeile hält: Artikel, Los, Einstand, Menge. Solange der
   *  Artikel bleibt, bleibt die Zeile auf diesem Los (kein Loswechsel beim Ändern). */
  kept?: { productId: string; lotId: string | null; cost: number; qty: number };
  /** BULK METAL V1 — eine Bulk-Zeile (Menge fest 1). */
  bulk?: BulkInvoiceDraft;
  /** MIXED-INVOICE P1c — retournierte Stücke dieser Zeile: Menge, Preis und Steuerart bleiben gesperrt. */
  returnedQty?: number;
  /** MIXED-INVOICE P1c — Teilretoure: diese Zeile trägt die NICHT retournierten Stücke der gespeicherten Zeile `restOf`. */
  restOf?: string;
}

/** BULK METAL V1 — Gewicht und Preis einer Bulk-Zeile exakt in mg/Fils (Text → Integer). */
// v0.8.98 — der Kundenbetrag inkl. VAT reist als Preis (`grossFils`), dazu die aufgelöste Steuerart; Netto und VAT
// rechnet das Haus daraus (auf das Fils genau, an Primary und PC2 gleich).
function bulkIntentOf(b: BulkInvoiceDraft, scheme: 'VAT_10' | 'ZERO' | 'MARGIN') {
  const weightMg = b.kept ? b.kept.weightMg : parseGramsToMg(b.weightText.trim());
  const grossFils = parseBhdToFils(b.grossText.trim(), true);
  return {
    lotId: b.lotId, weightMg, bulkType: b.bulkType, grossFils, scheme,
    ...(b.description.trim() ? { description: b.description.trim() } : {}),
  };
}

/** INVOICE-EDIT S2 — die Zeile setzt eine gespeicherte fort (gleicher Artikel) → ihr Los steht fest. P1c: auch die Teilzeile. */
function keptOf(l: DraftLine): DraftLine['kept'] | null {
  return (l.lineId || l.restOf) && l.kept && l.kept.productId === l.productId ? l.kept : null;
}

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

// CENTRAL-C3B — die Ableitung liegt jetzt in der SSOT (`core/invoices/line-derivation`), damit
// der Fernauftrag GENAU dieselbe benutzt. Hier bleibt nur der Name, den die Anzeige schon ruft.
const calcLine = calcInvoiceLine;

// Inverse: vom Gesamt-Brutto auf Netto-pro-Einheit zurückrechnen — dieselbe Regel wie im Haus (`unitNetKeepingGross`).
// VAT_10  → net = gross / 1.10
// ZERO    → net = gross
// MARGIN  → net = gross (VAT ist auf Marge eingebettet, kundenseitig nicht extra)
const unitNetFromGross = (gross: number, qty: number, scheme: 'VAT_10' | 'ZERO' | 'MARGIN', vatRate: number): number =>
  unitNetKeepingGross(gross, qty, scheme, vatRate);

/** Bestand eines Artikels: Lot-Total, ohne Lose die Artikelmenge (wie bisher in der Auswahl). */
const stockOf = (p: Product, agg: ReadonlyMap<string, { totalQty?: number }>): number => agg.get(p.id)?.totalQty ?? (p.quantity || 1);

/** Die Option eines Artikels in der Produktauswahl (Lot-Bestand, Soft-Reservierung). */
function productOptionOf(
  p: Product, agg: ReadonlyMap<string, { totalQty?: number }>,
  reservations: ReadonlyMap<string, { qty: number; orderNumbers: string[] }>, suffix = '', onOtherLines = 0,
) {
  const total = stockOf(p, agg);
  // Artikelauswahl: Stücke, die andere Zeilen dieser Rechnung schon belegen, sind nicht mehr frei.
  const stock = Math.max(0, total - onOtherLines);
  const belegt = onOtherLines > 0 ? ` (${onOtherLines} on this invoice)` : '';
  // v0.6.9 — Soft-Reservation: zeige im Picker an, wenn dieses Stueck in einer
  // offenen Order versprochen ist. Nicht blockierend — der User entscheidet.
  const res = reservations.get(p.id);
  const resHint = res && res.qty > 0
    ? ` · 🔒 ${res.qty} reserviert (${res.orderNumbers.slice(0, 2).join(', ')}${res.orderNumbers.length > 2 ? '…' : ''})`
    : '';
  return {
    id: p.id,
    label: productDisplayName(p),
    subtitle: `${fmt(p.plannedSalePrice ?? p.purchasePrice ?? 0)} BHD · stock ${stock}${belegt}${resHint}${suffix}`,
    meta: p.sku,
    searchText: productPickerSearchText(p),
  };
}

export function InvoiceCreate() {
  const navigate = useNavigate();
  const goBack = useGoBack('/invoices');
  const [searchParams] = useSearchParams();
  const { id: editId } = useParams<{ id: string }>();
  const isEditMode = !!editId;
  const { invoices, loadInvoices, getInvoicePayments } = useInvoiceStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { products, loadProducts, categories, loadCategories } = useProductStore();
  // v0.6.9 — Soft-Reservation: Map product_id → { qty, orderNumbers[] } fuer den Picker-Hinweis.
  const { orders, loadOrders, getAllProductReservations } = useOrderStore();
  const { employees, loadEmployees } = useEmployeeStore();
  const partnerTags = usePartnerTags();
  const activeEmployees = useMemo(() => employees.filter(e => e.employmentStatus !== 'inactive'), [employees]);

  useEffect(() => { loadCustomers(); loadProducts(); loadCategories(); loadEmployees(); loadOrders(); if (isEditMode) loadInvoices(); }, [loadCustomers, loadProducts, loadCategories, loadEmployees, loadOrders, loadInvoices, isEditMode]);

  const editInvoice = useMemo(() => isEditMode ? invoices.find(i => i.id === editId) : undefined, [isEditMode, editId, invoices]);

  const [customerId, setCustomerId] = useState(searchParams.get('customer') || '');
  const [showQuickCustomer, setShowQuickCustomer] = useState(false);
  const [issuedDate, setIssuedDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [lines, setLines] = useState<DraftLine[]>([
    { productId: '', scheme: 'auto', quantity: 1, unitPrice: 0 },
  ]);
  // Local string state per line for editable Total — preserves trailing zeros while typing.
  const [lineTotalDrafts, setLineTotalDrafts] = useState<Record<number, string>>({});
  const [expandedLines, setExpandedLines] = useState<Record<number, boolean>>({});
  const [paymentMethod, setPaymentMethod] = useState<Method>('cash');
  // v0.7.26 — Karten-Brand (nur relevant wenn method === 'card'); steuert die Gebuehr (2,2% vs 2,5%).
  const [cardBrand, setCardBrand] = useState<'normal' | 'amex' | 'debit'>('normal');
  const [paidAmount, setPaidAmount] = useState<number>(0);
  // v0.8.87 — beim ANLEGEN mehrere Zahlungen (je Weg, Kartenart, Betrag, Tag); das Ändern behält die eine Delta-Zahlung oben.
  const [payRows, setPayRows] = useState<PayRow[]>(() => [{ key: 1, method: 'cash', cardBrand: 'normal', amountText: '', date: new Date().toISOString().split('T')[0], dateTouched: false }]);
  const [payRowSeq, setPayRowSeq] = useState(2);
  // CENTRAL-UI-PARITY R4B — dieselbe Maske, zwei Anschluesse hinter dem Speichern.
  const anlegen = useSharedWrite<{ invoiceId: string }>('invoices.create');
  // CENTRAL-UI-PARITY R6B — das Ändern dieser Seite geht fern über die vorhandene Buchung.
  const aendernRechnung = useSharedWrite<Record<string, unknown>>('invoices.update');
  // MIXED-INVOICE P3 — die gemischte Rechnung: am Primary `createMixedInvoiceOnPrimary`, fern `consignments.record_sale`
  // mit `ownLines` (dieselbe Hausfolge). Nur ADMIN/MANAGER sehen die Kommissionsartikel; das Haus prüft es erneut.
  const anlegenGemischt = useSharedWrite<{ invoiceId: string }>('consignments.record_sale');
  const { isAdmin } = usePermission();
  const { consignments, loadConsignments } = useConsignmentStore();
  const { loadPurchases } = usePurchaseStore();
  const [conDrafts, setConDrafts] = useState<ConsignmentDraft[]>([]);
  const [consignorVat, setConsignorVat] = useState<Record<string, ConsignorPurchaseTaxScheme>>({});
  // MIXED-INVOICE P4 — auch beim ÄNDERN: die Kommissionszeilen einer Rechnung stehen im Abschnitt 2b (nur ADMIN/MANAGER).
  const mixedAllowed = isAdmin;
  useEffect(() => {
    if (!mixedAllowed) return;
    loadConsignments();
    // P4 — Einkäufe und Verlust-Ausgaben der Einlieferer (am PC2 vom Primary): Zahlungsstand, Einkaufs-VAT, E2/E9-Wahl.
    if (isEditMode) { loadPurchases(); useExpenseStore.getState().loadExpenses(); }
  }, [mixedAllowed, isEditMode, loadConsignments, loadPurchases]);
  const [purchaseVat, setPurchaseVat] = useState<Record<string, 'ZERO' | 'VAT_10'>>({});
  // VAT-CONSISTENCY (v0.8.99) — die Margen-VAT der Vorschau rechnet mit dem Einstand des Einlieferer-Einkaufs (seine Einkaufs-VAT).
  const conSchemes = useConsignorSchemes(mixedAllowed ? conDrafts : [], consignorVat, purchaseVat, isEditMode);
  const conRows = useConsignmentInvoiceRows(mixedAllowed ? conDrafts : [], conSchemes);
  const isMixed = mixedAllowed && !isEditMode && conRows.length > 0;
  /** P4 — die Kommissionen, die beim Laden an dieser Rechnung hingen (gebunden). */
  const [bound, setBound] = useState<Consignment[]>([]);
  /** P4 — die Kommissionszeilen sind aus den Rechnungszeilen in den Abschnitt 2b gewandert (oder es gibt keine). */
  const [conHydrated, setConHydrated] = useState(!isEditMode);
  const [overpay, setOverpay] = useState<Record<string, ConsignorOverpayChoice>>({});
  // E5/E9 — die Wahl je Kommission für eine schon bezahlte Verlust-Ausgabe, die den neuen Verlust übersteigt.
  const [lossOverpay, setLossOverpay] = useState<Record<string, ConsignorOverpayChoice>>({});
  // v0.8.125 — Alt-Verlust-Ausgaben, die in den Einkauf umgestellt werden sollen (je Kommission).
  const [migrateLoss, setMigrateLoss] = useState<Record<string, boolean>>({});
  const [askAllPaid, setAskAllPaid] = useState(false);
  const isCorrection = isEditMode && mixedAllowed && (bound.length > 0 || conDrafts.length > 0);
  const plan = useConsignmentCorrectionPlan(isCorrection ? bound : [], isCorrection ? conRows : [], purchaseVat, migrateLoss);
  const [notes, setNotes] = useState('');
  const [staffId, setStaffId] = useState<string>('');
  const [editReason, setEditReason] = useState('');  // Pflicht-Grund im Edit-Modus (Audit)
  // MIXED-INVOICE P1c — Pflichtwahl bei einer Kundenüberzahlung nach dem Ändern: Guthaben oder Rückzahlung.
  const [overpayChoice, setOverpayChoice] = useState<OverpayChoice | ''>('');
  const [refundNow, setRefundNow] = useState(false);
  const [refundMethod, setRefundMethod] = useState<RefundPayoutMethod>('cash');
  const [refundDate, setRefundDate] = useState(() => new Date().toISOString().split('T')[0]);
  /** Das Haus hat eine Überzahlung gesehen, die die Maske nicht schätzen konnte (z. B. mit Gutschriften). */
  const [needOverpayChoice, setNeedOverpayChoice] = useState(false);
  const [error, setError] = useState('');
  const [hydrated, setHydrated] = useState(!isEditMode);
  // 2026-05-16 — Number-Type-Dialog: erscheint wenn die Rechnung als FINAL gespeichert wird.
  const [numberDialog, setNumberDialog] = useState<{ thenPrint: boolean } | null>(null);
  const [originalPaid, setOriginalPaid] = useState<number>(0);
  // MIXED-INVOICE P1a — die Fassung, die beim Laden in die Maske gesehen wurde. Lädt der Store danach neu
  // (z. B. nach einer Änderung von PC2), darf das Speichern nicht still die neue Fassung übernehmen.
  const [seenRevision, setSeenRevision] = useState<number | undefined>(undefined);

  // Edit-Modus: einmalig Invoice + Lines + Payments in Form laden.
  useEffect(() => {
    if (!isEditMode || !editInvoice || hydrated) return;
    setSeenRevision(editInvoice.revision);
    setCustomerId(editInvoice.customerId);
    setNotes(editInvoice.notes || '');
    setStaffId(editInvoice.staffId || '');
    if (editInvoice.issuedAt) setIssuedDate(editInvoice.issuedAt.slice(0, 10));
    // INVOICE-EDIT S2 — die ID der gespeicherten Zeile reist mit, damit der Speichern-Vorgang
    // nicht raten muss, welche Zeile fortgesetzt wird (zwei gleiche Artikel, einer retourniert).
    const invLines = (editInvoice.lines || []).flatMap((l): DraftLine[] => {
      if (l.bulkWeightMg) {
        const bulk: BulkInvoiceDraft = {
          lotId: l.lotId || '', weightText: formatMg(l.bulkWeightMg), bulkType: (l.bulkType || 'OTHER') as BulkType,
          grossText: (l.lineTotal || 0).toFixed(3), description: l.description || '',
          // v0.8.98 — die gespeicherte Steuerart ist der Startwert der Auswahl.
          scheme: String(l.taxScheme) as BulkInvoiceDraft['scheme'],
          kept: { weightMg: l.bulkWeightMg, cogsFils: l.bulkCogsFils ?? 0, lotLabel: l.bulkLotNo || '—', scheme: String(l.taxScheme) },
        };
        const retBulk = Math.max(0, l.returnedQty || 0);
        return [{ lineId: l.id, productId: l.productId || '', scheme: 'auto' as Scheme, quantity: 1, unitPrice: l.unitPrice || 0, bulk,
          ...(retBulk > 0.0005 ? { returnedQty: retBulk } : {}) }];
      }
      const p = products.find(pp => pp.id === l.productId);
      const stored = (l.taxScheme as Scheme | undefined);
      const matchesProduct = stored && p && stored === p.taxScheme;
      const qty = l.quantity || 1;
      const unitNet = qty > 0 ? (l.unitPrice || 0) : 0;
      const scheme = (matchesProduct ? 'auto' : (stored || 'auto')) as Scheme;
      const ret = Math.max(0, l.returnedQty || 0);
      const row: DraftLine = {
        lineId: l.id,
        kept: { productId: l.productId || '', lotId: l.lotId ?? null, cost: l.purchasePriceSnapshot || 0, qty },
        productId: l.productId || '',
        scheme,
        quantity: qty,
        unitPrice: unitNet,
      };
      // MIXED-INVOICE P1c — Teilretoure: die retournierten Stücke bleiben gesperrt auf ihrer Zeile, die übrigen stehen als
      // eigene, korrigierbare Zeile daneben (beim Speichern eine Teilzeile `splitOf`; unverändert geht sie zurück).
      if (ret > 0.0005 && ret < qty - 0.0005) {
        return [
          { ...row, quantity: ret, returnedQty: ret },
          { ...row, lineId: undefined, restOf: l.id, kept: { ...row.kept!, qty: qty - ret }, quantity: qty - ret },
        ];
      }
      return [ret > 0.0005 ? { ...row, returnedQty: ret } : row];
    });
    setLines(invLines.length > 0 ? invLines : [{ productId: '', scheme: 'auto', quantity: 1, unitPrice: 0 }]);
    setPaidAmount(editInvoice.paidAmount || 0);
    setOriginalPaid(editInvoice.paidAmount || 0);
    const payments = getInvoicePayments(editInvoice.id);
    if (payments.length > 0) {
      const m = payments[payments.length - 1].method as Method;
      if (m === 'cash' || m === 'bank_transfer' || m === 'card' || m === 'benefit') setPaymentMethod(m);
    }
    setHydrated(true);
  }, [isEditMode, editInvoice, hydrated, products, getInvoicePayments]);

  // MIXED-INVOICE P4 — nach dem Laden: die Zeilen der gebundenen Kommissionen wandern in den Abschnitt 2b (Preis und
  // Steuerart wie gespeichert). Gewartet wird, bis Artikel und Kommissionen da sind (am PC2 kommen sie nachgeladen):
  // eine Zeile mit Kommissionsware ohne gefundene Kommission wartet weiter, statt als eigene Zeile gespeichert zu werden.
  useEffect(() => {
    if (!isEditMode || !hydrated || conHydrated || !editInvoice) return;
    if (!mixedAllowed) { setConHydrated(true); return; }
    // Bulk-Systemartikel stehen nie in der Artikelliste: eine Rechnung nur aus Bulk-Zeilen wartet nicht auf Artikel
    // (sonst blieb „Save Changes“ ohne normale Artikel für immer gesperrt).
    if (products.length === 0 && lines.some((l) => l.productId && !l.bulk)) return;
    const kandidaten = lines.filter((l) => l.lineId && products.find((p) => p.id === l.productId)?.sourceType === 'CONSIGNMENT');
    const gebunden = consignments.filter((c) => c.invoiceId === editInvoice.id);
    if (kandidaten.some((l) => !gebunden.some((c) => c.productId === l.productId))) return;
    const ids = new Set(gebunden.map((c) => c.productId));
    const komm = (editInvoice.lines || []).filter((l) => l.productId && ids.has(l.productId));
    setBound(gebunden);
    setConDrafts(komm.map((l) => {
      const c = gebunden.find((x) => x.productId === l.productId)!;
      const gross = Math.round((Number(l.lineTotal) || 0) * 1000) / 1000;
      const scheme = (String(l.taxScheme) as SaleScheme) || 'MARGIN';
      return { consignmentId: c.id, priceText: gross.toFixed(3), scheme, ack: false, vatAck: false, kept: { salePrice: gross, scheme } };
    }));
    if (komm.length > 0) {
      setLines((prev) => {
        const rest = prev.filter((l) => !l.productId || !ids.has(l.productId));
        return rest.length > 0 ? rest : [{ productId: '', scheme: 'auto', quantity: 1, unitPrice: 0 }];
      });
    }
    setConHydrated(true);
  }, [isEditMode, hydrated, conHydrated, editInvoice, mixedAllowed, products, consignments, lines]);

  const customer = useMemo(() => customers.find(c => c.id === customerId), [customers, customerId]);
  const customerOptions = useMemo(() => customers.map(c => ({
    id: c.id,
    label: `${customerFullName(c)}${c.company ? ` — ${c.company}` : ''}`,
    subtitle: c.phone,
  })), [customers]);
  // v0.6.9 — Reservierungen vorberechnen (Soft-Warnung im Picker).
  const productReservations = useMemo(() => getAllProductReservations(), [orders, getAllProductReservations]);
  // CENTRAL-UI-PARITY R4A — Losezahlen aus der gemeinsamen Kernauskunft statt einer eigenen
  // Abfrage: auf einem Rechner ohne Datenbank warf die sonst mitten im Zeichnen.
  const bestand = useSharedRead('inventory.lot_aggregates.get', {}, lotAggregatesFor, { paare: [], fifo: [] }, []);
  const lotAgg = useMemo(() => new Map(bestand.paare), [bestand]);
  // CENTRAL-UI-PARITY R4A.1 — die Lose der gewaehlten Artikel. Bis hier holte sie jede Zeile im
  // Zeichnen selbst aus der Datenbank; auf einem Rechner ohne Datenbank warf genau das, sobald
  // der Mensch einen Artikel gewaehlt hatte. Jetzt eine Frage fuer alle Zeilen, ueber denselben
  // Weg wie der Rest der Seite.
  const zeilenArtikel = useMemo(
    () => [...new Set(lines.map(l => l.productId).filter(Boolean))].sort(),
    [lines],
  );
  const loseAntwort = useSharedRead(
    'product.lots.batch.get',
    { productIds: zeilenArtikel },
    (ctx) => productLotsBatchFor(ctx, zeilenArtikel),
    { byProduct: [] as Array<[string, typeof LEERE_LOSE]> },
    [],
  );
  const loseJeArtikel = useMemo(() => new Map(loseAntwort.byProduct), [loseAntwort]);
  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products]);
  // Artikelauswahl — was jede Zeile NEU aus dem Bestand braucht. Beim Ändern hält eine gespeicherte Zeile ihre
  // Stücke schon (der Losbestand zeigt sie nicht mehr als frei); nur ein Mehr zählt. Bulk-Zeilen zählen hier nicht.
  const pickLines: PickLine[] = useMemo(() => lines.map(l => {
    if (l.bulk) return { productId: '', qty: 0 };
    const k = keptOf(l);
    return k
      ? { productId: l.productId, qty: Math.max(0, l.quantity - k.qty), lotId: k.lotId }
      : { productId: l.productId, qty: l.quantity, lotId: l.lotId };
  }), [lines]);
  // Das Los je Zeile, der Reihe nach: ein schon von früheren Zeilen ausgeschöpftes Los wird nicht noch einmal
  // automatisch gewählt (vorher nahm jede Zeile das erste Los — zwei Zeilen desselben Artikels kollidierten).
  const assignedLots = useMemo(
    () => assignLots(pickLines, pid => loseJeArtikel.get(pid)?.lots ?? []),
    [pickLines, loseJeArtikel],
  );

  const productOptions = useMemo(() => {
    // Plan §Sales §Partial-Payment-Reservation: 'reserved' / 'consignment_reserved'
    // = schon auf einer PARTIAL-Invoice, darf nicht ein zweites Mal verkauft werden.
    // 'sold' analog.
    const visible = products.filter(p =>
      p.stockStatus !== 'sold' &&
      p.stockStatus !== 'reserved' &&
      p.stockStatus !== 'consignment_reserved' &&
      // with_agent = physisch beim Agenten, nicht im Laden → nicht direkt
      // verkaufbar (sonst Doppel-Verplanung). Erst Agent-Return → in_stock.
      p.stockStatus !== 'with_agent' &&
      // CONSIGNMENT-INTEGRITY F7 — Kommissionsware verkauft nur „Record Sale“ auf der Kommission
      // (Einlieferer-Verbindlichkeit, Provision, Verknüpfung). Das Haus weist sie hier ohnehin ab.
      p.sourceType !== 'CONSIGNMENT' && p.stockStatus !== 'consignment'
    );
    // Phase 7: "stock N" zeigt Lot-Total (echte verfuegbare Stuecke) statt
    // legacy product.quantity. Eine Query fuer alle Produkte (Bulk).
    const agg = lotAgg;
    return visible.map(p => productOptionOf(p, agg, productReservations));
  }, [products, productReservations]);
  /**
   * RELEASE-FIX „Pick product…" — die Auswahl einer Zeile. Ein Artikel, den DIESE Rechnung schon reserviert oder verkauft
   * hat, fehlt in der allgemeinen Liste (er ist nicht mehr verkaufbar) — die Zeile zeigte dann nur den Platzhalter, obwohl
   * sie ihren Artikel behielt. Jetzt steht er in der Auswahl GENAU dieser Zeile („on this invoice"); keine andere Zeile
   * kann ihn wählen, und die Regel, was verkaufbar ist, bleibt unverändert.
   */
  // PARTNER-INTEGRATION — gemeinsam gekaufte Artikel dezent kennzeichnen (nur Anzeige, die Auswahlregel bleibt).
  function productOptionsForLine(l: DraftLine, idx: number) {
    return productOptionsForLineRaw(l, idx).map(o => {
      const tags = partnerTags.get(o.id);
      return tags && tags.length > 0 ? { ...o, badge: partnerTagText(tags) } : o;
    });
  }
  function productOptionsForLineRaw(l: DraftLine, idx: number) {
    // Artikelauswahl (gemeinsame Rechengrundlage `pick-availability`): ein Artikel, dessen Stücke die ANDEREN Zeilen
    // schon ganz belegen, fehlt hier; bei mehreren Stück steht nur der Rest. Der eigene Artikel der Zeile bleibt.
    const belegt = usedByProduct(pickLines, idx);
    const opts = belegt.size === 0 ? productOptions : productOptions.flatMap(o => {
      const n = belegt.get(o.id) || 0;
      if (n === 0) return [o];
      const p = productById.get(o.id);
      if (!p || !pickableFor(stockOf(p, lotAgg), o.id, pickLines, idx)) return [];
      return [productOptionOf(p, lotAgg, productReservations, '', n)];
    });
    if (!l.productId || opts.some(o => o.id === l.productId)) return opts;
    const p = productById.get(l.productId);
    return p ? [productOptionOf(p, lotAgg, productReservations, ' · on this invoice'), ...opts] : opts;
  }

  // Pro Zeile: aufgelöstes Scheme + Berechnung (Memo via direkter map)
  // Phase 3 — Cost-Snapshot kommt aus dem ausgewaehlten Lot statt aus
  // products.purchase_price. Wenn kein Lot existiert (Legacy-Produkte vor
  // Backfill / direkt erstellt) faellt es auf product.purchasePrice zurueck.
  const bulkLots = useSharedRead('bulk_metals.lots_for_sale.get', {}, (ctx) => ({ lots: bulkLotsForSaleFor(ctx) }),
    { lots: [] as BulkLotForSale[] }, [lines.length]).lots;
  // BULK METAL V1 — COGS-Vorschau je offener Bulk-Zeile (nur Anzeige; gespeichert wird die Zuteilung des Hauses).
  const bulkPreviewKey = lines.map((l) => l.bulk && !l.bulk.kept ? `${l.bulk.lotId}:${l.bulk.weightText}` : '').join('|');
  useEffect(() => {
    lines.forEach((l, idx) => {
      const b = l.bulk;
      if (!b || b.kept || !b.lotId || b.previewCogsFils !== undefined) return;
      let mg: number;
      try { mg = parseGramsToMg(b.weightText.trim()); } catch { return; }
      void previewBulkCogs(b.lotId, mg).then((cogs) => setLines((prev) => prev.map((x, i) => (
        i === idx && x.bulk && x.bulk.lotId === b.lotId && x.bulk.weightText === b.weightText ? { ...x, bulk: { ...x.bulk, previewCogsFils: cogs } } : x
      ))));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkPreviewKey]);
  const computed = lines.map((l, lineIdx) => {
    if (l.bulk) {
      const b = l.bulk;
      const lot = bulkLots.find((x) => x.lotId === b.lotId);
      // v0.8.98 — Steuerart wählbar (Auto = die des Lots); Beträge aus dem Kundenbetrag mit DERSELBEN Funktion wie das
      // Haus (`bulkAmountsFromGross`) — die Anzeige ist, was gespeichert wird.
      const scheme = resolvedBulkScheme(b, lot?.saleTaxScheme ?? null);
      const vatRate = scheme === 'ZERO' ? 0 : 10;
      const cogs = b.kept ? b.kept.cogsFils : (b.previewCogsFils ?? 0);
      let a = { netFils: 0, vatFils: 0, taxFils: 0, grossFils: 0 };
      try { a = bulkAmountsFromGross(parseBhdToFils(b.grossText.trim(), true), scheme, cogs); } catch { /* Eingabe noch unfertig */ }
      return { product: undefined, lots: [] as Array<StockLot & { purchaseNumber: string | null }>,
        selectedLot: null as (StockLot & { purchaseNumber: string | null }) | null,
        kept: null as DraftLine['kept'] | null, lotIdOut: b.lotId as string | undefined, costBasis: cogs / 1000,
        keptShort: null as string | null, scheme, vatRate,
        net: a.netFils / 1000, vat: a.vatFils / 1000, internalVat: a.taxFils / 1000, gross: a.grossFils / 1000 };
    }
    const product = products.find(p => p.id === l.productId);
    if (!product) {
      return { product: undefined, lots: [] as Array<StockLot & { purchaseNumber: string | null }>,
        selectedLot: null as (StockLot & { purchaseNumber: string | null }) | null,
        kept: null as DraftLine['kept'] | null, lotIdOut: undefined as string | undefined, costBasis: 0,
        keptShort: null as string | null,
        scheme: 'VAT_10' as const, vatRate: 10, net: 0, vat: 0, internalVat: 0, gross: 0 };
    }
    const lots = loseJeArtikel.get(product.id)?.lots ?? [];
    // INVOICE-EDIT S2 — eine fortgesetzte Zeile rechnet mit IHREM Los und Einstand (das Haus tut
    // es beim Speichern genauso); ein offenes Los ist hier keine Wahl. Braucht sie mehr, als ihr Los
    // noch hat, sagt die Maske das vor dem Speichern — mit demselben Satz wie das Haus.
    const kept = keptOf(l);
    const selectedLot = kept
      ? (lots.find(lot => lot.id === kept.lotId) || null)
      : (lots.find(lot => lot.id === (l.lotId || assignedLots[lineIdx])) || lots[0] || null);
    const costBasis = kept ? kept.cost : (selectedLot ? selectedLot.unitCost : (product.purchasePrice || 0));
    const lotIdOut = kept ? (kept.lotId ?? undefined) : selectedLot?.id;
    const keptRest = selectedLot ? selectedLot.qtyRemaining : 0;
    const keptShort = kept && kept.lotId && l.quantity - kept.qty > keptRest + 0.0005
      ? keptLineLotShortMessage(productDisplayName(product) || product.sku || 'this item', keptRest)
      : null;
    const resolved = (l.scheme === 'auto' ? (product.taxScheme as 'VAT_10' | 'ZERO' | 'MARGIN') : l.scheme);
    const vatRate = resolved === 'ZERO' ? 0 : 10;
    const calc = calcLine(l.unitPrice, l.quantity, costBasis, resolved, vatRate);
    return {
      product, lots, selectedLot, kept, lotIdOut, costBasis, keptShort, scheme: resolved, vatRate,
      net: calc.netAmount, vat: calc.vatAmount,
      internalVat: calc.internalVatAmount || 0, // MARGIN: VAT auf Profit (intern, nicht customer-sichtbar)
      gross: calc.grossAmount,
    };
  });

  // MIXED-INVOICE P3 — die Kommissionsartikel gehören zur selben Rechnung (Netto, VAT, Summe).
  const subtotal = computed.reduce((s, c) => s + c.net, 0) + conRows.reduce((s, r) => s + r.net, 0);
  const totalVat = computed.reduce((s, c) => s + c.vat, 0) + conRows.reduce((s, r) => s + r.vat, 0);
  const total = subtotal + totalVat;
  // Nur Anzeige (Abschnitt 3): Summe der internen Margin-VAT; ändert weder Total noch Buchung.
  const marginVatSum = computed.reduce((s, c) => s + (c.scheme === 'MARGIN' ? (c.internalVat || 0) : 0), 0);
  // v0.8.87 — beim Anlegen: die Summe der Zahlungszeilen; beim Ändern: der bezahlte Betrag wie bisher.
  const createPaid = payRows.reduce((sum, r) => sum + Math.max(0, payAmountOf(r)), 0);
  const paidNow = isEditMode ? paidAmount : createPaid;
  const remaining = Math.max(0, total - paidNow);
  const invoiceType: 'INV' | 'PINV' = paidNow >= total && total > 0 ? 'INV' : 'PINV';
  // MIXED-INVOICE P1c — liegt die neue Summe unter dem Bezahlten, wählt der Mensch, was mit der Differenz geschieht.
  // Dieselbe frühere Wahl gilt weiter, solange der Betrag gleich bleibt (wie im Haus).
  const overpaidBy = isEditMode ? Math.max(0, Math.round((paidNow - total) * 1000) / 1000) : 0;
  const showOverpayChoice = isEditMode && (overpaidBy > 0.0005 || needOverpayChoice);
  const earlierOverpay = editInvoice?.editOverpay;
  const earlierKind: OverpayChoice | '' = earlierOverpay && Math.abs(earlierOverpay.amount - overpaidBy) < 0.0005 ? earlierOverpay.kind : '';
  const effectiveOverpayChoice: OverpayChoice | '' = overpayChoice || earlierKind;

  // Der vorgeschlagene Zahlungstag ist das Rechnungsdatum — bis der Mensch den Tag einer Zeile selbst wählt.
  useEffect(() => {
    setPayRows(prev => prev.map(r => (r.dateTouched || r.date === issuedDate ? r : { ...r, date: issuedDate })));
  }, [issuedDate]);
  function updatePayRow(key: number, patch: Partial<PayRow>) {
    setPayRows(prev => prev.map(r => (r.key === key ? { ...r, ...patch } : r)));
  }
  function addPayRow() {
    setPayRows(prev => {
      if (prev.length >= MAX_CREATE_PAYMENTS) return prev;
      const open = Math.max(0, total - prev.reduce((sum, r) => sum + Math.max(0, payAmountOf(r)), 0));
      return [...prev, { key: payRowSeq, method: 'cash', cardBrand: 'normal', amountText: open > 0.0005 ? open.toFixed(3) : '', date: issuedDate, dateTouched: false }];
    });
    setPayRowSeq(n => n + 1);
  }
  function removePayRow(key: number) {
    setPayRows(prev => (prev.length === 1 ? [{ ...prev[0], amountText: '' }] : prev.filter(r => r.key !== key)));
  }
  /** Die Kartengebühr einer Zeile als Vorschau — nur, wo die Sätze liegen (Primary); gebucht wird sie im Haus. */
  function cardFeePreview(r: PayRow): number | null {
    if (anlegen.remote || r.method !== 'card' || !(payAmountOf(r) > 0)) return null;
    try { return computeCardFee(currentBranchId(), payAmountOf(r), r.cardBrand); } catch { return null; }
  }
  /** v0.8.87 — Debit ohne gespeicherten Satz (nur am Primary sichtbar; fern sagt es das Haus beim Speichern). */
  function debitFeeMissing(r: PayRow): boolean {
    if (anlegen.remote || r.method !== 'card' || r.cardBrand !== 'debit') return false;
    try { return !cardFeeConfigured(currentBranchId(), 'debit'); } catch { return false; }
  }

  function updateLine(idx: number, patch: Partial<DraftLine>) {
    setLines(prev => prev.map((l, i) => i === idx ? { ...l, ...patch } : l));
  }

  function pickProductForLine(idx: number, productId: string) {
    const p = products.find(pp => pp.id === productId);
    if (!p) return;
    // Phase 3 — beim Produktwechsel gilt FIFO: der aelteste aktive Lot.
    // R4A.1 — die Wahl bleibt offen (`lotId: undefined`) statt hier eine eigene Abfrage zu
    // stellen; das Zeichnen setzt danach genau denselben Lot (`lots.find(...) || lots[0]`), und
    // gespeichert wird ebenfalls dieser. Gleiches Ergebnis, ohne Datenbank im Klick.
    updateLine(idx, {
      productId,
      lotId: undefined,
      unitPrice: p.plannedSalePrice ?? p.purchasePrice ?? 0,
    });
  }

  function addLine() {
    setLines(prev => [...prev, { productId: '', scheme: 'auto', quantity: 1, unitPrice: 0 }]);
  }

  // BULK METAL V1 — eine Bulk-Zeile (Lot manuell wählen).
  function addBulkLine() {
    setLines(prev => [...prev, { productId: '', scheme: 'auto', quantity: 1, unitPrice: 0,
      bulk: { lotId: '', weightText: '', bulkType: 'RING', grossText: '', description: '', scheme: 'auto' } }]);
  }

  function removeLine(idx: number) {
    setLines(prev => prev.length === 1 ? prev : prev.filter((_, i) => i !== idx));
  }

  /** MIXED-INVOICE P3 — die noch leere Produktzeile (kein Artikel, keine Bulk-Zeile). */
  function leereZeile(l: DraftLine): boolean {
    return !l.productId && !l.bulk;
  }

  function validate(): string | null {
    if (!customerId) return 'Please select a customer';
    if (lines.length === 0) return 'Please add at least one product';
    // MIXED-INVOICE P3 — mit Kommissionsartikeln zählt eine leere Produktzeile nicht (sie wird nicht gespeichert).
    const bad = lines.findIndex(l => !((isMixed || isCorrection) && leereZeile(l)) && (!l.productId || l.quantity <= 0 || l.unitPrice < 0));
    if (bad !== -1) return `Line ${bad + 1}: pick a product, set qty > 0, price ≥ 0`;
    if (isMixed) {
      const issue = consignmentRowsIssue(conRows, customerId, consignorVat);
      if (issue) return issue;
    }
    // MIXED-INVOICE P4 — die Korrektur: keine leere Rechnung (für den ganzen Verkauf gibt es „Cancel Sale"), Kommissionszeilen
    // mit ihren Bestätigungen, Einkaufs-VAT eines neuen Einkaufs und die Wahl bei einem schon bezahlten Einlieferer.
    if (isCorrection) {
      if (conRows.length === 0 && lines.every(leereZeile)) {
        return 'An invoice keeps at least one line — to undo the whole consignment sale, use “Cancel Sale” on the consignment';
      }
      const issue = consignmentRowsIssue(conRows, customerId, consignorVat, { plan, overpay, lossOverpay, invoiceId: editInvoice?.id ?? '' });
      if (issue) return issue;
      if (askAllPaid) {
        const offen = plan.purchases.find((p) => p.paid > 0.0005 && !overpay[p.id]);
        if (offen) return `${offen.consignorName}: choose consignor credit or reclaim (purchase ${offen.number})`;
        const verlust = plan.paidLosses.find((id) => !lossOverpay[id]);
        if (verlust) return 'The consignor loss was already paid — choose consignor credit or reclaim';
      }
    }
    const short = computed.findIndex(c => c.keptShort);
    if (short !== -1) return `Line ${short + 1}: ${computed[short].keptShort}`;
    // P1c — die Teilzeile trägt höchstens die nicht retournierten Stücke; mehr gehört auf eine neue Zeile.
    const zuViel = lines.findIndex(l => l.restOf && l.kept && l.quantity > l.kept.qty);
    if (zuViel !== -1) return `Line ${zuViel + 1}: only ${lines[zuViel].kept!.qty} piece(s) were not returned — add extra pieces as a new line`;
    if (isEditMode && paidAmount < 0) return 'Paid amount cannot be negative';
    if (showOverpayChoice && !effectiveOverpayChoice) return 'The invoice is overpaid — choose: keep the difference as customer credit, or refund it to the customer';
    if (!isEditMode) {
      for (let i = 0; i < payRows.length; i++) {
        const r = payRows[i];
        const raw = r.amountText.trim();
        if (raw === '') continue;
        const v = parseFloat(raw);
        if (!Number.isFinite(v) || v < 0) return `Payment ${i + 1}: the amount must be a number of 0 or more`;
        if (v === 0) continue;
        const dateIssue = businessDateIssue(r.date, `Payment ${i + 1} date`);
        if (dateIssue || !r.date) return dateIssue || `Payment ${i + 1}: please choose the payment date`;
        if (r.date < issuedDate) return `Payment ${i + 1}: the payment date cannot be before the invoice date`;
        if (debitFeeMissing(r)) return `Payment ${i + 1}: ${DEBIT_FEE_MISSING}`;
      }
    }
    // Überzahlung: Im EDIT-Modus erlaubt — editInvoice (S3b) verbucht den Überschuss
    // (Reduktion des Totals unter den bereits bezahlten Betrag ODER Delta-Überzahlung)
    // atomar als Customer Credit. Im CREATE-Modus (Direktverkauf) bleibt der Guard ein
    // Tippfehler-Schutz; S3a-Überzahlung läuft bewusst über den Payment-Flow am
    // Invoice-Detail (InvoiceDetail.handleRecordPayment hat dort keinen Guard).
    if (!isEditMode && createPaid > total + 0.0005) return `Paid (${fmt(createPaid)}) exceeds total (${fmt(total)})`;
    return null;
  }

  function handleSave(thenPrint: boolean) {
    setError('');
    const v = validate();
    if (v) { setError(v); return; }

    // Wird die Rechnung mit diesem Save final?
    //   Create:  paidAmount >= total
    //   Edit:    bisher nicht final + neues paid >= total
    const goingFinal = total > 0 && paidNow >= total - 0.005 && (
      !isEditMode || (editInvoice && editInvoice.status !== 'FINAL' && !editInvoice.numberFinalizedAt)
    );
    if (goingFinal) {
      setNumberDialog({ thenPrint });
      return;
    }
    void performSave(thenPrint, false);
  }

  async function performSave(thenPrint: boolean, specialMark: boolean) {
    // R6E — die Zahlung beim Anlegen geht jetzt auf BEIDEN Rechnern: sie ist ein Feld derselben
    // Absicht (`invoices.create` → `payment`), und am Primary laufen Anlegen und Zahlung in EINER
    // Transaktion (`createInvoiceOnPrimary`). Vorher waren es zwei lose Aufrufe: scheiterte die
    // Zahlung, blieb eine unbezahlte Rechnung stehen. Nur im Aendern bleibt eine Zahlung fern ein
    // ehrliches Nein (unten) — dort ist sie kein Feld.
    // v0.8.87 — die Zahlungszeilen (ohne Betrag fallen weg), je mit Weg, Kartenart und Tag.
    const zahlungen = invoiceCreatePaymentsBody(payRows.map(r => ({ amount: payAmountOf(r), method: r.method, cardBrand: r.cardBrand, paidDate: r.date })));
    // CENTRAL-C3B — dieselbe Ableitung, die der Fernauftrag benutzt. Phase 3 (Cost-Snapshot aus
    // dem gewaehlten Lot, Fallback auf products.purchase_price) und die v0.7.1-Regel fuer MARGIN
    // (internalVat persistieren) stecken jetzt in `toInvoiceLine` — eine Stelle, zwei Aufrufer.
    let bulkIntents: Array<ReturnType<typeof bulkIntentOf> | null>;
    try { bulkIntents = lines.map((l, i) => (l.bulk ? bulkIntentOf(l.bulk, computed[i].scheme) : null)); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); return; }
    const payload = lines.map((l, i) => {
      const c = computed[i];
      const bi = bulkIntents[i];
      if (bi) {
        return { productId: l.productId, quantity: 1, unitPrice: 0, purchasePrice: 0, taxScheme: c.scheme, vatRate: c.vatRate,
          vatAmount: 0, lineTotal: c.gross, bulkIntent: bi, ...(l.lineId ? { lineId: l.lineId } : {}) };
      }
      return { ...toInvoiceLine({
        productId: l.productId,
        lotId: c.lotIdOut,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        costBasis: c.costBasis,
        scheme: c.scheme,
      }), ...(l.lineId ? { lineId: l.lineId } : {}), ...(l.restOf ? { splitOf: l.restOf } : {}),
        // P1c — der Kundenpreis inkl. VAT, den der Mensch sieht, ist der Preis (das Haus rechnet das Netto daraus).
        ...(c.product ? { customerGross: c.gross } : {}) };
    });
    // P1c — die Wahl bei einer Überzahlung reist an beiden Rechnern gleich mit (das Haus prüft sie).
    const ueberzahlung = showOverpayChoice && effectiveOverpayChoice ? {
      overpayChoice: effectiveOverpayChoice,
      ...(effectiveOverpayChoice === 'refund' && refundNow ? { refundNow: { method: refundMethod, paidDate: refundDate } } : {}),
    } : {};

    if (isEditMode && editInvoice) {
      // Edit-Modus: ALLES (Header + Zeilen + Inventory + Ledger-Reverse+Repost +
      // optionale Delta-Zahlung + Status + Audit) atomar in editInvoice — eine
      // einzige SQL-Transaktion im Store, nicht mehr UI-orchestriert.
      const issuedIso = `${issuedDate}T00:00:00.000Z`;
      // E1: gleiche Regel wie bisher (getrimmter Grund Pflicht), Meldung aus der SSOT-Konstante,
      // damit das Reason-Feld unten den Fehler exakt matchen und inline anzeigen kann.
      const reasonCheck = checkEditReason(isEditMode, editReason);
      if (!reasonCheck.ok) { setError(reasonCheck.message); return; }
      const reason = reasonCheck.reason;
      // Delta-Zahlung nur bei Erhoehung des bezahlten Betrags (Reduktion ignoriert —
      // negatives Payment gibt es im Modell nicht). Reduktion unter paid blockiert der Store.
      const delta = paidAmount - originalPaid;
      const deltaPayment = delta > 0.001
        ? { amount: delta, method: paymentMethod, cardBrand: paymentMethod === 'card' ? cardBrand : undefined }
        : undefined;
      // CENTRAL-UI-PARITY R6B — dieselbe Absicht, zwei Anschluesse: am Primary `editInvoice` wie
      // bisher (EINE Transaktion), am Client die vorhandene Buchung `invoices.update`, die GENAU diese
      // Funktion faehrt. Eine Zahlung ist dort bewusst kein Feld (eigene Buchung) — ehrliches Nein.
      if (aendernRechnung.remote && deltaPayment) {
        setError(fehlertext(nichtAmClient('recording a payment while editing an invoice'))); return;
      }
      const fassung = seenRevision;
      if (aendernRechnung.remote && !fassung) {
        setError(fehlertext(nichtAmClient('editing this invoice (no revision loaded)'))); return;
      }
      if (!fassung) { setError('This invoice has no revision loaded — reload it and edit it again.'); return; }
      // INVOICE-EDIT S3/S5 — Kundenwechsel = Korrektur einer falschen Zuordnung: Zahlungen, Retouren,
      // Gutschriften und das Guthaben aus dieser Rechnung ziehen mit um. Das bestätigt der Mensch
      // EINMAL ausdrücklich; das Haus verlangt die Bestätigung bei Geldfluss ebenfalls. Eine neue
      // Zahlung im selben Speichern lehnt das Haus ab (sie ginge an den alten Kunden).
      const customerChanges = customerId !== editInvoice.customerId;
      let confirmCustomerChange = false;
      if (customerChanges) {
        if (deltaPayment) {
          setError('Change the customer and record the new payment in two steps: save the customer change first, then record the payment.');
          return;
        }
        const nameOf = (id: string) => {
          const c = customers.find(x => x.id === id);
          return c ? customerFullName(c) || c.company || id : id;
        };
        // `await`: in der App ersetzt das Tauri-Dialog-Plugin `window.confirm` durch eine async
        // Fassung — ohne `await` wäre das Versprechen immer „ja", ein Abbrechen wirkungslos.
        if (!(await window.confirm(
          `Correct the customer of this invoice from ${nameOf(editInvoice.customerId)} to ${nameOf(customerId)}?\n\n`
          + (originalPaid > 0.005 ? `Payments so far: ${fmt(originalPaid)} BHD.\n` : '')
          + 'Everything booked on this invoice moves with it: receivable, payments, returns, credit notes, refunds '
          + 'and store credit from this invoice. The invoice number and all documents stay.',
        ))) return;
        confirmCustomerChange = true;
      }
      const invId = editInvoice.id;
      // MIXED-INVOICE P4 — eine Rechnung mit Kommissionszeilen ändert die Korrekturfolge (Primary: exklusiv in EINER
      // Transaktion; PC2: `invoices.update` mit dem Kommissionsteil). Die Zeilen sind dann nur die eigenen.
      if (isCorrection) {
        const eigene = lines.map((_, i) => i).filter((i) => !leereZeile(lines[i]));
        const kons = useConsignmentStore.getState().consignments;
        const revOf = (id: string): number => Number(kons.find((c) => c.id === id)?.revision ?? 0);
        const conIds = [...new Set([...bound.map((c) => c.id), ...conRows.map((r) => r.draft.consignmentId)])];
        const neueVat = Object.fromEntries(plan.newPurchases.filter((g) => consignorVat[g.consignorId]).map((g) => [g.consignorId, consignorVat[g.consignorId]]));
        const geaenderteVat = Object.fromEntries(plan.purchases.filter((p) => purchaseVat[p.id] && purchaseVat[p.id] !== p.originalScheme)
          .map((p) => [p.id, purchaseVat[p.id]]));
        const korrektur: MixedInvoiceCorrection = {
          items: conRows.map((r) => ({
            consignmentId: r.draft.consignmentId, salePrice: r.price, taxScheme: r.draft.scheme,
            ...(r.needsAck && r.draft.ack ? { acknowledgeShortfall: true } : {}),
            ...(r.vatShortfall !== null && r.draft.vatAck ? { acknowledgeVatShortfall: true } : {}),
          })),
          consignmentRevisions: Object.fromEntries(conIds.map((id) => [id, revOf(id)])),
          purchaseRevisions: plan.purchaseRevisions,
          ...(Object.keys(geaenderteVat).length ? { purchaseTaxSchemes: geaenderteVat as Record<string, 'ZERO' | 'VAT_10'> } : {}),
          ...(Object.keys(neueVat).length ? { consignorTaxSchemes: neueVat as Record<string, 'ZERO' | 'VAT_10'> } : {}),
          ...(Object.keys(overpay).length ? { consignorOverpay: overpay } : {}),
          ...(Object.keys(lossOverpay).length ? { lossOverpay } : {}),
          ...(() => {
            const m = plan.legacyLosses.filter((l) => !l.changed && migrateLoss[l.consignmentId]).map((l) => l.consignmentId);
            return m.length ? { migrateConsignorLoss: m } : {};
          })(),
        };
        if (aendernRechnung.remote && conIds.some((id) => !revOf(id))) {
          setError(fehlertext(nichtAmClient('correcting this invoice (no consignment revision loaded)'))); return;
        }
        const k = await aendernRechnung.save({
          local: async () => {
            await correctMixedInvoiceOnPrimary({
              invoiceId: invId, expectedRevision: fassung, reason,
              ownLines: eigene.map((i) => payload[i]) as Parameters<typeof correctMixedInvoiceOnPrimary>[0]['ownLines'],
              customerId, notes: notes || undefined, issuedAt: issuedIso, staffId: staffId || undefined,
              ...(deltaPayment ? { deltaPayment } : {}),
              ...(confirmCustomerChange ? { confirmCustomerChange: true } : {}),
              ...ueberzahlung,
              consignment: korrektur,
            });
            return {};
          },
          remote: () => ({
            id: invId, expectedRevision: fassung, reason, customerId,
            lines: eigene.map((i) => (bulkIntents[i] ? ({
              kind: 'bulk', ...(lines[i].lineId ? { lineId: lines[i].lineId } : {}), bulkLotId: bulkIntents[i]!.lotId, weightMg: bulkIntents[i]!.weightMg,
              bulkType: bulkIntents[i]!.bulkType, grossFils: bulkIntents[i]!.grossFils, scheme: bulkIntents[i]!.scheme,
              ...(bulkIntents[i]!.description ? { description: bulkIntents[i]!.description } : {}),
            }) : ({
              ...(lines[i].lineId ? { lineId: lines[i].lineId } : {}),
              ...(lines[i].restOf ? { splitOf: lines[i].restOf } : {}),
              productId: lines[i].productId,
              lotId: computed[i]?.lotIdOut ?? null,
              quantity: lines[i].quantity,
              unitPrice: lines[i].unitPrice,
              ...(computed[i]?.product ? { customerGross: computed[i].gross } : {}),
              scheme: lines[i].scheme,
            }))),
            ...(notes ? { notes } : {}),
            ...(issuedDate ? { issuedDate } : {}),
            ...(staffId ? { staffId } : {}),
            ...(confirmCustomerChange ? { confirmCustomerChange: true } : {}),
            ...ueberzahlung,
            consignment: mixedCorrectionBody(korrektur),
          }),
        });
        if (k.kind !== 'ok') {
          if (k.code === OVERPAY_CHOICE_REQUIRED) setNeedOverpayChoice(true);
          if (k.code === CONSIGNOR_OVERPAY_CHOICE_REQUIRED) setAskAllPaid(true);
          setError(fehlertext(k)); return;
        }
        loadConsignments();
        navigate(thenPrint ? `/invoices/${invId}?print=1` : `/invoices/${invId}`);
        return;
      }
      const r = await aendernRechnung.save({
        // MIXED-INVOICE P1a — am Primary exklusiv über die Hausklammer, gegen die gesehene Fassung.
        local: async () => {
          await editInvoiceOnPrimary(invId, {
            lines: payload,
            customerId,
            notes: notes || undefined,
            issuedAt: issuedIso,
            staffId: staffId || undefined,
            deltaPayment,
            reason,
            ...(confirmCustomerChange ? { confirmCustomerChange } : {}),
            ...ueberzahlung,
          }, fassung);
          return {};
        },
        remote: () => ({
          id: invId,
          expectedRevision: fassung,
          reason,
          customerId,
          lines: lines.map((l, i) => bulkIntents[i] ? ({
            kind: 'bulk', ...(l.lineId ? { lineId: l.lineId } : {}), bulkLotId: bulkIntents[i]!.lotId, weightMg: bulkIntents[i]!.weightMg,
            bulkType: bulkIntents[i]!.bulkType, grossFils: bulkIntents[i]!.grossFils, scheme: bulkIntents[i]!.scheme,
            ...(bulkIntents[i]!.description ? { description: bulkIntents[i]!.description } : {}),
          }) : ({
            ...(l.lineId ? { lineId: l.lineId } : {}),
            ...(l.restOf ? { splitOf: l.restOf } : {}),
            productId: l.productId,
            lotId: computed[i]?.lotIdOut ?? null,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            ...(computed[i]?.product ? { customerGross: computed[i].gross } : {}),
            scheme: l.scheme,
          })),
          ...(notes ? { notes } : {}),
          ...(issuedDate ? { issuedDate } : {}),
          ...(staffId ? { staffId } : {}),
          ...(confirmCustomerChange ? { confirmCustomerChange } : {}),
          ...ueberzahlung,
        }),
      });
      if (r.kind !== 'ok') {
        // P1c — das Haus hat eine Überzahlung gesehen, die die Maske nicht kannte: die Wahl einblenden.
        if (r.code === OVERPAY_CHOICE_REQUIRED) setNeedOverpayChoice(true);
        setError(fehlertext(r)); return;
      }
      if (thenPrint) {
        navigate(`/invoices/${editInvoice.id}?print=1`);
      } else {
        navigate(`/invoices/${editInvoice.id}`);
      }
      return;
    }

    // MIXED-INVOICE P3 — mit Kommissionsartikeln: EINE Rechnung über die Verkaufsfolge (je Einlieferer ein Einkauf,
    // Provision, Verlust-Ausgabe, Kommission sold), die eigenen Zeilen auf derselben Rechnung, die Zahlungen wie hier.
    if (isMixed) {
      const eigene = lines.map((_, i) => i).filter((i) => !leereZeile(lines[i]));
      const kons = useConsignmentStore.getState().consignments;
      const input: Omit<MixedInvoiceInput, 'ownLines'> = {
        customerId,
        items: conRows.map((r) => ({
          consignmentId: r.draft.consignmentId, salePrice: r.price, acknowledgeShortfall: r.draft.ack === true,
          taxScheme: r.draft.scheme, consignorTaxScheme: r.con ? consignorVat[r.con.consignorId] : undefined,
          ...(r.vatShortfall !== null && r.draft.vatAck ? { acknowledgeVatShortfall: true } : {}),
        })),
        issuedDate, notes: notes || undefined, ...(staffId ? { staffId } : {}), specialMark,
        ...(zahlungen.length > 0 ? { payments: zahlungen as unknown as InvoiceCreatePayment[] } : {}),
      };
      const revisions = Object.fromEntries(conRows.map((r) => [r.draft.consignmentId, Number(kons.find((c) => c.id === r.draft.consignmentId)?.revision ?? 0)]));
      if (anlegenGemischt.remote && Object.values(revisions).some((v) => !v)) {
        setError(fehlertext(nichtAmClient('selling these consignment items (no revision loaded)'))); return;
      }
      const g = await anlegenGemischt.save({
        local: async () => {
          const sold = await createMixedInvoiceOnPrimary({ ...input, ownLines: eigene.map((i) => payload[i]) as MixedInvoiceInput['ownLines'] });
          return { invoiceId: sold.invoiceId };
        },
        remote: () => mixedInvoiceBody(input, eigene.map((i) => (bulkIntents[i] ? {
          kind: 'bulk', bulkLotId: bulkIntents[i]!.lotId, weightMg: bulkIntents[i]!.weightMg,
          bulkType: bulkIntents[i]!.bulkType, grossFils: bulkIntents[i]!.grossFils, scheme: bulkIntents[i]!.scheme,
          ...(bulkIntents[i]!.description ? { description: bulkIntents[i]!.description } : {}),
        } : {
          productId: lines[i].productId,
          lotId: computed[i]?.selectedLot?.id ?? null,
          quantity: lines[i].quantity,
          unitPrice: lines[i].unitPrice,
          scheme: lines[i].scheme,
        })), revisions),
        shape: (v) => ({ invoiceId: String(v.invoiceId ?? '') }),
      });
      if (g.kind !== 'ok') { setError(fehlertext(g)); return; }
      loadConsignments();
      navigate(thenPrint ? `/invoices/${g.value.invoiceId}?print=1` : `/invoices/${g.value.invoiceId}`);
      return;
    }

    // CENTRAL-UI-PARITY R4B/R6E — dieselbe Absicht, zwei Anschluesse. Am Primary die Hausfolge
    // `createInvoiceInHouse` (Nummernkreis, Bestandsabzug, Steuer, Buchung, Zahlung, Endnummer —
    // alles in den Store-Funktionen, in EINER Transaktion), am Client die gepruefte Fernbuchung
    // `invoices.create`, die auf dem Primary GENAU DIESE Hausfolge ruft. Kopiert wird hier nichts.
    const r = await anlegen.save({
      local: async () => {
        const inv = await createInvoiceOnPrimary({
          customerId, lines: payload, notes: notes || undefined, issuedDate, staffId: staffId || undefined, specialMark,
          ...(zahlungen.length > 0 ? { payments: zahlungen as unknown as InvoiceCreatePayment[] } : {}),
        });
        return { invoiceId: inv.invoiceId };
      },
      remote: () => ({
        customerId,
        lines: lines.map((l, i) => bulkIntents[i] ? ({
          kind: 'bulk', bulkLotId: bulkIntents[i]!.lotId, weightMg: bulkIntents[i]!.weightMg,
          bulkType: bulkIntents[i]!.bulkType, grossFils: bulkIntents[i]!.grossFils, scheme: bulkIntents[i]!.scheme,
          ...(bulkIntents[i]!.description ? { description: bulkIntents[i]!.description } : {}),
        }) : ({
          productId: l.productId,
          lotId: computed[i]?.selectedLot?.id ?? null,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          scheme: l.scheme,
        })),
        ...(notes ? { notes } : {}),
        ...(issuedDate ? { issuedDate } : {}),
        ...(staffId ? { staffId } : {}),
        specialMark,
        ...(zahlungen.length > 0 ? { payments: zahlungen } : {}),
      }),
      shape: (v) => ({ invoiceId: String(v.invoiceId ?? '') }),
    });
    if (r.kind !== 'ok') { setError(fehlertext(r)); return; }

    navigate(thenPrint ? `/invoices/${r.value.invoiceId}?print=1` : `/invoices/${r.value.invoiceId}`);
  }

  return (
    <div className="app-content" style={{ background: '#FFFFFF' }}>
      <div style={{ padding: '32px 48px 80px', maxWidth: 1500 }}>
        {/* Header */}
        <div className="flex items-center justify-between" style={{ marginBottom: 32 }}>
          <div>
            <button onClick={goBack}
              className="flex items-center gap-2 cursor-pointer transition-colors"
              style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 13, marginBottom: 8 }}>
              <ArrowLeft size={16} /> Back
            </button>
            <h1 className="font-display" style={{ fontSize: 30, color: '#0F0F10', lineHeight: 1.2 }}>
              {isEditMode ? `Edit Invoice ${editInvoice ? formatInvoiceDisplayShort(editInvoice) : ''}` : 'Direct Sale'}
            </h1>
            <p style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>
              {isEditMode ? 'All fields editable — Save overwrites the invoice.' : 'Customer, products, tax, payment — all on one page.'}
            </p>
          </div>
          <span style={{
            padding: '6px 14px', borderRadius: 999, fontSize: 11, letterSpacing: '0.06em',
            background: invoiceType === 'INV' ? 'rgba(126,170,110,0.12)' : 'rgba(170,149,110,0.12)',
            color: invoiceType === 'INV' ? '#5C8550' : '#7A6B4F',
            border: `1px solid ${invoiceType === 'INV' ? 'rgba(126,170,110,0.4)' : 'rgba(170,149,110,0.4)'}`,
          }}>
            {invoiceType === 'INV' ? 'FINAL INVOICE (INV)' : 'PARTIAL INVOICE (PINV)'}
          </span>
        </div>

        {/* 1. CUSTOMER */}
        <Card>
          <div className="flex items-start justify-between" style={{ marginBottom: 12, gap: 16 }}>
            <span className="text-overline" style={{ display: 'block' }}>1 · CUSTOMER</span>
            <div style={{ minWidth: 160 }}>
              <span className="text-overline" style={{ display: 'block', marginBottom: 4 }}>INVOICE DATE</span>
              <input type="date" value={issuedDate} onChange={e => setIssuedDate(e.target.value)}
                style={{
                  padding: '6px 10px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 6,
                  background: '#FFFFFF', color: '#0F0F10', width: '100%',
                }}
                title="Default = today. Change for back-dated invoices." />
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 16, marginTop: 12 }}>
            <div>
              <SearchSelect
                label="CUSTOMER"
                placeholder="Search clients..."
                options={customerOptions}
                value={customerId}
                onChange={setCustomerId}
              />
              <button onClick={() => setShowQuickCustomer(true)}
                className="cursor-pointer"
                style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 11, marginTop: 6, padding: 0 }}>
                + New Client
              </button>
            </div>
            {customer && (
              <div style={{ padding: '12px 14px', background: '#FFFFFF', border: '1px solid #E5E9EE', borderRadius: 8 }}>
                <span style={{ fontSize: 11, color: '#6B7280', display: 'block', marginBottom: 4 }}>SELECTED</span>
                <div style={{ fontSize: 14, color: '#0F0F10' }}>{customerFullName(customer)}</div>
                {customer.phone && (
                  <div className="flex items-center gap-1" style={{ marginTop: 4, fontSize: 12, color: '#6B7280' }}>
                    <Phone size={11} /> {customer.phone}
                  </div>
                )}
              </div>
            )}
          </div>
        </Card>

        {/* 2. PRODUCTS */}
        <div style={{ marginTop: 16 }}>
          <Card>
            <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
              <span className="text-overline">2 · PRODUCTS</span>
              <div className="flex gap-2">
                <Button variant="secondary" onClick={addLine}><Plus size={12} /> Add Product</Button>
                <Button variant="secondary" onClick={addBulkLine} data-bulk-add-invoice-line><Plus size={12} /> Add bulk metal</Button>
              </div>
            </div>
            <div style={{ border: '1px solid #E5E9EE', borderRadius: 8, overflow: 'hidden' }}>
              <div style={{
                display: 'grid',
                gridTemplateColumns: '28px minmax(0,4fr) minmax(0,0.9fr) minmax(0,1fr) 56px minmax(0,1fr) minmax(0,0.9fr) minmax(0,1.1fr) 44px',
                gap: 10, padding: '10px 12px', background: '#F2F7FA', borderBottom: '1px solid #E5E9EE',
                fontSize: 10, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.06em',
              }}>
                <span></span>
                <span>Product</span>
                <span>Category</span>
                <span>Tax Scheme</span>
                <span style={{ textAlign: 'center' }}>Qty</span>
                <span style={{ textAlign: 'right' }}>Net / Unit (BHD)<br/><span style={{ fontSize: 9, color: '#9CA3AF', textTransform: 'none', letterSpacing: 0 }}>auto</span></span>
                <span style={{ textAlign: 'right' }}>VAT (BHD)<br/><span style={{ fontSize: 9, color: '#9CA3AF', textTransform: 'none', letterSpacing: 0 }}>auto</span></span>
                <span style={{ textAlign: 'right' }}>Total Price incl. VAT (BHD)<br/><span style={{ fontSize: 9, color: '#9CA3AF', textTransform: 'none', letterSpacing: 0 }}>enter total</span></span>
                <span></span>
              </div>
              {lines.map((l, idx) => {
                const c = computed[idx];
                if (l.bulk) {
                  const b = l.bulk;
                  return (
                    <BulkInvoiceLineRow key={idx} draft={b} lots={bulkLots} scheme={c.scheme}
                      lotScheme={bulkLots.find((x) => x.lotId === b.lotId)?.saleTaxScheme ?? null}
                      cogsFils={b.kept ? b.kept.cogsFils : (b.previewCogsFils ?? null)} net={c.net} vat={c.vat} internalVat={c.internalVat} gross={c.gross}
                      returned={!!l.returnedQty}
                      removable={lines.length > 1 && !l.returnedQty} onRemove={() => removeLine(idx)}
                      onChange={(d) => {
                        const lot = bulkLots.find((x) => x.lotId === d.lotId);
                        updateLine(idx, { bulk: d, productId: d.kept ? l.productId : (lot?.productId ?? ''), quantity: 1 });
                      }} />
                  );
                }
                const cat = c.product ? categories.find(cc => cc.id === c.product?.categoryId) : undefined;
                const expanded = !!expandedLines[idx];
                return (
                <div key={idx} style={{ borderBottom: '1px solid #E5E9EE' }}>
                  <div style={{
                    display: 'grid',
                    gridTemplateColumns: '28px minmax(0,4fr) minmax(0,0.9fr) minmax(0,1fr) 56px minmax(0,1fr) minmax(0,0.9fr) minmax(0,1.1fr) 44px',
                    gap: 10, padding: '10px 12px', alignItems: 'center',
                  }}>
                    {/* Chevron VOR dem Produkt — nur klickbar wenn Produkt gewaehlt und Specs vorhanden */}
                    {c.product && lineHasDetails(c.product, categories) ? (
                      <button data-invoice-line-toggle={idx} onClick={() => setExpandedLines(prev => ({ ...prev, [idx]: !prev[idx] }))}
                        title={expanded ? 'Details ausblenden' : 'Produkt-Details anzeigen'}
                        className="cursor-pointer"
                        style={{
                          width: 28, height: 28, borderRadius: 6,
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          background: expanded ? 'rgba(126,91,239,0.1)' : 'transparent',
                          border: '1px solid ' + (expanded ? 'rgba(126,91,239,0.3)' : '#D5D9DE'),
                          color: expanded ? '#7E5BEF' : '#6B7280',
                          padding: 0,
                        }}>
                        <ChevronDown size={14} style={{ transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.15s' }} />
                      </button>
                    ) : <span />}
                    <div style={{ minWidth: 0 }}>
                      <SearchSelect
                        placeholder="Pick product..."
                        options={productOptionsForLine(l, idx)}
                        matchAllWords
                        value={l.productId}
                        onChange={pid => pickProductForLine(idx, pid)}
                        disabled={!!l.returnedQty || !!l.restOf}
                        renderPreview={id => {
                          const p = products.find(x => x.id === id);
                          return p ? <ProductHoverCard product={p} categories={categories} /> : null;
                        }}
                      />
                      {/* MIXED-INVOICE P1c — Teilretoure: die retournierten Stücke bleiben, nur der Rest ist korrigierbar. */}
                      {!!l.returnedQty && (
                        <div data-invoice-line-returned={idx} title="Returned pieces keep item, price and tax — their return stays as it is."
                          style={{ marginTop: 4, fontSize: 10, color: '#DC2626' }}>
                          Returned {l.returnedQty}{l.kept && l.kept.qty > l.returnedQty ? ` of ${l.kept.qty}` : ''} · price and tax stay
                        </div>
                      )}
                      {!!l.restOf && (
                        <div data-invoice-line-rest={idx} title="Only the pieces that were not returned can be corrected."
                          style={{ marginTop: 4, fontSize: 10, color: '#B45309' }}>
                          Not returned · {l.kept?.qty ?? l.quantity} piece(s) · correctable
                        </div>
                      )}
                      {/* Phase 3 — Lot-Picker wenn mehrere ACTIVE Lots fuer das Produkt
                          existieren. Single-Lot bleibt unsichtbar (UX wie bisher). */}
                      {c.kept && (
                        <div title="This line keeps the stock lot it was sold from. To sell from another lot, add a new line."
                          style={{ marginTop: 4, fontSize: 10, color: '#9CA3AF' }}>
                          Lot · {c.selectedLot
                            ? formatLotLabel(c.selectedLot, c.selectedLot.purchaseNumber || undefined)
                            : `as sold · ${c.kept.cost.toLocaleString('en-US', { maximumFractionDigits: 0 })} BHD cost`} · fixed
                        </div>
                      )}
                      {c.keptShort && (
                        <div style={{ marginTop: 4, fontSize: 11, color: '#DC2626' }}>{c.keptShort}</div>
                      )}
                      {!c.kept && c.lots.length > 1 && (
                        <select
                          value={l.lotId || c.selectedLot?.id || ''}
                          onChange={e => updateLine(idx, { lotId: e.target.value })}
                          title="Pick which stock lot (charge) is being sold"
                          style={{
                            marginTop: 6, padding: '5px 7px', fontSize: 11,
                            border: '1px solid #D5D9DE', borderRadius: 4, background: '#FFFFFF',
                            width: '100%', color: '#4B5563',
                          }}
                        >
                          {(() => {
                            // Rest je Los nach den ANDEREN Zeilen dieser Rechnung — ein ausgeschöpftes Los ist sichtbar.
                            const frei = lotRestFor(c.lots, assignedLots, pickLines, idx);
                            return c.lots.map(lot => {
                              const f = frei.get(lot.id) ?? lot.qtyRemaining;
                              return (
                                <option key={lot.id} value={lot.id}>
                                  {formatLotLabel(lot, lot.purchaseNumber || undefined)}{f < lot.qtyRemaining ? ` · ${f} free` : ''}
                                </option>
                              );
                            });
                          })()}
                        </select>
                      )}
                      {!c.kept && c.lots.length === 1 && c.selectedLot && (
                        <div style={{ marginTop: 4, fontSize: 10, color: '#9CA3AF' }}>
                          Lot · {c.selectedLot.unitCost.toLocaleString('en-US', { maximumFractionDigits: 0 })} BHD cost
                        </div>
                      )}
                    </div>
                    <span style={{ fontSize: 12, color: cat ? cat.color : '#6B7280', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {cat?.name || '—'}
                    </span>
                    <select value={l.scheme} data-invoice-line-scheme={idx}
                      disabled={!!l.returnedQty}
                      title={l.returnedQty ? 'Returned pieces keep their tax' : 'Changing the tax keeps the customer price incl. VAT'}
                      onChange={e => {
                        const next = e.target.value as Scheme;
                        if (!c.product) { updateLine(idx, { scheme: next }); return; }
                        // MIXED-INVOICE P1c — der Kundenpreis inkl. VAT bleibt; nur seine Aufteilung (Netto/VAT) folgt der
                        // neuen Steuerart. Dieselbe Regel an Primary und PC2 (`unitNetKeepingGross`).
                        const resolvedNext = (next === 'auto' ? (c.product.taxScheme as 'VAT_10' | 'ZERO' | 'MARGIN') : next);
                        const rateNext = resolvedNext === 'ZERO' ? 0 : 10;
                        updateLine(idx, { scheme: next, unitPrice: unitNetFromGross(c.gross, l.quantity, resolvedNext, rateNext) });
                        setLineTotalDrafts(d => { const n = { ...d }; delete n[idx]; return n; });
                      }}
                      style={{ padding: '7px 8px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 4, background: '#FFFFFF', minWidth: 0, width: '100%' }}>
                      <option value="auto">Auto ({c.product?.taxScheme || '—'})</option>
                      <option value="VAT_10">VAT 10%</option>
                      <option value="ZERO">Zero</option>
                      <option value="MARGIN">Margin</option>
                    </select>
                    <input type="number" min={1} step="1" value={l.quantity} disabled={!!l.returnedQty} data-invoice-line-qty={idx}
                      onChange={e => updateLine(idx, { quantity: Math.max(1, parseInt(e.target.value) || 1) })}
                      className="font-mono"
                      style={{ padding: '8px 10px', fontSize: 13, border: '1px solid #D5D9DE', borderRadius: 4, textAlign: 'right', minWidth: 0, width: '100%' }} />
                    <span className="font-mono" style={{ padding: '8px 10px', fontSize: 13, color: '#4B5563', background: '#F2F7FA', border: '1px solid #E5E9EE', borderRadius: 4, textAlign: 'right', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      <Bhd v={c.net / Math.max(1, l.quantity)}/>
                    </span>
                    {c.scheme === 'MARGIN' ? (
                      <span className="font-mono" title="Internal VAT liability on margin (not shown to customer)"
                        style={{ padding: '8px 10px', fontSize: 13, color: '#FF8730', background: 'rgba(255,135,48,0.06)', border: '1px solid rgba(255,135,48,0.25)', borderRadius: 4, textAlign: 'right', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <Bhd v={c.internalVat}/>
                        <span style={{ fontSize: 9, color: '#FF8730', marginLeft: 4, opacity: 0.7 }}>int</span>
                      </span>
                    ) : (
                      <span className="font-mono" style={{ padding: '8px 10px', fontSize: 13, color: '#4B5563', background: '#F2F7FA', border: '1px solid #E5E9EE', borderRadius: 4, textAlign: 'right', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <Bhd v={c.vat}/>
                      </span>
                    )}
                    <input type="text" inputMode="decimal" disabled={!!l.returnedQty} data-invoice-line-gross={idx}
                      value={lineTotalDrafts[idx] !== undefined ? lineTotalDrafts[idx] : (Number.isFinite(c.gross) ? c.gross.toFixed(2) : '0')}
                      onChange={e => {
                        const sanitized = e.target.value.replace(/,/g, '.').replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1');
                        setLineTotalDrafts(d => ({ ...d, [idx]: sanitized }));
                        const newGross = parseFloat(sanitized) || 0;
                        const unit = unitNetFromGross(newGross, l.quantity, c.scheme, c.vatRate);
                        updateLine(idx, { unitPrice: unit });
                      }}
                      onBlur={() => setLineTotalDrafts(d => { const next = { ...d }; delete next[idx]; return next; })}
                      className="font-mono"
                      style={{ padding: '8px 10px', fontSize: 13, border: '1px solid #0F0F10', borderRadius: 4, textAlign: 'right', minWidth: 0, width: '100%', fontWeight: 600 }} />
                    <button onClick={() => removeLine(idx)}
                        disabled={lines.length === 1 || !!l.returnedQty}
                        title={l.returnedQty ? 'Returned pieces stay on the invoice' : lines.length === 1 ? 'Mindestens eine Zeile erforderlich' : l.restOf ? 'Take the pieces not returned off the invoice' : 'Diese Zeile entfernen'}
                        className="cursor-pointer transition-all"
                        style={{
                          width: 36, height: 36, borderRadius: 10,
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          background: lines.length === 1 ? 'rgba(220,38,38,0.05)' : 'rgba(220,38,38,0.10)',
                          border: '1px solid ' + (lines.length === 1 ? 'rgba(220,38,38,0.15)' : 'rgba(220,38,38,0.30)'),
                          color: '#DC2626',
                          opacity: lines.length === 1 ? 0.4 : 1,
                          cursor: lines.length === 1 ? 'not-allowed' : 'pointer',
                        }}
                        onMouseEnter={e => { if (lines.length > 1) { e.currentTarget.style.background = '#DC2626'; e.currentTarget.style.color = '#FFFFFF'; } }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'rgba(220,38,38,0.10)'; e.currentTarget.style.color = '#DC2626'; }}>
                        <Trash2 size={16} strokeWidth={2} />
                      </button>
                  </div>
                  {/* Expanded Product-Detail-Panel — Specs-Grid + Image */}
                  {expanded && c.product && <LineProductDetails product={c.product} categories={categories} index={idx} />}
                </div>
                );
              })}
            </div>
            <p style={{ fontSize: 11, color: '#6B7280', marginTop: 8 }}>
              Tax scheme "Auto" follows the product default. Manual: VAT 10% / Zero / Margin per line.
            </p>
          </Card>
        </div>

        {/* 2b. MIXED-INVOICE P3/P4 — Kommissionsartikel auf derselben Rechnung (nur ADMIN/MANAGER), beim Anlegen und Ändern. */}
        {mixedAllowed && (!isEditMode || conHydrated) && (
          <ConsignmentInvoiceLines
            drafts={conDrafts}
            rows={conRows}
            onDrafts={setConDrafts}
            consignorVat={consignorVat}
            onConsignorVat={(k, v) => setConsignorVat((prev) => ({ ...prev, [k]: v }))}
            customerId={customerId}
            {...(isEditMode && editInvoice ? { edit: {
              invoiceId: editInvoice.id,
              plan,
              purchaseVat,
              onPurchaseVat: (pid: string, v: 'ZERO' | 'VAT_10') => setPurchaseVat((prev) => ({ ...prev, [pid]: v })),
              overpay,
              onOverpay: (pid: string, v: ConsignorOverpayChoice) => setOverpay((prev) => ({ ...prev, [pid]: v })),
              lossOverpay,
              onLossOverpay: (cid: string, v: ConsignorOverpayChoice) => setLossOverpay((prev) => ({ ...prev, [cid]: v })),
              migrateLoss,
              onMigrateLoss: (cid: string, v: boolean) => setMigrateLoss((prev) => ({ ...prev, [cid]: v })),
              onKeep: (c: Consignment) => {
                const l = (editInvoice.lines || []).find((x) => x.productId === c.productId);
                const gross = Math.round((Number(l?.lineTotal) || 0) * 1000) / 1000;
                const scheme = (String(l?.taxScheme ?? 'MARGIN') as SaleScheme);
                setConDrafts((prev) => [...prev, { consignmentId: c.id, priceText: gross.toFixed(3), scheme, ack: false, vatAck: false, kept: { salePrice: gross, scheme } }]);
              },
              askAllPaid,
            } } : {})}
          />
        )}
        {mixedAllowed && isEditMode && !conHydrated && (
          <div style={{ marginTop: 16, fontSize: 12, color: '#6B7280' }} data-mixed-con-loading>Loading the consignment lines of this invoice…</div>
        )}

        {/* 3. + 4. PRICING (Net / Tax / Total auf einen Blick) */}
        <div style={{ marginTop: 16 }}>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>3 · PRICING (NET · TAX · TOTAL)</span>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 16, marginTop: 12 }}>
              <div>
                <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>NET (SUM)</span>
                <div className="font-display" style={{ fontSize: 22, color: '#0F0F10' }}>
                  <Bhd v={subtotal}/> <span style={{ fontSize: 12, color: '#6B7280' }}>BHD</span>
                </div>
              </div>
              <div>
                <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>VAT</span>
                <div className="font-display" style={{ fontSize: 22, color: '#AA956E' }}>
                  <Bhd v={totalVat}/> <span style={{ fontSize: 12, color: '#6B7280' }}>BHD</span>
                </div>
                {/* Nur Anzeige: VAT auf die Marge der MARGIN-Zeilen (intern, nicht auf der Rechnung des Kunden). Keine Buchung. */}
                {marginVatSum > 0.0005 && (
                  <div data-invoice-margin-vat title="Internal VAT on the margin of the Margin lines — not shown to the customer, nothing is booked here"
                    className="font-mono" style={{ marginTop: 6, fontSize: 12, color: '#FF8730' }}>
                    + Margin VAT (internal) <Bhd v={marginVatSum}/> BHD
                  </div>
                )}
                {marginVatSum > 0.0005 && totalVat > 0.0005 && (
                  <div data-invoice-vat-combined title="VAT of the invoice plus the internal margin VAT — display only"
                    className="font-mono" style={{ marginTop: 2, fontSize: 12, fontWeight: 600, color: '#0F0F10' }}>
                    = Total VAT (internal) <Bhd v={totalVat + marginVatSum}/> BHD
                  </div>
                )}
              </div>
              <div>
                <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>TOTAL</span>
                <div className="font-display" style={{ fontSize: 26, color: '#C6A36D' }}>
                  <Bhd v={total}/> <span style={{ fontSize: 12, color: '#6B7280' }}>BHD</span>
                </div>
              </div>
            </div>
          </Card>
        </div>

        {/* 5. PAYMENT */}
        <div style={{ marginTop: 16 }}>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>4 · PAYMENT</span>
            {isEditMode ? (<>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 12 }}>
              <div>
                <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>METHOD</span>
                <div className="flex gap-2" style={{ marginTop: 6 }}>
                  {([
                    { id: 'cash', label: 'Cash' },
                    { id: 'bank_transfer', label: 'Bank' },
                    { id: 'card', label: 'Card' },
                    { id: 'benefit', label: 'Benefit' },
                  ] as const).map(m => {
                    const active = paymentMethod === m.id;
                    return (
                      <button key={m.id} type="button" onClick={() => setPaymentMethod(m.id)} data-invoice-pay-method={m.id}
                        className="cursor-pointer rounded"
                        style={{ padding: '8px 16px', fontSize: 13,
                          border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                          color: active ? '#0F0F10' : '#6B7280',
                          background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                        }}>{m.label}</button>
                    );
                  })}
                </div>
                {/* v0.7.26 — Karten-Brand: Normal / Amex / Debit (je eigener Satz in Settings). */}
                {paymentMethod === 'card' && (
                  <div className="flex gap-2" style={{ marginTop: 10 }}>
                    {CARD_BRAND_OPTIONS.map(b => {
                      const on = cardBrand === b.id;
                      return (
                        <button key={b.id} type="button" onClick={() => setCardBrand(b.id)} data-invoice-pay-card-brand={b.id}
                          className="cursor-pointer rounded"
                          style={{ padding: '6px 14px', fontSize: 12,
                            border: `1px solid ${on ? '#0F0F10' : '#D5D9DE'}`,
                            color: on ? '#0F0F10' : '#6B7280',
                            background: on ? 'rgba(15,15,16,0.06)' : 'transparent',
                          }}>{b.label}</button>
                      );
                    })}
                  </div>
                )}
              </div>
              <Input label="PAID AMOUNT (BHD)" type="number" step="0.001"
                value={paidAmount || ''} onChange={e => setPaidAmount(parseFloat(e.target.value) || 0)} data-invoice-pay-amount />
            </div>
            <div className="flex gap-2" style={{ marginTop: 14 }}>
              <button onClick={() => setPaidAmount(total)} data-invoice-pay-full
                className="cursor-pointer rounded"
                style={{ padding: '6px 12px', fontSize: 11, border: '1px solid #D5D9DE', color: '#6B7280', background: 'transparent' }}>
                Pay Full
              </button>
              <button onClick={() => setPaidAmount(0)} data-invoice-pay-later
                className="cursor-pointer rounded"
                style={{ padding: '6px 12px', fontSize: 11, border: '1px solid #D5D9DE', color: '#6B7280', background: 'transparent' }}>
                Pay Later
              </button>
            </div>
            </>) : (<>
            {/* v0.8.87 — mehrere Zahlungen beim Anlegen: je Weg, Kartenart, Betrag und Tag (vorbelegt: Rechnungsdatum). */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }} data-invoice-pay-rows>
              {payRows.map((r, idx) => {
                const fee = cardFeePreview(r);
                return (
                  <div key={r.key} data-invoice-pay-row={idx}
                    style={{ display: 'grid', gridTemplateColumns: '1.6fr 1fr 1fr auto', gap: 12, alignItems: 'end', padding: '10px 12px', border: '1px solid #E5E9EE', borderRadius: 8 }}>
                    <div>
                      <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>{payRows.length > 1 ? `PAYMENT ${idx + 1} · METHOD` : 'METHOD'}</span>
                      <div className="flex gap-2" style={{ marginTop: 6, flexWrap: 'wrap' }}>
                        {([
                          { id: 'cash', label: 'Cash' },
                          { id: 'bank_transfer', label: 'Bank' },
                          { id: 'card', label: 'Card' },
                          { id: 'benefit', label: 'Benefit' },
                        ] as const).map(m => {
                          const active = r.method === m.id;
                          return (
                            <button key={m.id} type="button" onClick={() => updatePayRow(r.key, { method: m.id })} data-invoice-pay-method={m.id}
                              className="cursor-pointer rounded"
                              style={{ padding: '8px 14px', fontSize: 13,
                                border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                                color: active ? '#0F0F10' : '#6B7280',
                                background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                              }}>{m.label}</button>
                          );
                        })}
                      </div>
                      {r.method === 'card' && (
                        <div className="flex gap-2" style={{ marginTop: 8 }}>
                          {CARD_BRAND_OPTIONS.map(b => {
                            const on = r.cardBrand === b.id;
                            return (
                              <button key={b.id} type="button" onClick={() => updatePayRow(r.key, { cardBrand: b.id })} data-invoice-pay-card-brand={b.id}
                                className="cursor-pointer rounded"
                                style={{ padding: '5px 12px', fontSize: 12,
                                  border: `1px solid ${on ? '#0F0F10' : '#D5D9DE'}`,
                                  color: on ? '#0F0F10' : '#6B7280',
                                  background: on ? 'rgba(15,15,16,0.06)' : 'transparent',
                                }}>{b.label}</button>
                            );
                          })}
                        </div>
                      )}
                      {r.method === 'card' && (
                        debitFeeMissing(r) ? (
                          <div style={{ fontSize: 11, color: '#AA6E6E', marginTop: 6 }} data-invoice-pay-fee={idx} data-invoice-pay-fee-missing>
                            {DEBIT_FEE_MISSING}
                          </div>
                        ) : (
                          <div style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }} data-invoice-pay-fee={idx}>
                            {fee !== null ? <>Card fee <Bhd v={fee}/> BHD (booked with this payment)</> : 'The card fee is booked with this payment by the main computer.'}
                          </div>
                        )
                      )}
                    </div>
                    <Input label="AMOUNT (BHD)" type="number" step="0.001" min="0"
                      value={r.amountText} onChange={e => updatePayRow(r.key, { amountText: e.target.value })} data-invoice-pay-amount />
                    <Input label="PAYMENT DATE" type="date" min={issuedDate} max={latestBusinessDate()}
                      value={r.date} onChange={e => updatePayRow(r.key, { date: e.target.value, dateTouched: true })} data-invoice-pay-date />
                    <button type="button" onClick={() => removePayRow(r.key)} data-invoice-pay-remove={idx} title="Remove this payment"
                      className="cursor-pointer rounded" disabled={payRows.length === 1 && !r.amountText}
                      style={{ padding: 8, border: '1px solid #D5D9DE', background: 'transparent', color: '#9CA3AF', marginBottom: 2 }}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                );
              })}
            </div>
            <div className="flex gap-2" style={{ marginTop: 14 }}>
              <button onClick={addPayRow} data-invoice-pay-add disabled={payRows.length >= MAX_CREATE_PAYMENTS}
                className="cursor-pointer rounded flex items-center gap-1"
                style={{ padding: '6px 12px', fontSize: 11, border: '1px solid #0F0F10', color: '#0F0F10', background: 'transparent' }}>
                <Plus size={12} /> Add Payment
              </button>
              <button data-invoice-pay-full
                onClick={() => setPayRows(prev => {
                  const last = prev[prev.length - 1];
                  const others = prev.slice(0, -1).reduce((sum, x) => sum + Math.max(0, payAmountOf(x)), 0);
                  const rest = Math.max(0, total - others);
                  return prev.map(x => (x.key === last.key ? { ...x, amountText: rest > 0.0005 ? rest.toFixed(3) : '' } : x));
                })}
                className="cursor-pointer rounded"
                style={{ padding: '6px 12px', fontSize: 11, border: '1px solid #D5D9DE', color: '#6B7280', background: 'transparent' }}>
                Pay Full
              </button>
              <button data-invoice-pay-later
                onClick={() => {
                  setPayRows([{ key: payRowSeq, method: 'cash', cardBrand: 'normal', amountText: '', date: issuedDate, dateTouched: false }]);
                  setPayRowSeq(n => n + 1);
                }}
                className="cursor-pointer rounded"
                style={{ padding: '6px 12px', fontSize: 11, border: '1px solid #D5D9DE', color: '#6B7280', background: 'transparent' }}>
                Pay Later
              </button>
            </div>
            {createPaid > total + 0.0005 && (
              <div style={{ marginTop: 12, padding: '8px 12px', background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.3)', borderRadius: 6, fontSize: 12, color: '#B91C1C' }} data-invoice-pay-over>
                The payments (<strong><Bhd v={createPaid}/> BHD</strong>) exceed the total. An overpayment is recorded on the invoice page, where it becomes customer credit.
              </div>
            )}
            </>)}
            {isEditMode && (
              <div style={{ marginTop: 12, padding: '8px 12px', background: 'rgba(170,149,110,0.08)', border: '1px solid rgba(170,149,110,0.3)', borderRadius: 6, fontSize: 12, color: '#7A6B4F' }}>
                Paid so far: <strong><Bhd v={originalPaid}/> BHD</strong>. If you raise the amount, the difference is booked as a new payment. Existing payments are not overwritten — for detailed payment management use the detail page. If the new total is below the paid amount, you choose below: customer credit or refund.
              </div>
            )}
            {/* MIXED-INVOICE P1c — Pflichtwahl bei Überzahlung: Guthaben ODER Rückzahlung (offener Anspruch bis zur Auszahlung). */}
            {showOverpayChoice && (
              <div data-invoice-overpay-choice
                style={{ marginTop: 12, padding: '12px 14px', background: 'rgba(217,119,6,0.06)', border: '1px solid rgba(217,119,6,0.35)', borderRadius: 8, fontSize: 12, color: '#92400E' }}>
                <div style={{ fontWeight: 600 }}>
                  {overpaidBy > 0.0005 ? <>The invoice is overpaid by <Bhd v={overpaidBy}/> BHD.</> : 'This change leaves the invoice overpaid.'} Choose what happens with it — one of the two, never both:
                </div>
                <label className="flex items-center gap-2 cursor-pointer" style={{ marginTop: 8 }}>
                  <input type="radio" name="invoice-overpay" checked={effectiveOverpayChoice === 'credit'}
                    onChange={() => { setOverpayChoice('credit'); setRefundNow(false); }} data-invoice-overpay="credit" />
                  <span>Keep as <strong>customer credit</strong> — usable on later purchases</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer" style={{ marginTop: 6 }}>
                  <input type="radio" name="invoice-overpay" checked={effectiveOverpayChoice === 'refund'}
                    onChange={() => setOverpayChoice('refund')} data-invoice-overpay="refund" />
                  <span><strong>Refund</strong> to the customer</span>
                </label>
                {effectiveOverpayChoice === 'refund' && (
                  <div style={{ marginLeft: 22, marginTop: 8, padding: '10px 12px', border: '1px solid #E5E9EE', borderRadius: 8, background: '#FFFFFF', color: '#4B5563' }}>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={refundNow} onChange={e => setRefundNow(e.target.checked)} data-invoice-refund-now />
                      <span>Paid out now (with method and date)</span>
                    </label>
                    {refundNow ? (
                      <div className="flex gap-3 items-end" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                        <div className="flex gap-2">
                          {REFUND_PAYOUT_METHODS.map(m => {
                            const on = refundMethod === m;
                            return (
                              <button key={m} type="button" onClick={() => setRefundMethod(m)} data-invoice-refund-method={m}
                                className="cursor-pointer rounded"
                                style={{ padding: '7px 14px', fontSize: 12, border: `1px solid ${on ? '#0F0F10' : '#D5D9DE'}`,
                                  color: on ? '#0F0F10' : '#6B7280', background: on ? 'rgba(15,15,16,0.06)' : 'transparent' }}>
                                {m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : 'Benefit'}
                              </button>
                            );
                          })}
                        </div>
                        <Input label="PAID OUT ON" type="date" min={issuedDate} max={latestBusinessDate()}
                          value={refundDate} onChange={e => setRefundDate(e.target.value)} data-invoice-refund-date />
                      </div>
                    ) : (
                      <div style={{ marginTop: 6, fontSize: 11 }} data-invoice-refund-claim-note>
                        Stays an <strong>open refund owed</strong> to the customer until it is paid out (“Record refund” on the invoice). No cash or bank booking before that.
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            <div style={{ marginTop: 16, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
              <div style={{ padding: 12, background: '#F2F7FA', borderRadius: 8, border: '1px solid #E5E9EE' }}>
                <span className="text-overline">PAID</span>
                <div className="font-mono" style={{ fontSize: 17, color: '#7EAA6E', marginTop: 4 }}>
                  <Bhd v={paidNow}/> BHD
                </div>
              </div>
              <div style={{ padding: 12, background: '#F2F7FA', borderRadius: 8, border: '1px solid #E5E9EE' }}>
                <span className="text-overline">REMAINING</span>
                <div className="font-mono" style={{ fontSize: 17, color: remaining > 0 ? '#AA956E' : '#7EAA6E', marginTop: 4 }}>
                  <Bhd v={remaining}/> BHD
                </div>
              </div>
            </div>
          </Card>
        </div>

        {/* 6. INVOICE TYPE (Auto, Anzeige) */}
        <div style={{ marginTop: 16 }}>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>5 · INVOICE TYPE</span>
            <div className="flex gap-3 items-center" style={{ marginTop: 12 }}>
              <span style={{
                padding: '8px 16px', borderRadius: 999, fontSize: 13,
                background: invoiceType === 'INV' ? 'rgba(126,170,110,0.12)' : 'rgba(170,149,110,0.12)',
                color: invoiceType === 'INV' ? '#5C8550' : '#7A6B4F',
                border: `1px solid ${invoiceType === 'INV' ? 'rgba(126,170,110,0.4)' : 'rgba(170,149,110,0.4)'}`,
              }}>
                {invoiceType === 'INV' ? 'FINAL INVOICE (INV)' : 'PARTIAL INVOICE (PINV)'}
              </span>
              <span style={{ fontSize: 12, color: '#6B7280' }}>
                Set automatically: fully paid → INV, otherwise PINV. On later full payment the system promotes PINV → INV.
              </span>
            </div>
          </Card>
        </div>

        {/* Staff + Notes */}
        <div style={{ marginTop: 16, display: 'grid', gridTemplateColumns: 'minmax(0,0.7fr) minmax(0,1.3fr)', gap: 16 }}>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>STAFF</span>
            {activeEmployees.length === 0 ? (
              <span style={{ fontSize: 12, color: '#6B7280' }}>
                No employees yet. <a href="/employees" style={{ color: '#3D7FFF' }}>Add one</a> to track who closed this sale.
              </span>
            ) : (
              <select
                value={staffId}
                onChange={e => setStaffId(e.target.value)}
                style={{
                  width: '100%', padding: '10px 12px', fontSize: 13,
                  border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF', color: '#0F0F10',
                }}
              >
                <option value="">— Unassigned —</option>
                {activeEmployees.map(emp => (
                  <option key={emp.id} value={emp.id}>
                    {emp.name}{emp.role ? ` · ${emp.role}` : ''}
                  </option>
                ))}
              </select>
            )}
            <span style={{ display: 'block', marginTop: 6, fontSize: 11, color: '#6B7280' }}>
              Who closed this sale (optional).
            </span>
          </Card>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>NOTES (OPTIONAL)</span>
            <textarea value={notes} onChange={e => setNotes(e.target.value)}
              rows={3} placeholder="e.g. delivery details, special requests…"
              style={{ width: '100%', padding: '10px 12px', border: '1px solid #D5D9DE', borderRadius: 6, fontSize: 13, resize: 'vertical' }} />
          </Card>
        </div>

        {/* EDIT REASON — E1: Pflicht-Grund im Edit-Modus, prominent direkt vor Summary/Save.
            Eigenes Feld, getrennt von NOTES; gleicher editReason-State wie die Save-Validierung.
            Validierungsfehler wird INLINE am Feld gezeigt (roter Rand + Meldung darunter),
            nicht isoliert unten unter der Summary. Nur im Edit-Modus gerendert → Create unberührt. */}
        {isEditMode && (
          <div style={{ marginTop: 16 }}>
            <Card>
              <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>REASON FOR EDIT *</span>
              <textarea value={editReason}
                onChange={e => { setEditReason(e.target.value); if (error === EDIT_REASON_REQUIRED_MESSAGE) setError(''); }}
                rows={2}
                placeholder="Explain why this invoice is being changed... (required — saved to the audit log)"
                style={{
                  width: '100%', padding: '10px 12px', fontSize: 13, resize: 'vertical',
                  border: `1px solid ${error === EDIT_REASON_REQUIRED_MESSAGE ? '#DC2626' : '#D5D9DE'}`,
                  borderRadius: 6, background: '#FFFFFF', color: '#0F0F10',
                }} />
              {error === EDIT_REASON_REQUIRED_MESSAGE && (
                <div style={{ marginTop: 6, fontSize: 12, color: '#DC2626' }}>{EDIT_REASON_REQUIRED_MESSAGE}</div>
              )}
            </Card>
          </div>
        )}

        {/* 7. SUMMARY BOX — Premium Lila-Card im Dashboard-Spot-Look (Two-Tone-Glow) */}
        <div style={{
          position: 'relative', marginTop: 24, padding: '24px 28px', borderRadius: 20,
          background: 'linear-gradient(135deg, #5B3DCC 0%, #715DE3 50%, #8B7AE8 100%)',
          border: '1px solid rgba(255,255,255,0.10)', overflow: 'hidden',
          boxShadow: '0 16px 48px rgba(91,61,204,0.25)', color: '#FFFFFF',
        }}>
          <div style={{ position: 'absolute', left: -80, bottom: -120, width: 320, height: 320, background: 'radial-gradient(circle, rgba(236,72,153,0.55) 0%, rgba(236,72,153,0) 70%)', filter: 'blur(20px)', pointerEvents: 'none' }} />
          <div style={{ position: 'absolute', right: -100, top: -100, width: 280, height: 280, background: 'radial-gradient(circle, rgba(115,217,237,0.35) 0%, rgba(115,217,237,0) 70%)', filter: 'blur(30px)', pointerEvents: 'none' }} />
          <div style={{ position: 'relative', zIndex: 1 }}>
            <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.75)', letterSpacing: '0.10em', textTransform: 'uppercase', fontWeight: 600 }}>Summary</span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 16, marginTop: 12 }}>
              <div>
                <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', marginBottom: 4 }}>SUBTOTAL</div>
                <div className="font-mono" style={{ fontSize: 16, color: '#FFFFFF' }}><Bhd v={subtotal}/> BHD</div>
              </div>
              <div>
                <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', marginBottom: 4 }}>VAT</div>
                <div className="font-mono" style={{ fontSize: 16, color: '#FFD27D' }}><Bhd v={totalVat}/> BHD</div>
                {marginVatSum > 0.0005 && (
                  <div data-invoice-summary-margin-vat title="Internal VAT on the margin of the Margin lines — not shown to the customer, nothing is booked here"
                    className="font-mono" style={{ marginTop: 4, fontSize: 11, color: '#FFB27A' }}>
                    + Margin VAT (int.) <Bhd v={marginVatSum}/> BHD
                  </div>
                )}
                {marginVatSum > 0.0005 && totalVat > 0.0005 && (
                  <div data-invoice-summary-vat-combined title="VAT of the invoice plus the internal margin VAT — display only"
                    className="font-mono" style={{ marginTop: 2, fontSize: 11, fontWeight: 600, color: '#FFFFFF' }}>
                    = Total VAT (internal) <Bhd v={totalVat + marginVatSum}/> BHD
                  </div>
                )}
              </div>
              <div>
                <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', marginBottom: 4 }}>TOTAL</div>
                <div className="font-mono" style={{ fontSize: 18, color: '#FFFFFF' }}><Bhd v={total}/> BHD</div>
              </div>
              <div>
                <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', marginBottom: 4 }}>PAID</div>
                <div className="font-mono" style={{ fontSize: 16, color: '#86E5A4' }}><Bhd v={paidNow}/> BHD</div>
              </div>
              <div>
                <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', marginBottom: 4 }}>REMAINING</div>
                <div className="font-mono" style={{ fontSize: 16, color: remaining > 0 ? '#FFD27D' : '#86E5A4' }}><Bhd v={remaining}/> BHD</div>
              </div>
            </div>
          </div>
        </div>

        {/* Error — E1: der Edit-Reason-Fehler wird INLINE am Reason-Feld oben gezeigt, daher hier
            unterdrückt (nicht isoliert unter der Summary doppeln). Alle anderen Fehler bleiben hier. */}
        {error && error !== EDIT_REASON_REQUIRED_MESSAGE && (
          <div data-save-error style={{ marginTop: 16, padding: '10px 14px', background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.3)', borderRadius: 8, fontSize: 12, color: '#DC2626' }}>
            {error}
          </div>
        )}

        {/* 8. ACTION BUTTONS */}
        <div className="flex justify-between" style={{ marginTop: 24, paddingTop: 20, borderTop: '1px solid #E5E9EE' }}>
          <Button variant="ghost" onClick={() => navigate(isEditMode && editInvoice ? `/invoices/${editInvoice.id}` : '/invoices')}><X size={14} /> Cancel</Button>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => handleSave(true)} disabled={anlegen.busy || aendernRechnung.busy || anlegenGemischt.busy || !conHydrated} data-invoice-save-print><Printer size={14} /> Save & Print</Button>
            <Button variant="primary" onClick={() => handleSave(false)} disabled={anlegen.busy || aendernRechnung.busy || anlegenGemischt.busy || !conHydrated} data-save-invoice data-invoice-save><Save size={14} /> {anlegen.busy || aendernRechnung.busy || anlegenGemischt.busy ? 'Saving…' : (isEditMode ? 'Save Changes' : 'Save Invoice')}</Button>
          </div>
        </div>
      </div>

      <QuickCustomerModal open={showQuickCustomer} onClose={() => setShowQuickCustomer(false)}
        onCreated={(id) => { loadCustomers(); setCustomerId(id); }} />

      <NumberTypeDialog
        open={!!numberDialog}
        variant="sales"
        onCancel={() => setNumberDialog(null)}
        onConfirm={(special) => {
          const ctx = numberDialog;
          setNumberDialog(null);
          if (ctx) void performSave(ctx.thenPrint, special);
        }}
      />
    </div>
  );
}
