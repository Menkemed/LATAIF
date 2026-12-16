// ════════════════════════════════════════════════════════════════════════════
// PARTNER ETAPPE 6 (Owner 16.12.2026) — das Partnerkonto: getrennte Salden, nachvollziehbarer Gesamtsaldo.
//
// Reine Lesesicht über zwei bestehende, getrennt geführte Konten — nichts wird neu gerechnet oder gebucht:
//   1. Kapitalkonto (Invest / Withdraw / Profit distribution) — `partners.balance`, Hauptbuch PARTNER_EQUITY.
//   2. Gemeinsame Artikel — die Summe der offenen Stände je Artikel (`lineStateOf`). Das Hauptbuch PARTNER_ITEM_BALANCE
//      führt davon das gebuchte Geld (ein − aus + Gewinn + Verrechnung); Kosten- und Zusatzkostenanteil sind noch nicht gebucht —
//      aufgeschlüsselt nach Herkunft: eingezahlt (davon direkt an Lieferanten), ausgezahlt (davon Verkaufserlös selbst
//      erhalten / verrechnet), Gewinn-/Verlustanteile (inkl. Übernahme-Differenz), Verrechnungen zwischen Artikeln,
//      Kostenanteil unverkaufter Stücke, Anteil Zusatzkosten. Die Teile ergeben exakt den offenen Stand (Formel
//      `openBalanceF`): eingezahlt − ausgezahlt + Gewinn + Verrechnung − Kostenanteil − Zusatzkosten.
// Gesamtsaldo = Kapital + Artikel (positiv: LATAIF schuldet dem Partner bzw. hält sein Kapital).
// ════════════════════════════════════════════════════════════════════════════
import type { PartnerItemsOfPartner } from './item-participation-house';

export interface PartnerAccountLine { key: string; label: string; amount: number; sub?: boolean }
export interface PartnerAccount {
  capital: number;
  items: number;
  total: number;
  itemLines: PartnerAccountLine[];
}

const F = (v: number): number => Math.round((Number(v) || 0) * 1000);
const B = (f: number): number => f / 1000;

/** Das Partnerkonto aus dem Kapitalsaldo und der Artikelübersicht dieses Partners (beides schon geladen). */
export function partnerAccountOf(capitalBalance: number, items: PartnerItemsOfPartner | undefined): PartnerAccount {
  let paidIn = 0, direct = 0, paidOut = 0, viaSale = 0, profit = 0, offsets = 0, costShare = 0, extra = 0, open = 0;
  for (const it of items?.items ?? []) {
    paidIn += F(it.contributed);
    paidOut += F(it.paidOut);
    profit += F(it.profitShare);
    offsets += F(it.offsets);
    extra += F(it.extraCostShare);
    costShare += F(it.owedCost) - F(it.extraCostShare);
    open += F(it.open);
    for (const m of it.movements) {
      if (m.cancelled) continue;
      if (m.kind === 'CONTRIBUTION' && m.method === 'direct') direct += F(m.amount);
      if (m.kind === 'PAYOUT' && m.method === 'offset') viaSale += F(m.amount);
    }
  }
  const itemLines: PartnerAccountLine[] = [
    { key: 'paidIn', label: 'Paid in', amount: B(paidIn) },
    ...(direct ? [{ key: 'direct', label: 'of which paid to suppliers directly', amount: B(direct), sub: true }] : []),
    { key: 'paidOut', label: 'Paid out', amount: B(-paidOut) },
    ...(viaSale ? [{ key: 'viaSale', label: 'of which sale money he received / set against invoices', amount: B(-viaSale), sub: true }] : []),
    { key: 'profit', label: 'Profit / loss shares (incl. takeover differences)', amount: B(profit) },
    ...(offsets ? [{ key: 'offsets', label: 'Offsets between items', amount: B(offsets) }] : []),
    { key: 'costShare', label: 'His cost share of unsold pieces', amount: B(-costShare) },
    ...(extra ? [{ key: 'extra', label: 'His share of added costs', amount: B(-extra) }] : []),
  ];
  const capitalF = F(capitalBalance);
  return { capital: B(capitalF), items: B(open), total: B(capitalF + open), itemLines };
}
