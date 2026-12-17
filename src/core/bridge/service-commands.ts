// CENTRAL-C3F — eine Reparatur und ein Agenten-Transfer von einem zweiten Rechner.
//
// Der erste Befund dieses Schnitts steht vor jedem Code, weil er den halben Auftrag umgeschrieben
// hat: **„Transfer" heißt hier NICHT Filialtransfer.** `agent_transfers` trägt EIN Produkt
// (`product_id`, keine Zeilen, keine Menge) und keine Quell- oder Zielfiliale — im ganzen Baum
// gibt es kein `source_branch`/`destination_branch`. Ein Stück Ware geht auf Kommission zu einem
// Agenten; der Bestandseffekt ist ein Statuswechsel am Artikel (`in_stock`/`OWN` →
// `with_agent`/`AGENT` und zurück), keine Mengenbuchung, kein Zwischenzustand. „Quelle
// reduzieren, Ziel erhöhen" gibt es hier nicht, und es wurde auch nicht erfunden: was
// beschrieben werden muss, ist der Vertrag, den das Haus wirklich hat.
//
// Fünf Operationen, jede aus einem echten Bildschirm:
//
//  • **`repairs.create`** — der „Create"-Knopf der Reparaturliste (`createRepair`).
//  • **`repairs.update`** — der „Save"-Knopf der Reparaturseite (`updateRepair`).
//  • **`transfers.create`** — „New transfer" der Agentenseite. Sie ruft
//    `createTransferForCustomer`, und das ist wichtig: der Mensch wählt einen KUNDEN, das Haus
//    findet oder legt den Agenten dazu an. Ein `agentId` im Rumpf gäbe es hier nicht.
//  • **`transfers.update`** — der „Save"-Knopf der Transferseite, aber mit einem ENGEN Feldsatz:
//    `updateTransfer` ist im Haus ein generischer Setzer über zwanzig Spalten, darunter
//    Verkaufspreis, Provisionsbetrag, Abrechnungsstand und Rechnungsverknüpfung. Nichts davon ist
//    eine Eingabe; alles davon entsteht aus einem Vorgang.
//  • **`transfers.mark_returned`** — die Ware kommt zurück. Das ist der Gegenpol zum Anlegen und
//    schließt den normalen Kreislauf: hinaus auf Kommission, zurück ins Lager.
//
// Was ausdrücklich NICHT dabei ist, und warum: `markTransferSold`, `markTransferSettled`,
// `convertTransferToInvoice`, `undoTransferInvoiceConvert`, `deleteTransfer` (Forderung, Geld,
// Rechnung, destruktiv), sowie bei der Reparatur `updateStatus` (bucht Lieferantenverbindlich-
// keiten über `commitRepairLineExpenses`), `deleteRepair` und die Rechnungserzeugung. Jede davon
// ist ein eigener Vertrag mit eigenen Beweisen — keine davon ist Teil des normalen Anlegens oder
// Änderns.

import { getDatabase, saveDatabaseDurably } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import {
  beginLedgerTransaction, commitLedgerTransaction, rollbackLedgerTransaction,
} from '@/core/ledger/posting';
import { useRepairStore, sumOpenRepairLineCosts } from '@/stores/repairStore';
import { useAgentStore } from '@/stores/agentStore';
import { CARD_BRANDS, CardFeeNotConfigured } from '@/core/finance/card-fees';
import { SUPPLIER_CREDIT_LOCK_MESSAGE } from '@/core/finance/expenseSettlement';
import {
  REPAIR_CUSTOMER_PAID_FROM, REPAIR_INTERNAL_PAID_FROM, REPAIR_TAX_SCHEMES, REPAIR_TYPES, type Repair,
} from '@/core/models/types';
import {
  REPAIR_EDIT_INPUTS, REPAIR_MAX_PHOTOS, RepairActionRejected, assertRepairEditRefs, buildRepairEditPatch,
  normalizeRepairCreate, planRepairCreate, type RepairCreateInput, type RepairEditInput, type RepairPhotoSlot,
} from '@/core/repairs/repair-rules';
import { changeRepairCustomerInHouse, houseRepairPort } from '@/core/repairs/repair-house';
import { applyRepairGallery, resolveRepairPhotoSlots } from '@/core/repairs/repair-media';
import {
  TRANSFER_BATCH_MAX, TRANSFER_SETTLEMENT_MODELS, TransferActionRejected, normalizeTransferBatch, normalizeTransferCreate,
  transferEditPatch, type TransferBatchForm, type TransferBatchItem, type TransferEditPatch,
} from '@/core/agents/transfer-rules';
import { createTransferInHouse, createTransfersInHouse, editTransferInHouse } from '@/core/agents/transfer-house';
import {
  assertHouseBranch, discardStagedAfterSuccess, invokeDiscardStaged, invokeReadStagedRecord, isStagingId,
  readStagedAsRecordImages, stagingOwnerOf, type StagedMediaDiscard, type StagedMediaReader, type StagingOwner,
} from './remote-create-support';
import {
  CommandNotEvaluated, CommandRejected, runRemoteCommand, type CommandOutcome, type EngineDeps,
} from './mutation-engine';
import type { CommandIdentity } from './command-ledger';
import { BusinessError, registerCommand, type CommandActor } from './command-registry';
import { watchLedgerPosts } from '@/core/ledger/posting';

export const OP_REPAIRS_CREATE = 'repairs.create';
export const OP_REPAIRS_UPDATE = 'repairs.update';
export const OP_TRANSFERS_CREATE = 'transfers.create';
export const OP_TRANSFERS_UPDATE = 'transfers.update';
export const OP_TRANSFERS_MARK_RETURNED = 'transfers.mark_returned';

/** Die fünf Namen dieses Schnitts — dieselbe Liste kennt auch Rust. */
export const C3F_MUTATIONS = [
  OP_REPAIRS_CREATE, OP_REPAIRS_UPDATE,
  OP_TRANSFERS_CREATE, OP_TRANSFERS_UPDATE, OP_TRANSFERS_MARK_RETURNED,
] as const;

/** Ein unbrauchbarer Rumpf. Kein Urteil der Domäne — es wurde nie etwas bewertet. */
export class ServicePayloadError extends Error {
  readonly code = 'INVALID_PAYLOAD';
  constructor(message: string) {
    super(message);
    this.name = 'ServicePayloadError';
  }
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function onlyKnownFields(raw: Record<string, unknown>, allowed: readonly string[]): void {
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) throw new ServicePayloadError(`unknown field: ${k}`);
  }
}
function reqString(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new ServicePayloadError(`${name} is required`);
  return v.trim();
}
function optString(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ServicePayloadError(`${name} must be a string`);
  const t = v.trim();
  return t === '' ? undefined : t;
}
function money(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new ServicePayloadError(`${name} must be a number of at least 0`);
  }
  return v;
}
/** Die zuvor GELESENE Fassung. Der Client darf sie nicht wählen, nur zurückreichen. */
function expectedRevisionOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new ServicePayloadError('expectedRevision is required — an edit must say which revision it saw');
  }
  return v;
}

