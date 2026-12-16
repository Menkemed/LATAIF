// ════════════════════════════════════════════════════════════════════════════
// PARTNER ETAPPE 3 (Owner-Freigabe 16.12.2026) — der Verkaufserlös eines gemeinsamen Artikels wurde ganz oder teilweise vom
// PARTNER selbst beim Kunden kassiert (nicht von LATAIF).
//
// Wer: ein Partner, der an der verkauften Einkaufszeile beteiligt ist; die Rechnung enthält einen Verkauf aus einem Los dieser
// Zeile. Der Kunde muss NICHT mit dem Partner verknüpft sein (anders als „Settle balance").
// Was: höchstens der offene Rest der Rechnung. Kein Höchstbetrag aus dem Partnersaldo — kassiert der Partner mehr als ihm
// zusteht, schuldet er LATAIF die Differenz (offener Saldo < 0, einforderbar wie jeder Kostenanteil).
//
// Buchung — EINE, an der Rechnungszahlung (vorhandene Zahlart 'partner_offset', vorhandener Weg `invoiceStore.recordPayment`):
//   Soll PARTNER_ITEM_BALANCE  Gegenpartei PARTNER  (Geld von LATAIF liegt beim Partner)
//   Haben ACCOUNTS_RECEIVABLE  Gegenpartei KUNDE    (der Kunde hat bezahlt)
// Kein Geldkonto, keine Kartengebühr, kein Steuertatbestand (VAT/Margin bleiben an der Rechnung). Status, Endnummer,
// VAT-Periodensperre und Exportmonat der Rechnung folgen der Regel jeder Zahlung — „Settle sale" danach wie gewohnt (P4).
// Am Partnerartikel: PAYOUT, Methode 'offset', `basis.collectedByPartner` — OHNE eigene Buchung; `party_offsets`
// (payable_type 'PARTNER_ITEM') verbindet beide Zeilen.
// Aufheben / Korrigieren (P7): über die Rechnungszahlung (`deletePayment` → `restorePartnerOffsetForPayment`) —
// Gegenbuchung, Partnerzeile storniert (nie gelöscht), Verrechnung REVERSED mit Zeit, Person und Grund; danach neu erfassen.
// ════════════════════════════════════════════════════════════════════════════
import { v4 as uuid } from 'uuid';
import { getDatabase } from '@/core/db/database';
import { query, currentUserId, getNextDocumentNumber } from '@/core/db/helpers';
import { trackInsert } from '@/core/sync/track';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { hasLedgerEntries } from '@/core/ledger/posting';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { businessDateIssue, businessTimestamp } from '@/core/utils/business-date';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { accountingOpeningDate } from '@/core/accounting/opening-date';
import { PartnerItemRejected, itemMovementInput, type ItemMovementInput } from '@/core/partners/item-participation';
import {
  cancelItemMovementInHouse, PARTNER_OFFSET_METHOD, recordItemMovementInHouse, recordOffsetPayoutInHouse, type ItemMovementRecorded, type PartnerItemCtx,
} from '@/core/partners/item-participation-house';
import { INVOICE_PARTNER_OFFSET_METHOD, OFFSET_PAYABLE_PARTNER_ITEM, OffsetRestoreError } from './party-offset-restore';
import { invoiceOpenFils, OFFSET_CLOSED_INVOICE } from './party-offset-reads';
export { collectableInvoicesOf } from '@/core/partners/item-participation-house';

export const PARTNER_COLLECTED_INVALID = 'PARTNER_COLLECTED_INVALID';
export const PARTNER_COLLECTED_EXCEEDS_INVOICE = 'PARTNER_COLLECTED_EXCEEDS_INVOICE';

const F = (n: unknown): number => Math.round((Number(n) || 0) * 1000);
const B = (f: number): number => f / 1000;
const nein = (code: string, msg: string): PartnerItemRejected => new PartnerItemRejected(code, `${msg} — nothing was booked`);

