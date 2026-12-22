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
import { localDay } from '@/core/ledger/correction-dates';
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

/**
 * Sammelrechnung aus Approval-Verkäufen: wie oben, aber auch TEILBEZAHLT. Die Zahlungen sind eigene Buchungen (Quelle
 * PAYMENT) und werden nicht angefasst; der neue Rechnungstag darf deshalb nicht nach der ersten Zahlung liegen. Gesperrt
 * bleiben voll bezahlt (auch: schon einmal, Endnummer/Enddatum vergeben), storniert, Retoure, Gutschrift. Die Fälligkeit
 * bleibt stehen — also auch kein Rechnungstag nach ihr.
 */
export function planOpenInvoiceDateMove(invoiceId: string, day: string, branchId: string): InvoiceDatePlan {
  const inv = query(`SELECT id, status, gross_amount, paid_amount, final_issued_at, number_finalized_at, due_at, invoice_number
    FROM invoices WHERE id = ? AND branch_id = ?`, [invoiceId, branchId])[0];
  if (!inv) throw new InvoiceActionRejected('INVOICE_NOT_FOUND', 'the invoice is missing — nothing was changed');
  const st = String(inv.status ?? '');
  const nr = String(inv.invoice_number ?? '');
  if (st === 'CANCELLED') throw new InvoiceActionRejected('INVOICE_DATE_CANCELLED', `invoice ${nr} is cancelled — nothing was changed`);
  const zurueck = Number(query(
    `SELECT (SELECT COUNT(*) FROM sales_returns WHERE invoice_id = ? AND status != 'REJECTED')
          + (SELECT COUNT(*) FROM credit_notes WHERE invoice_id = ? AND status != 'CANCELLED') AS c`, [invoiceId, invoiceId])[0]?.c ?? 0);
  if (zurueck > 0 || st === 'RETURNED') {
    throw new InvoiceActionRejected('SALE_DATE_INVOICE_HAS_RETURNS', `invoice ${nr} has a return or credit note — nothing was changed`);
  }
  const zahlungen = query('SELECT amount, received_at FROM payments WHERE invoice_id = ?', [invoiceId]);
  const bezahlt = Math.max(Number(inv.paid_amount) || 0, zahlungen.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  if (st === 'FINAL' || inv.final_issued_at || inv.number_finalized_at || bezahlt >= (Number(inv.gross_amount) || 0) - 0.005) {
    throw new InvoiceActionRejected('SALE_DATE_INVOICE_FULLY_PAID', `invoice ${nr} is (or was) fully paid — its date is not changed here. Nothing was changed.`);
  }
  for (const p of zahlungen) {
    const tag = localDay(String(p.received_at ?? ''));
    if (!tag) throw new InvoiceActionRejected('SALE_DATE_PAYMENT_UNREADABLE', `a payment of invoice ${nr} has no readable date — nothing was changed`);
    if (tag < day) {
      throw new InvoiceActionRejected('SALE_DATE_AFTER_PAYMENT', `invoice ${nr} has a payment dated ${tag} — the invoice date cannot be after it. Nothing was changed.`);
    }
  }
  const faellig = String(inv.due_at ?? '').slice(0, 10);
  if (faellig && day > faellig) {
    throw new InvoiceActionRejected('SALE_DATE_AFTER_DUE', `invoice ${nr} is due on ${faellig} — the invoice date cannot be after it. Nothing was changed.`);
  }
  return { invoiceId, invoiceNumber: nr, issuedAt: `${day}T00:00:00.000Z`, activeDays: activeSourceDates('INVOICE', invoiceId) };
}

/** Was die Rechnung im Hauptbuch netto bewegt, je Konto, Gegenpartei, Zeile und Steuerart — in Fils. */
function rechnungsSaldo(invoiceId: string): string {
  return JSON.stringify(query(
    `SELECT account, counterparty_type AS t, counterparty_id AS c, source_line_id AS l, tax_scheme_snapshot AS s,
            SUM(CASE WHEN direction = 'DEBIT' THEN CAST(ROUND(amount * 1000) AS INTEGER) ELSE -CAST(ROUND(amount * 1000) AS INTEGER) END) AS f
       FROM ledger_entries WHERE source_module = 'INVOICE' AND source_id = ?
      GROUP BY account, t, c, l, s HAVING f != 0 ORDER BY account, t, c, l, s`, [invoiceId]));
}

const tageZwischen = (a: string, b: string): number => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 86_400_000);

/** Schreibt die Verschiebung (Plan vorher geprüft). Gibt zurück, ob die Buchung neu gebucht wurde. */
export function moveUnpaidInvoiceDate(plan: InvoiceDatePlan, branchId: string, nowIso: string,
  audit: { reason: string; via: string; detail?: { old: unknown; new: unknown } }, opts: { keepDueDate?: boolean } = {}): boolean {
  const inv = query('SELECT issued_at, due_at FROM invoices WHERE id = ?', [plan.invoiceId])[0];
  const altIssued = String(inv?.issued_at ?? '');
  const altDue = inv?.due_at ? String(inv.due_at) : null;
  const frist = altDue && altIssued ? tageZwischen(altIssued, altDue) : null;
  const neuDue = opts.keepDueDate ? altDue : frist !== null ? new Date(Date.parse(plan.issuedAt.slice(0, 10)) + frist * 86_400_000).toISOString().slice(0, 10) : altDue;
  const vorher = vatFingerprint(plan.invoiceId);
  const saldoVorher = rechnungsSaldo(plan.invoiceId);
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
    // Sammelrechnung — nur der Tag darf sich bewegen: weicht ein Betrag ab, bricht alles ab (der Aufrufer rollt zurück).
    if (opts.keepDueDate && rechnungsSaldo(plan.invoiceId) !== saldoVorher) {
      throw new InvoiceActionRejected('INVOICE_REBOOK_DIFFERS', `invoice ${plan.invoiceNumber} would be booked with other amounts than before — nothing was changed`);
    }
  }
  assertVatUnchanged(branchId, vorher, vatFingerprint(plan.invoiceId));
  logAuditOrThrow({ module: 'Invoice', entityType: 'invoices', entityId: plan.invoiceId, action: 'UPDATE', field: 'issued_at',
    oldValue: { issuedAt: altIssued, dueAt: altDue, ...(audit.detail ? { sales: audit.detail.old } : {}) },
    newValue: { issuedAt: plan.issuedAt, dueAt: neuDue, reason: audit.reason, via: audit.via, ...(audit.detail ? { sales: audit.detail.new } : {}) } });
  return neuGebucht;
}
