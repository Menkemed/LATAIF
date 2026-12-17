// CENTRAL-C3E — Einkauf, Kommission und Auftrag von einem zweiten Rechner.
//
// Drei Module, fünf Operationen — und die Zahl fünf ist das Ergebnis eines Audits, nicht eines
// Wunsches. Was der Primary heute wirklich kann, steht in `handleSave` seiner drei Bildschirme;
// alles andere wäre hier erfunden worden:
//
//  • **Einkauf: nur Anlegen.** Es gibt im ganzen Haus keine Bearbeitung eines Einkaufs — kein
//    `updatePurchase`, kein `editPurchase`, keinen Bildschirm dafür. Ein Einkauf wird angelegt,
//    bezahlt, storniert oder zurückgegeben. Eine Fern-Bearbeitung zu bauen hieße, die Bewertung
//    von Ware (Lose, Einstandskosten, Verbindlichkeit) ein zweites Mal zu schreiben — genau das,
//    was hier nie passieren darf. Also nicht.
//  • **Kommission: Anlegen und Ändern — und das Ändern ist EIN Auftrag, obwohl es im Haus zwei
//    Verträge sind.** Der „Save"-Knopf am Primary ruft `updateConsignmentPayoutModel` (darf
//    scheitern) und danach `updateConsignment`. Das ist keine Bequemlichkeit, sondern die
//    Bedeutung: das Modell zuerst, weil eine Sperre es ablehnen kann, und dann erst der Rest —
//    sonst fände der Benutzer die Hälfte seiner Eingabe gespeichert. Hier laufen beide in EINER
//    Transaktion; damit ist der Fernweg an dieser Stelle sogar strenger als der Primary, wo ein
//    Fehler im zweiten Schritt den ersten stehen ließe.
//  • **Auftrag: Anlegen und Ändern.** Seit R5E JEDE Auftragsart — normal, Sonderanfertigung,
//    gemischt — über DIESELBE Vorbereitung wie die Maske des Primary (`core/orders/order-create`,
//    `order-edit`, Anschluss `order-house`): der Client schickt Eingaben, das Haus leitet Zeilen,
//    Summe, Steuer, Kopf, Marge, Rest und die Gold-Verbindlichkeit ab — in EINER Transaktion.
//    Beim Sonderauftrag zieht „Save" den Preis der Angebotszeile, nicht den Kopfpreis.
//  • R5E — **Einkauf** ebenso (`core/purchases/purchase-create`, Anschluss `purchase-house`): neue
//    Artikel über die Maske „New Item", Mitarbeiter, Herkunft aus Auftrag und Inbox-Foto.
//
// Was für alle fünf gilt:
//
//  1. **Es wird nichts nachgebaut.** Jede Operation ruft genau die Funktion, die auch der Mensch
//     am Primary auslöst — `createPurchase`, `createProduct` + `createConsignment`,
//     `updateConsignmentPayoutModel` + `updateConsignment`, `createOrder`, `updateOrder`. Lose,
//     Verbindlichkeiten, Buchungen, Belegnummern, Provisionsmodelle: alles bleibt dort.
//  2. **Die äußere Klammer kommt von hier.** Keine der fünf Domänenfunktionen öffnet selbst eine
//     Transaktion — sie schreiben und rufen `saveDatabase()`. Ohne die Klammer der C3A-Maschine
//     gäbe es zwischen Beleg und Nachweis ein Fenster, und eine Wiederholung buchte ein zweites
//     Mal. Mit ihr teilen Wirkung und Nachweis ein Schicksal.
//  3. **Der Client bestimmt keine Zahl, die das Haus ableitet.** Keine Belegnummer, keine Summe,
//     keine Marge, kein Reststand, keine SKU, kein Status, keine Kennung. Unbekannte Felder
//     werden abgewiesen, statt still ignoriert zu werden: ein ignoriertes Feld ist ein Vertrag,
//     den der Absender zu haben glaubt.
//  4. **Ändern braucht die gesehene FASSUNG.** `orders` und `consignments` hatten bisher gar keine
//     Absicherung — beide schreiben ihre Spalten bedingungslos. Mit einem zweiten Rechner ist das
//     verlorene Update kein Randfall mehr. Der Token ist derselbe wie bei der Rechnung: eine vom
//     Trigger geführte Ganzzahl, verglichen INNERHALB der Transaktion. Kein Zeitstempel.

import { ingestOrderPhotos } from '@/core/orders/order-media';
import { ohneVorlagenbilder } from '@/core/orders/order-house';
import { getDatabase, saveDatabaseDurably } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import {
  beginLedgerTransaction, commitLedgerTransaction, rollbackLedgerTransaction,
} from '@/core/ledger/posting';
import { useConsignmentStore } from '@/stores/consignmentStore';
import { useProductStore } from '@/stores/productStore';
import type { OrderStatus, Product } from '@/core/models/types';
import { ingestNewItemPhotos, newItemPhotosDirect } from '@/core/media/new-item-photos';
import {
  GOLD_KARATS, ORDER_CREATE_STATUSES, ORDER_LINE_SCHEMES, ORDER_MATERIAL_KINDS, ORDER_PAYMENT_METHODS,
  ORDER_QUOTE_SCHEMES, ORDER_TYPES, OrderActionRejected, assertOrderCreateValues, type OrderCreateInput,
} from '@/core/orders/order-create';
import { ORDER_EDIT_FIELDS, type OrderEditInput } from '@/core/orders/order-edit';
import { createOrderInHouse, updateOrderInHouse } from '@/core/orders/order-house';
import { updateOrderDatesInHouse } from '@/core/orders/order-dates';
import { CARD_BRANDS, CardFeeNotConfigured } from '@/core/finance/card-fees';
import {
  PURCHASE_PAYMENT_METHODS, PURCHASE_TAX_SCHEMES, PurchaseActionRejected, purchaseCreateIssue, type PurchaseCreateInput,
  PARTNER_PAYMENT_TARGETS, PARTNER_PAYMENT_METHODS, type PurchasePartnerPaymentInput,
} from '@/core/purchases/purchase-create';
import { createPurchaseDetailedInHouse } from '@/core/purchases/purchase-house';
import { parseCustomerCreate, ingestStagedIdentity } from './customer-commands';
import { EMBEDDED_PRODUCT_FIELDS, FINAL_PRODUCT_FIELDS, PURCHASE_PRODUCT_FIELDS, EmbeddedProductRejected } from '@/core/products/embedded-product';
import { payoutModelLock, PayoutPatchError } from '@/core/consignment/payout-edit';
import { rowToConsignment } from '@/stores/consignmentStore';
import { CommandRejected, runRemoteCommand, type CommandOutcome, type EngineDeps } from './mutation-engine';
import type { CommandIdentity } from './command-ledger';
import { BusinessError, registerCommand, type CommandActor } from './command-registry';
import { CommandNotEvaluated } from './mutation-engine';
import {
  invokeReadStaged, invokeDiscardStaged, assertHouseBranch, parseStagingIds, readStagedAsDataUrls,
  discardStagedAfterSuccess, stagingOwnerOf, type StagedMediaReader, type StagedMediaDiscard, type StagingOwner,
  invokeReadStagedRecord, readStagedAsRecordImages,
} from './remote-create-support';
import {
  createConsignmentWithProduct, houseConsignmentPort, ConsignmentCreateRejected, ConsignmentMediaIncomplete, consignmentQuantityIssue,
  type ConsignmentCreateInput,
} from '@/core/consignment/consignment-create';
import { CONSIGNMENT_PRODUCT_FIELDS } from '@/core/data/write-payloads';
// Die Schemata des Hauses — nicht die engere Einkaufsliste weiter unten (Einkauf kennt kein MARGIN).
import { TAX_SCHEMES as HOUSE_TAX_SCHEMES } from '@/core/models/types';
import { productDisplayName } from '../products/display-name.ts';
import { parseVariantShape } from '@/core/products/product-models';

export const OP_PURCHASES_CREATE = 'purchases.create';
export const OP_CONSIGNMENTS_CREATE = 'consignments.create';
export const OP_CONSIGNMENTS_UPDATE = 'consignments.update';
export const OP_ORDERS_CREATE = 'orders.create';
export const OP_ORDERS_UPDATE = 'orders.update';

/** Die fünf Namen dieses Schnitts — dieselbe Liste kennt auch Rust. */
export const C3E_MUTATIONS = [
  OP_PURCHASES_CREATE,
  OP_CONSIGNMENTS_CREATE, OP_CONSIGNMENTS_UPDATE,
  OP_ORDERS_CREATE, OP_ORDERS_UPDATE,
] as const;

/** Höchstens so viele Positionen pro Beleg. Eine Grenze ist keine Fachregel, sondern ein Riegel
 *  gegen eine Nutzlast, die den Renderer für Minuten blockiert. */
export const MAX_DOC_LINES = 100;

/** Ein unbrauchbarer Rumpf. Kein Urteil der Domäne — es wurde nie etwas bewertet. */
export class CommercialPayloadError extends Error {
  readonly code = 'INVALID_PAYLOAD';
  constructor(message: string) {
    super(message);
    this.name = 'CommercialPayloadError';
  }
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function onlyKnownFields(raw: Record<string, unknown>, allowed: readonly string[]): void {
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) throw new CommercialPayloadError(`unknown field: ${k}`);
  }
}

