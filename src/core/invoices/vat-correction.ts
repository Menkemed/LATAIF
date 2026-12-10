// ════════════════════════════════════════════════════════════════════════════
// Owner 10.12.2026 — „Correct VAT" (nur ADMIN, Pflichtgrund; am Primary und vom PC2 — geprüft und gespeichert am Primary).
//
// Eine falsch gewählte Steuerart (ZERO / MARGIN / VAT_10) einer ausgestellten Rechnung wird je Rechnungszeile berichtigt —
// auch bei gemischten, unbezahlten, teilweise und voll bezahlten Rechnungen. Keine Debit Note, keine Credit Note.
//
// Unverändert bleiben: Bruttobetrag jeder Zeile und der Rechnung (Kundenforderung), Zahlungen und Zahlwege, Nummer und
// Rechnungsdatum, Bestand und Einstand (Wareneinsatz), der Betrag des Einlieferers. Neu gerechnet — ausschließlich mit den
// bestehenden Funktionen von `vatEngine` und `vatRateFor` — werden VAT, Netto, Gewinn (Kopf-Schnappschüsse) und über den
// bestehenden Abgleich der offene Agentenanteil („I collected"); Margin mit negativer Marge ergibt VAT 0.
//   VAT 10 %  → `calculateStandardVAT(brutto)`: VAT aus dem Brutto gezogen, Netto = Brutto − VAT (Brutto bleibt auf den Fils)
//   Margin    → `marginVatOfLine(brutto, Einstand, Menge)`: dieselbe Zahl wie Anlegen, NBR-Export und Berichte
//   Zero      → VAT 0, Netto = Brutto
// Hauptbuch: alle Buchungen der Rechnung an ihren Originaltagen gegengebucht, neu zum Rechnungstag (wie jede
// Rechnungskorrektur, `sold-line-cost-correction`). Historie: `invoice_edits` (kind VAT) + Audit je Rechnung.
//
// Abgewiesen — VOR jedem Schreiben: kein ADMIN · kein Grund · alte Fassung · Entwurf/Storno · Rückgabe oder Gutschrift ·
// Korrektur-Guthaben an der Rechnung · keine tatsächliche Änderung · ausgezahlter/verrechneter Agentenanteil · Buchungs-
// stichtag · eingereichtes oder bezahltes VAT-Quartal (Buchungstage und Quartal der Endrechnung).
// Diese Datei öffnet, schließt und rollt nie selbst zurück — die Klammer gehört dem Aufrufer.
// ════════════════════════════════════════════════════════════════════════════
import { v4 as uuid } from 'uuid';
import { getDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId } from '@/core/db/helpers';
import { runOnPrimary } from '@/core/data/primary-action';
import { useAuthStore } from '@/stores/authStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { activeSourceDates, hasLedgerEntries, postInvoiceIssued, reverseSource } from '@/core/ledger/posting';
import { correctionDateIssue } from '@/core/ledger/correction-dates';
import { assertVatUnchanged, closedVatQuarters, vatFingerprint } from '@/core/tax/vat-period-lock';
import { vatEngine } from '@/core/tax/vat-engine';
import { vatRateFor, type LineScheme } from '@/core/invoices/line-derivation';
import { InvoiceActionRejected } from '@/core/invoices/invoice-cancel';
import { istAdmin } from '@/core/invoices/final-date-correction';
import { shareStateOfTransfer } from '@/core/agents/agent-share';
import { trackUpdate } from '@/core/sync/track';
import { trackChange } from '@/core/sync/sync-service';

export const OP_INVOICES_CORRECT_VAT = 'invoices.correct_vat';

