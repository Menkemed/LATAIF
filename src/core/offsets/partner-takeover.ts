// ════════════════════════════════════════════════════════════════════════════
// PARTNER ETAPPE 4 (Owner P5, 16.12.2026) — vollständige Artikelübernahme zum frei vereinbarten Preis.
//
// a) Durch LATAIF (`takeOverInHouse` mit `agreedPrice`): die Partner geben ihre Anteile ab; die Differenz zwischen vereinbartem
//    Preis und Lager-Einstand ist ihr Gewinn/Verlust (je Anteil, Bewegung TAKEOVER, gebucht wie ein Gewinnanteil). Kein Verkauf,
//    keine VAT, der Lagerwert bleibt der Einstand (keine Neubewertung).
// b) Durch einen PARTNER (hier): LATAIF verkauft ihm alle unverkauften Stücke — eine ganz normale Rechnung an den mit dem Partner
//    verknüpften Kunden („Link to client"), Steuerart des Artikels (VAT/Margin wie bei jedem Verkauf, VAT-Periodensperre usw.
//    unverändert). Bezahlt wird sie gegen sein Partnerkonto (dieselbe Buchung wie „Partner received sale money":
//    Soll Partnerkonto / Haben Forderung Kunde), danach sofort „Settle sale" (P4: vollständig bezahlt). Ergebnis: sein Saldo =
//    vorher − Preis + sein Kostenanteil + sein Gewinnanteil; negativ heißt, er schuldet LATAIF den Rest (einforderbar).
// Alles in EINER Transaktion des Aufrufers. Korrektur (P7) über die Rechnung (Zahlung entfernen / Rechnung stornieren) und
// „Correct settlement" — vorhandene Wege mit Verlauf.
// ════════════════════════════════════════════════════════════════════════════
import { query } from '@/core/db/helpers';
import {
  B, F, PartnerItemRejected, ownershipChangeInput, PARTNER_OWNERSHIP_BLOCKED, PARTNER_OWNERSHIP_UNCHANGED,
  PARTNER_OWNERSHIP_VALUE_MISMATCH, type OwnershipChangeInput,
} from '@/core/partners/item-participation';
import {
  lineStateOf, ownershipInfo, partnerItemsOverview, settleSaleLineInHouse, takeOverInHouse, type OwnershipChanged, type PartnerItemCtx,
} from '@/core/partners/item-participation-house';
import { resolveLineScheme, toInvoiceLine, unitNetKeepingGross, vatRateFor } from '@/core/invoices/line-derivation';
import { createInvoiceInHouse } from '@/core/invoices/invoice-create-house';
import { recordPartnerCollectedInHouse } from './partner-collected';

export const PARTNER_TAKEOVER_NO_CLIENT = 'PARTNER_TAKEOVER_NO_CLIENT';
export const PARTNER_TAKEOVER_INVALID = 'PARTNER_TAKEOVER_INVALID';

const nein = (code: string, msg: string): PartnerItemRejected => new PartnerItemRejected(code, `${msg} — nothing was changed`);
const todayLocal = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Die EINE Weiche für „Take over": durch LATAIF (auch zum vereinbarten Preis) oder durch einen Partner. */
export function takeOverAnyInHouse(raw: OwnershipChangeInput, ctx: PartnerItemCtx): OwnershipChanged {
  const v = ownershipChangeInput(raw as unknown as Record<string, unknown>, false);
  return v.byPartnerId ? partnerTakeoverInHouse(v, ctx) : takeOverInHouse(v, ctx);
}

