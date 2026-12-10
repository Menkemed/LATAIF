/**
 * RELEASE B — die Primary-Masken dieser Geld- und Löschvorgänge riefen die Store-Aktion bisher
 * OHNE Transaktion (`useSharedWrites().ok(…, { local })` bzw. direkt im Klick). Ein Fehler mitten im
 * Vorgang ließ einen Teilstand stehen, der schon im Changelog stand (B2-G1.0 §11.3, C1–C3).
 *
 * Hier derselbe Vorgang über den vorhandenen Anschluss `runOnPrimary`: exklusiv, EINE Transaktion,
 * erst nach dem Commit durabel. Zusammen mit `ledgerPostOrLog` (Pflichtbuchungen werden in einer
 * Transaktion weitergereicht) gilt: ganz oder gar nicht, und die Maske sieht das Nein.
 * Keine neue Fachlogik — die Store-Aktionen bleiben die eine Hausfolge.
 */
import { runOnPrimary } from '@/core/data/primary-action';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useOrderPaymentStore, type OrderPayment } from '@/stores/orderPaymentStore';
import { useOrderStore } from '@/stores/orderStore';
import { useSalesReturnStore } from '@/stores/salesReturnStore';
import { useCreditNoteStore } from '@/stores/creditNoteStore';
import { useRepairStore } from '@/stores/repairStore';
import { useConsignmentStore } from '@/stores/consignmentStore';
import { useProductStore } from '@/stores/productStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useDebtStore } from '@/stores/debtStore';
import { useGoldStore } from '@/stores/goldStore';
import { useOfferStore } from '@/stores/offerStore';
import { useAgentStore } from '@/stores/agentStore';

const leise = (fn: () => void): void => { try { fn(); } catch { /* Neuladen darf das Ergebnis nicht ändern */ } };

/** Rechnung: eine Zahlung löschen (Beleg, Hauptbuch-Storno, Guthaben/Verrechnungen). */
export function deleteInvoicePaymentOnPrimary(paymentId: string, invoiceId: string): Promise<void> {
  return runOnPrimary(() => { useInvoiceStore.getState().deletePayment(paymentId, invoiceId); },
    () => leise(() => useInvoiceStore.getState().loadInvoices()));
}

/** Rechnung löschen. */
export function deleteInvoiceOnPrimary(invoiceId: string): Promise<void> {
  return runOnPrimary(() => { useInvoiceStore.getState().deleteInvoice(invoiceId); }, () => leise(() => {
    useInvoiceStore.getState().loadInvoices();
    useProductStore.getState().loadProducts();
  }));
}

/** Auftrag: eine Anzahlung buchen. */
export function addOrderPaymentOnPrimary(p: Omit<OrderPayment, 'id' | 'createdAt'>): Promise<OrderPayment> {
  return runOnPrimary(() => useOrderPaymentStore.getState().addPayment(p), () => leise(() => {
    useOrderPaymentStore.getState().loadPayments(p.orderId);
    useOrderStore.getState().loadOrders();
  }));
}

/** Auftrag: eine Anzahlung löschen. */
export function deleteOrderPaymentOnPrimary(paymentId: string, orderId: string): Promise<void> {
  return runOnPrimary(() => { useOrderPaymentStore.getState().deletePayment(paymentId, orderId); }, () => leise(() => {
    useOrderPaymentStore.getState().loadPayments(orderId);
    useOrderStore.getState().loadOrders();
  }));
}

/** Retoure: Erstattung auszahlen (genehmigt die Retoure und legt die Gutschrift an, falls noch nicht geschehen). */
export function recordRefundPaymentOnPrimary(
  ...args: Parameters<ReturnType<typeof useSalesReturnStore.getState>['recordRefundPayment']>
): Promise<void> {
  return runOnPrimary(() => { useSalesReturnStore.getState().recordRefundPayment(...args); }, () => leise(() => {
    useSalesReturnStore.getState().loadReturns();
    useCreditNoteStore.getState().loadCreditNotes();
    useInvoiceStore.getState().loadInvoices();
  }));
}

/** Gutschrift löschen. */
export function deleteCreditNoteOnPrimary(creditNoteId: string): Promise<void> {
  return runOnPrimary(() => { useCreditNoteStore.getState().deleteCreditNote(creditNoteId); }, () => leise(() => {
    useCreditNoteStore.getState().loadCreditNotes();
    useInvoiceStore.getState().loadInvoices();
  }));
}

