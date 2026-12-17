// PARTNER ETAPPE 6 — das Partnerkonto oben auf der Partnerkarte: Kapital-Saldo, Artikel-Saldo und Gesamtsaldo als
// drei Kacheln (Stil wie „Jointly bought items“). Die Artikelzeilen ergeben genau den offenen Artikelstand
// (siehe `partnerAccountOf`). „Details“ klappt die Aufschlüsselung und das Kapitalkonto (children) auf. Nur Anzeige.
import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Bhd } from '@/components/ui/Bhd';
import type { PartnerItemsOfPartner } from '@/core/partners/item-participation-house';
import { partnerAccountOf } from '@/core/partners/partner-account';
import { partnerBalanceText } from '../../core/partners/partner-balance-text';

const EPS = 0.0005;
const GREY = '#6B7280';
function look(v: number): { bg: string; fg: string } {
  return v > EPS ? { bg: '#EAF3DE', fg: '#3B6D11' } : v < -EPS ? { bg: '#FCEBEB', fg: '#A32D2D' } : { bg: '#F2F4F6', fg: GREY };
}

export function PartnerAccountBox({ capital, items, partnerName, children }: {
  capital: number; items: PartnerItemsOfPartner | undefined; partnerName: string; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const acc = partnerAccountOf(capital, items);
  const say = (v: number) => partnerBalanceText(v, partnerName);
  const tile = (label: string, v: number, attr: string, big = false) => {
    const c = big ? (Math.abs(v) < EPS ? { bg: '#F2F4F6', fg: GREY } : { bg: '#E6F1FB', fg: '#0C447C' }) : look(v);
    return (
      <div style={{ background: c.bg, color: c.fg, borderRadius: 10, padding: '10px 12px' }}>
        <div style={{ fontSize: 11 }}>{label}</div>
        <div className="font-mono" style={{ fontSize: big ? 22 : 20, fontWeight: 600, marginTop: 2 }} {...{ [attr]: v.toFixed(3) }}>
          {v > EPS ? '+' : ''}<Bhd v={v} />
        </div>
        <div style={{ fontSize: 11, marginTop: 2 }}>{say(v)}</div>
      </div>
    );
  };
  return (
    <div data-partner-account>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: 10 }}>
        {tile('Capital balance (invest / withdraw / profit distribution)', acc.capital, 'data-partner-account-capital')}
        {tile('Jointly bought items', acc.items, 'data-partner-account-items')}
        {tile('Total balance', acc.total, 'data-partner-account-total', true)}
      </div>
      <button type="button" className="cursor-pointer flex items-center gap-1" onClick={() => setOpen(!open)} data-partner-account-toggle
        style={{ fontSize: 12, background: 'none', border: 'none', color: '#185FA5', padding: 0, marginTop: 8 }}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{open ? 'Hide details' : 'Details: capital transactions and account history'}
      </button>
      {open && (
        <div style={{ marginTop: 8, display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0,1fr))', gap: 16 }}>
          <div style={{ background: '#F7F8FA', borderRadius: 8, padding: '9px 11px' }}>
            <span className="text-overline" style={{ fontSize: 10 }}>ITEMS BREAKDOWN</span>
            {acc.itemLines.map((l) => (
              <div key={l.key} className="flex justify-between" style={{ fontSize: 12, padding: '3px 0' }}>
                <span style={{ color: GREY }}>{l.label}</span>
                <span className="font-mono" style={{ color: look(l.amount).fg }} {...{ [`data-partner-account-${l.key}`]: l.amount.toFixed(3) }}>
                  {l.amount > EPS ? '+' : ''}<Bhd v={l.amount} />
                </span>
              </div>
            ))}
          </div>
          <div style={{ background: '#F7F8FA', borderRadius: 8, padding: '9px 11px' }}>{children}</div>
        </div>
      )}
    </div>
  );
}
