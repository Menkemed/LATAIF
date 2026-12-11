// ════════════════════════════════════════════════════════════════════════════
// MEDIA-04A-2B1 — SQL.js media metadata coordinator.
//
// Bridges a *finalized* Rust ingest (published main + thumbnail files, verified
// by hash) into the six media_* tables in a single atomic sql.js transaction.
// Never writes image bytes into the DB, never registers a media_* table into
// the sync allowlist, never mutates products.images or any other legacy column.
//
// The service is INACTIVE outside its own test suite: no React caller wires
// it into a productive DB yet. The caller injects both the sql.js `Database`
// handle and the `MediaCommandGateway`, so tests use a temp DB + a fake
// gateway while production will bind to `getDatabase()` + `TauriMediaGateway`
// in a later slice.
// ════════════════════════════════════════════════════════════════════════════

import { priceEditVerdict, touchesPriceColumns } from '../products/price-eligibility.ts';
import { v4 as newChangeId } from 'uuid';
import { assertSkuChangeFree } from '../products/sku-unique.ts';
import { enterTransaction, leaveNestedTransaction, resetTransactionContext, isTransactionActive, nextSyncGroupSlot } from '../db/transaction-context.ts';
import { isTransactionUnhealthy } from '../db/transaction-health.ts';
import { assertOwnerKind, type MediaSecurityClass } from './media-owner.ts';
import { changelogPayload } from '../sync/changelog-payload.ts';
import {
  blobIdFor,
  dedupTokenFor,
  linkIdFor,
  mediaIdFor,
  variantIdFor,
} from './ids.ts';
import type {
  CommitResult,
  MediaBytes,
  MediaCommandGateway,
  PrepareResult,
  RustStoredDescriptor,
} from './gateway.ts';

// ── error contract ──────────────────────────────────────────────────────────
//
// Stable string codes. Every failure surfaced by the coordinator maps to one
// of these; `CoordinatorError.code` is what the caller compares against.

export type CoordinatorErrorCode =
  | 'MEDIA_INGEST_REQUEST_CONFLICT'
  | 'MEDIA_INGEST_JOB_INVALID_STATE'
  | 'MEDIA_INGEST_VERIFICATION_FAILED'
  | 'MEDIA_INGEST_FILE_MISSING'
  | 'MEDIA_INGEST_HASH_MISMATCH'
  | 'MEDIA_DB_MEDIA_CONFLICT'
  | 'MEDIA_DB_LINK_NOT_FOUND'
  | 'MEDIA_DB_ENTITY_NOT_FOUND'
  | 'MEDIA_INVALID_INPUT';

export class CoordinatorError extends Error {
  readonly code: CoordinatorErrorCode;
  constructor(code: CoordinatorErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
    this.name = 'CoordinatorError';
  }
}

// ── input DTOs ──────────────────────────────────────────────────────────────

export interface FinalizeInput {
  tenantId: string;
  branchId: string | null; // required when scopeKind='branch'; null for tenant scope
  ingestRequestId: string;
  requestHash: string; // canonical hash from prepareStockImage
  entityType: string;
  entityId: string;
  scopeKind: 'branch' | 'tenant';
  role: string;
  /**
   * Gallery position for this image (3A-R1). Both values are now real inputs,
   * frozen into the durable intent (`PendingIntentPayload.linkIntent`) before
   * the Rust core publishes anything, so recovery reproduces the EXACT slot
   * instead of guessing.
   *
   * Legal combinations are decided against the live active-link count for the
   * (tenant, scope, entity, role) slot — see `assertAppendPosition`:
   *   • first image  (activeCount = 0)  → isPrimary = true,  sortOrder = 0
   *   • append       (activeCount = N)  → isPrimary = false, sortOrder = N
   * Both default to the first-image shape when omitted.
   */
  isPrimary?: boolean;
  sortOrder?: number;
  /**
   * Durable batch grouping (3B2B-R2). When a product is created with N images
   * up front, every slot's intent carries the same `batchId` + `expectedCount`,
   * frozen into `result_json`. This makes the whole batch — and how many slots
   * it should have — recoverable from the DB alone after a restart, with no
   * dependency on a JS-side retry map. Absent for single/legacy ingests.
   */
  batch?: BatchIntent;
  securityClass?: 'public' | 'internal' | 'sensitive' | 'highly_sensitive';
  retentionClass?: 'transient' | 'standard' | 'legal_hold';
}

/** Durable batch grouping metadata, frozen into every slot's intent. */
export interface BatchIntent {
  batchId: string;
  /** How many slots (0..expectedCount-1) this batch is supposed to have. */
  expectedCount: number;
}

// ── edit-batch plan (3B2C1) ─────────────────────────────────────────────────
//
// An EXISTING gallery is edited (add/replace/remove — the UI has no reorder
// contract) as ONE durable batch: read the current gallery, freeze a
// deterministic target, prepare+publish any new images, then swap the whole
// link set in a SINGLE atomic transaction. A remove-only edit has NO new image,
// so the plan — not any per-image ingest job — is the durable SSOT.
//
// Visibility (scoped for 3B2C1): the LINK MUTATION is DB-atomic — the active
// gallery is either the full OLD set or the full NEW set, never a partial one,
// and the durable save is what promotes the new set on disk. The user-facing
// "visible switch / refresh only after the durable save" is a UI concern wired
// in 3B2C2 (no ProductDetail/ImageUpload/store activation here).

/** One live link of the gallery at freeze time (the plan's baseline). */
export interface EditBaselineLink {
  linkId: string;
  mediaId: string;
  /** Current main stored-blob hash — the conflict guard compares against it. */
  storedHash: string;
  sortOrder: number;
  isPrimary: boolean;
}

/** One slot of the desired gallery, ordered: index = final sort_order, 0 = primary. */
export type EditTargetSlot =
  /** Keep an existing gallery media at this (possibly new) slot. */
  | { source: 'keep'; mediaId: string; storedHash: string }
  /** A brand-new image: prepared+published under `requestId`; `storedHash` is
   *  its main stored hash (frozen from the prepare), `requestHash` drives the
   *  Rust commit. */
  | { source: 'new'; requestId: string; requestHash: string; storedHash: string };

/**
 * The product text/sync/audit half of an edit (3B2C2). Frozen so a restart
 * applies the EXACT same product-field update + exactly one sync changelog +
 * exactly one audit row, in the SAME transaction as the link mutation.
 */
export interface ProductEditIntent {
  /** Whitelisted column → target value (see ALLOWED_PRODUCT_EDIT_COLUMNS). */
  set: Array<[string, string | number | null]>;
  /** The baseline value of each `set` column, in the SAME order — the conflict
   *  guard. The product must be at this baseline (or already at the target),
   *  else it changed under us and the edit is refused. Stored as values (not a
   *  hash) so the guard is a plain synchronous comparison inside the tx. */
  baseline: Array<string | number | null>;
  /** Reset image_hash/description/embedding to NULL (the gallery changed, so the
   *  derived AI fields must be recomputed by the reconciler). */
  invalidateImageDerived: boolean;
  /** Emit the one durable sync changelog row (skipped when sync is off). */
  withSync: boolean;
  /** v0.8.48 — nur der mobile Edit setzt das. Traegt der Patch dann einen der drei Preise, wird die
   *  Berechtigung INNERHALB dieser Transaktion geprueft, unmittelbar bevor geschrieben wird. Der
   *  Desktop laesst das Feld weg und unterliegt der Regel nicht. */
  priceEligibilityRequired?: boolean;
  /** One audit row for the whole edit. */
  audit: { module: string; changedBy: string | null; newValueJson: string };
}

/** The full, deterministic edit plan — the durable SSOT for the whole batch. */
export interface EditPlan {
  batchId: string;
  tenantId: string;
  branchId: string | null;
  scopeKind: 'branch' | 'tenant';
  entityType: string;
  entityId: string;
  role: string;
  /** The gallery as read at freeze time, sorted 0..N-1. */
  baseline: EditBaselineLink[];
  /** The desired gallery, ordered 0..M-1 (index 0 = primary). M may be 0 only
   *  if the UI allows an empty gallery; otherwise ≥ 1. */
  target: EditTargetSlot[];
  /** Optional product text/sync/audit half — applied in the SAME tx (3B2C2). */
  productEdit?: ProductEditIntent;
  /** Canonical hash of {baseline,target,productEdit} — the plan identity. */
  planHash: string;
}

/** Product columns an edit may set — the whitelist that also guards the
 *  interpolated column names in the UPDATE from any injection. Mirrors the
 *  productStore updateProduct field map (never includes id/branch/images). */
export const ALLOWED_PRODUCT_EDIT_COLUMNS: ReadonlySet<string> = new Set([
  'category_id', 'brand', 'name', 'sku', 'quantity', 'condition',
  'storage_location', 'purchase_date', 'purchase_price', 'purchase_currency',
  'planned_sale_price', 'min_sale_price', 'max_sale_price', 'last_offer_price',
  'last_sale_price', 'stock_status', 'tax_scheme', 'expected_margin',
  'supplier_name', 'purchase_source', 'paid_from', 'source_type', 'notes',
  'scope_of_delivery', 'attributes', 'ai_corrections',
]);

/** The durable envelope stored in `media_ingest_jobs.result_json` for an edit
 *  batch. Frozen prepared descriptors per new image let recovery re-drive the
 *  publish and detect divergence without re-reading the Rust journal. */
export interface EditPlanEnvelope {
  kind: 'edit_plan';
  version: 1;
  plan: EditPlan;
  newRenditions: Array<{
    requestId: string;
    main: RustStoredDescriptor & { storage_key: string };
    thumbnail: RustStoredDescriptor & { storage_key: string };
  }>;
}

export interface EditApplyResult {
  status: 'edit_applied' | 'noop_already_applied';
  batchId: string;
}

/** Die Konvergenz eines eingefrorenen Edit-Plans gegen den HEUTIGEN Stand — dieselbe Rechnung, mit
 *  der `applyEditBatch` entscheidet (eine Quelle, kein Nachbau). `product*` ist `null`, wenn der Plan
 *  keine Produktfelder trägt. `wouldApply` = applyEditBatch liefe über die Konvergenzprüfung hinaus. */
export interface EditPlanConvergence {
  galleryAtBaseline: boolean;
  galleryAtTarget: boolean;
  productAtBaseline: boolean | null;
  productAtTarget: boolean | null;
  wouldApply: boolean;
  /** Signatur der heute aktiven Galerie (Slot, media_id, gespeicherter Hash, primär). */
  currentGallerySignature: string;
  baselineGallerySignature: string;
}

/** OWNER-WARTUNG — nur lesende Sicht auf einen gespeicherten Edit-Plan. */
export interface StoredEditPlanView {
  job: Record<string, unknown>;
  /** `null`, wenn `result_json` kein Edit-Plan ist; `corrupt`, wenn er nicht lesbar ist. */
  env: EditPlanEnvelope | null;
  corrupt: boolean;
  /** Nur für einen lesbaren Plan. */
  convergence: EditPlanConvergence | null;
}

/**
 * The frozen link position for one ingest request. Persisted inside
 * `PendingIntentPayload` so a crash/restart replays the identical slot.
 */
export interface LinkIntent {
  isPrimary: boolean;
  sortOrder: number;
}

/**
 * The shape a brand-new gallery's first entry must take. Kept as a named
 * constant because both `finalize` and `recover` reason about it, and the
 * legacy (pre-3A-R1) intent payloads that carry no `linkIntent` are known to
 * mean exactly this.
 */
export const LINK_INTENT_FIRST_IMAGE: LinkIntent = {
  isPrimary: true,
  sortOrder: 0,
};

/**
 * A "same-request" replace: finalize the new ingest exactly like a fresh
 * finalize, then deactivate the identified prior link within the same tx.
 * The old link only ever drops after the new link is durably in place.
 */
export interface ReplaceInput extends FinalizeInput {
  previousLinkId: string;
}

/**
 * MEDIA-S2 — an ingest WITHOUT a business link. The bytes become a verified media object (blob
 * generations + object + thumbnail variant); NO link is written. A later business transaction
 * links it to its owner (`media-links.ts`), together with the owner's revision — or never, in
 * which case the object stays unreachable and the existing GC contract applies.
 *
 * The intended owner TYPE and role are recorded on the job (recovery classifies by them); the
 * owner id is optional — the owner row may only come into being in that later transaction.
 */
export interface ObjectIngestInput {
  tenantId: string;
  branchId: string | null;
  scopeKind: 'branch' | 'tenant';
  ingestRequestId: string;
  requestHash: string;
  ownerType: string;
  ownerId?: string | null;
  role: string;
  securityClass?: MediaSecurityClass;
  retentionClass?: 'transient' | 'standard' | 'legal_hold';
}

export interface ObjectIngestResult {
  jobId: string;
  ingestRequestId: string;
  requestHash: string;
  state: 'ready';
  mediaId: string;
  mainBlobId: string;
  thumbnailBlobId: string;
  variantId: string;
  ownerType: string;
  main: RustStoredDescriptor & { storage_key: string };
  thumbnail: RustStoredDescriptor & { storage_key: string };
}

export interface RemoveLinkInput {
  tenantId: string;
  linkId: string;
}

// ── result DTOs ─────────────────────────────────────────────────────────────

export interface FinalizeResult {
  jobId: string;
  ingestRequestId: string;
  requestHash: string;
  state: 'ready';
  mediaId: string;
  mainBlobId: string;
  thumbnailBlobId: string;
  variantId: string;
  linkId: string;
  main: RustStoredDescriptor & { storage_key: string };
  thumbnail: RustStoredDescriptor & { storage_key: string };
  /** The gallery slot this request actually occupies (3A-R1). Frozen with the
   *  result so a later retry can be told it asked for a different position. */
  linkIntent: LinkIntent;
}

/**
 * The pre-publication intent snapshot stored in `media_ingest_jobs.result_json`
 * between `registerPendingIntent` and `finalize`. Carrying the descriptors +
 * derived storage keys here lets recovery converge from Disk alone — the DB
 * side does not depend on the Rust journal to know WHAT to reconstruct.
 */
export interface PendingIntentPayload {
  kind: 'intent';
  /**
   * Intent-payload version. Every accepted value is enumerated here and
   * validated on read; anything else fails closed.
   *   v1 — pre-3A-R1: no `linkIntent`, no `operation`. Unambiguously meant an
   *        APPEND of the first image (true/0), because that era's writer
   *        hard-enforced exactly that shape.
   *   v2 — 3A-R1: explicit `linkIntent`, still append-only.
   *   v3 — 3A-R2: explicit `operation`; `replace` additionally carries the
   *        `previousLinkId` it must retire.
   */
  intentVersion?: 1 | 2 | 3;
  /** What recovery must REDO. Absent (v1/v2) ⇒ 'append'. */
  operation?: IntentOperation;
  /** Required iff `operation === 'replace'`; forbidden otherwise. */
  previousLinkId?: string;
  main: RustStoredDescriptor & { storage_key: string };
  thumbnail: RustStoredDescriptor & { storage_key: string };
  /** Present from v2 onward. Frozen BEFORE the Rust core publishes. */
  linkIntent?: LinkIntent;
  /** Durable batch grouping (3B2B-R2). Present when this slot is part of a
   *  create-batch; enables restart recovery of the whole batch from the DB. */
  batch?: BatchIntent;
}

/** The two gallery-mutating ingest operations a durable intent can describe. */
export type IntentOperation = 'append' | 'replace' | 'object_only';

export interface RecoveryReport {
  tenantId: string;
  ingestRequestId: string;
  /** Scope of the recovered job — lets the caller tell which product's batch
   *  just advanced/completed (3B2B-R3). Absent when the row had no manifest. */
  branchId?: string | null;
  /** MEDIA-S1 — the entity the job belongs to (`requested_entity_type`/`_id`). */
  entityType?: string;
  entityId?: string;
  /** Set ONLY when `entityType === 'product'`: everything product-specific downstream (the
   *  embedding guard above all) keys off this field, so a repair or document job can never reach it. */
  productId?: string;
  role?: string;
  jobState: string;
  /** MEDIA-S1 — for `left_pending_job_blocked`: the job-local reason, as the coordinator named it. */
  errorCode?: string;
  action:
    | 'noop_already_ready'
    | 'noop_terminal_state'
    | 'finalized_from_ready_rust'
    | 'replaced_from_ready_rust'
    | 'left_pending_no_rust_result'
    | 'left_pending_no_manifest'
    | 'left_pending_replace_target_gone'
    | 'quarantined_verification_failed'
    // 3B2C1 edit-batch outcomes
    | 'edit_applied_from_plan'
    | 'noop_edit_already_applied'
    | 'left_pending_edit_baseline_changed'
    // MEDIA-S1 — the product half of a frozen edit no longer matches (fields or price eligibility)
    | 'left_pending_edit_product_changed'
    // MEDIA-S1 — this job's own frozen data cannot be converged (a coordinator validation refused
    // it). Left exactly as it is — never repaired, never forced — and the pass goes on.
    | 'left_pending_job_blocked'
    // MEDIA-S2 — an unlinked (object-only) ingest converged: object ready, still NO link
    | 'object_finalized_from_ready_rust';
}

