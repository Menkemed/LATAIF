// Approval-Zeilen — reine Regeln, geteilt von Druck (agent-print-helpers) und Excel (approval-workbook):
// welcher Filter welche Transfers zeigt, wie der Status heißt, und was ein Transfer an Geld bedeutet.
// Ohne Store, ohne DB — unter node testbar.
import type { AgentTransfer, Invoice } from '@/core/models/types';
import type { ItemListFilter } from '@/core/pdf/itemListPdf';
import { agentReceivableOf, isCustomerCollected } from './agent-overview.ts';

export function filterApprovalTransfers(transfers: AgentTransfer[], filter: ItemListFilter): AgentTransfer[] {
  switch (filter) {
    case 'sold':     return transfers.filter(t => t.status === 'sold' || t.status === 'settled');
    case 'open':     return transfers.filter(t => t.status === 'transferred');
    case 'returned': return transfers.filter(t => t.status === 'returned');
    default:         return transfers.slice();
  }
}

export function approvalStatusLabel(t: AgentTransfer, invoice?: Invoice): string {
  if (t.status === 'returned') return 'Returned';
  if (t.status === 'transferred') return 'On Approval';
  // v0.8.124 — „I collected from customer": die Rechnung gehört dem Endkunden; ihr Zahlstand ist kein Agentenstatus.
  if (isCustomerCollected(t) && (t.status === 'sold' || t.status === 'settled')) return 'Sold (I collected)';
  if (t.invoiceId && invoice) {
    const paid = invoice.paidAmount || 0;
    const gross = invoice.grossAmount || 0;
    if (gross > 0 && paid >= gross - 0.005) return 'Settled';
    if (paid > 0.005) return 'Partially Paid';
    return 'Unpaid';
  }
  return t.status.charAt(0).toUpperCase() + t.status.slice(1);
}

export const isApprovalSold = (t: AgentTransfer): boolean => t.status === 'sold' || t.status === 'settled';
/** Zurück im Lager: zurückgegeben, oder ein Verkauf, der per „Remove" storniert wurde. */
export const isApprovalBack = (t: AgentTransfer): boolean => t.status === 'returned' || t.status === 'cancelled';

export interface ApprovalRowMoney {
  /** „Our Price" — was wir mindestens bekommen wollen. */
  ourPrice: number;
  /** Verkaufspreis beim Endkunden, falls erfasst. */
  salePrice: number | null;
  /** Unsere Forderung AN DEN AGENTEN — nur bei verkauften „Agent collected"-Stücken (Rechnung an den Agenten brutto,
   *  sonst Abrechnungsbetrag). „I collected" und stornierte Rechnungen: keine Agentenforderung (null). */
  amountDue: number | null;
  paid: number | null;
  outstanding: number | null;
}

/**
 * Geld eines Transfers. Forderung, Bezahlt und Offen gibt es NUR bei verkauften Stücken — ein Stück, das noch beim
 * Kunden liegt oder zurück ist, schuldet niemand (wie „Outstanding" auf der Approval-Seite).
 */
export function approvalRowMoney(t: AgentTransfer, invoice?: Invoice): ApprovalRowMoney {
  const base = { ourPrice: t.agentPrice || 0, salePrice: t.actualSalePrice ?? null };
  // v0.8.124 — dieselbe Regel wie Übersicht/Detail/Statement (core/agents/agent-overview.ts). Vorher stand bei
  // „I collected" die KUNDENrechnung (z. B. 250) als Forderung an den Agenten im Druck und im Excel.
  const rec = isApprovalSold(t) ? agentReceivableOf(t, (iid) => (invoice && iid === t.invoiceId ? invoice : undefined)) : null;
  if (!rec) return { ...base, amountDue: null, paid: null, outstanding: null };
  return { ...base, amountDue: rec.amount, paid: rec.paid, outstanding: rec.open };
}
