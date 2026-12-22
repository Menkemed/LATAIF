// ════════════════════════════════════════════════════════════════════════════
// CENTRAL-UI-PARITY R5D — der Agenten-Transfer am Haus: dieselben Regeln, EINE Klammer.
//
// Die drei Handlungen schrieben am Primary ohne gemeinsame Klammer: das Anlegen legt ggf. den
// Agenten zum Kunden an, setzt das Stück auf `with_agent` und schreibt den Transfer — drei
// Schreibvorgänge. „Auto-create from agent" legte erst den Kunden an und wandelte DANACH um;
// scheiterte die Umwandlung, blieb der Kunde stehen. Jetzt:
//
//   • `…InHouse` — die EINE Folge (Prüfen, ggf. Kunde, Hausfunktion), die der Fernbefehl innerhalb
//     seiner Transaktion ruft;
//   • `…OnPrimary` — dieselbe Folge für die Maske des Primary, exklusiv in derselben Warteschlange,
//     in EINER Transaktion, erst danach durabel.
//
// Die Regeln selbst stehen in `transfer-rules`; hier wohnen nur die Anschlüsse ans Haus.
// ════════════════════════════════════════════════════════════════════════════
import { query, currentBranchId } from '@/core/db/helpers';
import { saveDatabaseDurably } from '@/core/db/database';
import {
  activeSourceDates, beginLedgerTransaction, commitLedgerTransaction, hasLedgerEntries, postAgentTransferSold, reverseSource,
  rollbackLedgerTransaction, watchLedgerPosts,
} from '@/core/ledger/posting';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { computeAgentTransferSale, DEFAULT_AGENT_SPLIT_PCT } from '@/core/agent/economics';
import { businessTimestamp } from '@/core/utils/business-date';
import { correctionDateIssue } from '@/core/ledger/correction-dates';
import { runExclusive } from '@/core/bridge/command-scheduler';
import { runOnPrimary } from '@/core/data/primary-action';
import { isClientMode } from '@/core/bridge/client-mode';
import { watchSyncTracks } from '@/core/sync/sync-service';
import { planUnpaidInvoiceDateMove, moveUnpaidInvoiceDate, type InvoiceDatePlan } from '@/core/invoices/invoice-date-move';
import { assertNoActiveOffsetAgainst, moveShareToDate, shareMovements, shareStateOfTransfer } from '@/core/agents/agent-share';
import { useAgentStore, saleDayIso, type TransferConvertUndone } from '@/stores/agentStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useProductStore } from '@/stores/productStore';
import type { AgentTransfer } from '@/core/models/types';
import { belongsToConsignment } from '@/core/consignment/consignment-sale-link';
import { transferItemLabel } from '@/core/agents/transfer-item-label';
import {
  TransferActionRejected, assertTransferTaxSchemes, type TransferTaxScheme, type TransferTaxSchemes, agentAutoCustomer, normalizeTransferBatch, normalizeTransferCreate, planTransferCreate, transferConvertBlocker,
  transferCorrectionReason, transferEditBlocker, transferRemovePlan,
  type TransferBatchForm, type TransferBillTo, type TransferCollectionChoice, type TransferCreateForm, type TransferEditPatch, type TransferHousePort,
} from './transfer-rules';

/** Die Nachschlagestellen des Hauses — immer in der Filiale, deren Bücher dieser Rechner führt. */
export function houseTransferPort(branchId: string): TransferHousePort {
  return {
    customerExists: (id) => !!query(
      "SELECT id FROM customers WHERE id = ? AND branch_id = ? AND id NOT LIKE 'sys-%'", [id, branchId],
    )[0],
    consignmentOwned: (id) => belongsToConsignment(id),
    productStock: (id) => {
      // BULK METAL V1 — kein Bulk an Agenten (nicht V1): der Systemartikel gilt hier als nicht vorhanden.
      const r = query("SELECT stock_status FROM products WHERE id = ? AND branch_id = ? AND id NOT LIKE 'bulk-%'", [id, branchId])[0];
      return r ? String(r.stock_status ?? '') : undefined;
    },
    productOut: (id) => !!query(
      "SELECT id FROM agent_transfers WHERE product_id = ? AND status = 'transferred'", [id],
    )[0],
    // Die Mitarbeiterauswahl der Maske (StaffSelect) zeigt nur, wer nicht ausgeschieden ist.
    employeeExists: (id) => !!query(
      "SELECT id FROM employees WHERE id = ? AND branch_id = ? AND COALESCE(employment_status, 'active') != 'inactive'",
      [id, branchId],
    )[0],
  };
}

/**
 * Die Stores schlagen Transfer, Agent, Kunde und Artikel in ihren GELADENEN Listen nach — ohne ein
 * `load…()` davor täten sie still nichts (C3G/C3H). Also: frisch lesen, dann rufen.
 */
function frischLesen(): void {
  useAgentStore.getState().loadAgents();
  useAgentStore.getState().loadTransfers();
  useCustomerStore.getState().loadCustomers();
  useInvoiceStore.getState().loadInvoices();
  useProductStore.getState().loadProducts();
}

/** „Transfer Item": prüfen, dann die Hausfunktion (Agent finden/anlegen, Nummer, Bestand, Transfer). */
export function createTransferInHouse(form: TransferCreateForm, branchId: string): AgentTransfer {
  const input = planTransferCreate(normalizeTransferCreate(form), houseTransferPort(branchId));
  // `findOrCreateAgentForCustomer` sucht Kunde und Agent in den GELADENEN Listen — ein zurück-
  // gerollter Agent darf dort nicht mehr stehen, ein eben angelegter Kunde muss es.
  useCustomerStore.getState().loadCustomers();
  useAgentStore.getState().loadAgents();
  return useAgentStore.getState().createTransferForCustomer({
    customerId: input.customerId,
    productId: input.productId,
    ourPrice: input.ourPrice,
    returnBy: input.returnBy,
    transferredAt: input.transferredAt,
    notes: input.notes,
    staffId: input.staffId,
    settlementModel: input.settlementModel,
    excessSplitPct: input.excessSplitPct,
    deductVat: input.deductVat,
    deductCardFees: input.deductCardFees,
    collectionPlan: input.collectionPlan,
  });
}