/**
 * MEDIA-S1 — is this a failure of ONE job, so that recovery may go on with the next?
 *
 * Job-local: the coordinator's own validation refused this job's frozen data against the current
 * rows (`CoordinatorError` — e.g. `MEDIA_EDIT_KEEP_MISSING`, `MEDIA_EDIT_RENDITION_DIVERGED`, a
 * malformed resulting gallery). Such a check throws before its transaction commits, and the
 * outermost transaction is rolled back — nothing of this job remains.
 *
 * Systemic — the pass stops, as before: anything that is not a coordinator validation (SQL, IO,
 * the Rust bridge), and ANY failure while a transaction is still open (recover running inside
 * someone else's bracket cannot prove a clean rollback) or the house transaction is unhealthy.
 */
function isJobLocalRecoveryError(e: unknown): e is CoordinatorError {
  return e instanceof CoordinatorError && !isTransactionActive() && !isTransactionUnhealthy();
}

/**
 * What a durable intent tells recovery to REDO. Derived exclusively from the
 * frozen `result_json` — never guessed from the job's column set, because an
 * append and a replace are indistinguishable at the column level yet produce
 * completely different galleries.
 */
type RecoveryPlan =
  | { op: 'append'; input: FinalizeInput }
  | { op: 'replace'; input: ReplaceInput }
  | { op: 'object_only'; input: ObjectIngestInput };

// ── the ambient sql.js `Database` handle ───────────────────────────────────
//
// We type only the two calls we actually use so the coordinator stays free
// of a hard dependency on the `sql.js` types (which are not exposed at the
// project's TS layer).

interface RawDb {
  run(sql: string, params?: unknown[]): void;
  exec(sql: string, params?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
}

// ── the service ─────────────────────────────────────────────────────────────

export class MediaDbCoordinator {
  private readonly db: RawDb;
  private readonly gateway: MediaCommandGateway;

  constructor(db: RawDb, gateway: MediaCommandGateway) {
    this.db = db;
    this.gateway = gateway;
  }

  // ── read-only helpers ────────────────────────────────────────────────────

  private jobRow(
    tenantId: string,
    ingestRequestId: string,
  ): Record<string, unknown> | null {
    return firstRow(
      this.db,
      `SELECT * FROM media_ingest_jobs
        WHERE tenant_id = $t AND ingest_request_id = $r`,
      { $t: tenantId, $r: ingestRequestId },
    );
  }

  private blobGenerationRow(
    tenantId: string,
    blobId: string,
    generationNo: number,
  ): Record<string, unknown> | null {
    return firstRow(
      this.db,
      `SELECT * FROM media_blob_generations
        WHERE tenant_id = $t AND blob_id = $b AND generation_no = $g`,
      { $t: tenantId, $b: blobId, $g: generationNo },
    );
  }

  private linkRow(
    tenantId: string,
    linkId: string,
  ): Record<string, unknown> | null {
    return firstRow(
      this.db,
      `SELECT * FROM media_links
        WHERE tenant_id = $t AND link_id = $l`,
      { $t: tenantId, $l: linkId },
    );
  }

  // ── gallery helpers (3A-R1) ──────────────────────────────────────────────
  //
  // A "gallery" is every ACTIVE link sharing (tenant, scope, branch, entity,
  // role). `sort_order` carries no DB-level unique index (only `is_primary`
  // and the natural media key do), so ordering is an APPLICATION invariant
  // that these helpers own — and that also means compaction can renumber
  // rows freely without transient index collisions.

  /** All active links of one gallery slot, ordered by position. */
  private activeGalleryLinks(slot: {
    tenantId: string;
    scopeKind: 'branch' | 'tenant';
    branchId: string | null;
    entityType: string;
    entityId: string;
    role: string;
  }): Array<Record<string, unknown>> {
    const branchPred =
      slot.scopeKind === 'branch' ? `branch_id = $br` : `branch_id IS NULL`;
    const bound: Record<string, unknown> = {
      $t: slot.tenantId,
      $sk: slot.scopeKind,
      $et: slot.entityType,
      $ei: slot.entityId,
      $role: slot.role,
    };
    if (slot.scopeKind === 'branch') bound.$br = slot.branchId;
    return allRows(
      this.db,
      `SELECT link_id, media_id, sort_order, is_primary
         FROM media_links
        WHERE tenant_id = $t AND scope_kind = $sk AND ${branchPred}
          AND entity_type = $et AND entity_id = $ei AND media_role = $role
          AND deleted_at IS NULL
        ORDER BY sort_order ASC`,
      bound,
    );
  }

  /**
   * Enforce the append-only gallery contract for a NEW link:
   *   activeCount = 0  → isPrimary = true,  sortOrder = 0
   *   activeCount = N  → isPrimary = false, sortOrder = N
   * Also re-validates that the existing gallery is itself well-formed, so a
   * corrupted gallery can never be silently appended to.
   */
  private assertAppendPosition(input: FinalizeInput, intent: LinkIntent): void {
    const existing = this.activeGalleryLinks({
      tenantId: input.tenantId,
      scopeKind: input.scopeKind,
      branchId: input.branchId,
      entityType: input.entityType,
      entityId: input.entityId,
      role: input.role,
    });
    assertGalleryWellFormed(existing);
    const n = existing.length;
    const expected: LinkIntent =
      n === 0 ? { ...LINK_INTENT_FIRST_IMAGE } : { isPrimary: false, sortOrder: n };
    if (!linkIntentsEqual(intent, expected)) {
      throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
    }
  }

  // ── public API ───────────────────────────────────────────────────────────

  /**
   * Register the pre-publication intent for an ingest. Creates (or updates)
   * `media_ingest_jobs` with the full recovery manifest — scope, entity, role,
   * class + the expected main/thumbnail descriptors and derived storage keys —
   * so that a crash between checkpoint 1 (this call's save) and finalize
   * still leaves enough on-disk state to converge.
   *
   * Idempotent: repeated calls with the same request identity and prepared
   * descriptors are no-ops. Conflicting hash → MEDIA_INGEST_REQUEST_CONFLICT;
   * conflicting descriptors → MEDIA_DB_MEDIA_CONFLICT. If the job is already
   * `ready`, this is a no-op (finalize has already frozen the result).
   *
   * Writes only the job row — NO blobs, generations, objects, variants or
   * links are opened here. The Rust files are not published yet.
   */
  registerPendingIntent(input: FinalizeInput, prepared: PrepareResult): void {
    validateFinalizeInput(input);
    if (prepared.request_hash !== input.requestHash) {
      // The caller must pass through the identical hash on both fronts —
      // anything else is a programmer error, not a recoverable conflict.
      throw new CoordinatorError('MEDIA_INVALID_INPUT');
    }
    const linkIntent = linkIntentOf(input);
    const intent = intentPayloadFor(input.tenantId, prepared, linkIntent, 'append', undefined, input.batch);
    this.persistIntent(input, intent, (prior) => {
      // Position is validated exactly ONCE — when the slot is first frozen.
      // Re-validating on a resume would misread the request's own link (or a
      // concurrently appended one) as a changed gallery size.
      //
      // A BATCH intent (3B2B-R2) is exempt: its slots are registered up front,
      // before ANY of the batch's links exist, so the live active-count check
      // would wrongly reject slot 1..N-1. The batch's slot correctness is
      // enforced instead at finalize time by the gallery well-formedness
      // backstop (each slot finalizes in ascending order → a valid prefix).
      if (!prior && !input.batch) this.assertAppendPosition(input, linkIntent);
    });
  }

  /**
   * Register the pre-publication intent for a REPLACE (3A-R2).
   *
   * A replace and an append are indistinguishable at the job-column level —
   * both carry scope/entity/role/class — yet they produce entirely different
   * galleries. Without this the crash-recovery path would re-run a replace as
   * an append and duplicate the slot. So the durable payload additionally
   * freezes `operation:'replace'` and the exact `previousLinkId` to retire.
   *
   * The slot is NOT chosen here: a replace inherits the old link's exact
   * position, so it is read off the live link row and frozen. A caller that
   * explicitly asks for a different position gets MEDIA_DB_MEDIA_CONFLICT.
   */
  registerPendingReplaceIntent(input: ReplaceInput, prepared: PrepareResult): void {
    validateFinalizeInput(input);
    if (prepared.request_hash !== input.requestHash) {
      throw new CoordinatorError('MEDIA_INVALID_INPUT');
    }
    if (!input.previousLinkId) {
      throw new CoordinatorError('MEDIA_INVALID_INPUT');
    }
    const existingJob = this.jobRow(input.tenantId, input.ingestRequestId);
    if (existingJob?.state === 'ready') {
      // Already finalized — nothing left to intend.
      if (existingJob.request_hash !== input.requestHash) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
      }
      return;
    }
    // Read the slot from the live target so the frozen intent is exact.
    const inherited = this.inheritedSlotOf(input);
    const intent = intentPayloadFor(
      input.tenantId,
      prepared,
      inherited,
      'replace',
      input.previousLinkId,
    );
    this.persistIntent(input, intent, () => {
      // Nothing extra: a replace re-uses an occupied slot, so the append
      // position rule deliberately does not apply.
    });
  }