function reqString(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new CommercialPayloadError(`${name} is required`);
  return v.trim();
}

function optString(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new CommercialPayloadError(`${name} must be a string`);
  const t = v.trim();
  return t === '' ? undefined : t;
}

function money(v: unknown, name: string, opts: { min?: number } = {}): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new CommercialPayloadError(`${name} must be a number`);
  const min = opts.min ?? 0;
  if (v < min) throw new CommercialPayloadError(`${name} must be at least ${min}`);
  return v;
}

/** Ein Betrag, den es geben DARF: fehlt er, fehlt er — steht er da, gilt für ihn `money`. */
function optMoney(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  return money(v, name);
}

function countOf(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
    throw new CommercialPayloadError(`${name} must be a whole number greater than zero`);
  }
  return v;
}

/** Die zuvor GELESENE Fassung. Der Client darf sie nicht wählen, nur zurückreichen. */
function expectedRevisionOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new CommercialPayloadError('expectedRevision is required — an edit must say which revision it saw');
  }
  return v;
}

/**
 * Der Vergleich der Fassung. Er läuft INNERHALB der Transaktion, gegen die Zeile selbst — nicht
 * gegen eine geladene Liste, die älter sein kann als die Datenbank.
 *
 * Der Ausgang ist ein eingefrorenes Urteil: diese Anfrage beschreibt einen Stand, den es nicht
 * mehr gibt, und sie wird nie wieder gültig. Wer trotzdem ändern will, liest neu und schickt einen
 * NEUEN Auftrag — mit neuer Kennung und neuer Entscheidung.
 */
function assertRevision(table: 'orders' | 'consignments', id: string, expected: number, notFound: string): number {
  const live = query(`SELECT revision FROM ${table} WHERE id = ?`, [id])[0];
  if (!live) throw new CommandRejected(notFound, 'no such record');
  const now = Number(live.revision ?? 0);
  if (now !== expected) {
    throw new CommandRejected(
      'RECORD_CHANGED',
      `this record changed since you opened it (you saw ${expected}, it is now ${now})`,
    );
  }
  return now;
}

export function commercialDeps(): EngineDeps {
  return {
    db: getDatabase() as never,
    begin: beginLedgerTransaction,
    commit: commitLedgerTransaction,
    rollback: rollbackLedgerTransaction,
    durableSave: saveDatabaseDurably,
    now: () => new Date().toISOString(),
  };
}

// ── Einkauf: anlegen ──────────────────────────────────────────────────────

/** Nur für Tests: wie der Primary an die abgelegten Bytes kommt und wie er aufräumt. */
export interface StagingExtras {
  readStaged?: StagedMediaReader;
  discardStaged?: StagedMediaDiscard;
}

/** Ein Nein der geteilten Regeln (Auftrag, Einkauf, Artikel-Entwurf) ist ein eingefrorenes Urteil. */
function urteil<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof OrderActionRejected || e instanceof PurchaseActionRejected || e instanceof EmbeddedProductRejected
      || e instanceof CardFeeNotConfigured) {
      throw new CommandRejected(e.code, e.message);
    }
    throw e;
  }
}

const SPEC_TEXT = ['categoryId', 'brand', 'name', 'sku', 'condition', 'taxScheme', 'purchaseCurrency', 'storageLocation', 'notes'];

/**
 * Ein Artikel-Entwurf im Rumpf: GENAU die Felder der Maske „New Item" — und statt der Fotos ihre
 * Kennungen in der Zwischenablage. Einstand, Preise, Menge, Bestand, Herkunft stehen nicht darin.
 * R6F — exportiert: der Positionsdialog eines Auftrags („New Product") nimmt denselben Entwurf entgegen.
 */
export function parseSpec(raw: unknown, fields: readonly string[], what: string): { spec: Partial<Product>; stagingIds?: string[] } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlain(raw)) throw new CommercialPayloadError(`${what} must be an object`);
  onlyKnownFields(raw, [...fields.filter((f) => f !== 'images'), 'stagingIds']);
  for (const k of SPEC_TEXT) {
    if (raw[k] !== undefined && raw[k] !== null && typeof raw[k] !== 'string') {
      throw new CommercialPayloadError(`${what}.${k} must be text`);
    }
  }
  if (raw.attributes !== undefined && raw.attributes !== null && !isPlain(raw.attributes)) {
    throw new CommercialPayloadError(`${what}.attributes must be an object`);
  }
  if (raw.scopeOfDelivery !== undefined && raw.scopeOfDelivery !== null
    && (!Array.isArray(raw.scopeOfDelivery) || raw.scopeOfDelivery.some((x) => typeof x !== 'string'))) {
    throw new CommercialPayloadError(`${what}.scopeOfDelivery must be a list of words`);
  }
  if (raw.plannedSalePrice !== undefined && raw.plannedSalePrice !== null
    && (typeof raw.plannedSalePrice !== 'number' || !Number.isFinite(raw.plannedSalePrice) || raw.plannedSalePrice < 0)) {
    throw new CommercialPayloadError(`${what}.plannedSalePrice must be a number of 0 or more`);
  }
  if (typeof raw.taxScheme === 'string' && !(HOUSE_TAX_SCHEMES as readonly string[]).includes(raw.taxScheme)) {
    throw new CommercialPayloadError(`unknown tax scheme: ${raw.taxScheme}`);
  }
  const { stagingIds, ...spec } = raw;
  return {
    spec: spec as Partial<Product>,
    stagingIds: stagingIds === undefined ? undefined : parseStagingIds(stagingIds, (m) => new CommercialPayloadError(m)),
  };
}

/**
 * Die Fotos eines Entwurfs — INNERHALB des Auftrags gelesen. Eine Wiederholung liest sie nie wieder.
 * POST-PARITY R7B PP-12 — sie landen in `products.images` bzw. im Entwurf des Auftrags; der
 * Standardleser (`invokeReadStagedRecord`) gibt sie so heraus, wie sie gespeichert werden (≤ 100 000 B).
 */
export async function mitFotos(
  p: { spec: Partial<Product>; stagingIds?: string[] } | undefined, owner: StagingOwner, read: StagedMediaReader,
): Promise<Partial<Product> | undefined> {
  if (!p) return undefined;
  if (p.stagingIds === undefined) return { ...p.spec };
  const images = await readStagedAsRecordImages(p.stagingIds, owner, read, (m) => new CommercialPayloadError(m));
  return { ...p.spec, images };
}

/**
 * v0.8.111 MEDIA STORAGE — die Fotos der Entwürfe VOR der Klammer lesen und direkt in den Medienspeicher aufnehmen
 * (`ingestNewItemPhotos`: Größenklasse aus size-profile.ts, eine Normalisierung, Kennung aus den Bytes). Der Handler
 * läuft in der offenen Transaktion, der Ingest hat eigene durable Haltepunkte — er gehört davor. Ein Nein wird
 * mitgenommen und IN der Klammer geworfen, damit eine Wiederholung die eingefrorene Antwort bekommt.
 * `null` = kein Medienspeicher in diesem Fenster: dann liest der Auftrag die Fotos wie bisher selbst.
 */
export async function mitFotosVorab(
  specs: ReadonlyArray<{ spec: Partial<Product>; stagingIds?: string[] } | undefined>, owner: StagingOwner, read: StagedMediaReader, branchId: string,
): Promise<{ specs: Array<Partial<Product> | undefined>; fehler?: undefined } | { fehler: unknown } | null> {
  if (!newItemPhotosDirect()) return null;
  try {
    const out: Array<Partial<Product> | undefined> = [];
    for (const p of specs) out.push(await ingestNewItemPhotos(await mitFotos(p, owner, read), branchId));
    return { specs: out };
  } catch (e) { return { fehler: e }; }
}

/** In der Klammer: der vorab aufgenommene Entwurf — oder wie bisher selbst gelesen. */
export async function entwurfMitFotos(
  vorab: Awaited<ReturnType<typeof mitFotosVorab>>, i: number,
  p: { spec: Partial<Product>; stagingIds?: string[] } | undefined, owner: StagingOwner, read: StagedMediaReader,
): Promise<Partial<Product> | undefined> {
  if (vorab && 'fehler' in vorab && vorab.fehler !== undefined) throw vorab.fehler;
  if (vorab && 'specs' in vorab) return vorab.specs[i];
  return mitFotos(p, owner, read);
}

function num0(v: unknown, name: string): number {
  if (v === undefined || v === null) return 0;
  return money(v, name);
}
function text0(v: unknown, name: string): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new CommercialPayloadError(`${name} must be text`);
  return v;
}
function oneOf<T extends string>(v: unknown, list: readonly T[], fallback: T, name: string): T {
  if (v === undefined || v === null) return fallback;
  const s = String(v);
  if (!(list as readonly string[]).includes(s)) throw new CommercialPayloadError(`unknown ${name}: ${s || '(none)'}`);
  return s as T;
}

/** PARTNER-ITEMS — je Zeile die Partner und ihre Anteile; die Anteilsregel prüft danach die Vorbereitung. */
function parsePartnerShares(v: unknown, i: number): Array<{ partnerId: string; sharePct: number }> | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new CommercialPayloadError(`line ${i + 1}: partnerShares must be a list`);
  if (v.length > 20) throw new CommercialPayloadError(`line ${i + 1}: too many partners`);
  return v.map((s, k) => {
    if (!isPlain(s)) throw new CommercialPayloadError(`line ${i + 1}: partner share ${k + 1} must be an object`);
    onlyKnownFields(s, ['partnerId', 'sharePct']);
    if (typeof s.sharePct !== 'number' || !Number.isFinite(s.sharePct)) {
      throw new CommercialPayloadError(`line ${i + 1}: partner share ${k + 1} needs a number`);
    }
    return { partnerId: reqString(s.partnerId, `line ${i + 1}: partnerId`), sharePct: s.sharePct };
  });
}