export const VAT_FIX_PERMISSION = 'VAT_CORRECTION_PERMISSION_DENIED';
export const VAT_FIX_REASON_REQUIRED = 'VAT_CORRECTION_REASON_REQUIRED';
export const VAT_FIX_STATUS = 'VAT_CORRECTION_STATUS';
export const VAT_FIX_HAS_RETURNS = 'INVOICE_HAS_RETURNS';
export const VAT_FIX_EDIT_CREDIT = 'INVOICE_HAS_EDIT_CREDIT';
export const VAT_FIX_LINES = 'VAT_CORRECTION_LINES_INVALID';
export const VAT_FIX_UNCHANGED = 'VAT_CORRECTION_UNCHANGED';
export const VAT_FIX_AGENT_SETTLED = 'AGENT_SHARE_SETTLED';
export const VAT_FIX_CHANGED = 'INVOICE_CHANGED';
export const VAT_FIX_PERIOD = 'VAT_PERIOD_FILED';

export const VAT_SCHEMES: readonly LineScheme[] = ['ZERO', 'MARGIN', 'VAT_10'];

export interface VatFixCtx { branchId: string; userId: string; now: string; role?: string }
export interface VatFixLine { lineId: string; taxScheme: LineScheme }
export interface VatFixInput { invoiceId: string; lines: VatFixLine[]; reason: string; expectedRevision?: number }

export interface VatFixLineResult {
  lineId: string; oldScheme: string; newScheme: LineScheme; oldVat: number; newVat: number; gross: number;
}
export interface VatCorrected {
  invoiceId: string; invoiceNumber: string; lines: VatFixLineResult[];
  oldVat: number; newVat: number; revision: number;
}

const nein = (code: string, message: string): InvoiceActionRejected => new InvoiceActionRejected(code, message);
const r3 = (x: number): number => Math.round((Number(x) || 0) * 1000) / 1000;

/**
 * Die neue Aufteilung EINER Zeile bei unverändertem Brutto — nur mit den bestehenden Rechenfunktionen.
 * `unitPrice` ist wie beim Anlegen das Netto je Stück (Margin/Zero: der Kundenpreis).
 */
export function vatSplitKeepingGross(gross: number, unitCost: number, quantity: number, scheme: LineScheme):
  { vatRate: number; vatAmount: number; unitPrice: number } {
  const qty = Math.max(1, Number(quantity) || 1);
  const rate = vatRateFor(scheme);
  const g = r3(gross);
  if (scheme === 'VAT_10') {
    const c = vatEngine.calculateStandardVAT(g, rate);
    return { vatRate: rate, vatAmount: c.vatAmount, unitPrice: c.netAmount / qty };
  }
  if (scheme === 'MARGIN') {
    return { vatRate: rate, vatAmount: vatEngine.marginVatOfLine(g, Number(unitCost) || 0, qty, rate), unitPrice: g / qty };
  }
  return { vatRate: rate, vatAmount: 0, unitPrice: g / qty };
}

interface Plan {
  inv: Record<string, unknown>;
  reason: string;
  changes: Array<{ row: Record<string, unknown>; scheme: LineScheme; split: ReturnType<typeof vatSplitKeepingGross> }>;
}

