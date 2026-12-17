// ════════════════════════════════════════════════════════════════════════════
// CENTRAL-UI-PARITY R5E — der Einkauf am Haus: dieselben Regeln, EINE Klammer.
//
// „Save Purchase" legte am Primary neue Artikel, Beleg, Zeilen, Lose, Menge, Status, Zahlung,
// Auftragsverknüpfung und Buchung in `createPurchase` an und markierte DANACH, getrennt, das Foto
// der Wareneingangs-Inbox als erledigt. Jetzt ist das EINE Folge — am Primary exklusiv in EINER
// Transaktion, fern in der Transaktion des Auftrags.
// ════════════════════════════════════════════════════════════════════════════
import { query, currentBranchId, currentUserId } from '@/core/db/helpers';
import { getDatabase } from '@/core/db/database';
import { trackProductRow } from '@/core/lots/lot-queries';
// PURCHASE-EDIT Teil 2 — der Port wohnt jetzt bei der Zeilenfolge (`purchase-lines.ts`); der Name bleibt hier erreichbar.
export { housePurchasePort };
import { skuIsEmpty } from '@/core/products/sku-allocation';
import { runOnPrimary } from '@/core/data/primary-action';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useProductStore } from '@/stores/productStore';
import { useOrderStore } from '@/stores/orderStore';
import { useSupplierStore } from '@/stores/supplierStore';
import type { Purchase } from '@/core/models/types';
import type { WriteAdapters, WriteOutcome } from '@/core/data/shared-write';
import { isClientMode } from '@/core/bridge/client-mode';
import { localHouseCtx, recordPurchasePaymentInHouse, PayablesRejected } from '@/core/payables/payables-house';
import { useCustomerStore } from '@/stores/customerStore';
import { useAuthStore } from '@/stores/authStore';
import { paymentOpForPayload, requiredPermissionLabel, roleMayRunOp } from '@/core/bridge/command-permissions';
import { MasterdataInputError } from '@/core/masterdata/masterdata-rules';
import { lineStateOf, recordItemMovementInHouse } from '@/core/partners/item-participation-house';
import { PartnerItemRejected } from '@/core/partners/item-participation';
import { prepareNewItemSpec } from '@/core/media/new-item-photos';
import { adoptInboxPhotosToProduct } from './inbox-media';
import { housePurchasePort, withAllocatedSkus, PURCHASE_LINE_OPS } from './purchase-lines';
import { applyIdentityDocument, identitySourceOf, IdentityMediaError } from '@/core/identity/identity-media';
import { prepareIdentityPhoto } from '@/core/identity/identity-save';
import {
  PurchaseEditRejected, correctPurchasePaymentDateInHouse, editPurchaseInHouse, voidPurchasePaymentInHouse,
  type CorrectionKind, type PurchaseEditAddLine, type PurchaseEditRequest, type PurchaseEdited, type PurchasePaymentRedated,
  type PurchasePaymentVoided,
} from './purchase-edit-house';
import { PurchaseActionRejected, planPurchaseCreate, purchaseCreateIssue, type PurchaseCreateInput } from './purchase-create';
import { PURCHASE_PRODUCT_FIELDS, pickProductSpec, stageSpecImages } from '@/core/products/embedded-product';
import { stageRecordDataUrls } from '@/core/bridge/client-staging-upload';
import {
  PURCHASE_PRIMARY_ONLY, PurchaseLifecycleRejected,
  returnToSupplierInHouse, cancelPurchaseInHouse, dismissPurchaseInboxInHouse, cancelPurchaseReturnInHouse, PURCHASE_LIFECYCLE_OP,
  type PurchaseReturnRequest, type PurchaseReturned, type PurchaseCancelled, type PurchaseInboxDismissed, type RefundMethod,
  type PurchaseReturnCancelRequest, type PurchaseReturnCancelled, type PurchaseReturnCancelKind,
} from './purchase-lifecycle-house';
import { localPermissionDenied } from '@/core/data/local-permission';
import { attachNewVariantInHouse, checkVariantFits, ProductModelRejected, type ProductModelCtx } from '@/core/products/product-models';

function frischLesen(): void {
  usePurchaseStore.getState().loadPurchases();
  useProductStore.getState().loadProducts();
  useOrderStore.getState().loadOrders();
}

/** Ein Nein der Stammdaten oder der Zahlungen als Nein des Einkaufs — derselbe Code, dieselben Worte. */
function alsEinkaufsNein<T>(fn: () => T): T {
  try { return fn(); } catch (e) {
    if (e instanceof MasterdataInputError || e instanceof PayablesRejected) {
      throw new PurchaseActionRejected((e as { code: string }).code, e.message);
    }
    throw e;
  }
}

/**
 * MOBILE-PURCHASE — der Lieferant, der erst mit dem Einkauf entsteht. Dieselben Hausfunktionen wie
 * „New Supplier → Use existing customer": ein schon verknüpfter Lieferant wird wiederverwendet, ein
 * möglicher unverknüpfter Lieferant derselben Person fragt nach (`SUPPLIER_CANDIDATES_EXIST`), eine neue
 * Person wird zuerst normaler Kunde. Alles in der Transaktion des Einkaufs — scheitert er, bleibt nichts.
 */