/**
 * „Partner received the sale money" — in der Transaktion des Aufrufers (Primary über `runOnPrimary`, PC2 über
 * `partner_items.record_movement` in `runRemoteCommand`). Alles gegen den frischen Stand.
 */
export function recordPartnerCollectedInHouse(v: ItemMovementInput, ctx: PartnerItemCtx): ItemMovementRecorded {
  if (v.method !== 'collected' || v.kind !== 'PAYOUT' || !v.invoiceId) throw nein(PARTNER_COLLECTED_INVALID, 'not a sale payment received by the partner');
  const amountF = F(v.amount);
  const inv = query('SELECT id, customer_id, status, issued_at, created_at FROM invoices WHERE id = ? AND branch_id = ?', [v.invoiceId, ctx.branchId])[0];
  if (!inv) throw nein(PARTNER_COLLECTED_INVALID, 'no such invoice in this branch');
  if (OFFSET_CLOSED_INVOICE.includes(String(inv.status))) throw nein(PARTNER_COLLECTED_INVALID, `this invoice is ${String(inv.status).toLowerCase()}`);
  const verkauft = query(
    `SELECT 1 FROM invoice_lines il JOIN stock_lots sl ON sl.id = il.lot_id WHERE il.invoice_id = ? AND sl.purchase_line_id = ? LIMIT 1`,
    [v.invoiceId, v.purchaseLineId],
  ).length > 0;
  if (!verkauft) throw nein(PARTNER_COLLECTED_INVALID, 'this invoice does not sell this jointly bought item');
  const pl = query(
    `SELECT pl.id, p.purchase_number, p.purchase_date, p.created_at FROM purchase_lines pl JOIN purchases p ON p.id = pl.purchase_id
      WHERE pl.id = ? AND p.branch_id = ?`,
    [v.purchaseLineId, ctx.branchId],
  )[0];
  if (!pl) throw nein(PARTNER_COLLECTED_INVALID, 'no such jointly bought item in this branch');
  const partner = query('SELECT id, name FROM partners WHERE id = ? AND branch_id = ?', [v.partnerId, ctx.branchId])[0];
  if (!partner) throw nein(PARTNER_COLLECTED_INVALID, 'no such partner in this branch');
  const invOpenF = invoiceOpenFils(v.invoiceId);
  if (invOpenF <= 5) throw nein(PARTNER_COLLECTED_INVALID, 'nothing is open on this invoice');
  if (amountF > invOpenF) throw nein(PARTNER_COLLECTED_EXCEEDS_INVOICE, `at most ${B(invOpenF).toFixed(3)} BHD is open on the invoice`);
  const tag = v.date;
  const issue = businessDateIssue(tag, 'Payment date');
  if (issue) throw nein(PARTNER_COLLECTED_INVALID, issue);
  const rechnungstag = String(inv.issued_at || inv.created_at || '').slice(0, 10);
  const einkaufstag = String(pl.purchase_date || pl.created_at || '').slice(0, 10);
  const frueheste = [rechnungstag, einkaufstag, accountingOpeningDate()].filter(Boolean).sort().pop() as string;
  if (tag < frueheste) throw nein(PARTNER_COLLECTED_INVALID, `the payment date must be on or after ${frueheste} (invoice, purchase and opening cutoff)`);

  let userId = ctx.userId ?? '';
  if (!userId) { try { userId = currentUserId(); } catch { userId = ''; } }
  const partnerName = String(partner.name ?? '');
  const purchaseNumber = String(pl.purchase_number ?? '') || String(pl.id).slice(0, 8);
  const createdAt = ctx.now;
  const receivedAt = businessTimestamp(tag, createdAt);
  const offsetNumber = getNextDocumentNumber('STL');

  // ── 1. Die Rechnungszahlung über den vorhandenen Weg — Soll PARTNER_ITEM_BALANCE (Partner) / Haben AR (Kunde).
  useInvoiceStore.getState().loadInvoices();
  const paymentId = uuid();
  try {
    useInvoiceStore.getState().recordPayment(
      v.invoiceId, B(amountF), INVOICE_PARTNER_OFFSET_METHOD,
      `Received by partner ${partnerName} · ${offsetNumber} · item ${purchaseNumber} · no cash at LATAIF`,
      undefined, undefined, paymentId, false, { receivedAt, createdAt, partnerId: v.partnerId },
    );
  } catch (e) {
    // Die Sperren der Rechnungszahlung (VAT-Periode, Stichtag, Status …) gelten unverändert — als fachliches Nein weitergeben.
    const code = (e as { code?: unknown })?.code;
    if (typeof code === 'string' && code) throw new PartnerItemRejected(code, e instanceof Error ? e.message : String(e));
    throw e;
  }
  if (!hasLedgerEntries('PAYMENT', paymentId)) throw new OffsetRestoreError('OFFSET_NOT_BOOKED', 'the payment could not be booked — nothing was booked');
  const after = query('SELECT invoice_number, status, special_mark, number_finalized_at FROM invoices WHERE id = ?', [v.invoiceId])[0];
  const invoiceLabel = formatInvoiceDisplayShort({
    invoiceNumber: String(after?.invoice_number ?? ''), status: String(after?.status ?? ''), specialMark: Number(after?.special_mark) === 1,
    numberFinalizedAt: (after?.number_finalized_at as string | null) || null,
  }) || String(after?.invoice_number ?? '');

  // ── 2. Die Partnerzeile — Geld von LATAIF beim Partner, OHNE eigene Buchung.
  const r = recordOffsetPayoutInHouse({
    purchaseLineId: v.purchaseLineId, partnerId: v.partnerId, amountF, date: tag, invoiceId: v.invoiceId, offsetNumber, invoiceLabel,
    collected: { partnerName, note: v.note },
  }, { branchId: ctx.branchId, userId, now: createdAt });

  // ── 3. Die Verbindung beider Zeilen — dauerhaft, nummeriert (Aufheben über die Rechnungszahlung).
  const offsetId = uuid();
  getDatabase().run(
    `INSERT INTO party_offsets (id, branch_id, offset_number, customer_id, receivable_type, receivable_id, receivable_payment_id,
       payable_type, payable_id, payable_payment_id, amount, offset_date, status, note, created_at, created_by, settlement_number)
     VALUES (?, ?, ?, ?, 'INVOICE', ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, NULL)`,
    [offsetId, ctx.branchId, offsetNumber, String(inv.customer_id), v.invoiceId, paymentId, OFFSET_PAYABLE_PARTNER_ITEM, v.purchaseLineId,
      r.movementId, B(amountF), tag, 'Sale money received by the partner', createdAt, userId || null],
  );
  trackInsert('party_offsets', offsetId, { offsetNumber, invoiceId: v.invoiceId, purchaseLineId: v.purchaseLineId, amount: B(amountF) });
  logAuditOrThrow({
    module: 'Finance', entityType: 'party_offsets', entityId: offsetId, action: 'CREATE',
    newValue: {
      offsetNumber, kind: 'COLLECTED_BY_PARTNER', customerId: inv.customer_id, invoiceId: v.invoiceId, invoiceNumber: invoiceLabel, paymentId,
      partnerId: v.partnerId, purchaseLineId: v.purchaseLineId, purchaseNumber, movementId: r.movementId, amount: B(amountF), date: tag,
      partnerOpenAfter: B(r.openAfterF), booking: 'DR PARTNER_ITEM_BALANCE (partner) / CR ACCOUNTS_RECEIVABLE (customer)', noCash: true,
    },
    actor: { userId: userId || undefined, branchId: ctx.branchId },
  });
  return { movementId: r.movementId, kind: 'PAYOUT', amount: B(amountF), open: B(r.openAfterF) };
}

