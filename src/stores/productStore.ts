import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { Product, Category, StockStatus } from '@/core/models/types';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId } from '@/core/db/helpers';
import { loadProductEmbeddings } from '@/core/ai/product-embeddings';
import { assertProductVatLabelUnchanged, productVatLabelRefusal, VAT_PERIOD_FILED } from '@/core/tax/vat-period-lock';
import { getStockAggregates, computeStockValuation, isOwnStockAsset , type LotAggregate } from '@/core/lots/lot-queries';
// BULK METAL V1 — Systemartikel: nie in Listen/Auswahlen, nie über die normalen Pfade bearbeitbar.
import { assertNotBulkCategory, assertNotBulkSystemProduct, isBulkMetalProduct } from '@/core/bulk/bulk-product';
// CENTRAL-C2 — mehrphasige Geschaeftsschreibvorgaenge laufen in derselben Spur wie die
// Fernauftraege: ein Lesen vom zweiten Rechner darf keinen Zwischenzustand sehen.
import { runExclusiveUnless } from '@/core/bridge/command-scheduler';
import { scheduleNewItemMediaCutover } from '@/core/media/new-item-media';
import { linkNewItemPhotos, type NewItemSpec } from '@/core/media/new-item-photos';
import { nextSkuFrom, skuIsEmpty } from '@/core/products/sku-allocation';
import { peekNextSku, resolveSkuDurable, type SkuSequenceDb } from '@/core/products/sku-sequence';
import { eventBus } from '@/core/events/event-bus';
import { registerCategoryLookup, categorySelection } from '@/core/utils/category-lookup';
import { trackInsert, trackUpdate, trackDelete } from '@/core/sync/track';
// pHash entfernt 2026-05-18 — Duplicate-Detection laeuft jetzt nur ueber
// AI-Embedding + Text-Felder (SKU/Serial/Reference). image-hash.ts wird nicht
// mehr importiert.
import { cosineSimilarity, EMBEDDING_SAME_THRESHOLD, EMBEDDING_SIMILAR_THRESHOLD, isAiConfigured } from '@/core/ai/ai-service';
import { embedPhoto } from '@/core/ai/photo-ai';
import { decodeEmbedding, embeddingStoredValid, encodeEmbedding } from '@/core/ai/embedding-codec';
import { durableCheckpoint } from '@/core/db/database';
import { createProductWithDurableMedia, sameImageIntent, shouldStartEmbedding, type ProductCreateResult, type MediaSource } from '@/core/media/product-media-create';
import { createRequestId, canonicalRequestHash, decodeDataUrl, ProductMediaCutoverService, type DecodedLegacyImage } from '@/core/media/product-media-cutover';
import { sizeProfileFor } from '@/core/media/size-profile';
import { getStockMediaOrchestrator, type IngestAndFinalizeInput, type EditScope, type EditNewImageInput } from '@/core/media/orchestrator';
import { buildEditPlanEnvelope } from '@/core/media/product-media-edit';
import type { ProductEditIntent } from '@/core/media/coordinator';
import type { PreparedMediaItem } from '@/core/media/mobile-upload-drain';
import { canEditImages, draftFromSrcs, buildImageEditInputs, diffProductText, editHasChanges, type ResolverStatus } from '@/core/media/product-edit-draft';
import { ProductMediaResolver } from '@/core/media/product-media-resolver';
import { validateEphemeralImage, selectDurablePrimary, validateDurableBytes, isObjectUrl, type AiImageSource } from '@/core/media/ai-image-source';
import { runStartupMediaRecovery, type CompletedProductScope } from '@/core/media/startup-recovery';
import { findProductsNeedingEmbedding } from '@/core/media/embedding-reconcile';
import { TauriMediaGateway } from '@/core/media/gateway';
import { mergeProductGallery } from '@/core/media/product-gallery-merge';
import { isSyncConfigured, trackChange, watchSyncTracks } from '@/core/sync/sync-service';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { runOnPrimary } from '@/core/data/primary-action';
// CENTRAL-UI-PARITY — auf einem Rechner ohne Datenbank holt derselbe Aufruf den Stand vom Primary.
import { hydrateFromPrimary, readsFromPrimary } from '@/core/data/primary-source';
// CENTRAL-UI-PARITY R1 — der Ausweis der Leseanfrage reist als Parameter, nicht als globaler
// Zustand: am Primary aus der eigenen Sitzung, aus der Ferne aus dem geprueften Absender.
import { localReadContext, type BusinessReadContext } from '@/core/data/read-context';
import { productDisplayName } from '../core/products/display-name.ts';
import { stonesOrThrow, StonesRejected } from '../core/products/stones.ts';
import { belongsToConsignment } from '@/core/consignment/consignment-sale-link';
// F9 — Menge, Bestandsstatus und Herkunft folgen aus den Vorgängen, nicht aus der Artikelbearbeitung.
import { PRODUCT_LIFECYCLE_LOCKED, lifecycleEditRefusal } from '@/core/products/lifecycle-fields';
import { PRODUCT_EDIT_REASON_REQUIRED, purchaseBoundRefusal, soldItemEditNeedsReason } from '@/core/products/purchase-bound';
import { SKU_TAKEN, SkuTakenError, assertSkuFree, assertSkuChangeFree, skuTakenBy, skuChangeTakenBy, skuTakenMessage, isSkuTaken as isSkuTakenRefusal } from '@/core/products/sku-unique';
import { purgeProductLeftoversSafely, purgeModelRows, type LeftoverDb } from '@/core/products/product-leftovers';
import { loadProductModelsFor } from '@/core/products/product-models';

// ── SSOT: alle Tabellen die ein Produkt via product_id referenzieren ──
// Hat EINE davon einen Treffer, gilt das Produkt als "verknuepft" und darf
// NICHT geloescht werden (sonst verwaisen Rechnungen/Einkaeufe/Lots etc.).
// Wichtig: stock_lots zaehlt mit, blockt aber nie ein sauber manuell angelegtes
// Produkt — Lots entstehen ausschliesslich aus Purchase/Consignment/Return.
// production_inputs + production_outputs teilen sich das Label "Production".
// INITIAL QTY — dieselbe Liste entscheidet auch, ob die erste Mengeneingabe eines Artikels noch berichtigt werden darf.
export const PRODUCT_LINK_TABLES: { table: string; label: string }[] = [
  { table: 'invoice_lines', label: 'Invoice' },
  { table: 'purchase_lines', label: 'Purchase' },
  { table: 'offer_lines', label: 'Offer' },
  { table: 'consignments', label: 'Consignment' },
  { table: 'agent_transfers', label: 'Agent Transfer' },
  { table: 'repairs', label: 'Repair' },
  { table: 'sales_return_lines', label: 'Sales Return' },
  { table: 'orders', label: 'Order' },
  { table: 'order_lines', label: 'Order' },
  { table: 'production_inputs', label: 'Production' },
  { table: 'production_outputs', label: 'Production' },
  { table: 'stock_lots', label: 'Stock Lot' },
  // STOCK-ADJUSTMENT — ein Korrekturbeleg ist ein Geschäftsbeleg: der Artikel wird nicht gelöscht oder zusammengeführt.
  { table: 'stock_adjustments', label: 'Stock Adjustment' },
];

export interface ProductLink { label: string; count: number; }

// MOBILE-04B2A2 — the durable cross-DB source binding written ATOMICALLY with the product in the
// single create checkpoint. It is the sql.js-side resume anchor for the mobile upload drain worker:
// a crash after the product is durable but before the Rust job is marked `ready` is reconciled by
// finding this receipt for the same (tenant, branch, uploadEventId) → the SAME product → re-mark
// ready, never a second product. `entity_id`/`product_id` are the pinned id; `payload_hash` is the
// Rust job's frozen payload hash. Local, non-synced.
export interface MobileUploadReceiptIntent {
  uploadEventId: string;
  payloadHash: string;
  authenticatedUserId: string;
  canonicalProductMetadataHash: string;
  preparedManifestHash: string;
}

// MEDIA-04A-3B2B-R1 — retry intent + embedding guards (module-scoped, per JS
// session). `retryCreateManifests` freezes the ORIGINAL create intent for a
// product that partially failed, so a retry uses the exact same ordered image
// list; a retry that supplies a DIFFERENT list is a typed conflict, never a
// silent overwrite. `embeddingInFlight` dedups the async embedding within a
// session; durable at-most-once is additionally keyed on the existing
// `products.image_embedding` column (no schema change).
const retryCreateManifests = new Map<string, { images: string[] }>();
const embeddingInFlight = new Set<string>();

// ── EMBEDDING-BACKFILL (Weg A) — gemeinsame Bausteine für jeden Weg, der ein fehlendes Embedding nachrechnet ──
// (Einstellungen „Backfill Embeddings", Lazy-Backfill beim Laden). Vorher speicherte der Einstellungs-Knopf über
// `updateProduct`, dessen Feldliste `imageEmbedding` nicht kennt: der Vektor wurde berechnet und protokolliert,
// aber nie gespeichert — jeder weitere Lauf rief die KI für dieselben Artikel erneut auf.

/** Fehlt dem Artikel JETZT (frisch aus der DB, nicht aus einer alten Liste) noch das Embedding? */
export function productEmbeddingMissing(productId: string): boolean {
  const r = query('SELECT image_embedding FROM products WHERE id = ?', [productId])[0];
  if (!r) return false;                                   // Artikel weg → nichts zu tun
  return !embeddingTextValid(r.image_embedding);
}

/**
 * v0.8.116 — ein gespeichertes Embedding ist gültig, wenn es sich als nicht-leere Zahlenliste lesen lässt — dieselbe
 * Regel wie beim Laden der Artikel (`imageEmbedding`). Fehlend, leer oder unlesbar = neu berechnen; ein gültiges
 * wird nie angefasst.
 */
/** v0.8.116 — die Artikel mit einem Hauptfoto im Bildspeicher (nur am Primary; der PC2 hat keine Datenbank → leer). */
export function productIdsWithStorePhoto(): Set<string> {
  if (readsFromPrimary()) return new Set<string>();
  try {
    return new Set(query("SELECT DISTINCT entity_id AS id FROM media_links WHERE entity_type = 'product' AND is_primary = 1 AND deleted_at IS NULL").map((r) => String(r.id)));
  } catch { return new Set<string>(); }
}

export function embeddingTextValid(v: unknown): boolean {
  // AI-OPT Phase 2 — dieselbe Regel für beide Speicherformate (Float16-BLOB, JSON-Text): `embedding-codec`.
  return embeddingStoredValid(v);
}

/** In dieser Sitzung genau EIN Rechenweg je Artikel (dieselbe Menge wie Anlegen/Wiederherstellen). */
export function claimEmbeddingCompute(productId: string): boolean {
  if (embeddingInFlight.has(productId)) return false;
  embeddingInFlight.add(productId);
  return true;
}
export function releaseEmbeddingCompute(productId: string): void {
  embeddingInFlight.delete(productId);
}

/**
 * Ein berechnetes Embedding dauerhaft speichern — nur, wenn es noch fehlt (ein anderer Weg kann es inzwischen
 * gespeichert haben; dann bleibt dessen Wert und es entsteht kein zweiter Eintrag). Changelog und Audit tragen
 * dabei keinen Vektor (SYNC-SLIM). true = gespeichert.
 */
export function persistProductEmbedding(productId: string, description: string, embedding: number[], aiKey?: string): boolean {
  if (!Array.isArray(embedding) || embedding.length === 0) return false;
  if (!productEmbeddingMissing(productId)) return false;
  // AI-OPT 1c — der Schlüssel (Fotoinhalt + Modell + Auftrag) reist mit; ohne ihn bleibt das Feld leer (nie wiederverwendet).
  getDatabase().run('UPDATE products SET image_hash = ?, image_description = ?, image_embedding = ? WHERE id = ?',
    [aiKey ?? null, description, encodeEmbedding(embedding), productId]);
  saveDatabase();
  trackUpdate('products', productId, { imageDescription: description, imageEmbedding: embedding });
  return true;
}
// MEDIA-04A-3B2C2 — retain the frozen edit batch id per product so a retry
// reuses the SAME durable batch (no duplicate links/changelog/audit).
const retryEditBatches = new Map<string, string>();
// v0.8.91 — die beim Bildweg schon vergebene SKU („Find Next SKU"): eine Wiederholung DERSELBEN Bearbeitung nimmt sie
// wieder, statt eine zweite Nummer zu ziehen (wie `retrySku` beim Anlegen).
const retryEditSkus = new Map<string, string>();
/**
 * ARTIKELVARIANTEN — die Galerie, auf der eine Bildbearbeitung beruht, ist nicht mehr die gespeicherte (z. B. hat
 * „Merge photos" am PC2 inzwischen ein gemeinsames Bild verknüpft, oder das Handy hat ein Foto hinzugefügt). Nichts
 * wurde gespeichert; die Maske lädt Artikel und Galerie neu. Ohne diese Prüfung hätte der Abgleich das neue Bild als
 * „vom Benutzer entfernt" gewertet und seinen Verweis gelöst.
 */
export const MEDIA_EDIT_GALLERY_BASELINE_CHANGED = 'MEDIA_EDIT_GALLERY_BASELINE_CHANGED';

/**
 * Der bestehende Umzug einer Altgalerie (`products.images`, eingebettete Bilder) in den Bildspeicher — derselbe Dienst,
 * den „Fotos bearbeiten" und die Speicherwartung benutzen: ALLE Bilder in Reihenfolge importieren, das genaue Manifest
 * prüfen, erst dann die Altspalte durabel leeren. Scheitert etwas, bleibt die Altspalte unberührt (der Dienst legt dann
 * keine Verknüpfung an). Idempotent: ein schon umgezogener Artikel ist ein No-op. Läuft im Schreibplatz des Aufrufers.
 */
export async function cutoverLegacyGallery(
  productId: string,
  scope: { tenantId: string; branchId: string; role?: string },
  orchestrator?: Awaited<ReturnType<typeof getStockMediaOrchestrator>>,
): Promise<{ action: string; imported: number }> {
  const cutoverDb = () => getDatabase() as unknown as { run(sql: string, params?: unknown[]): void; exec(sql: string, params?: unknown[]): Array<{ columns: string[]; values: unknown[][] }> };
  const cutover = new ProductMediaCutoverService({
    dbProvider: cutoverDb,
    orchestrator: orchestrator ?? await getStockMediaOrchestrator(),
    // ALTFOTO-UMSTELLUNG — das Leeren wird erfasst (Echo-Schutz wie new-item-media.ts); ein fertiger Job einer
    // früheren Größenklasse wird nur mit geprüfter Datei übernommen.
    commitLegacyCleared: async (pid: string) => { getDatabase().run(`UPDATE products SET images = '[]' WHERE id = ?`, [pid]); trackUpdate('products', pid, { images: [] }); await durableCheckpoint(); },
    verifyStoredMedia: async (ref) => { await new TauriMediaGateway().readVerifiedMedia({ tenantScope: scope.tenantId, hash: ref.hash, extension: ref.extension }); },
    tenantId: scope.tenantId, branchId: scope.branchId, role: scope.role ?? 'stock_image',
  });
  return cutover.ensureProductMediaCutover(productId);
}

export type EditProductResult =
  | { status: 'edited'; batchId: string }
  | { status: 'edit_incomplete'; errorCode: string; batchId?: string }
  | { status: 'edit_conflict'; errorCode: string }
  | { status: 'blocked'; errorCode: string; message?: string }
  /** Legacy product cut over durably — the UI must reload + retry the edit. */
  | { status: 'cutover_reload' };

/**
 * The whitelisted product columns a ProductDetail edit may change, mapped to
 * their `{ col, baseline, target }` diff shape. Shared by BOTH the media edit
 * path (editProductWithMedia) and the text-only path (editProductTextDurably)
 * so the two diff identically. `images` is deliberately NOT here — the gallery
 * is owned by the durable media system, never by a product-column write.
 */
const MOBILE_PRICE_NOT_ELIGIBLE = 'MOBILE_PRICE_NOT_ELIGIBLE';
const PRICE_LOCK_MESSAGE = 'This price cannot be changed here: the item is linked to a sale, offer, order, consignment, agent transfer, production, repair or return. '
  + 'A purchase price is corrected under Purchase → Edit. Nothing was changed.';