/** Ein Stück lesbar für eine Meldung: SKU, sonst der zentrale Anzeigename, sonst die Kennung. */
function stueckName(productId: string): string {
  const p = query('SELECT sku, brand, name, category_id, attributes FROM products WHERE id = ?', [productId])[0];
  return transferItemLabel(p, productId);
}

/**
 * Owner 14.11.2026 — „New Transfer" mit mehreren Stücken: in der Transaktion des Aufrufers (`amPrimary` bzw. der
 * Fernbefehl). ZUERST jedes Stück durch dieselben Prüfungen wie der Einzeltransfer (Kunde, im Lager, keine Kommission, nicht
 * schon draußen, Mitarbeiter) — erst wenn ALLE gehen, wird geschrieben: je Stück die Hausfunktion des Einzeltransfers (eigene
 * Nummer, eigener Preis, Bestand „with agent"). Scheitert irgendetwas, rollt der Aufrufer alles zurück — kein halber Vorgang.
 */
export function createTransfersInHouse(form: TransferBatchForm, branchId: string): AgentTransfer[] {
  const inputs = normalizeTransferBatch(form);
  const port = houseTransferPort(branchId);
  inputs.forEach((input, i) => {
    try {
      planTransferCreate(input, port);
    } catch (e) {
      if (e instanceof TransferActionRejected) {
        throw new TransferActionRejected(e.code, `item ${i + 1} (${stueckName(input.productId)}): ${e.message}`);
      }
      throw e;
    }
  });
  useCustomerStore.getState().loadCustomers();
  useAgentStore.getState().loadAgents();
  return inputs.map((input) => useAgentStore.getState().createTransferForCustomer({
    customerId: input.customerId,
    productId: input.productId,
    ourPrice: input.ourPrice,
    returnBy: input.returnBy,
    transferredAt: input.transferredAt,
    notes: input.notes,
    staffId: input.staffId,
    settlementModel: input.settlementModel,
    excessSplitPct: input.excessSplitPct,
    deductVat: input.deductVat,
    deductCardFees: input.deductCardFees,
    collectionPlan: input.collectionPlan,
  }));
}

export interface TransferConversion {
  invoiceId: string;
  customerId: string;
  /** Hat „Auto-create from agent" den Kunden eben angelegt? */
  customerCreated: boolean;
}

/** Die EINE Folge beider Umwandlungen: prüfen, ggf. den Kunden anlegen, dann die Hausfunktion. */
function umwandeln(
  ids: readonly string[], billTo: TransferBillTo, branchId: string, combined: boolean, taxSchemes: TransferTaxSchemes,
  collection?: TransferCollectionChoice, invoiceDate?: string,
): TransferConversion {
  const iCollected = collection?.mode === 'CUSTOMER';
  // v0.8.122 — gewähltes Rechnungsdatum: nicht vor dem Verkaufstag (Sammelrechnung: dem LETZTEN), nicht in der Zukunft, offen.
  // Heute oder ohne Wahl: wie bisher (die Rechnung trägt den Zeitpunkt des Anlegens).
  let invoiceDay: string | undefined;
  if (invoiceDate !== undefined && invoiceDate !== '') {
    const sold = ids.map((id) => String(query('SELECT sold_at FROM agent_transfers WHERE id = ? AND branch_id = ?', [id, branchId])[0]?.sold_at ?? ''))
      .reduce((a, b) => (b > a ? b : a), '');
    const iso = saleDayIso(invoiceDate, sold, 'invoice');
    invoiceDay = iso.endsWith('T00:00:00.000Z') ? invoiceDate : undefined;
  }
  if (iCollected && combined) {
    throw new TransferActionRejected('I_COLLECTED_NOT_COMBINED',
      '"I collected from customer" is not available for a combined invoice — invoice each transfer on its own');
  }
  if (iCollected && 'autoCustomer' in billTo) {
    // Die Kundenrechnung geht an den ENDKUNDEN — „Auto-create from agent" machte den Agenten zum Rechnungsempfänger.
    throw new TransferActionRejected('I_COLLECTED_NEEDS_END_CUSTOMER', '"I collected from customer" needs the end customer — pick the client who bought the item');
  }
  if (ids.length === 0) throw new TransferActionRejected('NO_TRANSFERS_SELECTED', 'no transfers selected');
  // Owner 10.12.2026 — vollständige, ausdrückliche Steuerwahl je Transfer, VOR allem anderen (keine stille Übernahme).
  assertTransferTaxSchemes(ids, taxSchemes);
  if (new Set(ids).size !== ids.length) {
    throw new TransferActionRejected('TRANSFER_LISTED_TWICE', 'a transfer is listed twice');
  }
  // ALLE Voraussetzungen zuerst — eine halb gebaute Sammelrechnung wäre schlimmer als keine.
  const rows = ids.map((id) => {
    const r = query(
      'SELECT id, status, invoice_id, settlement_amount, agent_id FROM agent_transfers WHERE id = ? AND branch_id = ?',
      [id, branchId],
    )[0];
    if (!r) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch');
    // „I collected": die eigenen Voraussetzungen prüft die Hausfunktion (verkauft, Preis, keine Agentenzahlung).
    if (iCollected) return r;
    const blocker = transferConvertBlocker({
      status: String(r.status ?? '') as AgentTransfer['status'],
      invoiceId: r.invoice_id ? String(r.invoice_id) : null,
      settlementAmount: Number(r.settlement_amount ?? 0),
    }, combined);
    if (blocker) throw new TransferActionRejected(blocker.code, blocker.message);
    return r;
  });
  const agentIds = new Set(rows.map((r) => String(r.agent_id ?? '')));
  if (agentIds.size > 1) {
    throw new TransferActionRejected('TRANSFERS_NOT_SAME_AGENT', 'a combined invoice covers transfers of ONE agent');
  }
  const agent = query('SELECT id, name, company, phone, whatsapp, email FROM agents WHERE id = ?', [[...agentIds][0]])[0];
  if (!agent) throw new TransferActionRejected('AGENT_NOT_FOUND', 'the agent of this transfer is gone');

  // AGENT-PAYMENT-SYNC — ab dem ersten Schreiben: ein Abgleich-Eintrag, der nicht geschrieben werden konnte (Kunde,
  // Rechnung, Zahlungen, umgezogene Abrechnungszeilen, Vorgang), bricht die Umwandlung ab — der Aufrufer
  // (`amPrimary` bzw. der Fernbefehl) rollt dann ALLES zurück. Sonst wäre sie hier umgewandelt und auf dem Spiegel nicht.
  const abgleich = watchSyncTracks(combined ? 'convert transfers' : 'convert transfer');
  // AGENT-CONVERSION-LEDGER — ebenso eine Buchung, die die Hausfunktionen in `safePost` abfangen: der Storno der
  // alten Verkaufsforderung (je Vorgang) und der Abrechnungszahlungen (je Zeile), aber auch Rechnung und umgezogene
  // Zahlungen. Ein gescheiterter Storno ließ sonst die alte Forderung NEBEN der neuen Rechnung stehen (doppelt).
  const buchung = watchLedgerPosts(combined ? 'convert transfers' : 'convert transfer');
  let customerId: string;
  let customerCreated = false;
  if ('autoCustomer' in billTo) {
    // „Auto-create from agent": ein NEUER Kunde aus den Angaben des Agenten, wie ihn das Haus
    // kennt — nicht aus dem, was ein Client darüber erzählt.
    customerId = useCustomerStore.getState().createCustomer(agentAutoCustomer({
      name: agent.name as string | null, company: agent.company as string | null, phone: agent.phone as string | null,
      whatsapp: agent.whatsapp as string | null, email: agent.email as string | null,
    }, combined)).id;
    customerCreated = true;
  } else {
    if (!houseTransferPort(branchId).customerExists(billTo.customerId)) {
      throw new TransferActionRejected('CUSTOMER_NOT_FOUND', 'no such client in this branch');
    }
    customerId = billTo.customerId;
  }

  frischLesen();
  const as = useAgentStore.getState();
  // Die Hausfunktionen: Rechnung über den Abrechnungsbetrag (Steuer je Artikel), Transfer ↔ Rechnung,
  // Kunde am Agenten gemerkt, die alte Forderung aus dem Verkauf storniert, gezahlte
  // Abrechnungsbeträge in die Rechnung umgezogen.
  const invoice = combined
    ? as.convertTransfersToInvoice([...ids], customerId, taxSchemes, invoiceDay)
    : as.convertTransferToInvoice(ids[0], customerId, {
      taxScheme: taxSchemes[ids[0]],
      ...(iCollected ? { collection: 'CUSTOMER' as const, deductVat: collection?.deductVat === true, deductCardFees: collection?.deductCardFees === true } : {}),
      ...(invoiceDay ? { invoiceDate: invoiceDay } : {}),
    });
  buchung();
  abgleich();
  return { invoiceId: invoice.id, customerId, customerCreated };
}

