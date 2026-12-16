// PARTNER ETAPPE 6 — das Partnerkonto in der Partnerkarte: Kapital und gemeinsame Artikel getrennt, darunter der Gesamtsaldo.
// Die Artikelzeilen ergeben genau den offenen Artikelstand (siehe `partnerAccountOf`). Nur Anzeige.
import { useState } from 'react';
import { Bhd } from '@/components/ui/Bhd';
import type { PartnerItemsOfPartner } from '@/core/partners/item-participation-house';
import { partnerAccountOf } from '@/core/partners/partner-account';

const RED = '#DC2626', GREEN = '#16A34A', GREY = '#6B7280';
const tone = (v: number): string => (v < -0.0005 ? RED : v > 0.0005 ? GREEN : '#0F0F10');

export function PartnerAccountBox({ capital, items, partnerName }: { capital: number; items: PartnerItemsOfPartner | undefined; partnerName: string }) {
  const [open, setOpen] = useState(false);
  const acc = partnerAccountOf(capital, items);
  const row = (label: string, v: number, attr: string, strong = false, sub = false) => (
    <div className="flex justify-between" style={{ fontSize: sub ? 11 : 12, padding: '3px 0', paddingLeft: sub ? 14 : 0, color: sub ? GREY : '#0F0F10' }}>
      <span style={{ fontWeight: strong ? 600 : 400 }}>{label}</span>
      <span className="font-mono" style={{ color: sub ? GREY : tone(v), fontWeight: strong ? 600 : 400 }} {...{ [attr]: v.toFixed(3) }}>
        {v > 0.0005 ? '+' : ''}<Bhd v={v} />
      </span>
    </div>
  );
  const verdict = Math.abs(acc.total) < 0.0005 ? 'nothing open in total'
    : acc.total > 0 ? `LATAIF holds / owes ${partnerName} in total` : `${partnerName} owes LATAIF in total`;
  return (
    <div style={{ background: '#F7F8FA', borderRadius: 8, padding: '9px 11px', marginBottom: 14 }} data-partner-account>
      <div className="flex items-center justify-between">
        <span className="text-overline" style={{ fontSize: 10 }}>PARTNER ACCOUNT</span>
        <button type="button" className="cursor-pointer" onClick={() => setOpen(!open)} data-partner-account-toggle
          style={{ fontSize: 11, background: 'none', border: 'none', color: GREY }}>{open ? 'Hide details' : 'Details'}</button>
      </div>
      {row('Capital (invest / withdraw / profit distribution)', acc.capital, 'data-partner-account-capital')}
      {row('Jointly bought items', acc.items, 'data-partner-account-items')}
      {open && acc.itemLines.map((l) => <div key={l.key}>{row(l.label, l.amount, `data-partner-account-${l.key}`, false, true)}</div>)}
      <div style={{ borderTop: '1px solid #E5E9EE', marginTop: 4, paddingTop: 4 }}>
        {row('Total', acc.total, 'data-partner-account-total', true)}
        <div style={{ fontSize: 10, color: GREY, textAlign: 'right' }}>{verdict}</div>
      </div>
    </div>
  );
}