  /**
   * Shared job-row writer for both intent flavours. Enforces the identity
   * rules (hash, already-ready, prior-intent equality) and hands the caller a
   * hook that runs exactly once, before the row is written, with the prior
   * intent (if any) so it can decide whether extra validation is due.
   */
  private persistIntent(
    input: FinalizeInput,
    intent: PendingIntentPayload,
    beforeWrite: (prior: PendingIntentPayload | null) => void,
  ): void {
    const now = timestamp();
    const existing = this.jobRow(input.tenantId, input.ingestRequestId);
    if (existing) {
      if (existing.request_hash !== input.requestHash) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
      }
      if (existing.state === 'ready') {
        // Already finalized — register is a no-op. NOT a second write.
        return;
      }
      // Verify prior intent (if any) matches — descriptors, link intent,
      // operation AND replace target. Same request id + same hash but a
      // different slot/operation/target is a hard conflict, caught here
      // before any publication.
      const prior = parseCachedIntent(existing.result_json);
      if (prior && !intentsEqual(prior, intent)) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
      }
      beforeWrite(prior);
      this.db.run(
        `UPDATE media_ingest_jobs
            SET state = 'accepted',
                request_hash = $h,
                scope_kind = $sk,
                branch_id = $br,
                requested_entity_type = $et,
                requested_entity_id = $ei,
                requested_role = $role,
                security_class = $sc,
                retention_class = $rc,
                result_json = $j,
                updated_at = $now
          WHERE tenant_id = $t AND ingest_request_id = $r`,
        [
          input.requestHash,
          input.scopeKind,
          input.branchId,
          input.entityType,
          input.entityId,
          input.role,
          input.securityClass ?? 'internal',
          input.retentionClass ?? 'standard',
          JSON.stringify(intent),
          now,
          input.tenantId,
          input.ingestRequestId,
        ] as unknown[],
      );
      return;
    }
    // Fresh job: this call IS the freeze, so the same one-shot validation
    // applies here as on the resume path above.
    beforeWrite(null);
    const jobId = `job-${input.ingestRequestId}`;
    this.db.run(
      `INSERT INTO media_ingest_jobs
        (tenant_id, job_id, ingest_request_id, request_hash,
         scope_kind, branch_id,
         requested_entity_type, requested_entity_id, requested_role,
         security_class, retention_class, transform_profile,
         result_json,
         state, attempt_count, created_at, started_at, updated_at)
       VALUES
        ($t, $j, $r, $h,
         $sk, $br,
         $et, $ei, $role,
         $sc, $rc, 'stock_image',
         $intent,
         'accepted', 0, $now, $now, $now)`,
      [
        input.tenantId,
        jobId,
        input.ingestRequestId,
        input.requestHash,
        input.scopeKind,
        input.branchId,
        input.entityType,
        input.entityId,
        input.role,
        input.securityClass ?? 'internal',
        input.retentionClass ?? 'standard',
        JSON.stringify(intent),
        now,
      ] as unknown[],
    );
  }

  // ── MEDIA-S2 — ingest without a link ───────────────────────────────────────────────────────

  /** The FinalizeInput-shaped view the shared job/object writers need (entity id may be null). */
  private objectAsFinalizeShape(input: ObjectIngestInput): FinalizeInput {
    return {
      tenantId: input.tenantId, branchId: input.branchId, scopeKind: input.scopeKind,
      ingestRequestId: input.ingestRequestId, requestHash: input.requestHash,
      entityType: input.ownerType, entityId: (input.ownerId ?? null) as unknown as string, role: input.role,
      securityClass: input.securityClass ?? 'internal', retentionClass: input.retentionClass ?? 'standard',
    };
  }

  private validateObjectInput(input: ObjectIngestInput): void {
    validateFinalizeInput(this.objectAsFinalizeShape(input));
    try {
      assertOwnerKind({ tenantId: input.tenantId, scopeKind: input.scopeKind, branchId: input.branchId,
        entityType: input.ownerType, role: input.role, securityClass: input.securityClass });
    } catch (e) {
      throw new CoordinatorError('MEDIA_INVALID_INPUT', (e as { code?: string }).code ?? 'MEDIA_OWNER_INVALID');
    }
  }

  /** Freeze the object-only intent BEFORE the Rust core publishes (same checkpoint rule as append). */
  registerPendingObjectIntent(input: ObjectIngestInput, prepared: PrepareResult): void {
    this.validateObjectInput(input);
    if (prepared.request_hash !== input.requestHash) throw new CoordinatorError('MEDIA_INVALID_INPUT');
    this.persistIntent(this.objectAsFinalizeShape(input), objectIntentFor(input.tenantId, prepared), () => {});
  }

  /**
   * Publish + verify + write the media OBJECT (blob generations, object, thumbnail variant) in one
   * transaction — and NO link. Idempotent under retry; the same frozen-intent rules as `finalize`.
   */
  async finalizeObject(input: ObjectIngestInput): Promise<ObjectIngestResult> {
    this.validateObjectInput(input);
    const shape = this.objectAsFinalizeShape(input);
    const now = timestamp();
    const existing = this.jobRow(input.tenantId, input.ingestRequestId);
    if (existing) {
      if (existing.request_hash !== input.requestHash) throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
      if (existing.state === 'ready') {
        const done = parseCachedObjectResult(existing.result_json);
        if (done) return done;
        // A ready job of another kind under this id is a different request.
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_INTENT_OPERATION_MISMATCH');
      }
    }
    const prior = parseCachedIntent(existing?.result_json);
    if (prior && operationOf(prior) !== 'object_only') {
      throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_INTENT_OPERATION_MISMATCH');
    }
    const commit: CommitResult = await this.gateway.commitStockImage({
      tenantScope: input.tenantId, ingestRequestId: input.ingestRequestId, requestHash: input.requestHash,
    });
    if (prior && !intentsEqual(prior, objectIntentFor(input.tenantId, commit, { main: commit.main_storage_key, thumb: commit.thumbnail_storage_key }))) {
      throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
    }
    await this.readVerified(input.tenantId, commit.main_descriptor);
    await this.readVerified(input.tenantId, commit.thumbnail_descriptor);
    return this.withTx(() => {
      this.upsertJob(shape, commit, now);
      const mainBlobId = this.ensureBlobGeneration(input.tenantId, blobIdFor(commit.main_descriptor.hash), commit.main_descriptor, commit.main_storage_key, now);
      const thumbBlobId = this.ensureBlobGeneration(input.tenantId, blobIdFor(commit.thumbnail_descriptor.hash), commit.thumbnail_descriptor, commit.thumbnail_storage_key, now);
      const mediaId = mediaIdFor(input.ingestRequestId);
      this.ensureObject(shape, mainBlobId, mediaId, now);
      const variantId = variantIdFor(mediaId, 'thumbnail');
      this.ensureVariant(input.tenantId, variantId, mediaId, thumbBlobId, now);
      const result: ObjectIngestResult = {
        jobId: this.readJobId(input.tenantId, input.ingestRequestId),
        ingestRequestId: input.ingestRequestId, requestHash: input.requestHash, state: 'ready',
        mediaId, mainBlobId, thumbnailBlobId: thumbBlobId, variantId, ownerType: input.ownerType,
        main: { ...commit.main_descriptor, storage_key: commit.main_storage_key },
        thumbnail: { ...commit.thumbnail_descriptor, storage_key: commit.thumbnail_storage_key },
      };
      this.db.run(
        `UPDATE media_ingest_jobs
            SET state = 'ready', target_media_id = ?, target_blob_id = ?, result_json = ?,
                completed_at = ?, updated_at = ?
          WHERE tenant_id = ? AND ingest_request_id = ?`,
        [mediaId, mainBlobId, JSON.stringify({ kind: 'object_result', value: result }), now, now, input.tenantId, input.ingestRequestId] as unknown[],
      );
      return result;
    });
  }

  /**
   * Drive one full ingest to a `ready` job and an active link. Idempotent
   * under retry with the same `(tenant, ingest_request_id, request_hash)`;
   * hard-fails a request-id collision with a different hash.
   */
  async finalize(input: FinalizeInput): Promise<FinalizeResult> {
    validateFinalizeInput(input);
    const now = timestamp();

    // Idempotency check BEFORE calling into the Rust core: a frozen `ready`
    // job is returned as-is; a request-id collision with a different hash
    // aborts before we touch anything.
    const existing = this.jobRow(input.tenantId, input.ingestRequestId);
    if (existing) {
      if (existing.request_hash !== input.requestHash) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
      }
      const cached = parseCachedResult(existing.result_json);
      if (existing.state === 'ready' && cached) {
        // A retry of a finished request. If the caller EXPLICITLY asks for a
        // different slot than the one this request occupies, saying "fine,
        // here is your old result" would silently accept a changed intent —
        // so surface it instead. An omitted position is a plain retry.
        if (input.isPrimary !== undefined || input.sortOrder !== undefined) {
          const asked = linkIntentOf(input);
          const owned = cached.linkIntent ?? LINK_INTENT_FIRST_IMAGE;
          if (!linkIntentsEqual(asked, owned)) {
            throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
          }
        }
        return cached;
      }
      // Any other state falls through and re-enters the finalize path.
    }

    // The slot this call asks for. If a durable intent already froze one, THAT
    // is authoritative and the caller must match it exactly.
    const priorIntent = parseCachedIntent(existing?.result_json);
    if (priorIntent && operationOf(priorIntent) !== 'append') {
      // The durable intent says this request must RETIRE a link. Running it
      // through the plain append path would leave two links on one slot, so
      // it is refused — `replace()` is the only legal continuation.
      throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_INTENT_OPERATION_MISMATCH');
    }
    const requestedIntent = linkIntentOf(input);
    const frozenIntent = priorIntent?.linkIntent ?? null;
    if (frozenIntent && !linkIntentsEqual(frozenIntent, requestedIntent)) {
      // Same request id + same hash, different gallery position → conflict,
      // BEFORE the Rust core is asked to publish.
      throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
    }
    const linkIntent = frozenIntent ?? requestedIntent;
    // Validate the position ONLY when nothing has frozen it yet — i.e. a
    // direct finalize() with no prior checkpoint. When an intent exists the
    // slot was already validated at freeze time and re-checking would
    // misjudge a resume (the request's own link inflates the count).
    // The post-write gallery assertion inside the tx is the backstop that
    // catches any slot collision regardless of which path we took.
    if (!frozenIntent) this.assertAppendPosition(input, linkIntent);

    // Drive the Rust core to a published state, then verify both finals via
    // the same gateway. Verification is the pre-link contract: if the file
    // is missing or its bytes do not hash to the expected content, we do
    // NOT open a link and instead leave the job in a recoverable state.
    const commitResult: CommitResult = await this.gateway.commitStockImage({
      tenantScope: input.tenantId,
      ingestRequestId: input.ingestRequestId,
      requestHash: input.requestHash,
    });

    // If a previous checkpoint registered an intent, the Rust commit must
    // return exactly those descriptors — a divergence means the request
    // was re-prepared with different content and we refuse the finalize.
    if (priorIntent) {
      const nowIntent = intentPayloadFrom(input.tenantId, commitResult, linkIntent, 'append');
      if (!intentsEqual(priorIntent, nowIntent)) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
      }
    }

    const mainBytes = await this.readVerified(
      input.tenantId,
      commitResult.main_descriptor,
    );
    const thumbBytes = await this.readVerified(
      input.tenantId,
      commitResult.thumbnail_descriptor,
    );

    // The DB half is one atomic sql.js transaction. Any throw inside rolls
    // back the whole picture (no half-finished generation, no active link).
    return this.withTx(() => {
      // 1) Ensure/refresh the job intent row *inside* the tx so retries
      //    that raced with each other converge deterministically.
      this.upsertJob(input, commitResult, now);

      // 2) Blobs + generations (idempotent, existing rows validated).
      const mainBlobId = this.ensureBlobGeneration(input.tenantId, blobIdFor(commitResult.main_descriptor.hash), commitResult.main_descriptor, commitResult.main_storage_key, now);
      const thumbBlobId = this.ensureBlobGeneration(input.tenantId, blobIdFor(commitResult.thumbnail_descriptor.hash), commitResult.thumbnail_descriptor, commitResult.thumbnail_storage_key, now);

      // 3) Master media object + thumbnail variant.
      const mediaId = mediaIdFor(input.ingestRequestId);
      this.ensureObject(input, mainBlobId, mediaId, now);
      const variantId = variantIdFor(mediaId, 'thumbnail');
      this.ensureVariant(input.tenantId, variantId, mediaId, thumbBlobId, now);

      // 4) Active link at the target entity, at the frozen gallery slot.
      const linkId = linkIdFor({ ...input, mediaId });
      this.ensureLink(input, linkId, mediaId, now, linkIntent);
      // Backstop: whatever the path in, the resulting gallery must satisfy
      // the full contract. A slot collision rolls the whole tx back.
      assertGalleryWellFormed(
        this.activeGalleryLinks({
          tenantId: input.tenantId,
          scopeKind: input.scopeKind,
          branchId: input.branchId,
          entityType: input.entityType,
          entityId: input.entityId,
          role: input.role,
        }),
      );

      // 5) Freeze the successful result on the job.
      const result: FinalizeResult = {
        jobId: this.readJobId(input.tenantId, input.ingestRequestId),
        ingestRequestId: input.ingestRequestId,
        requestHash: input.requestHash,
        state: 'ready',
        mediaId,
        mainBlobId,
        thumbnailBlobId: thumbBlobId,
        variantId,
        linkId,
        main: { ...commitResult.main_descriptor, storage_key: commitResult.main_storage_key },
        thumbnail: {
          ...commitResult.thumbnail_descriptor,
          storage_key: commitResult.thumbnail_storage_key,
        },
        linkIntent: { ...linkIntent },
      };
      this.db.run(
        `UPDATE media_ingest_jobs
            SET state = 'ready',
                target_media_id = $m,
                target_blob_id  = $b,
                result_json     = $j,
                completed_at    = $now,
                updated_at      = $now
          WHERE tenant_id = $t AND ingest_request_id = $r`,
        [mediaId, mainBlobId, encodeCachedResult(result), now, input.tenantId, input.ingestRequestId] as unknown[],
      );

      // Bytes are held only for the caller's post-tx verification; nothing
      // in the DB stores them.
      void mainBytes;
      void thumbBytes;
      return result;
    });
  }

  /**
   * Replace an existing link atomically: finalize the new image first, then
   * deactivate the identified prior link within the same tx. A rollback
   * leaves the old link untouched and its bytes on disk (no GC in this slice).
   */
  async replace(input: ReplaceInput): Promise<FinalizeResult> {
    validateFinalizeInput(input);
    // Idempotency FIRST: a completed replace has already retired the previous
    // link, so re-validating it would wrongly report LINK_NOT_FOUND. The job
    // is the authority on "did this request already run".
    const existingJob = this.jobRow(input.tenantId, input.ingestRequestId);
    if (existingJob) {
      if (existingJob.request_hash !== input.requestHash) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
      }
      if (existingJob.state === 'ready') {
        const cached = parseCachedResult(existingJob.result_json);
        if (cached) return cached;
      }
    }
    // A durable replace intent, if one was frozen at checkpoint 1, is the
    // authority on WHAT this request replaces. A caller pointing the same
    // request id at a different target is a conflict — never a silent retarget.
    const frozen = parseCachedIntent(existingJob?.result_json);
    if (frozen) {
      if (operationOf(frozen) !== 'replace') {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_INTENT_OPERATION_MISMATCH');
      }
      if (frozen.previousLinkId !== input.previousLinkId) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_INTENT_TARGET_MISMATCH');
      }
    }

    // 3A-R1 slot preservation: a replace INHERITS the old link's exact
    // position. The caller may not reorder or re-flag as a side effect —
    // if it tried, that is a conflict, not a silent override.
    const inherited = this.inheritedSlotOf(input);
    const slotInput: ReplaceInput = {
      ...input,
      isPrimary: inherited.isPrimary,
      sortOrder: inherited.sortOrder,
    };

    // Ordering inside the single tx: retire the old link FIRST (its
    // deleted_at drops it out of the partial-unique primary index), then the
    // finalize path inserts the new link at the very same slot. Doing it in
    // this order is what makes "replace the primary" legal — otherwise the
    // two rows would collide on ux_ml_primary_*.
    return this.finalizeWithPreamble(
      slotInput,
      () => {
        const now = timestamp();
        this.db.run(
          `UPDATE media_links
              SET deleted_at = $now, is_primary = 0
            WHERE tenant_id = $t AND link_id = $l AND deleted_at IS NULL`,
          [now, input.tenantId, input.previousLinkId] as unknown[],
        );
      },
      inherited,
      'replace',
      input.previousLinkId,
    );
  }

  /**
   * The exact gallery slot a replace must inherit, read off the live target
   * link. Also enforces that the target really belongs to the addressed
   * (tenant, scope, branch, entity, role) — a link id alone is not enough to
   * authorise a mutation, otherwise a caller could retire another branch's or
   * another entity's link by guessing an id.
   *
   * A caller that additionally names a position must name the inherited one:
   * a replace may not reorder or re-flag as a side effect.
   */
  private inheritedSlotOf(input: ReplaceInput): LinkIntent {
    const oldLink = this.linkRow(input.tenantId, input.previousLinkId);
    if (!oldLink) {
      throw new CoordinatorError('MEDIA_DB_LINK_NOT_FOUND');
    }
    if (oldLink.deleted_at != null) {
      // Already retired — there is no slot left to inherit.
      throw new CoordinatorError('MEDIA_DB_LINK_NOT_FOUND');
    }
    if (
      oldLink.entity_type !== input.entityType ||
      oldLink.entity_id !== input.entityId ||
      oldLink.media_role !== input.role ||
      oldLink.scope_kind !== input.scopeKind ||
      (input.scopeKind === 'branch'
        ? oldLink.branch_id !== input.branchId
        : oldLink.branch_id != null)
    ) {
      throw new CoordinatorError('MEDIA_DB_LINK_NOT_FOUND');
    }
    const inherited: LinkIntent = {
      isPrimary: Number(oldLink.is_primary) === 1,
      sortOrder: Number(oldLink.sort_order),
    };
    if (input.isPrimary !== undefined || input.sortOrder !== undefined) {
      const asked = linkIntentOf(input);
      if (!linkIntentsEqual(asked, inherited)) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
      }
    }
    return inherited;
  }

  /**
   * Logical remove that PRESERVES the array semantics of the gallery.
   *
   * All inside one transaction:
   *   • retire the target link (row is kept — it is the legacy-suppression
   *     evidence and the audit trail; nothing is ever hard-deleted)
   *   • compact every higher sort_order down by one, so the remaining links
   *     stay contiguous 0..N-2
   *   • if the removed link was the primary and others remain, the link that
   *     lands at sort_order 0 becomes the new primary
   *
   * Ordering note: the target's `deleted_at` is set BEFORE any promotion, so
   * the retired row has already left the partial-unique primary index and no
   * transient collision is possible. `sort_order` carries no unique index at
   * all, so the renumbering UPDATE is collision-free by construction.
   *
   * Idempotent — removing an already-retired link is a no-op.
   */
  remove(input: RemoveLinkInput): void {
    const row = this.linkRow(input.tenantId, input.linkId);
    if (!row) throw new CoordinatorError('MEDIA_DB_LINK_NOT_FOUND');
    if (row.deleted_at != null) return;

    const slot = {
      tenantId: input.tenantId,
      scopeKind: row.scope_kind as 'branch' | 'tenant',
      branchId: row.branch_id == null ? null : String(row.branch_id),
      entityType: String(row.entity_type),
      entityId: String(row.entity_id),
      role: String(row.media_role),
    };
    const removedSort = Number(row.sort_order);
    const removedWasPrimary = Number(row.is_primary) === 1;
    const now = timestamp();

    this.withTx(() => {
      // 1) Retire the target — leaves the primary index immediately.
      this.db.run(
        `UPDATE media_links
            SET deleted_at = $now, is_primary = 0
          WHERE tenant_id = $t AND link_id = $l`,
        [now, input.tenantId, input.linkId] as unknown[],
      );

      // 2) Compact the survivors: everything above the hole moves down one.
      const branchPred =
        slot.scopeKind === 'branch' ? `branch_id = $br` : `branch_id IS NULL`;
      const params: unknown[] = [];
      params.push(removedSort, slot.tenantId, slot.scopeKind);
      if (slot.scopeKind === 'branch') params.push(slot.branchId);
      params.push(slot.entityType, slot.entityId, slot.role);
      this.db.run(
        `UPDATE media_links
            SET sort_order = sort_order - 1
          WHERE sort_order > $removed
            AND tenant_id = $t AND scope_kind = $sk AND ${branchPred}
            AND entity_type = $et AND entity_id = $ei AND media_role = $role
            AND deleted_at IS NULL`,
        params,
      );

      // 3) Promote if the primary was the one removed and links remain.
      if (removedWasPrimary) {
        const survivors = this.activeGalleryLinks(slot);
        if (survivors.length > 0) {
          const head = survivors.find((s) => Number(s.sort_order) === 0);
          if (!head) {
            // Compaction should always leave a row at 0; if not, the gallery
            // was already malformed — fail closed rather than guess.
            throw new CoordinatorError(
              'MEDIA_DB_MEDIA_CONFLICT',
              'MEDIA_GALLERY_SORT_GAP',
            );
          }
          this.db.run(
            `UPDATE media_links
                SET is_primary = 1
              WHERE tenant_id = $t AND link_id = $l`,
            [slot.tenantId, String(head.link_id)] as unknown[],
          );
        }
      }

      // 4) Whatever remains must satisfy the full gallery contract.
      assertGalleryWellFormed(this.activeGalleryLinks(slot));
    });
  }

  // ── edit-batch (3B2C1) ─────────────────────────────────────────────────

  /**
   * Durably freeze an edit plan (the SSOT for a whole add/replace/remove batch,
   * including remove-only). Stored as a single `edit_plan` job — NOT per-image
   * intents — so the plan survives a restart even when no new image exists.
   *
   * Idempotent: same batch + same `planHash` re-registers as a no-op. A
   * different plan under the same batch id (→ different planHash) is a typed
   * conflict, never a silent overwrite. Writes only the job row; publishes
   * nothing.
   */
  registerEditPlan(env: EditPlanEnvelope): void {
    const plan = env.plan;
    if (plan.scopeKind === 'branch' && !plan.branchId) throw new CoordinatorError('MEDIA_INVALID_INPUT');
    if (!/^[0-9a-f]{64}$/.test(plan.planHash)) throw new CoordinatorError('MEDIA_INVALID_INPUT');
    const irid = editRequestId(plan.batchId);
    const now = timestamp();
    const existing = this.jobRow(plan.tenantId, irid);
    const encoded = JSON.stringify(env);
    if (existing) {
      if (existing.request_hash !== plan.planHash) {
        // Same batch id, different plan identity → hard conflict.
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_EDIT_PLAN_CONFLICT');
      }
      if (existing.state === 'ready') return; // already applied — nothing to re-intend
      const prior = parseCachedEditPlan(existing.result_json);
      if (prior && prior.plan.planHash !== plan.planHash) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MEDIA_EDIT_PLAN_CONFLICT');
      }
      this.db.run(
        `UPDATE media_ingest_jobs
            SET state = 'accepted', request_hash = $h, scope_kind = $sk, branch_id = $br,
                requested_entity_type = $et, requested_entity_id = $ei, requested_role = $role,
                security_class = 'internal', retention_class = 'standard',
                result_json = $j, updated_at = $now
          WHERE tenant_id = $t AND ingest_request_id = $r`,
        [plan.planHash, plan.scopeKind, plan.branchId, plan.entityType, plan.entityId, plan.role, encoded, now, plan.tenantId, irid] as unknown[],
      );
      return;
    }
    this.db.run(
      `INSERT INTO media_ingest_jobs
        (tenant_id, job_id, ingest_request_id, request_hash, scope_kind, branch_id,
         requested_entity_type, requested_entity_id, requested_role,
         security_class, retention_class, transform_profile, result_json,
         state, attempt_count, created_at, started_at, updated_at)
       VALUES ($t, $j, $r, $h, $sk, $br, $et, $ei, $role, 'internal', 'standard', 'stock_image', $j2, 'accepted', 0, $now, $now, $now)`,
      [plan.tenantId, `job-${irid}`, irid, plan.planHash, plan.scopeKind, plan.branchId, plan.entityType, plan.entityId, plan.role, encoded, now] as unknown[],
    );
  }

  /**
   * Apply a frozen edit plan atomically. Convergence rules (drive recovery too):
   *   • current gallery == TARGET   → already applied (save may have been lost
   *     after a successful tx); just mark the job ready. Idempotent.
   *   • current gallery == BASELINE → apply the plan.
   *   • otherwise                   → the baseline changed under us → conflict.
   *     Never publish, never mutate, never revive a removed link.
   *
   * The whole link swap — retire removed, reposition kept, insert new, one
   * primary at slot 0, contiguous 0..N-1 — is ONE sql.js transaction. A crash
   * before it leaves the OLD gallery; a crash after the tx but before the
   * durable save re-converges here (current==target → mark ready). Product
   * media stays strictly (tenant, branch, entity, role)-scoped.
   */
  async applyEditBatch(env: EditPlanEnvelope): Promise<EditApplyResult> {
    const plan = env.plan;
    const irid = editRequestId(plan.batchId);
    const job = this.jobRow(plan.tenantId, irid);
    if (job?.state === 'ready') return { status: 'noop_already_applied', batchId: plan.batchId };

    const scope = {
      tenantId: plan.tenantId, scopeKind: plan.scopeKind, branchId: plan.branchId,
      entityType: plan.entityType, entityId: plan.entityId, role: plan.role,
    };
    const { conv, current } = this.editConvergenceWithRows(plan);

    // Gallery must be at its frozen BASELINE (normal) or already at the TARGET
    // (a prior tx that never durably saved) — anything else changed under us.
    if (!conv.galleryAtBaseline && !conv.galleryAtTarget) {
      throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MEDIA_EDIT_BASELINE_CHANGED');
    }
    // Product half (3B2C2): the product must be at its baseline or already at
    // the target — else the product row changed under us.
    // MEDIA-S1 — and it exists ONLY for a product: a product edit riding on any other entity is refused.
    if (plan.productEdit && plan.entityType !== 'product') {
      throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MEDIA_EDIT_PRODUCT_BASELINE_CHANGED');
    }
    if (plan.productEdit && !conv.productAtBaseline && !conv.productAtTarget) {
      throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MEDIA_EDIT_PRODUCT_BASELINE_CHANGED');
    }
    // "Nothing to do" is ONLY job.state==='ready' (checked at the top). Here the
    // job is still accepted, so we (re)apply idempotently: a save-loss after a
    // prior tx dropped its changelog/audit too, so re-running writes them once.

    // Commit + verify every NEW image BEFORE the tx (mirrors finalize). A
    // divergence from the frozen prepared descriptor fails closed.
    const commits = new Map<string, CommitResult>();
    for (const slot of plan.target) {
      if (slot.source !== 'new') continue;
      const commit = await this.gateway.commitStockImage({
        tenantScope: plan.tenantId, ingestRequestId: slot.requestId, requestHash: slot.requestHash,
      });
      if (commit.main_descriptor.hash !== slot.storedHash) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_EDIT_RENDITION_DIVERGED');
      }
      await this.readVerified(plan.tenantId, commit.main_descriptor);
      await this.readVerified(plan.tenantId, commit.thumbnail_descriptor);
      commits.set(slot.requestId, commit);
    }

    const now = timestamp();
    const branchPred = plan.scopeKind === 'branch' ? 'branch_id = $br' : 'branch_id IS NULL';
    const curByMedia = new Map(current.map((r) => [String(r.media_id), r]));
    const targetMediaIds = new Set(plan.target.map((s) => (s.source === 'keep' ? s.mediaId : mediaIdFor(s.requestId))));

    this.withTx(() => {
      // 1) Drop every current primary flag first so no transient collision on
      //    the partial-unique primary index while we reshuffle.
      const clearBound: Record<string, unknown> = { $t: plan.tenantId, $sk: plan.scopeKind, $et: plan.entityType, $ei: plan.entityId, $role: plan.role };
      if (plan.scopeKind === 'branch') clearBound.$br = plan.branchId;
      this.dbRun(
        `UPDATE media_links SET is_primary = 0
          WHERE tenant_id = $t AND scope_kind = $sk AND ${branchPred}
            AND entity_type = $et AND entity_id = $ei AND media_role = $role AND deleted_at IS NULL`,
        clearBound,
      );

      // 2) Retire removed links (kept row = audit + legacy-suppression proof).
      for (const [mediaId, row] of curByMedia) {
        if (targetMediaIds.has(mediaId)) continue;
        this.db.run(`UPDATE media_links SET deleted_at = $now, is_primary = 0 WHERE tenant_id = $t AND link_id = $l`,
          [now, plan.tenantId, String(row.link_id)] as unknown[]);
      }

      // 3) Place every target slot in order (primary set last).
      plan.target.forEach((slot, i) => {
        if (slot.source === 'keep') {
          const row = curByMedia.get(slot.mediaId);
          if (!row) throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MEDIA_EDIT_KEEP_MISSING');
          this.db.run(`UPDATE media_links SET sort_order = $so, is_primary = 0 WHERE tenant_id = $t AND link_id = $l`,
            [i, plan.tenantId, String(row.link_id)] as unknown[]);
        } else {
          const commit = commits.get(slot.requestId)!;
          const input: FinalizeInput = {
            tenantId: plan.tenantId, branchId: plan.branchId, ingestRequestId: slot.requestId,
            requestHash: slot.requestHash, entityType: plan.entityType, entityId: plan.entityId,
            scopeKind: plan.scopeKind, role: plan.role, isPrimary: false, sortOrder: i,
            securityClass: 'internal', retentionClass: 'standard',
          };
          const mainBlobId = this.ensureBlobGeneration(plan.tenantId, blobIdFor(commit.main_descriptor.hash), commit.main_descriptor, commit.main_storage_key, now);
          const thumbBlobId = this.ensureBlobGeneration(plan.tenantId, blobIdFor(commit.thumbnail_descriptor.hash), commit.thumbnail_descriptor, commit.thumbnail_storage_key, now);
          const mediaId = mediaIdFor(slot.requestId);
          this.ensureObject(input, mainBlobId, mediaId, now);
          const variantId = variantIdFor(mediaId, 'thumbnail');
          this.ensureVariant(plan.tenantId, variantId, mediaId, thumbBlobId, now);
          const linkId = linkIdFor({ ...input, mediaId });
          this.ensureLink(input, linkId, mediaId, now, { isPrimary: false, sortOrder: i });
        }
      });

      // 4) Promote the slot-0 link to primary (N>0). N==0 leaves no primary.
      if (plan.target.length > 0) {
        const head = plan.target[0];
        const headMediaId = head.source === 'keep' ? head.mediaId : mediaIdFor(head.requestId);
        const linkId = head.source === 'keep'
          ? String(curByMedia.get(headMediaId)!.link_id)
          : linkIdFor({ tenantId: plan.tenantId, scopeKind: plan.scopeKind, branchId: plan.branchId, entityType: plan.entityType, entityId: plan.entityId, role: plan.role, mediaId: headMediaId });
        this.db.run(`UPDATE media_links SET is_primary = 1 WHERE tenant_id = $t AND link_id = $l`, [plan.tenantId, linkId] as unknown[]);
      }

      // 5) The resulting gallery must satisfy the full contract.
      assertGalleryWellFormed(this.activeGalleryLinks(scope));

      // AI-OPT 1b — Beschreibung/Embedding/Schlüssel eines Artikels gehören zum INHALT seines Hauptfotos. Sie werden
      // nur verworfen, wenn sich dieser Inhalt ändert (anderes Hauptfoto, Hauptfoto entfernt); ein weiteres Foto
      // hinzufügen, entfernen oder umsortieren hinter dem Hauptfoto lässt sie stehen — auch auf dem Handy-Weg.
      let hauptfotoGeaendert = false;
      if (plan.entityType === 'product') {
        const vorher = current.find((r) => Number(r.is_primary) === 1);
        const vorherHash = vorher ? String(vorher.stored_blob_hash ?? '') : '';
        const kopf = plan.target[0];
        const nachherHash = !kopf ? ''
          : kopf.source === 'keep' ? String(curByMedia.get(kopf.mediaId)?.stored_blob_hash ?? '')
          : String(kopf.storedHash ?? '');
        hauptfotoGeaendert = vorherHash !== nachherHash || vorherHash === '';
      }

      // 6) Product half (3B2C2): fields + exactly one changelog + one audit,
      //    in THIS same transaction as the link mutation.
      if (plan.productEdit) {
        const pe = plan.entityType === 'product' ? { ...plan.productEdit, invalidateImageDerived: hauptfotoGeaendert } : plan.productEdit;
        this.applyProductEditInTx(plan, pe, now);
      } else if (hauptfotoGeaendert && allRows(this.db, 'PRAGMA table_info(products)', {}).some((c) => String(c.name) === 'image_embedding')) {
        // Reine Galerie-Änderung mit neuem Hauptfoto (z. B. vom Handy): die alten KI-Daten passen nicht mehr.
        this.db.run('UPDATE products SET image_hash = NULL, image_description = NULL, image_embedding = NULL WHERE id = ?', [plan.entityId] as unknown[]);
      }

      // 7) Freeze the job as applied (result_json keeps the plan; state=ready
      //    makes a re-run a pure no-op).
      this.markEditReady(plan, irid);
    });
    return { status: 'edit_applied', batchId: plan.batchId };
  }

  /** Die Konvergenzrechnung von `applyEditBatch` (Galerie + Produkthälfte), plus die heute aktiven
   *  Galeriezeilen, die applyEditBatch für den Tausch weiterverwendet. Liest nur. */
  private editConvergenceWithRows(plan: EditPlan, full = false): { conv: EditPlanConvergence; current: Array<Record<string, unknown>> } {
    const current = this.activeGalleryWithHash({
      tenantId: plan.tenantId, scopeKind: plan.scopeKind, branchId: plan.branchId,
      entityType: plan.entityType, entityId: plan.entityId, role: plan.role,
    });
    const curSig = gallerySignature(current.map((r) => ({
      mediaId: String(r.media_id), storedHash: String(r.stored_blob_hash),
      sortOrder: Number(r.sort_order), isPrimary: Number(r.is_primary) === 1,
    })));
    const tgtSig = gallerySignature(targetGallery(plan));
    const baseSig = gallerySignature(plan.baseline.map((b) => ({
      mediaId: b.mediaId, storedHash: b.storedHash, sortOrder: b.sortOrder, isPrimary: b.isPrimary,
    })));
    const galleryAtBaseline = curSig === baseSig;
    const galleryAtTarget = curSig === tgtSig;
    // Die Produkthälfte gibt es nur an einem Produkt (MEDIA-S1); an etwas anderem würde applyEditBatch abweisen.
    // Wie bisher wird die Produktzeile für applyEditBatch erst gelesen, wenn die Galerie passt (`full` = die
    // Wartungssicht will beide Hälften sehen).
    const needProduct = plan.productEdit && plan.entityType === 'product' && (full || galleryAtBaseline || galleryAtTarget);
    const productState = needProduct ? this.productEditState(plan) : null;
    const productOk = !plan.productEdit || (productState != null && (productState.atBaseline || productState.atTarget));
    return {
      current,
      conv: {
        galleryAtBaseline, galleryAtTarget,
        productAtBaseline: productState ? productState.atBaseline : null,
        productAtTarget: productState ? productState.atTarget : null,
        wouldApply: (galleryAtBaseline || galleryAtTarget) && productOk,
        currentGallerySignature: curSig,
        baselineGallerySignature: baseSig,
      },
    };
  }

  /**
   * OWNER-WARTUNG — nur lesend: der gespeicherte Job zu `ingestRequestId`, sein eingefrorener Edit-Plan
   * und die Konvergenz gegen den heutigen Stand (dieselbe Rechnung wie applyEditBatch). Schreibt nichts,
   * ruft Rust nicht auf. `null`, wenn es den Job nicht gibt.
   */
  inspectStoredEditPlan(tenantId: string, ingestRequestId: string): StoredEditPlanView | null {
    const job = this.jobRow(tenantId, ingestRequestId);
    if (!job) return null;
    let env: EditPlanEnvelope | null = null;
    let corrupt = false;
    try { env = parseCachedEditPlan(job.result_json); } catch { corrupt = true; }
    return { job, env, corrupt, convergence: env ? this.editConvergenceWithRows(env.plan, true).conv : null };
  }

  /** Current product row is at the plan's baseline / already at the target for
   *  the frozen `set` columns (synchronous value comparison — no hashing). */
  private productEditState(plan: EditPlan): { atBaseline: boolean; atTarget: boolean } {
    const pe = plan.productEdit!;
    if (pe.set.length === 0) return { atBaseline: true, atTarget: true }; // gallery-only edit
    const cols = pe.set.map(([c]) => c); // whitelisted → safe to interpolate
    const row = firstRow(this.db, `SELECT ${cols.join(', ')} FROM products WHERE id = $id`, { $id: plan.entityId });
    const cur = cols.map((c) => (row ? (row[c] ?? null) : null));
    return {
      atBaseline: valuesEqual(cur, pe.baseline),
      atTarget: valuesEqual(cur, pe.set.map(([, v]) => v)),
    };
  }

  /** Apply the product text fields + exactly one sync changelog + one audit row.
   *  Column names come from a fixed whitelist (validated at parse time), so the
   *  interpolation is injection-safe.
   *
   *  `ctx` is the minimal identity the write needs — an `EditPlan` satisfies it
   *  structurally (the media edit path), and the product-text-only path
   *  (`applyProductTextEditDurably`) hands in the same three fields directly. */
  private applyProductEditInTx(ctx: { entityId: string; branchId: string | null; batchId: string }, pe: ProductEditIntent, now: string): void {
    // Der Einkaufspreis ist Pflicht (products.purchase_price NOT NULL; „kein Einkaufspreis" ist 0).
    // Ein geleerter Wert wird HIER mit festem Code abgewiesen statt erst an der Datenbank — innerhalb
    // der Transaktion, also ohne dass Bilder oder andere Felder teilweise uebernommen werden.
    if (pe.set.some(([c, v]) => c === 'purchase_price' && (v === null || v === undefined))) {
      throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MOBILE_EDIT_PURCHASE_PRICE_REQUIRED');
    }
    // v0.8.48 §6 — die verbindliche Preisberechtigung. Sie wird HIER geprueft, in derselben
    // Transaktion, in der der UPDATE laeuft: zwischen einer frueheren Pruefung und dem Schreiben
    // koennte sonst ein Verkauf, ein Einkauf oder ein Lot entstehen, und der Preis wuerde an einem
    // Artikel geaendert, der inzwischen an einem Geschaeftsvorgang haengt.
    if (pe.priceEligibilityRequired && touchesPriceColumns(pe.set)) {
      const verdict = priceEditVerdict(ctx.entityId, pe.set.map(([c]) => c), (sql, params) => {
        const rows = this.db.exec(sql, params as unknown[]);
        return rows.length && rows[0].values.length ? Number(rows[0].values[0][0]) : -1;
      });
      if (!verdict.allowed) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MOBILE_PRICE_NOT_ELIGIBLE');
      }
    }
    // D7 — ändert die Bearbeitung, was eine Rechnung über den Artikel druckt, werden die Angaben VORHER in jede
    // Rechnungszeile eingefroren, die sie noch nicht trägt (nicht stornierte Rechnungen). Dieselbe Transaktion:
    // ein Nachdruck zeigt danach, was beim Verkauf auf der Rechnung stand; scheitert unten die SKU, rollt es mit zurück.
    if (pe.set.some(([c]) => INVOICE_PRINT_COLUMNS.includes(c)) && hasInvoiceSnapshotColumn(this.db)) {
      this.freezeInvoicePrintInTx(ctx.entityId, ctx.branchId, pe.withSync, now);
    }
    // SKU-UNIQUE — im selben Schritt wie das UPDATE: eine geänderte SKU, die schon an einem anderen Artikel steht,
    // wird nie geschrieben (die Transaktion rollt zurück, nichts wird durabel).
    const skuNeu = pe.set.find(([c]) => c === 'sku');
    if (skuNeu) {
      const rows = (sql: string, params: unknown[]) => { const r = this.db.exec(sql, params as never); return r.length ? r[0].values.map((v) => zip(r[0].columns, v)) : []; };
      assertSkuChangeFree(rows, skuNeu[1], ctx.entityId);
    }
    const parts: string[] = pe.set.map(([c]) => `${c} = ?`);
    const vals: unknown[] = pe.set.map(([, v]) => v);
    if (pe.invalidateImageDerived) parts.push('image_hash = NULL', 'image_description = NULL', 'image_embedding = NULL');
    parts.push('updated_at = ?'); vals.push(now);
    vals.push(ctx.entityId);
    // `parts` always contains updated_at, so the SET clause is never empty even
    // for a gallery-only edit (set = []).
    this.db.run(`UPDATE products SET ${parts.join(', ')} WHERE id = ?`, vals);
    if (pe.withSync) {
      // Echo the full row (sync replicates the whole record, like trackChange) — minus the columns a
      // changelog entry never carries (SYNC-SLIM: the AI vector), exactly as trackChange does.
      const full = firstRow(this.db, `SELECT * FROM products WHERE id = $id`, { $id: ctx.entityId }) ?? {};
      const g = nextSyncGroupSlot(newChangeId);   // B2-G1 — dieselbe Gruppe wie die übrigen Einträge der Transaktion
      this.db.run(
        // B2-I1 — dieselbe dauerhafte Änderungskennung wie trackChange, in derselben Zeile und Transaktion.
        `INSERT INTO sync_changelog (table_name, record_id, branch_id, action, data, synced, created_at, change_id, group_id, group_seq, group_size)
         VALUES ('products', ?, ?, 'update', ?, 0, ?, ?, ?, ?, ?)`,
        [ctx.entityId, ctx.branchId, JSON.stringify(changelogPayload('products', full)), now, newChangeId(), g.groupId, g.seq, g.size] as unknown[],
      );
    }
    // Deterministic audit id per batch → a save-loss retry never doubles it.
    this.db.run(
      `INSERT INTO audit_log (id, branch_id, module, entity_type, entity_id, action_type, field_name, old_value, new_value, changed_by, changed_at)
       VALUES (?, ?, ?, 'products', ?, 'UPDATE', NULL, NULL, ?, ?, ?)`,
      [`audit-edit-${ctx.batchId}`, ctx.branchId, pe.audit.module, ctx.entityId, pe.audit.newValueJson, pe.audit.changedBy, now] as unknown[],
    );
  }

  /** D7 — die Druckangaben des Artikels (Stand VOR der Bearbeitung) in seine noch ungefrorenen Rechnungszeilen. */
  private freezeInvoicePrintInTx(productId: string, branchId: string | null, withSync: boolean, now: string): void {
    const cur = firstRow(this.db, `SELECT brand, name, sku, category_id, condition, attributes FROM products WHERE id = $id`, { $id: productId });
    if (!cur) return;
    let attributes: unknown = null;
    try { attributes = typeof cur.attributes === 'string' && cur.attributes ? JSON.parse(cur.attributes) : null; } catch { attributes = null; }
    const snapshot = JSON.stringify({
      brand: cur.brand ?? null, name: cur.name ?? null, sku: cur.sku ?? null, categoryId: cur.category_id ?? null,
      condition: cur.condition ?? null, attributes, frozenAt: now,
    });
    const lineIds = allRows(this.db,
      `SELECT il.id FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
        WHERE il.product_id = $id AND il.product_snapshot IS NULL AND i.status != 'CANCELLED'`, { $id: productId })
      .map((r) => String(r.id));
    for (const lineId of lineIds) {
      this.db.run(`UPDATE invoice_lines SET product_snapshot = ? WHERE id = ? AND product_snapshot IS NULL`, [snapshot, lineId] as unknown[]);
      if (withSync) {
        const full = firstRow(this.db, `SELECT * FROM invoice_lines WHERE id = $id`, { $id: lineId }) ?? {};
        const g = nextSyncGroupSlot(newChangeId);   // B2-G1
        this.db.run(
          `INSERT INTO sync_changelog (table_name, record_id, branch_id, action, data, synced, created_at, change_id, group_id, group_seq, group_size)
           VALUES ('invoice_lines', ?, ?, 'update', ?, 0, ?, ?, ?, ?, ?)`,
          [lineId, branchId, JSON.stringify(full), now, newChangeId(), g.groupId, g.seq, g.size] as unknown[],
        );
      }
    }
  }

  /**
   * MEDIA-EDIT-PRESERVE — apply a PRODUCT-TEXT-ONLY edit durably, in ONE tx, and
   * NEVER read, retire, reshuffle or otherwise touch `media_links`.
   *
   * This is the write behind a ProductDetail save where the user did not change
   * any image (media not dirty). The old edit path always reconciled the gallery
   * from the UI's `srcs` list — for a mobile product that list is empty
   * (`products.images = '[]'`, gallery lives only in `media_links`), so a pure
   * text save reconciled the gallery to EMPTY and soft-deleted the photo. Here
   * there is no gallery step at all, so the gallery is provably preserved
   * regardless of its state (loading / error / missing-primary / concurrently
   * changed by another path). The contract: no media intent → no reconciliation.
   *
   * Idempotent: the deterministic `audit-edit-<batchId>` row makes a replay a
   * no-op. Baseline-guarded: if the product moved off both the frozen baseline
   * and the target under us, the edit is refused (MEDIA_EDIT_BASELINE_CHANGED)
   * rather than forcing a stale write.
   */
  applyProductTextEditDurably(input: {
    tenantId: string; branchId: string | null; entityId: string; batchId: string;
    productEdit: ProductEditIntent;
  }): { status: 'edited' | 'noop_already_applied' } {
    return this.withTx(() => {
      const replay = firstRow(this.db, `SELECT 1 AS hit FROM audit_log WHERE id = $id`, { $id: `audit-edit-${input.batchId}` });
      if (replay) return { status: 'noop_already_applied' as const };
      const pe = input.productEdit;
      // Conflict guard (mirrors productEditState): the product must be at the
      // frozen baseline, or already at the target (a converged replay). Anything
      // else changed under us → refuse, never force a stale text write.
      const cols = pe.set.map(([c]) => c);
      if (cols.length > 0) {
        const row = firstRow(this.db, `SELECT ${cols.join(', ')} FROM products WHERE id = $id`, { $id: input.entityId });
        const cur = cols.map((c) => (row ? (row[c] ?? null) : null));
        const atBaseline = valuesEqual(cur, pe.baseline);
        const atTarget = valuesEqual(cur, pe.set.map(([, v]) => v));
        if (!atBaseline && !atTarget) throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MEDIA_EDIT_BASELINE_CHANGED');
      }
      this.applyProductEditInTx({ entityId: input.entityId, branchId: input.branchId, batchId: input.batchId }, pe, timestamp());
      return { status: 'edited' as const };
    });
  }

  /** The current gallery as an edit-plan baseline (scope-exact). Read under the
   *  ops-lock+lease at freeze time so the plan pins the exact starting point. */
  readGalleryBaseline(scope: {
    tenantId: string; scopeKind: 'branch' | 'tenant'; branchId: string | null;
    entityType: string; entityId: string; role: string;
  }): EditBaselineLink[] {
    return this.activeGalleryWithHash(scope).map((r) => ({
      linkId: String(r.link_id),
      mediaId: String(r.media_id),
      storedHash: String(r.stored_blob_hash),
      sortOrder: Number(r.sort_order),
      isPrimary: Number(r.is_primary) === 1,
    }));
  }

  private markEditReady(plan: EditPlan, irid: string): void {
    const now = timestamp();
    this.db.run(
      `UPDATE media_ingest_jobs SET state = 'ready', completed_at = $now, updated_at = $now
        WHERE tenant_id = $t AND ingest_request_id = $r`,
      [now, plan.tenantId, irid] as unknown[],
    );
  }

  private dbRun(sql: string, bound: Record<string, unknown>): void {
    const { sql: compiled, values } = paramsToPositional(sql, bound);
    this.db.run(compiled, values);
  }

  /** The active gallery joined down to each link's current main stored hash —
   *  the shape the edit conflict guard compares against the plan. */
  private activeGalleryWithHash(scope: {
    tenantId: string; scopeKind: 'branch' | 'tenant'; branchId: string | null;
    entityType: string; entityId: string; role: string;
  }): Array<Record<string, unknown>> {
    const branchPred = scope.scopeKind === 'branch' ? 'l.branch_id = $br' : 'l.branch_id IS NULL';
    const bound: Record<string, unknown> = { $t: scope.tenantId, $sk: scope.scopeKind, $et: scope.entityType, $ei: scope.entityId, $role: scope.role };
    if (scope.scopeKind === 'branch') bound.$br = scope.branchId;
    return allRows(
      this.db,
      `SELECT l.link_id, l.media_id, l.sort_order, l.is_primary, g.stored_blob_hash
         FROM media_links l
         JOIN media_objects o ON o.tenant_id = l.tenant_id AND o.media_id = l.media_id AND o.deleted_at IS NULL
         JOIN media_blobs b ON b.tenant_id = o.tenant_id AND b.blob_id = o.master_blob_id AND b.deleted_at IS NULL AND b.blob_status = 'present'
         JOIN media_blob_generations g ON g.tenant_id = b.tenant_id AND g.blob_id = b.blob_id AND g.generation_no = b.current_generation_no AND g.gen_status = 'available' AND g.deleted_at IS NULL
        WHERE l.tenant_id = $t AND l.scope_kind = $sk AND ${branchPred}
          AND l.entity_type = $et AND l.entity_id = $ei AND l.media_role = $role AND l.deleted_at IS NULL
        ORDER BY l.sort_order ASC`,
      bound,
    );
  }

  /**
   * Reconcile every job on the local DB against the Rust core, driving each
   * non-terminal one to a durably consistent DB state. Not a probe — a real
   * writer that shares the same atomic sql.js tx path finalize() uses.
   *
   * The recovery manifest lives in `media_ingest_jobs` itself: `tenant_id`,
   * `ingest_request_id`, `request_hash`, `scope_kind`, `branch_id`,
   * `requested_entity_type/_id/_role`, `security_class`, `retention_class`
   * are frozen at finalize-time by `upsertJob`, so recover can rebuild the
   * exact `FinalizeInput` after a restart. `isPrimary`/`sortOrder` are not
   * persisted (no schema slot for them) and recover defaults them to the
   * common case (primary=1, sort_order=0); the frozen `result_json` of a
   * ready job preserves the resolved link identity so a re-finalize is a
   * pure no-op.
   *
   * - job.state='ready'                      → noop_already_ready
   * - job in a terminal error state          → noop_terminal_state
   * - job manifest incomplete                → left_pending_no_manifest
   * - Rust commit + verification succeed     → finalized_from_ready_rust
   * - Rust commit fails (no journal on disk) → left_pending_no_rust_result
   * - Verification fails (missing/mismatch)  → quarantined_verification_failed
   */
  async recover(): Promise<RecoveryReport[]> {
    // Order by the frozen slot ascending so a create-batch finalizes 0,1,2,…:
    // each intermediate gallery is then a valid prefix and the finalize
    // well-formedness backstop never trips on a transient gap. Jobs without a
    // resolvable slot sort last; ties keep a stable order.
    const rows = allRows(this.db, `SELECT * FROM media_ingest_jobs`).slice().sort((a, b) => {
      return recoverySortKey(a) - recoverySortKey(b);
    });
    const out: RecoveryReport[] = [];
    for (const r of rows) {
      const tenantId = String(r.tenant_id);
      const irid = String(r.ingest_request_id);
      const state = String(r.state);
      // MEDIA-S1 — recovery distinguishes the owner: only a PRODUCT job carries `productId`.
      // Before, every job's entity id was reported as a product id, so a finished non-product
      // ingest would have been fed to the product embedding.
      const entityType = r.requested_entity_type == null ? undefined : String(r.requested_entity_type);
      const entityId = r.requested_entity_id == null ? undefined : String(r.requested_entity_id);
      const scope = {
        branchId: r.branch_id == null ? null : String(r.branch_id),
        entityType,
        entityId,
        productId: entityType === 'product' ? entityId : undefined,
        role: r.requested_role == null ? undefined : String(r.requested_role),
      };
      if (state === 'ready') {
        out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'noop_already_ready' });
        continue;
      }
      if (state === 'failed' || state === 'quarantined' || state === 'expired') {
        out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'noop_terminal_state' });
        continue;
      }
      // ── edit-batch plan (3B2C1) — distinct from append/replace/create ──
      let editEnv: EditPlanEnvelope | null = null;
      try { editEnv = parseCachedEditPlan(r.result_json); } catch { editEnv = null; }
      if (editEnv) {
        try {
          const res = await this.applyEditBatch(editEnv);
          out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: res.status === 'noop_already_applied' ? 'noop_edit_already_applied' : 'edit_applied_from_plan' });
        } catch (e) {
          const err = e as { code?: string; message?: string };
          const code = err.message ?? err.code ?? '';
          if (code === 'MEDIA_EDIT_BASELINE_CHANGED') {
            // The gallery moved under the plan — never force a stale edit onto it.
            out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'left_pending_edit_baseline_changed' });
          } else if (code === 'MEDIA_EDIT_PRODUCT_BASELINE_CHANGED' || code === 'MOBILE_PRICE_NOT_ELIGIBLE') {
            // MEDIA-S1 — the PRODUCT half moved under the plan (a later edit changed the fields, or
            // the price may no longer be changed). Same rule as the gallery: never force it, never
            // mutate — leave it pending. Before, this code fell through to `throw` and aborted the
            // WHOLE recovery pass on every start (field finding: one such job since 25.08.2026).
            out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'left_pending_edit_product_changed' });
          } else if (code === 'MEDIA_INGEST_FILE_MISSING' || code === 'MEDIA_INGEST_HASH_MISMATCH' || code === 'MEDIA_INGEST_VERIFICATION_FAILED') {
            this.markJobQuarantined(tenantId, irid, code);
            out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'quarantined_verification_failed' });
          } else if (code === 'MEDIA_INGEST_NOT_FOUND' || code === 'MEDIA_INGEST_INVALID_STATE') {
            out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'left_pending_no_rust_result' });
          } else if (isJobLocalRecoveryError(e)) {
            out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'left_pending_job_blocked', errorCode: code });
          } else {
            throw e;
          }
        }
        continue;
      }
      const plan = this.resolvePlanFromJobRow(r);
      if (!plan) {
        out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'left_pending_no_manifest' });
        continue;
      }
      try {
        if (plan.op === 'object_only') {
          // MEDIA-S2 — converge the OBJECT only. No link, so nothing product-specific follows:
          // the report carries no productId, and the embedding hook never sees it.
          await this.finalizeObject(plan.input);
          out.push({ tenantId, ingestRequestId: irid, ...scope, productId: undefined, jobState: state, action: 'object_finalized_from_ready_rust' });
        } else if (plan.op === 'replace') {
          await this.replace(plan.input);
          out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'replaced_from_ready_rust' });
        } else {
          await this.finalize(plan.input);
          out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'finalized_from_ready_rust' });
        }
      } catch (e) {
        const err = e as { code?: string; message?: string };
        const code = err.code ?? err.message ?? '';
        if (code === 'MEDIA_DB_LINK_NOT_FOUND') {
          // A frozen replace whose target vanished (removed or replaced by
          // another op in the meantime). Re-running it as an append would
          // resurrect an image the user deleted — leave it pending instead.
          out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'left_pending_replace_target_gone' });
          continue;
        }
        if (
          code === 'MEDIA_INGEST_FILE_MISSING' ||
          code === 'MEDIA_INGEST_HASH_MISMATCH' ||
          code === 'MEDIA_INGEST_VERIFICATION_FAILED'
        ) {
          this.markJobQuarantined(tenantId, irid, code);
          out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'quarantined_verification_failed' });
          continue;
        }
        if (
          code === 'MEDIA_INGEST_NOT_FOUND' ||
          code === 'MEDIA_INGEST_INVALID_STATE' ||
          code === 'MEDIA_INGEST_REQUEST_CONFLICT'
        ) {
          out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'left_pending_no_rust_result' });
          continue;
        }
        if (isJobLocalRecoveryError(e)) {
          // MEDIA-S1 — one job's data cannot be converged; the next, independent job still can.
          out.push({ tenantId, ingestRequestId: irid, ...scope, jobState: state, action: 'left_pending_job_blocked', errorCode: String(e.message || e.code) });
          continue;
        }
        throw e; // anything else is systemic, not a recovery outcome — the pass stops
      }
    }
    return out;
  }

  /**
   * Rebuild the `FinalizeInput` we'd need to converge this job. Returns null
   * when the row cannot support recovery — a manifest inserted by an older
   * writer without the required scope fields.
   */
  private resolvePlanFromJobRow(row: Record<string, unknown>): RecoveryPlan | null {
    const scopeKind = row.scope_kind as 'branch' | 'tenant' | null | undefined;
    const entityType = row.requested_entity_type as string | null | undefined;
    const entityId = row.requested_entity_id as string | null | undefined;
    const role = row.requested_role as string | null | undefined;
    const hash = row.request_hash as string | null | undefined;
    // MEDIA-S2 — an object-only intent needs no owner id (the owner may not exist yet).
    if (scopeKind && entityType && role && hash && (scopeKind === 'branch' || scopeKind === 'tenant')) {
      let oi: PendingIntentPayload | null = null;
      try { oi = parseCachedIntent(row.result_json); } catch { return null; }
      if (oi && operationOf(oi) === 'object_only') {
        return { op: 'object_only', input: {
          tenantId: String(row.tenant_id),
          branchId: scopeKind === 'branch' ? (row.branch_id ? String(row.branch_id) : null) : null,
          scopeKind, ingestRequestId: String(row.ingest_request_id), requestHash: hash,
          ownerType: entityType, ownerId: entityId ?? null, role,
          securityClass: (row.security_class as MediaSecurityClass) ?? 'internal',
          retentionClass: (row.retention_class as ObjectIngestInput['retentionClass']) ?? 'standard',
        } };
      }
    }
    if (!scopeKind || !entityType || !entityId || !role || !hash) return null;
    if (scopeKind !== 'branch' && scopeKind !== 'tenant') return null;
    // 3A-R1/R2: the gallery slot AND the operation come from the DURABLE
    // intent, never from a default. A corrupt intent, or a job with no intent
    // at all, cannot be recovered without guessing → refuse (the caller
    // reports left_pending_no_manifest).
    let intent: PendingIntentPayload | null;
    try {
      intent = parseCachedIntent(row.result_json);
    } catch {
      return null; // corrupt payload — fail closed
    }
    const linkIntent = intent?.linkIntent;
    if (!intent || !linkIntent) return null;
    const base: FinalizeInput = {
      tenantId: String(row.tenant_id),
      branchId: scopeKind === 'branch' ? (row.branch_id ? String(row.branch_id) : null) : null,
      ingestRequestId: String(row.ingest_request_id),
      requestHash: hash,
      entityType,
      entityId,
      scopeKind,
      role,
      isPrimary: linkIntent.isPrimary,
      sortOrder: linkIntent.sortOrder,
      securityClass: (row.security_class as FinalizeInput['securityClass']) ?? 'internal',
      retentionClass: (row.retention_class as FinalizeInput['retentionClass']) ?? 'standard',
    };
    if (operationOf(intent) === 'replace') {
      // parseCachedIntent already guaranteed a non-empty previousLinkId for a
      // replace; the guard keeps the type narrow without a cast.
      const previousLinkId = intent.previousLinkId;
      if (!previousLinkId) return null;
      return { op: 'replace', input: { ...base, previousLinkId } };
    }
    return { op: 'append', input: base };
  }

  /**
   * True if any ingest job for (tenant, branch, product, role) is still in a
   * non-terminal state. Used post-recovery to tell whether a product's batch is
   * fully done (→ eligible for its once-only embedding side effect). Mirrors
   * the resolver's pending check so both agree on "batch complete".
   */
  hasPendingIngestForScope(
    tenantId: string,
    branchId: string | null,
    productId: string,
    role: string,
  ): boolean {
    const branchPred = branchId == null ? 'branch_id IS NULL' : 'branch_id = $br';
    const bound: Record<string, unknown> = { $t: tenantId, $p: productId, $role: role };
    if (branchId != null) bound.$br = branchId;
    const r = firstRow(
      this.db,
      `SELECT 1 AS hit FROM media_ingest_jobs
        WHERE tenant_id = $t AND ${branchPred}
          AND requested_entity_type = 'product' AND requested_entity_id = $p
          AND requested_role = $role
          AND state NOT IN ('ready','failed','quarantined','expired')
        LIMIT 1`,
      bound,
    );
    return r != null;
  }

  private markJobQuarantined(tenantId: string, ingestRequestId: string, code: string): void {
    const now = timestamp();
    this.db.run(
      `UPDATE media_ingest_jobs
          SET state = 'quarantined', error_code = $c, updated_at = $now
        WHERE tenant_id = $t AND ingest_request_id = $r`,
      [code, now, tenantId, ingestRequestId] as unknown[],
    );
  }

  // ── internal writers ─────────────────────────────────────────────────────

  private async readVerified(
    tenantId: string,
    desc: RustStoredDescriptor,
  ): Promise<MediaBytes> {
    let bytes: MediaBytes;
    try {
      bytes = await this.gateway.readVerifiedMedia({
        tenantScope: tenantId,
        hash: desc.hash,
        extension: desc.extension,
      });
    } catch (e) {
      const code = (e as { message?: string })?.message ?? '';
      if (code === 'MEDIA_FILE_MISSING') {
        throw new CoordinatorError('MEDIA_INGEST_FILE_MISSING');
      }
      if (code === 'MEDIA_FILE_HASH_MISMATCH') {
        throw new CoordinatorError('MEDIA_INGEST_HASH_MISMATCH');
      }
      throw new CoordinatorError('MEDIA_INGEST_VERIFICATION_FAILED', String(code));
    }
    if (
      bytes.hash !== desc.hash ||
      bytes.byte_size !== desc.byte_size ||
      bytes.mime_type !== desc.mime_type ||
      bytes.extension !== desc.extension
    ) {
      throw new CoordinatorError('MEDIA_INGEST_VERIFICATION_FAILED');
    }
    return bytes;
  }

  private upsertJob(input: FinalizeInput, commit: CommitResult, now: string): void {
    const existing = this.jobRow(input.tenantId, input.ingestRequestId);
    if (existing) {
      this.db.run(
        `UPDATE media_ingest_jobs
            SET state = 'finalizing', updated_at = $now,
                scope_kind = $sk, branch_id = $br,
                requested_entity_type = $et, requested_entity_id = $ei,
                requested_role = $role, security_class = $sc, retention_class = $rc
          WHERE tenant_id = $t AND ingest_request_id = $r`,
        [
          now,
          input.scopeKind,
          input.branchId,
          input.entityType,
          input.entityId,
          input.role,
          input.securityClass ?? 'internal',
          input.retentionClass ?? 'standard',
          input.tenantId,
          input.ingestRequestId,
        ] as unknown[],
      );
      return;
    }
    const jobId = `job-${input.ingestRequestId}`;
    this.db.run(
      `INSERT INTO media_ingest_jobs
        (tenant_id, job_id, ingest_request_id, request_hash,
         scope_kind, branch_id,
         requested_entity_type, requested_entity_id, requested_role,
         security_class, retention_class, transform_profile,
         state, attempt_count, created_at, started_at, updated_at)
       VALUES
        ($t, $j, $r, $h,
         $sk, $br,
         $et, $ei, $role,
         $sc, $rc, 'stock_image',
         'finalizing', 1, $now, $now, $now)`,
      [
        input.tenantId,
        jobId,
        input.ingestRequestId,
        input.requestHash,
        input.scopeKind,
        input.branchId,
        input.entityType,
        input.entityId,
        input.role,
        input.securityClass ?? 'internal',
        input.retentionClass ?? 'standard',
        now,
      ] as unknown[],
    );
    void commit;
  }

  private readJobId(tenantId: string, ingestRequestId: string): string {
    const r = firstRow(
      this.db,
      `SELECT job_id FROM media_ingest_jobs WHERE tenant_id = $t AND ingest_request_id = $r`,
      { $t: tenantId, $r: ingestRequestId },
    );
    if (!r) throw new CoordinatorError('MEDIA_INGEST_JOB_INVALID_STATE');
    return String(r.job_id);
  }

  /**
   * Insert-or-reuse a `(tenant, blob_id)` at generation_no=1. If the row
   * already exists, every physical field on it must match — otherwise we
   * refuse with `MEDIA_DB_MEDIA_CONFLICT` and do NOT overwrite.
   */
  private ensureBlobGeneration(
    tenantId: string,
    blobId: string,
    desc: RustStoredDescriptor,
    storageKey: string,
    now: string,
  ): string {
    // BILDSPEICHER — dieselben Bytes können schon als NEUERE Generation eines anderen Blobs liegen
    // (ein migriertes Bild: blob-<alter Hash> zeigt auf Generation 2 mit genau diesem Inhalt). Die
    // Datei ist dieselbe, der Speicherschlüssel eindeutig — also wird dieser Blob wiederverwendet,
    // statt eine zweite Zeile mit demselben Schlüssel zu versuchen (UNIQUE) oder abzubrechen.
    const sameContent = firstRow(
      this.db,
      `SELECT g.blob_id, g.generation_no, g.gen_status, g.stored_blob_hash, g.byte_size, g.content_kind, g.mime_type, g.extension,
              b.current_generation_no, b.blob_status
         FROM media_blob_generations g
         JOIN media_blobs b ON b.tenant_id = g.tenant_id AND b.blob_id = g.blob_id
        WHERE g.tenant_id = $t AND g.storage_key = $sk`,
      { $t: tenantId, $sk: storageKey },
    );
    if (sameContent && String(sameContent.blob_id) !== blobId) {
      const current = Number(sameContent.current_generation_no) === Number(sameContent.generation_no);
      // Phase 5B — ein vom Owner freigegebener Blob (`gc_pending`, Fotos eines gelöschten Artikels) wird beim
      // erneuten Hochladen genau desselben Bildes wiederbelebt — nur über seine AKTUELLE Fassung, deren Datei
      // der Ingest gerade (wieder) veröffentlicht hat.
      if (current && sameContent.gen_status === 'available' && sameContent.blob_status === 'gc_pending' &&
          sameContent.stored_blob_hash === desc.hash && Number(sameContent.byte_size) === desc.byte_size) {
        this.reviveReleasedBlob(tenantId, String(sameContent.blob_id), now);
        sameContent.blob_status = 'present';
      }
      if (
        !current || sameContent.gen_status !== 'available' || sameContent.blob_status !== 'present' ||
        sameContent.stored_blob_hash !== desc.hash || Number(sameContent.byte_size) !== desc.byte_size ||
        sameContent.content_kind !== desc.content_kind || sameContent.mime_type !== desc.mime_type ||
        sameContent.extension !== desc.extension
      ) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
      }
      return String(sameContent.blob_id);
    }
    const existing = this.blobGenerationRow(tenantId, blobId, 1);
    if (existing) {
      if (
        existing.storage_key !== storageKey ||
        existing.stored_blob_hash !== desc.hash ||
        Number(existing.byte_size) !== desc.byte_size ||
        existing.content_kind !== desc.content_kind ||
        existing.mime_type !== desc.mime_type ||
        existing.extension !== desc.extension
      ) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
      }
      // Blob row must also exist and point at generation 1 in 'present' state.
      const blob = firstRow(
        this.db,
        `SELECT * FROM media_blobs WHERE tenant_id = $t AND blob_id = $b`,
        { $t: tenantId, $b: blobId },
      );
      // Phase 5B — freigegebener Blob, dieselben Bytes kommen wieder: wiederbeleben, aber nur wenn Generation 1
      // (genau diese Bytes) noch die aktuelle ist — sonst bliebe ein Zeiger auf eine Datei, die es nicht mehr gibt.
      if (blob && blob.blob_status === 'gc_pending' && Number(blob.current_generation_no) === 1 && existing.gen_status === 'available') {
        this.reviveReleasedBlob(tenantId, blobId, now);
        blob.blob_status = 'present';
      }
      // BILDSPEICHER — ein migrierter Blob steht auf Generation ≥ 2 (Generation 1 ist `superseded`
      // und trägt noch genau diese Bytes). Wiederverwenden ist richtig: es ist dasselbe Bild, nur
      // in der kleineren Fassung. Der Zeiger ist durch die Schema-Trigger immer `available`.
      if (!blob || blob.blob_status !== 'present' || !(Number(blob.current_generation_no) >= 1)) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
      }
      return blobId;
    }
    // Fresh insert: generation first in 'available' state, then the pointer
    // in 'present' — the pointer trigger requires an existing 'available' gen.
    this.db.run(
      `INSERT INTO media_blob_generations
        (tenant_id, blob_id, generation_no, storage_key, stored_blob_hash,
         byte_size, content_kind, mime_type, extension,
         is_encrypted, dek_version, gen_status, created_at)
       VALUES
        ($t, $b, 1, $sk, $h, $sz, $ck, $mt, $ext, 0, NULL, 'available', $now)`,
      [
        tenantId,
        blobId,
        storageKey,
        desc.hash,
        desc.byte_size,
        desc.content_kind,
        desc.mime_type,
        desc.extension,
        now,
      ] as unknown[],
    );
    this.db.run(
      `INSERT INTO media_blobs
        (tenant_id, blob_id, dedup_token, current_generation_no, blob_status, created_at, updated_at)
       VALUES ($t, $b, $tok, 1, 'present', $now, $now)`,
      [tenantId, blobId, dedupTokenFor(tenantId, desc.hash), now] as unknown[],
    );
    return blobId;
  }

  /** Phase 5B — `gc_pending` → `present` (umkehrbare Freigabe). Danach schützt die GC-Schutzmenge die Datei wieder. */
  private reviveReleasedBlob(tenantId: string, blobId: string, now: string): void {
    this.db.run(
      `UPDATE media_blobs SET blob_status = 'present', updated_at = ? WHERE tenant_id = ? AND blob_id = ? AND blob_status = 'gc_pending'`,
      [now, tenantId, blobId],
    );
  }

  private ensureObject(
    input: FinalizeInput,
    masterBlobId: string,
    mediaId: string,
    now: string,
  ): void {
    const existing = firstRow(
      this.db,
      `SELECT * FROM media_objects WHERE tenant_id = $t AND media_id = $m`,
      { $t: input.tenantId, $m: mediaId },
    );
    if (existing) {
      if (
        existing.master_blob_id !== masterBlobId ||
        existing.security_class !== (input.securityClass ?? 'internal') ||
        existing.retention_class !== (input.retentionClass ?? 'standard')
      ) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
      }
      return;
    }
    this.db.run(
      `INSERT INTO media_objects
        (tenant_id, media_id, origin_branch_id, master_blob_id, master_kind,
         source_type, security_class, retention_class,
         ingest_status, created_at, updated_at)
       VALUES
        ($t, $m, $ob, $mb, 'normalized',
         'upload_desktop', $sc, $rc,
         'ready', $now, $now)`,
      [
        input.tenantId,
        mediaId,
        input.scopeKind === 'branch' ? input.branchId : null,
        masterBlobId,
        input.securityClass ?? 'internal',
        input.retentionClass ?? 'standard',
        now,
      ] as unknown[],
    );
  }

  private ensureVariant(
    tenantId: string,
    variantId: string,
    mediaId: string,
    blobId: string,
    now: string,
  ): void {
    const existing = firstRow(
      this.db,
      `SELECT * FROM media_variants WHERE tenant_id = $t AND variant_id = $v`,
      { $t: tenantId, $v: variantId },
    );
    if (existing) {
      if (
        existing.media_id !== mediaId ||
        existing.blob_id !== blobId ||
        existing.variant_type !== 'thumbnail' ||
        Number(existing.transform_version) !== 1
      ) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
      }
      return;
    }
    this.db.run(
      `INSERT INTO media_variants
        (tenant_id, variant_id, media_id, variant_type, transform_version, blob_id, created_at)
       VALUES ($t, $v, $m, 'thumbnail', 1, $b, $now)`,
      [tenantId, variantId, mediaId, blobId, now] as unknown[],
    );
  }

  private ensureLink(
    input: FinalizeInput,
    linkId: string,
    mediaId: string,
    now: string,
    linkIntent: LinkIntent,
  ): void {
    const existing = this.linkRow(input.tenantId, linkId);
    if (existing) {
      if (
        existing.media_id !== mediaId ||
        existing.entity_type !== input.entityType ||
        existing.entity_id !== input.entityId ||
        existing.scope_kind !== input.scopeKind ||
        (input.scopeKind === 'branch' ? existing.branch_id !== input.branchId : existing.branch_id != null)
      ) {
        throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT');
      }
      // Re-activate a previously soft-deleted link (idempotent re-finalize)
      // at the frozen slot — never at a guessed one.
      if (existing.deleted_at != null) {
        this.db.run(
          `UPDATE media_links
              SET deleted_at = NULL,
                  is_primary = $p,
                  sort_order = $so
            WHERE tenant_id = $t AND link_id = $l`,
          [
            linkIntent.isPrimary ? 1 : 0,
            linkIntent.sortOrder,
            input.tenantId,
            linkId,
          ] as unknown[],
        );
      }
      return;
    }
    this.db.run(
      `INSERT INTO media_links
        (tenant_id, link_id, scope_kind, branch_id,
         entity_type, entity_id, media_id, media_role,
         sort_order, is_primary, created_at)
       VALUES ($t, $l, $sk, $br, $et, $ei, $m, $role, $so, $p, $now)`,
      [
        input.tenantId,
        linkId,
        input.scopeKind,
        input.scopeKind === 'branch' ? input.branchId : null,
        input.entityType,
        input.entityId,
        mediaId,
        input.role,
        linkIntent.sortOrder,
        linkIntent.isPrimary ? 1 : 0,
        now,
      ] as unknown[],
    );
  }

  // ── tx wrapper (autonomous BEGIN IMMEDIATE / COMMIT / ROLLBACK) ─────────

  private withTx<T>(fn: () => T): T {
    // CENTRAL-C3C — der Tiefenzähler des Hauses entscheidet, wer wirklich klammert.
    //
    // Bisher öffnete diese Stelle IMMER ihre eigene Transaktion. Solange nur der Mensch am Fenster
    // Produkte anlegte, war das richtig und unauffällig. Läuft der Produktweg aber innerhalb eines
    // Fernauftrags, hat der bereits eine Klammer offen — und sql.js kennt keine verschachtelten
    // `BEGIN`: der zweite scheitert, und mit ihm der ganze Auftrag.
    //
    // Also dieselbe Mechanik wie in `posting.ts`: nur die ÄUSSERSTE Ebene klammert. Eine innere
    // Ebene zählt mit und lässt Commit und Rollback dem, der die Klammer gesetzt hat. Ein Fehler
    // im Inneren erreicht ihn ohnehin — er rollt dann alles zurück, nicht nur dieses Stück.
    const outermost = enterTransaction();
    if (outermost) this.db.run('BEGIN IMMEDIATE');
    try {
      const out = fn();
      if (leaveNestedTransaction() && outermost) this.db.run('COMMIT');
      return out;
    } catch (e) {
      if (outermost) {
        resetTransactionContext();
        try {
          this.db.run('ROLLBACK');
        } catch {
          // If sql.js already rolled back on a trigger abort, a manual
          // ROLLBACK throws; swallow and re-raise the original error.
        }
      }
      // Innere Ebene: NICHT selbst zurückrollen. Der Fehler geht nach oben, und die äußere Klammer
      // verwirft dort ALLES — ein Teilrollback hier wäre eine halbe Wahrheit.
      throw e;
    }
  }

  private async finalizeWithPreamble(
    input: FinalizeInput,
    preambleInsideTx: () => void,
    /** The exact slot the new link must take. For `replace` this is the old
     *  link's inherited position; the append-position check is deliberately
     *  NOT applied, because a replace re-uses an existing slot instead of
     *  appending a new one. */
    slot: LinkIntent,
    /** Which operation this preamble implements, and (for a replace) the link
     *  it retires. Both are compared against the durable intent so a frozen
     *  replace can never be finished as an append or against another target. */
    operation: IntentOperation,
    previousLinkId?: string,
  ): Promise<FinalizeResult> {
    // Perform the same steps as `finalize()` but with a pre-hook inside the
    // atomic tx. Duplicating the flow keeps `finalize()` a single well-formed
    // read path; the preamble handles replace-semantics without smearing
    // logic across two methods.
    const existing = this.jobRow(input.tenantId, input.ingestRequestId);
    if (existing && existing.request_hash !== input.requestHash) {
      throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
    }
    if (existing?.state === 'ready') {
      const cached = parseCachedResult(existing.result_json);
      if (cached) return cached;
    }
    const priorIntent = parseCachedIntent(existing?.result_json);
    if (priorIntent) {
      if (operationOf(priorIntent) !== operation) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_INTENT_OPERATION_MISMATCH');
      }
      if ((priorIntent.previousLinkId ?? undefined) !== previousLinkId) {
        throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT', 'MEDIA_INTENT_TARGET_MISMATCH');
      }
    }
    const frozen = priorIntent?.linkIntent;
    if (frozen && !linkIntentsEqual(frozen, slot)) {
      throw new CoordinatorError('MEDIA_INGEST_REQUEST_CONFLICT');
    }
    const linkIntent = frozen ?? slot;
    const commitResult = await this.gateway.commitStockImage({
      tenantScope: input.tenantId,
      ingestRequestId: input.ingestRequestId,
      requestHash: input.requestHash,
    });
    await this.readVerified(input.tenantId, commitResult.main_descriptor);
    await this.readVerified(input.tenantId, commitResult.thumbnail_descriptor);
    const now = timestamp();
    return this.withTx(() => {
      preambleInsideTx();
      this.upsertJob(input, commitResult, now);
      const mainBlobId = this.ensureBlobGeneration(input.tenantId, blobIdFor(commitResult.main_descriptor.hash), commitResult.main_descriptor, commitResult.main_storage_key, now);
      const thumbBlobId = this.ensureBlobGeneration(input.tenantId, blobIdFor(commitResult.thumbnail_descriptor.hash), commitResult.thumbnail_descriptor, commitResult.thumbnail_storage_key, now);
      const mediaId = mediaIdFor(input.ingestRequestId);
      this.ensureObject(input, mainBlobId, mediaId, now);
      const variantId = variantIdFor(mediaId, 'thumbnail');
      this.ensureVariant(input.tenantId, variantId, mediaId, thumbBlobId, now);
      const linkId = linkIdFor({ ...input, mediaId });
      this.ensureLink(input, linkId, mediaId, now, linkIntent);
      // Same backstop as `finalize`: a replace must leave a valid gallery.
      assertGalleryWellFormed(
        this.activeGalleryLinks({
          tenantId: input.tenantId,
          scopeKind: input.scopeKind,
          branchId: input.branchId,
          entityType: input.entityType,
          entityId: input.entityId,
          role: input.role,
        }),
      );
      const result: FinalizeResult = {
        jobId: this.readJobId(input.tenantId, input.ingestRequestId),
        ingestRequestId: input.ingestRequestId,
        requestHash: input.requestHash,
        state: 'ready',
        mediaId,
        mainBlobId,
        thumbnailBlobId: thumbBlobId,
        variantId,
        linkId,
        main: { ...commitResult.main_descriptor, storage_key: commitResult.main_storage_key },
        thumbnail: { ...commitResult.thumbnail_descriptor, storage_key: commitResult.thumbnail_storage_key },
        linkIntent: { ...linkIntent },
      };
      this.db.run(
        `UPDATE media_ingest_jobs
            SET state = 'ready', target_media_id = $m, target_blob_id = $b,
                result_json = $j, completed_at = $now, updated_at = $now
          WHERE tenant_id = $t AND ingest_request_id = $r`,
        [mediaId, mainBlobId, encodeCachedResult(result), now, input.tenantId, input.ingestRequestId] as unknown[],
      );
      return result;
    });
  }
}

