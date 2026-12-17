import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Wrench, FileText, FileSpreadsheet } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { todayIso, latestBusinessDate } from '@/core/utils/business-date';
import { bahrainTodayIso } from '@/core/utils/payment-date';
import { repairCostDatePrompt } from '@/core/repairs/repair-cost-date';
import { ImageUpload } from '@/components/ui/ImageUpload';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { productPickerSearchText } from '@/core/products/product-search';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import { RepairHoverCard } from '@/components/repairs/RepairHoverCard';
import { hoverCardPosition } from '@/core/repairs/repair-hover';
import { useFloatingFit } from '@/components/ui/floating-fit';
import { QuickCustomerModal } from '@/components/customers/QuickCustomerModal';
import { useRepairStore } from '@/stores/repairStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useProductStore } from '@/stores/productStore';
import { exportRepairsToExcel } from './repair-excel';
import { useOrderStore } from '@/stores/orderStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useSupplierStore } from '@/stores/supplierStore';
import { useEmployeeStore } from '@/stores/employeeStore';
import { matchesDeep } from '@/core/utils/deep-search';
import { formatLotLabel } from '@/core/lots/lot-queries';
import { useSharedRead } from '@/core/data/shared-read';
import { productLotsFor, LEERE_LOSE } from '@/core/data/domain-reads';
import type { Repair, RepairLine, RepairStatus, RepairTaxScheme, RepairWorkType } from '@/core/models/types';
import { REPAIR_TAX_SCHEMES, REPAIR_WORK_TYPES } from '@/core/models/types';
import { REPAIR_FIELDS, type RepairFieldDef } from '@/core/models/repair-fields';
import { Bhd } from '@/components/ui/Bhd';
// CENTRAL-UI-PARITY R5C — die Regeln der Reparatur (repair-rules) und ihr Anschluss am Primary
// (repair-house, EINE Klammer); am zweiten Rechner derselbe Rumpf über die gemeinsame Weiche.
import {
  REPAIR_MAX_PHOTOS, canInvoiceRepair, isRepairableOwnProduct, missingRepairItemFields,
  repairCreateBody, repairInvoiceBody,
} from '@/core/repairs/repair-rules';
import { createRepairOnPrimary, invoiceRepairsOnPrimary } from '@/core/repairs/repair-house';
import { useSharedWrites, useSharedWrite, fehlertext } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { stageRecordDataUrls, StagingUploadError } from '@/core/bridge/client-staging-upload';
import { quickRepairNext, repairStatusFlow } from '@/core/repairs/repair-status-flow';
import {
  EMPTY_CREATE_WORK, REPAIR_WORK_SOURCE_LABEL, matchRepairWork, repairCostView, repairCreateKind, repairCreateKnownCost, repairCreateWorkFields, repairCreateWorkIssue,
  repairCreateWorkshopSplit, repairWorkSource, repairWorkTypeLabel, type RepairCreateWorkDraft, type RepairSourceFilter,
} from '@/core/repairs/repair-work-source';
import { RepairTypeConflictNote, RepairWorkSourceBadge, repairWorkSourceText } from '@/components/repairs/RepairWorkParts';
import { matchRepairInvoice, repairInvoiceView, type RepairInvoiceFilter } from '@/core/repairs/repair-invoice-state';
import { repairInvoiceDateSuggestion } from '@/core/repairs/repair-rules';
import { usePermission } from '@/hooks/usePermission';
import { RepairQuickEditModal } from '@/components/repairs/RepairQuickEditModal';
import { RepairStatusDialog, type RepairStatusStep } from '@/components/repairs/RepairStatusDialog';
import { pickupKeptInvoiceRefused, saveRepairInvoice, saveRepairStatus } from '@/components/repairs/repair-status-save';
import { saveSupplierCreate } from '@/core/masterdata/masterdata-save';
import { productDisplayName, brandModelHidden } from '@/core/products/display-name';
import { repairItemDisplayName } from '@/core/products/display-name';
import { StonesEditor } from '@/components/products/StonesEditor';
import { IN_HOUSE_COST_PLACEHOLDER } from '@/core/repairs/repair-line-view';
import { hasSelectableWorkshop, NO_WORKSHOP_HINT, workshopOptions } from '@/core/repairs/repair-workshop-choice';
import { normalizeStoneAttributes, stonesApply } from '@/core/products/stones';

/** REPAIR-MOBILE-PARITY — dieselbe Vorwahl wie am Telefon (mobile_repair_ui.js RP_DEFAULT_CATEGORY). */
const DEFAULT_REPAIR_CATEGORY = 'cat-watch';
import { useListState } from '@/hooks/useListNav';
import { customerFullName } from '@/core/customers/customer-name';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

function fmtDate(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
}

// REPAIR-REDESIGN — kompakt: Nummer (mit Datum und Gutschein), Kunde/Artikel, Problem/Arbeitsart, Quelle/Werkstatt,
// Status (mit Zahlung), Kosten/Preis, Aktionen.
// REPAIR-INVOICE-INDICATOR — dazu eine eigene Spalte „Invoice", getrennt vom Reparaturstatus.
const GRID = '28px minmax(0,0.9fr) minmax(0,1.4fr) minmax(0,1.5fr) minmax(0,1.3fr) minmax(0,0.8fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr)';

const INVOICE_FILTERS: { value: RepairInvoiceFilter; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'created', label: 'Invoice Created' },
  { value: 'not_created', label: 'Not Created' },
];

const SOURCE_FILTERS: { value: RepairSourceFilter; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'inhouse', label: 'In-house' },
  { value: 'external', label: 'External workshop' },
  { value: 'hybrid', label: 'Hybrid' },
  { value: 'unassigned', label: 'Unassigned' },
];

const STATUS_FILTERS: { value: RepairStatus | ''; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'received', label: 'Received' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'ready', label: 'Ready' },
  { value: 'picked_up', label: 'Picked Up' },
  { value: 'returned', label: 'Returned' },
];


const REPAIR_STATUS_STYLE: Record<string, { label: string; fg: string; bg: string }> = {
  received:    { label: 'Received',    fg: '#3D7FFF', bg: 'rgba(61,127,255,0.10)'  },
  in_progress: { label: 'In Progress', fg: '#F59E0B', bg: 'rgba(245,158,11,0.10)'  },
  ready:       { label: 'Ready',       fg: '#7EAA6E', bg: 'rgba(126,170,110,0.10)' },
  picked_up:   { label: 'Picked Up',   fg: '#6B7280', bg: 'rgba(107,114,128,0.10)' },
  returned:    { label: 'Returned',    fg: '#715DE3', bg: 'rgba(113,93,227,0.10)'  },
  cancelled:   { label: 'Cancelled',   fg: '#DC2626', bg: 'rgba(220,38,38,0.10)'   },
};

const PAY_STYLE = {
  paid:    { label: 'Paid',    fg: '#7EAA6E', bg: 'rgba(126,170,110,0.10)' },
  partial: { label: 'Partial', fg: '#F59E0B', bg: 'rgba(245,158,11,0.10)'  },
  unpaid:  { label: 'Unpaid',  fg: '#DC2626', bg: 'rgba(220,38,38,0.10)'   },
  free:    { label: 'Free',    fg: '#6B7280', bg: 'rgba(107,114,128,0.10)' },
};