/** Reparatur löschen. */
export function deleteRepairOnPrimary(repairId: string): Promise<void> {
  return runOnPrimary(() => { useRepairStore.getState().deleteRepair(repairId); }, () => leise(() => {
    useRepairStore.getState().loadRepairs();
    useProductStore.getState().loadProducts();
  }));
}

/** Kommission löschen. */
export function deleteConsignmentOnPrimary(consignmentId: string): Promise<void> {
  return runOnPrimary(() => { useConsignmentStore.getState().deleteConsignment(consignmentId); }, () => leise(() => {
    useConsignmentStore.getState().loadConsignments();
    useProductStore.getState().loadProducts();
  }));
}

// ── v0.8.132 — die übrigen C-Löschwege und die Agenten-Transfers aus B2-G1.0 §11.3 / §12.3 ──────────────────────
// Dieselbe Klammer wie oben: die Store-Aktion bleibt die eine Hausfolge (Prüfungen, Löschregeln, Changelog);
// `runOnPrimary` macht sie zu EINER Handlung — ein Fehler mitten im Vorgang nimmt alles zurück, die Maske sieht das Nein.

/** Kunde löschen (Verweise der Lieferanten-/Partnerrolle werden gelöst, der Kunde gelöscht). */
export function deleteCustomerOnPrimary(customerId: string): Promise<void> {
  return runOnPrimary(() => { useCustomerStore.getState().deleteCustomer(customerId); },
    () => leise(() => useCustomerStore.getState().loadCustomers()));
}

/** Schuld/Darlehen löschen (Rückbuchungen der Zahlungen und des Darlehens, Zahlungen und Kopf). */
export function deleteDebtOnPrimary(debtId: string): Promise<void> {
  return runOnPrimary(() => { useDebtStore.getState().deleteDebt(debtId); },
    () => leise(() => useDebtStore.getState().loadDebts()));
}

/** Goldverbindlichkeit löschen (gebuchter Wert geht mit). */
export function deleteGoldPayableOnPrimary(payableId: string): Promise<void> {
  return runOnPrimary(() => { useGoldStore.getState().deleteGoldPayable(payableId); },
    () => leise(() => useGoldStore.getState().loadGoldPayables()));
}

/** Angebot löschen (Zeilen, Artikel zurück auf Lager, sofern kein anderes offenes Angebot sie führt). */
export function deleteOfferOnPrimary(offerId: string): Promise<void> {
  return runOnPrimary(() => { useOfferStore.getState().deleteOffer(offerId); }, () => leise(() => {
    useOfferStore.getState().loadOffers();
    useProductStore.getState().loadProducts();
  }));
}

/** Artikel löschen (nur ohne Verknüpfungen; Upload-Beleg und Foto-Verknüpfungen gehen mit). */
export function deleteProductOnPrimary(productId: string): Promise<void> {
  return runOnPrimary(() => { useProductStore.getState().deleteProduct(productId); },
    () => leise(() => useProductStore.getState().loadProducts()));
}

/** Mehrere Artikel löschen — die verknüpften bleiben und werden gemeldet; die übrigen in EINER Handlung. */
export function deleteProductsOnPrimary(productIds: string[]): Promise<{ deleted: string[]; blocked: { id: string; reason: string }[] }> {
  return runOnPrimary(() => useProductStore.getState().deleteProducts(productIds),
    () => leise(() => useProductStore.getState().loadProducts()));
}

/** Agenten-Transfer: verkauft (Status, Forderung, Artikel, Agentenzähler). */
export function markTransferSoldOnPrimary(
  ...args: Parameters<ReturnType<typeof useAgentStore.getState>['markTransferSold']>
): Promise<void> {
  return runOnPrimary(() => { useAgentStore.getState().markTransferSold(...args); }, () => leise(() => {
    useAgentStore.getState().loadTransfers();
    useAgentStore.getState().loadAgents();
    useProductStore.getState().loadProducts();
  }));
}

/** Agenten-Transfer: zurück (Status, Artikel zurück ins Lager, etwaige Forderung zurückgenommen). */
export function markTransferReturnedOnPrimary(transferId: string): Promise<void> {
  return runOnPrimary(() => { useAgentStore.getState().markTransferReturned(transferId); }, () => leise(() => {
    useAgentStore.getState().loadTransfers();
    useAgentStore.getState().loadAgents();
    useProductStore.getState().loadProducts();
  }));
}