/**
 * Der Vergleich der Fassung, INNERHALB der Transaktion und gegen die Zeile selbst.
 *
 * Das Urteil ist eingefroren: diese Anfrage beschreibt einen Stand, den es nicht mehr gibt, und
 * sie wird nie wieder gültig. Wer trotzdem ändern will, liest neu — mit einer neuen Kennung.
 */
function assertRevision(table: 'repairs' | 'agent_transfers', id: string, expected: number, notFound: string): void {
  const live = query(`SELECT revision FROM ${table} WHERE id = ?`, [id])[0];
  if (!live) throw new CommandRejected(notFound, 'no such record');
  const now = Number(live.revision ?? 0);
  if (now !== expected) {
    throw new CommandRejected(
      'RECORD_CHANGED',
      `this record changed since you opened it (you saw ${expected}, it is now ${now})`,
    );
  }
}

export function serviceDeps(): EngineDeps {
  return {
    db: getDatabase() as never,
    begin: beginLedgerTransaction,
    commit: commitLedgerTransaction,
    rollback: rollbackLedgerTransaction,
    durableSave: saveDatabaseDurably,
    now: () => new Date().toISOString(),
  };
}

export type ServiceResult = { readonly [k: string]: unknown };

// ── Reparatur: anlegen ────────────────────────────────────────────────────

/**
 * R5C — die Eingabe der Anlegemaske in DER Form, die auch der Primary an seiner eigenen Maske baut
 * (`normalizeRepairCreate`), dazu die Fotos als Kennungen der Zwischenablage.
 */
export interface RepairCreateRequest {
  input: RepairCreateInput;
  photos: Array<{ stagingId: string }>;
}

/** Was es bei einer Reparatur an EIGENER Ware nicht gibt: die Maske zeigt es dort nicht. */
const OWN_HAS_NO = [
  'customerId', 'chargeToCustomer', 'taxScheme', 'itemCategoryId', 'itemAttributes',
  'itemBrand', 'itemModel', 'itemReference', 'itemSerial', 'itemDescription',
] as const;

/**
 * Eine flache Merkmalsliste: Text, Zahl oder Ja/Nein — geprüft, BEVOR etwas bewertet wird. Einzige Ausnahme (REPAIR-STONES,
 * Owner 17.12.): die Steinliste unter `stones` als Liste von Zeilen-Objekten; Inhalt und Kategorie prüft die Regel des
 * Hauses (repair-rules `attributes` → normalizeStoneAttributes) — dieselbe wie am Primary.
 */
function plainAttributes(v: unknown, name: string): void {
  if (!isPlain(v)) throw new ServicePayloadError(`${name} must be an object`);
  for (const [k, x] of Object.entries(v)) {
    const flach = typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x));
    const steine = k === 'stones' && Array.isArray(x) && x.every((r) => isPlain(r));
    if (!flach && !steine) throw new ServicePayloadError(`${name}.${k} must be text, a number or yes/no`);
  }
}

/** R5C — Fotos im Auftrag: vorhandene nach ihrer Stelle, neue nach ihrer Ablagekennung. Nie Bytes. */
function parsePhotos(raw: unknown, allowKeep: boolean): RepairPhotoSlot[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ServicePayloadError('photos must be a list');
  if (raw.length > REPAIR_MAX_PHOTOS) throw new ServicePayloadError(`at most ${REPAIR_MAX_PHOTOS} photos`);
  return raw.map((slot): RepairPhotoSlot => {
    if (isPlain(slot)) {
      const keys = Object.keys(slot);
      if (keys.length === 1 && keys[0] === 'stagingId' && isStagingId(slot.stagingId)) return { stagingId: slot.stagingId };
      if (allowKeep && keys.length === 1 && keys[0] === 'keep'
        && typeof slot.keep === 'string' && slot.keep.startsWith('media-')) return { keep: slot.keep };
    }
    throw new ServicePayloadError(allowKeep
      ? 'a photo is { keep: <media id> } or { stagingId: <content hash> }'
      : 'a new repair has only new photos: { stagingId: <content hash> }');
  });
}

/**
 * Die Fotos auflösen — INNERHALB des Auftrags: neue Bytes aus der Zwischenablage (Eigentümer ist
 * die geprüfte Identität), vorhandene aus der Liste, die die Fassung gerade bestätigt hat.
 */
/**
 * MEDIA-REPAIR — aus dem Plan des zweiten Rechners wird die Galerie in MEDIENKENNUNGEN:
 * neue Bytes aus der Zwischenablage werden aufgenommen (geprüft, normalisiert, veröffentlicht),
 * behaltene Kennungen bleiben. Das läuft VOR der Klammer des Auftrags — der Ingest hat seine
 * eigenen durablen Haltepunkte und darf nicht in einer offenen Transaktion sitzen.
 */
async function resolvePhotoMedia(
  slots: readonly RepairPhotoSlot[], repairId: string | undefined, owner: StagingOwner, read: StagedMediaReader,
  categoryId?: string | null,
): Promise<string[]> {
  const ids = [...new Set(slots.flatMap((x) => ('stagingId' in x ? [x.stagingId] : [])))];
  // POST-PARITY R7B PP-12 — der Standardleser gibt das Foto so heraus, wie es gespeichert wird (≤ 100 000 B).
  const data = await readStagedAsRecordImages(ids, owner, read, (m) => new ServicePayloadError(m));
  const byId = new Map(ids.map((id, i) => [id, data[i]]));
  const plan = slots.map((x) => ('stagingId' in x ? { dataUrl: String(byId.get(x.stagingId)) } : { keep: x.keep }));
  // BILDSPEICHER — Größenklasse aus der Artikelkategorie (genannt oder aus der Zeile der Reparatur).
  return resolveRepairPhotoSlots(plan, undefined, repairId, categoryId);
}

const stagedIdsOf = (slots: readonly RepairPhotoSlot[] | undefined): string[] =>
  [...new Set((slots ?? []).flatMap((x) => ('stagingId' in x ? [x.stagingId] : [])))];

/** Ein Nein der geteilten Regeln ist ein eingefrorenes Nein des Auftrags — mit demselben Code. */
function house<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RepairActionRejected || e instanceof TransferActionRejected || e instanceof CardFeeNotConfigured) {
      throw new CommandRejected(e.code, e.message);
    }
    throw e;
  }
}

