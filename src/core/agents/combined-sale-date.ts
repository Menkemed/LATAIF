// ════════════════════════════════════════════════════════════════════════════
// „Correct sale date" einer SAMMELRECHNUNG aus Approval-Verkäufen (nachträglich erfasster Verkauf).
//
// Rechnungstag und die Verkaufstage ihrer Artikel werden zusammen berichtigt — ohne Storno, mit derselben Nummer. Jeder
// Artikel wird mit SEINEM Verkaufstag genannt (vollständig): nichts wird still vereinheitlicht, nichts fehlt.
//
// Geändert: `invoices.issued_at`, `agent_transfers.sold_at`, die Buchung der Rechnung (an ihren Tagen zurück, zum neuen Tag
// neu — dieselben Beträge, geprüft) und das schon zurückgenommene Verkaufspaar (unten). NICHT geändert: Nummer, Fälligkeit,
// Zahlungen (`received_at`), `final_issued_at`, `created_at`, Kunde, Zeilen, Lager, Einstand, Partneranteile.
//
// Das Verkaufspaar: „Mark as Sold" bucht die Forderung am Verkaufstag, die Umwandlung nimmt sie am Rechnungstag zurück. Rückt
// nur der Rechnungstag vor, stünden Verkauf UND Rechnung dazwischen doppelt. Deshalb wandert das Paar mit — nur mit neuen
// Buchungen, alte bleiben stehen; über alle Tage bleibt seine Summe null.
//
// Nur am Primary; alles in der Transaktion des Aufrufers (`runOnPrimary`): ganz oder gar nicht.
// ════════════════════════════════════════════════════════════════════════════
import { query, currentBranchId } from '@/core/db/helpers';
import { isClientMode } from '@/core/bridge/client-mode';
import { runOnPrimary } from '@/core/data/primary-action';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { hasLedgerEntries, postAgentTransferSold, reverseSource, watchLedgerPosts } from '@/core/ledger/posting';
import { correctionDateIssue, localDay, type CorrectionDate } from '@/core/ledger/correction-dates';
import { watchSyncTracks } from '@/core/sync/sync-service';
import { planOpenInvoiceDateMove, moveUnpaidInvoiceDate, type InvoiceDatePlan } from '@/core/invoices/invoice-date-move';
import { assertNoActiveOffsetAgainst, shareMovements } from '@/core/agents/agent-share';
import { TransferActionRejected, transferCorrectionReason } from '@/core/agents/transfer-rules';
import { useAgentStore } from '@/stores/agentStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useProductStore } from '@/stores/productStore';

export interface CombinedDateInput {
  invoiceId: string;
  /** Neuer Rechnungstag (JJJJ-MM-TT). */
  invoiceDate: string;
  /** ALLE Transfers der Rechnung mit ihrem Verkaufstag (unverändert = der bisherige). */
  saleDates: Readonly<Record<string, string>>;
  reason: string;
  /** Die Fassungen, die der Mensch gesehen hat. */
  expected?: { invoice?: number; transfers?: Readonly<Record<string, number | undefined>> };
}

export interface CombinedDateCorrected {
  invoiceId: string;
  invoiceNumber: string;
  invoiceFrom: string;
  invoiceTo: string;
  /** Die Transfers, deren Verkaufstag sich geändert hat. */
  sales: Array<{ transferId: string; from: string; to: string }>;
  invoiceRebooked: boolean;
}

const nein = (code: string, message: string): TransferActionRejected => new TransferActionRejected(code, message);
const istTag = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
  && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;

/** Das zurückgenommene Verkaufspaar eines Transfers: wo es heute steht und was es bucht. */
interface Verkaufspaar { von: string | null; bis: string | null; amount: number; cost: number; customerId: string }