// ── module-level helpers ───────────────────────────────────────────────────

function validateFinalizeInput(input: FinalizeInput): void {
  if (!input.tenantId || !input.ingestRequestId || !input.requestHash) {
    throw new CoordinatorError('MEDIA_INVALID_INPUT');
  }
  if (!/^[0-9a-f]{64}$/.test(input.requestHash)) {
    throw new CoordinatorError('MEDIA_INVALID_INPUT');
  }
  if (input.scopeKind === 'branch' && !input.branchId) {
    throw new CoordinatorError('MEDIA_INVALID_INPUT');
  }
  if (input.scopeKind === 'tenant' && input.branchId != null) {
    throw new CoordinatorError('MEDIA_INVALID_INPUT');
  }
  // 3A-R1 link-intent: real values now, but structurally sane ones only.
  // (Whether the position is legal for THIS gallery is decided later against
  // the live active-link count — see `assertAppendPosition`.)
  if (input.isPrimary !== undefined && typeof input.isPrimary !== 'boolean') {
    throw new CoordinatorError('MEDIA_INVALID_INPUT');
  }
  if (input.sortOrder !== undefined) {
    const s = input.sortOrder;
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 0) {
      throw new CoordinatorError('MEDIA_INVALID_INPUT');
    }
  }
}