/** Nur für Tests: die Zwischenablage ohne Tauri. Voreingestellt sind die echten Aufrufe. */
export interface RepairEngineExtras {
  readStaged?: StagedMediaReader;
  discardStaged?: StagedMediaDiscard;
}

/**
 * Was ein Mensch am Aufnahmebildschirm eingibt — und nichts sonst.
 *
 * Ausdrücklich NICHT dabei: `repairNumber` und `voucherCode` (beide vergibt der Primary),
 * `status` (jede neue Reparatur beginnt bei `received`, das ist kein Feld), `margin` (rechnet der
 * Primary aus Preis minus Kosten), `invoiceId`, die Zahlwege.
 *
 * R5C — die Reparatur an EIGENER Ware ist jetzt dabei, mit genau dem Vertrag der Maske: der
 * Artikel (`productId`) und optional sein Los (`lotId`). Kunde, Preis, Steuerwahl und
 * Artikelangaben gibt es dort nicht — den Platzhalter-Kunden, `in_repair` am Artikel und dessen
 * Angaben setzt der Primary. Bei der Kundenreparatur umgekehrt: kein Artikel, kein Los. Dazu die
 * übrigen Felder der Maske (Kategorie, Merkmale, Referenz, Beschreibung, Mitarbeiter, Fotos).
 * `externalVendor` und die Steuer `MARGIN` sind nicht mehr dabei: keine Maske bietet sie an.
 */
export function parseRepairCreate(raw: unknown): RepairCreateRequest {
  if (!isPlain(raw)) throw new ServicePayloadError('payload must be an object');
  onlyKnownFields(raw, [
    'repairScope', 'customerId', 'productId', 'lotId', 'itemCategoryId', 'itemAttributes',
    'itemBrand', 'itemModel', 'itemReference', 'itemSerial', 'itemDescription', 'issueDescription',
    'repairType', 'workshopSupplierId', 'plannedWorkshopSupplierId', 'estimatedCost', 'internalCost', 'chargeToCustomer',
    'estimatedReady', 'taxScheme', 'staffId', 'notes', 'photos', 'receivedAt',
    'inHouseWorkType', 'inHouseCost', 'workshopWorkType', 'costDate', 'workshopFee',
  ]);
  const scope = raw.repairScope === undefined ? 'CUSTOMER' : String(raw.repairScope);
  if (scope !== 'CUSTOMER' && scope !== 'OWN') throw new ServicePayloadError(`unknown repair scope: ${scope || '(none)'}`);
  if (scope === 'OWN') {
    for (const k of OWN_HAS_NO) {
      if (raw[k] !== undefined) {
        throw new ServicePayloadError(`${k} does not belong to a repair of our own stock — the item is the product`);
      }
    }
    reqString(raw.productId, 'productId');
  } else {
    for (const k of ['productId', 'lotId']) {
      if (raw[k] !== undefined) throw new ServicePayloadError(`${k} belongs to a repair of our own stock`);
    }
    reqString(raw.customerId, 'customerId');
  }
  const repairType = raw.repairType === undefined ? 'internal' : String(raw.repairType);
  if (!(REPAIR_TYPES as readonly string[]).includes(repairType)) {
    throw new ServicePayloadError(`unknown repair type: ${repairType || '(none)'}`);
  }
  if (raw.taxScheme !== undefined && !(REPAIR_TAX_SCHEMES as readonly unknown[]).includes(raw.taxScheme)) {
    throw new ServicePayloadError(`unknown tax scheme: ${String(raw.taxScheme) || '(none)'}`);
  }
  for (const k of ['estimatedCost', 'internalCost', 'chargeToCustomer', 'inHouseCost', 'workshopFee'] as const) {
    if (raw[k] !== undefined && raw[k] !== null) money(raw[k], k);
  }
  for (const k of ['customerId', 'productId', 'lotId', 'itemCategoryId', 'itemBrand', 'itemModel',
    'itemReference', 'itemSerial', 'itemDescription', 'workshopSupplierId', 'plannedWorkshopSupplierId', 'estimatedReady', 'staffId', 'notes', 'receivedAt', 'costDate'] as const) {
    optString(raw[k], k);
  }
  if (raw.itemAttributes !== undefined) plainAttributes(raw.itemAttributes, 'itemAttributes');
  const issueDescription = reqString(raw.issueDescription, 'issueDescription');
  const photos = (parsePhotos(raw.photos, false) ?? []) as Array<{ stagingId: string }>;
  let input: RepairCreateInput;
  try {
    // DIESELBE Aufbereitung wie an der Maske des Primary — nicht eine zweite.
    input = normalizeRepairCreate({
      ...(raw as unknown as Partial<Repair>), repairScope: scope, repairType: repairType as Repair['repairType'], issueDescription,
    });
  } catch (e) {
    if (e instanceof RepairActionRejected) throw new ServicePayloadError(e.message);
    throw e;
  }
  return { input, photos };
}

function repairState(id: string): ServiceResult {
  const r = query(
    'SELECT id, repair_number, customer_id, status, repair_type, repair_scope, product_id, lot_id, '
    + 'tax_scheme, invoice_id, estimated_cost, actual_cost, '
    + 'internal_cost, charge_to_customer, margin, voucher_code, revision, updated_at '
    + 'FROM repairs WHERE id = ?', [id],
  )[0];
  return {
    repairId: id,
    repairNumber: String(r?.repair_number ?? ''),
    customerId: String(r?.customer_id ?? ''),
    status: String(r?.status ?? ''),
    repairType: String(r?.repair_type ?? ''),
    repairScope: String(r?.repair_scope ?? ''),
    productId: String(r?.product_id ?? ''),
    lotId: String(r?.lot_id ?? ''),
    taxScheme: String(r?.tax_scheme ?? ''),
    invoiceId: String(r?.invoice_id ?? ''),
    estimatedCost: r?.estimated_cost === null || r?.estimated_cost === undefined ? null : Number(r.estimated_cost),
    actualCost: r?.actual_cost === null || r?.actual_cost === undefined ? null : Number(r.actual_cost),
    internalCost: Number(r?.internal_cost ?? 0),
    chargeToCustomer: r?.charge_to_customer === null || r?.charge_to_customer === undefined ? null : Number(r.charge_to_customer),
    // Die Marge ist ein ERGEBNIS des Hauses, keine Eingabe.
    margin: r?.margin === null || r?.margin === undefined ? null : Number(r.margin),
    voucherCode: String(r?.voucher_code ?? ''),
    revision: Number(r?.revision ?? 0),
    updatedAt: String(r?.updated_at ?? ''),
  };
}