/** PARTNER-INTEGRATION — je Zeile die Partnerzahlungen beim Anlegen (nur die Form; die Regel prüft purchaseCreateIssue). */
function parsePartnerPayments(v: unknown, i: number): PurchasePartnerPaymentInput[] {
  if (!Array.isArray(v)) throw new CommercialPayloadError(`line ${i + 1}: partnerPayments must be a list`);
  if (v.length > 20) throw new CommercialPayloadError(`line ${i + 1}: too many partner payments`);
  return v.map((p, k) => {
    if (!isPlain(p)) throw new CommercialPayloadError(`line ${i + 1}: partner payment ${k + 1} must be an object`);
    onlyKnownFields(p, ['partnerId', 'to', 'method', 'amount', 'date']);
    return {
      partnerId: reqString(p.partnerId, `line ${i + 1}: partner payment partnerId`),
      to: oneOf(p.to, PARTNER_PAYMENT_TARGETS, 'LATAIF', `line ${i + 1}: partner payment target`),
      ...(p.method !== undefined && p.method !== null ? { method: oneOf(p.method, PARTNER_PAYMENT_METHODS, 'bank', `line ${i + 1}: partner payment method`) } : {}),
      amount: money(p.amount, `line ${i + 1}: partner payment amount`, { min: 0.001 }),
      date: reqString(p.date, `line ${i + 1}: partner payment date`),
    };
  });
}

export interface PurchaseCreateRequest extends PurchaseCreateInput {
  /** Je Zeile der Entwurf mit den Kennungen seiner Fotos. */
  specs: Array<{ spec: Partial<Product>; stagingIds?: string[] } | undefined>;
  /** Die Anzahlung, wie `createPurchase` sie kennt (auch der Name des alten Rumpfs). */
  initialPayment?: { amount: number; method: typeof PURCHASE_PAYMENT_METHODS[number] };
  /** MOBILE-PURCHASE — das Ausweisfoto der neuen Person, benannt nach seinem Inhalt (in der Ablage). */
  newSupplierPersonIdPhotoStagingId?: string;
}

/**
 * Was ein Mensch am Einkaufsbildschirm eingibt — und nichts sonst. R5E: auch NEUE Artikel (die
 * Maske „New Item"), den Mitarbeiter, die Herkunft aus einem Auftrag (`sourceOrderId`, je Zeile die
 * Auftragsposition) und aus einem Inbox-Foto. Belegnummer, Lose, Menge, Status, Vorsteuer,
 * Verbindlichkeit und Buchung rechnet das Haus.
 */
export function parsePurchaseCreate(raw: unknown): PurchaseCreateRequest {
  if (!isPlain(raw)) throw new CommercialPayloadError('payload must be an object');
  onlyKnownFields(raw, [
    'supplierId', 'purchaseDate', 'taxScheme', 'lines', 'paymentAmount', 'paymentMethod',
    'initialPayment', 'notes', 'staffId', 'sourceOrderId', 'inboxId',
    // MOBILE-PURCHASE — der Lieferant entsteht mit dem Einkauf; mehrere Zahlungen.
    'supplierFromCustomer', 'newSupplierPerson', 'payments',
  ]);
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    throw new CommercialPayloadError('a purchase needs at least one line');
  }
  if (raw.lines.length > MAX_DOC_LINES) throw new CommercialPayloadError('too many lines');
  const specs: PurchaseCreateRequest['specs'] = [];
  const lines = raw.lines.map((l, i) => {
    if (!isPlain(l)) throw new CommercialPayloadError(`line ${i + 1} must be an object`);
    // PURCHASE ADD VARIANT — `variant` additiv; ein PC2 bis v0.8.110 schickt das Feld nie.
    onlyKnownFields(l, ['mode', 'productId', 'newProduct', 'brand', 'name', 'sku', 'categoryId', 'quantity', 'unitPrice', 'sourceOrderLineId', 'partnerShares', 'partnerPayments', 'bulk', 'variant']);
    const variant = l.variant !== undefined && l.variant !== null
      ? parseVariantShape(l.variant, (m) => new CommercialPayloadError(`line ${i + 1}: ${m}`)) : undefined;
    const productId = optString(l.productId, `line ${i + 1}: productId`);
    // BULK METAL V1 — eine Bulk-Zeile: nur die Absicht (Metall, Feinheit, mg, Fils, Steuerart, Composition);
    // Lot-Wert, Lot-Nummer und Vorsteuer rechnet das Haus. Die fachliche Prüfung macht purchaseCreateIssue.
    let bulk: Record<string, unknown> | undefined;
    if (l.bulk !== undefined && l.bulk !== null) {
      if (!isPlain(l.bulk)) throw new CommercialPayloadError(`line ${i + 1}: bulk must be an object`);
      onlyKnownFields(l.bulk, ['metal', 'fineness', 'weightMg', 'lineTotalFils', 'saleTaxScheme', 'composition']);
      bulk = { ...l.bulk };
    }
    const spec = parseSpec(l.newProduct, PURCHASE_PRODUCT_FIELDS, `line ${i + 1}: newProduct`);
    specs.push(spec);
    return {
      mode: oneOf(l.mode, ['existing', 'new', 'bulk'] as const, bulk ? 'bulk' : productId ? 'existing' : 'new', `line ${i + 1} mode`),
      ...(bulk ? { bulk: bulk as never } : {}),
      productId,
      newProduct: spec?.spec,
      brand: text0(l.brand, `line ${i + 1}: brand`),
      name: text0(l.name, `line ${i + 1}: name`),
      sku: text0(l.sku, `line ${i + 1}: sku`),
      categoryId: text0(l.categoryId, `line ${i + 1}: categoryId`),
      quantity: countOf(l.quantity, `line ${i + 1}: quantity`),
      // Ein Einkaufspreis von 0 ist eine gültige Aussage (Geschenk, Beigabe) — negativ nicht.
      unitPrice: money(l.unitPrice, `line ${i + 1}: unitPrice`),
      sourceOrderLineId: optString(l.sourceOrderLineId, `line ${i + 1}: sourceOrderLineId`),
      partnerShares: parsePartnerShares(l.partnerShares, i),
      ...(l.partnerPayments !== undefined && l.partnerPayments !== null ? { partnerPayments: parsePartnerPayments(l.partnerPayments, i) } : {}),
      ...(variant ? { variant } : {}),
    };
  });
  // Die Anzahlung: der Rumpf der Maske (`paymentAmount`/`paymentMethod`) oder der alte (`initialPayment`).
  let paymentAmount = num0(raw.paymentAmount, 'paymentAmount');
  let paymentMethod = oneOf(raw.paymentMethod, PURCHASE_PAYMENT_METHODS, 'bank', 'payment method');
  if (raw.initialPayment !== undefined && raw.initialPayment !== null) {
    if (raw.paymentAmount !== undefined) throw new CommercialPayloadError('one payment, not two');
    if (!isPlain(raw.initialPayment)) throw new CommercialPayloadError('initialPayment must be an object');
    onlyKnownFields(raw.initialPayment, ['amount', 'method']);
    paymentAmount = money(raw.initialPayment.amount, 'initialPayment.amount', { min: 0.001 });
    paymentMethod = oneOf(raw.initialPayment.method, PURCHASE_PAYMENT_METHODS, 'bank', 'payment method');
  }
  // MOBILE-PURCHASE — genau EIN Weg zum Lieferanten: bestehend, aus einem Kunden, oder neue Person.
  const wege = ['supplierId', 'supplierFromCustomer', 'newSupplierPerson'].filter((k) => raw[k] !== undefined && raw[k] !== null);
  if (wege.length !== 1) throw new CommercialPayloadError('name the supplier exactly one way: supplierId, supplierFromCustomer or newSupplierPerson');
  let supplierFromCustomer: PurchaseCreateRequest['supplierFromCustomer'];
  if (raw.supplierFromCustomer !== undefined && raw.supplierFromCustomer !== null) {
    const fc = raw.supplierFromCustomer;
    if (!isPlain(fc)) throw new CommercialPayloadError('supplierFromCustomer must be an object');
    onlyKnownFields(fc, ['customerId', 'seenCustomerUpdatedAt', 'createDespiteExistingSuppliers']);
    if (fc.createDespiteExistingSuppliers !== undefined && typeof fc.createDespiteExistingSuppliers !== 'boolean') {
      throw new CommercialPayloadError('createDespiteExistingSuppliers must be true or false');
    }
    supplierFromCustomer = {
      customerId: reqString(fc.customerId, 'supplierFromCustomer.customerId'),
      seenCustomerUpdatedAt: reqString(fc.seenCustomerUpdatedAt, 'supplierFromCustomer.seenCustomerUpdatedAt'),
      createDespiteExistingSuppliers: fc.createDespiteExistingSuppliers === true,
    };
  }
  let newSupplierPerson: PurchaseCreateRequest['newSupplierPerson'];
  let idPhotoStagingId: string | undefined;
  if (raw.newSupplierPerson !== undefined && raw.newSupplierPerson !== null) {
    const np = raw.newSupplierPerson;
    if (!isPlain(np)) throw new CommercialPayloadError('newSupplierPerson must be an object');
    const { createDespiteExistingSuppliers, ...personRaw } = np as Record<string, unknown>;
    if (createDespiteExistingSuppliers !== undefined && typeof createDespiteExistingSuppliers !== 'boolean') {
      throw new CommercialPayloadError('createDespiteExistingSuppliers must be true or false');
    }
    // Dieselben Kundenfelder und -regeln wie `customers.create`, samt optionalem Ausweisfoto
    // (`idPhotoStagingId`, nur als Inhaltskennung aus der Ablage — nie Bytes im Rumpf).
    let parsed: ReturnType<typeof parseCustomerCreate>;
    try { parsed = parseCustomerCreate(personRaw); } catch (e) { throw new CommercialPayloadError(`newSupplierPerson: ${(e as Error).message}`); }
    newSupplierPerson = { fields: parsed.fields, createDespiteExistingSuppliers: createDespiteExistingSuppliers === true };
    idPhotoStagingId = parsed.photo.stagingId;
  }
  let payments: PurchaseCreateRequest['payments'];
  if (raw.payments !== undefined && raw.payments !== null) {
    if (!Array.isArray(raw.payments)) throw new CommercialPayloadError('payments must be a list');
    if (raw.payments.length > 10) throw new CommercialPayloadError('too many payments');
    if (raw.paymentAmount !== undefined || raw.initialPayment !== undefined) {
      throw new CommercialPayloadError('either paymentAmount/initialPayment or payments, not both');
    }
    payments = raw.payments.map((p, i) => {
      if (!isPlain(p)) throw new CommercialPayloadError(`payment ${i + 1} must be an object`);
      onlyKnownFields(p, ['amount', 'method', 'reference', 'paidDate']);
      const reference = text0(p.reference, `payment ${i + 1}: reference`);
      // v0.8.91 — der Tag der Zahlung (Desktop); geprüft wird er im Haus (purchaseCreateIssue).
      const paidDate = optString(p.paidDate, `payment ${i + 1}: paidDate`);
      return {
        amount: money(p.amount, `payment ${i + 1}: amount`, { min: 0.001 }),
        method: p.method === undefined || p.method === null
          ? (() => { throw new CommercialPayloadError(`payment ${i + 1}: method is required`); })()
          : oneOf(p.method, PURCHASE_PAYMENT_METHODS, 'bank', `payment ${i + 1} method`),
        ...(reference ? { reference } : {}),
        ...(paidDate ? { paidDate } : {}),
      };
    });
  }
  const out: PurchaseCreateRequest = {
    supplierId: raw.supplierId === undefined || raw.supplierId === null ? '' : reqString(raw.supplierId, 'supplierId'),
    ...(supplierFromCustomer ? { supplierFromCustomer } : {}),
    ...(newSupplierPerson ? { newSupplierPerson } : {}),
    ...(idPhotoStagingId ? { newSupplierPersonIdPhotoStagingId: idPhotoStagingId } : {}),
    ...(payments && payments.length > 0 ? { payments } : {}),
    purchaseDate: optString(raw.purchaseDate, 'purchaseDate') ?? new Date().toISOString().split('T')[0],
    taxScheme: oneOf(raw.taxScheme, PURCHASE_TAX_SCHEMES, 'ZERO', 'tax scheme'),
    lines,
    paymentAmount,
    paymentMethod,
    notes: text0(raw.notes, 'notes'),
    staffId: text0(raw.staffId, 'staffId'),
    sourceOrderId: optString(raw.sourceOrderId, 'sourceOrderId'),
    inboxId: optString(raw.inboxId, 'inboxId'),
    specs,
  };
  if (paymentAmount > 0) out.initialPayment = { amount: paymentAmount, method: paymentMethod };
  return out;
}