export function RepairList() {
  const navigate = useNavigate();
  const { repairs, repairLines, loadRepairs, loadRepairLines } = useRepairStore();
  const { employees, loadEmployees } = useEmployeeStore();
  const activeEmployees = useMemo(() => employees.filter(e => e.employmentStatus !== 'inactive'), [employees]);
  const { customers, loadCustomers } = useCustomerStore();
  const { categories, loadCategories, products, loadProducts } = useProductStore();
  // REPAIR-HOVER — große Karte am Mauszeiger (Muster der Collections-Inventur); erscheint nach kurzem Verweilen,
  // erst dann wird das Bild geladen.
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  const hoverRef = useFloatingFit<HTMLDivElement>();
  const hoverTimer = useRef<number | null>(null);
  const hoverPos = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  useEffect(() => () => { if (hoverTimer.current) window.clearTimeout(hoverTimer.current); }, []);
  // v0.6.9 — Soft-Reservation: OWN-Repair greift ein eigenes Stueck ab — wenn es
  // auf einer offenen Order liegt, Hinweis im Picker.
  const { orders, loadOrders, getAllProductReservations } = useOrderStore();
  const { invoices, loadInvoices } = useInvoiceStore();
  const { suppliers, loadSuppliers } = useSupplierStore();
  const [showNew, setShowNew] = useState(false);
  // REPAIR-EXCEL (v0.8.120) — exportiert genau die gefilterte, sortierte Liste (alle Treffer).
  const [excelBusy, setExcelBusy] = useState(false);
  const [excelFehler, setExcelFehler] = useState('');
  // Was beim Anlegen noch fehlt — in der Maske, nicht als stiller Abbruch (Feldbefund: „Create Repair tut nichts").
  const [createHinweis, setCreateHinweis] = useState('');
  const [filterStatus, setFilterStatus] = useListState<RepairStatus | ''>('filterStatus', '');
  const [filterCustomerId, setFilterCustomerId] = useListState<string>('filterCustomerId', '');
  const [filterStaffId, setFilterStaffId] = useListState<string>('filterStaffId', '');
  const [sortDate, setSortDate] = useListState<'desc' | 'asc'>('sortDate', 'desc');
  // REPAIR-REDESIGN — Arbeitsart, Quelle und Werkstatt; zusammen mit Suche und Status. Arbeitsart und Werkstatt
  // gehören dabei zur SELBEN Beteiligung (`matchRepairWork`).
  const [filterWorkType, setFilterWorkType] = useListState<RepairWorkType | ''>('filterWorkType', '');
  const [filterSource, setFilterSource] = useListState<RepairSourceFilter>('filterSource', '');
  const [filterWorkshopId, setFilterWorkshopId] = useListState('filterWorkshopId', '');
  const [issueFallback, setIssueFallback] = useListState('issueFallback', true);
  // REPAIR-INVOICE-INDICATOR — Rechnung erstellt / nicht erstellt, aus der echten Verknüpfung (`repairInvoiceView`).
  const [filterInvoice, setFilterInvoice] = useListState<RepairInvoiceFilter>('filterInvoice', '');
  const [searchQuery, setSearchQuery] = useListState('searchQuery', '');
  const [showQuickCustomer, setShowQuickCustomer] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkModal, setBulkModal] = useState(false);
  const [bulkError, setBulkError] = useState('');
  // v0.8.94 — die Liste fragt die Steuerart wie die Detailseite: das Kürzel (EINE Reparatur) und die
  // Sammelrechnung öffnen dasselbe Fenster, vorbelegt mit der Steuerart der Reparatur(en).
  const [einzelRechnung, setEinzelRechnung] = useState<Repair | null>(null);
  // 'EACH' = jede Zeile behält die Steuerart IHRER Reparatur (nur angeboten, wenn die Auswahl gemischt ist).
  const [rechnungSteuer, setRechnungSteuer] = useState<RepairTaxScheme | 'EACH'>('VAT_10');
  // REPAIR-PICKUP-DATE — der Rechnungstag: vorgeschlagen der gemeinsame Abholtag (sonst heute); bei verschiedenen
  // Abholtagen leer — dann muss er ausdrücklich gewählt werden (kein willkürlicher Tag).
  const [rechnungsDatum, setRechnungsDatum] = useState('');
  // REPAIR-QUICK-EDIT — die Reparatur im Quick-Edit-Fenster, und die Abholung (Abholtag) aus der Zeile.
  const [quickEditId, setQuickEditId] = useState<string | null>(null);
  const [abholung, setAbholung] = useState<Repair | null>(null);
  const perm = usePermission();
  // REPAIR-MOBILE-PARITY (Owner 17.12.) — New Repair beginnt mit Watch (wirklich gewählt: die Watch-Felder stehen sofort da).
  const [form, setForm] = useState<Partial<Repair>>({
    repairScope: 'CUSTOMER',
    taxScheme: 'ZERO',
    itemCategoryId: DEFAULT_REPAIR_CATEGORY,
    itemAttributes: {},
  });
  // REPAIR-PREVIEW-PARITY — „Who does the work?": eigener Entwurf, damit Abwählen nichts löscht (erneut ankreuzen holt die
  // Eingaben zurück). Gespeichert wird nur, was beim Anlegen angekreuzt ist (`repairCreateWorkFields`).
  const [arbeit, setArbeit] = useState<RepairCreateWorkDraft>(EMPTY_CREATE_WORK);
  // Owner 12.11.2026 — das Kostendatum der Zeilen der Anlage: nur gefragt, wenn der Annahmetag keiner sein kann (vor der
  // Eröffnung) und Kosten angegeben sind — nie still „heute".
  const [anlageKostenTag, setAnlageKostenTag] = useState('');
  const anlageMitKosten = (arbeit.inHouse && Number(arbeit.inHouseCost) > 0)
    || (arbeit.external && !!arbeit.workshopId && Number(arbeit.workshopFee) > 0);
  const anlageKostenHinweis = anlageMitKosten ? repairCostDatePrompt(form.receivedAt || todayIso()) : null;
  const [searchParams, setSearchParams] = useSearchParams();
  // R5C — dieselbe Liste, zwei Anschluesse hinter jeder Handlung (anlegen, abrechnen, weiterschalten).
  const w = useSharedWrites();

  useEffect(() => { loadRepairs(); loadRepairLines(); loadCustomers(); loadCategories(); loadProducts(); loadInvoices(); loadSuppliers(); loadEmployees(); loadOrders(); }, [loadRepairs, loadRepairLines, loadCustomers, loadCategories, loadProducts, loadInvoices, loadSuppliers, loadEmployees, loadOrders]);

  // REPAIR-REDESIGN — die offenen Zeilen je Reparatur (dieselben, die Detailseite und Quick Edit lesen).
  const offeneZeilen = useMemo(() => {
    const m = new Map<string, RepairLine[]>();
    for (const l of repairLines) {
      if (l.status !== 'OPEN') continue;
      const a = m.get(l.repairId);
      if (a) a.push(l); else m.set(l.repairId, [l]);
    }
    return m;
  }, [repairLines]);
  const zeilenVon = (id: string): RepairLine[] => offeneZeilen.get(id) ?? [];
  const lieferantName = (id: string): string => suppliers.find((s) => s.id === id)?.name || 'Supplier';

  const productReservations = useMemo(() => getAllProductReservations(), [orders, getAllProductReservations]);

  // CENTRAL-UI-PARITY R4A.1 — die Lose des gewaehlten Artikels. Bis hier holte die Maske sie
  // mitten im Zeichnen selbst aus der Datenbank, sobald ein Artikel gewaehlt war; auf einem
  // Rechner ohne Datenbank warf genau das. Jetzt derselbe Weg wie ueberall sonst.
  const artikelLose = useSharedRead(
    'product.lots.get',
    { productId: form.productId ?? '' },
    (ctx) => productLotsFor(ctx, form.productId ?? ''),
    LEERE_LOSE,
    [],
  );

  // REPAIR-REDESIGN — die Werkstatt der Anlage: NUR aktive, als Werkstatt markierte Lieferanten (ein schon gewählter
  // bleibt sichtbar). Eigene Arbeit ist kein Eintrag dieser Auswahl mehr, sondern das eigene Häkchen „In-house".
  const supplierOptions = useMemo(() => workshopOptions(suppliers, [arbeit.workshopId]), [suppliers, arbeit.workshopId]);
  const keineWerkstatt = !hasSelectableWorkshop(suppliers);

  const [showQuickSupplier, setShowQuickSupplier] = useState(false);
  const [quickSupplierName, setQuickSupplierName] = useState('');
  const [quickSupplierPhone, setQuickSupplierPhone] = useState('');
  // REPAIR-WORKSHOP-FILTER — „+ New Supplier" in der Werkstatt-Auswahl legt im Regelfall eine Werkstatt an: der Haken
  // steht, sichtbar und abwählbar.
  const [quickSupplierWorkshop, setQuickSupplierWorkshop] = useState(true);
  // CENTRAL-UI-PARITY R6C — „+ New Supplier" in der Werkstatt: dieselbe Folge wie in der
  // Lieferantenliste und im Einkauf (masterdata-save); danach sofort gewählt.
  const neuerLieferant = useSharedWrite<{ supplierId: string }>('suppliers.create');
  const [quickSupplierFehler, setQuickSupplierFehler] = useState('');
  async function handleQuickSupplierCreate() {
    setQuickSupplierFehler('');
    const r = await saveSupplierCreate(neuerLieferant, { name: quickSupplierName, phone: quickSupplierPhone, isWorkshop: quickSupplierWorkshop });
    if (r.kind !== 'ok') { setQuickSupplierFehler(`Could not create supplier: ${fehlertext(r)}`); return; }
    setArbeit(a => ({ ...a, workshopId: r.value.supplierId }));
    setQuickSupplierName('');
    setQuickSupplierPhone('');
    setQuickSupplierWorkshop(true);
    setShowQuickSupplier(false);
  }

  const ownProductOptions = useMemo(() => products
    .filter(p => isRepairableOwnProduct(p))
    .map(p => {
      const res = productReservations.get(p.id);
      const resHint = res && res.qty > 0
        ? ` · 🔒 ${res.qty} reserviert (${res.orderNumbers.slice(0, 2).join(', ')}${res.orderNumbers.length > 2 ? '…' : ''})`
        : '';
      return {
        id: p.id,
        label: productDisplayName(p) || p.id,
        subtitle: (p.sku || '') + resHint,
        meta: `${p.purchasePrice.toLocaleString('en-US')} BHD`,
        searchText: productPickerSearchText(p),
      };
    }), [products, productReservations]);

  function getPaymentStyle(rep: Repair) {
    if (rep.repairScope === 'OWN') return null;
    const charge = rep.chargeToCustomer || 0;
    if (charge <= 0.005) return PAY_STYLE.free;
    if (rep.customerPaymentStatus === 'PAID') return PAY_STYLE.paid;
    if (rep.invoiceId) {
      const inv = invoices.find(i => i.id === rep.invoiceId);
      if (inv && (inv.paidAmount || 0) >= (inv.grossAmount || 0) - 0.005) return PAY_STYLE.paid;
      if (inv && (inv.paidAmount || 0) > 0.005) return PAY_STYLE.partial;
    }
    return PAY_STYLE.unpaid;
  }

  const repairableCategories = useMemo(
    () => categories.filter(c => !c.id.startsWith('cat-repair-service')),
    [categories]
  );

  const activeFields: RepairFieldDef[] = useMemo(() => {
    if (!form.itemCategoryId) return [];
    return REPAIR_FIELDS[form.itemCategoryId] || [];
  }, [form.itemCategoryId]);

  useEffect(() => {
    const customerParam = searchParams.get('customer');
    if (customerParam) {
      setForm(f => ({ ...f, customerId: customerParam }));
      setShowNew(true);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const customerOptions = useMemo(() => customers.map(c => ({
    id: c.id, label: customerFullName(c), subtitle: c.company, meta: c.phone,
  })), [customers]);

  const getCustomerName = (id: string) => {
    const c = customers.find(c => c.id === id);
    return c ? customerFullName(c) : '—';
  };

  // R5C — dieselbe Regel wie der Store und der Fernbefehl (`repairInvoiceBlocker`).
  const isEligibleForBulk = (r: Repair) => canInvoiceRepair(r);

  const validSelectedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rid of selectedIds) {
      const r = repairs.find(x => x.id === rid);
      if (r && isEligibleForBulk(r)) ids.add(rid);
    }
    return ids;
  }, [selectedIds, repairs]);
  const selectedRepairs = useMemo(
    () => repairs.filter(r => validSelectedIds.has(r.id)),
    [validSelectedIds, repairs],
  );
  const selectedCustomerIds = useMemo(
    () => new Set(selectedRepairs.map(r => r.customerId)),
    [selectedRepairs],
  );
  const sameCustomer = selectedCustomerIds.size <= 1;
  const selectedTotal = selectedRepairs.reduce((s, r) => s + (r.chargeToCustomer || 0), 0);
  /** Die Steuerart einer Reparatur, wie die Rechnung sie ohne Wahl nimmt (Detailseite: 0 % oder sonst 10 %). */
  const steuerVon = (r: Repair): RepairTaxScheme => (r.taxScheme === 'ZERO' ? 'ZERO' : 'VAT_10');
  /** Vorbelegung: die gemeinsame Steuerart der Reparaturen — bei gemischter Auswahl „wie an jeder Reparatur". */
  const steuerVorgabe = (reps: readonly Repair[]): RepairTaxScheme | 'EACH' => {
    const arten = new Set(reps.map(steuerVon));
    return arten.size > 1 ? 'EACH' : arten.has('ZERO') ? 'ZERO' : 'VAT_10';
  };
  const rechnungsListe = einzelRechnung ? [einzelRechnung] : selectedRepairs;
  const rechnungsSumme = rechnungsListe.reduce((s, r) => s + (r.chargeToCustomer || 0), 0);
  const steuerGemischt = new Set(rechnungsListe.map(steuerVon)).size > 1;
  const steuerWahlen: Array<RepairTaxScheme | 'EACH'> = [...(steuerGemischt ? ['EACH' as const] : []), ...REPAIR_TAX_SCHEMES];
  const schliesseRechnung = () => { setBulkModal(false); setEinzelRechnung(null); };
  const datumsVorschlag = repairInvoiceDateSuggestion(rechnungsListe);

  const toggleSelect = (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const clearSelection = () => setSelectedIds(new Set());

  async function handleBulkConfirm() {
    // R5C — EINE Rechnung fuer die ganze Auswahl (oder die eine Reparatur des Kuerzels), auf beiden
    // Rechnern derselbe Weg: am Primary in EINER Klammer (Beleg, alle Verknuepfungen, Buchung), am
    // zweiten Rechner EIN Auftrag, der jede Reparatur mit ihrer gesehenen Fassung nennt. Die
    // Reihenfolge bleibt die der Auswahl. v0.8.94 — dazu die gewählte Steuerart.
    const auswahl = einzelRechnung ? [einzelRechnung] : Array.from(validSelectedIds)
      .map((rid) => repairs.find((x) => x.id === rid))
      .filter((x): x is Repair => !!x);
    if (auswahl.length === 0) return;
    if (!einzelRechnung && !sameCustomer) {
      setBulkError('All selected repairs must belong to the same client.');
      return;
    }
    setBulkError('');
    if (!rechnungsDatum) {
      setBulkError('These repairs were picked up on different days — choose the invoice date.');
      return;
    }
    const wahl = {
      ...(rechnungSteuer === 'EACH' ? {} : { taxScheme: rechnungSteuer }),
      invoiceDate: rechnungsDatum,
    };
    const r = await w.save('repairs.create_invoice', {
      local: () => invoiceRepairsOnPrimary(auswahl.map((x) => x.id), wahl),
      remote: () => repairInvoiceBody(auswahl, wahl),
    });
    if (r.kind !== 'ok') { setBulkError(fehlertext(r)); return; }
    if (!einzelRechnung) setSelectedIds(new Set());
    schliesseRechnung();
    loadRepairs();
    navigate(`/invoices/${r.value.invoiceId}`);
  }

  const arbeitsFilter = { workType: filterWorkType, source: filterSource, workshopId: filterWorkshopId, issueFallback };
  const arbeitsFilterAktiv = !!(filterWorkType || filterSource || filterWorkshopId || filterInvoice);
  const { filtered, ausIssue } = useMemo(() => {
    let r = repairs;
    if (searchQuery) {
      r = r.filter(rep => {
        const customer = customers.find(c => c.id === rep.customerId);
        // Wie die Vorschau: auch über Werkstatt, Arbeitsart und Materiallieferant (dieselben Angaben wie die Zeile).
        const zeilen = offeneZeilen.get(rep.id) ?? [];
        const ws = repairWorkSource(rep, zeilen);
        const arbeitstext = [
          ...ws.workshopIds.map(lieferantName),
          ...ws.entries.map((e) => (e.workType ? repairWorkTypeLabel(e.workType) : '')),
          ...zeilen.filter((l) => l.materialKind && l.supplierId).map((l) => lieferantName(l.supplierId as string)),
        ].join(' ');
        return matchesDeep(rep, searchQuery, [customer, rep.product, arbeitstext]);
      });
    }
    if (filterStatus) r = r.filter(rep => rep.status === filterStatus);
    if (filterCustomerId) r = r.filter(rep => rep.customerId === filterCustomerId);
    if (filterStaffId) r = r.filter(rep => rep.staffId === filterStaffId);
    if (filterInvoice) r = r.filter((rep) => matchRepairInvoice(repairInvoiceView(rep, invoices), filterInvoice));
    const viaIssue = new Set<string>();
    if (filterWorkType || filterSource || filterWorkshopId) {
      r = r.filter((rep) => {
        const m = matchRepairWork(rep, offeneZeilen.get(rep.id) ?? [],
          { workType: filterWorkType, source: filterSource, workshopId: filterWorkshopId, issueFallback });
        if (m.viaIssue) viaIssue.add(rep.id);
        return m.match;
      });
    }
    const sorted = [...r].sort((a, b) => {
      const ad = a.receivedAt || a.createdAt || '';
      const bd = b.receivedAt || b.createdAt || '';
      return sortDate === 'desc' ? bd.localeCompare(ad) : ad.localeCompare(bd);
    });
    return { filtered: sorted, ausIssue: viaIssue };
  }, [repairs, searchQuery, filterStatus, filterCustomerId, filterStaffId, sortDate, customers,
    filterWorkType, filterSource, filterWorkshopId, issueFallback, offeneZeilen, filterInvoice, invoices, suppliers]);
  const anzahlRechnung = (f: RepairInvoiceFilter): number =>
    repairs.filter((rep) => matchRepairInvoice(repairInvoiceView(rep, invoices), f)).length;

  // Wie viele Reparaturen jede Wahl träfe — mit den übrigen Arbeitsfiltern, ohne Suche und Status (die zählen extra).
  const anzahl = (f: Partial<typeof arbeitsFilter>): number =>
    repairs.filter((rep) => matchRepairWork(rep, zeilenVon(rep.id), { ...arbeitsFilter, ...f }).match).length;
  // Die Werkstätten der Auswahl: alle, die an einer Reparatur arbeiten oder eingeplant sind, dazu die markierten.
  const werkstattAuswahl = useMemo(() => {
    const ids = new Set<string>();
    for (const rep of repairs) for (const sid of repairWorkSource(rep, offeneZeilen.get(rep.id) ?? []).workshopIds) ids.add(sid);
    for (const o of workshopOptions(suppliers, [])) ids.add(o.id);
    return [...ids].map((id) => ({ id, name: suppliers.find((s) => s.id === id)?.name || 'Supplier' }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [repairs, offeneZeilen, suppliers]);
  const arbeitsFilterZuruecksetzen = () => { setFilterWorkType(''); setFilterSource(''); setFilterWorkshopId(''); setIssueFallback(true); setFilterInvoice(''); };

  function openNew() {
    setForm({ repairScope: 'CUSTOMER', taxScheme: 'ZERO', itemCategoryId: DEFAULT_REPAIR_CATEGORY, itemAttributes: {} });
    setArbeit(EMPTY_CREATE_WORK);
    setAnlageKostenTag('');
    setCreateHinweis('');
    setShowNew(true);
  }

  function setRepairAttr(key: string, value: string | number | boolean) {
    setForm(f => ({ ...f, itemAttributes: { ...(f.itemAttributes || {}), [key]: value } }));
  }

  function setRepairCoreField(field: NonNullable<RepairFieldDef['coreField']>, value: string) {
    setForm(f => ({ ...f, [field]: value }));
  }

  async function handleCreate() {
    // Ohne Kunde (bzw. eigenen Artikel) oder Problem brach der Knopf bisher STILL ab — er „tat nichts".
    // Jetzt sagt die Maske, was fehlt, an derselben Stelle wie jeder andere Fehler des Anlegens.
    // v0.7.15 — Erzwinge die `required: true` Flags aus REPAIR_FIELDS.
    // Vorher war die rote * nur visuell, Submit ging trotzdem durch ohne
    // Brand/Name/etc. — fuer OWN-Scope skip wir die Validierung (Produkt
    // ist schon ausgewaehlt, seine Daten sind komplett).
    // R5C — die Regel steht jetzt in `repair-rules` und gilt genauso am Eingang des Fernbefehls.
    const missing = [
      ...(form.repairScope === 'OWN' ? (form.productId ? [] : ['Own item']) : (form.customerId ? [] : ['Client'])),
      ...(form.repairScope !== 'OWN' ? missingRepairItemFields(form) : []),
      ...(form.issueDescription?.trim() ? [] : ['Issue']),
    ];
    if (missing.length > 0) {
      setCreateHinweis(`Please fill in the required fields: ${missing.join(', ')}`);
      return;
    }
    if (form.repairScope !== 'OWN') {
      const steinFehler = normalizeStoneAttributes(form.itemCategoryId, form.itemAttributes as Record<string, unknown> | undefined).issues[0];
      if (steinFehler) { setCreateHinweis(steinFehler.message); return; }
    }
    const arbeitsFehler = repairCreateWorkIssue(arbeit);
    if (arbeitsFehler) { setCreateHinweis(arbeitsFehler); return; }
    if (anlageKostenHinweis && !anlageKostenTag) { setCreateHinweis(anlageKostenHinweis); return; }
    setCreateHinweis('');
    // v0.7.4 — Workshop optional bei Create. Discovery-Over-Time-Pattern:
    // beim Annehmen weiss man oft Workshop+Cost noch nicht, das traegt man
    // auf der Detail-Seite via "Add Work Line" ein wenn die Werkstatt
    // Bescheid gibt. RepairDetail.handleStatusAdvance warnt freundlich
    // wenn man Status flippt ohne Workshop + ohne Lines.
    // CENTRAL-UI-PARITY R5C — dieselbe Handlung auf beiden Rechnern. Am Primary die Vorbereitung des
    // Hauses (`planRepairCreate`: Kunde oder eigener Artikel samt Los, Pflichtfelder, eigene Kosten)
    // und `createRepair` in EINER Klammer; am zweiten Rechner derselbe Rumpf als Auftrag, die Fotos
    // vorab in der Zwischenablage — der Auftrag nennt nur ihre Inhaltskennungen.
    let fotos: string[] = [];
    if (w.remote && (form.images?.length ?? 0) > 0) {
      try {
        fotos = await stageRecordDataUrls(form.images ?? []);
      } catch (e) {
        alert(`The photos could not be handed to the main computer (${e instanceof StagingUploadError ? e.code : String(e)}). Nothing was created — please try again.`);
        return;
      }
    }
    // REPAIR-REDESIGN — eine gewählte Werkstatt OHNE Gebühr ist eingeplant (`plannedWorkshopSupplierId`): keine
    // Arbeitszeile, keine Zuordnung als Altgebühr, keine Buchung. Mit Gebühr wie bisher: die Werkstattzeile entsteht.
    const anlage = repairCreateWorkshopSplit({
      ...form, ...repairCreateWorkFields(arbeit), ...(anlageKostenHinweis && anlageKostenTag ? { costDate: anlageKostenTag } : {}),
    });
    const r = await w.save('repairs.create', {
      local: () => createRepairOnPrimary(anlage),
      remote: () => repairCreateBody(anlage, fotos),
    });
    if (r.kind !== 'ok') return;
    loadRepairs();
    setShowNew(false);
    // Die neue Reparatur gleich öffnen — am Primary kommt sie als Datensatz, am zweiten Rechner als Antwort des Befehls.
    const neu = r.value as { id?: string; repairId?: string };
    const neuId = neu.repairId ?? neu.id;
    if (neuId) navigate(`/repairs/${neuId}`);
  }

  async function handleQuickStatus(e: React.MouseEvent, rep: Repair, newStatus: RepairStatus) {
    e.stopPropagation();
    // REPAIR-PICKUP-DATE — „Picked Up" fragt den tatsächlichen Abholtag (und bietet die Rechnung gleich an).
    if (newStatus === 'picked_up') { w.clear(); setAbholung(rep); return; }
    // R5C — die Abkuerzung der Liste ist dieselbe Buchung wie der Knopf der Detailseite; am Primary in EINER
    // Klammer (Forderung, Kapitalisierung, Status), gegen die gesehene Fassung und nur als zulässiger Schritt.
    if (await saveRepairStatus(w, rep, newStatus) === null) return;
    loadRepairs();
  }

  /** Die Abholung aus der Liste: Abholtag — und auf Wunsch die Rechnung, datiert auf diesen Tag. */
  async function abholungBestaetigen(step: RepairStatusStep) {
    const rep = abholung;
    if (!rep) return;
    const neu = await saveRepairStatus(w, rep, step.status, step.pickedUpDate);
    if (neu === null) return;
    loadRepairs();
    if (!step.invoice) { setAbholung(null); return; }
    const inv = await saveRepairInvoice(w, [{ id: rep.id, revision: neu || rep.revision }],
      { taxScheme: step.invoice.taxScheme, invoiceDate: step.pickedUpDate });
    loadRepairs();
    setAbholung(null);
    // Die Abholung steht (mit ihrem tatsächlichen Tag); nur die Rechnung auf diesen Tag ist abgewiesen — sagen, was gilt.
    if ('error' in inv) { w.clear(); alert(pickupKeptInvoiceRefused(step.pickedUpDate, inv.error)); return; }
    navigate(`/invoices/${inv.invoiceId}`);
  }

  function handleQuickInvoice(e: React.MouseEvent, rep: Repair) {
    e.stopPropagation();
    // R5C — das Kuerzel ist die Sammelrechnung mit genau einer Reparatur; v0.8.94 mit derselben
    // Rückfrage nach der Steuerart.
    setBulkError('');
    setEinzelRechnung(rep);
    setRechnungSteuer(steuerVorgabe([rep]));
    setRechnungsDatum(repairInvoiceDateSuggestion([rep]) ?? '');
    setBulkModal(true);
  }

  const activeCount = repairs.filter(r => r.status !== 'picked_up' && r.status !== 'cancelled').length;

  return (
    <PageLayout
      title="Repairs"
      subtitle={`${activeCount} active · ${repairs.length} total`}
      showSearch onSearch={setSearchQuery} searchValue={searchQuery} searchPlaceholder="Search by repair #, customer, item, voucher..."
      actions={
        <div className="flex items-center gap-3">
          <div className="flex gap-1">
            {STATUS_FILTERS.map(sf => (
              <button key={sf.value} onClick={() => setFilterStatus(sf.value)}
                className="cursor-pointer transition-all duration-200"
                style={{
                  padding: '5px 10px', borderRadius: 999, fontSize: 11, border: 'none',
                  color: filterStatus === sf.value ? '#715DE3' : '#6B7280',
                  background: filterStatus === sf.value ? 'rgba(113,93,227,0.08)' : 'transparent',
                  fontWeight: filterStatus === sf.value ? 500 : 400,
                  cursor: 'pointer',
                }}>{sf.label}</button>
            ))}
          </div>
          <Button variant="secondary" disabled={excelBusy || filtered.length === 0} data-repair-export-excel
            title={filtered.length === 0 ? 'No repairs to export' : `Export the ${filtered.length} repair(s) shown with the current filters`}
            onClick={() => {
              setExcelBusy(true); setExcelFehler('');
              exportRepairsToExcel(filtered, products, categories)
                .catch((e) => { console.error('[Repair-Excel]', e); setExcelFehler('Excel export failed: ' + (e instanceof Error ? e.message : String(e))); })
                .finally(() => setExcelBusy(false));
            }}>
            <FileSpreadsheet size={14} /> {excelBusy ? 'Exporting…' : 'Export Excel'}
          </Button>
          <Button variant="primary" onClick={openNew} data-repair-new>New Repair</Button>
        </div>
      }
    >
      {/* R5C — der Ausgang jeder Handlung dieser Liste, an einer Stelle. */}
      <WriteError text={w.fehler} />
      <WriteError text={excelFehler} />
      {/* Bulk-Action-Toolbar */}
      {validSelectedIds.size > 0 && (
        <div style={{
          marginBottom: 12, padding: '10px 14px', borderRadius: 8,
          background: sameCustomer ? 'rgba(113,93,227,0.06)' : 'rgba(220,38,38,0.06)',
          border: `1px solid ${sameCustomer ? 'rgba(113,93,227,0.3)' : 'rgba(220,38,38,0.3)'}`,
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
        }}>
          <div style={{ fontSize: 12, color: '#0F0F10' }}>
            <strong>{validSelectedIds.size} ready repair(s)</strong> selected
            {sameCustomer ? (
              <> · combined charge <span className="font-mono">{selectedTotal.toLocaleString('en-US', { maximumFractionDigits: 0 })} BHD</span></>
            ) : (
              <span style={{ color: '#DC2626', marginLeft: 8 }}>· all selections must be from the same client</span>
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={clearSelection}>Clear</Button>
            <Button variant="primary" onClick={() => {
              setBulkError(''); setEinzelRechnung(null); setRechnungSteuer(steuerVorgabe(selectedRepairs));
              setRechnungsDatum(repairInvoiceDateSuggestion(selectedRepairs) ?? ''); setBulkModal(true);
            }} disabled={!sameCustomer}>
              <FileText size={14} /> Create Combined Invoice
            </Button>
          </div>
        </div>
      )}

      {/* Secondary toolbar: client filter + date sort */}
      <div className="flex items-end gap-3" style={{ marginBottom: 16 }}>
        <div style={{ minWidth: 260, flex: '0 0 auto' }}>
          <SearchSelect
            label="FILTER BY CLIENT"
            placeholder="All clients"
            options={customerOptions}
            value={filterCustomerId}
            onChange={setFilterCustomerId}
          />
        </div>
        {filterCustomerId && (
          <button onClick={() => setFilterCustomerId('')} className="cursor-pointer"
            style={{ padding: '5px 10px', fontSize: 11, color: '#6B7280', background: 'none', border: 'none', borderRadius: 999 }}>
            Clear
          </button>
        )}
        {employees.length > 0 && (
          <div style={{ minWidth: 200 }}>
            <span className="text-overline" style={{ display: 'block', marginBottom: 6 }}>FILTER BY STAFF</span>
            <select
              value={filterStaffId}
              onChange={e => setFilterStaffId(e.target.value)}
              style={{
                width: '100%', padding: '8px 10px', fontSize: 13,
                border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF', color: '#0F0F10',
              }}
            >
              <option value="">All staff</option>
              {employees.filter(e => e.employmentStatus !== 'inactive').map(emp => (
                <option key={emp.id} value={emp.id}>{emp.name}</option>
              ))}
            </select>
          </div>
        )}
        {filterStaffId && (
          <button onClick={() => setFilterStaffId('')} className="cursor-pointer"
            style={{ padding: '5px 10px', fontSize: 11, color: '#6B7280', background: 'none', border: 'none', borderRadius: 999 }}>
            Clear
          </button>
        )}
        <div style={{ flex: 1 }} />
        <div className="flex gap-1">
          {[{ v: 'desc' as const, label: 'Newest' }, { v: 'asc' as const, label: 'Oldest' }].map(o => (
            <button key={o.v} onClick={() => setSortDate(o.v)}
              className="cursor-pointer transition-all duration-200"
              style={{
                padding: '5px 10px', fontSize: 11, borderRadius: 999, border: 'none',
                color: sortDate === o.v ? '#715DE3' : '#6B7280',
                background: sortDate === o.v ? 'rgba(113,93,227,0.08)' : 'transparent',
                fontWeight: sortDate === o.v ? 500 : 400,
                cursor: 'pointer',
              }}>{o.label}</button>
          ))}
        </div>
      </div>

      {/* REPAIR-REDESIGN — Arbeitsart, Quelle und Werkstatt. Arbeitsart und Werkstatt müssen an DERSELBEN Beteiligung
          zusammenkommen; „Hybrid" ist die ganze Reparatur. Ältere Reparaturen ohne Arbeitszeile auf Wunsch über ihr Issue. */}
      <div style={{ marginBottom: 14, padding: '12px 14px', border: '1px solid #E5E9EE', borderRadius: 12, background: '#FFFFFF', display: 'flex', flexDirection: 'column', gap: 10 }} data-repair-work-filters>
        {/* REPAIR-INVOICE-INDICATOR — eigener Filter, unabhängig vom Reparaturstatus. */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-overline" style={{ width: 96 }}>INVOICE</span>
          {INVOICE_FILTERS.map((f) => {
            const on = filterInvoice === f.value;
            return (
              <button key={f.value || 'all'} type="button" onClick={() => setFilterInvoice(f.value)} aria-pressed={on} data-repair-filter-invoice={f.value || 'all'}
                className="cursor-pointer" style={{
                  padding: '5px 11px', fontSize: 11, borderRadius: 999, fontWeight: on ? 600 : 500,
                  border: `1px solid ${on ? '#715DE3' : '#D5D9DE'}`, color: on ? '#FFFFFF' : '#0F0F10', background: on ? '#715DE3' : '#FFFFFF',
                }}>
                {f.label}
                <span style={{ marginLeft: 6, color: on ? '#E5E9EE' : '#4B5563' }}>{anzahlRechnung(f.value)}</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-overline" style={{ width: 96 }}>WORK TYPE</span>
          {(['', ...REPAIR_WORK_TYPES] as Array<RepairWorkType | ''>).map((t) => {
            const on = filterWorkType === t;
            return (
              <button key={t || 'all'} type="button" onClick={() => setFilterWorkType(t)} aria-pressed={on} data-repair-filter-worktype={t || 'all'}
                className="cursor-pointer" style={{
                  padding: '5px 11px', fontSize: 11, borderRadius: 999, fontWeight: on ? 600 : 500,
                  border: `1px solid ${on ? '#715DE3' : '#D5D9DE'}`, color: on ? '#FFFFFF' : '#0F0F10', background: on ? '#715DE3' : '#FFFFFF',
                }}>
                {t ? repairWorkTypeLabel(t) : 'All work types'}
                <span style={{ marginLeft: 6, color: on ? '#E5E9EE' : '#4B5563' }}>{anzahl({ workType: t })}</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-overline" style={{ width: 96 }}>WORK SOURCE</span>
          {SOURCE_FILTERS.map((sf) => {
            const on = filterSource === sf.value;
            return (
              <button key={sf.value || 'all'} type="button" onClick={() => setFilterSource(sf.value)} aria-pressed={on} data-repair-filter-source={sf.value || 'all'}
                className="cursor-pointer" style={{
                  padding: '5px 11px', fontSize: 11, borderRadius: 999, fontWeight: on ? 600 : 500,
                  border: `1px solid ${on ? '#715DE3' : '#D5D9DE'}`, color: on ? '#FFFFFF' : '#0F0F10', background: on ? '#715DE3' : '#FFFFFF',
                }}>
                {sf.label}
                <span style={{ marginLeft: 6, color: on ? '#E5E9EE' : '#4B5563' }}>{anzahl({ source: sf.value })}</span>
              </button>
            );
          })}
          <span style={{ width: 1, height: 20, background: '#E5E9EE', margin: '0 4px' }} />
          <label className="flex items-center gap-2" style={{ fontSize: 11, color: '#4B5563' }}>
            WORKSHOP
            <select value={filterWorkshopId} onChange={(e) => setFilterWorkshopId(e.target.value)} data-repair-filter-workshop
              style={{ padding: '6px 8px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF', color: '#0F0F10' }}>
              <option value="">All workshops</option>
              {werkstattAuswahl.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2" style={{ borderTop: '1px solid #EEF1F4', paddingTop: 8 }}>
          <label className="flex items-center gap-2 cursor-pointer" style={{ fontSize: 11, color: '#4B5563' }}>
            <input type="checkbox" checked={issueFallback} onChange={(e) => setIssueFallback(e.target.checked)} data-repair-filter-issue
              style={{ width: 14, height: 14, accentColor: '#715DE3' }} />
            Also find older repairs without work lines by their Issue text (e.g. “Polish”)
          </label>
          <span className="flex items-center gap-3">
            <span style={{ fontSize: 11, color: '#4B5563' }} data-repair-showing>Showing {filtered.length} of {repairs.length}</span>
            <button type="button" onClick={arbeitsFilterZuruecksetzen} className="cursor-pointer" data-repair-filter-reset
              style={{ fontSize: 11, color: '#5B3DCC', background: 'none', border: 'none', padding: '4px 8px' }}>Reset filters</button>
          </span>
        </div>
      </div>

      {/* Table header */}
      <div style={{ display: 'grid', gridTemplateColumns: GRID, gap: 12, padding: '0 12px 10px', alignItems: 'end' }}>
        <span />
        <span className="text-overline">REPAIR</span>
        <span className="text-overline">CLIENT / ITEM</span>
        <span className="text-overline">ISSUE / WORK TYPE</span>
        <span className="text-overline">SOURCE / WORKSHOP</span>
        <span className="text-overline">STATUS</span>
        <span className="text-overline">INVOICE</span>
        <span className="text-overline" style={{ textAlign: 'right' }}>COST / CHARGE</span>
        <span className="text-overline" style={{ textAlign: 'right' }}>ACTION</span>
      </div>

      <div style={{ borderTop: '1px solid #E5E9EE' }} />

      {filtered.length === 0 && (
        <div style={{ padding: '64px 0', textAlign: 'center' }}>
          <Wrench size={40} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 16px' }} />
          <p style={{ fontSize: 14, color: '#6B7280' }}>
            {searchQuery || filterStatus || arbeitsFilterAktiv ? 'No repairs match your filters.' : 'No repairs yet. Create your first repair ticket.'}
          </p>
        </div>
      )}

      {hover && (() => {
        const r = filtered.find((x) => x.id === hover.id);
        if (!r) return null;
        // Lage am Zeiger mit der gemessenen Höhe (sonst 440); ganz im Fenster hält sie die gemeinsame Regel (floating-fit).
        const pos = hoverCardPosition(hover.x, hover.y, window.innerWidth, window.innerHeight, 300, hoverRef.current?.offsetHeight || 440);
        return createPortal(
          <div ref={hoverRef} style={{ position: 'fixed', left: pos.left, top: pos.top, zIndex: 1000, pointerEvents: 'none' }}>
            <RepairHoverCard repair={r} product={r.productId ? products.find((p) => p.id === r.productId) : undefined} />
          </div>,
          document.body,
        );
      })()}

      {filtered.map(rep => {
        const next = quickRepairNext(rep.status, rep.repairScope);
        const itemLabel = repairItemDisplayName(rep);
        const eligible = isEligibleForBulk(rep);
        // Create Invoice Shortcut bleibt auch nach Pick-up sichtbar, solange noch
        // keine Invoice verknuepft ist und ein Charge anfaellt — Kunde kann nach
        // Abholung trotzdem noch fakturiert werden (z.B. spaetere Zahlung).
        // R5C — dieselbe Regel wie ueberall (`canInvoiceRepair`); „abgeholt" rechnet der Store jetzt
        // auch wirklich ab, statt das Kuerzel mit einer Fehlermeldung zu beantworten.
        const showInvoiceShortcut = canInvoiceRepair(rep);
        const checked = validSelectedIds.has(rep.id);
        const statusStyle = REPAIR_STATUS_STYLE[rep.status] ?? { label: rep.status, fg: '#6B7280', bg: 'rgba(107,114,128,0.10)' };
        const payStyle = getPaymentStyle(rep);
        const dateStr = fmtDate(rep.receivedAt || rep.createdAt);
        const zeilen = zeilenVon(rep.id);
        const quelle = repairWorkSource(rep, zeilen);
        const kosten = repairCostView(rep, zeilen);
        const arten = quelle.entries.map((e) => e.workType).filter((t, i, a): t is RepairWorkType => !!t && a.indexOf(t) === i);
        const rechnung = repairInvoiceView(rep, invoices);
        const materialLieferanten = zeilen.filter((l) => l.materialKind && l.supplierId).map((l) => l.supplierId as string)
          .filter((x, i, a) => a.indexOf(x) === i && !quelle.workshopIds.includes(x));

        return (
          <div
            key={rep.id}
            className="cursor-pointer transition-colors"
            style={{
              display: 'grid',
              gridTemplateColumns: GRID,
              gap: 12,
              padding: '14px 12px',
              alignItems: 'center',
              borderBottom: '1px solid rgba(229,225,214,0.6)',
              background: checked ? 'rgba(113,93,227,0.04)' : undefined,
            }}
            onClick={() => navigate(`/repairs/${rep.id}`)}
            onMouseEnter={e => {
              e.currentTarget.style.background = checked ? 'rgba(113,93,227,0.08)' : 'rgba(15,15,16,0.03)';
              hoverPos.current = { x: e.clientX, y: e.clientY };
              if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
              hoverTimer.current = window.setTimeout(() => setHover({ id: rep.id, ...hoverPos.current }), 350);
            }}
            onMouseMove={e => {
              hoverPos.current = { x: e.clientX, y: e.clientY };
              setHover(h => (h && h.id === rep.id ? { id: rep.id, x: e.clientX, y: e.clientY } : h));
            }}
            onMouseLeave={e => {
              e.currentTarget.style.background = checked ? 'rgba(113,93,227,0.04)' : 'transparent';
              if (hoverTimer.current) { window.clearTimeout(hoverTimer.current); hoverTimer.current = null; }
              setHover(h => (h && h.id === rep.id ? null : h));
            }}
            data-repair-row={rep.id}
          >
            {/* Bulk-select checkbox */}
            <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              onClick={e => e.stopPropagation()}>
              {eligible ? (
                <input type="checkbox" checked={checked} onChange={() => toggleSelect(rep.id)}
                  title="Select for combined invoice"
                  style={{ cursor: 'pointer', width: 15, height: 15, accentColor: '#715DE3' }} />
              ) : null}
            </span>

            {/* Repair #, Datum, Gutschein */}
            <div style={{ minWidth: 0 }}>
              <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}>{rep.repairNumber}</span>
              <div style={{ fontSize: 11, color: '#4B5563', marginTop: 2 }}>{dateStr}</div>
              <span className="font-mono" title="Voucher code" style={{
                display: 'inline-block', marginTop: 3, fontSize: 10, color: '#0F0F10', fontWeight: 600, letterSpacing: '0.06em',
                padding: '1px 6px', borderRadius: 5, background: 'rgba(15,15,16,0.06)', border: '1px solid rgba(15,15,16,0.12)',
              }}>{rep.voucherCode}</span>
            </div>

            {/* Client / Item */}
            <div className="flex items-center gap-2" style={{ minWidth: 0 }}>
              <div className="flex items-center justify-center rounded-full shrink-0"
                style={{ width: 28, height: 28, background: rep.repairScope === 'OWN' ? '#FFF3CD' : '#E5E9EE', border: '1px solid #D5D9DE', fontSize: 10, color: '#4B5563', fontWeight: 500 }}>
                {rep.repairScope === 'OWN' ? 'OWN' : (() => {
                  const c = customers.find(c => c.id === rep.customerId);
                  return c ? (`${(c.firstName || '').charAt(0)}${(c.lastName || '').charAt(0)}`.toUpperCase() || '?') : '??';
                })()}
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {rep.repairScope === 'OWN' ? 'Own Stock' : getCustomerName(rep.customerId)}
                </div>
                <div style={{ fontSize: 12, color: '#4B5563', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {itemLabel || rep.itemDescription || '—'}
                  {rep.itemReference && <span className="font-mono" style={{ fontSize: 11, marginLeft: 6 }}>{rep.itemReference}</span>}
                </div>
              </div>
            </div>

            {/* Issue / Work type */}
            <div style={{ minWidth: 0 }} data-repair-row-work={rep.repairNumber}>
              <div style={{ fontSize: 12, color: '#4B5563', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                Issue: {rep.issueDescription || '—'}
              </div>
              <div className="flex flex-wrap gap-1" style={{ marginTop: 4 }}>
                {arten.map((t) => (
                  <span key={t} style={{ fontSize: 10, fontWeight: 500, color: '#0F0F10', background: '#F2F7FA', border: '1px solid #D5D9DE', borderRadius: 999, padding: '2px 8px' }}>
                    {repairWorkTypeLabel(t)}
                  </span>
                ))}
                {!quelle.hasWorkLines && (
                  <span style={{ fontSize: 10, color: '#4B5563', border: '1px dashed #9CA3AF', borderRadius: 999, padding: '2px 8px' }}>No work line</span>
                )}
                {ausIssue.has(rep.id) && (
                  <span data-repair-found-via-issue style={{ fontSize: 10, fontWeight: 500, color: '#92400E', background: '#FEF3C7', borderRadius: 999, padding: '2px 8px' }}>Found via Issue</span>
                )}
              </div>
            </div>

            {/* Source / Workshop */}
            <div style={{ minWidth: 0 }}>
              <RepairWorkSourceBadge kind={quelle.kind} />
              <RepairTypeConflictNote ws={quelle} compact />
              <div style={{ fontSize: 12, color: '#0F0F10', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {repairWorkSourceText(quelle, lieferantName)}
              </div>
              {materialLieferanten.length > 0 && (
                <div style={{ fontSize: 10, color: '#4B5563', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  Material: {materialLieferanten.map(lieferantName).join(', ')} (not a workshop)
                </div>
              )}
            </div>

            {/* Status + Zahlung */}
            <div className="flex flex-col items-start gap-1">
              <span style={{
                display: 'inline-block', padding: '3px 10px', borderRadius: 999,
                fontSize: 11, fontWeight: 500,
                color: statusStyle.fg, background: statusStyle.bg,
              }}>{statusStyle.label}</span>
              {payStyle ? (
                <span style={{ fontSize: 10, fontWeight: 500, color: payStyle.fg }}>{payStyle.label}</span>
              ) : (
                <span style={{ fontSize: 10, color: '#9CA3AF' }}>—</span>
              )}
            </div>

            {/* REPAIR-INVOICE-INDICATOR — Rechnung erstellt (grün, öffnet die Rechnung), Entwurf (neutral), storniert,
                Datenproblem oder nicht erstellt; getrennt vom Status. */}
            <div style={{ minWidth: 0 }} data-repair-invoice-state={rechnung.state}>
              {rechnung.state === 'created' ? (
                <button type="button" onClick={(e) => { e.stopPropagation(); navigate(`/invoices/${rechnung.invoiceId}`); }}
                  title={`Open invoice ${rechnung.invoiceNumber ?? ''}`.trim()} data-repair-invoice-open={rechnung.invoiceId}
                  className="cursor-pointer" style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1, padding: 0, background: 'none', border: 'none', textAlign: 'left' }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: '#15803D' }}>✓ {rechnung.label}</span>
                  {rechnung.invoiceNumber && <span className="font-mono" style={{ fontSize: 10, color: '#4B5563', textDecoration: 'underline' }}>{rechnung.invoiceNumber}</span>}
                </button>
              ) : rechnung.state === 'draft' ? (
                <button type="button" onClick={(e) => { e.stopPropagation(); navigate(`/invoices/${rechnung.invoiceId}`); }}
                  title={`Open draft invoice ${rechnung.invoiceNumber ?? ''}`.trim()} data-repair-invoice-open={rechnung.invoiceId}
                  className="cursor-pointer" style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1, padding: 0, background: 'none', border: 'none', textAlign: 'left' }}>
                  <span style={{ fontSize: 11, fontWeight: 500, color: '#4B5563' }}>{rechnung.label}</span>
                  {rechnung.invoiceNumber && <span className="font-mono" style={{ fontSize: 10, color: '#6B7280', textDecoration: 'underline' }}>{rechnung.invoiceNumber}</span>}
                </button>
              ) : rechnung.state === 'missing' ? (
                <span title="Data problem: this repair is linked to an invoice that does not exist. Nothing was changed — please check before invoicing."
                  data-repair-invoice-problem style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1, padding: '2px 6px', borderRadius: 6, background: '#FEF3C7', border: '1px solid #F59E0B' }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: '#92400E' }}>⚠ {rechnung.label}</span>
                  <span style={{ fontSize: 10, color: '#92400E' }}>Data problem</span>
                </span>
              ) : rechnung.state === 'cancelled' ? (
                <button type="button" onClick={(e) => { e.stopPropagation(); navigate(`/invoices/${rechnung.invoiceId}`); }}
                  title="This repair's invoice was cancelled" data-repair-invoice-open={rechnung.invoiceId}
                  className="cursor-pointer" style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1, padding: 0, background: 'none', border: 'none', textAlign: 'left' }}>
                  <span style={{ fontSize: 11, color: '#B91C1C' }}>{rechnung.label}</span>
                  {rechnung.invoiceNumber && <span className="font-mono" style={{ fontSize: 10, color: '#4B5563', textDecoration: 'line-through' }}>{rechnung.invoiceNumber}</span>}
                </button>
              ) : (
                <span style={{ fontSize: 11, color: '#9CA3AF' }}>{rechnung.label}</span>
              )}
            </div>

            {/* Cost / Charge */}
            <div style={{ textAlign: 'right' }}>
              <div className="font-mono" style={{ fontSize: 12, color: '#4B5563' }} title="Total actual cost (work + material + own costs)">
                cost <Bhd v={kosten.total}/>
              </div>
              <div style={{ fontSize: 10, color: '#6B7280', marginTop: 1 }} data-repair-cost-split={rep.repairNumber}>
                {kosten.hasLines
                  ? <>Work <Bhd v={kosten.work}/> · Mat. <Bhd v={kosten.material}/></>
                  : kosten.fee > 0.0005 ? 'Workshop fee (no lines)' : 'No cost lines'}
              </div>
              {rep.chargeToCustomer != null ? (
                <>
                  <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={rep.chargeToCustomer}/></span>
                  <span style={{ fontSize: 10, color: '#9CA3AF', marginLeft: 3 }}>BHD</span>
                  {rep.margin != null && (
                    <div className="font-mono" style={{ fontSize: 11, color: rep.margin >= 0 ? '#3F6F2F' : '#B91C1C', marginTop: 2 }}>
                      {rep.margin >= 0 ? '+' : ''}<Bhd v={rep.margin}/>
                    </div>
                  )}
                </>
              ) : (
                <span style={{ fontSize: 12, color: '#9CA3AF' }}>{rep.estimatedCost ? `~${fmt(rep.estimatedCost)}` : '—'}</span>
              )}
            </div>

            {/* Quick Status Action */}
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
              {/* REPAIR-QUICK-EDIT — Status, Kosten/Preis, Arbeit und Material, ohne die Detailseite zu öffnen. */}
              {perm.canManageRepairs && (
                <button
                  onClick={(e) => { e.stopPropagation(); w.clear(); setQuickEditId(rep.id); }}
                  data-repair-quick-edit={rep.repairNumber}
                  title="Quick edit: status, cost, charge, work and material"
                  style={{
                    padding: '4px 10px', fontSize: 11, borderRadius: 4, border: '1px solid #D5D9DE',
                    color: '#0F0F10', background: '#FFFFFF', cursor: 'pointer',
                  }}
                >Quick Edit</button>
              )}
              {showInvoiceShortcut && (
                <button
                  onClick={(e) => handleQuickInvoice(e, rep)}
                  disabled={w.busy}
                  data-repair-quick-invoice
                  title="Create Invoice from this repair"
                  // Konsistenz zum Approval-Modul: lila gefüllter Primary-Style.
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 4,
                    padding: '4px 10px', fontSize: 11, borderRadius: 4,
                    border: '1px solid #715DE3',
                    color: '#FFFFFF',
                    background: '#715DE3',
                    fontWeight: 500,
                    cursor: 'pointer',
                    transition: 'all 0.15s',
                  }}
                  onMouseEnter={e => {
                    e.currentTarget.style.background = '#5B3DCC';
                    e.currentTarget.style.borderColor = '#5B3DCC';
                  }}
                  onMouseLeave={e => {
                    e.currentTarget.style.background = '#715DE3';
                    e.currentTarget.style.borderColor = '#715DE3';
                  }}
                >
                  <FileText size={11} /> Create Invoice
                </button>
              )}
              {next && (
                <button
                  onClick={(e) => { void handleQuickStatus(e, rep, next.status); }}
                  disabled={w.busy}
                  style={{
                    padding: '4px 10px', fontSize: 11, borderRadius: 999,
                    border: '1px solid #D5D9DE',
                    color: '#4B5563',
                    background: 'transparent',
                    cursor: 'pointer',
                    transition: 'all 0.15s',
                  }}
                  onMouseEnter={e => {
                    e.currentTarget.style.borderColor = '#0F0F10';
                    e.currentTarget.style.color = '#0F0F10';
                    e.currentTarget.style.background = 'rgba(15,15,16,0.06)';
                  }}
                  onMouseLeave={e => {
                    e.currentTarget.style.borderColor = '#D5D9DE';
                    e.currentTarget.style.color = '#4B5563';
                    e.currentTarget.style.background = 'transparent';
                  }}
                >{next.label}</button>
              )}
            </div>
          </div>
        );
      })}

      {/* New Repair Modal */}
      <Modal open={showNew} onClose={() => setShowNew(false)} title="New Repair" width={780}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 }}>

          <div>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>REPAIR FOR</span>
            <div className="flex gap-2" style={{ marginTop: 8 }}>
              {([
                { v: 'CUSTOMER' as const, label: 'Customer Item', sub: 'Repair for a customer' },
                { v: 'OWN' as const, label: 'Own Item', sub: 'Repair of an own inventory product' },
              ]).map(opt => {
                const active = (form.repairScope || 'CUSTOMER') === opt.v;
                return (
                  <button key={opt.v}
                    onClick={() => setForm({
                      ...form,
                      repairScope: opt.v,
                      customerId: opt.v === 'OWN' ? undefined : form.customerId,
                      productId: opt.v === 'CUSTOMER' ? undefined : form.productId,
                      chargeToCustomer: opt.v === 'OWN' ? undefined : form.chargeToCustomer,
                    })}
                    className="cursor-pointer rounded-lg transition-all duration-200"
                    style={{
                      flex: 1, padding: '12px 16px', textAlign: 'left',
                      border: `1px solid ${active ? '#715DE3' : '#D5D9DE'}`,
                      background: active ? 'rgba(113,93,227,0.06)' : 'transparent',
                      color: active ? '#715DE3' : '#6B7280',
                    }}>
                    <div style={{ fontSize: 13, fontWeight: 500 }}>{opt.label}</div>
                    <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>{opt.sub}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {form.repairScope !== 'OWN' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              <div>
                <SearchSelect
                  label="CLIENT *"
                  placeholder="Search clients by name, company, phone..."
                  options={customerOptions}
                  value={form.customerId || ''}
                  onChange={id => setForm({ ...form, customerId: id || undefined })}
                />
                <button onClick={() => setShowQuickCustomer(true)}
                  className="cursor-pointer transition-colors"
                  style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 11, marginTop: 6, padding: 0 }}
                >+ New Client</button>
              </div>

              <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
                <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>ITEM CATEGORY</span>
                <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
                  {repairableCategories.map(cat => {
                    const active = form.itemCategoryId === cat.id;
                    return (
                      <button key={cat.id}
                        onClick={() => setForm({ ...form, itemCategoryId: cat.id, itemAttributes: {}, itemBrand: undefined, itemModel: undefined, itemReference: undefined, itemSerial: undefined })}
                        className="cursor-pointer rounded-lg transition-all duration-200"
                        style={{
                          padding: '8px 14px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 6,
                          border: `1px solid ${active ? cat.color : '#D5D9DE'}`,
                          color: active ? cat.color : '#6B7280',
                          background: active ? cat.color + '08' : 'transparent',
                        }}>
                        <span className="rounded-full" style={{ width: 5, height: 5, background: cat.color }} />
                        {cat.name}
                      </button>
                    );
                  })}
                </div>

                {activeFields.length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 16 }}>
                    {activeFields.map(field => {
                      // v0.7.15 — Conditional Visibility (dependsOn) wie in Collection.
                      // Z.B. Karat-Selektor erst sichtbar wenn Material = Gold-Variante.
                      if (field.dependsOn) {
                        const depVal = form.itemAttributes?.[field.dependsOn.key];
                        if (!depVal || !field.dependsOn.valueIncludes.includes(String(depVal))) return null;
                      }
                      // STONES — die EINE Steinliste; Diamond Weight kein eigenes Feld.
                      if (field.key === 'diamond_weight' && stonesApply(form.itemCategoryId)) return null;
                      // DISPLAY-NAME — bei Gold-Diamond Jewellery keine Marke/kein Modell.
                      if ((field.coreField === 'itemBrand' || field.coreField === 'itemModel') && brandModelHidden(form.itemCategoryId) && !form.itemBrand && !form.itemModel) return null;
                      if (field.type === 'stones') {
                        return <StonesEditor key={field.key} value={form.itemAttributes?.stones} attributes={form.itemAttributes as Record<string, unknown>}
                          onChange={(rows) => setForm(f => ({ ...f, itemAttributes: { ...(f.itemAttributes || {}), stones: rows as never } }))} />;
                      }
                      const value = field.coreField
                        ? (form[field.coreField] as string | undefined) || ''
                        : (form.itemAttributes?.[field.key] as string | number | boolean | undefined) ?? '';
                      if (field.type === 'select' && field.options) {
                        return (
                          <div key={field.key}>
                            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>
                              {field.label.toUpperCase()}
                              {field.required && <span style={{ color: '#DC2626', marginLeft: 4 }}>*</span>}
                            </span>
                            <div className="flex flex-wrap gap-1" style={{ marginTop: 6 }}>
                              {field.options.map(opt => {
                                const sel = value === opt;
                                return (
                                  <button key={opt}
                                    onClick={() => field.coreField
                                      ? setRepairCoreField(field.coreField, opt)
                                      : setRepairAttr(field.key, opt)}
                                    className="cursor-pointer transition-all duration-200"
                                    style={{
                                      padding: '4px 10px', fontSize: 11, borderRadius: 999,
                                      border: `1px solid ${sel ? '#715DE3' : '#D5D9DE'}`,
                                      color: sel ? '#715DE3' : '#6B7280',
                                      background: sel ? 'rgba(113,93,227,0.06)' : 'transparent',
                                    }}>{opt}</button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      }
                      // v0.7.15 — Boolean → Yes/No-Toggle. Spiegel des Watch/
                      // Diamonds-Patterns aus Collection (v0.7.14).
                      if (field.type === 'boolean') {
                        return (
                          <div key={field.key}>
                            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>
                              {field.label.toUpperCase()}
                              {field.required && <span style={{ color: '#DC2626', marginLeft: 4 }}>*</span>}
                            </span>
                            <div className="flex gap-2" style={{ marginTop: 6 }}>
                              {[true, false].map(opt => {
                                const sel = value === opt;
                                return (
                                  <button key={String(opt)} type="button"
                                    onClick={() => setRepairAttr(field.key, opt)}
                                    className="cursor-pointer rounded"
                                    style={{
                                      padding: '4px 14px', fontSize: 11, borderRadius: 999,
                                      border: `1px solid ${sel ? '#715DE3' : '#D5D9DE'}`,
                                      color: sel ? '#715DE3' : '#6B7280',
                                      background: sel ? 'rgba(113,93,227,0.06)' : 'transparent',
                                    }}>{opt ? 'Yes' : 'No'}</button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      }
                      return (
                        <Input key={field.key}
                          required={field.required}
                          label={field.label.toUpperCase() + (field.unit ? ` (${field.unit})` : '')}
                          type={field.type === 'number' ? 'number' : 'text'}
                          placeholder={field.label}
                          value={String(value)}
                          onChange={e => {
                            const v = field.type === 'number' ? Number(e.target.value) : e.target.value;
                            if (field.coreField) {
                              setRepairCoreField(field.coreField, String(v));
                            } else {
                              setRepairAttr(field.key, v);
                            }
                          }}
                        />
                      );
                    })}
                  </div>
                )}

                {!form.itemCategoryId && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 16 }}>
                    <Input label="BRAND" placeholder="e.g. Rolex, Cartier" value={form.itemBrand || ''} onChange={e => setForm({ ...form, itemBrand: e.target.value })} />
                    <Input label="MODEL" placeholder="e.g. Submariner" value={form.itemModel || ''} onChange={e => setForm({ ...form, itemModel: e.target.value })} />
                  </div>
                )}
              </div>
            </div>
          )}

          {form.repairScope === 'OWN' && (
            <div>
              <SearchSelect
                label="OWN PRODUCT FROM INVENTORY"
                placeholder="Search by brand, name, SKU, reference, attributes..."
                options={ownProductOptions}
                matchAllWords
                value={form.productId || ''}
                onChange={pid => {
                  const p = products.find(pp => pp.id === pid);
                  setForm({
                    ...form,
                    productId: pid || undefined,
                    lotId: undefined,            // Reset Lot-Auswahl bei Produktwechsel
                    itemBrand: p?.brand,
                    itemModel: p?.name,
                    itemReference: p?.sku,
                    itemCategoryId: p?.categoryId,
                  });
                }}
                renderPreview={id => {
                  const p = products.find(x => x.id === id);
                  return p ? <ProductHoverCard product={p} categories={categories} /> : null;
                }}
              />
              {form.productId && (() => {
                const p = products.find(pp => pp.id === form.productId);
                if (!p) return null;
                // Stock-Lots Phase 5d — User waehlt explizit welcher Lot den
                // Repair-Cost kapitalisiert. Bei nur 1 aktivem Lot ist die Wahl
                // implizit (kein Picker noetig); bei 0 Lots Hinweis auf FIFO-Fallback.
                const lots = artikelLose.lots;
                return (
                  <>
                    <div style={{ marginTop: 10, padding: '10px 12px', background: '#F2F7FA', borderRadius: 6, border: '1px solid #E5E9EE', fontSize: 12 }}>
                      <div style={{ color: '#0F0F10' }}>{productDisplayName(p)}</div>
                      <div className="font-mono" style={{ color: '#6B7280', marginTop: 2 }}>
                        Current cost: {p.purchasePrice.toLocaleString('en-US', { maximumFractionDigits: 0 })} BHD
                        {p.sku ? ` · ${p.sku}` : ''}
                      </div>
                      <div style={{ color: '#6B7280', marginTop: 4, fontSize: 11 }}>
                        Repair costs are added to the chosen stock lot when status moves to "Ready".
                      </div>
                    </div>

                    {lots.length > 1 && (
                      <div style={{ marginTop: 12 }}>
                        <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>STOCK LOT (which lot is being repaired?)</span>
                        <select
                          value={form.lotId || ''}
                          onChange={e => setForm({ ...form, lotId: e.target.value || undefined })}
                          style={{
                            width: '100%', padding: '8px 10px', fontSize: 13,
                            border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF',
                          }}
                        >
                          <option value="">Auto (oldest active lot — FIFO)</option>
                          {lots.map(l => (
                            <option key={l.id} value={l.id}>
                              {formatLotLabel(l, l.purchaseNumber || undefined)}
                            </option>
                          ))}
                        </select>
                        <p style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }}>
                          {form.lotId
                            ? 'Repair-Cost wird auf den gewaehlten Lot kapitalisiert.'
                            : 'Auto-Modus: Repair-Cost geht auf den aeltesten aktiven Lot (= naechster FIFO-Sale).'}
                        </p>
                      </div>
                    )}
                    {lots.length === 1 && (
                      <p style={{ fontSize: 11, color: '#6B7280', marginTop: 8 }}>
                        Nur ein aktiver Lot vorhanden — wird automatisch verwendet ({formatLotLabel(lots[0], lots[0].purchaseNumber || undefined)}).
                      </p>
                    )}
                    {lots.length === 0 && (
                      <p style={{ fontSize: 11, color: '#AA956E', marginTop: 8 }}>
                        Keine aktiven Lots fuer dieses Produkt — Repair-Cost wird nur auf product.purchase_price addiert (Legacy-Pfad).
                      </p>
                    )}
                  </>
                );
              })()}
            </div>
          )}

          <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
            <span className="text-overline" style={{ marginBottom: 8 }}>ISSUE *</span>
            <textarea
              style={{
                width: '100%', marginTop: 8, background: 'transparent',
                border: 'none', borderBottomStyle: 'solid', borderBottomWidth: 1, borderBottomColor: '#D5D9DE',
                padding: '10px 0', fontSize: 14, color: '#0F0F10',
                resize: 'vertical', minHeight: 60, outline: 'none', fontFamily: 'inherit',
              }}
              placeholder="Describe the issue or requested repair..."
              value={form.issueDescription || ''}
              onChange={e => setForm({ ...form, issueDescription: e.target.value })}
              onFocus={e => (e.currentTarget.style.borderBottomColor = '#0F0F10')}
              onBlur={e => (e.currentTarget.style.borderBottomColor = '#D5D9DE')}
            />
          </div>

          {/* Item-Fotos — Zustand bei Annahme dokumentieren */}
          <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>ITEM PHOTOS</span>
            <p style={{ fontSize: 11, color: '#6B7280', marginBottom: 10 }}>
              Foto(s) des Items bei Annahme — dokumentiert den Zustand fuer Kunde + Werkstatt.
            </p>
            <ImageUpload
              images={form.images || []}
              onChange={imgs => setForm({ ...form, images: imgs })}
              maxImages={REPAIR_MAX_PHOTOS}
              crop
            />
          </div>

          {/* REPAIR-REDESIGN / REPAIR-PREVIEW-PARITY — „Wer arbeitet?" wie in der freigegebenen Vorschau F: jede Karte lässt sich
              frei an- und abwählen, und erst angekreuzt erscheinen ihre Felder. Beide = Hybrid, keine = „Not set".
              Abgewählte Eingaben bleiben im Entwurf (erneut ankreuzen holt sie zurück), gespeichert werden sie nicht. */}
          {(() => {
            const art = repairCreateKind(arbeit);
            const anzeige = repairWorkSource({ repairType: art, plannedWorkshopSupplierId: arbeit.external ? arbeit.workshopId : undefined }, []);
            const name = arbeit.workshopId ? lieferantName(arbeit.workshopId) : 'the workshop';
            const satz = art === 'hybrid' ? `own staff and ${name}`
              : art === 'external' ? `done by ${name}`
              : art === 'internal' ? 'done by own staff' : 'nothing ticked';
            const karte = (an: boolean): React.CSSProperties => ({
              border: `1px solid ${an ? '#715DE3' : '#E5E9EE'}`, background: an ? 'rgba(113,93,227,0.04)' : '#FFFFFF',
              borderRadius: 10, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10,
            });
            const auswahl: React.CSSProperties = { width: '100%', padding: '9px 10px', fontSize: 13, border: '1px solid #D5D9DE', borderRadius: 8, background: '#FFFFFF', color: '#0F0F10', minHeight: 40, marginTop: 6 };
            const inhouseBehalten = !arbeit.inHouse && (arbeit.inHouseCost.trim() !== '' || arbeit.inHouseWorkType !== EMPTY_CREATE_WORK.inHouseWorkType);
            const externBehalten = !arbeit.external && (!!arbeit.workshopId || arbeit.workshopFee.trim() !== '' || arbeit.estimate.trim() !== '' || arbeit.workshopWorkType !== EMPTY_CREATE_WORK.workshopWorkType);
            const behalten = (attr: Record<string, boolean>) => (
              <p {...attr} style={{ fontSize: 11, color: '#4B5563', margin: '0 0 0 28px', lineHeight: 1.5 }}>
                Your entries are kept here: tick again to use them. They are not saved while unticked.
              </p>
            );
            return (
              <div data-repair-create-work style={{ border: '1px solid #E5E9EE', borderRadius: 12, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="flex justify-between" style={{ gap: 12, alignItems: 'flex-start' }}>
                  <div>
                    <span style={{ display: 'block', fontSize: 15, fontWeight: 600, color: '#0F0F10' }}>Who does the work?</span>
                    <p style={{ fontSize: 12, color: '#4B5563', margin: '4px 0 0' }}>Tick what applies — both is fine. You can add or change work lines later.</p>
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                    <RepairWorkSourceBadge kind={anzeige.kind} size={12} />
                    <div style={{ fontSize: 11, color: '#4B5563', marginTop: 4 }}>Set automatically from the work below</div>
                  </div>
                </div>
                <div style={karte(arbeit.inHouse)}>
                  <label className="flex gap-3 cursor-pointer" style={{ alignItems: 'flex-start' }}>
                    <input type="checkbox" checked={arbeit.inHouse} onChange={() => setArbeit({ ...arbeit, inHouse: !arbeit.inHouse })} data-repair-create-inhouse
                      style={{ width: 18, height: 18, marginTop: 2, accentColor: '#715DE3' }} />
                    <span>
                      <span style={{ display: 'block', fontSize: 14, fontWeight: 600, color: '#0F0F10' }}>In-house — own staff</span>
                      <span style={{ display: 'block', fontSize: 12, color: '#4B5563' }}>Polishing, cleaning, small work. No payable; cost only if extra (not salary).</span>
                    </span>
                  </label>
                  {arbeit.inHouse && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, paddingLeft: 28 }} data-repair-create-inhouse-fields>
                      <div>
                        <span className="text-overline">WORK TYPE</span>
                        <select value={arbeit.inHouseWorkType} onChange={(e) => setArbeit({ ...arbeit, inHouseWorkType: e.target.value as RepairWorkType })}
                          style={auswahl} data-repair-create-inhouse-type>
                          {REPAIR_WORK_TYPES.filter((t) => t !== 'spare_part').map((t) => <option key={t} value={t}>{repairWorkTypeLabel(t)}</option>)}
                        </select>
                      </div>
                      <Input label="EXTRA IN-HOUSE COST (BHD)" type="number" step="0.001" min="0" placeholder={IN_HOUSE_COST_PLACEHOLDER}
                        value={arbeit.inHouseCost} onChange={(e) => setArbeit({ ...arbeit, inHouseCost: e.target.value })} data-repair-create-inhouse-cost />
                    </div>
                  )}
                  {inhouseBehalten && behalten({ 'data-repair-create-kept-inhouse': true })}
                </div>
                <div style={karte(arbeit.external)}>
                  <label className="flex gap-3 cursor-pointer" style={{ alignItems: 'flex-start' }}>
                    <input type="checkbox" checked={arbeit.external} onChange={() => setArbeit({ ...arbeit, external: !arbeit.external })} data-repair-create-external
                      style={{ width: 18, height: 18, marginTop: 2, accentColor: '#715DE3' }} />
                    <span>
                      <span style={{ display: 'block', fontSize: 14, fontWeight: 600, color: '#0F0F10' }}>External workshop</span>
                      <span style={{ display: 'block', fontSize: 12, color: '#4B5563' }}>Sent out to a workshop or goldsmith. Its fee becomes the payable to that workshop.</span>
                    </span>
                  </label>
                  {arbeit.external && (
                    <div style={{ paddingLeft: 28, display: 'flex', flexDirection: 'column', gap: 8 }} data-repair-create-external-fields>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
                        <SearchSelect
                          label="WORKSHOP *"
                          placeholder="Pick a workshop / goldsmith"
                          options={supplierOptions}
                          value={arbeit.workshopId}
                          onChange={sid => setArbeit({ ...arbeit, workshopId: sid || '' })}
                        />
                        <div>
                          <span className="text-overline">WORK TYPE</span>
                          <select value={arbeit.workshopWorkType} onChange={(e) => setArbeit({ ...arbeit, workshopWorkType: e.target.value as RepairWorkType })}
                            style={auswahl} data-repair-create-external-type>
                            {REPAIR_WORK_TYPES.map((t) => <option key={t} value={t}>{repairWorkTypeLabel(t)}</option>)}
                          </select>
                        </div>
                        <Input label="WORKSHOP FEE (BHD)" type="number" step="0.001" min="0" placeholder="enter later"
                          value={arbeit.workshopFee} onChange={(e) => setArbeit({ ...arbeit, workshopFee: e.target.value })} data-repair-create-fee />
                      </div>
                      {/* Owner 12.11.2026 — der Voranschlag getrennt von der Gebühr: optional, nur Information, nie gebucht. */}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
                        <Input label="ESTIMATE (OPTIONAL)" type="number" step="0.001" min="0" placeholder="quote — info only"
                          value={arbeit.estimate} onChange={(e) => setArbeit({ ...arbeit, estimate: e.target.value })} data-repair-create-estimate />
                      </div>
                      {keineWerkstatt && (
                        <p data-repair-no-workshop-hint style={{ fontSize: 11, color: '#B45309', margin: 0, lineHeight: 1.5 }}>{NO_WORKSHOP_HINT}</p>
                      )}
                      <button onClick={() => { setQuickSupplierWorkshop(true); setShowQuickSupplier(true); }} data-repair-quick-supplier-open
                        className="cursor-pointer transition-colors"
                        style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 11, padding: 0, alignSelf: 'flex-start' }}
                      >+ New Supplier</button>
                      <p style={{ fontSize: 11, color: '#4B5563', margin: 0, lineHeight: 1.5 }}>
                        Only suppliers marked “Is Workshop”. The fee is the workshop’s actual cost: it becomes a work line (with its cost date);
                        without one, the workshop is assigned and the fee follows later. The estimate is information only and is never booked.
                      </p>
                    </div>
                  )}
                  {externBehalten && behalten({ 'data-repair-create-kept-external': true })}
                </div>
                <div style={{ background: '#F2F7FA', borderRadius: 10, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ fontSize: 13 }} data-repair-create-summary>
                    <span style={{ color: '#4B5563' }}>This repair is:</span> <strong>{REPAIR_WORK_SOURCE_LABEL[anzeige.kind]}</strong> <span style={{ color: '#4B5563' }}>— {satz}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1" style={{ fontSize: 12, color: '#4B5563' }} data-repair-create-steps>
                    <span style={{ marginRight: 4 }}>Status steps:</span>
                    {repairStatusFlow(art, form.repairScope).map((st) => (
                      <span key={st} style={{ fontSize: 11, color: '#0F0F10', background: '#FFFFFF', border: `1px solid ${st === 'sent_to_workshop' ? '#93C5FD' : '#D5D9DE'}`, borderRadius: 999, padding: '3px 9px' }}>
                        {repairWorkTypeLabel(st)}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            );
          })()}

          <div style={{ border: '1px solid #E5E9EE', borderRadius: 12, padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }} data-repair-create-price>
            {form.repairScope !== 'OWN' ? (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
                <Input label="CHARGE TO CLIENT (BHD)" type="number" step="0.001" min="0" placeholder="0 = free repair"
                  value={form.chargeToCustomer || ''}
                  onChange={e => setForm({ ...form, chargeToCustomer: Number(e.target.value) || undefined })} data-repair-create-charge />
                <div>
                  <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>SERVICE TAX SCHEME</span>
                  <div className="flex gap-2" style={{ marginTop: 8 }}>
                    {REPAIR_TAX_SCHEMES.map(scheme => (
                      <button key={scheme} onClick={() => setForm({ ...form, taxScheme: scheme })}
                        className="cursor-pointer rounded transition-all duration-200" data-repair-create-tax={scheme}
                        style={{
                          flex: 1, padding: '7px 14px', fontSize: 12,
                          border: `1px solid ${form.taxScheme === scheme ? '#715DE3' : '#D5D9DE'}`,
                          color: form.taxScheme === scheme ? '#FFFFFF' : '#6B7280',
                          background: form.taxScheme === scheme ? '#715DE3' : 'transparent',
                        }}>{scheme === 'ZERO' ? '0 %' : 'VAT 10 %'}</button>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}
            {(() => {
              const bekannt = repairCreateKnownCost(arbeit);
              if (form.repairScope === 'OWN') {
                if (bekannt <= 0) return null;
                return (
                  <div className="rounded font-mono" style={{ padding: 12, background: '#F2F7FA', border: '1px solid #E5E9EE', fontSize: 13, display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: '#6B7280' }}>Cost added to product on Ready</span>
                    <span style={{ color: '#0F0F10' }}><Bhd v={bekannt}/> BHD</span>
                  </div>
                );
              }
              const charge = form.chargeToCustomer || 0;
              const marge = charge - bekannt;
              return (
                <>
                  <div style={{ fontSize: 12, color: '#4B5563' }} data-repair-create-margin>
                    Estimated margin <strong className="font-mono" style={{ color: marge >= 0 ? '#15803D' : '#B91C1C' }}><Bhd v={marge}/></strong> (charge − known costs)
                  </div>
                  {charge === 0 && (
                    <p style={{ fontSize: 11, color: '#6B7280', margin: 0 }}>
                      Charge = 0 → Free repair, no invoice needed. Can go directly to Picked Up after completion.
                    </p>
                  )}
                </>
              );
            })()}
          </div>

          {/* BUSINESS-DATE — der Tag der Annahme ist wählbar (nachträglich erfasste Reparatur); vorbelegt mit heute. */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }} data-repair-received-date>
            <Input label="RECEIVED DATE" type="date" value={form.receivedAt || todayIso()} max={latestBusinessDate()}
              onChange={e => setForm({ ...form, receivedAt: e.target.value || undefined })} />
            <span style={{ fontSize: 11, color: '#6B7280', alignSelf: 'end', paddingBottom: 10 }}>Today by default — change it when the repair was taken in earlier.</span>
          </div>
          {anlageKostenHinweis && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }} data-repair-create-cost-date-row>
              <Input label="COST DATE *" type="date" value={anlageKostenTag} max={bahrainTodayIso()}
                onChange={e => setAnlageKostenTag(e.target.value)} data-repair-create-cost-date />
              <span style={{ fontSize: 11, color: '#B45309', alignSelf: 'end', paddingBottom: 6, lineHeight: 1.45 }} data-repair-create-cost-date-prompt>
                {anlageKostenHinweis}
              </span>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            <Input label="ESTIMATED READY DATE" type="date" value={form.estimatedReady || ''} onChange={e => setForm({ ...form, estimatedReady: e.target.value })} />
            <div>
              <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>STAFF</span>
              {activeEmployees.length === 0 ? (
                <span style={{ fontSize: 12, color: '#6B7280' }}>
                  No employees yet. <a href="/employees" style={{ color: '#3D7FFF' }}>Add one</a>.
                </span>
              ) : (
                <select
                  value={form.staffId || ''}
                  onChange={e => setForm({ ...form, staffId: e.target.value || undefined })}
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
            </div>
          </div>

          <div>
            <span className="text-overline" style={{ marginBottom: 8 }}>NOTES</span>
            <textarea
              style={{
                width: '100%', marginTop: 8, background: 'transparent',
                border: 'none', borderBottomStyle: 'solid', borderBottomWidth: 1, borderBottomColor: '#D5D9DE',
                padding: '10px 0', fontSize: 14, color: '#0F0F10',
                resize: 'vertical', minHeight: 48, outline: 'none', fontFamily: 'inherit',
              }}
              placeholder="Internal notes..."
              value={form.notes || ''}
              onChange={e => setForm({ ...form, notes: e.target.value })}
              onFocus={e => (e.currentTarget.style.borderBottomColor = '#0F0F10')}
              onBlur={e => (e.currentTarget.style.borderBottomColor = '#D5D9DE')}
            />
          </div>

          {/* R5C — der Ausgang des Anlegens, auf beiden Rechnern an derselben Stelle. */}
          <WriteError text={createHinweis || w.fehler} />
          <div className="flex justify-end items-center gap-3" style={{ marginTop: 8, paddingTop: 16, borderTop: '1px solid #E5E9EE' }}>
            {!arbeit.inHouse && !arbeit.external && (
              <span style={{ fontSize: 12, color: '#92400E', marginRight: 'auto' }} data-repair-create-none>No work ticked yet — saved as “Not set”, add work later.</span>
            )}
            <Button variant="ghost" onClick={() => setShowNew(false)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={handleCreate}
              disabled={w.busy}
              data-create-repair
            >
              Create Repair
            </Button>
          </div>
        </div>
      </Modal>

      <QuickCustomerModal
        open={showQuickCustomer}
        onClose={() => setShowQuickCustomer(false)}
        onCreated={(id) => { loadCustomers(); setForm(f => ({ ...f, customerId: id })); }}
      />

      <Modal open={showQuickSupplier} onClose={() => setShowQuickSupplier(false)} title="New Supplier" width={420}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <WriteError text={quickSupplierFehler} />
          <Input label="NAME *" placeholder="e.g. Goldsmith Ali"
            value={quickSupplierName} onChange={e => setQuickSupplierName(e.target.value)} />
          <Input label="PHONE (OPTIONAL)" placeholder="+973…"
            value={quickSupplierPhone} onChange={e => setQuickSupplierPhone(e.target.value)} />
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: '#4B5563', cursor: 'pointer' }}>
            <input type="checkbox" checked={quickSupplierWorkshop} onChange={e => setQuickSupplierWorkshop(e.target.checked)} data-repair-quick-supplier-workshop />
            <span>Is Workshop — selectable as workshop in repairs</span>
          </label>
          <p style={{ fontSize: 11, color: '#6B7280' }}>
            Will be created as an active supplier and selected here right away.
          </p>
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowQuickSupplier(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleQuickSupplierCreate()} disabled={!quickSupplierName.trim() || neuerLieferant.busy} data-repair-quick-supplier-save>
              Create &amp; Select
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={bulkModal} onClose={schliesseRechnung} title={einzelRechnung ? 'Create Invoice' : 'Create Combined Invoice'} width={520}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {(() => {
            if (rechnungsListe.length === 0) {
              return <p style={{ fontSize: 12, color: '#6B7280' }}>No repairs selected.</p>;
            }
            const c = customers.find(cc => cc.id === rechnungsListe[0].customerId);
            const vat = rechnungsListe.reduce((s, r) => {
              const art = rechnungSteuer === 'EACH' ? steuerVon(r) : rechnungSteuer;
              const g = r.chargeToCustomer || 0;
              return s + (art === 'VAT_10' ? g - g / 1.1 : 0);
            }, 0);
            return (
              <>
                <div style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12 }}>
                  <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: '#6B7280' }}>Client</span>
                    <span style={{ color: '#0F0F10' }}>{c ? customerFullName(c) : '—'}</span>
                  </div>
                  <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: '#6B7280' }}>Repairs</span>
                    <span className="font-mono" style={{ color: '#0F0F10' }}>{rechnungsListe.length}</span>
                  </div>
                  <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: '#6B7280' }}>{rechnungsListe.length > 1 ? 'Combined Charge' : 'Charge'}</span>
                    <span className="font-mono" style={{ color: '#0F0F10' }}>
                      {rechnungsSumme.toLocaleString('en-US', { maximumFractionDigits: 2 })} BHD
                    </span>
                  </div>
                  <div className="flex justify-between" data-repair-invoice-vat>
                    <span style={{ color: '#6B7280' }}>incl. VAT</span>
                    <span className="font-mono" style={{ color: '#0F0F10' }}>
                      {vat.toLocaleString('en-US', { maximumFractionDigits: 3 })} BHD
                    </span>
                  </div>
                </div>

                <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid #E5E9EE', borderRadius: 6 }}>
                  {rechnungsListe.map(r => (
                    <div key={r.id} style={{
                      display: 'grid', gridTemplateColumns: '110px 1fr auto',
                      gap: 8, padding: '8px 12px', alignItems: 'center', fontSize: 12,
                      borderBottom: '1px solid rgba(229,225,214,0.6)',
                    }}>
                      <span className="font-mono" style={{ color: '#4B5563', fontSize: 11 }}>{r.repairNumber}</span>
                      <span style={{ color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {repairItemDisplayName(r) || r.issueDescription || '—'}
                      </span>
                      <span className="font-mono" style={{ color: '#0F0F10' }}>
                        {(r.chargeToCustomer || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })} BHD
                      </span>
                    </div>
                  ))}
                </div>

                {/* REPAIR-PICKUP-DATE — der Rechnungstag: der gemeinsame Abholtag, sonst heute; verschieden → wählen. */}
                <div data-repair-invoice-date>
                  <Input label="INVOICE DATE" type="date" value={rechnungsDatum} max={latestBusinessDate()}
                    onChange={(e) => setRechnungsDatum(e.target.value)} data-repair-invoice-date-input />
                  <p style={{ fontSize: 11, color: datumsVorschlag ? '#6B7280' : '#B45309', marginTop: 4 }}>
                    {datumsVorschlag
                      ? (rechnungsListe.some((r) => r.status === 'picked_up') ? 'Suggested: the day the client picked up.' : 'Suggested: today.')
                      : 'These repairs were picked up on different days — choose the invoice date.'}
                  </p>
                </div>

                {/* v0.8.94 — dieselbe Wahl wie der Steuerdialog der Detailseite; gilt für alle Reparaturen der Rechnung
                    (bei gemischter Auswahl zusätzlich „wie an jeder Reparatur", vorbelegt). */}
                <div data-repair-invoice-tax>
                  <span style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase', display: 'block', marginBottom: 6 }}>
                    Tax Scheme
                  </span>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {steuerWahlen.map(s => (
                      <label key={s} data-repair-invoice-tax-option={s}
                        style={{ display: 'flex', gap: 10, padding: 10, borderRadius: 6,
                                 border: `1px solid ${rechnungSteuer === s ? '#715DE3' : '#D5D9DE'}`,
                                 background: rechnungSteuer === s ? 'rgba(113,93,227,0.04)' : 'transparent',
                                 cursor: 'pointer' }}>
                        <input type="radio" name="repair-invoice-tax" checked={rechnungSteuer === s}
                          onChange={() => setRechnungSteuer(s)} style={{ marginTop: 2 }} />
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: 13, color: '#0F0F10', fontWeight: 500 }}>
                            {s === 'EACH' ? 'As set on each repair' : s === 'ZERO' ? '0% (No VAT)' : 'VAT 10%'}
                          </div>
                          <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>
                            {s === 'EACH'
                              ? 'Each line keeps the tax scheme of its repair.'
                              : s === 'ZERO'
                                ? 'No VAT booking — full charge is net.'
                                : 'Charge is gross. Decomposed: net = charge / 1.10, VAT = charge − net.'}
                          </div>
                        </div>
                      </label>
                    ))}
                  </div>
                  {rechnungsListe.length > 1 && rechnungSteuer !== 'EACH' && (
                    <p style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }}>Applies to all repairs on this invoice.</p>
                  )}
                </div>

                <p style={{ fontSize: 12, color: '#6B7280' }}>
                  {rechnungsListe.length > 1
                    ? `These ${rechnungsListe.length} repairs will be combined into ONE multi-line invoice. Each repair is linked to the new invoice. Once the invoice is paid, all linked repairs automatically move to "Paid".`
                    : 'The repair is linked to the new invoice. Once the invoice is paid, it automatically moves to "Paid".'}
                </p>
              </>
            );
          })()}

          {bulkError && (
            <div style={{ padding: '8px 12px', background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.3)', borderRadius: 6, fontSize: 12, color: '#DC2626' }}>
              {bulkError}
            </div>
          )}

          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={schliesseRechnung}>Cancel</Button>
            <Button variant="primary" onClick={handleBulkConfirm}
              disabled={(!einzelRechnung && !sameCustomer) || rechnungsListe.length === 0 || !rechnungsDatum || w.busy} data-combined-invoice-confirm>
              <FileText size={14} /> Create Invoice
            </Button>
          </div>
        </div>
      </Modal>

      <RepairQuickEditModal repairId={quickEditId} onClose={() => { setQuickEditId(null); loadRepairs(); }} />

      {abholung && (
        <RepairStatusDialog
          repair={repairs.find((r) => r.id === abholung.id) ?? abholung}
          target="picked_up"
          busy={w.busy}
          error={w.fehler}
          onClose={() => { setAbholung(null); w.clear(); }}
          onConfirm={(s) => void abholungBestaetigen(s)}
        />
      )}
    </PageLayout>
  );
}
