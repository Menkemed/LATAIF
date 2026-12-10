// CENTRAL-C3D — eine Rechnung ändern und eine Zahlung buchen, von einem zweiten Rechner aus.
//
// Nach dem Anlegen ist eine Rechnung kein Formular mehr, sondern ein Vorgang mit Geschichte: sie
// hat gebucht, Bestand verbraucht, vielleicht schon Geld gesehen. Deshalb sind die beiden
// Operationen hier deutlich enger als ihre lokalen Vorbilder — und deshalb sind es ZWEI.
//
//  1. **`invoices.update`** fährt `editInvoice`. Das ist im Haus EINE Transaktion, die die alte
//     Buchung zurücknimmt, Lose zurücklegt, die neuen Zeilen bucht, Lose verbraucht, neu postet,
//     den Status neu ableitet und einen Änderungsgrund verlangt. Nichts davon wird hier
//     nachgebaut.
//  2. **`invoices.record_payment`** fährt `recordPayment`. Eine Zahlung ist im Haus ein eigener
//     kanonischer Weg — mit Überzahlungs-Aufteilung, Statuswechsel und (bei Vollzahlung) einer
//     NEUEN Belegnummer aus dem passenden Zähler. Sie in `invoices.update` zu falten hieße, zwei
//     verschiedene Vorgänge unter einen Namen zu zwingen.
//
// Drei Verengungen gegenüber dem lokalen Vertrag, jede mit Grund:
//
//  • **`deltaPayment` gibt es hier nicht.** `editInvoice` kann eine Zahlung mitnehmen; aus der
//    Ferne wäre das ein zweiter Weg, Geld zu buchen — mit anderer Idempotenz. Zahlungen laufen
//    über die Zahlungsoperation, und nur dort.
//  • **Ein Änderungsauftrag braucht die FASSUNG, die der Mensch gesehen hat** (`expectedRevision`).
//    Ein Client, der eine Rechnung um 10:00 liest und um 10:05 speichert, würde sonst still
//    überschreiben, was der Primary um 10:02 geändert hat. Der Vergleich läuft INNERHALB der
//    Transaktion, gegen die Zeile selbst.
//
//    Es ist ausdrücklich KEIN Zeitstempel. `updated_at` sieht aus wie eine Fassung, ist aber
//    keine: gemessen sind zwei aufeinanderfolgende `toISOString()` in 200 von 200 Fällen gleich.
//    Zwei Vorgänge in derselben Millisekunde — im Speicher der Normalfall, nicht der Ausnahmefall —
//    hätten denselben Wert, und die Sicherung versagte genau im Rennen, für das es sie gibt. Die
//    Fassung ist deshalb eine Ganzzahl, die ein Trigger in derselben SQL-Transaktion erhöht.
//  • **Eine Zahlung braucht diesen Stand NICHT.** Sie ist keine Überschreibung, sondern ein
//    Zuwachs: zwei Rechner, die kurz nacheinander zahlen, haben beide recht. Der Primary rechnet
//    jede Zahlung gegen den FRISCHEN Rest — die zweite wird dann eben eine Überzahlung und damit
//    ein Guthaben, genau wie am Primary selbst. Was eine zweite Zahlung verhindert, ist die
//    Auftragskennung, nicht ein Zeitstempel.

import { getDatabase, saveDatabaseDurably } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import {
  beginLedgerTransaction, commitLedgerTransaction, rollbackLedgerTransaction,
} from '@/core/ledger/posting';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { CARD_BRANDS as CARD_BRAND_LIST } from '@/core/finance/card-fees';
import { InvoiceActionRejected } from '@/core/invoices/invoice-cancel';
import { recordInvoicePaymentInHouse } from '@/core/invoices/invoice-payment-house';
import { OP_INVOICES_CORRECT_FINAL_DATE as FINAL_DATE_OP_NAME, correctFinalInvoiceDateInHouse } from '@/core/invoices/final-date-correction';
import { OP_INVOICES_CORRECT_VAT as VAT_FIX_OP_NAME, VAT_SCHEMES, correctInvoiceVatInHouse, type VatFixLine } from '@/core/invoices/vat-correction';
import { createDebtOffsetInHouse, DEBT_OFFSET_METHOD, type DebtOffsetInput } from '@/core/offsets/party-offsets';
import { businessDateIssue } from '@/core/utils/business-date';
import {
  EDIT_LINE_HAS_RETURN, EDIT_BELOW_RETURNED_QTY, EDIT_RETURNED_LINE_PRICE_LOCKED, EDIT_BELOW_CREDIT_NOTES,
  EDIT_LINE_ID_INVALID, EDIT_AMBIGUOUS_RETURNED_LINE, EDIT_RETURNED_LINE_LOT_UNKNOWN, EDIT_KEPT_LINE_LOT_SHORT,
  EDIT_SPLIT_INVALID,
} from '@/core/invoices/edit-lines';
import { INVOICE_REFUND_VERDICTS, OVERPAY_CHOICES, REFUND_PAYOUT_METHODS, type OverpayChoice } from '@/core/invoices/invoice-refund';
import { LEGACY_STOCK_LINES } from '@/core/lots/stock-contract';
import { CUSTOMER_CHANGE_VERDICTS } from '@/core/invoices/customer-change';
import { VAT_PERIOD_FILED } from '@/core/tax/vat-period-lock';
import { CORRECTION_BEFORE_OPENING_CUTOFF } from '@/core/ledger/correction-dates';
import { CommandNotEvaluated, CommandRejected, runRemoteCommand, type CommandOutcome, type EngineDeps } from './mutation-engine';
import type { CommandIdentity } from './command-ledger';
import { BusinessError, registerCommand, type CommandActor } from './command-registry';
// CONSIGNMENT-INTEGRITY — Kommissionsware/Kommissions-Verkaufsrechnung: dasselbe fachliche Nein wie am Primary.
import { CONSIGNMENT_INVOICE_LOCKED, CONSIGNMENT_SELL_VIA_CONSIGNMENT } from '@/core/consignment/consignment-sale-link';
import {
  InvoicePayloadError, asDomainVerdict, buildInvoiceLines, parseInvoicePayload,
} from './invoice-command';
import { ConsignmentActionRejected, MAX_SALE_ITEMS } from '@/core/consignment/consignment-finance';
import { VAT_SHORTFALL_UNCONFIRMED, type MixedInvoiceCorrection } from '@/core/invoices/mixed-invoice';
import { correctMixedInvoiceInHouse, plainEditVatShortfall } from '@/core/invoices/mixed-invoice-correction';

