// PARTNER-INTEGRATION (17.12.2026) — dezente lila Kennzeichnung „Partner · 50%" neben dem Artikelnamen.
// Quelle ist die Partner-Übersicht im Partner-Store (am PC2 vom Primary geholt) — keine eigene Rechnung.
import { useEffect, useMemo } from 'react';
import { usePartnerStore } from '@/stores/partnerStore';
import { partnerTagsByProduct, partnerTagText, type PartnerTag as Tag } from '@/core/partners/partner-tags';

export const PARTNER_LILAC = { fg: '#534AB7', bg: '#EEEDFE', border: '#CECBF6' };

/** productId → Partner-Kennzeichnung; lädt die Partner-Übersicht einmal, falls noch leer. */
export function usePartnerTags(load = true): Map<string, Tag[]> {
  const { itemOverview, loadPartners } = usePartnerStore();
  // Beim Öffnen der Seite frisch (wie jede Liste) — so stimmt die Kennzeichnung mit der Partnerseite überein.
  useEffect(() => { if (load) loadPartners(); }, [load, loadPartners]);
  return useMemo(() => partnerTagsByProduct(itemOverview), [itemOverview]);
}

export function PartnerTag({ tags, size = 'sm' }: { tags: readonly Tag[] | undefined; size?: 'sm' | 'md' }) {
  if (!tags || tags.length === 0) return null;
  return (
    <span data-partner-tag={tags.map((t) => t.sharePct).join(',')} title={tags.map((t) => `${t.name} ${t.sharePct}%`).join(' · ')}
      style={{
        display: 'inline-block', verticalAlign: 'middle', whiteSpace: 'nowrap', fontFamily: 'inherit', fontWeight: 500,
        fontSize: size === 'md' ? 12 : 10.5, lineHeight: 1.4, padding: size === 'md' ? '2px 9px' : '1px 7px', borderRadius: 999,
        color: PARTNER_LILAC.fg, background: PARTNER_LILAC.bg, border: `1px solid ${PARTNER_LILAC.border}`,
      }}>
      {partnerTagText(tags)}
    </span>
  );
}