/** The caller's requested slot, defaulted to the first-image shape. */
function linkIntentOf(input: FinalizeInput): LinkIntent {
  return {
    isPrimary: input.isPrimary ?? LINK_INTENT_FIRST_IMAGE.isPrimary,
    sortOrder: input.sortOrder ?? LINK_INTENT_FIRST_IMAGE.sortOrder,
  };
}

function linkIntentsEqual(a: LinkIntent, b: LinkIntent): boolean {
  return a.isPrimary === b.isPrimary && a.sortOrder === b.sortOrder;
}

/**
 * The canonical gallery invariants, checked against a set of ACTIVE link rows
 * (already ordered by sort_order):
 *   • sort_order values are integers, unique, and contiguous 0..N-1
 *   • N = 0 → no primary
 *   • N > 0 → exactly one primary, and it sits at sort_order 0
 *
 * The DB's partial-unique index only guarantees "at most one primary"; the
 * "exactly one, at position 0, with no gaps" half is ours to enforce, both
 * here and in the resolver. Throws MEDIA_DB_MEDIA_CONFLICT on any violation.
 */
function assertGalleryWellFormed(rows: Array<Record<string, unknown>>): void {
  const issue = inspectGallery(rows);
  if (issue) throw new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', issue);
}

/**
 * Classify the NON-TERMINAL ingest jobs of one product scope for the resolver's
 * pending decision (3B2B-R4). The pending/skeleton state is reserved for an
 * in-flight create-BATCH; a pending replace (or a single non-batch append) must
 * never hide an already-complete gallery.
 *
 *   • `create_pending` — a well-formed create-batch is still filling. The
 *     resolver shows a skeleton, never a partial gallery.
 *   • `conflict`       — a corrupt intent, or two contradictory create-batches
 *     (different batchId or expectedCount) racing on one scope. Fail closed.
 *   • `none`           — nothing that should pend the gallery: no non-terminal
 *     jobs, or only replace / single-append jobs → the existing gallery (or the
 *     legacy fallback) stays authoritative.
 *
 * Input is the raw `result_json` cell of each non-terminal job; parsing reuses
 * the canonical `parseCachedIntent` so a damaged payload fails closed here too.
 */