/** „Create Invoice" eines Transfers (Liste und Detailseite). */
export function convertTransferInHouse(
  transferId: string, billTo: TransferBillTo, branchId: string, taxScheme: TransferTaxScheme | undefined,
  collection?: TransferCollectionChoice, invoiceDate?: string,
): TransferConversion {
  return umwandeln([transferId], billTo, branchId, false, taxScheme ? { [transferId]: taxScheme } : {}, collection, invoiceDate);
}

/** „Create Combined Invoice": mehrere verkaufte Transfers EINES Agenten in EINE Rechnung. */
export function convertTransfersInHouse(
  ids: readonly string[], billTo: TransferBillTo, branchId: string, taxSchemes: TransferTaxSchemes, invoiceDate?: string,
): TransferConversion {
  return umwandeln(ids, billTo, branchId, true, taxSchemes, undefined, invoiceDate);
}

/** Eine Handlung am Primary: exklusiv, in EINER Transaktion, erst danach durabel. */
function amPrimary<T>(work: () => T): Promise<T> {
  return runExclusive(async () => {
    beginLedgerTransaction();
    let out: T;
    try {
      out = work();
      commitLedgerTransaction();
    } catch (e) {
      rollbackLedgerTransaction();
      frischLesen();
      throw e;
    }
    await saveDatabaseDurably();
    frischLesen();
    return out;
  });
}

/** „Transfer Item" am Primary — dieselbe Folge wie der Fernbefehl. */
export function createTransferOnPrimary(form: TransferCreateForm): Promise<AgentTransfer> {
  return amPrimary(() => createTransferInHouse(form, currentBranchId()));
}

/** Owner 14.11.2026 — „Transfer N items" am Primary: alle Stücke in EINER Transaktion (dieselbe Folge wie fern). */
export function createTransfersOnPrimary(form: TransferBatchForm): Promise<AgentTransfer[]> {
  return amPrimary(() => createTransfersInHouse(form, currentBranchId()));
}

/** „Create Invoice" am Primary. */
export function convertTransferOnPrimary(
  transferId: string, billTo: TransferBillTo, taxScheme: TransferTaxScheme | undefined, collection?: TransferCollectionChoice, invoiceDate?: string,
): Promise<TransferConversion> {
  return amPrimary(() => convertTransferInHouse(transferId, billTo, currentBranchId(), taxScheme, collection, invoiceDate));
}

/** „Create Combined Invoice" am Primary. */
export function convertTransfersOnPrimary(
  ids: readonly string[], billTo: TransferBillTo, taxSchemes: TransferTaxSchemes, invoiceDate?: string,
): Promise<TransferConversion> {
  return amPrimary(() => convertTransfersInHouse(ids, billTo, currentBranchId(), taxSchemes, invoiceDate));
}

// ── R6E — „Undo convert": die Umwandlung zurücknehmen, ohne die Rechnung zu löschen ──────────

export interface TransferConversionUndone extends TransferConvertUndone {
  transferId: string;
}

