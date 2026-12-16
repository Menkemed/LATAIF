// Plan §Partner — Partners list + invest/withdraw/profit distribution modals
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Users, TrendingUp, TrendingDown, Gift } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { Card } from '@/components/ui/Card';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { PhoneInput } from '@/components/ui/PhoneInput';
import { DuplicateWarningBanner } from '@/components/contacts/DuplicateWarningBanner';
import { findSimilarContacts } from '@/core/contacts/duplicate-check';
import { usePartnerStore } from '@/stores/partnerStore';
import { usePermission } from '@/hooks/usePermission';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import { matchesDeep } from '@/core/utils/deep-search';
import type { Partner } from '@/core/models/types';
import { Bhd } from '@/components/ui/Bhd';
import { useSharedWrites, fehlertext } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { savePartnerCreate, savePartnerUpdate } from '@/core/masterdata/masterdata-save';
import { savePartnerTx } from '@/core/finance/money-save';
// PARTNER-ITEMS — Beteiligungen an gemeinsam gekauften Artikeln (eigenes Ausgleichskonto).
import { PartnerItemsPanel } from '@/components/partners/PartnerItemsPanel';
import { PartnerClientLink } from '@/components/partners/PartnerClientLink';
import { PartnerCardItems, type PartnerItemAction } from '@/components/partners/PartnerCardItems';
import { PartnerAccountBox } from '@/components/partners/PartnerAccountBox';
import { useListState } from '@/hooks/useListNav';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

type TxKind = 'INVESTMENT' | 'WITHDRAWAL' | 'PROFIT_DISTRIBUTION';

