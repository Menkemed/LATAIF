import { useEffect, useMemo, useState } from 'react';
import { deleteOfferOnPrimary } from '@/core/data/store-actions-on-primary';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FileText } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { StatusDot } from '@/components/ui/StatusDot';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { SearchSelect, SearchMultiSelect } from '@/components/ui/SearchSelect';
import { LineProductDetails, LineDetailsToggle, lineHasDetails } from '@/components/products/LineProductDetails';
import { productPickerSearchText } from '@/core/products/product-search';
import { QuickCustomerModal } from '@/components/customers/QuickCustomerModal';
import { useOfferStore } from '@/stores/offerStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useProductStore } from '@/stores/productStore';
import { useOrderStore } from '@/stores/orderStore';
import { vatEngine } from '@/core/tax/vat-engine';
import { matchesDeep } from '@/core/utils/deep-search';
import { Bhd } from '@/components/ui/Bhd';
import { useSharedRead } from '@/core/data/shared-read';
import { lotAggregatesFor } from '@/core/data/domain-reads';
// CENTRAL-UI-PARITY R6E — Anlegen und die Statusknöpfe der Zeilen gehen durch die gemeinsame
// Schreibweiche: am Primary die Hausfolge in EINER Transaktion, auf PC2 der geprüfte Fernbefehl.
import { useSharedWrites, fehlertext } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { saveOfferCreate, saveOfferStatus } from '@/core/offers/offer-actions';
import { isOfferableStock, type OfferTargetStatus } from '@/core/offers/offer-rules';
import type { Offer } from '@/core/models/types';
import { productDisplayName } from '@/core/products/display-name';
import { useListState } from '@/hooks/useListNav';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { dayInRange } from '@/core/reports/report-period-lists';
import { customerFullName } from '@/core/customers/customer-name';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

/** v0.8.128 — Spalten der Angebotsliste (Kopf und Zeilen gleich): die Status-Spalte trägt Status + Knöpfe. */
const OFFER_LIST_COLUMNS = 'minmax(0,1fr) minmax(0,1.6fr) minmax(0,0.7fr) minmax(0,1fr) minmax(170px,1.8fr) minmax(84px,0.8fr)';