/** Der Knopf „Undo"/„Undo Convert": nur mit Rechnung, und nur solange sie (sichtbar) nicht bezahlt ist. */
export function canUndoTransferConvert(t: { invoiceId?: string | null }, invoice?: { paidAmount?: number } | null): boolean {
  return !!t.invoiceId && (!invoice || (invoice.paidAmount || 0) <= 0.005);
}

/** Der Rumpf von `transfers.undo_convert` — der Transfer mit seiner gesehenen Fassung, sonst nichts. */
export function transferUndoBody(t: { id: string; revision?: number }): Record<string, unknown> {
  return { transferId: t.id, expectedRevision: t.revision };
}

/**
 * „Undo convert": die EINE Folge, die der Fernbefehl in seiner Transaktion ruft. Der Transfer muss
 * in DIESER Filiale stehen; die gesehene Fassung wird vor jeder Regel verglichen. Den Rest — Regel
 * „bezahlt", Storno der Rechnung, Stück, Verkaufsforderung, Entkoppeln aller Transfers — trägt die
 * Hausfunktion. Eine abgefangene Buchung irgendwo darin bricht die ganze Handlung ab.
 */
export function undoTransferConversionInHouse(transferId: string, branchId: string, expectedRevision?: number): TransferConversionUndone {
  if (isClientMode()) {
    throw new TransferActionRejected('TRANSFER_PRIMARY_ONLY', 'a conversion is undone on the main computer — this window has no business database');
  }
  const row = query('SELECT id, revision FROM agent_transfers WHERE id = ? AND branch_id = ?', [transferId, branchId])[0];
  if (!row) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch');
  if (expectedRevision !== undefined && Number(row.revision ?? 0) !== expectedRevision) {
    throw new TransferActionRejected('RECORD_CHANGED',
      `this transfer changed since you opened it (you saw ${expectedRevision}, it is now ${Number(row.revision ?? 0)}) — reopen it`);
  }
  frischLesen();
  const buchung = watchLedgerPosts('undo transfer conversion');
  const out = useAgentStore.getState().undoTransferInvoiceConvert(transferId, branchId);
  buchung();
  return { transferId, ...out };
}

// ── AGENT-DELETE-ATOMICITY — „Delete": ganz oder gar nicht ──────────────────────────────────

export interface TransferDeleted {
  transferId: string;
  transferNumber: string;
}

/**
 * „Delete" eines Transfers — EIN Vorgang in der Transaktion des Aufrufers: Stück zurück (samt Eigentum),
 * Verkauf und Zahlungen streng storniert, Zeilen gelöscht, Protokoll und Sync. Vorher rief die Maske die
 * Hausfunktion ohne Klammer, und die Stornos liefen in `safePost` — ein gescheiterter Storno ließ das Stück
 * zurück und die Forderung stehen. Jetzt bricht jeder Fehler (auch eine abgefangene Buchung) die GANZE
 * Handlung ab. Ein zweiter Aufruf (Doppelklick) findet den Vorgang nicht mehr — keine zweite Wirkung.
 */
export function deleteTransferInHouse(transferId: string, branchId: string, expectedRevision?: number): TransferDeleted {
  if (isClientMode()) {
    throw new TransferActionRejected('TRANSFER_PRIMARY_ONLY', 'a transfer is deleted on the main computer — this window has no business database');
  }
  const row = query('SELECT id, revision, transfer_number FROM agent_transfers WHERE id = ? AND branch_id = ?', [transferId, branchId])[0];
  if (!row) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch — it may already be deleted');
  if (expectedRevision !== undefined && Number(row.revision ?? 0) !== expectedRevision) {
    throw new TransferActionRejected('RECORD_CHANGED',
      `this transfer changed since you opened it (you saw ${expectedRevision}, it is now ${Number(row.revision ?? 0)}) — reopen it`);
  }
  frischLesen();
  const buchung = watchLedgerPosts('delete transfer');
  // AGENT-DELETE-SYNC — ein Abgleich-Eintrag (Stück, Los, Buchung, Zahlung, Vorgang), der nicht geschrieben werden
  // konnte, bricht die Handlung ebenso ab: sonst wäre sie hier gelöscht und auf dem Spiegel nicht.
  const abgleich = watchSyncTracks('delete transfer');
  useAgentStore.getState().deleteTransfer(transferId);
  buchung();
  abgleich();
  return { transferId, transferNumber: String(row.transfer_number ?? '') };
}

/** „Delete" am Primary — exklusiv, EINE Klammer, erst danach durabel. */
export function deleteTransferOnPrimary(transferId: string, expectedRevision?: number): Promise<TransferDeleted> {
  if (isClientMode()) {
    return Promise.reject(new TransferActionRejected('TRANSFER_PRIMARY_ONLY',
      'a transfer is deleted on the main computer — this window has no business database'));
  }
  const branchId = currentBranchId();
  return runOnPrimary(() => deleteTransferInHouse(transferId, branchId, expectedRevision), frischLesen);
}

// ── Owner 14.11.2026 — „Edit" und „Remove" eines Approval-Transfers ─────────────────────────────

export interface TransferEdited { transferId: string; changed: string[]; settlementAmount?: number; saleRebooked: boolean }

/** Sind Abrechnungszahlungen an diesem Transfer erfasst (Betrag oder Zeilen)? */
function zahlungenErfasst(transferId: string, paidAmount: unknown): boolean {
  return (Number(paidAmount) || 0) > 0.0005
    || Number(query('SELECT COUNT(*) AS n FROM agent_settlement_payments WHERE transfer_id = ?', [transferId])[0]?.n) > 0;
}

/**
 * Darf die Verkaufsbuchung an ihren Tagen noch korrigiert werden? Umbuchung und Storno buchen auf genau diese Tage
 * (Spiegel des Originals) — also gilt DIESELBE Regel wie für jede periodengerechte Korrektur (`correctionDateIssue`):
 * Kalendertag in Ortszeit wie der NBR-Export, nicht vor dem Eröffnungsstichtag, nicht in einem eingereichten oder schon
 * bezahlten VAT-Quartal. (Vorher eine eigene Kopie mit dem UTC-Tag: an Quartalsgrenzen zwischen 00 und 03 Uhr Ortszeit
 * prüfte sie das falsche Quartal.)
 */