/** Die EINE Weiche für „Partner pays in / Pay out / Paid supplier directly / Partner received the sale money". */
export function recordAnyItemMovementInHouse(raw: ItemMovementInput, ctx: PartnerItemCtx): ItemMovementRecorded {
  const v = itemMovementInput(raw as unknown as Record<string, unknown>);
  if (v.replacesMovementId) return editItemMovementInHouse(v, ctx);
  return v.method === 'collected' ? recordPartnerCollectedInHouse(v, ctx) : recordItemMovementInHouse(v, ctx);
}

/**
 * P7 (Owner 16.12.2026) — „Edit" einer Partner-Ein-/Auszahlung: Betrag, Datum, Zahlart, zahlender Partner, Rechnung.
 * Intern in EINER Transaktion: die alte Zeile auf ihrem eigenen Rückweg aufheben (Gegenbuchung; Direktzahlung → Einkaufszeile
 * void; Erlös beim Partner → Rechnungszahlung entfernt), dann die neue Fassung über denselben Weg wie neu erfassen — mit
 * allen Prüfungen. Scheitert die neue Fassung, bleibt alles wie vorher. Der Verlauf zeigt beide Zeilen; das Protokoll verbindet sie.
 */
function editItemMovementInHouse(v: ItemMovementInput, ctx: PartnerItemCtx): ItemMovementRecorded {
  const oldId = String(v.replacesMovementId);
  const m = query(
    'SELECT id, kind, method, amount, occurred_at, partner_id, purchase_line_id, invoice_id, cancelled_at FROM item_partner_movements WHERE id = ? AND branch_id = ?',
    [oldId, ctx.branchId],
  )[0];
  if (!m || m.cancelled_at) throw nein(PARTNER_COLLECTED_INVALID, 'this partner booking does not exist or is already cancelled');
  if (m.kind !== 'CONTRIBUTION' && m.kind !== 'PAYOUT') {
    throw nein(PARTNER_COLLECTED_INVALID, 'only payments in and out are edited here — a settled sale is changed with "Correct settlement"');
  }
  if (String(m.purchase_line_id) !== v.purchaseLineId) throw nein(PARTNER_COLLECTED_INVALID, 'the edited booking belongs to another item');
  const link = query(
    `SELECT id, receivable_id, receivable_payment_id FROM party_offsets WHERE payable_type = ? AND payable_payment_id = ? AND status = 'ACTIVE'`,
    [OFFSET_PAYABLE_PARTNER_ITEM, oldId],
  )[0];
  if (link) {
    // Erlös beim Partner: über die Rechnungszahlung aufheben (Gegenbuchung, Partnerzeile storniert, Verbindung REVERSED).
    useInvoiceStore.getState().deletePayment(String(link.receivable_payment_id), String(link.receivable_id));
  } else if (String(m.method) === PARTNER_OFFSET_METHOD) {
    throw nein(PARTNER_COLLECTED_INVALID, 'this payout was an offset (STL) — undo the settlement instead');
  } else {
    cancelItemMovementInHouse(oldId, ctx, { forEdit: true });
  }
  const { replacesMovementId: _r, ...neu } = v;
  void _r;
  const r = neu.method === 'collected' ? recordPartnerCollectedInHouse(neu, ctx) : recordItemMovementInHouse(neu, ctx);
  logAuditOrThrow({
    module: 'Partners', entityType: 'item_partner_movements', entityId: r.movementId, action: 'UPDATE',
    oldValue: { movementId: oldId, kind: m.kind, method: m.method, amount: Number(m.amount), date: m.occurred_at, partnerId: m.partner_id, invoiceId: m.invoice_id ?? null },
    newValue: { movementId: r.movementId, replaces: oldId, kind: neu.kind, method: neu.method, amount: neu.amount, date: neu.date, partnerId: neu.partnerId, invoiceId: neu.invoiceId ?? null },
    actor: { userId: ctx.userId || undefined, branchId: ctx.branchId },
  });
  return r;
}