export type CommercialResult = { readonly [k: string]: unknown };

export async function runPurchaseCreate(
  deps: EngineDeps, identity: CommandIdentity, raw: unknown, extras: StagingExtras = {},
): Promise<CommandOutcome> {
  const req = parsePurchaseCreate(raw);
  const owner = stagingOwnerOf(identity);
  const read = extras.readStaged ?? invokeReadStagedRecord;
  const staged = req.specs.flatMap((s) => s?.stagingIds ?? []);
  // MOBILE-PURCHASE — das Ausweisfoto der neuen Person wird VOR der Klammer aufgenommen (der Ingest hat
  // eigene durable Haltepunkte), genau wie bei `customers.create`; ein Nein wird mitgenommen und in
  // der Klammer geworfen, damit eine Wiederholung die eingefrorene Antwort bekommt. Eine Eingabe, die
  // ohnehin abgewiesen wird, nimmt kein Foto auf (kein verwaistes Medium).
  const idStaging = req.newSupplierPersonIdPhotoStagingId;
  const ausweis = idStaging && !purchaseCreateIssue(req)
    ? await ingestStagedIdentity({ stagingId: idStaging, remove: false }, identity, { readStaged: read })
    : { mediaId: null, error: null };
  if (idStaging) staged.push(idStaging);
  // v0.8.111 MEDIA STORAGE — die Artikelfotos VOR der Klammer in den Medienspeicher (eine abgewiesene Eingabe nimmt keines auf).
  const vorab = purchaseCreateIssue(req) ? null : await mitFotosVorab(req.specs, owner, read, identity.branchId);
  const outcome = await runRemoteCommand(deps, identity, async () => {
    if (ausweis.error) throw ausweis.error;
    // R5E — in die Bücher DIESER Filiale, oder gar nicht.
    assertHouseBranch(identity);
    const lines: Array<(typeof req.lines)[number]> = [];
    for (let i = 0; i < req.lines.length; i++) {
      lines.push({ ...req.lines[i], newProduct: await entwurfMitFotos(vorab, i, req.specs[i], owner, read) });
    }
    // Dieselbe Folge wie „Save Purchase" am Primary (`createPurchaseOnPrimary`): Lieferant, Artikel,
    // Entwürfe, Mitarbeiter, Auftrag und Inbox geprüft — dann die Hausfunktion: Belegnummer aus dem
    // durablen Zähler, ein Los je Zeile mit dem TATSÄCHLICHEN Einstand, neue Artikel, Menge,
    // Statusregel, Vorsteuer, Verbindlichkeit, Buchung, Auftragspositionen auf „Arrived".
    const person = req.newSupplierPerson && ausweis.mediaId ? { ...req.newSupplierPerson, idMediaId: ausweis.mediaId } : req.newSupplierPerson;
    const done = urteil(() => createPurchaseDetailedInHouse({ ...req, lines, newSupplierPerson: person }, identity.branchId, identity.userId,
      (identity as CommandIdentity & { role?: string }).role ?? null));
    const purchase = done.purchase;
    const value: CommercialResult = {
      purchaseId: purchase.id,
      supplierId: done.supplierId,
      ...(done.customerId ? { customerId: done.customerId } : {}),
      payments: (purchase.payments ?? []).length,
      purchaseNumber: purchase.purchaseNumber,
      status: purchase.status,
      totalAmount: purchase.totalAmount,
      paidAmount: purchase.paidAmount,
      openAmount: Math.max(0, purchase.totalAmount - purchase.paidAmount),
    };
    return value as unknown as Record<string, unknown>;
  });
  if (outcome.kind === 'ok') await discardStagedAfterSuccess(staged, owner, extras.discardStaged ?? invokeDiscardStaged);
  return outcome;
}

// ── Kommission: anlegen ───────────────────────────────────────────────────

const PAYOUT_MODELS = ['percent', 'consignor_fixed', 'cost_split'] as const;

export interface ConsignmentCreateRequest {
  consignorId: string;
  product: {
    categoryId: string;
    brand?: string;
    name?: string;
    condition?: string;
    notes?: string;
    /** R5B — eine eingetippte SKU, wie an der Maske. Fehlt sie, vergibt der Primary eine. */
    sku?: string;
    attributes?: Record<string, unknown>;
    taxScheme?: string;
    storageLocation?: string;
    scopeOfDelivery?: string[];
    /** Die Verkaufsvorstellungen der Maske — dieselben Felder, die der Anlageweg ohnehin speichert. */
    plannedSalePrice?: number;
    minSalePrice?: number;
    maxSalePrice?: number;
  };
  agreedPrice: number;
  minimumPrice?: number;
  payout: { model: string; commissionRate?: unknown; excessSplitPct?: unknown };
  expiryDate?: string;
  /** BUSINESS-DATE — der Tag der Vereinbarung; fehlt bei einem älteren zweiten Rechner oder am Telefon: heute. */
  agreementDate?: string;
  notes?: string;
  /** R5B — wer den Artikel angenommen hat (die Mitarbeiterauswahl der Maske). */
  staffId?: string;
  /** R5B — die Bilder des Artikels, als Kennungen der Zwischenablage. Nie als Bytes im Auftrag. */
  stagingIds: string[];
  /** „Trotzdem anlegen" — die bewusste Antwort auf einen Duplikatsverdacht. */
  acknowledgeDuplicate?: boolean;
  /** P5 (E12) — Menge identischer Stücke (1–50); fehlt sie, ein Stück. */
  quantity?: number;
}

