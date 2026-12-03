// ════════════════════════════════════════════════════════════════════════════
// v0.8.122 — das Datum einer UNBEZAHLTEN Rechnung verschieben, die Nummer bleibt („Correct sale date" eines Agentenverkaufs).
//
// Wie jede Rechnungskorrektur periodengerecht: alle lebenden Buchungen der Rechnung an IHREN Tagen gegengebucht, neu zum
// neuen Rechnungstag (dieselben Zeilen, Beträge, Steuer, Einstand). Fälligkeit um dieselben Tage verschoben. Ein
// gemeldetes Quartal darf sich nicht still ändern (`assertVatUnchanged`). In der Transaktion des Aufrufers.
// Nur für eine Rechnung ohne Zahlung, ohne Retoure/Gutschrift, keine Endrechnung — sonst ein verständliches Nein.
// ════════════════════════════════════════════════════════════════════════════
import { getDatabase } from '@/core/db/database';
import { query } from '@/core/db/helpers';
import { trackUpdate } from '@/core/sync/track';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { activeSourceDates, hasLedgerEntries, postInvoiceIssued, reverseSource } from '@/core/ledger/posting';
import { vatFingerprint, assertVatUnchanged } from '@/core/tax/vat-period-lock';
import { InvoiceActionRejected } from '@/core/invoices/invoice-cancel';
import { useInvoiceStore } from '@/stores/invoiceStore';

export interface InvoiceDatePlan {
  invoiceId: string;
  invoiceNumber: string;
  /** Neues `issued_at` (Mitternacht UTC wie jedes gewählte Rechnungsdatum). */
  issuedAt: string;
  /** Die lebenden Buchungstage der Rechnung (für die Perioden- und Stichtagsprüfung des Aufrufers). */
  activeDays: string[];
}

/** Rein lesend: darf das Datum dieser Rechnung verschoben werden? Wirft das Nein (Code + Satz). */
export function planUnpaidInvoiceDateMove(invoiceId: string, day: string, branchId: string): InvoiceDatePlan {
  const inv = query('SELECT id, status, paid_amount, final_issued_at, invoice_number FROM invoices WHERE id = ? AND branch_id = ?', [invoiceId, branchId])[0];
  if (!inv) throw new InvoiceActionRejected('INVOICE_NOT_FOUND', 'the invoice is missing — nothing was changed');
  const st = String(inv.status ?? '');
  const nr = String(inv.invoice_number ?? '');
  if (st === 'CANCELLED') throw new InvoiceActionRejected('INVOICE_DATE_CANCELLED', `invoice ${nr} is cancelled — nothing was changed`);
  const bezahlt = (Number(inv.paid_amount) || 0) > 0.0005
    || Number(query('SELECT COUNT(*) AS n FROM payments WHERE invoice_id = ?', [invoiceId])[0]?.n ?? 0) > 0;
  if (bezahlt || st === 'FINAL' || inv.final_issued_at) {
    throw new InvoiceActionRejected('SALE_DATE_INVOICE_PAID', `invoice ${nr} already has payments — the date of a paid invoice is not changed here. Nothing was changed.`);
  }
  const zurueck = Number(query(
    `SELECT (SELECT COUNT(*) FROM sales_returns WHERE invoice_id = ? AND status != 'REJECTED')
          + (SELECT COUNT(*) FROM credit_notes WHERE invoice_id = ? AND status != 'CANCELLED') AS c`, [invoiceId, invoiceId])[0]?.c ?? 0);
  if (zurueck > 0) throw new InvoiceActionRejected('SALE_DATE_INVOICE_HAS_RETURNS', `invoice ${nr} has a return or credit note — nothing was changed`);
  return { invoiceId, invoiceNumber: nr, issuedAt: `${day}T00:00:00.000Z`, activeDays: activeSourceDates('INVOICE', invoiceId) };
}

const tageZwischen = (a: string, b: string): number => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 86_400_000);

/** Schreibt die Verschiebung (Plan vorher geprüft). Gibt zurück, ob die Buchung neu gebucht wurde. */
export function moveUnpaidInvoiceDate(plan: InvoiceDatePlan, branchId: string, nowIso: string, audit: { reason: string; via: string }): boolean {
  const inv = query('SELECT issued_at, due_at FROM invoices WHERE id = ?', [plan.invoiceId])[0];
  const altIssued = String(inv?.issued_at ?? '');
  const altDue = inv?.due_at ? String(inv.due_at) : null;
  const frist = altDue && altIssued ? tageZwischen(altIssued, altDue) : null;
  const neuDue = frist !== null ? new Date(Date.parse(plan.issuedAt.slice(0, 10)) + frist * 86_400_000).toISOString().slice(0, 10) : altDue;
  const vorher = vatFingerprint(plan.invoiceId);
  getDatabase().run('UPDATE invoices SET issued_at = ?, due_at = ?, updated_at = ? WHERE id = ?', [plan.issuedAt, neuDue, nowIso, plan.invoiceId]);
  trackUpdate('invoices', plan.invoiceId, { issuedAt: plan.issuedAt, dueAt: neuDue });
  let neuGebucht = false;
  if (hasLedgerEntries('INVOICE', plan.invoiceId)) {
    reverseSource('INVOICE', plan.invoiceId, nowIso, { mirrorOriginalDates: true });
    useInvoiceStore.getState().loadInvoices();
    const fresh = useInvoiceStore.getState().getInvoice(plan.invoiceId);
    if (!fresh) throw new InvoiceActionRejected('INVOICE_NOT_FOUND', 'the invoice could not be reloaded — nothing was changed');
    postInvoiceIssued(fresh);
    neuGebucht = true;
  }
  assertVatUnchanged(branchId, vorher, vatFingerprint(plan.invoiceId));
  logAuditOrThrow({ module: 'Invoice', entityType: 'invoices', entityId: plan.invoiceId, action: 'UPDATE', field: 'issued_at',
    oldValue: { issuedAt: altIssued, dueAt: altDue }, newValue: { issuedAt: plan.issuedAt, dueAt: neuDue, reason: audit.reason, via: audit.via } });
  return neuGebucht;
}