function resolveSupplier(input: PurchaseCreateInput): { supplierId: string; customerId?: string } {
  if (input.supplierId) return { supplierId: input.supplierId };
  return alsEinkaufsNein(() => {
    if (input.supplierFromCustomer) {
      const fc = input.supplierFromCustomer;
      const r = useSupplierStore.getState().createSupplierFromCustomer(fc.customerId,
        { createDespiteExistingSuppliers: fc.createDespiteExistingSuppliers === true }, fc.seenCustomerUpdatedAt);
      return { supplierId: r.supplier.id, customerId: fc.customerId };
    }
    const np = input.newSupplierPerson!;
    const customer = useCustomerStore.getState().createCustomer(np.fields as never);
    // MOBILE-PURCHASE — das Ausweisfoto der neuen Person, wie bei `customers.create`: die Zeile ist
    // gerade entstanden, das Anlegen IST die Änderung, also keine zweite Fassung. In der Klammer.
    if (np.idMediaId) {
      try { applyIdentityDocument('customer', customer.id, np.idMediaId, { bumpOwner: false }); } catch (e) {
        if (e instanceof IdentityMediaError) throw new PurchaseActionRejected(e.code, e.message);
        throw e;
      }
    }
    const fresh = query('SELECT updated_at FROM customers WHERE id = ?', [customer.id])[0];
    const r = useSupplierStore.getState().createSupplierFromCustomer(customer.id,
      { createDespiteExistingSuppliers: np.createDespiteExistingSuppliers === true }, fresh ? String(fresh.updated_at) : undefined);
    return { supplierId: r.supplier.id, customerId: customer.id };
  });
}

/**
 * v0.8.91 — ein Auftragsartikel wird erst mit dem Wareneingang zum Lagerartikel (Back-to-Back: die Einkaufszeile
 * zeigt auf die Auftragsposition und auf den Artikel, den der Auftrag ohne SKU angelegt hat). Genau dann bekommt er
 * seine Nummer aus DEM Zähler — in der Klammer des Einkaufs. Nur so verknüpfte Zeilen: ein anderer vorhandener Artikel
 * ohne SKU wird hier nicht nummeriert (keine Massennummerierung alter Artikel), eine vorhandene SKU nie ersetzt.
 */
function skuForOrderStockArrivals(payload: Record<string, unknown>): void {
  const allocate = useProductStore.getState().allocateSkuOnCreate;
  for (const l of payload.lines as Array<Record<string, unknown>>) {
    if (!l.productId || !l.sourceOrderLineId) continue;
    const p = query('SELECT sku, brand, category_id FROM products WHERE id = ?', [String(l.productId)])[0];
    if (!p || !skuIsEmpty(p.sku)) continue;
    const sku = allocate(undefined, (p.brand as string | null) ?? undefined, (p.category_id as string | null) ?? undefined);
    if (!sku) continue;
    getDatabase().run('UPDATE products SET sku = ?, updated_at = ? WHERE id = ?', [sku, new Date().toISOString(), String(l.productId)]);
    trackProductRow(String(l.productId));
  }
}

/** „Save Purchase": der Einkauf — und, wenn er aus einem Inbox-Foto kam, das Foto „erledigt". */
export function createPurchaseInHouse(input: PurchaseCreateInput, branchId: string, userId = '', role?: string | null): Purchase {
  return createPurchaseDetailedInHouse(input, branchId, userId, role).purchase;
}

/** PURCHASE ADD VARIANT — ein Nein der Modellregel ist ein Nein des Einkaufs (eingefroren, mit SEINEM Code). */
function alsEinkaufsModellNein<T>(fn: () => T): T {
  try { return fn(); } catch (e) {
    if (e instanceof ProductModelRejected) throw new PurchaseActionRejected(e.code, e.message);
    throw e;
  }
}