function verkaufsPeriodeSperre(transferId: string, branchId: string): TransferActionRejected | null {
  const issue = correctionDateIssue(branchId,
    activeSourceDates('AGENT_TRANSFER_SOLD', transferId).map((iso) => ({ iso, what: 'the sale of this transfer' })));
  return issue ? new TransferActionRejected(issue.code, issue.message) : null;
}

/**
 * „Edit" eines Transfers — EINE Folge für Primary und PC2 (`transfers.update`), in der Transaktion des Aufrufers:
 *   • Preis, Modell und Anteil: vor dem Verkauf nur die Werte; nach dem Verkauf (ohne Rechnung, ohne Zahlung) wird der
 *     Abrechnungsbetrag mit DERSELBEN Formel neu gerechnet (`computeAgentTransferSale`) und die Verkaufsbuchung an ihrem Tag
 *     gegengebucht und mit dem neuen Betrag neu gebucht (Einstand und Kunde unverändert) — sichtbar im Hauptbuch und Protokoll;
 *   • Kunde nur, solange das Stück draußen ist (sein Approval-Konto wird gefunden oder angelegt);
 *   • Übergabetag (kein künftiger), Rückgabedatum, Mitarbeiter, Notiz.
 * Gesperrt (vor jedem Schreiben, verständlich): Rechnung, Abrechnungszahlungen, geschlossene Periode — `transferEditBlocker`.
 */
export function editTransferInHouse(
  transferId: string, patchIn: TransferEditPatch, branchId: string, opts: { expectedRevision?: number } = {},
): TransferEdited {
  const row = query(`SELECT id, revision, status, invoice_id, agent_id, product_id, agent_price, settlement_model, excess_split_pct,
      actual_sale_price, settlement_amount, settlement_paid_amount, staff_id, transferred_at, return_by, notes, transfer_number
    FROM agent_transfers WHERE id = ? AND branch_id = ?`, [transferId, branchId])[0];
  if (!row) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch');
  if (opts.expectedRevision !== undefined && Number(row.revision ?? 0) !== opts.expectedRevision) {
    throw new TransferActionRejected('RECORD_CHANGED',
      `this transfer changed since you opened it (you saw ${opts.expectedRevision}, it is now ${Number(row.revision ?? 0)}) — reopen it`);
  }
  const alt = {
    agentPrice: Number(row.agent_price) || 0,
    settlementModel: (String(row.settlement_model || 'full') === 'split' ? 'split' : 'full') as 'full' | 'split',
    excessSplitPct: row.excess_split_pct === null || row.excess_split_pct === undefined ? null : Number(row.excess_split_pct),
    staffId: row.staff_id ? String(row.staff_id) : null,
    transferredAt: String(row.transferred_at ?? '').slice(0, 10),
    returnBy: row.return_by ? String(row.return_by) : null,
    notes: row.notes === null || row.notes === undefined ? null : String(row.notes),
    customerId: String(query('SELECT customer_id FROM agents WHERE id = ?', [String(row.agent_id ?? '')])[0]?.customer_id ?? ''),
  };
  // Nur, was sich WIRKLICH ändert — ein unverändertes Feld ist keine Änderung (und keine Sperre).
  const p: TransferEditPatch = { ...patchIn };
  const gleich = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
  if (p.agentPrice !== undefined && Math.abs(p.agentPrice - alt.agentPrice) < 0.0005) delete p.agentPrice;
  if (p.settlementModel !== undefined && p.settlementModel === alt.settlementModel) delete p.settlementModel;
  if (p.excessSplitPct !== undefined && gleich(p.excessSplitPct, alt.excessSplitPct)) delete p.excessSplitPct;
  if (p.staffId !== undefined && gleich(p.staffId, alt.staffId)) delete p.staffId;
  if (p.transferredAt !== undefined && p.transferredAt === alt.transferredAt) delete p.transferredAt;
  if (p.returnBy !== undefined && gleich(p.returnBy ? p.returnBy.slice(0, 10) : null, alt.returnBy ? alt.returnBy.slice(0, 10) : null)) delete p.returnBy;
  if (p.notes !== undefined && gleich(p.notes || null, alt.notes || null)) delete p.notes;
  if (p.customerId !== undefined && p.customerId === alt.customerId) delete p.customerId;
  const changed = (Object.keys(p) as Array<keyof TransferEditPatch>).filter((k) => k !== 'acknowledgeBelowPrice');
  if (changed.length === 0) return { transferId, changed: [], saleRebooked: false };

  const status = String(row.status ?? '');
  const blocker = transferEditBlocker({
    status, invoiceId: row.invoice_id ? String(row.invoice_id) : null, hasPayments: zahlungenErfasst(transferId, row.settlement_paid_amount),
  }, p);
  if (blocker) throw new TransferActionRejected(blocker.code, blocker.message);
  const port = houseTransferPort(branchId);
  if (p.customerId !== undefined && !port.customerExists(p.customerId)) throw new TransferActionRejected('CUSTOMER_NOT_FOUND', 'no such client in this branch');
  if (p.staffId && !port.employeeExists(p.staffId)) throw new TransferActionRejected('EMPLOYEE_NOT_FOUND', 'no such active employee in this branch');

  // Der wirksame neue Stand von Preis/Modell/Anteil.
  const neu = {
    agentPrice: p.agentPrice ?? alt.agentPrice,
    settlementModel: p.settlementModel ?? alt.settlementModel,
    excessSplitPct: (p.settlementModel ?? alt.settlementModel) === 'split'
      ? (p.excessSplitPct ?? alt.excessSplitPct ?? DEFAULT_AGENT_SPLIT_PCT) : null,
  };
  const now = new Date().toISOString();
  frischLesen();
  const buchung = watchLedgerPosts('edit transfer');
  const abgleich = watchSyncTracks('edit transfer');
  let settlementAmount: number | undefined;
  let saleRebooked = false;
  const geld = p.agentPrice !== undefined || p.settlementModel !== undefined || p.excessSplitPct !== undefined;
  if (geld && status === 'sold') {
    const verkauf = Number(row.actual_sale_price) || 0;
    const econ = computeAgentTransferSale({ ...neu, excessSplitPct: neu.excessSplitPct ?? undefined }, verkauf);
    if (econ.belowPrice && !patchIn.acknowledgeBelowPrice) {
      throw new TransferActionRejected('TRANSFER_BELOW_PRICE',
        `the sale price ${verkauf} is below the new Our Price ${neu.agentPrice} — confirm it: we then receive only the sale amount, no split`);
    }
    settlementAmount = econ.ourSettlement;
    if (Math.abs(settlementAmount - (Number(row.settlement_amount) || 0)) > 0.0005 && hasLedgerEntries('AGENT_TRANSFER_SOLD', transferId)) {
      const zu = verkaufsPeriodeSperre(transferId, branchId);
      if (zu) throw zu;
      // Die lebende Verkaufsbuchung: Forderung (Kunde, Tag) und Wareneinsatz — sie bleiben, nur der Betrag ändert sich.
      const beine = query(`SELECT e1.account, e1.direction, e1.amount, e1.counterparty_id, e1.occurred_at FROM ledger_entries e1
          WHERE e1.source_module = 'AGENT_TRANSFER_SOLD' AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`, [transferId]);
      const ar = beine.find((b) => b.account === 'ACCOUNTS_RECEIVABLE' && b.direction === 'DEBIT');
      const cogs = beine.find((b) => b.account === 'COGS' && b.direction === 'DEBIT');
      if (!ar) throw new TransferActionRejected('TRANSFER_SALE_UNREADABLE', 'the sale posting of this transfer has no receivable — nothing was changed');
      reverseSource('AGENT_TRANSFER_SOLD', transferId, now, { mirrorOriginalDates: true });
      postAgentTransferSold({ transferId, amount: settlementAmount, soldAt: String(ar.occurred_at), cost: Number(cogs?.amount ?? 0) },
        String(ar.counterparty_id ?? ''));
      saleRebooked = true;
    }
  }
  const data: Partial<AgentTransfer> = {};
  if (p.agentPrice !== undefined) data.agentPrice = neu.agentPrice;
  if (p.settlementModel !== undefined || p.excessSplitPct !== undefined) {
    data.settlementModel = neu.settlementModel;
    data.excessSplitPct = (neu.excessSplitPct ?? null) as unknown as number;
  }
  if (settlementAmount !== undefined) data.settlementAmount = settlementAmount;
  if (p.staffId !== undefined) data.staffId = (p.staffId ?? null) as unknown as string;
  if (p.transferredAt !== undefined) data.transferredAt = businessTimestamp(p.transferredAt, now);
  if (p.returnBy !== undefined) data.returnBy = (p.returnBy ?? null) as unknown as string;
  if (p.notes !== undefined) data.notes = (p.notes ?? null) as unknown as string;
  if (p.customerId !== undefined) {
    useCustomerStore.getState().loadCustomers();
    useAgentStore.getState().loadAgents();
    data.agentId = useAgentStore.getState().findOrCreateAgentForCustomer(p.customerId).id;
  }
  useAgentStore.getState().updateTransfer(transferId, data);
  const vorher: Record<string, unknown> = {}, nachher: Record<string, unknown> = {};
  for (const k of changed) { vorher[k] = (alt as Record<string, unknown>)[k] ?? null; nachher[k] = (p as Record<string, unknown>)[k] ?? null; }
  if (settlementAmount !== undefined) { vorher.settlementAmount = Number(row.settlement_amount) || 0; nachher.settlementAmount = settlementAmount; }
  logAuditOrThrow({ module: 'Agent', entityType: 'agent_transfers', entityId: transferId, action: 'UPDATE', oldValue: vorher, newValue: { ...nachher, saleRebooked } });
  buchung();
  abgleich();
  return { transferId, changed: changed as string[], ...(settlementAmount !== undefined ? { settlementAmount } : {}), saleRebooked };
}