function verkaufspaar(transferId: string, nummer: string): Verkaufspaar | null {
  const zeilen = query(
    `SELECT account, direction, amount, counterparty_id, occurred_at, transaction_id, reverses_entry_id FROM ledger_entries
      WHERE source_module = 'AGENT_TRANSFER_SOLD' AND source_id = ? ORDER BY recorded_at, rowid`, [transferId]);
  if (zeilen.length === 0) return null;   // Agent ohne Kunde beim Verkauf: es gab nie eine Forderung
  if (hasLedgerEntries('AGENT_TRANSFER_SOLD', transferId)) {
    throw nein('COMBINED_SALE_STILL_BOOKED', `the sale of ${nummer} is still booked next to the invoice — it has to be reconciled first. Nothing was changed.`);
  }
  const ar = zeilen.filter((z) => z.account === 'ACCOUNTS_RECEIVABLE');
  const original = [...ar].reverse().find((z) => z.direction === 'DEBIT' && !z.reverses_entry_id);
  if (!original) throw nein('TRANSFER_SALE_UNREADABLE', `the sale posting of ${nummer} has no receivable — nothing was changed`);
  const cogs = zeilen.find((z) => z.transaction_id === original.transaction_id && z.account === 'COGS' && z.direction === 'DEBIT' && !z.reverses_entry_id);
  const fils = Math.round((Number(original.amount) || 0) * 1000);
  // Je Kalendertag die Summe: ein Paar am selben Tag (oder ein schon zurückgenommenes) hinterlässt nichts.
  const tage = new Map<string, { f: number; iso: string }>();
  for (const z of ar) {
    const iso = String(z.occurred_at);
    const tag = localDay(iso) ?? iso.slice(0, 10);
    const t = tage.get(tag) ?? { f: 0, iso };
    t.f += (z.direction === 'DEBIT' ? 1 : -1) * Math.round((Number(z.amount) || 0) * 1000);
    tage.set(tag, t);
  }
  const offen = [...tage.values()].filter((t) => t.f !== 0);
  const plus = offen.find((t) => t.f === fils), minus = offen.find((t) => t.f === -fils);
  if (offen.length !== 0 && !(offen.length === 2 && plus && minus)) {
    throw nein('TRANSFER_SALE_UNREADABLE', `the sale posting of ${nummer} cannot be read clearly — nothing was changed`);
  }
  return { von: plus?.iso ?? null, bis: minus?.iso ?? null, amount: Number(original.amount) || 0, cost: Number(cogs?.amount ?? 0),
    customerId: String(original.counterparty_id ?? '') };
}

interface PaarPlan { transferId: string; paar: Verkaufspaar; aufheben: boolean; neu: { von: string; bis: string } | null }

function planPaar(transferId: string, nummer: string, soldIso: string, issuedIso: string): PaarPlan | null {
  const paar = verkaufspaar(transferId, nummer);
  if (!paar) return null;
  // Wie beim Umwandeln: zurück am Rechnungstag, nie vor dem Verkaufszeitpunkt.
  const bis = soldIso > issuedIso ? soldIso : issuedIso;
  const neu = localDay(soldIso) === localDay(bis) ? null : { von: soldIso, bis };
  const gleich = (a: string | null, b: string | null): boolean => (a ? localDay(a) : null) === (b ? localDay(b) : null);
  if (gleich(paar.von, neu?.von ?? null) && gleich(paar.bis, neu?.bis ?? null)) return null;
  return { transferId, paar, aufheben: !!paar.von, neu };
}

function bucheZeitraum(p: PaarPlan, von: string, bis: string, reason: string): void {
  postAgentTransferSold({ transferId: p.transferId, amount: p.paar.amount, soldAt: von, cost: p.paar.cost }, p.paar.customerId);
  reverseSource('AGENT_TRANSFER_SOLD', p.transferId, bis, { metadata: { correction: 'combined-sale-date', reason } });
}