/** Wie `createPurchaseInHouse`, dazu der aufgelöste Lieferant und ein neu angelegter Kunde. */
export function createPurchaseDetailedInHouse(input: PurchaseCreateInput, branchId: string, userId = '', role?: string | null)
  : { purchase: Purchase; supplierId: string; customerId?: string } {
  // Erst die Eingaben prüfen (mit einem Platzhalter-Lieferanten, falls er erst entsteht), dann den
  // Lieferanten auflösen — so legt eine ungültige Zeile keinen Kunden oder Lieferanten an.
  const issue = purchaseCreateIssue(input);
  if (issue) throw new PurchaseActionRejected(issue.code, issue.message);
  // PURCHASE ADD VARIANT — VOR dem ersten Schreiben: passt jede Variante zu ihrem Ausgangsartikel bzw. Modell?
  const modelCtx: ProductModelCtx = { branchId, userId, role: role ?? null, now: new Date().toISOString() };
  for (const l of input.lines) {
    if (!l.variant || !l.newProduct) continue;
    alsEinkaufsModellNein(() => checkVariantFits(l.variant!, {
      categoryId: String(l.newProduct!.categoryId ?? l.categoryId ?? ''), brand: l.newProduct!.brand ?? l.brand,
      attributes: (l.newProduct!.attributes ?? {}) as Record<string, unknown>,
    }, modelCtx));
  }
  const supplier = resolveSupplier(input);
  const resolved: PurchaseCreateInput = { ...input, supplierId: supplier.supplierId, supplierFromCustomer: undefined, newSupplierPerson: undefined };
  const payload = withAllocatedSkus(planPurchaseCreate(resolved, housePurchasePort(branchId)));
  const store = usePurchaseStore.getState();
  const purchase0 = store.createPurchase(payload as never);
  skuForOrderStockArrivals(payload);
  // PURCHASE ADD VARIANT — die neuen Artikel der Varianten-Zeilen dem Modell zuordnen (und auf Wunsch auf das bestehende
  // Bild verweisen), in DIESER Transaktion. Reihenfolge der Zeilen: bildet die erste Zeile mit dem Ausgangsartikel ein
  // neues Modell, treten weitere Varianten desselben Ausgangsartikels diesem bei. Ein Nein rollt den ganzen Einkauf zurück.
  if (input.lines.some((l) => l.variant)) {
    const zeilen = [...(purchase0.lines ?? [])].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
    input.lines.forEach((l, i) => {
      if (!l.variant) return;
      const productId = zeilen[i]?.productId;
      if (!productId) throw new PurchaseActionRejected('PURCHASE_VARIANT_LINE_MISSING', `Line ${i + 1}: the new item was not created — nothing was saved`);
      alsEinkaufsModellNein(() => attachNewVariantInHouse(productId, l.variant!, modelCtx));
    });
  }
  // MOBILE-PURCHASE — mehrere Zahlungen: jede über denselben Weg wie „Record Payment" (eigene Zeile,
  // eigene Buchung, Status neu gerechnet), mit dem Datum des Einkaufs. Keine Sammelbuchung.
  // v0.8.91 — der Desktop nennt je Zahlung einen eigenen Tag (geprüft in purchaseCreateIssue); ohne ihn wie bisher.
  if (input.payments && input.payments.length > 0) {
    const ctx = { branchId, userId, now: new Date().toISOString() };
    for (const p of input.payments) {
      alsEinkaufsNein(() => recordPurchasePaymentInHouse(purchase0.id, p.amount, p.method, ctx,
        { reference: p.reference || undefined, paidAt: p.paidDate || input.purchaseDate }));
    }
    store.loadPurchases();
  }
  // PARTNER-INTEGRATION (17.12.2026) — Partnerzahlungen beim Anlegen: je Zeile über DIESELBE Partnerbewegung wie
  // „Partner pays in" / „Paid supplier directly" (Prüfungen, Buchung, Einkaufsrest), in DIESER Transaktion. Ein Nein nimmt
  // den ganzen Einkauf zurück — keine halbe Buchung, kein Doppel bei Wiederholung (der Fernbefehl ist idempotent).
  if (input.lines.some((l) => l.partnerPayments && l.partnerPayments.length > 0)) {
    const zeilen = [...(store.getPurchase(purchase0.id)?.lines ?? purchase0.lines ?? [])].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
    const pctx = { branchId, userId, now: new Date().toISOString() };
    input.lines.forEach((l, i) => {
      for (const p of l.partnerPayments ?? []) {
        const lineId = zeilen[i]?.id;
        if (!lineId) throw new PurchaseActionRejected('PURCHASE_PARTNER_LINE_MISSING', `Line ${i + 1}: the line was not created — nothing was saved`);
        try {
          const st = lineStateOf(lineId, p.partnerId, branchId);
          const ownF = Math.max(0, st.vatAllowanceF - st.openF);
          recordItemMovementInHouse({
            purchaseLineId: lineId, partnerId: p.partnerId, kind: 'CONTRIBUTION', amount: p.amount, date: p.date,
            method: p.to === 'SUPPLIER' ? 'supplier' : p.method!,
            ...(p.to === 'LATAIF' && Math.round(p.amount * 1000) > ownF ? { beyondShare: true } : {}),
          }, pctx);
        } catch (e) {
          if (e instanceof PartnerItemRejected) throw new PurchaseActionRejected(e.code, `Line ${i + 1}: partner payment — ${e.message} (nothing was saved)`);
          throw e;
        }
      }
    });
    store.loadPurchases();
  }
  const purchase = store.getPurchase(purchase0.id) ?? purchase0;
  if (input.inboxId) {
    // MEDIA-INBOX §6 — aus dem Posteingangsfoto wird das Bild des neuen Artikels: DASSELBE
    // Medienobjekt, neue Verknüpfung (`stock_image`, Klasse unverändert `internal`). Erst ab
    // hier ist es Artikelmedium, und erst ab hier gilt der Produktvertrag samt Embedding.
    // Entsteht kein neuer Artikel (der Einkauf lief auf einen vorhandenen), bleibt das Foto beim
    // Eintrag: er ist dann der einzige Ort, an dem dieser Nachweis hängt.
    const idx = input.lines.findIndex((l) => l.newProduct);
    const productId = idx >= 0 ? purchase.lines[idx]?.productId : undefined;
    if (productId) adoptInboxPhotosToProduct(input.inboxId, productId);
    usePurchaseStore.getState().markPurchaseInboxDone(input.inboxId);
  }
  return { purchase, supplierId: supplier.supplierId, customerId: supplier.customerId };
}