/** „Edit" am Primary — exklusiv, EINE Klammer, erst danach durabel (dieselbe Folge wie `transfers.update`). */
export function editTransferOnPrimary(transferId: string, patch: TransferEditPatch, expectedRevision?: number): Promise<TransferEdited> {
  return amPrimary(() => editTransferInHouse(transferId, patch, currentBranchId(), { expectedRevision }));
}

export interface TransferRemoved { transferId: string; transferNumber: string; kind: 'deleted' | 'cancelled' }

/**
 * „Remove" eines Transfers (am Primary, wie jedes Löschen): `transferRemovePlan` entscheidet —
 *   • nichts gebucht → löschen (Stück zurück, Nummer bleibt verbraucht, Protokoll mit Grund);
 *   • verkauft → Storno (Gegenbuchung am Tag des Verkaufs, Stück zurück, Transfer bleibt „cancelled");
 *   • Rechnung / Zahlungen → verständliches Nein mit dem Korrekturweg.
 * Andere Transfers derselben Sammelübergabe bleiben unberührt (jeder Transfer ist eine eigene Zeile).
 */
export function removeTransferInHouse(transferId: string, branchId: string, reasonIn: unknown, expectedRevision?: number): TransferRemoved {
  if (isClientMode()) {
    throw new TransferActionRejected('TRANSFER_PRIMARY_ONLY', 'a transfer is removed on the main computer — this window has no business database');
  }
  const reason = transferCorrectionReason(reasonIn);
  const row = query(`SELECT id, revision, status, invoice_id, settlement_paid_amount, stock_taken, transfer_number
    FROM agent_transfers WHERE id = ? AND branch_id = ?`, [transferId, branchId])[0];
  if (!row) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch — it may already be removed');
  if (expectedRevision !== undefined && Number(row.revision ?? 0) !== expectedRevision) {
    throw new TransferActionRejected('RECORD_CHANGED',
      `this transfer changed since you opened it (you saw ${expectedRevision}, it is now ${Number(row.revision ?? 0)}) — reopen it`);
  }
  const plan = transferRemovePlan({
    status: String(row.status ?? ''), invoiceId: row.invoice_id ? String(row.invoice_id) : null,
    hasPayments: zahlungenErfasst(transferId, row.settlement_paid_amount), hasSalePosting: hasLedgerEntries('AGENT_TRANSFER_SOLD', transferId),
  });
  if ('code' in plan) throw new TransferActionRejected(plan.code, plan.message);
  if (plan.kind === 'cancel') {
    // Ein Altverkauf ohne Nachweis des Bestandsverbrauchs: das Stück ließe sich nicht genau zurücknehmen — nicht raten.
    if (!(Number(row.stock_taken ?? 0) > 0)) {
      throw new TransferActionRejected('TRANSFER_STOCK_UNKNOWN',
        'this is an older sale without a stock record — it cannot be cancelled automatically. Correct it with the accountant.');
    }
    const zu = verkaufsPeriodeSperre(transferId, branchId);
    if (zu) throw zu;
  }
  frischLesen();
  const buchung = watchLedgerPosts('remove transfer');
  const abgleich = watchSyncTracks('remove transfer');
  if (plan.kind === 'cancel') useAgentStore.getState().cancelTransfer(transferId, reason);
  else useAgentStore.getState().deleteTransfer(transferId, reason);
  buchung();
  abgleich();
  return { transferId, transferNumber: String(row.transfer_number ?? ''), kind: plan.kind === 'cancel' ? 'cancelled' : 'deleted' };
}