export function buildProductEditColumns(
  cur: Record<string, unknown> | undefined,
  data: Partial<Product>,
): Array<{ col: string; baseline: string | number | null; target: string | number | null }> {
  const cols: Array<{ col: string; baseline: string | number | null; target: string | number | null }> = [];
  // F9 — `quantity`, `stock_status` und `source_type` stehen bewusst NICHT hier: sie folgen aus den Vorgängen
  // (s. lifecycle-fields.ts). Keine Bearbeitung — Primary, PC2, Handy — kann sie über diese Spalten schreiben.
  const map: Record<string, string> = {
    categoryId: 'category_id', brand: 'brand', name: 'name', sku: 'sku', condition: 'condition',
    storageLocation: 'storage_location', purchaseDate: 'purchase_date', purchasePrice: 'purchase_price',
    plannedSalePrice: 'planned_sale_price', minSalePrice: 'min_sale_price', maxSalePrice: 'max_sale_price',
    taxScheme: 'tax_scheme', expectedMargin: 'expected_margin',
    supplierName: 'supplier_name', purchaseSource: 'purchase_source', paidFrom: 'paid_from', notes: 'notes',
  };
  const dd = { ...(data as Record<string, unknown>) };
  // Die erwartete Marge folgt dem Verkaufspreis, wie in der Maske am Primary. PC2 und Handy schicken sie nicht mit.
  if ('plannedSalePrice' in dd && !('expectedMargin' in dd)) {
    const vk = dd.plannedSalePrice as number | null | undefined;
    dd.expectedMargin = vk ? vk - Number(dd.purchasePrice ?? cur?.purchase_price ?? 0) : null;
  }
  for (const [k, c] of Object.entries(map)) {
    if (!(k in dd)) continue;
    const target = (dd[k] ?? null) as string | number | null;
    cols.push({ col: c, baseline: (cur?.[c] ?? null) as string | number | null, target });
  }
  if (data.scopeOfDelivery !== undefined) cols.push({ col: 'scope_of_delivery', baseline: (cur?.scope_of_delivery ?? null) as string, target: JSON.stringify(data.scopeOfDelivery || []) });
  if (data.attributes !== undefined) cols.push({ col: 'attributes', baseline: (cur?.attributes ?? null) as string, target: JSON.stringify(data.attributes || {}) });
  const aiCorr = (dd.aiCorrections ?? undefined) as string | undefined;
  if (aiCorr !== undefined) cols.push({ col: 'ai_corrections', baseline: (cur?.ai_corrections ?? null) as string, target: aiCorr });
  return cols;
}

/**
 * MEDIA-04A-3B2B-R3 — trigger startup media recovery (idempotent, once per DB
 * epoch). Called fire-and-forget after DB init / reload. Any create-batch left
 * half-published is completed here; products that thereby become complete are
 * fed to the embedding guard exactly once.
 *
 * Fail-safe: never throws, never blocks the app. The resolver keeps showing a
 * `pending` skeleton (never a partial gallery) until a pass succeeds.
 */
// ── MEDIA-04A-3B2C3 — safe AI-identifier image input ────────────────────────
export type AiImageInputResult =
  | { ok: true; dataUrl: string; source: AiImageSource }
  | { ok: false; error: string; blocking: boolean };

async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(h)).map((x) => x.toString(16).padStart(2, '0')).join('');
}
function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Resolve the safe AI-identifier image input for a call site (3B2C3):
 *   • a fresh `data:` URL   → ephemeral_new (frozen by content hash, never
 *     persisted, never a blob: URL);
 *   • a blob: URL / no URL for an EXISTING product → durable_primary read
 *     scope-exact + verified through the resolver (active primary, master
 *     raster, hash integrity) — never products.images, never a thumbnail.
 * Fail-closed: `blocking:true` means DO NOT call the provider (object URL,
 * pending/conflict/integrity, unsupported MIME); `blocking:false` means "no
 * usable image" so the caller may still run a text-only identification.
 * In-memory only — no temp file, no base64 in SQLite, no image-content logging.
 */
export async function resolveAiImageInput(productId: string | undefined, formImage0: string | undefined): Promise<AiImageInputResult> {
  try {
    // A freshly picked, not-yet-persisted image: fully validate it (syntax,
    // base64 decode, MIME↔magic-byte match, byte + pixel bounds, no SVG/active
    // content) and freeze the hash from the DECODED bytes.
    if (formImage0 && formImage0.startsWith('data:')) {
      const val = await validateEphemeralImage(formImage0, `ai:${productId ?? 'new'}`, { decodeBase64: decodeBase64ToBytes, hashBytes: sha256HexOfBytes });
      return val.ok ? { ok: true, dataUrl: formImage0, source: val.source } : { ok: false, error: val.error, blocking: val.error !== 'MEDIA_AI_NO_IMAGE' };
    }
    // An existing product's verified active primary (blob: display URL or none).
    if (!productId) return { ok: false, error: 'MEDIA_AI_NO_IMAGE', blocking: false };
    let branchId: string; try { branchId = currentBranchId(); } catch { branchId = ''; }
    const tRows = branchId ? query('SELECT tenant_id FROM branches WHERE id = ?', [branchId]) : [];
    const tenantId = tRows.length > 0 ? (tRows[0].tenant_id as string | null) : null;
    if (!branchId || !tenantId) return { ok: false, error: 'MEDIA_AI_SCOPE_REQUIRED', blocking: true };
    const resolver = new ProductMediaResolver({ dbProvider: () => getDatabase() as never, gateway: new TauriMediaGateway(), tenantId, branchId });
    const resolution = await resolver.resolvePrimaryProductMedia(productId);
    const items = resolution.kind === 'media' ? resolution.items.map((i) => ({ mediaId: i.mediaId, mimeType: i.mimeType, sortOrder: i.sortOrder, isPrimary: i.isPrimary })) : [];
    const primRes = resolution.kind === 'media' ? { kind: 'media' as const, items } : { kind: resolution.kind } as { kind: 'legacy' | 'none' | 'pending' | 'conflict' | 'integrity_error' | 'legacy_format_error' };
    const sel = selectDurablePrimary({ tenantId, branchId, productId }, primRes);
    if (!sel.ok) {
      const nonBlocking = sel.error === 'MEDIA_AI_NO_PRIMARY' || sel.error === 'MEDIA_AI_NOT_MIGRATED';
      // If the display URL was an object URL we STILL never fall back to it.
      void isObjectUrl;
      return { ok: false, error: sel.error, blocking: !nonBlocking };
    }
    // Build the provider data: URL from the VERIFIED primary bytes, in memory.
    const prim = resolution.kind === 'media' ? resolution.items.find((i) => i.isPrimary && i.sortOrder === 0) : undefined;
    if (!prim) return { ok: false, error: 'MEDIA_AI_NO_PRIMARY', blocking: false };
    // Final content-shape check on the VERIFIED primary bytes (main raster, not
    // a thumbnail) before building the provider data: URL from those bytes.
    const dv = validateDurableBytes(prim.bytes, prim.mimeType);
    if (!dv.ok) return { ok: false, error: dv.error, blocking: true };
    let bin = ''; for (let i = 0; i < prim.bytes.length; i++) bin += String.fromCharCode(prim.bytes[i]);
    const dataUrl = `data:${prim.mimeType};base64,${btoa(bin)}`;
    return { ok: true, dataUrl, source: sel.source };
  } catch (e) {
    return { ok: false, error: (e as { message?: string })?.message ?? 'MEDIA_AI_INPUT_FAILED', blocking: true };
  }
}

export async function triggerStartupMediaRecovery(): Promise<void> {
  try {
    const { currentDbEpoch } = await import('@/core/db/database');
    const orch = await getStockMediaOrchestrator();
    await runStartupMediaRecovery({
      currentEpoch: () => currentDbEpoch(),
      recover: () => orch.recoverPendingStockMedia(),
      onCompletedProducts: (scopes) => {
        useProductStore.getState().loadProducts();
        for (const s of scopes) void embedRecoveredProduct(s);
      },
      log: (m, e) => console.warn('[media] ' + m, e),
    });
  } catch (e) {
    console.warn('[media] startup recovery trigger failed', e);
  }
  // PERFORMANCE C1 — erledigte Foto-Aufträge nach dem Aufbewahrungsvertrag aufräumen (nur Primary, nach dem Wiederanlauf,
  // höchstens ein Stapel je Start). Fehler sind still: der nächste Start versucht es wieder; nichts Fachliches hängt daran.
  void pruneIngestJobsOnStartup();
  // Durable, scope-exact reconciliation (3B2B-R4). Runs on EVERY init/reload,
  // even when the once-per-epoch recovery above was skipped: it catches
  // products whose batch completed in a prior session (recovery ran before the
  // store hook existed) or that crashed after media-ready but before embedding.
  // The embedding guard makes it at-most-once per product, so re-running is safe.
  void reconcileMediaEmbeddings();
}

/** PERFORMANCE C1 — siehe core/media/ingest-job-retention.ts. Gibt die Zahl gelöschter Aufträge zurück. */
// Die Start-Wartung läuft je Programmstart mehrfach (Datenbank geöffnet, Anmeldung): bereinigt wird nur beim ersten
// Mal — höchstens EIN Stapel (500) je Start.
let ingestPruneStarted = false;
export async function pruneIngestJobsOnStartup(now: Date = new Date()): Promise<number> {
  if (ingestPruneStarted) return 0;
  ingestPruneStarted = true;
  try {
    const { isClientMode } = await import('@/core/bridge/client-mode');
    if (isClientMode()) return 0;
    const r = await import('@/core/media/ingest-job-retention');
    if (r.countPrunableIngestJobs(getDatabase() as never, now) === 0) return 0;
    return await runOnPrimary(() => r.pruneFinishedIngestJobs(getDatabase() as never, now), () => {});
  } catch (e) {
    console.warn('[media] ingest job retention skipped', e);
    return 0;
  }
}

/**
 * MEDIA-04A-3B2B-R4 — start the embedding for every product with a complete,
 * cutover-visible media gallery that still has no `image_embedding`. Read-only
 * DB scan; each candidate goes through the existing at-most-once embedding guard
 * (durable marker + in-flight set). Never throws.
 */
export async function reconcileMediaEmbeddings(): Promise<void> {
  try {
    if (!isAiConfigured()) return;
    const scopes = findProductsNeedingEmbedding(getDatabase() as unknown as { exec: (s: string, p?: unknown[]) => Array<{ columns: string[]; values: unknown[][] }> });
    for (const s of scopes) void embedRecoveredProduct(s);
  } catch (e) {
    console.warn('[media] embedding reconciliation failed', e);
  }
}

/**
 * Best-effort AI embedding for a product whose batch completed only at startup
 * recovery (its base64 was never persisted — no base64 in SQLite by design).
 * Reads the primary rendition back from the media store, then runs the EXISTING
 * embedding guard: fires at most once (durable `image_embedding` marker +
 * in-flight set). This is the honest bound — at-most-once per product; no
 * stronger exactly-once claim across a mid-compute crash.
 */
/**
 * AI-OPT 2 — das Hauptfoto eines Artikels aus dem Bildspeicher als Data-URL (für KI-Vergleiche, die zwei Fotos
 * brauchen). Ohne Foto im Bildspeicher: das erste Altbild aus `products.images`, sonst null. Nur lesen.
 */
export async function loadPrimaryPhotoDataUrl(productId: string, scope?: { tenantId: string; branchId: string; role?: string }): Promise<string | null> {
  let sc = scope;
  if (!sc) { try { const { currentMediaScope } = await import('@/core/storage/legacy-media-wiring'); sc = currentMediaScope(); } catch { sc = undefined; } }
  if (sc) {
    const rows = query(
      `SELECT g.stored_blob_hash AS hash, g.extension AS ext, g.mime_type AS mime
         FROM media_links l
         JOIN media_objects o ON o.tenant_id = l.tenant_id AND o.media_id = l.media_id AND o.deleted_at IS NULL
         JOIN media_blobs b ON b.tenant_id = o.tenant_id AND b.blob_id = o.master_blob_id AND b.blob_status = 'present'
         JOIN media_blob_generations g ON g.tenant_id = b.tenant_id AND g.blob_id = b.blob_id AND g.generation_no = b.current_generation_no
        WHERE l.tenant_id = ? AND l.branch_id = ? AND l.entity_type = 'product' AND l.entity_id = ?
          AND l.media_role = ? AND l.is_primary = 1 AND l.deleted_at IS NULL LIMIT 1`,
      [sc.tenantId, sc.branchId, productId, sc.role ?? 'stock_image'],
    );
    if (rows.length > 0) {
      const read = await new TauriMediaGateway().readVerifiedMedia({ tenantScope: sc.tenantId, hash: String(rows[0].hash), extension: String(rows[0].ext) });
      let bin = '';
      for (let i = 0; i < read.bytes.length; i++) bin += String.fromCharCode(read.bytes[i]);
      return `data:${String(rows[0].mime)};base64,${btoa(bin)}`;
    }
  }
  const alt = query('SELECT images FROM products WHERE id = ?', [productId]);
  try { const imgs = JSON.parse(String(alt[0]?.images ?? '[]')) as string[]; return imgs[0] || null; } catch { return null; }
}

async function embedRecoveredProduct(scope: CompletedProductScope): Promise<void> {
  try {
    if (!isAiConfigured()) return;
    const pid = scope.productId;
    const already = query('SELECT image_embedding FROM products WHERE id = ?', [pid]);
    const embVal = already.length > 0 ? already[0].image_embedding : null;
    if (!shouldStartEmbedding({ configured: true, hasImage: true, alreadyComputed: embeddingStoredValid(embVal), inFlight: embeddingInFlight.has(pid) })) return;
    // Resolve the primary rendition (hash + mime + extension) from the DB.
    const rows = query(
      `SELECT g.stored_blob_hash AS hash, g.extension AS ext, g.mime_type AS mime
         FROM media_links l
         JOIN media_objects o ON o.tenant_id = l.tenant_id AND o.media_id = l.media_id AND o.deleted_at IS NULL
         JOIN media_blobs b ON b.tenant_id = o.tenant_id AND b.blob_id = o.master_blob_id AND b.blob_status = 'present'
         JOIN media_blob_generations g ON g.tenant_id = b.tenant_id AND g.blob_id = b.blob_id AND g.generation_no = b.current_generation_no
        WHERE l.tenant_id = ? AND l.branch_id = ? AND l.entity_type = 'product' AND l.entity_id = ?
          AND l.media_role = ? AND l.is_primary = 1 AND l.deleted_at IS NULL LIMIT 1`,
      [scope.tenantId, scope.branchId, pid, scope.role],
    );
    if (rows.length === 0) return;
    const hash = String(rows[0].hash); const ext = String(rows[0].ext); const mime = String(rows[0].mime);
    embeddingInFlight.add(pid);
    try {
      const read = await new TauriMediaGateway().readVerifiedMedia({ tenantScope: scope.tenantId, hash, extension: ext });
      let bin = '';
      for (let i = 0; i < read.bytes.length; i++) bin += String.fromCharCode(read.bytes[i]);
      const dataUrl = `data:${mime};base64,${btoa(bin)}`;
      const r = await embedPhoto(dataUrl, { productId: pid });
      const { description, embedding } = r;
      getDatabase().run('UPDATE products SET image_hash = ?, image_description = ?, image_embedding = ? WHERE id = ?', [r.aiKey, description, encodeEmbedding(embedding), pid]);
      saveDatabase();
      trackUpdate('products', pid, { imageDescription: description, imageEmbedding: embedding });
      useProductStore.getState().loadProducts();
    } finally {
      embeddingInFlight.delete(pid);
    }
  } catch (e) {
    console.warn('[media] recovered-product embedding failed', e);
  }
}

