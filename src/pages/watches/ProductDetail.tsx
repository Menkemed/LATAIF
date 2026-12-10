import { useEffect, useMemo, useRef, useState } from 'react';
import { deleteProductOnPrimary } from '@/core/data/store-actions-on-primary';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Edit3, Package, Trash2, Save, Tag, Sparkles, AlertTriangle, ChevronDown, BarChart3, PieChart, Receipt, Factory } from 'lucide-react';
import { useGoBack } from '@/hooks/useGoBack';
import { useReturnToList } from '@/hooks/useListNav';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Bhd } from '@/components/ui/Bhd';
import { StatusDot } from '@/components/ui/StatusDot';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { SkuInput } from '@/components/ui/SkuInput';
import { buildSkuSeed, skuIsEmpty } from '@/core/products/sku-allocation';
import { ImageUpload } from '@/components/ui/ImageUpload';
import { ImageLightbox } from '@/components/ui/ImageLightbox';
import { useProductStore, MEDIA_EDIT_GALLERY_BASELINE_CHANGED, type EditProductResult } from '@/stores/productStore';
import { pendingEdits, pendingList, rebaseFormUpdater, rebaseAttrsUpdater, type EditBasis, type PendingEntry } from '@/core/products/edit-pending';
import { useSharedWrite, fehlertext } from '@/core/data/shared-write';
// CENTRAL-UI-PARITY R6F — der Bildweg auf PC2: Plätze aus dem Entwurf, neue Fotos über die Ablage.
import { planRemoteGallery, GalleryPlanError } from '@/core/products/gallery-plan';
import { stageDataUrls, StagingUploadError } from '@/core/bridge/client-staging-upload';
import type { GallerySlot } from '@/core/bridge/product-commands';
import { confirmAiIdentificationInHouse } from '@/core/products/ai-confirm';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { StockAdjustmentPanel } from '@/components/products/StockAdjustmentPanel';
import { ModelSection } from '@/components/products/models/ModelSection';
import { updatePayload, PRODUCT_UPDATE_FIELDS } from '@/core/data/write-payloads';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useRepairStore, repairTotalCostInHouse } from '@/stores/repairStore';
import { usePermission } from '@/hooks/usePermission';
import { useAuthStore } from '@/stores/authStore';
import { useProductMediaPresentation } from '@/hooks/useProductMediaPresentation';
import { presentationSrcs, isResolvingMedia } from '@/core/media/presentation';
import { presentationToResolverStatus, editSaveFailsClosed, type ResolverStatus } from '@/core/media/product-edit-draft';
import { validateProductFields, blockingIssues, stripStaleAttributes, isBrandRequired, editableAttributes } from '@/core/products/field-contract';
import { identifyProductFromResolvedInput } from '@/core/ai/identify-adapter';
import { buildAiAttributePatch, buildAiFormPatch, type FormLike } from '@/core/ai/edit-merge';
import { applyChoiceSelection, optionsWithStored } from '@/core/products/choice-value';
import { vatEngine } from '@/core/tax/vat-engine';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import { StockCheckPanel } from '@/components/products/StockCheckPanel';
import type { Product, TaxScheme, AttributeValue } from '@/core/models/types';
import type { AiCategoryId } from '@/core/ai/ai-service';
// CENTRAL-UI-PARITY R2D — Mandant und Artikelhistorie ohne eigene Abfrage in der Seite.
import { useSharedRead, sessionTenantId } from '@/core/data/shared-read';
import { productDetailReadsFor } from '@/core/data/page-reads';
import { productLotsFor } from '@/core/data/domain-reads';
import { useAiIdentifyGate, aiTextLocked, AI_TEXT_ON_PRIMARY } from '@/core/ai/ai-availability';
import { productDisplayName, productDisplayLines, brandModelHidden } from '@/core/products/display-name';
import { StonesEditor } from '@/components/products/StonesEditor';
import { diamondWeightInfo, readStones } from '@/core/products/stones';
import { invoiceDisplayStatus, INVOICE_STATUS_STYLE } from '@/core/invoices/invoice-display-status';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

/**
 * B1 — eine Seite je Artikel. Die Route `/collection/:id` behält dieselbe Instanz, wenn nur die id wechselt (Zurück/Vor,
 * Varianten-Zeile, Duplikat-Dialog). Eine offene Maske samt Ausgangsstand, Entwurf und Bildstatus des ALTEN Artikels
 * würde sonst auf den neuen übertragen. Der Schlüssel macht jeden Artikel zu einer frischen Seite.
 */
export function ProductDetail() {
  const { id } = useParams<{ id: string }>();
  return <ProductDetailPage key={id ?? ''} />;
}

function ProductDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const goBack = useGoBack('/collection');
  // LIST NAVIGATION UX (v0.8.98) — nach dem Löschen: kam man direkt aus der Liste, zurück dorthin (Suche, Filter,
  // Position); sonst frisch zur Liste wie bisher.
  const returnToList = useReturnToList('/collection');
  const { products, categories, loadProducts, loadCategories, editProductWithMedia, editProductTextDurably, isSkuTaken, getProductLinks } = useProductStore();
  const { invoices, loadInvoices } = useInvoiceStore();
  const { purchases, loadPurchases } = usePurchaseStore();
  const { repairs, loadRepairs } = useRepairStore();
  const [editing, setEditing] = useState(false);
  // PURCHASE-EDIT D13 — „Edit item" aus der Einkaufsbearbeitung öffnet die Maske direkt und führt dorthin zurück.
  const [searchParams] = useSearchParams();
  const fromPurchase = searchParams.get('fromPurchase');
  // D7 — die Begründung, wenn ein schon verkaufter Artikel seine Druckangaben ändert (das Haus verlangt sie).
  const [editReason, setEditReason] = useState('');
  const [reasonAsked, setReasonAsked] = useState(false);
  // v0.8.91 — „Find Next SKU": nur die Absicht. Die Nummer vergibt das Haus beim Speichern (Primary-Zähler, auch für PC2);
  // die Vorschau verbraucht nichts. Jede neue Bearbeitung beginnt ohne sie.
  const [skuAuto, setSkuAuto] = useState(false);
  useEffect(() => { setSkuAuto(false); }, [editing, id]);
  // CENTRAL-UI-PARITY R4B — dieselbe Maske, zwei Anschluesse hinter dem Speichern.
  const aendern = useSharedWrite<EditProductResult>('products.update');
  // CENTRAL-UI-PARITY R6B — „KI-Identifikation bestätigen": eine eigene Absicht auf derselben
  // Buchung (`products.update`, allein mit `aiConfirmedAt: true`). Die Zeit stempelt das Haus.
  const bestaetigen = useSharedWrite<{ aiConfirmedAt: string }>('products.update');
  const [aiFehler, setAiFehler] = useState('');
  async function aiBestaetigen() {
    if (!id) return;
    setAiFehler('');
    const r = await bestaetigen.save({
      local: () => confirmAiIdentificationInHouse(id),
      remote: () => ({ id, aiConfirmedAt: true }),
      shape: (v) => ({ aiConfirmedAt: String(v.aiConfirmedAt ?? '') }),
    });
    if (r.kind !== 'ok') { setAiFehler(fehlertext(r)); return; }
    loadProducts();
  }
  // MEDIA-04A-3B2C2-R2: bump to force the resolver to re-resolve after a durable
  // edit save (new gallery in, old Object-URLs revoked once). Refs guard the
  // async save from applying UI updates onto a different/unmounted product.
  const [mediaReloadNonce, setMediaReloadNonce] = useState(0);
  const mountedRef = useRef(true);
  const idRef = useRef(id);
  idRef.current = id;
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  // MEDIA-04A-3B2C3-R1: AI request supersession + frozen picked-image guard.
  const aiReqRef = useRef(0);
  const aiImgRef = useRef<string | undefined>(undefined);
  const [form, setForm] = useState<Partial<Product>>({});
  // MEDIA-EDIT-PRESERVE — did the user actually change any image in THIS edit
  // session? Only a true media edit may reconcile (and possibly remove) the
  // durable gallery. A pure text/attribute save with `imagesDirty === false`
  // goes through editProductTextDurably, which never touches media_links — so a
  // mobile product's photo (which lives only in the gallery, products.images is
  // '[]') can never be soft-deleted by editing year/condition/price/etc.
  const [imagesDirty, setImagesDirty] = useState(false);
  // MEDIA-EDIT-PRESERVE-R2 — the second half of the media-edit contract: an image edit may only be
  // reconciled against the durable gallery when the draft PROVABLY came from the final (authoritative)
  // gallery. `draftSeeded` is that proof — it is set only by the seed effect below, which runs only
  // once the resolver has concluded. Until then the image controls stay disabled, so `imagesDirty`
  // cannot even become true; and the save additionally fails closed (belt and braces). Without this,
  // touching images while the gallery was still resolving produced a draft that did not contain the
  // existing images, and the reconcile retired them — the same loss class as the original live P1.
  const [draftSeeded, setDraftSeeded] = useState(false);
  // Re-entry trigger for the E2E-only seed hold below (inert in production: the hold branch is
  // unreachable there, so this counter never changes).
  const [e2eSeedTick, setE2eSeedTick] = useState(0);
  aiImgRef.current = form.images?.[0]; // R1: mirror current picked image for the stale guard
  const [formAttrs, setFormAttrs] = useState<Record<string, AttributeValue>>({});
  // KONFLIKT-RÜCKWEG — der Ausgangsstand dieser Maske (beim Öffnen; nach einem Konflikt der neu geladene Stand). Ungespeichert
  // ist, was der Benutzer gegenüber ihm geändert hat; lädt der Artikel neu, bleiben genau diese Eingaben über den aktuellen
  // Daten stehen (vorher verwarf das Neuladen sie still).
  const basis = useRef<EditBasis | null>(null);
  const formRef = useRef(form); formRef.current = form;
  const attrsRef = useRef(formAttrs); attrsRef.current = formAttrs;
  /** Nach einem Konflikt: der nächste neu geladene Stand wird die Grundlage, die Liste zeigt, was noch offen ist. */
  const neuBasieren = useRef(false);
  /** Primary: dasselbe Feld wurde auch woanders geändert — der nächste Klick auf Save zeigt das erst und speichert nicht. */
  const zweiterKlick = useRef(false);
  /** Neue, noch nicht gespeicherte Fotos warten, bis die Galerie nach einem Konflikt neu geladen ist. */
  const wartendeFotos = useRef<{ neu: string[]; alteDarstellung: unknown } | null>(null);
  const [offen, setOffen] = useState<PendingEntry[] | null>(null);
  const [fotoHinweis, setFotoHinweis] = useState<{ neu: number; verworfen: boolean } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  // R7B PP-3 — auf PC2 erkennt der Primary (auch am gespeicherten Hauptbild); Preisvorschlag bleibt am Primary.
  const aiGate = useAiIdentifyGate((form.images || []).length > 0);
  const [aiResult, setAiResult] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [lotsExpanded, setLotsExpanded] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // v0.7.19 — Foto-Lightbox (Hero + Gallery-Thumbs anklickbar)
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  // v0.7.20 — Verknuepfungen fuer den Delete-Dialog. Verknuepfte Produkte
  // (Invoice/Purchase/Consignment/Production/...) sind nicht loeschbar.
  const deleteLinks = useMemo(
    () => (confirmDelete && id) ? (getProductLinks([id]).get(id) || []) : [],
    [confirmDelete, id, getProductLinks]
  );
  const perm = usePermission();

  useEffect(() => { loadCategories(); loadProducts(); loadRepairs(); loadInvoices(); loadPurchases(); }, [loadCategories, loadProducts, loadRepairs, loadInvoices, loadPurchases]);

  // Plan §Repair §Own-Item: alle Repairs die mit diesem Produkt verlinkt sind —
  // werden in einer eigenen Section unten angezeigt (Cost-Historie + Issue + Datum).
  const productRepairs = useMemo(
    () => repairs.filter(r => r.productId === id).sort((a, b) =>
      (b.receivedAt || b.createdAt || '').localeCompare(a.receivedAt || a.createdAt || '')
    ),
    [repairs, id],
  );

  const product = useMemo(() => products.find(p => p.id === id), [products, id]);

  // PURCHASE-EDIT D13 — `?edit=1` (aus „Edit item" der Einkaufsbearbeitung) öffnet die Maske einmal, sauber wie der Knopf.
  const autoEditDone = useRef(false);
  // Der Stand beim Öffnen der Maske: Ein Fernauftrag nennt ihn, damit er nichts Neueres überschreibt.
  const gesehenerStand = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (searchParams.get('edit') !== '1' || !product || !perm.canEditProducts || autoEditDone.current) return;
    autoEditDone.current = true;
    setImagesDirty(false);
    setDraftSeeded(false);
    gesehenerStand.current = product.updatedAt;
    basis.current = { form: { ...product } as Record<string, unknown>, attrs: { ...(product.attributes ?? {}) } as Record<string, unknown> };
    setEditing(true);
  }, [searchParams, product, perm.canEditProducts]);

  // ── MEDIA-04A-3B1: geordnete Galerie aus dem read-only Resolver ──
  // Autorisierter Scope: branchId aus der Session (der productStore lädt
  // Produkte ausschliesslich für diese Branch), tenantId = DB-autoritativer
  // Owner genau dieser Branch (branches.tenant_id). Kein Default: fehlt eines
  // von beiden, bleibt der Hook idle und die Anzeige fällt auf den bisherigen
  // product.images-Pfad zurück.
  const sessionBranchId = useAuthStore(s => s.session?.branchId);
  const tenantId = useMemo(() => sessionTenantId(sessionBranchId), [sessionBranchId]);

  // CENTRAL-UI-PARITY R2D — Verkaufs-, Einkaufs- und Fertigungshistorie samt Herkunft der
  // Charge: EINE gemeinsame Ladefunktion statt sieben Abfragen in dieser Datei. Sie prueft
  // zuerst, ob der Artikel ueberhaupt zur Filiale des Anfragenden gehoert.
  const lose = useSharedRead(
    'product.lots.get', { productId: id ?? '' },
    (ctx) => productLotsFor(ctx, id ?? ''),
    { lots: [], fifo: null },
    [id, products],
  );
  const detail = useSharedRead(
    'page.product_detail.get', { productId: id ?? '' },
    (ctx) => productDetailReadsFor(ctx, id ?? ''),
    { sales: [], purchases: [], production: [], provenance: { supplier: null, paidFrom: null } },
    // Dieselben Ausloeser wie die frueheren vier Memos: Status-Wechsel an Rechnung oder
    // Einkauf sollen die Historie neu zeichnen.
    [id, invoices, purchases, products],
  );
  // MEDIA-04A-3B2C2-R1: the resolver stays ACTIVE during edit — the draft shows
  // the existing gallery via the SAME live object URLs (media.items), so their
  // identity (mediaId) is matched back on save and no URL is revoked mid-edit.
  // The presentation controller still owns the URL lifecycle (revoke-exactly-
  // once on re-resolve / dispose), proven by the 3B1 suite.
  const media = useProductMediaPresentation(
    id, tenantId, sessionBranchId, !!id && !!tenantId && !!sessionBranchId, mediaReloadNonce,
  );
  // MEDIA-04A-3B1-R1 — fail-closed: NUR eine abgeschlossene media/legacy-
  // Auflösung liefert Bilder. Während idle/loading zeigt die Anzeige KEIN
  // product.images (kein transienter Legacy-Flash); integrity_error/conflict →
  // leer, niemals Legacy. product.images bleibt ausschliesslich der Edit-Pfad.
  const galleryImages = useMemo(() => presentationSrcs(media), [media]);
  // Is the gallery AUTHORITATIVE (the resolver concluded)? Same rule the durable save uses, so the UI
  // gate and the save gate can never disagree: media/legacy/empty are final, idle/loading/pending/error
  // are not. No array-length heuristic — an empty gallery is a fact here, not a guess.
  const mediaAuthoritative = !editSaveFailsClosed(media.status);
  /** Den Bildentwurf setzen (nur wenn er sich wirklich ändert) — vom Seed-Effekt unten benutzt. */
  const seedDraftImages = (next: string[]) => setForm(f => {
    const cur = f.images || [];
    if (cur.length === next.length && cur.every((s, i) => s === next[i])) return f;
    return { ...f, images: next };
  });
  // MEDIA-EDIT-PRESERVE-R2 — seed the editor's image list from the FINAL gallery, exactly once per edit
  // session, and only while the user has not touched the images. Setting `draftSeeded` together with the
  // seed is what makes "the draft is based on the real gallery" provable: if a mutation ever slipped in
  // before this ran, the flag stays false and the save refuses to reconcile instead of retiring links.
  useEffect(() => {
    if (!editing || !mediaAuthoritative || imagesDirty) return;
    // E2E-ONLY hold (MEDIA-EDIT-PRESERVE-I2E). `__LATAIF_E2E__` is stamped onto the webview by the
    // `e2e` Rust build ONLY; a production binary never sets it, so this branch cannot engage for a
    // real user and adds no delay to the normal flow. It exclusively postpones the seed below — no
    // gallery data is faked, `draftSeeded` is never set from outside, and releasing the hold re-enters
    // exactly this code path. The natural pre-seed window is a few milliseconds and therefore not
    // observable by automation, which is the only reason this exists.
    const w = window as unknown as { __LATAIF_E2E__?: boolean; __e2eHoldGallerySeed?: boolean; __e2eResumeGallerySeed?: () => void };
    if (w.__LATAIF_E2E__ && w.__e2eHoldGallerySeed) {
      w.__e2eResumeGallerySeed = () => setE2eSeedTick(n => n + 1);
      return;
    }
    // Konflikt-Rückweg: neue, noch nicht gespeicherte Fotos warten, bis die Galerie WIRKLICH neu geladen ist (eine andere
    // Darstellung als beim Konflikt) — dann kommen sie hinter die echte Galerie, und der Entwurf beruht wieder auf ihr.
    const warten = wartendeFotos.current;
    const frisch = !!warten && media !== warten.alteDarstellung;
    const anhang = frisch ? warten!.neu : [];
    if (media.status === 'media') {
      seedDraftImages([...media.srcs, ...anhang]);
    } else if (anhang.length > 0 && media.status === 'empty') {
      seedDraftImages(anhang);
    }
    // 'empty'/'legacy' need no seed: form.images already mirrors products.images ('[]' after a cutover,
    // the legacy data URLs before one — and a legacy product cuts over first on save).
    if (frisch) { wartendeFotos.current = null; if (anhang.length > 0) setImagesDirty(true); }
    if (!draftSeeded) setDraftSeeded(true);
  }, [editing, imagesDirty, media, mediaAuthoritative, draftSeeded, e2eSeedTick]);
  const hasAuthorisedKey = !!id && !!tenantId && !!sessionBranchId;
  // Skeleton statt „kein Bild"-Platzhalter solange ein autorisierter Resolve
  // wirklich läuft.
  const mediaResolving = !editing && isResolvingMedia(media, hasAuthorisedKey);

  // Phase 6 — Stock-Lots fuer Display: zeigt alle aktiven Lots mit Source-Purchase
  // + Supplier in eigener Card. Macht sichtbar dass das Produkt mehrere Kaufpreise
  // und/oder mehrere Lieferanten hatte.
  const productLots = useMemo(() => {
    if (!id) return [];
    const lots = lose.lots;
    // Defensive (2026-05-17): Bei nicht-verfügbaren Produkt-Status ist jeder
    // Lot-Bestand konzeptionell ungültig (Daten-Inkonsistenz möglich). Die Card
    // wird ausgeblendet, damit kein "Available"-Badge bei verkauften Items steht.
    const p = products.find(pp => pp.id === id);
    if (p && ['sold', 'reserved', 'consignment_reserved', 'consumed', 'write_off'].includes(p.stockStatus)) {
      return [];
    }
    return lots;
  }, [id, products]);

  // Aggregat-KPIs ueber alle aktiven Lots — fuer die Tile-Reihe oberhalb der
  // Stock-Lots-Card. Quantity = Summe Restbestaende, Total Cost = sum(unitCost*qty),
  // Cost Range = min/max unitCost, Average = gewichtetes Mittel.
  const lotKpis = useMemo(() => {
    if (productLots.length === 0) return null;
    let qty = 0, totalCost = 0, min = Infinity, max = 0;
    for (const l of productLots) {
      qty += l.qtyRemaining;
      totalCost += l.unitCost * l.qtyRemaining;
      if (l.unitCost < min) min = l.unitCost;
      if (l.unitCost > max) max = l.unitCost;
    }
    return {
      qty,
      totalCost,
      minCost: min === Infinity ? 0 : min,
      maxCost: max,
      avgCost: qty > 0 ? totalCost / qty : 0,
      hasRange: min !== max,
    };
  }, [productLots]);

  // Sales-History: echte Sales (FINAL = bezahlt, PARTIAL = mit Anzahlung).
  // DRAFT/CANCELLED/RETURNED ausgeblendet — entweder kein Commitment oder
  // schon storniert. PARTIAL → FINAL ist dieselbe invoice_id, also keine
  // Doppelung — die Zeile aendert nur Status + Nummer.
  // Reihenfolge: neueste zuerst.
  // CENTRAL-UI-PARITY R2D — vier Auswertungen, eine Quelle. Die Rechnung steht in der
  // gemeinsamen Ladefunktion; hier bleibt nur, was die Seite anzeigt.
  const productSales = detail.sales;
  const productPurchases = detail.purchases;
  // Neueste zuerst — dieselbe Reihenfolge wie zuvor.
  const productionHistory = useMemo(
    () => [...detail.production].sort((a, b) => (b.productionDate || '').localeCompare(a.productionDate || '')),
    [detail],
  );
  const lotProvenance = detail.provenance;
  // Im Edit-Mode: Kategorie aus form.categoryId → Felder passen sich live an.
  // Im Read-Mode: Kategorie aus product.categoryId.
  const category = useMemo(() => {
    const cid = editing ? form.categoryId : product?.categoryId;
    return cid ? categories.find(c => c.id === cid) : null;
  }, [product, categories, editing, form.categoryId]);

  // Maske zu (gespeichert oder abgebrochen): kein Ausgangsstand, keine offenen Hinweise mehr.
  useEffect(() => {
    if (editing) return;
    basis.current = null; neuBasieren.current = false; zweiterKlick.current = false; wartendeFotos.current = null;
    setOffen(null); setFotoHinweis(null);
  }, [editing]);

  useEffect(() => {
    if (!product) return;
    // AI-IDENTIFY-EDIT §17 — this effect re-syncs the form whenever the store hands back a new
    // `product` object, which happens on ANY reload (an AI identify, a background drain, another
    // page's save). While EDITING that must not touch the image draft: the draft was seeded from the
    // REAL gallery, whereas `product.images` is `[]` for a gallery-backed product — so the reset
    // emptied the draft and the next save reconciled the gallery to nothing, which is exactly the
    // "the photo disappeared" report. Every other field keeps its previous behaviour.
    // The preservation is deliberately narrow: ONLY a draft that has actually been seeded from the
    // final gallery is protected. Before the seed the form legitimately mirrors `product.images`, and
    // the locked-state contract (photo editing disabled until `draftSeeded`) depends on that.
    const b = basis.current;
    if (!editing || !b) {
      setForm((f) => (editing && draftSeeded ? { ...product, images: f.images } : { ...product }));
      setFormAttrs({ ...product.attributes });
      return;
    }
    // KONFLIKT-RÜCKWEG — aktuelle Artikeldaten, darüber NUR die Eingaben dieser Maske (gegenüber ihrem Ausgangsstand).
    // Was der Benutzer nicht angefasst hat, kommt frisch vom Artikel; die Bilder bleiben, wie oben beschrieben.
    const frischAttrs = (product.attributes ?? {}) as Record<string, unknown>;
    // B1 — die Eingaben aus dem NEUESTEN Formularstand (Updater), nie aus dem Render-Schnappschuss: eine schon eingereihte,
    // noch nicht gerenderte Eingabe würde sonst überschrieben (siehe rebaseFormUpdater).
    const formNeu = rebaseFormUpdater(product as unknown as Record<string, unknown>, b);
    const attrsNeu = rebaseAttrsUpdater(frischAttrs, b);
    setForm((f) => ({ ...(formNeu(f as Record<string, unknown>) as Partial<Product>), images: draftSeeded ? f.images : product.images }));
    setFormAttrs((a) => attrsNeu(a as Record<string, unknown>) as Record<string, AttributeValue>);
    if (product.updatedAt === b.form.updatedAt) return;   // derselbe Stand — nichts Neues zu melden
    // Nur für Hinweis und Zweitklick: ein neuer Artikelstand kommt über den Store synchron, dann ist der Schnappschuss aktuell.
    const eingaben = pendingEdits(formRef.current as Record<string, unknown>, attrsRef.current as Record<string, unknown>, b);
    const liste = pendingList(eingaben, b, product as unknown as Record<string, unknown>, frischAttrs);
    if (neuBasieren.current) {
      // Nach einem Konflikt: die Maske beruht jetzt auf DIESEM Stand (auch die Standprüfung des Fernauftrags); die Liste
      // zeigt, was noch nicht gespeichert ist. Gespeichert wird erst auf einen erneuten Klick.
      neuBasieren.current = false;
      basis.current = { form: { ...product } as Record<string, unknown>, attrs: { ...frischAttrs } };
      gesehenerStand.current = product.updatedAt;
      setOffen(liste);
    } else if (!aendern.remote && liste.some((e) => e.changedElsewhere)) {
      // Primary: dasselbe Feld wurde inzwischen auch woanders geändert. Nicht still überschreiben — zeigen und einen
      // ausdrücklichen zweiten Klick verlangen (am PC2 übernimmt das die bestehende Standprüfung des Primary).
      basis.current = { form: { ...product } as Record<string, unknown>, attrs: { ...frischAttrs } };
      zweiterKlick.current = true;
      setOffen(liste);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product, editing, draftSeeded]);

  if (!product) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ height: '100vh', background: '#FFFFFF' }}>
        <p style={{ color: '#6B7280' }}>Product not found</p>
      </div>
    );
  }

  const taxCalc = product.plannedSalePrice
    ? vatEngine.calculateProfit(product.plannedSalePrice, product.purchasePrice, product.taxScheme, 10)
    : null;

  // Required-field labels for the error banner.
  const REQ_LABELS: Record<string, string> = {
    brand: 'Brand',
    name: 'Name / Model',
    categoryId: 'Category',
    condition: 'Condition',
    purchasePrice: 'Purchase Price',
  };

  /**
   * DESKTOP-CONTRACT: the edit dialog validates through the SAME contract as the
   * create dialog and the mobile v2 server (`core/products/field-contract`), so
   * the three can no longer disagree. Two live bugs came from the old local copy:
   * it ignored `dependsOn` (a Steel watch was asked for "Karat & Color", which the
   * contract hides, and the value was then persisted), and it demanded
   * `purchasePrice > 0` — a rule that exists in no schema, no other surface and no
   * real data (6 of 23 live products legitimately carry 0).
   *
   * Every finding here is BLOCKING; the save refuses while any remain, exactly
   * like the create dialog. There is no "error shown but saved anyway" state.
   */
  function validate(): Record<string, string> {
    const issues = validateProductFields(category ?? undefined, {
      categoryId: form.categoryId, brand: form.brand, name: form.name, attributes: formAttrs,
    });
    const e: Record<string, string> = {};
    for (const i of blockingIssues(issues)) {
      // attribute findings keep the `attr_` prefix the field anchors/labels use
      e[category?.attributes.some(a => a.key === i.field) ? `attr_${i.field}` : i.field] = i.message || 'Required';
    }
    return e;
  }

  /** Stand-Konflikte, nach denen die Maske neu lädt und die Eingaben behält (Primary: Galerie; PC2: Standprüfung des Primary). */
  const STAND_KONFLIKT = new Set([MEDIA_EDIT_GALLERY_BASELINE_CHANGED, 'PRODUCT_RECORD_CHANGED', 'PRODUCT_GALLERY_BASELINE_STALE']);
  const KONFLIKT_MELDUNG = 'This item was changed elsewhere while this form was open (for example with “Merge photos” on another computer). '
    + 'Nothing was saved. The form now shows the current data and photos; your entries are kept and listed below — check them and click Save again.';
  /**
   * KONFLIKT-RÜCKWEG — nichts wurde gespeichert. Die Maske lädt Artikel (und bei einem Bildvorgang die Galerie) neu und
   * behält die Eingaben: Felder bleiben über den aktuellen Daten stehen (Effekt oben), neue Fotos warten, bis die echte
   * Galerie geladen ist, und kommen dann dahinter. Entfernte oder umsortierte Fotos werden NICHT wiederholt (sie könnten
   * das neue gemeinsame Bild betreffen) — der Hinweis sagt das. Gespeichert wird erst auf einen erneuten Klick.
   */
  function konfliktRueckweg(): void {
    const b = basis.current;
    if (b && product) {
      setOffen(pendingList(pendingEdits(form as Record<string, unknown>, formAttrs as Record<string, unknown>, b), b,
        product as unknown as Record<string, unknown>, (product.attributes ?? {}) as Record<string, unknown>));
    }
    if (imagesDirty) {
      const vorher = media.status === 'media' ? media.items.map((i) => i.url) : [];
      const entwurf = form.images || [];
      const neu = entwurf.filter((s) => s.startsWith('data:'));
      const bestehend = entwurf.filter((s) => !s.startsWith('data:'));
      const verworfen = !(bestehend.length === vorher.length && bestehend.every((s, i) => s === vorher[i]));
      wartendeFotos.current = { neu, alteDarstellung: media };
      setFotoHinweis({ neu: neu.length, verworfen });
      setImagesDirty(false);
      setDraftSeeded(false);
      setMediaReloadNonce((n) => n + 1);
    }
    neuBasieren.current = true;
    loadProducts();
    setErrors((e) => ({ ...e, _save: KONFLIKT_MELDUNG }));
  }

  async function handleSave() {
    if (!id) return;
    // KONFLIKT-RÜCKWEG (Primary) — dasselbe Feld wurde inzwischen auch woanders geändert: erst zeigen, dann speichern.
    if (zweiterKlick.current) {
      zweiterKlick.current = false;
      setErrors((e) => ({ ...e, _save: 'Some of your entries were also changed elsewhere in the meantime (see the list below). Click Save again to apply your entries.' }));
      return;
    }
    // DESKTOP-CONTRACT severity rule: what the UI presents as an ERROR must actually
    // stop the save — the previous behaviour (show "Required"/"Must be > 0" and save
    // regardless) is exactly the contradiction the live test hit. The required set is
    // the SSOT's, computed dependsOn-aware, so a hidden field can never block.
    if (form.sku && isSkuTaken(form.sku, id)) {
      setErrors({ ...validate(), sku: 'Diese SKU / Reference ist bereits vergeben.' });
      return;
    }
    const blocking = validate();
    setErrors(blocking);
    if (Object.keys(blocking).length > 0) return;
    // A dependency that is no longer satisfied must not survive into the DB (a
    // Steel watch keeps no karat_color) — the same rule the mobile v2 gate enforces.
    const cleanAttrs = stripStaleAttributes(category ?? undefined, formAttrs) as typeof formAttrs;
    const margin = form.plannedSalePrice ? form.plannedSalePrice - (form.purchasePrice || 0) : undefined;

    // 2026-05-18 AI-Learning: Wenn dieses Produkt einen AI-Snapshot hat
    // (= letztes Identify), diffen wir die Felder die der User jetzt aendert
    // gegen den Snapshot und loggen die Korrekturen. Beim NAECHSTEN Identify
    // werden diese als Few-Shot mitgegeben damit die AI nicht den gleichen
    // Fehler wieder macht.
    let updatedCorrections: string | undefined;
    if (product?.aiIdentifiedSnapshot) {
      try {
        const snap = JSON.parse(product.aiIdentifiedSnapshot) as {
          brand?: string; name?: string; sku?: string; condition?: string;
          attributes?: Record<string, unknown>;
        };
        const newCorrections: Array<{ field: string; aiSaid: unknown; userChanged: unknown; at: string }> = [];
        const now = new Date().toISOString();
        const compare = (field: string, aiVal: unknown, userVal: unknown) => {
          const a = aiVal === undefined || aiVal === null ? '' : String(aiVal).trim().toLowerCase();
          const u = userVal === undefined || userVal === null ? '' : String(userVal).trim().toLowerCase();
          if (a && a !== u) newCorrections.push({ field, aiSaid: aiVal, userChanged: userVal, at: now });
        };
        compare('brand', snap.brand, form.brand);
        compare('name', snap.name, form.name);
        compare('sku', snap.sku, form.sku);
        compare('condition', snap.condition, form.condition);
        const snapAttrs = snap.attributes || {};
        for (const k of Object.keys(snapAttrs)) {
          compare(`attr.${k}`, snapAttrs[k], formAttrs[k]);
        }
        if (newCorrections.length > 0) {
          let existing: typeof newCorrections = [];
          try {
            if (product.aiCorrections) existing = JSON.parse(product.aiCorrections);
          } catch { /* */ }
          updatedCorrections = JSON.stringify([...existing, ...newCorrections]);
        }
      } catch { /* snapshot parse error → no correction tracking */ }
    }

    // F9 — Menge, Bestandsstatus und Herkunft folgen aus den Vorgängen: die Maske schickt sie nicht mit.
    const { quantity: _menge, stockStatus: _status, sourceType: _herkunft, ...stammdaten } = form;
    const payload: Partial<Product> = {
      ...stammdaten,
      attributes: cleanAttrs,
      expectedMargin: margin,
      ...(updatedCorrections ? { aiCorrections: updatedCorrections } as Partial<Product> : {}),
    };

    // MEDIA-04A-3B2C2-R1 / MEDIA-EDIT-PRESERVE: every ProductDetail edit save is
    // durable and never writes base64/object URLs to products.images (images are
    // dropped from the payload below). The gallery is reconciled ONLY when the
    // user actually changed an image in this session (`imagesDirty`). A pure
    // text/attribute save takes editProductTextDurably, which touches no
    // media_links — so a mobile product's photo (gallery-only, products.images
    // '[]') can never be lost by editing year/condition/price/etc. This is the
    // fix for the confirmed bug where a text-only save soft-deleted the photo.
    const { images: _dropImages, ...textPayload } = payload;
    const startId = id;
    // v0.8.91 — eine eingetippte SKU gewinnt; „Find Next SKU" gilt nur, solange das Feld leer ist.
    const skuVergeben = skuAuto && skuIsEmpty(product?.sku) && skuIsEmpty(form.sku);
    const zusatz = {
      ...(editReason.trim() ? { editReason: editReason.trim() } : {}),
      ...(skuVergeben ? { assignSku: true as const } : {}),
    };
    const stand = gesehenerStand.current ? { expectedUpdatedAt: gesehenerStand.current } : {};

    // CENTRAL-UI-PARITY R4B — der TEXTWEG geht ueber die gemeinsame Schreibweiche: am Primary
    // dieselbe durable Funktion wie bisher, am Client die vorhandene geprueste Fernbuchung
    // `products.update`, die auf dem Primary GENAU DIESE Funktion ruft. Der BILDWEG bleibt hier
    // dem Hauptrechner vorbehalten: er braucht den Zwischenspeicher- und Galerievertrag, und
    // einen halben Medienweg zu bauen waere schlechter als keiner.
    if (!imagesDirty) {
      const diff = updatePayload(product as unknown as Record<string, unknown>, textPayload as Record<string, unknown>, PRODUCT_UPDATE_FIELDS);
      if (aendern.remote && Object.keys(diff).length === 0 && !skuVergeben) { setEditing(false); return; }
      const r = await aendern.save({
        local: async () => await editProductTextDurably(id, textPayload, Object.keys(zusatz).length ? zusatz : undefined),
        remote: () => ({ id, ...diff, ...zusatz, ...stand }),
        shape: () => ({ status: 'edited' } as EditProductResult),
      });
      if (!mountedRef.current || idRef.current !== startId) return;
      if (r.kind !== 'ok') {
        if ('code' in r && STAND_KONFLIKT.has(String(r.code))) { konfliktRueckweg(); return; }
        if ('code' in r && r.code === 'PRODUCT_EDIT_REASON_REQUIRED') setReasonAsked(true);
        setErrors(e => ({ ...e, _save: fehlertext(r) }));
        return;
      }
      const lokal = r.value as EditProductResult;
      if (lokal.status === 'edited') {
        setMediaReloadNonce(n => n + 1);
        setImagesDirty(false);
        setDraftSeeded(false);
        setEditing(false);
        loadProducts();
        return;
      }
      if (lokal.status === 'cutover_reload') { setMediaReloadNonce(n => n + 1); return; }
      if (lokal.status === 'blocked' && lokal.errorCode === 'PRODUCT_EDIT_REASON_REQUIRED') setReasonAsked(true);
      setErrors(e => ({ ...e, _media: ('message' in lokal && lokal.message) || lokal.errorCode }));
      return;
    }

    // R4B — der Bildweg. R6F: er gehoert nicht mehr dem Hauptrechner allein. Auf einem verbundenen
    // Rechner geht DIESELBE Absicht ueber die vorhandene Buchung `products.update` mit `gallery`
    // (Platz fuer Platz: `{ keep: mediaId }` oder `{ stagingId }`), die am Primary GENAU
    // `editProductWithMedia` faehrt — Text und Galerie in EINER Transaktion, mit Preissperre. Die
    // Medienkennungen kennt PC2 schon aus `products.get` (sie stecken in `media.items`).

    // MEDIA-EDIT-PRESERVE-R2 fail-closed guard: an image edit may ONLY be reconciled when the draft
    // provably came from the final gallery. The image controls are disabled until then, so this is
    // unreachable from the UI — it exists so no future path can reconcile a draft that never saw the
    // existing images (which would retire them). The editor stays open with the draft intact, so no
    // text/price input is lost; the user simply saves again once the gallery has loaded.
    if (!draftSeeded) {
      setErrors(e => ({ ...e, _media: 'MEDIA_EDIT_GALLERY_NOT_READY' }));
      return;
    }
    // R6F — PC2: aus dem Entwurf die Plaetze; neue Fotos vorher in die Zwischenablage des Primary.
    // Was entfernt wird, rechnet der Primary gegen seine WIRKLICHE Galerie aus.
    let gallery: GallerySlot[] = [];
    if (aendern.remote) {
      try {
        gallery = await planRemoteGallery(form.images || [], media.status === 'media' ? media.items : [], stageDataUrls);
      } catch (e) {
        if (!mountedRef.current || idRef.current !== startId) return;
        const code = e instanceof GalleryPlanError || e instanceof StagingUploadError ? e.code : String(e);
        setErrors(er => ({ ...er, _save: `The photos could not be handed to the main computer (${code}). Nothing was saved — please try again.` }));
        return;
      }
    }
    // Real image edit → reconcile the durable gallery. A non-final gallery
    // (loading/pending/conflict/integrity_error) maps to a non-editable status
    // → editProductWithMedia fails closed and the editor stays open.
    const status: ResolverStatus = presentationToResolverStatus(media.status);
    const resolved = media.status === 'media' ? media.items.map(i => ({ url: i.url, mediaId: i.mediaId })) : [];
    const textDiff = updatePayload(product as unknown as Record<string, unknown>, textPayload as Record<string, unknown>, PRODUCT_UPDATE_FIELDS);
    const r = await aendern.save({
      local: async () => await editProductWithMedia(id, textPayload, { srcs: form.images || [], resolved, status }, undefined, undefined,
        Object.keys(zusatz).length ? zusatz : undefined),
      remote: () => ({ id, ...textDiff, gallery, ...zusatz, ...stand }),
      shape: () => ({ status: 'edited' } as EditProductResult),
    });
    // Stale-save guard: the user navigated to another product or the view
    // unmounted while the durable save ran — never apply this result onto a
    // different/gone product (no stale state, no foreign gallery).
    if (!mountedRef.current || idRef.current !== startId) return;
    if (r.kind !== 'ok') {
      if (STAND_KONFLIKT.has(String(r.code))) { konfliktRueckweg(); return; }
      // PC2: der Primary hat eine Altgalerie erst umgezogen (nicht bewertet) — die Galerie neu lesen,
      // die Maske bleibt offen, derselbe Klick versucht es erneut.
      if (r.code === 'PRODUCT_CUTOVER_RELOAD') { setMediaReloadNonce(n => n + 1); loadProducts(); }
      setErrors(e => ({ ...e, _save: fehlertext(r) }));
      return;
    }
    const res = r.value as EditProductResult;
    if (res.status === 'edited') {
      // Durable save done → force a resolver re-resolve: the new gallery loads
      // and the old Object-URLs are revoked exactly once. Then leave edit mode.
      setMediaReloadNonce(n => n + 1);
      setImagesDirty(false);
      setDraftSeeded(false);
      setEditing(false);
      // PC2 holt den Artikel frisch vom Primary (am Primary laedt die Store-Aktion selbst neu).
      if (aendern.remote) loadProducts();
      return;
    }
    if (res.status === 'cutover_reload') {
      // Legacy cut over durably → re-resolve to the now-materialised media
      // gallery; keep the editor open so the user edits it as media next.
      setMediaReloadNonce(n => n + 1);
      return;
    }
    if (res.status === 'edit_conflict' && res.errorCode === MEDIA_EDIT_GALLERY_BASELINE_CHANGED) {
      // ARTIKELVARIANTEN — die Fotos wurden inzwischen woanders geändert (z. B. „Merge photos" am PC2). Nichts ist
      // gespeichert. Artikel und Galerie werden neu geladen; die Fotos bleiben gesperrt, bis der Entwurf wieder aus der
      // ECHTEN Galerie stammt — sonst würde derselbe Klick erneut auf dem alten Stand beruhen. Die Eingaben bleiben.
      konfliktRueckweg();
      return;
    }
    // blocked / incomplete / conflict → NO refresh; editor stays OPEN, draft
    // intact, and a retry reuses the SAME frozen batch (typed conflict if the
    // draft changed under the same batch id).
    if (res.status === 'blocked' && res.errorCode === 'PRODUCT_EDIT_REASON_REQUIRED') setReasonAsked(true);
    setErrors(e => ({ ...e, _media: ('message' in res && res.message) || res.errorCode }));
  }

  const OFFEN_LABEL: Record<string, string> = {
    categoryId: 'Category', brand: 'Brand', name: 'Name / Model', sku: 'SKU / Reference', condition: 'Condition',
    scopeOfDelivery: 'Scope of delivery', storageLocation: 'Storage location', purchaseDate: 'Purchase date',
    purchasePrice: 'Purchase price', plannedSalePrice: 'Sale price', minSalePrice: 'Min sale price', maxSalePrice: 'Max sale price',
    taxScheme: 'Tax scheme', supplierName: 'Supplier', purchaseSource: 'Purchase source', paidFrom: 'Paid from', notes: 'Notes',
  };
  function offenFeldName(e: PendingEntry): string {
    if (!e.attr) return OFFEN_LABEL[e.key] ?? e.key;
    return category?.attributes.find((a) => a.key === e.key)?.label ?? e.key;
  }
  function offenWert(key: string, v: unknown): string {
    if (v === undefined || v === null || v === '') return '—';
    if (key === 'categoryId') return categories.find((c) => c.id === v)?.name ?? String(v);
    if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ') : '—';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }

  function labelFor(key: string): string {
    if (REQ_LABELS[key]) return REQ_LABELS[key];
    if (key.startsWith('attr_') && category) {
      const attrKey = key.slice(5);
      const a = category.attributes.find(x => x.key === attrKey);
      return a?.label || attrKey;
    }
    return key;
  }

  async function handleDelete() {
    if (!id) return;
    if (blockDeleteOnClient()) return;
    try {
      await deleteProductOnPrimary(id);
      returnToList();
    } catch (e) {
      // Sollte nicht passieren — der Delete-Button ist bei verknuepften Produkten
      // disabled. Safety-Net falls sich der Link-Status zwischendurch aenderte.
      setConfirmDelete(false);
      alert(e instanceof Error ? e.message : String(e));
    }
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
                <Button variant="ghost" onClick={() => { setEditing(false); setImagesDirty(false); setDraftSeeded(false); setForm({ ...product }); setFormAttrs({ ...product.attributes }); setErrors({}); }}>Cancel</Button>
                <Button variant="primary" onClick={handleSave} disabled={aendern.busy} data-save-product>
                  <Save size={14} /> {aendern.busy ? 'Saving…' : 'Save'}
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={async () => {
                  if (!product) return;
                  const ai = await import('@/core/ai/ai-service');
                  if (!ai.isAiConfigured()) { setAiResult('Set your OpenAI API key in Settings > AI'); return; }
                  setAiLoading(true); setAiResult(null);
                  try {
                    const result = await ai.suggestPrice({ brand: product.brand, name: product.name, condition: product.condition, purchasePrice: product.purchasePrice, attributes: product.attributes });
                    setAiResult(`Suggested: ${result.suggestedPrice} BHD (${result.minPrice}-${result.maxPrice})\n${result.reasoning}`);
                  } catch (e) { setAiResult(String(e)); }
                  setAiLoading(false);
                }} disabled={aiLoading || aiTextLocked()} title={aiTextLocked() ? AI_TEXT_ON_PRIMARY : undefined}
                  data-ai-locked={aiTextLocked() ? 'true' : undefined}><Sparkles size={14} /> {aiLoading ? 'Analyzing...' : 'AI Price'}</Button>
                {perm.canEditProducts && <Button variant="secondary" onClick={() => {
                  // Enter edit with a CLEAN slate: media is not dirty and the draft is not yet seeded.
                  // Until the user touches an image the save is text-only and never reconciles the
                  // gallery; the image controls stay disabled until the seed effect has run against the
                  // FINAL gallery, so an image edit can never be based on a half-loaded baseline.
                  basis.current = { form: { ...product } as Record<string, unknown>, attrs: { ...(product.attributes ?? {}) } as Record<string, unknown> };
                  setImagesDirty(false);
                  setDraftSeeded(false);
                  gesehenerStand.current = product.updatedAt;
                  setEditing(true);
                }}><Edit3 size={14} /> Edit</Button>}
                <Button variant="ghost" onClick={() => setShowHistory(true)}>History</Button>
                <Button variant="primary" onClick={() => navigate(`/offers?product=${id}`)}>Create Offer</Button>
              </>
            )}
          </div>
        </div>

        {/* R4B — der Ausgang des Speicherns. Bis hier wurde `_media` gesetzt und NIE angezeigt:
            ein blockierter Speichervorgang sah aus wie gar nichts. */}
        {editing && (detail.sales.length > 0 || reasonAsked) && (
          <div style={{ marginBottom: 16, maxWidth: 640 }} data-testid="product-edit-reason">
            <Input label="REASON FOR THE CHANGE (this item was already sold)" value={editReason}
              placeholder="e.g. wrong karat entered at purchase"
              onChange={e => setEditReason(e.target.value)} />
            <div style={{ fontSize: 11, color: '#6B7280', marginTop: 4 }}>
              The invoices of this item keep the description they printed; only the item changes.
            </div>
          </div>
        )}
        {fromPurchase && (
          <div style={{ marginBottom: 12 }}>
            <button type="button" onClick={() => navigate(`/purchases/${fromPurchase}/edit`)} data-testid="back-to-purchase-edit"
              style={{ background: 'none', border: 'none', padding: 0, color: '#2563EB', fontSize: 13, cursor: 'pointer' }}>
              ← Back to the purchase edit
            </button>
          </div>
        )}
        {editing && (errors._save || errors._media) && (
          <div data-save-error style={{
            marginBottom: 16, padding: '12px 16px', borderRadius: 8, fontSize: 13,
            background: 'rgba(220,80,60,0.08)', border: '1px solid rgba(220,80,60,0.30)', color: '#8B2E22',
          }}>{errors._save || errors._media}</div>
        )}
        {/* KONFLIKT-RÜCKWEG — welche Eingaben noch nicht gespeichert sind (gegenüber den jetzt angezeigten aktuellen Daten). */}
        {editing && ((offen && offen.length > 0) || fotoHinweis) && (
          <div data-edit-pending style={{
            marginBottom: 16, padding: '12px 16px', borderRadius: 8, fontSize: 13,
            background: 'rgba(113,93,227,0.08)', border: '1px solid rgba(113,93,227,0.35)', color: '#0F0F10',
          }}>
            <b>Not saved yet — your entries:</b>
            {offen && offen.length > 0 && (
              <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>
                {offen.map((e) => (
                  <li key={(e.attr ? 'a:' : 'f:') + e.key} data-edit-pending-field={e.key}>
                    {offenFeldName(e)}: <b>{offenWert(e.key, e.mine)}</b>
                    {e.changedElsewhere
                      ? <span data-edit-pending-elsewhere style={{ color: '#8B2E22' }}> — also changed elsewhere, now {offenWert(e.key, e.now)}; saving uses your entry</span>
                      : <span style={{ color: '#6B7280' }}> — now {offenWert(e.key, e.now)}</span>}
                  </li>
                ))}
              </ul>
            )}
            {fotoHinweis && fotoHinweis.neu > 0 && (
              <div data-edit-pending-photos={fotoHinweis.neu} style={{ marginTop: 6 }}>
                {fotoHinweis.neu} new photo{fotoHinweis.neu === 1 ? '' : 's'} kept — added after the current photos.
              </div>
            )}
            {fotoHinweis?.verworfen && (
              <div style={{ marginTop: 6, color: '#8B2E22' }}>Removed photos or a new photo order were not kept — please redo them if still wanted.</div>
            )}
            <div style={{ marginTop: 6, color: '#4B5563' }}>Click Save to apply them to the current data, or Cancel to drop them.</div>
          </div>
        )}

        {/* Validation banner — appears when Save was clicked with missing required fields. */}
        {editing && Object.keys(errors).filter(k => k !== '_save' && k !== '_media').length > 0 && (
          <div style={{
            marginBottom: 16, padding: '12px 16px', borderRadius: 8,
            background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.30)',
            color: '#DC2626', fontSize: 13,
            display: 'flex', gap: 10, alignItems: 'flex-start',
          }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>
                Please fill in {Object.keys(errors).filter(k => k !== '_save' && k !== '_media').length} required field{Object.keys(errors).filter(k => k !== '_save' && k !== '_media').length === 1 ? '' : 's'} before saving:
              </div>
              <ul style={{ margin: '4px 0 0 18px', listStyle: 'disc' }}>
                {Object.entries(errors).filter(([key]) => key !== '_save' && key !== '_media').map(([key, msg]) => (
                  <li key={key}>
                    <button
                      onClick={() => {
                        const el = document.getElementById(`field-${key}`);
                        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                      }}
                      className="cursor-pointer"
                      style={{ background: 'none', border: 'none', color: '#DC2626', textDecoration: 'underline', padding: 0, fontSize: 13 }}
                    >
                      {labelFor(key)}
                    </button>
                    {' — '}{msg}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {/* AI Result */}
        {aiResult && (
          <div style={{ marginBottom: 16, padding: '12px 16px', borderRadius: 8, background: 'rgba(15,15,16,0.06)', border: '1px solid rgba(15,15,16,0.15)' }}>
            <div className="flex justify-between">
              <span style={{ fontSize: 12, color: '#0F0F10', fontWeight: 500 }}>AI Suggestion</span>
              <button onClick={() => setAiResult(null)} className="cursor-pointer" style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 11 }}>close</button>
            </div>
            <p style={{ fontSize: 13, color: '#0F0F10', marginTop: 6, whiteSpace: 'pre-wrap' }}>{aiResult}</p>
          </div>
        )}

        {/* Hero */}
        <div className="animate-fade-in" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 32, marginBottom: 40 }}>
          {/* Image */}
          <div className="rounded-xl" style={{ minHeight: 400, background: '#F2F7FA', border: '1px solid #E5E9EE', overflow: 'hidden' }}>
            {editing ? (
              <div style={{ padding: 20 }}>
                <span className="text-overline" style={{ marginBottom: 12 }}>PHOTOS</span>
                {/* MEDIA-EDIT-PRESERVE-R2: photo editing is LOCKED until the draft has been seeded from
                    the final gallery. Adding/removing against a half-loaded baseline would reconcile the
                    gallery to a set that never contained the existing images. Text/price/attribute edits
                    stay fully available meanwhile (they take the gallery-safe text-only save path). */}
                {!draftSeeded && (
                  <div id="media-loading-notice" style={{ marginTop: 10, padding: '8px 10px', borderRadius: 6, background: 'rgba(15,15,16,0.04)', border: '1px solid #E5E9EE', fontSize: 12, color: '#6B7280' }}>
                    Images loading… photo editing unlocks once the gallery is loaded. Other fields can be edited and saved now.
                  </div>
                )}
                <div style={{ marginTop: 12 }} data-product-images={draftSeeded ? 'ready' : 'locked'} data-product-images-dirty={imagesDirty ? '1' : '0'}>
                  <ImageUpload images={form.images || []} disabled={!draftSeeded}
                    onChange={imgs => { setForm({ ...form, images: imgs }); setImagesDirty(true); }} maxImages={8} />
                </div>
                {/* Plan §Product §4: AI-Identify auch im Edit-Mode (z.B. für mobile-erfasste Produkte ohne KI). */}
                <div style={{ marginTop: 18, paddingTop: 16, borderTop: '1px solid #E5E9EE' }}>
                  <div className="flex items-center justify-between" style={{ marginBottom: 8 }}>
                    <div>
                      <span className="text-overline">AI IDENTIFY &amp; RESEARCH</span>
                      <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>
                        Fills brand, name, category fields, condition, market value from the photo or hints (brand/name/SKU).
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
                        if (!form.categoryId) { alert('Kein category_id — bitte erst eine Kategorie zuweisen.'); return; }
                        const hasImage = (form.images || []).length > 0;
                        const hasHints = !!form.brand || !!form.name || !!form.sku;
                        if (!hasImage && !hasHints) {
                          alert('Foto oder Brand/Name/SKU eintragen, dann AI Identify klicken.');
                          return;
                        }
                        setAiBusy(true);
                        const startId = id;
                        const myReq = ++aiReqRef.current;
                        const frozenImg = form.images?.[0];
                        try {
                          // MEDIA-04A-3B2C3-R3: route through the SINGLE central
                          // adapter — it resolves+validates+freezes the safe image
                          // input (ephemeral / durable primary, never blob:/thumb)
                          // and calls the provider; components never call it direct.
                          const aiOut = await identifyProductFromResolvedInput({
                            productId: id,
                            formImage0: hasImage ? form.images![0] : undefined,
                            categoryId: form.categoryId as AiCategoryId,
                            hints: hasHints ? { brand: form.brand, name: form.name, reference: form.sku } : undefined,
                          });
                          if (!aiOut.ok) { if (aiOut.blocking) alert(`AI: ${aiOut.error}`); setAiBusy(false); return; }
                          const result = aiOut.result;
                          // Stale/supersession guard: drop the result if the view
                          // unmounted, the product switched, a newer AI request
                          // superseded this one, or the picked image changed.
                          if (!mountedRef.current || idRef.current !== startId || aiReqRef.current !== myReq || aiImgRef.current !== frozenImg) return;
                          // AI-IDENTIFY-EDIT §16-§25 — ONE merge contract, applied as a PATCH onto the
                          // CURRENT state. No price is ever written in edit mode (the old chain tested
                          // `!f.purchasePrice`, and 0 is a legitimate purchase price, so identifying a
                          // product silently overwrote its real cost). Nothing media-related is touched,
                          // and a field the model did not recognise leaves the existing value alone.
                          setForm(f => ({ ...f, ...buildAiFormPatch(result, f as FormLike, { mode: 'edit' }) } as typeof f));
                          setFormAttrs(a => ({ ...a, ...buildAiAttributePatch(result, (category?.attributes ?? []).map(x => x.key), a as Record<string, unknown>) }));
                        } catch (e) { alert(String(e)); }
                        finally { setAiBusy(false); }
                      }}
                    >{aiBusy ? 'Researching…' : 'AI Identify'}</button>
                  </div>
                </div>
              </div>
            ) : galleryImages.length > 0 ? (
              // v0.7.17 — `contain` damit das volle User-Foto sichtbar bleibt.
              // v0.7.19 — Klick oeffnet Lightbox.
              // MEDIA-04A-3B1 — Quelle ist galleryImages (Resolver-Galerie in
              // sortOrder, sonst product.images-Fallback).
              <img
                src={galleryImages[0]} alt=""
                onClick={() => setLightboxIdx(0)}
                style={{ width: '100%', height: 400, objectFit: 'contain', background: '#F2F7FA', cursor: 'zoom-in' }}
              />
            ) : mediaResolving ? (
              // MEDIA-04A-3B1-R1 — Skeleton während des Resolve; niemals
              // product.images transient anzeigen.
              <div className="animate-pulse flex items-center justify-center" style={{ height: 400, background: '#EBF1F5' }} />
            ) : (
              <div className="flex items-center justify-center" style={{ height: 400 }}>
                <Package size={64} strokeWidth={0.8} style={{ color: '#6B7280' }} />
              </div>
            )}
            {!editing && galleryImages.length > 1 && (
              <div className="flex gap-2" style={{ padding: '8px 12px', borderTop: '1px solid #E5E9EE' }}>
                {galleryImages.slice(1, 5).map((img, i) => (
                  <div
                    key={i}
                    className="rounded"
                    onClick={() => setLightboxIdx(i + 1)}
                    style={{ width: 56, height: 56, overflow: 'hidden', border: '1px solid #E5E9EE', cursor: 'zoom-in' }}
                  >
                    <img src={img} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  </div>
                ))}
                {galleryImages.length > 5 && (
                  <div
                    className="rounded flex items-center justify-center"
                    onClick={() => setLightboxIdx(5)}
                    style={{ width: 56, height: 56, background: '#FFFFFF', border: '1px solid #E5E9EE', fontSize: 11, color: '#6B7280', cursor: 'zoom-in' }}
                  >
                    +{galleryImages.length - 5}
                  </div>
                )}
              </div>
            )}
            {/* v0.7.19 Foto-Lightbox */}
            {lightboxIdx !== null && galleryImages.length > 0 && (
              <ImageLightbox
                images={galleryImages}
                index={lightboxIdx}
                onClose={() => setLightboxIdx(null)}
                alt={productDisplayName(product)}
              />
            )}
          </div>

          {/* Key Info */}
          <div>
            {category && (
              <span style={{ fontSize: 11, padding: '3px 12px', borderRadius: 999, background: category.color + '15', color: category.color, border: `1px solid ${category.color}30`, display: 'inline-block', marginBottom: 16 }}>{category.name}</span>
            )}

            {editing ? (
              <>
                {/* Category Selector — wechseln bewirkt dass sich die "Specifications"-Karte unten anpasst. */}
                <div id="field-categoryId" style={{ marginBottom: 16, padding: errors.categoryId ? 8 : 0, border: errors.categoryId ? '1px solid #DC2626' : 'none', borderRadius: 8 }}>
                  <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>CATEGORY *</span>
                  <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
                    {categories.map(cat => {
                      const active = form.categoryId === cat.id;
                      return (
                        <button key={cat.id} onClick={() => {
                          // Beim Wechsel: Attributes zurücksetzen — alte Werte würden eh keine passenden Spalten mehr haben.
                          setForm({
                            ...form,
                            categoryId: cat.id,
                            condition: active ? form.condition : (cat.conditionOptions?.[0] || ''),
                          });
                          if (!active) setFormAttrs({});
                          if (errors.categoryId) setErrors({ ...errors, categoryId: '' });
                        }}
                          className="cursor-pointer rounded-lg transition-all"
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
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 12 }}>
                {(() => {
                  // v0.7.16 — Brand/Name optional bei unbranded Gold-Schmuck.
                  // v0.7.16 — unbranded: cat-gold-jewelry + cat-accessory.
    const brandedRequired = isBrandRequired(form.categoryId || '');
    // DISPLAY-NAME — bei Gold-Diamond Jewellery nicht gezeigt; ein schon gespeicherter Wert bleibt sichtbar (und leerbar).
    if (brandModelHidden(form.categoryId) && !form.brand && !form.name) return null;
                  return (
                    <>
                      <div id="field-brand">
                        <Input label={brandedRequired ? 'BRAND *' : 'BRAND (OPTIONAL)'}
                          value={form.brand || ''} error={errors.brand}
                          onChange={e => { setForm({ ...form, brand: e.target.value }); if (errors.brand) setErrors({ ...errors, brand: '' }); }} />
                      </div>
                      <div id="field-name">
                        <Input label={brandedRequired ? 'NAME / MODEL *' : 'NAME / MODEL (OPTIONAL)'}
                          value={form.name || ''} error={errors.name}
                          onChange={e => { setForm({ ...form, name: e.target.value }); if (errors.name) setErrors({ ...errors, name: '' }); }} />
                      </div>
                    </>
                  );
                })()}
                <div data-sku-field>
                  <SkuInput value={form.sku || ''} onChange={v => { setForm({ ...form, sku: v }); if (errors.sku) setErrors({ ...errors, sku: '' }); }} excludeProductId={id}
                    previewSeed={skuAuto && skuIsEmpty(product.sku) ? buildSkuSeed(form.brand, form.categoryId) : undefined} />
                  {/* v0.8.91 — nur für einen Artikel OHNE SKU: die nächste Nummer aus dem zentralen Zähler, vergeben erst beim Speichern. */}
                  {skuIsEmpty(product.sku) && skuIsEmpty(form.sku) && (
                    <button type="button" data-find-next-sku={skuAuto ? 'on' : 'off'} onClick={() => setSkuAuto(a => !a)}
                      className="cursor-pointer" style={{ marginTop: 6, padding: '3px 10px', fontSize: 11, borderRadius: 999,
                        border: '1px solid #0F0F10', background: skuAuto ? '#0F0F10' : 'transparent', color: skuAuto ? '#FFFFFF' : '#0F0F10' }}>
                      {skuAuto ? 'Cancel Next SKU' : 'Find Next SKU'}
                    </button>
                  )}
                </div>
                {/* F9 — Menge und Status folgen aus den Vorgängen (Einkauf, Verkauf, Retoure, Kommission, Agent …):
                    hier nur angezeigt, nicht gesetzt. Das Haus weist eine Änderung ohnehin ab (Primary und PC2). */}
                <div>
                  <span className="text-overline" style={{ marginBottom: 6 }}>QUANTITY · STATUS</span>
                  <div className="flex items-center gap-3" style={{ marginTop: 6 }}>
                    <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}>{product.quantity}</span>
                    <StatusDot status={product.stockStatus} />
                  </div>
                  <span style={{ display: 'block', fontSize: 11, color: '#6B7280', marginTop: 4 }}>
                    Set by purchases, sales, returns, consignment and agent transfers — not editable here.
                    {/* INITIAL QTY — eine falsch erfasste Menge berichtigt der Owner über die Karte „Stock corrections" (eigener Beleg). */}
                    {perm.isOwner && <span data-initial-qty-hint>{' '}Entered wrongly? Save or cancel, then use “Correct initial qty” in Stock corrections.</span>}
                  </span>
                </div>
              </div>
              </>
            ) : (
              <>
                <span className="text-overline">{productDisplayLines(product).overline}</span>
                <h1 className="font-display" style={{ fontSize: 32, color: '#0F0F10', marginTop: 4, lineHeight: 1.2 }}>{productDisplayLines(product).title}</h1>
                {product.sku && <span className="font-mono" style={{ fontSize: 13, color: '#4B5563', display: 'block', marginTop: 8 }}>{product.sku}</span>}
                <div className="flex items-center gap-4" style={{ marginTop: 12, flexWrap: 'wrap' }}>
                  <StatusDot status={product.stockStatus} />
                  {(() => {
                    // Phase 7: Stueck-Anzahl aus aktiven Lots (echte verfuegbare Stuecke),
                    // Fallback auf legacy product.quantity wenn keine Lots existieren.
                    const lotQty = productLots.reduce((s, l) => s + l.qtyRemaining, 0);
                    const qty = lotQty > 0 ? lotQty : (product.quantity || 1);
                    if (qty <= 1) return null;
                    return (
                      <span className="font-mono" style={{
                        fontSize: 12, color: '#AA956E',
                        padding: '3px 10px', border: '1px solid rgba(170,149,110,0.4)',
                        borderRadius: 999,
                      }}>x {qty}</span>
                    );
                  })()}
                  {product.condition && <span style={{ fontSize: 13, color: '#4B5563' }}>{product.condition}</span>}
                </div>
                {/* AI-Identifikation Status (2026-05-18) — Confirm-Badge wenn
                    AI das Item identifiziert hat. Bestaetigte Items werden im
                    naechsten Identify als Positive-Few-Shot mitgegeben. */}
                {product.aiIdentifiedSnapshot && (
                  <div style={{ marginTop: 12 }}>
                    {product.aiConfirmedAt ? (
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', gap: 6,
                        fontSize: 11, padding: '4px 10px', borderRadius: 999,
                        background: 'rgba(126,170,110,0.10)', color: '#5C8550',
                        border: '1px solid rgba(126,170,110,0.4)',
                      }}>
                        ✓ AI Identification confirmed
                        <span style={{ color: '#9CA3AF', marginLeft: 4 }}>
                          {product.aiConfirmedAt.split('T')[0]}
                        </span>
                      </span>
                    ) : (
                      <button
                        data-ai-confirm
                        disabled={bestaetigen.busy}
                        onClick={() => { void aiBestaetigen(); }}
                        className="cursor-pointer transition-all"
                        title="Mark AI Identification as correct — used as positive example next time"
                        style={{
                          display: 'inline-flex', alignItems: 'center', gap: 6,
                          fontSize: 11, padding: '4px 10px', borderRadius: 999,
                          background: 'rgba(170,149,110,0.08)', color: '#AA956E',
                          border: '1px dashed rgba(170,149,110,0.5)',
                        }}
                      >
                        ✓ Confirm AI Identification
                      </button>
                    )}
                    {aiFehler && (
                      <div data-save-error style={{ fontSize: 11, color: '#AA6E6E', marginTop: 6 }}>{aiFehler}</div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* Prices */}
            <div style={{ marginTop: 28, borderTop: '1px solid #E5E9EE', paddingTop: 20 }}>
              {editing ? (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <div id="field-purchasePrice">
                    {/* DESKTOP-CONTRACT: no surface enforces a purchase price and 0 is a legitimate
                        stored value (unknown cost) — so no required marker, and no error.
                        PURCHASE-EDIT D13 — angelegt von einem Einkauf: Preis (und Datum) gehören ihm. */}
                    {detail.purchaseBound ? (
                      <div data-testid="purchase-bound-price">
                        <span className="text-overline" style={{ marginBottom: 6 }}>PURCHASE PRICE (BHD)</span>
                        <div style={{ fontSize: 14, color: '#4B5563', padding: '8px 0' }}><Bhd v={product.purchasePrice}/> BHD</div>
                        <button type="button" onClick={() => navigate(`/purchases/${detail.purchaseBound!.purchaseId}/edit`)}
                          style={{ background: 'none', border: 'none', padding: 0, color: '#2563EB', fontSize: 12, cursor: 'pointer', textAlign: 'left' }}>
                          Set by purchase {detail.purchaseBound.purchaseNumber} — correct it there
                        </button>
                      </div>
                    ) : (
                      <Input label="PURCHASE PRICE (BHD)" type="number" value={form.purchasePrice || ''} error={errors.purchasePrice}
                        onChange={e => { setForm({ ...form, purchasePrice: Number(e.target.value) }); if (errors.purchasePrice) setErrors({ ...errors, purchasePrice: '' }); }} />
                    )}
                  </div>
                  <Input label="SALE PRICE (BHD)" type="number" value={form.plannedSalePrice || ''} onChange={e => setForm({ ...form, plannedSalePrice: Number(e.target.value) || undefined })} />
                  <Input label="MIN SALE PRICE (BHD)" type="number" value={form.minSalePrice || ''} onChange={e => setForm({ ...form, minSalePrice: Number(e.target.value) || undefined })} />
                </div>
              ) : (
                <>
                  <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                    <span className="text-overline">PURCHASE PRICE</span>
                    <span className="font-display" style={{ fontSize: 20, color: '#4B5563' }}><Bhd v={product.purchasePrice}/> BHD</span>
                  </div>
                  <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                    <span className="text-overline">ASKING PRICE</span>
                    <span className="font-display" style={{ fontSize: 26, color: '#0F0F10' }}><Bhd v={product.plannedSalePrice || 0}/> BHD</span>
                  </div>
                  {product.minSalePrice && product.minSalePrice > 0 && (
                    <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                      <span className="text-overline">MIN SALE PRICE</span>
                      <span className="font-mono" style={{ fontSize: 14, color: '#AA956E' }}>
                        <Bhd v={product.minSalePrice}/> BHD
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between items-baseline" style={{ marginBottom: 10 }}>
                    <span className="text-overline">EXPECTED MARGIN</span>
                    <span className="font-mono" style={{ fontSize: 16, color: (product.expectedMargin || 0) >= 0 ? '#7EAA6E' : '#AA6E6E' }}>
                      <Bhd v={product.expectedMargin || 0}/> BHD
                    </span>
                  </div>
                </>
              )}
            </div>

            {/* Tax */}
            <div style={{ marginTop: 16, padding: '12px 14px', background: '#FFFFFF', borderRadius: 8, border: '1px solid #E5E9EE' }}>
              <div className="flex justify-between items-center" style={{ marginBottom: 4 }}>
                <span style={{ fontSize: 12, color: '#6B7280' }}>Tax Scheme</span>
                {editing ? (
                  <div className="flex gap-1">
                    {(['MARGIN', 'VAT_10', 'ZERO'] as TaxScheme[]).map(s => (
                      <button key={s} onClick={() => setForm({ ...form, taxScheme: s })}
                        className="cursor-pointer" style={{ padding: '2px 8px', fontSize: 11, borderRadius: 4, border: 'none', background: form.taxScheme === s ? 'rgba(15,15,16,0.1)' : 'transparent', color: form.taxScheme === s ? '#0F0F10' : '#6B7280' }}>{s === 'VAT_10' ? 'VAT 10%' : s}</button>
                    ))}
                  </div>
                ) : (
                  <span style={{ fontSize: 12, color: '#0F0F10' }}>{product.taxScheme === 'MARGIN' ? 'Margin Scheme' : product.taxScheme === 'VAT_10' ? 'Standard VAT' : 'Exempt'}</span>
                )}
              </div>
              {taxCalc && !editing && (
                <>
                  <div className="flex justify-between" style={{ fontSize: 12 }}>
                    <span style={{ color: '#6B7280' }}>VAT Liability</span>
                    <span className="font-mono" style={{ color: '#AA956E' }}><Bhd v={taxCalc.vatLiability}/> BHD</span>
                  </div>
                  <div className="flex justify-between" style={{ fontSize: 12, marginTop: 2 }}>
                    <span style={{ color: '#6B7280' }}>Net Profit</span>
                    <span className="font-mono" style={{ color: taxCalc.netProfit >= 0 ? '#7EAA6E' : '#AA6E6E' }}><Bhd v={taxCalc.netProfit}/> BHD</span>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Lot-Aggregat-KPIs: Quantity / Total Cost / Cost Range / Average Cost */}
        {!editing && lotKpis && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, marginBottom: 16 }}>
            <Card style={{ padding: 14 }}>
              <div className="flex items-center gap-2" style={{ marginBottom: 8 }}>
                <div style={{ width: 24, height: 24, borderRadius: 6, background: '#F3EEFF', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Package size={12} color="#7E5BEF" />
                </div>
                <span style={{ fontSize: 11, color: '#6B7280', letterSpacing: '0.04em' }}>Quantity in Stock</span>
              </div>
              <div style={{ fontSize: 22, fontWeight: 600, color: '#0F0F10' }}>{lotKpis.qty}</div>
              <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 2 }}>piece{lotKpis.qty === 1 ? '' : 's'}</div>
            </Card>
            <Card style={{ padding: 14 }}>
              <div className="flex items-center gap-2" style={{ marginBottom: 8 }}>
                <div style={{ width: 24, height: 24, borderRadius: 6, background: '#F3EEFF', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Tag size={12} color="#7E5BEF" />
                </div>
                <span style={{ fontSize: 11, color: '#6B7280', letterSpacing: '0.04em' }}>Total Stock Cost</span>
              </div>
              <div style={{ fontSize: 18, fontWeight: 600, color: '#0F0F10' }}><Bhd v={lotKpis.totalCost}/></div>
              <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 2 }}>BHD</div>
            </Card>
            <Card style={{ padding: 14 }}>
              <div className="flex items-center gap-2" style={{ marginBottom: 8 }}>
                <div style={{ width: 24, height: 24, borderRadius: 6, background: '#F3EEFF', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <BarChart3 size={12} color="#7E5BEF" />
                </div>
                <span style={{ fontSize: 11, color: '#6B7280', letterSpacing: '0.04em' }}>Cost Range</span>
              </div>
              <div style={{ fontSize: 14, fontWeight: 600, color: '#0F0F10', lineHeight: 1.2 }}>
                {lotKpis.hasRange ? (<><Bhd v={lotKpis.minCost}/> – <Bhd v={lotKpis.maxCost}/></>) : <Bhd v={lotKpis.minCost}/>}
              </div>
              <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 2 }}>BHD</div>
            </Card>
            <Card style={{ padding: 14 }}>
              <div className="flex items-center gap-2" style={{ marginBottom: 8 }}>
                <div style={{ width: 24, height: 24, borderRadius: 6, background: '#F3EEFF', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <PieChart size={12} color="#7E5BEF" />
                </div>
                <span style={{ fontSize: 11, color: '#6B7280', letterSpacing: '0.04em' }}>Average Cost</span>
              </div>
              <div style={{ fontSize: 18, fontWeight: 600, color: '#0F0F10' }}><Bhd v={lotKpis.avgCost}/></div>
              <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 2 }}>BHD</div>
            </Card>
          </div>
        )}

        {/* Stock Lots — collapsible Card (Sidebar-Style) mit Supplier-Provenance pro Lot */}
        {!editing && productLots.length > 0 && (
          <Card style={{ marginBottom: 32, padding: 0, overflow: 'hidden' }}>
            <button
              type="button"
              onClick={() => setLotsExpanded(v => !v)}
              style={{
                width: '100%',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '10px 14px',
                background: 'transparent',
                border: 'none',
                borderBottom: lotsExpanded ? '1px solid #E5E9EE' : 'none',
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              <div className="flex items-center gap-2">
                <div style={{ width: 22, height: 22, borderRadius: 6, background: '#F3EEFF', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Package size={12} color="#7E5BEF" />
                </div>
                <span style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}>Stock Lots</span>
                <span style={{ fontSize: 11, color: '#9CA3AF' }}>({productLots.length})</span>
              </div>
              <ChevronDown
                size={14}
                color="#6B7280"
                style={{ transform: lotsExpanded ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.15s' }}
              />
            </button>
            {lotsExpanded && (
              <>
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                    <thead>
                      <tr style={{ background: '#FAFBFC' }}>
                        <th style={{ textAlign: 'left', padding: '7px 14px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Purchase Ref</th>
                        <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Date</th>
                        <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Supplier</th>
                        <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Qty</th>
                        <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Unit Cost</th>
                        <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Total Cost</th>
                        <th style={{ textAlign: 'center', padding: '7px 14px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {productLots.map(l => {
                        const clickable = !!l.purchaseId;
                        const total = l.unitCost * l.qtyRemaining;
                        const statusLabel = l.status === 'ACTIVE' ? 'Available' : l.status === 'EXHAUSTED' ? 'Sold Out' : 'Cancelled';
                        const statusBg = l.status === 'ACTIVE' ? '#ECFDF5' : l.status === 'EXHAUSTED' ? '#F3F4F6' : '#FEF2F2';
                        const statusFg = l.status === 'ACTIVE' ? '#047857' : l.status === 'EXHAUSTED' ? '#6B7280' : '#B91C1C';
                        const statusBorder = l.status === 'ACTIVE' ? '#A7F3D0' : l.status === 'EXHAUSTED' ? '#D5D9DE' : '#FECACA';
                        return (
                          <tr
                            key={l.id}
                            onClick={() => clickable && navigate(`/purchases/${l.purchaseId}`)}
                            title={clickable ? `Open purchase ${l.purchaseNumber || ''}` : 'No purchase linked'}
                            style={{
                              borderTop: '1px solid #F3F4F6',
                              cursor: clickable ? 'pointer' : 'default',
                              transition: 'background 0.12s',
                            }}
                            onMouseEnter={e => { if (clickable) e.currentTarget.style.background = '#FAFBFC'; }}
                            onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
                          >
                            <td style={{ padding: '8px 14px', color: '#0F0F10', fontFamily: 'monospace', fontSize: 11 }}>{l.purchaseNumber || '—'}</td>
                            <td style={{ padding: '8px 10px', color: '#4B5563' }}>{l.acquiredAt}</td>
                            <td style={{ padding: '8px 10px', color: '#0F0F10' }}>{l.supplierName || <span style={{ color: '#9CA3AF' }}>— no supplier</span>}</td>
                            <td style={{ padding: '8px 10px', textAlign: 'right', color: '#4B5563' }}>{l.qtyRemaining}</td>
                            <td style={{ padding: '8px 10px', textAlign: 'right', color: '#0F0F10', fontFamily: 'monospace' }}>{fmt(l.unitCost)}</td>
                            <td style={{ padding: '8px 10px', textAlign: 'right', color: '#0F0F10', fontFamily: 'monospace' }}>{fmt(total)}</td>
                            <td style={{ padding: '8px 14px', textAlign: 'center' }}>
                              <span style={{
                                display: 'inline-block', padding: '2px 8px',
                                fontSize: 10, fontWeight: 500,
                                borderRadius: 999,
                                background: statusBg, color: statusFg, border: `1px solid ${statusBorder}`,
                              }}>{statusLabel}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div style={{ padding: '6px 14px', fontSize: 10, color: '#9CA3AF', textAlign: 'center', borderTop: '1px solid #F3F4F6', background: '#FAFBFC' }}>
                  {productLots.length} lot{productLots.length === 1 ? '' : 's'}
                </div>
              </>
            )}
          </Card>
        )}

        {/* STOCK CORRECTION — Bestandsabgang mit Korrekturbeleg und Storno: nur der Owner; am PC2 über den Primary
            (Fernbefehl, Rolle des geprüften Absenders), geschrieben wird nur dort. */}
        {!editing && perm.isOwner && (
          <StockAdjustmentPanel productId={product.id} quantity={product.quantity} purchasePrice={product.purchasePrice} onChanged={() => loadProducts()} />
        )}

        {/* CUSTOM-ORDER Review — die Herkunft eines Artikels aus einer Order: Art, Order-Nummer und JEDE Rechnung mit ihm
            (auch stornierte). Gespeichert am Artikel, gelesen über dieselbe Auskunft wie am PC2. */}
        {!editing && detail.origin && (
          <div data-product-origin={detail.origin.type}><Card style={{ marginBottom: 24, padding: '12px 14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
              <span style={{ fontWeight: 600, color: '#0F0F10' }}>Origin</span>
              <span style={{ color: '#4B5563' }}>{detail.origin.type === 'CUSTOM_ORDER' ? 'Custom Order' : 'Order'}</span>
              <button type="button" data-product-origin-order onClick={() => navigate(`/orders/${detail.origin!.orderId}`)}
                style={{ border: 'none', background: 'none', padding: 0, color: '#3D7FFF', fontFamily: 'monospace', fontSize: 12, cursor: 'pointer' }}>
                {detail.origin.orderNumber || detail.origin.orderId}
              </button>
              {detail.origin.invoices.length > 0 && <span style={{ color: '#9CA3AF' }}>·</span>}
              {detail.origin.invoices.map((iv) => (
                <button key={iv.invoiceId} type="button" data-product-origin-invoice={iv.status}
                  onClick={() => navigate(`/invoices/${iv.invoiceId}`)}
                  style={{ border: 'none', background: 'none', padding: 0, color: iv.status === 'CANCELLED' ? '#9CA3AF' : '#3D7FFF', fontFamily: 'monospace', fontSize: 12, cursor: 'pointer', textDecoration: iv.status === 'CANCELLED' ? 'line-through' : 'none' }}>
                  {formatInvoiceDisplayShort(iv) || iv.invoiceNumber} ({iv.status})
                </button>
              ))}
            </div>
          </Card></div>
        )}

        {/* ARTIKELVARIANTEN — das Modell dieses Artikels mit allen Varianten (oder „Mit anderen Artikeln gruppieren"). */}
        {!editing && (
          <ModelSection product={product} tenantId={tenantId} branchId={sessionBranchId}
            onMediaChanged={() => { setMediaReloadNonce((n) => n + 1); loadProducts(); }} />
        )}

        {/* Sales History — alle Invoices mit diesem Produkt, neueste zuerst.
            Klick auf Zeile öffnet die Invoice. */}
        {!editing && productSales.length > 0 && (
          <Card style={{ marginBottom: 32, padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '10px 14px', borderBottom: '1px solid #E5E9EE', display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ width: 22, height: 22, borderRadius: 6, background: '#EFF6FF', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Receipt size={12} color="#3D7FFF" />
              </div>
              <span style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}>Sales History</span>
              <span style={{ fontSize: 11, color: '#9CA3AF' }}>({productSales.length})</span>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                <thead>
                  <tr style={{ background: '#FAFBFC' }}>
                    <th style={{ textAlign: 'left', padding: '7px 14px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Invoice</th>
                    <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Date</th>
                    <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Customer</th>
                    <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Qty</th>
                    <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Unit Price</th>
                    <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Total</th>
                    <th style={{ textAlign: 'center', padding: '7px 14px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {productSales.map(s => {
                    // v0.8.124 — gemeinsamer Anzeige-Status (nach Zahlung, nicht nach internem PARTIAL/FINAL).
                    const shown = invoiceDisplayStatus({ status: s.status, grossAmount: s.grossAmount, paidAmount: s.paidAmount });
                    const st = INVOICE_STATUS_STYLE[shown];
                    const meta = { label: shown, bg: st.bg, fg: st.fg, border: 'transparent' };
                    const dateOnly = s.issuedAt ? s.issuedAt.split('T')[0] : '—';
                    return (
                      <tr key={s.invoiceId}
                        onClick={() => navigate(`/invoices/${s.invoiceId}`)}
                        title={`Open invoice ${s.invoiceNumber}`}
                        style={{ borderTop: '1px solid #F3F4F6', cursor: 'pointer', transition: 'background 0.12s' }}
                        onMouseEnter={e => { e.currentTarget.style.background = '#FAFBFC'; }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}>
                        <td style={{ padding: '8px 14px', color: '#3D7FFF', fontFamily: 'monospace', fontSize: 11 }}>{formatInvoiceDisplayShort(s) || s.invoiceNumber}</td>
                        <td style={{ padding: '8px 10px', color: '#4B5563' }}>{dateOnly}</td>
                        <td style={{ padding: '8px 10px', color: '#0F0F10' }}>{s.customerName}</td>
                        <td style={{ padding: '8px 10px', textAlign: 'right', color: '#4B5563' }}>{s.quantity}</td>
                        <td style={{ padding: '8px 10px', textAlign: 'right', color: '#0F0F10', fontFamily: 'monospace' }}>{fmt(s.unitPrice)}</td>
                        <td style={{ padding: '8px 10px', textAlign: 'right', color: '#0F0F10', fontFamily: 'monospace' }}>{fmt(s.lineTotal)}</td>
                        <td style={{ padding: '8px 14px', textAlign: 'center' }}>
                          <span style={{
                            display: 'inline-block', padding: '2px 8px',
                            fontSize: 10, fontWeight: 500, borderRadius: 999,
                            background: meta.bg, color: meta.fg, border: `1px solid ${meta.border}`,
                          }}>{meta.label}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div style={{ padding: '6px 14px', fontSize: 10, color: '#9CA3AF', textAlign: 'center', borderTop: '1px solid #F3F4F6', background: '#FAFBFC' }}>
              {productSales.length} invoice{productSales.length === 1 ? '' : 's'}
            </div>
          </Card>
        )}

        {/* Purchase History — alle Purchases mit diesem Produkt, neueste zuerst.
            Klick auf Zeile öffnet die Purchase. */}
        {!editing && productPurchases.length > 0 && (
          <Card style={{ marginBottom: 32, padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '10px 14px', borderBottom: '1px solid #E5E9EE', display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ width: 22, height: 22, borderRadius: 6, background: '#F0FDF4', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Tag size={12} color="#16A34A" />
              </div>
              <span style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}>Purchase History</span>
              <span style={{ fontSize: 11, color: '#9CA3AF' }}>({productPurchases.length})</span>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                <thead>
                  <tr style={{ background: '#FAFBFC' }}>
                    <th style={{ textAlign: 'left', padding: '7px 14px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Purchase</th>
                    <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Date</th>
                    <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Supplier</th>
                    <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Qty</th>
                    <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Unit Cost</th>
                    <th style={{ textAlign: 'right', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Total</th>
                    <th style={{ textAlign: 'center', padding: '7px 14px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {productPurchases.map(p => {
                    const labelMap: Record<string, { label: string; bg: string; fg: string; border: string }> = {
                      PAID:           { label: 'Paid',           bg: '#ECFDF5', fg: '#047857', border: '#A7F3D0' },
                      PARTIALLY_PAID: { label: 'Partially Paid', bg: '#FFF7ED', fg: '#9A3412', border: '#FED7AA' },
                      UNPAID:         { label: 'Unpaid',         bg: '#FEF2F2', fg: '#B91C1C', border: '#FECACA' },
                      DRAFT:          { label: 'Draft',          bg: '#F3F4F6', fg: '#6B7280', border: '#D5D9DE' },
                      CANCELLED:      { label: 'Cancelled',      bg: '#FEF2F2', fg: '#B91C1C', border: '#FECACA' },
                    };
                    const meta = labelMap[p.status] || { label: p.status, bg: '#F3F4F6', fg: '#6B7280', border: '#D5D9DE' };
                    const dateOnly = p.purchaseDate ? p.purchaseDate.split('T')[0] : '—';
                    return (
                      <tr key={p.purchaseId}
                        onClick={() => navigate(`/purchases/${p.purchaseId}`)}
                        title={`Open purchase ${p.purchaseNumber}`}
                        style={{ borderTop: '1px solid #F3F4F6', cursor: 'pointer', transition: 'background 0.12s' }}
                        onMouseEnter={e => { e.currentTarget.style.background = '#FAFBFC'; }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}>
                        <td style={{ padding: '8px 14px', color: '#16A34A', fontFamily: 'monospace', fontSize: 11 }}>{p.purchaseNumber}</td>
                        <td style={{ padding: '8px 10px', color: '#4B5563' }}>{dateOnly}</td>
                        <td style={{ padding: '8px 10px', color: '#0F0F10' }}>{p.supplierName}</td>
                        <td style={{ padding: '8px 10px', textAlign: 'right', color: '#4B5563' }}>{p.quantity}</td>
                        <td style={{ padding: '8px 10px', textAlign: 'right', color: '#0F0F10', fontFamily: 'monospace' }}>{fmt(p.unitPrice)}</td>
                        <td style={{ padding: '8px 10px', textAlign: 'right', color: '#0F0F10', fontFamily: 'monospace' }}>{fmt(p.lineTotal)}</td>
                        <td style={{ padding: '8px 14px', textAlign: 'center' }}>
                          <span style={{
                            display: 'inline-block', padding: '2px 8px',
                            fontSize: 10, fontWeight: 500, borderRadius: 999,
                            background: meta.bg, color: meta.fg, border: `1px solid ${meta.border}`,
                          }}>{meta.label}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div style={{ padding: '6px 14px', fontSize: 10, color: '#9CA3AF', textAlign: 'center', borderTop: '1px solid #F3F4F6', background: '#FAFBFC' }}>
              {productPurchases.length} purchase{productPurchases.length === 1 ? '' : 's'}
            </div>
          </Card>
        )}

        {/* Production-History — 2026-05-18: Input-Produkte (status=consumed) sowie
            aus PRD entstandene Output-Produkte zeigen hier ihre PRD-Beteiligung.
            Direction=input → "Consumed in PRD-X (→ produced Y, Z)".
            Direction=output → "Created from PRD-X (← used input A, B)". */}
        {!editing && productionHistory.length > 0 && (
          <Card style={{ marginBottom: 32, padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '10px 14px', borderBottom: '1px solid #E5E9EE', display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ width: 22, height: 22, borderRadius: 6, background: '#FEF3C7', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Factory size={12} color="#92400E" />
              </div>
              <span style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}>Production History</span>
              <span style={{ fontSize: 11, color: '#9CA3AF' }}>({productionHistory.length})</span>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                <thead>
                  <tr style={{ background: '#FAFBFC' }}>
                    <th style={{ textAlign: 'left', padding: '7px 14px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Record</th>
                    <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Date</th>
                    <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Role</th>
                    <th style={{ textAlign: 'left', padding: '7px 10px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Counterpart</th>
                    <th style={{ textAlign: 'right', padding: '7px 14px', fontSize: 10, fontWeight: 500, color: '#6B7280', letterSpacing: '0.04em' }}>Value (BHD)</th>
                  </tr>
                </thead>
                <tbody>
                  {productionHistory.map((row, idx) => {
                    const isInput = row.direction === 'input';
                    const roleMeta = isInput
                      ? { label: 'Consumed',  bg: '#FEF3C7', fg: '#92400E', border: '#FCD34D', prefix: '→' }
                      : { label: 'Created',   bg: '#ECFDF5', fg: '#047857', border: '#A7F3D0', prefix: '←' };
                    const dateOnly = row.productionDate ? row.productionDate.split('T')[0] : '—';
                    return (
                      <tr key={`${row.recordId}-${row.direction}-${idx}`}
                        onClick={() => navigate(`/production/${row.recordId}`)}
                        title={`Open production ${row.recordNumber}`}
                        style={{ borderTop: '1px solid #F3F4F6', cursor: 'pointer', transition: 'background 0.12s' }}
                        onMouseEnter={e => { e.currentTarget.style.background = '#FAFBFC'; }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}>
                        <td style={{ padding: '8px 14px', color: '#92400E', fontFamily: 'monospace', fontSize: 11 }}>{row.recordNumber}</td>
                        <td style={{ padding: '8px 10px', color: '#4B5563' }}>{dateOnly}</td>
                        <td style={{ padding: '8px 10px' }}>
                          <span style={{
                            display: 'inline-block', padding: '2px 8px',
                            fontSize: 10, fontWeight: 500, borderRadius: 999,
                            background: roleMeta.bg, color: roleMeta.fg, border: `1px solid ${roleMeta.border}`,
                          }}>{roleMeta.label}</span>
                        </td>
                        <td style={{ padding: '8px 10px', color: '#0F0F10', maxWidth: 320 }}>
                          {row.counterpart.length === 0 ? (
                            <span style={{ color: '#9CA3AF' }}>—</span>
                          ) : (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                              {row.counterpart.map((c, i) => (
                                <span
                                  key={i}
                                  onClick={e => { if (c.productId) { e.stopPropagation(); navigate(`/collection/${c.productId}`); } }}
                                  style={{
                                    fontSize: 11, padding: '2px 8px', borderRadius: 999,
                                    background: '#F2F7FA', color: '#4B5563', border: '1px solid #E5E9EE',
                                    cursor: c.productId ? 'pointer' : 'default',
                                  }}
                                  title={c.productId ? 'Open product' : 'Counterpart product is no longer available'}
                                >
                                  <span style={{ color: '#9CA3AF', marginRight: 4 }}>{roleMeta.prefix}</span>
                                  {c.label}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td style={{ padding: '8px 14px', textAlign: 'right', color: '#0F0F10', fontFamily: 'monospace' }}>{fmt(row.value)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div style={{ padding: '6px 14px', fontSize: 10, color: '#9CA3AF', textAlign: 'center', borderTop: '1px solid #F3F4F6', background: '#FAFBFC' }}>
              {productionHistory.length} production record{productionHistory.length === 1 ? '' : 's'}
            </div>
          </Card>
        )}

        {/* Details Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>
          {/* Category-specific Attributes */}
          {category && category.attributes.length > 0 && (
            <Card>
              <span className="text-overline" style={{ marginBottom: 16 }}>SPECIFICATIONS</span>
              <div style={{ marginTop: 16 }}>
                {/* DESKTOP-CONTRACT: render exactly the attributes the contract declares VISIBLE for
                    the current values (dependsOn-aware, same as the create dialog and the mobile
                    form). A hidden attribute is neither shown nor required nor persisted. */}
                {editableAttributes(category, editing ? formAttrs : product.attributes).map(attr => {
                  const val = editing ? formAttrs[attr.key] : product.attributes[attr.key];

                  // STONES — die EINE Steinliste (src/core/products/stones.ts); Diamond Weight steht dort, nicht als eigenes Feld.
                  if (attr.type === 'stones') {
                    const attrsNow = (editing ? formAttrs : product.attributes) as Record<string, unknown>;
                    if (!editing && diamondWeightInfo(attrsNow).source === 'none' && !readStones(attrsNow.stones).length) return null;
                    return (
                      <div key={attr.key} id={'field-attr_' + attr.key} style={{ padding: '8px 0', borderBottom: '1px solid #E5E9EE' }}>
                        <StonesEditor value={attrsNow.stones} attributes={attrsNow} readOnly={!editing}
                          onChange={(rows) => { setFormAttrs(a => ({ ...a, stones: rows as never })); if (errors.attr_stones) setErrors({ ...errors, attr_stones: '' }); }} />
                      </div>
                    );
                  }

                  if (editing) {
                    const errKey = `attr_${attr.key}`;
                    const hasErr = !!errors[errKey];
                    const reqMark = attr.required ? ' *' : '';
                    // Editable
                    if (attr.type === 'select' && attr.options) {
                      return (
                        <div key={attr.key} id={`field-${errKey}`} style={{ padding: hasErr ? 8 : '8px 0', border: hasErr ? '1px solid #DC2626' : undefined, borderBottom: hasErr ? '1px solid #DC2626' : '1px solid #E5E9EE', borderRadius: hasErr ? 8 : 0 }}>
                          <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 4 }}>{attr.label}{reqMark}</span>
                          <div className="flex flex-wrap gap-1">
                            {optionsWithStored(attr.options, formAttrs[attr.key]).map(opt => (
                              <button key={opt} onClick={() => { setFormAttrs(a => applyChoiceSelection(a, attr.key, opt) as typeof a); if (hasErr) setErrors({ ...errors, [errKey]: '' }); }}
                                className="cursor-pointer" style={{
                                  padding: '3px 8px', fontSize: 11, borderRadius: 4, border: 'none',
                                  background: formAttrs[attr.key] === opt ? 'rgba(15,15,16,0.1)' : 'transparent',
                                  color: formAttrs[attr.key] === opt ? '#0F0F10' : '#6B7280',
                                }}>{opt}</button>
                            ))}
                          </div>
                          {hasErr && <span style={{ fontSize: 12, color: '#DC2626', display: 'block', marginTop: 4 }}>{errors[errKey]}</span>}
                        </div>
                      );
                    }
                    // v0.7.14 — Boolean → Yes/No-Toggle.
                    if (attr.type === 'boolean') {
                      const cur = formAttrs[attr.key];
                      return (
                        <div key={attr.key} id={`field-${errKey}`} style={{ padding: hasErr ? 8 : '8px 0', border: hasErr ? '1px solid #DC2626' : undefined, borderBottom: hasErr ? '1px solid #DC2626' : '1px solid #E5E9EE', borderRadius: hasErr ? 8 : 0 }}>
                          <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 4 }}>{attr.label}{reqMark}</span>
                          <div className="flex gap-2">
                            {[true, false].map(opt => (
                              <button key={String(opt)} type="button" onClick={() => { setFormAttrs(a => applyChoiceSelection(a, attr.key, opt) as typeof a); if (hasErr) setErrors({ ...errors, [errKey]: '' }); }}
                                className="cursor-pointer"
                                style={{
                                  padding: '3px 10px', fontSize: 11, borderRadius: 4, border: 'none',
                                  background: cur === opt ? 'rgba(15,15,16,0.1)' : 'transparent',
                                  color: cur === opt ? '#0F0F10' : '#6B7280',
                                }}>{opt ? 'Yes' : 'No'}</button>
                            ))}
                          </div>
                          {hasErr && <span style={{ fontSize: 12, color: '#DC2626', display: 'block', marginTop: 4 }}>{errors[errKey]}</span>}
                        </div>
                      );
                    }
                    return (
                      <div key={attr.key} id={`field-${errKey}`} style={{ padding: '6px 0', borderBottom: '1px solid #E5E9EE' }}>
                        <Input
                          label={attr.label + (attr.unit ? ` (${attr.unit})` : '') + reqMark}
                          type={attr.type === 'number' ? 'number' : 'text'}
                          value={String(formAttrs[attr.key] || '')}
                          error={errors[errKey]}
                          onChange={e => { setFormAttrs({ ...formAttrs, [attr.key]: attr.type === 'number' ? Number(e.target.value) : e.target.value }); if (hasErr) setErrors({ ...errors, [errKey]: '' }); }}
                        />
                      </div>
                    );
                  }

                  // Read-only — v0.7.14: boolean → Yes/No statt "true"/"false".
                  if (val === undefined || val === null || val === '') return null;
                  const displayVal = attr.type === 'boolean' ? (val ? 'Yes' : 'No') : String(val);
                  return (
                    <div key={attr.key} className="flex justify-between" style={{ padding: '10px 0', borderBottom: '1px solid #E5E9EE' }}>
                      <span style={{ fontSize: 13, color: '#6B7280' }}>{attr.label}</span>
                      <span style={{ fontSize: 13, color: '#0F0F10' }}>{displayVal}{attr.unit ? ` ${attr.unit}` : ''}</span>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}

          {/* General Details */}
          <Card>
            <span className="text-overline" style={{ marginBottom: 16 }}>DETAILS</span>
            <div style={{ marginTop: 16 }}>
              {editing ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {/* Condition */}
                  {category && category.conditionOptions.length > 0 && (
                    <div id="field-condition" style={{ padding: errors.condition ? 8 : 0, border: errors.condition ? '1px solid #DC2626' : 'none', borderRadius: 8 }}>
                      <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Condition *</span>
                      <div className="flex flex-wrap gap-1">
                        {category.conditionOptions.map(c => (
                          <button key={c} onClick={() => { setForm(f => ({ ...f, condition: f.condition === c ? '' : c })); if (errors.condition) setErrors({ ...errors, condition: '' }); }}
                            className="cursor-pointer" style={{
                              padding: '4px 10px', fontSize: 11, borderRadius: 4, border: 'none',
                              background: form.condition === c ? 'rgba(15,15,16,0.1)' : 'transparent',
                              color: form.condition === c ? '#0F0F10' : '#6B7280',
                            }}>{c}</button>
                        ))}
                      </div>
                      {errors.condition && <span style={{ fontSize: 12, color: '#DC2626', display: 'block', marginTop: 4 }}>{errors.condition}</span>}
                    </div>
                  )}
                  {/* Scope */}
                  {category && category.scopeOptions.length > 0 && (
                    <div>
                      <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Scope of Delivery</span>
                      <div className="flex flex-wrap gap-1">
                        {category.scopeOptions.map(s => {
                          const sel = (form.scopeOfDelivery || []).includes(s);
                          return (
                            <button key={s} onClick={() => {
                              const arr = form.scopeOfDelivery || [];
                              setForm({ ...form, scopeOfDelivery: sel ? arr.filter(x => x !== s) : [...arr, s] });
                            }} className="cursor-pointer" style={{
                              padding: '3px 8px', fontSize: 11, borderRadius: 999,
                              border: `1px solid ${sel ? '#0F0F10' : '#D5D9DE'}`,
                              color: sel ? '#0F0F10' : '#6B7280',
                              background: sel ? 'rgba(15,15,16,0.06)' : 'transparent',
                            }}>{s}</button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  <Input label="STORAGE LOCATION" value={form.storageLocation || ''} onChange={e => setForm({ ...form, storageLocation: e.target.value })} />
                  <Input label="SUPPLIER" value={form.supplierName || ''} onChange={e => setForm({ ...form, supplierName: e.target.value })} />
                  <Input label="PURCHASE SOURCE" placeholder="Souq, Private seller, Auction..." value={form.purchaseSource || ''} onChange={e => setForm({ ...form, purchaseSource: e.target.value })} />
                  {/* OLD STOCK — kein „Paid from" mehr: ein Artikel aus New Collection/Import ist Altbestand ohne Geldfluss.
                      Ein früher gespeicherter Wert bleibt unverändert (die Änderungsabsicht enthält das Feld nie). */}
                  {detail.purchaseBound ? (
                    <div data-testid="purchase-bound-date">
                      <span className="text-overline" style={{ marginBottom: 6 }}>PURCHASE DATE</span>
                      <div style={{ fontSize: 13, color: '#4B5563', padding: '8px 0' }}>{product.purchaseDate ? String(product.purchaseDate).slice(0, 10) : '—'} · set by purchase {detail.purchaseBound.purchaseNumber}</div>
                    </div>
                  ) : (
                    <Input label="PURCHASE DATE" type="date" value={form.purchaseDate || ''} onChange={e => setForm({ ...form, purchaseDate: e.target.value })} />
                  )}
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
                  {product.scopeOfDelivery.length > 0 && (
                    <div style={{ marginBottom: 16 }}>
                      <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 8 }}>Scope of Delivery</span>
                      <div className="flex flex-wrap gap-2">
                        {product.scopeOfDelivery.map(item => (
                          <span key={item} style={{ padding: '4px 10px', fontSize: 11, borderRadius: 999, border: '1px solid #D5D9DE', color: '#4B5563' }}>{item}</span>
                        ))}
                      </div>
                    </div>
                  )}
                  {(() => {
                    // Phase 7: echte Stueck-Anzahl aus Lots; legacy product.quantity nur als Hinweis
                    // wenn beide existieren und voneinander abweichen (Daten-Skew sichtbar machen).
                    const lotQty = productLots.reduce((s, l) => s + l.qtyRemaining, 0);
                    const legacyQty = product.quantity || 1;
                    const display = lotQty > 0 ? lotQty : legacyQty;
                    const label = `${display} ${display === 1 ? 'piece' : 'pieces'}`;
                    const suffix = lotQty > 0 && lotQty !== legacyQty
                      ? ` (across ${productLots.length} lot${productLots.length === 1 ? '' : 's'})`
                      : '';
                    return renderField('Quantity', label + suffix);
                  })()}
                  {renderField('Condition', product.condition)}
                  {renderField('Storage', product.storageLocation)}
                  {renderField('Source', product.sourceType === 'OWN' ? 'Own' : product.sourceType === 'CONSIGNMENT' ? 'Consignment' : 'Agent')}
                  {renderField('Supplier', product.supplierName || lotProvenance.supplier || undefined)}
                  {renderField('Purchase Source', product.purchaseSource)}
                  {renderField('Paid From', product.paidFrom
                    ? (product.paidFrom === 'cash' ? 'Cash' : 'Bank')
                    : (lotProvenance.paidFrom || undefined))}
                  {renderField('Purchase Date', product.purchaseDate)}
                  {renderField('Days in Stock', product.daysInStock !== undefined ? `${product.daysInStock} days` : undefined)}
                  {product.notes && (
                    <div style={{ marginTop: 16 }}>
                      <span style={{ fontSize: 12, color: '#6B7280', display: 'block', marginBottom: 6 }}>Notes</span>
                      <p style={{ fontSize: 13, color: '#4B5563', lineHeight: 1.6 }}>{product.notes}</p>
                    </div>
                  )}
                </>
              )}
            </div>

            {editing && perm.canDeleteProducts && (
              <div className="flex gap-2" style={{ marginTop: 20 }}>
                <Button variant="danger" {...primaryOnlyDeleteProps()} onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={14} /> Delete Item
                </Button>
              </div>
            )}
          </Card>
        </div>

        {/* Repair History — alle Repairs (CUSTOMER + OWN) die dieses Produkt
            betreffen. Bei OWN wird der Cost auf den Product-Cost addiert; sichtbar
            hier als Audit-Trail. */}
        {productRepairs.length > 0 && (
          <div style={{ marginTop: 24 }}>
            <Card>
              <span className="text-overline" style={{ marginBottom: 16 }}>REPAIR HISTORY</span>
              <div style={{ marginTop: 12 }}>
                {productRepairs.map(rep => {
                  const isOwn = rep.repairScope === 'OWN';
                  // POST-PARITY PP-13/PP-14 — EINE Ableitung (`repairCostParts`) für Anzeige, Einstand und Marge.
                  const totalCost = repairTotalCostInHouse(rep);
                  return (
                    <div key={rep.id}
                      onClick={() => navigate(`/repairs/${rep.id}`)}
                      className="cursor-pointer transition-colors"
                      style={{ padding: '12px 14px', borderBottom: '1px solid #E5E9EE', display: 'grid', gridTemplateColumns: '120px 1fr 100px 130px 110px', gap: 16, alignItems: 'center' }}
                      onMouseEnter={e => (e.currentTarget.style.background = 'rgba(15,15,16,0.03)')}
                      onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                    >
                      <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}>{rep.repairNumber}</span>
                      <div>
                        <div style={{ fontSize: 13, color: '#0F0F10' }}>{rep.issueDescription || 'Repair'}</div>
                        {rep.diagnosis && (
                          <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>{rep.diagnosis}</div>
                        )}
                      </div>
                      <span style={{
                        fontSize: 11, padding: '3px 8px', borderRadius: 999, textAlign: 'center',
                        background: isOwn ? 'rgba(170,149,110,0.12)' : 'rgba(113,93,227,0.06)',
                        color: isOwn ? '#8A7548' : '#715DE3',
                        border: `1px solid ${isOwn ? 'rgba(170,149,110,0.4)' : 'rgba(113,93,227,0.3)'}`,
                      }}>{isOwn ? 'Own Item' : 'Customer'}</span>
                      <span style={{ fontSize: 12, color: '#6B7280' }}>
                        {rep.receivedAt ? new Date(rep.receivedAt).toLocaleDateString() : '—'}
                      </span>
                      <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10', textAlign: 'right' }}>
                        {totalCost > 0 ? `${fmt(totalCost)} BHD` : '—'}
                      </span>
                    </div>
                  );
                })}
                {productRepairs.some(r => r.repairScope === 'OWN' && r.completedAt) && (
                  <div className="flex justify-between" style={{ padding: '12px 14px', marginTop: 4, fontSize: 12, color: '#6B7280' }}>
                    <span>Total Own-Item repair cost capitalized into purchase price</span>
                    <span className="font-mono" style={{ color: '#0F0F10' }}>
                      {fmt(productRepairs.filter(r => r.repairScope === 'OWN' && r.completedAt).reduce((s, r) => s + repairTotalCostInHouse(r), 0))} BHD
                    </span>
                  </div>
                )}
              </div>
            </Card>
          </div>
        )}
      </div>

      {/* MOBILE-I1 §16/§26 — ADDED below the existing detail, never replacing any of it. Reads and
          writes the same stock_checks rows the /mobile surface uses, so a check recorded on the
          phone shows up here and vice versa. It cannot alter the product. */}
      {!editing && <StockCheckPanel productId={product.id} />}

      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete Item" width={420}>
        {deleteLinks.length > 0 ? (
          <>
            {/* v0.7.20 — Verknuepftes Produkt: nicht loeschbar, Grund anzeigen. */}
            <div style={{
              padding: '12px 14px', borderRadius: 8, marginBottom: 20,
              background: '#FFF7ED', border: '1px solid #FED7AA',
              color: '#9A6B3F', fontSize: 13, lineHeight: 1.5,
            }}>
              <strong style={{ color: '#0F0F10' }}>{productDisplayName(product)}</strong> is linked to
              existing records and <strong>cannot be deleted</strong>:
              <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {deleteLinks.map((l, i) => (
                  <span key={i} style={{
                    fontSize: 11, padding: '2px 9px', borderRadius: 999,
                    background: '#FFFFFF', border: '1px solid #FED7AA', color: '#9A6B3F',
                  }}>{l.label}{l.count > 1 ? ` ×${l.count}` : ''}</span>
                ))}
              </div>
              <div style={{ marginTop: 10, fontSize: 12 }}>
                Remove it from those records first (e.g. cancel the invoice/purchase) — then it can be deleted.
              </div>
            </div>
            <div className="flex justify-end">
              <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Close</Button>
            </div>
          </>
        ) : (
          <>
            <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 20 }}>
              Delete <strong style={{ color: '#0F0F10' }}>{productDisplayName(product)}</strong>? This cannot be undone.
            </p>
            <div className="flex justify-end gap-3">
              <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
              <Button variant="danger" onClick={handleDelete}>Delete</Button>
            </div>
          </>
        )}
      </Modal>

      <HistoryDrawer
        open={showHistory}
        onClose={() => setShowHistory(false)}
        entityType="products"
        entityId={product.id}
        title={`History · ${productDisplayName(product)}`}
      />
    </div>
  );
}
