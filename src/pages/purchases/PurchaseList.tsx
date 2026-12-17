// Plan §Purchases — List with status filter + New Purchase button (navigiert zu Full-Page).
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ShoppingCart, Inbox, X } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useSupplierStore } from '@/stores/supplierStore';
import { useEmployeeStore } from '@/stores/employeeStore';
import { StaffFilterPill } from '@/components/employees/StaffFilterPill';
import { matchesDeep } from '@/core/utils/deep-search';
import type { PurchaseStatus } from '@/core/models/types';
import { Bhd } from '@/components/ui/Bhd';
// CENTRAL-UI-PARITY R6F — „Dismiss" am Inbox-Foto ist EINE Buchung (`purchases.dismiss_inbox`): am
// Primary die Hausfolge in einer Klammer, auf PC2 der geprüfte Befehl. Das Foto selbst bleibt in
// seiner Zeile (Vertrag der Inbox); verworfen heißt: kein Leser zeigt es mehr.
import { useSharedWrite, fehlertext } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { PURCHASE_LIFECYCLE_OP } from '@/core/purchases/purchase-lifecycle-house';
import { saveInboxDismiss } from '@/core/purchases/purchase-house';
// MEDIA-INBOX — das Foto steht nicht mehr in der Zeile. Die Kachel holt die Bytes über den
// geprüften Weg (Primary: Hash-Prüfung; PC2: `/api/media` mit Ausweis) und macht daraus eine
// Objekt-URL, die mit der Kachel wieder verschwindet. `images[0]` bleibt für Einträge von früher.
import { loadVerifiedMedia, revokeVerifiedMedia } from '@/core/media/verified-view';
import type { PurchaseInboxItem } from '@/stores/purchaseStore';
import { useListState } from '@/hooks/useListNav';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { SortHeader } from '@/components/shared/SortHeader';
import { sortRows, NO_SORT, type SortState } from '@/core/utils/list-sort';
import { sortPurchasesByDate } from '@/core/purchases/purchase-list-order';
import { dayInRange } from '@/core/reports/report-period-lists';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