export async function runRepairCreate(
  deps: EngineDeps, identity: CommandIdentity, raw: unknown, extras: RepairEngineExtras = {},
): Promise<CommandOutcome> {
  const req = parseRepairCreate(raw);
  const read = extras.readStaged ?? invokeReadStagedRecord;
  const discard = extras.discardStaged ?? invokeDiscardStaged;
  const owner = stagingOwnerOf(identity);
  const outcome = await runRemoteCommand(deps, identity, async () => {
    // R5C — in die Bücher DIESER Filiale, oder gar nicht: Belegnummer und der Platzhalter-Kunde
    // der eigenen Ware entstehen in der Filiale der Sitzung.
    assertHouseBranch(identity);
    // Dieselbe Vorbereitung wie an der Maske des Primary (`createRepairOnPrimary`): Kunde — oder
    // eigener Artikel samt Los —, Pflichtfelder der Kategorie, Werkstatt, Mitarbeiter, die eigenen
    // Kosten aus der geteilten Ableitung (C3F FINAL), und bei eigener Ware die Angaben DES ARTIKELS.
    const data = house(() => planRepairCreate(req.input, houseRepairPort(identity.branchId)));
    // Die Fotos INNERHALB des Auftrags: eine Wiederholung derselben Kennung kommt gar nicht bis hierher.
    const mediaIds = await resolvePhotoMedia(req.photos, undefined, owner, read, data.itemCategoryId);
    // Ab hier rechnet das Haus: Belegnummer und Gutscheincode aus seinen eigenen Quellen, der
    // Anfangsstatus, bei eigener Ware `in_repair` am Artikel und der Platzhalter-Kunde, und — wenn
    // Werkstatt und Kosten zusammenkommen — die erste Arbeitszeile.
    // MEDIA-REPAIR — die Zeile hält keine Bytes mehr; die Fotos hängen als Verknüpfungen daran,
    // in DERSELBEN Klammer wie die Reparatur.
    // Owner 12.11.2026 — `createRepair` kann verständlich ablehnen (Kostendatum fehlt): als Nein des Hauses, VOR jedem Schreiben.
    const repair = house(() => useRepairStore.getState().createRepair({ ...data, images: [] }));
    if (mediaIds.length > 0) house(() => applyRepairGallery(repair.id, mediaIds));
    return repairState(repair.id) as unknown as Record<string, unknown>;
  });
  // Erst wenn der Auftrag wirklich durch ist, verliert die Ablage ihren Zweck.
  if (outcome.kind === 'ok') await discardStagedAfterSuccess(stagedIdsOf(req.photos), owner, discard);
  return outcome;
}

// ── Reparatur: ändern ─────────────────────────────────────────────────────

/**
 * R5C — genau die Eingaben der „Save"-Maske (`REPAIR_EDIT_INPUTS`), jede nur, wenn sie sich
 * geändert hat; `null` heißt „geleert". Die Fotos reisen als Plan.
 */
export interface RepairUpdateRequest {
  id: string;
  expectedRevision: number;
  changes: Partial<Record<RepairEditInput, unknown>>;
  photos?: RepairPhotoSlot[];
  /** HOTFIX F2 — „Change customer": ein eigener Speichervorgang (nur zusammen mit dem Grund, ohne andere Felder). */
  customerChange?: { customerId: string; reason: string };
}

const EDIT_FIELDS = REPAIR_EDIT_INPUTS.filter((k) => k !== 'images');

/**
 * Genau die Felder, die der „Save"-Knopf der Reparaturseite schreibt — seit R5C ALLE davon: dazu
 * die Zahlwege (Kunde, Kartenart, eigene Kosten), Kategorie und Merkmale, Referenz,
 * Beschreibung, Problem und Fotos. Was er AUSRECHNET, reist nie mit: `internalCost` in seiner
 * abgeleiteten Form, `margin` und die Kartenart außerhalb einer Kartenzahlung. Das leitet der
 * Primary aus dem Stand ab, der NACH dieser Änderung gilt — mit DERSELBEN Funktion wie die Maske
 * (`buildRepairEditPatch`); zwei Rechner, die je ein Feld ändern, kommen so zur selben Marge.
 *
 * Nicht dabei: `status` (eigener Vertrag mit Buchungen), `repairNumber`, `voucherCode`,
 * `invoiceId`, `repairScope`, `productId`, `customerId`, `taxScheme` (wählt der Rechnungsdialog)
 * und `externalVendor` (kein Feld der Maske).
 */