function partnerTakeoverInHouse(v: OwnershipChangeInput, ctx: PartnerItemCtx): OwnershipChanged {
  const partnerId = String(v.byPartnerId);
  const priceF = F(v.agreedPrice);
  if (v.agreedPrice === undefined || priceF <= 0) throw nein(PARTNER_TAKEOVER_INVALID, 'name the agreed price the partner pays for the item');
  const info = ownershipInfo(v.purchaseLineId, ctx.branchId);
  if (info.mode !== 'ACTIVE' || !info.epoch) throw nein(PARTNER_OWNERSHIP_UNCHANGED, info.blocker ?? 'there is no running partnership on this item');
  if (info.blocker) throw nein(PARTNER_OWNERSHIP_BLOCKED, info.blocker);
  if (F(v.expectedValue) !== info.valueF) {
    throw nein(PARTNER_OWNERSHIP_VALUE_MISMATCH, `the stock cost changed to ${B(info.valueF).toFixed(3)} BHD — reload and confirm again`);
  }
  if (!info.epoch.parties.some((p) => p.partnerId === partnerId)) throw nein(PARTNER_TAKEOVER_INVALID, 'this partner does not hold a share of this item');
  const partner = query('SELECT name, linked_customer_id FROM partners WHERE id = ? AND branch_id = ?', [partnerId, ctx.branchId])[0];
  const customerId = String(partner?.linked_customer_id ?? '');
  if (!customerId) {
    throw nein(PARTNER_TAKEOVER_NO_CLIENT, 'the partner is not linked to a client — link him to a client first (the takeover is a sale to him with a normal invoice)');
  }
  const pl = query(
    `SELECT pl.product_id, p.purchase_number, pr.tax_scheme FROM purchase_lines pl JOIN purchases p ON p.id = pl.purchase_id
       LEFT JOIN products pr ON pr.id = pl.product_id WHERE pl.id = ?`,
    [v.purchaseLineId],
  )[0];
  if (!pl?.product_id) throw nein(PARTNER_TAKEOVER_INVALID, 'this purchase line has no article');
  const lots = query(
    `SELECT id, qty_remaining, unit_cost FROM stock_lots WHERE purchase_line_id = ? AND status = 'ACTIVE' AND qty_remaining > 0
      ORDER BY acquired_at, id`,
    [v.purchaseLineId],
  ).map((r) => ({ id: String(r.id), qty: Number(r.qty_remaining) || 0, unitCost: Number(r.unit_cost) || 0 }));
  const qty = lots.reduce((s, l) => s + l.qty, 0);
  if (qty !== info.qty) throw nein(PARTNER_OWNERSHIP_BLOCKED, 'not all pieces of the partnership are in stock');
  const scheme = resolveLineScheme('auto', pl.tax_scheme ? String(pl.tax_scheme) : undefined);
  const rate = vatRateFor(scheme);
  // Der vereinbarte Preis ist der Kundenpreis (inkl. VAT) für ALLE Stücke — anteilig nach Menge auf die Lose, Rest an das letzte.
  let rest = priceF;
  const lines = lots.map((l, i) => {
    const grossF = i === lots.length - 1 ? rest : Math.round(priceF * l.qty / qty);
    rest -= grossF;
    return toInvoiceLine({
      productId: String(pl.product_id), lotId: l.id, quantity: l.qty,
      unitPrice: unitNetKeepingGross(B(grossF), l.qty, scheme, rate), costBasis: l.unitCost, scheme,
    });
  });
  const date = v.date ?? todayLocal();
  const partnerName = String(partner?.name ?? '');
  const created = createInvoiceInHouse({
    customerId, lines, issuedDate: date, specialMark: false,
    notes: `Takeover by partner ${partnerName} · ${String(pl.purchase_number ?? '')} · agreed price ${B(priceF).toFixed(3)} BHD`,
  }, ctx.branchId);
  const grossF = F(query('SELECT gross_amount FROM invoices WHERE id = ?', [created.invoiceId])[0]?.gross_amount ?? 0);
  // Owner 16.12. — keine künstliche Vollzahlung: gegen sein Konto nur, was ihm nach der Abrechnung zustünde (Saldo + frei
  // werdender Kostenanteil inkl. Zusatzkosten + sein Gewinn-/Verlustanteil). Reicht das nicht, bleibt der Rest auf der Rechnung
  // offen (zahlbar bar/Karte wie jede Rechnung), „Settle sale" folgt nach Vollzahlung (P4). Überschuss bleibt sein Guthaben.
  const st = lineStateOf(v.purchaseLineId, partnerId, ctx.branchId);
  const ilIds = query('SELECT id FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid', [created.invoiceId]).map((r) => String(r.id));
  const shareF = (partnerItemsOverview(ctx.branchId, partnerId)[0]?.items.find((i) => i.purchaseLineId === v.purchaseLineId)?.sales ?? [])
    .filter((s) => ilIds.includes(s.invoiceLineId)).reduce((a, s) => a + F(s.partnerShare), 0);
  const payF = Math.max(0, Math.min(grossF, st.openF + st.owedCostF + shareF));
  if (payF > 0) {
    recordPartnerCollectedInHouse({
      purchaseLineId: v.purchaseLineId, partnerId, kind: 'PAYOUT', amount: B(payF), method: 'collected', invoiceId: created.invoiceId, date,
      note: `Takeover by ${partnerName}: set against his partner balance · no cash`,
    }, ctx);
  }
  if (payF === grossF) for (const il of ilIds) settleSaleLineInHouse(il, ctx);
  return {
    purchaseLineId: v.purchaseLineId, mode: 'TAKEOVER', qty, value: B(info.valueF), epochId: null, invoiceId: created.invoiceId,
    invoiceOpen: B(grossF - payF),
    released: info.epoch.parties.map((p) => ({ partnerId: p.partnerId, open: 0 })),
  };
}