/** „Save Purchase" am Primary. */
export async function createPurchaseOnPrimary(input: PurchaseCreateInput): Promise<Purchase> {
  // B2/B3 SICHERHEITSABSCHLUSS — eine Anzahlung beim Anlegen ist eine Einkaufszahlung: dasselbe Recht wie „Add Payment"
  // (`payments.*` oder Admin), wie der Fernweg (`executeCommand`). Ohne Zahlung bleibt das Anlegen frei.
  const zahlOp = paymentOpForPayload('purchases.create', input);
  if (zahlOp) {
    let role: string | undefined;
    try { role = useAuthStore.getState().role(); } catch { role = undefined; }
    if (!roleMayRunOp(role, zahlOp)) {
      throw new PayablesRejected('PERMISSION_DENIED', `this account may not record a payment with purchases.create — it needs ${requiredPermissionLabel(zahlOp)} (save it without a payment)`);
    }
  }
  // v0.8.111 MEDIA STORAGE — die Fotos eines neuen Artikels VOR der Klammer direkt in den Medienspeicher (Größenklasse
  // aus size-profile.ts, EINE Normalisierung); verknüpft werden sie in der Klammer. Ohne Medienspeicher wie bisher.
  const lines: PurchaseCreateInput['lines'] = [];
  const fotoFiliale = currentBranchId();
  for (const l of input.lines) lines.push(l.newProduct ? { ...l, newProduct: await prepareNewItemSpec(l.newProduct, fotoFiliale) } : l);
  // PURCHASE ADD VARIANT — die Modellregel fragt nach Benutzer und Rolle (Recht `products.edit`), wie beim Gruppieren.
  let userId = '';
  let role: string | null = null;
  try { userId = currentUserId(); } catch { userId = ''; }
  try { role = useAuthStore.getState().role() ?? null; } catch { role = null; }
  return runOnPrimary(() => createPurchaseInHouse({ ...input, lines }, currentBranchId(), userId, role), frischLesen);
}

// ════════════════════════════════════════════════════════════════════════════
// CENTRAL-UI-PARITY R6F — der Lebenszyklus am Primary: „Return to Supplier", „Cancel",
// „Inbox-Foto verwerfen". Die Folgen wohnen in `purchase-lifecycle-house.ts` (ohne Store-Import);
// hier nur die Anschlüsse der Masken: am Primary `runOnPrimary` (exklusiv, EINE Transaktion, erst
// danach durabel), auf PC2 der Rumpf für den geprüften Fernbefehl — beide für DIESELBE Handlung.
// ════════════════════════════════════════════════════════════════════════════

/** Nach der Handlung (auch nach einem Rollback) die Listen frisch — auf PC2 holen dieselben Ladefunktionen vom Primary. */
function lebenszyklusLesen(): void {
  const ps = usePurchaseStore.getState();
  ps.loadPurchases();
  ps.loadReturns();
  ps.loadPurchaseInbox();
  useProductStore.getState().loadProducts();
  useOrderStore.getState().loadOrders();
  useSupplierStore.getState().loadSuppliers();
}
export const reloadPurchaseLifecycle = lebenszyklusLesen;

/** Ein Fenster ohne Bücher weist ab, BEVOR es eine Datenbank anfasst — die Handlung geht dort über die Brücke. */
function nurAmPrimary<T>(): Promise<T> | null {
  if (!isClientMode()) return null;
  return Promise.reject(new PurchaseLifecycleRejected(PURCHASE_PRIMARY_ONLY, 'this happens on the main computer — this window has no business database'));
}

/** „Confirm Return" am Primary: Retoure anlegen UND wirken lassen — EINE Klammer statt zweier Speichervorgänge. */
export function returnToSupplierOnPrimary(req: PurchaseReturnRequest, expectedRevision?: number): Promise<PurchaseReturned> {
  return nurAmPrimary<PurchaseReturned>()
    ?? runOnPrimary(() => returnToSupplierInHouse(req, localHouseCtx(), expectedRevision), lebenszyklusLesen);
}

/** „Confirm Cancel" am Primary — mit der Regel der Maske (nicht voll bezahlt). */
export function cancelPurchaseOnPrimary(purchaseId: string, expectedRevision?: number): Promise<PurchaseCancelled> {
  return nurAmPrimary<PurchaseCancelled>()
    ?? runOnPrimary(() => cancelPurchaseInHouse(purchaseId, localHouseCtx().branchId, { expectedRevision, blockPaid: true }), lebenszyklusLesen);
}

/** v0.8.101 — „Cancel return" am Primary: EINE gebuchte Lieferantenrückgabe zurücknehmen (die Hausfolge prüft alles vorher). */
export function cancelPurchaseReturnOnPrimary(req: PurchaseReturnCancelRequest, expectedRevision?: number): Promise<PurchaseReturnCancelled> {
  return nurAmPrimary<PurchaseReturnCancelled>()
    ?? runOnPrimary(() => cancelPurchaseReturnInHouse(req, localHouseCtx(), expectedRevision), lebenszyklusLesen);
}