export type PendingIngestClass =
  | { kind: 'none' }
  | { kind: 'create_pending'; batchId: string; expectedCount: number }
  | { kind: 'conflict'; code: string };

export function classifyPendingIngest(resultJsons: unknown[]): PendingIngestClass {
  let batchId: string | null = null;
  let expectedCount = 0;
  for (const raw of resultJsons) {
    let intent: PendingIntentPayload | null;
    try {
      intent = parseCachedIntent(raw);
    } catch {
      // A damaged create/append payload is ambiguous — never a silent partial.
      return { kind: 'conflict', code: 'MEDIA_INTENT_CORRUPT' };
    }
    if (!intent) continue; // no manifest yet — nothing to pend on
    if (operationOf(intent) === 'replace') continue; // replace never pends a gallery
    if (!intent.batch) continue; // single (non-batch) append never pends a gallery
    // A create-batch slot. All slots of one batch must agree on identity.
    if (batchId === null) {
      batchId = intent.batch.batchId;
      expectedCount = intent.batch.expectedCount;
    } else if (batchId !== intent.batch.batchId || expectedCount !== intent.batch.expectedCount) {
      return { kind: 'conflict', code: 'MEDIA_BATCH_CONTRADICTION' };
    }
  }
  if (batchId !== null) return { kind: 'create_pending', batchId, expectedCount };
  return { kind: 'none' };
}