export const OP_INVOICES_UPDATE = 'invoices.update';
export const OP_INVOICES_RECORD_PAYMENT = 'invoices.record_payment';

/** Die Zahlungsarten des Hauses. `credit` fehlt mit Absicht: Guthaben einzulösen ist ein eigener
 *  Vorgang (`applyCreditToInvoice`) mit eigenen Regeln — und der ist nicht freigegeben. */
const METHODS = ['cash', 'card', 'bank_transfer', 'benefit', 'other'] as const;
// v0.8.87 — die Kartenarten aus der EINEN Quelle (Normal / Amex / Debit), keine eigene Liste.
const CARD_BRANDS = CARD_BRAND_LIST;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// ── Änderungsauftrag ──────────────────────────────────────────────────────

export interface InvoiceUpdateRequest {
  id: string;
  /** Die Fassung, die der Mensch gesehen hat. Ohne sie kein Ändern. */
  expectedRevision: number;
  reason: string;
  /** INVOICE-EDIT S3 — der Mensch hat bestätigt, dass eine Rechnung MIT Zahlungen den Kunden wechselt. */
  confirmCustomerChange: boolean;
  /** MIXED-INVOICE P1c — die Wahl bei einer Kundenüberzahlung (Guthaben oder Rückzahlung). */
  overpayChoice?: OverpayChoice;
  /** P1c — nur bei Rückzahlung: im selben Vorgang ausgezahlt, mit Weg und Tag. */
  refundNow?: { method: string; paidDate?: string };
  /**
   * MIXED-INVOICE P4 — die Korrektur einer Rechnung mit Kommissionszeilen: `lines` sind dann nur die EIGENEN Zeilen, dieser
   * Teil nennt die Kommissionszeilen danach, die gesehenen Fassungen und die Wahlen (E2/E10/D2). Ohne ihn: wie bisher.
   */
  consignment?: MixedInvoiceCorrection;
  body: ReturnType<typeof parseInvoicePayload>;
}

const isRev = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** P4 — der Kommissionsteil, streng: unbekannte Felder, Typen und Werte sind ein Nein, nie still verworfen. */
function parseConsignmentCorrection(raw: unknown): MixedInvoiceCorrection {
  if (!isPlain(raw)) throw new InvoicePayloadError('consignment must be an object');
  for (const k of Object.keys(raw)) {
    if (!['items', 'consignmentRevisions', 'purchaseRevisions', 'purchaseTaxSchemes', 'consignorTaxSchemes', 'consignorOverpay', 'lossOverpay', 'migrateConsignorLoss'].includes(k)) {
      throw new InvoicePayloadError(`unknown field in consignment: ${k}`);
    }
  }
  if (!Array.isArray(raw.items)) throw new InvoicePayloadError('consignment.items must be a list');
  if (raw.items.length > MAX_SALE_ITEMS) throw new InvoicePayloadError(`at most ${MAX_SALE_ITEMS} consignment items on one invoice`);
  const items = raw.items.map((it, i) => {
    if (!isPlain(it)) throw new InvoicePayloadError(`consignment item ${i + 1} must be an object`);
    for (const k of Object.keys(it)) {
      if (!['consignmentId', 'salePrice', 'taxScheme', 'acknowledgeShortfall', 'acknowledgeVatShortfall'].includes(k)) {
        throw new InvoicePayloadError(`unknown field in consignment item ${i + 1}: ${k}`);
      }
    }
    if (typeof it.consignmentId !== 'string' || !it.consignmentId.trim()) throw new InvoicePayloadError(`consignment item ${i + 1}: consignmentId is required`);
    if (typeof it.salePrice !== 'number' || !Number.isFinite(it.salePrice) || !(it.salePrice > 0)) {
      throw new InvoicePayloadError(`consignment item ${i + 1}: salePrice must be a positive number`);
    }
    if (it.taxScheme !== 'MARGIN' && it.taxScheme !== 'VAT_10' && it.taxScheme !== 'ZERO') {
      throw new InvoicePayloadError(`consignment item ${i + 1}: taxScheme must be MARGIN, VAT_10 or ZERO`);
    }
    for (const k of ['acknowledgeShortfall', 'acknowledgeVatShortfall'] as const) {
      if (it[k] !== undefined && typeof it[k] !== 'boolean') throw new InvoicePayloadError(`consignment item ${i + 1}: ${k} is yes or no`);
    }
    return {
      consignmentId: it.consignmentId, salePrice: it.salePrice, taxScheme: it.taxScheme as 'MARGIN' | 'VAT_10' | 'ZERO',
      ...(it.acknowledgeShortfall === true ? { acknowledgeShortfall: true } : {}),
      ...(it.acknowledgeVatShortfall === true ? { acknowledgeVatShortfall: true } : {}),
    };
  });
  const map = <T>(v: unknown, name: string, ok: (x: unknown) => boolean, what: string): Record<string, T> => {
    if (v === undefined) return {};
    if (!isPlain(v)) throw new InvoicePayloadError(`consignment.${name} must be an object`);
    for (const [k, x] of Object.entries(v)) if (!k || !ok(x)) throw new InvoicePayloadError(`consignment.${name}: ${what}`);
    return { ...(v as Record<string, T>) };
  };
  const vat = (x: unknown): boolean => x === 'ZERO' || x === 'VAT_10';
  const out: MixedInvoiceCorrection = {
    items,
    consignmentRevisions: map<number>(raw.consignmentRevisions, 'consignmentRevisions', isRev, 'each revision is a whole number'),
    purchaseRevisions: map<number>(raw.purchaseRevisions, 'purchaseRevisions', isRev, 'each revision is a whole number'),
  };
  const pts = map<'ZERO' | 'VAT_10'>(raw.purchaseTaxSchemes, 'purchaseTaxSchemes', vat, 'ZERO or VAT_10');
  const cts = map<'ZERO' | 'VAT_10'>(raw.consignorTaxSchemes, 'consignorTaxSchemes', vat, 'ZERO or VAT_10');
  const ov = map<'credit' | 'refund'>(raw.consignorOverpay, 'consignorOverpay', (x) => x === 'credit' || x === 'refund', "'credit' or 'refund'");
  if (Object.keys(pts).length) out.purchaseTaxSchemes = pts;
  if (Object.keys(cts).length) out.consignorTaxSchemes = cts;
  if (Object.keys(ov).length) out.consignorOverpay = ov;
  const lo = map<'credit' | 'refund'>(raw.lossOverpay, 'lossOverpay', (x) => x === 'credit' || x === 'refund', "'credit' or 'refund'");
  if (Object.keys(lo).length) out.lossOverpay = lo;
  // v0.8.125 — Alt-Verlust in den Einkauf umstellen: eine Liste von Kommissionskennungen (eindeutig, nicht leer).
  if (raw.migrateConsignorLoss !== undefined) {
    const m = raw.migrateConsignorLoss;
    if (!Array.isArray(m) || m.length > MAX_SALE_ITEMS || m.some((x) => typeof x !== 'string' || !x.trim()) || new Set(m).size !== m.length) {
      throw new InvoicePayloadError('consignment.migrateConsignorLoss must be a list of distinct consignment ids');
    }
    if (m.length) out.migrateConsignorLoss = [...(m as string[])];
  }
  return out;
}

