// Transfer-Detail-Page (2026-05-18) — eigene Detail-Ansicht pro Approval-Transfer.
// Vorher fuehrte ein Row-Klick in der Transfer-Liste nur zu /agents/:agentId oder
// /invoices/:invoiceId; ein einzelner Transfer hatte kein eigenes Fenster.
// Diese Page zeigt: Header (Transfer# + Status), KPI-Strip (Our Price / Amount /
// Paid / Outstanding), Produkt-Card, Agent + Linked-Customer-Info, optional
// Linked-Invoice, Notes/Meta + Action-Buttons identisch zur TransferTable.
import { markTransferReturnedOnPrimary, markTransferSoldOnPrimary } from '@/core/data/store-actions-on-primary';
import { useEffect, useMemo, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, FileText, History as HistoryIcon, Trash2 } from 'lucide-react';
import { useGoBack } from '@/hooks/useGoBack';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { StatusDot } from '@/components/ui/StatusDot';
import { Bhd } from '@/components/ui/Bhd';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { computeAgentTransferSale, settlementLineLabel, settlementModelLabel } from '@/core/agent/economics';
import { useAgentStore } from '@/stores/agentStore';
import { useProductStore } from '@/stores/productStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import type { AgentTransfer, Invoice } from '@/core/models/types';
import { useSharedWrites, fehlertext, nichtAmClient } from '@/core/data/shared-write';
import { canConvertTransfer, transferBillTo, transferConvertBody, transferICollectedBlocker, transferTaxSchemesIssue, type TransferTaxScheme } from '@/core/agents/transfer-rules';
import { TransferTaxSchemeFields } from '@/components/agents/TransferTaxSchemeFields';
import { computeAgentShare } from '@/core/agents/agent-share';
import { AgentCollectionChoice, AgentDeductCheckboxes, deductFlagsBody, deductFlagsOf, type DeductFlags } from '@/components/agents/AgentCollectionFields';
import { AgentSharePanel } from '@/components/agents/AgentSharePanel';
import { WriteError } from '@/components/shared/WriteError';
import { isDurabilityDegraded } from '@/core/bridge/durability-state';
import { TransferEditModal } from '@/components/agents/TransferEditModal';
import { CombinedSaleDateModal } from '@/components/agents/CombinedSaleDateModal';
import {
  canUndoTransferConvert, convertTransferOnPrimary, correctTransferSaleDateOnPrimary, transferUndoBody, undoTransferConversionOnPrimary,
} from '@/core/agents/transfer-house';
import { customerFullName } from '@/core/customers/customer-name';

type TransferDisplayStatus = 'transferred' | 'unpaid' | 'partial' | 'settled' | 'returned' | 'cancelled';

function deriveTransferDisplayStatus(t: AgentTransfer, invoice?: Invoice): TransferDisplayStatus {
  if (t.status === 'returned') return 'returned';
  // Owner 14.11.2026 — ein per „Remove" stornierter Verkauf bleibt als Beleg stehen.
  if (t.status === 'cancelled') return 'cancelled';
  if (t.status === 'transferred') return 'transferred';
  if (t.invoiceId && invoice) {
    const paid = invoice.paidAmount || 0;
    const gross = invoice.grossAmount || 0;
    if (gross > 0 && paid >= gross - 0.005) return 'settled';
    if (paid > 0.005) return 'partial';
    return 'unpaid';
  }
  if (t.settlementStatus === 'paid') return 'settled';
  if (t.settlementStatus === 'partial') return 'partial';
  return 'unpaid';
}

