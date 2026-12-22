import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { Agent, AgentTransfer, AgentTransferStatus, Invoice, TaxScheme } from '@/core/models/types';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId, getNextDocumentNumber } from '@/core/db/helpers';
import { ensureTransferSequence, TRANSFER_DOC_TYPE } from '@/core/agents/transfer-sequence';
import { eventBus } from '@/core/events/event-bus';
import { trackInsert, trackUpdate, trackDelete } from '@/core/sync/track';
import { consumeLot, syncProductQuantity, trackProductRow } from '@/core/lots/lot-queries';
import { assertLotLessStockAvailable, giveBackStock, hasLotHistory } from '@/core/lots/stock-contract';
import { STOCK_UNAVAILABLE_MESSAGE } from '@/core/lots/lot-availability';
import { trackChange } from '@/core/sync/sync-service';
import { logAuditOrThrow } from '@/core/audit/audit-log';
// CONSIGNMENT-AGENT — Kommissionsware gehört nicht auf den Agentenweg; die Herkunft kommt aus der Kommission.
import { CONSIGNMENT_NOT_TRANSFERABLE, belongsToConsignment, ownershipAfterAgent } from '@/core/consignment/consignment-sale-link';
import { customerFullName } from '../core/customers/customer-name.ts';

/**
 * STOCK-LOT-INTEGRITY — was die Rechnungszeile eines Agentenvorgangs NICHT noch einmal nehmen darf.
 * Mit Nachweis (`stock_taken`): das Stück hält der Verkauf, samt seinem Los. Ohne Nachweis und ohne
 * Los (Altvorgang): der alte Verkauf zog `quantity` schon ab — ebenfalls gehalten. Altvorgang MIT
 * Los: wie bisher verbraucht erst die Rechnung das Los.
 */
function agentHeldStock(transferId: string, productId: string): { stockPreTaken?: boolean; lotId?: string } {
  const t = query('SELECT stock_lot_id, stock_taken FROM agent_transfers WHERE id = ?', [transferId])[0];
  const taken = t?.stock_taken;
  if (taken !== null && taken !== undefined) {
    return { stockPreTaken: true, ...(t?.stock_lot_id ? { lotId: String(t.stock_lot_id) } : {}) };
  }
  return hasLotHistory(productId) ? {} : { stockPreTaken: true };
}

/** CONSIGNMENT-AGENT — Eigentum und Bestandsstatus eines Stücks, das vom Agenten zurückkommt. */
interface AgentReturnTarget { sourceType: 'OWN' | 'CONSIGNMENT'; stockStatus: 'in_stock' | 'consignment' }

/**
 * CONSIGNMENT-AGENT — wem das Stück gehört, wenn es vom Agenten zurückkommt: aus der Kommission, nicht geraten
 * (vorher pauschal `OWN` — Kommissionsware verlor so ihre Herkunft). Unklar → nichts wird geschrieben.
 * VOR dem ersten Schreiben zu rufen.
 */
function agentReturnTarget(productId: string): AgentReturnTarget {
  const o = ownershipAfterAgent(productId);
  if (o.kind === 'unclear') {
    throw new TransferActionRejected('AGENT_RETURN_OWNERSHIP_UNCLEAR',
      `Cannot take this item back automatically: ${o.reason}. Nothing was changed.`);
  }
  return o.kind === 'consignment'
    ? { sourceType: 'CONSIGNMENT', stockStatus: 'consignment' }
    : { sourceType: 'OWN', stockStatus: 'in_stock' };
}

/** CONSIGNMENT-AGENT — Kommissionsware wird nicht über den Agenten verkauft oder abgerechnet (auch Altbestand). */
function assertNotConsignmentAgentSale(productId: string, was: string): void {
  if (belongsToConsignment(productId)) {
    throw new TransferActionRejected(CONSIGNMENT_NOT_TRANSFERABLE,
      `This item is consignment stock — it is not ${was} through an agent. Take it back from the agent and sell it with "Record Sale" on its consignment. Nothing was changed.`);
  }
}

/** Gibt genau den Verbrauch eines (verkauften, nicht umgewandelten) Agentenvorgangs zurück — einmal. */
function giveBackAgentStock(transferId: string, productId: string, now: string, target: AgentReturnTarget): void {
  const t = query('SELECT stock_lot_id, stock_taken, invoice_id FROM agent_transfers WHERE id = ?', [transferId])[0];
  const taken = Number(t?.stock_taken ?? 0);
  if (!t || !(taken > 0) || String(t.invoice_id ?? '') !== '') return;
  const lotId = t.stock_lot_id ? String(t.stock_lot_id) : null;
  // AGENT-DELETE-ATOMICITY — das Los muss das Stück GENAU zurücknehmen können: `restoreLot` übersprang ein
  // storniertes Los und kappte still am Bestand — der Verkauf wäre storniert, das Stück aber nicht zurück.
  if (lotId) {
    const lot = query('SELECT status, qty_total, qty_remaining FROM stock_lots WHERE id = ?', [lotId])[0];
    if (!lot || String(lot.status) === 'CANCELLED' || Number(lot.qty_remaining) + taken > Number(lot.qty_total) + 0.0005) {
      throw new TransferActionRejected('TRANSFER_STOCK_CHANGED',
        'The stock lot of this transfer cannot take the piece back any more — the stock changed since the sale. Nothing was changed.');
    }
  }
  giveBackStock(productId, lotId, taken, now);
  if (lotId) syncProductQuantity(productId);
  // Das Stück ist wieder da: verkaufbar, nicht mehr „sold"/„with_agent" (ohne Los stellt giveBackStock den Status
  // selbst um). CONSIGNMENT-AGENT — Eigentum und Status nach der Kommission (Kommissionsware bleibt Kommissionsware).
  getDatabase().run(
    `UPDATE products SET stock_status = ?, source_type = ?, updated_at = ? WHERE id = ? AND COALESCE(quantity, 0) > 0
        AND stock_status IN ('sold', 'with_agent', 'reserved', 'in_stock', 'consignment', 'consignment_reserved')`,
    [target.stockStatus, target.sourceType, now, productId],
  );
  trackProductRow(productId);
  getDatabase().run('UPDATE agent_transfers SET stock_taken = 0 WHERE id = ?', [transferId]);
  trackChange('agent_transfers', transferId, 'update', {});
}
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useCustomerStore } from '@/stores/customerStore';
import { vatEngine } from '@/core/tax/vat-engine';
import { computeAgentTransferSale } from '@/core/agent/economics';
import {
  postAgentSettlementPayment,
  postAgentSettlementPaymentReversed,
  postAgentTransferSold,
  postAgentTransferSoldReversed,
  hasLedgerEntries,
  hasReversalFor,
  reverseSource,
} from '@/core/ledger/posting';
import { ledgerPostOrLog } from '@/core/ledger/posting';
// CENTRAL-UI-PARITY — auf einem Rechner ohne Datenbank holt derselbe Aufruf den Stand vom Primary.
import { hydrateFromPrimary } from '@/core/data/primary-source';
// CENTRAL-UI-PARITY R1 — der Ausweis der Leseanfrage reist als Parameter, nicht als globaler
// Zustand: am Primary aus der eigenen Sitzung, aus der Ferne aus dem geprueften Absender.
import { localReadContext, type BusinessReadContext } from '@/core/data/read-context';
// CENTRAL-UI-PARITY R6C — die eine Stammdaten-Regel; Umsatzsummen führt das Haus, kein Formular.
import { agentUpdateInput } from '@/core/masterdata/masterdata-rules';
// CENTRAL-UI-PARITY R6E — „Undo convert" storniert die Rechnung über die geteilte Grundlage.
import { reverseInvoiceInHouse } from '@/core/invoices/invoice-reversal';
import { TransferActionRejected, transferICollectedBlocker } from '@/core/agents/transfer-rules';
import { correctionDateIssue } from '@/core/ledger/correction-dates';
// v0.8.121 — „I collected from customer": Abrechnungsart, Agentenanteil (Abgleich nur der Differenz), Sperren.
import {
  readCollection, writeCollection, reconcileAgentShare, shareMovements, shareStateOf, shareStateOfTransfer,
  assertNoActiveOffsetAgainst, AgentShareRejected, type AgentShareMovement,
} from '@/core/agents/agent-share';
import { businessTimestamp, isBusinessDate } from '@/core/utils/business-date';

/** Was „Undo convert" bewirkt hat — die Antwort der Hausfunktion. */
export interface TransferConvertUndone {
  invoiceId: string;
  /** Alle Transfers, die an dieser Rechnung hingen (Sammelrechnung: mehrere). */
  transferIds: string[];
  /** `false`: die Rechnung fehlte oder war schon storniert — dann wird nur entkoppelt (wie bisher). */
  invoiceReversed: boolean;
  /** Wie viele Verkaufsforderungen (AGENT_TRANSFER_SOLD) wieder stehen. */
  receivablesRestored: number;
}

/**
 * R6E — die Forderung aus dem Agenten-Verkauf wieder stellen, die die Umwandlung storniert hatte.
 * Nur dort, wo es sie gab und ihr letzter Zyklus storniert ist (`hasReversalFor`): eine lebende
 * Buchung (die Umwandlung hat sie nie angefasst) oder gar keine (Agent ohne Kunde beim Verkauf)
 * bleibt, wie sie ist. Gebucht wird genau, was der Verkauf gebucht hatte — derselbe Betrag, derselbe
 * Kunde, derselbe Einstand (`markTransferSold` rechnete sie aus Abrechnung, Agent-Kunde und ältestem
 * Los) —, datiert auf jetzt, wie jede Neubuchung in einem Umkehr-Zyklus.
 */
function verkaufsforderungWiederStellen(transferId: string, occurredAt: string): boolean {
  if (!hasReversalFor('AGENT_TRANSFER_SOLD', transferId)) return false;
  const letzte = query(
    `SELECT transaction_id FROM ledger_entries
      WHERE source_module = 'AGENT_TRANSFER_SOLD' AND source_id = ? AND reverses_entry_id IS NULL
      ORDER BY recorded_at DESC, rowid DESC LIMIT 1`,
    [transferId],
  )[0];
  const beine = query(
    `SELECT account, direction, amount, counterparty_id FROM ledger_entries
      WHERE transaction_id = ? AND reverses_entry_id IS NULL`,
    [String(letzte?.transaction_id ?? '')],
  );
  const ar = beine.find((b) => b.account === 'ACCOUNTS_RECEIVABLE' && b.direction === 'DEBIT');
  if (!ar) throw new Error(`undo convert: the sale posting of ${transferId} has no receivable leg`);
  const cogs = beine.find((b) => b.account === 'COGS' && b.direction === 'DEBIT');
  postAgentTransferSold(
    { transferId, amount: Number(ar.amount ?? 0), soldAt: occurredAt, cost: Number(cogs?.amount ?? 0) },
    String(ar.counterparty_id ?? ''),
  );
  return true;
}