/** „Remove" am Primary — exklusiv, EINE Klammer, erst danach durabel. */
export function removeTransferOnPrimary(transferId: string, reason: string, expectedRevision?: number): Promise<TransferRemoved> {
  if (isClientMode()) {
    return Promise.reject(new TransferActionRejected('TRANSFER_PRIMARY_ONLY',
      'a transfer is removed on the main computer — this window has no business database'));
  }
  const branchId = currentBranchId();
  return runOnPrimary(() => removeTransferInHouse(transferId, branchId, reason, expectedRevision), frischLesen);
}

/** „Undo convert" am Primary — dieselbe Folge, EINE Klammer, erst danach durabel. */
export function undoTransferConversionOnPrimary(transferId: string, expectedRevision?: number): Promise<TransferConversionUndone> {
  if (isClientMode()) {
    return Promise.reject(new TransferActionRejected('TRANSFER_PRIMARY_ONLY',
      'a conversion is undone on the main computer — this window has no business database'));
  }
  const branchId = currentBranchId();
  return runOnPrimary(() => undoTransferConversionInHouse(transferId, branchId, expectedRevision), frischLesen);
}

// ── v0.8.122 — „Correct sale date": der Verkaufstag eines Agentenverkaufs, auch nach „Create Invoice" ──────────

export interface SaleDateCorrected {
  transferId: string;
  /** Die Rechnung, deren Datum mitging (Nummer bleibt) — oder null (noch nicht umgewandelt). */
  invoiceId: string | null;
  from: string;
  to: string;
  /** Wurde die Verkaufsforderung an den Agenten (ohne Rechnung) an ihrem Tag gegen- und am neuen Tag neu gebucht? */
  saleRebooked: boolean;
  invoiceRebooked: boolean;
  /** Wie viele Agentenanteil-Bewegungen auf den neuen Tag gingen. */
  shareMoved: number;
}

const tagIso = (d: string): string => `${d}T12:00:00.000Z`;
const heuteLokal = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const istTag = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));

/**
 * Den Verkaufstag eines verkauften Transfers berichtigen — die Rechnungsnummer bleibt. Am Primary, in der Transaktion
 * des Aufrufers. Was mitgeht, jeweils periodengerecht (Gegenbuchung am Tag des Originals, Neubuchung am neuen Tag):
 *   • ohne Rechnung: die Verkaufsforderung an den Agenten (AGENT_TRANSFER_SOLD);
 *   • mit Rechnung (nur EIN Transfer darauf, unbezahlt, ohne Gutschrift/Retoure, keine Endrechnung): Rechnungsdatum
 *     (Fälligkeit um dieselben Tage), die Rechnungsbuchung und bei „I collected" der Agentenanteil.
 * Gesperrt (vor jedem Schreiben, verständlich): Zahlungen an Transfer, Rechnung oder Agentenanteil, aktive
 * Verrechnung, ein Tag vor der Übergabe, in der Zukunft, vor dem Buchungsstichtag oder in einem gemeldeten Quartal.
 */
