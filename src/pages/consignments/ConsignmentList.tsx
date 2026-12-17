import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FileText, Printer } from 'lucide-react';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { QuickCustomerModal } from '@/components/customers/QuickCustomerModal';
// CONSIGNMENT MULTI-SALE — derselbe Verkaufsdialog wie Detail- und Einlieferer-Seite.
import { ConsignmentSaleDialog } from '@/components/consignments/ConsignmentSaleDialog';
import { consignorOpenFor } from '@/core/consignment/consignor-side';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StatusDot } from '@/components/ui/StatusDot';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { todayIso, latestBusinessDate } from '@/core/utils/business-date';
import { SkuInput } from '@/components/ui/SkuInput';
import { ImageUpload } from '@/components/ui/ImageUpload';
import { DuplicateWarningModal, DuplicateHintLine, splitDuplicates, type DuplicateMatch } from '@/components/ui/DuplicateWarningModal';
import { duplicateConflictKey } from '@/core/products/duplicate-dismiss';
import { duplicateFingerprint, fingerprintAfterCopy, copiedAttributes } from '@/core/products/duplicate-dismiss';
import { StaffSelect } from '@/components/employees/StaffSelect';
import { StaffFilterPill } from '@/components/employees/StaffFilterPill';
import { PrintItemsFilterModal } from '@/components/print/PrintItemsFilterModal';
import { runConsignmentPrint } from '@/core/pdf/consignment-print-helpers';
import type { ItemListFilter } from '@/core/pdf/itemListPdf';
import { useConsignmentStore } from '@/stores/consignmentStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useProductStore } from '@/stores/productStore';
import { useEmployeeStore } from '@/stores/employeeStore';
import { matchesDeep } from '@/core/utils/deep-search';
import { buildSkuSeed } from '@/core/products/sku-allocation';
import type { Consignment, ConsignmentStatus, Product, Category, TaxScheme } from '@/core/models/types';
import type { AiCategoryId } from '@/core/ai/ai-service';
import { Bhd } from '@/components/ui/Bhd';
import { commissionModelLabel } from '@/core/consignment/economics';
import { useSharedWrites, nichtAmClient, fehlertext } from '@/core/data/shared-write';
import { assertConsignmentReturnable, consignmentReturnBody } from '@/core/consignment/consignment-return';
import {
  CONSIGNMENT_PAYOUT_METHODS, consignmentPayoutBody, payoutOpenAmount,
} from '@/core/consignment/consignment-finance';
import { payOutConsignmentOnPrimary } from '@/core/consignment/consignment-finance-house';
import { WriteError } from '@/components/shared/WriteError';
import { stageDataUrls, StagingUploadError } from '@/core/bridge/client-staging-upload';
import {
  createConsignmentOnPrimary, consignmentCreateRequest, consignmentQuantityIssue, groupPieceSku, CONSIGNMENT_GROUP_MAX,
  type ConsignmentCreateInput,
} from '@/core/consignment/consignment-create';
import { groupsOf, groupStatusLine, pieceLabel, pickAvailablePieces } from '@/core/consignment/consignment-group';
import { useAiIdentifyGate } from '@/core/ai/ai-availability';
import { productDisplayName, brandModelHidden } from '@/core/products/display-name';
import { StonesEditor } from '@/components/products/StonesEditor';
import { ProductTitleHover } from '@/components/products/ProductTitleHover';
import { editableAttributes } from '@/core/products/field-contract';
import { normalizeStoneAttributes, mergeAiAttributes } from '@/core/products/stones';
import { useListState } from '@/hooks/useListNav';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { dayInRange } from '@/core/reports/report-period-lists';
import { customerFullName } from '@/core/customers/customer-name';