/** Die Berichtigung — in der Transaktion des Aufrufers. Jede Sperre wird hier geprüft, vor dem ersten Schreiben. */
export function correctCombinedSaleDatesInHouse(input: CombinedDateInput, branchId: string): CombinedDateCorrected {
  if (isClientMode()) {
    throw nein('TRANSFER_PRIMARY_ONLY', 'the sale date is corrected on the main computer — this window has no business database');
  }
  const reason = transferCorrectionReason(input.reason);
  const { invoiceId, invoiceDate, saleDates } = input;
  const heute = localDay(new Date().toISOString())!;
  if (!istTag(invoiceDate)) throw nein('INVOICE_DATE_INVALID', 'choose the invoice date (YYYY-MM-DD)');
  if (invoiceDate > heute) throw nein('INVOICE_DATE_FUTURE', 'the invoice date cannot be in the future');

  const inv = query('SELECT issued_at, revision FROM invoices WHERE id = ? AND branch_id = ?', [invoiceId, branchId])[0];
  if (!inv) throw nein('INVOICE_NOT_FOUND', 'no such invoice in this branch');
  const geaendert = (was: string): TransferActionRejected => nein('RECORD_CHANGED', `${was} changed since you opened it — reopen it and try again. Nothing was changed.`);
  if (input.expected?.invoice !== undefined && Number(inv.revision ?? 0) !== input.expected.invoice) throw geaendert('this invoice');

  const rows = query(`SELECT id, revision, status, sold_at, transferred_at, transfer_number, branch_id, settlement_paid_amount
    FROM agent_transfers WHERE invoice_id = ? ORDER BY created_at, id`, [invoiceId]);
  if (rows.length < 2 || rows.some((r) => String(r.branch_id ?? '') !== branchId)) {
    throw nein('NOT_A_COMBINED_INVOICE', 'this is not a combined approval invoice of this branch — nothing was changed');
  }
  const ids = rows.map((r) => String(r.id));
  if (Object.keys(saleDates).length !== ids.length || ids.some((id) => !Object.hasOwn(saleDates, id))) {
    throw nein('COMBINED_ITEMS_CHANGED', 'the items of this invoice changed since you opened it — reopen it and try again. Nothing was changed.');
  }

  const verkaeufe = rows.map((r) => {
    const id = String(r.id), nummer = String(r.transfer_number ?? ''), from = String(r.sold_at ?? '');
    const seen = input.expected?.transfers?.[id];
    if (seen !== undefined && Number(r.revision ?? 0) !== seen) throw geaendert(nummer);
    if (String(r.status ?? '') !== 'sold') throw nein('SALE_DATE_NOT_SOLD', `${nummer} is not an open sold transfer — nothing was changed`);
    const day = saleDates[id];
    if (!istTag(day)) throw nein('SALE_DATE_INVALID', `${nummer}: choose the sale date (YYYY-MM-DD)`);
    if (day > heute) throw nein('SALE_DATE_FUTURE', `${nummer}: the sale date cannot be in the future`);
    const uebergabe = String(r.transferred_at ?? '').slice(0, 10);
    if (uebergabe && day < uebergabe) throw nein('SALE_DATE_BEFORE_TRANSFER', `${nummer}: the sale date cannot be before the transfer date (${uebergabe})`);
    if (day > invoiceDate) throw nein('INVOICE_DATE_BEFORE_SALE', `the invoice date cannot be before the sale date of ${nummer} (${day})`);
    // Zahlungen stehen nach der Umwandlung an der Rechnung. Eine am Transfer wäre ein Widerspruch — dann nichts anfassen.
    if ((Number(r.settlement_paid_amount) || 0) > 0.0005
      || query('SELECT 1 FROM agent_settlement_payments WHERE transfer_id = ? LIMIT 1', [id]).length > 0) {
      throw nein('SALE_DATE_HAS_PAYMENTS', `${nummer} has settlement payments of its own — nothing was changed`);
    }
    if (shareMovements({ transferId: id }).some((m) => !m.reversedAt)) {
      throw nein('SALE_DATE_SHARE_SETTLED', `${nummer} carries an agent share — nothing was changed`);
    }
    assertNoActiveOffsetAgainst(id, 'correct the sale date');
    const moved = from.slice(0, 10) !== day;
    return { id, nummer, from, moved, to: moved ? `${day}T12:00:00.000Z` : from };
  });

  const altIssued = String(inv.issued_at ?? '');
  const rechnungBewegt = altIssued.slice(0, 10) !== invoiceDate;
  const bewegt = verkaeufe.filter((v) => v.moved);
  if (!rechnungBewegt && bewegt.length === 0) throw nein('SALE_DATE_UNCHANGED', 'these are already the recorded dates — nothing was changed');

  // Die Rechnungsregeln gelten IMMER — auch wenn nur Verkaufstage wandern (keine bezahlte, retournierte, stornierte Rechnung).
  let plan: InvoiceDatePlan;
  try { plan = planOpenInvoiceDateMove(invoiceId, invoiceDate, branchId); }
  catch (e) { const x = e as { code?: string; message?: string }; throw nein(x.code ?? 'INVOICE_DATE_REJECTED', x.message ?? String(e)); }
  const issuedIso = rechnungBewegt ? plan.issuedAt : altIssued;

  const paare = verkaeufe.map((v) => planPaar(v.id, v.nummer, v.to, issuedIso)).filter((p): p is PaarPlan => !!p);
  // Auch ohne eigene Buchung: kein alter und kein neuer Geschäftstag in einer zugemachten Periode.
  const tage: CorrectionDate[] = [
    ...plan.activeDays.map((iso) => ({ iso, what: 'the reversal of this invoice' })),
    { iso: altIssued, what: 'this invoice' }, { iso: issuedIso, what: 'the invoice' },
    ...bewegt.flatMap((v) => [{ iso: v.from, what: `the sale of ${v.nummer}` }, { iso: v.to, what: `the sale of ${v.nummer}` }]),
    ...paare.flatMap((p) => [p.aufheben ? p.paar.von : null, p.aufheben ? p.paar.bis : null, p.neu?.von ?? null, p.neu?.bis ?? null]
      .filter((x): x is string => !!x).map((iso) => ({ iso, what: 'the sale before the invoice' }))),
  ].filter((t) => !!t.iso);
  const issue = correctionDateIssue(branchId, tage);
  if (issue) throw nein(issue.code, issue.message);

  // ── Ab hier wird geschrieben ──
  const now = new Date().toISOString();
  frischLesen();
  const buchung = watchLedgerPosts('correct combined sale date');
  const abgleich = watchSyncTracks('correct combined sale date');

  for (const v of bewegt) useAgentStore.getState().updateTransfer(v.id, { soldAt: v.to });
  const alt = verkaeufe.map((v) => ({ transferId: v.id, transfer: v.nummer, soldAt: v.from }));
  const neu = verkaeufe.map((v) => ({ transferId: v.id, transfer: v.nummer, soldAt: v.to }));
  const invoiceRebooked = rechnungBewegt
    ? moveUnpaidInvoiceDate(plan, branchId, now, { reason, via: 'correct sale date (combined invoice)', detail: { old: alt, new: neu } }, { keepDueDate: true })
    : false;
  for (const p of paare) {
    if (p.aufheben) bucheZeitraum(p, p.paar.bis!, p.paar.von!, reason);
    if (p.neu) bucheZeitraum(p, p.neu.von, p.neu.bis, reason);
  }
  for (const v of bewegt) {
    logAuditOrThrow({ module: 'Agent', entityType: 'agent_transfers', entityId: v.id, action: 'UPDATE', field: 'sold_at',
      oldValue: { soldAt: v.from, invoiceIssuedAt: altIssued },
      newValue: { soldAt: v.to, invoiceIssuedAt: issuedIso, reason, invoiceId, invoiceNumber: plan.invoiceNumber, invoiceRebooked } });
  }
  buchung();
  abgleich();
  return { invoiceId, invoiceNumber: plan.invoiceNumber, invoiceFrom: altIssued, invoiceTo: issuedIso,
    sales: bewegt.map((v) => ({ transferId: v.id, from: v.from, to: v.to })), invoiceRebooked };
}

function frischLesen(): void {
  useAgentStore.getState().loadAgents();
  useAgentStore.getState().loadTransfers();
  useCustomerStore.getState().loadCustomers();
  useInvoiceStore.getState().loadInvoices();
  useProductStore.getState().loadProducts();
}

/** Am Primary — exklusiv, EINE Transaktion, danach dauerhaft gespeichert. */
export function correctCombinedSaleDatesOnPrimary(input: CombinedDateInput): Promise<CombinedDateCorrected> {
  if (isClientMode()) {
    return Promise.reject(nein('TRANSFER_PRIMARY_ONLY', 'the sale date is corrected on the main computer — this window has no business database'));
  }
  return runOnPrimary(() => correctCombinedSaleDatesInHouse(input, currentBranchId()), frischLesen);
}