/** „Dismiss" am Inbox-Foto am Primary. */
export function dismissPurchaseInboxOnPrimary(inboxId: string): Promise<PurchaseInboxDismissed> {
  return nurAmPrimary<PurchaseInboxDismissed>()
    ?? runOnPrimary(() => dismissPurchaseInboxInHouse(inboxId, localHouseCtx().branchId), lebenszyklusLesen);
}

/** Die Fassung, die die Maske gesehen hat — sie kommt mit dem geladenen Einkauf (beide Rechner). */
function fassungVon(x: unknown): number | undefined {
  const r = Number((x as { revision?: unknown } | null | undefined)?.revision);
  return Number.isInteger(r) && r >= 1 ? r : undefined;
}

/** Was die Maske „Return to Supplier (PRET)" den Menschen wählen lässt — sonst nichts. */
export interface PurchaseReturnForm {
  refundMethod: RefundMethod;
  notes?: string;
  lines: Array<{ purchaseLineId: string; quantity: number; unitPrice: number; addedCostRefund?: number }>;
}

/** Der Rumpf für `purchases.return_to_supplier` — Artikel, Summen, Erstattung, Datum und Nummer rechnet der Primary. */
export function purchaseReturnBody(purchase: { id: string }, form: PurchaseReturnForm): Record<string, unknown> {
  const notes = typeof form.notes === 'string' && form.notes.trim() ? form.notes.trim() : undefined;
  return {
    purchaseId: purchase.id,
    expectedRevision: fassungVon(purchase),
    refundMethod: form.refundMethod,
    ...(notes ? { notes } : {}),
    lines: form.lines.map((l) => ({ purchaseLineId: l.purchaseLineId, quantity: l.quantity, unitPrice: l.unitPrice,
      ...(l.addedCostRefund && l.addedCostRefund > 0 ? { addedCostRefund: l.addedCostRefund } : {}) })),
  };
}

/** Der Rumpf für `purchases.cancel`: welcher Einkauf, welche Fassung. */
export function purchaseCancelBody(purchase: { id: string }): Record<string, unknown> {
  return { purchaseId: purchase.id, expectedRevision: fassungVon(purchase) };
}

/** Der Rumpf für `purchases.dismiss_inbox`: welches Foto. */
export function inboxDismissBody(inboxId: string): Record<string, unknown> {
  return { inboxId };
}

/** Was eine Maske von ihrer Schreibweiche braucht — `useSharedWrite` passt direkt, `useSharedWrites` über `viaWrites`. */
export interface PurchaseLifecycleWrite<T> {
  readonly remote: boolean;
  save: (adapters: WriteAdapters<T>) => Promise<WriteOutcome<T>>;
}
type Result = Record<string, unknown>;

const absage = (code: string, message: string): WriteOutcome<Result> => ({ kind: 'business_error', code, message });
const ohneFassung = (): WriteOutcome<Result> =>
  absage('REVISION_UNKNOWN', 'this purchase is not loaded yet — reload the page and try again');

async function speichern(write: PurchaseLifecycleWrite<Result>, adapters: WriteAdapters<Result>): Promise<WriteOutcome<Result>> {
  const r = await write.save(adapters);
  if (r.kind === 'ok' && write.remote) lebenszyklusLesen();
  return r;
}

/** „Confirm Return": EINE Buchung — am Primary die Hausfolge, auf PC2 der geprüfte Befehl. */
export function savePurchaseReturn(
  write: PurchaseLifecycleWrite<Result>, purchase: { id: string }, form: PurchaseReturnForm,
): Promise<WriteOutcome<Result>> {
  // Eine angehakte Zeile mit Menge 0 gibt nichts zurück — sie reist nicht mit.
  const lines = form.lines.filter((l) => l.quantity > 0);
  if (lines.length === 0) return Promise.resolve(absage('PURCHASE_RETURN_NO_LINES', 'Select at least one item to return.'));
  const rev = fassungVon(purchase);
  if (write.remote && rev === undefined) return Promise.resolve(ohneFassung());
  const f: PurchaseReturnForm = { ...form, lines };
  return speichern(write, {
    local: () => returnToSupplierOnPrimary({ purchaseId: purchase.id, refundMethod: f.refundMethod, notes: f.notes, lines }, rev) as unknown as Promise<Result>,
    remote: () => purchaseReturnBody(purchase, f),
  });
}

/** „Confirm Cancel": EINE Buchung gegen die gesehene Fassung. */
export function savePurchaseCancel(write: PurchaseLifecycleWrite<Result>, purchase: { id: string }): Promise<WriteOutcome<Result>> {
  const rev = fassungVon(purchase);
  if (write.remote && rev === undefined) return Promise.resolve(ohneFassung());
  return speichern(write, {
    local: () => cancelPurchaseOnPrimary(purchase.id, rev) as unknown as Promise<Result>,
    remote: () => purchaseCancelBody(purchase),
  });
}

/** Was die Maske „Cancel return" den Menschen wählen lässt: Grund und — bei Geld — die bestätigte Rückzahlung. */
export interface PurchaseReturnCancelForm {
  returnId: string; reason: string; kind: PurchaseReturnCancelKind; refundRepaid: boolean; repaymentReference?: string;
  /** v0.8.124 — Weg der Rückzahlung (Vorgabe in der Maske: der Weg der Erstattung). */
  repaymentMethod?: 'cash' | 'bank' | 'benefit';
}