// SQLite gibt fehlende REAL-Spalten als JS-`null` zurück, nicht `undefined`.
// fmt darf nicht crashen — sonst killt eine NULL-Spalte den ganzen Render.
function fmt(v: number | null | undefined): string {
  return (v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

function fmtPct(v: number | null | undefined): string {
  return (v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

type StatusFilter = '' | ConsignmentStatus;

export function ConsignmentList() {
  const navigate = useNavigate();
  const {
    consignments, loadConsignments,
    markReturned,
  } = useConsignmentStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { products, loadProducts, categories, loadCategories, isSkuTaken, findPossibleDuplicates } = useProductStore();
  const { loadEmployees } = useEmployeeStore();
  const [searchParams] = useSearchParams();
  const staffFilter = searchParams.get('staff') || '';

  const [search, setSearch] = useListState('search', '');
  const [statusFilter, setStatusFilter] = useListState<StatusFilter>('statusFilter', '');
  // 2026-05-18: Approval-Style 2-Tab-Layout. 'consignors' zeigt Cards pro
  // Customer mit aggregierten KPIs; 'items' bleibt die flache Tabelle wie zuvor.
  const [tab, setTab] = useListState<'consignors' | 'items'>('tab', 'consignors');
  // UX-0136 — einheitlicher Datumsfilter, bleibt beim Zurückgehen.
  const [dateFrom, setDateFrom] = useListState<string>('dateFrom', '');
  const [dateTo, setDateTo] = useListState<string>('dateTo', '');
  const [showNew, setShowNew] = useState(false);
  const [showPrintAll, setShowPrintAll] = useState(false);
  const [showQuickCustomer, setShowQuickCustomer] = useState(false);
  // v0.7.10 — Drei Payout-Modelle:
  //  'percent'           — Commission % to us (Shop zieht X% vom Verkaufspreis ab)
  //  'consignor_fixed'   — Agreed Price + Excess to us (Consignor garantiert agreedPrice, Shop kriegt 100% des Excess)
  //  'cost_split'        — Cost + Split with Consignor (Consignor nennt seinen Kost; Profit drueber wird mit Shop geteilt, default 50/50)
  const [commissionType, setCommissionType] = useState<'percent' | 'consignor_fixed' | 'cost_split'>('percent');
  // Nur fuer cost_split: Shop's Anteil am Profit in %. Default 50 = 50/50.
  // 100 wuerde sich wie consignor_fixed verhalten, 0 wuerde Shop nichts geben.
  const [excessSplitPct, setExcessSplitPct] = useState<string>('50');

  // Quick-action modals
  // CONSIGNMENT MULTI-SALE — welche Kommissionen der Verkaufsdialog verkauft (null = zu), und die Auswahl der Liste.
  const [saleIds, setSaleIds] = useState<string[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // P5 (E12) — aufgeklappte Kommissionsgruppen in der Liste „Items" (zu Beginn zugeklappt).
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set());
  const [paidModal, setPaidModal] = useState<string | null>(null);
  const [paidMethod, setPaidMethod] = useState('bank_transfer');
  const [paidRef, setPaidRef] = useState('');

  // New consignment form (Consignor + Konditionen — Produktdaten kommen aus productForm).
  // BUSINESS-DATE — der Tag der Vereinbarung (wählbar); nach jeder Anlage wieder heute.
  const [agreementDate, setAgreementDate] = useState(() => todayIso());
  const [form, setForm] = useState({
    consignorId: '',
    agreedPrice: '',
    minimumPrice: '',
    commissionRate: '15',
    expiryDate: '',
    notes: '',
    consignorSearch: '',
    staffId: '',
    // P5 (E12) — Menge identischer Stücke (1–50); 1 = die Aufnahme wie bisher.
    quantity: '1',
  });

  // Plan §Consignment §New: Das Produkt wird beim Anlegen NEU erfasst (Kundenware), nicht
  // aus dem eigenen Lager gewählt. Layout/Felder identisch zu Collection > New Item, aber
  // ohne Einkaufspreis/Paid-From/Supplier (wir kaufen das Stück nicht — es bleibt Eigentum
  // des Consignors bis zum Verkauf).
  const [selectedCat, setSelectedCat] = useState<Category | null>(null);
  const [productForm, setProductForm] = useState<Partial<Product>>({
    condition: '', taxScheme: 'MARGIN', scopeOfDelivery: [], purchaseCurrency: 'BHD', attributes: {},
  });
  const [aiBusy, setAiBusy] = useState(false);
  // R7B PP-3 — auf PC2 erkennt der Primary; der Knopf weiß VOR dem Klick, ob das geht.
  const aiGate = useAiIdentifyGate((productForm.images || []).length > 0);
  const [duplicateMatches, setDuplicateMatches] = useState<DuplicateMatch[]>([]);
  // v0.8.113 — weiche Treffer (stiller Hinweis) und ob das Fenster nur zum Vergleichen offen ist.
  const [duplicateHints, setDuplicateHints] = useState<DuplicateMatch[]>([]);
  const [duplicateCompare, setDuplicateCompare] = useState(false);
  // v0.8.113 — der Konflikt, den das offene Popup zeigt, und der zuletzt beantwortete: derselbe kommt nicht noch einmal.
  const pendingDupKey = useRef('');
  const confirmedDupKey = useRef('');
  // MEDIA-04A-3B2C3-R1: AI stale/supersession guard.
  const aiReqRef = useRef(0);
  const aiMountedRef = useRef(true);
  useEffect(() => { aiMountedRef.current = true; return () => { aiMountedRef.current = false; }; }, []);
  const aiImgRef = useRef<string | undefined>(undefined);
  aiImgRef.current = productForm.images?.[0];
  // Ein bewusster Klick darf genau EINE Anlage ausloesen. React-State taugt dafuer nicht: drei
  // Klicks in einem Tick lesen alle denselben Wert aus ihrem Render und laufen alle drei. Ein Ref
  // aendert sich bei der Zuweisung — dieselbe Loesung wie in der Collection (`createInFlight`).
  const createInFlight = useRef(false);
  const [createBusy, setCreateBusy] = useState(false);
  // CENTRAL-UI-PARITY R5B — dieselbe Maske, zwei Anschlüsse hinter dem Anlegen.
  const w = useSharedWrites();

  // CENTRAL-UI-PARITY R6B — „Return" in der Liste ist dieselbe Buchung wie auf der Kommission
  // selbst (`consignments.mark_returned`, mit der gesehenen Fassung). Am Primary dieselbe
  // Domaenenfunktion — jetzt mit derselben Regel wie fern: nur eine aktive, unverkaufte Kommission.
  async function rueckgabe(con: { id: string; status: string; revision?: number }) {
    const fassung = con.revision;
    if (w.remote && !fassung) { w.clear(); alert(fehlertext(nichtAmClient('returning this consignment (no revision loaded)'))); return; }
    const r = await w.save('consignments.mark_returned', {
      local: () => { assertConsignmentReturnable(con.status); markReturned(con.id); return {}; },
      remote: () => consignmentReturnBody(con.id, Number(fassung)),
    });
    if (r.kind !== 'ok') { alert(fehlertext(r)); return; }
    loadConsignments();
  }
  const lastCheckedFp = useRef('');
  const lastDismissedFp = useRef('');

  useEffect(() => {
    loadConsignments();
    loadCustomers();
    loadProducts();
    loadCategories();
    loadEmployees();
  }, [loadConsignments, loadCustomers, loadProducts, loadCategories, loadEmployees]);

  // Live Duplicate Detection für Consignment-Produkt — siehe WatchList.
  const consignFp = duplicateFingerprint(productForm);
  useEffect(() => {
    if (!showNew) { lastCheckedFp.current = ''; lastDismissedFp.current = ''; setDuplicateHints([]); return; }
    if (duplicateMatches.length > 0) return;
    if (!productForm.brand?.trim() && !productForm.name?.trim() && !productForm.sku?.trim()) return;
    if (consignFp === lastCheckedFp.current) return;
    if (consignFp === lastDismissedFp.current) return;
    const t = setTimeout(() => {
      lastCheckedFp.current = consignFp;
      const { hard, soft } = splitDuplicates(findPossibleDuplicates(productForm, undefined, { forCreate: true }));
      // v0.8.113 Owner — während der Eingabe nie ein Popup; harte Treffer zeigt erst das Speichern.
      setDuplicateHints([...hard, ...soft]);
    }, 800);
    return () => clearTimeout(t);
  }, [consignFp, showNew, duplicateMatches.length, productForm, findPossibleDuplicates]);

  // Lookup helpers
  const getCustomer = (id: string) => customers.find(c => c.id === id);
  const getProduct = (id: string) => products.find(p => p.id === id);

  // Filter consignments
  const filtered = useMemo(() => {
    let r = consignments;
    if (statusFilter) r = r.filter(c => c.status === statusFilter);
    if (staffFilter) r = r.filter(c => c.staffId === staffFilter);
    if (dateFrom || dateTo) r = r.filter(c => dayInRange(c.agreementDate || c.createdAt, dateFrom, dateTo));
    if (search) {
      r = r.filter(c => matchesDeep(c, search, [getCustomer(c.consignorId), getProduct(c.productId)]));
    }
    return r;
  }, [consignments, statusFilter, search, customers, products, staffFilter, dateFrom, dateTo]);

  // Stats
  const activeCount = consignments.filter(c => c.status === 'active').length;
  const totalAgreed = consignments
    .filter(c => c.status === 'active')
    .reduce((s, c) => s + c.agreedPrice, 0);

  // Plan §Commission §8: offene Auszahlungen an Besitzer. D4 — aus dem Einkauf beim Einlieferer (Record Sale) bzw.
  // der Kommission (Altweg), nicht mehr aus `payoutStatus`: ein über den Einkauf bezahlter Verkauf ist nicht offen.
  const outstandingPayouts = useMemo(() => {
    return consignments.reduce((s, c) => s + consignorOpenFor(c), 0);
  }, [consignments]);
  const outstandingCount = useMemo(() =>
    consignments.filter(c => consignorOpenFor(c) > 0.0005).length
  , [consignments]);

  // 2026-05-18: Aggregat pro Consignor (Customer-Id). Zeigt fuer jede Person mit
  // mind. einem Consignment Items-Held / Total Agreed / Total Sold / Outstanding.
  // Status-Filter (Tab-Pills) wirkt hier nicht — die Cards listen *alle* Consignors
  // unabhaengig vom gewaehlten Status-Pill. Search wirkt aber: matched gegen
  // Consignor-Name (FN/LN/Company) + Items des Consignors.
  type ConsignorAgg = {
    customerId: string;
    customer?: { firstName: string; lastName: string; company?: string; phone?: string; email?: string };
    items: number;
    agreed: number;
    sold: number;
    outstanding: number;
    total: number;
  };
  const consignorAggregates = useMemo<ConsignorAgg[]>(() => {
    const byId = new Map<string, ConsignorAgg>();
    for (const c of consignments) {
      const cid = c.consignorId;
      let acc = byId.get(cid);
      if (!acc) {
        const cust = customers.find(cu => cu.id === cid);
        acc = {
          customerId: cid,
          customer: cust ? { firstName: cust.firstName, lastName: cust.lastName, company: cust.company, phone: cust.phone, email: cust.email } : undefined,
          items: 0, agreed: 0, sold: 0, outstanding: 0, total: 0,
        };
        byId.set(cid, acc);
      }
      acc.total++;
      if (c.status === 'active') {
        acc.items++;
        acc.agreed += c.agreedPrice || 0;
      }
      if (c.status === 'sold') {
        acc.sold += (c.salePrice ?? c.agreedPrice) || 0;
        acc.outstanding += consignorOpenFor(c);
      }
    }
    const list = Array.from(byId.values());
    // Sortierung: aktive Items first, dann Total
    list.sort((a, b) => (b.items - a.items) || (b.total - a.total));
    // Search-Filter applied auf Consignor-Cards
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter(a => {
      const name = a.customer ? customerFullName(a.customer).toLowerCase() : '';
      const comp = (a.customer?.company || '').toLowerCase();
      const phone = (a.customer?.phone || '').toLowerCase();
      return name.includes(q) || comp.includes(q) || phone.includes(q);
    });
  }, [consignments, customers, search]);


  // Live calculation (Vorschau bei Verkauf zum Agreed Price)
  const agreedNum = Number(form.agreedPrice) || 0;
  const rateNum = Number(form.commissionRate) || 0;
  const splitPctNum = Number(excessSplitPct) || 0;
  let commission: number; let payout: number;
  if (commissionType === 'consignor_fixed') {
    // Model 2: Consignor gets Agreed Price, we keep amount above.
    // Bei „Sold to Agreed Price"-Vorschau ist die Marge 0 — Excess entsteht erst
    // wenn tatsächlicher Verkaufspreis > agreed.
    payout = agreedNum;
    commission = 0;
  } else if (commissionType === 'cost_split') {
    // v0.7.10 — cost_split bei Sale = Cost ist die Marge 0 (kein Profit).
    // Echte Aufteilung passiert erst bei Sale > Cost im recordSale-Flow.
    payout = agreedNum;
    commission = 0;
  } else {
    // Model 1: Commission % to us
    commission = agreedNum * (rateNum / 100);
    payout = agreedNum - commission;
  }

  function openNew() {
    setForm({
      consignorId: '',
      agreedPrice: '', minimumPrice: '', commissionRate: '15',
      expiryDate: '', notes: '', consignorSearch: '', staffId: '', quantity: '1',
    });
    setCommissionType('percent');
    setExcessSplitPct('50');
    const firstCat = categories[0] || null;
    setSelectedCat(firstCat);
    setProductForm({
      categoryId: firstCat?.id || '',
      condition: firstCat?.conditionOptions?.[0] || '',
      taxScheme: 'MARGIN',
      scopeOfDelivery: [], purchaseCurrency: 'BHD', attributes: {},
      images: [],
    });
    w.clear();
    setShowNew(true);
  }

  function updateAttr(key: string, value: string | number | boolean) {
    setProductForm(p => ({ ...p, attributes: { ...(p.attributes || {}), [key]: value } }));
  }

  function handleCreate() {
    // Strikte Validierung (2026-05-17): alle Pflichtfelder müssen ausgefüllt
    // sein, sonst muss der User später nochmal im Edit ran.
    if (!form.consignorId) {
      alert('Please select a consignor first.');
      return;
    }
    if (!productForm.categoryId) {
      alert('Please select a category first.');
      return;
    }
    // STONES — dieselbe Prüfung wie beim Speichern am Primary (src/core/products/stones.ts).
    const steinFehler = normalizeStoneAttributes(productForm.categoryId, productForm.attributes as Record<string, unknown>).issues[0];
    if (steinFehler) { alert(steinFehler.message); return; }
    const missing: string[] = [];
    // v0.7.16 — Brand/Name nur bei branded-Kategorien Pflicht.
    // v0.7.16 — unbranded: cat-gold-jewelry + cat-accessory.
    const brandedRequired = !(productForm.categoryId === 'cat-gold-jewelry' || productForm.categoryId === 'cat-accessory');
    if (brandedRequired) {
      if (!productForm.brand?.trim()) missing.push('Brand');
      if (!productForm.name?.trim()) missing.push('Name');
    }
    // Condition ist optional (2026-05-17) — kein Required-Check mehr.
    if (selectedCat) {
      for (const attr of selectedCat.attributes) {
        if (!attr.required) continue;
        if (attr.dependsOn) {
          const dep = productForm.attributes?.[attr.dependsOn.key];
          if (!dep || !attr.dependsOn.valueIncludes.includes(String(dep))) continue;
        }
        const v = productForm.attributes?.[attr.key];
        if (attr.type === 'number') {
          if (typeof v !== 'number' || isNaN(v) || v === 0) missing.push(attr.label);
        } else if (attr.type === 'boolean') {
          if (v === undefined || v === null) missing.push(attr.label);
        } else {
          if (!String(v ?? '').trim()) missing.push(attr.label);
        }
      }
    }
    if (!form.agreedPrice || Number(form.agreedPrice) <= 0) missing.push('Agreed Price');
    // P5 — die Menge: eine ganze Zahl von 1 bis 50 (der Primary prüft dasselbe noch einmal).
    const mengeFehler = consignmentQuantityIssue(Number(form.quantity));
    if (mengeFehler) missing.push(mengeFehler);
    if (missing.length > 0) {
      alert(`Please fill in the required fields:\n• ${missing.join('\n• ')}`);
      return;
    }
    // SKU-Duplicate hart blocken (Datenintegrität). P5 — bei einer Gruppe bekommt jedes Stück `SKU-1 … SKU-N`.
    const menge = Number(form.quantity) || 1;
    const belegt = productForm.sku
      ? Array.from({ length: menge }, (_, i) => groupPieceSku(String(productForm.sku).trim(), i + 1, menge)).find((k) => isSkuTaken(k))
      : undefined;
    if (belegt) {
      alert('Diese SKU / Reference ist bereits vergeben. Bitte eine andere Nummer verwenden.');
      return;
    }
    // Score-basierte Duplicate Detection (nicht-blockierend).
    // v0.8.113 — nur harte Treffer halten an, und nicht noch einmal, wenn genau diese Eingabe schon weggeklickt wurde.
    const { hard, soft } = splitDuplicates(findPossibleDuplicates(productForm, undefined, { forCreate: true }));
    setDuplicateHints(soft);
    if (hard.length > 0 && duplicateConflictKey(hard) !== confirmedDupKey.current) {
      pendingDupKey.current = duplicateConflictKey(hard);
      setDuplicateCompare(false);
      setDuplicateMatches(hard);
      return;
    }
    doCreate();
  }

  async function doCreate() {
    // Ein bewusster Klick (auch auf „Create anyway") darf genau EINE Anlage auslösen.
    if (createInFlight.current) return;
    createInFlight.current = true;
    setCreateBusy(true);
    try {
      // CENTRAL-UI-PARITY R5B — EIN Vorgang für beide Rechner (`core/consignment/consignment-create`):
      // der Artikel über denselben Anlageweg wie jede andere Anlage (Bilder in den Medienspeicher,
      // nicht mehr als Text in `products.images`), dann die Kommission — in EINER Transaktion. Bis
      // hierher waren das zwei getrennte Schreibvorgänge; scheiterte der zweite, blieb ein Artikel
      // „in Kommission" ohne Kommission stehen. Die Maske bleibt offen, bis der Vorgang durch ist —
      // ein Fehler lässt die Eingaben stehen, statt sie mit dem geschlossenen Fenster zu verlieren.
      const { images, ...produkt } = productForm;
      const bilder = images || [];
      const input: ConsignmentCreateInput = {
        consignorId: form.consignorId,
        product: produkt,
        agreedPrice: form.agreedPrice ? Number(form.agreedPrice) : 0,
        minimumPrice: form.minimumPrice ? Number(form.minimumPrice) : undefined,
        // Das Auszahlungsmodell baut die SSOT (`buildPayoutPatch`) — dieselbe wie beim Ändern.
        payout: {
          model: commissionType,
          commissionRate: Number(form.commissionRate) || 0,
          excessSplitPct: Number(excessSplitPct) || 50,
        },
        expiryDate: form.expiryDate || undefined,
        agreementDate: agreementDate || undefined,
        notes: form.notes || undefined,
        staffId: form.staffId || undefined,
        // P5 (E12) — Menge > 1: N Stücke als eine Gruppe (je Stück ein Artikel und eine Kommission).
        ...(Number(form.quantity) > 1 ? { quantity: Number(form.quantity) } : {}),
      };
      // Auf einem verbundenen Rechner zuerst die Bilder in die Zwischenablage des Primary.
      let stagingIds: string[] = [];
      if (w.remote) {
        try {
          stagingIds = await stageDataUrls(bilder);
        } catch (e) {
          alert(`The photos could not be handed to the main computer (${e instanceof StagingUploadError ? e.code : String(e)}). Nothing was created — please try again.`);
          return;
        }
      }
      const geklappt = await w.ok('consignments.create', {
        local: () => createConsignmentOnPrimary(input, { kind: 'data_urls', images: bilder }),
        remote: () => consignmentCreateRequest(input, stagingIds),
      });
      // Nicht geglückt: der Grund steht in `w.fehler`, die Maske und ihre Eingaben bleiben, und
      // derselbe Klick wiederholt DIESELBE Absicht.
      if (!geklappt) return;
      setShowNew(false);
      setAgreementDate(todayIso());
      setDuplicateMatches([]);
      setForm({
        consignorId: '', agreedPrice: '', minimumPrice: '',
        commissionRate: '15', expiryDate: '', notes: '', consignorSearch: '', staffId: '', quantity: '1',
      });
      setProductForm({
        condition: '', taxScheme: 'MARGIN', scopeOfDelivery: [],
        purchaseCurrency: 'BHD', attributes: {},
      });
      setSelectedCat(null);
      loadConsignments();
      loadProducts();
    } finally {
      createInFlight.current = false;
      setCreateBusy(false);
    }
  }

  // CONSIGNMENT MULTI-SALE — die Auswahl verkaufbarer Artikel (auch verschiedener Einlieferer) für EINEN Verkauf.
  // Sie bleibt beim Filter- und Suchwechsel erhalten; gezählt wird nur, was noch aktiv ist.
  const selectedList = useMemo(() => consignments.filter(c => selected.has(c.id) && c.status === 'active'), [consignments, selected]);
  const selectedAgreed = selectedList.reduce((s, c) => s + (c.agreedPrice || 0), 0);
  const selectedConsignors = new Set(selectedList.map(c => c.consignorId)).size;
  const visibleActive = filtered.filter(c => c.status === 'active');
  const allVisibleSelected = visibleActive.length > 0 && visibleActive.every(c => selected.has(c.id));
  function toggleSelected(cid: string) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(cid)) next.delete(cid); else next.add(cid);
      return next;
    });
  }
  function toggleAllVisible() {
    setSelected(prev => {
      const next = new Set(prev);
      for (const c of visibleActive) { if (allVisibleSelected) next.delete(c.id); else next.add(c.id); }
      return next;
    });
  }

  // P5 (E12) — Gruppen: die Zusammenfassung zählt ALLE Stücke (nicht nur die gefilterten), die Liste hält die
  // Stücke einer Gruppe beisammen (Kopfzeile, darunter aufgeklappt die Stücke nach Stücknummer).
  const groupMap = useMemo(() => groupsOf(consignments), [consignments]);
  type ListRow = { kind: 'group'; groupId: string } | { kind: 'piece'; con: Consignment };
  const listRows = useMemo<ListRow[]>(() => {
    const out: ListRow[] = [];
    const gesehen = new Set<string>();
    for (const c of filtered) {
      if (!c.groupId || !groupMap.has(c.groupId)) { out.push({ kind: 'piece', con: c }); continue; }
      if (gesehen.has(c.groupId)) continue;
      gesehen.add(c.groupId);
      out.push({ kind: 'group', groupId: c.groupId });
      if (openGroups.has(c.groupId)) {
        const stuecke = filtered.filter((x) => x.groupId === c.groupId)
          .sort((a, b) => (a.groupSeq ?? 0) - (b.groupSeq ?? 0));
        for (const st of stuecke) out.push({ kind: 'piece', con: st });
      }
    }
    return out;
  }, [filtered, groupMap, openGroups]);
  function toggleGroupOpen(gid: string) {
    setOpenGroups(prev => {
      const next = new Set(prev);
      if (next.has(gid)) next.delete(gid); else next.add(gid);
      return next;
    });
  }
  /** „Select k" einer Gruppe: die k verfügbaren Stücke mit der kleinsten Nummer — der Verkauf ist der heutige Mehrfachverkauf. */
  function selectFromGroup(gid: string, k: number) {
    const g = groupMap.get(gid);
    if (!g) return;
    setSelected(prev => {
      const next = new Set(prev);
      for (const st of g.pieces) next.delete(st.id);
      for (const st of pickAvailablePieces(g.pieces, k)) next.add(st.id);
      return next;
    });
  }

  async function handleMarkPaid() {
    if (!paidModal) return;
    const cid = paidModal;
    const con = consignments.find(c => c.id === cid);
    if (!con) return;
    const fassung = con.revision;
    if (w.remote && !fassung) { w.clear(); alert(fehlertext(nichtAmClient('paying out this consignment (no revision loaded)'))); return; }
    // R5F — der offene Rest, den die Liste gesehen hat; die Regeln stehen in der Hausfolge.
    const input = { amount: payoutOpenAmount(con), method: paidMethod, reference: paidRef || undefined };
    if (!await w.ok('consignments.record_payout', {
      local: () => payOutConsignmentOnPrimary(cid, input),
      remote: () => consignmentPayoutBody(cid, Number(fassung), input),
    })) return;
    loadConsignments();
    setPaidModal(null);
    setPaidMethod('bank_transfer');
    setPaidRef('');
  }

  const statusFilters: { value: StatusFilter; label: string }[] = [
    { value: '', label: 'All' },
    { value: 'active', label: 'Active' },
    { value: 'sold', label: 'Sold' },
    { value: 'paid_out', label: 'Paid Out' },
    { value: 'returned', label: 'Returned' },
  ];

  return (
    <PageLayout
      title="Consignments"
      subtitle={`${activeCount} active \u00b7 ${fmt(totalAgreed)} BHD total agreed value`}
      showSearch onSearch={setSearch} searchValue={search} searchPlaceholder="Search by number, consignor, product..."
      actions={
        <div className="flex items-center gap-3">
          {tab === 'items' && <StaffFilterPill />}
          {tab === 'items' && (
            <div className="flex gap-1" style={{ marginRight: 4 }}>
              {statusFilters.map(sf => (
                <button key={sf.value} onClick={() => setStatusFilter(sf.value)}
                  className="cursor-pointer transition-all duration-200"
                  style={{
                    padding: '6px 12px', borderRadius: 999, fontSize: 12,
                    border: `1px solid ${statusFilter === sf.value ? '#0F0F10' : 'transparent'}`,
                    color: statusFilter === sf.value ? '#0F0F10' : '#6B7280',
                    background: statusFilter === sf.value ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{sf.label}</button>
              ))}
            </div>
          )}
          {tab === 'consignors' && (
            <Button variant="ghost" onClick={() => setShowPrintAll(true)}>
              <Printer size={14} /> Print All
            </Button>
          )}
          <Button variant="primary" onClick={openNew}>New Consignment</Button>
        </div>
      }
    >
      {/* CONSIGNMENT MULTI-SALE — die Auswahl der Items-Liste: Anzahl, Einlieferer, vereinbarte Summe, ein Verkauf. */}
      {selectedList.length > 0 && (
        <div data-consignment-selection style={{
          marginBottom: 20, padding: '12px 16px', borderRadius: 10, border: '1px solid #0F0F10',
          background: 'rgba(15,15,16,0.04)', display: 'flex', alignItems: 'center', gap: 16,
        }}>
          <span style={{ fontSize: 13, color: '#0F0F10' }}>
            <strong>{selectedList.length}</strong> item{selectedList.length === 1 ? '' : 's'} selected · {selectedConsignors} consignor{selectedConsignors === 1 ? '' : 's'} · agreed <Bhd v={selectedAgreed}/> BHD
          </span>
          <div style={{ flex: 1 }} />
          <Button variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
          <Button variant="primary" onClick={() => { w.clear(); setSaleIds(selectedList.map(c => c.id)); }} data-consignment-record-sale-selected>
            Record Sale ({selectedList.length})
          </Button>
        </div>
      )}
      {outstandingCount > 0 && (
        <div style={{
          marginBottom: 20, padding: '14px 18px', borderRadius: 10,
          border: '1px solid rgba(170,110,110,0.25)', background: 'rgba(170,110,110,0.06)',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16,
        }}>
          <div>
            <div style={{ fontSize: 11, color: '#6B7280', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: 4 }}>
              Outstanding Consignor Payouts
            </div>
            <div style={{ fontSize: 18, fontWeight: 400, color: '#AA6E6E' }}>
              <Bhd v={outstandingPayouts}/> BHD <span style={{ fontSize: 12, color: '#6B7280', fontWeight: 400 }}>· {outstandingCount} consignment{outstandingCount > 1 ? 's' : ''} sold, not yet paid out</span>
            </div>
          </div>
          <button onClick={() => { setTab('items'); setStatusFilter('sold'); }} className="cursor-pointer"
            style={{ fontSize: 12, padding: '6px 12px', borderRadius: 8, border: '1px solid #AA6E6E', background: 'transparent', color: '#AA6E6E' }}>
            View sold
          </button>
        </div>
      )}

      {/* Tab Bar — Approval-Style: Consignors-Cards vs flache Items-Liste */}
      <div className="flex gap-1" style={{ marginBottom: 24 }}>
        {(['consignors', 'items'] as const).map(t => (
          <button key={t} onClick={() => setTab(t)}
            className="cursor-pointer transition-all duration-200"
            style={{
              padding: '8px 20px', fontSize: 13, borderRadius: 6,
              border: 'none', background: tab === t ? '#E5E9EE' : 'transparent',
              color: tab === t ? '#0F0F10' : '#6B7280',
            }}>{t === 'consignors' ? `Consignors (${consignorAggregates.length})` : `Items (${consignments.length})`}</button>
        ))}
      </div>

      {tab === 'items' && (
        <DateRangeFilter from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t); }} testId="consignment-items" />
      )}
      {tab === 'consignors' ? (
        consignorAggregates.length === 0 ? (
          <div style={{ padding: '80px 0', textAlign: 'center' }}>
            <FileText size={40} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 16px' }} />
            <p style={{ fontSize: 14, color: '#6B7280' }}>
              {search ? 'No consignors match your search.' : 'No consignors yet.'}
            </p>
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 20 }}>
            {consignorAggregates.map(agg => {
              const fullName = agg.customer
                ? customerFullName(agg.customer) || '(unnamed)'
                : '(deleted customer)';
              const isActive = agg.items > 0;
              return (
                <Card key={agg.customerId} hoverable onClick={() => navigate(`/consignors/${agg.customerId}`)}>
                  <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
                    <h3 style={{ fontSize: 16, color: '#0F0F10', fontWeight: 500 }}>{fullName}</h3>
                    <span style={{ fontSize: 12, color: isActive ? '#7EAA6E' : '#6B7280' }}>
                      {isActive ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  {agg.customer?.company && <p style={{ fontSize: 12, color: '#6B7280', marginBottom: 8 }}>{agg.customer.company}</p>}
                  {agg.customer?.phone && <p style={{ fontSize: 12, color: '#4B5563', marginBottom: 4 }}>{agg.customer.phone}</p>}
                  <div style={{ borderTop: '1px solid #E5E9EE', marginTop: 12, paddingTop: 12 }}>
                    <div className="flex justify-between" style={{ fontSize: 12, marginBottom: 4 }}>
                      <span style={{ color: '#6B7280' }}>Items Held</span>
                      <span style={{ color: '#0F0F10' }}>{agg.items}</span>
                    </div>
                    <div className="flex justify-between" style={{ fontSize: 12 }}>
                      <span style={{ color: '#6B7280' }}>Total Consignments</span>
                      <span style={{ color: '#0F0F10' }}>{agg.total}</span>
                    </div>
                  </div>
                  <div style={{ borderTop: '1px solid #E5E9EE', marginTop: 10, paddingTop: 10, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <div>
                      <div style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase' }}>Agreed Value</div>
                      <div className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={agg.agreed}/> BHD</div>
                    </div>
                    <div>
                      <div style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase' }}>Sold Value</div>
                      <div className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={agg.sold}/> BHD</div>
                    </div>
                    <div style={{ gridColumn: '1 / -1' }}>
                      <div style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase' }}>Outstanding Payout</div>
                      <div className="font-mono" style={{ fontSize: 13, color: agg.outstanding > 0 ? '#AA6E6E' : '#6B7280' }}><Bhd v={agg.outstanding}/> BHD</div>
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        )
      ) : filtered.length === 0 ? (
        <div style={{ padding: '80px 0', textAlign: 'center' }}>
          <FileText size={40} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 16px' }} />
          <p style={{ fontSize: 14, color: '#6B7280' }}>
            {search || statusFilter ? 'No consignments match your filters.' : 'No consignments yet.'}
          </p>
        </div>
      ) : (
        <Card noPadding>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid #E5E9EE' }}>
                <th style={{ padding: '14px 0 14px 18px', width: 28 }}>
                  <input type="checkbox" title="Select all sellable items shown" data-consignment-select-all
                    disabled={visibleActive.length === 0} checked={allVisibleSelected} onChange={toggleAllVisible} />
                </th>
                {['Number', 'Consignor', 'Product', 'Agreed Price', 'Commission', 'Status', 'Actions'].map(h => (
                  <th key={h} style={{
                    padding: '14px 18px', textAlign: 'left', fontSize: 11,
                    fontWeight: 500, letterSpacing: '0.06em', color: '#6B7280',
                    textTransform: 'uppercase',
                  }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {listRows.map(row => {
                if (row.kind === 'group') {
                  const g = groupMap.get(row.groupId)!;
                  const erstes = g.pieces[0];
                  const gCust = getCustomer(erstes.consignorId);
                  const gProd = getProduct(erstes.productId);
                  const offen = openGroups.has(row.groupId);
                  const gewaehlt = g.pieces.filter((st) => selected.has(st.id)).length;
                  return (
                    <tr key={`group-${row.groupId}`} data-consignment-group={row.groupId}
                      style={{ borderBottom: '1px solid #E5E9EE', background: 'rgba(15,15,16,0.025)' }}>
                      <td style={{ padding: '14px 0 14px 18px' }} />
                      <td style={{ padding: '14px 18px' }}>
                        <button type="button" data-consignment-group-toggle={row.groupId}
                          onClick={() => toggleGroupOpen(row.groupId)}
                          className="cursor-pointer"
                          style={{ padding: '2px 8px', fontSize: 12, borderRadius: 6, border: '1px solid #D5D9DE', background: '#FFFFFF', color: '#0F0F10' }}>
                          {offen ? '\u25BE' : '\u25B8'} {`Group \u00D7 ${g.quantity}`}
                        </button>
                      </td>
                      <td style={{ padding: '14px 18px', fontSize: 13, color: '#0F0F10' }}>
                        {gCust ? customerFullName(gCust) : '\u2014'}
                      </td>
                      <td style={{ padding: '14px 18px' }}>
                        <span style={{ fontSize: 13, color: '#0F0F10' }}><ProductTitleHover product={gProd} categories={categories}>{gProd ? productDisplayName(gProd) : '\u2014'}</ProductTitleHover></span>
                        <span data-consignment-group-status style={{ fontSize: 11, color: '#6B7280', display: 'block', marginTop: 2 }}>{groupStatusLine(g)}</span>
                      </td>
                      <td style={{ padding: '14px 18px' }}>
                        <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={erstes.agreedPrice}/></span>
                        <span style={{ fontSize: 10, color: '#6B7280', marginLeft: 4 }}>BHD / piece</span>
                      </td>
                      <td style={{ padding: '14px 18px' }}>
                        <span style={{ fontSize: 12, color: '#0F0F10' }}>{commissionModelLabel(erstes)}</span>
                      </td>
                      <td style={{ padding: '14px 18px', fontSize: 12, color: '#0F0F10' }}>
                        <span data-consignment-group-available={g.available}>{g.available} available</span>
                      </td>
                      <td style={{ padding: '14px 18px' }}>
                        {g.available > 0 ? (
                          <label style={{ fontSize: 11, color: '#6B7280', display: 'flex', alignItems: 'center', gap: 6 }}>
                            Select
                            <input type="number" min={0} max={g.available} step={1} value={gewaehlt}
                              data-consignment-group-select={row.groupId}
                              onChange={(e) => selectFromGroup(row.groupId, Math.max(0, Math.min(g.available, Math.floor(Number(e.target.value) || 0))))}
                              style={{ width: 56, padding: '3px 6px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 6 }} />
                            of {g.available}
                          </label>
                        ) : <span style={{ fontSize: 11, color: '#9CA3AF' }}>{'\u2014'}</span>}
                      </td>
                    </tr>
                  );
                }
                const con = row.con;
                const cust = getCustomer(con.consignorId);
                const prod = getProduct(con.productId);
                const custName = cust ? customerFullName(cust) : '\u2014';
                const prodLabel = prod ? productDisplayName(prod) : '\u2014';

                return (
                  <tr key={con.id}
                    className="cursor-pointer transition-colors duration-200"
                    style={{ borderBottom: '1px solid #E5E9EE' }}
                    onClick={() => navigate(`/consignments/${con.id}`)}
                    onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.015)')}
                    onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                  >
                    <td style={{ padding: '14px 0 14px 18px' }} onClick={e => e.stopPropagation()}>
                      {con.status === 'active' && (
                        <input type="checkbox" data-consignment-select={con.id}
                          checked={selected.has(con.id)} onChange={() => toggleSelected(con.id)} />
                      )}
                    </td>
                    <td style={{ padding: '14px 18px' }}>
                      <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}>{con.consignmentNumber}</span>
                      {con.groupId && (
                        <span data-consignment-piece={con.groupSeq ?? ''} style={{ fontSize: 10, color: '#6B7280', display: 'block', marginTop: 2 }}>{pieceLabel(con)}</span>
                      )}
                    </td>
                    <td style={{ padding: '14px 18px' }}>
                      {cust ? (
                        <button
                          onClick={(e) => { e.stopPropagation(); navigate(`/consignors/${cust.id}`); }}
                          title="Open consignor profile"
                          className="cursor-pointer"
                          style={{
                            background: 'none', border: 'none', padding: 0,
                            color: '#715DE3', fontSize: 13,
                            textDecoration: 'underline', textDecorationStyle: 'dotted',
                            textUnderlineOffset: 2, textAlign: 'left',
                          }}
                        >
                          {custName}
                        </button>
                      ) : (
                        <span style={{ fontSize: 13, color: '#9CA3AF' }}>{custName}</span>
                      )}
                    </td>
                    <td style={{ padding: '14px 18px' }}>
                      <div>
                        <span style={{ fontSize: 13, color: '#0F0F10' }}><ProductTitleHover product={prod} categories={categories}>{prodLabel}</ProductTitleHover></span>
                        {prod?.sku && (
                          <span className="font-mono" style={{ fontSize: 11, color: '#6B7280', display: 'block', marginTop: 2 }}>{prod.sku}</span>
                        )}
                      </div>
                    </td>
                    <td style={{ padding: '14px 18px' }}>
                      <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={con.agreedPrice}/></span>
                      <span style={{ fontSize: 10, color: '#6B7280', marginLeft: 4 }}>BHD</span>
                    </td>
                    <td style={{ padding: '14px 18px' }}>
                      {/* v0.7.21 — Modell-Label statt nur Rate; cost_split zeigt "Cost + N% split". */}
                      <span style={{ fontSize: 12, color: '#0F0F10' }}>{commissionModelLabel(con)}</span>
                      {con.commissionAmount != null && (
                        <span className="font-mono" style={{ fontSize: 11, color: '#6B7280', display: 'block', marginTop: 2 }}>
                          <Bhd v={con.commissionAmount}/> BHD
                        </span>
                      )}
                    </td>
                    <td style={{ padding: '14px 18px' }}>
                      <StatusDot status={con.status} />
                    </td>
                    <td style={{ padding: '14px 18px' }}>
                      <div className="flex gap-1">
                        {con.status === 'active' && (
                          <>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                w.clear();
                                setSaleIds([con.id]);
                              }}
                              className="cursor-pointer transition-all duration-200"
                              style={{
                                padding: '4px 10px', fontSize: 11, borderRadius: 6,
                                border: '1px solid #D5D9DE', color: '#7EAA6E',
                                background: 'transparent',
                              }}
                              onMouseEnter={e => { e.currentTarget.style.background = 'rgba(126,170,110,0.08)'; e.currentTarget.style.borderColor = '#7EAA6E'; }}
                              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = '#D5D9DE'; }}
                            >Sold</button>
                            <button
                              data-consignment-list-return={con.id}
                              disabled={w.busy}
                              onClick={(e) => { e.stopPropagation(); void rueckgabe(con); }}
                              className="cursor-pointer transition-all duration-200"
                              style={{
                                padding: '4px 10px', fontSize: 11, borderRadius: 6,
                                border: '1px solid #D5D9DE', color: '#6B7280',
                                background: 'transparent',
                              }}
                              onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.03)'; e.currentTarget.style.borderColor = '#6B7280'; }}
                              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = '#D5D9DE'; }}
                            >Return</button>
                          </>
                        )}
                        {con.status === 'sold' && con.invoiceId && (
                          <button
                            onClick={(e) => { e.stopPropagation(); navigate(`/invoices/${con.invoiceId}`); }}
                            title="Open buyer invoice"
                            className="cursor-pointer flex items-center gap-1"
                            style={{
                              padding: '4px 10px', fontSize: 11, borderRadius: 4,
                              border: '1px solid #715DE3', color: '#FFFFFF',
                              background: '#715DE3', fontWeight: 500,
                            }}>
                            <FileText size={11} /> Invoice
                          </button>
                        )}
                        {con.status === 'sold' && !con.invoiceId && (
                          // Legacy sold consignments (vor Refactor) — alter Pay-Out-Pfad bleibt verfügbar.
                          <button
                            onClick={(e) => { e.stopPropagation(); setPaidModal(con.id); }}
                            className="cursor-pointer transition-all duration-200"
                            style={{
                              padding: '4px 10px', fontSize: 11, borderRadius: 6,
                              border: '1px solid #D5D9DE', color: '#0F0F10',
                              background: 'transparent',
                            }}
                            onMouseEnter={e => { e.currentTarget.style.background = 'rgba(15,15,16,0.08)'; e.currentTarget.style.borderColor = '#0F0F10'; }}
                            onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = '#D5D9DE'; }}
                          >Pay Out (legacy)</button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}

      {/* ── New Consignment Modal ── */}
      <Modal open={showNew} onClose={() => setShowNew(false)} title="New Consignment" width={660}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 }}>

          {/* Consignor Selection */}
          <div>
            <SearchSelect
              label="CONSIGNOR"
              placeholder="Search clients..."
              options={customers.map(c => ({ id: c.id, label: customerFullName(c), subtitle: c.company, meta: c.phone }))}
              value={form.consignorId}
              onChange={id => setForm({ ...form, consignorId: id })}
            />
            <button onClick={() => setShowQuickCustomer(true)}
              className="cursor-pointer transition-colors"
              style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 11, marginTop: 6, padding: 0 }}
            >+ New Client</button>
          </div>

          {/* Plan §Consignment §New: Item wird hier neu erfasst — wie Collection > New Item.
              Kein Picker auf eigene Inventar-Produkte. */}
          <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>
              CONSIGNED ITEM
            </span>
            <div style={{
              padding: '8px 12px', borderRadius: 8, background: '#F2F7FA',
              border: '1px solid #E5E9EE', color: '#6B7280', fontSize: 12, lineHeight: 1.5,
              marginBottom: 16,
            }}>
              <strong style={{ color: '#0F0F10' }}>Customer-owned item:</strong> Newly recorded, belongs to the
              consignor until sold. Not own inventory.
            </div>

            {/* Kategorie */}
            <div style={{ marginBottom: 16 }}>
              <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>
                CATEGORY <span style={{ color: '#DC2626', marginLeft: 4 }}>*</span>
              </span>
              <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
                {categories.map(cat => (
                  <button key={cat.id}
                    data-cn-cat={cat.id}
                    onClick={() => {
                      setSelectedCat(cat);
                      setProductForm(p => ({ ...p, categoryId: cat.id, condition: cat.conditionOptions?.[0] || '', attributes: {} }));
                    }}
                    className="cursor-pointer rounded-lg transition-all duration-200"
                    style={{
                      padding: '10px 18px', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8,
                      border: `1px solid ${productForm.categoryId === cat.id ? cat.color : '#D5D9DE'}`,
                      color: productForm.categoryId === cat.id ? cat.color : '#6B7280',
                      background: productForm.categoryId === cat.id ? cat.color + '08' : 'transparent',
                    }}>
                    <span className="rounded-full" style={{ width: 6, height: 6, background: cat.color }} />
                    {cat.name}
                  </button>
                ))}
              </div>
            </div>

            {/* Brand + Name — v0.7.16: branded-Pflicht analog NewProductModal */}
            {(() => {
              // v0.7.16 — unbranded: cat-gold-jewelry + cat-accessory.
    const brandedRequired = !(productForm.categoryId === 'cat-gold-jewelry' || productForm.categoryId === 'cat-accessory');
    // DISPLAY-NAME — bei Gold-Diamond Jewellery nicht verlangt und nicht gezeigt.
    if (brandModelHidden(productForm.categoryId) && !productForm.brand && !productForm.name) return null;
              return (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                  <Input required={brandedRequired}
                    label={brandedRequired ? 'BRAND' : 'BRAND (OPTIONAL)'}
                    placeholder={brandedRequired ? 'e.g. Rolex, Hermes, Cartier' : 'leer = unbranded'}
                    value={productForm.brand || ''}
                    onChange={e => setProductForm(p => ({ ...p, brand: e.target.value }))} />
                  <Input required={brandedRequired}
                    label={brandedRequired ? 'NAME / MODEL' : 'NAME / MODEL (OPTIONAL)'}
                    placeholder={brandedRequired ? 'e.g. Submariner, Birkin 30' : 'leer = Beleg nimmt Beschreibung'}
                    value={productForm.name || ''}
                    onChange={e => setProductForm(p => ({ ...p, name: e.target.value }))} />
                </div>
              );
            })()}
            <div style={{ marginTop: 16 }}>
              <SkuInput value={productForm.sku || ''}
                onChange={v => setProductForm(p => ({ ...p, sku: v }))}
                previewSeed={buildSkuSeed(productForm.brand, productForm.categoryId)} />
            </div>

            {/* Dynamische Kategorie-Attribute */}
            {selectedCat && selectedCat.attributes.length > 0 && (
              <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 16, marginTop: 16 }}>
                <span className="text-overline" style={{ marginBottom: 12 }}>{selectedCat.name.toUpperCase()} DETAILS</span>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 12 }}>
                  {editableAttributes(selectedCat, productForm.attributes).map(attr => {
                // STONES — die EINE Steinliste; Diamond Weight steht dort, nicht als eigenes Feld.
                if (attr.type === 'stones') {
                  return <StonesEditor key={attr.key} value={productForm.attributes?.stones} attributes={productForm.attributes as Record<string, unknown>}
                    onChange={(rows) => setProductForm(p => ({ ...p, attributes: { ...(p.attributes || {}), stones: rows as never } }))} />;
                }
                    if (attr.dependsOn) {
                      const dep = productForm.attributes?.[attr.dependsOn.key];
                      if (!dep || !attr.dependsOn.valueIncludes.includes(String(dep))) return null;
                    }
                    const isWide = attr.type === 'select' && (attr.options?.length || 0) >= 8;
                    if (attr.type === 'select' && attr.options) {
                      return (
                        <div key={attr.key} style={{ gridColumn: isWide ? '1 / -1' : 'auto' }}>
                          <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>
                            {attr.label.toUpperCase()}
                            {attr.required && <span style={{ color: '#DC2626', marginLeft: 4 }}>*</span>}
                          </span>
                          <div className="flex flex-wrap gap-1" style={{ marginTop: 6 }}>
                            {attr.options.map(opt => (
                              <button key={opt} onClick={() => updateAttr(attr.key, opt)}
                                className="cursor-pointer transition-all duration-200"
                                style={{
                                  padding: '4px 10px', fontSize: 11, borderRadius: 999,
                                  border: `1px solid ${productForm.attributes?.[attr.key] === opt ? '#0F0F10' : '#D5D9DE'}`,
                                  color: productForm.attributes?.[attr.key] === opt ? '#0F0F10' : '#6B7280',
                                  background: productForm.attributes?.[attr.key] === opt ? 'rgba(15,15,16,0.06)' : 'transparent',
                                }}>{opt}</button>
                            ))}
                          </div>
                        </div>
                      );
                    }
                    // v0.7.14 — Boolean → Yes/No-Toggle.
                    if (attr.type === 'boolean') {
                      const val = productForm.attributes?.[attr.key];
                      return (
                        <div key={attr.key}>
                          <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>
                            {attr.label.toUpperCase()}
                            {attr.required && <span style={{ color: '#DC2626', marginLeft: 4 }}>*</span>}
                          </span>
                          <div className="flex gap-2" style={{ marginTop: 6 }}>
                            {[true, false].map(opt => (
                              <button key={String(opt)} type="button" onClick={() => updateAttr(attr.key, opt)}
                                className="cursor-pointer rounded"
                                style={{
                                  padding: '4px 14px', fontSize: 11, borderRadius: 999,
                                  border: `1px solid ${val === opt ? '#0F0F10' : '#D5D9DE'}`,
                                  color: val === opt ? '#0F0F10' : '#6B7280',
                                  background: val === opt ? 'rgba(15,15,16,0.06)' : 'transparent',
                                }}>{opt ? 'Yes' : 'No'}</button>
                            ))}
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div key={attr.key}>
                        <Input
                          required={attr.required}
                          label={attr.label.toUpperCase() + (attr.unit ? ` (${attr.unit})` : '')}
                          type={attr.type === 'number' ? 'number' : 'text'}
                          placeholder={attr.label}
                          value={(productForm.attributes?.[attr.key] as string) || ''}
                          onChange={e => updateAttr(attr.key, attr.type === 'number' ? Number(e.target.value) : e.target.value)}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Condition */}
            {selectedCat && selectedCat.conditionOptions.length > 0 && (
              <div style={{ marginTop: 16 }}>
                <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>
                  CONDITION
                </span>
                <div className="flex gap-2" style={{ marginTop: 8 }}>
                  {selectedCat.conditionOptions.map(cond => (
                    <button key={cond} onClick={() => setProductForm(p => ({ ...p, condition: cond }))}
                      className="cursor-pointer rounded transition-all duration-200"
                      style={{
                        padding: '7px 14px', fontSize: 12,
                        border: `1px solid ${productForm.condition === cond ? '#0F0F10' : '#D5D9DE'}`,
                        color: productForm.condition === cond ? '#0F0F10' : '#6B7280',
                        background: productForm.condition === cond ? 'rgba(15,15,16,0.06)' : 'transparent',
                      }}>{cond}</button>
                  ))}
                </div>
              </div>
            )}

            {/* Scope / Included */}
            {selectedCat && selectedCat.scopeOptions.length > 0 && (
              <div style={{ marginTop: 16 }}>
                <span className="text-overline" style={{ marginBottom: 8 }}>INCLUDED</span>
                <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
                  {selectedCat.scopeOptions.map(item => {
                    const sel = (productForm.scopeOfDelivery || []).includes(item);
                    return (
                      <button key={item}
                        onClick={() => setProductForm(p => {
                          const s = p.scopeOfDelivery || [];
                          return { ...p, scopeOfDelivery: sel ? s.filter(x => x !== item) : [...s, item] };
                        })}
                        className="cursor-pointer transition-all duration-200"
                        style={{
                          padding: '5px 12px', fontSize: 11, borderRadius: 999,
                          border: `1px solid ${sel ? '#0F0F10' : '#D5D9DE'}`,
                          color: sel ? '#0F0F10' : '#6B7280',
                          background: sel ? 'rgba(15,15,16,0.06)' : 'transparent',
                        }}>{item}</button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* AI Identify */}
            {productForm.categoryId && (
              <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 16, marginTop: 16 }}>
                <div className="flex items-center justify-between" style={{ marginBottom: 8 }}>
                  <div>
                    <span className="text-overline">AI IDENTIFY &amp; RESEARCH</span>
                    <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>
                      Auto-fills brand, name, category fields, description — everything editable.
                    </div>
                    {aiGate.reason && <div data-ai-reason style={{ fontSize: 11, color: '#AA6E6E', marginTop: 4 }}>{aiGate.reason}</div>}
                  </div>
                  <button disabled={aiBusy || aiGate.disabled}
                    title={aiGate.reason}
                    data-ai-identify
                    data-ai-locked={aiGate.disabled ? 'true' : undefined}
                    className="cursor-pointer transition-colors"
                    style={{
                      background: aiBusy || aiGate.disabled ? '#6B7280' : '#0F0F10', color: '#FFFFFF',
                      border: 'none', borderRadius: 8, fontSize: 12, padding: '8px 14px',
                    }}
                    onClick={async () => {
                      const ai = await import('@/core/ai/ai-service');
                      if (!aiGate.client && !ai.isAiConfigured()) { alert('Set OpenAI API key in Settings > AI'); return; }
                      const hasImage = (productForm.images || []).length > 0;
                      const hasHints = !!productForm.brand || !!productForm.name || !!productForm.sku;
                      if (!hasImage && !hasHints) {
                        alert('Add a photo OR type a brand/name/reference hint first, then click AI Identify.');
                        return;
                      }
                      setAiBusy(true);
                      const myReq = ++aiReqRef.current;
                      const frozenImg = productForm.images?.[0];
                      try {
                        // MEDIA-04A-3B2C3-R3: route through the SINGLE central adapter
                        // (safe fresh data: URL only for a not-yet-saved product;
                        // never a blob:/object URL) — no direct provider call.
                        const { shouldApplyEphemeralResult } = await import('@/core/media/ai-image-source');
                        const { identifyProductFromResolvedInput } = await import('@/core/ai/identify-adapter');
                        const aiOut = await identifyProductFromResolvedInput({
                          productId: undefined,
                          formImage0: hasImage ? productForm.images![0] : undefined,
                          categoryId: productForm.categoryId as AiCategoryId,
                          hints: hasHints ? { brand: productForm.brand, name: productForm.name, reference: productForm.sku } : undefined,
                        });
                        if (!aiOut.ok) { if (aiOut.blocking) alert(`AI: ${aiOut.error}`); setAiBusy(false); return; }
                        const result = aiOut.result;
                        if (!shouldApplyEphemeralResult({ myRequestId: myReq, latestRequestId: aiReqRef.current, unmounted: !aiMountedRef.current, frozenImage: frozenImg, currentImage: aiImgRef.current })) { setAiBusy(false); return; }
                        // Plan §Consignment §AI-Identify: zwei getrennte setStates.
                        // Updater von setProductForm muss PURE bleiben — kein verschachteltes
                        // setForm darin (würde unter React 18 strict mode doppelt feuern und
                        // im schlimmsten Fall die UI hängen lassen).
                        setProductForm(f => {
                          const updated = { ...f };
                          if (result.brand) updated.brand = result.brand;
                          if (result.name) updated.name = result.name;
                          // SKU-UNIFY — the AI does not decide a SKU; the create claims one.
                          if (result.condition) updated.condition = result.condition;
                          if (result.description) updated.notes = f.notes ? `${f.notes}\n\n${result.description}` : result.description;
                          if (result.taxScheme && !f.taxScheme) updated.taxScheme = result.taxScheme;
                          if (Array.isArray(result.scopeOfDelivery) && result.scopeOfDelivery.length > 0 && (!f.scopeOfDelivery || f.scopeOfDelivery.length === 0)) {
                            updated.scopeOfDelivery = result.scopeOfDelivery;
                          }
                          // STONES — die KI schlägt vor; eine schon erfasste Steinliste bleibt.
                          updated.attributes = mergeAiAttributes(f.attributes, result.attributes) as Product['attributes'];
                          return updated;
                        });
                        // AI-Schätzung schreibt in den Consignment-Agreed-Price-Vorschlag,
                        // da das Produkt selbst keinen Sale Price hat. Außerhalb des Updaters.
                        // AI-PRICE — what the consignor is owed is negotiated, never estimated
                        // from a photograph; see `edit-merge`.
                        // Sofortige Duplicate-Detection direkt nach AI-Erkennung.
                        const candidate: Partial<Product> = {
                          categoryId: productForm.categoryId,
                          brand: result.brand || productForm.brand,
                          name: result.name || productForm.name,
                          sku: productForm.sku || undefined,
                          attributes: { ...(productForm.attributes || {}), ...(result.attributes || {}) } as Product['attributes'],
                          images: productForm.images,
                        };
                        const { hard, soft } = splitDuplicates(findPossibleDuplicates(candidate, undefined, { forCreate: true }));
                        // v0.8.113 Owner — während der Eingabe nie ein Popup; harte Treffer zeigt erst das Speichern.
                        setDuplicateHints([...hard, ...soft]);
                      } catch (e) { alert(String(e)); }
                      finally { setAiBusy(false); }
                    }}
                  >{aiBusy ? 'Researching…' : 'AI Identify'}</button>
                </div>
              </div>
            )}

            {/* Photos */}
            <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 16, marginTop: 16 }}>
              <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
                <span className="text-overline">PHOTOS</span>
                <span style={{ fontSize: 11, color: '#6B7280' }}>Add at least one photo for best AI results</span>
              </div>
              <ImageUpload images={productForm.images || []}
                onChange={imgs => setProductForm(p => ({ ...p, images: imgs }))}
                maxImages={6} />
            </div>

            {/* Tax Scheme + Storage Location */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 16 }}>
              <div>
                <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>TAX SCHEME</span>
                <div className="flex gap-2" style={{ marginTop: 8 }}>
                  {(['MARGIN', 'VAT_10', 'ZERO'] as TaxScheme[]).map(scheme => (
                    <button key={scheme} onClick={() => setProductForm(p => ({ ...p, taxScheme: scheme }))}
                      className="cursor-pointer rounded transition-all duration-200"
                      style={{
                        padding: '7px 14px', fontSize: 12,
                        border: `1px solid ${productForm.taxScheme === scheme ? '#0F0F10' : '#D5D9DE'}`,
                        color: productForm.taxScheme === scheme ? '#0F0F10' : '#6B7280',
                        background: productForm.taxScheme === scheme ? 'rgba(15,15,16,0.06)' : 'transparent',
                      }}>{scheme === 'MARGIN' ? 'Margin' : scheme === 'VAT_10' ? 'VAT 10%' : 'Zero'}</button>
                  ))}
                </div>
              </div>
              <Input label="STORAGE LOCATION" placeholder="Safe, Shelf, Display..."
                value={productForm.storageLocation || ''}
                onChange={e => setProductForm(p => ({ ...p, storageLocation: e.target.value }))} />
            </div>
          </div>

          {/* Pricing */}
          <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
            <span className="text-overline" style={{ marginBottom: 12 }}>PRICING</span>
            <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr 1fr', gap: 20, marginTop: 12 }}>
              {/* P5 (E12) — Menge identischer Stücke; der Preis gilt dann je Stück (Owner D-P5-2). */}
              <div data-consignment-quantity>
                <Input label="QUANTITY" type="number" min={1} max={CONSIGNMENT_GROUP_MAX} step={1}
                  value={form.quantity}
                  onChange={e => setForm({ ...form, quantity: e.target.value })} />
              </div>
              <Input label={Number(form.quantity) > 1 ? 'AGREED PRICE PER PIECE (BHD)' : 'AGREED PRICE (BHD)'} type="number" placeholder={'Optional \u2014 set at sale'}
                value={form.agreedPrice}
                onChange={e => setForm({ ...form, agreedPrice: e.target.value })} />
              <Input label={Number(form.quantity) > 1 ? 'MINIMUM PRICE PER PIECE (BHD)' : 'MINIMUM PRICE (BHD)'} type="number" placeholder="Optional"
                value={form.minimumPrice}
                onChange={e => setForm({ ...form, minimumPrice: e.target.value })} />
            </div>
            {Number(form.quantity) !== 1 && (
              <div data-consignment-group-note className="rounded" style={{ marginTop: 12, padding: '10px 14px', fontSize: 12, color: '#4B5563', background: 'rgba(15,15,16,0.04)', border: '1px solid #E5E9EE' }}>
                {consignmentQuantityIssue(Number(form.quantity))
                  ? consignmentQuantityIssue(Number(form.quantity))
                  : <>Creates <strong>{Number(form.quantity)} pieces</strong> as one group — each its own item ({productForm.sku ? `SKU ${String(productForm.sku).trim()}-1 … -${Number(form.quantity)}` : 'own SKU each'}) and its own consignment, with the same photos and terms. The agreed and minimum prices apply <strong>per piece</strong>. Each piece is sold, returned, paid out and corrected on its own.</>}
              </div>
            )}
            <div style={{ marginTop: 16 }}>
              <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>PAYOUT MODEL</span>
              <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
                {(['percent', 'consignor_fixed', 'cost_split'] as const).map(t => (
                  <button key={t} onClick={() => setCommissionType(t)}
                    className="cursor-pointer rounded transition-all duration-200"
                    style={{
                      padding: '7px 12px', fontSize: 12,
                      border: `1px solid ${commissionType === t ? '#0F0F10' : '#D5D9DE'}`,
                      color: commissionType === t ? '#0F0F10' : '#6B7280',
                      background: commissionType === t ? 'rgba(15,15,16,0.06)' : 'transparent',
                    }}>
                    {t === 'percent'
                      ? 'Commission % to us'
                      : t === 'consignor_fixed'
                      ? 'Agreed Price + Excess to us'
                      : 'Cost + Split with Consignor'}
                  </button>
                ))}
              </div>
              <p style={{ fontSize: 11, color: '#6B7280', marginTop: 8 }}>
                {commissionType === 'consignor_fixed'
                  ? 'Consignor gets the Agreed Price guaranteed — anything we sell above goes to us. Below agreed: the purchase still carries the agreed price, the difference is our loss on the sale.'
                  : commissionType === 'cost_split'
                  ? 'Consignor names his cost (= Agreed Price). Profit above his cost is split with him — by default 50/50. He gets his cost guaranteed; below cost, the purchase still carries his cost and the difference is our loss on the sale.'
                  : 'We keep a percentage of the actual sale price — consignor gets the rest.'}
              </p>
            </div>
            {commissionType === 'percent' && (
              <div style={{ marginTop: 16 }}>
                <Input
                  label="COMMISSION RATE (%)"
                  type="number"
                  placeholder="15"
                  value={form.commissionRate}
                  onChange={e => setForm({ ...form, commissionRate: e.target.value })} />
              </div>
            )}
            {commissionType === 'cost_split' && (
              <div style={{ marginTop: 16 }}>
                <Input
                  label="SHOP'S SHARE OF PROFIT (%)"
                  type="number"
                  placeholder="50"
                  value={excessSplitPct}
                  onChange={e => setExcessSplitPct(e.target.value)} />
                <p style={{ fontSize: 11, color: '#9CA3AF', marginTop: 6, lineHeight: 1.5 }}>
                  Anything above the consignor's cost is split: shop keeps {splitPctNum}%, consignor gets {Math.max(0, 100 - splitPctNum)}%.
                </p>
              </div>
            )}

            {/* Live Calculation */}
            {agreedNum > 0 && (commissionType === 'consignor_fixed' || commissionType === 'cost_split' || rateNum > 0) && (
              <div className="rounded font-mono" style={{
                marginTop: 16, padding: 16, background: '#F2F7FA',
                border: '1px solid #E5E9EE', fontSize: 13,
              }}>
                <div style={{ marginBottom: 4, color: '#6B7280', fontSize: 11, letterSpacing: '0.04em' }}>
                  {commissionType === 'cost_split' ? 'IF SOLD AT COST (BREAKEVEN)' : 'IF SOLD AT AGREED PRICE'}
                </div>
                <div className="flex justify-between" style={{ marginTop: 10 }}>
                  <span style={{ color: '#6B7280' }}>
                    {commissionType === 'percent'
                      ? `Commission (${fmtPct(rateNum)}%)`
                      : commissionType === 'cost_split'
                      ? `Our share (no profit yet)`
                      : 'Our margin (excess)'}
                  </span>
                  <span style={{ color: '#0F0F10' }}><Bhd v={commission}/> BHD</span>
                </div>
                <div className="flex justify-between" style={{ marginTop: 8 }}>
                  <span style={{ color: '#6B7280' }}>Payout to Consignor</span>
                  <span style={{ color: '#7EAA6E' }}><Bhd v={payout}/> BHD</span>
                </div>
                {commissionType === 'cost_split' && agreedNum > 0 && (() => {
                  // Beispiel: 50% drueber Cost, damit der User sieht wie's bei
                  // realem Profit aussieht. Skaliert mit dem Cost.
                  const sampleSale = agreedNum * 1.5;
                  const sampleProfit = sampleSale - agreedNum;
                  const shopShare = sampleProfit * (splitPctNum / 100);
                  const consignorShare = agreedNum + sampleProfit * ((100 - splitPctNum) / 100);
                  return (
                    <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px dashed #D5D9DE' }}>
                      <div style={{ color: '#6B7280', fontSize: 11, letterSpacing: '0.04em', marginBottom: 6 }}>
                        EXAMPLE: SOLD AT <Bhd v={sampleSale}/> BHD (cost +50%)
                      </div>
                      <div className="flex justify-between" style={{ marginTop: 4 }}>
                        <span style={{ color: '#6B7280' }}>Profit above cost</span>
                        <span style={{ color: '#0F0F10' }}><Bhd v={sampleProfit}/> BHD</span>
                      </div>
                      <div className="flex justify-between" style={{ marginTop: 4 }}>
                        <span style={{ color: '#6B7280' }}>→ Shop ({splitPctNum}%)</span>
                        <span style={{ color: '#0F0F10' }}><Bhd v={shopShare}/> BHD</span>
                      </div>
                      <div className="flex justify-between" style={{ marginTop: 4 }}>
                        <span style={{ color: '#6B7280' }}>→ Consignor</span>
                        <span style={{ color: '#7EAA6E' }}><Bhd v={consignorShare}/> BHD</span>
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>

          {/* Expiry & Notes */}
          {/* BUSINESS-DATE — der Tag der Vereinbarung ist wählbar (nachträglich erfasste Kommission); vorbelegt mit heute. */}
          <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }} data-consignment-agreement-date>
            <Input label="AGREEMENT DATE" type="date" value={agreementDate} max={latestBusinessDate()}
              onChange={e => setAgreementDate(e.target.value || todayIso())} />
            <span style={{ fontSize: 11, color: '#6B7280', alignSelf: 'end', paddingBottom: 10 }}>Today by default — change it when the item was taken in earlier.</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            <Input label="EXPIRY DATE" type="date"
              value={form.expiryDate}
              onChange={e => setForm({ ...form, expiryDate: e.target.value })} />
            <StaffSelect value={form.staffId} onChange={(id) => setForm({ ...form, staffId: id })}
              helper="Who took the item in (optional)." />
          </div>
          <div>
            <span className="text-overline" style={{ marginBottom: 6 }}>NOTES</span>
            <textarea
              placeholder="Any special terms or notes..."
              value={form.notes}
              onChange={e => setForm({ ...form, notes: e.target.value })}
              className="w-full outline-none transition-colors duration-300"
              style={{
                marginTop: 6, background: 'transparent',
                borderBottom: '1px solid #D5D9DE', border: 'none',
                borderBottomWidth: 1, borderBottomStyle: 'solid', borderBottomColor: '#D5D9DE',
                padding: '10px 0', fontSize: 14, color: '#0F0F10',
                resize: 'vertical', minHeight: 60,
              }}
              onFocus={e => (e.currentTarget.style.borderBottomColor = '#0F0F10')}
              onBlur={e => (e.currentTarget.style.borderBottomColor = '#D5D9DE')}
            />
          </div>

          <DuplicateHintLine matches={duplicateHints} onOpen={() => { setDuplicateCompare(true); setDuplicateMatches(duplicateHints); }} />
          <div className="flex justify-end gap-3" style={{ marginTop: 8, paddingTop: 16, borderTop: '1px solid #E5E9EE' }}>
            <WriteError text={w.fehler} />
            <Button variant="ghost" onClick={() => setShowNew(false)}>Cancel</Button>
            <Button variant="primary" onClick={handleCreate}
              data-cn-create
              disabled={!form.consignorId || !productForm.categoryId || createBusy || w.busy}
            >{createBusy ? 'Saving…' : 'Create Consignment'}</Button>
          </div>
        </div>
      </Modal>

      <QuickCustomerModal
        open={showQuickCustomer}
        onClose={() => setShowQuickCustomer(false)}
        onCreated={(id) => { loadCustomers(); setForm(f => ({ ...f, consignorId: id })); }}
      />

      {/* ── Record Sale (Plan 2026-05) — CONSIGNMENT MULTI-SALE: ein oder mehrere Artikel, eine Rechnung ── */}
      <ConsignmentSaleDialog
        open={saleIds !== null}
        consignmentIds={saleIds ?? []}
        onClose={() => setSaleIds(null)}
        onSold={() => { loadConsignments(); setSelected(new Set()); }}
      />

      <PrintItemsFilterModal
        open={showPrintAll}
        onClose={() => setShowPrintAll(false)}
        kind="consignment"
        scope="all"
        contextLabel={`${consignorAggregates.length} consignor${consignorAggregates.length === 1 ? '' : 's'}`}
        onConfirm={(filter: ItemListFilter) => {
          const involvedConsignorIds = new Set(consignments.map(c => c.consignorId));
          const consignors = customers.filter(c => involvedConsignorIds.has(c.id));
          runConsignmentPrint({
            filter,
            scope: 'aggregate',
            consignors,
            consignments,
            products,
            categories,
          });
        }}
      />

      {/* ── Mark Paid Out Modal ── */}
      <Modal open={!!paidModal} onClose={() => setPaidModal(null)} title="Pay Out Consignor" width={440}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {paidModal && (() => {
            const con = consignments.find(c => c.id === paidModal);
            if (!con) return null;
            const cust = getCustomer(con.consignorId);
            return (
              <div className="rounded font-mono" style={{
                padding: 14, background: '#F2F7FA', border: '1px solid #E5E9EE', fontSize: 13,
              }}>
                <div className="flex justify-between" style={{ marginBottom: 8 }}>
                  <span style={{ color: '#6B7280' }}>Consignor</span>
                  <span style={{ color: '#0F0F10' }}>{cust ? customerFullName(cust) : '\u2014'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: '#6B7280' }}>Payout Amount</span>
                  <span style={{ color: '#7EAA6E' }}><Bhd v={con.payoutAmount || 0}/> BHD</span>
                </div>
              </div>
            );
          })()}
          <div>
            <span className="text-overline" style={{ marginBottom: 8 }}>PAYMENT METHOD</span>
            <div className="flex gap-2" style={{ marginTop: 8 }}>
              {CONSIGNMENT_PAYOUT_METHODS.map(m => (
                <button key={m} onClick={() => setPaidMethod(m)}
                  className="cursor-pointer rounded transition-all duration-200"
                  style={{
                    padding: '7px 14px', fontSize: 12,
                    border: `1px solid ${paidMethod === m ? '#0F0F10' : '#D5D9DE'}`,
                    color: paidMethod === m ? '#0F0F10' : '#6B7280',
                    background: paidMethod === m ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{m === 'bank_transfer' ? 'Bank Transfer' : m === 'cash' ? 'Cash' : m === 'card' ? 'Card' : 'Benefit'}</button>
              ))}
            </div>
          </div>
          <Input label="REFERENCE" placeholder="Optional reference..."
            value={paidRef}
            onChange={e => setPaidRef(e.target.value)} />
          <WriteError text={w.fehler} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 16, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setPaidModal(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleMarkPaid()} disabled={w.busy} data-consignment-payout>Confirm Payout</Button>
          </div>
        </div>
      </Modal>

      <DuplicateWarningModal
        open={duplicateMatches.length > 0}
        matches={duplicateMatches}
        compareOnly={duplicateCompare}
        candidate={productForm}
        onCancel={() => { lastDismissedFp.current = consignFp; if (!duplicateCompare) confirmedDupKey.current = pendingDupKey.current; setDuplicateCompare(false); setDuplicateMatches([]); }}
        onCreateAnyway={() => { confirmedDupKey.current = pendingDupKey.current; void doCreate(); }}
        onPickExisting={(id) => { setDuplicateMatches([]); setShowNew(false); navigate(`/collection/${id}`); }}
        onCopyDetails={(id) => {
          const src = products.find(p => p.id === id);
          if (!src) return;
          const srcAttrs = copiedAttributes(src);
          setProductForm(f => ({
            ...f,
            brand: src.brand,
            name: src.name,
            categoryId: src.categoryId,
            condition: src.condition,
            taxScheme: src.taxScheme,
            plannedSalePrice: src.plannedSalePrice,
            minSalePrice: src.minSalePrice,
            maxSalePrice: src.maxSalePrice,
            scopeOfDelivery: [...(src.scopeOfDelivery || [])],
            notes: src.notes,
            images: (f.images && f.images.length > 0) ? f.images : [...(src.images || [])],
            attributes: { ...(f.attributes || {}), ...srcAttrs } as typeof f.attributes,
          }));
          setSelectedCat(categories.find(c => c.id === src.categoryId) || null);
          // Der Merker gilt dem Zustand, den das Formular JETZT bekommt — nicht dem von vorher.
          // Sonst laeuft die Pruefung sofort wieder an und findet genau den Artikel, von dem
          // gerade kopiert wurde.
          lastDismissedFp.current = fingerprintAfterCopy(productForm, src);
          setDuplicateMatches([]);
        }}
      />
    </PageLayout>
  );
}
