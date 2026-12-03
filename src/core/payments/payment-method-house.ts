// ════════════════════════════════════════════════════════════════════════════
// v0.8.123 — „Change payment method" an den Masken: am Primary die Hausfolge (exklusiv, EINE Transaktion, danach
// durabel), am PC2 derselbe geprüfte Auftrag `payments.change_method` an den Primary.
// ════════════════════════════════════════════════════════════════════════════
import { isClientMode } from '@/core/bridge/client-mode';
import { runOnPrimary } from '@/core/data/primary-action';
import { currentBranchId, currentUserId } from '@/core/db/helpers';
import {
  changePaymentMethodInHouse, PaymentMethodChangeRejected,
  type PaymentMethodChanged, type PaymentMethodChangeRequest,
} from './payment-method-change';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useExpenseStore } from '@/stores/expenseStore';
import { useRepairStore } from '@/stores/repairStore';
import { useOrderStore } from '@/stores/orderStore';
import { useOrderPaymentStore } from '@/stores/orderPaymentStore';

export const OP_PAYMENTS_CHANGE_METHOD = 'payments.change_method';

function neuLesen(documentId?: string): void {
  try { useInvoiceStore.getState().loadInvoices(); } catch { /* Maske nicht geladen */ }
  try { usePurchaseStore.getState().loadPurchases(); } catch { /* dito */ }
  try { useExpenseStore.getState().loadExpenses(); } catch { /* dito */ }
  try { useRepairStore.getState().loadRepairs(); } catch { /* dito */ }
  try { useOrderStore.getState().loadOrders(); } catch { /* dito */ }
  if (documentId) { try { useOrderPaymentStore.getState().loadPayments(documentId); } catch { /* dito */ } }
}

/** Der Auftrag vom zweiten Rechner — nur Kennungen, Weg, Karte, Grund, Fassung. */
export function paymentMethodChangeBody(req: PaymentMethodChangeRequest): Record<string, unknown> {
  return {
    kind: req.kind, paymentId: req.paymentId, newMethod: req.newMethod,
    ...(req.newMethod === 'card' ? { cardBrand: req.cardBrand ?? 'normal' } : {}),
    reason: req.reason.trim(), expectedRevision: req.expectedRevision,
  };
}

/** Am Primary: die Hausfolge in EINER Klammer. Am PC2 nie lokal (kein Datenbestand). */
export function changePaymentMethodOnPrimary(req: PaymentMethodChangeRequest, documentId?: string): Promise<PaymentMethodChanged> {
  if (isClientMode()) {
    return Promise.reject(new PaymentMethodChangeRejected('PAYMENT_METHOD_PRIMARY_ONLY', 'this happens on the main computer — this window has no business database'));
  }
  return runOnPrimary(
    () => changePaymentMethodInHouse(req, { branchId: currentBranchId(), userId: currentUserId(), now: new Date().toISOString() }),
    () => neuLesen(documentId),
  );
}