export function parseRepairUpdate(raw: unknown): RepairUpdateRequest {
  if (!isPlain(raw)) throw new ServicePayloadError('payload must be an object');
  onlyKnownFields(raw, ['id', 'expectedRevision', ...EDIT_FIELDS, 'photos', 'customerId', 'customerChangeReason']);
  const out: RepairUpdateRequest = {
    id: reqString(raw.id, 'id'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
    changes: {},
  };
  // HOTFIX F2 — die Kundenkorrektur reist allein: Kunde + Grund, keine weiteren Felder, keine Fotos.
  if (raw.customerId !== undefined || raw.customerChangeReason !== undefined) {
    const andere = Object.keys(raw).filter((k) => !['id', 'expectedRevision', 'customerId', 'customerChangeReason'].includes(k));
    if (andere.length > 0) throw new ServicePayloadError('a customer change is saved on its own');
    out.customerChange = { customerId: reqString(raw.customerId, 'customerId'), reason: reqString(raw.customerChangeReason, 'customerChangeReason') };
    return out;
  }
  const c = out.changes as Record<string, unknown>;
  const nullableText = (k: string): void => {
    if (raw[k] === undefined) return;
    c[k] = raw[k] === null ? null : reqString(raw[k], k);
  };
  const nullableMoney = (k: string): void => {
    if (raw[k] === undefined) return;
    c[k] = raw[k] === null ? null : money(raw[k], k);
  };
  const nullableOneOf = (k: string, list: readonly string[]): void => {
    if (raw[k] === undefined) return;
    if (raw[k] !== null && !list.includes(raw[k] as string)) throw new ServicePayloadError(`unknown ${k}: ${String(raw[k])}`);
    c[k] = raw[k];
  };
  for (const k of ['diagnosis', 'workshopSupplierId', 'plannedWorkshopSupplierId', 'estimatedReady', 'itemCategoryId', 'itemBrand',
    'itemModel', 'itemReference', 'itemSerial', 'itemDescription']) nullableText(k);
  for (const k of ['estimatedCost', 'actualCost', 'chargeToCustomer']) nullableMoney(k);
  if (raw.internalCost !== undefined && raw.internalCost !== null) c.internalCost = money(raw.internalCost, 'internalCost');
  if (raw.notes !== undefined) c.notes = raw.notes === null ? null : String(raw.notes);
  if (raw.issueDescription !== undefined) {
    // Die Maske lässt das Feld leeren; die Spalte trägt dann '' — kein NULL, kein Nein.
    if (typeof raw.issueDescription !== 'string') throw new ServicePayloadError('issueDescription must be text');
    c.issueDescription = raw.issueDescription;
  }
  if (raw.repairType !== undefined) {
    const rt = String(raw.repairType);
    if (!(REPAIR_TYPES as readonly string[]).includes(rt)) throw new ServicePayloadError(`unknown repair type: ${rt}`);
    c.repairType = rt;
  }
  nullableOneOf('customerPaidFrom', REPAIR_CUSTOMER_PAID_FROM);
  nullableOneOf('internalPaidFrom', REPAIR_INTERNAL_PAID_FROM);
  nullableOneOf('customerCardBrand', CARD_BRANDS);
  if (raw.itemAttributes !== undefined) {
    plainAttributes(raw.itemAttributes, 'itemAttributes');
    c.itemAttributes = raw.itemAttributes;
  }
  out.photos = parsePhotos(raw.photos, true);
  if (Object.keys(c).length === 0 && !out.photos) throw new ServicePayloadError('an edit must change something');
  return out;
}

export async function runRepairUpdate(
  deps: EngineDeps, identity: CommandIdentity, raw: unknown, extras: RepairEngineExtras = {},
): Promise<CommandOutcome> {
  const req = parseRepairUpdate(raw);
  const read = extras.readStaged ?? invokeReadStagedRecord;
  const discard = extras.discardStaged ?? invokeDiscardStaged;
  const owner = stagingOwnerOf(identity);
  // MEDIA-REPAIR — die neuen Aufnahmen werden VOR der Klammer zu Medien (eigene Haltepunkte). Ein
  // Nein der Ablage wird NICHT hier geworfen: eine Wiederholung desselben Auftrags (die Ablage ist
  // dann längst geräumt) muss die eingefrorene Antwort bekommen, nicht einen Fehler.
  let galleryMediaIds: string[] | undefined;
  let fotoFehler: unknown = null;
  if (req.photos) {
    try { galleryMediaIds = await resolvePhotoMedia(req.photos, req.id, owner, read); } catch (e) { fotoFehler = e; }
  }
  const outcome = await runRemoteCommand(deps, identity, async () => {
    if (fotoFehler) throw fotoFehler;
    assertHouseBranch(identity);
    const live = query('SELECT id FROM repairs WHERE id = ? AND branch_id = ?', [req.id, identity.branchId])[0];
    if (!live) throw new CommandRejected('REPAIR_NOT_FOUND', 'no such repair in this branch');
    assertRevision('repairs', req.id, req.expectedRevision, 'REPAIR_NOT_FOUND');
    const rs = useRepairStore.getState();
    rs.loadRepairs();
    const seen = rs.getRepair(req.id);
    if (!seen) throw new CommandNotEvaluated('REPAIR_NOT_LOADED', 'the repair could not be read');
    if (req.customerChange) {
      // HOTFIX F2 — dieselbe Hausfolge wie „Change customer" am Primary (Rolle, Sperren, Protokoll).
      const cc = req.customerChange;
      house(() => changeRepairCustomerInHouse({ repairId: req.id, customerId: cc.customerId, reason: cc.reason },
        { branchId: identity.branchId, userId: identity.userId, role: (identity as { role?: string }).role }));
      return repairState(req.id) as unknown as Record<string, unknown>;
    }

    // Der Stand, der NACH dieser Änderung gilt — Feld für Feld: was der Auftrag mitbringt, sonst
    // das, was in der Zeile steht. Die Fassung hat eben bestätigt, dass die Zeile genau das ist,
    // was der Client gesehen hat — also ist das hier derselbe Stand wie seine Maske.
    const effective: Partial<Repair> = { ...seen };
    for (const [k, v] of Object.entries(req.changes)) (effective as Record<string, unknown>)[k] = v === null ? undefined : v;
    void galleryMediaIds;

    // DIESELBE Funktion wie „Save" am Primary: jedes Feld der Maske, dazu die eigenen Kosten, die
    // Marge und die Kartenart — nie aus dem Rumpf.
    // Mit den offenen Kostenzeilen dieser Reparatur — sonst zaehlte ihre Summe doppelt.
    const patch = house(() => buildRepairEditPatch(effective, sumOpenRepairLineCosts(req.id)));
    house(() => assertRepairEditRefs(patch, seen, houseRepairPort(identity.branchId)));
    try {
      // Der Weg des Hauses: die Zeile, dazu die Umbuchung der Kundenzahlung samt Kartengebühr
      // (`syncRepairCustomerPayment`) und das Nachziehen einer spät gesetzten Werkstatt.
      // POST-PARITY PP-13/PP-14 — gebuchte Kopfkosten folgen der Änderung; eine (auch abgefangene)
      // gescheiterte Buchung nimmt alles zurück, ein Nein der Kostenregel ist ein Urteil.
      const buchung = watchLedgerPosts(OP_REPAIRS_UPDATE);
      // MEDIA-REPAIR — die Galerie ZUERST (sie leert auch die alte Bildspalte), dann die Zeile: eine
      // fachliche Änderung, eine Fassung, und der Abgleich trägt den Stand danach.
      if (galleryMediaIds) house(() => applyRepairGallery(req.id, galleryMediaIds));
      house(() => rs.updateRepair(req.id, patch));
      buchung();
    } catch (e) {
      if (e instanceof Error && e.message === SUPPLIER_CREDIT_LOCK_MESSAGE) {
        throw new CommandRejected('SUPPLIER_CREDIT_LOCKED', e.message);
      }
      throw e;
    }
    return repairState(req.id) as unknown as Record<string, unknown>;
  });
  if (outcome.kind === 'ok') await discardStagedAfterSuccess(stagedIdsOf(req.photos), owner, discard);
  return outcome;
}

// ── Agenten-Transfer: anlegen ─────────────────────────────────────────────

export interface TransferCreateRequest {
  customerId: string;
  productId: string;
  agentPrice: number;
  settlementModel: typeof TRANSFER_SETTLEMENT_MODELS[number];
  excessSplitPct?: number;
  returnBy?: string;
  /** BUSINESS-DATE — der Tag der Übergabe; fehlt bei einem älteren zweiten Rechner: heute. */
  transferredAt?: string;
  notes?: string;
  /** R5D — wer das Stück übergeben hat (die Mitarbeiterauswahl der Maske). */
  staffId?: string;
  /** v0.8.121 — Abzüge für einen späteren „I collected"-Verkauf (Standard aus; ein alter PC2 schickt sie nicht). */
  deductVat?: boolean;
  deductCardFees?: boolean;
  /** v0.8.121 — Vormerkung der Abrechnungsart (ein alter PC2 schickt sie nicht = nicht vorgemerkt). */
  collectionPlan?: 'AGENT' | 'CUSTOMER';
}

function deductFlags(raw: Record<string, unknown>): { deductVat?: true; deductCardFees?: true; collectionPlan?: 'AGENT' | 'CUSTOMER' } {
  for (const k of ['deductVat', 'deductCardFees'] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== 'boolean') throw new ServicePayloadError(`${k} must be true or false`);
  }
  if (raw.collectionPlan !== undefined && raw.collectionPlan !== 'AGENT' && raw.collectionPlan !== 'CUSTOMER') {
    throw new ServicePayloadError('collectionPlan must be AGENT or CUSTOMER');
  }
  return {
    ...(raw.deductVat === true ? { deductVat: true as const } : {}), ...(raw.deductCardFees === true ? { deductCardFees: true as const } : {}),
    ...(raw.collectionPlan !== undefined ? { collectionPlan: raw.collectionPlan as 'AGENT' | 'CUSTOMER' } : {}),
  };
}