function plan(input: VatFixInput, ctx: VatFixCtx): Plan {
  if (!istAdmin(ctx)) throw nein(VAT_FIX_PERMISSION, 'only an administrator (ADMIN) may correct the VAT of an invoice');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 3) throw nein(VAT_FIX_REASON_REQUIRED, 'Please enter the reason for the VAT correction.');
  const inv = query(
    `SELECT id, branch_id, invoice_number, status, issued_at, created_at, gross_amount, vat_amount, revision
       FROM invoices WHERE id = ?`, [input.invoiceId])[0];
  if (!inv || String(inv.branch_id ?? '') !== ctx.branchId) throw nein('INVOICE_NOT_FOUND', 'no such invoice in this branch');
  if (input.expectedRevision !== undefined && Number(inv.revision ?? 0) !== input.expectedRevision) {
    throw nein(VAT_FIX_CHANGED,
      `this invoice changed since you opened it (you saw ${input.expectedRevision}, it is now ${Number(inv.revision ?? 0)}) — reload it and try again`);
  }
  const status = String(inv.status ?? '');
  if (status === 'CANCELLED') throw nein(VAT_FIX_STATUS, 'a cancelled invoice cannot be corrected. Nothing was changed.');
  if (status !== 'PARTIAL' && status !== 'FINAL') {
    throw nein(VAT_FIX_STATUS, `only an issued invoice can be corrected (this one is ${status.toLowerCase() || 'unknown'}). Nothing was changed.`);
  }
  const zurueck = Number(query(
    `SELECT (SELECT COUNT(*) FROM sales_returns WHERE invoice_id = ? AND status != 'REJECTED')
          + (SELECT COUNT(*) FROM credit_notes WHERE invoice_id = ? AND status != 'CANCELLED') AS c`,
    [input.invoiceId, input.invoiceId])[0]?.c ?? 0);
  if (zurueck > 0) {
    throw nein(VAT_FIX_HAS_RETURNS, 'this invoice has a return or credit note — its VAT cannot be corrected. Nothing was changed.');
  }
  // Dieselbe Sperre wie die Einstandsberichtigung: trägt die Buchung der Rechnung Konten außerhalb von Forderung, Umsatz,
  // VAT und Wareneinsatz (Korrektur-Guthaben), wäre die Gegen- und Neubuchung nicht vollständig.
  const fremd = query(
    `SELECT 1 FROM ledger_entries e1 WHERE e1.source_module = 'INVOICE' AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
        AND e1.account NOT IN ('ACCOUNTS_RECEIVABLE','REVENUE','VAT_OUTPUT','MARGIN_VAT','COGS','INVENTORY')
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id) LIMIT 1`, [input.invoiceId]);
  if (fremd.length > 0) {
    throw nein(VAT_FIX_EDIT_CREDIT, 'this invoice carries a credit from an earlier correction — its VAT cannot be corrected automatically. Nothing was changed.');
  }

  if (!Array.isArray(input.lines) || input.lines.length === 0) throw nein(VAT_FIX_LINES, 'choose the tax scheme of at least one line');
  const rows = new Map(query(
    'SELECT id, tax_scheme, vat_rate, vat_amount, line_total, unit_price, quantity, purchase_price_snapshot, bulk_type FROM invoice_lines WHERE invoice_id = ?',
    [input.invoiceId]).map((r) => [String(r.id), r]));
  const gesehen = new Set<string>();
  const changes: Plan['changes'] = [];
  for (const l of input.lines) {
    const row = rows.get(String(l?.lineId ?? ''));
    if (!row) throw nein(VAT_FIX_LINES, 'a line of this correction does not belong to the invoice. Nothing was changed.');
    if (gesehen.has(String(row.id))) throw nein(VAT_FIX_LINES, 'a line is listed twice. Nothing was changed.');
    gesehen.add(String(row.id));
    if (!VAT_SCHEMES.includes(l.taxScheme)) throw nein(VAT_FIX_LINES, `unknown tax scheme: ${String(l.taxScheme)} — Zero-rated, Margin scheme or VAT 10 %`);
    if (String(row.tax_scheme ?? '') === l.taxScheme) continue;
    if (row.bulk_type) throw nein(VAT_FIX_LINES, 'a bulk metal line keeps its tax scheme here. Nothing was changed.');
    changes.push({ row, scheme: l.taxScheme,
      split: vatSplitKeepingGross(Number(row.line_total) || 0, Number(row.purchase_price_snapshot) || 0, Number(row.quantity) || 1, l.taxScheme) });
  }
  if (changes.length === 0) throw nein(VAT_FIX_UNCHANGED, 'the tax scheme was not changed — nothing to correct. Nothing was changed.');

  // Agentenanteil: ist er schon ausgezahlt oder verrechnet, bleibt die Rechnung, wie sie ist.
  const transfers = query(
    `SELECT id FROM agent_transfers WHERE invoice_id = ?
     UNION SELECT transfer_id AS id FROM agent_transfer_collection WHERE invoice_id = ?`, [input.invoiceId, input.invoiceId]);
  for (const t of transfers) {
    const st = shareStateOfTransfer(String(t.id));
    if (st.hasSettlement) {
      throw nein(VAT_FIX_AGENT_SETTLED, 'the agent share of this invoice is already paid or offset — its VAT cannot be corrected. Nothing was changed.');
    }
  }

  // Zeitraum: Gegenbuchung an den Originaltagen, Neubuchung am Rechnungstag; dazu das Quartal, in dem der NBR-Export die
  // Rechnung führt (Endrechnung). Keines darf vor dem Stichtag liegen oder eingereicht/bezahlt sein.
  const dates = [...activeSourceDates('INVOICE', input.invoiceId), String(inv.issued_at ?? inv.created_at ?? '')]
    .map((iso) => ({ iso, what: 'the VAT correction of this invoice' }));
  const issue = correctionDateIssue(ctx.branchId, dates);
  if (issue) throw issue;
  const fp = vatFingerprint(input.invoiceId);
  const zu = fp ? closedVatQuarters(ctx.branchId).get(fp.quarter) : undefined;
  if (fp && zu) {
    const [y, q] = fp.quarter.split('-Q');
    throw nein(VAT_FIX_PERIOD, `The VAT return for Q${q}/${y} is already ${zu.filedAt ? 'filed' : 'paid'} and contains this invoice — its VAT cannot be corrected. Nothing was changed.`);
  }
  return { inv, reason, changes };
}