export function parseInvoiceUpdate(raw: unknown): InvoiceUpdateRequest {
  if (!isPlain(raw)) throw new InvoicePayloadError('payload must be an object');
  const { id, expectedRevision, reason, confirmCustomerChange, overpayChoice, refundNow, consignment, ...rest } = raw as {
    id?: unknown; expectedRevision?: unknown; reason?: unknown; confirmCustomerChange?: unknown;
    overpayChoice?: unknown; refundNow?: unknown; consignment?: unknown;
  };
  if (typeof id !== 'string' || !id.trim()) throw new InvoicePayloadError('id is required');
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
    // Fail-closed: ohne die gesehene Fassung gibt es keine Aussage darüber, WORAUF sich diese
    // Änderung bezieht — und damit keine Möglichkeit, eine fremde Änderung zu bemerken. Der
    // Client darf sie nicht wählen, nur die zuvor GELESENE zurückreichen.
    throw new InvoicePayloadError('expectedRevision is required — an edit must say which revision it saw');
  }
  if (typeof reason !== 'string' || !reason.trim()) {
    // Dieselbe Pflicht wie im Haus: ein stiller Edit an einer gebuchten Rechnung ist keiner.
    throw new InvoicePayloadError('an edit reason is required');
  }
  // Eine Zahlung gehört nicht in einen Änderungsauftrag — sie hat ihre eigene Operation.
  if ('deltaPayment' in rest) {
    throw new InvoicePayloadError('a payment is its own command, not a field of an edit');
  }
  // INVOICE-EDIT S3 — die Bestätigung eines Kundenwechsels gehört nur zum Ändern, nicht zum Rumpf.
  if (confirmCustomerChange !== undefined && typeof confirmCustomerChange !== 'boolean') {
    throw new InvoicePayloadError('confirmCustomerChange must be true or false');
  }
  // MIXED-INVOICE P1c — die Wahl bei einer Überzahlung und eine sofortige Auszahlung gehören nur zum Ändern.
  if (overpayChoice !== undefined && !(OVERPAY_CHOICES as readonly unknown[]).includes(overpayChoice)) {
    throw new InvoicePayloadError("overpayChoice must be 'credit' or 'refund'");
  }
  let sofort: InvoiceUpdateRequest['refundNow'];
  if (refundNow !== undefined) {
    if (!isPlain(refundNow)) throw new InvoicePayloadError('refundNow must be an object');
    for (const k of Object.keys(refundNow)) {
      if (k !== 'method' && k !== 'paidDate') throw new InvoicePayloadError(`unknown field in refundNow: ${k}`);
    }
    if (typeof refundNow.method !== 'string' || !(REFUND_PAYOUT_METHODS as readonly string[]).includes(refundNow.method)) {
      throw new InvoicePayloadError('refundNow.method must be cash, bank or benefit');
    }
    if (refundNow.paidDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(refundNow.paidDate))) {
      throw new InvoicePayloadError('refundNow.paidDate must look like YYYY-MM-DD');
    }
    sofort = { method: refundNow.method, ...(refundNow.paidDate !== undefined ? { paidDate: String(refundNow.paidDate) } : {}) };
  }
  // MIXED-INVOICE P4 — der Kommissionsteil (nur mit ihm sind die Zeilen allein die eigenen; eine leere Liste ist dann erlaubt).
  const kommission = consignment !== undefined ? parseConsignmentCorrection(consignment) : undefined;
  // Alles Übrige ist derselbe Rumpf wie beim Anlegen — inklusive seiner Verbotsliste.
  const body = parseInvoicePayload(rest, { allowNoLines: !!kommission });
  return {
    id, expectedRevision, reason: reason.trim(), confirmCustomerChange: confirmCustomerChange === true, body,
    ...(overpayChoice !== undefined ? { overpayChoice: overpayChoice as OverpayChoice } : {}),
    ...(sofort ? { refundNow: sofort } : {}),
    ...(kommission ? { consignment: kommission } : {}),
  };
}