/** Der Rumpf für `purchases.cancel_return` — Beträge, Guthaben, Lager und Partner findet der Primary selbst. */
export function purchaseReturnCancelBody(purchase: { id: string }, form: PurchaseReturnCancelForm): Record<string, unknown> {
  const ref = typeof form.repaymentReference === 'string' && form.repaymentReference.trim() ? form.repaymentReference.trim() : undefined;
  return { purchaseId: purchase.id, returnId: form.returnId, expectedRevision: fassungVon(purchase), reason: form.reason.trim(), kind: form.kind,
    refundRepaid: form.refundRepaid === true, ...(ref ? { repaymentReference: ref } : {}),
    ...(form.kind === 'reversed' && form.refundRepaid === true && form.repaymentMethod ? { repaymentMethod: form.repaymentMethod } : {}) };
}

/** „Cancel return": EINE Buchung — am Primary die Hausfolge (mit dem Owner-Recht der Sitzung), auf PC2 der geprüfte Befehl. */
export function savePurchaseReturnCancel(
  write: PurchaseLifecycleWrite<Result>, purchase: { id: string }, form: PurchaseReturnCancelForm,
): Promise<WriteOutcome<Result>> {
  if (!form.reason.trim()) return Promise.resolve(absage('PURCHASE_RETURN_REASON_REQUIRED', 'A reason is required to cancel a supplier return.'));
  const rev = fassungVon(purchase);
  if (write.remote && rev === undefined) return Promise.resolve(ohneFassung());
  if (!write.remote) {
    const nein = localPermissionDenied<Result>(PURCHASE_LIFECYCLE_OP.CANCEL_RETURN);
    if (nein) return Promise.resolve(nein);
  }
  return speichern(write, {
    local: () => cancelPurchaseReturnOnPrimary({ purchaseId: purchase.id, returnId: form.returnId, reason: form.reason, kind: form.kind,
      refundRepaid: form.refundRepaid, repaymentReference: form.repaymentReference,
      ...(form.kind === 'reversed' && form.refundRepaid === true && form.repaymentMethod ? { repaymentMethod: form.repaymentMethod } : {}) }, rev) as unknown as Promise<Result>,
    remote: () => purchaseReturnCancelBody(purchase, form),
  });
}

/** „Dismiss" am Inbox-Foto: EINE Buchung. */
export function saveInboxDismiss(write: PurchaseLifecycleWrite<Result>, inboxId: string): Promise<WriteOutcome<Result>> {
  return speichern(write, {
    local: () => dismissPurchaseInboxOnPrimary(inboxId) as unknown as Promise<Result>,
    remote: () => inboxDismissBody(inboxId),
  });
}

// ════════════════════════════════════════════════════════════════════════════
// PURCHASE-EDIT — „Save" der Einkaufsbearbeitung und „Void payment": am Primary `runOnPrimary`
// (exklusiv, EINE Transaktion, danach durabel), auf PC2 der Rumpf für den geprüften Fernbefehl —
// beide für DIESELBE Hausfolge (`purchase-edit-house.ts`).
// ════════════════════════════════════════════════════════════════════════════

/** Was die Maske „Edit purchase" den Menschen ändern lässt. `undefined` = unverändert. */
export interface PurchaseEditForm {
  reason: string;
  notes?: string | null;
  staffId?: string | null;
  purchaseDate?: string;
  supplierId?: string;
  confirmPaymentsToNewSupplier?: boolean;
  lines?: Array<{ lineId: string; unitPrice?: number; quantity?: number }>;
  correctionKind?: CorrectionKind;
  /** Das neue Ausweisfoto (Kamera/Galerie, schon normalisiert) und ob es auch die Person bekommt. */
  identityPhoto?: { dataUrl: string; alsoUpdatePerson?: boolean };
  /** Teil 2 — nachzutragende Positionen (ein neuer Artikel trägt seine Fotos als Datenbilder, wie beim Anlegen). */
  addLines?: PurchaseEditAddLine[];
  /** Teil 3 — zu entfernende Positionen. */
  removeLineIds?: string[];
}

/** Ändert diese Maske Geld oder Ware (Klasse C, nur Owner)? Dann `purchases.correct`, sonst `purchases.update`. */
export function isFinancialPurchaseEdit(form: PurchaseEditForm): boolean {
  return form.purchaseDate !== undefined || form.supplierId !== undefined
    || (form.lines !== undefined && form.lines.length > 0) || form.correctionKind !== undefined
    || (form.addLines !== undefined && form.addLines.length > 0) || (form.removeLineIds !== undefined && form.removeLineIds.length > 0);
}