export function PartnersPage() {
  const { partners, itemOverview, transactions, loadPartners, loadTransactions, deletePartner, deleteTransaction } = usePartnerStore();
  // CENTRAL-UI-PARITY R6C — Partner anlegen/ändern: am Primary die Hausfunktion, auf PC2
  // `partners.create` / `partners.update`. R6D — die Partnerbewegungen (Einlage, Entnahme,
  // Gewinnausschüttung) ebenso: am Primary die Hausfolge, auf PC2 `partners.record_tx`.
  const w = useSharedWrites();
  const { canRecordPayments: canPay } = usePermission();

  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useListState('search', '');
  const [showNewPartner, setShowNewPartner] = useState(false);
  const [partnerForm, setPartnerForm] = useState<Partial<Partner>>({});

  // Tx modal
  const [txModal, setTxModal] = useState<{ partnerId: string; kind: TxKind } | null>(null);
  const [txAmount, setTxAmount] = useState('');
  const [txMethod, setTxMethod] = useState<'cash' | 'bank' | 'benefit'>('bank');
  const [txDate, setTxDate] = useState(new Date().toISOString().split('T')[0]);
  const [txNotes, setTxNotes] = useState('');
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [editPartner, setEditPartner] = useState<Partner | null>(null);
  const [editForm, setEditForm] = useState<Partial<Partner>>({});
  // Handlung aus dem Block in der Partnerkarte — geöffnet wird der Dialog der Artikeltabelle.
  const [itemAction, setItemAction] = useState<PartnerItemAction | null>(null);

  useEffect(() => { loadPartners(); loadTransactions(); }, [loadPartners, loadTransactions]);

  // Sprung aus Receivables/Payables: /partners?partner=…&item=… zeigt genau diese Artikelzeile.
  const focusPartner = searchParams.get('partner') || '';
  const focusItem = searchParams.get('item') || '';
  const itemFocus = useMemo(
    () => (focusPartner && focusItem ? { partnerId: focusPartner, purchaseLineId: focusItem } : null),
    [focusPartner, focusItem],
  );

  // Dashboard-Shortcut „New Partner" → /partners?new=1 öffnet direkt das New-Partner-Modal.
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setShowNewPartner(true);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const filtered = useMemo(() => {
    if (!search) return partners;
    return partners.filter(p => matchesDeep(p, search));
  }, [partners, search]);

  const totalCapital = partners.reduce((s, p) => s + (p.balance || 0), 0);

  const [txFehler, setTxFehler] = useState('');
  function openTx(partnerId: string, kind: TxKind) {
    setTxModal({ partnerId, kind });
    setTxAmount(''); setTxMethod('bank');
    setTxDate(new Date().toISOString().split('T')[0]);
    setTxNotes('');
    setTxFehler('');
  }

  const [partnerFehler, setPartnerFehler] = useState('');
  async function handleCreatePartner() {
    setPartnerFehler('');
    const r = await savePartnerCreate({ remote: w.remote, save: (a) => w.save('partners.create', a) }, partnerForm);
    if (r.kind !== 'ok') { setPartnerFehler(`Could not create partner: ${fehlertext(r)}`); return; }
    setShowNewPartner(false);
    setPartnerForm({});
  }

  async function handleSavePartner() {
    if (!editPartner) return;
    setPartnerFehler('');
    const r = await savePartnerUpdate({ remote: w.remote, save: (a) => w.save('partners.update', a) }, editPartner, editForm);
    if (r.kind !== 'ok') { setPartnerFehler(`Could not save partner: ${fehlertext(r)}`); return; }
    setEditPartner(null);
  }

  // Duplicate-Check fuer New Partner Modal
  const partnerDuplicateMatches = useMemo(() => {
    if (!showNewPartner) return [];
    return findSimilarContacts({ name: partnerForm.name, phone: partnerForm.phone }, partners);
  }, [showNewPartner, partnerForm.name, partnerForm.phone, partners]);

  // R6D — vorher: direkter Store-Aufruf (Beleg, Zeile, dann Buchung mit verschlucktem Fehler), die
  // Maske schloss sich in jedem Fall. Jetzt schließt sie nur nach einem Erfolg.
  async function handleTx() {
    if (!txModal) return;
    setTxFehler('');
    const r = await savePartnerTx(w, {
      partnerId: txModal.partnerId, kind: txModal.kind, amount: txAmount, method: txMethod, date: txDate, notes: txNotes,
    });
    if (r.kind !== 'ok') { setTxFehler(`Could not record the transaction: ${fehlertext(r)}`); return; }
    setTxModal(null);
  }

  return (
    <PageLayout
      title="Partners"
      subtitle={`${partners.length} partners · ${fmt(totalCapital)} BHD total capital`}
      showSearch onSearch={setSearch} searchValue={search} searchPlaceholder="Search partners..."
      actions={<Button variant="primary" onClick={() => setShowNewPartner(true)}>New Partner</Button>}
    >
      {filtered.length === 0 ? (
        <div style={{ padding: '80px 0', textAlign: 'center' }}>
          <Users size={40} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 16px' }} />
          <p style={{ fontSize: 14, color: '#6B7280' }}>
            {search ? 'No partners match your search.' : 'No partners yet. Add your first partner.'}
          </p>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 20 }}>
          {filtered.map(p => (
            <Card key={p.id}>
              <div className="flex items-start justify-between" style={{ marginBottom: 16 }}>
                <div>
                  <h3 style={{ fontSize: 18, color: '#0F0F10', fontWeight: 500 }}>{p.name}</h3>
                  {p.phone && <div style={{ fontSize: 12, color: '#6B7280', marginTop: 2 }}>{p.phone}</div>}
                  {p.email && <div style={{ fontSize: 12, color: '#6B7280' }}>{p.email}</div>}
                </div>
                <div style={{ textAlign: 'right' }}>
                  <span style={{ fontSize: 12, color: '#6B7280' }}>Share</span>
                  <div className="font-display" style={{ fontSize: 22, color: '#0F0F10' }}>{p.sharePercentage}%</div>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 12, marginBottom: 16 }}>
                <div>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>Invested</span>
                  <div className="font-mono" style={{ fontSize: 14, color: '#16A34A' }}><Bhd v={p.totalInvested || 0}/></div>
                </div>
                <div>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>Withdrawn</span>
                  <div className="font-mono" style={{ fontSize: 14, color: '#DC2626' }}><Bhd v={p.totalWithdrawn || 0}/></div>
                </div>
                <div>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>Profit share</span>
                  <div className="font-mono" style={{ fontSize: 14, color: '#16A34A' }}><Bhd v={p.totalProfitShare || 0}/></div>
                </div>
                <div>
                  <span style={{ fontSize: 11, color: '#6B7280' }}>Balance</span>
                  <div className="font-mono" style={{ fontSize: 14, color: (p.balance || 0) >= 0 ? '#0F0F10' : '#DC2626' }}><Bhd v={p.balance || 0}/></div>
                </div>
              </div>

              {/* Partner Etappe 6 — Partnerkonto: Kapital und Artikel getrennt, Gesamtsaldo darunter. */}
              <PartnerAccountBox capital={p.balance || 0} items={itemOverview.find(o => o.partnerId === p.id)} partnerName={p.name} />

              {/* PARTNER-ITEMS — gemeinsam gekaufte Artikel dieses Partners (getrennt vom Kapital oben). */}
              {(() => {
                const items = itemOverview.find(o => o.partnerId === p.id);
                return items ? <PartnerCardItems data={items} partnerName={p.name} onAction={setItemAction} /> : null;
              })()}

              <div className="flex gap-2" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE', flexWrap: 'wrap' }}>
                {/* v0.8.101 S2 — Gesellschafter-Geld nur mit Zahlungsrecht (dieselbe Regel prüfen Speicherfolge und PC2). */}
                {canPay && <>
                  <Button variant="secondary" onClick={() => openTx(p.id, 'INVESTMENT')} data-partner-tx-open="INVESTMENT"><TrendingUp size={12} /> Invest</Button>
                  <Button variant="secondary" onClick={() => openTx(p.id, 'WITHDRAWAL')} data-partner-tx-open="WITHDRAWAL"><TrendingDown size={12} /> Withdraw</Button>
                  <Button variant="ghost" onClick={() => openTx(p.id, 'PROFIT_DISTRIBUTION')} data-partner-tx-open="PROFIT_DISTRIBUTION"><Gift size={12} /> Profit Share</Button>
                </>}
                <Button variant="ghost" onClick={() => { setEditPartner(p); setEditForm({ ...p }); }}>Edit</Button>
                <Button variant="ghost" onClick={() => setHistoryId(p.id)}>History</Button>
              </div>

              {/* Recent transactions for this partner */}
              {transactions.filter(t => t.partnerId === p.id).slice(0, 4).length > 0 && (
                <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
                  <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>RECENT</span>
                  {transactions.filter(t => t.partnerId === p.id).slice(0, 4).map(t => (
                    <div key={t.id} className="flex justify-between items-center" style={{ padding: '4px 0', fontSize: 11 }}>
                      <div>
                        <span className="font-mono" style={{ color: '#0F0F10' }}>{t.transactionNumber}</span>
                        <span style={{ color: '#6B7280', marginLeft: 8 }}>{t.transactionDate}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span style={{
                          color: t.type === 'INVESTMENT' ? '#16A34A' : '#DC2626',
                        }}>{t.type === 'INVESTMENT' ? '+' : '−'}<Bhd v={t.amount}/> BHD</span>
                        <button {...primaryOnlyDeleteProps()} onClick={() => { if (blockDeleteOnClient()) return; deleteTransaction(t.id); }} className="cursor-pointer" style={{ background: 'none', border: 'none', color: '#9CA3AF', fontSize: 11 }}>×</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      <PartnerItemsPanel overview={itemOverview} partners={partners} action={itemAction} onActionDone={() => setItemAction(null)} focus={itemFocus} />

      {/* New Partner */}
      <Modal open={showNewPartner} onClose={() => setShowNewPartner(false)} title="New Partner" width={460}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <WriteError text={partnerFehler} />
          {partnerDuplicateMatches.length > 0 && (
            <DuplicateWarningBanner matches={partnerDuplicateMatches} entityLabel="partner" />
          )}
          <Input required label="NAME" placeholder="Partner full name" value={partnerForm.name || ''} onChange={e => setPartnerForm({ ...partnerForm, name: e.target.value })} autoFocus />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            <PhoneInput label="PHONE" value={partnerForm.phone || ''} onChange={v => setPartnerForm({ ...partnerForm, phone: v })} />
            <Input label="EMAIL" value={partnerForm.email || ''} onChange={e => setPartnerForm({ ...partnerForm, email: e.target.value })} />
          </div>
          <Input required label="PROFIT SHARE (%)" type="number" step="0.01" placeholder="0" value={partnerForm.sharePercentage ?? ''} onChange={e => setPartnerForm({ ...partnerForm, sharePercentage: parseFloat(e.target.value) || 0 })} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowNewPartner(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleCreatePartner()} disabled={!partnerForm.name || w.busy} data-partner-create-save>
              {partnerDuplicateMatches.length > 0 ? 'Create anyway' : 'Create Partner'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Transaction */}
      <Modal open={!!txModal} onClose={() => setTxModal(null)}
        title={txModal?.kind === 'INVESTMENT' ? 'Record Investment' : txModal?.kind === 'WITHDRAWAL' ? 'Record Withdrawal' : 'Profit Distribution'}
        width={460}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <WriteError text={txFehler} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            <Input required label="AMOUNT (BHD)" type="number" step="0.01" placeholder="0.00" value={txAmount} onChange={e => setTxAmount(e.target.value)} autoFocus data-partner-tx-amount />
            <Input required label="DATE" type="date" value={txDate} onChange={e => setTxDate(e.target.value)} data-partner-tx-date />
          </div>
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>METHOD</span>
            <div className="flex gap-2" style={{ marginTop: 6 }}>
              {(['cash', 'bank', 'benefit'] as const).map(m => {
                const active = txMethod === m;
                return (
                  <button key={m} onClick={() => setTxMethod(m)} className="cursor-pointer rounded" data-partner-tx-method={m}
                    style={{ padding: '8px 16px', fontSize: 13,
                      border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                      color: active ? '#0F0F10' : '#6B7280',
                      background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                    }}>{m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : 'Benefit'}</button>
                );
              })}
            </div>
          </div>
          <Input label="NOTES" placeholder="Optional" value={txNotes} onChange={e => setTxNotes(e.target.value)} data-partner-tx-notes />
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setTxModal(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleTx()} disabled={!txAmount || parseFloat(txAmount) <= 0 || w.busy} data-partner-tx-save>Confirm</Button>
          </div>
        </div>
      </Modal>

      <HistoryDrawer
        open={!!historyId}
        onClose={() => setHistoryId(null)}
        entityType="partners"
        entityId={historyId || ''}
        title="Partner History"
      />

      {/* Edit Partner Modal */}
      <Modal open={!!editPartner} onClose={() => setEditPartner(null)} title={`Edit Partner — ${editPartner?.name || ''}`} width={460}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <WriteError text={editPartner ? partnerFehler : ''} />
          <Input required label="NAME" value={editForm.name || ''} onChange={e => setEditForm({ ...editForm, name: e.target.value })} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <PhoneInput label="PHONE" value={editForm.phone || ''} onChange={v => setEditForm({ ...editForm, phone: v })} />
            <Input label="EMAIL" value={editForm.email || ''} onChange={e => setEditForm({ ...editForm, email: e.target.value })} />
          </div>
          <Input required label="SHARE %" type="number" value={editForm.sharePercentage ?? ''}
            onChange={e => setEditForm({ ...editForm, sharePercentage: Number(e.target.value) || 0 })} />
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>STATUS</span>
            <div className="flex gap-2">
              {[true, false].map(v => (
                <button key={String(v)} onClick={() => setEditForm({ ...editForm, active: v })}
                  className="cursor-pointer rounded"
                  style={{ padding: '7px 14px', fontSize: 12,
                    border: `1px solid ${(editForm.active ?? true) === v ? '#0F0F10' : '#D5D9DE'}`,
                    color: (editForm.active ?? true) === v ? '#0F0F10' : '#6B7280',
                    background: (editForm.active ?? true) === v ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{v ? 'Active' : 'Inactive'}</button>
              ))}
            </div>
          </div>
          {editPartner && (
            <PartnerClientLink partner={editPartner} onChanged={() => {
              const neu = usePartnerStore.getState().partners.find((p) => p.id === editPartner.id);
              if (neu) setEditPartner(neu);
            }} />
          )}
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>NOTES</span>
            <textarea value={editForm.notes || ''}
              onChange={e => setEditForm({ ...editForm, notes: e.target.value })}
              rows={3}
              style={{ width: '100%', background: 'transparent', border: '1px solid #D5D9DE', borderRadius: 6, padding: '8px 10px', fontSize: 13, color: '#0F0F10' }} />
          </div>
          <div className="flex justify-between gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="danger" {...primaryOnlyDeleteProps()} onClick={async () => {
              if (blockDeleteOnClient()) return;
              if (editPartner && await window.confirm(`Delete partner "${editPartner.name}"?`)) {
                try {
                  deletePartner(editPartner.id);
                  setEditPartner(null);
                } catch (e) {
                  alert(e instanceof Error ? e.message : String(e));
                }
              }
            }}>Delete</Button>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setEditPartner(null)}>Cancel</Button>
              <Button variant="primary" disabled={w.busy} data-partner-save onClick={() => void handleSavePartner()}>Save</Button>
            </div>
          </div>
        </div>
      </Modal>
    </PageLayout>
  );
}