/**
 * Die Urteile, die `editInvoice` wirklich fällt — als LISTE, nicht als „alles, was nach einem
 * Geschäftsfehler aussieht". Ein Tippfehler im Code darf niemals als endgültiges fachliches Nein
 * eingefroren werden; er ist eine Störung, und die Kennung bleibt frei.
 */
const EDIT_VERDICTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Cannot edit a cancelled invoice\.$/, 'INVOICE_CANCELLED'],
  [/^Invoice must have at least one line\.$/, 'INVOICE_NEEDS_A_LINE'],
  [/^An edit reason is required\.$/, 'EDIT_REASON_REQUIRED'],
  // STOCK-LOT-INTEGRITY — eine aus Agentenverkäufen umgewandelte Rechnung wird über „Undo conversion" geändert.
  [/^This invoice was converted from agent sales\. Undo the conversion to change it\.$/, 'INVOICE_FROM_AGENT_SALES'],
  [/store credit .* has already been used/i, 'EDIT_CREDIT_ALREADY_USED'],
  // MIXED-INVOICE P1c — auf den Rückzahlungsanspruch dieser Rechnung ist schon Geld ausgezahlt.
  [/^A refund from this invoice's overpayment has already been paid out/, 'EDIT_REFUND_ALREADY_PAID'],
  [/^Cannot edit: this would shrink an existing overpayment store credit/, 'EDIT_WOULD_SHRINK_CREDIT'],
  [/^Cannot edit: the overpayment store credit from a payment has already been used/, 'EDIT_CREDIT_ALREADY_USED'],
];

/**
 * Neins, die ihre Kennung selbst tragen (`err.code`) — als LISTE, damit nur diese eingefroren werden.
 * INVOICE-EDIT S2: die gezielten Retouren-Grenzen; STOCK-LOT-INTEGRITY: Altzeilen ohne Nachweis.
 */
const EDIT_CODE_VERDICTS: ReadonlySet<string> = new Set([
  EDIT_LINE_HAS_RETURN, EDIT_BELOW_RETURNED_QTY, EDIT_RETURNED_LINE_PRICE_LOCKED, EDIT_BELOW_CREDIT_NOTES,
  EDIT_LINE_ID_INVALID, EDIT_AMBIGUOUS_RETURNED_LINE, EDIT_RETURNED_LINE_LOT_UNKNOWN, EDIT_KEPT_LINE_LOT_SHORT,
  LEGACY_STOCK_LINES,
  // INVOICE-EDIT S3 — Kundenwechsel: Bestätigung fehlt, Guthaben/Retoure/Auftrag, unbekannter Kunde.
  ...CUSTOMER_CHANGE_VERDICTS,
  // VAT-PERIOD-LOCK — die Änderung träfe ein eingereichtes (oder bezahltes) VAT-Quartal.
  VAT_PERIOD_FILED,
  // CONSIGNMENT-INTEGRITY — keine Kommissionsware als neue Zeile; die Verkaufsrechnung einer Kommission bleibt, wie sie ist.
  CONSIGNMENT_SELL_VIA_CONSIGNMENT, CONSIGNMENT_INVOICE_LOCKED,
  // MIXED-INVOICE P1a — die Hausfolge selbst: fremde Filiale, veraltete Fassung.
  'INVOICE_NOT_FOUND', 'INVOICE_CHANGED',
  // MIXED-INVOICE P1b (O1) — eine Korrektur, die vor dem Eröffnungsstichtag buchen würde.
  CORRECTION_BEFORE_OPENING_CUTOFF,
  // MIXED-INVOICE P1c — Zeilenteilung bei Teilretoure; Pflichtwahl und Auszahlung einer Kundenüberzahlung.
  EDIT_SPLIT_INVALID, ...INVOICE_REFUND_VERDICTS,
]);

function asEditVerdict(err: unknown): CommandRejected | null {
  // Zuerst die beiden Urteile, die schon der Anlegeweg kennt (Bestand, Ware beim Vertreter).
  const shared = asDomainVerdict(err);
  if (shared) return shared;
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && EDIT_CODE_VERDICTS.has(code)) return new CommandRejected(code, msg);
  for (const [pattern, code] of EDIT_VERDICTS) {
    if (pattern.test(msg)) return new CommandRejected(code, msg);
  }
  return null;
}

export type InvoiceLifecycleResult = {
  invoiceId: string;
  invoiceNumber: string;
  status: string;
  grossAmount: number;
  paidAmount: number;
  openAmount: number;
  /** Die neue Fassung — der nächste Änderungsauftrag muss sie nennen. */
  revision: number;
  /** Nur zur Anzeige. Als Fassung taugt der Zeitstempel nicht (Millisekunden-Kollisionen). */
  updatedAt: string;
  /** Nur bei einer Zahlung gesetzt. */
  paymentId?: string;
};

function stateOf(id: string): InvoiceLifecycleResult {
  const r = query(
    'SELECT id, invoice_number, status, gross_amount, paid_amount, revision, updated_at FROM invoices WHERE id = ?',
    [id],
  )[0];
  const gross = Number(r?.gross_amount ?? 0);
  const paid = Number(r?.paid_amount ?? 0);
  return {
    invoiceId: id,
    invoiceNumber: String(r?.invoice_number ?? ''),
    status: String(r?.status ?? ''),
    grossAmount: gross,
    paidAmount: paid,
    // Was offen ist, rechnet der Primary — genau wie im Lesebefehl.
    openAmount: Math.max(0, gross - paid),
    revision: Number(r?.revision ?? 0),
    updatedAt: String(r?.updated_at ?? ''),
  };
}