/**
 * v0.8.121 — „I collected from customer": normale Kundenrechnung an den ENDKUNDEN über den vollen Verkaufspreis
 * (Steuerart und Einstand des Artikels wie jede Rechnungszeile — dieselbe Zerlegung wie der bisherige Weg), ohne
 * Agentenangaben auf der Rechnung. Die Verkaufsforderung an den Agenten (AGENT_TRANSFER_SOLD) wird zurückgenommen —
 * genau wie bei „Agent collected" —, der Wareneinsatz bucht damit einmal (über die Rechnung). Danach steht die
 * Abrechnungsart am Transfer und der Agentenanteil wird gebucht (Aufwand an Verbindlichkeit).
 * Läuft in der Transaktion des Aufrufers; jeder Fehler (auch eine abgefangene Buchung) bricht dort alles ab.
 */
/**
 * Owner 10.12.2026 — „Create Invoice" eines Transfers: die Steuerart der Rechnungszeile wird bei der Umwandlung
 * AUSDRÜCKLICH gewählt (ZERO / MARGIN / VAT_10) — keine Vorauswahl, keine stille Übernahme aus dem Artikel. Ohne Wahl
 * keine Umwandlung (am Primary wie vom PC2; geprüft hier und vorher in der Hausfolge).
 */
export function chosenTransferScheme(scheme: unknown, transferNumber: string): TaxScheme {
  if (scheme === 'ZERO' || scheme === 'MARGIN' || scheme === 'VAT_10') return scheme;
  throw new TransferActionRejected('TAX_SCHEME_REQUIRED',
    `choose the tax scheme (Zero-rated, Margin scheme or VAT 10 %) for transfer ${transferNumber} — it is not taken from the item`);
}

function convertICollected(transfer: AgentTransfer, customerId: string, flags: { deductVat: boolean; deductCardFees: boolean }, invoiceDate?: string, taxScheme?: unknown): Invoice {
  const transferId = transfer.id;
  const scheme = chosenTransferScheme(taxScheme, transfer.transferNumber);
  const prod = query(`SELECT id, purchase_price FROM products WHERE id = ?`, [transfer.productId])[0];
  const purchasePrice = (prod?.purchase_price as number | undefined) || 0;
  const rate = scheme === 'ZERO' ? 0 : 10;
  const gross = Number(query('SELECT actual_sale_price FROM agent_transfers WHERE id = ?', [transferId])[0]?.actual_sale_price ?? 0);
  if (!(gross > 0)) throw new AgentShareRejected('I_COLLECTED_NO_SALE_PRICE', 'the sale price is not set — record the sale first');
  const netInput = scheme === 'VAT_10' ? gross / (1 + rate / 100) : gross;
  const calc = vatEngine.calculateNet(netInput, purchasePrice, scheme, rate);
  const persistedVat = calc.internalVatAmount ?? calc.vatAmount;
  const inv = useInvoiceStore.getState();
  const invoice = inv.createDirectInvoice(
    customerId,
    [{
      productId: transfer.productId,
      ...agentHeldStock(transferId, transfer.productId),
      unitPrice: calc.netAmount,
      purchasePrice,
      taxScheme: scheme,
      vatRate: rate,
      vatAmount: persistedVat,
      lineTotal: calc.grossAmount,
    }],
    // Keine internen Agentenangaben auf der Kundenrechnung.
    undefined,
    // v0.8.122 — das gewählte Rechnungsdatum (sonst heute, wie bisher).
    invoiceDate, undefined, undefined, undefined,
    { allowWithAgent: true },
  );
  useAgentStore.getState().updateTransfer(transferId, { invoiceId: invoice.id });
  // Die Forderung an den Agenten aus dem Verkauf gibt es nicht mehr — der Kunde schuldet uns jetzt die Rechnung.
  if (hasLedgerEntries('AGENT_TRANSFER_SOLD', transferId) && !hasReversalFor('AGENT_TRANSFER_SOLD', transferId)) {
    postAgentTransferSoldReversed(transferId, invoiceDate ? saleReversalAt(String(invoice.issuedAt ?? ""), transferId) : undefined);
  }
  writeCollection(transferId, { mode: 'CUSTOMER', deductVat: flags.deductVat, deductCardFees: flags.deductCardFees, invoiceId: invoice.id, plannedMode: 'CUSTOMER' });
  // Die Agentenschuld entsteht mit der Rechnung (an ihrem Tag) — unabhängig von Kundenzahlungen.
  reconcileAgentShare(transferId, invoiceDate ? invoice.issuedAt : undefined);
  useCustomerStore.getState().loadCustomers();
  eventBus.emit('agent_transfer.invoice_created', 'agent_transfer', transferId, { invoiceId: invoice.id, collection: 'CUSTOMER' });
  return invoice;
}

/**
 * v0.8.122 — mit gewähltem Rechnungsdatum wird die Verkaufsforderung an den Agenten AM RECHNUNGSTAG zurückgenommen (nicht
 * heute), sonst stünden Verkaufs- und Rechnungserlös bis heute doppelt in der früheren Periode. Nie vor dem Verkaufszeitpunkt.
 */
function saleReversalAt(issuedAt: string, transferId: string): string {
  const sold = String(query('SELECT sold_at FROM agent_transfers WHERE id = ?', [transferId])[0]?.sold_at ?? '');
  return sold && sold > issuedAt ? sold : issuedAt;
}

/**
 * v0.8.122 — ein gewählter Geschäftstag als Zeitpunkt: ohne Wahl (oder heute) der jetzige Zeitpunkt wie bisher; sonst der
 * Tag mittags (UTC). Nicht in der Zukunft, nicht vor `notBefore` (Übergabe- bzw. Verkaufstag), nicht vor dem
 * Buchungsstichtag und nicht in einem gemeldeten Quartal.
 */
export function saleDayIso(day: string | undefined, notBefore: string, what: 'sale' | 'invoice'): string {
  const now = new Date().toISOString();
  if (day === undefined || day === null || day === '') return now;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) {
    throw new TransferActionRejected(what === 'sale' ? 'SALE_DATE_INVALID' : 'INVOICE_DATE_INVALID', 'choose a day (YYYY-MM-DD)');
  }
  const d = new Date();
  const heute = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (day === heute) return now;
  if (day > heute) throw new TransferActionRejected(what === 'sale' ? 'SALE_DATE_FUTURE' : 'INVOICE_DATE_FUTURE', `the ${what} date cannot be in the future`);
  const grenze = notBefore.slice(0, 10);
  if (grenze && day < grenze) {
    throw new TransferActionRejected(what === 'sale' ? 'SALE_DATE_BEFORE_TRANSFER' : 'INVOICE_DATE_BEFORE_SALE',
      what === 'sale' ? `the sale date cannot be before the transfer date (${grenze})` : `the invoice date cannot be before the sale date (${grenze})`);
  }
  const iso = `${day}T12:00:00.000Z`;
  let branchId: string; try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }
  const issue = correctionDateIssue(branchId, [{ iso, what: what === 'sale' ? 'the sale' : 'the invoice' }]);
  if (issue) throw new TransferActionRejected(issue.code, issue.message);
  return what === 'invoice' ? `${day}T00:00:00.000Z` : iso;
}

// ZIEL.md §3a — Posting-Service ist der einzige Schreibpfad für Finanzbuchungen.
function safePost(label: string, fn: () => void): void {
  ledgerPostOrLog(label, fn);   // RELEASE B — in einer Transaktion weiterreichen
}