/**
 * Liefert pro productId die Liste der verknuepften Record-Typen (nur die mit
 * count > 0). Leeres Array = nirgends referenziert = loeschbar. Labels werden
 * dedupliziert (z.B. production_inputs + production_outputs → 1x "Production").
 * Batched (100er) damit der IN(...)-Query bei vielen IDs nicht zu lang wird.
 *
 * F9 — `strict` für alles, was danach löscht oder zusammenführt: eine gescheiterte Abfrage ist dort nie
 * „unverknüpft", sondern bricht ab (`PRODUCT_LINKS_UNKNOWN`). Die Anzeigen bleiben nachsichtig.
 */
function queryProductLinks(ids: string[], strict = false): Map<string, ProductLink[]> {
  const result = new Map<string, ProductLink[]>();
  if (ids.length === 0) return result;
  const cols = PRODUCT_LINK_TABLES
    .map((t, i) => `(SELECT COUNT(*) FROM ${t.table} WHERE product_id = products.id) AS c${i}`)
    .join(', ');
  const BATCH = 100;
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    const placeholders = slice.map(() => '?').join(', ');
    const sql = `SELECT id, ${cols} FROM products WHERE id IN (${placeholders})`;
    try {
      const rows = query(sql, slice);
      for (const r of rows) {
        const rec = r as Record<string, unknown>;
        const links: ProductLink[] = [];
        PRODUCT_LINK_TABLES.forEach((t, idx) => {
          const n = Number(rec[`c${idx}`] || 0);
          if (n <= 0) return;
          const existing = links.find(l => l.label === t.label);
          if (existing) existing.count += n;
          else links.push({ label: t.label, count: n });
        });
        result.set(r.id as string, links);
      }
    } catch (err) {
      console.warn('[queryProductLinks] batch query failed:', err);
      if (strict) {
        throw Object.assign(new Error(`The linked records (invoices, purchases, lots, consignments …) could not be checked (${err instanceof Error ? err.message : String(err)}) — nothing was changed.`),
          { code: 'PRODUCT_LINKS_UNKNOWN' });
      }
    }
  }
  return result;
}

/**
 * CENTRAL-C3C — wer diese Aktion ruft, und ob er die Schreibreihenfolge schon haelt.
 *
 * Nur der Fernauftrag setzt das: er laeuft bereits im exklusiven Platz, und wuerde sich sonst
 * hinter sich selbst anstellen. Ein Klick am Fenster, der Mobile-Drain und die Automatik lassen
 * es weg und stellen sich normal an — deshalb ist es ein Parameter und kein Zustandsflag.
 */
export interface WriteContext {
  alreadySerialised?: boolean;
}

interface ProductStore {
  products: Product[];
  /**
   * ARTIKELVARIANTEN — Modell-Zuordnungen der Filiale: productId → modelKey (`product_models`, nur am Primary gespeichert;
   * PC2 bekommt sie mit `store.products.get`). Ein Artikel ohne Eintrag gehört zu keinem Modell.
   */
  productModels: Record<string, string>;
  /** Nur AKTIVE Kategorien — das ist die Auswahl fuer Anlegen und Bearbeiten. */
  categories: Category[];
  /**
   * ALLE bekannten Kategorien, auch deaktivierte — die Definitionen, mit denen ein
   * BESTEHENDES Produkt ausgelegt wird. Eine Kategorie zu deaktivieren heisst "nicht mehr
   * fuer Neuanlagen anbieten", nicht "es hat sie nie gegeben": die Artikel behalten ihre
   * `categoryId`, und ihre Attribute bleiben fachliche Daten. Ausschliesslich fuer
   * Auslegung und Suche — nie fuer eine Auswahlliste.
   */
  categorySchema: Category[];
  /** COLLECTIONS-S3 — nur auf PC2, aus `store.products.get`: je Artikel der Verweis auf sein Kartenbild. */
  cardThumbs?: Record<string, import('@/core/media/card-thumbs').CardThumbRef>;
  /** Gesetzt, wenn der Primary die Verweise liefert; fehlt er (älterer Primary), gilt der alte Weg. */
  cardThumbsVersion?: number;
  loading: boolean;
  searchQuery: string;
  filterCategory: string;
  filterStatus: StockStatus | '';
  setSearchQuery: (q: string) => void;
  setFilterCategory: (c: string) => void;
  setFilterStatus: (s: StockStatus | '') => void;
  loadCategories: () => void;
  loadProducts: () => void;
  getProduct: (id: string) => Product | undefined;
  getCategory: (id: string) => Category | undefined;
  /** Die Definition zu einer Kategorie-Id — auch wenn sie deaktiviert ist. */
  getCategorySchema: (id: string) => Category | undefined;
  createProduct: (data: Partial<Product>) => Product;
  /**
   * MEDIA-04A-3B2B — create a new product whose photos live in the durable
   * media system, not in `products.images`. Strict order: product row
   * (images='[]') → durable save → ordered media append → success only when all
   * media is durable. Retry with the returned productId reuses the same product
   * (no duplicate). Used by the Collection create flow; every other caller keeps
   * the synchronous `createProduct`.
   */
  createProductWithMedia: (data: Partial<Product>, retryProductId?: string, receiptIntent?: MobileUploadReceiptIntent, source?: MediaSource, ctx?: WriteContext) => Promise<ProductCreateResult>;
  editProductWithMedia: (
    id: string,
    data: Partial<Product>,
    editImages: { srcs: string[]; resolved: Array<{ url: string; mediaId: string }>; status: ResolverStatus },
    retryEditId?: string,
    ctx?: WriteContext,
    /**
     * CENTRAL-C3C — dieselbe Preissperre, die der text-only Weg schon kennt. Der Desktop laesst sie
     * weg (ein Mensch am Primary aendert Preise bewusst); ein FERNAUFTRAG setzt sie, sonst waere
     * „ein Bild mitschicken" der Weg, an der Sperre vorbeizukommen.
     */
    opts?: { priceEligibilityRequired?: boolean; editReason?: string; assignSku?: boolean },
  ) => Promise<EditProductResult>;
  /**
   * MEDIA-EDIT-PRESERVE — durable PRODUCT-TEXT-ONLY edit that NEVER touches the
   * media gallery. Used by a ProductDetail save where the user changed no image
   * (media not dirty). It updates only the whitelisted product columns + sync +
   * audit in one atomic tx; `media_links` is never read or written, so a mobile
   * product's photo (which lives only in the gallery, `products.images='[]'`)
   * cannot be lost by a pure text save. The gallery reconciliation lives ONLY in
   * editProductWithMedia and runs ONLY when the user actually edited images.
   */
  /** v0.8.91 — `assignSku`: „Find Next SKU" — ein Artikel OHNE SKU bekommt beim Speichern die nächste aus dem Zähler. */
  editProductTextDurably: (id: string, data: Partial<Product>, opts?: { priceEligibilityRequired?: boolean; editReason?: string; assignSku?: boolean }, ctx?: WriteContext) => Promise<EditProductResult>;
  updateProduct: (id: string, data: Partial<Product>) => void;
  deleteProduct: (id: string) => void;
  createCategory: (data: Partial<Category>) => Category;
  updateCategory: (id: string, data: Partial<Category>) => void;
  /**
   * CENTRAL-UI-PARITY R4A — die Losezahlen kommen als PARAMETER herein.
   *
   * Vorher holte sich der Getter sie selbst aus der Datenbank; auf einem Rechner ohne Datenbank
   * warf das mitten im Zeichnen der Uebersicht. Wer die Zahlen hat, reicht sie durch — am
   * Primary wie aus der Ferne dieselbe Rechnung.
   */
  getStockValue: (agg?: Map<string, LotAggregate>) => { purchaseTotal: number; saleTotal: number; count: number };
  getStockByCategory: (agg?: Map<string, LotAggregate>) => { categoryId: string; name: string; color: string; count: number; value: number }[];
  // Plan §Product: SKU-Kollisions-Check. Nimmt einen Prefix ("RLX-SUB") und findet nächste freie Nummer.
  // Gibt vollen SKU zurück, z.B. "RLX-SUB-042". Vermeidet Duplikate über alle Produkte (auch sold).
  nextAvailableSku: (prefix: string) => string;
  /**
   * SKU-UNIFY — the number a create WOULD get, for showing in a form. Read-only: looking at it
   * costs nothing, and cancelling the dialog leaves the counter untouched. It can go stale, so it
   * must never be the value that gets persisted — see `allocateSkuOnCreate`.
   */
  peekSku: (seed: string) => string;
  /**
   * SKU-UNIFY — the number a create actually PERSISTS. Claims durably from the same counter the
   * mobile drain uses, so the two surfaces share one sequence. A SKU the operator typed is
   * returned untouched and claims nothing.
   */
  allocateSkuOnCreate: (current: unknown, brand?: string, categoryId?: string) => string;
  skuExists: (sku: string) => boolean;
  /** True wenn sku bereits in einem anderen Produkt (ungleich excludeId) existiert. Case-insensitiv, getrimmt. */
  isSkuTaken: (sku: string, excludeProductId?: string) => boolean;
  /**
   * Findet wahrscheinliche Duplikate zu einem geplanten neuen Produkt.
   * Score-basiert: SKU/Serial-Treffer ≥100 (sicher), Brand+Name+Ref ≥60 (wahrscheinlich),
   * Brand-only / Gold-Gewicht-Match ≥40 (ähnlich). Werte <40 werden gefiltert.
   * Sortiert absteigend nach Score, max 5 Treffer.
   */
  findPossibleDuplicates: (
    candidate: Partial<Product>,
    excludeProductId?: string,
    options?: { mode?: 'all' | 'image-only'; forCreate?: boolean },
  ) => Array<{ product: Product; score: number; reasons: string[]; matchClass: 'STRONG' | 'POSSIBLE'; hard: boolean }>;
  /**
   * Plan §Sync-Duplicate: vereinigt zwei Produkte. Übernimmt qty von Source ins
   * Target, kopiert Source-Bild falls Target noch keins hat, löscht Source.
   * Wird vom SyncDuplicateGuard aufgerufen, wenn der User ein phone-uploaded
   * Item als Duplikat bestätigt — statt Neu-Anlage wird die Menge addiert.
   */
  mergeIntoExisting: (sourceProductId: string, targetProductId: string) => void;
  /** F9 — „Zusammenführen" am Primary: exklusiv, EINE Transaktion (ganz oder gar nicht), erst danach durabel. */
  mergeIntoExistingOnPrimary: (sourceProductId: string, targetProductId: string) => Promise<void>;
  /**
   * Plan §Duplicate-Groups: Liefert pro productId die Summe aller verknüpften
   * Datensätze (invoice_lines + consignments + agent_transfers + repairs +
   * sales_return_lines + orders). Nutzt 1 SQL-Query mit Subqueries für N IDs.
   * Wird vom Cluster-Algorithmus für die Master-Selection genutzt: Produkte mit
   * linked records gewinnen +1000 Punkte (siehe spec).
   */
  getLinkedRecordCounts: (productIds?: string[]) => Map<string, number>;
  /**
   * Liefert pro productId die verknuepften Record-Typen (label + count), nur
   * die mit count > 0. Leeres Array = loeschbar. Genutzt von der Collection-
   * Loeschfunktion: linked Produkte werden mit Hinweis blockiert, saubere
   * Produkte (leeres Array) sind nach Bestaetigung loeschbar.
   */
  getProductLinks: (productIds?: string[]) => Map<string, ProductLink[]>;
  /**
   * Bulk-Loeschung. Re-prueft jede ID gegen ALLE Link-Tabellen; verknuepfte
   * werden uebersprungen (blocked), nur saubere geloescht. Gibt deleted-IDs +
   * blocked-Liste (mit Grund) zurueck. Speichert + reloaded nur wenn etwas
   * geloescht wurde.
   */
  deleteProducts: (ids: string[]) => { deleted: string[]; blocked: { id: string; reason: string }[] };
}

function rowToCategory(row: Record<string, unknown>): Category {
  return {
    id: row.id as string,
    name: row.name as string,
    icon: (row.icon as string) || 'Package',
    color: (row.color as string) || '#0F0F10',
    attributes: JSON.parse((row.attributes as string) || '[]'),
    scopeOptions: JSON.parse((row.scope_options as string) || '[]'),
    conditionOptions: JSON.parse((row.condition_options as string) || '[]'),
    active: row.active === 1,
    sortOrder: (row.sort_order as number) || 0,
    createdAt: row.created_at as string,
  };
}

// 2026-05-18 — AI-Learning: liefert die letzten N user-Korrekturen +
// Bestaetigungen pro Brand/Kategorie als Few-Shot-Text fuer den naechsten
// Identify. Wird von SyncDuplicateGuard.runAutoIdentify und NewProductModal
// aufgerufen.
//
// Format:
//   NEGATIVE Examples (Corrections): "AI said X, user corrected to Y"
//   POSITIVE Examples (Confirmations): "Confirmed by user: Brand+Name+Ref=Z"
export function getRecentCorrectionsAsPrompt(brand?: string, categoryId?: string, limit = 5): string {
  const sections: string[] = [];

  // Negative Examples
  try {
    const rows = query(
      `SELECT brand, name, sku, ai_corrections
         FROM products
        WHERE ai_corrections IS NOT NULL
          AND TRIM(ai_corrections) != ''
          AND TRIM(ai_corrections) != '[]'
          AND (
            ? = '' OR brand = ?
            OR ? = '' OR category_id = ?
          )
        ORDER BY updated_at DESC
        LIMIT ?`,
      [brand || '', brand || '', categoryId || '', categoryId || '', limit]
    );
    const lines: string[] = [];
    for (const r of rows) {
      try {
        const corrections = JSON.parse(r.ai_corrections as string) as Array<{ field: string; aiSaid: unknown; userChanged: unknown }>;
        if (!Array.isArray(corrections) || corrections.length === 0) continue;
        const itemLabel = productDisplayName(r) || '(item)';
        for (const c of corrections) {
          const aiVal = c.aiSaid === null || c.aiSaid === undefined ? '(empty)' : String(c.aiSaid);
          const userVal = c.userChanged === null || c.userChanged === undefined ? '(empty)' : String(c.userChanged);
          lines.push(`  - "${itemLabel}" — AI said ${c.field}=${aiVal}, user corrected to ${c.field}=${userVal}`);
        }
      } catch { /* */ }
    }
    if (lines.length > 0) {
      sections.push(`RECENT USER CORRECTIONS (negative examples — past mistakes; do NOT repeat them):\n${lines.slice(0, 8).join('\n')}`);
    }
  } catch (err) { console.warn('[corrections] failed:', err); }

  // Positive Examples (user-confirmed)
  try {
    const rows = query(
      `SELECT brand, name, sku, attributes
         FROM products
        WHERE ai_confirmed_at IS NOT NULL
          AND TRIM(ai_confirmed_at) != ''
          AND (
            ? = '' OR brand = ?
            OR ? = '' OR category_id = ?
          )
        ORDER BY ai_confirmed_at DESC
        LIMIT ?`,
      [brand || '', brand || '', categoryId || '', categoryId || '', limit]
    );
    const lines: string[] = [];
    for (const r of rows) {
      const refAttr = (() => {
        try {
          const a = JSON.parse((r.attributes as string) || '{}') as Record<string, unknown>;
          return (a.reference_number || a.reference || a.serial_number) as string | undefined;
        } catch { return undefined; }
      })();
      const refLabel = refAttr ? ` ref=${refAttr}` : '';
      lines.push(`  - "${productDisplayName(r)}" CONFIRMED CORRECT by user (sku=${r.sku || '?'}${refLabel})`);
    }
    if (lines.length > 0) {
      sections.push(`CONFIRMED CORRECT IDENTIFICATIONS (positive examples — when you see similar items, use these as known-good references):\n${lines.slice(0, 8).join('\n')}`);
    }
  } catch (err) { console.warn('[confirmations] failed:', err); }

  if (sections.length === 0) return '';
  return `\n\n${sections.join('\n\n')}\n`;
}

/**
 * CENTRAL-UI-PARITY R1 — die gemeinsame Ladefunktion fuer Artikel.
 *
 * Sie fasst KEINEN Zustandsspeicher an: kein `set`, kein `get`, keine Auswahl, kein Filter, kein
 * `currentBranchId()`. Sie bekommt ihren Ausweis als Parameter und gibt reine Daten zurueck.
 * Genau deshalb koennen der Primary und ein zweiter Rechner dieselbe Funktion benutzen, ohne dass
 * das Lesen des einen den Bildschirm des anderen anfasst.
 */