/** Der Rumpf für `purchases.update` / `purchases.correct` — Summen, Lose, Buchungen rechnet der Primary. */
export function purchaseEditBody(
  purchase: { id: string }, form: PurchaseEditForm, stagingId?: string, stagedAddLines?: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const body: Record<string, unknown> = { purchaseId: purchase.id, expectedRevision: fassungVon(purchase), reason: form.reason };
  if (form.notes !== undefined) body.notes = form.notes;
  if (form.staffId !== undefined) body.staffId = form.staffId;
  if (stagingId) {
    body.identityPhotoStagingId = stagingId;
    if (form.identityPhoto?.alsoUpdatePerson) body.alsoUpdatePerson = true;
  }
  if (form.purchaseDate !== undefined) body.purchaseDate = form.purchaseDate;
  if (form.supplierId !== undefined) body.supplierId = form.supplierId;
  if (form.confirmPaymentsToNewSupplier !== undefined) body.confirmPaymentsToNewSupplier = form.confirmPaymentsToNewSupplier;
  if (form.lines !== undefined && form.lines.length > 0) body.lines = form.lines;
  if (form.correctionKind !== undefined) body.correctionKind = form.correctionKind;
  if (form.removeLineIds !== undefined && form.removeLineIds.length > 0) body.removeLineIds = [...form.removeLineIds];
  // Teil 2 — die Fotos eines neuen Artikels reisen als Ablagekennungen (`stagedAddLines`), nie als Bytes.
  if (stagedAddLines && stagedAddLines.length > 0) body.addLines = stagedAddLines;
  return body;
}

/** Teil 2 — die nachzutragenden Positionen für den Fernbefehl: Fotos vorab in die Ablage des Primary (wie „Save Purchase"). */
export async function stagePurchaseEditAddLines(
  lines: readonly PurchaseEditAddLine[], stage: (urls: readonly string[]) => Promise<string[]> = stageRecordDataUrls,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (const l of lines) {
    const line: Record<string, unknown> = { mode: l.mode, quantity: l.quantity, unitPrice: l.unitPrice };
    if (l.productId) line.productId = l.productId;
    if (l.newProduct) line.newProduct = await stageSpecImages(pickProductSpec(l.newProduct, PURCHASE_PRODUCT_FIELDS), stage);
    if (l.variant) line.variant = { ...l.variant };
    out.push(line);
  }
  return out;
}

/** „Save" am Primary: das neue Ausweisfoto VOR der Klammer aufnehmen (im Bereich der Person), dann EINE Klammer. */
export async function editPurchaseOnPrimary(purchaseId: string, form: PurchaseEditForm, expectedRevision?: number): Promise<PurchaseEdited> {
  const blocked = nurAmPrimary<PurchaseEdited>();
  if (blocked) return blocked;
  let identityPhoto: PurchaseEditRequest['identityPhoto'];
  if (form.identityPhoto) {
    const sid = form.supplierId
      ?? String(query('SELECT supplier_id FROM purchases WHERE id = ?', [purchaseId])[0]?.supplier_id ?? '');
    const owner = identitySourceOf('supplier', sid);
    const prepared = await prepareIdentityPhoto(false, owner.ownerType, { kind: 'set', dataUrl: form.identityPhoto.dataUrl },
      { staging: 'identityPhotoStagingId', remove: 'identityPhoto' }, owner.ownerId);
    if (prepared.kind === 'fail') {
      const o = prepared.outcome as { code?: string; message?: string };
      throw new PurchaseEditRejected(o.code ?? 'IDENTITY_INGEST_FAILED', o.message ?? 'The ID photo could not be stored. Nothing was saved.');
    }
    if (prepared.kind === 'ready' && prepared.mediaId) {
      identityPhoto = { mediaId: prepared.mediaId, alsoUpdatePerson: form.identityPhoto.alsoUpdatePerson === true };
    }
  }
  // Teil 2 — v0.8.111 MEDIA STORAGE: die Fotos eines neuen Artikels wie beim Anlegen VOR der Klammer in den Medienspeicher.
  let addLines: PurchaseEditAddLine[] | undefined;
  if (form.addLines && form.addLines.length > 0) {
    addLines = [];
    const fotoFiliale = currentBranchId();
    for (const l of form.addLines) addLines.push(l.newProduct ? { ...l, newProduct: await prepareNewItemSpec(l.newProduct, fotoFiliale) } : l);
  }
  const req: PurchaseEditRequest = {
    purchaseId, reason: form.reason, notes: form.notes, staffId: form.staffId, purchaseDate: form.purchaseDate,
    supplierId: form.supplierId, confirmPaymentsToNewSupplier: form.confirmPaymentsToNewSupplier, lines: form.lines,
    correctionKind: form.correctionKind, ...(identityPhoto ? { identityPhoto } : {}),
    ...(addLines ? { addLines } : {}),
    ...(form.removeLineIds && form.removeLineIds.length > 0 ? { removeLineIds: form.removeLineIds } : {}),
  };
  // PURCHASE ADD VARIANT — die Rolle für die Modellregel einer nachgetragenen Variante.
  let editRole: string | null = null;
  try { editRole = useAuthStore.getState().role() ?? null; } catch { editRole = null; }
  return runOnPrimary(() => editPurchaseInHouse(req, { ...localHouseCtx(), role: editRole }, expectedRevision, PURCHASE_LINE_OPS), lebenszyklusLesen);
}