/**
 * Die Kommission legt IMMER auch ihren Artikel an — genau wie die Maske am Primary. R5B: beide
 * Seiten fahren dafür DENSELBEN Vorgang (`core/consignment/consignment-create`): dieselben
 * Prüfungen, derselbe Anlageweg mit Medienspeicher, dieselben festen Werte (`stockStatus:
 * 'consignment'`, `sourceType: 'CONSIGNMENT'`, Einstand 0, ein Stück), dieselbe Kommission — in
 * EINER Transaktion.
 *
 * Der Rumpf trägt deshalb, was die Maske erfasst: die Felder des Artikels (Attribute, Steuer,
 * Lagerort, Lieferumfang, eine eingetippte SKU), den Mitarbeiter, die Bildkennungen. Was die
 * Kommission FEST setzt — Einstand, Menge, Bestandsstatus, Herkunft — steht nicht darin.
 */
export function parseConsignmentCreate(raw: unknown): ConsignmentCreateRequest {
  if (!isPlain(raw)) throw new CommercialPayloadError('payload must be an object');
  onlyKnownFields(raw, [
    'consignorId', 'product', 'agreedPrice', 'minimumPrice', 'payout',
    'expiryDate', 'notes', 'staffId', 'stagingIds', 'acknowledgeDuplicate', 'agreementDate', 'quantity',
  ]);
  // P5 — streng: eine ganze Zahl von 1 bis 50, sonst ist der Rumpf ungültig (kein stilles Abrunden, kein „1").
  const mengeFehler = consignmentQuantityIssue(raw.quantity);
  if (mengeFehler) throw new CommercialPayloadError(mengeFehler);
  if (!isPlain(raw.product)) throw new CommercialPayloadError('product is required');
  onlyKnownFields(raw.product, [...CONSIGNMENT_PRODUCT_FIELDS, 'sku']);
  if (!isPlain(raw.payout)) throw new CommercialPayloadError('payout is required');
  onlyKnownFields(raw.payout, ['model', 'commissionRate', 'excessSplitPct']);
  const model = String(raw.payout.model ?? '');
  if (!(PAYOUT_MODELS as readonly string[]).includes(model)) {
    // Fail-closed und ausdrücklich: `fixed` ist ein Altmodell, das kein Bildschirm mehr anbietet.
    throw new CommercialPayloadError(`unknown payout model: ${model || '(none)'}`);
  }
  const p = raw.product;
  if (p.attributes !== undefined && p.attributes !== null && !isPlain(p.attributes)) {
    throw new CommercialPayloadError('product.attributes must be an object');
  }
  if (p.scopeOfDelivery !== undefined && p.scopeOfDelivery !== null
    && (!Array.isArray(p.scopeOfDelivery) || p.scopeOfDelivery.some((x) => typeof x !== 'string'))) {
    throw new CommercialPayloadError('product.scopeOfDelivery must be a list of words');
  }
  const taxScheme = optString(p.taxScheme, 'product.taxScheme');
  if (taxScheme !== undefined && !(HOUSE_TAX_SCHEMES as readonly string[]).includes(taxScheme)) {
    throw new CommercialPayloadError(`unknown tax scheme: ${taxScheme}`);
  }
  return {
    consignorId: reqString(raw.consignorId, 'consignorId'),
    product: {
      categoryId: reqString(p.categoryId, 'product.categoryId'),
      // Ob Marke und Name Pflicht sind, entscheidet die Pflichtfeldregel des Hauses — nicht der
      // Rumpf. Eine Goldkette ohne Marke ist an der Maske gültig, also auch hier.
      brand: optString(p.brand, 'product.brand'),
      name: optString(p.name, 'product.name'),
      condition: optString(p.condition, 'product.condition'),
      notes: optString(p.notes, 'product.notes'),
      sku: optString(p.sku, 'product.sku'),
      attributes: isPlain(p.attributes) ? p.attributes : undefined,
      taxScheme,
      storageLocation: optString(p.storageLocation, 'product.storageLocation'),
      scopeOfDelivery: Array.isArray(p.scopeOfDelivery) ? (p.scopeOfDelivery as string[]) : undefined,
      // Keine zweite Preisregel: derselbe Zahlenriegel wie überall im Rumpf (eine Zahl, nicht
      // negativ). Was daraus fachlich folgt — die erwartete Marge —, rechnet der Anlageweg.
      plannedSalePrice: optMoney(p.plannedSalePrice, 'product.plannedSalePrice'),
      minSalePrice: optMoney(p.minSalePrice, 'product.minSalePrice'),
      maxSalePrice: optMoney(p.maxSalePrice, 'product.maxSalePrice'),
    },
    // Dieselbe Pflicht wie am Bildschirm: ohne vereinbarten Preis gibt es keine Kommission.
    agreedPrice: money(raw.agreedPrice, 'agreedPrice', { min: 0.001 }),
    minimumPrice: raw.minimumPrice === undefined || raw.minimumPrice === null
      ? undefined : money(raw.minimumPrice, 'minimumPrice'),
    payout: { model, commissionRate: raw.payout.commissionRate, excessSplitPct: raw.payout.excessSplitPct },
    expiryDate: optString(raw.expiryDate, 'expiryDate'),
    agreementDate: optString(raw.agreementDate, 'agreementDate'),
    notes: optString(raw.notes, 'notes'),
    staffId: optString(raw.staffId, 'staffId'),
    stagingIds: parseStagingIds(raw.stagingIds, (m) => new CommercialPayloadError(m)),
    acknowledgeDuplicate: raw.acknowledgeDuplicate === true,
    ...(raw.quantity === undefined || raw.quantity === null ? {} : { quantity: raw.quantity as number }),
  };
}

/** Nur für Tests: wie der Primary an die abgelegten Bytes kommt und wie er aufräumt. */
export interface ConsignmentEngineExtras {
  readStaged?: StagedMediaReader;
  discardStaged?: StagedMediaDiscard;
}

export async function runConsignmentCreate(
  deps: EngineDeps, identity: CommandIdentity, raw: unknown, extras: ConsignmentEngineExtras = {},
): Promise<CommandOutcome> {
  const req = parseConsignmentCreate(raw);
  const owner = stagingOwnerOf(identity);
  const outcome = await runRemoteCommand(deps, identity, async () => {
    // R5B — in die Bücher DIESER Filiale, oder gar nicht.
    assertHouseBranch(identity);
    // Die Bytes INNERHALB des Auftrags — eine Wiederholung derselben Kennung liest sie nie wieder.
    const images = await readStagedAsDataUrls(
      req.stagingIds, owner, extras.readStaged ?? invokeReadStaged, (m) => new CommercialPayloadError(m),
    );
    const port = houseConsignmentPort(identity.branchId);
    if (!port.consignorExists(req.consignorId)) {
      throw new CommandRejected('CONSIGNOR_NOT_FOUND', 'no such client in this branch');
    }

    // Die Duplikatserkennung des Hauses, mit derselben Bedeutung wie am Bildschirm: sie BLOCKIERT
    // nicht, sie FRAGT. Am Primary heißt die Antwort „Create anyway"; hier heißt sie
    // `acknowledgeDuplicate`. Verglichen wird gegen den FRISCH geladenen Bestand (der Port lädt).
    if (!req.acknowledgeDuplicate) {
      const hits = useProductStore.getState().findPossibleDuplicates({
        brand: req.product.brand, name: req.product.name, categoryId: req.product.categoryId,
        sku: req.product.sku, attributes: req.product.attributes,
      } as never, undefined, { forCreate: true }).filter((h) => h.hard);
      // v0.8.113 — wie am Bildschirm: nur ein sicheres Signal (SKU, Seriennummer, Marke + Referenz/Modellnummer) fragt nach.
      if (hits.length > 0) {
        throw new CommandRejected(
          'POSSIBLE_DUPLICATE',
          `this looks like an item we already have: ${hits.slice(0, 3)
            .map((h) => `${productDisplayName(h.product)} (${h.product.sku || h.product.id})`).join(', ')}`,
        );
      }
    }

    const input: ConsignmentCreateInput = {
      consignorId: req.consignorId,
      product: { ...req.product } as never,
      agreedPrice: req.agreedPrice,
      minimumPrice: req.minimumPrice,
      payout: req.payout,
      expiryDate: req.expiryDate,
      agreementDate: req.agreementDate,
      notes: req.notes,
      staffId: req.staffId,
      ...(req.quantity !== undefined ? { quantity: req.quantity } : {}),
    };
    let made;
    try {
      // DERSELBE Vorgang wie an der Maske des Primary — die Klammer hält hier der Auftrag.
      made = await createConsignmentWithProduct(input, { kind: 'data_urls', images }, port);
    } catch (e) {
      if (e instanceof ConsignmentCreateRejected) throw new CommandRejected(e.code, e.message);
      // Ein unvollständiger Bilderweg ist kein Urteil: nichts bleibt, dieselbe Kennung darf es
      // erneut versuchen.
      if (e instanceof ConsignmentMediaIncomplete) throw new CommandNotEvaluated(e.code, e.message);
      throw e;
    }
    const created = made.consignment;

    const value: CommercialResult = {
      consignmentId: created.id,
      consignmentNumber: created.consignmentNumber,
      productId: made.productId,
      sku: made.sku,
      payoutModel: created.commissionType,
      commissionRate: created.commissionRate,
      excessSplitPct: created.excessSplitPct ?? null,
      agreedPrice: created.agreedPrice,
      status: created.status,
      imageCount: images.length,
      revision: Number(query('SELECT revision FROM consignments WHERE id = ?', [created.id])[0]?.revision ?? 1),
      // P5 — eine Gruppe nennt alle Stücke (das erste steht oben, wie bei einer Einzelaufnahme).
      ...(made.groupId ? {
        groupId: made.groupId,
        quantity: made.pieces.length,
        pieces: made.pieces.map((pc) => ({
          consignmentId: pc.consignment.id,
          consignmentNumber: pc.consignment.consignmentNumber,
          productId: pc.productId,
          sku: pc.sku,
          groupSeq: pc.consignment.groupSeq ?? null,
          revision: Number(query('SELECT revision FROM consignments WHERE id = ?', [pc.consignment.id])[0]?.revision ?? 1),
        })),
      } : {}),
    };
    return value as unknown as Record<string, unknown>;
  });
  if (outcome.kind === 'ok') {
    await discardStagedAfterSuccess(req.stagingIds, owner, extras.discardStaged ?? invokeDiscardStaged);
  }
  return outcome;
}