/**
 * Der Mensch wählt einen KUNDEN und ein Stück Ware — genau wie am Primary. Den Agenten dazu
 * findet oder legt das Haus an (`findOrCreateAgentForCustomer`); ein `agentId` im Rumpf gäbe es
 * hier nicht, und die Transfernummer schon gar nicht.
 *
 * R5D — die Werte prüft DIESELBE Regel wie die Maske des Primary (`normalizeTransferCreate`): dazu
 * der Mitarbeiter, und der Anteil am Überschuss so, wie die Maske ihn zulässt (0–100, sonst 50).
 */
/**
 * Owner 14.11.2026 — derselbe Befehl mit Artikelliste (`items`, 1–50 Stücke): je Stück `productId`, `agentPrice` und — schon
 * aufgelöst — `settlementModel`/`excessSplitPct`; gemeinsam Kunde, Übergabe- und Rückgabedatum, Mitarbeiter, Notiz. Jedes Stück
 * geht durch dieselbe Regel wie der Einzeltransfer (`normalizeTransferBatch` → `normalizeTransferCreate`). Ein Rumpf ohne
 * `items` ist der bisherige Einzelauftrag (ältere zweite Rechner) — unverändert.
 */
export interface TransferBatchRequest { batch: true; form: TransferBatchForm }
export function parseTransferCreateAny(raw: unknown): TransferCreateRequest | TransferBatchRequest {
  if (!isPlain(raw) || raw.items === undefined) return parseTransferCreate(raw);
  onlyKnownFields(raw, ['customerId', 'items', 'returnBy', 'notes', 'staffId', 'transferredAt', 'deductVat', 'deductCardFees', 'collectionPlan']);
  if (!Array.isArray(raw.items)) throw new ServicePayloadError('items must be a list');
  if (raw.items.length === 0 || raw.items.length > TRANSFER_BATCH_MAX) {
    throw new ServicePayloadError(`items must hold 1 to ${TRANSFER_BATCH_MAX} entries`);
  }
  const items: TransferBatchItem[] = raw.items.map((it, i) => {
    if (!isPlain(it)) throw new ServicePayloadError(`item ${i + 1} must be an object`);
    onlyKnownFields(it, ['productId', 'agentPrice', 'settlementModel', 'excessSplitPct']);
    if (typeof it.agentPrice !== 'number' || !Number.isFinite(it.agentPrice) || it.agentPrice <= 0) {
      throw new ServicePayloadError(`item ${i + 1}: agentPrice must be a positive number`);
    }
    const model = it.settlementModel === undefined ? 'full' : String(it.settlementModel);
    if (model !== 'split' && it.excessSplitPct !== undefined && it.excessSplitPct !== null) {
      throw new ServicePayloadError(`item ${i + 1}: excessSplitPct belongs to the split settlement model`);
    }
    if (it.excessSplitPct !== undefined && typeof it.excessSplitPct !== 'number') {
      throw new ServicePayloadError(`item ${i + 1}: the shop's share must be a number`);
    }
    return {
      productId: reqString(it.productId, `items[${i}].productId`), ourPrice: it.agentPrice, settlementModel: model,
      ...(it.excessSplitPct !== undefined ? { excessSplitPct: it.excessSplitPct as number } : {}),
    };
  });
  const form: TransferBatchForm = {
    customerId: reqString(raw.customerId, 'customerId'), items,
    returnBy: optString(raw.returnBy, 'returnBy'), transferredAt: optString(raw.transferredAt, 'transferredAt'),
    notes: optString(raw.notes, 'notes'), staffId: optString(raw.staffId, 'staffId'),
    ...deductFlags(raw),
  };
  try {
    normalizeTransferBatch(form);
  } catch (e) {
    if (e instanceof TransferActionRejected) throw new ServicePayloadError(e.message);
    throw e;
  }
  return { batch: true, form };
}

export function parseTransferCreate(raw: unknown): TransferCreateRequest {
  if (!isPlain(raw)) throw new ServicePayloadError('payload must be an object');
  onlyKnownFields(raw, ['customerId', 'productId', 'agentPrice', 'settlementModel', 'excessSplitPct', 'returnBy', 'notes', 'staffId', 'transferredAt', 'deductVat', 'deductCardFees', 'collectionPlan']);
  const flags = deductFlags(raw);
  const model = raw.settlementModel === undefined ? 'full' : String(raw.settlementModel);
  const price = raw.agentPrice;
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
    throw new ServicePayloadError('agentPrice must be a positive number');
  }
  if (model !== 'split' && raw.excessSplitPct !== undefined && raw.excessSplitPct !== null) {
    // Ein Anteil ohne sein Modell wäre ein Parameter, den niemand liest.
    throw new ServicePayloadError('excessSplitPct belongs to the split settlement model');
  }
  if (raw.excessSplitPct !== undefined && typeof raw.excessSplitPct !== 'number') {
    throw new ServicePayloadError("the shop's share must be a number");
  }
  try {
    const input = normalizeTransferCreate({
      customerId: reqString(raw.customerId, 'customerId'),
      productId: reqString(raw.productId, 'productId'),
      ourPrice: price,
      settlementModel: model,
      excessSplitPct: raw.excessSplitPct as number | undefined,
      returnBy: optString(raw.returnBy, 'returnBy'),
      transferredAt: optString(raw.transferredAt, 'transferredAt'),
      notes: optString(raw.notes, 'notes'),
      staffId: optString(raw.staffId, 'staffId'),
      ...flags,
    });
    return {
      customerId: input.customerId, productId: input.productId, agentPrice: input.ourPrice,
      settlementModel: input.settlementModel, excessSplitPct: input.excessSplitPct,
      returnBy: input.returnBy, transferredAt: input.transferredAt, notes: input.notes, staffId: input.staffId,
      ...(input.deductVat ? { deductVat: true } : {}), ...(input.deductCardFees ? { deductCardFees: true } : {}),
      ...(input.collectionPlan ? { collectionPlan: input.collectionPlan } : {}),
    };
  } catch (e) {
    if (e instanceof TransferActionRejected) throw new ServicePayloadError(e.message);
    throw e;
  }
}

