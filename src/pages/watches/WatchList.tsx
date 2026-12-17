import { useEffect, useMemo, useRef, useState } from 'react';
import { deleteProductsOnPrimary } from '@/core/data/store-actions-on-primary';
import { applyChoiceSelection } from '@/core/products/choice-value';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Package, Trash2, X, Check, Link2, Tag } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { StockCheckInventoryModal } from '@/components/products/StockCheckInventoryModal';
import { ProductPriceModal } from '@/components/products/ProductPriceModal';
import { Button } from '@/components/ui/Button';
import { usePermission } from '@/hooks/usePermission';
import { Card } from '@/components/ui/Card';
import { StatusDot } from '@/components/ui/StatusDot';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { SkuInput } from '@/components/ui/SkuInput';
import { ImageUpload } from '@/components/ui/ImageUpload';
import { DuplicateWarningModal, DuplicateHintLine, splitDuplicates, type DuplicateMatch } from '@/components/ui/DuplicateWarningModal';
import { duplicateConflictKey } from '@/core/products/duplicate-dismiss';
import { duplicateFingerprint, fingerprintAfterCopy, copiedAttributes } from '@/core/products/duplicate-dismiss';
import { buildBatchTagsZpl, tagProblem } from '@/core/print/zpl-tag';
import { printRawZpl, canRawPrint, getTagPrinterName, setTagPrinterName } from '@/core/print/raw-print';
import { useProductStore, categoryDefinitionsForExport } from '@/stores/productStore';
import { validateProductFields, blockingIssues, editableAttributes, isBrandRequired } from '@/core/products/field-contract';
import { buildSkuSeed, skuIsEmpty } from '@/core/products/sku-allocation';
import { useAuthStore } from '@/stores/authStore';
import { currentBranchId } from '@/core/db/helpers';
import { resolvePrimaryImageForExport } from '@/core/media/product-image-export';
import { buildCollectionWorkbookBuffer } from '@/core/media/collection-workbook';
import { CollectionProductThumb } from '@/components/products/CollectionProductThumb';
import { ModelCard } from '@/components/products/models/ModelCard';
import { PartnerTag, usePartnerTags } from '@/components/partners/PartnerTag';
import { matchesPartnerFilter, type PartnerFilter } from '@/core/partners/partner-tags';
import { GroupItemsModal } from '@/components/products/models/GroupItemsModal';
import { modelMembers, summarizeModel, variantImageSegments } from '@/core/products/product-models-view';
import { useProductImageKeys } from '@/hooks/useProductImageKeys';
import { modelCompatibilityReason, modelDisplayName, type VariantIntent } from '@/core/products/product-models';
import { variantSeed, sameKarat, karatSearchTerms } from '@/core/products/variant-seed';
import { candidateOfProduct } from '@/core/products/product-models-view';
import { createVariantOnPrimary, loadVariantGallery } from '@/core/products/product-models-primary';
import { decideProductCreateUi, type ProductCreateResult } from '@/core/media/product-media-create';
import { SKU_TAKEN, skuTakenMessage } from '@/core/products/sku-unique';
import { planProductCreate, productCreateRefusal, productCreateRequest } from '@/core/products/product-create';
import { useSharedWrites } from '@/core/data/shared-write';
import { primaryOnlyDeleteProps, blockDeleteOnClient, primaryOnlyLocked, primaryOnlyText } from '@/core/data/primary-only';
import { WriteError } from '@/components/shared/WriteError';
import { stageDataUrls, StagingUploadError } from '@/core/bridge/client-staging-upload';
import { matchesDeepAllWords } from '@/core/utils/deep-search';
import { cardAttributeText } from '@/core/utils/product-format';
import { getStockAggregates, summarizeInventory, isOwnStockAsset, type LotAggregate } from '@/core/lots/lot-queries';
import { exportFile } from '@/core/utils/export-file';
import type { Product, TaxScheme, StockStatus, Category } from '@/core/models/types';
import { useListState } from '@/hooks/useListNav';
import { sortRows } from '@/core/utils/list-sort';
import type { AiCategoryId } from '@/core/ai/ai-service';
import { Bhd } from '@/components/ui/Bhd';
// CENTRAL-UI-PARITY R2D — Mandant und Artikelhistorie ohne eigene Abfrage in der Seite.
import { sessionTenantId } from '@/core/data/shared-read';
import { lotAggregatesFor } from '@/core/data/domain-reads';
import { useSharedRead } from '@/core/data/shared-read';
import { useAiIdentifyGate } from '@/core/ai/ai-availability';
import { PhotoSearchModal } from '@/components/products/PhotoSearchModal';

import { Camera } from 'lucide-react';
import { productDisplayName, productDisplayLines, nameFromAttributes, brandModelHidden } from '@/core/products/display-name';
import { StonesEditor } from '@/components/products/StonesEditor';
import { mergeAiAttributes } from '@/core/products/stones';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

function FilterGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center" style={{ gap: 8, flexWrap: 'wrap' }}>
      <span className="text-overline" style={{ color: '#6B7280', marginRight: 4 }}>{label}</span>
      {children}
    </div>
  );
}

