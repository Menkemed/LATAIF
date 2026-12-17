// PARTNER-INTEGRATION (17.12.2026) — „Partner Information" in Item Details und die Partnerartikel in Purchase Details.
// Keine eigene Rechnung, keine eigenen Dialoge: die Zahlen kommen unverändert aus der Partner-Übersicht (dieselbe Quelle wie
// die Partnerseite) und aus den Beteiligungen des Einkaufs (Kostenanteile LATAIF/Partner); Zahlungen, Bearbeiten, Storno und
// „Settle" sind DERSELBE Bereich wie unter Partners (`PartnerItemsPanel`, eingebettet). Vereinbarte Kostenanteile stehen
// getrennt von den tatsächlich geleisteten Zahlungen (Balken). Lieferantenschulden bleiben unter Purchases.
import { useEffect, useMemo } from 'react';
import { Bhd } from '@/components/ui/Bhd';
import { usePartnerStore } from '@/stores/partnerStore';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { overviewFiltered } from '@/core/partners/partner-tags';
import type { PartnerItemView } from '@/core/partners/item-participation-house';
import { PartnerItemsPanel } from './PartnerItemsPanel';
import { RefLink } from './PartnerItemOverview';
import { PARTNER_LILAC } from './PartnerTag';

const EPS = 0.0005;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

export function PartnerItemInfo({ productId, purchaseId }: { productId?: string; purchaseId?: string }) {
  const { itemOverview, partners, loadPartners } = usePartnerStore();
  const { purchases, loadPurchases } = usePurchaseStore();
  useEffect(() => { loadPartners(); if (productId) loadPurchases(); }, [productId, purchaseId, loadPartners, loadPurchases]);
  const keep = (it: PartnerItemView) => (productId ? it.productId === productId : it.purchaseId === purchaseId);
  const shown = useMemo(() => overviewFiltered(itemOverview, keep), [itemOverview, productId, purchaseId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (shown.length === 0) return null;

  // Je Einkaufszeile einmal: Einkauf, Additional Costs, vereinbarte Kostenanteile (LATAIF + Partner) aus der Beteiligung.
  const lines = new Map<string, { it: PartnerItemView; extraShares: number }>();
  for (const p of shown) for (const it of p.items) {
    const had = lines.get(it.purchaseLineId);
    if (had) had.extraShares += it.extraCostShare; else lines.set(it.purchaseLineId, { it, extraShares: it.extraCostShare });
  }

  const split = productId ? (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }} data-partner-info-split>
      {[...lines.values()].map(({ it, extraShares }) => {
        const part = purchases.find((x) => x.id === it.purchaseId)?.participations?.find((pp) => pp.purchaseLineId === it.purchaseLineId);
        const extraHouse = r3(Math.max(0, it.extraCosts - extraShares));
        return (
          <div key={it.purchaseLineId} style={{ border: `1px solid ${PARTNER_LILAC.border}`, background: '#FBFAFF', borderRadius: 10, padding: '10px 14px', fontSize: 12.5, color: '#374151' }}
            data-partner-info-line={it.purchaseLineId}>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'baseline' }}>
              <RefLink to={`/purchases/${it.purchaseId}`} text={it.purchaseNumber} attr={{ 'data-partner-info-pur-link': it.purchaseId }} />
              <span>Purchase <b className="font-mono" style={{ fontWeight: 600 }} data-partner-info-purchase={(it.purchaseGross || it.lineTotal).toFixed(3)}><Bhd v={it.purchaseGross || it.lineTotal} /></b> BHD</span>
              {it.purchaseInputVat > EPS && <span style={{ color: '#6B7280' }}>incl. input VAT <Bhd v={it.purchaseInputVat} /> (reclaimed by LATAIF)</span>}
              {it.extraCosts > EPS && <span>Additional costs <b className="font-mono" style={{ fontWeight: 600 }} data-partner-info-extra={it.extraCosts.toFixed(3)}><Bhd v={it.extraCosts} /></b> BHD</span>}
            </div>
            {part && (
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 6 }} data-partner-info-cost-shares>
                <span style={{ color: '#6B7280' }}>Agreed cost shares:</span>
                {part.parties.map((pt) => {
                  const extra = pt.partnerId
                    ? (shown.find((p) => p.partnerId === pt.partnerId)?.items.find((x) => x.purchaseLineId === it.purchaseLineId)?.extraCostShare ?? 0)
                    : extraHouse;
                  return (
                    <span key={pt.partnerId ?? 'house'} data-partner-info-share={pt.partnerId ?? 'HOUSE'} data-partner-info-cost={pt.costShare.toFixed(3)}>
                      <b style={{ fontWeight: 600 }}>{pt.name}</b> {pt.sharePct}% · <span className="font-mono"><Bhd v={pt.costShare} /></span>
                      {extra > EPS && <> + <span className="font-mono"><Bhd v={extra} /></span> add. costs</>}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  ) : null;

  return (
    <div data-partner-info={productId ?? purchaseId}>
      <PartnerItemsPanel overview={shown} partners={partners}
        embedded={{ title: productId ? 'PARTNER INFORMATION' : 'PARTNER ITEMS & PAYMENTS', children: split }} />
    </div>
  );
}
