import { ChangePaymentMethod } from '@/components/payments/ChangePaymentMethod';
import { useEffect, useMemo, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, Edit3, Trash2, Save, ClipboardCheck, ExternalLink, Download, MessageCircle, FileText, RotateCcw } from 'lucide-react';
import { useGoBack } from '@/hooks/useGoBack';
import { useReturnToList } from '@/hooks/useListNav';
import { shouldAdoptRecord, editBaselineRevision } from '@/core/data/form-sync';
import { loadRepairPhotos, revokeRepairPhotos, type RepairPhotoView } from '@/core/repairs/repair-photo-view';
import { Button } from '@/components/ui/Button';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { Card } from '@/components/ui/Card';
import { Bhd } from '@/components/ui/Bhd';
import { StatusDot } from '@/components/ui/StatusDot';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { NumberTypeDialog } from '@/components/ui/NumberTypeDialog';
import { MessagePreviewModal } from '@/components/ai/MessagePreviewModal';
import { useRepairStore, computeRepairTotalCost } from '@/stores/repairStore';
import { useGoldStore } from '@/stores/goldStore';
import { SettleGoldModal, type SettleGoldMode } from '@/components/repairs/SettleGoldModal';
import type { GoldPayable, CustomerGoldCredit } from '@/core/models/types';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useSupplierStore } from '@/stores/supplierStore';
import { useExpenseStore } from '@/stores/expenseStore';
import { computeExpenseSettlement } from '@/core/finance/expenseSettlement';
import { useEmployeeStore } from '@/stores/employeeStore';
import { downloadPdf } from '@/core/pdf/pdf-generator';
import { useProductStore } from '@/stores/productStore';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { formatProductMultiLine } from '@/core/utils/product-format';
import { usePermission } from '@/hooks/usePermission';
import { useSharedWrites, nichtAmClient, fehlertext } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import type { Repair, RepairLine, RepairStatus, RepairTaxScheme } from '@/core/models/types';
import {
  REPAIR_CUSTOMER_PAID_FROM, REPAIR_INTERNAL_PAID_FROM, REPAIR_TAX_SCHEMES,
} from '@/core/models/types';
import { REPAIR_FIELDS, type RepairFieldDef } from '@/core/models/repair-fields';
import { AddMaterialModal } from '@/components/work-orders/AddMaterialModal';
import { PayExpenseModal } from '@/components/expenses/PayExpenseModal';
import { ImageUpload } from '@/components/ui/ImageUpload';
import { ImageLightbox } from '@/components/ui/ImageLightbox';
import { CARD_BRANDS } from '@/core/finance/card-fees';
import { deleteRepairOnPrimary } from '@/core/data/store-actions-on-primary';
// CENTRAL-UI-PARITY R5C — „Save" und „Create Invoice": dieselben Regeln wie der Fernbefehl
// (repair-rules), am Primary in EINER Klammer (repair-house).
import {
  REPAIR_MAX_PHOTOS, canInvoiceRepair, repairEditBody, repairEditHasChanges, repairInvoiceBody,
  repairPhotoPlan, repairPhotosChanged, type RepairPhotoSlot,
} from '@/core/repairs/repair-rules';
import {
  addRepairLineOnPrimary, cancelRepairLineOnPrimary, changeRepairCustomerOnPrimary, invoiceRepairsOnPrimary, updateRepairOnPrimary,
  updateRepairStatusOnPrimary, changeRepairLineCostDateOnPrimary,
} from '@/core/repairs/repair-house';
import { defaultRepairCostDay, repairCostDatePrompt, repairReceivedDay } from '@/core/repairs/repair-cost-date';
import { bahrainTodayIso, paymentDateIssue } from '@/core/utils/payment-date';
import { stageRecordDataUrls, StagingUploadError } from '@/core/bridge/client-staging-upload';
import {
  nextRepairStatus, repairStatusActionLabel, repairStatusFlow, repairStatusTargets, repairTransitionFacts,
} from '@/core/repairs/repair-status-flow';
import { repairInvoiceDateSuggestion } from '@/core/repairs/repair-rules';
import { latestBusinessDate } from '@/core/utils/business-date';
import { RepairStatusDialog, type RepairStatusStep } from '@/components/repairs/RepairStatusDialog';
import { pickupKeptInvoiceRefused, saveRepairInvoice } from '@/components/repairs/repair-status-save';
import { goldUsageLine } from '@/core/gold/gold-usage-view';
import {
  isOwnWorkLine, ownWorkDescription, materialDescription, showsInternalCostRow,
  OWN_WORK_KIND, OWN_WORK_SOURCE,
  IN_HOUSE_COST_HINT, IN_HOUSE_ESTIMATE_HINT, IN_HOUSE_LINE_SUBTITLE, IN_HOUSE_LINE_NOTE,
  IN_HOUSE_COST_PLACEHOLDER, repairCostLabels,
} from '@/core/repairs/repair-line-view';
import { hasSelectableWorkshop, NO_WORKSHOP_HINT, workshopOptions } from '@/core/repairs/repair-workshop-choice';
import { isRepairWorkLine, repairCostView, repairEstimateRole, repairWorkSource } from '@/core/repairs/repair-work-source';
import { RepairQuickEditModal } from '@/components/repairs/RepairQuickEditModal';
import { repairHeaderCostState, repairHeaderFeeKept } from '@/core/repairs/repair-cost';
import {
  EMPTY_WORK_LINE, RepairTypeConflictNote, RepairWorkLineForm, RepairWorkSourceBadge, repairWorkSourceText, type WorkLineDraft, type WorkLineValues,
} from '@/components/repairs/RepairWorkParts';
import { useSharedRead } from '@/core/data/shared-read';
import { creditPaidFor } from '@/core/data/domain-reads';
// CENTRAL-UI-PARITY R6D — „Add Gold Usage" und „Add Material": dieselbe Hausfolge wie der Fernbefehl.
import {
  addRepairMaterialOnPrimary, materialRowsFromModal, recordRepairGoldUsageOnPrimary, repairGoldUsageBody,
  repairMaterialBody, type RepairGoldUsageRequest, type RepairMaterialRequest,
} from '@/core/gold/gold-house';
import { KARAT_PURITY } from '@/core/gold/purity';
import type { MaterialLineInput } from '@/components/work-orders/AddMaterialModal';
import { productDisplayName, brandModelHidden } from '@/core/products/display-name';
import { repairItemDisplayName } from '@/core/products/display-name';
import { StonesEditor } from '@/components/products/StonesEditor';
import { readStones, stonesApply } from '@/core/products/stones';
import { customerFullName } from '@/core/customers/customer-name';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

// Plan §Repair §6: RECEIVED → IN_PROGRESS → (SENT_TO_WORKSHOP if external) → READY → DELIVERED.
// Flow extended um SENT_TO_WORKSHOP wenn external; sonst direkt ready.
// v0.7.6 — Explizite In-house-Option als erster Eintrag jeder Werkstatt-Auswahl (Sentinel → beim Speichern undefined).
const IN_HOUSE_OPTION = { id: '__INHOUSE__', label: '🏠 In-house / Own work', subtitle: IN_HOUSE_LINE_SUBTITLE, meta: '' };
// REPAIR-REDESIGN — „keine Werkstatt eingeplant" in der Auswahl der geplanten Werkstatt.
const KEIN_PLAN = { id: '__NONE__', label: '— None planned', subtitle: 'No workshop planned for this repair', meta: '' };

// v0.7.6 — Kind-Icons fuer COSTS / MATERIALS, parallel zu OrderDetail.
const COST_KIND_META: Record<string, { icon: string; label: string }> = {
  labor:   { icon: '🔨', label: 'Labor' },
  diamond: { icon: '💎', label: 'Diamond' },
  stone:   { icon: '🔮', label: 'Stone' },
  gold:    { icon: '🥇', label: 'Gold' },
  service: { icon: '🛠', label: 'Service' },
  polishing: { icon: '✨', label: 'Polishing' },
  spare_part: { icon: '⚙️', label: 'Spare Part' },
  gold_work: { icon: '🥇', label: 'Gold Work' },
  stone_setting: { icon: '💎', label: 'Stone Setting' },
  engraving: { icon: '🖋', label: 'Engraving' },
  plating: { icon: '✨', label: 'Plating' },
  other: { icon: '🔧', label: 'Other' },
};

// CENTRAL-C3H — OWN-scope endet bei 'ready'. Die Ableitung steht jetzt in
// `core/repairs/repair-status-flow` und wird von dieser Seite, der Liste UND dem
// Fernauftrag benutzt — vorher gab es hier und in der Liste zwei verschiedene.
const getStatusFlow = repairStatusFlow;