/** Non-throwing variant — returns a stable reason string, or null if valid.
 *  Shared with the read-only resolver so both sides judge identically. */
export function inspectGallery(rows: Array<Record<string, unknown>>): string | null {
  const n = rows.length;
  const seen = new Set<number>();
  let primaries = 0;
  let primaryAtZero = false;
  for (const r of rows) {
    const so = Number(r.sort_order);
    if (!Number.isInteger(so) || so < 0) return 'MEDIA_GALLERY_SORT_INVALID';
    if (seen.has(so)) return 'MEDIA_GALLERY_SORT_DUPLICATE';
    seen.add(so);
    if (Number(r.is_primary) === 1) {
      primaries++;
      if (so === 0) primaryAtZero = true;
    }
  }
  for (let i = 0; i < n; i++) {
    if (!seen.has(i)) return 'MEDIA_GALLERY_SORT_GAP';
  }
  if (n === 0) return primaries > 0 ? 'MEDIA_GALLERY_PRIMARY_WITHOUT_ITEMS' : null;
  if (primaries === 0) return 'MEDIA_GALLERY_NO_PRIMARY';
  if (primaries > 1) return 'MEDIA_GALLERY_MULTIPLE_PRIMARY';
  if (!primaryAtZero) return 'MEDIA_GALLERY_PRIMARY_NOT_FIRST';
  return null;
}

function timestamp(now?: Date): string {
  return (now ?? new Date()).toISOString();
}

// ── result_json discriminator helpers ───────────────────────────────────────
//
// After R1 the `result_json` slot carries either the pre-publication
// intent (state=accepted/finalizing) or the frozen finalize result
// (state=ready). A discriminator field disambiguates the two shapes so
// no reader confuses one for the other.

function encodeCachedResult(result: FinalizeResult): string {
  return JSON.stringify({ kind: 'result', value: result });
}

/**
 * The single authority on what a `media_ingest_jobs.result_json` cell means.
 *
 * Exactly four outcomes, and nothing in between:
 *   absent  — the cell is NULL/undefined; the job simply has no payload yet
 *   intent  — a structurally valid, version-validated pre-publication intent
 *   result  — a structurally valid frozen finalize result
 *   corrupt — anything else: non-JSON, an unknown `kind`, an unknown
 *             `intentVersion`, a malformed `linkIntent`/`operation`, a
 *             `replace` without its `previousLinkId` (or vice versa), or a
 *             `result` missing an identity field
 *
 * `corrupt` is deliberately NOT collapsed into `absent`: treating a damaged
 * payload as "nothing stored" would let the writer re-derive a slot it never
 * chose. Every caller fails closed on `corrupt` instead.
 */
type ResultJsonView =
  | { kind: 'absent' }
  | { kind: 'intent'; intent: PendingIntentPayload }
  | { kind: 'result'; result: FinalizeResult }
  | { kind: 'edit_plan'; env: EditPlanEnvelope }
  | { kind: 'object_result'; result: ObjectIngestResult }
  | { kind: 'corrupt' };

const CORRUPT: ResultJsonView = { kind: 'corrupt' };

function parseResultJson(raw: unknown): ResultJsonView {
  if (raw == null) return { kind: 'absent' };
  let parsed: any;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return CORRUPT; // the column is ours alone — non-JSON means damage
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return CORRUPT;
  if (parsed.kind === 'result') return parseResultEnvelope(parsed);
  if (parsed.kind === 'intent') return parseIntentEnvelope(parsed);
  if (parsed.kind === 'edit_plan') return parseEditPlanEnvelope(parsed);
  if (parsed.kind === 'object_result') return parseObjectResultEnvelope(parsed);
  return CORRUPT; // unknown discriminator → fail closed
}