export function invoiceLifecycleDeps(): EngineDeps {
  return {
    db: getDatabase() as never,
    begin: beginLedgerTransaction,
    commit: commitLedgerTransaction,
    rollback: rollbackLedgerTransaction,
    durableSave: saveDatabaseDurably,
    now: () => new Date().toISOString(),
  };
}

export function runInvoiceUpdate(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseInvoiceUpdate(raw);
  return runRemoteCommand(deps, identity, () => {
    // MIXED-INVOICE P1a — nur eine Rechnung der Filiale des geprüften Absenders.
    const live = query('SELECT id, revision FROM invoices WHERE id = ? AND branch_id = ?', [req.id, identity.branchId])[0];
    if (!live) throw new CommandRejected('INVOICE_NOT_FOUND', 'no such invoice');
    // Der Vergleich läuft INNERHALB der Transaktion. Zwischen Lesen und Schreiben kann hier nichts
    // mehr dazwischenkommen: die eine Schreibreihenfolge hält den Platz — und die Fassung steigt
    // durch einen Trigger, also unteilbar mit der Wirkung, die sie beschreibt.
    if (Number(live.revision ?? 0) !== req.expectedRevision) {
      // Ein Urteil über GENAU DIESE Anfrage: sie beschreibt einen Stand, den es nicht mehr gibt,
      // und sie wird nie wieder gültig. Der Mensch muss neu lesen und neu entscheiden — mit einer
      // neuen Auftragskennung.
      throw new CommandRejected(
        'INVOICE_CHANGED',
        `this invoice changed since you opened it (you saw ${req.expectedRevision}, it is now ${Number(live.revision ?? 0)})`,
      );
    }

    // Die Zeilen entstehen mit den Werten des HAUSES: Steuerschema aus dem Produkt, Einstandskosten
    // aus dem gewählten Los, Los aufgelöst und ausdrücklich mitgegeben.
    //
    // Beim ÄNDERN gibt es dabei eine Besonderheit, die erst der Test gezeigt hat: die Lose dieser
    // Rechnung sind gerade VERBRAUCHT — von ihr selbst. Fragte man wie beim Anlegen nur nach
    // offenen Losen, wäre das letzte Stück eines Artikels nicht mehr editierbar („nicht auf
    // Lager"), obwohl es genau auf dieser Rechnung liegt. `editInvoice` legt es zuerst zurück und
    // nimmt es dann neu — deshalb zählt für eine Zeile, die auf DEMSELBEN Artikel bleibt, das Los,
    // das diese Rechnung schon hält. Genau das reicht auch das Formular des Primary mit.
    //
    // Es ist keine zweite Zuteilungsregel: WELCHES Los, sagt hier die Rechnung selbst; OB es
    // reicht, entscheidet weiterhin die Domäne beim Verbrauchen.
    // INVOICE-EDIT S2 — ALLE Lose, die diese Rechnung hält, zählen mit (nicht nur das erste je
    // Artikel): steht derselbe Artikel auf zwei Losen, schickt die Maske für jede Zeile ihr eigenes.
    const held = new Map<string, string>();
    const heldLots = new Set<string>();
    for (const l of query(
      'SELECT product_id, lot_id FROM invoice_lines WHERE invoice_id = ? ORDER BY position ASC', [req.id],
    ) as Array<{ product_id?: unknown; lot_id?: unknown }>) {
      const pid = String(l.product_id ?? '');
      const lot = String(l.lot_id ?? '');
      if (lot) heldLots.add(lot);
      if (pid && lot && !held.has(pid)) held.set(pid, lot);
    }
    const lines = req.body.lines.length === 0 ? [] : buildInvoiceLines(req.body.lines.map((l) => (
      l.lotId || !held.has(l.productId) ? l : { ...l, lotId: held.get(l.productId)! }
    )), { alsoConsumable: [...heldLots] });
    if (req.consignment) {
      // MIXED-INVOICE P4 — die Korrektur einer Rechnung mit Kommissionszeilen: DIESELBE Hausfolge wie am Primary (Rolle des
      // geprüften Absenders, Fassungen jeder Kommission und jedes Einkaufs, Einlieferer-Seite in dieser Transaktion).
      try {
        correctMixedInvoiceInHouse({
          invoiceId: req.id, expectedRevision: req.expectedRevision, reason: req.reason, ownLines: lines,
          customerId: req.body.customerId, notes: req.body.notes, issuedAt: req.body.issuedDate, staffId: req.body.staffId,
          ...(req.confirmCustomerChange ? { confirmCustomerChange: true } : {}),
          ...(req.overpayChoice ? { overpayChoice: req.overpayChoice } : {}),
          ...(req.refundNow ? { refundNow: req.refundNow } : {}),
          consignment: req.consignment,
        }, identity.branchId, { userId: identity.userId, role: (identity as CommandIdentity & { role?: string }).role });
      } catch (err) {
        if (err instanceof ConsignmentActionRejected || err instanceof InvoiceActionRejected) throw new CommandRejected(err.code, err.message);
        const verdict = asEditVerdict(err);
        if (verdict) throw verdict;
        throw err;
      }
      return stateOf(req.id) as unknown as Record<string, unknown>;
    }
    // MIXED-INVOICE E7 (Owner A) — eine ältere Maske ändert die Steuerart einer Kommissionszeile über den gewöhnlichen Weg:
    // macht VAT 10 % das LATAIF-Ergebnis negativ, bucht das Haus ohne die Bestätigung nichts (sie gibt es nur in der Korrektur).
    const e7 = plainEditVatShortfall(req.id, identity.branchId, lines);
    if (e7) throw new CommandRejected(VAT_SHORTFALL_UNCONFIRMED, e7);
    try {
      useInvoiceStore.getState().editInvoice(req.id, {
        lines,
        customerId: req.body.customerId,
        notes: req.body.notes,
        issuedAt: req.body.issuedDate,
        staffId: req.body.staffId,
        reason: req.reason,
        confirmCustomerChange: req.confirmCustomerChange,
        ...(req.overpayChoice ? { overpayChoice: req.overpayChoice } : {}),
        ...(req.refundNow ? { refundNow: req.refundNow } : {}),
      });
    } catch (err) {
      const verdict = asEditVerdict(err);
      if (verdict) throw verdict;
      throw err;
    }
    return stateOf(req.id) as unknown as Record<string, unknown>;
  });
}