interface AgentStore {
  agents: Agent[];
  transfers: AgentTransfer[];
  /** v0.8.121 — die Bewegungen des Agentenanteils („I collected") dieser Filiale. */
  shareMovements: AgentShareMovement[];
  loading: boolean;
  loadAgents: () => void;
  loadTransfers: () => void;
  getAgent: (id: string) => Agent | undefined;
  getTransfer: (id: string) => AgentTransfer | undefined;
  createAgent: (data: Partial<Agent>) => Agent;
  updateAgent: (id: string, data: Partial<Agent>) => void;
  deleteAgent: (id: string) => void;
  createTransfer: (data: Partial<AgentTransfer>) => AgentTransfer;
  updateTransfer: (id: string, data: Partial<AgentTransfer>) => void;
  /** v0.8.121 — `flags`: die Abzüge für „I collected" beim Verkauf festlegen (übernimmt sie später „Create Invoice"). */
  markTransferSold: (id: string, actualPrice: number, buyerInfo?: string, acknowledgeBelowPrice?: boolean, flags?: { deductVat: boolean; deductCardFees: boolean; plan?: 'AGENT' | 'CUSTOMER' | null }, opts?: { soldDate?: string }) => void;
  // Vereinfachtes Approval-Flow (User-Spec): vom Customer ausgehend einen
  // Agent-Account finden oder anlegen. Im neuen Flow ist "Approval" =
  // automatisch erzeugter Account pro Customer beim ersten Transfer.
  findOrCreateAgentForCustomer: (customerId: string) => Agent;
  // Zentrale Transfer-Erzeugung aus Customer-Sicht: legt bei Bedarf den Agent
  // an, dann den Transfer (ohne Commission). Nutzt unter der Haube createTransfer.
  createTransferForCustomer: (data: { customerId: string; productId: string; ourPrice: number; returnBy?: string; transferredAt?: string; notes?: string; staffId?: string; settlementModel?: 'full' | 'split'; excessSplitPct?: number; deductVat?: boolean; deductCardFees?: boolean; collectionPlan?: 'AGENT' | 'CUSTOMER' }) => AgentTransfer;
  markTransferReturned: (id: string) => void;
  // Plan §Agent §4: Teilzahlungen. Wenn amount < settlementAmount → status='partial'.
  markTransferSettled: (id: string, amount?: number, method?: 'cash' | 'bank') => void;
  // Plan §Agent §Convert: verkauften Transfer in eine Invoice (Forderung an Agent) umwandeln.
  // Erzeugt die Invoice mit dem gegebenen Customer, persistiert customerId auf dem Agent,
  // bindet transfer.invoiceId. Ab dann läuft die Bezahlung über die Invoice; markTransferSettled
  // wird in der UI ausgeblendet.
  // v0.8.121 — `opts.collection = 'CUSTOMER'` („I collected from customer"): Kundenrechnung über den VOLLEN Verkaufspreis,
  // der Agentenanteil wird Aufwand/Verbindlichkeit. Ohne `opts` exakt wie bisher („Agent collected").
  convertTransferToInvoice: (transferId: string, customerId: string, opts?: { collection?: 'AGENT' | 'CUSTOMER'; deductVat?: boolean; deductCardFees?: boolean; invoiceDate?: string; taxScheme?: TaxScheme }) => Invoice;
  // Plan §Agent §Convert §Bulk (User-Spec): mehrere sold-Transfers EINES Agents in EINE
  // gemeinsame Multi-Line-Invoice umwandeln. Validiert atomisch: alle sold, kein invoiceId,
  // alle gleicher Agent. Migriert pro Transfer bestehende Settle-Payments in die neue Invoice.
  // `invoiceDate` (JJJJ-MM-TT): das gewählte Rechnungsdatum der Sammelrechnung; ohne Angabe heute.
  convertTransfersToInvoice: (transferIds: string[], customerId: string, taxSchemes?: Readonly<Record<string, TaxScheme>>, invoiceDate?: string) => Invoice;
  // Plan §Agent §Convert §Undo: Convert rückgängig machen. Erlaubt nur solange
  // die Invoice noch nicht (teilweise) bezahlt wurde — sonst Doppelbuchung.
  // R6E — die Hausfunktion hinter `undoTransferConversionInHouse` (Primary und PC2). Sie läuft in
  // der Transaktion ihres Aufrufers; die Rechnung wird storniert, nicht mehr gelöscht.
  undoTransferInvoiceConvert: (transferId: string, branchId?: string) => TransferConvertUndone;
  // Plan §8 #5 — Audit-Trail der Settlement-Zahlungen.
  getSettlementPayments: (transferId: string) => Array<{ id: string; amount: number; method: string; paidAt: string; note?: string }>;
  /** Owner 14.11.2026 — `reason`: der Grund des „Remove" steht im Protokoll. */
  deleteTransfer: (id: string, reason?: string) => void;
  /**
   * Owner 14.11.2026 — „Remove" eines VERKAUFTEN Transfers (ohne Rechnung, ohne Zahlung): der Verkauf wird an seinem Tag
   * gegengebucht, das Stück kommt zurück ins Lager, der Transfer bleibt als „cancelled" stehen (Nummer, Protokoll).
   */
  cancelTransfer: (id: string, reason: string) => void;
}

function rowToAgent(row: Record<string, unknown>): Agent {
  return {
    id: row.id as string, name: row.name as string,
    company: row.company as string | undefined,
    phone: row.phone as string | undefined, whatsapp: row.whatsapp as string | undefined,
    email: row.email as string | undefined,
    commissionRate: (row.commission_rate as number) || 10,
    active: row.active === 1, notes: row.notes as string | undefined,
    totalSales: (row.total_sales as number) || 0,
    totalCommission: (row.total_commission as number) || 0,
    customerId: (row.customer_id as string | null) || undefined,
    createdAt: row.created_at as string, updatedAt: row.updated_at as string,
  };
}

function rowToTransfer(row: Record<string, unknown>): AgentTransfer {
  return {
    // R4C — die Fassung reist mit; ohne sie kann ein Auftrag nicht sagen, WORAUF er sich bezieht.
    revision: row.revision === undefined || row.revision === null ? undefined : Number(row.revision),
    id: row.id as string, transferNumber: row.transfer_number as string,
    agentId: row.agent_id as string, productId: row.product_id as string,
    agentPrice: (row.agent_price as number) || 0,
    minimumPrice: row.minimum_price as number | undefined,
    // v0.7.22 — Approval-Abrechnungsmodell (default 'full' = altes Verhalten).
    settlementModel: (row.settlement_model as 'full' | 'split' | undefined) || 'full',
    excessSplitPct: row.excess_split_pct as number | undefined,
    commissionRate: (row.commission_rate as number) || 10,
    commissionType: (row.commission_type as 'percent' | 'fixed' | undefined) || 'percent',
    commissionValue: row.commission_value as number | undefined,
    commissionPaidFrom: (row.commission_paid_from as 'cash' | 'bank' | null) ?? null,
    commissionAmount: row.commission_amount as number | undefined,
    status: (row.status as AgentTransferStatus) || 'transferred',
    transferredAt: row.transferred_at as string,
    returnBy: row.return_by as string | undefined,
    soldAt: row.sold_at as string | undefined,
    returnedAt: row.returned_at as string | undefined,
    settledAt: row.settled_at as string | undefined,
    actualSalePrice: row.actual_sale_price as number | undefined,
    buyerInfo: row.buyer_info as string | undefined,
    invoiceId: row.invoice_id as string | undefined,
    settlementAmount: row.settlement_amount as number | undefined,
    settlementPaidAmount: (row.settlement_paid_amount as number | undefined) ?? 0,
    settlementStatus: (row.settlement_status as AgentTransfer['settlementStatus']) || 'pending',
    notes: row.notes as string | undefined,
    staffId: (row.staff_id as string) || undefined,
    createdAt: row.created_at as string, updatedAt: row.updated_at as string,
    createdBy: row.created_by as string | undefined,
  };
}