function parseEditPlanEnvelope(parsed: any): ResultJsonView {
  if (parsed.version !== 1) return CORRUPT;
  const p = parsed.plan;
  if (!p || typeof p !== 'object') return CORRUPT;
  const scopeOk =
    typeof p.batchId === 'string' && p.batchId.length > 0 &&
    typeof p.tenantId === 'string' && p.tenantId.length > 0 &&
    (p.scopeKind === 'branch' || p.scopeKind === 'tenant') &&
    (p.scopeKind === 'branch' ? typeof p.branchId === 'string' && p.branchId.length > 0 : p.branchId == null) &&
    typeof p.entityType === 'string' && typeof p.entityId === 'string' && typeof p.role === 'string' &&
    typeof p.planHash === 'string' && /^[0-9a-f]{64}$/.test(p.planHash);
  if (!scopeOk) return CORRUPT;
  if (!Array.isArray(p.baseline) || !Array.isArray(p.target)) return CORRUPT;
  for (const b of p.baseline) {
    if (!b || typeof b.linkId !== 'string' || typeof b.mediaId !== 'string' ||
        typeof b.storedHash !== 'string' || !Number.isInteger(b.sortOrder) || b.sortOrder < 0 ||
        typeof b.isPrimary !== 'boolean') return CORRUPT;
  }
  for (const t of p.target) {
    if (!t || (t.source !== 'keep' && t.source !== 'new')) return CORRUPT;
    if (t.source === 'keep') {
      if (typeof t.mediaId !== 'string' || typeof t.storedHash !== 'string') return CORRUPT;
    } else {
      if (typeof t.requestId !== 'string' || typeof t.storedHash !== 'string' ||
          typeof t.requestHash !== 'string' || !/^[0-9a-f]{64}$/.test(t.requestHash)) return CORRUPT;
    }
  }
  if (!Array.isArray(parsed.newRenditions)) return CORRUPT;
  for (const r of parsed.newRenditions) {
    if (!r || typeof r.requestId !== 'string' || !r.main || !r.thumbnail) return CORRUPT;
  }
  // Optional product text/sync/audit half (3B2C2).
  if (p.productEdit !== undefined) {
    const pe = p.productEdit;
    if (!pe || typeof pe !== 'object') return CORRUPT;
    if (!Array.isArray(pe.set)) return CORRUPT;
    for (const kv of pe.set) {
      if (!Array.isArray(kv) || kv.length !== 2) return CORRUPT;
      if (typeof kv[0] !== 'string' || !ALLOWED_PRODUCT_EDIT_COLUMNS.has(kv[0])) return CORRUPT;
      const v = kv[1];
      if (v !== null && typeof v !== 'string' && typeof v !== 'number') return CORRUPT;
    }
    if (!Array.isArray(pe.baseline) || pe.baseline.length !== pe.set.length) return CORRUPT;
    for (const v of pe.baseline) {
      if (v !== null && typeof v !== 'string' && typeof v !== 'number') return CORRUPT;
    }
    if (typeof pe.invalidateImageDerived !== 'boolean' || typeof pe.withSync !== 'boolean') return CORRUPT;
    if (!pe.audit || typeof pe.audit !== 'object' || typeof pe.audit.module !== 'string' ||
        (pe.audit.changedBy !== null && typeof pe.audit.changedBy !== 'string') ||
        typeof pe.audit.newValueJson !== 'string') return CORRUPT;
  }
  return { kind: 'edit_plan', env: parsed as EditPlanEnvelope };
}

function parseResultEnvelope(parsed: any): ResultJsonView {
  const v = parsed.value;
  if (!v || typeof v !== 'object') return CORRUPT;
  const identityOk =
    typeof v.jobId === 'string' &&
    typeof v.ingestRequestId === 'string' &&
    typeof v.requestHash === 'string' &&
    v.state === 'ready' &&
    typeof v.mediaId === 'string' &&
    typeof v.linkId === 'string';
  if (!identityOk) return CORRUPT;
  if (v.linkIntent !== undefined && !isValidLinkIntent(v.linkIntent)) return CORRUPT;
  return { kind: 'result', result: v as FinalizeResult };
}

function parseObjectResultEnvelope(parsed: any): ResultJsonView {
  const v = parsed.value;
  if (!v || typeof v !== 'object') return CORRUPT;
  const ok = typeof v.jobId === 'string' && typeof v.ingestRequestId === 'string' &&
    typeof v.requestHash === 'string' && v.state === 'ready' && typeof v.mediaId === 'string' &&
    typeof v.ownerType === 'string' && !!v.main && !!v.thumbnail;
  return ok ? { kind: 'object_result', result: v as ObjectIngestResult } : CORRUPT;
}

/** MEDIA-S2 — the frozen object-only result, or null for any other payload. Throws on damage. */
function parseCachedObjectResult(raw: unknown): ObjectIngestResult | null {
  const view = parseResultJson(raw);
  if (view.kind === 'corrupt') throw corruptIntent();
  return view.kind === 'object_result' ? view.result : null;
}

/** MEDIA-S2 — the object-only intent: the descriptors, no slot, no batch. */
function objectIntentFor(
  scope: string,
  d: { main_descriptor: RustStoredDescriptor; thumbnail_descriptor: RustStoredDescriptor },
  keys?: { main: string; thumb: string },
): PendingIntentPayload {
  return {
    kind: 'intent',
    intentVersion: 3,
    operation: 'object_only',
    main: { ...d.main_descriptor, storage_key: keys?.main ?? storageKeyFor(scope, d.main_descriptor.hash, d.main_descriptor.extension) },
    thumbnail: { ...d.thumbnail_descriptor, storage_key: keys?.thumb ?? storageKeyFor(scope, d.thumbnail_descriptor.hash, d.thumbnail_descriptor.extension) },
  };
}

function parseIntentEnvelope(parsed: any): ResultJsonView {
  if (!parsed.main || !parsed.thumbnail) return CORRUPT;
  const ver = parsed.intentVersion;
  if (ver !== undefined && ver !== 1 && ver !== 2 && ver !== 3) return CORRUPT;

  // ── operation (v3+) ──
  const hasOp = parsed.operation !== undefined;
  if (hasOp && parsed.operation !== 'append' && parsed.operation !== 'replace' && parsed.operation !== 'object_only') {
    return CORRUPT;
  }
  const operation: IntentOperation = hasOp ? parsed.operation : 'append';
  // A previousLinkId only ever belongs to a replace, and a replace is useless
  // without one — either mismatch is ambiguous, so both fail closed.
  const prev = parsed.previousLinkId;
  if (operation === 'replace') {
    if (typeof prev !== 'string' || prev === '') return CORRUPT;
  } else if (prev !== undefined) {
    return CORRUPT;
  }

  // ── object-only (MEDIA-S2): no slot and no batch — a link is not this intent's business ──
  if (operation === 'object_only') {
    if (parsed.linkIntent !== undefined || parsed.batch !== undefined || ver !== 3) return CORRUPT;
    return { kind: 'intent', intent: { ...(parsed as PendingIntentPayload), operation } };
  }

  // ── batch (3B2B-R2, optional) ──
  if ('batch' in parsed && parsed.batch !== undefined) {
    if (!isValidBatchIntent(parsed.batch)) return CORRUPT;
  }

  // ── linkIntent ──
  if ('linkIntent' in parsed && parsed.linkIntent !== undefined) {
    if (!isValidLinkIntent(parsed.linkIntent)) return CORRUPT;
    return {
      kind: 'intent',
      intent: { ...(parsed as PendingIntentPayload), operation },
    };
  }
  // No linkIntent at all — only legal for a v1 payload, which meant an APPEND
  // of the first image and nothing else. A v3 replace without a slot would be
  // a guess, so it is rejected above by the operation check landing here.
  if (operation !== 'append') return CORRUPT;
  return {
    kind: 'intent',
    intent: {
      ...(parsed as PendingIntentPayload),
      intentVersion: 1,
      operation: 'append',
      linkIntent: { ...LINK_INTENT_FIRST_IMAGE },
    },
  };
}

function isValidLinkIntent(li: any): boolean {
  return (
    !!li &&
    typeof li.isPrimary === 'boolean' &&
    typeof li.sortOrder === 'number' &&
    Number.isInteger(li.sortOrder) &&
    li.sortOrder >= 0
  );
}

/** The frozen finalize result, or null when the cell holds an intent/nothing.
 *  Throws on a damaged cell — a corrupt payload must never read as "absent". */
function parseCachedResult(raw: unknown): FinalizeResult | null {
  const view = parseResultJson(raw);
  if (view.kind === 'corrupt') throw corruptIntent();
  return view.kind === 'result' ? view.result : null;
}

/** ALTFOTO-UMSTELLUNG — nur lesend: das eingefrorene Ergebnis eines FERTIGEN Aufnahme-Jobs, sonst
 *  null (nicht `ready`, kein Ergebnis, beschädigte Zelle — eine beschädigte Zelle ist nie „brauchbar").
 *  Für die Erkennung einer früheren Größenklasse im Cutover; schreibt nichts. */
export function readyJobResult(row: { state?: unknown; result_json?: unknown } | null | undefined): FinalizeResult | null {
  if (!row || row.state !== 'ready') return null;
  try { return parseCachedResult(row.result_json); } catch { return null; }
}

/** The frozen pre-publication intent, or null when the cell holds a result/
 *  edit-plan/nothing. Throws on a damaged cell. */
function parseCachedIntent(raw: unknown): PendingIntentPayload | null {
  const view = parseResultJson(raw);
  if (view.kind === 'corrupt') throw corruptIntent();
  return view.kind === 'intent' ? view.intent : null;
}

/** The frozen edit-plan envelope, or null when the cell holds anything else.
 *  Throws on a damaged cell. */
function parseCachedEditPlan(raw: unknown): EditPlanEnvelope | null {
  const view = parseResultJson(raw);
  if (view.kind === 'corrupt') throw corruptIntent();
  return view.kind === 'edit_plan' ? view.env : null;
}

function corruptIntent(): CoordinatorError {
  return new CoordinatorError('MEDIA_DB_MEDIA_CONFLICT', 'MEDIA_INTENT_CORRUPT');
}

/** The operation a stored intent describes, defaulted for pre-v3 payloads. */
function operationOf(intent: PendingIntentPayload): IntentOperation {
  return intent.operation ?? 'append';
}

/** Sort key for recovery ordering: the frozen slot (sortOrder) of a job, or a
 *  large sentinel when it has no resolvable intent (processed last). */
function recoverySortKey(row: Record<string, unknown>): number {
  try {
    const intent = parseCachedIntent(row.result_json);
    const so = intent?.linkIntent?.sortOrder;
    return typeof so === 'number' ? so : Number.MAX_SAFE_INTEGER;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** The synthetic ingest_request_id an edit plan is stored under. */
export function editRequestId(batchId: string): string {
  return `edit:${batchId}`;
}

/** Loose value-array equality for the product-edit convergence guard: NULL vs
 *  non-NULL must differ; otherwise compare by string form (sql.js may hand back
 *  a number where the plan froze a numeric string, and vice versa). */
function valuesEqual(a: Array<unknown>, b: Array<unknown>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if ((x == null) !== (y == null)) return false;
    if (x != null && String(x) !== String(y)) return false;
  }
  return true;
}

/** Canonical, order-stable signature of a gallery for baseline/target equality.
 *  Sorted by slot so it is independent of row order. */
function gallerySignature(items: Array<{ mediaId: string; storedHash: string; sortOrder: number; isPrimary: boolean }>): string {
  const sorted = items.slice().sort((a, b) => a.sortOrder - b.sortOrder);
  return JSON.stringify(sorted.map((i) => [i.sortOrder, i.mediaId, i.storedHash, i.isPrimary ? 1 : 0]));
}

/** The gallery an edit plan's target describes (mediaId derived for new slots). */
function targetGallery(plan: EditPlan): Array<{ mediaId: string; storedHash: string; sortOrder: number; isPrimary: boolean }> {
  return plan.target.map((slot, i) => ({
    mediaId: slot.source === 'keep' ? slot.mediaId : mediaIdFor(slot.requestId),
    storedHash: slot.storedHash,
    sortOrder: i,
    isPrimary: i === 0,
  }));
}

function isValidBatchIntent(b: any): boolean {
  return (
    !!b &&
    typeof b.batchId === 'string' && b.batchId.length > 0 &&
    typeof b.expectedCount === 'number' &&
    Number.isInteger(b.expectedCount) && b.expectedCount > 0
  );
}

/** Storage-key format contract shared with the Rust core (`{scope}/{aa}/{hash}.{ext}`). */
function storageKeyFor(scope: string, hash: string, extension: string): string {
  return `${scope}/${hash.slice(0, 2)}/${hash}.${extension}`;
}

function intentPayloadFor(
  scope: string,
  prepared: PrepareResult,
  linkIntent: LinkIntent,
  operation: IntentOperation,
  previousLinkId?: string,
  batch?: BatchIntent,
): PendingIntentPayload {
  return {
    kind: 'intent',
    intentVersion: 3,
    operation,
    ...(operation === 'replace' ? { previousLinkId } : {}),
    ...(batch ? { batch: { ...batch } } : {}),
    main: {
      ...prepared.main_descriptor,
      storage_key: storageKeyFor(scope, prepared.main_descriptor.hash, prepared.main_descriptor.extension),
    },
    thumbnail: {
      ...prepared.thumbnail_descriptor,
      storage_key: storageKeyFor(scope, prepared.thumbnail_descriptor.hash, prepared.thumbnail_descriptor.extension),
    },
    linkIntent: { ...linkIntent },
  };
}

/** Build an intent-shaped snapshot from a CommitResult — same shape as the
 *  intent we would have written pre-publication, so recovery can compare
 *  them for equality without leaking any commit-only fields. */
function intentPayloadFrom(
  scope: string,
  commit: CommitResult,
  linkIntent: LinkIntent,
  operation: IntentOperation,
  previousLinkId?: string,
): PendingIntentPayload {
  void scope; // scope is implicit in the storage_key format; kept for symmetry
  return {
    kind: 'intent',
    intentVersion: 3,
    operation,
    ...(operation === 'replace' ? { previousLinkId } : {}),
    main: {
      ...commit.main_descriptor,
      storage_key: commit.main_storage_key,
    },
    thumbnail: {
      ...commit.thumbnail_descriptor,
      storage_key: commit.thumbnail_storage_key,
    },
    linkIntent: { ...linkIntent },
  };
}

/**
 * Full manifest equality — content descriptors AND the frozen link intent.
 *
 * The Rust-computed `request_hash` binds only the *bytes* + normalisation
 * params; it does NOT cover the gallery position. So a retry that reuses the
 * same `ingest_request_id` and the same hash but asks for a DIFFERENT slot
 * must be caught here, by exact manifest comparison, before any Rust commit.
 */
function intentsEqual(a: PendingIntentPayload, b: PendingIntentPayload): boolean {
  const aLink = a.linkIntent ?? LINK_INTENT_FIRST_IMAGE;
  const bLink = b.linkIntent ?? LINK_INTENT_FIRST_IMAGE;
  return (
    a.main.hash === b.main.hash &&
    a.main.byte_size === b.main.byte_size &&
    a.main.content_kind === b.main.content_kind &&
    a.main.mime_type === b.main.mime_type &&
    a.main.extension === b.main.extension &&
    a.main.storage_key === b.main.storage_key &&
    a.thumbnail.hash === b.thumbnail.hash &&
    a.thumbnail.byte_size === b.thumbnail.byte_size &&
    a.thumbnail.content_kind === b.thumbnail.content_kind &&
    a.thumbnail.mime_type === b.thumbnail.mime_type &&
    a.thumbnail.extension === b.thumbnail.extension &&
    a.thumbnail.storage_key === b.thumbnail.storage_key &&
    linkIntentsEqual(aLink, bLink) &&
    // 3A-R2: the operation and its target are part of the manifest identity.
    // Same request id + same bytes + same slot but "replace X" vs "append"
    // (or "replace Y") are different requests and must not be conflated.
    operationOf(a) === operationOf(b) &&
    (a.previousLinkId ?? null) === (b.previousLinkId ?? null)
  );
}

function paramsToPositional(
  sql: string,
  bound: Record<string, unknown>,
): { sql: string; values: unknown[] } {
  // sql.js does not accept named parameters via `.exec(sql, params)` on all
  // versions; we compile down to positional `?`. Keeps the wire layer stable.
  const order: string[] = [];
  const compiled = sql.replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, (m) => {
    order.push(m);
    return '?';
  });
  return { sql: compiled, values: order.map((k) => bound[k]) };
}

/** D7 — die Spalten eines Artikels, die eine Rechnung druckt (Name, Kurzangaben, SKU). */
const INVOICE_PRINT_COLUMNS: readonly string[] = ['brand', 'name', 'sku', 'category_id', 'condition', 'attributes'];

/** Eine Datenbank ohne Rechnungen (Medien-Testaufbau, sehr alter Stand) hat nichts einzufrieren. */
function hasInvoiceSnapshotColumn(db: RawDb): boolean {
  const t = db.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'invoice_lines' LIMIT 1`);
  if (t.length === 0 || t[0].values.length === 0) return false;
  const cols = db.exec(`PRAGMA table_info(invoice_lines)`);
  return cols.length > 0 && cols[0].values.some((v) => v[1] === 'product_snapshot');
}

function firstRow(
  db: RawDb,
  sql: string,
  bound: Record<string, unknown>,
): Record<string, unknown> | null {
  const { sql: compiled, values } = paramsToPositional(sql, bound);
  const rows = db.exec(compiled, values);
  if (rows.length === 0 || rows[0].values.length === 0) return null;
  return zip(rows[0].columns, rows[0].values[0]);
}

function allRows(
  db: RawDb,
  sql: string,
  bound?: Record<string, unknown>,
): Array<Record<string, unknown>> {
  if (bound) {
    const { sql: compiled, values } = paramsToPositional(sql, bound);
    const rows = db.exec(compiled, values);
    if (rows.length === 0) return [];
    return rows[0].values.map((v) => zip(rows[0].columns, v));
  }
  const rows = db.exec(sql);
  if (rows.length === 0) return [];
  return rows[0].values.map((v) => zip(rows[0].columns, v));
}

function zip(columns: string[], values: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i++) out[columns[i]] = values[i];
  return out;
}