export function OfferList() {
  const navigate = useNavigate();
  const { offers, loadOffers } = useOfferStore();
  const w = useSharedWrites();
  const [createFehler, setCreateFehler] = useState('');
  const [rowFehler, setRowFehler] = useState('');
  const { customers, loadCustomers } = useCustomerStore();
  const { products, loadProducts, categories, loadCategories } = useProductStore();
  // v0.6.9 — Soft-Reservation: Offer kann ein Stueck binden, das schon in einer
  // offenen Order zugesagt ist. Hinweis im Produkt-Picker.
  const { orders, loadOrders, getAllProductReservations } = useOrderStore();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showNew, setShowNew] = useState(false);
  const [expandedNew, setExpandedNew] = useState<Record<string, boolean>>({});
  const [filterStatus, setFilterStatus] = useListState('filterStatus', '');
  const [searchQuery, setSearchQuery] = useListState('searchQuery', '');
  // UX-0136 — einheitlicher Datumsfilter, bleibt beim Zurückgehen.
  const [dateFrom, setDateFrom] = useListState<string>('dateFrom', '');
  const [dateTo, setDateTo] = useListState<string>('dateTo', '');
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [selectedProductIds, setSelectedProductIds] = useState<string[]>([]);
  const [linePrices, setLinePrices] = useState<Record<string, number>>({});
  const [notes, setNotes] = useState('');
  const [validUntil, setValidUntil] = useState('');
  const [showQuickCustomer, setShowQuickCustomer] = useState(false);

  useEffect(() => { loadOffers(); loadCustomers(); loadProducts(); loadOrders(); loadCategories(); }, [loadOffers, loadCustomers, loadProducts, loadOrders, loadCategories]);
  // CENTRAL-UI-PARITY R4A — die FIFO-Kosten kommen aus der gemeinsamen Kernauskunft:
  // ein Durchgang fuer alle Artikel statt einer Abfrage je Zeile.
  const bestand = useSharedRead('inventory.lot_aggregates.get', {}, lotAggregatesFor, { paare: [], fifo: [] }, []);
  const fifoKosten = useMemo(() => new Map(bestand.fifo), [bestand]);

  const productReservations = useMemo(() => getAllProductReservations(), [orders, getAllProductReservations]);

  // Pre-fill from URL params (e.g. /offers?product=p-1&customer=c-1)
  useEffect(() => {
    const productParam = searchParams.get('product');
    const customerParam = searchParams.get('customer');
    if (productParam || customerParam) {
      if (customerParam) setSelectedCustomerId(customerParam);
      if (productParam) setSelectedProductIds([productParam]);
      setShowNew(true);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const filtered = useMemo(() => {
    let r = offers;
    if (filterStatus) r = r.filter(o => o.status === filterStatus);
    if (dateFrom || dateTo) r = r.filter(o => dayInRange(o.createdAt, dateFrom, dateTo));
    if (searchQuery) {
      r = r.filter(o => {
        const customer = customers.find(c => c.id === o.customerId);
        const lineProducts = (o.lines || []).map(l => products.find(p => p.id === l.productId)).filter(Boolean);
        return matchesDeep(o, searchQuery, [customer, ...lineProducts]);
      });
    }
    return r;
  }, [offers, filterStatus, searchQuery, customers, products, dateFrom, dateTo]);

  const customerOptions = useMemo(() => customers.map(c => ({
    id: c.id, label: customerFullName(c), subtitle: c.company, meta: c.phone,
  })), [customers]);

  const productOptions = useMemo(() => products.filter(p => isOfferableStock(p.stockStatus)).map(p => {
    const res = productReservations.get(p.id);
    const resHint = res && res.qty > 0
      ? ` · 🔒 ${res.qty} reserviert (${res.orderNumbers.slice(0, 2).join(', ')}${res.orderNumbers.length > 2 ? '…' : ''})`
      : '';
    return {
      id: p.id, label: productDisplayName(p),
      subtitle: `${fmt(p.plannedSalePrice || p.purchasePrice)} BHD${resHint}`,
      meta: p.sku,
      searchText: productPickerSearchText(p),
    };
  }), [products, productReservations]);

  // When products are selected, init their prices from plannedSalePrice
  useEffect(() => {
    const newPrices = { ...linePrices };
    for (const id of selectedProductIds) {
      if (!(id in newPrices)) {
        const p = products.find(pr => pr.id === id);
        if (p) newPrices[id] = p.plannedSalePrice || p.purchasePrice;
      }
    }
    setLinePrices(newPrices);
  }, [selectedProductIds, products]);

  const selectedProducts = useMemo(() => {
    return selectedProductIds.map(id => {
      const p = products.find(pr => pr.id === id);
      if (!p) return null;
      // Phase 7 — Cost-Basis fuer Margin-Scheme aus FIFO-Lot (= naechste Sale-Cost).
      // R6E — nur noch fuer die Vorschau: gespeichert rechnet der Primary mit SEINEM Einstand.
      const fifo = fifoKosten.get(p.id) ?? null;
      const costBasis = fifo ? fifo.fifoCost : p.purchasePrice;
      return { productId: p.id, unitPrice: linePrices[id] ?? p.plannedSalePrice ?? p.purchasePrice, purchasePrice: costBasis, taxScheme: p.taxScheme };
    }).filter(Boolean) as { productId: string; unitPrice: number; purchasePrice: number; taxScheme: string }[];
  }, [selectedProductIds, products, linePrices]);

  const total = useMemo(() => {
    // Plan §Tax §7: Netto-Eingabe. Total = Summe aus Brutto (Kundenpreis).
    let gross = 0, vat = 0;
    for (const line of selectedProducts) {
      const calc = vatEngine.calculateNet(line.unitPrice, line.purchasePrice, line.taxScheme as any, 10);
      gross += calc.grossAmount;
      vat += calc.vatAmount;
    }
    return { subtotal: gross - vat, vatAmount: vat, total: gross };
  }, [selectedProducts]);

  function closeNew() {
    setShowNew(false);
    setCreateFehler('');
  }

  // R6E — EIN Auftrag „Angebot anlegen": der Primary vergibt Nummer, Summen und Einstand. Die Maske
  // schließt nur bei Erfolg; ein Nein (oder ein offener Ausgang) bleibt sichtbar stehen.
  async function handleCreate() {
    if (!selectedCustomerId || selectedProducts.length === 0) return;
    setCreateFehler('');
    const r = await saveOfferCreate(w, {
      customerId: selectedCustomerId,
      lines: selectedProducts.map(l => ({ productId: l.productId, unitPrice: l.unitPrice })),
      notes,
      validUntil,
    });
    if (r.kind !== 'ok') { setCreateFehler(fehlertext(r)); return; }
    setShowNew(false);
    setSelectedCustomerId('');
    setSelectedProductIds([]);
    setLinePrices({});
    setNotes('');
    setValidUntil('');
  }

  // R6E — Send / Accept / Reject der Zeile: derselbe Statusauftrag wie im Detail, mit der Fassung der Liste.
  async function rowStatus(offer: Offer, status: OfferTargetStatus) {
    setRowFehler('');
    const r = await saveOfferStatus(w, offer, status);
    if (r.kind !== 'ok') setRowFehler(fehlertext(r));
  }

  return (
    <PageLayout
      title="Offers"
      subtitle={`${offers.length} offers`}
      showSearch onSearch={setSearchQuery} searchValue={searchQuery} searchPlaceholder="Search by offer #, client, product..."
      actions={
        <div className="flex gap-2">
          <div className="flex gap-1" style={{ marginRight: 8 }}>
            {['', 'draft', 'sent', 'accepted', 'rejected', 'expired'].map(s => (
              <button key={s} onClick={() => setFilterStatus(s)}
                className="cursor-pointer" style={{
                  padding: '5px 10px', fontSize: 11, borderRadius: 999, border: 'none',
                  background: filterStatus === s ? 'rgba(15,15,16,0.08)' : 'transparent',
                  color: filterStatus === s ? '#0F0F10' : '#6B7280',
                }}>{s || 'All'}</button>
            ))}
          </div>
          <Button variant="primary" data-offer-new onClick={() => { setCreateFehler(''); setShowNew(true); }}>New Offer</Button>
        </div>
      }
    >
      <WriteError text={rowFehler} />

      {/* Table — v0.8.128: Status-Spalte breiter, Knöpfe umbrechen statt über das Datum zu laufen. */}
      <div style={{ display: 'grid', gridTemplateColumns: OFFER_LIST_COLUMNS, gap: 12, padding: '0 12px 10px' }}>
        {['OFFER #', 'CLIENT', 'ITEMS', 'TOTAL', 'STATUS', 'DATE'].map(h => (
          <span key={h} className="text-overline">{h}</span>
        ))}
      </div>
      <div style={{ borderTop: '1px solid #E5E9EE' }} />

      <DateRangeFilter from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t); }} testId="offers" />
      {filtered.length === 0 && (
        <div style={{ padding: '64px 0', textAlign: 'center' }}>
          <FileText size={40} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 16px' }} />
          <p style={{ fontSize: 14, color: '#6B7280' }}>No offers yet.</p>
        </div>
      )}

      {filtered.map(offer => {
        const customer = customers.find(c => c.id === offer.customerId);
        return (
          <div key={offer.id}
            className="cursor-pointer transition-colors"
            style={{
              display: 'grid', gridTemplateColumns: OFFER_LIST_COLUMNS,
              gap: 12, padding: '14px 12px', alignItems: 'center',
              borderBottom: '1px solid rgba(229,225,214,0.6)',
            }}
            onClick={() => navigate(`/offers/${offer.id}`)}
            onMouseEnter={e => (e.currentTarget.style.background = 'rgba(15,15,16,0.03)')}
            onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
          >
            <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}>{offer.offerNumber}</span>
            <span style={{ fontSize: 13, color: '#0F0F10' }}>
              {customer ? customerFullName(customer) : '—'}
            </span>
            <span style={{ fontSize: 13, color: '#4B5563' }}>{offer.lines.length} items</span>
            <span className="font-mono" style={{ fontSize: 14, color: '#0F0F10' }}><Bhd v={offer.total}/> BHD</span>
            <div className="flex items-center gap-2" style={{ flexWrap: 'wrap', minWidth: 0, rowGap: 4 }} data-offer-row-status={offer.id}>
              <StatusDot status={offer.status} />
              {offer.status === 'draft' && (
                <button data-offer-row-send={offer.id} disabled={w.busy}
                  onClick={(e) => { e.stopPropagation(); void rowStatus(offer, 'sent'); }}
                  className="cursor-pointer" style={{ padding: '2px 8px', fontSize: 10, border: '1px solid #6E8AAA', color: '#6E8AAA', borderRadius: 4, background: 'none', whiteSpace: 'nowrap', flexShrink: 0 }}>Send</button>
              )}
              {offer.status === 'sent' && (
                <>
                  <button data-offer-row-accept={offer.id} disabled={w.busy}
                    onClick={(e) => { e.stopPropagation(); void rowStatus(offer, 'accepted'); }}
                    className="cursor-pointer" style={{ padding: '2px 8px', fontSize: 10, border: '1px solid #7EAA6E', color: '#7EAA6E', borderRadius: 4, background: 'none', whiteSpace: 'nowrap', flexShrink: 0 }}>Accept</button>
                  <button data-offer-row-reject={offer.id} disabled={w.busy}
                    onClick={(e) => { e.stopPropagation(); void rowStatus(offer, 'rejected'); }}
                    className="cursor-pointer" style={{ padding: '2px 8px', fontSize: 10, border: '1px solid #AA6E6E', color: '#AA6E6E', borderRadius: 4, background: 'none', whiteSpace: 'nowrap', flexShrink: 0 }}>Reject</button>
                </>
              )}
              {(offer.status === 'draft' || offer.status === 'rejected' || offer.status === 'expired') && (
                <button {...primaryOnlyDeleteProps()} data-offer-row-delete={offer.id} onClick={(e) => { e.stopPropagation(); if (blockDeleteOnClient()) return; void deleteOfferOnPrimary(offer.id).catch((e) => alert(e instanceof Error ? e.message : String(e))); }}
                  className="cursor-pointer" style={{ padding: '2px 8px', fontSize: 10, border: '1px solid #6B7280', color: '#6B7280', borderRadius: 4, background: 'none', whiteSpace: 'nowrap', flexShrink: 0 }}>Delete</button>
              )}
            </div>
            <span style={{ fontSize: 12, color: '#6B7280', whiteSpace: 'nowrap' }} data-offer-row-date={offer.id}>{offer.createdAt?.split('T')[0]}</span>
          </div>
        );
      })}

      <QuickCustomerModal
        open={showQuickCustomer}
        onClose={() => setShowQuickCustomer(false)}
        onCreated={(id) => { loadCustomers(); setSelectedCustomerId(id); }}
      />

      {/* New Offer Modal */}
      <Modal open={showNew} onClose={closeNew} title="New Offer" width={640}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 }}>
          {/* Customer */}
          <div>
            <SearchSelect
              label="CLIENT"
              placeholder="Search clients by name, company, phone..."
              options={customerOptions}
              value={selectedCustomerId}
              onChange={setSelectedCustomerId}
            />
            <button onClick={() => setShowQuickCustomer(true)}
              className="cursor-pointer transition-colors"
              style={{ background: 'none', border: 'none', color: '#0F0F10', fontSize: 11, marginTop: 6, padding: 0 }}
            >+ New Client</button>
          </div>

          {/* Products */}
          <SearchMultiSelect
            label="ITEMS"
            placeholder="Search products by brand, name, SKU..."
            options={productOptions}
            matchAllWords
            value={selectedProductIds}
            onChange={setSelectedProductIds}
          />

          {/* Line Prices (editable) */}
          {selectedProductIds.length > 0 && (
            <div>
              <span className="text-overline" style={{ marginBottom: 8 }}>PRICING</span>
              <div style={{ marginTop: 8, background: '#F2F7FA', borderRadius: 8, border: '1px solid #E5E9EE', padding: '8px 14px' }}>
                {selectedProductIds.map((id, idx) => {
                  const p = products.find(pr => pr.id === id);
                  if (!p) return null;
                  const price = linePrices[id] ?? p.plannedSalePrice ?? p.purchasePrice;
                  // Sale-Price ist die Obergrenze (Listenpreis); Min ist die Verhandlungsuntergrenze.
                  const upperLimit = p.plannedSalePrice;
                  const outOfRange = (p.minSalePrice && price < p.minSalePrice) || (upperLimit && price > upperLimit);
                  return (
                    <div key={id} style={{ borderBottom: '1px solid #E5E9EE' }}>
                    <div className="flex items-center justify-between gap-3" style={{ padding: '8px 0' }}>
                      <div className="flex-1" style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          {lineHasDetails(p, categories) && (
                            <LineDetailsToggle index={idx} expanded={!!expandedNew[id]} onToggle={() => setExpandedNew(prev => ({ ...prev, [id]: !prev[id] }))} />
                          )}
                          <span style={{ fontSize: 13, color: '#0F0F10', minWidth: 0 }}>{productDisplayName(p)}</span>
                        </div>
                        {p.minSalePrice && p.minSalePrice > 0 && (
                          <span style={{ fontSize: 10, color: '#6B7280', display: 'block' }}>
                            Min: <Bhd v={p.minSalePrice}/> BHD{upperLimit ? ` · List: ${fmt(upperLimit)} BHD` : ''}
                          </span>
                        )}
                        {outOfRange && (
                          <span style={{ fontSize: 10, color: '#AA6E6E', display: 'block' }}>Outside allowed range</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          data-offer-new-price={id}
                          value={price}
                          onChange={e => setLinePrices({ ...linePrices, [id]: Number(e.target.value) || 0 })}
                          className="outline-none font-mono"
                          style={{
                            width: 100, textAlign: 'right', padding: '4px 8px', fontSize: 13,
                            background: 'transparent', border: `1px solid ${outOfRange ? '#AA6E6E' : '#D5D9DE'}`,
                            borderRadius: 4, color: '#0F0F10',
                          }}
                        />
                        <span style={{ fontSize: 11, color: '#6B7280' }}>BHD</span>
                      </div>
                    </div>
                    {expandedNew[id] && <LineProductDetails product={p} categories={categories} index={idx} />}
                    </div>
                  );
                })}
                {/* Total (brutto; VAT is embedded per business rule) */}
                <div style={{ paddingTop: 8, marginTop: 4 }}>
                  <div className="flex justify-between" style={{ fontSize: 15, paddingTop: 8, borderTop: '1px solid #E5E9EE' }}>
                    <span style={{ color: '#0F0F10' }}>Total</span>
                    <span className="font-mono" style={{ color: '#0F0F10', fontWeight: 500 }}><Bhd v={total.total}/> BHD</span>
                  </div>
                </div>
              </div>
            </div>
          )}

          <Input label="VALID UNTIL" type="date" value={validUntil} onChange={e => setValidUntil(e.target.value)} data-offer-new-valid-until />
          <div>
            <span className="text-overline" style={{ marginBottom: 6 }}>NOTES</span>
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} data-offer-new-notes
              className="w-full outline-none" style={{ background: 'transparent', borderBottom: '1px solid #D5D9DE', padding: '8px 0', fontSize: 14, color: '#0F0F10', resize: 'vertical', marginTop: 6 }} />
          </div>

          <WriteError text={createFehler} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={closeNew}>Cancel</Button>
            <Button variant="primary" data-offer-create-save onClick={() => { void handleCreate(); }}
              disabled={w.busy || !selectedCustomerId || selectedProductIds.length === 0}>Create Offer</Button>
          </div>
        </div>
      </Modal>
    </PageLayout>
  );
}