function InboxThumb({ item }: { item: PurchaseInboxItem }) {
  const legacy = item.images[0] ?? null;
  // Die kleine Fassung genügt für 92 Pixel; gibt es sie nicht, die große.
  const quelle = item.photos?.[0]?.thumb ?? item.photos?.[0]?.main ?? null;
  const key = quelle?.key ?? '';
  const hash = quelle?.hash ?? '';
  const extension = quelle?.extension ?? '';
  const [geladen, setGeladen] = useState<string | null>(null);
  useEffect(() => {
    if (!key) return;
    let lebt = true;
    let sicht: { url: string; revocable: boolean } | null = null;
    void loadVerifiedMedia({ key, hash, extension }, fetch, 'INTAKE_PHOTO_UNAVAILABLE')
      .then((v) => { if (!lebt) { revokeVerifiedMedia(v); return; } sicht = v; setGeladen(v.url); })
      // Kein leeres Bild vortäuschen: die Kachel bleibt der Platzhalter, der Eintrag bleibt klickbar.
      .catch(() => { /* nicht lesbar — der Platzhalter bleibt stehen */ });
    return () => { lebt = false; revokeVerifiedMedia(sicht); };
  }, [key, hash, extension]);
  // Ein Eintrag von heute zeigt sein Medium, einer von früher seine alte Daten-URL.
  const url = key ? geladen : legacy;
  return url
    ? <img src={url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
    : <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', fontSize: 24 }}>🛒</div>;
}

type StatusFilter = '' | PurchaseStatus;

export function PurchaseList() {
  const navigate = useNavigate();
  const { purchases, loadPurchases, purchaseInbox, loadPurchaseInbox } = usePurchaseStore();
  const { suppliers, loadSuppliers } = useSupplierStore();
  const { loadEmployees } = useEmployeeStore();
  const verwerfen = useSharedWrite<Record<string, unknown>>(PURCHASE_LIFECYCLE_OP.DISMISS_INBOX);
  const [inboxFehler, setInboxFehler] = useState('');

  // R6F — vorher ein blinder Status-Update direkt im Store. Jetzt EINE Buchung; ein Nein (z. B. das
  // Foto wurde inzwischen schon verarbeitet) steht sichtbar in der Inbox-Karte.
  async function dismissInboxPhoto(inboxId: string) {
    if (verwerfen.busy) return;
    setInboxFehler('');
    const r = await saveInboxDismiss(verwerfen, inboxId);
    if (r.kind !== 'ok') setInboxFehler(fehlertext(r));
  }

  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useListState('search', '');
  // UX-0136 — Datumsfilter (Einkaufsdatum) und Spaltensortierung, beide bleiben beim Zurückgehen.
  const [dateFrom, setDateFrom] = useListState<string>('dateFrom', '');
  const [dateTo, setDateTo] = useListState<string>('dateTo', '');
  const [sort, setSort] = useListState<SortState>('sort', NO_SORT);
  const [filter, setFilter] = useListState<StatusFilter>('filter', (searchParams.get('filter') as StatusFilter) || '');
  const staffFilter = searchParams.get('staff') || '';

  useEffect(() => {
    const current = (searchParams.get('filter') as StatusFilter) || '';
    if (current !== filter) {
      const next = new URLSearchParams(searchParams);
      if (filter) next.set('filter', filter); else next.delete('filter');
      setSearchParams(next, { replace: true });
    }
  }, [filter, searchParams, setSearchParams]);

  useEffect(() => { loadPurchases(); loadSuppliers(); loadEmployees(); loadPurchaseInbox(); },
    [loadPurchases, loadSuppliers, loadEmployees, loadPurchaseInbox]);

  const filtered = useMemo(() => {
    let r = purchases;
    if (filter) r = r.filter(p => p.status === filter);
    if (staffFilter) r = r.filter(p => p.staffId === staffFilter);
    if (dateFrom || dateTo) r = r.filter(p => dayInRange(p.purchaseDate || p.createdAt, dateFrom, dateTo));
    if (search) r = r.filter(p => matchesDeep(p, search, [suppliers.find(s => s.id === p.supplierId)]));
    // PURCHASE-LIST-ORDER — Grundordnung: Einkaufsdatum, neueste zuerst, gleicher Tag eindeutig (Nummer, Kennung).
    // Die Datumsspalte nutzt dieselbe Regel in beide Richtungen; andere Spalten behalten bei Gleichstand diese Ordnung.
    const byDate = sortPurchasesByDate(r, 'desc');
    if (sort.key === 'date') return sortPurchasesByDate(r, sort.dir === 'asc' ? 'asc' : 'desc');
    return sortRows(byDate, sort, {
      number: (p) => p.purchaseNumber,
      supplier: (p) => suppliers.find(s => s.id === p.supplierId)?.name || '',
      total: (p) => p.totalAmount,
      paid: (p) => p.paidAmount,
      remaining: (p) => p.remainingAmount,
      status: (p) => p.status,
    });
  }, [purchases, search, filter, suppliers, staffFilter, dateFrom, dateTo, sort]);
  // UX-0136 — Summen der ANGEZEIGTEN Einkäufe (stornierte zählen nicht).
  const listFiltered = !!(filter || staffFilter || dateFrom || dateTo || search);
  const listTotals = useMemo(() => filtered.filter(p => p.status !== 'CANCELLED').reduce((s, p) => ({
    total: s.total + (p.totalAmount || 0), paid: s.paid + (p.paidAmount || 0), remaining: s.remaining + (p.remainingAmount || 0),
  }), { total: 0, paid: 0, remaining: 0 }), [filtered]);

  const totalOutstanding = purchases
    .filter(p => p.status !== 'CANCELLED')
    .reduce((s, p) => s + p.remainingAmount, 0);

  const getSupplier = (id: string) => suppliers.find(s => s.id === id);

  const statusColors: Record<PurchaseStatus, string> = {
    DRAFT: '#9CA3AF', UNPAID: '#DC2626', PARTIALLY_PAID: '#D97706',
    PAID: '#16A34A', CANCELLED: '#6B7280',
  };

  return (
    <PageLayout
      title="Purchases"
      subtitle={`${purchases.length} purchases · ${fmt(totalOutstanding)} BHD outstanding`}
      showSearch onSearch={setSearch} searchValue={search} searchPlaceholder="Search purchase # or supplier..."
      actions={
        <div className="flex gap-2 items-center">
          <StaffFilterPill />
          <div className="flex gap-1" style={{ marginRight: 4 }}>
            {(['', 'DRAFT', 'UNPAID', 'PARTIALLY_PAID', 'PAID', 'CANCELLED'] as StatusFilter[]).map(s => (
              <button key={s || 'all'} onClick={() => setFilter(s)}
                className="cursor-pointer transition-all"
                style={{
                  padding: '6px 12px', borderRadius: 999, fontSize: 12,
                  border: `1px solid ${filter === s ? '#0F0F10' : 'transparent'}`,
                  color: filter === s ? '#0F0F10' : '#6B7280',
                  background: filter === s ? 'rgba(15,15,16,0.06)' : 'transparent',
                }}>{s || 'All'}</button>
            ))}
          </div>
          <Button variant="primary" onClick={() => navigate('/purchases/new')} disabled={suppliers.length === 0}>New Purchase</Button>
        </div>
      }
    >
      {/* v0.4.0 — Purchase-Inbox: vom Handy aufgenommene Fotos, die noch zu
          einer echten Purchase werden sollen. Klick aufs Bild → New Purchase. */}
      {purchaseInbox.length > 0 && (
        <Card style={{ marginBottom: 16, background: 'rgba(198,163,109,0.06)', border: '1px solid rgba(198,163,109,0.35)' }}>
          <div className="flex items-center gap-2" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
            <Inbox size={15} style={{ color: '#9A7B43' }} />
            <span className="text-overline" style={{ color: '#9A7B43' }}>
              Purchase Inbox · {purchaseInbox.length} photo{purchaseInbox.length === 1 ? '' : 's'} from mobile
            </span>
            <span style={{ fontSize: 12, color: '#9CA3AF' }}>— tap a photo to create the purchase</span>
          </div>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            {purchaseInbox.map(item => (
              <div key={item.id} style={{ position: 'relative' }}>
                <div
                  onClick={() => navigate(`/purchases/new?inbox=${item.id}`)}
                  title={item.note || 'Create purchase from this photo'}
                  className="cursor-pointer"
                  style={{
                    width: 92, height: 92, borderRadius: 8, overflow: 'hidden',
                    border: '1px solid #E5E9EE', background: '#F2F4F7',
                  }}>
                  <InboxThumb item={item} />
                </div>
                <button
                  onClick={() => void dismissInboxPhoto(item.id)}
                  title="Dismiss"
                  disabled={verwerfen.busy}
                  data-purchase-inbox-dismiss={item.id}
                  style={{
                    position: 'absolute', top: -7, right: -7, width: 20, height: 20, borderRadius: 999,
                    background: '#0F0F10', color: '#FFFFFF', border: '2px solid #FFFFFF',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', padding: 0,
                  }}>
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
          <WriteError text={inboxFehler} />
        </Card>
      )}
      <DateRangeFilter from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t); }} testId="purchases">
        <span data-purchase-date-count style={{ fontSize: 12, color: '#4B5563' }}>{filtered.length} purchase{filtered.length === 1 ? '' : 's'} in this period</span>
      </DateRangeFilter>
      {filtered.length === 0 ? (
        <div style={{ padding: '60px 0', textAlign: 'center' }}>
          <ShoppingCart size={36} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 12px' }} />
          <p style={{ fontSize: 13, color: '#6B7280' }}>
            {search || filter || dateFrom || dateTo ? 'No purchases match your filters.' : 'No purchases yet.'}
          </p>
          {suppliers.length === 0 && (
            <p style={{ fontSize: 12, color: '#9CA3AF', marginTop: 8 }}>Create a supplier first to record purchases.</p>
          )}
        </div>
      ) : (
        <Card noPadding>
          <div style={{
            display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.3fr) minmax(0,1.5fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr)',
            gap: 14, padding: '12px 16px', borderBottom: '1px solid #E5E9EE',
          }}>
            {([['NUMBER', 'number'], ['DATE', 'date'], ['SUPPLIER', 'supplier'], ['TOTAL', 'total'], ['PAID', 'paid'], ['REMAINING', 'remaining'], ['STATUS', 'status']] as const).map(([h, k]) => (
              <SortHeader key={h} label={h} sortKey={k} sort={sort} onSort={setSort} />
            ))}
          </div>
          {filtered.map(p => {
            const s = getSupplier(p.supplierId);
            return (
              <div key={p.id} onClick={() => navigate(`/purchases/${p.id}`)}
                className="cursor-pointer transition-colors"
                style={{
                  display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.3fr) minmax(0,1.5fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr)',
                  gap: 14, padding: '14px 16px', alignItems: 'center',
                  borderBottom: '1px solid rgba(229,225,214,0.6)',
                }}
                onMouseEnter={e => (e.currentTarget.style.background = 'rgba(15,15,16,0.03)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
              >
                <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}>{p.purchaseNumber}</span>
                <span style={{ fontSize: 12, color: '#4B5563' }}>{p.purchaseDate}</span>
                <span style={{ fontSize: 13, color: '#0F0F10' }}>{s?.name || '—'}</span>
                <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={p.totalAmount}/></span>
                <span className="font-mono" style={{ fontSize: 13, color: '#16A34A' }}><Bhd v={p.paidAmount}/></span>
                <span className="font-mono" style={{ fontSize: 13, color: p.remainingAmount > 0 ? '#DC2626' : '#6B7280' }}><Bhd v={p.remainingAmount}/></span>
                <span style={{ fontSize: 11, color: statusColors[p.status] }}>{p.status}</span>
              </div>
            );
          })}
          {listFiltered && (
            <div data-purchase-list-totals style={{
              display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.3fr) minmax(0,1.5fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr)',
              gap: 14, padding: '12px 16px', alignItems: 'center', borderTop: '2px solid #E5E9EE', background: 'rgba(15,15,16,0.02)',
            }}>
              <span style={{ gridColumn: 'span 3', fontSize: 12, color: '#4B5563' }}>{filtered.length} listed · total of listed purchases (cancelled excluded)</span>
              <span className="font-mono" data-purchase-total-sum={listTotals.total.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}><Bhd v={listTotals.total}/></span>
              <span className="font-mono" data-purchase-paid-sum={listTotals.paid.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: '#16A34A' }}><Bhd v={listTotals.paid}/></span>
              <span className="font-mono" data-purchase-remaining-sum={listTotals.remaining.toFixed(3)} style={{ fontSize: 13, fontWeight: 600, color: listTotals.remaining > 0.005 ? '#DC2626' : '#6B7280' }}><Bhd v={listTotals.remaining}/></span>
              <span />
            </div>
          )}
        </Card>
      )}
    </PageLayout>
  );
}