const STATUS_LABELS: Record<string, string> = {
  received: 'Received',
  diagnosed: 'Diagnosed',
  in_progress: 'In Progress',
  sent_to_workshop: 'Sent to Workshop',
  ready: 'Ready for Pickup',
  picked_up: 'Picked Up',
  cancelled: 'Cancelled',
  returned: 'Returned',
  RECEIVED: 'Received',
  IN_PROGRESS: 'In Progress',
  SENT_TO_WORKSHOP: 'Sent to Workshop',
  READY: 'Ready for Pickup',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

const getNextStatus = nextRepairStatus;

export function RepairDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const goBack = useGoBack('/repairs');
  // LIST NAVIGATION UX (v0.8.98) — nach dem Löschen: kam man direkt aus der Liste, zurück dorthin (Suche, Filter,
  // Position); sonst frisch zur Liste wie bisher.
  const returnToList = useReturnToList('/repairs');
  const {
    repairs, loadRepairs,
    repairLines, loadRepairLines, getRepairLines,
  } = useRepairStore();
  // v0.4.3 — KEIN useGoldStore() ohne Selector: das ganze Store-Objekt aendert
  // bei jeder Mutation seine Referenz. Als useEffect-Dependency + goldStore.loadAll()
  // im Effect → Endlos-Loop (RepairDetail fror beim Oeffnen ein). Stabile
  // Selektoren: Actions sind referenz-stabil, State-Arrays aendern nur bei echten
  // Gold-Daten-Aenderungen.
  const goldLoadAll = useGoldStore(s => s.loadAll);
  const goldPayables = useGoldStore(s => s.goldPayables);
  const customerGoldCredits = useGoldStore(s => s.customerGoldCredits);
  const goldUsageAll = useGoldStore(s => s.repairGoldUsage);
  const { invoices, loadInvoices } = useInvoiceStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { products, loadProducts, categories, loadCategories } = useProductStore();
  const { suppliers, loadSuppliers } = useSupplierStore();
  const { expenses, loadExpenses } = useExpenseStore();
  const { employees, loadEmployees } = useEmployeeStore();
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Partial<Repair>>({});
  // HOTFIX F2 — „Change customer": Ziel-Kunde, Pflicht-Grund und die Fassung beim Öffnen.
  const [kundeWechsel, setKundeWechsel] = useState<{ customerId: string; reason: string; revision: number | null } | null>(null);
  // 2026-05-16 — Number-Type-Dialog vor Repair→Invoice Convert.
  const [numberDialogOpen, setNumberDialogOpen] = useState(false);
  // v0.7.6 — Tax-Scheme Picker vor Convert. User soll vor Invoice-Erstellung
  // ZERO ↔ VAT_10 wechseln koennen ohne erst den Repair zu editieren.
  const [taxSchemeDialog, setTaxSchemeDialog] = useState(false);
  const [pendingTaxScheme, setPendingTaxScheme] = useState<RepairTaxScheme>('ZERO');
  // REPAIR-PICKUP-DATE — der Rechnungstag im Steuerdialog: vorgeschlagen der Abholtag (abgeholt), sonst heute.
  const [rechnungsDatum, setRechnungsDatum] = useState('');
  // REPAIR-WORKFLOW — die Rückfrage zu „Picked Up" (Abholtag) bzw. „Reopen" (zurückgegeben).
  const [statusFrage, setStatusFrage] = useState<RepairStatus | 'REOPEN' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showMessage, setShowMessage] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  // v0.4.4 — Lightbox: Klick auf ein Item-Foto zeigt die Vergroesserung im Popup.
  // v0.7.19 — auf shared ImageLightbox umgestellt (Galerie-Navigation, ESC).
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  // Das große Artikelbild oben links: welches Foto gezeigt wird (die übrigen als Vorschau darunter).
  const [hauptFoto, setHauptFoto] = useState(0);
  const perm = usePermission();

  useEffect(() => {
    loadRepairs(); loadCustomers(); loadProducts(); loadCategories();
    loadInvoices(); loadSuppliers(); loadExpenses(); loadEmployees();
    loadRepairLines();
    goldLoadAll();
  }, [loadRepairs, loadCustomers, loadProducts, loadCategories, loadInvoices,
      loadSuppliers, loadExpenses, loadEmployees, loadRepairLines, goldLoadAll]);

  // v0.7.6 — Explizite In-house-Option als ersten Eintrag, damit User nicht
  // versehentlich "leer" laesst und still als own-work bucht wird. Sentinel-
  // ID '__INHOUSE__' wird beim Save zu undefined (= null in DB) uebersetzt.
  // CENTRAL-UI-PARITY R4A — Guthaben je Ausgabe aus der gemeinsamen Kernauskunft.
  const guthaben = useSharedRead('expenses.credit_paid.get', {}, creditPaidFor, { byExpense: {} }, []);
  // REPAIR-WORKSHOP-FILTER — gewählt werden nur aktive, als Werkstatt markierte Lieferanten (Material bleibt bei allen
  // aktiven, `AddMaterialModal`). Was diese Reparatur schon trägt, bleibt in der Auswahl — benannt, nie verschwunden.
  const keineWerkstatt = !hasSelectableWorkshop(suppliers);

  const repair = useMemo(() => repairs.find(r => r.id === id), [repairs, id]);
  // v0.8.123 — eine gebuchte Kundenzahlung (ohne Rechnung): ihr Weg ändert sich nur über „Change method".
  const zahlungGebucht = !!(repair?.customerPaymentLedgerId && !repair?.invoiceId);
  // CENTRAL-UI-PARITY R4C.2 — dieselbe Maske, zwei Anschluesse hinter jeder Handlung.
  const w = useSharedWrites();
  /** R4C.2 — den Status weiterschalten. Bestandswirksam und fassungsbasiert. */
  async function statusSetzen(status: RepairStatus, pickedUpDate?: string): Promise<number | null> {
    if (!id || !repair) return null;
    const fassung = fassungOderNichts('changing the repair status');
    if (fassung === null) return null;
    // POST-PARITY PP-13 — am Primary in EINER Klammer (Forderung, Kapitalisierung, Status); seit v0.8.94 auch dort
    // gegen die gesehene Fassung und nur als zulässiger Schritt (`repairStatusTargets`), wie fern — bei „picked_up"
    // mit dem tatsächlichen Abholtag. Gibt die Fassung NACH dem Schritt zurück (für die Rechnung gleich danach).
    const r = await w.save('repairs.update_status', {
      local: async () => {
        await updateRepairStatusOnPrimary(id, status, {
          ...(fassung ? { expectedRevision: fassung } : {}), ...(pickedUpDate ? { pickedUpDate } : {}),
        });
        return { revision: useRepairStore.getState().getRepair(id)?.revision ?? 0 } as Record<string, unknown>;
      },
      remote: () => ({ repairId: id, status, expectedRevision: fassung, ...(pickedUpDate ? { pickedUpDate } : {}) }),
    });
    loadRepairs(); loadRepairLines();
    return r.kind === 'ok' ? Number((r.value as { revision?: unknown }).revision) || 0 : null;
  }

  /** „Picked Up" (Abholtag, auf Wunsch gleich die Rechnung) und „Reopen" — aus dem gemeinsamen Statusfenster. */
  async function statusFrageBestaetigen(step: RepairStatusStep) {
    if (!id || !repair) return;
    const neu = await statusSetzen(step.status, step.pickedUpDate);
    if (neu === null) return;
    if (step.invoice) {
      const inv = await saveRepairInvoice(w, [{ id, revision: neu || repair.revision }],
        { taxScheme: step.invoice.taxScheme, invoiceDate: step.pickedUpDate });
      loadRepairs(); loadInvoices();
      setStatusFrage(null);
      // Die Abholung steht (mit ihrem tatsächlichen Tag); nur die Rechnung auf diesen Tag ist abgewiesen — sagen, was gilt.
      if ('error' in inv) { w.clear(); alert(pickupKeptInvoiceRefused(step.pickedUpDate, inv.error)); return; }
      navigate(`/invoices/${inv.invoiceId}`);
      return;
    }
    setStatusFrage(null);
  }

  /** R4C.2 — eine Kostenzeile stornieren. */
  async function zeileStornieren(lineId: string) {
    if (!id) return;
    const fassung = fassungOderNichts('cancelling a repair line');
    if (fassung === null) return;
    if (!await w.ok('repairs.cancel_line', {
      local: async () => { await cancelRepairLineOnPrimary(lineId); return {}; },
      remote: () => ({ repairId: id, lineId, expectedRevision: fassung }),
    })) return;
    loadRepairs(); loadRepairLines();
  }
  /** Die gesehene Fassung dieser Reparatur — ohne sie schickt der Client gar nicht erst. */
  function fassungOderNichts(was: string): number | null {
    const rev = repair?.revision;
    if (w.remote && !rev) { alert(fehlertext(nichtAmClient(was + ' (no revision loaded)'))); return null; }
    return rev ?? 0;
  }
  // v0.8.129 — Cancel beim Bearbeiten lädt die gespeicherten Fotos neu: ein Zuschnitt/Ersetzen ohne Save verschwindet.
  const [fotoStand, setFotoStand] = useState(0);
  // Die Bytes holt die Maske ueber den geprueften Weg — und gibt sie beim Verlassen wieder frei.
  useEffect(() => {
    if (!id) return;
    let lebt = true;
    let geladen: RepairPhotoView[] = [];
    setFotoFehler('');
    loadRepairPhotos(id, repair?.images ?? [])
      .then((v) => {
        geladen = v;
        if (!lebt) { revokeRepairPhotos(v); return; }
        setFotos(v);
        setForm((f) => ({ ...f, images: v.map((x) => x.mediaId || x.url) }));
      })
      .catch((e) => { if (lebt) setFotoFehler(`The photos could not be loaded (${String((e as Error).message)}).`); });
    return () => { lebt = false; revokeRepairPhotos(geladen); setFotos([]); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, repair?.revision, fotoStand]);

  const customer = useMemo(() => repair ? customers.find(c => c.id === repair.customerId) : null, [repair, customers]);
  const product = useMemo(() => repair?.productId ? products.find(p => p.id === repair.productId) : null, [repair, products]);

  // Live payment status from the linked expense — derived from expenseStore so it
  // re-renders automatically when recordExpensePayment() updates the store.
  // R6D — das Guthaben je Ausgabe gehört zu den Abhängigkeiten (vorher fehlte es: kam die Auskunft
  // später an, blieb der Chip auf dem alten Stand).
  const creditByExpense = guthaben.byExpense;
  const workshopExpensePaid = useMemo(() => {
    if (!id || !repair) return false;
    const fee = repair.repairType === 'hybrid'
      ? (repair.estimatedCost || 0)
      : repair.repairType === 'external'
      ? (repair.estimatedCost || repair.internalCost || 0)
      : 0;
    if (fee <= 0) return false;
    const linked = expenses.find(e => e.relatedModule === 'repair' && e.relatedEntityId === id);
    if (!linked) return !!repair.internalPaidFrom;
    // Settlement-SSOT: cash + credit. Eine credit-beglichene Workshop-Expense gilt als bezahlt.
    const settlement = computeExpenseSettlement(linked.amount, linked.paidAmount || 0, creditByExpense[linked.id] || 0, linked.status);
    return settlement.status === 'PAID';
  }, [id, repair, expenses, creditByExpense]);

  // Die Formularkopie folgt der geladenen Reparatur — beim Rendern angeglichen statt per Effekt
  // (dieselbe Wirkung, ohne zweiten Renderdurchlauf).
  //
  // ABER NICHT, solange jemand tippt: `loadRepairs()` gibt bei JEDEM Neuladen frische Objekte
  // zurueck — nach einer Arbeitszeile, nach einem Status, und auch wenn der Abgleich eine fremde
  // Aenderung einspielt (sync-service: reload der Reparaturen). Die Kopie wurde dann still
  // ueberschrieben und die ungespeicherte Eingabe war weg; ein anschliessendes "Save" schrieb den
  // alten Stand zurueck, ohne dass es jemand merkte. Dass der Stand sich inzwischen geaendert haben
  // koennte, faengt die Fassung ab (`expectedRevision` → RECORD_CHANGED) — nicht ein heimliches
  // Zuruecksetzen der Maske. Dieselbe Regel gilt am Telefon.
  // MEDIA-REPAIR — die Galerie ist eine Liste von REFERENZEN. `fotos` ist, was angezeigt wird
  // (Objekt-URLs), `form.images` das Modell: eine Medienkennung heisst „behalten", eine Daten-URL
  // ist eine neue Aufnahme. Beide Listen liegen in derselben Reihenfolge nebeneinander.
  const [fotos, setFotos] = useState<RepairPhotoView[]>([]);
  const [fotoFehler, setFotoFehler] = useState('');
  const [formVon, setFormVon] = useState<Repair | undefined>(undefined);
  if (shouldAdoptRecord(repair, formVon, editing)) {
    setFormVon(repair);
    setForm({ ...repair });
  }

  // Plan repair-multi-supplier — State fuer Add-Line + Add-Gold + Settle-Modal
  const [showAddLineModal, setShowAddLineModal] = useState(false);
  const [quickEditOpen, setQuickEditOpen] = useState(false);
  // REPAIR-REDESIGN — dieselbe Arbeitszeilen-Maske wie Quick Edit (Quelle, Werkstatt, Arbeitsart, Kosten).
  const [newLineForm, setNewLineForm] = useState<WorkLineDraft>(EMPTY_WORK_LINE);

  const [showAddGoldModal, setShowAddGoldModal] = useState(false);
  const [newGoldForm, setNewGoldForm] = useState<{
    source: 'workshop' | 'customer'; supplierId: string;
    receivedG: string; usedG: string; karat: string;
    settlementType: 'return_gold' | 'pay_money';
    leftoverDest: 'return' | 'credit' | 'shop_keep';
  }>({
    source: 'workshop', supplierId: '', receivedG: '', usedG: '', karat: '21K',
    settlementType: 'return_gold', leftoverDest: 'return',
  });
  const werkstattFeldOptionen = useMemo(() => [
    IN_HOUSE_OPTION, ...workshopOptions(suppliers, [form.workshopSupplierId, repair?.workshopSupplierId]),
  ], [suppliers, form.workshopSupplierId, repair?.workshopSupplierId]);
  const geplantOptionen = useMemo(() => [
    KEIN_PLAN, ...workshopOptions(suppliers, [form.plannedWorkshopSupplierId, repair?.plannedWorkshopSupplierId]),
  ], [suppliers, form.plannedWorkshopSupplierId, repair?.plannedWorkshopSupplierId]);
  // R6D — Workshop-Gold ist eine Schuld bei einem ECHTEN Lieferanten: kein „In-house".
  const goldWerkstattOptionen = useMemo(() => workshopOptions(suppliers, [newGoldForm.supplierId]), [suppliers, newGoldForm.supplierId]);
  // v0.2.1 — Material-Modal fuer Diamond/Stone/Gold-Piece im Repair
  const [showAddMaterialModal, setShowAddMaterialModal] = useState(false);
  // v0.7.7 — Pay-Modal fuer A/P-Chip-Klick. Klick auf "Unpaid"/"Partial" oeffnet
  // PayExpenseModal in-place (statt zum Supplier zu navigieren). User behaelt
  // Repair-Kontext, recordExpensePayment triggert Cross-Store-Reload, sodass
  // Chip nach Submit live auf "✓ Paid" flippt.
  const [payExpenseId, setPayExpenseId] = useState<string | null>(null);
  // Owner 12.11.2026 — Kostendatum: Material (für alle Positionen) und „Edit cost date" (mit Pflichtgrund).
  const [materialCostDate, setMaterialCostDate] = useState('');
  const [kostenDatumEdit, setKostenDatumEdit] = useState<{ lineId: string; label: string; current: string } | null>(null);
  const [kostenDatumNeu, setKostenDatumNeu] = useState('');
  const [kostenDatumGrund, setKostenDatumGrund] = useState('');

  const [settleModal, setSettleModal] = useState<{
    open: boolean; mode: SettleGoldMode; payable?: GoldPayable; credit?: CustomerGoldCredit;
  }>({ open: false, mode: 'settle_supplier_return' });

  // Lines + Gold-Buckets fuer diesen Repair
  const thisRepairLines = useMemo(
    () => id ? getRepairLines(id) : [],
    // repairLines als Dep, damit Re-Renders bei Mutationen greifen
    [id, repairLines, getRepairLines], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const linesTotalCost = useMemo(
    () => thisRepairLines.filter(l => l.status === 'OPEN').reduce((s, l) => s + l.costAmount, 0),
    [thisRepairLines],
  );
  const repairGoldPayables = useMemo(
    () => id ? goldPayables.filter(gp => gp.sourceRepairId === id) : [],
    [id, goldPayables],
  );
  // PRE-G5 — der Fachverlauf dieser Reparatur. Er bucht nichts; er zeigt, was passiert ist.
  const repairGoldUsage = useMemo(
    () => (id ? goldUsageAll.filter(h => h.repairId === id) : []),
    [id, goldUsageAll],
  );
  const repairCustomerGoldCredits = useMemo(
    () => id ? customerGoldCredits.filter(gc => gc.sourceRepairId === id) : [],
    [id, customerGoldCredits],
  );

  if (!repair) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ height: '100vh', background: '#FFFFFF' }}>
        <p style={{ color: '#6B7280' }}>Repair not found</p>
      </div>
    );
  }

  async function handleAddLine(v: WorkLineValues) {
    if (!id || !repair) return;
    // R4C.4 — beide Seiten lesen dieselbe Arbeitsart-Liste. REPAIR-REDESIGN — die Quelle (eigene Arbeit / Werkstatt) und
    // die Kostenregel (eigene Arbeit ab 0.000, Werkstatt über 0) kommen aus der gemeinsamen Maske (`RepairWorkLineForm`).
    const fassung = fassungOderNichts('adding a repair line');
    if (fassung === null) return;
    // Owner 12.11.2026 — das Kostendatum reist mit (gewählt oder die angezeigte Vorgabe, der Annahmetag). Ohne Vorgabe hat
    // die Maske schon um einen Tag gebeten; ohne Tag lehnt der Primary verständlich ab — nie still „heute".
    const tag = v.costDate || kostenTagVorgabe;
    const mitTag = { ...v, ...(tag ? { costDate: tag } : {}) };
    if (!await w.ok('repairs.add_line', {
      local: async () => {
        await addRepairLineOnPrimary(id, mitTag);
        return {};
      },
      remote: () => ({ repairId: id, expectedRevision: fassung, ...mitTag }),
    })) return;
    loadRepairs(); loadRepairLines();
    setShowAddLineModal(false);
    setNewLineForm(EMPTY_WORK_LINE);
  }

  async function handleAddGold() {
    if (!id || !repair) return;
    const received = parseFloat(newGoldForm.receivedG) || 0;
    const used = parseFloat(newGoldForm.usedG) || 0;
    if (received <= 0) return;
    if (newGoldForm.source === 'workshop' && !newGoldForm.supplierId) return;
    // CENTRAL-UI-PARITY R6D — EINE Handlung: Workshop-Gold → Gramm-Schuld; Kundengold → der Rest
    // geht zurueck, wird Kundenguthaben oder bleibt im Laden. Die Regeln (mehr verbraucht als
    // erhalten ist ein Nein, nur bekannte Karate, echter Lieferant) stehen im Haus.
    const fassung = fassungOderNichts('recording gold usage');
    if (fassung === null) return;
    const req: RepairGoldUsageRequest = newGoldForm.source === 'workshop'
      ? {
          repairId: id, expectedRevision: fassung || undefined, source: 'workshop', karat: newGoldForm.karat,
          receivedGrams: received, supplierId: newGoldForm.supplierId, settlementType: newGoldForm.settlementType,
        }
      : {
          repairId: id, expectedRevision: fassung || undefined, source: 'customer', karat: newGoldForm.karat,
          receivedGrams: received, usedGrams: used, leftover: newGoldForm.leftoverDest,
        };
    if (!await w.ok('repairs.record_gold_usage', {
      local: () => recordRepairGoldUsageOnPrimary(req),
      remote: () => repairGoldUsageBody(req),
    })) return;
    goldLoadAll();

    setShowAddGoldModal(false);
    setNewGoldForm({
      source: 'workshop', supplierId: '', receivedG: '', usedG: '', karat: '21K',
      settlementType: 'return_gold', leftoverDest: 'return',
    });
  }

  // v0.2.1 — Material (Diamond/Stone/Gold-Piece) als Repair-Zeilen. v0.7.6 — Goldschmied-Gold
  // (Gold + Lieferant + Gramm) wird Gramm-Schuld statt BHD-A/P, verknüpft mit seiner Zeile.
  // CENTRAL-UI-PARITY R6D — ALLE Positionen in EINER Buchung (vorher je Position eine eigene, ohne
  // Fehlerbehandlung — ein zweiter Klick nach einem Fehler legte die ersten doppelt an).
  async function handleAddMaterial(data: MaterialLineInput[]): Promise<boolean> {
    if (!id || !repair) return false;
    const fassung = fassungOderNichts('adding repair material');
    if (fassung === null) return false;
    const req: RepairMaterialRequest = {
      repairId: id, expectedRevision: fassung || undefined, rows: materialRowsFromModal(data),
      ...((materialCostDate || kostenTagVorgabe) ? { costDate: materialCostDate || kostenTagVorgabe } : {}),
    };
    if (!await w.ok('repairs.add_material', {
      local: () => addRepairMaterialOnPrimary(req),
      remote: () => repairMaterialBody(req),
    })) return false;
    loadRepairs(); loadRepairLines(); goldLoadAll();
    setMaterialCostDate('');
    return true;
  }

  // Owner 12.11.2026 — „Edit cost date": neuer Tag + kurzer Grund; der Primary bucht um (oder lehnt verständlich ab).
  const kostenDatumFehler = ((): string | null => {
    if (!kostenDatumEdit) return null;
    if (!kostenDatumNeu) return 'Choose the new cost date';
    const issue = paymentDateIssue(kostenDatumNeu, 'The cost date');
    if (issue) return issue;
    if (kostenDatumNeu === kostenDatumEdit.current) return 'This is already the cost date';
    if (kostenDatumGrund.trim().length < 3) return 'Give a short reason';
    return null;
  })();
  async function handleKostenDatum() {
    if (!id || !repair || !kostenDatumEdit || kostenDatumFehler) return;
    const fassung = fassungOderNichts('changing a cost date');
    if (fassung === null) return;
    const { lineId } = kostenDatumEdit;
    const grund = kostenDatumGrund.trim();
    if (!await w.ok('repairs.update_line', {
      local: async () => { await changeRepairLineCostDateOnPrimary(id, lineId, kostenDatumNeu, grund, fassung); return {}; },
      remote: () => ({ repairId: id, lineId, expectedRevision: fassung, costDate: kostenDatumNeu, reason: grund }),
    })) return;
    loadRepairs(); loadRepairLines();
    setKostenDatumEdit(null);
  }

  const nextStatus = getNextStatus(repair.status, repair.repairType, repair.repairScope);
  // Owner 12.11.2026 — die Vorgabe des Kostendatums: der Annahmetag. Vor der Eröffnung (oder ungültig) KEINE Vorgabe — die
  // Masken bitten dann um einen zulässigen Tag (`kostenTagHinweis`), nie still „heute".
  const kostenTagVorgabe = defaultRepairCostDay(repairReceivedDay(repair));
  const kostenTagHinweis = repairCostDatePrompt(repairReceivedDay(repair));
  const darfKostenDatum = perm.canManageRepairs && !repair.invoiceId;
  // REPAIR-REDESIGN — wer arbeitet (aus den Arbeitszeilen, dem Plan, der Art beim Anlegen) und die Kosten getrennt nach
  // Arbeit und Material — dieselbe Summe wie Marge und Rechnung (`repairCostView` = `computeRepairTotalCost`).
  const offeneZeilen = thisRepairLines.filter(l => l.status === 'OPEN');
  const quelle = repairWorkSource(repair, offeneZeilen);
  const kostenSicht = repairCostView(repair, offeneZeilen);
  // Owner 12.11.2026 — trägt die Reparatur Kopfkosten (Altbestand)? Nur dann bietet „Edit" die alten Kopffelder an.
  const kopfAlt = repairHeaderCostState(repair, kostenSicht.linesTotal, { headerFeeKept: repairHeaderFeeKept(repair, offeneZeilen) });
  const lieferantName = (sid: string): string => suppliers.find(s => s.id === sid)?.name || 'Supplier';
  // REPAIR-REOPEN — von „Returned" zurück: dieselbe Regel wie Liste, PC2, Handy und Haus.
  const reopenZiele = repair.status === 'returned' ? repairStatusTargets(repairTransitionFacts(repair, thisRepairLines)) : [];
  // Hybrid-Margin-Fix: bei Hybrid ziehen wir Internal + Workshop ab, sonst nur internalCost
  // (Workshop ist bei external bereits in internalCost gespiegelt).
  // Plan repair-multi-supplier: bei Multi-Line-Repair zaehlt SUM(OPEN lines) als
  // Workshop-Kost (ueberschreibt Legacy-estimatedCost) — linesTotalCost kommt
  // aus dem Store und re-rendert automatisch bei Line-Mutationen.
  const margin = repair.chargeToCustomer != null
    ? repair.chargeToCustomer - computeRepairTotalCost(repair, linesTotalCost, { headerFeeKept: repairHeaderFeeKept(repair, offeneZeilen) })
    : null;

  // Workshop fee owed to supplier (for display in status panel + OWN-scope).
  // Hybrid: external portion is estimatedCost. External: estimatedCost || internalCost fallback.
  const repairExternalFee = (() => {
    if (repair.repairType === 'hybrid') return repair.estimatedCost || 0;
    if (repair.repairType === 'external') return repair.estimatedCost || repair.internalCost || 0;
    return 0;
  })();

  // Plan §Repair §Pickup ↔ Payment (User-Spec): zwei orthogonale Status.
  // Payment wird aus Invoice abgeleitet wenn verlinkt, sonst aus customerPaymentStatus.
  // Pickup ist unabhängig — kein Payment-Gate mehr.
  const linkedInvoice = repair.invoiceId ? invoices.find(i => i.id === repair.invoiceId) : null;
  const charge = repair.chargeToCustomer || 0;
  const paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'FREE' = (() => {
    if (charge <= 0.005) return 'FREE';
    if (linkedInvoice) {
      const paid = linkedInvoice.paidAmount || 0;
      const gross = linkedInvoice.grossAmount || 0;
      if (gross > 0 && paid >= gross - 0.005) return 'PAID';
      if (paid > 0.005) return 'PARTIALLY_PAID';
      return 'UNPAID';
    }
    if (repair.customerPaymentStatus === 'PAID') return 'PAID';
    if (repair.customerPaymentStatus === 'PARTIALLY_PAID') return 'PARTIALLY_PAID';
    return 'UNPAID';
  })();
  const pickupStatus: 'NOT_PICKED_UP' | 'PICKED_UP' = repair.status === 'picked_up' ? 'PICKED_UP' : 'NOT_PICKED_UP';

  // Plan §Repair §Service-Invoice: Service-Item statt Lager-Produkt.
  // Lazy-seeded "Repair Service"-Produkt pro Branch (idempotent). VAT folgt
  // repair.taxScheme (vom New-Repair-Modal gewählt: 0% oder 10%).
  async function handleCreateRepairInvoice() {
    if (!repair || !id || !customer) return;
    if (!repair.chargeToCustomer || repair.chargeToCustomer <= 0) {
      alert('Repair has no charge — no invoice needed. Set Charge to Client first.');
      return;
    }
    if (repair.invoiceId) {
      const existing = invoices.find(i => i.id === repair.invoiceId);
      if (existing) {
        navigate(`/invoices/${existing.id}`);
        return;
      }
    }
    // v0.7.6 — Erst Tax-Scheme-Dialog. Default = aktuelle Repair-taxScheme.
    setPendingTaxScheme(repair.taxScheme === 'ZERO' ? 'ZERO' : 'VAT_10');
    setRechnungsDatum(repairInvoiceDateSuggestion([repair]) ?? '');
    setTaxSchemeDialog(true);
  }

  // v0.7.6 — User bestaetigt Tax-Scheme → weiter zu Number-Type-Dialog.
  function confirmTaxSchemeAndProceed() {
    setTaxSchemeDialog(false);
    setNumberDialogOpen(true);
  }

  async function executeRepairInvoiceCreate(specialMark: boolean) {
    setNumberDialogOpen(false);
    if (!repair || !id || !customer) return;
    // CENTRAL-UI-PARITY R5C — EIN Weg fuer jede Reparaturrechnung. Hier stand eine eigene Kopie
    // (Service-Artikel, Netto/Steuer, Einstand, `createDirectInvoice`, danach Schema und
    // Verknuepfung als zwei weitere Schreibvorgaenge ohne Klammer). Jetzt dieselbe Hausfunktion wie
    // die Liste (`createCombinedRepairInvoice`) mit der Wahl der beiden Dialoge (v0.7.6 Schema, das
    // an der Reparatur gespeichert wird; Nummernart) — am Primary in EINER Transaktion, am zweiten
    // Rechner als EIN Auftrag mit der gesehenen Fassung.
    const fassung = fassungOderNichts('creating the repair invoice');
    if (fassung === null) return;
    const wahl = { taxScheme: pendingTaxScheme, specialMark, ...(rechnungsDatum ? { invoiceDate: rechnungsDatum } : {}) };
    const r = await w.save('repairs.create_invoice', {
      local: () => invoiceRepairsOnPrimary([id], wahl),
      remote: () => repairInvoiceBody([{ id, revision: fassung }], wahl),
    });
    if (r.kind !== 'ok') return;
    loadRepairs(); loadInvoices();
    navigate(`/invoices/${r.value.invoiceId}`);
  }

  async function handleSave() {
    if (!id || !repair) return;
    // v0.7.4 — Workshop optional bei Edit (consistent mit Create). Discovery-Pattern:
    // Workshop kommt evtl. erst spaeter via "Add Work Line". Status-Transition
    // (handleStatusAdvance) warnt freundlich wenn man fortfaehrt ohne Workshop.
    // CENTRAL-UI-PARITY R5C — EIN Schreibsatz fuer beide Rechner (`buildRepairEditPatch`): jedes
    // Feld der Maske, dazu die abgeleiteten eigenen Kosten (C3F FINAL: bei Hybrid kein Rueckfall
    // auf die Werkstattgebuehr), die Marge und die Kartenart (v0.7.26: nur bei Karte, sonst NULL).
    // Am Primary in EINER Klammer — die Umbuchung der Kundenzahlung samt Kartengebuehr
    // eingeschlossen; am zweiten Rechner reist nur der Unterschied samt gesehener Fassung, neue
    // Fotos vorab ueber die Zwischenablage.
    // Die Fassung von BEIM EINTRITT ins Bearbeiten (`formVon`), nicht die des Hintergrund-Neuladens —
    // an beiden Rechnern. Hat sich der Datensatz seitdem geändert: RECORD_CHANGED, nichts gespeichert,
    // der Entwurf bleibt stehen; Cancel übernimmt den aktuellen Stand.
    const fassung = editBaselineRevision(formVon);
    if (fassung === null) { alert(fehlertext(nichtAmClient('saving the repair (no revision loaded)'))); return; }
    let photos: RepairPhotoSlot[] | undefined;
    if (w.remote) {
      if (!repairEditHasChanges(repair, form)) { setEditing(false); return; }
      if (repairPhotosChanged(repair, form)) {
        try {
          photos = await repairPhotoPlan(repair.images ?? [], form.images ?? [], (urls) => stageRecordDataUrls(urls));
        } catch (e) {
          alert(`The photos could not be handed to the main computer (${e instanceof StagingUploadError ? e.code : String(e)}). Nothing was saved — please try again.`);
          return;
        }
      }
    }
    if (!await w.ok('repairs.update', {
      local: () => updateRepairOnPrimary(id, form, fassung),
      remote: () => repairEditBody(id, fassung, repair, form, photos),
    })) return;
    loadRepairs(); loadRepairLines();
    setEditing(false);
  }

  /** HOTFIX F2 — den falschen Kunden korrigieren (eigener Speichervorgang, am Primary wie am PC2 dieselbe Hausfolge). */
  async function kundeWechselnSpeichern() {
    if (!id || !kundeWechsel) return;
    const { customerId, reason, revision } = kundeWechsel;
    if (revision === null) { alert(fehlertext(nichtAmClient('changing the client (no revision loaded)'))); return; }
    if (!customerId) { alert('Please choose the correct client.'); return; }
    if (reason.trim().length < 3) { alert('Please give a reason for the change.'); return; }
    if (!await w.ok('repairs.update', {
      local: () => changeRepairCustomerOnPrimary(id, customerId, reason.trim(), revision),
      remote: () => ({ id, expectedRevision: revision, customerId, customerChangeReason: reason.trim() }),
    })) return;
    setKundeWechsel(null);
    loadRepairs();
  }

  async function handleStatusAdvance() {
    if (!id || !nextStatus || !repair) return;
    // v0.7.4 — Warnung wenn External/Hybrid auf 'sent_to_workshop' oder 'ready'
    // flippt ohne Workshop UND ohne Work-Lines. Workshop kann ueber Hauptfeld
    // ODER ueber Lines kommen — nur wenn beides leer ist, fehlt der Supplier-
    // Bezug fuer die A/P-Buchung.
    const isExternalOrHybrid = repair.repairType === 'external' || repair.repairType === 'hybrid';
    const needsWorkshopCheck = isExternalOrHybrid && (nextStatus === 'sent_to_workshop' || nextStatus === 'ready');
    const hasNoWorkshop = !repair.workshopSupplierId && thisRepairLines.filter(l => l.status === 'OPEN').length === 0;
    if (needsWorkshopCheck && hasNoWorkshop) {
      const statusLabel = nextStatus === 'sent_to_workshop' ? '"Sent to Workshop"' : '"Ready"';
      const confirmed = await window.confirm(
        `You're about to move this repair to ${statusLabel}, but there is no workshop work line yet`
        + `${repair.plannedWorkshopSupplierId ? ` (${lieferantName(repair.plannedWorkshopSupplierId)} is only planned)` : ''}.\n\n` +
        `If you continue now, no A/P will be booked against a supplier — you'll need to add it manually later via "+ Add Work Line".\n\n` +
        `Continue anyway?`
      );
      if (!confirmed) return;
    }
    // REPAIR-PICKUP-DATE — „Picked Up" fragt den tatsächlichen Abholtag (und bietet die Rechnung gleich an).
    if (nextStatus === 'picked_up') { w.clear(); setStatusFrage('picked_up'); return; }
    try {
      void statusSetzen(nextStatus);
    } catch (err) {
      // Plan §Repair §Picked-Up-Gate: charge > 0 → Invoice + Payment vorher Pflicht.
      // updateStatus throwt mit verständlicher Fehlermeldung; an User durchreichen.
      alert(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDelete() {
    if (!id) return;
    if (blockDeleteOnClient()) { setConfirmDelete(false); return; }
    // POST-PARITY PP-13 — bezahlte Werkstattkosten / verkaufter Artikel an eigener Ware sperren das Löschen.
    // RELEASE B — EINE Transaktion: ganz oder gar nicht.
    try { await deleteRepairOnPrimary(id); } catch (e) { alert((e as Error).message); setConfirmDelete(false); return; }
    returnToList();
  }

  function handleDownloadVoucher() {
    if (!repair) return;
    // Plan §Print — Item-Beschreibung mit allen Specs (vom verknüpften Produkt falls vorhanden).
    const linkedProduct = repair.productId ? products.find(p => p.id === repair.productId) : undefined;
    const itemDesc = linkedProduct
      ? formatProductMultiLine(linkedProduct, categories)
      : repairItemDisplayName(repair) || 'Item';
    downloadPdf({
      title: `Repair Voucher ${repair.repairNumber}`,
      number: repair.repairNumber,
      date: repair.receivedAt?.split('T')[0] || '',
      subtitle: `Status: ${repair.status.replace('_', ' ')}`,
      customer: customer ? { name: customerFullName(customer), phone: customer.phone } : undefined,
      type: 'voucher',
      sections: [
        { title: 'Voucher Code', lines: [{ label: 'Present this code at pickup', value: repair.voucherCode, bold: true }] },
        { title: 'Item', lines: [
          { label: itemDesc, value: '' },
          ...(repair.itemReference && !linkedProduct ? [{ label: 'Reference', value: repair.itemReference }] : []),
          ...(repair.itemSerial && !linkedProduct ? [{ label: 'Serial', value: repair.itemSerial }] : []),
          { label: 'Issue', value: repair.issueDescription },
        ]},
        ...(repair.estimatedReady ? [{ title: 'Schedule', lines: [
          { label: 'Estimated Ready', value: repair.estimatedReady.split('T')[0] },
        ]}] : []),
        ...(repair.chargeToCustomer != null ? [{ title: 'Amount', lines: [
          { label: 'Charge to Customer', value: `${fmt(repair.chargeToCustomer)} BHD`, bold: true },
        ]}] : []),
      ],
      footer: 'Please keep this voucher for pickup. Contact us for status updates.',
    });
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
      {/* R4C.2 — der Ausgang jeder Handlung dieser Seite, an einer Stelle. */}
      <WriteError text={w.fehler} />
      <div style={{ padding: '32px 48px 64px', maxWidth: 1500 }}>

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
                <Button variant="ghost" onClick={() => { setEditing(false); setForm({ ...repair }); setFotoStand((n) => n + 1); }}>Cancel</Button>
                <Button
                  variant="primary"
                  onClick={handleSave}
                  disabled={w.busy}
                  data-repair-save
                >
                  <Save size={14} /> Save
                </Button>
              </>
            ) : (
              <>
                {perm.canManageRepairs && (
                  <Button variant="secondary" onClick={() => { w.clear(); setQuickEditOpen(true); }} data-repair-detail-quick-edit>Quick Edit</Button>
                )}
                {nextStatus && perm.canManageRepairs && (
                  <Button variant="primary" onClick={handleStatusAdvance} disabled={w.busy} data-repair-advance>
                    <ClipboardCheck size={14} /> Mark as {STATUS_LABELS[nextStatus]}
                  </Button>
                )}
                {/* User-Spec §Repair Return: Ware ohne Reparatur zurück. Sichtbar in
                    allen nicht-terminalen Status (received bis ready). Bei OWN-scope
                    nicht relevant — eigenes Inventar wird nicht "zurückgegeben". */}
                {perm.canManageRepairs && repair.repairScope !== 'OWN' && repair.status !== 'picked_up' && repair.status !== 'returned'
                  && repair.status !== 'cancelled' && repair.status !== 'CANCELLED' && repair.status !== 'DELIVERED' && (
                  <Button variant="secondary" onClick={async () => {
                    if (!id) return;
                    if (!(await window.confirm(`Mark repair ${repair.repairNumber} as returned to customer (no repair performed)? If this is a mistake, it can be reopened later.`))) return;
                    void statusSetzen('returned');
                  }}>
                    <RotateCcw size={14} /> Mark as Returned
                  </Button>
                )}
                {/* REPAIR-REOPEN — versehentlich „Returned": zurück auf eine zulässige Stufe (Rechnungen, Zahlungen,
                    Buchungen bleiben; das Haus prüft die Stufe). */}
                {perm.canManageRepairs && repair.status === 'returned' && reopenZiele.length > 0 && (
                  <Button variant="primary" onClick={() => { w.clear(); setStatusFrage('REOPEN'); }} data-repair-reopen>
                    <RotateCcw size={14} /> {reopenZiele.length === 1 ? repairStatusActionLabel('returned', reopenZiele[0]) : 'Reopen Repair'}
                  </Button>
                )}
                {repair.status === 'ready' && customer && (
                  <Button variant="secondary" onClick={() => setShowMessage(true)}>
                    <MessageCircle size={14} /> AI Notify
                  </Button>
                )}
                {/* R5C — dieselbe Regel wie die Liste und der Fernbefehl (`canInvoiceRepair`): eigene
                    Ware nie, ohne Preis nie, schon abgerechnet nie — und erst, wenn sie fertig ist. */}
                {canInvoiceRepair(repair) && customer && perm.canCreateInvoices && (
                  <Button variant="primary" onClick={handleCreateRepairInvoice} disabled={w.busy} data-repair-invoice>
                    <FileText size={14} /> Create Invoice
                  </Button>
                )}
                {repair.invoiceId && (
                  <Button variant="ghost" onClick={() => navigate(`/invoices/${repair.invoiceId}`)}>
                    <ExternalLink size={14} /> View Invoice
                  </Button>
                )}
                <Button variant="secondary" onClick={handleDownloadVoucher}><Download size={14} /> Voucher</Button>
                <Button variant="ghost" onClick={() => setShowHistory(true)}>History</Button>
                {perm.canManageRepairs && <Button variant="secondary" onClick={() => setEditing(true)} data-repair-edit-open><Edit3 size={14} /> Edit</Button>}
              </>
            )}
          </div>
        </div>

        {/* Hero */}
        <div className="animate-fade-in" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 32, marginBottom: 40 }}>

          {/* Artikelbild & Status — Owner 02.11.: das Bild groß an der Stelle des früheren Voucher-Felds. */}
          <div style={{ minWidth: 0 }}>
            <div style={{ marginBottom: 24 }} data-repair-hero-photo>
              {fotoFehler && <p style={{ fontSize: 12, color: '#DC2626', marginBottom: 6 }}>{fotoFehler}</p>}
              {editing ? (
                <div className="rounded-xl" style={{ background: '#F2F7FA', border: '1px solid #E5E9EE', padding: 16 }}>
                  <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 8 }}>Item Photos</span>
                  <ImageUpload
                    images={fotos.map((f) => f.url)}
                    onChange={(sichtbar) => {
                      // Was sichtbar bleibt, bleibt auch im Modell: Objekt-URL → Medienkennung,
                      // eine neue Daten-URL ist eine neue Aufnahme.
                      const zuModell = new Map(fotos.map((f) => [f.url, f.mediaId || f.url]));
                      setFotos(sichtbar.map((u) => fotos.find((f) => f.url === u) ?? { mediaId: '', url: u, revocable: false }));
                      setForm({ ...form, images: sichtbar.map((u) => zuModell.get(u) ?? u) });
                    }}
                    maxImages={REPAIR_MAX_PHOTOS}
                    crop
                  />
                </div>
              ) : fotos.length > 0 ? (
                <>
                  {/* Proportionen bleiben: das Bild passt sich ein (contain), nichts wird beschnitten oder verzerrt. */}
                  <button type="button" onClick={() => setLightboxIdx(Math.min(hauptFoto, fotos.length - 1))} data-repair-photo-main
                    className="rounded-xl cursor-zoom-in" title="Open the photo"
                    style={{ display: 'block', width: '100%', aspectRatio: '4 / 3', maxHeight: 460, padding: 0, background: '#F2F7FA', border: '1px solid #E5E9EE', overflow: 'hidden' }}>
                    <img src={fotos[Math.min(hauptFoto, fotos.length - 1)].url} alt="Item photo"
                      style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }} />
                  </button>
                  {fotos.length > 1 && (
                    <div className="flex flex-wrap" style={{ gap: 8, marginTop: 10 }}>
                      {fotos.map((f, i) => (
                        <button key={i} type="button" onClick={() => setHauptFoto(i)} aria-pressed={i === hauptFoto} data-repair-photo-thumb={i}
                          title={`Show photo ${i + 1}`}
                          style={{ width: 64, height: 64, padding: 0, borderRadius: 8, overflow: 'hidden', cursor: 'pointer', background: '#FFFFFF',
                            border: `2px solid ${i === hauptFoto ? '#715DE3' : '#E5E9EE'}` }}>
                          <img src={f.url} alt={`Item photo ${i + 1}`} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <div className="rounded-xl flex flex-col items-center justify-center" data-repair-photo-empty
                  style={{ aspectRatio: '4 / 3', maxHeight: 460, background: '#F2F7FA', border: '1px solid #E5E9EE', color: '#9CA3AF', fontSize: 13 }}>
                  Keine Fotos erfasst.
                </div>
              )}
            </div>

            {/* Status Timeline */}
            <div style={{ padding: '16px 20px', background: '#FFFFFF', borderRadius: 8, border: '1px solid #E5E9EE' }}>
              <span className="text-overline" style={{ marginBottom: 12, display: 'block' }}>STATUS FLOW</span>
              <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                {(() => {
                  const flow = getStatusFlow(repair.repairType, repair.repairScope);
                  const currentIdx = flow.indexOf(repair.status);
                  return flow.map((s, i) => {
                    const erledigt = i < currentIdx;
                    const isCurrent = s === repair.status;
                    return (
                      <div key={s} className="flex items-center gap-2" data-repair-flow-step={s} data-repair-flow-current={isCurrent ? 'true' : undefined}>
                        <span style={{
                          fontSize: 12,
                          padding: '4px 12px',
                          borderRadius: 999,
                          background: isCurrent ? '#715DE3' : erledigt ? 'rgba(126,170,110,0.12)' : '#FFFFFF',
                          color: isCurrent ? '#FFFFFF' : erledigt ? '#3F6F2F' : '#4B5563',
                          border: `1px solid ${isCurrent ? '#715DE3' : '#D5D9DE'}`,
                          fontWeight: isCurrent ? 600 : 500,
                        }}>
                          {erledigt ? '✓ ' : ''}{STATUS_LABELS[s] || s}
                        </span>
                      </div>
                    );
                  });
                })()}
              </div>
              {getStatusFlow(repair.repairType, repair.repairScope).includes('sent_to_workshop') && (
                <p style={{ margin: '8px 0 0', fontSize: 11, color: '#4B5563' }} data-repair-flow-hint>“Sent to workshop” is shown because a workshop does part of the work.</p>
              )}

                            {/* Payment + Pickup als zwei unabhängige Status (User-Spec) — sichtbar
                  ab Ready. Bei OWN-scope: kein Pickup (Produkt bleibt intern), stattdessen
                  Workshop-Payable-Status wenn externe Workshop-Kosten anfallen. */}
              {(repair.status === 'ready' || repair.status === 'picked_up') && (
                <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid #E5E9EE', display: 'grid', gridTemplateColumns: repair.repairScope === 'OWN' ? '1fr' : '1fr 1fr', gap: 12 }}>
                  {repair.repairScope === 'OWN' ? (
                    // OWN-scope: kein Kunden-Payment, stattdessen Workshop-Payable anzeigen
                    repairExternalFee > 0 && repair.workshopSupplierId ? (
                      <div>
                        <span style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase', display: 'block', marginBottom: 4 }}>Workshop Payable</span>
                        <span style={{
                          fontSize: 12, padding: '4px 10px', borderRadius: 999, display: 'inline-block',
                          background: workshopExpensePaid ? 'rgba(126,170,110,0.12)' : 'rgba(170,110,110,0.12)',
                          color: workshopExpensePaid ? '#5C8550' : '#8A4848',
                          border: `1px solid ${workshopExpensePaid ? 'rgba(126,170,110,0.4)' : 'rgba(170,110,110,0.4)'}`,
                        }}>
                          {workshopExpensePaid
                            ? `Paid · ${repairExternalFee.toLocaleString('en-US', { maximumFractionDigits: 2 })} BHD`
                            : `Pending · ${repairExternalFee.toLocaleString('en-US', { maximumFractionDigits: 2 })} BHD`}
                        </span>
                      </div>
                    ) : null
                  ) : (
                    <>
                      <div>
                        <span style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase', display: 'block', marginBottom: 4 }}>Payment</span>
                        <span style={{
                          fontSize: 12, padding: '4px 10px', borderRadius: 999, display: 'inline-block',
                          background: paymentStatus === 'PAID' || paymentStatus === 'FREE' ? 'rgba(126,170,110,0.12)'
                            : paymentStatus === 'PARTIALLY_PAID' ? 'rgba(170,149,110,0.12)'
                            : 'rgba(170,110,110,0.12)',
                          color: paymentStatus === 'PAID' || paymentStatus === 'FREE' ? '#5C8550'
                            : paymentStatus === 'PARTIALLY_PAID' ? '#8A7548'
                            : '#8A4848',
                          border: `1px solid ${paymentStatus === 'PAID' || paymentStatus === 'FREE' ? 'rgba(126,170,110,0.4)'
                            : paymentStatus === 'PARTIALLY_PAID' ? 'rgba(170,149,110,0.4)'
                            : 'rgba(170,110,110,0.4)'}`,
                        }}>
                          {paymentStatus === 'FREE' ? 'Free Repair'
                            : paymentStatus === 'PAID' ? 'Paid'
                            : paymentStatus === 'PARTIALLY_PAID' ? 'Partially Paid'
                            : 'Unpaid'}
                        </span>
                      </div>
                      <div>
                        <span style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase', display: 'block', marginBottom: 4 }}>Pickup</span>
                        <span style={{
                          fontSize: 12, padding: '4px 10px', borderRadius: 999, display: 'inline-block',
                          background: pickupStatus === 'PICKED_UP' ? 'rgba(126,170,110,0.12)' : 'rgba(107,114,128,0.10)',
                          color: pickupStatus === 'PICKED_UP' ? '#5C8550' : '#6B7280',
                          border: `1px solid ${pickupStatus === 'PICKED_UP' ? 'rgba(126,170,110,0.4)' : 'rgba(107,114,128,0.3)'}`,
                        }}>
                          {pickupStatus === 'PICKED_UP' ? 'Picked Up' : 'Not Picked Up'}
                        </span>
                      </div>
                      {/* Workshop Payable für CUSTOMER-scope external/hybrid */}
                      {repairExternalFee > 0 && (
                        <div style={{ gridColumn: '1 / -1' }}>
                          <span style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase', display: 'block', marginBottom: 4 }}>Workshop Payable</span>
                          <span style={{
                            fontSize: 12, padding: '4px 10px', borderRadius: 999, display: 'inline-block',
                            background: workshopExpensePaid ? 'rgba(126,170,110,0.12)' : 'rgba(170,110,110,0.12)',
                            color: workshopExpensePaid ? '#5C8550' : '#8A4848',
                            border: `1px solid ${workshopExpensePaid ? 'rgba(126,170,110,0.4)' : 'rgba(170,110,110,0.4)'}`,
                          }}>
                            {workshopExpensePaid
                              ? `Paid · ${repairExternalFee.toLocaleString('en-US', { maximumFractionDigits: 2 })} BHD`
                              : `Pending · ${repairExternalFee.toLocaleString('en-US', { maximumFractionDigits: 2 })} BHD`}
                          </span>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Key Info */}
          <div>
            <span className="text-overline">{repair.repairNumber}</span>
            <h1 className="font-display" style={{ fontSize: 28, color: '#0F0F10', marginTop: 4, lineHeight: 1.2 }}>
              {repairItemDisplayName(repair) || 'Repair Service'}
            </h1>
            {repair.itemReference && (
              <span className="font-mono" style={{ fontSize: 13, color: '#4B5563', display: 'block', marginTop: 8 }}>
                Ref: {repair.itemReference}
              </span>
            )}
            <div className="flex items-center gap-4" style={{ marginTop: 12 }}>
              <StatusDot status={repair.status} />
              <RepairWorkSourceBadge kind={quelle.kind} size={12} />
            </div>
            <RepairTypeConflictNote ws={quelle} />
            <div style={{ fontSize: 12, color: '#4B5563', marginTop: 6 }} data-repair-work-source-text>
              {repairWorkSourceText(quelle, lieferantName)}
              <span style={{ color: '#6B7280' }}>
                {quelle.kind === 'none' ? ' · add work below to set who does it'
                  : quelle.basis === 'lines' ? ' · follows the work lines'
                  : quelle.plannedWorkshopId ? ' · workshop planned, no work line yet'
                  : quelle.hasWorkLines ? ' · as created — one part has no active work line' : ' · no work line yet'}
              </span>
            </div>

            {/* Customer (nur bei CUSTOMER-scope) — bei OWN-scope stattdessen Inventory-Hinweis */}
            {repair.repairScope === 'OWN' ? (
              <div style={{ marginTop: 20, borderTop: '1px solid #E5E9EE', paddingTop: 16 }}>
                <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>OWN INVENTORY ITEM</span>
                <span style={{ fontSize: 15, color: '#0F0F10' }}>
                  {product ? productDisplayName(product) : 'Linked product'}
                </span>
                {product && (
                  <button onClick={() => navigate(`/collection/${product.id}`)}
                    className="cursor-pointer transition-colors"
                    style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 12, marginTop: 6, padding: 0 }}>
                    View product →
                  </button>
                )}
              </div>
            ) : (
              <div style={{ marginTop: 20, borderTop: '1px solid #E5E9EE', paddingTop: 16 }}>
                <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>CUSTOMER</span>
                <span style={{ fontSize: 15, color: '#0F0F10' }}>
                  {customer ? customerFullName(customer) : repair.customerId}
                </span>
                {customer?.phone && (
                  <span style={{ fontSize: 13, color: '#6B7280', display: 'block', marginTop: 4 }}>{customer.phone}</span>
                )}
                {/* HOTFIX F2 — nur solange weder Rechnung noch Zahlung dem bisherigen Kunden gehören (das Haus prüft es erneut). */}
                {perm.canManageRepairs && !editing && !repair.invoiceId && !((repair.customerPaidAmount ?? 0) > 0.0005) && (
                  <button type="button" data-repair-change-customer
                    onClick={() => setKundeWechsel({ customerId: '', reason: '', revision: editBaselineRevision(repair) })}
                    className="cursor-pointer transition-colors"
                    style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 12, marginTop: 6, padding: 0, display: 'block' }}>
                    Change customer →
                  </button>
                )}
              </div>
            )}

            {/* Costs */}
            <div style={{ marginTop: 20, borderTop: '1px solid #E5E9EE', paddingTop: 16 }}>
              {editing ? (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <Input label={`${repairEstimateRole(repair, kostenSicht.hasLines && kostenSicht.fee <= 0) === 'fee' ? repairCostLabels(form.repairType).estimated : 'ESTIMATED COST'} (BHD)`} type="number" placeholder={form.repairType !== 'external' && form.repairType !== 'hybrid' ? IN_HOUSE_COST_PLACEHOLDER : 'optional'} value={form.estimatedCost ?? ''} onChange={e => setForm({ ...form, estimatedCost: e.target.value ? Number(e.target.value) : undefined })} />
                  {kostenSicht.hasLines || !(kopfAlt.own || kopfAlt.fee) ? (
                    // REPAIR-REDESIGN — mit Kostenzeilen ist der Aufwand ihre Summe (das Haus schreibt sie bei jeder Zeile).
                    // Owner 12.11.2026 — ohne Altbestand ebenso: neue Kosten sind Kostenzeilen, kein von Hand erfasster Aufwand.
                    <Input label="ACTUAL COST (BHD)" value={String(kostenSicht.linesTotal)} disabled readOnly data-repair-actual-from-lines />
                  ) : (
                    <Input label={`${repairCostLabels(form.repairType).actual} (BHD)`} type="number" placeholder={form.repairType !== 'external' && form.repairType !== 'hybrid' ? IN_HOUSE_COST_PLACEHOLDER : undefined} value={form.actualCost ?? ''} onChange={e => setForm({ ...form, actualCost: e.target.value ? Number(e.target.value) : undefined })} />
                  )}
                  {/* Owner 12.11.2026 — eigene Kosten im Kopf nur noch bei Altbestand (bei „external" der Spiegel der Gebühr). */}
                  {(kopfAlt.own || (repair.repairType === 'external' && kopfAlt.fee)) && (
                    <Input label={`${repairCostLabels(form.repairType).own} (BHD)`} type="number" placeholder={form.repairType !== 'external' ? IN_HOUSE_COST_PLACEHOLDER : undefined} value={form.internalCost || ''} onChange={e => setForm({ ...form, internalCost: Number(e.target.value) })} data-repair-header-own-cost />
                  )}
                  <Input label="CHARGE TO CUSTOMER (BHD)" type="number" value={form.chargeToCustomer ?? ''} onChange={e => setForm({ ...form, chargeToCustomer: e.target.value ? Number(e.target.value) : undefined })} />
                  {!kopfAlt.own && (
                    <p style={{ gridColumn: '1 / -1', fontSize: 12, color: '#4B5563', margin: 0, lineHeight: 1.5, padding: '8px 10px', background: '#F7F8FA', borderRadius: 6 }} data-repair-costs-as-lines>
                      New costs are cost lines, each with its cost date: <strong>+ Add Work</strong> → In-house for own staff (no payment),
                      External workshop for anyone you pay (payable, paid with its own payment date); <strong>+ Add Material</strong> for parts.
                      The estimate is information only.
                    </p>
                  )}
                  {kopfAlt.own && (
                  <div>
                    <span className="text-overline" style={{ marginBottom: 6 }}>INTERNAL PAID FROM</span>
                    <div className="flex gap-2" style={{ marginTop: 6 }}>
                      {[null, ...REPAIR_INTERNAL_PAID_FROM].map(o => {
                        const active = (form.internalPaidFrom ?? null) === o;
                        return (
                          <button key={String(o)} type="button" onClick={() => setForm({ ...form, internalPaidFrom: o })}
                            className="cursor-pointer rounded transition-all"
                            style={{ padding: '7px 14px', fontSize: 12,
                              border: `1px solid ${active ? '#715DE3' : '#D5D9DE'}`,
                              color: active ? '#715DE3' : '#6B7280',
                              background: active ? 'rgba(113,93,227,0.06)' : 'transparent',
                            }}>{o === null ? 'None' : o === 'cash' ? 'Cash' : o === 'bank' ? 'Bank' : 'Benefit'}</button>
                        );
                      })}
                    </div>
                  </div>
                  )}
                  <div>
                    <span className="text-overline" style={{ marginBottom: 6 }}>CUSTOMER PAID WITH</span>
                    {zahlungGebucht && (
                      <div data-repair-paid-from-locked style={{ fontSize: 11, color: '#6B7280', marginTop: 4 }}>
                        Booked payment — to correct the method use „Change method&quot; on the repair page.
                      </div>
                    )}
                    <div className="flex gap-2" style={{ marginTop: 6 }}>
                      {[null, ...REPAIR_CUSTOMER_PAID_FROM].map(o => {
                        const active = (form.customerPaidFrom ?? null) === o;
                        // v0.8.123 — eine gebuchte Kundenzahlung wechselt ihren Weg nur über „Change method" (Originaltag).
                        const gesperrt = zahlungGebucht && o !== null && o !== (repair?.customerPaidFrom ?? null);
                        return (
                          <button key={String(o)} type="button" disabled={gesperrt} data-repair-paid-from={String(o)}
                            onClick={() => { if (!gesperrt) setForm({ ...form, customerPaidFrom: o }); }}
                            className="cursor-pointer rounded transition-all"
                            title={gesperrt ? 'Booked payment — use „Change method" to correct the method' : undefined}
                            style={{ padding: '7px 14px', fontSize: 12, opacity: gesperrt ? 0.4 : 1,
                              border: `1px solid ${active ? '#715DE3' : '#D5D9DE'}`,
                              color: active ? '#715DE3' : '#6B7280',
                              background: active ? 'rgba(113,93,227,0.06)' : 'transparent',
                            }}>{o === null ? 'None' : o === 'cash' ? 'Cash' : o === 'bank' ? 'Bank' : o === 'card' ? 'Card' : 'Benefit'}</button>
                        );
                      })}
                    </div>
                    {/* v0.7.26 — Karten-Brand bestimmt die Gebuehren-Rate (Normal / Amex / Debit, je eigener Satz). */}
                    {form.customerPaidFrom === 'card' && (
                      <div className="flex gap-2" style={{ marginTop: 8 }}>
                        {CARD_BRANDS.map(b => {
                          const active = (form.customerCardBrand ?? 'normal') === b;
                          const brandGesperrt = zahlungGebucht && (repair?.customerPaidFrom ?? null) === 'card' && b !== (repair?.customerCardBrand ?? 'normal');
                          return (
                            <button key={b} type="button" disabled={brandGesperrt} onClick={() => { if (!brandGesperrt) setForm({ ...form, customerCardBrand: b }); }}
                              className="cursor-pointer rounded transition-all"
                              style={{ padding: '6px 12px', fontSize: 11, opacity: brandGesperrt ? 0.4 : 1,
                                border: `1px solid ${active ? '#715DE3' : '#D5D9DE'}`,
                                color: active ? '#715DE3' : '#6B7280',
                                background: active ? 'rgba(113,93,227,0.06)' : 'transparent',
                              }}>{b === 'normal' ? 'Normal (Visa / MC)' : b === 'debit' ? 'Debit' : 'Amex'}</button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  {form.repairType !== 'external' && kopfAlt.own && (
                    <p style={{ gridColumn: '1 / -1', fontSize: 11, color: '#6B7280', margin: 0 }}>
                      {IN_HOUSE_COST_HINT}{form.repairType !== 'hybrid' && !kostenSicht.hasLines ? ` ${IN_HOUSE_ESTIMATE_HINT}` : ''}
                    </p>
                  )}
                  <p style={{ gridColumn: '1 / -1', fontSize: 11, color: '#6B7280', margin: 0 }}>
                    {kostenSicht.hasLines
                      ? 'Actual cost is calculated from the cost lines — change a line instead. Estimated is information only.'
                      : repairEstimateRole(repair, false) === 'fee'
                        ? 'Older repair without cost lines: Estimated is the workshop fee and is booked at “Ready”.'
                        : 'Estimated is information only (e.g. for the quote).'}
                  </p>
                </div>
              ) : (
                <>
                  {kostenSicht.hasLines && (
                    <>
                      <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                        <span className="text-overline">WORK COST</span>
                        <span className="font-display" style={{ fontSize: 16, color: '#4B5563' }} data-repair-work-cost><Bhd v={kostenSicht.work}/> BHD</span>
                      </div>
                      <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                        <span className="text-overline">MATERIAL COST</span>
                        <span className="font-display" style={{ fontSize: 16, color: '#4B5563' }} data-repair-material-cost><Bhd v={kostenSicht.material}/> BHD</span>
                      </div>
                    </>
                  )}
                  {repair.estimatedCost != null && (
                    <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                      <span className="text-overline">
                        {repairEstimateRole(repair, kostenSicht.hasLines) === 'fee'
                          ? (repair.repairType === 'hybrid' ? 'WORKSHOP FEE / EXTERNAL COST' : repairCostLabels(repair.repairType).estimated)
                          : 'ESTIMATED COST (INFO)'}
                      </span>
                      <span className="font-display" style={{ fontSize: 16, color: '#4B5563' }}><Bhd v={repair.estimatedCost}/> BHD</span>
                    </div>
                  )}
                  {repair.actualCost != null && (
                    <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                      <span className="text-overline">{repairCostLabels(repair.repairType).actual}</span>
                      <span className="font-display" style={{ fontSize: 16, color: '#4B5563' }}><Bhd v={repair.actualCost}/> BHD</span>
                    </div>
                  )}
                  {/* Owner 12.11.2026 — die Kopfkosten nur, wo es sie gibt (Altbestand); neue Kosten stehen als Zeilen. */}
                  {(Number(repair.internalCost) || 0) > 0 && (
                    <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                      <span className="text-overline">{repairCostLabels(repair.repairType).own}</span>
                      <span className="font-display" style={{ fontSize: 16, color: '#4B5563' }}><Bhd v={repair.internalCost}/> BHD</span>
                    </div>
                  )}
                  {repair.chargeToCustomer != null && (
                    <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                      <span className="text-overline">CHARGE TO CUSTOMER</span>
                      <span className="font-display" style={{ fontSize: 20, color: '#0F0F10' }}><Bhd v={repair.chargeToCustomer}/> BHD</span>
                    </div>
                  )}
                  {repair.customerPaidFrom && (
                    <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                      <span className="text-overline">CUSTOMER PAID WITH</span>
                      <span style={{ fontSize: 13, color: '#4B5563' }}>{
                        repair.customerPaidFrom === 'cash' ? 'Cash'
                        : repair.customerPaidFrom === 'bank' ? 'Bank'
                        : repair.customerPaidFrom === 'benefit' ? 'Benefit'
                        : repair.customerPaidFrom === 'card'
                          ? `Card (${repair.customerCardBrand === 'amex' ? 'Amex' : repair.customerCardBrand === 'debit' ? 'Debit' : 'Normal'})`
                          : repair.customerPaidFrom
                      }</span>
                    </div>
                  )}
                  {/* v0.8.123 — „Change method" der Kundenzahlung (Owner, Grund, Originaltag). */}
                  {repair.customerPaidFrom && repair.customerPaymentLedgerId && !repair.invoiceId && (
                    <div className="flex justify-end" style={{ marginBottom: 10 }}>
                      <ChangePaymentMethod kind="repair" paymentId={repair.customerPaymentLedgerId} currentMethod={repair.customerPaidFrom}
                        currentCardBrand={repair.customerCardBrand ?? null} revision={repair.revision} onDone={() => loadRepairs()} />
                    </div>
                  )}
                  {repair.internalPaidFrom && (
                    <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                      <span className="text-overline">INTERNAL PAID FROM</span>
                      <span style={{ fontSize: 13, color: '#4B5563' }}>{repair.internalPaidFrom === 'cash' ? 'Cash' : 'Bank'}</span>
                    </div>
                  )}
                  {margin != null && (
                    <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                      <span className="text-overline">MARGIN / PROFIT</span>
                      <span className="font-mono" style={{ fontSize: 16, color: margin >= 0 ? '#7EAA6E' : '#AA6E6E' }}>
                        <Bhd v={margin}/> BHD
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Details Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>

          {/* Repair Info */}
          <Card>
            <span className="text-overline" style={{ marginBottom: 16 }}>REPAIR DETAILS</span>
            <div style={{ marginTop: 16 }}>
              {editing ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {/* REPAIR-REDESIGN — kein Typ-Knopf mehr: In-house / External / Hybrid folgt den Arbeitszeilen. Die
                      gespeicherte Art (Statusweg, Kostenregel) bleibt, wie sie ist; sie wird hier nicht umgestellt. */}
                  <div data-repair-edit-work-source>
                    <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Work source</span>
                    <div className="flex items-center gap-2">
                      <RepairWorkSourceBadge kind={quelle.kind} />
                      <span style={{ fontSize: 12, color: '#4B5563' }}>{repairWorkSourceText(quelle, lieferantName)}</span>
                    </div>
                    <RepairTypeConflictNote ws={quelle} compact />
                    <p style={{ fontSize: 11, color: '#6B7280', marginTop: 4, lineHeight: 1.4 }}>
                      Follows the active work: own staff only = In-house, a workshop only (also a planned one) = External, both = Hybrid.
                      A Hybrid stays Hybrid, and a change that would alter costs or status steps is not made automatically — it is noted in the history.
                    </p>
                  </div>
                  <SearchSelect
                    label="PLANNED WORKSHOP (NO WORK LINE YET)"
                    placeholder="None planned"
                    options={geplantOptionen}
                    value={form.plannedWorkshopSupplierId || ''}
                    onChange={sid => setForm({ ...form, plannedWorkshopSupplierId: (sid && sid !== KEIN_PLAN.id) ? sid : undefined })}
                  />
                  <p style={{ fontSize: 11, color: '#6B7280', marginTop: -4, lineHeight: 1.4 }}>
                    Only a plan — nothing is booked. It ends when that workshop’s first work line is added.
                  </p>
                  {/* Altbestand: eine Werkstatt, die OHNE jede Zeile an der Reparatur steht (ihre Gebühr bucht bei „ready"). */}
                  {repair.workshopSupplierId && offeneZeilen.length === 0 && (
                    <SearchSelect
                      label="WORKSHOP OF THE FEE (OLDER REPAIR)"
                      placeholder="Search supplier..."
                      options={werkstattFeldOptionen}
                      value={form.workshopSupplierId || ''}
                      onChange={sid => setForm({ ...form, workshopSupplierId: (sid && sid !== '__INHOUSE__') ? sid : undefined })}
                    />
                  )}
                  {keineWerkstatt && (
                    <p data-repair-no-workshop-hint style={{ fontSize: 11, color: '#B45309', marginTop: -4, lineHeight: 1.4 }}>{NO_WORKSHOP_HINT}</p>
                  )}
                  <Input label="ESTIMATED READY DATE" type="date" value={form.estimatedReady || ''} onChange={e => setForm({ ...form, estimatedReady: e.target.value || undefined })} />
                  <div>
                    <span className="text-overline" style={{ marginBottom: 6 }}>DIAGNOSIS</span>
                    <textarea
                      value={form.diagnosis || ''}
                      onChange={e => setForm({ ...form, diagnosis: e.target.value || undefined })}
                      className="w-full outline-none transition-colors duration-300"
                      rows={3}
                      style={{ background: 'transparent', borderBottom: '1px solid #D5D9DE', padding: '8px 0', fontSize: 14, color: '#0F0F10', resize: 'vertical', marginTop: 6 }}
                    />
                  </div>
                  <div>
                    <span className="text-overline" style={{ marginBottom: 6 }}>NOTES</span>
                    <textarea
                      value={form.notes || ''}
                      onChange={e => setForm({ ...form, notes: e.target.value || undefined })}
                      className="w-full outline-none transition-colors duration-300"
                      rows={3}
                      style={{ background: 'transparent', borderBottom: '1px solid #D5D9DE', padding: '8px 0', fontSize: 14, color: '#0F0F10', resize: 'vertical', marginTop: 6 }}
                    />
                  </div>
                </div>
              ) : (
                <>
                  {renderField('Work Source', <><RepairWorkSourceBadge kind={quelle.kind} /><RepairTypeConflictNote ws={quelle} compact /></>)}
                  {/* REPAIR-REDESIGN — die Werkstätten aus den Arbeitszeilen, dem Plan und der Altzuordnung — nie ein
                      Materiallieferant. Fallback auf den alten Freitext, falls nie migriert. */}
                  {quelle.workshopIds.length > 0 ? renderField('Workshop / Goldsmith', (
                    <span className="flex flex-col items-end">
                      {quelle.workshopIds.map((sid) => (
                        <button key={sid} onClick={() => navigate(`/suppliers/${sid}`)}
                          className="cursor-pointer transition-colors"
                          style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 13, padding: 0, textAlign: 'right' }}>
                          {lieferantName(sid)}{sid === quelle.plannedWorkshopId ? ' (planned)' : ''} →
                        </button>
                      ))}
                    </span>
                  )) : repair.externalVendor ? renderField('External Vendor', repair.externalVendor) : null}
                  {renderField('Received', repair.receivedAt ? new Date(repair.receivedAt).toLocaleDateString() : undefined)}
                  {repair.diagnosedAt && renderField('Diagnosed', new Date(repair.diagnosedAt).toLocaleDateString())}
                  {repair.startedAt && renderField('Started', new Date(repair.startedAt).toLocaleDateString())}
                  {repair.completedAt && renderField('Completed', new Date(repair.completedAt).toLocaleDateString())}
                  {repair.pickedUpAt && renderField('Picked Up', new Date(repair.pickedUpAt).toLocaleDateString())}
                  {/* REPAIR-PICKUP-DATE — wann die Abholung erfasst wurde, wenn es ein anderer Tag war. */}
                  {repair.pickedUpRecordedAt && repair.pickedUpAt
                    && repair.pickedUpRecordedAt.slice(0, 10) !== repair.pickedUpAt.slice(0, 10)
                    && renderField('Pickup recorded', new Date(repair.pickedUpRecordedAt).toLocaleString())}
                  {repair.estimatedReady && renderField('Estimated Ready', new Date(repair.estimatedReady).toLocaleDateString())}
                  {repair.staffId && renderField('Staff',
                    (() => {
                      const e = employees.find(x => x.id === repair.staffId);
                      return e ? (
                        <span style={{ cursor: 'pointer', color: '#3D7FFF', textDecoration: 'underline' }}
                          onClick={() => navigate(`/employees/${e.id}`)}>
                          {e.name}{e.role ? ` · ${e.role}` : ''}
                        </span>
                      ) : '—';
                    })()
                  )}
                  {repair.diagnosis && (
                    <div style={{ marginTop: 16 }}>
                      <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Diagnosis</span>
                      <p style={{ fontSize: 13, color: '#4B5563', lineHeight: 1.6 }}>{repair.diagnosis}</p>
                    </div>
                  )}
                  {repair.notes && (
                    <div style={{ marginTop: 16 }}>
                      <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Notes</span>
                      <p style={{ fontSize: 13, color: '#4B5563', lineHeight: 1.6 }}>{repair.notes}</p>
                    </div>
                  )}
                </>
              )}
            </div>
          </Card>

          {/* Item & Product Info */}
          <Card>
            <div className="flex items-center justify-between" style={{ marginBottom: 16 }}>
              <span className="text-overline">ITEM INFORMATION</span>
              {repair.itemCategoryId && (() => {
                const cat = categories.find(c => c.id === repair.itemCategoryId);
                if (!cat) return null;
                return (
                  <span style={{
                    fontSize: 11, padding: '3px 10px', borderRadius: 999,
                    background: cat.color + '15', color: cat.color, border: `1px solid ${cat.color}30`,
                  }}>{cat.name}</span>
                );
              })()}
            </div>
            <div style={{ marginTop: 16 }}>
              {editing ? (
                <RepairItemEditor
                  form={form}
                  setForm={setForm}
                  categories={categories.filter(c => !c.id.startsWith('cat-repair-service'))}
                />
              ) : (
                <>
                  {/* Top-Level item-Felder (Legacy + core fields) */}
                  {repair.itemBrand && renderField('Brand', repair.itemBrand)}
                  {repair.itemModel && renderField('Model', repair.itemModel)}
                  {repair.itemReference && renderField('Reference', repair.itemReference)}
                  {repair.itemSerial && renderField('Serial Number', repair.itemSerial)}
                  {/* Kategoriespezifische Attribute aus item_attributes */}
                  {repair.itemCategoryId && repair.itemAttributes && (() => {
                    const fields = REPAIR_FIELDS[repair.itemCategoryId] || [];
                    return fields
                      .filter(f => !f.coreField)
                      .map(f => {
                        const v = repair.itemAttributes?.[f.key];
                        if (v === undefined || v === null || v === '') return null;
                        if (f.type === 'stones') {
                          return readStones(v).length ? <div key={f.key} style={{ gridColumn: '1 / -1' }}><StonesEditor value={v} attributes={repair.itemAttributes as Record<string, unknown>} readOnly /></div> : null;
                        }
                        // v0.7.15 — dependsOn beim Display respektieren: wenn
                        // Parent-Wert nicht passt, Feld nicht anzeigen.
                        if (f.dependsOn) {
                          const dep = repair.itemAttributes?.[f.dependsOn.key];
                          if (!dep || !f.dependsOn.valueIncludes.includes(String(dep))) return null;
                        }
                        // v0.7.15 — boolean → Yes/No, sonst String(v).
                        const valStr = f.type === 'boolean' ? (v ? 'Yes' : 'No') : String(v);
                        const display = f.unit ? `${valStr} ${f.unit}` : valStr;
                        return <div key={f.key}>{renderField(f.label, display)}</div>;
                      });
                  })()}
                  {repair.itemDescription && (
                    <div style={{ marginTop: 16 }}>
                      <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Item Description</span>
                      <p style={{ fontSize: 13, color: '#4B5563', lineHeight: 1.6 }}>{repair.itemDescription}</p>
                    </div>
                  )}
                </>
              )}

              {/* Issue Description */}
              <div style={{ marginTop: 16 }}>
                <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Issue Description</span>
                {editing ? (
                  <textarea value={form.issueDescription || ''}
                    onChange={e => setForm({ ...form, issueDescription: e.target.value })}
                    rows={3}
                    style={{ width: '100%', background: 'transparent', borderBottom: '1px solid #D5D9DE', padding: '8px 0', fontSize: 14, color: '#0F0F10', resize: 'vertical' }} />
                ) : (
                  <p style={{ fontSize: 13, color: '#0F0F10', lineHeight: 1.6 }}>{repair.issueDescription || '\u2014'}</p>
                )}
              </div>

              {/* Voucher — Owner 02.11.: kompakt an der Stelle der früheren Foto-Leiste (die Fotos stehen groß oben links). */}
              <div style={{ marginTop: 16, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap',
                padding: '10px 12px', background: '#F2F7FA', border: '1px solid #E5E9EE', borderRadius: 8 }} data-repair-voucher>
                <div style={{ minWidth: 0 }}>
                  <span style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.1em', textTransform: 'uppercase', display: 'block' }}>Pickup Voucher Code</span>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>Customer presents this code for pickup</span>
                </div>
                <span className="font-mono" style={{ fontSize: 18, color: '#0F0F10', letterSpacing: '0.12em', fontWeight: 600 }} data-repair-voucher-code>
                  {repair.voucherCode}
                </span>
              </div>

              {/* v0.7.19 — Foto-Lightbox via shared component (ESC + Galerie-Navigation). */}
              {lightboxIdx !== null && fotos.length > 0 && (
                <ImageLightbox
                  images={fotos.map((f) => f.url)}
                  index={lightboxIdx}
                  onClose={() => setLightboxIdx(null)}
                  alt="Item photo"
                />
              )}

              {/* Linked Product */}
              {product && (
                <div style={{ marginTop: 20, padding: '12px 14px', background: '#F2F7FA', borderRadius: 8, border: '1px solid #E5E9EE' }}>
                  <div className="flex items-center justify-between">
                    <div>
                      <span style={{ fontSize: 11, color: '#6B7280', display: 'block', marginBottom: 4 }}>Linked Product</span>
                      <span style={{ fontSize: 14, color: '#0F0F10' }}>{productDisplayName(product)}</span>
                      {product.sku && <span className="font-mono" style={{ fontSize: 12, color: '#6B7280', display: 'block', marginTop: 2 }}>{product.sku}</span>}
                    </div>
                    <button
                      onClick={() => navigate(`/collection/${product.id}`)}
                      className="flex items-center gap-1 cursor-pointer transition-colors"
                      style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 12 }}
                      onMouseEnter={e => (e.currentTarget.style.color = '#0F0F10')}
                      onMouseLeave={e => (e.currentTarget.style.color = '#0F0F10')}
                    >
                      <ExternalLink size={12} /> View
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Delete button in edit mode */}
            {editing && repair.status !== 'picked_up' && perm.canDeleteRepairs && (
              <div className="flex gap-2" style={{ marginTop: 20 }}>
                <Button variant="danger" {...primaryOnlyDeleteProps()} onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={14} /> Delete Repair
                </Button>
              </div>
            )}
          </Card>

          {/* v0.7.6 — Unified COSTS / MATERIALS Card (Order-Style). Vorher
              waren WORK LINES + MATERIALS USED + GOLD USED jeweils eigene Cards
              mit unterschiedlichen Spalten. Jetzt einheitliches Schema:
              KIND | SOURCE | DESCRIPTION | COST/CT | COST | A/P | DELETE.
              In-house Pseudo-Row + alle expliziten Lines + Footer (Total + Margin). */}
          {(() => {
            const explicitLines = thisRepairLines.filter(l => l.status !== 'CANCELLED');
            // Nur die gebuchten eigenen Kosten — ein Voranschlag ist bei eigener Arbeit Information, keine Buchung.
            const inHouseCost = repair.internalCost ?? 0;
            const showInHouseRow = showsInternalCostRow(repair.repairType, inHouseCost);
            const totalLineCount = explicitLines.length + (showInHouseRow ? 1 : 0);
            // REPAIR-REDESIGN — dieselbe Summe wie Marge, Einstand und Rechnung (`computeRepairTotalCost`). Vorher stand hier
            // Zeilen + `internal_cost` — bei „external" ist `internal_cost` der gespiegelte Voranschlag und zählte doppelt.
            const totalCost = kostenSicht.total;
            const charge = repair.chargeToCustomer || 0;
            const margin = charge - totalCost;
            // REPAIR-PREVIEW-PARITY — getrennt wie in der Vorschau G: eigene Arbeit, jede Werkstatt, dann Material.
            const arbeitsZeilen = explicitLines.filter((l) => isRepairWorkLine(l));
            const kostenGruppen = [
              { key: 'inhouse', titel: 'In-house · own staff', farbe: '#5B3DCC', zeilen: arbeitsZeilen.filter((l) => !l.supplierId) },
              ...arbeitsZeilen.map((l) => l.supplierId).filter((x, i, a): x is string => !!x && a.indexOf(x) === i)
                .map((sid) => ({ key: sid, titel: `External workshop · ${lieferantName(sid)}`, farbe: '#1D4ED8', zeilen: arbeitsZeilen.filter((l) => l.supplierId === sid) })),
              { key: 'material', titel: 'Materials / Parts', farbe: '#9A3412', zeilen: explicitLines.filter((l) => !isRepairWorkLine(l)) },
            ].filter((g) => g.zeilen.length > 0);
            return (
          <div style={{ marginTop: 24, gridColumn: '1 / -1' }}>
            <Card>
              <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
                <span className="text-overline">COSTS / MATERIALS ({totalLineCount})</span>
                <div className="flex gap-2">
                  <Button variant="secondary" data-repair-add-work onClick={() => {
                    if (quelle.plannedWorkshopId) setNewLineForm({ ...EMPTY_WORK_LINE, source: 'external', supplierId: quelle.plannedWorkshopId, workType: repair.plannedWorkType || EMPTY_WORK_LINE.workType });
                    setShowAddLineModal(true);
                  }}>
                    <span style={{ fontSize: 14, marginRight: 4 }}>+</span> Add Work
                  </Button>
                  <Button variant="secondary" onClick={() => setShowAddMaterialModal(true)} data-material-open>
                    <span style={{ fontSize: 14, marginRight: 4 }}>+</span> Add Material
                  </Button>
                </div>
              </div>
              {/* REPAIR-PREVIEW-PARITY — Altbestand: Werkstatt mit Gebühr ohne Zeile bleibt, wie sie ist. Nur auf ausdrücklichen Klick wird
                  daraus eine Arbeitszeile, über „Add Work" und seine Regeln (eine bezahlte Gebühr weist das Haus ab). */}
              {quelle.assignedWorkshopId && !quelle.hasWorkLines && kostenSicht.fee > 0.0005 && !repair.invoiceId && perm.canManageRepairs && (
                <div data-repair-legacy-fee style={{ background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 12, padding: '14px 16px', marginBottom: 12, display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}>Older repair — workshop fee without a work line</div>
                    <div style={{ fontSize: 12, color: '#4B5563', marginTop: 2 }}>{lieferantName(quelle.assignedWorkshopId)} · fee <Bhd v={kostenSicht.fee}/> · type was chosen by hand. Kept exactly as it is.</div>
                  </div>
                  <Button variant="secondary" disabled={w.busy} data-repair-legacy-convert onClick={async () => {
                    if (!(await window.confirm('Turn this workshop fee into a work line? The total cost stays the same.'))) return;
                    void handleAddLine({ supplierId: quelle.assignedWorkshopId as string, workType: 'service', description: 'Workshop fee (from older repair)', costAmount: kostenSicht.fee });
                  }}>Turn into a work line (optional)</Button>
                </div>
              )}
              {totalLineCount === 0 ? (
                <p style={{ fontSize: 13, color: '#6B7280', padding: '8px 0' }}>
                  No costs recorded yet. Add labor, diamond, stone or gold positions — A/P at the
                  supplier is booked automatically once the repair moves to In Progress.
                </p>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: '0.7fr 1.2fr 1.5fr 0.8fr 0.9fr 0.9fr 40px', gap: 10, fontSize: 12 }}>
                  <span className="text-overline">KIND</span>
                  <span className="text-overline">SUPPLIER</span>
                  <span className="text-overline">DESCRIPTION</span>
                  <span className="text-overline" style={{ textAlign: 'right' }}>COST/CT</span>
                  <span className="text-overline" style={{ textAlign: 'right' }}>COST</span>
                  <span className="text-overline">A/P</span>
                  <span />

                  {/* In-house Pseudo-Row (immer wenn repair_type internal/hybrid) */}
                  {showInHouseRow && (
                    <div style={{ display: 'contents' }}>
                      <span style={{ fontSize: 12, padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>🏠 In-house</span>
                      <span style={{ fontSize: 12, color: '#9CA3AF', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                        — own work
                      </span>
                      <span style={{ fontSize: 13, color: '#0F0F10', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                        Internal labor / own work
                      </span>
                      <span className="font-mono" style={{ fontSize: 12, color: '#6B7280', textAlign: 'right', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>—</span>
                      <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10', textAlign: 'right', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                        <Bhd v={inHouseCost}/>
                      </span>
                      <span style={{ fontSize: 11, color: '#9CA3AF', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>own cost</span>
                      <span style={{ borderTop: '1px solid #E5E9EE' }} />
                    </div>
                  )}

                  {/* Explizite Work/Material Lines */}
                  {kostenGruppen.map((g) => [
                    <div key={`kopf-${g.key}`} data-repair-cost-group={g.key} className="flex justify-between items-center" style={{ gridColumn: '1 / -1', paddingTop: 12 }}>
                      <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase', color: g.farbe }}>{g.titel}</span>
                      <span style={{ fontSize: 12, color: '#4B5563' }}>Subtotal <span className="font-mono"><Bhd v={g.zeilen.reduce((s, l) => s + (l.costAmount || 0), 0)}/></span></span>
                    </div>,
                    ...g.zeilen.map((l: RepairLine) => {
                    const km = COST_KIND_META[l.materialKind || l.workType || 'other'] || COST_KIND_META.other;
                    const sup = l.supplierId ? suppliers.find(s => s.id === l.supplierId) : null;
                    const supName = sup?.name || l.materialDetails?.supplierName;
                    // Eigene Arbeit heisst auch so: Kind „In-house", Quelle „Internal labor / own
                    // work", und die Beschreibung nennt die Arbeitsart samt Notiz. Nur Beschriftung
                    // — Betrag, Buchung und A/P-Spalte bleiben, was sie sind.
                    const eigeneArbeit = isOwnWorkLine(l);
                    const totalCt = (l.materialDetails?.ct || 0) * (l.materialDetails?.qty || 0);
                    const perCt = (l.materialKind === 'diamond' || l.materialKind === 'stone') && totalCt > 0
                      ? (l.costAmount || 0) / totalCt : 0;
                    // Goldsmith-Gold: keine supplierId auf Line (Gold-Schuld lebt als gold_payable),
                    // aber materialDetails.supplierName erinnert an den Goldsmith.
                    const isGoldDebt = l.materialKind === 'gold' && !l.supplierId
                      && (l.materialDetails?.weightGrams || 0) > 0 && !!l.materialDetails?.supplierName;
                    return (
                      <div key={l.id} style={{ display: 'contents' }}>
                        <span style={{ fontSize: 12, padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          {eigeneArbeit ? OWN_WORK_KIND : `${km.icon} ${km.label}`}
                        </span>
                        <span style={{ fontSize: 12, color: (supName && !eigeneArbeit) ? '#0F0F10' : '#9CA3AF',
                                       padding: '10px 0', borderTop: '1px solid #E5E9EE',
                                       cursor: (sup && !eigeneArbeit) ? 'pointer' : 'default' }}
                          onClick={() => !eigeneArbeit && sup && navigate(`/suppliers/${sup.id}`)}>
                          {eigeneArbeit ? OWN_WORK_SOURCE : (supName || '— own cost')}
                        </span>
                        <span style={{ fontSize: 13, color: '#0F0F10', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          {eigeneArbeit ? ownWorkDescription(l)
                            : l.materialKind ? materialDescription(l)
                            : (l.description || '—')}
                          <span style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3, fontSize: 11, color: '#6B7280' }} data-repair-line-cost-date-show={l.id}>
                            Cost date {l.costDate ? new Date(l.costDate + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}
                            {darfKostenDatum && l.status === 'OPEN' && (
                              <button type="button" className="cursor-pointer" data-repair-line-cost-date-edit={l.id}
                                style={{ fontSize: 11, padding: '1px 6px', border: '1px solid #D5D9DE', borderRadius: 4, background: 'transparent', color: '#4B5563' }}
                                onClick={() => {
                                  setKostenDatumEdit({
                                    lineId: l.id,
                                    label: eigeneArbeit ? ownWorkDescription(l) : (l.materialKind ? materialDescription(l) : (l.description || 'cost line')),
                                    current: l.costDate || '',
                                  });
                                  setKostenDatumNeu(l.costDate || kostenTagVorgabe);
                                  setKostenDatumGrund('');
                                }}>Edit date</button>
                            )}
                          </span>
                        </span>
                        <span className="font-mono" style={{ fontSize: 12, color: '#6B7280', textAlign: 'right', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          {perCt > 0 ? <Bhd v={perCt}/> : '—'}
                        </span>
                        <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10', textAlign: 'right', padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          <Bhd v={l.costAmount || 0}/>
                        </span>
                        <span style={{ fontSize: 11, padding: '10px 0', borderTop: '1px solid #E5E9EE' }}>
                          {isGoldDebt
                            ? <span style={{ color: '#7E5BEF' }} title="Goldsmith gold — gram debt, see Gold liabilities below">Gold debt</span>
                            : !l.supplierId
                            ? <span style={{ color: '#9CA3AF' }}>own cost</span>
                            : !l.expenseId
                            ? <span style={{ color: '#D97706' }}>pending</span>
                            : l.paymentStatus === 'PAID'
                              ? <span style={{ color: '#16A34A' }} title="Supplier expense fully paid">✓ Paid</span>
                              : (
                                // v0.7.7 — Klickbarer Chip: Unpaid/Partial -> oeffnet
                                // PayExpenseModal direkt aus Repair-Kontext.
                                <button
                                  onClick={() => setPayExpenseId(l.expenseId!)}
                                  data-repair-expense-pay={l.expenseId}
                                  className="cursor-pointer"
                                  style={{
                                    background: l.paymentStatus === 'PARTIALLY_PAID' ? 'rgba(217,119,6,0.08)' : 'rgba(15,15,16,0.04)',
                                    border: `1px solid ${l.paymentStatus === 'PARTIALLY_PAID' ? 'rgba(217,119,6,0.4)' : '#D5D9DE'}`,
                                    color: l.paymentStatus === 'PARTIALLY_PAID' ? '#D97706' : '#0F0F10',
                                    fontSize: 11, padding: '3px 10px', borderRadius: 4,
                                  }}
                                  title="Click to record payment for this supplier expense">
                                  {l.paymentStatus === 'PARTIALLY_PAID' ? 'Partial · Pay' : 'Unpaid · Pay'}
                                </button>
                              )}
                        </span>
                        <button
                          data-cancel-repair-line
                          onClick={async () => {
                            if (!(await window.confirm('Remove this entry? Any linked gold liability + supplier expense will also be removed.'))) return;
                            void zeileStornieren(l.id);
                          }}
                          className="cursor-pointer"
                          style={{ background: 'none', border: 'none', color: '#DC2626', borderTop: '1px solid #E5E9EE', padding: '10px 0' }}
                          title="Remove this cost / material">
                          <Trash2 size={14} />
                        </button>
                      </div>
                    );
                    }),
                    ...(g.key === 'material' ? [<p key="material-hinweis" style={{ gridColumn: '1 / -1', margin: '4px 0 0', fontSize: 11, color: '#4B5563' }}>A material supplier does not count as a workshop and does not change the work source.</p>] : []),
                  ])}
                </div>
              )}
              {/* Dieselbe Summe wie Marge, Einstand und Rechnung; eigene Kosten und Altgebühr nur, wenn es sie gibt. */}
              <div data-repair-cost-summary style={{ marginTop: 14, background: '#F2F7FA', borderRadius: 12, padding: '14px 16px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 12 }}>
                {[
                  { k: 'work', t: 'Work', v: kostenSicht.work },
                  { k: 'material', t: 'Material', v: kostenSicht.material },
                  ...(kostenSicht.own > 0.0005 ? [{ k: 'own', t: 'Own costs', v: kostenSicht.own }] : []),
                  ...(kostenSicht.fee > 0.0005 ? [{ k: 'fee', t: 'Workshop fee', v: kostenSicht.fee }] : []),
                  { k: 'total', t: 'Total actual', v: totalCost },
                  ...(repair.repairScope !== 'OWN' ? [{ k: 'charge', t: 'Charge', v: charge }, { k: 'margin', t: 'Margin', v: margin }] : []),
                ].map((f) => (
                  <div key={f.k}>
                    <div style={{ fontSize: 11, color: '#4B5563' }}>{f.t}</div>
                    <div className="font-mono" data-repair-cost-box={f.k} style={{ fontSize: 15, fontWeight: 600, color: f.k === 'margin' ? (margin >= 0 ? '#15803D' : '#B91C1C') : '#0F0F10' }}><Bhd v={f.v}/></div>
                  </div>
                ))}
              </div>
            </Card>
          </div>
            );
          })()}

          {/* PRE-G5 — GOLD USAGE HISTORY: was bei einem Goldeinsatz PASSIERT ist, auch wenn es
              nichts zu buchen gab. Bewusst getrennt von „GOLD DEBTS & CREDITS" und davor: erst was
              passiert ist, dann was daraus offen ist. */}
          <div style={{ marginTop: 20, gridColumn: '1 / -1' }}>
            <Card>
              <div className="flex justify-between items-center" style={{ marginBottom: 12 }}>
                <span className="text-overline">GOLD USAGE HISTORY ({repairGoldUsage.length})</span>
                <span style={{ fontSize: 11, color: '#9CA3AF' }}>record only — no debt, no credit</span>
              </div>
              {repairGoldUsage.length === 0 ? (
                <p style={{ fontSize: 13, color: '#6B7280', padding: '12px 0' }}>
                  No gold usage recorded for this repair.
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {repairGoldUsage.map((h) => {
                    const sup = h.supplierId ? suppliers.find(s => s.id === h.supplierId) : null;
                    return (
                      <div key={h.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                        gap: 10, padding: '8px 0', borderTop: '1px solid #E5E9EE', fontSize: 12 }}>
                        <span style={{ color: '#0F0F10' }}>
                          {h.source === 'workshop' ? `Workshop · ${sup?.name || '—'}` : 'Customer'}
                          <span className="font-mono" style={{ color: '#8A7548', marginLeft: 10 }}>{h.karat}</span>
                        </span>
                        <span className="font-mono" style={{ color: '#4B5563' }}>
                          {goldUsageLine(h)}
                        </span>
                        <span style={{ color: '#9CA3AF', fontSize: 11 }}>
                          {h.recordedAt ? h.recordedAt.slice(0, 16).replace('T', ' ') : '—'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          </div>

          {/* Plan repair-multi-supplier — Gold-Used Block (Workshop + Customer Gold).
              Workshop-Gold legt eine gold_payable an. Customer-Gold-Rest entweder
              zurueck, als Credit, oder vom Shop behalten. */}
          <div style={{ marginTop: 20, gridColumn: '1 / -1' }}>
            <Card>
              <div className="flex justify-between items-center" style={{ marginBottom: 12 }}>
                <span className="text-overline">
                  GOLD DEBTS & CREDITS ({repairGoldPayables.length + repairCustomerGoldCredits.length})
                </span>
                <button onClick={() => setShowAddGoldModal(true)} data-gold-usage-open
                  className="cursor-pointer"
                  style={{ padding: '6px 12px', fontSize: 12, borderRadius: 6,
                           border: '1px solid #C6A36D', background: 'rgba(198,163,109,0.08)', color: '#8A7548' }}>
                  + Add Gold Usage
                </button>
              </div>
              {repairGoldPayables.length === 0 && repairCustomerGoldCredits.length === 0 ? (
                <p style={{ fontSize: 13, color: '#6B7280', padding: '20px 0' }}>Nothing to settle — this repair created no gold debt and no customer gold credit.</p>
              ) : (
                <>
                  {repairGoldPayables.length > 0 && (
                    <div style={{ marginBottom: 16 }}>
                      <div style={{ fontSize: 11, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
                        Workshop Gold (we owe)
                      </div>
                      {repairGoldPayables.map(gp => {
                        const sup = suppliers.find(s => s.id === gp.supplierId);
                        const remaining = Math.max(0, gp.weightGrams - gp.fulfilledGrams);
                        return (
                          <div key={gp.id} className="flex justify-between" style={{
                            padding: '8px 12px', marginBottom: 6,
                            background: '#FAFBFC', border: '1px solid #E5E9EE', borderRadius: 6,
                            fontSize: 12,
                          }}>
                            <div>
                              <span style={{ color: '#0F0F10' }}>{sup?.name || '—'}</span>
                              <span className="font-mono" style={{ color: '#8A7548', marginLeft: 10 }}>
                                {remaining.toFixed(3)}g {gp.karat}
                              </span>
                              <span style={{ color: '#9CA3AF', marginLeft: 8, fontSize: 11 }}>
                                {/* CUSTOM-ORDER Review — Schuld (wir schulden Gold) und Forderung (unser Gold beim Goldschmied) unterscheiden. */}
                                · {gp.direction === 'they_owe' ? 'our gold at the goldsmith' : gp.settlementType === 'return_gold' ? 'we owe gold' : 'pay money'} · {gp.status}
                              </span>
                            </div>
                            {gp.status === 'OPEN' && remaining > 0 && gp.direction === 'they_owe' && (
                              <div style={{ display: 'flex', gap: 6 }}>
                                {/* CUSTOM-ORDER Review (C1) — der Goldschmied gibt UNSER Gold zurück: seine Balance ↓, unser Bestand ↑. */}
                                <button data-gold-settle-open="settle_supplier_return" onClick={() => setSettleModal({ open: true, mode: 'settle_supplier_return', payable: gp })}
                                  style={{ fontSize: 10, padding: '3px 8px', border: '1px solid #D5D9DE', borderRadius: 4, background: 'transparent', color: '#0F0F10', cursor: 'pointer' }}>
                                  Return gold
                                </button>
                              </div>
                            )}
                            {gp.status === 'OPEN' && remaining > 0 && gp.direction !== 'they_owe' && (
                              <div style={{ display: 'flex', gap: 6 }}>
                                {/* CUSTOM-ORDER C1 — „Settle" (return_gold) erhöhte unseren Bestand für eine Schuld, die WIR haben; entfällt.
                                    Beglichen wird mit Ladengold (Supplier Detail) oder in BHD. */}
                                <button data-gold-settle-open="convert_supplier_money" onClick={() => setSettleModal({ open: true, mode: 'convert_supplier_money', payable: gp })}
                                  style={{ fontSize: 10, padding: '3px 8px', border: '1px solid #C6A36D', borderRadius: 4, background: 'rgba(198,163,109,0.08)', color: '#8A7548', cursor: 'pointer' }}>
                                  → BHD
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {repairCustomerGoldCredits.length > 0 && (
                    <div>
                      <div style={{ fontSize: 11, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
                        Customer Gold (we owe customer)
                      </div>
                      {repairCustomerGoldCredits.map(gc => {
                        const remaining = Math.max(0, gc.weightGrams - gc.fulfilledGrams);
                        return (
                          <div key={gc.id} className="flex justify-between" style={{
                            padding: '8px 12px', marginBottom: 6,
                            background: '#FAFBFC', border: '1px solid #E5E9EE', borderRadius: 6,
                            fontSize: 12,
                          }}>
                            <div>
                              <span style={{ color: '#0F0F10' }}>{customer ? customerFullName(customer) : '—'}</span>
                              <span className="font-mono" style={{ color: '#8A7548', marginLeft: 10 }}>
                                {remaining.toFixed(3)}g {gc.karat}
                              </span>
                              <span style={{ color: '#9CA3AF', marginLeft: 8, fontSize: 11 }}>· credit · {gc.status}</span>
                            </div>
                            {gc.status === 'OPEN' && remaining > 0 && (
                              <div style={{ display: 'flex', gap: 6 }}>
                                <button data-gold-settle-open="return_customer" onClick={() => setSettleModal({ open: true, mode: 'return_customer', credit: gc })}
                                  style={{ fontSize: 10, padding: '3px 8px', border: '1px solid #D5D9DE', borderRadius: 4, background: 'transparent', color: '#0F0F10', cursor: 'pointer' }}>
                                  Return
                                </button>
                                <button data-gold-settle-open="convert_customer_money" onClick={() => setSettleModal({ open: true, mode: 'convert_customer_money', credit: gc })}
                                  style={{ fontSize: 10, padding: '3px 8px', border: '1px solid #C6A36D', borderRadius: 4, background: 'rgba(198,163,109,0.08)', color: '#8A7548', cursor: 'pointer' }}>
                                  → BHD
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </Card>
          </div>

        </div>
      </div>

      {customer && (
        <MessagePreviewModal
          open={showMessage}
          onClose={() => setShowMessage(false)}
          type="repair_ready"
          customerId={customer.id}
          customerName={customerFullName(customer)}
          customerPhone={customer.phone}
          customerWhatsapp={customer.whatsapp}
          productImage={fotos[0]?.url || product?.images?.[0]}
          productLabel={repairItemDisplayName(repair) || (product ? productDisplayName(product) : undefined)}
          details={`Voucher code: ${repair.voucherCode}. Repair: ${repair.repairNumber}.${repair.chargeToCustomer ? ` Amount due: ${repair.chargeToCustomer} BHD.` : ''}`}
          linkedEntityType="repair"
          linkedEntityId={repair.id}
        />
      )}

      {/* HOTFIX F2 — den richtigen bestehenden Kunden wählen; Nummer, Details, Bilder, Verlauf und Status bleiben. */}
      <Modal open={!!kundeWechsel} onClose={() => setKundeWechsel(null)} title="Change customer" width={480}>
        {kundeWechsel && (
          <div data-repair-change-customer-dialog style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <p style={{ fontSize: 13, color: '#4B5563' }}>
              Repair <strong style={{ color: '#0F0F10' }}>{repair.repairNumber}</strong> is currently assigned to{' '}
              <strong style={{ color: '#0F0F10' }}>{customer ? customerFullName(customer) : repair.customerId}</strong>.
              Number, details, photos, history and status stay as they are.
            </p>
            <SearchSelect
              label="CORRECT CLIENT"
              placeholder="Search clients..."
              options={customers.filter((c) => c.id !== repair.customerId).map((c) => ({
                id: c.id, label: customerFullName(c) || c.id, subtitle: c.phone || undefined,
              }))}
              value={kundeWechsel.customerId}
              onChange={(cid) => setKundeWechsel({ ...kundeWechsel, customerId: cid || '' })}
            />
            <Input label="REASON FOR THE CHANGE *" value={kundeWechsel.reason} data-repair-change-customer-reason
              onChange={(e) => setKundeWechsel({ ...kundeWechsel, reason: e.target.value })} placeholder="e.g. booked on the wrong client" />
            <div className="flex justify-end gap-3">
              <Button variant="ghost" onClick={() => setKundeWechsel(null)}>Cancel</Button>
              <Button variant="primary" data-repair-change-customer-confirm onClick={kundeWechselnSpeichern}
                disabled={!kundeWechsel.customerId || kundeWechsel.reason.trim().length < 3}>
                Change customer
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete Repair" width={400}>
        <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 20 }}>
          Delete repair <strong style={{ color: '#0F0F10' }}>{repair.repairNumber}</strong>? This cannot be undone.
        </p>
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="danger" onClick={handleDelete}>Delete</Button>
        </div>
      </Modal>

      <HistoryDrawer
        open={showHistory}
        onClose={() => setShowHistory(false)}
        entityType="repairs"
        entityId={repair.id}
        title={`History · ${repair.repairNumber}`}
      />

      <NumberTypeDialog
        open={numberDialogOpen}
        variant="repair"
        onCancel={() => setNumberDialogOpen(false)}
        onConfirm={executeRepairInvoiceCreate}
      />

      {/* v0.7.6 — Tax-Scheme-Dialog vor Convert. User kann ZERO ↔ VAT_10
          umschalten ohne Repair vorher zu editieren. */}
      <Modal open={taxSchemeDialog} onClose={() => setTaxSchemeDialog(false)} title="Choose Tax Scheme" width={460}>
        <p style={{ fontSize: 13, color: '#4B5563', marginBottom: 14 }}>
          Pick the tax scheme for this invoice. <strong>VAT 10%</strong> decomposes the gross
          charge into net + VAT. <strong>Zero</strong> treats the full amount as VAT-free.
        </p>
        {/* REPAIR-PICKUP-DATE — der Rechnungstag: abgeholt → der Abholtag, sonst heute (änderbar; die VAT-Sperre gilt). */}
        <div style={{ marginBottom: 14 }} data-repair-invoice-date>
          <Input label="INVOICE DATE" type="date" value={rechnungsDatum} max={latestBusinessDate()}
            onChange={e => setRechnungsDatum(e.target.value)} data-repair-invoice-date-input />
          <p style={{ fontSize: 11, color: '#6B7280', marginTop: 4 }}>
            {repair.status === 'picked_up' ? 'Suggested: the day the client picked up.' : 'Suggested: today.'}
          </p>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 18 }}>
          {REPAIR_TAX_SCHEMES.map(s => (
            <label key={s}
              style={{ display: 'flex', gap: 10, padding: 12, borderRadius: 6,
                       border: `1px solid ${pendingTaxScheme === s ? '#715DE3' : '#D5D9DE'}`,
                       background: pendingTaxScheme === s ? 'rgba(113,93,227,0.04)' : 'transparent',
                       cursor: 'pointer' }}>
              <input type="radio" checked={pendingTaxScheme === s}
                onChange={() => setPendingTaxScheme(s)} style={{ marginTop: 2 }} />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, color: '#0F0F10', fontWeight: 500 }}>
                  {s === 'ZERO' ? '0% (No VAT)' : 'VAT 10%'}
                </div>
                <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>
                  {s === 'ZERO'
                    ? 'No VAT booking — full charge is net.'
                    : 'Charge is gross. Decomposed: net = charge / 1.10, VAT = charge − net.'}
                </div>
              </div>
            </label>
          ))}
        </div>
        <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
          <Button variant="ghost" onClick={() => setTaxSchemeDialog(false)}>Cancel</Button>
          <Button variant="primary" onClick={confirmTaxSchemeAndProceed} disabled={!rechnungsDatum}>Next: Choose Number Type</Button>
        </div>
      </Modal>

      {statusFrage && (
        <RepairStatusDialog
          repair={repair}
          target={statusFrage === 'REOPEN' ? null : statusFrage}
          reopenTargets={repair.status === 'returned' ? reopenZiele : []}
          busy={w.busy}
          error={w.fehler}
          onClose={() => { setStatusFrage(null); w.clear(); }}
          onConfirm={(s) => void statusFrageBestaetigen(s)}
        />
      )}

      {/* Plan repair-multi-supplier — Add-Line Modal */}
      <RepairQuickEditModal repairId={quickEditOpen ? (id ?? null) : null} onClose={() => { setQuickEditOpen(false); loadRepairs(); loadRepairLines(); }} />

      <Modal open={showAddLineModal} onClose={() => setShowAddLineModal(false)} title="Add Work Line" width={520}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ padding: '10px 12px', background: '#F2F7FA', border: '1px solid #E5E9EE', borderRadius: 6, fontSize: 12, color: '#4B5563', lineHeight: 1.5 }}>
            Pick <strong>In-house</strong> for your own staff (no payable) or <strong>External workshop</strong> for
            work sent out (payable to the workshop). In-house / External / Hybrid follows from the work lines.
            Material and parts are added with “+ Add Material”.
          </div>
          {/* R4C.4 — die Arbeitsart aus derselben Liste, die auch der Fernbefehl prüft. */}
          <RepairWorkLineForm draft={newLineForm} onChange={setNewLineForm} onCancel={() => setShowAddLineModal(false)}
            onSubmit={(v) => void handleAddLine(v)} suppliers={suppliers} busy={w.busy} showDueDate
            prefix="repair-line" saveAttr="add-repair-line" defaultCostDate={kostenTagVorgabe} costDatePrompt={kostenTagHinweis} maxCostDate={bahrainTodayIso()} />
        </div>
      </Modal>

      {/* Plan repair-multi-supplier — Add-Gold Modal */}
      <Modal open={showAddGoldModal} onClose={() => setShowAddGoldModal(false)} title="Add Gold Usage" width={540}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>GOLD SOURCE</span>
            <div style={{ display: 'flex', gap: 8 }}>
              {(['workshop', 'customer'] as const).map(src => (
                <button key={src} type="button" data-gold-usage-source={src}
                  onClick={() => setNewGoldForm({ ...newGoldForm, source: src })}
                  style={{ padding: '8px 14px', fontSize: 13, borderRadius: 6,
                           border: `1px solid ${newGoldForm.source === src ? '#715DE3' : '#D5D9DE'}`,
                           background: newGoldForm.source === src ? 'rgba(113,93,227,0.06)' : 'transparent',
                           color: newGoldForm.source === src ? '#715DE3' : '#6B7280',
                           cursor: 'pointer' }}>
                  {src === 'workshop' ? 'Workshop/Supplier Gold' : 'Customer Gold'}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            <Input label="WEIGHT RECEIVED (g)" type="number" step="0.001" data-gold-usage-received
              value={newGoldForm.receivedG}
              onChange={e => setNewGoldForm({ ...newGoldForm, receivedG: e.target.value })} />
            <div>
              <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>KARAT</span>
              <select value={newGoldForm.karat} data-gold-usage-karat
                onChange={e => setNewGoldForm({ ...newGoldForm, karat: e.target.value })}
                style={{ width: '100%', padding: '9px 12px', fontSize: 13, border: '1px solid #D5D9DE', borderRadius: 6, background: '#F2F7FA' }}>
                {/* R6D — genau die Karate, deren Reinheit das Haus kennt (purity.ts) — dieselbe Liste prueft der Kern. */}
                {Object.keys(KARAT_PURITY).map(k => (
                  <option key={k} value={k}>{k}</option>
                ))}
              </select>
            </div>
          </div>

          {newGoldForm.source === 'workshop' ? (
            <>
              {/* R6D — Workshop-Gold ist eine Schuld bei einem ECHTEN Lieferanten: „In-house" gehoert
                  nicht in diese Auswahl (vorher entstand damit eine Schuld bei „__INHOUSE__"). */}
              <div data-gold-usage-supplier>
                <SearchSelect
                  label="SUPPLIER / GOLDSMITH"
                  placeholder="Pick supplier..."
                  options={goldWerkstattOptionen}
                  value={newGoldForm.supplierId}
                  onChange={sid => setNewGoldForm({ ...newGoldForm, supplierId: sid })}
                />
                {keineWerkstatt && (
                  <p data-repair-no-workshop-hint style={{ fontSize: 11, color: '#B45309', marginTop: 6, lineHeight: 1.4 }}>{NO_WORKSHOP_HINT}</p>
                )}
              </div>
              <div>
                <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>SETTLEMENT TYPE</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  {(['return_gold', 'pay_money'] as const).map(st => (
                    <button key={st} type="button" data-gold-usage-settlement={st}
                      onClick={() => setNewGoldForm({ ...newGoldForm, settlementType: st })}
                      style={{ padding: '8px 14px', fontSize: 13, borderRadius: 6,
                               border: `1px solid ${newGoldForm.settlementType === st ? '#715DE3' : '#D5D9DE'}`,
                               background: newGoldForm.settlementType === st ? 'rgba(113,93,227,0.06)' : 'transparent',
                               color: newGoldForm.settlementType === st ? '#715DE3' : '#6B7280',
                               cursor: 'pointer' }}>
                      {st === 'return_gold' ? 'Return Gold' : 'Pay Money'}
                    </button>
                  ))}
                </div>
                <p style={{ fontSize: 11, color: '#9CA3AF', marginTop: 6 }}>
                  Return Gold = wir schulden dem Workshop {newGoldForm.receivedG || '—'}g Gold zurueck (kein BHD-Eintrag bis zur Konvertierung).
                  Pay Money = wir verhandeln spaeter einen BHD-Betrag fuer das Gold.
                </p>
              </div>
            </>
          ) : (
            <>
              <Input label="WEIGHT USED IN REPAIR (g)" type="number" step="0.001" data-gold-usage-used
                value={newGoldForm.usedG}
                onChange={e => setNewGoldForm({ ...newGoldForm, usedG: e.target.value })} />
              <div>
                <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>LEFTOVER DESTINATION</span>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {(['return', 'credit', 'shop_keep'] as const).map(d => (
                    <button key={d} type="button" data-gold-usage-leftover={d}
                      onClick={() => setNewGoldForm({ ...newGoldForm, leftoverDest: d })}
                      style={{ padding: '8px 14px', fontSize: 13, borderRadius: 6,
                               border: `1px solid ${newGoldForm.leftoverDest === d ? '#715DE3' : '#D5D9DE'}`,
                               background: newGoldForm.leftoverDest === d ? 'rgba(113,93,227,0.06)' : 'transparent',
                               color: newGoldForm.leftoverDest === d ? '#715DE3' : '#6B7280',
                               cursor: 'pointer' }}>
                      {d === 'return' ? 'Return to Customer' : d === 'credit' ? 'Customer Credit' : 'Shop Keeps'}
                    </button>
                  ))}
                </div>
                {newGoldForm.leftoverDest === 'shop_keep' && (
                  <p style={{ fontSize: 11, color: '#16A34A', marginTop: 6 }}>
                    Shop behaelt den Rest. Wird ins Shop-Gold-Inventar (precious_metals) gebucht.
                  </p>
                )}
              </div>
            </>
          )}

          {w.fehler && (
            <div data-gold-usage-error style={{ padding: '8px 10px', background: 'rgba(220,38,38,0.06)',
              border: '1px solid rgba(220,38,38,0.3)', borderRadius: 6, fontSize: 12, color: '#DC2626' }}>{w.fehler}</div>
          )}
          <div className="flex justify-end gap-3" style={{ paddingTop: 10, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowAddGoldModal(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleAddGold()} data-gold-usage-save
              disabled={w.busy || !parseFloat(newGoldForm.receivedG) ||
                        (newGoldForm.source === 'workshop' && !newGoldForm.supplierId)}>
              Add Gold Usage
            </Button>
          </div>
        </div>
      </Modal>

      <SettleGoldModal
        open={settleModal.open}
        mode={settleModal.mode}
        payable={settleModal.payable}
        credit={settleModal.credit}
        repairId={repair.id}
        onClose={() => setSettleModal({ open: false, mode: 'settle_supplier_return' })}
      />

      {/* v0.7.7 — Pay-Modal: oeffnet vom A/P-Chip-Klick aus. recordExpensePayment
          triggert Cross-Store-Reload (Repair-Lines + Order-Lines), sodass nach
          Submit der Chip live auf ✓ Paid flippt. */}
      <PayExpenseModal
        expenseId={payExpenseId}
        onClose={() => setPayExpenseId(null)}
      />

      {/* v0.2.1 — AddMaterialModal: Diamond/Stone/Gold-Piece -> repair_line */}
      <AddMaterialModal
        open={showAddMaterialModal}
        onClose={() => setShowAddMaterialModal(false)}
        showCustomerPrice={false}
        ownStockNote={IN_HOUSE_LINE_NOTE}
        busy={w.busy}
        submitError={w.fehler}
        onSubmitAll={handleAddMaterial}
        costDate={materialCostDate || kostenTagVorgabe}
        onCostDateChange={setMaterialCostDate}
        maxCostDate={bahrainTodayIso()}
        costDatePrompt={kostenTagHinweis}
      />

      {/* Owner 12.11.2026 — „Edit cost date": auch nach Zahlung; Betrag, Lager, Partneranteile und Zahlungstag bleiben. */}
      <Modal open={!!kostenDatumEdit} onClose={() => setKostenDatumEdit(null)} title="Edit cost date" width={460}>
        {kostenDatumEdit && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-repair-cost-date-dialog>
            <div style={{ fontSize: 12, color: '#4B5563' }}>
              {kostenDatumEdit.label} · current cost date <strong>{kostenDatumEdit.current || '—'}</strong>
            </div>
            <Input required label="NEW COST DATE" type="date" value={kostenDatumNeu} max={bahrainTodayIso()} disabled={w.busy}
              onChange={(e) => setKostenDatumNeu(e.target.value)} data-repair-cost-date-input />
            <Input required label="REASON" placeholder="e.g. workshop invoice is dated 04.11." value={kostenDatumGrund} disabled={w.busy}
              onChange={(e) => setKostenDatumGrund(e.target.value)} data-repair-cost-date-reason />
            <p style={{ fontSize: 11, color: '#6B7280', margin: 0, lineHeight: 1.45 }}>
              Only the day of this cost moves — the amount, the item cost, partner shares and any payment date stay as they are.
            </p>
            {kostenDatumFehler && (kostenDatumGrund !== '' || kostenDatumNeu !== kostenDatumEdit.current) && (
              <div style={{ fontSize: 12, color: '#B45309' }} data-repair-cost-date-hint>{kostenDatumFehler}</div>
            )}
            <WriteError text={w.fehler} />
            <div className="flex justify-end gap-3" style={{ paddingTop: 10, borderTop: '1px solid #E5E9EE' }}>
              <Button variant="ghost" onClick={() => setKostenDatumEdit(null)} disabled={w.busy}>Cancel</Button>
              <Button variant="primary" onClick={() => void handleKostenDatum()} disabled={!!kostenDatumFehler || w.busy} data-repair-cost-date-save>
                {w.busy ? 'Saving…' : 'Save cost date'}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Plan §Repair §Item-Details Edit-Mode: kategorie-basierte Item-Editor-Komponente.
// Wiederverwendet die REPAIR_FIELDS-Config (geteilt mit RepairList).
// ──────────────────────────────────────────────────────────────────────────
interface RepairItemEditorProps {
  form: Partial<Repair>;
  setForm: (v: Partial<Repair>) => void;
  categories: Array<{ id: string; name: string; color: string }>;
}
function RepairItemEditor({ form, setForm, categories }: RepairItemEditorProps) {
  const activeFields: RepairFieldDef[] = form.itemCategoryId ? (REPAIR_FIELDS[form.itemCategoryId] || []) : [];

  function setAttr(key: string, value: string | number | boolean) {
    setForm({ ...form, itemAttributes: { ...(form.itemAttributes || {}), [key]: value } });
  }
  function setCore(field: NonNullable<RepairFieldDef['coreField']>, value: string) {
    setForm({ ...form, [field]: value });
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Kategorie-Chips */}
      <div>
        <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>CATEGORY</span>
        <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
          {categories.map(cat => {
            const active = form.itemCategoryId === cat.id;
            return (
              <button key={cat.id}
                onClick={() => setForm({ ...form, itemCategoryId: cat.id, itemAttributes: {} })}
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
      </div>

      {/* Kategoriespezifische Felder */}
      {activeFields.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          {activeFields.map(field => {
            // v0.7.15 — Conditional Visibility (dependsOn).
            if (field.dependsOn) {
              const depVal = form.itemAttributes?.[field.dependsOn.key];
              if (!depVal || !field.dependsOn.valueIncludes.includes(String(depVal))) return null;
            }
            if (field.key === 'diamond_weight' && stonesApply(form.itemCategoryId)) return null;
            // DISPLAY-NAME — bei Gold-Diamond Jewellery keine Marke/kein Modell (ein gespeicherter Wert bleibt sichtbar).
            if ((field.coreField === 'itemBrand' || field.coreField === 'itemModel') && brandModelHidden(form.itemCategoryId) && !form.itemBrand && !form.itemModel) return null;
            if (field.type === 'stones') {
              return <StonesEditor key={field.key} value={form.itemAttributes?.stones} attributes={form.itemAttributes as Record<string, unknown>}
                onChange={(rows) => setForm({ ...form, itemAttributes: { ...(form.itemAttributes || {}), stones: rows as never } })} />;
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
                          onClick={() => field.coreField ? setCore(field.coreField, opt) : setAttr(field.key, opt)}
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
            // v0.7.15 — Boolean → Yes/No-Toggle.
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
                          onClick={() => setAttr(field.key, opt)}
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
                value={String(value)}
                onChange={e => {
                  const v = field.type === 'number' ? Number(e.target.value) : e.target.value;
                  if (field.coreField) setCore(field.coreField, String(v));
                  else setAttr(field.key, v);
                }}
              />
            );
          })}
        </div>
      )}

      {/* Generic Brand/Model fallback wenn keine Kategorie */}
      {!form.itemCategoryId && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          <Input label="BRAND" value={form.itemBrand || ''} onChange={e => setForm({ ...form, itemBrand: e.target.value })} />
          <Input label="MODEL" value={form.itemModel || ''} onChange={e => setForm({ ...form, itemModel: e.target.value })} />
        </div>
      )}

      <Input label="ITEM DESCRIPTION (OPTIONAL)" value={form.itemDescription || ''}
        onChange={e => setForm({ ...form, itemDescription: e.target.value })} />
    </div>
  );
}
