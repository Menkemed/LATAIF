// PARTNER-INTEGRATION (17.12.2026) — Kennzeichnung „Partner · 50%", Filter All/Own/Partner + Partnername,
// gefilterte Übersicht (Item Details / Purchase Details): nur Anzeige aus der Partner-Übersicht, keine eigene Rechnung.
// Run: npx tsx test/partner-items/partner-tags.test.ts
import { partnerTagsByProduct, partnerTagText, matchesPartnerFilter, overviewFiltered } from '../../src/core/partners/partner-tags.ts';

let pass = 0; const fail: string[] = [];
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail.push(m); console.log('  x ' + m); } };
const item = (o: Record<string, unknown>) => ({
  purchaseLineId: 'l1', purchaseId: 'p1', productId: 'A', participating: true, purchaseStatus: 'UNPAID', sharePct: 50,
  open: 0, profitComputed: 0, profitShare: 0, paidOut: 0, contributed: 0, ...o,
}) as never;
const ov = [
  { partnerId: 'k', name: 'Dr Khalid', active: true, openTotal: 0, owedToPartner: 0, owedByPartner: 0, profitComputed: 0, profitReleased: 0, paidOut: 0, contributed: 0,
    items: [item({ productId: 'A', sharePct: 50, open: -500 }), item({ purchaseLineId: 'l2', productId: 'B', sharePct: 30, open: 120, contributed: 400 }),
      item({ purchaseLineId: 'l3', productId: 'C', participating: false }), item({ purchaseLineId: 'l4', productId: 'D', purchaseStatus: 'CANCELLED' })] },
  { partnerId: 's', name: 'Sara', active: true, openTotal: 0, owedToPartner: 0, owedByPartner: 0, profitComputed: 0, profitReleased: 0, paidOut: 0, contributed: 0,
    items: [item({ purchaseLineId: 'l2', productId: 'B', sharePct: 20, open: -10 })] },
] as never;

const tags = partnerTagsByProduct(ov);
ok(partnerTagText(tags.get('A')!) === 'Partner · 50%', `A: „Partner · 50%" (${partnerTagText(tags.get('A') ?? [])})`);
ok(partnerTagText(tags.get('B')!) === 'Partner · 30% · 20%', 'B: zwei Partner, je tatsächlicher Anteil');
ok(!tags.has('C'), 'C: beendete Beteiligung (übernommen) markiert nicht');
ok(!tags.has('D'), 'D: stornierter Einkauf markiert nicht');
ok(!tags.has('X'), 'eigener Artikel ohne Partner: keine Kennzeichnung');

ok(matchesPartnerFilter(undefined, 'all') && matchesPartnerFilter(tags.get('A'), 'all'), 'All items: alles');
ok(matchesPartnerFilter(undefined, 'own') && !matchesPartnerFilter(tags.get('A'), 'own'), 'Own items: nur ohne Partner');
ok(!matchesPartnerFilter(undefined, 'partner') && matchesPartnerFilter(tags.get('A'), 'partner'), 'Partner items: nur mit Partner');
ok(matchesPartnerFilter(tags.get('B'), 'partner', 's') && !matchesPartnerFilter(tags.get('A'), 'partner', 's'), 'nach Partnername');

const nurB = overviewFiltered(ov, (it) => (it as { productId: string }).productId === 'B');
ok(nurB.length === 2 && nurB.every((p) => p.items.length === 1), 'gefiltert: beide Partner mit genau der Zeile von B');
ok(nurB[0].openTotal === 120 && nurB[0].owedToPartner === 120 && nurB[0].owedByPartner === 0 && nurB[0].contributed === 400, 'Summen aus denselben Zeilenwerten (Khalid)');
ok(nurB[1].openTotal === -10 && nurB[1].owedByPartner === 10, 'Summen aus denselben Zeilenwerten (Sara)');
ok(overviewFiltered(ov, () => false).length === 0, 'nichts passend: keine Partner');

console.log(`partner-tags: ${pass}/${fail.length}`);
if (fail.length) process.exit(1);
