// ════════════════════════════════════════════════════════════════════════════
// v0.8.124 — EINE Berechnung der Agentenübersicht (Kachel in Approvals, Agentendetail, Statement, Approval-Druck
// und -Excel). Rein aus den geladenen Listen (Primary == PC2: Transfers mit Abrechnungsart und Agentenanteil
// kommen über `loadAgentTransfersFor` bzw. `store.agents.get`). Schreibt und bucht nichts.
//
// Getrennt — nie gegeneinander verrechnet:
//   • Total Given      — Our Price aller Stücke beim/vom Agenten (ohne zurückgegebene/stornierte).
//   • Total Sold       — der tatsächliche gültige Verkaufspreis (actualSalePrice), nicht die Abrechnung.
//   • Agent Receivable — was der AGENT uns schuldet: „Agent collected" ohne Rechnung (Abrechnung − bezahlt/
//                        verrechnet) bzw. mit Rechnung an den Agenten (offener Rechnungsbetrag).
//   • Agent Payable    — was WIR dem Agenten schulden: offener Agentenanteil aus „I collected from customer".
//   • Agent Reclaim    — zu viel ausgezahlter Anteil, den der Agent zurückzahlen muss (eigene Zahl).
//   • Customer Receivable — „I collected": die offene Kundenrechnung. Sie gehört dem Kundenkonto des Endkunden,
//                        ist nur Information und NIE Teil der Agentenforderung.
// Geldbewegungen getrennt: vom Agenten erhalten (Eingang), mit Agentenanteil verrechnet, an den Agenten
// ausgezahlt (Ausgang), vom Agenten zurückgezahlt (Eingang). Stornierte Rechnungen zählen nirgends (kein
// Verkauf, keine Forderung); stornierte Anteilsbewegungen sind schon in `agentShare` ausgeschlossen.
// Consignment ist ein eigenes Modul und kommt hier nicht vor.
// ════════════════════════════════════════════════════════════════════════════
import type { AgentTransfer } from '@/core/models/types';

export interface AgentInvoiceInfo { status: string; grossAmount: number; paidAmount: number }
export type AgentInvoiceLookup = (invoiceId: string) => AgentInvoiceInfo | undefined;

export interface AgentReceivableRow { t: AgentTransfer; amount: number; paid: number; open: number; viaInvoice: boolean }
export interface AgentShareRow { t: AgentTransfer; share: number; paid: number; offset: number; repaid: number; outstanding: number }

export interface AgentOverview {
  itemsWithAgent: number;
  totalGiven: number;
  totalSold: number;
  agentReceivable: number;
  agentPayable: number;
  agentReclaim: number;
  customerReceivable: number;
  /** Eingang: vom Agenten für „Agent collected" erhalten (ohne Verrechnungen). */
  receivedFromAgent: number;
  /** Mit einem Agentenanteil verrechnet (kein Geldfluss). */
  offsetAgainstShare: number;
  /** Ausgang: an den Agenten ausgezahlter Anteil. */
  paidToAgent: number;
  /** Eingang: vom Agenten zurückgezahlter Anteil. */
  repaidByAgent: number;
  receivableRows: AgentReceivableRow[];
  shareRows: AgentShareRow[];
}

const R3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;
const EPS = 0.0005;

/** „I collected from customer" (Kundenrechnung an den Endkunden). */
export const isCustomerCollected = (t: AgentTransfer): boolean => t.collectionMode === 'CUSTOMER';

const isSold = (t: AgentTransfer) => t.status === 'sold' || t.status === 'settled';

/** Die verknüpfte Rechnung zählt nicht, wenn sie storniert ist (der Verkauf gilt dann nicht). */
function liveInvoice(t: AgentTransfer, invoiceOf?: AgentInvoiceLookup): { inv?: AgentInvoiceInfo; cancelled: boolean } {
  if (!t.invoiceId) return { cancelled: false };
  const inv = invoiceOf?.(t.invoiceId);
  return { inv, cancelled: inv?.status === 'CANCELLED' };
}