// ── Zahlung ───────────────────────────────────────────────────────────────

export interface PaymentRequest {
  invoiceId: string;
  amount: number;
  method: typeof METHODS[number];
  notes?: string;
  cardBrand?: typeof CARD_BRANDS[number];
  /** R6E — die Wahl aus „Final Number Type"; wirkt nur auf der Zahlung, die die Rechnung schließt. */
  specialMarkOnFinal?: boolean;
  /** v0.8.88 — der Tag, an dem das Geld kam (JJJJ-MM-TT); den Zeitstempel daraus macht der Primary. */
  paidDate?: string;
}

/**
 * R6E — was eine Zahlung NIE mitbringt: die Nummer, die Marke, den Stand, den Status, den Schlüssel.
 * Namentlich, damit die Antwort sagt, WER das entscheidet.
 */
const PAYMENT_FORBIDDEN = [
  'id', 'paymentId', 'branchId', 'tenantId', 'userId', 'createdBy', 'createdAt', 'receivedAt', 'revision',
  'status', 'invoiceNumber', 'specialMark', 'paidAmount', 'openAmount', 'grossAmount',
  'ledger', 'account', 'debit', 'credit',
];

/**
 * Was ein Mensch am Zahlungsdialog eingibt — und nichts sonst. Ausdrücklich NICHT dabei: der
 * Zahlungsschlüssel (den vergibt der Primary), der neue Stand, der Status und die Belegnummer.
 *
 * R6E — `specialMarkOnFinal` ist jetzt dabei, als reine WAHL (ja/nein) aus dem Dialog „Final Number
 * Type", den die Maske genau dann zeigt, wenn diese Zahlung die Rechnung schließt. Die Nummer selbst
 * zieht der Primary aus seinem Zähler (SINV/SRINV bzw. INV/RINV); ein Client nennt sie nie. Auf einer
 * Zahlung, die NICHT schließt, bleibt die Wahl ohne Wirkung — dieselbe Semantik wie am Primary.
 */
export function parsePaymentPayload(raw: unknown): PaymentRequest {
  if (!isPlain(raw)) throw new InvoicePayloadError('payload must be an object');
  const allowed = new Set(['invoiceId', 'amount', 'method', 'notes', 'cardBrand', 'specialMarkOnFinal', 'paidDate']);
  for (const k of Object.keys(raw)) {
    if (PAYMENT_FORBIDDEN.includes(k)) throw new InvoicePayloadError(`the primary decides ${k}, not the client`);
    if (!allowed.has(k)) throw new InvoicePayloadError(`unknown field: ${k}`);
  }
  if (raw.specialMarkOnFinal !== undefined && typeof raw.specialMarkOnFinal !== 'boolean') {
    throw new InvoicePayloadError('specialMarkOnFinal must be true or false');
  }
  const invoiceId = raw.invoiceId;
  if (typeof invoiceId !== 'string' || !invoiceId.trim()) throw new InvoicePayloadError('invoiceId is required');
  const amount = raw.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    throw new InvoicePayloadError('amount must be a positive number');
  }
  const method = String(raw.method ?? '');
  if (!(METHODS as readonly string[]).includes(method)) {
    throw new InvoicePayloadError(`unknown payment method: ${method || '(none)'}`);
  }
  if (raw.notes !== undefined && typeof raw.notes !== 'string') throw new InvoicePayloadError('notes must be a string');
  if (raw.cardBrand !== undefined && !(CARD_BRANDS as readonly string[]).includes(String(raw.cardBrand))) {
    throw new InvoicePayloadError('unknown card brand');
  }
  if (raw.paidDate !== undefined) {
    const issue = businessDateIssue(raw.paidDate, 'Payment date');
    if (issue || typeof raw.paidDate !== 'string' || raw.paidDate === '') throw new InvoicePayloadError(issue || 'Payment date is not a valid date');
  }
  return {
    invoiceId,
    amount,
    method: method as PaymentRequest['method'],
    notes: raw.notes as string | undefined,
    cardBrand: raw.cardBrand as PaymentRequest['cardBrand'],
    ...(typeof raw.specialMarkOnFinal === 'boolean' ? { specialMarkOnFinal: raw.specialMarkOnFinal } : {}),
    ...(typeof raw.paidDate === 'string' ? { paidDate: raw.paidDate } : {}),
  };
}

/**
 * CUSTOMER ACCOUNT B1 — „Settle Balance" von PC2: dieselbe Zahlungs-Operation mit der Zahlart 'debt_offset' und dem
 * Darlehen, mit dem verrechnet wird. Keine eigene Operation, keine eigene Buchung: der Primary prüft (Filiale, Kunde,
 * offene Beträge, gesehene Fassungen, Tag) und bucht über `createDebtOffsetInHouse` — dieselbe Hausfolge wie an der Maske.
 * Weder Schlüssel noch Nummer, Status, Konto oder Kunde kommen vom Client.
 */