/** Nur prüfen (für die Maske): `null` = möglich, sonst das Nein mit Kennung und Satz. */
export function checkVatCorrection(input: VatFixInput, ctx: VatFixCtx): { code: string; message: string } | null {
  try { plan(input, ctx); return null; } catch (e) {
    if (e instanceof InvoiceActionRejected) return { code: e.code, message: e.message };
    throw e;
  }
}

/** Die Korrektur — in der Transaktion des Aufrufers (Primary: `runOnPrimary`, PC2: der Fernauftrag). */
export function correctInvoiceVatInHouse(input: VatFixInput, ctx: VatFixCtx): VatCorrected {
  const p = plan(input, ctx);
  const db = getDatabase();
  const invoiceId = String(p.inv.id);
  const vorher = vatFingerprint(invoiceId);
  const result: VatFixLineResult[] = [];
  for (const c of p.changes) {
    const id = String(c.row.id);
    db.run('UPDATE invoice_lines SET tax_scheme = ?, vat_rate = ?, vat_amount = ?, unit_price = ? WHERE id = ?',
      [c.scheme, c.split.vatRate, c.split.vatAmount, c.split.unitPrice, id]);
    trackUpdate('invoice_lines', id, { taxScheme: c.scheme, vatRate: c.split.vatRate, vatAmount: c.split.vatAmount, unitPrice: c.split.unitPrice });
    result.push({ lineId: id, oldScheme: String(c.row.tax_scheme ?? ''), newScheme: c.scheme,
      oldVat: r3(Number(c.row.vat_amount)), newVat: c.split.vatAmount, gross: r3(Number(c.row.line_total)) });
  }
  // Kopf-Schnappschüsse wie beim Anlegen/Ändern: Netto, VAT, Einstand, Marge, Steuerart (eine oder „mixed"). Brutto bleibt.
  const lines = query('SELECT unit_price, quantity, vat_amount, purchase_price_snapshot, tax_scheme, vat_rate FROM invoice_lines WHERE invoice_id = ? ORDER BY position, id', [invoiceId]);
  let net = 0, vat = 0, cost = 0;
  for (const l of lines) {
    const qty = Math.max(1, Number(l.quantity) || 1);
    net += (Number(l.unit_price) || 0) * qty; vat += Number(l.vat_amount) || 0; cost += (Number(l.purchase_price_snapshot) || 0) * qty;
  }
  const schemes = new Set(lines.map((l) => String(l.tax_scheme)));
  const kopf = {
    netAmount: net, vatAmount: vat, salePriceSnapshot: net, marginSnapshot: net - cost,
    taxSchemeSnapshot: schemes.size === 1 ? [...schemes][0] : 'mixed', vatRateSnapshot: Number(lines[0]?.vat_rate ?? 10),
  };
  db.run(`UPDATE invoices SET net_amount = ?, vat_amount = ?, sale_price_snapshot = ?, margin_snapshot = ?, tax_scheme_snapshot = ?,
            vat_rate_snapshot = ?, updated_at = ? WHERE id = ?`,
    [kopf.netAmount, kopf.vatAmount, kopf.salePriceSnapshot, kopf.marginSnapshot, kopf.taxSchemeSnapshot, kopf.vatRateSnapshot, ctx.now, invoiceId]);
  trackUpdate('invoices', invoiceId, kopf);

  // Hauptbuch: alles der Rechnung an den Originaltagen zurück, neu zum Rechnungstag (Zahlungen sind eigene Quellen).
  if (hasLedgerEntries('INVOICE', invoiceId)) {
    reverseSource('INVOICE', invoiceId, ctx.now, { mirrorOriginalDates: true, metadata: { correction: 'vat', reason: p.reason } });
  }
  useInvoiceStore.getState().loadInvoices();
  const fresh = useInvoiceStore.getState().getInvoice(invoiceId);
  if (!fresh) throw new Error('VAT correction: the invoice could not be reloaded');
  postInvoiceIssued(fresh);

  const oldVat = r3(Number(p.inv.vat_amount));
  const newVat = r3(vat);
  const edRev = Number(query('SELECT COALESCE(MAX(revision), 0) AS r FROM invoice_edits WHERE invoice_id = ?', [invoiceId])[0]?.r ?? 0) + 1;
  const editId = uuid();
  const alt = result.map((r) => ({ lineId: r.lineId, taxScheme: r.oldScheme, vatAmount: r.oldVat, gross: r.gross }));
  const neu = result.map((r) => ({ lineId: r.lineId, taxScheme: r.newScheme, vatAmount: r.newVat, gross: r.gross }));
  db.run(
    `INSERT INTO invoice_edits (id, branch_id, invoice_id, revision, reason, old_snapshot, new_snapshot, edited_by, edited_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [editId, ctx.branchId, invoiceId, edRev, p.reason,
      JSON.stringify({ kind: 'VAT', vatAmount: oldVat, lines: alt }),
      JSON.stringify({ kind: 'VAT', vatAmount: newVat, lines: neu, invoiceNumber: String(p.inv.invoice_number ?? '') }),
      ctx.userId || null, ctx.now],
  );
  trackChange('invoice_edits', editId, 'insert', {});
  logAuditOrThrow({
    module: 'Sales', entityType: 'invoices', entityId: invoiceId, action: 'UPDATE', field: 'tax_scheme',
    oldValue: { vatAmount: oldVat, lines: alt },
    newValue: { vatAmount: newVat, lines: neu, reason: p.reason, invoiceNumber: String(p.inv.invoice_number ?? ''), via: 'correct VAT' },
    actor: { branchId: ctx.branchId, userId: ctx.userId },
  });
  // Gegenprüfung: was der NBR-Export zeigt, darf sich in keinem eingereichten Quartal ändern (oben geprüft; hier fail-closed).
  assertVatUnchanged(ctx.branchId, vorher, vatFingerprint(invoiceId));

  const revision = Number(query('SELECT revision FROM invoices WHERE id = ?', [invoiceId])[0]?.revision ?? 0);
  return { invoiceId, invoiceNumber: String(p.inv.invoice_number ?? ''), lines: result, oldVat, newVat, revision };
}

// ── Am Primary: exklusiv, in EINER Transaktion, danach durabel gespeichert (PC2: `invoices.correct_vat`) ──

function localCtx(): VatFixCtx {
  const session = useAuthStore.getState().session as { role?: string } | null | undefined;
  return { branchId: currentBranchId(), userId: currentUserId(), now: new Date().toISOString(), role: session?.role };
}

/** Die Maske am Primary: Vorprüfung ohne Schreiben. */
export function checkVatCorrectionHere(input: VatFixInput): { code: string; message: string } | null {
  return checkVatCorrection(input, localCtx());
}

/** „Correct VAT" am Primary. */
export function correctInvoiceVatOnPrimary(input: VatFixInput, reload: () => void = () => {}): Promise<VatCorrected> {
  return runOnPrimary(() => correctInvoiceVatInHouse(input, localCtx()), reload);
}