/** Forderung an den Agenten für EINEN Transfer („Agent collected"), oder null (kein Agent-collected-Verkauf). */
export function agentReceivableOf(t: AgentTransfer, invoiceOf?: AgentInvoiceLookup): AgentReceivableRow | null {
  if (!isSold(t) || isCustomerCollected(t)) return null;
  const { inv, cancelled } = liveInvoice(t, invoiceOf);
  if (cancelled) return null;
  if (t.invoiceId) {
    // Umgewandelt in eine Rechnung an den Agenten: dort laufen Zahlung und Rest.
    if (!inv) return null;
    const amount = R3(inv.grossAmount), paid = R3(inv.paidAmount);
    return { t, amount, paid, open: R3(Math.max(0, amount - paid)), viaInvoice: true };
  }
  const amount = R3((t.settlementAmount ?? t.actualSalePrice ?? t.agentPrice) || 0);
  const paid = R3(t.status === 'settled' || t.settlementStatus === 'paid' ? amount : (t.settlementPaidAmount || 0));
  return { t, amount, paid, open: R3(Math.max(0, amount - paid)), viaInvoice: false };
}

export function agentOverview(transfers: readonly AgentTransfer[], invoiceOf?: AgentInvoiceLookup): AgentOverview {
  let totalGiven = 0, totalSold = 0, customerReceivable = 0, receivedGross = 0, offsetAgainstShare = 0;
  let itemsWithAgent = 0;
  const receivableRows: AgentReceivableRow[] = [];
  const shareRows: AgentShareRow[] = [];
  for (const t of transfers) {
    if (t.status === 'transferred') itemsWithAgent++;
    // Owner 14.11.2026 — ein stornierter Transfer ist wie ein zurückgegebener wieder im Lager.
    if (t.status !== 'returned' && t.status !== 'cancelled') totalGiven += t.agentPrice || 0;
    const { inv, cancelled } = liveInvoice(t, invoiceOf);
    if (isSold(t) && !cancelled) totalSold += (t.actualSalePrice ?? t.settlementAmount ?? t.agentPrice) || 0;
    const rec = agentReceivableOf(t, invoiceOf);
    if (rec) {
      receivableRows.push(rec);
      receivedGross += rec.paid;
      if (!rec.viaInvoice) offsetAgainstShare += t.agentOffsetReceived || 0;
    }
    if (isCustomerCollected(t) && t.invoiceId && inv && !cancelled) {
      customerReceivable += Math.max(0, (inv.grossAmount || 0) - (inv.paidAmount || 0));
    }
    if (t.agentShare && (isCustomerCollected(t) || t.agentShare.share !== 0 || t.agentShare.hasSettlement)) {
      shareRows.push({ t, ...t.agentShare });
    }
  }
  let agentPayable = 0, agentReclaim = 0, paidToAgent = 0, repaidByAgent = 0;
  for (const r of shareRows) {
    if (r.outstanding > 0) agentPayable += r.outstanding; else agentReclaim += -r.outstanding;
    paidToAgent += r.paid;
    repaidByAgent += r.repaid;
  }
  const agentReceivable = receivableRows.reduce((s, r) => s + r.open, 0);
  return {
    itemsWithAgent,
    totalGiven: R3(totalGiven),
    totalSold: R3(totalSold),
    agentReceivable: R3(agentReceivable),
    agentPayable: R3(agentPayable),
    agentReclaim: R3(agentReclaim),
    customerReceivable: R3(customerReceivable),
    receivedFromAgent: R3(Math.max(0, receivedGross - offsetAgainstShare)),
    offsetAgainstShare: R3(offsetAgainstShare),
    paidToAgent: R3(paidToAgent),
    repaidByAgent: R3(repaidByAgent),
    receivableRows: receivableRows.filter((r) => r.open > EPS || r.paid > EPS),
    shareRows,
  };
}