export function parseDebtOffsetPayload(raw: Record<string, unknown>): DebtOffsetInput {
  const allowed = new Set(['invoiceId', 'amount', 'method', 'debtId', 'specialMarkOnFinal', 'paidDate', 'expectedInvoiceRevision', 'expectedDebtRevision']);
  for (const k of Object.keys(raw)) {
    if (PAYMENT_FORBIDDEN.includes(k) || k === 'customerId' || k === 'offsetNumber') throw new InvoicePayloadError(`the primary decides ${k}, not the client`);
    if (!allowed.has(k)) throw new InvoicePayloadError(`unknown field: ${k}`);
  }
  if (raw.method !== DEBT_OFFSET_METHOD) throw new InvoicePayloadError('method must be debt_offset');
  const invoiceId = raw.invoiceId;
  if (typeof invoiceId !== 'string' || !invoiceId.trim()) throw new InvoicePayloadError('invoiceId is required');
  const debtId = raw.debtId;
  if (typeof debtId !== 'string' || !debtId.trim()) throw new InvoicePayloadError('debtId is required');
  const amount = raw.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) throw new InvoicePayloadError('amount must be a positive number');
  if (raw.specialMarkOnFinal !== undefined && typeof raw.specialMarkOnFinal !== 'boolean') {
    throw new InvoicePayloadError('specialMarkOnFinal must be true or false');
  }
  if (raw.paidDate !== undefined) {
    const issue = businessDateIssue(raw.paidDate, 'Offset date');
    if (issue || typeof raw.paidDate !== 'string' || raw.paidDate === '') throw new InvoicePayloadError(issue || 'Offset date is not a valid date');
  }
  for (const k of ['expectedInvoiceRevision', 'expectedDebtRevision'] as const) {
    const v = raw[k];
    if (v !== undefined && !(typeof v === 'number' && Number.isInteger(v) && v >= 0)) throw new InvoicePayloadError(`${k} must be a whole number`);
  }
  return {
    invoiceId, debtId, amount,
    ...(typeof raw.paidDate === 'string' ? { offsetDate: raw.paidDate } : {}),
    ...(typeof raw.specialMarkOnFinal === 'boolean' ? { specialMarkOnFinal: raw.specialMarkOnFinal } : {}),
    ...(typeof raw.expectedInvoiceRevision === 'number' ? { expectedInvoiceRevision: raw.expectedInvoiceRevision } : {}),
    ...(typeof raw.expectedDebtRevision === 'number' ? { expectedDebtRevision: raw.expectedDebtRevision } : {}),
  };
}

function runDebtOffset(deps: EngineDeps, identity: CommandIdentity, raw: Record<string, unknown>): Promise<CommandOutcome> {
  const req = parseDebtOffsetPayload(raw);
  return runRemoteCommand(deps, identity, () => {
    try {
      const r = createDebtOffsetInHouse(req, { branchId: identity.branchId, userId: identity.userId });
      return { ...r } as unknown as Record<string, unknown>;
    } catch (err) {
      if (err instanceof InvoiceActionRejected) throw new CommandRejected(err.code, err.message);
      const verdict = asEditVerdict(err);
      if (verdict) throw verdict;
      throw err;
    }
  });
}

export function runInvoicePayment(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  if (isPlain(raw) && raw.method === DEBT_OFFSET_METHOD) return runDebtOffset(deps, identity, raw);
  const req = parsePaymentPayload(raw);
  return runRemoteCommand(deps, identity, () => {
    try {
      // R6E — DIESELBE Hausfolge wie „Record Payment" / „Final Number Type" am Primary: die
      // Rechnung in der Filiale des Auftrags, frisch geladen; Aufteilung bei Überzahlung,
      // Statuswechsel, bei Vollzahlung die Endnummer aus dem gewählten Zähler; eine gescheiterte
      // Nebenbuchung (Kartengebühr) nimmt alles zurück.
      const r = recordInvoicePaymentInHouse({
        invoiceId: req.invoiceId, amount: req.amount, method: req.method, notes: req.notes,
        cardBrand: req.cardBrand, specialMarkOnFinal: req.specialMarkOnFinal, paidDate: req.paidDate,
      }, identity.branchId);
      return { ...r } as unknown as Record<string, unknown>;
    } catch (err) {
      if (err instanceof InvoiceActionRejected) throw new CommandRejected(err.code, err.message);
      const verdict = asEditVerdict(err);
      if (verdict) throw verdict;
      throw err;
    }
  });
}

// ── Die Anmeldung ─────────────────────────────────────────────────────────

async function execute(
  run: (deps: EngineDeps, identity: CommandIdentity, raw: unknown) => Promise<CommandOutcome>,
  op: string,
  payload: unknown,
  actor?: CommandActor,
): Promise<InvoiceLifecycleResult & { replayed: boolean }> {
  if (!actor) throw new Error(`${op} needs an authenticated identity`);
  const body = (payload as { input?: unknown } | null)?.input ?? payload;
  let outcome: CommandOutcome;
  try {
    outcome = await run(invoiceLifecycleDeps(), { ...actor, op }, body);
  } catch (err) {
    // Ein unbrauchbarer Rumpf ist eine Antwort, keine Störung.
    if (err instanceof InvoicePayloadError) throw new BusinessError(err.code, err.message);
    throw err;
  }
  if (outcome.kind === 'rejected') {
    // NUR ein eingefrorenes Urteil ist ein fachliches Nein. Ein nicht eingefrorenes heißt: der
    // Vorgang wurde nie bewertet — und als „abgelehnt" gemeldet würde er den Versuch beenden,
    // obwohl nichts geschehen ist.
    if (!outcome.frozen) throw new CommandNotEvaluated(outcome.code, outcome.message);
    throw new BusinessError(outcome.code, outcome.message);
  }
  return { ...(outcome.value as unknown as InvoiceLifecycleResult), replayed: outcome.replayed };
}

registerCommand(OP_INVOICES_UPDATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runInvoiceUpdate, OP_INVOICES_UPDATE, payload, actor),
});

registerCommand(OP_INVOICES_RECORD_PAYMENT, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runInvoicePayment, OP_INVOICES_RECORD_PAYMENT, payload, actor),
});

