// PARTNER-INTEGRATION (17.12.2026) — Kennzeichnung gemeinsam gekaufter Artikel in Collection, Auswahl und Details.
// Rechnet nichts neu: liest nur die Partner-Übersicht (`partnerItemsOverview`, dieselbe Quelle wie die Partnerseite).
// Ein Artikel ist „Partnerartikel", solange an einer seiner Einkaufszeilen eine Beteiligung LÄUFT (Abschnitt offen,
// Einkauf nicht storniert). Übernommene / beendete Beteiligungen markieren nicht mehr.
import type { PartnerItemView, PartnerItemsOfPartner } from './item-participation-house';

export interface PartnerTag { partnerId: string; name: string; sharePct: number }

const live = (it: PartnerItemView): boolean => it.participating && it.purchaseStatus !== 'CANCELLED' && !!it.productId;

/** productId → beteiligte Partner (je Partner einmal; verschiedene Anteile an mehreren Zeilen: der größte). */
export function partnerTagsByProduct(overview: readonly PartnerItemsOfPartner[]): Map<string, PartnerTag[]> {
  const out = new Map<string, PartnerTag[]>();
  for (const p of overview) {
    for (const it of p.items) {
      if (!live(it)) continue;
      const list = out.get(it.productId!) ?? [];
      const had = list.find((t) => t.partnerId === p.partnerId);
      if (had) had.sharePct = Math.max(had.sharePct, it.sharePct);
      else list.push({ partnerId: p.partnerId, name: p.name, sharePct: it.sharePct });
      out.set(it.productId!, list);
    }
  }
  for (const list of out.values()) list.sort((a, b) => b.sharePct - a.sharePct || a.name.localeCompare(b.name));
  return out;
}

/** Kurztext der Kennzeichnung: „Partner · 50%" bzw. bei mehreren „Partner · 30% · 20%". */
export function partnerTagText(tags: readonly PartnerTag[]): string {
  return `Partner · ${tags.map((t) => `${+t.sharePct.toFixed(2)}%`).join(' · ')}`;
}

export type PartnerFilter = 'all' | 'own' | 'partner';

/** Filter „All items / Own items / Partner items" und optional ein bestimmter Partner. */
export function matchesPartnerFilter(tags: readonly PartnerTag[] | undefined, filter: PartnerFilter, partnerId = ''): boolean {
  const has = !!tags && tags.length > 0;
  if (filter === 'own') return !has;
  if (filter === 'partner' && !has) return false;
  if (partnerId) return !!tags && tags.some((t) => t.partnerId === partnerId);
  return true;
}

/** Nur die Artikelzeilen, die das Prädikat erfüllen (Partner ohne passende Zeile entfallen). Summen je Partner neu. */
export function overviewFiltered(overview: readonly PartnerItemsOfPartner[], keep: (it: PartnerItemView) => boolean): PartnerItemsOfPartner[] {
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  return overview.map((p) => {
    const items = p.items.filter(keep);
    const sum = (f: (it: PartnerItemView) => number) => r3(items.reduce((a, it) => a + f(it), 0));
    return {
      ...p, items,
      openTotal: sum((it) => it.open),
      owedToPartner: sum((it) => Math.max(0, it.open)),
      owedByPartner: sum((it) => Math.max(0, -it.open)),
      profitComputed: sum((it) => it.profitComputed),
      profitReleased: sum((it) => it.profitShare),
      paidOut: sum((it) => it.paidOut),
      contributed: sum((it) => it.contributed),
    };
  }).filter((p) => p.items.length > 0);
}