// ── Kommission: ändern ────────────────────────────────────────────────────

export interface ConsignmentUpdateRequest {
  id: string;
  expectedRevision: number;
  agreedPrice?: number;
  minimumPrice?: number | null;
  expiryDate?: string | null;
  notes?: string | null;
  payout?: { model: string; commissionRate?: unknown; excessSplitPct?: unknown };
}

/**
 * Genau die Felder, die der „Save"-Knopf am Primary schreibt — und keins mehr.
 *
 * `updateConsignment` ist im Haus ein GENERISCHER Feldsetzer: über seine Abbildung ließen sich
 * auch Verkaufspreis, Provisionsbetrag, Auszahlungsstand, Rechnungsverknüpfung und Status setzen.
 * Nichts davon ist eine Eingabe; alles davon entsteht aus einem Vorgang (`recordSale`,
 * `markPaidOut`). Diese Liste ist deshalb der eigentliche Riegel — nicht die Domänenfunktion.
 */
export function parseConsignmentUpdate(raw: unknown): ConsignmentUpdateRequest {
  if (!isPlain(raw)) throw new CommercialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['id', 'expectedRevision', 'agreedPrice', 'minimumPrice', 'expiryDate', 'notes', 'payout']);
  const out: ConsignmentUpdateRequest = {
    id: reqString(raw.id, 'id'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
  if (raw.agreedPrice !== undefined) out.agreedPrice = money(raw.agreedPrice, 'agreedPrice', { min: 0.001 });
  if (raw.minimumPrice !== undefined) {
    out.minimumPrice = raw.minimumPrice === null ? null : money(raw.minimumPrice, 'minimumPrice');
  }
  if (raw.expiryDate !== undefined) out.expiryDate = raw.expiryDate === null ? null : reqString(raw.expiryDate, 'expiryDate');
  if (raw.notes !== undefined) out.notes = raw.notes === null ? null : String(raw.notes);
  if (raw.payout !== undefined && raw.payout !== null) {
    if (!isPlain(raw.payout)) throw new CommercialPayloadError('payout must be an object');
    onlyKnownFields(raw.payout, ['model', 'commissionRate', 'excessSplitPct']);
    const model = String(raw.payout.model ?? '');
    if (!(PAYOUT_MODELS as readonly string[]).includes(model)) {
      throw new CommercialPayloadError(`unknown payout model: ${model || '(none)'}`);
    }
    out.payout = { model, commissionRate: raw.payout.commissionRate, excessSplitPct: raw.payout.excessSplitPct };
  }
  if (out.agreedPrice === undefined && out.minimumPrice === undefined
    && out.expiryDate === undefined && out.notes === undefined && out.payout === undefined) {
    throw new CommercialPayloadError('an edit must change something');
  }
  return out;
}

function consignmentState(id: string): CommercialResult {
  const r = query(
    'SELECT id, consignment_number, agreed_price, minimum_price, commission_type, commission_rate, '
    + 'excess_split_pct, expiry_date, status, revision, updated_at FROM consignments WHERE id = ?', [id],
  )[0];
  return {
    consignmentId: id,
    consignmentNumber: String(r?.consignment_number ?? ''),
    agreedPrice: Number(r?.agreed_price ?? 0),
    minimumPrice: r?.minimum_price === null || r?.minimum_price === undefined ? null : Number(r.minimum_price),
    payoutModel: String(r?.commission_type ?? ''),
    commissionRate: Number(r?.commission_rate ?? 0),
    excessSplitPct: r?.excess_split_pct === null || r?.excess_split_pct === undefined ? null : Number(r.excess_split_pct),
    expiryDate: String(r?.expiry_date ?? ''),
    status: String(r?.status ?? ''),
    revision: Number(r?.revision ?? 0),
    updatedAt: String(r?.updated_at ?? ''),
  };
}

export function runConsignmentUpdate(
  deps: EngineDeps, identity: CommandIdentity, raw: unknown,
): Promise<CommandOutcome> {
  const req = parseConsignmentUpdate(raw);
  return runRemoteCommand(deps, identity, () => {
    const row = query('SELECT * FROM consignments WHERE id = ? AND branch_id = ?',
      [req.id, identity.branchId])[0];
    if (!row) throw new CommandRejected('CONSIGNMENT_NOT_FOUND', 'no such consignment in this branch');
    assertRevision('consignments', req.id, req.expectedRevision, 'CONSIGNMENT_NOT_FOUND');

    const store = useConsignmentStore.getState();
    // Die Reihenfolge des Bildschirms, aus demselben Grund: das Modell zuerst, weil es scheitern
    // DARF. Der Unterschied ist die Klammer — scheitert es hier, geht die ganze Transaktion
    // zurück, und es bleibt nicht die halbe Eingabe stehen.
    if (req.payout) {
      // Die Sperre wird zweimal gefragt: hier gegen die frische Zeile (für eine ehrliche
      // Begründung) und noch einmal IM Update der Domänenfunktion (als WHERE-Bedingung, gegen den
      // Zustand, auf den wirklich geschrieben wird). Beide Male dieselbe SSOT.
      const lock = payoutModelLock(rowToConsignment(row));
      if (lock.locked) {
        throw new CommandRejected('PAYOUT_MODEL_LOCKED', lock.reason ?? 'the payout model can no longer be changed');
      }
      try {
        store.updateConsignmentPayoutModel(req.id, req.payout);
      } catch (e) {
        if (e instanceof PayoutPatchError) throw new CommandRejected('PAYOUT_MODEL_LOCKED', e.message);
        throw e;
      }
    }

    const patch: Record<string, unknown> = {};
    if (req.agreedPrice !== undefined) patch.agreedPrice = req.agreedPrice;
    if (req.minimumPrice !== undefined) patch.minimumPrice = req.minimumPrice ?? undefined;
    if (req.expiryDate !== undefined) patch.expiryDate = req.expiryDate ?? undefined;
    if (req.notes !== undefined) patch.notes = req.notes ?? undefined;
    if (Object.keys(patch).length > 0) store.updateConsignment(req.id, patch);

    return consignmentState(req.id) as unknown as Record<string, unknown>;
  });
}

// ── Auftrag: anlegen ──────────────────────────────────────────────────────

const ORDER_MATERIAL_FIELDS = ['materialKind', 'description', 'quantity', 'caratPerPiece', 'weightGrams', 'karat', 'totalCost', 'customerPrice', 'supplierId'];

export interface OrderCreateRequest extends OrderCreateInput {
  /** Je Zeile der Entwurf eines neuen Artikels mit den Kennungen seiner Fotos. */
  specs: Array<{ spec: Partial<Product>; stagingIds?: string[] } | undefined>;
  /** Die Spec des fertigen Stücks eines Sonderauftrags, ebenso. */
  finalSpec?: { spec: Partial<Product>; stagingIds?: string[] };
}

/**
 * Was ein Mensch an „New Order" eingibt — R5E: JEDE Auftragsart. Normal (bestehende und NEUE
 * Artikel), Sonderanfertigung (Angebotspreis mit Steuerwahl, Final-Product-Spec mit Foto,
 * Kundenmaterial, Goldschmied, Extra-Gold samt Goldschmied, Diamanten/Steine), gemischt; Anzahlung
 * oder voll bezahlt, Zahlweg und Kartenart, Liefertermin, Anfangsstatus, Notiz.
 *
 * NICHT dabei: Summe, Steuer, Rest, Marge, Typ, Kopffelder, die Zeilen selbst, die Gold-
 * Verbindlichkeit — all das leitet das Haus aus den Eingaben ab (`planOrderCreate`).
 */
export function parseOrderCreate(raw: unknown): OrderCreateRequest {
  if (!isPlain(raw)) throw new CommercialPayloadError('payload must be an object');
  onlyKnownFields(raw, [
    'customerId', 'orderType', 'lines', 'quotedPrice', 'customTaxScheme', 'finalProductDescription',
    'customProductSpec', 'customerGoldGrams', 'customerGoldKarat', 'customerStones', 'goldsmithSupplierId',
    'laborCost', 'extraGoldGrams', 'extraGoldKarat', 'extraGoldCost', 'extraGoldSupplierId', 'materials',
    'depositAmount', 'paymentMethod', 'cardBrand', 'fullyPaid', 'expectedDelivery', 'status', 'notes', 'orderDate',
  ]);
  if (!Array.isArray(raw.lines)) throw new CommercialPayloadError('lines must be a list');
  if (raw.lines.length > MAX_DOC_LINES) throw new CommercialPayloadError('too many lines');
  const specs: OrderCreateRequest['specs'] = [];
  const lines = raw.lines.map((l, i) => {
    if (!isPlain(l)) throw new CommercialPayloadError(`line ${i + 1} must be an object`);
    onlyKnownFields(l, ['mode', 'productId', 'newProduct', 'description', 'scheme', 'quantity', 'unitPrice']);
    const productId = optString(l.productId, `line ${i + 1}: productId`);
    const spec = parseSpec(l.newProduct, EMBEDDED_PRODUCT_FIELDS, `line ${i + 1}: newProduct`);
    specs.push(spec);
    return {
      mode: oneOf(l.mode, ['existing', 'new'] as const, spec ? 'new' : 'existing', `line ${i + 1} mode`),
      productId,
      newProduct: spec?.spec,
      description: text0(l.description, `line ${i + 1}: description`),
      scheme: oneOf(l.scheme, ORDER_LINE_SCHEMES, 'auto', `line ${i + 1} tax scheme`),
      quantity: countOf(l.quantity, `line ${i + 1}: quantity`),
      unitPrice: money(l.unitPrice, `line ${i + 1}: unitPrice`),
    };
  });
  const rawMaterials = raw.materials === undefined || raw.materials === null ? [] : raw.materials;
  if (!Array.isArray(rawMaterials)) throw new CommercialPayloadError('materials must be a list');
  if (rawMaterials.length > MAX_DOC_LINES) throw new CommercialPayloadError('too many materials');
  const materials = rawMaterials.map((m, i) => {
    if (!isPlain(m)) throw new CommercialPayloadError(`material ${i + 1} must be an object`);
    onlyKnownFields(m, ORDER_MATERIAL_FIELDS);
    const opt = (v: unknown, n: string): number | undefined => (v === undefined || v === null ? undefined : money(v, n));
    return {
      materialKind: oneOf(m.materialKind, ORDER_MATERIAL_KINDS, 'gold', `material ${i + 1} kind`),
      description: text0(m.description, `material ${i + 1}: description`),
      quantity: countOf(m.quantity, `material ${i + 1}: quantity`),
      caratPerPiece: opt(m.caratPerPiece, `material ${i + 1}: caratPerPiece`),
      weightGrams: opt(m.weightGrams, `material ${i + 1}: weightGrams`),
      karat: m.karat === undefined || m.karat === null ? undefined : text0(m.karat, `material ${i + 1}: karat`),
      totalCost: money(m.totalCost, `material ${i + 1}: totalCost`),
      customerPrice: opt(m.customerPrice, `material ${i + 1}: customerPrice`),
      supplierId: optString(m.supplierId, `material ${i + 1}: supplierId`),
    };
  });
  if (raw.fullyPaid !== undefined && typeof raw.fullyPaid !== 'boolean') {
    throw new CommercialPayloadError('fullyPaid is yes or no');
  }
  // Das alte Formular schickte ohne Anzahlung auch keine Zahlungsart — mit Anzahlung braucht es eine.
  if (num0(raw.depositAmount, 'depositAmount') > 0 && raw.paymentMethod === undefined) {
    throw new CommercialPayloadError('a deposit needs a payment method');
  }
  const finalSpec = parseSpec(raw.customProductSpec, FINAL_PRODUCT_FIELDS, 'customProductSpec');
  const req: OrderCreateRequest = {
    customerId: reqString(raw.customerId, 'customerId'),
    orderType: oneOf(raw.orderType, ORDER_TYPES, 'normal', 'order type'),
    lines,
    quotedPrice: num0(raw.quotedPrice, 'quotedPrice'),
    customTaxScheme: oneOf(raw.customTaxScheme, ORDER_QUOTE_SCHEMES, 'MARGIN', 'tax scheme'),
    finalProductDescription: text0(raw.finalProductDescription, 'finalProductDescription'),
    customProductSpec: finalSpec?.spec,
    customerGoldGrams: num0(raw.customerGoldGrams, 'customerGoldGrams'),
    customerGoldKarat: oneOf(raw.customerGoldKarat, GOLD_KARATS, '22K', 'karat'),
    customerStones: text0(raw.customerStones, 'customerStones'),
    goldsmithSupplierId: text0(raw.goldsmithSupplierId, 'goldsmithSupplierId'),
    laborCost: num0(raw.laborCost, 'laborCost'),
    extraGoldGrams: num0(raw.extraGoldGrams, 'extraGoldGrams'),
    extraGoldKarat: oneOf(raw.extraGoldKarat, GOLD_KARATS, '22K', 'karat'),
    extraGoldCost: num0(raw.extraGoldCost, 'extraGoldCost'),
    extraGoldSupplierId: text0(raw.extraGoldSupplierId, 'extraGoldSupplierId'),
    materials,
    depositAmount: num0(raw.depositAmount, 'depositAmount'),
    paymentMethod: oneOf(raw.paymentMethod, ORDER_PAYMENT_METHODS, 'cash', 'payment method'),
    // v0.8.87 — dieselbe Liste wie die Gebührenrechnung des Hauses (vorher fehlte Debit hier).
    cardBrand: oneOf(raw.cardBrand, CARD_BRANDS, 'normal', 'card brand'),
    fullyPaid: raw.fullyPaid === true,
    expectedDelivery: text0(raw.expectedDelivery, 'expectedDelivery'),
    // ORDER-DATE — fehlt bei einem älteren zweiten Rechner: dann gilt der heutige Tag.
    orderDate: text0(raw.orderDate, 'orderDate') || undefined,
    status: oneOf(raw.status, ORDER_CREATE_STATUSES as readonly OrderStatus[], 'pending', 'initial status'),
    notes: text0(raw.notes, 'notes'),
    specs,
    finalSpec,
  };
  try {
    assertOrderCreateValues(req);
  } catch (e) {
    if (e instanceof OrderActionRejected) throw new CommercialPayloadError(e.message);
    throw e;
  }
  return req;
}

function orderState(id: string): CommercialResult {
  const r = query(
    'SELECT id, order_number, customer_id, status, type, agreed_price, tax_amount, deposit_amount, remaining_amount, '
    + 'supplier_name, supplier_price, expected_margin, expected_delivery, revision, updated_at '
    + 'FROM orders WHERE id = ?', [id],
  )[0];
  const paid = query('SELECT COALESCE(SUM(amount), 0) AS s FROM order_payments WHERE order_id = ?', [id])[0];
  return {
    orderId: id,
    orderNumber: String(r?.order_number ?? ''),
    customerId: String(r?.customer_id ?? ''),
    status: String(r?.status ?? ''),
    type: String(r?.type ?? ''),
    agreedPrice: r?.agreed_price === null || r?.agreed_price === undefined ? null : Number(r.agreed_price),
    taxAmount: Number(r?.tax_amount ?? 0),
    depositAmount: Number(r?.deposit_amount ?? 0),
    remainingAmount: Number(r?.remaining_amount ?? 0),
    supplierName: String(r?.supplier_name ?? ''),
    supplierPrice: r?.supplier_price === null || r?.supplier_price === undefined ? null : Number(r.supplier_price),
    expectedMargin: r?.expected_margin === null || r?.expected_margin === undefined ? null : Number(r.expected_margin),
    expectedDelivery: String(r?.expected_delivery ?? ''),
    paidAmount: Number(paid?.s ?? 0),
    revision: Number(r?.revision ?? 0),
    updatedAt: String(r?.updated_at ?? ''),
  };
}

export async function runOrderCreate(
  deps: EngineDeps, identity: CommandIdentity, raw: unknown, extras: StagingExtras = {},
): Promise<CommandOutcome> {
  const req = parseOrderCreate(raw);
  const owner = stagingOwnerOf(identity);
  const read = extras.readStaged ?? invokeReadStagedRecord;
  const staged = [...req.specs.flatMap((s) => s?.stagingIds ?? []), ...(req.finalSpec?.stagingIds ?? [])];
  // MEDIA-ORDER — die Vorlagenbilder des Sonderstücks werden VOR der Klammer zu Medien: der Ingest
  // hat eigene durable Haltepunkte und darf nicht in einer offenen Geschäftstransaktion sitzen.
  // Ein Nein wird mitgenommen statt geworfen — eine Wiederholung desselben Auftrags (die Ablage ist
  // dann geräumt) muss die eingefrorene Antwort bekommen, nicht einen neuen Fehler.
  let referenceMediaIds: string[] = [];
  let fotoFehler: unknown = null;
  if (req.finalSpec?.stagingIds?.length) {
    try {
      const urls = await readStagedAsRecordImages(req.finalSpec.stagingIds, owner, read, (m) => new CommercialPayloadError(m));
      referenceMediaIds = await ingestOrderPhotos(urls, undefined, undefined, req.finalSpec.spec?.categoryId);
    } catch (e) { fotoFehler = e; }
  }
  // v0.8.111 MEDIA STORAGE — die Fotos neuer Artikel ebenfalls VOR der Klammer in den Medienspeicher.
  const vorab = await mitFotosVorab(req.specs, owner, read, identity.branchId);
  const outcome = await runRemoteCommand(deps, identity, async () => {
    if (fotoFehler) throw fotoFehler;
    // R5E — in die Bücher DIESER Filiale, oder gar nicht.
    assertHouseBranch(identity);
    const lines: Array<(typeof req.lines)[number]> = [];
    for (let i = 0; i < req.lines.length; i++) {
      lines.push({ ...req.lines[i], newProduct: await entwurfMitFotos(vorab, i, req.specs[i], owner, read) });
    }
    // Das Schema reist ohne Bilder — die hängen als Verknüpfungen am Auftrag, nicht in seiner Zeile.
    const input: OrderCreateInput = {
      ...req, lines, customProductSpec: ohneVorlagenbilder(req.finalSpec ? { ...req.finalSpec.spec } : undefined).spec,
    };
    // Dieselbe Folge wie „Save Order" am Primary (`createOrderOnPrimary`): die Vorbereitung leitet
    // Zeilen, Summe, Steuer, Kopf und Kundenmaterial ab, die Hausfunktion legt Auftrag, neue
    // Artikel, Anzahlung, Buchung und Kartengebühr an — und die Gold-Verbindlichkeit beim
    // Goldschmied entsteht in DERSELBEN Transaktion.
    const made = urteil(() => createOrderInHouse(input, identity.branchId, {}, referenceMediaIds));
    return { ...orderState(made.order.id), goldPayableId: made.goldPayableId ?? null } as unknown as Record<string, unknown>;
  });
  if (outcome.kind === 'ok') await discardStagedAfterSuccess(staged, owner, extras.discardStaged ?? invokeDiscardStaged);
  return outcome;
}

// ── Auftrag: ändern ───────────────────────────────────────────────────────

export interface OrderUpdateRequest extends Partial<OrderEditInput> {
  id: string;
  expectedRevision: number;
  /** CUSTOM-ORDER K4 — Fertigstellung (JJJJ-MM-TT); nur zusammen mit höchstens dem Auftragsdatum (Datumskorrektur). */
  completedOn?: string;
}

/**
 * Genau die sechs Eingaben des „Save"-Knopfs auf der Auftragsseite — ohne die beiden, die dort
 * AUSGERECHNET werden: `expectedMargin` und `remainingAmount`. Die leitet der Primary aus dem Stand
 * ab, der nach dieser Änderung wirklich gilt (`planOrderEdit`). Ein geleertes Feld ist `null`.
 * R5E: auch der Sonderauftrag — sein Preis steht in der Angebotszeile, und genau die zieht das Haus.
 */
export function parseOrderUpdate(raw: unknown): OrderUpdateRequest {
  if (!isPlain(raw)) throw new CommercialPayloadError('payload must be an object');
  onlyKnownFields(raw, ['id', 'expectedRevision', ...ORDER_EDIT_FIELDS, 'completedOn']);
  const out: OrderUpdateRequest = {
    id: reqString(raw.id, 'id'),
    expectedRevision: expectedRevisionOf(raw.expectedRevision),
  };
  for (const k of ['agreedPrice', 'depositAmount', 'supplierPrice'] as const) {
    if (raw[k] !== undefined) out[k] = raw[k] === null ? null : money(raw[k], k);
  }
  for (const k of ['supplierName', 'expectedDelivery', 'notes', 'orderDate'] as const) {
    if (raw[k] !== undefined) out[k] = raw[k] === null ? null : text0(raw[k], k);
  }
  // CUSTOM-ORDER K4 — die Datumskorrektur (auch nach „Completed"): nur Auftragsdatum und/oder Fertigstellung.
  if (raw.completedOn !== undefined) {
    out.completedOn = text0(raw.completedOn, 'completedOn');
    if (ORDER_EDIT_FIELDS.some((k) => k !== 'orderDate' && out[k] !== undefined)) {
      throw new CommercialPayloadError('completedOn is corrected on its own (with at most orderDate)');
    }
  }
  if (!ORDER_EDIT_FIELDS.some((k) => out[k] !== undefined) && out.completedOn === undefined) {
    throw new CommercialPayloadError('an edit must change something');
  }
  return out;
}

/**
 * CUSTOM-ORDER K4 — ein Rumpf, der nur Daten korrigiert: mit Fertigstellung immer; nur mit Auftragsdatum dann, wenn der
 * Auftrag abgeschlossen ist (ein laufender Auftrag ändert sein Datum wie bisher über „Save").
 */
export function isOrderDatesOnly(req: OrderUpdateRequest, status: string): boolean {
  if (ORDER_EDIT_FIELDS.some((k) => k !== 'orderDate' && req[k] !== undefined)) return false;
  return req.completedOn !== undefined || (status === 'completed' && req.orderDate !== undefined && req.orderDate !== null);
}

export function runOrderUpdate(
  deps: EngineDeps, identity: CommandIdentity, raw: unknown,
): Promise<CommandOutcome> {
  const req = parseOrderUpdate(raw);
  return runRemoteCommand(deps, identity, () => {
    assertHouseBranch(identity);
    const live = query(
      'SELECT agreed_price, deposit_amount, supplier_name, supplier_price, expected_delivery, notes, order_date, status '
      + 'FROM orders WHERE id = ? AND branch_id = ?', [req.id, identity.branchId],
    )[0];
    if (!live) throw new CommandRejected('ORDER_NOT_FOUND', 'no such order in this branch');
    assertRevision('orders', req.id, req.expectedRevision, 'ORDER_NOT_FOUND');
    // CUSTOM-ORDER K4 — nur Datumsfelder: dieselbe Hausfolge wie am Primary (auch für einen abgeschlossenen Auftrag).
    if (isOrderDatesOnly(req, String(live.status))) {
      urteil(() => updateOrderDatesInHouse(req.id, {
        ...(req.orderDate ? { orderDate: req.orderDate } : {}), ...(req.completedOn ? { completedOn: req.completedOn } : {}),
      }, identity.branchId, { userId: identity.userId, branchId: identity.branchId }));
      return orderState(req.id) as unknown as Record<string, unknown>;
    }
    // Der Stand, der NACH dieser Änderung gilt — Feld für Feld: was der Auftrag mitbringt, sonst das,
    // was in der Zeile steht. Nur so stimmen Marge und Rest auch bei einer Teiländerung.
    const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
    const t = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
    const effective: OrderEditInput = {
      agreedPrice: req.agreedPrice !== undefined ? req.agreedPrice : n(live.agreed_price),
      depositAmount: req.depositAmount !== undefined ? req.depositAmount : n(live.deposit_amount),
      supplierName: req.supplierName !== undefined ? req.supplierName : t(live.supplier_name),
      supplierPrice: req.supplierPrice !== undefined ? req.supplierPrice : n(live.supplier_price),
      expectedDelivery: req.expectedDelivery !== undefined ? req.expectedDelivery : t(live.expected_delivery),
      notes: req.notes !== undefined ? req.notes : t(live.notes),
      orderDate: req.orderDate !== undefined ? req.orderDate : t(live.order_date),
    };
    // Dieselbe Folge wie „Save" am Primary (`updateOrderOnPrimary`).
    urteil(() => updateOrderInHouse(req.id, effective, identity.branchId));
    return orderState(req.id) as unknown as Record<string, unknown>;
  });
}

// ── Die Anmeldung ─────────────────────────────────────────────────────────

async function execute(
  run: (deps: EngineDeps, identity: CommandIdentity, raw: unknown) => Promise<CommandOutcome>,
  op: string,
  payload: unknown,
  actor?: CommandActor,
): Promise<CommercialResult & { replayed: boolean }> {
  if (!actor) throw new Error(`${op} needs an authenticated identity`);
  const body = (payload as { input?: unknown } | null)?.input ?? payload;
  let outcome: CommandOutcome;
  try {
    outcome = await run(commercialDeps(), { ...actor, op }, body);
  } catch (err) {
    // Ein unbrauchbarer Rumpf ist eine Antwort, keine Störung — und er wird NICHT eingefroren:
    // niemand hat etwas bewertet.
    if (err instanceof CommercialPayloadError) throw new BusinessError(err.code, err.message);
    throw err;
  }
  if (outcome.kind === 'rejected') {
    // Nur ein EINGEFRORENES Urteil ist ein fachliches Nein. Ein nicht eingefrorenes bedeutet: nie
    // bewertet — es als „abgelehnt" zu melden beendete den Versuch, obwohl nichts geschehen ist.
    if (!outcome.frozen) throw new CommandNotEvaluated(outcome.code, outcome.message);
    throw new BusinessError(outcome.code, outcome.message);
  }
  return { ...(outcome.value as CommercialResult), replayed: outcome.replayed };
}

registerCommand(OP_PURCHASES_CREATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runPurchaseCreate, OP_PURCHASES_CREATE, payload, actor),
});

registerCommand(OP_CONSIGNMENTS_CREATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runConsignmentCreate, OP_CONSIGNMENTS_CREATE, payload, actor),
});

registerCommand(OP_CONSIGNMENTS_UPDATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runConsignmentUpdate, OP_CONSIGNMENTS_UPDATE, payload, actor),
});

registerCommand(OP_ORDERS_CREATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runOrderCreate, OP_ORDERS_CREATE, payload, actor),
});

registerCommand(OP_ORDERS_UPDATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runOrderUpdate, OP_ORDERS_UPDATE, payload, actor),
});