// Echtes .xlsx via ExcelJS — Bilder werden als binary in xl/media/ eingebettet
// und von Excel nativ in der Zelle gerendert. Der frühere HTML-zu-.xls-Hack
// scheiterte daran, dass Excel <img src="data:..."> als verknüpftes externes Bild
// behandelt und mit "linked image cannot be displayed" verweigerte.
async function exportProductsToExcel(items: Product[], categories: Category[]) {
  const today = new Date().toISOString().split('T')[0];
  const cat = (id: string) => categories.find(c => c.id === id)?.name || '';
  // Phase 7 — Lot-Aggregat einmal vorab fuer alle exportierten Produkte ziehen,
  // damit Total-Row + per-row "Purchase Price" das echte Bestands-Mittel zeigen
  // (statt single product.purchase_price).
  const lotAgg = getStockAggregates(items.map(p => p.id));

  // MEDIA-CONSUMERS-EXPORT — authorised media scope for the canonical resolver
  // (media-pipeline products keep images='[]'). Derived once; missing scope falls
  // back to the legacy column only (no cross-scope read).
  // CENTRAL-UI-PARITY R2D — der Mandant kommt aus einer Quelle, die es auf BEIDEN Rechnern
  // gibt: am Primary aus der Filialtabelle, auf einem Client aus dem geprueften Ausweis.
  let mediaScope: { tenantId: string | undefined; branchId: string | undefined } = { tenantId: undefined, branchId: undefined };
  try {
    const b = currentBranchId();
    mediaScope = { branchId: b || undefined, tenantId: sessionTenantId(b || undefined) };
  } catch { /* no scope → legacy-only export */ }

  // Die Artikeldetails werden mit ALLEN bekannten Kategorie-Definitionen ausgelegt (auch deaktivierte) — wie die App
  // einen bestehenden Artikel liest; ohne Schema die aktive Auswahl.
  const buffer = await buildCollectionWorkbookBuffer(items, {
    lotAgg,
    categoryName: cat,
    resolveImage: resolvePrimaryImageForExport,
    scope: mediaScope,
    categories: categoryDefinitionsForExport(),
  });
  await exportFile(
    `LATAIF_Collection_${today}.xlsx`,
    new Uint8Array(buffer),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
}

// Per-card price toggle: each product card holds its own Cost/Asking state.
// Phase 7: bei Multi-Lot zeigt die Cost-Ansicht den Total-Wert mit Range-Untertitel,
// statt nur den single product.purchase_price (irrefuehrend bei Qty 2 / 2 Preisen).
function CardPrice({ product, lot }: { product: Product; lot?: LotAggregate }) {
  const [mode, setMode] = useState<'cost' | 'asking'>('cost');
  const multiLot = lot && lot.lotCount > 1;
  let mainValue: number;
  if (mode === 'asking') {
    mainValue = product.plannedSalePrice || product.purchasePrice;
  } else if (lot) {
    mainValue = multiLot ? lot.totalValue : lot.weightedAvg;
  } else {
    mainValue = product.purchasePrice;
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
        <span className="font-display" style={{ fontSize: 18, color: '#0F0F10' }}><Bhd v={mainValue}/></span>
        <span style={{ fontSize: 10, color: '#6B7280' }}>BHD{mode === 'cost' && multiLot ? ' · total' : ''}</span>
        <div className="flex" onClick={(e) => { e.stopPropagation(); }}
          style={{ border: '1px solid #E5E9EE', borderRadius: 999, padding: 1 }}>
          {(['cost', 'asking'] as const).map(m => (
            <button key={m} onClick={(e) => { e.stopPropagation(); setMode(m); }}
              className="cursor-pointer transition-all"
              style={{
                padding: '2px 8px', borderRadius: 999, fontSize: 9, border: 'none',
                background: mode === m ? '#0F0F10' : 'transparent',
                color: mode === m ? '#FFFFFF' : '#6B7280',
                textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 500,
              }}>
              {m === 'cost' ? 'Cost' : 'Asking'}
            </button>
          ))}
        </div>
      </div>
      {mode === 'cost' && multiLot && (
        <span style={{ fontSize: 10, color: '#AA956E' }}>
          {lot!.lotCount} Lots · <Bhd v={lot!.minCost}/>–<Bhd v={lot!.maxCost}/> BHD
        </span>
      )}
    </div>
  );
}

export function WatchList() {
  const navigate = useNavigate();
  const perm = usePermission();
  const {
    products, productModels, categories, loadProducts, loadCategories, createProductWithMedia,
    allocateSkuOnCreate,
    isSkuTaken, findPossibleDuplicates, getProductLinks,
  } = useProductStore();
  // LIST NAVIGATION UX (v0.8.98) — Suche, Kategorie und Status je Verlaufsschritt (gemeinsame Lösung aller Listen):
  // nach „Back" genau wie verlassen und im Suchfeld sichtbar; nach normaler Navigation frisch. Vorher lag die Suche
  // im Store — sie blieb unsichtbar aktiv, während das Feld leer war.
  const [searchQuery, setSearchQuery] = useListState('searchQuery', '');
  const [filterCategory, setFilterCategory] = useListState('filterCategory', '');
  const [filterStatus, setFilterStatus] = useListState<StockStatus | ''>('filterStatus', '');
  // PARTNER-INTEGRATION — All / Own (ohne Partner) / Partner items, optional ein Partner.
  const [filterPartner, setFilterPartner] = useListState<PartnerFilter>('filterPartner', 'all');
  const [filterPartnerId, setFilterPartnerId] = useListState('filterPartnerId', '');
  const partnerTags = usePartnerTags();
  const partnerNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const list of partnerTags.values()) for (const t of list) m.set(t.partnerId, t.name);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [partnerTags]);
  // MOBILE-04B2A10 — authorised media scope for the collection thumbnails,
  // derived ONCE (not per card). Same derivation as ProductDetail: branchId from
  // the session, tenantId = branches.tenant_id (DB-authoritative). Missing either
  // → the thumb falls back to the legacy column / placeholder, never a default.
  const sessionBranchId = useAuthStore(s => s.session?.branchId);
  const mediaTenantId = useMemo(() => sessionTenantId(sessionBranchId), [sessionBranchId]);
  const [showNew, setShowNew] = useState(false);
  // Verkaufs- und Mindestpreis direkt aus der Karte (Owner-Anforderung; auch bei Artikeln aus Einkäufen).
  const [preisArtikelId, setPreisArtikelId] = useState<string | null>(null);
  // MEDIA-04A-3B2B — create-with-media flow state.
  const [createBusy, setCreateBusy] = useState(false);
  const [createWarning, setCreateWarning] = useState<string | null>(null);
  const [retryProductId, setRetryProductId] = useState<string | null>(null);
  /** SKU-UNIFY — the number this create already CLAIMED. Held across an image retry so the second
   *  attempt reuses it instead of burning a second number on the same product. */
  const [retrySku, setRetrySku] = useState<string>('');
  /** Synchronous double-submit guard — see `runCreate`. */
  const createInFlight = useRef(false);
  // CENTRAL-UI-PARITY R5B — dieselbe Maske, zwei Anschlüsse hinter dem Anlegen.
  const w = useSharedWrites();
  const [selectedCat, setSelectedCat] = useState<Category | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // 2026-05-16 — Ownership-Filter: Default 'own' (eigene Ware), zusaetzlich
  // 'consignment' (nur Kommissionsware) und 'all' (alles). Filtert ueber
  // product.sourceType, damit auch bereits verkaufte Consignment-Items
  // korrekt zugeordnet bleiben.
  const [filterOwnership, setFilterOwnership] = useListState<'own' | 'consignment' | 'all'>('filterOwnership', 'own');
  // ARTIKELVARIANTEN — Ansicht: ein Modell als eine Karte (Standard) oder jeder Artikel einzeln.
  const [collectionView, setCollectionView] = useListState<'grouped' | 'single'>('collectionView', 'grouped');
  // UX-0136 — Sortierung der Karten (bleibt beim Zurückgehen); '' = bisherige Reihenfolge.
  const [collectionSort, setCollectionSort] = useListState<string>('collectionSort', '');
  const [groupItemsOpen, setGroupItemsOpen] = useState(false);
  // ARTIKELVARIANTEN — „Add variant": dieselbe New-Item-Maske, vorbefüllt aus dem Modell; danach Zuordnung (+ Modellbild).
  // PURCHASE ADD VARIANT — modelKey fehlt, wenn der Ausgangsartikel noch zu keinem Modell gehört (beim Speichern entsteht es).
  // reusePhoto: 'auto' = übernehmen, solange Karat & Color gleich bleiben; 'yes'/'no' = ausdrücklich gewählt.
  const [variantCtx, setVariantCtx] = useState<null | { modelKey: string | null; modelName: string; templateId: string; reusePhoto: 'auto' | 'yes' | 'no'; karatConfirmed: boolean }>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const [form, setForm] = useState<Partial<Product>>({
    condition: '', taxScheme: 'MARGIN', scopeOfDelivery: [], purchaseCurrency: 'BHD', attributes: {},
  });
  // R7B PP-3 — auf PC2 erkennt der Primary; der Knopf weiß VOR dem Klick, ob das geht.
  const aiGate = useAiIdentifyGate((form.images || []).length > 0);
  // Duplicate Detection — Matches werden gefüllt, wenn handleCreate ein
  // mögliches Duplikat erkennt; User entscheidet "Cancel" oder "Create anyway".
  const [duplicateMatches, setDuplicateMatches] = useState<DuplicateMatch[]>([]);
  // v0.8.113 — weiche Treffer (stiller Hinweis) und ob das Fenster nur zum Vergleichen offen ist.
  const [duplicateHints, setDuplicateHints] = useState<DuplicateMatch[]>([]);
  const [duplicateCompare, setDuplicateCompare] = useState(false);
  // v0.8.113 — der Konflikt, den das offene Popup zeigt, und der zuletzt beantwortete: derselbe kommt nicht noch einmal.
  const pendingDupKey = useRef('');
  const confirmedDupKey = useRef('');
  // Live-Duplicate-Check beim Tippen — Debounce 800ms. Refs verhindern
  // Wiederöffnen für dieselbe Eingabe nach Cancel.
  const lastCheckedFp = useRef('');
  const lastDismissedFp = useRef('');
  // MEDIA-04A-3B2C3-R1: AI stale/supersession guard.
  const aiReqRef = useRef(0);
  const aiMountedRef = useRef(true);
  useEffect(() => { aiMountedRef.current = true; return () => { aiMountedRef.current = false; }; }, []);
  const aiImgRef = useRef<string | undefined>(undefined);
  aiImgRef.current = form.images?.[0];

  // ── Multi-Select + Delete (v0.7.20) ──
  // selectMode aktiviert Checkboxen auf den Karten. linksMap haelt pro Produkt
  // die Verknuepfungen (leeres Array = loeschbar); verknuepfte Produkte sind
  // nicht selektierbar und zeigen ein Link-Badge. confirmDelete oeffnet den
  // Bestaetigungs-Dialog. deleteResult zeigt das Ergebnis nach dem Loeschen.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [linksMap, setLinksMap] = useState<Map<string, { label: string; count: number }[]>>(new Map());
  const [confirmDelete, setConfirmDelete] = useState(false);
  // v0.7.28 — ZPL-Tag-Druck: eigener Auswahl-Modus (alle Produkte wählbar, KEINE
  // Link-Sperre wie beim Löschen). Markierte Produkte → Batch-Druck (gerade Anzahl).
  const [printMode, setPrintMode] = useState(false);
  const [inventoryOpen, setInventoryOpen] = useState(false);
  // v0.8.119 — Search by Photo: am Primary lokal, an PC2 über den Primary (KI + Vergleich dort; PhotoSearchModal).
  const [photoSearchOpen, setPhotoSearchOpen] = useState(false);
  const [printSelectedIds, setPrintSelectedIds] = useState<Set<string>>(new Set());
  const [showBulkPrint, setShowBulkPrint] = useState(false);
  const [bulkPrinter, setBulkPrinter] = useState(getTagPrinterName());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);

  useEffect(() => { loadCategories(); loadProducts(); }, [loadCategories, loadProducts]);

  // Beim Aktivieren des Select-Modus: Verknuepfungen aller Produkte laden, damit
  // wir linked vs. loeschbar pro Karte anzeigen koennen. Beim Verlassen: Reset.
  useEffect(() => {
    if (selectMode) {
      setLinksMap(getProductLinks());
    } else {
      setSelectedIds(new Set());
      setLinksMap(new Map());
    }
  }, [selectMode, products, getProductLinks]);

  const isLinked = (id: string) => (linksMap.get(id)?.length ?? 0) > 0;
  const toggleSelect = (id: string) => {
    if (isLinked(id)) return; // verknuepfte Produkte koennen nicht selektiert werden
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  // Druck-Auswahl: KEINE Link-Sperre — jedes Produkt darf ein Tag bekommen.
  const togglePrintSelect = (id: string) => {
    setPrintSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  async function performDelete() {
    if (blockDeleteOnClient()) { setConfirmDelete(false); return; }
    const ids = Array.from(selectedIds);
    if (ids.length === 0) { setConfirmDelete(false); return; }
    let ergebnis: Awaited<ReturnType<typeof deleteProductsOnPrimary>>;
    try { ergebnis = await deleteProductsOnPrimary(ids); } catch (e) { setConfirmDelete(false); alert(e instanceof Error ? e.message : String(e)); return; }
    const { deleted, blocked } = ergebnis;
    setConfirmDelete(false);
    setSelectMode(false);
    setSelectedIds(new Set());
    // blocked sollte leer sein (linked Items sind nicht selektierbar) — aber als
    // Sicherheitsnetz melden falls sich zwischen Auswahl und Loeschen was aenderte.
    if (blocked.length > 0) {
      alert(`${deleted.length} item(s) deleted.\n${blocked.length} skipped — they are linked to records and cannot be deleted.`);
    }
  }

  // Live Duplicate Detection — sobald Brand/Name/SKU/Ref/Serial sich
  // stabilisieren (800ms ohne Eingabe), öffnet das Side-by-Side automatisch.
  // Reset wenn das Modal gar nicht offen ist (showNew = false).
  const fp = duplicateFingerprint(form);
  useEffect(() => {
    if (!showNew) { lastCheckedFp.current = ''; lastDismissedFp.current = ''; setDuplicateHints([]); return; }
    if (duplicateMatches.length > 0) return;
    if (!form.brand?.trim() && !form.name?.trim() && !form.sku?.trim() && !nameFromAttributes(form.attributes)) return;
    if (fp === lastCheckedFp.current) return;
    if (fp === lastDismissedFp.current) return;
    const t = setTimeout(() => {
      lastCheckedFp.current = fp;
      // ARTIKELVARIANTEN — Stücke DESSELBEN Modells sind beim „Add variant" erwartet ähnlich: keine Warnung (wie beim Speichern).
      const { hard, soft } = splitDuplicates(findPossibleDuplicates(form, undefined, { forCreate: true }).filter((m) => !variantCtx || (m.product.id !== variantCtx.templateId && (!variantCtx.modelKey || productModels[m.product.id] !== variantCtx.modelKey))));
      // v0.8.113 Owner — während der Eingabe nie ein Popup; harte Treffer zeigt erst das Speichern.
      setDuplicateHints([...hard, ...soft]);
    }, 800);
    return () => clearTimeout(t);
  }, [fp, showNew, duplicateMatches.length, form, findPossibleDuplicates, variantCtx, productModels]);

  const filtered = useMemo(() => {
    // Interne Service-Produkte (Repair Service) sind immer ausgeblendet.
    // Service-Produkte haben categoryId='cat-repair-service-*'.
    let r = products.filter(p => !(p.categoryId || '').startsWith('cat-repair-service'));
    // Ownership-Filter (Plan §Commission §5): trennt eigene Ware (OWN) von
    // Kommissionsware (CONSIGNMENT). 'all' zeigt beides zusammen.
    if (filterOwnership === 'own') {
      r = r.filter(p => p.sourceType !== 'CONSIGNMENT');
    } else if (filterOwnership === 'consignment') {
      r = r.filter(p => p.sourceType === 'CONSIGNMENT');
    }
    if (searchQuery) {
      // PURCHASE ADD VARIANT — Karat & Color auch als Kurzform (18K WG, WG) suchbar, nur zur Laufzeit, nie gespeichert.
      // …und kombiniert: „Cartier Love WG" — jedes Wort für sich (matchesDeepAllWords).
      r = r.filter(p => matchesDeepAllWords(p, searchQuery, [categories.find(c => c.id === p.categoryId), productDisplayName(p), ...karatSearchTerms(p)]));
    }
    if (filterCategory) r = r.filter(p => p.categoryId === filterCategory);
    if (filterPartner !== 'all' || filterPartnerId) r = r.filter(p => matchesPartnerFilter(partnerTags.get(p.id), filterPartner, filterPartnerId));
    // Plan §Production-History (2026-05-18): Consumed-Items haben Sonderbehandlung.
    // - Default (filterStatus = ''): NICHT zeigen, damit Inventar nicht aufgeblaeht wirkt.
    // - Explizit (filterStatus = 'consumed'): NUR consumed zeigen.
    // - Anderer Status: normales Match.
    if (filterStatus === 'consumed' || filterStatus === 'CONSUMED') {
      r = r.filter(p => p.stockStatus === 'consumed' || p.stockStatus === 'CONSUMED');
    } else if (filterStatus) {
      r = r.filter(p => p.stockStatus === filterStatus);
    } else {
      r = r.filter(p => p.stockStatus !== 'consumed' && p.stockStatus !== 'CONSUMED');
    }
    if (!collectionSort) return r;
    const [key, dir] = collectionSort.split(':') as [string, 'asc' | 'desc'];
    return sortRows(r, { key, dir }, {
      created: (p) => p.createdAt,
      name: (p) => productDisplayName(p),
      price: (p) => p.plannedSalePrice ?? null,
    });
  }, [products, searchQuery, filterCategory, filterStatus, filterOwnership, categories, collectionSort, filterPartner, filterPartnerId, partnerTags]);

  // Phase 7 — Lot-Aggregat einmal pro Render fuer alle sichtbaren Produkte.
  // CENTRAL-UI-PARITY R4A — die Losezahlen kommen aus der gemeinsamen Kernauskunft; die
  // Zusammenfassung darauf rechnet nur und bleibt hier.
  const bestand = useSharedRead('inventory.lot_aggregates.get', {}, lotAggregatesFor, { paare: [], fifo: [] }, []);
  const lotAgg = useMemo(() => new Map(bestand.paare), [bestand]);
  // Die Kopfzeile beschreibt, was GERADE AUF DER SEITE STEHT — also wird sie aus derselben Menge
  // gerechnet, die die Liste zeigt, und folgt jedem Filter. Datensaetze und Stueck sind dabei zwei
  // Zahlen: eine Zeile mit `quantity = 10` ist EIN Artikel und ZEHN Stueck; frueher stand hier die
  // Zeilenzahl unter dem Wort "items". Der Wert folgt weiter der bestehenden Regel — nur eigene
  // Ware im Bestand ist ein eigenes Asset, Kommissionsware nicht.
  const shown = useMemo(() => summarizeInventory(filtered, lotAgg), [filtered, lotAgg]);
  const owned = useMemo(() => summarizeInventory(filtered.filter(isOwnStockAsset), lotAgg), [filtered, lotAgg]);
  const s = (n: number): string => (n === 1 ? '' : 's');
  const getCat = (id: string) => categories.find(c => c.id === id);

  // ARTIKELVARIANTEN — was das Raster zeigt: in der gruppierten Ansicht eine Karte je Modell (an der Stelle seines ersten
  // sichtbaren Artikels; sie fasst ALLE Artikel des Modells zusammen, verkaufte sichtbar), sonst jeden Artikel einzeln.
  // Auswahl-, Lösch- und Druckmodus arbeiten immer je Artikel.
  const gridEntries = useMemo(() => {
    type Entry = { kind: 'item'; p: Product } | { kind: 'model'; summary: ReturnType<typeof summarizeModel> };
    const out: Entry[] = [];
    const grouped = collectionView === 'grouped' && !selectMode && !printMode;
    const seen = new Set<string>();
    for (const p of filtered) {
      const key = grouped ? productModels[p.id] : undefined;
      if (key) {
        if (seen.has(key)) continue;
        const members = modelMembers(products, productModels, key)
          .filter((m) => m.stockStatus !== 'consumed' && m.stockStatus !== 'CONSUMED');
        if (members.length >= 2) { seen.add(key); out.push({ kind: 'model', summary: summarizeModel(key, members) }); continue; }
      }
      out.push({ kind: 'item', p });
    }
    return out;
  }, [filtered, products, productModels, collectionView, selectMode, printMode]);

  // v0.8.128 — Modellkarte mit Mini-Bildern: je verschiedenem Foto eines (gleiche Fotos = eines).
  // Nur die Mitglieder der sichtbaren Modellkarten (neues Array nach jeder Änderung der Liste → Abfrage neu).
  const modelMembersShown = useMemo(() => gridEntries.flatMap((e) => (e.kind === 'model' ? e.summary.members : [])), [gridEntries]);
  const imageKeyOf = useProductImageKeys(modelMembersShown, mediaTenantId, sessionBranchId);

  function openNew(cat?: Category) {
    setSelectedCat(cat || categories[0] || null);
    setForm({
      categoryId: cat?.id || categories[0]?.id || '',
      condition: cat?.conditionOptions?.[0] || '', taxScheme: 'MARGIN',
      scopeOfDelivery: [], purchaseCurrency: 'BHD', attributes: {},
    });
    // Fresh create session → drop any prior partial-create state.
    setCreateWarning(null);
    setRetryProductId(null);
    setRetrySku('');
    w.clear();
    setVariantCtx(null);
    setShowNew(true);
  }

  // ARTIKELVARIANTEN — „Add variant": die New-Item-Maske mit den GEMEINSAMEN Angaben des Modells (Marke, Name, Kategorie,
  // Zustand, Lieferumfang, Warenart, Karat …). Individuell bleiben Größe, Gewicht, Seriennummer, Steine, Preise, SKU — und
  // die Steuerart wird NICHT vorbelegt (keine automatische Margin-Wahl): der Mensch wählt sie. Angelegt wird über DENSELBEN
  // Weg wie „New Item"; danach nur die Zuordnung zum Modell und auf Wunsch der Verweis auf das Modellbild.
  function openVariant(template: Product, modelKey: string | null) {
    const cat = categories.find((c) => c.id === template.categoryId) || null;
    setSelectedCat(cat);
    // PURCHASE ADD VARIANT — EINE Vorbelegungsregel für Collections und Einkauf (variant-seed).
    setForm(variantSeed(template, cat?.conditionOptions?.[0] || ''));
    setCreateWarning(null);
    setRetryProductId(null);
    setRetrySku('');
    setErrors({});
    w.clear();
    const members = modelKey ? modelMembers(products, productModels, modelKey) : [template];
    setVariantCtx({ modelKey, modelName: modelDisplayName(members.map((m) => m.name)) || productDisplayName(template), templateId: template.id, reusePhoto: 'auto', karatConfirmed: false });
    setShowNew(true);
  }

  // PURCHASE ADD VARIANT — Bild übernehmen: von selbst nur bei gleichem Karat & Color; sonst nur ausdrücklich (mit Warnung).
  const variantTemplate = variantCtx ? products.find((x) => x.id === variantCtx.templateId) : undefined;
  const variantKaratDiffers = !!variantCtx && !sameKarat(variantTemplate, form as Product);
  function reuseVariantPhoto(): boolean {
    if (!variantCtx) return false;
    // Foto im alten Format (products.images): kein Medium, auf das verwiesen werden kann.
    if (Array.isArray(variantTemplate?.images) && variantTemplate!.images.length > 0) return false;
    return variantCtx.reusePhoto === 'yes' || (variantCtx.reusePhoto === 'auto' && !variantKaratDiffers);
  }

  // Einstieg über die Artikelseite: /collection?variantOf=<Artikel des Modells>
  useEffect(() => {
    const id = searchParams.get('variantOf');
    if (!id || products.length === 0 || categories.length === 0) return;
    const template = products.find((p) => p.id === id);
    const key = template ? productModels[template.id] : undefined;
    setSearchParams({}, { replace: true });
    // PURCHASE ADD VARIANT — auch ohne Modell; nur Eigenware.
    if (template && String(template.sourceType || 'OWN').toUpperCase() === 'OWN') openVariant(template, key ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, products, categories, productModels]);

  function validateForm(): Record<string, string> {
    // DESKTOP-CONTRACT: requiredness + dependsOn come from the ONE shared contract
    // (`core/products/field-contract`), identical to ProductDetail, NewProductModal and the
    // mobile v2 server gate. Condition stays optional; there is no pricing rule anywhere.
    const errs: Record<string, string> = {};
    for (const i of blockingIssues(validateProductFields(selectedCat ?? undefined, {
      categoryId: form.categoryId, brand: form.brand, name: form.name, attributes: form.attributes,
    }))) {
      errs[selectedCat?.attributes.some(a => a.key === i.field) ? `attr_${i.field}` : i.field] = i.message || 'Required';
    }
    return errs;
  }

  /**
   * Everything that BLOCKS a create, in one place.
   *
   * The duplicate warning is a question — "this looks similar, still want it?" — and the operator is
   * allowed to answer yes. A missing required field or a SKU that is already on the shelf is not a
   * question, and answering the similarity prompt must not walk past it. Both entry points call
   * this, so "Create anyway" cannot become a way around the hard rules.
   *
   * The typed SKU is trimmed before the collision test, not after: otherwise a trailing space is
   * enough to slip a second product past a number that is already in use.
   */
  function blockingErrors(): Record<string, string> {
    const errs = validateForm();
    if (!skuIsEmpty(form.sku) && isSkuTaken(String(form.sku).trim())) {
      errs.sku = 'Diese SKU / Reference ist bereits vergeben.';
    }
    // ARTIKELVARIANTEN — keine automatische Steuerart: bei „Add variant" wählt der Mensch sie selbst.
    if (variantCtx && !form.taxScheme) errs.taxScheme = 'Choose the tax scheme for this item.';
    // PURCHASE ADD VARIANT — Karat & Color kommt als Vorschlag vom Ausgangsartikel: der Mensch bestätigt es ausdrücklich.
    if (variantCtx && selectedCat?.attributes.some((a) => a.key === 'karat') && !variantCtx.karatConfirmed) {
      errs.attr_karat = 'Check Karat & Color for this piece and confirm it.';
    }
    // ARTIKELVARIANTEN — dieselbe Regel wie am Primary, schon vor dem Speichern: passt das neue Stück in das Modell?
    if (variantCtx) {
      const tpl = products.find((x) => x.id === variantCtx.templateId);
      const why = tpl ? modelCompatibilityReason(candidateOfProduct(tpl, currentBranchId()), {
        id: '__new__', branchId: currentBranchId(), categoryId: String(form.categoryId ?? ''), brand: String(form.brand ?? ''),
        attributes: (form.attributes ?? {}) as Record<string, unknown>, ownership: 'OWN', stockStatus: 'in_stock',
      }) : null;
      if (why) errs.categoryId = `This piece does not fit the model: ${why}`;
    }
    return errs;
  }

  /** Show them where the problem is. Returns true when the create must not proceed. */
  function stopOnErrors(errs: Record<string, string>): boolean {
    if (Object.keys(errs).length === 0) return false;
    setErrors(errs);
    setDuplicateMatches([]);
    const first = Object.keys(errs)[0];
    const el = document.getElementById(`new-field-${first}`) || document.getElementById(`new-field-${first.replace(/^attr_/, 'attr_')}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return true;
  }

  function handleCreate() {
    if (stopOnErrors(blockingErrors())) return;
    // Score-basierte Duplicate Detection (nicht-blockierend): wenn ähnliche
    // Items im Bestand existieren, Modal zeigen — User kann trotzdem anlegen.
    // ARTIKELVARIANTEN — Stücke DESSELBEN Modells sind erwartet ähnlich (nur ein Hinweis, keine Warnung); eine doppelte SKU bleibt gesperrt.
    // v0.8.113 — nur harte Treffer halten an, und nicht noch einmal, wenn genau diese Eingabe schon weggeklickt wurde.
    const { hard, soft } = splitDuplicates(findPossibleDuplicates(form, undefined, { forCreate: true }).filter((m) => !variantCtx || (m.product.id !== variantCtx.templateId && (!variantCtx.modelKey || productModels[m.product.id] !== variantCtx.modelKey))));
    setDuplicateHints(soft);
    if (hard.length > 0 && duplicateConflictKey(hard) !== confirmedDupKey.current) {
      pendingDupKey.current = duplicateConflictKey(hard);
      lastCheckedFp.current = fp;          // the live detector must not ask the same question again
      setDuplicateCompare(false);
      setDuplicateMatches(hard);
      return;
    }
    void runCreate();
  }

  function confirmCreateAnyway() {
    // "Create anyway" is the operator's answer for exactly this input, so record it the way a
    // dismissal is recorded. Without that, clearing the dialog re-arms the live detector, which
    // runs again 800ms later — and by then the item just created is itself the closest match. The
    // second prompt looks identical, and answering it a second time creates a twin.
    // The hard rules still apply — "anyway" answers the similarity question, nothing else.
    if (stopOnErrors(blockingErrors())) return;
    lastDismissedFp.current = fp;
    confirmedDupKey.current = pendingDupKey.current;
    setDuplicateMatches([]);
    void runCreate();
  }

  // MEDIA-04A-3B2B — durable create-with-media. On a partial failure the
  // product exists but its images are not fully in place: the modal stays open,
  // shows a clear warning, and a re-submit reuses the SAME product id (no
  // second product, no duplicate media links). Only a full success closes.
  async function runCreate() {
    // `createBusy` is React state: three clicks inside ONE tick all read the value from the render
    // they were dispatched in, which is still false, and all three run — three products, three
    // consumed SKUs. A ref changes on assignment, so it is the only thing that can close a window
    // this short. The state stays for what it is good at: the button label and the disabled look.
    if (createInFlight.current) return;
    createInFlight.current = true;
    setCreateBusy(true);
    try {
      // R5B — auf einem verbundenen Rechner gehen die Bilder zuerst in die Zwischenablage des
      // Primary (sie entscheidet nichts und schreibt keine Zeile); der Auftrag nennt nur ihre
      // Inhaltskennungen. Dieselben Bytes ergeben dieselben Kennungen — ein zweiter Klick nach
      // einer verlorenen Antwort ist derselbe Auftrag.
      let stagingIds: string[] = [];
      if (w.remote) {
        try {
          stagingIds = await stageDataUrls(form.images || []);
        } catch (e) {
          setCreateWarning(`The photos could not be handed to the main computer (${e instanceof StagingUploadError ? e.code : String(e)}). Nothing was created — please try again.`);
          return;
        }
      }
      // DESKTOP-CONTRACT + SKU-UNIFY, jetzt in `planProductCreate` — DERSELBEN Vorbereitung, die
      // auch der Fernbefehl fährt: Pflichtfelder nach der Regel des Hauses, veraltete Attribute
      // gestrichen (eine Stahluhr trägt keine Goldfarbe), eine eingetippte SKU getrimmt und gegen
      // den Bestand geprüft, sonst die Nummer HIER beansprucht — nie aus der Vorschau. Ein Retry
      // nutzt die schon beanspruchte weiter: eine Anlage verbraucht genau eine Nummer.
      // ARTIKELVARIANTEN — auf Wunsch das bestehende Modellbild (nur ohne eigenes Foto). Gelesen VOR dem Auftrag.
      let variantIntent: VariantIntent | null = null;
      if (variantCtx) {
        const own = (form.images || []).length > 0;
        const reuse = reuseVariantPhoto() && !own;
        const g = reuse ? await loadVariantGallery(variantCtx.templateId) : null;
        // Gewünscht, aber nicht lesbar (Primary nicht erreichbar): nichts anlegen statt still ohne Modellbild.
        if (reuse && !g) {
          setCreateWarning('The model photo could not be read from the main computer. Nothing was created — please try again.');
          return;
        }
        // PURCHASE ADD VARIANT — gewünscht, aber kein Medium (altes Format oder kein Foto): nicht still ohne Bild anlegen.
        if (reuse && g && !g.mediaIds[0]) {
          setCreateWarning('The original has no photo that can be referenced (old format or none). Untick the model photo or add a photo. Nothing was created.');
          return;
        }
        const pick = g?.mediaIds[0] ?? null;
        variantIntent = variantCtx.modelKey ? { modelKey: variantCtx.modelKey, pickMediaId: pick } : { anchorProductId: variantCtx.templateId, pickMediaId: pick };
      }
      const r = await w.save('products.create', {
        local: async () => {
          const plan = planProductCreate(form, {
            category: selectedCat ?? undefined,
            isSkuTaken: (s) => isSkuTaken(s),
            allocateSku: (brand, categoryId) => allocateSkuOnCreate(undefined, brand, categoryId),
          }, retrySku);
          if (plan.kind !== 'ok') throw new Error(productCreateRefusal(plan).message);
          if (plan.allocated) setRetrySku(plan.data.sku);
          // ARTIKELVARIANTEN — Anlage, Zuordnung und Modellbild in EINER Transaktion (gelingt ein Teil nicht: nichts angelegt).
          if (variantIntent) return createVariantOnPrimary(plan.data, variantIntent);
          return createProductWithMedia(plan.data, retryProductId ?? undefined);
        },
        // PC2: DERSELBE eine Auftrag `products.create`, mit der Variante im Rumpf — eine Kennung, ein Nachweis, ein Klären.
        remote: () => (variantIntent ? { ...productCreateRequest(form, stagingIds), variant: variantIntent } : productCreateRequest(form, stagingIds)),
      });
      // Nicht geglückt: der Grund steht in `w.fehler`, die Maske bleibt offen, und derselbe Klick
      // wiederholt DIESELBE Absicht (ein offener Ausgang behält seine Kennung).
      if (r.kind !== 'ok') return;
      setErrors({});
      if (w.remote) {
        // Der Primary hat Artikel, Nummer und Bilder in EINER Transaktion angelegt.
        setCreateWarning(null);
        setRetryProductId(null);
        setRetrySku('');
        setShowNew(false);
        loadProducts();
        return;
      }
      const ui = decideProductCreateUi(r.value as ProductCreateResult);
      if (ui.closeModal) {
        setCreateWarning(null);
        setRetryProductId(null);
        setRetrySku('');
        setShowNew(false);
      } else {
        setRetryProductId(ui.retainProductId);
        const createResult = r.value as ProductCreateResult;
        setCreateWarning(
          ui.message === 'media_incomplete'
            ? 'Product saved, but its images are not fully in place yet. Press “Retry images” to finish — the same product is reused.'
            // SKU-UNIQUE — die SKU war beim Schreiben schon vergeben (z. B. inzwischen von PC2/Handy angelegt).
            : createResult.status === 'product_save_failed' && createResult.errorCode === SKU_TAKEN
              ? `${skuTakenMessage(form.sku)} Nothing was created — choose another SKU.`
              : 'Could not save the product. Nothing was created — please try again.',
        );
      }
    } finally {
      createInFlight.current = false;
      setCreateBusy(false);
    }
  }

  function updateAttr(key: string, value: string | number | boolean) {
    setForm({ ...form, attributes: { ...(form.attributes || {}), [key]: value } });
  }

  // CLEARABLE CHOICES — a click on the ALREADY selected option removes the value entirely (the key is
  // deleted, not blanked). Same helper in create, quick-add and edit, so the three cannot drift.
  function toggleAttr(key: string, value: string | number | boolean) {
    setForm(f => ({ ...f, attributes: applyChoiceSelection(f.attributes as Record<string, unknown>, key, value) as typeof f.attributes }));
  }

  return (
    <PageLayout
      title="Collection"
      subtitle={
        filterOwnership === 'consignment'
          ? `${shown.records} consignment product${s(shown.records)} \u00b7 ${shown.units} item${s(shown.units)}`
          : filterOwnership === 'all'
            ? `${shown.records} product${s(shown.records)} \u00b7 ${shown.units} item${s(shown.units)} (own + consignment) \u00b7 ${fmt(owned.cost)} BHD own stock`
            : `${shown.records} product${s(shown.records)} \u00b7 ${shown.units} item${s(shown.units)} \u00b7 ${fmt(owned.cost)} BHD stock value`
      }
      showSearch onSearch={setSearchQuery} searchValue={searchQuery} searchPlaceholder="Search by brand, name, SKU..."
      searchAddon={
        <Button variant="ghost" data-photo-search-open
          title="Find similar items from a customer photo"
          onClick={() => setPhotoSearchOpen(true)}>
          <Camera size={14} /> Search by Photo
        </Button>
      }
      actions={
        <div className="flex items-center gap-2" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {printMode ? (
            <>
              <Button variant="ghost" onClick={() => { setPrintMode(false); setPrintSelectedIds(new Set()); }}>
                <X size={14} /> Cancel
              </Button>
              <Button variant="ghost" onClick={() => setPrintSelectedIds(prev =>
                prev.size === filtered.length ? new Set() : new Set(filtered.map(p => p.id))
              )}>
                {printSelectedIds.size === filtered.length && filtered.length > 0 ? 'Clear all' : 'Select all'}
              </Button>
              <Button variant="primary" disabled={printSelectedIds.size === 0}
                onClick={() => { setBulkError(null); setBulkPrinter(getTagPrinterName()); setShowBulkPrint(true); }}>
                <Tag size={14} /> Print Tags ({printSelectedIds.size})
              </Button>
            </>
          ) : selectMode ? (
            <>
              <Button variant="ghost" onClick={() => setSelectMode(false)}>
                <X size={14} /> Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => setConfirmDelete(true)}
                disabled={selectedIds.size === 0}
              >
                <Trash2 size={14} /> Delete ({selectedIds.size})
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" disabled={filtered.length === 0} onClick={() => { setPrintSelectedIds(new Set()); setPrintMode(true); }}>
                <Tag size={14} /> Print Tags
              </Button>
              {/* POST-V0838 §C1 — the inventory modal takes the CURRENT working set: whatever the
                  search and the filters above have narrowed the page down to, never the whole stock. */}
              {/* CENTRAL-UI-PARITY R6C — die Inventur läuft auf beiden Rechnern über den Primary
                  (dieselbe Hausfolge, auf PC2 als Fernbefehl); der Kern von PC2 wird nie gefragt. */}
              <Button variant="ghost" data-testid="open-inventory"
                disabled={filtered.length === 0}
                onClick={() => setInventoryOpen(true)}>
                Stock Check ({filtered.length})
              </Button>
              <Button variant="ghost" onClick={() => exportProductsToExcel(filtered, categories)}>
                Export Excel ({filtered.length})
              </Button>
              <Button variant="ghost" onClick={() => navigate('/settings?tab=duplicates')}>
                Find Duplicates
              </Button>
              <Button variant="ghost" {...primaryOnlyDeleteProps()} onClick={() => setSelectMode(true)}>
                <Trash2 size={14} /> Select
              </Button>
              {/* OLD STOCK — die Eröffnungsvorschau des Altbestands (nur lesen), nur für den Owner. */}
              {perm.isOwner && <Button variant="ghost" onClick={() => navigate('/old-stock')} data-old-stock-link>Old stock</Button>}
              <Button variant="secondary"
                disabled={primaryOnlyLocked()}
                title={primaryOnlyLocked() ? primaryOnlyText('The Excel import') : undefined}
                data-primary-only={primaryOnlyLocked() ? 'import' : undefined}
                onClick={() => navigate('/import')}>Import Excel</Button>
              {perm.canEditProducts && (
                <Button variant="ghost" onClick={() => setGroupItemsOpen(true)} data-open-group-items>Group items</Button>
              )}
              <Button variant="primary" onClick={() => openNew()}>New Item</Button>
            </>
          )}
        </div>
      }
    >
      {/* Filter Bar — wraps cleanly on smaller screens. */}
      <div style={{
        background: '#FFFFFF', border: '1px solid #E5E9EE', borderRadius: 12,
        padding: '14px 18px', marginBottom: 16,
        display: 'flex', alignItems: 'center', gap: 24, flexWrap: 'wrap',
      }}>
        <FilterGroup label="Ownership">
          {(['own', 'consignment', 'all'] as const).map(o => (
            <button key={o} onClick={() => setFilterOwnership(o)}
              className="cursor-pointer transition-all duration-200"
              style={{
                padding: '6px 12px', borderRadius: 999, fontSize: 12,
                border: `1px solid ${filterOwnership === o ? '#0F0F10' : '#D5D9DE'}`,
                color: filterOwnership === o ? '#0F0F10' : '#6B7280',
                background: filterOwnership === o ? 'rgba(15,15,16,0.06)' : '#FFFFFF',
              }}>{o === 'own' ? 'Own' : o === 'consignment' ? 'Consignment' : 'All'}</button>
          ))}
        </FilterGroup>
        <FilterGroup label="Partner">
          {(['all', 'own', 'partner'] as const).map(o => (
            <button key={o} onClick={() => { setFilterPartner(o); if (o === 'own') setFilterPartnerId(''); }} data-collection-partner-filter={o}
              className="cursor-pointer transition-all duration-200"
              style={{
                padding: '6px 12px', borderRadius: 999, fontSize: 12,
                border: `1px solid ${filterPartner === o ? (o === 'partner' ? '#534AB7' : '#0F0F10') : '#D5D9DE'}`,
                color: filterPartner === o ? (o === 'partner' ? '#534AB7' : '#0F0F10') : '#6B7280',
                background: filterPartner === o ? (o === 'partner' ? '#EEEDFE' : 'rgba(15,15,16,0.06)') : '#FFFFFF',
              }}>{o === 'all' ? 'All items' : o === 'own' ? 'Own items' : 'Partner items'}</button>
          ))}
          {partnerNames.length > 0 && filterPartner !== 'own' && (
            <select value={filterPartnerId} onChange={e => { setFilterPartnerId(e.target.value); if (e.target.value) setFilterPartner('partner'); }}
              data-collection-partner-name aria-label="Partner"
              style={{ padding: '6px 10px', fontSize: 12, borderRadius: 999, border: '1px solid #D5D9DE', background: '#FFFFFF', color: '#4B5563' }}>
              <option value="">Any partner</option>
              {partnerNames.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
        </FilterGroup>
        <FilterGroup label="View">
          {(['grouped', 'single'] as const).map(v => (
            <button key={v} onClick={() => setCollectionView(v)} data-collection-view={v}
              className="cursor-pointer transition-all duration-200"
              style={{
                padding: '6px 12px', borderRadius: 999, fontSize: 12,
                border: `1px solid ${collectionView === v ? '#0F0F10' : '#D5D9DE'}`,
                color: collectionView === v ? '#0F0F10' : '#6B7280',
                background: collectionView === v ? 'rgba(15,15,16,0.06)' : '#FFFFFF',
              }}>{v === 'grouped' ? 'Grouped by model' : 'Single items'}</button>
          ))}
        </FilterGroup>
        <FilterGroup label="Sort">
          <select value={collectionSort} onChange={e => setCollectionSort(e.target.value)} data-collection-sort aria-label="Sort"
            style={{ padding: '6px 10px', fontSize: 12, borderRadius: 999, border: '1px solid #D5D9DE', background: '#FFFFFF', color: '#4B5563' }}>
            <option value="">Default</option>
            <option value="created:desc">Newest first</option>
            <option value="created:asc">Oldest first</option>
            <option value="name:asc">Name A–Z</option>
            <option value="name:desc">Name Z–A</option>
            <option value="price:desc">Price high–low</option>
            <option value="price:asc">Price low–high</option>
          </select>
        </FilterGroup>
        <FilterGroup label="Category">
          <button onClick={() => setFilterCategory('')}
            className="cursor-pointer transition-all duration-200"
            style={{
              padding: '6px 12px', borderRadius: 999, fontSize: 12,
              border: `1px solid ${!filterCategory ? '#0F0F10' : '#D5D9DE'}`,
              color: !filterCategory ? '#0F0F10' : '#6B7280',
              background: !filterCategory ? 'rgba(15,15,16,0.06)' : '#FFFFFF',
            }}>All</button>
          {categories.filter(c => !c.id.startsWith('cat-repair-service')).map(cat => (
            <button key={cat.id} onClick={() => setFilterCategory(cat.id)}
              className="cursor-pointer transition-all duration-200"
              style={{
                padding: '6px 12px', borderRadius: 999, fontSize: 12,
                border: `1px solid ${filterCategory === cat.id ? cat.color : '#D5D9DE'}`,
                color: filterCategory === cat.id ? cat.color : '#6B7280',
                background: filterCategory === cat.id ? cat.color + '15' : '#FFFFFF',
              }}>{cat.name}</button>
          ))}
        </FilterGroup>
        <FilterGroup label="Status">
          {(['', 'in_stock', 'sold', 'consumed'] as (StockStatus | '')[]).map(s => (
            <button key={s} onClick={() => setFilterStatus(s)}
              className="cursor-pointer transition-all duration-200"
              style={{
                padding: '6px 12px', borderRadius: 999, fontSize: 12,
                border: `1px solid ${filterStatus === s ? '#0F0F10' : '#D5D9DE'}`,
                color: filterStatus === s ? '#0F0F10' : '#6B7280',
                background: filterStatus === s ? 'rgba(15,15,16,0.06)' : '#FFFFFF',
              }}>{s === '' ? 'Any' : s === 'in_stock' ? 'In Stock' : s === 'sold' ? 'Sold' : 'Consumed'}</button>
          ))}
        </FilterGroup>
        {(filterOwnership !== 'own' || filterCategory || filterStatus !== '' || filterPartner !== 'all' || filterPartnerId) && (
          <button onClick={() => { setFilterOwnership('own'); setFilterCategory(''); setFilterStatus(''); setFilterPartner('all'); setFilterPartnerId(''); }}
            className="cursor-pointer"
            style={{
              padding: '6px 12px', borderRadius: 999, fontSize: 12,
              border: 'none', background: 'transparent',
              color: '#AA956E', marginLeft: 'auto',
            }}>Clear filters</button>
        )}
      </div>

      {filtered.length === 0 ? (
        <div style={{ padding: '80px 0', textAlign: 'center' }}>
          <Package size={40} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 16px' }} />
          <p style={{ fontSize: 14, color: '#6B7280' }}>
            {searchQuery || filterCategory || filterStatus ? 'No items match your filters.' : 'Your collection is empty.'}
          </p>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 20 }}>
          {gridEntries.map(entry => {
            if (entry.kind === 'model') {
              const sm = entry.summary;
              return (
                <ModelCard key={`model:${sm.key}:${sm.members.map((m) => m.updatedAt).join('|')}`} summary={sm}
                  category={getCat(sm.representative.categoryId)} tenantId={mediaTenantId} branchId={sessionBranchId}
                  onOpen={() => navigate(`/collection/${sm.representative.id}`)}
                  segments={variantImageSegments(sm, imageKeyOf)}
                  onOpenVariant={(id) => navigate(`/collection/${id}`)}
                  titleExtra={(() => {
                    const all = sm.members.flatMap((m) => partnerTags.get(m.id) ?? []);
                    const tags = all.filter((t, i) => all.findIndex((x) => x.partnerId === t.partnerId && x.sharePct === t.sharePct) === i);
                    return tags.length > 0 ? <PartnerTag tags={tags} /> : null;
                  })()} />
              );
            }
            const p = entry.p;
            const cat = getCat(p.categoryId);
            // Show some dynamic attributes in the card
            // Zahlen mit Einheit (\u201e6.40 g \u00b7 0.80 ct \u00b7 Ring \u00b7 18K Yellow"), nicht roh.
            const attrText = cardAttributeText(cat, p.attributes as Record<string, unknown>);

            // v0.7.20 — Select-Modus: Karte selektierbar (saubere Produkte) oder
            // als verknuepft markiert (nicht loeschbar). Klick toggelt Auswahl
            // statt zur Detailseite zu navigieren.
            const linked = isLinked(p.id);
            const selected = selectedIds.has(p.id);
            const pSelected = printSelectedIds.has(p.id);
            const links = linksMap.get(p.id) || [];
            const reason = Array.from(new Set(links.map(l => l.label))).slice(0, 3).join(' · ');

            return (
              <Card
                key={`${p.id}:${p.updatedAt}`}
                hoverable={printMode ? true : (!selectMode || !linked)}
                noPadding
                onClick={() => printMode ? togglePrintSelect(p.id) : selectMode ? toggleSelect(p.id) : navigate(`/collection/${p.id}`)}
                style={printMode ? {
                  border: pSelected ? '2px solid #0F0F10' : '1px solid #D5D9DE',
                  cursor: 'pointer',
                } : selectMode ? {
                  border: selected ? '2px solid #0F0F10' : linked ? '1px solid #E5E9EE' : '1px solid #D5D9DE',
                  opacity: linked ? 0.6 : 1,
                  cursor: linked ? 'not-allowed' : 'pointer',
                } : undefined}
              >
                <div className="flex items-center justify-center relative"
                  style={{ height: 180, background: '#F2F7FA', borderBottom: '1px solid #E5E9EE', overflow: 'hidden' }}>
                  {/* MOBILE-04B2A10 — same resolver as ProductDetail; legacy `contain`
                      look preserved (User-Foto vollstaendig sichtbar), media-pipeline
                      products now render their gallery primary here too. */}
                  <CollectionProductThumb
                    product={p}
                    tenantId={mediaTenantId}
                    branchId={sessionBranchId}
                    iconSize={36}
                  />
                  {/* v0.7.20 — Select-Modus Overlays: Checkbox (saubere) oder Link-Badge (verknuepft). */}
                  {printMode && (
                    <span className="absolute flex items-center justify-center" style={{
                      top: 12, left: 12, width: 24, height: 24, borderRadius: 999,
                      background: pSelected ? '#0F0F10' : '#FFFFFF',
                      border: `1.5px solid ${pSelected ? '#0F0F10' : '#D5D9DE'}`,
                      zIndex: 2,
                    }}>
                      {pSelected && <Check size={14} style={{ color: '#FFFFFF' }} strokeWidth={3} />}
                    </span>
                  )}
                  {selectMode && (
                    linked ? (
                      <span className="absolute flex items-center gap-1" style={{
                        top: 12, left: 12, fontSize: 10, padding: '3px 8px', borderRadius: 999,
                        background: '#FFFFFF', color: '#6B7280', border: '1px solid #D5D9DE',
                        zIndex: 2,
                      }} title={`Linked to: ${reason} — cannot be deleted`}>
                        <Link2 size={11} /> Linked
                      </span>
                    ) : (
                      <span className="absolute flex items-center justify-center" style={{
                        top: 12, left: 12, width: 24, height: 24, borderRadius: 999,
                        background: selected ? '#0F0F10' : '#FFFFFF',
                        border: `1.5px solid ${selected ? '#0F0F10' : '#D5D9DE'}`,
                        zIndex: 2,
                      }}>
                        {selected && <Check size={14} style={{ color: '#FFFFFF' }} strokeWidth={3} />}
                      </span>
                    )
                  )}
                  {/* v0.7.20 — im Select-Modus gehoert die obere linke Ecke der
                      Checkbox/Linked-Badge; Kategorie-Chip rutscht dann eine Zeile
                      tiefer (top 44 statt 12), damit er sichtbar bleibt aber die
                      (breitere) "Linked"-Badge nicht ueberlappt. */}
                  {cat && (
                    <span className="absolute" style={{
                      top: (selectMode || printMode) ? 44 : 12, left: 12, fontSize: 10, padding: '2px 10px', borderRadius: 999,
                      background: cat.color + '15', color: cat.color, border: `1px solid ${cat.color}30`,
                    }}>{cat.name}</span>
                  )}
                  <span className="absolute" style={{
                    top: 12, right: 12, fontSize: 10, color: '#6B7280',
                    border: '1px solid #D5D9DE', padding: '2px 8px', borderRadius: 999,
                  }}>{p.taxScheme === 'MARGIN' ? 'Margin' : p.taxScheme === 'VAT_10' ? 'Standard VAT' : 'Exempt'}</span>
                </div>
                <div style={{ padding: '18px 22px 22px' }}>
                  <span className="text-overline">{productDisplayLines(p).overline}</span>
                  <h3 className="font-display" style={{ fontSize: 18, color: '#0F0F10', marginTop: 4, lineHeight: 1.25 }}>{productDisplayLines(p).title}{partnerTags.has(p.id) && <> <PartnerTag tags={partnerTags.get(p.id)} /></>}</h3>
                  {p.sku && <span className="font-mono" style={{ fontSize: 11, color: '#4B5563', display: 'block', marginTop: 3 }}>{p.sku}</span>}
                  {attrText && <span style={{ fontSize: 11, color: '#6B7280', display: 'block', marginTop: 4 }}>{attrText}</span>}
                  <div className="flex items-center justify-between" style={{ marginTop: 16, gap: 8 }}>
                    <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                      <CardPrice product={p} lot={lotAgg.get(p.id)} />
                      {(() => {
                        // Phase 7: Stueck-Badge zeigt Lot-Total (echte verfuegbare Stuecke)
                        // statt product.quantity (Legacy-Feld, oft nicht synchron).
                        const qty = lotAgg.get(p.id)?.totalQty ?? (p.quantity || 1);
                        if (qty <= 1) return null;
                        return (
                          <span className="font-mono" style={{
                            fontSize: 11, color: '#AA956E',
                            padding: '2px 8px', border: '1px solid rgba(170,149,110,0.4)',
                            borderRadius: 999,
                          }}>x {qty}</span>
                        );
                      })()}
                    </div>
                    <StatusDot status={p.stockStatus} />
                  </div>
                  <div className="flex items-center justify-between" style={{ marginTop: 8, gap: 8, fontSize: 12 }} data-collection-prices={p.id}>
                    <span style={{ color: '#4B5563' }}>
                      Sale <span className="font-mono" style={{ color: '#0F0F10' }} data-collection-sale={p.id}>{p.plannedSalePrice ? <Bhd v={p.plannedSalePrice}/> : '—'}</span>
                      {' · '}Min <span className="font-mono" style={{ color: '#0F0F10' }} data-collection-min={p.id}>{p.minSalePrice ? <Bhd v={p.minSalePrice}/> : '—'}</span>
                    </span>
                    {perm.canEditProducts && !selectMode && !printMode && (
                      <button type="button" data-collection-edit-prices={p.id} className="cursor-pointer"
                        onClick={(e) => { e.stopPropagation(); setPreisArtikelId(p.id); }}
                        style={{ padding: '4px 10px', fontSize: 11, fontWeight: 500, borderRadius: 999, border: '1px solid #715DE3', color: '#5B3DCC', background: '#FFFFFF', whiteSpace: 'nowrap' }}>
                        Edit prices
                      </button>
                    )}
                  </div>
                  {p.expectedMargin !== undefined && p.expectedMargin > 0 && (
                    <div className="flex items-center justify-between" style={{ marginTop: 8, fontSize: 12 }}>
                      <span style={{ color: '#6B7280' }}>Margin</span>
                      <span className="font-mono" style={{ color: '#7EAA6E' }}><Bhd v={p.expectedMargin}/> BHD</span>
                    </div>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* New Product Modal */}
      <Modal open={showNew} onClose={() => { setShowNew(false); setErrors({}); setVariantCtx(null); }} title={variantCtx ? `Add Variant — ${variantCtx.modelName}` : 'New Item'} width={660}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 }}>

          {variantCtx && (
            <div data-variant-hint style={{ padding: '8px 12px', borderRadius: 8, background: 'rgba(113,93,227,0.09)', border: '1px solid rgba(113,93,227,0.35)', color: '#0F0F10', fontSize: 12, lineHeight: 1.5 }}>
              New variant of <b>{variantCtx.modelName}</b>. Shared details are prefilled from the model — enter this piece’s own size, weight and prices,
              and choose the tax scheme. It is created exactly like “New Item” and then added to the model; no existing item is copied.
              {!variantCtx.modelKey && <> The original is not part of a model yet — saving creates the model with both items.</>}
              {selectedCat?.attributes.some((a) => a.key === 'karat') && (
                <label data-variant-karat-confirm style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 8, color: errors.attr_karat ? '#DC2626' : '#0F0F10' }}>
                  <input type="checkbox" checked={variantCtx.karatConfirmed}
                    onChange={(e) => { const on = e.target.checked; setVariantCtx((v) => (v ? { ...v, karatConfirmed: on } : v)); }} />
                  <span>Karat &amp; Color of this piece checked: <b>{String(((form.attributes ?? {}) as Record<string, unknown>).karat ?? '—')}</b> (prefilled from the original — change it below if this piece differs).</span>
                </label>
              )}
            </div>
          )}
          {/* Required-fields hint */}
          <div style={{
            padding: '8px 12px', borderRadius: 8,
            background: '#F2F7FA', border: '1px solid #E5E9EE',
            color: '#6B7280', fontSize: 12, lineHeight: 1.5,
          }}>
            Fields marked with <span style={{ color: '#DC2626' }}>*</span> are required. Add a photo and click <strong style={{ color: '#0F0F10' }}>AI Identify</strong> to auto-fill most fields.
          </div>

          {/* Category Selector */}
          <div id="new-field-categoryId" style={{ padding: errors.categoryId ? 8 : 0, border: errors.categoryId ? '1px solid #DC2626' : 'none', borderRadius: 8 }}>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>
              CATEGORY
              <span style={{ color: '#DC2626', marginLeft: 4 }}>*</span>
            </span>
            <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
              {categories.filter(c => !c.id.startsWith('cat-repair-service')).map(cat => (
                <button key={cat.id}
                  onClick={() => {
                    setSelectedCat(cat);
                    setForm({ ...form, categoryId: cat.id, condition: cat.conditionOptions?.[0] || '', attributes: {} });
                    if (errors.categoryId) setErrors({ ...errors, categoryId: '' });
                  }}
                  className="cursor-pointer rounded-lg transition-all duration-200"
                  style={{
                    padding: '10px 18px', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8,
                    border: `1px solid ${form.categoryId === cat.id ? cat.color : '#D5D9DE'}`,
                    color: form.categoryId === cat.id ? cat.color : '#6B7280',
                    background: form.categoryId === cat.id ? cat.color + '08' : 'transparent',
                  }}>
                  <span className="rounded-full" style={{ width: 6, height: 6, background: cat.color }} />
                  {cat.name}
                </button>
              ))}
            </div>
          </div>

          {/* Universal Fields — v0.7.16: branded-Pflicht analog NewProductModal */}
          {(() => {
            // v0.7.16 — unbranded: cat-gold-jewelry + cat-accessory.
    const brandedRequired = isBrandRequired(selectedCat?.id || '');
    // DISPLAY-NAME — bei Gold-Diamond Jewellery nicht verlangt und nicht gezeigt.
    if (brandModelHidden(selectedCat?.id) && !form.brand && !form.name) return null;
            return (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20 }}>
                <div id="new-field-brand">
                  <Input required={brandedRequired}
                    label={brandedRequired ? 'BRAND' : 'BRAND (OPTIONAL)'}
                    placeholder={brandedRequired ? 'e.g. Rolex, Hermes, Cartier' : 'leer = unbranded'}
                    value={form.brand || ''} error={errors.brand}
                    onChange={e => { setForm({ ...form, brand: e.target.value }); if (errors.brand) setErrors({ ...errors, brand: '' }); }} />
                </div>
                <div id="new-field-name">
                  <Input required={brandedRequired}
                    label={brandedRequired ? 'NAME / MODEL' : 'NAME / MODEL (OPTIONAL)'}
                    placeholder={brandedRequired ? 'e.g. Submariner, Birkin 30' : 'leer = Beleg nimmt Beschreibung'}
                    value={form.name || ''} error={errors.name}
                    onChange={e => { setForm({ ...form, name: e.target.value }); if (errors.name) setErrors({ ...errors, name: '' }); }} />
                </div>
              </div>
            );
          })()}
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 20 }}>
            <SkuInput value={form.sku || ''} onChange={v => setForm({ ...form, sku: v })}
              previewSeed={buildSkuSeed(form.brand, form.categoryId)} />
            <Input label="QUANTITY" type="number" placeholder="1" value={form.quantity || 1}
              onChange={e => setForm({ ...form, quantity: Math.max(1, Number(e.target.value) || 1) })} />
          </div>

          {/* Dynamic Attributes from Category */}
          {selectedCat && selectedCat.attributes.length > 0 && (
            <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
              <span className="text-overline" style={{ marginBottom: 12 }}>{selectedCat.name.toUpperCase()} DETAILS</span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 12 }}>
                {/* DESKTOP-CONTRACT: visibility from the shared contract (dependsOn-aware) —
                    one rule for create, edit and mobile. */}
                {editableAttributes(selectedCat, form.attributes).map(attr => {
                // STONES — die EINE Steinliste; Diamond Weight steht dort, nicht als eigenes Feld.
                if (attr.type === 'stones') {
                  return <StonesEditor key={attr.key} value={form.attributes?.stones} attributes={form.attributes as Record<string, unknown>}
                    onChange={(rows) => setForm(p => ({ ...p, attributes: { ...(p.attributes || {}), stones: rows as never } }))} />;
                }
                  const errKey = `attr_${attr.key}`;
                  const hasErr = !!errors[errKey];
                  // Selects mit vielen Chips (≥8) bekommen volle Grid-Breite,
                  // damit die Höhenungleichheit nicht zu Gaps in der Nachbar-Spalte führt.
                  const isWide = attr.type === 'select' && (attr.options?.length || 0) >= 8;
                  if (attr.type === 'select' && attr.options) {
                    return (
                      <div key={attr.key} id={`new-field-${errKey}`} style={{ padding: hasErr ? 8 : 0, border: hasErr ? '1px solid #DC2626' : 'none', borderRadius: 8, gridColumn: isWide ? '1 / -1' : 'auto' }}>
                        <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>
                          {attr.label.toUpperCase()}
                          {attr.required && <span style={{ color: '#DC2626', marginLeft: 4 }}>*</span>}
                        </span>
                        <div className="flex flex-wrap gap-1" style={{ marginTop: 6 }}>
                          {attr.options.map(opt => (
                            <button key={opt} onClick={() => { toggleAttr(attr.key, opt); if (hasErr) setErrors({ ...errors, [errKey]: '' }); }}
                              className="cursor-pointer transition-all duration-200"
                              style={{
                                padding: '4px 10px', fontSize: 11, borderRadius: 999,
                                border: `1px solid ${form.attributes?.[attr.key] === opt ? '#0F0F10' : '#D5D9DE'}`,
                                color: form.attributes?.[attr.key] === opt ? '#0F0F10' : '#6B7280',
                                background: form.attributes?.[attr.key] === opt ? 'rgba(15,15,16,0.06)' : 'transparent',
                              }}>{opt}</button>
                          ))}
                        </div>
                        {hasErr && <span style={{ fontSize: 12, color: '#DC2626', display: 'block', marginTop: 4 }}>{errors[errKey]}</span>}
                      </div>
                    );
                  }
                  // v0.7.14 — Boolean → Yes/No-Toggle.
                  if (attr.type === 'boolean') {
                    const val = form.attributes?.[attr.key];
                    return (
                      <div key={attr.key} id={`new-field-${errKey}`} style={{ padding: hasErr ? 8 : 0, border: hasErr ? '1px solid #DC2626' : 'none', borderRadius: 8 }}>
                        <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>
                          {attr.label.toUpperCase()}
                          {attr.required && <span style={{ color: '#DC2626', marginLeft: 4 }}>*</span>}
                        </span>
                        <div className="flex gap-2" style={{ marginTop: 6 }}>
                          {[true, false].map(opt => (
                            <button key={String(opt)} type="button" onClick={() => { toggleAttr(attr.key, opt); if (hasErr) setErrors({ ...errors, [errKey]: '' }); }}
                              className="cursor-pointer rounded"
                              style={{
                                padding: '4px 14px', fontSize: 11, borderRadius: 999,
                                border: `1px solid ${val === opt ? '#0F0F10' : '#D5D9DE'}`,
                                color: val === opt ? '#0F0F10' : '#6B7280',
                                background: val === opt ? 'rgba(15,15,16,0.06)' : 'transparent',
                              }}>{opt ? 'Yes' : 'No'}</button>
                          ))}
                        </div>
                        {hasErr && <span style={{ fontSize: 12, color: '#DC2626', display: 'block', marginTop: 4 }}>{errors[errKey]}</span>}
                      </div>
                    );
                  }
                  return (
                    <div key={attr.key} id={`new-field-${errKey}`}>
                      <Input
                        required={attr.required}
                        label={attr.label.toUpperCase() + (attr.unit ? ` (${attr.unit})` : '')}
                        type={attr.type === 'number' ? 'number' : 'text'}
                        placeholder={attr.label}
                        value={(form.attributes?.[attr.key] as string) || ''}
                        error={errors[errKey]}
                        onChange={e => { updateAttr(attr.key, attr.type === 'number' ? Number(e.target.value) : e.target.value); if (hasErr) setErrors({ ...errors, [errKey]: '' }); }}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Condition — optional (2026-05-17). */}
          {selectedCat && selectedCat.conditionOptions.length > 0 && (
            <div id="new-field-condition">
              <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>
                CONDITION
              </span>
              <div className="flex gap-2" style={{ marginTop: 8 }}>
                {selectedCat.conditionOptions.map(cond => (
                  <button key={cond} onClick={() => { setForm({ ...form, condition: cond }); if (errors.condition) setErrors({ ...errors, condition: '' }); }}
                    className="cursor-pointer rounded transition-all duration-200"
                    style={{
                      padding: '7px 14px', fontSize: 12,
                      border: `1px solid ${form.condition === cond ? '#0F0F10' : '#D5D9DE'}`,
                      color: form.condition === cond ? '#0F0F10' : '#6B7280',
                      background: form.condition === cond ? 'rgba(15,15,16,0.06)' : 'transparent',
                    }}>{cond}</button>
                ))}
              </div>
              {errors.condition && <span style={{ fontSize: 12, color: '#DC2626', display: 'block', marginTop: 4 }}>{errors.condition}</span>}
            </div>
          )}

          {/* Scope */}
          {selectedCat && selectedCat.scopeOptions.length > 0 && (
            <div>
              <span className="text-overline" style={{ marginBottom: 8 }}>INCLUDED</span>
              <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
                {selectedCat.scopeOptions.map(item => {
                  const sel = (form.scopeOfDelivery || []).includes(item);
                  return (
                    <button key={item}
                      onClick={() => {
                        const s = form.scopeOfDelivery || [];
                        setForm({ ...form, scopeOfDelivery: sel ? s.filter(x => x !== item) : [...s, item] });
                      }}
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

          {/* Plan §Product §4: AI-Identify füllt alle Kategorie-Felder für ALLE Kategorien aus. */}
          {form.categoryId && (
            <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
              <div className="flex items-center justify-between" style={{ marginBottom: 10 }}>
                <div>
                  <span className="text-overline">AI IDENTIFY &amp; RESEARCH</span>
                  <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>
                    Fills brand, name, all category attributes, condition, market value, description — you can still edit anything after.
                  </div>
                  {aiGate.reason && <div data-ai-reason style={{ fontSize: 11, color: '#AA6E6E', marginTop: 4 }}>{aiGate.reason}</div>}
                </div>
                <button
                  disabled={aiBusy || aiGate.disabled}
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
                    if (!form.categoryId) { alert('Select a category first'); return; }
                    const hasImage = (form.images || []).length > 0;
                    const hasHints = !!form.brand || !!form.name || !!form.sku;
                    if (!hasImage && !hasHints) {
                      alert('Add a photo OR type a brand/name/reference hint first, then click AI Identify.');
                      return;
                    }
                    setAiBusy(true);
                    const myReq = ++aiReqRef.current;
                    const frozenImg = form.images?.[0];
                    try {
                      // MEDIA-04A-3B2C3-R3: route through the SINGLE central adapter
                      // (safe fresh data: URL only for a not-yet-saved product;
                      // never a blob:/object URL) — no direct provider call.
                      const { shouldApplyEphemeralResult } = await import('@/core/media/ai-image-source');
                      const { identifyProductFromResolvedInput } = await import('@/core/ai/identify-adapter');
                      const aiOut = await identifyProductFromResolvedInput({
                        productId: undefined,
                        formImage0: hasImage ? form.images![0] : undefined,
                        categoryId: form.categoryId as AiCategoryId,
                        hints: hasHints ? { brand: form.brand, name: form.name, reference: form.sku } : undefined,
                      });
                      if (!aiOut.ok) { if (aiOut.blocking) alert(`AI: ${aiOut.error}`); setAiBusy(false); return; }
                      const result = aiOut.result;
                      if (!shouldApplyEphemeralResult({ myRequestId: myReq, latestRequestId: aiReqRef.current, unmounted: !aiMountedRef.current, frozenImage: frozenImg, currentImage: aiImgRef.current })) { setAiBusy(false); return; }
                      setForm(f => {
                        const updated = { ...f };
                        if (result.brand) updated.brand = result.brand;
                        if (result.name) updated.name = result.name;
                        // SKU-UNIFY — the AI does NOT decide a SKU (the mobile contract, now shared):
                        // the durable allocator assigns one at the create, from brand + category.
                        if (result.condition) updated.condition = result.condition;
                        if (result.description) updated.notes = f.notes ? `${f.notes}\n\n${result.description}` : result.description;
                        // AI-PRICE — the model does not price the stock, and that includes the
                        // negotiation floor and ceiling: they are sale prices like any other.
                        if (result.taxScheme && !f.taxScheme) updated.taxScheme = result.taxScheme;
                        if (result.storageLocation && !f.storageLocation) updated.storageLocation = result.storageLocation;
                        if (Array.isArray(result.scopeOfDelivery) && result.scopeOfDelivery.length > 0 && (!f.scopeOfDelivery || f.scopeOfDelivery.length === 0)) {
                          updated.scopeOfDelivery = result.scopeOfDelivery;
                        }
                        // Kategorie-Attribute — Merge, Skalare/Booleans direkt übernehmen
                        // STONES — die KI schlägt vor; eine schon erfasste Steinliste bleibt.
                        updated.attributes = mergeAiAttributes(f.attributes, result.attributes) as Product['attributes'];
                        return updated;
                      });
                      // Sofortige Duplicate-Detection mit den frisch extrahierten
                      // Feldern — User sieht direkt nach AI-Identify, ob das Item
                      // schon im Bestand ist (Bild + Details Seite an Seite).
                      // setForm ist async; wir bauen den Kandidaten manuell aus result.
                      const candidate: Partial<Product> = {
                        categoryId: form.categoryId,
                        brand: result.brand || form.brand,
                        name: result.name || form.name,
                        sku: form.sku || undefined,
                        attributes: { ...(form.attributes || {}), ...(result.attributes || {}) } as Product['attributes'],
                        images: form.images,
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

          {/* Images */}
          <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
            <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
              <span className="text-overline">PHOTOS</span>
              <span style={{ fontSize: 11, color: '#6B7280' }}>Add at least one photo for best AI results</span>
            </div>
            <div style={{ marginTop: 0 }}>
              <ImageUpload images={form.images || []} onChange={imgs => setForm({ ...form, images: imgs })} maxImages={6} />
            </div>
            {variantCtx && (
              <label data-variant-reuse-photo style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 10, fontSize: 12, color: '#0F0F10' }}>
                <input type="checkbox" checked={reuseVariantPhoto() && (form.images || []).length === 0} disabled={(form.images || []).length > 0}
                  onChange={(e) => { const on = e.target.checked; setVariantCtx((v) => (v ? { ...v, reusePhoto: on ? 'yes' : 'no' } : v)); }} />
                <span>Use the existing model photo (no upload, no new file — the new item only references it).
                  {(form.images || []).length > 0 ? ' Not used: this piece has its own photo.' : ''}</span>
              </label>
            )}
            {variantCtx && variantKaratDiffers && (form.images || []).length === 0 && (
              <div data-variant-photo-karat-warning style={{ marginTop: 6, fontSize: 12, color: '#B45309' }}>
                Karat &amp; Color differs from the original ({String(((variantTemplate?.attributes ?? {}) as Record<string, unknown>).karat ?? '—')}).
                {reuseVariantPhoto() ? ' The photo may show a different gold colour — use it only if it really fits.' : ' Its photo is not taken over unless you tick the box.'}
              </div>
            )}
          </div>

          {/* Pricing */}
          <div style={{ borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
            <span className="text-overline" style={{ marginBottom: 12 }}>PRICING</span>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20, marginTop: 12 }}>
              <div id="new-field-purchasePrice">
                <Input label="PURCHASE PRICE (BHD)" type="number" placeholder="0 = unknown" value={form.purchasePrice || ''} error={errors.purchasePrice}
                  onChange={e => { setForm({ ...form, purchasePrice: Number(e.target.value) || 0 }); if (errors.purchasePrice) setErrors({ ...errors, purchasePrice: '' }); }} />
              </div>
              <Input label="SALE PRICE (BHD)" type="number" placeholder="Listing / target price" value={form.plannedSalePrice || ''} onChange={e => setForm({ ...form, plannedSalePrice: Number(e.target.value) || undefined })} />
              <Input label="MIN SALE PRICE (BHD)" type="number" placeholder="Negotiation floor" value={form.minSalePrice || ''} onChange={e => setForm({ ...form, minSalePrice: Number(e.target.value) || undefined })} />
            </div>
            {form.purchasePrice && form.plannedSalePrice && (
              <div className="rounded font-mono" style={{
                marginTop: 12, padding: 12, background: '#F2F7FA', border: '1px solid #E5E9EE',
                fontSize: 13, display: 'flex', justifyContent: 'space-between',
              }}>
                <span style={{ color: '#6B7280' }}>Expected Margin</span>
                <span style={{ color: (form.plannedSalePrice - form.purchasePrice) >= 0 ? '#7EAA6E' : '#AA6E6E' }}>
                  <Bhd v={form.plannedSalePrice - form.purchasePrice}/> BHD ({((form.plannedSalePrice - form.purchasePrice) / form.purchasePrice * 100).toFixed(1)}%)
                </span>
              </div>
            )}
          </div>

          {/* Tax Scheme */}
          <div id="new-field-taxScheme" style={{ padding: errors.taxScheme ? 8 : 0, border: errors.taxScheme ? '1px solid #DC2626' : 'none', borderRadius: 8 }}>
            <span className="text-overline" style={{ marginBottom: 8 }}>TAX SCHEME</span>
            <div className="flex gap-2" style={{ marginTop: 8 }}>
              {(['MARGIN', 'VAT_10', 'ZERO'] as TaxScheme[]).map(scheme => (
                <button key={scheme} onClick={() => setForm({ ...form, taxScheme: scheme })}
                  className="cursor-pointer rounded transition-all duration-200"
                  style={{
                    padding: '7px 14px', fontSize: 12,
                    border: `1px solid ${form.taxScheme === scheme ? '#0F0F10' : '#D5D9DE'}`,
                    color: form.taxScheme === scheme ? '#0F0F10' : '#6B7280',
                    background: form.taxScheme === scheme ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{scheme === 'MARGIN' ? 'Margin' : scheme === 'VAT_10' ? 'VAT 10%' : 'Zero'}</button>
              ))}
            </div>
            {errors.taxScheme && <span style={{ fontSize: 11, color: '#DC2626', marginTop: 6, display: 'block' }}>{errors.taxScheme}</span>}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20 }}>
            <Input label="STORAGE LOCATION" placeholder="Safe, Shelf, Display..." value={form.storageLocation || ''} onChange={e => setForm({ ...form, storageLocation: e.target.value })} />
            <Input label="SUPPLIER" placeholder="Supplier name" value={form.supplierName || ''} onChange={e => setForm({ ...form, supplierName: e.target.value })} />
          </div>

          {/* OLD STOCK — „Collection → New Item" erfasst vorhandene eigene Ware (Altbestand): der Einkaufspreis ist der
              historische Einstand, es fließt kein Geld. Neu gekaufte Ware geht über Purchase. Deshalb gibt es hier kein
              „Paid from" mehr (es buchte nie etwas, behauptete aber einen Kassenabzug). */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20 }}>
            <Input label="PURCHASE SOURCE" placeholder="Souq, Private seller, Auction..." value={form.purchaseSource || ''} onChange={e => setForm({ ...form, purchaseSource: e.target.value })} />
            <p data-old-stock-note style={{ fontSize: 12, color: '#6B7280', alignSelf: 'end', margin: 0 }}>
              Records stock you already own: the purchase price is its historical cost, no money is booked. Buy new goods with a Purchase.
            </p>
          </div>

          {/* MEDIA-04A-3B2B — partial-create warning. The product exists but its
              images are not fully in place; the modal stays open so the user can
              retry without creating a second product. */}
          {createWarning && (
            <div className="rounded" style={{ marginTop: 12, padding: 12, background: '#FBF3E7', border: '1px solid #E7D3AE', fontSize: 12, color: '#8A5A00' }}>
              {createWarning}
            </div>
          )}
          {/* R5B — der Ausgang des Anlegens, auf beiden Rechnern an derselben Stelle. */}
          <DuplicateHintLine matches={duplicateHints} onOpen={() => { setDuplicateCompare(true); setDuplicateMatches(duplicateHints); }} />
          <WriteError text={w.fehler} />
          <div className="flex justify-end gap-3" style={{ marginTop: 8, paddingTop: 16, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowNew(false)}>Cancel</Button>
            <Button variant="primary" onClick={handleCreate} disabled={createBusy || w.busy} data-create-product>
              {createBusy ? 'Saving…' : retryProductId ? 'Retry images' : 'Add to Collection'}
            </Button>
          </div>
        </div>
      </Modal>

      <GroupItemsModal open={groupItemsOpen} onClose={() => setGroupItemsOpen(false)} />
      <DuplicateWarningModal
        open={duplicateMatches.length > 0}
        matches={duplicateMatches}
        compareOnly={duplicateCompare}
        candidate={form}
        onCancel={() => { lastDismissedFp.current = fp; if (!duplicateCompare) confirmedDupKey.current = pendingDupKey.current; setDuplicateCompare(false); setDuplicateMatches([]); }}
        onCreateAnyway={confirmCreateAnyway}
        onPickExisting={(id) => { setDuplicateMatches([]); setShowNew(false); navigate(`/collection/${id}`); }}
        onCopyDetails={(id) => {
          const src = products.find(p => p.id === id);
          if (!src) return;
          // Stamm-Daten übernehmen — SKU/Serial/Purchase bleiben leer,
          // weil das physisch ein anderes Stück ist. Bild nur kopieren, wenn
          // der User noch keins selbst hochgeladen hat (Quick-Capture-Pfad).
          const srcAttrs = copiedAttributes(src);
          setForm(f => ({
            ...f,
            brand: src.brand,
            name: src.name,
            categoryId: src.categoryId,
            condition: src.condition,
            taxScheme: src.taxScheme,
            plannedSalePrice: src.plannedSalePrice,
            minSalePrice: src.minSalePrice,
            maxSalePrice: src.maxSalePrice,
            storageLocation: src.storageLocation,
            scopeOfDelivery: [...(src.scopeOfDelivery || [])],
            notes: src.notes,
            images: (f.images && f.images.length > 0) ? f.images : [...(src.images || [])],
            attributes: { ...(f.attributes || {}), ...srcAttrs } as typeof f.attributes,
          }));
          setSelectedCat(categories.find(c => c.id === src.categoryId) || null);
          // Der Merker gilt dem Zustand, den das Formular JETZT bekommt — nicht dem von vorher.
          lastDismissedFp.current = fingerprintAfterCopy(form, src);
          setDuplicateMatches([]);
        }}
      />

      {/* v0.7.20 — Bestaetigung Bulk-Delete. Listet die ausgewaehlten (sauberen)
          Produkte; nur diese werden geloescht. Verknuepfte sind gar nicht erst
          selektierbar. */}
      <ProductPriceModal productId={preisArtikelId} onClose={() => setPreisArtikelId(null)} />

      <PhotoSearchModal open={photoSearchOpen} onClose={() => setPhotoSearchOpen(false)} products={products} categories={categories} />
      <StockCheckInventoryModal
        open={inventoryOpen}
        onClose={() => setInventoryOpen(false)}
        products={filtered}
        categories={categories}
      />

      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete items?" width={480}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{
            padding: '10px 14px', borderRadius: 8,
            background: '#FDF2F2', border: '1px solid #F5D5D5',
            color: '#AA6E6E', fontSize: 13, lineHeight: 1.5,
          }}>
            You are about to permanently delete <strong>{selectedIds.size}</strong> item{selectedIds.size === 1 ? '' : 's'}.
            This <strong>cannot be undone</strong>. Only items with no links (not used in any
            invoice, purchase, consignment, production, etc.) can be deleted.
          </div>
          <div style={{ maxHeight: '40vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {Array.from(selectedIds).map(id => {
              const p = products.find(x => x.id === id);
              if (!p) return null;
              return (
                <div key={id} className="flex items-center gap-3" style={{
                  padding: '8px 10px', borderRadius: 8, background: '#F2F7FA', border: '1px solid #E5E9EE',
                }}>
                  <div style={{ width: 36, height: 36, borderRadius: 6, overflow: 'hidden', background: '#FFFFFF', border: '1px solid #E5E9EE', flexShrink: 0 }}
                    className="flex items-center justify-center">
                    <CollectionProductThumb
                      product={p}
                      tenantId={mediaTenantId}
                      branchId={sessionBranchId}
                      iconSize={16}
                      iconColor="#9CA3AF"
                      iconStrokeWidth={1.2}
                    />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {productDisplayName(p) || '(unnamed)'}
                    </div>
                    {p.sku && <div className="font-mono" style={{ fontSize: 11, color: '#6B7280' }}>{p.sku}</div>}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex justify-end gap-3" style={{ paddingTop: 8, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button variant="primary" {...primaryOnlyDeleteProps()} onClick={performDelete}>
              <Trash2 size={14} /> Delete {selectedIds.size} item{selectedIds.size === 1 ? '' : 's'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* v0.7.27 — ZPL-Bulk-Tag-Druck (gerade Anzahl, 2 Tags pro Vorschub) */}
      <Modal open={showBulkPrint} onClose={() => setShowBulkPrint(false)} title="Print Tags (Zebra ZPL)" width={440}>
        {(() => {
          // JEWELLERY-LABEL — ein Etikett, dessen Angaben (Größe/Material) nicht vollständig passen, wird nicht
          // gedruckt und hier genannt; gekürzt wird nie. Die übrigen Etiketten druckt der Knopf wie bisher.
          const selAll = filtered.filter(p => printSelectedIds.has(p.id));
          const blocked = selAll.map(p => ({ p, problem: tagProblem(p, getCat(p.categoryId)) })).filter(x => x.problem);
          const selProducts = selAll.filter(p => !blocked.some(b => b.p.id === p.id));
          const productCount = selProducts.length;
          const tagCount = productCount % 2 === 1 ? productCount + 1 : productCount;
          return (
            <>
              {!canRawPrint() && (
                <div style={{ padding: '10px 12px', borderRadius: 8, marginBottom: 16, background: '#FFF7ED', border: '1px solid #FED7AA', color: '#9A6B3F', fontSize: 12.5, lineHeight: 1.5 }}>
                  Raw printing only works in the <strong>desktop app</strong>, not the browser preview.
                </div>
              )}
              <div style={{ padding: '12px 14px', borderRadius: 8, marginBottom: 16, background: '#F9FAFB', border: '1px solid #E5E7EB', fontSize: 13, color: '#374151', lineHeight: 1.6 }}>
                <div><strong style={{ color: '#0F0F10' }}>{productCount}</strong> product{productCount === 1 ? '' : 's'} selected.</div>
                <div>Prints <strong style={{ color: '#0F0F10' }}>{tagCount}</strong> tag{tagCount === 1 ? '' : 's'} (1 per product){tagCount !== productCount ? ' — rounded up to an even number (+1 spare of the last item) so no label is wasted' : ''}.</div>
                <div style={{ marginTop: 6, fontSize: 12, color: '#6B7280' }}>2 tags share one feed strip, so the total is always even.</div>
              </div>
              {blocked.length > 0 && (
                <div data-tag-blocked={blocked.length} style={{ padding: '10px 12px', borderRadius: 8, marginBottom: 16, background: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C', fontSize: 12.5, lineHeight: 1.5 }}>
                  <strong>{blocked.length} tag{blocked.length === 1 ? '' : 's'} not printed</strong> — the details would not fit completely, and nothing is cut off:
                  {blocked.map(b => <div key={b.p.id} style={{ marginTop: 4 }}>{b.p.sku || b.p.name || b.p.id}: {b.problem}.</div>)}
                </div>
              )}
              <div style={{ marginBottom: 16 }}>
                <label style={{ fontSize: 11, color: '#6B7280', display: 'block', marginBottom: 4 }}>PRINTER</label>
                <Input value={bulkPrinter} onChange={e => setBulkPrinter(e.target.value)} placeholder="Zebra ZD220 (203 dpi) - ZPL" />
              </div>
              {bulkError && (
                <div style={{ padding: '8px 12px', borderRadius: 8, marginBottom: 14, background: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C', fontSize: 12.5 }}>{bulkError}</div>
              )}
              <div className="flex justify-end gap-3">
                <Button variant="ghost" onClick={() => setShowBulkPrint(false)}>Cancel</Button>
                <Button variant="primary" disabled={bulkBusy || productCount === 0} onClick={async () => {
                  setBulkBusy(true); setBulkError(null);
                  try {
                    setTagPrinterName(bulkPrinter);
                    const items = selProducts.map(p => ({ product: p, category: getCat(p.categoryId) }));
                    if (items.length === 0) throw new Error('No products selected.');
                    if (items.length % 2 === 1) items.push(items[items.length - 1]); // gerade machen
                    const zpl = buildBatchTagsZpl(items);
                    await printRawZpl(zpl, bulkPrinter);
                    setShowBulkPrint(false);
                    setPrintMode(false);
                    setPrintSelectedIds(new Set());
                  } catch (e) {
                    setBulkError(e instanceof Error ? e.message : String(e));
                  } finally {
                    setBulkBusy(false);
                  }
                }}>{bulkBusy ? 'Printing...' : `Print ${tagCount}`}</Button>
              </div>
            </>
          );
        })()}
      </Modal>
    </PageLayout>
  );
}