export function correctTransferSaleDateInHouse(
  transferId: string, dayIn: unknown, reasonIn: unknown, branchId: string, opts: { expectedRevision?: number } = {},
): SaleDateCorrected {
  if (isClientMode()) {
    throw new TransferActionRejected('TRANSFER_PRIMARY_ONLY', 'the sale date is corrected on the main computer — this window has no business database');
  }
  const reason = transferCorrectionReason(reasonIn);
  if (!istTag(dayIn)) throw new TransferActionRejected('SALE_DATE_INVALID', 'choose a day (YYYY-MM-DD)');
  const day = dayIn;
  if (day > heuteLokal()) throw new TransferActionRejected('SALE_DATE_FUTURE', 'the sale date cannot be in the future');
  const row = query(`SELECT id, revision, status, invoice_id, sold_at, transferred_at, settlement_paid_amount, transfer_number
    FROM agent_transfers WHERE id = ? AND branch_id = ?`, [transferId, branchId])[0];
  if (!row) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch');
  if (opts.expectedRevision !== undefined && Number(row.revision ?? 0) !== opts.expectedRevision) {
    throw new TransferActionRejected('RECORD_CHANGED',
      `this transfer changed since you opened it (you saw ${opts.expectedRevision}, it is now ${Number(row.revision ?? 0)}) — reopen it`);
  }
  if (String(row.status ?? '') !== 'sold') {
    throw new TransferActionRejected('SALE_DATE_NOT_SOLD', 'only a sold transfer (not yet settled) has a sale date to correct');
  }
  const from = String(row.sold_at ?? '');
  if (from.slice(0, 10) === day) {
    return { transferId, invoiceId: row.invoice_id ? String(row.invoice_id) : null, from, to: from, saleRebooked: false, invoiceRebooked: false, shareMoved: 0 };
  }
  const uebergabe = String(row.transferred_at ?? '').slice(0, 10);
  if (uebergabe && day < uebergabe) {
    throw new TransferActionRejected('SALE_DATE_BEFORE_TRANSFER', `the sale date cannot be before the transfer date (${uebergabe})`);
  }
  if (zahlungenErfasst(transferId, row.settlement_paid_amount)) {
    throw new TransferActionRejected('SALE_DATE_HAS_PAYMENTS', 'this transfer has settlement payments — the sale date can no longer be corrected. Nothing was changed.');
  }
  assertNoActiveOffsetAgainst(transferId, 'correct the sale date');
  if (shareStateOfTransfer(transferId).hasSettlement) {
    throw new TransferActionRejected('SALE_DATE_SHARE_SETTLED', 'the agent share of this sale was already paid, offset or repaid — reverse that first. Nothing was changed.');
  }

  const invoiceId = row.invoice_id ? String(row.invoice_id) : null;
  let rechnungPlan: InvoiceDatePlan | null = null;
  if (invoiceId) {
    const andere = Number(query('SELECT COUNT(*) AS n FROM agent_transfers WHERE invoice_id = ? AND id != ?', [invoiceId, transferId])[0]?.n ?? 0);
    if (andere > 0) {
      throw new TransferActionRejected('SALE_DATE_COMBINED_INVOICE', 'this invoice combines several transfers — undo the conversion, correct the dates and convert again. Nothing was changed.');
    }
    // Die Rechnungsregeln (unbezahlt, keine Retoure/Gutschrift, keine Endrechnung) stehen beim Haus der Rechnung.
    try { rechnungPlan = planUnpaidInvoiceDateMove(invoiceId, day, branchId); }
    catch (e) { const x = e as { code?: string; message?: string }; throw new TransferActionRejected(x.code ?? 'INVOICE_DATE_REJECTED', x.message ?? String(e)); }
  }

  const neuVerkauf = tagIso(day);
  const shareTage = shareMovements({ transferId }).filter((m) => m.kind === 'SHARE' && !m.reversedAt)
    .flatMap((m) => activeSourceDates('AGENT_SHARE', m.id));
  const verkaufLebt = activeSourceDates('AGENT_TRANSFER_SOLD', transferId);
  const rechnungTage = rechnungPlan ? rechnungPlan.activeDays : [];
  const issue = correctionDateIssue(branchId, [
    ...verkaufLebt.map((iso) => ({ iso, what: 'the reversal of this sale' })),
    ...(verkaufLebt.length ? [{ iso: neuVerkauf, what: 'the sale' }] : []),
    ...rechnungTage.map((iso) => ({ iso, what: 'the reversal of this invoice' })),
    ...(rechnungPlan ? [{ iso: rechnungPlan.issuedAt, what: 'the invoice' }] : []),
    ...shareTage.map((iso) => ({ iso, what: 'the reversal of the agent share' })),
    ...(shareTage.length ? [{ iso: neuVerkauf, what: 'the agent share' }] : []),
  ]);
  if (issue) throw new TransferActionRejected(issue.code, issue.message);

  const now = new Date().toISOString();
  frischLesen();
  const buchung = watchLedgerPosts('correct sale date');
  const abgleich = watchSyncTracks('correct sale date');

  // 1. Verkauf ohne Rechnung: die lebende Forderung an ihrem Tag zurück, am neuen Tag neu (Betrag, Kunde, Einstand gleich).
  let saleRebooked = false;
  if (verkaufLebt.length > 0) {
    const beine = query(`SELECT e1.account, e1.direction, e1.amount, e1.counterparty_id FROM ledger_entries e1
        WHERE e1.source_module = 'AGENT_TRANSFER_SOLD' AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`, [transferId]);
    const ar = beine.find((b) => b.account === 'ACCOUNTS_RECEIVABLE' && b.direction === 'DEBIT');
    const cogs = beine.find((b) => b.account === 'COGS' && b.direction === 'DEBIT');
    if (!ar) throw new TransferActionRejected('TRANSFER_SALE_UNREADABLE', 'the sale posting of this transfer has no receivable — nothing was changed');
    reverseSource('AGENT_TRANSFER_SOLD', transferId, now, { mirrorOriginalDates: true });
    postAgentTransferSold({ transferId, amount: Number(ar.amount ?? 0), soldAt: neuVerkauf, cost: Number(cogs?.amount ?? 0) },
      String(ar.counterparty_id ?? ''));
    saleRebooked = true;
  }
  useAgentStore.getState().updateTransfer(transferId, { soldAt: neuVerkauf });

  // 2. Rechnung: Datum (Fälligkeit um dieselben Tage), Buchung an ihren Tagen zurück und zum neuen Rechnungstag neu.
  const invoiceRebooked = rechnungPlan
    ? moveUnpaidInvoiceDate(rechnungPlan, branchId, now, { reason, via: String(row.transfer_number ?? '') })
    : false;

  // 3. Agentenanteil („I collected"): an seinem Tag zurück, am neuen Tag neu — Stand unverändert.
  const shareMoved = moveShareToDate(transferId, neuVerkauf, `sale date corrected: ${reason}`);

  logAuditOrThrow({ module: 'Agent', entityType: 'agent_transfers', entityId: transferId, action: 'UPDATE', field: 'sold_at',
    oldValue: { soldAt: from }, newValue: { soldAt: neuVerkauf, reason, invoiceId, saleRebooked, invoiceRebooked, shareMoved } });
  buchung();
  abgleich();
  return { transferId, invoiceId, from, to: neuVerkauf, saleRebooked, invoiceRebooked, shareMoved };
}

/** „Correct sale date" am Primary — exklusiv, EINE Transaktion, erst danach durabel. */
export function correctTransferSaleDateOnPrimary(
  transferId: string, day: string, reason: string, expectedRevision?: number,
): Promise<SaleDateCorrected> {
  if (isClientMode()) {
    return Promise.reject(new TransferActionRejected('TRANSFER_PRIMARY_ONLY',
      'the sale date is corrected on the main computer — this window has no business database'));
  }
  return amPrimary(() => correctTransferSaleDateInHouse(transferId, day, reason, currentBranchId(), { expectedRevision }));
}