function transferState(id: string): ServiceResult {
  const r = query(
    'SELECT id, transfer_number, agent_id, product_id, agent_price, settlement_model, '
    + 'excess_split_pct, status, transferred_at, return_by, returned_at, staff_id, revision, updated_at '
    + 'FROM agent_transfers WHERE id = ?', [id],
  )[0];
  return {
    transferId: id,
    transferNumber: String(r?.transfer_number ?? ''),
    agentId: String(r?.agent_id ?? ''),
    staffId: String(r?.staff_id ?? ''),
    productId: String(r?.product_id ?? ''),
    agentPrice: Number(r?.agent_price ?? 0),
    settlementModel: String(r?.settlement_model ?? ''),
    excessSplitPct: r?.excess_split_pct === null || r?.excess_split_pct === undefined ? null : Number(r.excess_split_pct),
    status: String(r?.status ?? ''),
    transferredAt: String(r?.transferred_at ?? ''),
    returnBy: String(r?.return_by ?? ''),
    returnedAt: String(r?.returned_at ?? ''),
    revision: Number(r?.revision ?? 0),
    updatedAt: String(r?.updated_at ?? ''),
  };
}

export function runTransferCreate(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const any = parseTransferCreateAny(raw);
  return runRemoteCommand(deps, identity, () => {
    // R5D — in die Bücher DIESER Filiale, oder gar nicht: Agent, Nummer und Transfer entstehen in
    // der Filiale der Sitzung.
    assertHouseBranch(identity);
    if ('batch' in any) {
      // Owner 14.11.2026 — mehrere Stücke: EINE Transaktion, EIN Auftrag (Wiederholung derselben Kennung → dieselbe Antwort,
      // nichts doppelt). Dieselbe Folge wie „Transfer N items" am Primary (`createTransfersOnPrimary`).
      const transfers = house(() => createTransfersInHouse(any.form, identity.branchId));
      return { transfers: transfers.map((t) => transferState(t.id)), count: transfers.length } as unknown as Record<string, unknown>;
    }
    const req = any;
    // Dieselbe Folge wie „Transfer Item" am Primary (`createTransferOnPrimary`): Kunde der Auswahl,
    // das Stück im Lager und nicht schon draußen (der eigentliche Wettlaufschutz: die Ware ist
    // EINE, und ihr Zustand entscheidet), Mitarbeiter der Auswahl — dann die Hausfunktion, auf dem
    // frisch gelesenen Stand ihrer Listen.
    const transfer = house(() => createTransferInHouse({
      customerId: req.customerId,
      productId: req.productId,
      ourPrice: req.agentPrice,
      returnBy: req.returnBy,
      transferredAt: req.transferredAt,
      notes: req.notes,
      staffId: req.staffId,
      settlementModel: req.settlementModel,
      excessSplitPct: req.excessSplitPct,
      deductVat: req.deductVat,
      deductCardFees: req.deductCardFees,
      collectionPlan: req.collectionPlan,
    }, identity.branchId));
    return transferState(transfer.id) as unknown as Record<string, unknown>;
  });
}

// ── Agenten-Transfer: ändern ──────────────────────────────────────────────

export interface TransferUpdateRequest {
  id: string;
  expectedRevision: number;
  agentPrice?: number;
  returnBy?: string | null;
  notes?: string | null;
  /** Owner 14.11.2026 — der Rest der Maske „Edit Transfer" (geprüft mit `transferEditPatch`). */
  patch?: TransferEditPatch;
}

/**
 * Der ENGE Feldsatz — und er ist der eigentliche Riegel, nicht die Domänenfunktion.
 *
 * `updateTransfer` ist im Haus ein generischer Setzer über zwanzig Spalten: darüber ließen sich
 * Status, Verkaufspreis, Provisionsbetrag, Abrechnungsbetrag, Abrechnungsstand und die Zeitpunkte
 * `sold_at`/`returned_at`/`settled_at` setzen. Nichts davon ist eine Eingabe; alles davon entsteht
 * aus einem Vorgang (`markTransferSold`, `markTransferSettled`, `markTransferReturned`).
 *
 * **Artikel und Agent sind nach dem Anlegen unveränderlich.** Kein Transferbildschirm des Hauses
 * schreibt `product_id` oder `agent_id` — geprüft in beiden (TransferDetail, TransferTable), und
 * beide bearbeiten ausschließlich Preis, Rückgabedatum und Notiz. Ein Fernauftrag, der den Artikel
 * wechseln könnte, müsste das alte Stück freigeben, das neue übernehmen und beide Artikelzustände
 * mit dem Transfer in EINER Transaktion halten — eine Wirkung, die es im Haus nicht gibt. Statt
 * sie zu erfinden, wird sie abgewiesen: `productId` und `agentId` sind hier keine Felder.
 */