/** PERFORMANCE C3 — die Spalten der Artikelliste: alle außer den reinen KI-Suchdaten (Vektor, Beschreibung). */
export const PRODUCT_LIST_SKIPPED_COLUMNS = ['image_embedding', 'image_description'] as const;
export function productListColumns(): string {
  const cols = query('PRAGMA table_info(products)').map((c) => String(c.name)).filter((c) => !(PRODUCT_LIST_SKIPPED_COLUMNS as readonly string[]).includes(c));
  return cols.length ? cols.map((c) => `"${c}"`).join(', ') : '*';
}

export function loadProductsFor(ctx: BusinessReadContext): { products: Product[]; productModels: Record<string, string> } {
  // BULK METAL V1 — die Bulk-Systemartikel gehören nicht in Collection, Auswahlen, Dubletten, Import oder KI.
  // PERFORMANCE C3 — ohne KI-Vektor und KI-Beschreibung (die Liste liest beide nie; Primary UND PC2 sparen sie).
  // Wer den Vektor braucht: core/ai/product-embeddings.ts. Einzelansichten lesen weiter die ganze Zeile.
  const rows = query(`SELECT ${productListColumns()} FROM products WHERE branch_id = ? AND id NOT LIKE 'bulk-%' ORDER BY updated_at DESC`, [ctx.branchId]);
  // ARTIKELVARIANTEN — die Modell-Zuordnungen kommen mit (ein alter PC2 ignoriert den zusätzlichen Schlüssel).
  return { products: rows.map(rowToProduct), productModels: loadProductModelsFor(ctx.branchId) };
}

/**
 * Dieselbe Regel fuer die Kategorien. Der Unterschied zwischen "Auswahl" (nur aktive) und
 * "Auslegung" (alle bekannten) bleibt, wo er war — er ist eine Aussage der Domaene, keine der
 * Oberflaeche, und wird hier nicht nachgebaut, sondern mitgenommen.
 */
export function loadCategoriesFor(ctx: BusinessReadContext): { categorySchema: Category[]; categories: Category[] } {
  const rows = query('SELECT * FROM categories WHERE branch_id = ? ORDER BY sort_order', [ctx.branchId]);
  const { schema, active } = categorySelection(rows.map(rowToCategory));
  return { categorySchema: schema, categories: active };
}

/**
 * Die Kategorie-Definitionen für Exporte (Collections-, Approval-Excel): ALLE bekannten, auch deaktivierte — so wie
 * die App einen bestehenden Artikel auslegt. Nie als Auswahl verwenden; ohne geladenes Schema die aktive Liste.
 */
export function categoryDefinitionsForExport(): Category[] {
  const { categorySchema, categories } = useProductStore.getState();
  return categorySchema.length > 0 ? categorySchema : categories;
}

function rowToProduct(row: Record<string, unknown>): Product {
  return {
    id: row.id as string,
    categoryId: row.category_id as string,
    brand: row.brand as string,
    name: row.name as string,
    sku: row.sku as string | undefined,
    // F9 — die echte Menge: ein ausverkauftes Stück steht auf 0. Vorher „mindestens 1" — jedes Speichern der
    // Artikelseite schrieb diese 1 zurück und machte ein verkauftes Stück wieder verkaufbar.
    quantity: row.quantity === null || row.quantity === undefined ? 1 : Number(row.quantity),
    condition: (row.condition as string) || '',
    scopeOfDelivery: JSON.parse((row.scope_of_delivery as string) || '[]'),
    storageLocation: row.storage_location as string | undefined,
    purchaseDate: row.purchase_date as string | undefined,
    purchasePrice: row.purchase_price as number,
    purchaseCurrency: (row.purchase_currency as Product['purchaseCurrency']) || 'BHD',
    plannedSalePrice: row.planned_sale_price as number | undefined,
    minSalePrice: row.min_sale_price as number | undefined,
    maxSalePrice: row.max_sale_price as number | undefined,
    lastOfferPrice: row.last_offer_price as number | undefined,
    lastSalePrice: row.last_sale_price as number | undefined,
    stockStatus: (row.stock_status as StockStatus) || 'in_stock',
    taxScheme: (row.tax_scheme as Product['taxScheme']) || 'MARGIN',
    expectedMargin: row.expected_margin as number | undefined,
    daysInStock: row.days_in_stock as number | undefined,
    supplierName: row.supplier_name as string | undefined,
    purchaseSource: row.purchase_source as string | undefined,
    paidFrom: (row.paid_from as 'cash' | 'bank' | null) ?? null,
    sourceType: (row.source_type as 'OWN' | 'CONSIGNMENT' | 'AGENT') || 'OWN',
    // CUSTOM-ORDER Review — die dauerhafte Herkunft aus einer Order (nur lesen; gesetzt im Haus beim Anlegen).
    originType: (row.origin_type as Product['originType']) || undefined,
    originOrderId: (row.origin_order_id as string) || undefined,
    originOrderNumber: (row.origin_order_number as string) || undefined,
    notes: row.notes as string | undefined,
    images: JSON.parse((row.images as string) || '[]'),
    imageHash: (row.image_hash as string) || undefined,
    imageDescription: (row.image_description as string) || undefined,
    // AI-OPT Phase 2 — Float16-BLOB oder (Bestand) JSON-Text; fehlend/beschädigt → undefined.
    imageEmbedding: decodeEmbedding(row.image_embedding) ?? undefined,
    aiIdentifiedSnapshot: (row.ai_identified_snapshot as string) || undefined,
    aiCorrections: (row.ai_corrections as string) || undefined,
    aiConfirmedAt: (row.ai_confirmed_at as string) || undefined,
    attributes: JSON.parse((row.attributes as string) || '{}'),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    createdBy: row.created_by as string | undefined,
  };
}

// 2026-05-18: Lazy-Backfill jetzt direkt auf Embeddings — pHash entfernt.
// Funktion bleibt als Einstiegspunkt damit der Aufrufer (loadProducts) keine
// Aenderung braucht; sie delegiert direkt an backfillEmbeddings.
function backfillImageHashes(products: Product[]): void {
  backfillEmbeddings(products);
}

// Plan §AI-Embedding — Lazy-Backfill (Vision + Embedding API-Calls).
// 1 Item pro Sekunde damit OpenAI-Rate-Limits nicht greifen und der Cashflow
// (~$0.001/Item) für den User transparent bleibt. Nur wenn API-Key gesetzt ist.
let embeddingBackfillRunning = false;
function backfillEmbeddings(products: Product[]): void {
  if (embeddingBackfillRunning) return;
  if (!isAiConfigured()) return;
  // PERFORMANCE C3 — die Liste trägt keinen Vektor mehr: „hat einen gültigen Vektor“ frisch aus der Datenbank.
  const mitVektor = loadProductEmbeddings(undefined, products.filter(p => p.images.length > 0).map(p => p.id));
  const todo = products.filter(p => p.images.length > 0 && !mitVektor.has(p.id));
  if (todo.length === 0) return;
  embeddingBackfillRunning = true;
  let i = 0;
  async function processNext() {
    if (i >= todo.length) {
      try { saveDatabase(); } catch { /* */ }
      embeddingBackfillRunning = false;
      useProductStore.getState().loadProducts();
      return;
    }
    const p = todo[i++];
    // EMBEDDING-BACKFILL — frisch prüfen und den Artikel für diese Sitzung belegen: hat ein anderer Weg
    // (Einstellungs-Knopf, Anlegen, Wiederherstellen) ihn inzwischen gerechnet oder rechnet ihn gerade, kein KI-Aufruf.
    if (!productEmbeddingMissing(p.id) || !claimEmbeddingCompute(p.id)) { setTimeout(processNext, 0); return; }
    try {
      const { description, embedding, aiKey } = await embedPhoto(p.images[0], { productId: p.id });
      try {
        if (persistProductEmbedding(p.id, description, embedding, aiKey)) {
          p.imageDescription = description;
          p.imageEmbedding = embedding;
        }
      } catch (err) { console.warn('[embedding-backfill] persist failed:', err); }
    } catch (err) {
      console.warn('[embedding-backfill] compute failed for', p.id, err);
      // Bei Quota-Fehler oder Netz-Problem stoppen — nicht weiterloopen.
      const msg = err instanceof Error ? err.message : String(err);
      if (/quota|429|401|403/i.test(msg)) {
        console.warn('[embedding-backfill] giving up due to:', msg);
        embeddingBackfillRunning = false;
        return;
      }
    } finally {
      releaseEmbeddingCompute(p.id);
    }
    // 1s Pause zwischen API-Calls.
    setTimeout(processNext, 1000);
  }
  setTimeout(processNext, 500);
}

function parseResults(results: { columns: string[]; values: unknown[][] }[]): Record<string, unknown>[] {
  if (results.length === 0) return [];
  const cols = results[0].columns;
  return results[0].values.map(row => {
    const obj: Record<string, unknown> = {};
    cols.forEach((c, i) => { obj[c] = row[i]; });
    return obj;
  });
}

/**
 * v0.8.91 — „Find Next SKU": nur ein Artikel OHNE SKU bekommt eine (eine vorhandene wird nie ersetzt). Die Prüfungen
 * davor sehen die SKU schon als gesetzt (sie ist eine Druckangabe); vergeben wird sie erst danach.
 */
export const SKU_ALREADY_SET = 'SKU_ALREADY_SET';
export const SKU_NOT_ASSIGNED = 'SKU_NOT_ASSIGNED';
function skuAssignRefusal(cur: Record<string, unknown> | undefined): { status: 'blocked'; errorCode: string; message: string } | null {
  if (cur && !skuIsEmpty(cur.sku)) {
    return { status: 'blocked', errorCode: SKU_ALREADY_SET, message: `This item already has the SKU ${String(cur.sku)} — an existing SKU is never replaced automatically.` };
  }
  return null;
}
/** Die Spalten der Prüfungen, wenn die SKU erst beim Speichern vergeben wird: die SKU zählt schon mit. */
const mitVergebenerSku = (set: ReadonlyArray<readonly [string, unknown]>): Array<readonly [string, unknown]> =>
  [...set.filter(([c]) => c !== 'sku'), ['sku', '(next free number)'] as const];

/** SKU-UNIQUE — eine geänderte SKU, die schon an einem anderen Artikel steht: ein fachliches Nein vor jedem Schreiben. */
function skuEditRefusal(id: string, set: ReadonlyArray<readonly [string, unknown]>): { status: 'blocked'; errorCode: string; message: string } | null {
  const neu = set.find(([c]) => c === 'sku');
  if (!neu || skuChangeTakenBy(query, neu[1], id) === null) return null;
  return { status: 'blocked', errorCode: SKU_TAKEN, message: skuTakenMessage(neu[1]) };
}