/** „Save" der Maske: EINE Buchung — am Primary die Hausfolge, auf PC2 der geprüfte Befehl (Foto vorher in die Ablage). */
export async function savePurchaseEdit(
  write: PurchaseLifecycleWrite<Result>, purchase: { id: string }, form: PurchaseEditForm,
): Promise<WriteOutcome<Result>> {
  if (!form.reason || !form.reason.trim()) return absage('PURCHASE_EDIT_REASON_REQUIRED', 'Please enter a reason for this edit.');
  const rev = fassungVon(purchase);
  if (write.remote && rev === undefined) return ohneFassung();
  let stagingId: string | undefined;
  if (write.remote && form.identityPhoto) {
    const prepared = await prepareIdentityPhoto(true, 'supplier', { kind: 'set', dataUrl: form.identityPhoto.dataUrl },
      { staging: 'identityPhotoStagingId', remove: 'identityPhoto' });
    if (prepared.kind === 'fail') return prepared.outcome as WriteOutcome<Result>;
    if (prepared.kind === 'ready') stagingId = String(prepared.body.identityPhotoStagingId ?? '') || undefined;
  }
  // Teil 2 — auf PC2 reisen die Fotos eines neuen Artikels vorab in die Ablage des Primary; der Auftrag nennt ihre Kennungen.
  let stagedAddLines: Array<Record<string, unknown>> | undefined;
  if (write.remote && form.addLines && form.addLines.length > 0) {
    try { stagedAddLines = await stagePurchaseEditAddLines(form.addLines); } catch (e) {
      return absage('STAGING_FAILED', `The photos of a new item could not be handed to the main computer (${e instanceof Error ? e.message : String(e)}). Nothing was saved.`);
    }
  }
  return speichern(write, {
    local: () => editPurchaseOnPrimary(purchase.id, form, rev) as unknown as Promise<Result>,
    remote: () => purchaseEditBody(purchase, form, stagingId, stagedAddLines),
  });
}

/** Der Rumpf für `purchases.void_payment`. */
export function purchaseVoidPaymentBody(purchase: { id: string }, paymentId: string, reason: string): Record<string, unknown> {
  return { purchaseId: purchase.id, paymentId, expectedRevision: fassungVon(purchase), reason };
}

/** v0.8.94 — „Edit payment date": der Auftrag vom zweiten Rechner (dieselbe Zahlung, der richtige Tag, der Grund). */
export function purchasePaymentDateBody(purchase: { id: string }, paymentId: string, paidDate: string, reason: string): Record<string, unknown> {
  return { purchaseId: purchase.id, paymentId, expectedRevision: fassungVon(purchase), paidDate, reason };
}

/** „Edit payment date" am Primary. */
export function correctPurchasePaymentDateOnPrimary(
  purchaseId: string, paymentId: string, paidDate: string, reason: string, expectedRevision?: number,
): Promise<PurchasePaymentRedated> {
  return nurAmPrimary<PurchasePaymentRedated>()
    ?? runOnPrimary(() => correctPurchasePaymentDateInHouse(purchaseId, paymentId, paidDate, reason, localHouseCtx(), expectedRevision), lebenszyklusLesen);
}

/** „Edit payment date": EINE Buchung gegen die gesehene Fassung — Grund und Tag Pflicht. */
export function savePurchasePaymentDate(
  write: PurchaseLifecycleWrite<Result>, purchase: { id: string }, paymentId: string, paidDate: string, reason: string,
): Promise<WriteOutcome<Result>> {
  if (!reason || !reason.trim()) return Promise.resolve(absage('PURCHASE_EDIT_REASON_REQUIRED', 'Please enter a reason for correcting the payment date.'));
  if (!paidDate) return Promise.resolve(absage('PAYMENT_DATE_INVALID', 'Please choose the correct payment date.'));
  const rev = fassungVon(purchase);
  if (write.remote && rev === undefined) return Promise.resolve(ohneFassung());
  return speichern(write, {
    local: () => correctPurchasePaymentDateOnPrimary(purchase.id, paymentId, paidDate, reason.trim(), rev) as unknown as Promise<Result>,
    remote: () => purchasePaymentDateBody(purchase, paymentId, paidDate, reason.trim()),
  });
}

/** „Void payment" am Primary. */
export function voidPurchasePaymentOnPrimary(purchaseId: string, paymentId: string, reason: string, expectedRevision?: number): Promise<PurchasePaymentVoided> {
  return nurAmPrimary<PurchasePaymentVoided>()
    ?? runOnPrimary(() => voidPurchasePaymentInHouse(purchaseId, paymentId, reason, localHouseCtx(), expectedRevision), lebenszyklusLesen);
}

/** „Void payment": EINE Buchung gegen die gesehene Fassung. */
export function savePurchasePaymentVoid(
  write: PurchaseLifecycleWrite<Result>, purchase: { id: string }, paymentId: string, reason: string,
): Promise<WriteOutcome<Result>> {
  if (!reason || !reason.trim()) return Promise.resolve(absage('PURCHASE_EDIT_REASON_REQUIRED', 'Please enter a reason for voiding this payment.'));
  const rev = fassungVon(purchase);
  if (write.remote && rev === undefined) return Promise.resolve(ohneFassung());
  return speichern(write, {
    local: () => voidPurchasePaymentOnPrimary(purchase.id, paymentId, reason.trim(), rev) as unknown as Promise<Result>,
    remote: () => purchaseVoidPaymentBody(purchase, paymentId, reason.trim()),
  });
}