export function parseTransferUpdate(raw: unknown): TransferUpdateRequest {
  if (!isPlain(raw)) throw new ServicePayloadError('payload must be an object');
  // GENAU die drei Felder, die beide echten Bildschirme (TransferDetail und TransferTable)
  // schreiben — nicht eines mehr. `minimumPrice` stand hier und ist an KEINEM von beiden
  // editierbar; ein Feld, das nur der Fernweg kann, wäre ein Vertrag, den das Haus nicht hat.
  // Owner 14.11.2026 — dazu Modell, Anteil, Mitarbeiter, Übergabetag, Kunde und die Bestätigung „unter Our Price".
  onlyKnownFields(raw, ['id', 'expectedRevision', 'agentPrice', 'returnBy', 'notes',
    'settlementModel', 'excessSplitPct', 'staffId', 'transferredAt', 'customerId', 'acknowledgeBelowPrice']);
  const out: TransferUpdateRequest = {
    id: reqString(raw.id, 'id'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
  for (const [k, art] of [['settlementModel', 'string'], ['excessSplitPct', 'number'], ['transferredAt', 'string'], ['customerId', 'string'],
    ['acknowledgeBelowPrice', 'boolean']] as const) {
    if (raw[k] !== undefined && raw[k] !== null && typeof raw[k] !== art) throw new ServicePayloadError(`${k} must be a ${art}`);
  }
  if (raw.staffId !== undefined && raw.staffId !== null && typeof raw.staffId !== 'string') throw new ServicePayloadError('staffId must be a string');
  if (raw.agentPrice !== undefined) {
    const p = raw.agentPrice;
    if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0) {
      throw new ServicePayloadError('agentPrice must be a positive number');
    }
    out.agentPrice = p;
  }
  if (raw.returnBy !== undefined) out.returnBy = raw.returnBy === null ? null : reqString(raw.returnBy, 'returnBy');
  if (raw.notes !== undefined) out.notes = raw.notes === null ? null : String(raw.notes);
  try {
    out.patch = transferEditPatch({
      ...(out.agentPrice !== undefined ? { agentPrice: out.agentPrice } : {}),
      ...(out.returnBy !== undefined ? { returnBy: out.returnBy } : {}),
      ...(out.notes !== undefined ? { notes: out.notes } : {}),
      ...(raw.settlementModel !== undefined ? { settlementModel: String(raw.settlementModel) } : {}),
      ...(raw.excessSplitPct !== undefined ? { excessSplitPct: raw.excessSplitPct as number | null } : {}),
      ...(raw.staffId !== undefined ? { staffId: raw.staffId as string | null } : {}),
      ...(raw.transferredAt !== undefined ? { transferredAt: String(raw.transferredAt) } : {}),
      ...(raw.customerId !== undefined ? { customerId: String(raw.customerId) } : {}),
      ...(raw.acknowledgeBelowPrice === true ? { acknowledgeBelowPrice: true } : {}),
    });
  } catch (e) {
    if (e instanceof TransferActionRejected) throw new ServicePayloadError(e.message);
    throw e;
  }
  if (Object.keys(out.patch).filter((k) => k !== 'acknowledgeBelowPrice').length === 0) {
    throw new ServicePayloadError('an edit must change something');
  }
  return out;
}

/** Nur ein Transfer, der noch draußen ist, wird geändert oder zurückgenommen. */
function liveTransfer(id: string, branchId: string): Record<string, unknown> {
  const live = query('SELECT id, status, product_id FROM agent_transfers WHERE id = ? AND branch_id = ?',
    [id, branchId])[0];
  if (!live) throw new CommandRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch');
  return live;
}

export function runTransferUpdate(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseTransferUpdate(raw);
  return runRemoteCommand(deps, identity, () => {
    liveTransfer(req.id, identity.branchId);
    assertRevision('agent_transfers', req.id, req.expectedRevision, 'TRANSFER_NOT_FOUND');
    // Owner 14.11.2026 — DIESELBE Folge wie „Edit" am Primary (`editTransferOnPrimary`): was sich ändert, prüft und bucht das
    // Haus (`editTransferInHouse`) — nach dem Verkauf mit Gegenbuchung und Neubuchung, mit Rechnung/Zahlung ein Nein.
    house(() => editTransferInHouse(req.id, req.patch ?? {}, identity.branchId));
    return transferState(req.id) as unknown as Record<string, unknown>;
  });
}

// ── Agenten-Transfer: die Ware kommt zurück ───────────────────────────────

export interface TransferReturnRequest {
  id: string;
  expectedRevision: number;
}

export function parseTransferReturn(raw: unknown): TransferReturnRequest {
  if (!isPlain(raw)) throw new ServicePayloadError('payload must be an object');
  onlyKnownFields(raw, ['id', 'expectedRevision']);
  return {
    id: reqString(raw.id, 'id'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
}

export function runTransferReturn(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseTransferReturn(raw);
  return runRemoteCommand(deps, identity, () => {
    const live = liveTransfer(req.id, identity.branchId);
    if (String(live.status) === 'returned') {
      // KEIN „schon erledigt, also ok": eine zweite Rücknahme ist eine Aussage über einen Stand,
      // den es nicht mehr gibt. Die Wiederholung DESSELBEN Auftrags kommt gar nicht bis hierher —
      // sie bekommt das eingefrorene Ergebnis.
      throw new CommandRejected('TRANSFER_ALREADY_RETURNED', 'this transfer is already back');
    }
    if (String(live.status) !== 'transferred') {
      throw new CommandRejected('TRANSFER_NOT_OPEN',
        `this transfer is "${String(live.status)}" — only one that is still out can come back`);
    }
    assertRevision('agent_transfers', req.id, req.expectedRevision, 'TRANSFER_NOT_FOUND');
    // Der Weg des Hauses: Status auf `returned`, Zeitpunkt gesetzt, der Artikel zurück auf
    // `in_stock`/`OWN`, und eine etwaige Forderung aus einem früheren Verkauf zurückgenommen.
    // CONSIGNMENT-AGENT — zurück zu seinem Eigentum (aus der Kommission); unklar → fachliches Nein, nichts geschrieben.
    house(() => useAgentStore.getState().markTransferReturned(req.id));
    const after = transferState(req.id);
    if (after.status !== 'returned') {
      // Nie beobachtet — aber ein Ergebnis, das die Domäne nicht erreicht hat, wird nicht als
      // Erfolg eingefroren.
      throw new CommandNotEvaluated('TRANSFER_RETURN_INCOMPLETE', `status is ${String(after.status)}`);
    }
    return after as unknown as Record<string, unknown>;
  });
}

// ── Die Anmeldung ─────────────────────────────────────────────────────────

async function execute(
  run: (deps: EngineDeps, identity: CommandIdentity, raw: unknown) => Promise<CommandOutcome>,
  op: string,
  payload: unknown,
  actor?: CommandActor,
): Promise<ServiceResult & { replayed: boolean }> {
  if (!actor) throw new Error(`${op} needs an authenticated identity`);
  const body = (payload as { input?: unknown } | null)?.input ?? payload;
  let outcome: CommandOutcome;
  try {
    outcome = await run(serviceDeps(), { ...actor, op }, body);
  } catch (err) {
    if (err instanceof ServicePayloadError) throw new BusinessError(err.code, err.message);
    throw err;
  }
  if (outcome.kind === 'rejected') {
    // Nur ein EINGEFRORENES Urteil ist ein fachliches Nein.
    if (!outcome.frozen) throw new CommandNotEvaluated(outcome.code, outcome.message);
    throw new BusinessError(outcome.code, outcome.message);
  }
  return { ...(outcome.value as ServiceResult), replayed: outcome.replayed };
}

registerCommand(OP_REPAIRS_CREATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runRepairCreate, OP_REPAIRS_CREATE, payload, actor),
});
registerCommand(OP_REPAIRS_UPDATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runRepairUpdate, OP_REPAIRS_UPDATE, payload, actor),
});
registerCommand(OP_TRANSFERS_CREATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runTransferCreate, OP_TRANSFERS_CREATE, payload, actor),
});
registerCommand(OP_TRANSFERS_UPDATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runTransferUpdate, OP_TRANSFERS_UPDATE, payload, actor),
});
registerCommand(OP_TRANSFERS_MARK_RETURNED, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runTransferReturn, OP_TRANSFERS_MARK_RETURNED, payload, actor),
});