export function TransferDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const goBack = useGoBack('/agents');
  const {
    agents, transfers, loadAgents, loadTransfers,
  } = useAgentStore();
  const { products, categories, loadProducts, loadCategories } = useProductStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { invoices, loadInvoices } = useInvoiceStore();
  // CENTRAL-UI-PARITY R5D — „Create Invoice" hat hier dieselben zwei Anschlüsse wie in der Liste.
  const w = useSharedWrites();

  useEffect(() => {
    loadAgents(); loadTransfers(); loadProducts(); loadCategories(); loadCustomers(); loadInvoices();
  }, [loadAgents, loadTransfers, loadProducts, loadCategories, loadCustomers, loadInvoices]);

  const transfer = useMemo(() => transfers.find(t => t.id === id), [transfers, id]);
  const agent = useMemo(() => transfer ? agents.find(a => a.id === transfer.agentId) : undefined, [agents, transfer]);
  const product = useMemo(() => transfer ? products.find(p => p.id === transfer.productId) : undefined, [products, transfer]);
  const linkedInvoice = useMemo(() => transfer?.invoiceId ? invoices.find(i => i.id === transfer.invoiceId) : undefined, [invoices, transfer]);
  // Sammelrechnung: „Correct sale date" gilt allen ihren Transfers — unbezahlt oder teilbezahlt.
  const sammel = useMemo(() => transfer?.invoiceId ? transfers.filter(t => t.invoiceId === transfer.invoiceId) : [], [transfers, transfer]);
  const linkedCustomer = useMemo(() => agent?.customerId ? customers.find(c => c.id === agent.customerId) : undefined, [customers, agent]);

  const customerOptions = useMemo(() => customers.map(c => ({
    id: c.id,
    label: `${customerFullName(c)}${c.company ? ` — ${c.company}` : ''}`.trim(),
    subtitle: c.phone || c.email || undefined,
  })), [customers]);

  // Modal-State (analog zur TransferTable, aber pro Transfer)
  const [soldOpen, setSoldOpen] = useState(false);
  const [soldPrice, setSoldPrice] = useState(0);
  // v0.7.22 — Bestätigung bei Verkauf unter Our Price (nur 'split').
  const [soldAck, setSoldAck] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const [convertCustomerId, setConvertCustomerId] = useState('');
  const [convertMode, setConvertMode] = useState<'existing' | 'auto'>('existing');
  const [convertError, setConvertError] = useState('');
  // v0.8.121 — „I collected from customer" und die beiden Abzüge (vorbelegt vom Transfer).
  const [convertCollection, setConvertCollection] = useState<'AGENT' | 'CUSTOMER'>('AGENT');
  const [convertFlags, setConvertFlags] = useState<DeductFlags>({ deductVat: false, deductCardFees: false });
  const [convertAgentCustomerId, setConvertAgentCustomerId] = useState('');
  // Owner 10.12.2026 — die Steuerart der Rechnungszeile, ausdrücklich gewählt (keine Vorauswahl).
  const [convertSchemes, setConvertSchemes] = useState<Record<string, TransferTaxScheme>>({});
  const [soldFlags, setSoldFlags] = useState<DeductFlags>({ deductVat: false, deductCardFees: false });
  // Owner 14.11.2026 — „Edit" und „Remove" im gemeinsamen Fenster (TransferEditModal); `'remove'` öffnet es dort.
  const [editOpen, setEditOpen] = useState<false | 'edit' | 'remove'>(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // v0.8.122 — „Correct sale date" (nur am Primary): Verkaufstag, bei unbezahlter Rechnung auch deren Datum — Nummer bleibt.
  const [sdOpen, setSdOpen] = useState(false);
  const [sdDay, setSdDay] = useState('');
  const [sdReason, setSdReason] = useState('');
  const [sdError, setSdError] = useState('');
  const [sdBusy, setSdBusy] = useState(false);
  const [sammelOpen, setSammelOpen] = useState(false);
  const [sammelHinweis, setSammelHinweis] = useState('');
  // v0.8.122 — Verkaufstag im Record Sale und Rechnungsdatum im Create Invoice (vorbelegt: heute bzw. Verkaufstag).
  const [soldDay, setSoldDay] = useState('');
  const [invDay, setInvDay] = useState('');
  const heuteJetzt = (): string => (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();

  if (!transfer) {
    return (
      <PageLayout title="Transfer Detail">
        <Card>
          <div style={{ padding: '60px 0', textAlign: 'center' }}>
            <p style={{ fontSize: 14, color: '#6B7280', marginBottom: 16 }}>Transfer not found.</p>
            <Button variant="ghost" onClick={() => goBack()}>← Back</Button>
          </div>
        </Card>
      </PageLayout>
    );
  }

  const displayStatus = deriveTransferDisplayStatus(transfer, linkedInvoice);
  const amount = linkedInvoice
    ? linkedInvoice.grossAmount
    : ((transfer.settlementAmount ?? transfer.actualSalePrice ?? transfer.agentPrice) || 0);
  const paid = linkedInvoice
    ? (linkedInvoice.paidAmount || 0)
    : (transfer.settlementStatus === 'paid'
      ? (transfer.settlementAmount ?? amount)
      : (transfer.settlementStatus === 'partial' ? (transfer.settlementPaidAmount || 0) : 0));
  const outstanding = Math.max(0, amount - paid);

  function openConvertModal() {
    let initialCustomerId = agent?.customerId || '';
    if (!initialCustomerId && agent) {
      const norm = (s?: string) => (s || '').replace(/\s+/g, '').toLowerCase();
      const phoneA = norm(agent.phone);
      const emailA = norm(agent.email);
      const whatsAppA = norm(agent.whatsapp);
      const match = customers.find(c =>
        (phoneA && norm(c.phone) === phoneA) ||
        (emailA && norm(c.email) === emailA) ||
        (whatsAppA && norm(c.whatsapp) === whatsAppA)
      );
      if (match) initialCustomerId = match.id;
    }
    setConvertCustomerId(initialCustomerId);
    setConvertAgentCustomerId(initialCustomerId);
    setConvertMode('existing');
    setConvertError('');
    setConvertCollection(transfer?.collectionPlan === 'CUSTOMER' ? 'CUSTOMER' : 'AGENT');
    setConvertFlags({ deductVat: transfer?.deductVat === true, deductCardFees: transfer?.deductCardFees === true });
    setInvDay(transfer?.soldAt ? transfer.soldAt.slice(0, 10) : heuteJetzt());
    setConvertSchemes({});
    setConvertOpen(true);
  }

  async function handleConvertConfirm() {
    if (!agent) { setConvertError('Agent not found.'); return; }
    const iCollected = convertCollection === 'CUSTOMER';
    const billTo = transferBillTo(iCollected ? 'existing' : convertMode, convertCustomerId);
    if (!billTo) { setConvertError(iCollected ? 'Please pick the end customer who bought the item.' : 'Please pick a customer or choose auto-create.'); return; }
    if (iCollected && agent.customerId && convertCustomerId === agent.customerId) {
      setConvertError('"I collected from customer" bills the END customer — not the agent. Pick the buyer.'); return;
    }
    const collection = iCollected ? { mode: 'CUSTOMER' as const, ...convertFlags } : undefined;
    const t = transfer!;
    const schemeIssue = transferTaxSchemesIssue([t.id], convertSchemes);
    if (schemeIssue) { setConvertError(schemeIssue); return; }
    const taxScheme = convertSchemes[t.id];
    if (w.remote && !t.revision) {
      setConvertError(fehlertext(nichtAmClient('creating this invoice (no revision loaded)')));
      return;
    }
    const r = await w.save('transfers.convert_to_invoice', {
      local: () => convertTransferOnPrimary(t.id, billTo, taxScheme, collection, invDay && invDay !== heuteJetzt() ? invDay : undefined),
      remote: () => ({
        ...transferConvertBody({ id: t.id, revision: t.revision, deductVat: t.deductVat, deductCardFees: t.deductCardFees, collectionPlan: t.collectionPlan }, billTo, collection, taxScheme),
        ...(invDay && invDay !== heuteJetzt() ? { invoiceDate: invDay } : {}),
      }),
    });
    if (r.kind !== 'ok') { setConvertError(fehlertext(r)); return; }
    setConvertOpen(false);
    loadTransfers();
    navigate(`/invoices/${r.value.invoiceId}`);
  }

  // R5D.1 — „Edit", „Sold", „Return" dieser Seite: dieselben geteilten Buchungen wie die Zeile der
  // Transferliste (`transfers.update` / `.mark_sold` / `.mark_returned`), am Primary dieselben
  // Hausfunktionen. Ohne gelesene Fassung schickt der Client gar nicht erst.
  function fassungVon(was: string): number | null {
    const rev = transfer?.revision;
    if (w.remote && !rev) { alert(fehlertext(nichtAmClient(was + ' (no revision loaded)'))); return null; }
    return rev ?? 0;
  }
  async function verkaufen() {
    const t = transfer!;
    const fassung = fassungVon('marking this transfer sold');
    if (fassung === null) return;
    if (!await w.ok('transfers.mark_sold', {
      local: async () => { await markTransferSoldOnPrimary(t.id, soldPrice, undefined, soldAck, soldFlags, soldDay && soldDay !== heuteJetzt() ? { soldDate: soldDay } : undefined); return {}; },
      remote: () => ({
        transferId: t.id, salePrice: soldPrice, expectedRevision: fassung,
        ...(soldDay && soldDay !== heuteJetzt() ? { soldDate: soldDay } : {}),
        ...(soldAck ? { acknowledgeBelowPrice: true } : {}),
        ...deductFlagsBody(soldFlags, t.collectionPlan ?? null),
      }),
    })) return;
    setSoldOpen(false); setSoldAck(false);
    loadTransfers();
  }
  async function zuruecknehmen() {
    const t = transfer!;
    const fassung = fassungVon('returning this transfer');
    if (fassung === null) return;
    if (!await w.ok('transfers.mark_returned', {
      local: async () => { await markTransferReturnedOnPrimary(t.id); return {}; },
      remote: () => ({ id: t.id, expectedRevision: fassung }),
    })) return;
    loadTransfers(); loadProducts();
  }
  /** R6E — „Undo Convert": dieselbe Buchung wie die Zeile der Liste; die Rechnung wird storniert. */
  async function umwandlungZuruecknehmen() {
    const t = transfer!;
    if (!(await window.confirm('Undo convert? The invoice will be cancelled and the transfer reset to "Sold".'))) return;
    const fassung = fassungVon('undoing this conversion');
    if (fassung === null) return;
    if (!await w.ok('transfers.undo_convert', {
      local: () => undoTransferConversionOnPrimary(t.id, fassung || undefined),
      remote: () => transferUndoBody({ id: t.id, revision: fassung }),
    })) return;
    loadTransfers(); loadInvoices(); loadProducts();
  }

  /** v0.8.122 — „Correct sale date": am Primary, solange nichts bezahlt ist (die Hausfunktion prüft alles noch einmal). */
  async function verkaufstagBerichtigen() {
    const t = transfer!;
    setSdBusy(true); setSdError('');
    try {
      await correctTransferSaleDateOnPrimary(t.id, sdDay, sdReason, t.revision || undefined);
      setSdOpen(false);
      loadTransfers(); loadInvoices();
    } catch (e) {
      setSdError(e instanceof Error ? e.message : String(e));
    } finally { setSdBusy(false); }
  }

  const formattedTransferred = (transfer.transferredAt || transfer.createdAt || '').split('T')[0];
  const heuteTag = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  const formattedSold = transfer.soldAt ? transfer.soldAt.split('T')[0] : '';
  const formattedReturned = transfer.returnedAt ? transfer.returnedAt.split('T')[0] : '';

  return (
    <PageLayout
      title={`Transfer ${transfer.transferNumber}`}
      subtitle={agent?.name ? `Approval: ${agent.name}` : 'Approval Transfer'}
      actions={
        <div className="flex gap-2 items-center">
          <Button variant="ghost" onClick={() => goBack()}>
            <ArrowLeft size={14} /> Back
          </Button>
          <Button variant="ghost" onClick={() => setHistoryOpen(true)}>
            <HistoryIcon size={14} /> History
          </Button>
        </div>
      }
    >
      <div style={{ maxWidth: 1100, display: 'flex', flexDirection: 'column', gap: 18 }}>
        <WriteError text={w.fehler || (isDurabilityDegraded() ? sammelHinweis : '')} />
        {/* Hero / KPI strip */}
        <Card style={{ padding: 18 }}>
          <div className="flex items-center justify-between" style={{ marginBottom: 14 }}>
            <div className="flex items-center gap-3">
              <span className="font-mono" style={{ fontSize: 15, color: '#0F0F10', fontWeight: 600 }}>
                {transfer.transferNumber}
              </span>
              <StatusDot status={displayStatus} />
            </div>
            <span style={{ fontSize: 11, color: '#9CA3AF' }}>
              transferred {formattedTransferred || '—'}
              {formattedSold && ` · sold ${formattedSold}`}
              {formattedReturned && ` · returned ${formattedReturned}`}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12 }}>
            {[
              { label: 'Our Price', value: transfer.agentPrice || 0, color: '#4B5563' },
              { label: 'Amount', value: amount, color: '#0F0F10' },
              { label: 'Paid', value: paid, color: paid > 0 ? '#16A34A' : '#6B7280' },
              { label: 'Outstanding', value: outstanding, color: outstanding > 0 ? '#DC2626' : '#6B7280' },
            ].map(k => (
              <div key={k.label} style={{
                padding: '10px 12px', borderRadius: 8,
                background: '#FAFBFC', border: '1px solid #E5E9EE',
              }}>
                <div style={{ fontSize: 10, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 4 }}>
                  {k.label}
                </div>
                <div className="font-mono" style={{ fontSize: 16, color: k.color, fontWeight: 600 }}>
                  <Bhd v={k.value} /> <span style={{ fontSize: 10, color: '#9CA3AF', fontWeight: 400 }}>BHD</span>
                </div>
              </div>
            ))}
          </div>
        </Card>

        {/* Actions */}
        <Card style={{ padding: 14 }}>
          <div className="flex flex-wrap gap-2">
            {transfer.status === 'transferred' && (
              <>
                <Button variant="primary" onClick={() => { w.clear(); setSoldPrice(transfer.agentPrice); setSoldFlags(deductFlagsOf(transfer)); setSoldDay(heuteJetzt()); setSoldOpen(true); }}
                  data-transfer-detail-sold>
                  Mark as Sold
                </Button>
                <Button variant="ghost" onClick={() => void zuruecknehmen()} disabled={w.busy} data-transfer-detail-return>
                  Mark as Returned
                </Button>
              </>
            )}
            {canConvertTransfer(transfer) && (
              <Button variant="primary" onClick={openConvertModal}>
                <FileText size={14} /> Create Invoice
              </Button>
            )}
            {transfer.invoiceId && linkedInvoice && (
              <>
                <Button variant="primary" onClick={() => navigate(`/invoices/${linkedInvoice.id}`)}>
                  <FileText size={14} /> Open Invoice ({formatInvoiceDisplayShort(linkedInvoice)})
                </Button>
                {canUndoTransferConvert(transfer, linkedInvoice) && (
                  <Button variant="ghost" onClick={() => void umwandlungZuruecknehmen()} disabled={w.busy} data-transfer-undo>
                    Undo Convert
                  </Button>
                )}
              </>
            )}
            {transfer.status === 'sold' && !w.remote && (!linkedInvoice || (linkedInvoice.paidAmount || 0) <= 0.005
              || (sammel.length > 1 && linkedInvoice.status !== 'FINAL' && !linkedInvoice.finalIssuedAt)) && (
              <Button variant="ghost" data-transfer-correct-sale-date onClick={() => {
                if (sammel.length > 1) { setSammelOpen(true); return; }
                setSdDay(formattedSold || heuteTag); setSdReason(''); setSdError(''); setSdOpen(true);
              }}>
                Correct sale date
              </Button>
            )}
            <Button variant="ghost" onClick={() => { w.clear(); setEditOpen('edit'); }}
              data-transfer-detail-edit>
              Edit
            </Button>
            <div style={{ flex: 1 }} />
            <Button variant="ghost" disabled={transfer.status === 'cancelled'} onClick={() => { w.clear(); setEditOpen('remove'); }}
              data-transfer-detail-remove>
              <Trash2 size={14} color="#DC2626" /> <span style={{ color: '#DC2626' }}>Remove</span>
            </Button>
          </div>
        </Card>

        {/* Item + Approval */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
          <Card style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '10px 14px', borderBottom: '1px solid #E5E9EE' }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}>Item</span>
            </div>
            <div style={{ padding: 14 }}>
              {product ? (
                <button
                  onClick={() => navigate(`/collection/${product.id}`)}
                  className="cursor-pointer"
                  style={{ background: 'none', border: 'none', padding: 0, textAlign: 'left', width: '100%' }}
                  title="Open product detail"
                >
                  <ProductHoverCard product={product} categories={categories} />
                </button>
              ) : (
                <div style={{ padding: 16, fontSize: 12, color: '#9CA3AF', textAlign: 'center' }}>
                  Product no longer available.
                </div>
              )}
            </div>
          </Card>

          <Card style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '10px 14px', borderBottom: '1px solid #E5E9EE' }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: '#0F0F10' }}>Approval / Agent</span>
            </div>
            <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {agent ? (
                <>
                  <button
                    onClick={() => navigate(`/agents/${agent.id}`)}
                    className="cursor-pointer"
                    style={{
                      background: 'none', border: 'none', padding: 0, textAlign: 'left',
                      color: '#715DE3', fontSize: 15, fontWeight: 600,
                      textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: 3,
                    }}
                    title="Open approval detail"
                  >
                    {agent.name}
                  </button>
                  {agent.company && <span style={{ fontSize: 12, color: '#4B5563' }}>{agent.company}</span>}
                  {agent.phone && <span style={{ fontSize: 12, color: '#4B5563' }}>Phone: {agent.phone}</span>}
                  {agent.email && <span style={{ fontSize: 12, color: '#4B5563' }}>Email: {agent.email}</span>}
                  <div style={{ borderTop: '1px solid #F0F2F5', paddingTop: 8, marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 4 }}>
                      Linked Customer
                    </div>
                    {linkedCustomer ? (
                      <button
                        onClick={() => navigate(`/clients/${linkedCustomer.id}`)}
                        className="cursor-pointer"
                        style={{
                          background: 'none', border: 'none', padding: 0,
                          color: '#715DE3', fontSize: 13,
                          textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: 3,
                        }}
                      >
                        {customerFullName(linkedCustomer)}
                        {linkedCustomer.company ? ` — ${linkedCustomer.company}` : ''}
                      </button>
                    ) : (
                      <span style={{ fontSize: 12, color: '#9CA3AF' }}>None linked</span>
                    )}
                  </div>
                </>
              ) : (
                <span style={{ fontSize: 12, color: '#9CA3AF' }}>Agent not found.</span>
              )}
            </div>
          </Card>
        </div>

        {/* Meta / Notes */}
        <Card style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
            <KvCell label="Transfer Number" value={transfer.transferNumber} mono />
            <KvCell label="Status" value={transfer.status.toUpperCase()} />
            <KvCell label="Return By" value={transfer.returnBy ? transfer.returnBy.split('T')[0] : '—'} />
            <KvCell label="Actual Sale Price"
              value={transfer.actualSalePrice ? <><Bhd v={transfer.actualSalePrice}/> BHD</> : '—'} />
            <KvCell label="Settlement Amount"
              value={transfer.settlementAmount ? <><Bhd v={transfer.settlementAmount}/> BHD</> : '—'} />
            <KvCell label="Settlement Status" value={(transfer.settlementStatus || 'pending').toUpperCase()} />
            {/* v0.7.22 — Abrechnungsmodell + (bei split) Kunden-Marge. Die Marge
                wird aus dem SSOT-Helper abgeleitet (nicht persistiert), damit
                commission_amount sauber "was wir auszahlen" = 0 bleibt. */}
            <KvCell label="Settlement Model" value={settlementModelLabel(transfer)} />
            {(() => {
              const sold = transfer.actualSalePrice || 0;
              const custShare = sold > 0 ? computeAgentTransferSale(transfer, sold).customerShare : 0;
              return (transfer.settlementModel === 'split') && custShare > 0 ? (
                <KvCell label="Customer Keeps" value={<><Bhd v={custShare}/> BHD</>} />
              ) : null;
            })()}
          </div>
          {transfer.notes && (
            <div style={{ borderTop: '1px solid #F0F2F5', paddingTop: 10 }}>
              <div style={{ fontSize: 10, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 4 }}>
                Notes
              </div>
              <p style={{ fontSize: 13, color: '#0F0F10', whiteSpace: 'pre-wrap', margin: 0 }}>{transfer.notes}</p>
            </div>
          )}
        </Card>

        {/* v0.8.121 — Agentenanteil („I collected from customer") bzw. die Abzüge für später. */}
        <AgentSharePanel transfer={transfer} />
      </div>

      {/* Sold Modal */}
      <Modal open={soldOpen} onClose={() => { setSoldOpen(false); setSoldAck(false); }} title="Record Sale" width={420}>
        {(() => {
          // v0.7.22 — SSOT-Vorschau: Settlement an uns + Kunden-Anteil je nach Modell.
          const econ = computeAgentTransferSale(transfer, soldPrice);
          const isSplit = (transfer.settlementModel || 'full') === 'split';
          const needsAck = isSplit && soldPrice > 0 && econ.belowPrice;
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12 }}>
                <div className="flex justify-between" style={{ marginBottom: isSplit ? 4 : 0 }}>
                  <span style={{ color: '#6B7280' }}>Our Price</span>
                  <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={transfer.agentPrice || 0}/> BHD</span>
                </div>
                {isSplit && (
                  <div className="flex justify-between">
                    <span style={{ color: '#6B7280' }}>Model</span>
                    <span style={{ color: '#0F0F10' }}>{settlementModelLabel(transfer)}</span>
                  </div>
                )}
              </div>
              <WriteError text={w.fehler} />
              <Input required label="ACTUAL SALE PRICE (BHD)" type="number"
                placeholder="Actually sold — may differ"
                value={soldPrice || ''}
                onChange={e => { setSoldPrice(Number(e.target.value)); setSoldAck(false); }} />
              <Input label="SALE DATE" type="date" value={soldDay} min={formattedTransferred || undefined} max={heuteJetzt()}
                onChange={e => setSoldDay(e.target.value)} data-sold-day />
              <AgentDeductCheckboxes withPlan value={soldFlags} onChange={setSoldFlags} />

              {/* Live-Vorschau */}
              {soldPrice > 0 && (
                <div className="rounded font-mono" style={{
                  padding: 14, background: '#F2F7FA', border: '1px solid #E5E9EE', fontSize: 13,
                }}>
                  <div className="flex justify-between" style={{ marginBottom: isSplit ? 8 : 0 }}>
                    <span style={{ color: '#6B7280' }}>{settlementLineLabel(transfer)}</span>
                    <span style={{ color: '#0F0F10' }}><Bhd v={econ.ourSettlement}/> BHD</span>
                  </div>
                  {isSplit && (
                    <div className="flex justify-between">
                      <span style={{ color: '#6B7280' }}>Customer keeps</span>
                      <span style={{ color: '#7EAA6E' }}><Bhd v={econ.customerShare}/> BHD</span>
                    </div>
                  )}
                </div>
              )}

              {/* Unter-Preis-Warnung (nur split) */}
              {needsAck && (
                <div style={{
                  padding: '12px 14px', borderRadius: 8,
                  background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.30)',
                  fontSize: 12, color: '#DC2626',
                }}>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>
                    ⚠ Sale below Our Price (<Bhd v={transfer.agentPrice || 0}/> BHD)
                  </div>
                  <div style={{ marginBottom: 10, color: '#7A2A2A' }}>
                    No split — we receive only the actual amount (<Bhd v={soldPrice}/> BHD).
                  </div>
                  <label className="flex items-center gap-2 cursor-pointer" style={{ fontSize: 12 }}>
                    <input type="checkbox" checked={soldAck} onChange={e => setSoldAck(e.target.checked)} />
                    <span>I confirm the below-price sale</span>
                  </label>
                </div>
              )}

              <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
                <Button variant="ghost" onClick={() => { setSoldOpen(false); setSoldAck(false); }}>Cancel</Button>
                <Button variant="primary" onClick={() => {
                  if (soldPrice > 0) void verkaufen();
                }} disabled={soldPrice <= 0 || (needsAck && !soldAck) || w.busy} data-transfer-sold-confirm>Confirm Sale</Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Convert Modal */}
      <Modal open={convertOpen} onClose={() => setConvertOpen(false)} title="Create Invoice from Transfer" width={460}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Input label="INVOICE DATE" type="date" value={invDay} min={formattedSold || undefined} max={heuteJetzt()}
            onChange={e => setInvDay(e.target.value)} data-convert-invoice-day />
          {(() => {
            const iBlock = transferICollectedBlocker(transfer);
            return (
              <AgentCollectionChoice value={convertCollection} disabledCustomer={!!iBlock} disabledReason={iBlock?.message}
                onChange={(v) => {
                  setConvertCollection(v); setConvertError('');
                  setConvertCustomerId(v === 'CUSTOMER' ? '' : convertAgentCustomerId);
                  if (v === 'CUSTOMER') setConvertMode('existing');
                }} />
            );
          })()}
          {convertCollection === 'CUSTOMER' ? (() => {
            const sale = transfer.actualSalePrice || 0;
            const preview = computeAgentShare({ settlementModel: transfer.settlementModel, ourPrice: transfer.agentPrice || 0,
              shopPct: transfer.excessSplitPct, invoiceGross: sale, invoiceVat: 0, cardFees: 0, deductVat: false, deductCardFees: false });
            return (
              <div data-i-collected-summary style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12 }}>
                <div className="flex justify-between" style={{ marginBottom: 4 }}>
                  <span style={{ color: '#6B7280' }}>Customer invoice (full sale price)</span>
                  <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={sale}/> BHD</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: '#6B7280' }}>Agent share {preview.model === 'full' ? '(full model — none)' : `(${preview.agentPct}% of the excess, before deductions)`}</span>
                  <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={preview.share}/> BHD</span>
                </div>
                <div style={{ marginTop: 8 }}>
                  <AgentDeductCheckboxes compact value={convertFlags} onChange={setConvertFlags} />
                </div>
                <div style={{ marginTop: 6, color: '#6B7280', fontSize: 11 }}>
                  The agent share is owed from the moment the invoice is created and follows the invoice (VAT, card fees, returns).
                </div>
              </div>
            );
          })() : (
          <div style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12 }}>
            <div className="flex justify-between" style={{ marginBottom: 4 }}>
              <span style={{ color: '#6B7280' }}>Transfer</span>
              <span className="font-mono" style={{ color: '#0F0F10' }}>{transfer.transferNumber}</span>
            </div>
            <div className="flex justify-between" style={{ marginBottom: 4 }}>
              <span style={{ color: '#6B7280' }}>Agent</span>
              <span style={{ color: '#0F0F10' }}>{agent?.name || '—'}</span>
            </div>
            <div className="flex justify-between">
              <span style={{ color: '#6B7280' }}>Settlement</span>
              <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={transfer.settlementAmount || 0}/> BHD</span>
            </div>
          </div>
          )}
          {transfer && <TransferTaxSchemeFields items={[{ id: transfer.id, label: transfer.transferNumber }]} value={convertSchemes}
            onChange={(v) => { setConvertSchemes(v); setConvertError(''); }} />}
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>{convertCollection === 'CUSTOMER' ? 'END CUSTOMER' : 'BILL TO'}</span>
            {convertCollection !== 'CUSTOMER' && <div className="flex gap-2" style={{ marginBottom: 10 }}>
              {(['existing', 'auto'] as const).map(m => (
                <button key={m} onClick={() => setConvertMode(m)}
                  className="cursor-pointer rounded transition-all"
                  style={{ padding: '7px 14px', fontSize: 12,
                    border: `1px solid ${convertMode === m ? '#0F0F10' : '#D5D9DE'}`,
                    color: convertMode === m ? '#0F0F10' : '#6B7280',
                    background: convertMode === m ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{m === 'existing' ? 'Pick existing customer' : 'Auto-create from agent'}</button>
              ))}
            </div>}
            {convertCollection === 'CUSTOMER' || convertMode === 'existing' ? (
              <SearchSelect
                placeholder="Search customers…"
                options={customerOptions}
                value={convertCustomerId}
                onChange={setConvertCustomerId}
              />
            ) : (
              <div style={{ padding: '10px 14px', background: '#F2F7FA', border: '1px solid #E5E9EE', borderRadius: 6, fontSize: 12, color: '#4B5563' }}>
                Wird angelegt: <strong style={{ color: '#0F0F10' }}>{agent?.name}</strong>
                {agent?.company ? ` · ${agent.company}` : ''}
                {agent?.phone ? ` · ${agent.phone}` : ''}
              </div>
            )}
          </div>
          {convertError && (
            <div style={{ padding: '8px 12px', background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.3)', borderRadius: 6, fontSize: 12, color: '#DC2626' }}>
              {convertError}
            </div>
          )}
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setConvertOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleConvertConfirm()} data-transfer-convert-confirm
              disabled={w.busy || !transfer || !!transferTaxSchemesIssue([transfer.id], convertSchemes)}>
              <FileText size={14} /> Create Invoice
            </Button>
          </div>
        </div>
      </Modal>

      {sammelOpen && linkedInvoice && (
        <CombinedSaleDateModal invoice={linkedInvoice} transfers={sammel} onClose={(ungespeichert) => { setSammelOpen(false); setSammelHinweis(ungespeichert ?? ''); }}
          onDone={() => { setSammelOpen(false); setSammelHinweis(''); loadTransfers(); loadInvoices(); }} />
      )}

      {/* v0.8.122 — Correct sale date */}
      <Modal open={sdOpen} onClose={() => setSdOpen(false)} title="Correct sale date" width={420}>
        <div className="flex flex-col gap-3" data-sale-date-modal>
          <p style={{ fontSize: 12, color: '#4B5563', margin: 0 }}>
            {linkedInvoice
              ? `The sale date and the date of invoice ${formatInvoiceDisplayShort(linkedInvoice)} move to this day. The invoice number stays; the bookings are reversed on their old day and booked again on the new day.`
              : 'The sale date moves to this day; the sale booking is reversed on its old day and booked again on the new day.'}
          </p>
          <Input label="SALE DATE" type="date" value={sdDay} min={formattedTransferred || undefined} max={heuteTag}
            onChange={e => setSdDay(e.target.value)} data-sale-date-day />
          <Input label="REASON" value={sdReason} onChange={e => setSdReason(e.target.value)} placeholder="e.g. agent sold on this day" data-sale-date-reason />
          {sdError && <div style={{ fontSize: 12, color: '#DC2626' }} data-sale-date-error>{sdError}</div>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setSdOpen(false)}>Cancel</Button>
            <Button variant="primary" disabled={sdBusy || !sdDay || sdReason.trim().length < 3 || sdDay === formattedSold}
              onClick={() => void verkaufstagBerichtigen()} data-sale-date-confirm>
              Correct date
            </Button>
          </div>
        </div>
      </Modal>

      {/* Owner 14.11.2026 — „Edit Transfer" und „Remove": dasselbe Fenster wie in der Liste. Gelöscht → zurück zur Liste;
          storniert → der Transfer bleibt hier als „Cancelled" stehen. */}
      {editOpen && (
        <TransferEditModal transfer={transfer} startWithRemove={editOpen === 'remove'} onClose={() => setEditOpen(false)}
          onDone={(kind) => {
            setEditOpen(false);
            loadTransfers(); loadProducts(); loadInvoices();
            if (kind === 'deleted') goBack();
          }} />
      )}

      {/* History */}
      <HistoryDrawer
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        entityType="agent_transfers"
        entityId={transfer.id}
        title="Transfer History"
      />
    </PageLayout>
  );
}

function KvCell({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div>
      <div style={{ fontSize: 10, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 2 }}>
        {label}
      </div>
      <div className={mono ? 'font-mono' : ''} style={{ fontSize: 13, color: '#0F0F10' }}>{value}</div>
    </div>
  );
}