export const useAgentStore = create<AgentStore>((set, get) => ({
  agents: [], transfers: [], shareMovements: [], loading: false,

  loadAgents: () => {
    if (hydrateFromPrimary('store.agents.get', (d) => set(d as never))) return;
    try {
      set(loadAgentsFor(localReadContext()));
    } catch { set({ agents: [] }); }
  },

  loadTransfers: () => {
    if (hydrateFromPrimary('store.agents.get', (d) => set(d as never))) return;
    try {
      set({ ...loadAgentTransfersFor(localReadContext()), loading: false });
    } catch { set({ transfers: [], loading: false }); }
  },

  getAgent: (id) => get().agents.find(a => a.id === id),
  getTransfer: (id) => get().transfers.find(t => t.id === id),

  createAgent: (data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const id = uuid();
    let branchId: string;
    try { branchId = currentBranchId(); } catch { branchId = 'branch-main'; }

    db.run(
      `INSERT INTO agents (id, branch_id, name, company, phone, whatsapp, email, commission_rate, active, notes, customer_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [id, branchId, data.name || '', data.company || null, data.phone || null,
       data.whatsapp || null, data.email || null, data.commissionRate || 10,
       data.notes || null, data.customerId || null, now, now]
    );
    saveDatabase();
    trackInsert('agents', id, { name: data.name });
    eventBus.emit('agent.created', 'agent', id, { name: data.name });
    get().loadAgents();
    return get().getAgent(id)!;
  },

  updateAgent: (id, data) => {
    // R6C — `total_sales`/`total_commission` führt das Haus (automation-handlers, beim Verkauf). Die
    // Maske „Edit Approval" schickte beide aus dem Stand beim Öffnen zurück: ein Verkauf dazwischen
    // verschwand. Sie sind hier nicht mehr schreibbar; der Name bleibt Pflicht, wenn er genannt wird.
    const input = agentUpdateInput(data as Record<string, unknown>);
    const db = getDatabase();
    const now = new Date().toISOString();
    const fields: string[] = [];
    const values: unknown[] = [];
    const map: Record<string, string> = {
      name: 'name', company: 'company', phone: 'phone', whatsapp: 'whatsapp',
      email: 'email', commissionRate: 'commission_rate', notes: 'notes',
      customerId: 'customer_id',
    };
    for (const [k, v] of Object.entries(input)) {
      const col = map[k]; if (col) { fields.push(`${col} = ?`); values.push(v ?? null); }
    }
    if (input.active !== undefined) { fields.push('active = ?'); values.push(input.active ? 1 : 0); }
    if (fields.length === 0) return;
    fields.push('updated_at = ?'); values.push(now); values.push(id);
    db.run(`UPDATE agents SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    trackUpdate('agents', id, input);
    get().loadAgents();
  },

  deleteAgent: (id) => {
    // N1 — Referenz-Guard (wie deleteCustomer/deleteEmployee): einen Agent mit
    // Transfer-Historie NICHT hart loeschen, sonst bleiben agent_transfers + ihre
    // AGENT-Ledger-Eintraege (AGENT_TRANSFER_SOLD/SETTLEMENT) als Waisen.
    // Stattdessen deaktivieren (active=0).
    const tfCount = Number(query('SELECT COUNT(*) AS c FROM agent_transfers WHERE agent_id = ?', [id])[0]?.c || 0);
    if (tfCount > 0) {
      throw new Error(`Cannot delete agent — ${tfCount} transfer${tfCount === 1 ? '' : 's'} reference this agent. Mark as inactive instead.`);
    }
    const db = getDatabase();
    db.run(`DELETE FROM agents WHERE id = ?`, [id]);
    saveDatabase();
    trackDelete('agents', id);
    get().loadAgents();
  },

  createTransfer: (data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const id = uuid();
    let branchId: string, userId: string;
    try { branchId = currentBranchId(); userId = currentUserId(); }
    catch { branchId = 'branch-main'; userId = 'user-owner'; }

    // SYNC-SAFETY-A1 — die Nummer kommt aus dem durablen Zaehler, nicht aus MAX(Bestand)+1.
    // Der alte Weg gab die Nummer eines geloeschten Transfers erneut aus; im Aenderungslog stand
    // sie dann zweimal, und ein spaeteres Wiedereinspielen lief in den eindeutigen Index. Der
    // Zaehler wird vor der ersten Ausgabe einmalig auf die hoechste je vergebene Nummer gehoben
    // (auch nach geloeschten Transfers), danach zaehlt er nur noch hoch.
    ensureTransferSequence(db as unknown as import('@/core/sync/apply-change').SqlDb, now, new Date().getFullYear());
    const transferNumber = getNextDocumentNumber(TRANSFER_DOC_TYPE);

    // Update product status
    if (data.productId) {
      // Plan §Product §5: source_type = AGENT während Transfer
      db.run(`UPDATE products SET stock_status = 'with_agent', source_type = 'AGENT', updated_at = ? WHERE id = ?`, [now, data.productId]);
      trackProductRow(data.productId);   // LAN-Sync Phase 1b
    }

    db.run(
      `INSERT INTO agent_transfers (id, branch_id, transfer_number, agent_id, product_id,
        agent_price, minimum_price, commission_rate, commission_type, commission_value,
        settlement_model, excess_split_pct,
        status, transferred_at, return_by,
        notes, staff_id, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'transferred', ?, ?, ?, ?, ?, ?, ?)`,
      [id, branchId, transferNumber, data.agentId, data.productId,
       data.agentPrice || 0, data.minimumPrice || null, data.commissionRate || 10,
       data.commissionType || 'percent', data.commissionValue ?? null,
       // v0.7.22 — split nur explizit; excess_split_pct nur bei 'split' (sonst NULL).
       data.settlementModel || 'full',
       data.settlementModel === 'split' ? (data.excessSplitPct ?? 50) : null,
       // BUSINESS-DATE — der gewählte Tag der Übergabe (nachträglich erfasst); ohne Angabe jetzt.
       businessTimestamp(isBusinessDate(data.transferredAt) ? data.transferredAt : undefined, now),
       data.returnBy || null, data.notes || null, data.staffId || null, now, now, userId]
    );
    saveDatabase();
    trackInsert('agent_transfers', id, { agentId: data.agentId, productId: data.productId });
    eventBus.emit('agent_transfer.created', 'agent_transfer', id, { agentId: data.agentId, productId: data.productId });
    get().loadTransfers();
    return get().getTransfer(id)!;
  },

  updateTransfer: (id, data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const fields: string[] = [];
    const values: unknown[] = [];
    const map: Record<string, string> = {
      agentPrice: 'agent_price', minimumPrice: 'minimum_price', commissionRate: 'commission_rate',
      commissionType: 'commission_type', commissionValue: 'commission_value',
      commissionPaidFrom: 'commission_paid_from',
      settlementModel: 'settlement_model', excessSplitPct: 'excess_split_pct',
      status: 'status', returnBy: 'return_by', actualSalePrice: 'actual_sale_price',
      buyerInfo: 'buyer_info', commissionAmount: 'commission_amount',
      settlementAmount: 'settlement_amount',
      settlementPaidAmount: 'settlement_paid_amount',
      settlementStatus: 'settlement_status',
      notes: 'notes', soldAt: 'sold_at', returnedAt: 'returned_at', settledAt: 'settled_at',
      staffId: 'staff_id',
      // Owner 14.11.2026 — „Edit": Kunde (→ sein Approval-Konto) und Übergabetag korrigieren (`editTransferInHouse`).
      agentId: 'agent_id', transferredAt: 'transferred_at',
      // CENTRAL-C3H — gemessen: diese Zeile fehlte. `convertTransferToInvoice` ruft
      // `updateTransfer(id, { invoiceId })`, und ohne die Abbildung fiel das Feld still weg
      // (`fields.length === 0` → kein UPDATE). Der Transfer trug danach KEINEN Rechnungsbezug,
      // der eigene Riegel gegen die zweite Umwandlung konnte nie greifen, und die Forderung
      // liess sich doppelt stellen. Jeder andere Store bildet dieses Feld ab.
      invoiceId: 'invoice_id',
    };
    for (const [k, v] of Object.entries(data)) {
      const col = map[k];
      if (col) {
        fields.push(`${col} = ?`);
        // sql.js akzeptiert kein `undefined` als Bind-Wert — explizit auf null casten,
        // sonst: "Wrong API use: tried to bind a value of an unknown type (undefined)".
        values.push(v === undefined ? null : v);
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = ?'); values.push(now); values.push(id);
    db.run(`UPDATE agent_transfers SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    trackUpdate('agent_transfers', id, data);
    get().loadTransfers();
  },

  markTransferSold: (id, actualPrice, buyerInfo, acknowledgeBelowPrice, flags, opts) => {
    const transfer = get().getTransfer(id);
    if (!transfer) return;
    // STOCK-LOT-INTEGRITY — nur ein Vorgang, der noch draußen ist, wird verkauft: ein zweiter
    // Aufruf (Doppelklick, Wiederholung) verbraucht nichts ein zweites Mal. Aus der DATENBANK.
    const liveStatus = String(query('SELECT status FROM agent_transfers WHERE id = ?', [id])[0]?.status ?? '');
    if (liveStatus !== 'transferred') {
      throw new Error(`TRANSFER_NOT_OPEN: this transfer is "${liveStatus}" — only one that is still out can be sold`);
    }
    // CONSIGNMENT-AGENT — auch ein schon draußen liegender (Alt-)Vorgang verkauft keine Kommissionsware: kein Einkauf
    // beim Einlieferer, keine Provision, Lager im Hauptbuch negativ, danach ein zweiter Verkauf über „Record Sale".
    assertNotConsignmentAgentSale(transfer.productId, 'sold');
    // v0.7.22 — SSOT-Economics (core/agent/economics.ts):
    //  'full'  → settlement = actualPrice (altes Verhalten, kein Split)
    //  'split' → settlement = Our Price + Shop-Anteil am Überschuss; Kunde behält Rest.
    const econ = computeAgentTransferSale(transfer, actualPrice);
    // Verkauf UNTER Our Price (nur 'split') braucht Bestätigung — wir bekommen
    // dann nur den tatsächlichen Erlös, kein Split (User-Entscheidung: "wir tragen
    // die Differenz").
    if (econ.belowPrice && !acknowledgeBelowPrice) {
      throw new Error(
        `Sale ${actualPrice} below Our Price ${econ.ourPrice}. Confirm (acknowledgeBelowPrice=true) — we receive only the actual amount, no split.`
      );
    }
    const settlement = econ.ourSettlement;
    // v0.8.122 — der Verkaufstag: heute (wie bisher) oder ein gewählter vergangener Tag (nicht vor der Übergabe, offen).
    const now = saleDayIso(opts?.soldDate, String(query('SELECT transferred_at FROM agent_transfers WHERE id = ?', [id])[0]?.transferred_at ?? ''), 'sale');
    // STOCK-LOT-INTEGRITY — VOR jedem Schreiben: ist das Stück da? Mit Los: ein offenes Los
    // (ältestes zuerst); ohne Los: `products.quantity` ≥ 1. Sonst kein Verkauf.
    const lotTracked = hasLotHistory(transfer.productId);
    const heldLot = lotTracked
      ? (query(
          `SELECT id, unit_cost FROM stock_lots WHERE product_id = ? AND status != 'CANCELLED' AND qty_remaining >= 1 AND unit = 'pcs'
            ORDER BY acquired_at ASC, id ASC LIMIT 1`, [transfer.productId])[0] ?? null)
      : null;
    if (lotTracked && !heldLot) throw new Error(STOCK_UNAVAILABLE_MESSAGE);
    if (!lotTracked) assertLotLessStockAvailable([{ productId: transfer.productId, lotId: null, qty: 1 }]);

    get().updateTransfer(id, {
      status: 'sold', actualSalePrice: actualPrice, buyerInfo,
      // commissionAmount bleibt 0: das Feld bedeutet "Provision die WIR auszahlen"
      // (so wertet es AnalyticsPage als "Approval Commissions Paid Out"). Bei 'split'
      // zahlen wir nichts aus — der Kunde behält seinen Anteil selbst aus seinem Erlös.
      // Die Kunden-Marge ist bei Bedarf aus (actualSalePrice − settlementAmount)
      // bzw. computeAgentTransferSale().customerShare ableitbar.
      commissionAmount: 0, settlementAmount: settlement, soldAt: now,
    });

    // Update product — STOCK-LOT-INTEGRITY: der Verkauf verbraucht GENAU ein Stück, mit Nachweis
    // am Vorgang (`stock_lot_id`/`stock_taken`). Die spätere Rechnung nimmt es nicht noch einmal.
    const db = getDatabase();
    if (heldLot) {
      consumeLot(String(heldLot.id), 1);
      syncProductQuantity(transfer.productId);
    } else {
      db.run(`UPDATE products SET quantity = COALESCE(quantity, 0) - 1 WHERE id = ?`, [transfer.productId]);
    }
    db.run(
      `UPDATE products SET
         stock_status = CASE WHEN COALESCE(quantity,0) > 0 THEN stock_status ELSE 'sold' END,
         last_sale_price = ?, updated_at = ? WHERE id = ?`,
      [actualPrice, new Date().toISOString(), transfer.productId]);
    trackProductRow(transfer.productId);   // LAN-Sync Phase 1b
    db.run('UPDATE agent_transfers SET stock_lot_id = ?, stock_taken = 1 WHERE id = ?', [heldLot ? String(heldLot.id) : null, id]);
    trackChange('agent_transfers', id, 'update', {});
    if (flags) {
      writeCollection(id, {
        deductVat: flags.deductVat === true, deductCardFees: flags.deductCardFees === true,
        ...(flags.plan !== undefined ? { plannedMode: flags.plan } : {}),
      });
    }
    saveDatabase();

    // ZIEL.md §3a — Sold-Forderung ans zentrale Ledger.
    // counterparty = CUSTOMER (über agent.customerId), damit Customer-Detail
    // und Dashboard das Outstanding sehen — sonst lebt die Forderung nur im
    // Domain-Modul und ist im Customer-Ledger unsichtbar.
    const agent = get().getAgent(transfer.agentId);
    const customerId = agent?.customerId;
    if (customerId) {
      // H-01-Geschwister: Wareneinsatz (Lot-Cost) mitgeben, damit der Sold-Post
      // DR COGS / CR INVENTORY bucht. fifoCost = Cost des aeltesten aktiven Lots
      // (Agent-Sale ist 1 Stueck). Kein Lot → 0 → COGS-Guard ueberspringt.
      // STOCK-LOT-INTEGRITY — der Einstand des Loses, das dieser Verkauf verbraucht hat.
      // Ohne Los: der Einstand des Artikels (wie jede Rechnungszeile eines Artikels ohne Los).
      const soldCost = heldLot
        ? Number(heldLot.unit_cost) || 0
        : Number(query('SELECT purchase_price FROM products WHERE id = ?', [transfer.productId])[0]?.purchase_price ?? 0) || 0;
      safePost(`postAgentTransferSold(${id})`, () => {
        if (hasLedgerEntries('AGENT_TRANSFER_SOLD', id)) return;
        postAgentTransferSold({ transferId: id, amount: settlement, soldAt: now, cost: soldCost }, customerId);
      });
    }

    eventBus.emit('agent_transfer.sold', 'agent_transfer', id, { actualPrice });
  },

  markTransferReturned: (id) => {
    const transfer = get().getTransfer(id);
    if (!transfer) return;
    assertNoActiveOffsetAgainst(id, 'take the item back');
    // AGENT-HANDOFF FINAL — nur ein Vorgang, der noch draußen ist, kommt zurück (wie `transfers.mark_returned` am PC2).
    // Ein verkaufter/abgerechneter/umgewandelter gäbe sonst das Stück zurück, während Zahlung oder Rechnung stehen
    // bleiben. Aus der DATENBANK, nicht aus der geladenen Liste (eine veraltete Maske zeigt noch „transferred").
    const liveStatus = String(query('SELECT status FROM agent_transfers WHERE id = ?', [id])[0]?.status ?? '');
    if (liveStatus !== 'transferred') {
      throw new TransferActionRejected(liveStatus === 'returned' ? 'TRANSFER_ALREADY_RETURNED' : 'TRANSFER_NOT_OPEN',
        `This transfer is "${liveStatus}" — only one that is still out can come back. Nothing was changed.`);
    }
    const now = new Date().toISOString();
    // CONSIGNMENT-AGENT — wem das Stück gehört, VOR dem ersten Schreiben (unklar → nichts geschieht).
    const target = agentReturnTarget(transfer.productId);
    giveBackAgentStock(id, transfer.productId, now, target);
    get().updateTransfer(id, { status: 'returned', returnedAt: now });
    const db = getDatabase();
    // Plan §Product §5: zurück, wenn Ware vom Agent zurückkommt — CONSIGNMENT-AGENT: zu ihrem Eigentum (vorher pauschal OWN).
    db.run(`UPDATE products SET stock_status = ?, source_type = ?, updated_at = ? WHERE id = ?`,
      [target.stockStatus, target.sourceType, now, transfer.productId]);
    trackProductRow(transfer.productId);   // LAN-Sync Phase 1b
    saveDatabase();

    // ZIEL.md §3a — falls der Transfer schon im Ledger als sold gepostet war,
    // reversen wir die Forderung. Defensiv: trifft nur zu wenn ein returned
    // Pfad nach sold genutzt würde.
    safePost(`postAgentTransferSoldReversed(${id}) [returned]`, () => {
      if (!hasLedgerEntries('AGENT_TRANSFER_SOLD', id)) return;
      if (hasReversalFor('AGENT_TRANSFER_SOLD', id)) return;
      postAgentTransferSoldReversed(id, now);
    });

    eventBus.emit('agent_transfer.returned', 'agent_transfer', id, {});
  },

  markTransferSettled: (id, amount, method) => {
    if (typeof amount === 'number' && (!Number.isFinite(amount) || amount < 0)) {
      throw new Error('Settlement amount must be non-negative.');
    }
    const t = get().getTransfer(id);
    if (!t) return;
    // v0.8.121 — bei „I collected from customer" zahlt der KUNDE die Rechnung; der Agent schuldet uns nichts.
    const col = readCollection(id);
    if (col.mode === 'CUSTOMER') {
      throw new AgentShareRejected('I_COLLECTED_NO_AGENT_SETTLEMENT',
        'this transfer was invoiced as "I collected from customer" — the customer pays the invoice, the agent owes us nothing. Pay the agent share instead.');
    }
    // Vorgemerkt „I collected" ⇒ der Agent hat nicht kassiert; keine Agentenabrechnung (auch nicht von einem alten PC2).
    if (col.plannedMode === 'CUSTOMER') {
      throw new AgentShareRejected('I_COLLECTED_PLANNED',
        'this transfer is marked "I collected from customer" — the agent did not collect. Change it to "Agent collected" first. Nothing was changed.');
    }
    // CONSIGNMENT-AGENT — ein (Alt-)Agentenverkauf von Kommissionsware wird nicht abgerechnet (kein Geld, keine Buchung).
    assertNotConsignmentAgentSale(t.productId, 'settled');
    const db = getDatabase();
    const now = new Date().toISOString();
    const total = t.settlementAmount || 0;
    const prevPaid = t.settlementPaidAmount || 0;
    // Plan §Agent §4: wenn amount nicht angegeben → voll ausbuchen
    const paidNow = typeof amount === 'number' && amount > 0 ? amount : Math.max(0, total - prevPaid);
    const newPaid = Math.min(total, prevPaid + paidNow);
    const isFull = newPaid >= total - 0.005;

    // Plan §Agent §Settle+Invoice (User-Spec): Wenn der Transfer schon eine
    // Invoice hat, läuft die Bezahlung exklusiv über die Invoice — sonst
    // doppelte Banking-Buchung. Settle-Klick wird zur Invoice-Payment.
    if (t.invoiceId && paidNow > 0) {
      const inv = useInvoiceStore.getState();
      const invoice = inv.invoices.find(i => i.id === t.invoiceId);
      if (invoice) {
        // method: 'cash'/'bank' → Invoice nutzt 'cash'/'bank_transfer' Convention.
        const invMethod = method === 'bank' ? 'bank_transfer' : (method || 'cash');
        inv.recordPayment(t.invoiceId, paidNow, invMethod, isFull ? 'Final settlement (from Agent)' : 'Partial settlement (from Agent)');
      }
    } else if (paidNow > 0) {
      // Plan §8 #5 — Audit-Trail: jede Teilzahlung als eigene Zeile in agent_settlement_payments.
      // Nur wenn KEINE Invoice existiert (Legacy-Pfad) — sonst doppelte Buchung.
      const payId = uuid();
      const settleMethod: 'cash' | 'bank' = method || 'cash';
      const paidDate = now.split('T')[0];
      db.run(
        `INSERT INTO agent_settlement_payments (id, transfer_id, amount, method, paid_at, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [payId, id, paidNow, settleMethod, paidDate, isFull ? 'Final settlement' : 'Partial settlement', now]
      );
      trackInsert('agent_settlement_payments', payId, { transferId: id, amount: paidNow, method: settleMethod });

      // ZIEL.md §3a — Settlement-Cashflow ans Ledger.
      // counterparty = CUSTOMER (via agent.customerId), damit AR korrekt reduziert
      // wird — gleicher Counterparty wie der vorherige AGENT_TRANSFER_SOLD-Post.
      const settleAgent = get().getAgent(t.agentId);
      const settleCustomerId = settleAgent?.customerId;
      if (settleCustomerId) {
        safePost(`postAgentSettlementPayment(${payId})`, () => {
          if (hasLedgerEntries('AGENT_SETTLEMENT', payId)) return;
          postAgentSettlementPayment(
            { id: payId, transferId: id, amount: paidNow, method: settleMethod, paidAt: paidDate },
            settleCustomerId
          );
        });
      }
    }

    get().updateTransfer(id, {
      status: isFull ? 'settled' : 'sold',
      settlementStatus: isFull ? 'paid' : 'partial',
      settlementPaidAmount: newPaid,
      commissionPaidFrom: method ?? t.commissionPaidFrom ?? null,
      settledAt: isFull ? now : t.settledAt,
    });
    eventBus.emit('agent_transfer.settled', 'agent_transfer', id, { amount: paidNow, full: isFull });
  },

  // Plan §8 #5 — Settlement-Payment-Historie auslesen.
  getSettlementPayments: (transferId: string) => {
    try {
      const rows = query(
        `SELECT id, amount, method, paid_at, note, created_at FROM agent_settlement_payments
           WHERE transfer_id = ? ORDER BY paid_at ASC, created_at ASC`,
        [transferId]
      );
      return rows.map(r => ({
        id: r.id as string,
        amount: (r.amount as number) || 0,
        method: r.method as string,
        paidAt: r.paid_at as string,
        note: (r.note as string) || undefined,
      }));
    } catch { return []; }
  },

  cancelTransfer: (id, reason) => {
    assertNoActiveOffsetAgainst(id, 'remove the transfer');
    const transfer = get().getTransfer(id);
    if (!transfer) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'No such transfer. Nothing was changed.');
    const live = query('SELECT status, invoice_id, settlement_amount FROM agent_transfers WHERE id = ?', [id])[0];
    if (String(live?.invoice_id ?? '') !== '') {
      throw new TransferActionRejected('TRANSFER_INVOICED', 'This transfer is on an invoice — undo the conversion first. Nothing was changed.');
    }
    const now = new Date().toISOString();
    // Wem das Stück gehört, VOR dem ersten Schreiben (unklar → nichts geschieht).
    const target = agentReturnTarget(transfer.productId);
    // Der Verkauf wird an SEINEM Tag gegengebucht (Forderung, Erlös, Wareneinsatz) — streng, ohne `safePost`.
    const verkauf = hasLedgerEntries('AGENT_TRANSFER_SOLD', id);
    if (verkauf) reverseSource('AGENT_TRANSFER_SOLD', id, now, { mirrorOriginalDates: true });
    // Das Stück kommt zurück — genau sein Verbrauch, einmal (Los oder Menge), samt Eigentum und Status.
    giveBackAgentStock(id, transfer.productId, now, target);
    // Nach dem Storno schuldet der Kunde nichts mehr: Abrechnungsbetrag 0 — sonst zeigten Liste, Druckliste und das PC2-
    // Lesemodell (settlementOpenAmount) den gegengebuchten Verkauf weiter als offen. Der alte Betrag steht im Protokoll.
    get().updateTransfer(id, { status: 'cancelled', settlementAmount: 0 });
    logAuditOrThrow({
      module: 'Agent', entityType: 'agent_transfers', entityId: id, action: 'UPDATE', field: 'status',
      oldValue: { status: String(live?.status ?? transfer.status),
        settlementAmount: live?.settlement_amount === null || live?.settlement_amount === undefined ? (transfer.settlementAmount ?? null) : Number(live.settlement_amount) },
      newValue: { status: 'cancelled', settlementAmount: 0, saleReversed: verkauf, stockReturned: true, reason },
    });
    saveDatabase();
    get().loadTransfers();
  },

  deleteTransfer: (id, reason) => {
    assertNoActiveOffsetAgainst(id, 'remove the transfer');
    // AGENT-DELETE-ATOMICITY — EIN Vorgang in der Transaktion des Aufrufers (`deleteTransferOnPrimary`): jeder
    // Schritt streng, jeder Fehler wirft, der Aufrufer nimmt ALLES zurück (Stück, Buchungen, Zahlungen, Protokoll,
    // Sync). Vorher liefen die Stornos in `safePost` ohne Klammer: ein gescheiterter Storno stand nur im Log, das
    // Stück war trotzdem zurück.
    const db = getDatabase();
    const transfer = get().getTransfer(id);
    // Ohne den Vorgang kein halbes Löschen (vorher: Stornos und DELETE liefen, das Stück kam nicht zurück).
    if (!transfer) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'No such transfer — it may already be deleted. Nothing was changed.');
    const now = new Date().toISOString();

    // STOCK-LOT-INTEGRITY — ein umgewandelter Vorgang hängt an seiner Rechnung: erst die Umwandlung
    // rückgängig machen. Ein verkaufter gibt genau seinen Nachweis zurück.
    if (String(query('SELECT invoice_id FROM agent_transfers WHERE id = ?', [id])[0]?.invoice_id ?? '') !== '') {
      throw new Error('This transfer is on an invoice — undo the conversion first, then delete it.');
    }
    // CONSIGNMENT-AGENT — wem das Stück gehört, VOR dem ersten Schreiben (unklar → nichts geschieht). AGENT-HANDOFF
    // FINAL — nur, wenn wirklich ein Stück zurückkommt (Nachweis offen oder noch draußen); ein zurückgegebener
    // Vorgang fasst das Stück nicht an und wird ohne diese Frage gelöscht.
    const taken = Number(query('SELECT stock_taken FROM agent_transfers WHERE id = ?', [id])[0]?.stock_taken ?? 0) > 0;
    const target = taken || transfer.status === 'transferred' ? agentReturnTarget(transfer.productId) : null;
    if (target) giveBackAgentStock(id, transfer.productId, now, target);
    // Produkt zurück in Stock wenn nur transferred war — CONSIGNMENT-AGENT: samt Eigentum (vorher blieb `AGENT`
    // stehen, auch bei eigener Ware).
    if (target && transfer.status === 'transferred') {
      db.run(`UPDATE products SET stock_status = ?, source_type = ?, updated_at = ? WHERE id = ?`,
        [target.stockStatus, target.sourceType, now, transfer.productId]);
      trackProductRow(transfer.productId);   // LAN-Sync Phase 1b
    }

    // ZIEL.md §3a — Ledger-Buchungen aufräumen, sonst bleibt die AR-Forderung
    // (counterparty CUSTOMER) im Customer-Outstanding stehen obwohl der Transfer
    // weg ist. Reihenfolge unabhängig: Sold und Settlement sind separate sourceIds.
    // AGENT-DELETE-ATOMICITY — streng (kein `safePost`): ein lebender Zyklus wird storniert, sonst wirft es.
    const saleReversed = hasLedgerEntries('AGENT_TRANSFER_SOLD', id);
    if (saleReversed) postAgentTransferSoldReversed(id, now);

    // Alle Settlement-Payments dieses Transfers reversen — aus der DATENBANK (die Leseliste schluckte Fehler).
    const payIds = query('SELECT id FROM agent_settlement_payments WHERE transfer_id = ? ORDER BY rowid', [id]).map((r) => String(r.id));
    let paymentsReversed = 0;
    for (const payId of payIds) {
      if (!hasLedgerEntries('AGENT_SETTLEMENT', payId)) continue;
      postAgentSettlementPaymentReversed(payId);
      paymentsReversed++;
    }

    // Settlement-Payment-Rows löschen, sonst würde ein Backfill sie wieder reposten.
    db.run(`DELETE FROM agent_settlement_payments WHERE transfer_id = ?`, [id]);
    // AGENT-DELETE-SYNC — jede gelöschte Zahlungszeile reist mit (vorher ohne Eintrag: auf dem Spiegel blieb sie
    // neben dem gelöschten Vorgang stehen).
    for (const payId of payIds) trackChange('agent_settlement_payments', payId, 'delete', {});
    db.run(`DELETE FROM agent_transfers WHERE id = ?`, [id]);
    trackChange('agent_transfers', id, 'delete', {});
    // Protokoll — streng, in derselben Transaktion (vorher `trackDelete`: ein Schreibfehler wurde verschluckt).
    logAuditOrThrow({
      module: 'Agent', entityType: 'agent_transfers', entityId: id, action: 'DELETE',
      oldValue: {
        transferNumber: transfer.transferNumber, status: transfer.status, productId: transfer.productId,
        stockReturned: target !== null, saleReversed, settlementPayments: payIds.length, paymentsReversed,
        ...(reason ? { reason } : {}),
      },
    });
    saveDatabase();
    get().loadTransfers();
  },

  convertTransferToInvoice: (transferId, customerId, opts) => {
    const transfer = get().getTransfer(transferId);
    if (!transfer) throw new Error('Transfer not found.');
    if (transfer.status !== 'sold' && transfer.status !== 'settled') {
      throw new Error('Convert is only possible for sold or settled transfers.');
    }
    if (transfer.invoiceId) {
      throw new Error('This transfer was already converted to an invoice.');
    }
    if (!customerId) throw new Error('Customer is required.');
    // CONSIGNMENT-AGENT / v0.8.121 — eine verrechnete Agent-collected-Forderung wird nicht umgewandelt (die Verrechnung
    // hängt am Vorgang, nicht an einer Rechnung).
    assertNoActiveOffsetAgainst(transferId, 'create the invoice');
    // v0.8.121 — „I collected from customer": WIR haben beim Endkunden kassiert.
    if (opts?.collection === 'CUSTOMER') {
      const live = query('SELECT status, invoice_id, actual_sale_price, settlement_paid_amount FROM agent_transfers WHERE id = ?', [transferId])[0];
      const blocker = transferICollectedBlocker({
        status: String(live?.status ?? transfer.status) as AgentTransfer['status'],
        invoiceId: live?.invoice_id ? String(live.invoice_id) : null,
        actualSalePrice: Number(live?.actual_sale_price ?? 0),
        settlementPaidAmount: Number(live?.settlement_paid_amount ?? 0),
      }, { settlementPayments: get().getSettlementPayments(transferId).reduce((s, p) => s + p.amount, 0) });
      if (blocker) throw new AgentShareRejected(blocker.code, blocker.message);
      const agentOfTransfer = get().getAgent(transfer.agentId);
      if (agentOfTransfer?.customerId && agentOfTransfer.customerId === customerId) {
        throw new AgentShareRejected('I_COLLECTED_BILL_TO_AGENT',
          'with "I collected from customer" the invoice goes to the END customer, not to the agent — pick the buyer, or use "Agent collected"');
      }
      return convertICollected(transfer, customerId, { deductVat: opts.deductVat === true, deductCardFees: opts.deductCardFees === true }, opts.invoiceDate, opts.taxScheme);
    }
    // Plan §Agent §Settle+Invoice (User-Spec): bestehende Settle-Payments
    // werden in die neue Invoice migriert (statt zu blocken). Kein Geld-Verlust,
    // keine Doppelbuchung.

    // Owner 10.12.2026 — die Steuerart ist die bei „Create Invoice" gewählte (nie die des Artikels); der Einkaufspreis
    // aus dem Artikel bestimmt nur die Margin-VAT (createDirectInvoice nimmt dann den Einstand des Loses).
    const scheme = chosenTransferScheme(opts?.taxScheme, transfer.transferNumber);
    const prodRows = query(
      `SELECT id, purchase_price FROM products WHERE id = ?`,
      [transfer.productId]
    );
    const prod = prodRows[0];
    const purchasePrice = (prod?.purchase_price as number | undefined) || 0;
    const rate = scheme === 'ZERO' ? 0 : 10;

    // settlementAmount ist die brutto-Forderung an den Agent (= actualSalePrice − commission).
    // Je nach Scheme dekomponieren, damit die fertige Invoice gross == settlementAmount hat.
    const settlementGross = Number(transfer.settlementAmount || 0);
    if (settlementGross <= 0) {
      throw new Error('Settlement amount must be positive before converting to invoice.');
    }
    const netInput = scheme === 'VAT_10' ? settlementGross / (1 + rate / 100) : settlementGross;
    const calc = vatEngine.calculateNet(netInput, purchasePrice, scheme, rate);
    // v0.7.1 — NBR: MARGIN persistiert internalVat (siehe OrderDetail/InvoiceCreate).
    const persistedVat = calc.internalVatAmount ?? calc.vatAmount;

    // Invoice anlegen — eine einzelne Line mit dem Produkt-Snapshot.
    const inv = useInvoiceStore.getState();
    const invoice = inv.createDirectInvoice(
      customerId,
      [{
        productId: transfer.productId,
        ...agentHeldStock(transferId, transfer.productId),
        unitPrice: calc.netAmount,
        purchasePrice,
        taxScheme: scheme,
        vatRate: rate,
        vatAmount: persistedVat,
        lineTotal: calc.grossAmount,
      }],
      `Agent settlement · transfer ${transfer.transferNumber}`,
      // B5 — Agent-Settlement IST der kanonische, legitime Verkauf des with_agent-Stuecks →
      // den With-Agent-Guard in createDirectInvoice bewusst umgehen (opts.allowWithAgent).
      // v0.8.122 — das gewählte Rechnungsdatum (sonst heute, wie bisher).
      opts?.invoiceDate, undefined, undefined, undefined,
      { allowWithAgent: true },
    );

    // Transfer ↔ Invoice koppeln + Customer-Verknüpfung am Agent merken.
    get().updateTransfer(transferId, { invoiceId: invoice.id });
    const agent = get().getAgent(transfer.agentId);
    if (agent && !agent.customerId) {
      get().updateAgent(transfer.agentId, { customerId });
    }

    // ZIEL.md §3a — bestehenden AGENT_TRANSFER_SOLD-Post reversen, sonst doppelter
    // AR-Eintrag (einmal vom Sold + einmal von der frisch erstellten Invoice).
    safePost(`postAgentTransferSoldReversed(${transferId}) [convert]`, () => {
      if (!hasLedgerEntries('AGENT_TRANSFER_SOLD', transferId)) return;
      if (hasReversalFor('AGENT_TRANSFER_SOLD', transferId)) return;
      postAgentTransferSoldReversed(transferId, opts?.invoiceDate ? saleReversalAt(String(invoice.issuedAt ?? ""), transferId) : undefined);
    });

    // Plan §Agent §Settle+Invoice: bestehende Settle-Payments in die neue
    // Invoice migrieren, sonst zählen sie weiter parallel und Banking
    // bucht das Geld doppelt. Nach der Migration werden die alten
    // agent_settlement_payments entfernt + transfer.settlementPaidAmount
    // zurückgesetzt — die Wahrheit lebt jetzt in der Invoice.
    const existingSettlePayments = get().getSettlementPayments(transferId);
    if (existingSettlePayments.length > 0) {
      const db = getDatabase();
      // ZIEL.md §3a — bestehende Ledger-Buchungen der Settlement-Payments reversen,
      // BEVOR die Invoice-Payments gepostet werden. Sonst Doppelbuchung von cash + revenue.
      for (const sp of existingSettlePayments) {
        safePost(`postAgentSettlementPaymentReversed(${sp.id}) [convert]`, () => {
          if (!hasLedgerEntries('AGENT_SETTLEMENT', sp.id)) return;
          if (hasReversalFor('AGENT_SETTLEMENT', sp.id)) return;
          postAgentSettlementPaymentReversed(sp.id);
        });
      }
      for (const sp of existingSettlePayments) {
        const invMethod = sp.method === 'bank' ? 'bank_transfer' : (sp.method || 'cash');
        inv.recordPayment(invoice.id, sp.amount, invMethod, `Migrated from settlement (${sp.paidAt})`);
      }
      db.run('DELETE FROM agent_settlement_payments WHERE transfer_id = ?', [transferId]);
      // AGENT-PAYMENT-SYNC — jede umgezogene (gelöschte) Abrechnungszeile reist mit; sonst blieb sie auf dem Spiegel
      // neben den Rechnungszahlungen stehen.
      for (const sp of existingSettlePayments) trackChange('agent_settlement_payments', sp.id, 'delete', {});
      saveDatabase();
      get().updateTransfer(transferId, {
        settlementPaidAmount: 0,
        settlementStatus: 'pending',
        // Status zurück auf 'sold' falls vorher 'settled' — die Wahrheit über
        // den Zahlungsstand lebt jetzt in der Invoice, nicht mehr im Transfer.
        status: 'sold',
      });
    }

    // Customer-Liste neu laden, falls der UI-Convert-Flow eben einen neuen Customer erzeugt hat —
    // sonst sieht /clients den nicht.
    useCustomerStore.getState().loadCustomers();
    eventBus.emit('agent_transfer.invoice_created', 'agent_transfer', transferId, { invoiceId: invoice.id });
    return invoice;
  },

  convertTransfersToInvoice: (transferIds, customerId, taxSchemes, invoiceDate) => {
    if (!customerId) throw new Error('Customer is required.');
    if (!transferIds || transferIds.length === 0) {
      throw new Error('No transfers selected.');
    }

    // Atomische Validation VOR jeder DB-Mutation — sonst halb-konvertierte
    // Invoices wenn ein einzelner Transfer durch ein Race verknallt ist.
    for (const id of transferIds) assertNoActiveOffsetAgainst(id, 'create the invoice');
    const ts = transferIds.map(id => {
      const t = get().getTransfer(id);
      if (!t) throw new Error(`Transfer ${id} not found.`);
      if (t.status !== 'sold' && t.status !== 'settled') {
        throw new Error(`Transfer ${t.transferNumber} is not sold — cannot convert.`);
      }
      if (t.invoiceId) {
        throw new Error(`Transfer ${t.transferNumber} was already converted.`);
      }
      return t;
    });

    const agentId = ts[0].agentId;
    if (ts.some(t => t.agentId !== agentId)) {
      throw new Error('All selected transfers must belong to the same approval / agent.');
    }

    // Pro Transfer eine Invoice-Line bauen — Tax-Scheme + Margin-Mathematik
    // wie im Single-Convert-Pfad. Snapshot pro Line damit Mixed-Scheme-Invoices
    // (z.B. Watch via MARGIN + Strap via VAT_10) sauber aggregieren.
    // Owner 10.12.2026 — jede Zeile mit IHRER gewählten Steuerart; fehlt eine, wird nichts umgewandelt (vor jedem Schreiben).
    const schemeOf = new Map(ts.map(t => [t.id, chosenTransferScheme(taxSchemes?.[t.id], t.transferNumber)]));
    const lines = ts.map(t => {
      const prodRows = query(
        `SELECT id, purchase_price FROM products WHERE id = ?`,
        [t.productId]
      );
      const prod = prodRows[0];
      const scheme = schemeOf.get(t.id)!;
      const purchasePrice = (prod?.purchase_price as number | undefined) || 0;
      const rate = scheme === 'ZERO' ? 0 : 10;
      const settlementGross = Number(t.settlementAmount || 0);
      if (settlementGross <= 0) {
        throw new Error(`Settlement amount must be positive for transfer ${t.transferNumber}.`);
      }
      const netInput = scheme === 'VAT_10' ? settlementGross / (1 + rate / 100) : settlementGross;
      const calc = vatEngine.calculateNet(netInput, purchasePrice, scheme, rate);
      // v0.7.1 — NBR: MARGIN persistiert internalVat.
      const persistedVat = calc.internalVatAmount ?? calc.vatAmount;
      return {
        productId: t.productId,
        ...agentHeldStock(t.id, t.productId),
        unitPrice: calc.netAmount,
        purchasePrice,
        taxScheme: scheme,
        vatRate: rate,
        vatAmount: persistedVat,
        lineTotal: calc.grossAmount,
      };
    });

    const inv = useInvoiceStore.getState();
    const noteRefs = ts.map(t => t.transferNumber).join(', ');
    const invoice = inv.createDirectInvoice(
      customerId,
      lines,
      `Combined agent settlement · transfers ${noteRefs}`,
      // B5 — Bulk-Agent-Settlement: legitimer Verkauf der with_agent-Stuecke → Guard umgehen.
      invoiceDate, undefined, undefined, undefined,
      { allowWithAgent: true },
    );

    // Pro Transfer: invoiceId koppeln + bestehende Settle-Payments in die
    // neue Invoice migrieren (sonst Doppelbuchung).
    const db = getDatabase();
    for (const t of ts) {
      get().updateTransfer(t.id, { invoiceId: invoice.id });

      // ZIEL.md §3a — bestehenden AGENT_TRANSFER_SOLD-Post reversen, sonst
      // doppelter AR-Eintrag pro Transfer.
      safePost(`postAgentTransferSoldReversed(${t.id}) [bulk-convert]`, () => {
        if (!hasLedgerEntries('AGENT_TRANSFER_SOLD', t.id)) return;
        if (hasReversalFor('AGENT_TRANSFER_SOLD', t.id)) return;
        // Mit gewähltem Datum AM RECHNUNGSTAG zurück (wie beim Einzel-Umwandeln), sonst stünde der Erlös bis heute doppelt.
        postAgentTransferSoldReversed(t.id, invoiceDate ? saleReversalAt(String(invoice.issuedAt ?? ''), t.id) : undefined);
      });

      const sps = get().getSettlementPayments(t.id);
      if (sps.length > 0) {
        // ZIEL.md §3a — vor invoice_payments-Posting die alten AGENT_SETTLEMENT-Buchungen reversen.
        for (const sp of sps) {
          safePost(`postAgentSettlementPaymentReversed(${sp.id}) [bulk-convert]`, () => {
            if (!hasLedgerEntries('AGENT_SETTLEMENT', sp.id)) return;
            if (hasReversalFor('AGENT_SETTLEMENT', sp.id)) return;
            postAgentSettlementPaymentReversed(sp.id);
          });
        }
        for (const sp of sps) {
          const invMethod = sp.method === 'bank' ? 'bank_transfer' : (sp.method || 'cash');
          inv.recordPayment(invoice.id, sp.amount, invMethod, `Migrated from settlement ${t.transferNumber} (${sp.paidAt})`);
        }
        db.run('DELETE FROM agent_settlement_payments WHERE transfer_id = ?', [t.id]);
        // AGENT-PAYMENT-SYNC — wie beim Einzel-Umwandeln: jede gelöschte Abrechnungszeile reist mit.
        for (const sp of sps) trackChange('agent_settlement_payments', sp.id, 'delete', {});
        get().updateTransfer(t.id, {
          settlementPaidAmount: 0,
          settlementStatus: 'pending',
          status: 'sold',
        });
      }
    }
    saveDatabase();

    // Customer-Verknüpfung am Agent merken (falls nicht schon).
    const agent = get().getAgent(agentId);
    if (agent && !agent.customerId) {
      get().updateAgent(agentId, { customerId });
    }

    useCustomerStore.getState().loadCustomers();
    for (const t of ts) {
      eventBus.emit('agent_transfer.invoice_created', 'agent_transfer', t.id, { invoiceId: invoice.id, bulk: true });
    }
    return invoice;
  },

  // Auto-Account-Anlage (User-Spec): vom Customer aus einen Agent-Account
  // finden oder anlegen. Ein Customer hat 0..1 Agent-Account.
  findOrCreateAgentForCustomer: (customerId) => {
    if (!customerId) throw new Error('customerId is required.');
    // 1) Schnell: im geladenen State suchen.
    let existing = get().agents.find(a => a.customerId === customerId);
    // 2) Robust: falls nicht im State, gegen die DB prüfen. Ohne diesen Schritt
    //    legte ein veralteter/leerer in-memory State (Reload-Race, zweiter Tab,
    //    Sync, separate Modul-Instanz) einen ZWEITEN Agent für denselben Customer
    //    an → doppelte Approval-Karten. Ein Customer = genau ein Approval-Agent.
    if (!existing) {
      const rows = query(`SELECT id FROM agents WHERE customer_id = ? LIMIT 1`, [customerId]);
      if (rows.length > 0) {
        get().loadAgents();
        existing = get().agents.find(a => a.customerId === customerId);
      }
    }
    if (existing) {
      // Ist der Agent inaktiv (nach voller Settlement-History), reaktivieren —
      // ein neuer Transfer macht den Account wieder lebendig.
      if (!existing.active) get().updateAgent(existing.id, { active: true });
      return existing;
    }
    const customer = useCustomerStore.getState().customers.find(c => c.id === customerId);
    if (!customer) throw new Error('Customer not found.');
    const fullName = customerFullName(customer)
      || customer.firstName || customer.lastName || 'Client';
    return get().createAgent({
      name: fullName,
      company: customer.company,
      phone: customer.phone,
      whatsapp: customer.whatsapp,
      email: customer.email,
      customerId: customer.id,
      // Commission-Logik wurde entfernt — der gespeicherte Wert ist nur ein
      // Default-Stub, damit DB-NOT-NULL-Constraints (commission_rate REAL) tragen.
      commissionRate: 0,
    });
  },

  createTransferForCustomer: ({ customerId, productId, ourPrice, returnBy, transferredAt, notes, staffId, settlementModel, excessSplitPct, deductVat, deductCardFees, collectionPlan }) => {
    const agent = get().findOrCreateAgentForCustomer(customerId);
    const created = get().createTransfer({
      agentId: agent.id,
      productId,
      agentPrice: ourPrice,
      returnBy,
      transferredAt,
      notes,
      staffId,
      // v0.7.22 — Abrechnungsmodell durchreichen (default 'full').
      settlementModel: settlementModel || 'full',
      excessSplitPct,
      // Commission-Logik wurde entfernt — Stub-Werte, damit DB-Spalten gefüllt sind.
      commissionType: 'percent',
      commissionRate: 0,
      commissionValue: 0,
    });
    // v0.8.121 — die Abzüge und die Vormerkung der Abrechnungsart (Standard: nichts gewählt ⇒ keine Zeile, wie bisher).
    if (deductVat === true || deductCardFees === true || collectionPlan) {
      writeCollection(created.id, {
        deductVat: deductVat === true, deductCardFees: deductCardFees === true,
        ...(collectionPlan ? { plannedMode: collectionPlan } : {}),
      });
    }
    return created;
  },

  undoTransferInvoiceConvert: (transferId, branchIdArg) => {
    // R6E — vorher LÖSCHTE dieser Weg die Rechnung hart (`deleteInvoice`: Beleg, Zeilen, Nummer
    // fort) und koppelte die Transfers ab; die Forderung aus dem Agenten-Verkauf, die die
    // Umwandlung storniert hatte, kam nie zurück — der Transfer stand „sold" ohne Forderung. Und
    // er las Transfer und Rechnung aus den GELADENEN Listen. Jetzt, alles aus der DATENBANK und in
    // der Transaktion des Aufrufers (`undoTransferConversionInHouse`):
    //   1. die Rechnung wird STORNIERT (`reverseInvoiceInHouse`), der Beleg bleibt als CANCELLED;
    //   2. das Stück bleibt, wie der Agenten-Verkauf es hinterlassen hat (s. u.);
    //   3. die Verkaufsforderung steht wieder, wo die Umwandlung sie storniert hatte;
    //   4. ALLE Transfers dieser Rechnung (Sammelrechnung) sind wieder ohne Rechnung — genau der
    //      Stand vor der Umwandlung.
    const branchId = branchIdArg ?? currentBranchId();
    const t = query('SELECT id, invoice_id FROM agent_transfers WHERE id = ? AND branch_id = ?', [transferId, branchId])[0];
    if (!t) throw new TransferActionRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch');
    const invoiceId = String(t.invoice_id ?? '');
    if (!invoiceId) throw new TransferActionRejected('TRANSFER_NOT_CONVERTED', 'This transfer has no linked invoice.');
    // v0.8.121 — „I collected": nur ohne Auszahlung, Verrechnung oder Rückzahlung des Agentenanteils (sonst stünde Geld an
    // den Agenten ohne Grund). Der Anteil selbst geht mit der stornierten Rechnung auf 0 zurück (unten).
    const icollected = readCollection(transferId).mode === 'CUSTOMER';
    if (icollected && shareStateOfTransfer(transferId).hasSettlement) {
      throw new AgentShareRejected('I_COLLECTED_SHARE_SETTLED',
        'the agent share of this transfer was already paid, offset or repaid — reverse that first, then undo the conversion');
    }
    // Bulk-Convert: mehrere Transfers können auf dieselbe Invoice zeigen — ALLE werden entkoppelt,
    // sonst hingen sie an einer stornierten Rechnung.
    const geteilt = query(
      'SELECT id, product_id FROM agent_transfers WHERE invoice_id = ? AND branch_id = ? ORDER BY created_at, id',
      [invoiceId, branchId],
    );
    const inv = query('SELECT id, branch_id, status, paid_amount FROM invoices WHERE id = ?', [invoiceId])[0];
    if (inv && String(inv.branch_id ?? '') !== branchId) {
      throw new TransferActionRejected('INVOICE_NOT_FOUND', 'the invoice of this transfer is not in this branch');
    }
    // Die bestehende Regel: mit einer Zahlung kein Undo (würde doppelt buchen).
    if (inv && Number(inv.paid_amount ?? 0) > 0.005) {
      throw new TransferActionRejected('TRANSFER_INVOICE_PAID',
        'The invoice already has a payment — undo is not allowed (it would book twice). Delete the payment first, then undo.');
    }
    const now = new Date().toISOString();
    let invoiceReversed = false;
    let receivablesRestored = 0;
    if (inv && String(inv.status ?? '') !== 'CANCELLED') {
      // Das Stück hat der Agenten-VERKAUF aus dem Bestand genommen (`markTransferSold`: Menge −1,
      // bei 0 „sold"), nicht die Rechnung. Der Storno der Rechnung gibt ihr Los zurück (richtig —
      // vor der Umwandlung war es unberührt) und rechnet die Menge dabei aus den Losen neu; das
      // hebt die Entnahme des Verkaufs auf. Also: Menge und Status des Stücks bleiben, wie sie vor
      // dem Storno waren — die Umwandlung hatte sie nicht verändert.
      const produktIds = [...new Set(geteilt.map((g) => String(g.product_id ?? '')).filter(Boolean))];
      const stuecke = produktIds
        .map((pid) => query('SELECT id, quantity, stock_status FROM products WHERE id = ?', [pid])[0])
        .filter((p): p is Record<string, unknown> => !!p);
      reverseInvoiceInHouse(invoiceId, branchId, {
        requireNoReturns: {
          code: 'TRANSFER_INVOICE_HAS_RETURNS',
          message: 'this invoice has a return or credit note — cancel the return first, then undo the conversion',
        },
      });
      invoiceReversed = true;
      const db = getDatabase();
      for (const p of stuecke) {
        const jetzt = query('SELECT quantity, stock_status FROM products WHERE id = ?', [String(p.id)])[0];
        if (jetzt && Number(jetzt.quantity ?? 0) === Number(p.quantity ?? 0) && String(jetzt.stock_status ?? '') === String(p.stock_status ?? '')) continue;
        db.run('UPDATE products SET quantity = ?, stock_status = ?, updated_at = ? WHERE id = ?',
          [p.quantity ?? null, p.stock_status ?? null, now, String(p.id)]);
        trackProductRow(String(p.id));
      }
      for (const g of geteilt) {
        if (verkaufsforderungWiederStellen(String(g.id), now)) receivablesRestored++;
      }
    }
    // Fehlt die Rechnung oder ist sie schon storniert, ist sie bereits umgekehrt — dann geht, wie
    // bisher, nur die Verknüpfung.
    for (const g of geteilt) {
      get().updateTransfer(String(g.id), { invoiceId: undefined });
    }
    if (icollected) {
      // Zurück auf „Agent collected" (der Stand vor der Umwandlung) — der Agentenanteil geht als Differenz auf 0.
      writeCollection(transferId, { mode: 'AGENT', invoiceId: null });
      reconcileAgentShare(transferId);
    }
    if (inv) {
      for (const g of geteilt) {
        eventBus.emit('agent_transfer.invoice_undone', 'agent_transfer', String(g.id), { invoiceId });
      }
    }
    return { invoiceId, transferIds: geteilt.map((g) => String(g.id)), invoiceReversed, receivablesRestored };
  },
}));

/**
 * CENTRAL-UI-PARITY R2A — die gemeinsame Ladefunktion fuer Agenten.
 *
 * Zustandsfrei: kein `set`, kein `get`, kein `currentBranchId()`. Die Filiale kommt aus dem
 * Ausweis, den der Aufrufer mitbringt — am Primary aus der eigenen Sitzung, aus der Ferne aus dem
 * geprueften Absender.
 */
export function loadAgentsFor(ctx: BusinessReadContext): { agents: Agent[] } {
  const rows = query('SELECT * FROM agents WHERE branch_id = ? ORDER BY name', [ctx.branchId]);
  return { agents: rows.map(rowToAgent) };
}

/**
 * CENTRAL-UI-PARITY R2A — die gemeinsame Ladefunktion fuer Agenten-Transfers.
 *
 * Zustandsfrei: kein `set`, kein `get`, kein `currentBranchId()`. Die Filiale kommt aus dem
 * Ausweis, den der Aufrufer mitbringt — am Primary aus der eigenen Sitzung, aus der Ferne aus dem
 * geprueften Absender.
 */
export function loadAgentTransfersFor(ctx: BusinessReadContext): { transfers: AgentTransfer[]; shareMovements: AgentShareMovement[] } {
  const rows = query('SELECT * FROM agent_transfers WHERE branch_id = ? ORDER BY created_at DESC', [ctx.branchId]);
  // v0.8.121 — Abrechnungsart, Abzüge und Agentenanteil reisen mit (am Primary aus der Datenbank, am PC2 über
  // `store.agents.get`) — dieselbe Anzeige auf beiden Rechnern. Ältere Clients ignorieren die Zusatzfelder.
  const movements = shareMovements({ branchId: ctx.branchId });
  const byTransfer = new Map<string, AgentShareMovement[]>();
  for (const m of movements) { const l = byTransfer.get(m.transferId) ?? []; l.push(m); byTransfer.set(m.transferId, l); }
  const offsets = new Map<string, number>();
  for (const m of movements) {
    if (m.kind === 'OFFSET' && !m.reversedAt && m.targetTransferId) offsets.set(m.targetTransferId, (offsets.get(m.targetTransferId) ?? 0) + m.amount);
  }
  const transfers = rows.map((row) => {
    const t = rowToTransfer(row);
    const col = readCollection(t.id);
    t.collectionMode = col.mode;
    t.deductVat = col.deductVat;
    t.deductCardFees = col.deductCardFees;
    if (col.plannedMode) t.collectionPlan = col.plannedMode;
    const list = byTransfer.get(t.id);
    if (col.mode === 'CUSTOMER' || list) t.agentShare = shareStateOf(list ?? []);
    const off = offsets.get(t.id);
    if (off) t.agentOffsetReceived = Math.round(off * 1000) / 1000;
    return t;
  });
  return { transfers, shareMovements: movements };
}