// ── Owner 19.11.2026 — „Correct final invoice date" vom zweiten Rechner (nur ADMIN) ───────────────────────────
//
// DIESELBE Hausfolge wie am Primary (`correctFinalInvoiceDateInHouse`): Prüfung (Recht, Grund, Fassung, Endrechnung,
// abschließende Zahlung, Stichtag, eingereichte Quartale, Jahr der Endnummer) und Speicherung am Primary, in der
// Transaktion des Auftrags. Rumpf nur {invoiceId, newDate, reason, expectedRevision}; was umdatiert wird, entscheidet das Haus.

export const OP_INVOICES_CORRECT_FINAL_DATE = FINAL_DATE_OP_NAME;

export interface FinalDateRequest { invoiceId: string; newDate: string; reason: string; expectedRevision: number }

export function parseFinalDateCorrection(raw: unknown): FinalDateRequest {
  if (!isPlain(raw)) throw new InvoicePayloadError('payload must be an object');
  for (const k of Object.keys(raw)) {
    if (!['invoiceId', 'newDate', 'reason', 'expectedRevision'].includes(k)) throw new InvoicePayloadError(`unknown field: ${k}`);
  }
  if (typeof raw.invoiceId !== 'string' || !raw.invoiceId.trim()) throw new InvoicePayloadError('invoiceId is required');
  if (typeof raw.newDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.newDate)) throw new InvoicePayloadError('newDate must look like YYYY-MM-DD');
  if (typeof raw.reason !== 'string') throw new InvoicePayloadError('reason is required');
  if (!isRev(raw.expectedRevision)) throw new InvoicePayloadError('expectedRevision is required');
  return { invoiceId: raw.invoiceId.trim(), newDate: raw.newDate, reason: raw.reason, expectedRevision: raw.expectedRevision };
}

export function runFinalDateCorrection(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseFinalDateCorrection(raw);
  return runRemoteCommand(deps, identity, () => {
    try {
      const r = correctFinalInvoiceDateInHouse(
        { invoiceId: req.invoiceId, newDate: req.newDate, reason: req.reason, expectedRevision: req.expectedRevision },
        { branchId: identity.branchId, userId: identity.userId, now: deps.now(), role: (identity as CommandIdentity & { role?: string }).role },
      );
      return { ...stateOf(req.invoiceId), ...r } as unknown as Record<string, unknown>;
    } catch (err) {
      if (err instanceof InvoiceActionRejected) throw new CommandRejected(err.code, err.message);
      throw err;
    }
  });
}

registerCommand(OP_INVOICES_CORRECT_FINAL_DATE, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runFinalDateCorrection, OP_INVOICES_CORRECT_FINAL_DATE, payload, actor),
});

// ── Owner 10.12.2026 — „Correct VAT" vom zweiten Rechner (nur ADMIN) ─────────────────────────────────────────────
//
// DIESELBE Hausfolge wie am Primary (`correctInvoiceVatInHouse`): Recht, Grund, Fassung, Sperren (Rückgabe/Gutschrift,
// Storno, Agentenanteil, Stichtag, eingereichte Quartale), Neuberechnung und Gegen-/Neubuchung am Primary, in der
// Transaktion des Auftrags. Rumpf nur {invoiceId, lines:[{lineId, taxScheme}], reason, expectedRevision}.

export const OP_INVOICES_CORRECT_VAT = VAT_FIX_OP_NAME;

export interface VatFixRequest { invoiceId: string; lines: VatFixLine[]; reason: string; expectedRevision: number }

export function parseVatCorrection(raw: unknown): VatFixRequest {
  if (!isPlain(raw)) throw new InvoicePayloadError('payload must be an object');
  for (const k of Object.keys(raw)) {
    if (!['invoiceId', 'lines', 'reason', 'expectedRevision'].includes(k)) throw new InvoicePayloadError(`unknown field: ${k}`);
  }
  if (typeof raw.invoiceId !== 'string' || !raw.invoiceId.trim()) throw new InvoicePayloadError('invoiceId is required');
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) throw new InvoicePayloadError('lines must be a non-empty list');
  const lines = raw.lines.map((l, i) => {
    if (!isPlain(l)) throw new InvoicePayloadError(`line ${i + 1} must be an object`);
    for (const k of Object.keys(l)) if (!['lineId', 'taxScheme'].includes(k)) throw new InvoicePayloadError(`line ${i + 1}: unknown field: ${k}`);
    if (typeof l.lineId !== 'string' || !l.lineId.trim()) throw new InvoicePayloadError(`line ${i + 1}: lineId is required`);
    if (!(VAT_SCHEMES as readonly unknown[]).includes(l.taxScheme)) throw new InvoicePayloadError(`line ${i + 1}: taxScheme must be ZERO, MARGIN or VAT_10`);
    return { lineId: l.lineId.trim(), taxScheme: l.taxScheme as VatFixLine['taxScheme'] };
  });
  if (typeof raw.reason !== 'string') throw new InvoicePayloadError('reason is required');
  if (!isRev(raw.expectedRevision)) throw new InvoicePayloadError('expectedRevision is required');
  return { invoiceId: raw.invoiceId.trim(), lines, reason: raw.reason, expectedRevision: raw.expectedRevision };
}

export function runVatCorrection(deps: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseVatCorrection(raw);
  return runRemoteCommand(deps, identity, () => {
    try {
      const r = correctInvoiceVatInHouse(
        { invoiceId: req.invoiceId, lines: req.lines, reason: req.reason, expectedRevision: req.expectedRevision },
        { branchId: identity.branchId, userId: identity.userId, now: deps.now(), role: (identity as CommandIdentity & { role?: string }).role },
      );
      return { ...stateOf(req.invoiceId), ...r } as unknown as Record<string, unknown>;
    } catch (err) {
      if (err instanceof InvoiceActionRejected) throw new CommandRejected(err.code, err.message);
      throw err;
    }
  });
}

registerCommand(OP_INVOICES_CORRECT_VAT, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runVatCorrection, OP_INVOICES_CORRECT_VAT, payload, actor),
});