export const useProductStore = create<ProductStore>((set, get) => ({
  products: [],
  productModels: {},
  categories: [],
  categorySchema: [],
  loading: false,
  searchQuery: '',
  filterCategory: '',
  filterStatus: '',

  setSearchQuery: (q) => set({ searchQuery: q }),
  setFilterCategory: (c) => set({ filterCategory: c }),
  setFilterStatus: (s) => set({ filterStatus: s }),

  loadCategories: () => {
    if (hydrateFromPrimary('store.products.get', (d) => set(d as never))) return;
    try {
      set(loadCategoriesFor(localReadContext()));
    } catch {
      // Noch nicht angemeldet: die Auslegung ohne Filialfilter, damit die Oberflaeche etwas hat.
      const { schema, active } = categorySelection(
        parseResults(getDatabase().exec('SELECT * FROM categories ORDER BY sort_order')).map(rowToCategory),
      );
      set({ categorySchema: schema, categories: active });
    }
  },

  loadProducts: () => {
    if (hydrateFromPrimary('store.products.get', (d) => set(d as never))) return;
    try {
      const { products, productModels } = loadProductsFor(localReadContext());
      set({ products, productModels, loading: false });
      // Lazy-Backfill für pHash auf bestehende Produkte mit Bild aber ohne Hash.
      // Im Hintergrund, in Batches von 5, damit die Main-Thread nicht stockt.
      backfillImageHashes(products);
    } catch {
      set({ products: [], loading: false });
    }
  },

  getProduct: (id) => get().products.find(p => p.id === id),
  getCategory: (id) => get().categories.find(c => c.id === id),
  getCategorySchema: (id) => get().categorySchema.find(c => c.id === id)
    ?? get().categories.find(c => c.id === id),

  createProduct: (data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const id = uuid();
    const margin = data.plannedSalePrice ? data.plannedSalePrice - (data.purchasePrice || 0) : undefined;

    const product: Product = {
      id,
      categoryId: data.categoryId || '',
      brand: data.brand || '',
      name: data.name || '',
      sku: data.sku,
      quantity: Math.max(1, data.quantity || 1),
      condition: data.condition || '',
      scopeOfDelivery: data.scopeOfDelivery || [],
      storageLocation: data.storageLocation,
      purchaseDate: data.purchaseDate || now.split('T')[0],
      purchasePrice: data.purchasePrice || 0,
      purchaseCurrency: data.purchaseCurrency || 'BHD',
      plannedSalePrice: data.plannedSalePrice,
      minSalePrice: data.minSalePrice,
      maxSalePrice: data.maxSalePrice,
      stockStatus: (data.stockStatus as StockStatus) || 'in_stock',
      taxScheme: data.taxScheme || 'MARGIN',
      expectedMargin: margin,
      daysInStock: 0,
      supplierName: data.supplierName,
      purchaseSource: data.purchaseSource,
      paidFrom: data.paidFrom ?? null,
      sourceType: data.sourceType || 'OWN',
      notes: data.notes,
      images: data.images || [],
      // STONES — die EINE Übernahme der Steinliste für jeden Weg, der hier anlegt: normalisiert,
      // Diamond Weight abgeleitet; eine ungültige Liste wird nie geschrieben.
      attributes: stonesOrThrow(data.categoryId, (data.attributes || {}) as Record<string, unknown>) as Product['attributes'],
      createdAt: now,
      updatedAt: now,
    };

    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }

    // SKU-UNIQUE — gegen die Datenbank, im selben Schritt wie das INSERT (jeder Weg, der hier anlegt).
    assertSkuFree(query, data.sku, null, branchId);
    db.run(
      `INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition, scope_of_delivery,
        storage_location, purchase_date, purchase_price, purchase_currency, planned_sale_price,
        min_sale_price, max_sale_price,
        stock_status, tax_scheme, expected_margin, days_in_stock, supplier_name, purchase_source, paid_from, source_type, notes, images, attributes, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, branchId, product.categoryId, product.brand, product.name, product.sku || null, product.quantity,
       product.condition, JSON.stringify(product.scopeOfDelivery),
       product.storageLocation || null, product.purchaseDate, product.purchasePrice,
       product.purchaseCurrency, product.plannedSalePrice || null,
       product.minSalePrice || null, product.maxSalePrice || null,
       product.stockStatus, product.taxScheme, margin || null,
       product.supplierName || null, product.purchaseSource || null, product.paidFrom || null, product.sourceType || 'OWN', product.notes || null,
       JSON.stringify(product.images), JSON.stringify(product.attributes), now, now,
       (() => { try { return currentUserId(); } catch { return null; } })()]
    );

    // v0.8.111 MEDIA STORAGE — schon aufgenommene Fotos (Einkauf, Edit Purchase, Auftrag): in DIESER Transaktion
    // verknüpfen, `images` bleibt '[]'. Scheitert die Verknüpfung, gibt es auch den Artikel nicht.
    const photoMediaIds = (data as NewItemSpec).photoMediaIds ?? [];
    if (photoMediaIds.length > 0) {
      try { linkNewItemPhotos(id, branchId, photoMediaIds); } catch (e) { db.run('DELETE FROM products WHERE id = ?', [id]); throw e; }
    }

    saveDatabase();
    trackInsert('products', id, { brand: product.brand, name: product.name, categoryId: product.categoryId, purchasePrice: product.purchasePrice });
    eventBus.emit('product.created', 'product', id, { brand: product.brand, name: product.name });
    get().loadProducts();
    // 2026-05-18: pHash entfernt — nur noch AI-Embedding wird async im Hintergrund
    // berechnet (2-5s, ~$0.001/Item). Ohne API-Key wird nichts mehr berechnet;
    // Duplicate-Detection greift dann nur auf SKU/Serial/Brand+Reference zurueck.
    const embedFrom = (data as NewItemSpec).photoEmbedFrom;
    if (photoMediaIds.length > 0 && embedFrom && isAiConfigured()) {
      // Das Embedding wie bisher aus dem ersten Foto — die Vorlage reist nur flüchtig mit, gespeichert wird sie nie.
      embedPhoto(embedFrom, { productId: id })
        .then(({ description, embedding, aiKey }) => {
          try {
            getDatabase().run('UPDATE products SET image_hash = ?, image_description = ?, image_embedding = ? WHERE id = ?', [aiKey, description, encodeEmbedding(embedding), id]);
            saveDatabase();
            trackUpdate('products', id, { imageDescription: description, imageEmbedding: embedding });
            get().loadProducts();
          } catch (err) { console.warn('[productStore] embedding persist failed:', err); }
        })
        .catch(err => { console.warn('[productStore] embedding compute failed:', err); });
    }
    if (product.images.length > 0) {
      // POST-PARITY R7B PP-12 — der „New Item"-Artikel (Einkauf, Auftrag) zieht mit seinen Fotos in den
      // Medienspeicher um, wie jeder andere Artikel: als NÄCHSTER Auftrag der Schreibreihenfolge, also
      // nach Commit und durablem Speichern dieses Vorgangs (s. `new-item-media`).
      scheduleNewItemMediaCutover(id);
      const imgUrl = product.images[0];
      if (isAiConfigured()) {
        embedPhoto(imgUrl, { productId: id })
          .then(({ description, embedding, aiKey }) => {
            try {
              getDatabase().run(
                'UPDATE products SET image_hash = ?, image_description = ?, image_embedding = ? WHERE id = ?',
                [aiKey, description, encodeEmbedding(embedding), id],
              );
              saveDatabase();
              trackUpdate('products', id, { imageDescription: description, imageEmbedding: embedding });
              get().loadProducts();
            } catch (err) { console.warn('[productStore] embedding persist failed:', err); }
          })
          .catch(err => { console.warn('[productStore] embedding compute failed:', err); });
      }
    }
    return product;
  },

  createProductWithMedia: (data, retryProductId, receiptIntent, source, ctx) => runExclusiveUnless(ctx?.alreadySerialised, async () => {
    // Stable id across retries — reusing it is what keeps a retry from creating
    // a second product.
    const id = retryProductId ?? uuid();

    // Authorised scope only: branch from the session, tenant = the DB-authoritative
    // owner of that branch. No default — reject if either is missing.
    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = ''; }
    const tenantRows = branchId ? query('SELECT tenant_id FROM branches WHERE id = ?', [branchId]) : [];
    const tenantId = tenantRows.length > 0 ? (tenantRows[0].tenant_id as string | null) : null;
    if (!branchId || !tenantId) {
      return { status: 'product_save_failed', productId: id, errorCode: 'MEDIA_CREATE_SCOPE_REQUIRED' };
    }

    const now = new Date().toISOString();
    // MOBILE-04B2A2 — the media source is a discriminated union: the UI supplies `data_urls`; the
    // mobile handoff supplies opaque `prepared_media` descriptors (no sentinel/data-URL/decode).
    const src: MediaSource = source ?? { kind: 'data_urls', images: Array.isArray(data.images) ? data.images : [] };
    const usingPrepared = src.kind === 'prepared_media';
    // The frozen original intent (if this product partially failed before). The
    // create core rejects a retry whose image list differs from it.
    const frozen = retryProductId ? retryCreateManifests.get(retryProductId) : undefined;
    void sameImageIntent; // intent comparison lives in the create core

    const orchestrator = await getStockMediaOrchestrator();
    const role = 'stock_image';
    // Durable batch grouping — deterministic from the (upload-bound) product id, stable across
    // retries, frozen into every slot's intent for restart recovery.
    const batchId = `create:${tenantId}:${branchId}:${id}:${role}`;

    // SKU-UNIQUE — geprüft wird im selben Schritt wie das INSERT (insertProductRow). Eine dort abgewiesene SKU heißt:
    // nichts angelegt, mit festem Code — der Handy-Weg legt den Auftrag damit endgültig beiseite.
    let result: ProductCreateResult;
    try {
    result = await createProductWithDurableMedia(id, src, {
      expectedImages: frozen?.images,
      productExists: (pid) => query('SELECT 1 FROM products WHERE id = ?', [pid]).length > 0,
      insertProductRow: (pid) => {
        assertSkuFree(query, data.sku, null, branchId);
        // STONES — dieselbe EINE Übernahme der Steinliste wie in `createProduct`: normalisiert, Diamond Weight aus den
        // Diamant-Zeilen abgeleitet. Ohne sie legte der Handy-Weg (und jede Anlage mit Fotos) die Zeilen roh ab, und
        // das abgeleitete Diamond Weight fehlte in der Datenbank.
        const attributes = stonesOrThrow(data.categoryId, (data.attributes || {}) as Record<string, unknown>);
        const margin = data.plannedSalePrice ? data.plannedSalePrice - (data.purchasePrice || 0) : undefined;
        // Identical column set to createProduct, but images is ALWAYS '[]' — no
        // base64/data URL is ever written to products.images on this path.
        getDatabase().run(
          `INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition, scope_of_delivery,
            storage_location, purchase_date, purchase_price, purchase_currency, planned_sale_price,
            min_sale_price, max_sale_price,
            stock_status, tax_scheme, expected_margin, days_in_stock, supplier_name, purchase_source, paid_from, source_type, notes, images, attributes, created_at, updated_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`,
          [pid, branchId, data.categoryId || '', data.brand || '', data.name || '', data.sku || null, Math.max(1, data.quantity || 1),
           data.condition || '', JSON.stringify(data.scopeOfDelivery || []),
           data.storageLocation || null, data.purchaseDate || now.split('T')[0], data.purchasePrice || 0,
           data.purchaseCurrency || 'BHD', data.plannedSalePrice || null,
           data.minSalePrice || null, data.maxSalePrice || null,
           (data.stockStatus as StockStatus) || 'in_stock', data.taxScheme || 'MARGIN', margin || null,
           data.supplierName || null, data.purchaseSource || null, data.paidFrom || null, data.sourceType || 'OWN', data.notes || null,
           JSON.stringify(attributes), now, now,
           (() => { try { return currentUserId(); } catch { return null; } })()],
        );
      },
      // CENTRAL-C3C: der Zwischencheckpoint des Produktwegs — lokal wie bisher, innerhalb eines
      // Fernauftrags gehoert die Dauerhaftigkeit der aeusseren Klammer.
      saveDurably: () => durableCheckpoint(),
      // Roll back a non-durable insert AND its in-memory batch job rows, so a
      // failed batch checkpoint leaves no ghost product and no orphan ingest
      // job in the in-memory DB (nothing was durable to begin with).
      rollbackProductRow: (pid) => {
        try {
          getDatabase().run('DELETE FROM products WHERE id = ?', [pid]);
          getDatabase().run(
            `DELETE FROM media_ingest_jobs WHERE requested_entity_id = ? AND requested_role = ? AND tenant_id = ? AND branch_id = ?`,
            [pid, role, tenantId, branchId],
          );
          // R5: also undo the in-memory durable insert record (sync + audit).
          // The save never landed, so these rows are non-durable too — dropping
          // them leaves NO stranded changelog/audit for a product that will not
          // exist. Keyed by (table, record) — the fresh insert wrote at most one.
          getDatabase().run(`DELETE FROM sync_changelog WHERE table_name = 'products' AND record_id = ?`, [pid]);
          getDatabase().run(`DELETE FROM audit_log WHERE entity_type = 'products' AND entity_id = ?`, [pid]);
          // MOBILE-04B2A2 — undo the non-durable source receipt too (nothing landed).
          if (receiptIntent) {
            getDatabase().run(
              `DELETE FROM mobile_upload_receipts WHERE tenant_id = ? AND branch_id = ? AND authenticated_user_id = ? AND upload_event_id = ?`,
              [tenantId, branchId, receiptIntent.authenticatedUserId, receiptIntent.uploadEventId],
            );
          }
        } catch { /* nothing durable to undo */ }
      },
      // Build one durable-batch item per image: computed content hash, fixed
      // slot 0..N-1, and the shared batch grouping (batchId + expectedCount).
      buildBatchItems: async (pid, images: DecodedLegacyImage[]) => {
        const items: IngestAndFinalizeInput[] = [];
        // BILDSPEICHER — Größenklasse aus der Kategorie (Uhr 60 KB, Schmuck/Accessory 30 KB).
        const sizeProfile = sizeProfileFor({ categoryId: data.categoryId, role });
        for (let i = 0; i < images.length; i++) {
          const bytes = images[i].bytes;
          items.push({
            tenantId, branchId, entityType: 'product', entityId: pid,
            scopeKind: 'branch', role,
            ingestRequestId: createRequestId(tenantId, branchId, pid, role, i),
            requestHash: await canonicalRequestHash(bytes, tenantId, sizeProfile),
            sizeProfile,
            isPrimary: i === 0, sortOrder: i,
            imageBytes: bytes,
            batch: { batchId, expectedCount: images.length },
          });
        }
        return items;
      },
      // MOBILE-04B2A2 — prepared descriptors → batch items with NO bytes/sentinel. The Rust-derived
      // ingestRequestId (= prepareRequestId, upload-bound) is used verbatim; the orchestrator
      // re-verifies the prepared result against the media journal on register+commit.
      buildPreparedBatchItems: async (pid, prepared: PreparedMediaItem[]) => prepared.map((p): IngestAndFinalizeInput => ({
        tenantId, branchId, entityType: 'product', entityId: pid, scopeKind: 'branch', role,
        ingestRequestId: p.ingestRequestId, requestHash: p.prepared.request_hash,
        isPrimary: p.isPrimary, sortOrder: p.slot,
        prepared: p.prepared,
        batch: { batchId, expectedCount: prepared.length },
      })),
      prepareAndRegisterBatch: (items) => orchestrator.prepareAndRegisterBatch(items as IngestAndFinalizeInput[]),
      finalizeBatch: (items) => orchestrator.finalizeBatch(items as IngestAndFinalizeInput[]),
      // DURABLE insert side effects — written in-memory BEFORE the batch
      // checkpoint so they persist atomically with the product row + intents.
      // trackInsert is non-idempotent (auto-id changelog/audit rows), so it is
      // driven only on a fresh insert; a retry never re-enters this path.
      recordDurableInsert: (pid) => {
        trackInsert('products', pid, { brand: data.brand, name: data.name, categoryId: data.categoryId, purchasePrice: data.purchasePrice });
        // MOBILE-04B2A2 — bind the mobile upload source to THIS product in the SAME durable
        // checkpoint (fresh insert only). This receipt is the resume anchor: it makes "the product
        // for uploadEventId already exists" a durable fact, so a crash before the Rust `ready`
        // never causes a second product. Not synced. entity_id == product_id == the pinned id.
        if (receiptIntent) {
          getDatabase().run(
            `INSERT OR IGNORE INTO mobile_upload_receipts
               (tenant_id, branch_id, authenticated_user_id, upload_event_id, payload_hash, entity_id, create_batch_id, product_id, canonical_product_metadata_hash, prepared_manifest_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [tenantId, branchId, receiptIntent.authenticatedUserId, receiptIntent.uploadEventId, receiptIntent.payloadHash, pid, batchId, pid, receiptIntent.canonicalProductMetadataHash, receiptIntent.preparedManifestHash, now],
          );
        }
      },
      // TRANSIENT side effects only — rebuilt by the normal load after a
      // restart, so a crash between the checkpoint and here loses nothing durable.
      onProductInserted: (pid) => {
        eventBus.emit('product.created', 'product', pid, { brand: data.brand, name: data.name });
        get().loadProducts();
      },
      onFullSuccess: (pid, firstImageDataUrl) => {
        // Prepared (mobile) mode carries no data URL — the "first image" is a sentinel, so skip the
        // ephemeral-image embedding here (a durable-primary embedding can run via recovery later).
        if (usingPrepared) return;
        // AI embedding — eventual at-most-once. Fires on full success whether
        // this was the fresh create or a completing retry (a partial attempt
        // never reaches here). Guarded so it computes at most once:
        //   • durable marker: only when products.image_embedding is still empty
        //     (survives restarts without a schema change),
        //   • session marker: `embeddingInFlight` dedups the async compute so a
        //     rapid double retry cannot start it twice.
        if (!firstImageDataUrl) return;
        const imgUrl = firstImageDataUrl;
        const already = query('SELECT image_embedding FROM products WHERE id = ?', [pid]);
        const embVal = already.length > 0 ? already[0].image_embedding : null;
        if (!shouldStartEmbedding({
          configured: isAiConfigured(),
          hasImage: true,
          alreadyComputed: embeddingStoredValid(embVal),
          inFlight: embeddingInFlight.has(pid),
        })) return;
        embeddingInFlight.add(pid);
        embedPhoto(imgUrl, { productId: pid })
          .then(({ description, embedding, aiKey }) => {
            try {
              getDatabase().run(
                'UPDATE products SET image_hash = ?, image_description = ?, image_embedding = ? WHERE id = ?',
                [aiKey, description, encodeEmbedding(embedding), pid],
              );
              saveDatabase();
              trackUpdate('products', pid, { imageDescription: description, imageEmbedding: embedding });
              get().loadProducts();
            } catch (err) { console.warn('[productStore] embedding persist failed:', err); }
          })
          .catch(err => { console.warn('[productStore] embedding compute failed:', err); })
          .finally(() => { embeddingInFlight.delete(pid); });
      },
    });
    } catch (e) {
      if (e instanceof SkuTakenError) return { status: 'product_save_failed', productId: id, errorCode: SKU_TAKEN };
      // Eine ungültige Steinliste: nichts angelegt, fester Code (das Telefon prüft dieselben Regeln schon vorher).
      if (e instanceof StonesRejected) return { status: 'product_save_failed', productId: id, errorCode: e.code };
      throw e;
    }

    // Freeze or clear the retry manifest based on the outcome.
    if (result.status === 'created') {
      retryCreateManifests.delete(id);
    } else {
      // media_incomplete or product_save_failed → keep the ORIGINAL intent for
      // an exact retry (product_save_failed retains it too: the row was rolled
      // back, so a retry safely re-inserts with the same images).
      // Retry-intent freeze only applies to the data_urls path (prepared media is deterministic
      // from its upload identity and reprepared on retry).
      retryCreateManifests.set(id, { images: src.kind === 'data_urls' ? src.images : [] });
    }

    get().loadProducts();
    return result;
  }),

  // ── MEDIA-04A-3B2C2 — durable existing-product edit (text + media atomic) ──
  editProductWithMedia: (id, data, editImages, retryEditId, ctx, opts) => runExclusiveUnless(ctx?.alreadySerialised, async () => {
    // Fail closed: image editing only on a fully-resolved, valid gallery.
    if (!canEditImages(editImages.status)) {
      return { status: 'blocked', errorCode: 'MEDIA_EDIT_GALLERY_NOT_READY' };
    }
    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = ''; }
    const tRows = branchId ? query('SELECT tenant_id FROM branches WHERE id = ?', [branchId]) : [];
    const tenantId = tRows.length > 0 ? (tRows[0].tenant_id as string | null) : null;
    if (!branchId || !tenantId) return { status: 'blocked', errorCode: 'MEDIA_EDIT_SCOPE_REQUIRED' };
    // F9 — Menge, Status und Herkunft folgen aus den Vorgängen: eine Änderung daran weist das Haus ab, vor allem anderen.
    const lebenslauf = lifecycleEditRefusal(
      query('SELECT * FROM products WHERE id = ?', [id])[0] as Record<string, unknown> | undefined, data as Record<string, unknown>);
    if (lebenslauf) return { status: 'blocked', errorCode: PRODUCT_LIFECYCLE_LOCKED, message: lebenslauf };
    // STONES — dieselbe Übernahme wie in `updateProduct`: gegen den gespeicherten Stand normalisiert (ein abgeleitetes
    // Diamond Weight folgt seinen Diamant-Zeilen, ein Wert von vor der Steinliste bleibt); ungültig wird nie geschrieben.
    if (data.attributes) {
      const zeile = query('SELECT category_id, attributes FROM products WHERE id = ?', [id])[0];
      let vorher: Record<string, unknown> | undefined;
      try { vorher = zeile?.attributes ? JSON.parse(String(zeile.attributes)) : undefined; } catch { vorher = undefined; }
      const kat = data.categoryId ?? (zeile?.category_id as string | undefined);
      try {
        data = { ...data, attributes: stonesOrThrow(kat, data.attributes as Record<string, unknown>, vorher) as Product['attributes'] };
      } catch (e) {
        if (e instanceof StonesRejected) return { status: 'blocked', errorCode: e.code, message: e.message };
        throw e;
      }
    }
    const role = 'stock_image';
    const scope: EditScope = { tenantId, scopeKind: 'branch', branchId, entityType: 'product', entityId: id, role };
    const orchestrator = await getStockMediaOrchestrator();

    // Legacy product → cut over FIRST (durable), then ask the UI to reload and
    // retry against the now-materialised media gallery (the draft's object URLs
    // only make sense post-cutover).
    if (editImages.status === 'legacy') {
      try {
        await cutoverLegacyGallery(id, { tenantId, branchId, role }, orchestrator);
      } catch (e) {
        return { status: 'edit_incomplete', errorCode: (e as { message?: string })?.message ?? 'MEDIA_EDIT_CUTOVER_FAILED' };
      }
      get().loadProducts();
      return { status: 'cutover_reload' };
    }

    // The edit BATCH id is resolved FIRST because it is also the identity namespace for freshly added
    // images: a retryable attempt keeps its frozen id (same batch → same new-image ids → convergent
    // retry), while a brand-new attempt mints a fresh one so a later "add a photo" on the SAME product
    // can never reuse an ingest request id that is already bound to different bytes in the Rust journal
    // (MEDIA_INGEST_REQUEST_CONFLICT). It is registered in `retryEditBatches` only once we know the edit
    // is really going ahead (below), so a no-op save never freezes a batch.
    const batchId = retryEditId ?? retryEditBatches.get(id) ?? `edit:${tenantId}:${branchId}:${id}:${role}:${uuid()}`;

    // Build stable draft items from the flat srcs + the resolved (url→mediaId).
    const draftRes = draftFromSrcs(editImages.srcs, editImages.resolved, batchId);
    if (!draftRes.ok) return { status: 'blocked', errorCode: draftRes.error };
    const baselineMediaIds = editImages.resolved.map((r) => r.mediaId);
    const imgRes = buildImageEditInputs(draftRes.value, baselineMediaIds);
    if (!imgRes.ok) return { status: 'blocked', errorCode: imgRes.error };
    const { newImages, galleryChanged } = imgRes.value;

    // Product text diff (only changed whitelisted columns). Same column map as
    // the text-only path (editProductTextDurably) → both diff identically.
    const cur = query('SELECT * FROM products WHERE id = ?', [id])[0] as Record<string, unknown> | undefined;
    // v0.8.91 — „Find Next SKU": nur ohne vorhandene SKU; eine eingetippte gewinnt; vergeben wird nach den Prüfungen.
    if (opts?.assignSku) { const nein = skuAssignRefusal(cur); if (nein) return nein; }
    const vergeben = opts?.assignSku === true && skuIsEmpty(data.sku);
    let textDiff = diffProductText(buildProductEditColumns(cur, data));

    if (!editHasChanges(textDiff.set, galleryChanged) && !vergeben) return { status: 'edited', batchId: '' };
    const pruefSet = vergeben ? mitVergebenerSku(textDiff.set) : textDiff.set;
    // VAT-PERIOD-LOCK — Marke/Name eines gemeldeten Artikels; vor jedem Staging, ein fachliches Nein.
    const vatNein = productVatLabelRefusal(id, Object.fromEntries(pruefSet));
    if (vatNein) return { status: 'blocked', errorCode: VAT_PERIOD_FILED, message: vatNein };
    const skuNein = skuEditRefusal(id, textDiff.set);
    if (skuNein) return skuNein;
    // PURCHASE-EDIT D13/D7 — Einkaufspreis/-datum eines einkaufsgebundenen Artikels nur über „Purchase → Edit";
    // die Druckangaben eines verkauften Artikels nur mit Begründung (die Rechnung friert sie vorher ein).
    const gebunden = purchaseBoundRefusal(id, pruefSet);
    if (gebunden) return { status: 'blocked', errorCode: gebunden.code, message: gebunden.message };
    const editReason = typeof opts?.editReason === 'string' ? opts.editReason.trim() : '';
    if (!editReason && soldItemEditNeedsReason(id, pruefSet)) {
      return { status: 'blocked', errorCode: PRODUCT_EDIT_REASON_REQUIRED, message: 'This item is on an invoice. Please enter a reason for changing its details — the invoice keeps what it printed.' };
    }
    if (vergeben) {
      const sku = retryEditSkus.get(id) ?? get().allocateSkuOnCreate(undefined, String(data.brand ?? cur?.brand ?? ''), String(data.categoryId ?? cur?.category_id ?? ''));
      if (!sku) return { status: 'blocked', errorCode: SKU_NOT_ASSIGNED, message: 'No SKU could be assigned — nothing was changed.' };
      retryEditSkus.set(id, sku);
      textDiff = diffProductText(buildProductEditColumns(cur, { ...data, sku }));
    }

    const productEdit: ProductEditIntent = {
      set: textDiff.set, baseline: textDiff.baseline,
      invalidateImageDerived: galleryChanged,
      withSync: isSyncConfigured(),
      // Die Preisberechtigung wird DURCHGEREICHT, nicht hier entschieden: geprueft wird sie in
      // derselben Transaktion, unmittelbar vor dem UPDATE (coordinator.applyProductEditInTx).
      ...(opts?.priceEligibilityRequired === true ? { priceEligibilityRequired: true } : {}),
      audit: { module: 'Product', changedBy: (() => { try { return currentUserId(); } catch { return null; } })(), newValueJson: JSON.stringify({ ...Object.fromEntries(textDiff.set), ...(editReason ? { editReason } : {}) }) },
    };

    // Decode new images → prepare inputs (requestId = clientId, content hash). Freeze the batch now: a
    // failed attempt is retried under the SAME id (and therefore the same new-image identities).
    retryEditBatches.set(id, batchId);
    let newItems: EditNewImageInput[];
    // BILDSPEICHER — neue Bilder in der Klasse der (ggf. gerade geänderten) Kategorie.
    const sizeProfile = sizeProfileFor({ categoryId: data.categoryId ?? (cur?.category_id as string | undefined), role });
    try {
      newItems = await Promise.all(newImages.map(async (n) => {
        const decoded: DecodedLegacyImage = decodeDataUrl(n.dataUrl);
        return { tenantId, ingestRequestId: n.clientId, requestHash: await canonicalRequestHash(decoded.bytes, tenantId, sizeProfile), imageBytes: decoded.bytes, sizeProfile };
      }));
    } catch (e) {
      return { status: 'edit_incomplete', errorCode: (e as { message?: string })?.message ?? 'MEDIA_EDIT_DECODE_FAILED', batchId };
    }
    const hashByClient = new Map(newItems.map((n) => [n.ingestRequestId, n.requestHash]));

    try {
      const env = await orchestrator.prepareAndRegisterEdit(scope, newItems, async (baseline, prepared) => {
        // ARTIKELVARIANTEN — dieselbe Baseline-Regel wie beim Anwenden (MEDIA_EDIT_BASELINE_CHANGED), nur eine Stufe
        // früher: der Entwurf muss auf GENAU der Galerie beruhen, die jetzt (unter der Sperre) gespeichert ist — gleiche
        // Bilder, gleiche Reihenfolge. Sonst würde ein inzwischen hinzugekommenes Bild (Merge photos, Handy) still gelöst.
        const jetzt = baseline.slice().sort((a, b) => a.sortOrder - b.sortOrder).map((b) => b.mediaId);
        if (jetzt.length !== baselineMediaIds.length || jetzt.some((m, i) => m !== baselineMediaIds[i])) {
          throw new Error(MEDIA_EDIT_GALLERY_BASELINE_CHANGED);
        }
        return buildEditPlanEnvelope({
          batchId, tenantId, branchId, scopeKind: 'branch', entityType: 'product', entityId: id, role,
          baseline,
          desired: draftRes.value.map((it) => {
            if (it.kind === 'existing') return { source: 'keep' as const, mediaId: it.mediaId };
            if (it.kind === 'new') return { source: 'new' as const, requestId: it.clientId, requestHash: hashByClient.get(it.clientId) ?? '' };
            // draftFromSrcs never yields legacy (buildImageEditInputs already
            // refused it) — this is unreachable, kept for exhaustiveness.
            throw new Error('MEDIA_EDIT_LEGACY_NOT_CUTOVER');
          }),
          prepared, productEdit,
        }, async (s) => canonicalRequestHash(new TextEncoder().encode(s), 'edit-plan'));
      });
      await orchestrator.applyEditDurably(env);
    } catch (e) {
      if (isSkuTakenRefusal(e)) { retryEditBatches.delete(id); retryEditSkus.delete(id); return { status: 'blocked', errorCode: SKU_TAKEN, message: (e as Error).message }; }
      const msg = (e as { message?: string })?.message ?? String(e);
      if (msg === MOBILE_PRICE_NOT_ELIGIBLE) { retryEditBatches.delete(id); retryEditSkus.delete(id); return { status: 'blocked', errorCode: msg, message: PRICE_LOCK_MESSAGE }; }
      // Nichts wurde eingefroren (die neuen Bilder sind wieder verworfen): der nächste Versuch beginnt mit einem frischen Vorgang.
      if (msg === MEDIA_EDIT_GALLERY_BASELINE_CHANGED) { retryEditBatches.delete(id); retryEditSkus.delete(id); return { status: 'edit_conflict', errorCode: msg }; }
      if (/BASELINE_CHANGED|PLAN_CONFLICT/.test(msg)) { retryEditSkus.delete(id); return { status: 'edit_conflict', errorCode: msg }; }
      return { status: 'edit_incomplete', errorCode: msg, batchId };
    }

    retryEditBatches.delete(id);
    retryEditSkus.delete(id);
    eventBus.emit('product.updated', 'product', id, data);
    get().loadProducts();
    return { status: 'edited', batchId };
  }),

  editProductTextDurably: (id, data, opts, ctx) => runExclusiveUnless(ctx?.alreadySerialised, async () => {
    // MEDIA-EDIT-PRESERVE — the save path when the user changed NO image. It
    // diffs only the whitelisted product columns and applies them through the
    // durable coordinator WITHOUT any gallery reconciliation, so a mobile
    // product's photo (living only in media_links) is provably preserved. `id`
    // is captured; the caller (ProductDetail) applies the stale-save guard.
    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = ''; }
    const tRows = branchId ? query('SELECT tenant_id FROM branches WHERE id = ?', [branchId]) : [];
    const tenantId = tRows.length > 0 ? (tRows[0].tenant_id as string | null) : null;
    if (!branchId || !tenantId) return { status: 'blocked', errorCode: 'MEDIA_EDIT_SCOPE_REQUIRED' };

    const cur = query('SELECT * FROM products WHERE id = ?', [id])[0] as Record<string, unknown> | undefined;
    // F9 — Menge, Status und Herkunft folgen aus den Vorgängen: eine Änderung daran weist das Haus ab (Primary, PC2, Handy).
    const lebenslauf = lifecycleEditRefusal(cur, data as Record<string, unknown>);
    if (lebenslauf) return { status: 'blocked', errorCode: PRODUCT_LIFECYCLE_LOCKED, message: lebenslauf };
    // v0.8.91 — „Find Next SKU": nur ohne vorhandene SKU; eine eingetippte gewinnt; vergeben wird nach den Prüfungen.
    if (opts?.assignSku) { const nein = skuAssignRefusal(cur); if (nein) return nein; }
    const vergeben = opts?.assignSku === true && skuIsEmpty(data.sku);
    let textDiff = diffProductText(buildProductEditColumns(cur, data));
    // Nothing changed → a durable no-op (the editor still closes cleanly).
    if (textDiff.set.length === 0 && !vergeben) return { status: 'edited', batchId: '' };
    const pruefSet = vergeben ? mitVergebenerSku(textDiff.set) : textDiff.set;
    // VAT-PERIOD-LOCK — Marke/Name eines gemeldeten Artikels (Desktop, PC2 `products.update`, Handy).
    const vatNein = productVatLabelRefusal(id, Object.fromEntries(pruefSet));
    if (vatNein) return { status: 'blocked', errorCode: VAT_PERIOD_FILED, message: vatNein };
    const skuNein = skuEditRefusal(id, textDiff.set);
    if (skuNein) return skuNein;
    // PURCHASE-EDIT D13/D7 — Einkaufspreis/-datum eines einkaufsgebundenen Artikels nur über „Purchase → Edit";
    // die Druckangaben eines verkauften Artikels nur mit Begründung (die Rechnung friert sie vorher ein).
    const gebunden = purchaseBoundRefusal(id, pruefSet);
    if (gebunden) return { status: 'blocked', errorCode: gebunden.code, message: gebunden.message };
    const editReason = typeof opts?.editReason === 'string' ? opts.editReason.trim() : '';
    if (!editReason && soldItemEditNeedsReason(id, pruefSet)) {
      return { status: 'blocked', errorCode: PRODUCT_EDIT_REASON_REQUIRED, message: 'This item is on an invoice. Please enter a reason for changing its details — the invoice keeps what it printed.' };
    }
    if (vergeben) {
      // Ein abgebrochener Versuch (edit_incomplete) nimmt beim Wiederholen DIESELBE Nummer, statt eine zweite zu verbrauchen.
      const sku = retryEditSkus.get(id) ?? get().allocateSkuOnCreate(undefined, String(data.brand ?? cur?.brand ?? ''), String(data.categoryId ?? cur?.category_id ?? ''));
      if (!sku) return { status: 'blocked', errorCode: SKU_NOT_ASSIGNED, message: 'No SKU could be assigned — nothing was changed.' };
      retryEditSkus.set(id, sku);
      textDiff = diffProductText(buildProductEditColumns(cur, { ...data, sku }));
    }

    const productEdit = {
      set: textDiff.set, baseline: textDiff.baseline,
      // A pure text edit does NOT change the gallery, so the derived image
      // fields (hash/description/embedding) stay valid — never invalidated here.
      invalidateImageDerived: false,
      withSync: isSyncConfigured(),
      // v0.8.48 — nur der mobile Edit verlangt die Preisberechtigung; der Desktop laesst das Feld
      // weg und unterliegt der Regel nicht. Geprueft wird sie im Koordinator, in der Transaktion.
      ...(opts?.priceEligibilityRequired ? { priceEligibilityRequired: true } : {}),
      audit: { module: 'Product', changedBy: (() => { try { return currentUserId(); } catch { return null; } })(), newValueJson: JSON.stringify({ ...Object.fromEntries(textDiff.set), ...(editReason ? { editReason } : {}) }) },
    };
    // A fresh batch id per save: a text edit stages nothing in Rust, so there is
    // no frozen retry to reuse; the coordinator's deterministic audit id still
    // makes an in-flight replay a no-op.
    const batchId = `edit-text:${tenantId}:${branchId}:${id}:${uuid()}`;
    try {
      const orchestrator = await getStockMediaOrchestrator();
      await orchestrator.applyProductTextEditDurably({ tenantId, branchId, entityId: id, batchId, productEdit });
    } catch (e) {
      if (isSkuTakenRefusal(e)) { retryEditSkus.delete(id); return { status: 'blocked', errorCode: SKU_TAKEN, message: (e as Error).message }; }
      const msg = (e as { message?: string })?.message ?? String(e);
      if (msg === MOBILE_PRICE_NOT_ELIGIBLE) { retryEditSkus.delete(id); return { status: 'blocked', errorCode: msg, message: PRICE_LOCK_MESSAGE }; }
      if (/BASELINE_CHANGED|CONFLICT/.test(msg)) { retryEditSkus.delete(id); return { status: 'edit_conflict', errorCode: msg }; }
      return { status: 'edit_incomplete', errorCode: msg, batchId };
    }
    retryEditSkus.delete(id);
    eventBus.emit('product.updated', 'product', id, data);
    get().loadProducts();
    return { status: 'edited', batchId };
  }),

  updateProduct: (id, data) => {
    assertNotBulkSystemProduct(id);
    // VAT-PERIOD-LOCK — auch der direkte Weg: Marke/Name eines gemeldeten Artikels bleiben stehen.
    assertProductVatLabelUnchanged(id, data as Record<string, unknown>);
    // SKU-UNIQUE — eine neue SKU nur, wenn kein anderer Artikel sie trägt.
    if (data.sku !== undefined) assertSkuChangeFree(query, data.sku, id);
    const db = getDatabase();
    const now = new Date().toISOString();
    const fields: string[] = [];
    const values: unknown[] = [];

    const fieldMap: Record<string, string> = {
      categoryId: 'category_id',
      brand: 'brand', name: 'name', sku: 'sku', quantity: 'quantity', condition: 'condition',
      storageLocation: 'storage_location', purchaseDate: 'purchase_date',
      purchasePrice: 'purchase_price', plannedSalePrice: 'planned_sale_price',
      minSalePrice: 'min_sale_price', maxSalePrice: 'max_sale_price',
      lastOfferPrice: 'last_offer_price', lastSalePrice: 'last_sale_price',
      stockStatus: 'stock_status', taxScheme: 'tax_scheme',
      expectedMargin: 'expected_margin', supplierName: 'supplier_name',
      purchaseSource: 'purchase_source', paidFrom: 'paid_from', sourceType: 'source_type', notes: 'notes',
    };

    for (const [key, val] of Object.entries(data)) {
      const col = fieldMap[key];
      if (col) { fields.push(`${col} = ?`); values.push(val ?? null); }
    }
    if (data.scopeOfDelivery) { fields.push('scope_of_delivery = ?'); values.push(JSON.stringify(data.scopeOfDelivery)); }
    if (data.attributes) {
      // STONES — beim Ändern gegen den gespeicherten Stand (ein abgeleitetes Diamond Weight fällt mit
      // seinen Diamant-Zeilen, ein Wert von vor der Steinliste bleibt); ungültig wird nie geschrieben.
      const zeile = query('SELECT category_id, attributes FROM products WHERE id = ?', [id])[0];
      let vorher: Record<string, unknown> | undefined;
      try { vorher = zeile?.attributes ? JSON.parse(String(zeile.attributes)) : undefined; } catch { vorher = undefined; }
      const kat = data.categoryId ?? (zeile?.category_id as string | undefined);
      data = { ...data, attributes: stonesOrThrow(kat, data.attributes as Record<string, unknown>, vorher) as Product['attributes'] };
      fields.push('attributes = ?'); values.push(JSON.stringify(data.attributes));
    }
    if (data.images) { fields.push('images = ?'); values.push(JSON.stringify(data.images)); }
    // 2026-05-18 AI-Learning: Snapshot + Corrections durchreichen.
    if ((data as { aiIdentifiedSnapshot?: string }).aiIdentifiedSnapshot !== undefined) {
      fields.push('ai_identified_snapshot = ?');
      values.push((data as { aiIdentifiedSnapshot?: string }).aiIdentifiedSnapshot || null);
    }
    if ((data as { aiCorrections?: string }).aiCorrections !== undefined) {
      fields.push('ai_corrections = ?');
      values.push((data as { aiCorrections?: string }).aiCorrections || null);
    }
    if ((data as { aiConfirmedAt?: string }).aiConfirmedAt !== undefined) {
      fields.push('ai_confirmed_at = ?');
      values.push((data as { aiConfirmedAt?: string }).aiConfirmedAt || null);
    }
    // Caller darf imageHash direkt setzen (z.B. Mobile-Push hat den Hash schon).
    // Sonst lassen wir das Feld leer und der Backfill in loadProducts holt's nach.
    if ((data as { imageHash?: string }).imageHash !== undefined) {
      fields.push('image_hash = ?');
      values.push((data as { imageHash?: string }).imageHash || null);
    } else if (data.images) {
      // Bild geändert → ALLE abgeleiteten Felder (pHash, AI-Description, AI-Embedding)
      // invalidieren. Backfill rechnet sie nach.
      fields.push('image_hash = NULL');
      fields.push('image_description = NULL');
      fields.push('image_embedding = NULL');
    }

    fields.push('updated_at = ?'); values.push(now); values.push(id);
    db.run(`UPDATE products SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    trackUpdate('products', id, data);
    eventBus.emit('product.updated', 'product', id, data);
    get().loadProducts();
  },

  deleteProduct: (id) => {
    assertNotBulkSystemProduct(id);
    // Referenz-Check ueber ALLE Link-Tabellen (SSOT: PRODUCT_LINK_TABLES).
    // Vorher wurden nur 6 von 12 geprueft → ein Produkt aus einem Purchase
    // (purchase_lines + stock_lots) konnte faelschlich geloescht werden und
    // verwaiste diese Records. Jetzt vollstaendig.
    const links = queryProductLinks([id], true).get(id) || [];
    if (links.length > 0) {
      const detail = links.map(l => `${l.count}× ${l.label}`).join(', ');
      throw new Error(`Cannot delete product with linked records: ${detail}.`);
    }
    const db = getDatabase();
    db.run('DELETE FROM products WHERE id = ?', [id]);
    // PRODUCT-LEFTOVERS — Upload-Beleg und Foto-Verknüpfungen des Artikels gehen mit.
    purgeProductLeftoversSafely(db as unknown as LeftoverDb, [id]);
    saveDatabase();
    trackDelete('products', id);
    get().loadProducts();
  },

  getProductLinks: (productIds) => {
    const ids = productIds && productIds.length > 0 ? productIds : get().products.map(p => p.id);
    return queryProductLinks(ids);
  },

  deleteProducts: (ids) => {
    let linkMap: Map<string, ProductLink[]>;
    try { linkMap = queryProductLinks(ids, true); }
    catch { return { deleted: [], blocked: ids.map(id => ({ id, reason: 'linked records could not be checked' })) }; }
    const db = getDatabase();
    const deleted: string[] = [];
    const blocked: { id: string; reason: string }[] = [];
    for (const id of ids) {
      if (isBulkMetalProduct(id)) { blocked.push({ id, reason: 'bulk metal system item' }); continue; }
      const links = linkMap.get(id) || [];
      if (links.length > 0) {
        blocked.push({ id, reason: links.map(l => l.label).join(', ') });
        continue;
      }
      db.run('DELETE FROM products WHERE id = ?', [id]);
      trackDelete('products', id);
      deleted.push(id);
    }
    if (deleted.length > 0) {
      purgeProductLeftoversSafely(db as unknown as LeftoverDb, deleted);
      saveDatabase();
      get().loadProducts();
    }
    return { deleted, blocked };
  },

  mergeIntoExisting: (sourceId, targetId) => {
    const products = get().products;
    const source = products.find(p => p.id === sourceId);
    const target = products.find(p => p.id === targetId);
    if (!source || !target) throw new Error('Source or target product not found');
    if (sourceId === targetId) throw new Error('Cannot merge product into itself');
    assertNotBulkSystemProduct(sourceId);
    assertNotBulkSystemProduct(targetId);

    // F9 — sicher zusammenführen oder gar nicht, VOR dem ersten Schreiben:
    //  • die Quelle hängt an keinem Beleg (Rechnung, Einkauf, Los, Kommission, Agent, Reparatur, Retoure, Angebot,
    //    Auftrag, Produktion) — sonst verwaiste mit ihr ein Beleg; umgehängt wird nichts automatisch;
    const nein = (code: string, msg: string): Error => Object.assign(new Error(`${msg} Nothing was changed.`), { code });
    //    (eine gescheiterte Abfrage bricht ab — `strict`, nie „unverknüpft");
    const links = queryProductLinks([sourceId], true).get(sourceId) || [];
    if (links.length > 0) {
      throw nein('MERGE_SOURCE_LINKED', `"${productDisplayName(source)}" has linked records (${links.map(l => `${l.count}× ${l.label}`).join(', ')}) — it cannot be merged into another item.`);
    }
    //  • es zählt die ECHTE Menge der Quelle (eine ausverkaufte bringt 0 — vorher „mindestens 1", ein Phantom-Stück),
    //    gelesen wie `rowToProduct` (fehlende Menge = 1 Stück), damit kein angezeigtes Stück verloren geht;
    const roh = (id: string) => query('SELECT quantity, stock_status, source_type FROM products WHERE id = ?', [id])[0];
    const q = roh(sourceId);
    const z = roh(targetId);
    if (!q || !z) throw new Error('Source or target product not found');
    const menge = (r: Record<string, unknown>): number => (r.quantity === null || r.quantity === undefined ? 1 : Math.max(0, Number(r.quantity) || 0));
    const addQty = menge(q);
    //  • führt das Ziel Lose, kann keine Menge daneben stehen (der nächste Abgleich aus den Losen nähme sie wieder);
    if (addQty > 0 && query('SELECT 1 FROM stock_lots WHERE product_id = ? LIMIT 1', [targetId]).length > 0) {
      throw nein('MERGE_TARGET_LOT_TRACKED', `"${productDisplayName(target)}" keeps its stock in lots — a quantity cannot be added to it by merging.`);
    }
    //  • eine Menge geht nur von freier eigener Ware auf freie eigene Ware über — BEIDE Artikel: „in stock", eigene Ware
    //    (keine Kommission, auch nicht über eine offene Kommission bei abweichender Herkunft), das Ziel nicht beim
    //    Agenten. Sonst bekäme ein verkauftes Ziel Menge 1 bei Status „sold", ein Agentenstück ein Stück, das mit dem
    //    Agentenverkauf verschwände, ein Einlieferer eigene Ware; eine nicht freie Quelle wäre eine Phantom-Menge.
    if (addQty > 0) {
      const frei = (r: Record<string, unknown>) => String(r.stock_status ?? 'in_stock').toLowerCase() === 'in_stock';
      const eigen = (r: Record<string, unknown>, id: string) => String(r.source_type ?? 'OWN').toUpperCase() === 'OWN' && !belongsToConsignment(id);
      const qn = productDisplayName(source), zn = productDisplayName(target);
      const grund = !frei(q) ? `"${qn}" is not free stock (status ${String(q.stock_status)})`
        : !eigen(q, sourceId) ? `"${qn}" is not own stock (${String(q.source_type)})`
        : !frei(z) ? `"${zn}" is not in stock (status ${String(z.stock_status)})`
        : !eigen(z, targetId) ? `"${zn}" is not own stock (${String(z.source_type)})`
        : query("SELECT 1 FROM agent_transfers WHERE product_id = ? AND status = 'transferred' LIMIT 1", [targetId]).length > 0 ? `"${zn}" is with an agent`
        : null;
      if (grund) throw nein('MERGE_STOCK_NOT_FREE', `${grund} — the quantity cannot be merged.`);
    }

    const db = getDatabase();
    const now = new Date().toISOString();
    const newQty = menge(z) + addQty;

    // Source-Bild ins Target übernehmen wenn Target noch keins hat — Foto vom
    // Handy soll nicht verloren gehen, nur weil wir das Source-Item löschen.
    const targetImages = Array.isArray(target.images) ? target.images : [];
    const sourceImages = Array.isArray(source.images) ? source.images : [];
    const mergedImages = targetImages.length === 0 && sourceImages.length > 0
      ? [sourceImages[0]]
      : targetImages;
    const imagesChanged = mergedImages.length !== targetImages.length;

    // F9 — ab hier EIN Vorgang (in der Transaktion des Aufrufers, `mergeIntoExistingOnPrimary`): Galerie, Ziel,
    // Löschen der Quelle, Sync-Einträge und Protokoll gelingen zusammen oder gar nicht. Ein nicht geschriebener
    // Sync-Eintrag (`trackChange` schluckt ihn sonst) und ein nicht geschriebenes Protokoll brechen ab.
    const abgleich = watchSyncTracks('merge duplicate');

    // Die Galerie lebt in media_links — VOR jedem Write umhaengen, sonst gehen die Fotos der
    // Quelle mit ihrer Zeile verloren (gleiche Regel wie die Bildspalte: nur wenn das Ziel keine hat).
    mergeProductGallery(sourceId, targetId);

    if (imagesChanged) {
      db.run(`UPDATE products SET quantity = ?, images = ?, updated_at = ? WHERE id = ?`,
        [newQty, JSON.stringify(mergedImages), now, targetId]);
    } else {
      db.run(`UPDATE products SET quantity = ?, updated_at = ? WHERE id = ?`,
        [newQty, now, targetId]);
    }

    db.run('DELETE FROM products WHERE id = ?', [sourceId]);
    // ARTIKELVARIANTEN — die Modell-Zuordnung der Quelle geht mit; ein dadurch einzeln gewordenes Modell löst sich auf.
    purgeModelRows(db as unknown as LeftoverDb, [sourceId]);
    saveDatabase();

    // Sync-Tracking: andere Peers sollen Source ebenfalls droppen + Target-Qty sehen.
    const geaendert: Record<string, unknown> = imagesChanged ? { quantity: newQty, images: mergedImages } : { quantity: newQty };
    trackChange('products', targetId, 'update', geaendert);
    for (const [field, newValue] of Object.entries(geaendert)) {
      logAuditOrThrow({ module: 'Product', entityType: 'products', entityId: targetId, action: 'UPDATE', field, newValue });
    }
    trackChange('products', sourceId, 'delete', {});
    logAuditOrThrow({ module: 'Product', entityType: 'products', entityId: sourceId, action: 'DELETE' });
    abgleich();

    eventBus.emit('product.updated', 'product', targetId, { quantity: newQty, mergedFrom: sourceId });
    get().loadProducts();
  },

  mergeIntoExistingOnPrimary: (sourceId, targetId) =>
    runOnPrimary(() => get().mergeIntoExisting(sourceId, targetId), () => get().loadProducts()),

  getLinkedRecordCounts: (productIds) => {
    // Reuse SSOT-Link-Check (alle 12 Tabellen) und summiere die counts pro
    // Produkt. Vorher waren hier nur 6 Tabellen → Cluster-Master-Selection
    // konnte ein real verknuepftes Produkt als "frei" einstufen.
    const ids = productIds && productIds.length > 0 ? productIds : get().products.map(p => p.id);
    const result = new Map<string, number>();
    const linkMap = queryProductLinks(ids);
    for (const id of ids) {
      const links = linkMap.get(id) || [];
      result.set(id, links.reduce((sum, l) => sum + l.count, 0));
    }
    return result;
  },

  createCategory: (data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const id = uuid();
    const cat: Category = {
      id, name: data.name || 'New Category', icon: data.icon || 'Package',
      color: data.color || '#0F0F10', attributes: data.attributes || [],
      scopeOptions: data.scopeOptions || [], conditionOptions: data.conditionOptions || [],
      active: true, sortOrder: data.sortOrder || 99, createdAt: now,
    };
    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }

    db.run(
      `INSERT INTO categories (id, branch_id, name, icon, color, attributes, scope_options, condition_options, active, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [id, branchId, cat.name, cat.icon, cat.color, JSON.stringify(cat.attributes),
       JSON.stringify(cat.scopeOptions), JSON.stringify(cat.conditionOptions), cat.sortOrder, now, now]
    );
    saveDatabase();
    get().loadCategories();
    return cat;
  },

  updateCategory: (id, data) => {
    assertNotBulkCategory(id);
    const db = getDatabase();
    const fields: string[] = [];
    const values: unknown[] = [];
    if (data.name) { fields.push('name = ?'); values.push(data.name); }
    if (data.icon) { fields.push('icon = ?'); values.push(data.icon); }
    if (data.color) { fields.push('color = ?'); values.push(data.color); }
    if (data.attributes) { fields.push('attributes = ?'); values.push(JSON.stringify(data.attributes)); }
    if (data.scopeOptions) { fields.push('scope_options = ?'); values.push(JSON.stringify(data.scopeOptions)); }
    if (data.conditionOptions) { fields.push('condition_options = ?'); values.push(JSON.stringify(data.conditionOptions)); }
    if (data.active !== undefined) { fields.push('active = ?'); values.push(data.active ? 1 : 0); }
    if (fields.length === 0) return;
    values.push(id);
    db.run(`UPDATE categories SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    get().loadCategories();
  },

  getStockValue: (agg) => {
    // Plan §Commission §5 + §Dashboard §3.C: "Gesamtwert (nur OWN)".
    // Stock-Lots Phase 7: Bestandswert kommt aus stock_lots (Σ qty_remaining * unit_cost),
    // damit Multi-Lot-Produkte nicht den irreführenden single product.purchase_price benutzen.
    // Fallback auf p.purchase_price * quantity nur wenn das Produkt keine aktiven Lots hat
    // (Legacy-Daten vor Backfill / Produkte ohne Purchase-History).
    const inStock = get().products.filter(isOwnStockAsset);
    // L-18 — zentrale Bewertung via computeStockValuation (Lot, sonst pp×qty).
    const v = computeStockValuation(inStock, agg);
    return { purchaseTotal: v.cost, saleTotal: v.plannedSale, count: v.count };
  },

  getStockByCategory: (uebergeben) => {
    const { products, categories } = get();
    const inStock = products.filter(isOwnStockAsset);
    const agg = uebergeben ?? getStockAggregates(inStock.map(p => p.id));
    return categories.map(cat => {
      const items = inStock.filter(p => p.categoryId === cat.id);
      let count = 0, value = 0;
      for (const p of items) {
        const a = agg.get(p.id);
        if (a) { count += a.totalQty; value += a.totalValue; }
        else   { count += p.quantity || 1; value += p.purchasePrice * (p.quantity || 1); }
      }
      return { categoryId: cat.id, name: cat.name, color: cat.color, count, value };
    }).filter(c => c.count > 0);
  },

  skuExists: (sku) => {
    if (!sku) return false;
    const needle = sku.trim().toUpperCase();
    return get().products.some(p => (p.sku || '').trim().toUpperCase() === needle);
  },

  isSkuTaken: (sku, excludeProductId) => {
    const t = (sku || '').trim();
    if (!t) return false;
    const needle = t.toUpperCase();
    if (get().products.some(p =>
      p.id !== excludeProductId &&
      (p.sku || '').trim().toUpperCase() === needle
    )) return true;
    // SKU-UNIQUE — die Liste im Speicher kann veraltet sein (Handy, PC2, Einkauf, Import schreiben an ihr vorbei):
    // wo eine Datenbank da ist (Primary), entscheidet sie. Auf PC2 entscheidet der Primary im Auftrag selbst.
    if (readsFromPrimary()) return false;
    try { return skuTakenBy(query, t, excludeProductId, currentBranchId()) !== null; } catch { return false; }
  },

  // Universell: Findet die letzte Ziffernfolge am Ende und erhöht sie.
  // Unterstützt jedes Format: "WATCH-0001", "GOLD-0005", "VC-0010",
  // "CA/0007", "CA.0007", "ABC123", oder "ABC" (ohne Ziffern → "ABC-001").
  // Sucht über alle bestehenden SKUs mit demselben Stamm und schlägt
  // max(stem-num) + 1 vor (padded auf Original-Breite).
  // SKU-ALLOC — the RULE lives in `core/products/sku-allocation`; this only supplies the
  // store's view of the SKUs in use. The mobile drain runs the identical rule against a fresh
  // DB read, so a phone-created product and a desktop-created one can never number differently.
  // LEGACY PARSER ONLY: "what is the next number that looks like this one?" over the in-memory
  // list. It is fine for walking a hand-typed `ABC123` to `ABC124`, and it is NOT the authority —
  // a number drops out of this list the moment its product is deleted, so it would hand a retired
  // number to the next item. Everything durable goes through the two functions below.
  nextAvailableSku: (prefix) => nextSkuFrom(prefix, get().products.map(p => p.sku || '')),

  peekSku: (seed) => {
    // R5B — die Vorschau liest den Zähler der LOKALEN Datenbank. Ein Rechner ohne Datenbank hat
    // keinen; er zeigt deshalb keine Vorschau (die Nummer nennt die Antwort des Primary), statt
    // an einer Datenbank zu rütteln, die es nicht gibt.
    if (readsFromPrimary()) return '';
    try { return peekNextSku(getDatabase() as unknown as SkuSequenceDb, seed); } catch { return ''; }
  },
  allocateSkuOnCreate: (current, brand, categoryId) =>
    resolveSkuDurable(getDatabase() as unknown as SkuSequenceDb, current, brand, categoryId),

  // Duplicate Detection (Plan §Product §QuickCapture):
  // Score-System — vergleicht ein Kandidaten-Produkt mit allen existierenden
  // und gibt eine sortierte Liste mit Ähnlichkeitsscore + Begründung zurück.
  // Quellen für Treffer:
  //   • SKU / Serial / Reference exakt           → sehr sicher (100 / 100 / 80)
  //   • Brand + Name exakt                       → wahrscheinlich (60)
  //   • Brand + Name fuzzy (Levenshtein ≤2)      → ähnlich (40)
  //   • Gold: weight (±0.5g) + karat + item_type → ähnlich (50)
  //   • Branded: gleiche model_number            → wahrscheinlich (60)
  //   • Brand-only                               → schwach (10)
  // Threshold zum Anzeigen: ≥40.
  findPossibleDuplicates: (candidate, excludeProductId, options) => {
    // 2026-05-18 — Rewrite: pHash entfernt (User-Spec), strengere Schwellen,
    // STRONG/POSSIBLE Match-Klassen damit Cluster nur via verlaesslicher Signale
    // gebildet werden und schwache Hinweise nicht transitiv zusammenketten.
    //
    // Score-Klassen:
    //   STRONG  (>=80) → sicheres Duplikat → bildet Cluster
    //   POSSIBLE (60-79) → moeglich → nur Hinweis, kein Cluster
    //   alles unter 60 → ignoriert
    //
    // Was zaehlt:
    //   Same SKU                                              → 100 STRONG
    //   Same Serial Number                                    → 100 STRONG
    //   Same Reference Number + Same Brand                    →  90 STRONG
    //   Same Model Number + Same Brand                        →  90 STRONG
    //   AI-Embedding Cosine >= 0.88                            → 100 STRONG
    //   Same Brand + Same Name (exact, beide >= 3 Zeichen)    →  60 POSSIBLE
    //   AI-Embedding Cosine 0.80..0.87                         →  60 POSSIBLE
    //   Gold-Fingerprint (weight+karat+itemType+category)     →  70 POSSIBLE
    //   ───── alles andere wird ignoriert (pHash, Brand-only,
    //         Fuzzy-Name, Reference ohne Brand-Match, ...)
    const mode = options?.mode || 'all';
    // v0.8.113 — beim ANLEGEN (Collections, Einkauf/New Item, Kommission): hart (Popup beim Speichern) nur gleiche SKU und gleiche
    // Seriennummer bei gleicher Marke; Marke + Referenz/Modellnummer, Name und Foto sind ein stiller Hinweis;
    // das Gold-Merkmal und die schwache Foto-Ähnlichkeit fallen dort weg, ein Foto zählt erst ab 0,95 (nur Hinweis).
    const forCreate = options?.forCreate === true;
    const norm = (v: unknown) => String(v ?? '').trim().toUpperCase();
    const cSku = norm(candidate.sku);
    const cBrand = norm(candidate.brand);
    const cName = norm(candidate.name);
    const cCategory = candidate.categoryId || '';
    const cAttrs = candidate.attributes || {};
    const cSerial = norm(cAttrs.serial_number || cAttrs.serialNo);
    const cRef = norm(cAttrs.reference_number || cAttrs.reference || cAttrs.referenceNo);
    const cModelNo = norm(cAttrs.model_number);
    const cWeight = Number(cAttrs.weight) || 0;
    const cKarat = norm(cAttrs.karat);
    const cItemType = norm(cAttrs.item_type);

    const hasSku = !!cSku;
    const hasSerial = !!cSerial;
    const hasRef = !!cRef;
    const hasBrand = !!cBrand;
    const hasName = !!cName && cName.length >= 3;
    const hasModelNo = !!cModelNo;
    const hasGoldFingerprint = cWeight > 0 && !!cKarat && !!cItemType;

    const POSSIBLE_THRESHOLD = 60;
    const STRONG_THRESHOLD = 80;

    const results: Array<{ product: Product; score: number; reasons: string[]; matchClass: 'STRONG' | 'POSSIBLE'; hard: boolean }> = [];

    // PERFORMANCE C3 — die Liste trägt keine Vektoren mehr: nur wenn der Kandidat ein Foto-Vektor mitbringt, einmal frisch laden.
    const candEmb = (candidate as { imageEmbedding?: number[] }).imageEmbedding;
    // Datenbank nicht lesbar → wie früher nur, was der Artikel im Speicher trägt (die Prüfung selbst fällt nie aus).
    let vektoren: Map<string, number[]> | null = null;
    if (candEmb && candEmb.length > 0) { try { vektoren = loadProductEmbeddings(); } catch { vektoren = null; } }

    for (const p of get().products) {
      if (p.id === excludeProductId) continue;
      let score = 0;
      const reasons: string[] = [];
      // „Hart" = ein Signal, das ein physisch selbes Stück bedeutet (SKU, Seriennummer, Marke + Referenz/Modellnummer).
      let hard = false;

      const pSku = norm(p.sku);
      const pBrand = norm(p.brand);
      const pName = norm(p.name);
      const pAttrs = p.attributes || {};
      const pSerial = norm(pAttrs.serial_number || pAttrs.serialNo);
      const pRef = norm(pAttrs.reference_number || pAttrs.reference || pAttrs.referenceNo);
      const pModelNo = norm(pAttrs.model_number);
      const pWeight = Number(pAttrs.weight) || 0;
      const pKarat = norm(pAttrs.karat);
      const pItemType = norm(pAttrs.item_type);

      // Mode 'image-only' = nur AI-Embedding zaehlt. Wird vom SyncDuplicateGuard
      // fuer Phone-Uploads benutzt wo Text-Felder oft Muell sind.
      const all = mode === 'all';
      // v0.8.113 — tragen BEIDE eine Seriennummer und sind sie verschieden, sind es zwei Stücke: dann zählen weder Referenz,
      // Modellnummer, Name, Gold-Merkmal noch Foto (gleiche SKU bleibt ein Fehler und wird weiter gemeldet).
      const zweiStuecke = hasSerial && !!pSerial && cSerial !== pSerial;

      if (all) {
        // STRONG-Signale (Score >= 80):
        if (hasSku && cSku === pSku) {
          score += 100;
          hard = true;
          reasons.push(`Same SKU (${p.sku})`);
        }
        if (hasSerial && cSerial === pSerial) {
          score += 100;
          // v0.8.113 Owner — beim Anlegen ist die gleiche Seriennummer nur bei GLEICHER Marke ein Popup, sonst ein Hinweis.
          if (!forCreate || (hasBrand && cBrand === pBrand)) hard = true;
          reasons.push(`Same Serial No (${pAttrs.serial_number || pAttrs.serialNo})`);
        }
        // Reference + Brand zusammen: hochzuverlaessig (Reference allein war
        // frueher 80 Punkte aber falsch positiv weil verschiedene Brands
        // dieselbe "1234" haben koennen).
        if (!zweiStuecke && hasRef && hasBrand && cRef === pRef && cBrand === pBrand) {
          score += 90;
          // v0.8.113 Owner — gleiche Marke + Referenz ist beim Anlegen nur ein stiller Hinweis (oft ein weiteres Stück desselben Modells).
          if (!forCreate) hard = true;
          reasons.push(`Same Brand + Reference (${pAttrs.reference_number || pAttrs.reference || pAttrs.referenceNo})`);
        }
        if (!zweiStuecke && hasModelNo && hasBrand && cModelNo === pModelNo && cBrand === pBrand) {
          score += 90;
          if (!forCreate) hard = true;
          reasons.push(`Same Brand + Model No (${pAttrs.model_number})`);
        }

        // POSSIBLE-Signale (Score 60-79):
        // Brand+Name exact ohne Reference: koennten echte Duplikate sein,
        // koennten aber auch zwei verschiedene Items mit identischem Namen
        // sein (z.B. zwei "Patek Nautilus" ohne Reference angegeben).
        // Erscheint daher nur als Hinweis, nicht als sicherer Cluster.
        if (!zweiStuecke && hasBrand && hasName && cBrand === pBrand && cName === pName) {
          score += 60;
          reasons.push(`Same Brand + Name`);
        }

        // Gold-Fingerprint: weight ±0.5g + same karat + same item_type +
        // same category. Bei Schmuck oft das einzige Identitaets-Signal.
        if (!forCreate && !zweiStuecke && hasGoldFingerprint && pWeight > 0 && pKarat && pItemType
            && cCategory === p.categoryId
            && cKarat === pKarat && cItemType === pItemType
            && Math.abs(cWeight - pWeight) <= 0.5) {
          score += 70;
          reasons.push(`Same ${pAttrs.item_type} · ${pAttrs.weight}g · ${pAttrs.karat}`);
        }
      }

      // AI-Embedding: primaeres Bild-Signal. Robust gegen Winkel/Licht/Crop.
      // pHash wurde explizit entfernt (User-Spec 2026-05-18) — die alte
      // Hamming-Distance-Heuristik produzierte zu viele Falschalarme.
      const cEmb = candEmb;
      const pEmb = vektoren?.get(p.id) ?? p.imageEmbedding;
      if (!zweiStuecke && cEmb && cEmb.length > 0 && pEmb && pEmb.length > 0) {
        const sim = cosineSimilarity(cEmb, pEmb);
        if (forCreate) {
          // Beim Anlegen: ein Foto ist nie eine harte Warnung — nur ein Hinweis, und erst ab 0,95 (fast identisch).
          if (sim >= 0.95) { score += 60; reasons.push(`Near-identical photo (AI: ${sim.toFixed(2)})`); }
        } else if (sim >= EMBEDDING_SAME_THRESHOLD) {
          score += 100;
          reasons.push(`Same item (AI photo match: ${sim.toFixed(2)})`);
        } else if (sim >= EMBEDDING_SIMILAR_THRESHOLD) {
          score += 60;
          reasons.push(`Similar photo (AI: ${sim.toFixed(2)})`);
        }
      }

      if (score >= POSSIBLE_THRESHOLD) {
        const matchClass: 'STRONG' | 'POSSIBLE' = score >= STRONG_THRESHOLD ? 'STRONG' : 'POSSIBLE';
        results.push({ product: p, score, reasons, matchClass, hard });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, 8);
  },
}));

// ════════════════════════════════════════════════════════════════════════════
// Die Produktsuche braucht die kanonische Kategorie eines Artikels — auch dann, wenn der
// Artikel in einem Beleg steckt und nur seine `categoryId` traegt. Nur so laesst sich
// entscheiden, welche Attributschluessel fachlich sind. Statt dafuer eine zweite
// Kategorie-Quelle aufzumachen oder je Artikel nachzuschlagen, meldet sich hier die
// Auflösung an, die dieser Store ohnehin haelt: die Kategorien liegen im Speicher, der
// Zugriff ist ein Lookup, keine Abfrage.
// ════════════════════════════════════════════════════════════════════════════
// Bewusst `getCategorySchema` und nicht `getCategory`: ein Artikel, dessen Kategorie
// spaeter deaktiviert wurde, verlaere sonst seine Attributsuche, obwohl seine Daten
// unveraendert gueltig sind. Die Funktion liest den Zustand bei JEDEM Aufruf neu — es wird
// nichts eingefroren, ein Neuladen der Kategorien wirkt sofort.
registerCategoryLookup((id) => useProductStore.getState().getCategorySchema(id));
