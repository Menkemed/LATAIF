import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FileSpreadsheet, Printer, Search, UserCheck } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { todayIso, latestBusinessDate } from '@/core/utils/business-date';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { productMatchesQuery } from '@/core/products/product-search';
import { PhoneInput } from '@/components/ui/PhoneInput';
import { DuplicateWarningBanner } from '@/components/contacts/DuplicateWarningBanner';
import { findSimilarContacts } from '@/core/contacts/duplicate-check';
import { QuickCustomerModal } from '@/components/customers/QuickCustomerModal';
import { TransferTable } from '@/components/agents/TransferTable';
import { StaffSelect } from '@/components/employees/StaffSelect';
import { StaffFilterPill } from '@/components/employees/StaffFilterPill';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import { PrintItemsFilterModal } from '@/components/print/PrintItemsFilterModal';
import { runApprovalPrint } from '@/core/pdf/agent-print-helpers';
import { approvalPrintImageUrl, exportApprovalsToExcel } from './approval-excel';
import type { ItemListFilter } from '@/core/pdf/itemListPdf';
import { useAgentStore } from '@/stores/agentStore';
import { useProductStore } from '@/stores/productStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useOrderStore } from '@/stores/orderStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { agentOverview } from '@/core/agents/agent-overview';
import { useEmployeeStore } from '@/stores/employeeStore';
import type { Agent } from '@/core/models/types';
import { Bhd } from '@/components/ui/Bhd';
import { useSharedWrites, fehlertext } from '@/core/data/shared-write';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { WriteError } from '@/components/shared/WriteError';
import {
  TRANSFER_BATCH_MAX, TransferActionRejected, clampTransferSplitPct, isTransferableStock, normalizeTransferBatch,
  transferBatchBody, transferBatchItemTerms, transferCreateBody, type TransferBatchForm,
} from '@/core/agents/transfer-rules';
import { createTransferOnPrimary, createTransfersOnPrimary } from '@/core/agents/transfer-house';
import { AgentDeductCheckboxes } from '@/components/agents/AgentCollectionFields';
import { saveAgentUpdate } from '@/core/masterdata/masterdata-save';
import { productDisplayName } from '@/core/products/display-name';
import { useListState } from '@/hooks/useListNav';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { dayInRange } from '@/core/reports/report-period-lists';
import { customerFullName } from '@/core/customers/customer-name';
import { useFloatingFit } from '@/components/ui/floating-fit';


/** Owner 14.11.2026 — ein gewähltes Stück der Mehrfachauswahl: eigener Preis, auf Wunsch eigenes Modell / eigener Anteil. */
interface AuswahlStueck {
  productId: string;
  /** Text wie im Feld (vorbelegt mit dem geplanten Verkaufspreis). */
  ourPrice: string;
  /** Leer = das gemeinsame Modell. */
  settlementModel?: 'full' | 'split';
  /** Leer = der gemeinsame Anteil. */
  excessSplitPct?: number;
}

/** Die gemeinsamen Angaben der Maske (Kunde, Daten, Mitarbeiter, Notiz, Modell); Stück und Preis stehen je Auswahl. */
interface NewTransferForm {
  customerId?: string;
  returnBy?: string;
  /** BUSINESS-DATE — Tag der Übergabe (leer = heute). */
  transferredAt?: string;
  notes?: string;
  staffId?: string;
  // v0.7.22 — Abrechnungsmodell: 'full' (Kunde schuldet vollen Betrag) vs.
  // 'split' (Our Price + Überschuss-Split). excessSplitPct = Shop-Anteil %.
  settlementModel?: 'full' | 'split';
  excessSplitPct?: number;
  /** v0.8.121 — Abzüge für einen späteren „I collected"-Verkauf (Standard aus). */
  deductVat?: boolean;
  deductCardFees?: boolean;
  /** v0.8.121 — Vormerkung der Abrechnungsart (unabhängig von den Abzügen). */
  collectionPlan?: 'AGENT' | 'CUSTOMER';
}

export function AgentList() {
  const { agents, transfers, loadAgents, loadTransfers, deleteAgent } = useAgentStore();
  // CENTRAL-UI-PARITY R5D — „Transfer Item" hat zwei Anschlüsse: am Primary die Hausfolge in EINER
  // Klammer, auf dem zweiten Rechner `transfers.create` mit genau den Werten dieser Maske.
  const w = useSharedWrites();
  const { products, categories, loadProducts, loadCategories } = useProductStore();
  // v0.6.9 — Soft-Reservation: ein an Approval gegebenes Stueck koennte schon
  // in einer offenen Order versprochen sein. Hinweis im Picker.
  const { orders, loadOrders, getAllProductReservations } = useOrderStore();
  const { customers, loadCustomers } = useCustomerStore();
  const { invoices, loadInvoices } = useInvoiceStore();
  const { loadEmployees } = useEmployeeStore();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [showNewTransfer, setShowNewTransfer] = useState(false);
  const [showQuickCustomer, setShowQuickCustomer] = useState(false);
  const [tab, setTab] = useListState<'agents' | 'transfers'>('tab', 'agents');
  // UX-0136 — einheitlicher Datumsfilter, bleibt beim Zurückgehen.
  const [dateFrom, setDateFrom] = useListState<string>('dateFrom', '');
  const [dateTo, setDateTo] = useListState<string>('dateTo', '');
  const [transferForm, setTransferForm] = useState<NewTransferForm>({});
  // Owner 14.11.2026 — Mehrfachauswahl: die gewählten Stücke in der Reihenfolge des Ankreuzens (bleiben über die Suche hinweg).
  const [auswahl, setAuswahl] = useState<AuswahlStueck[]>([]);
  const [editAgent, setEditAgent] = useState<Agent | null>(null);
  const [editAgentForm, setEditAgentForm] = useState<Partial<Agent>>({});
  const [agentFehler, setAgentFehler] = useState('');
  const [showPrintAll, setShowPrintAll] = useState(false);
  const [showExcelAll, setShowExcelAll] = useState(false);
  const [excelBusy, setExcelBusy] = useState(false);

  const staffFilter = searchParams.get('staff') || '';

  useEffect(() => { loadAgents(); loadTransfers(); loadProducts(); loadCategories(); loadCustomers(); loadInvoices(); loadEmployees(); loadOrders(); }, [loadAgents, loadTransfers, loadProducts, loadCategories, loadCustomers, loadInvoices, loadEmployees, loadOrders]);

  // v0.6.9 — Reservierungen vorberechnen (Soft-Hint im Picker).
  const productReservations = useMemo(() => getAllProductReservations(), [orders, getAllProductReservations]);

  // Transfer-Picker: Suche + Hover-Preview
  const [transferSearch, setTransferSearch] = useState('');
  const [transferHovered, setTransferHovered] = useState<{ id: string; rect: DOMRect } | null>(null);
  const transferPreviewRef = useFloatingFit<HTMLDivElement>();
  const transferListRef = useRef<HTMLDivElement>(null);

  // Reset Picker-State wenn das Modal aufgemacht / geschlossen wird, damit alte
  // Hover-Karten + Search-Query nicht in die naechste Session leaken.
  useEffect(() => {
    if (!showNewTransfer) {
      setTransferSearch('');
      setTransferHovered(null);
    }
  }, [showNewTransfer]);

  // Duplicate-Check beim Edit (Name/Phone Aenderung) — Agent selbst ausschliessen.
  const agentDuplicateMatches = useMemo(() => {
    if (!editAgent) return [];
    return findSimilarContacts(
      { name: editAgentForm.name, phone: editAgentForm.phone, whatsapp: editAgentForm.whatsapp },
      agents,
      { excludeId: editAgent.id },
    );
  }, [editAgent, editAgentForm.name, editAgentForm.phone, editAgentForm.whatsapp, agents]);

  const filteredTransfers = useMemo(() => {
    const r = staffFilter ? transfers.filter(t => t.staffId === staffFilter) : transfers;
    return (dateFrom || dateTo) ? r.filter(t => dayInRange(t.transferredAt || t.createdAt, dateFrom, dateTo)) : r;
  }, [transfers, staffFilter, dateFrom, dateTo]);

  // Customer-Optionen für Edit-Agent + New-Transfer-Modal
  const customerOptions = useMemo(() => customers.map(c => ({
    id: c.id,
    label: `${customerFullName(c)}${c.company ? ` — ${c.company}` : ''}`.trim(),
    subtitle: c.phone || c.email || undefined,
  })), [customers]);

  // R5D.1 — dieselbe Regel, die auch das Haus beim Anlegen prüft: nur was im Lager liegt.
  const availableProducts = useMemo(() => products.filter(p => isTransferableStock(p.stockStatus)), [products]);

  // Deep-Match über Brand / Name / SKU / Condition + alle Attribut-Werte —
  // key-agnostisch via productSearchText (gleiche Suche wie Sales/Order/Purchase).
  const filteredTransferProducts = useMemo(() => {
    if (!transferSearch.trim()) return availableProducts;
    return availableProducts.filter(p => productMatchesQuery(p, transferSearch));
  }, [availableProducts, transferSearch]);

  // Owner 14.11.2026 — ein Stück an- oder abwählen (höchstens TRANSFER_BATCH_MAX); der Preis ist mit dem geplanten
  // Verkaufspreis vorbelegt, wie bisher beim Einzeltransfer.
  function auswahlUmschalten(p: { id: string; plannedSalePrice?: number; purchasePrice?: number }) {
    setAuswahl((a) => {
      if (a.some((x) => x.productId === p.id)) return a.filter((x) => x.productId !== p.id);
      if (a.length >= TRANSFER_BATCH_MAX) return a;
      const preis = p.plannedSalePrice || p.purchasePrice;
      return [...a, { productId: p.id, ourPrice: preis ? String(preis) : '' }];
    });
  }
  const auswahlAendern = (id: string, patch: Partial<AuswahlStueck>) =>
    setAuswahl((a) => a.map((x) => (x.productId === id ? { ...x, ...patch } : x)));

  // Die Mehrfachauswahl in der Form der geteilten Regel — dieselbe Prüfung wie am Primary und fern (`normalizeTransferBatch`).
  const batchForm: TransferBatchForm = {
    customerId: transferForm.customerId, returnBy: transferForm.returnBy, transferredAt: transferForm.transferredAt,
    notes: transferForm.notes, staffId: transferForm.staffId,
    settlementModel: transferForm.settlementModel, excessSplitPct: transferForm.excessSplitPct,
    deductVat: transferForm.deductVat, deductCardFees: transferForm.deductCardFees, collectionPlan: transferForm.collectionPlan,
    items: auswahl.map((x) => ({
      productId: x.productId, ourPrice: Number(x.ourPrice) || undefined,
      ...(x.settlementModel ? { settlementModel: x.settlementModel } : {}),
      ...(x.excessSplitPct !== undefined ? { excessSplitPct: x.excessSplitPct } : {}),
    })),
  };
  const auswahlProblem = ((): string | null => {
    if (auswahl.length === 0) return null;
    try { normalizeTransferBatch({ ...batchForm, customerId: batchForm.customerId || 'pending' }); return null; }
    catch (e) { return e instanceof TransferActionRejected ? e.message : String(e); }
  })();

  async function handleCreateTransfer() {
    if (!transferForm.customerId || auswahl.length === 0 || auswahlProblem) return;
    // Ein Stück: der bisherige Einzelauftrag (auch ein älterer Primary versteht ihn). Mehrere: EIN Auftrag mit Artikelliste —
    // am Primary in EINER Transaktion, alle oder keiner. Modell und Anteil setzt DIESELBE Regel auf beiden Seiten.
    let r;
    if (auswahl.length === 1) {
      const [x] = batchForm.items!;
      const form = { ...transferForm, productId: x.productId, ourPrice: x.ourPrice, ...transferBatchItemTerms(transferForm, x) };
      r = await w.save('transfers.create', {
        local: () => createTransferOnPrimary(form),
        remote: () => transferCreateBody(form),
      });
    } else {
      r = await w.save('transfers.create', {
        local: () => createTransfersOnPrimary(batchForm),
        remote: () => transferBatchBody(batchForm),
      });
    }
    if (r.kind !== 'ok') return;
    loadTransfers(); loadAgents(); loadProducts();
    setShowNewTransfer(false);
    setTransferForm({});
    setAuswahl([]);
  }

  return (
    <PageLayout
      title="Approval & Distribution"
      subtitle={`${agents.length} approvals · ${transfers.filter(t => t.status === 'transferred').length} items on approval`}
      actions={
        <div className="flex gap-2 items-center">
          {tab === 'transfers' && <StaffFilterPill />}
          {tab === 'agents' && (
            <Button variant="ghost" onClick={() => setShowPrintAll(true)}>
              <Printer size={14} /> Print All
            </Button>
          )}
          {tab === 'agents' && (
            <Button variant="ghost" disabled={excelBusy} onClick={() => setShowExcelAll(true)}>
              <FileSpreadsheet size={14} /> {excelBusy ? 'Exporting…' : 'Export Excel'}
            </Button>
          )}
          <Button variant="primary" onClick={() => { w.clear(); setShowNewTransfer(true); }}>New Transfer</Button>
        </div>
      }
    >
      {/* Tabs */}
      <div className="flex gap-1" style={{ marginBottom: 24 }}>
        {(['agents', 'transfers'] as const).map(t => (
          <button key={t} onClick={() => setTab(t)}
            className="cursor-pointer transition-all duration-200"
            style={{
              padding: '8px 20px', fontSize: 13, borderRadius: 6,
              border: 'none', background: tab === t ? '#E5E9EE' : 'transparent',
              color: tab === t ? '#0F0F10' : '#6B7280',
            }}>{t === 'agents' ? 'Approvals' : 'Transfers'}</button>
        ))}
      </div>

      {tab === 'agents' ? (
        /* Approval List */
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 20 }}>
          {agents.length === 0 && (
            <div style={{ gridColumn: '1 / -1', padding: '64px 0', textAlign: 'center' }}>
              <UserCheck size={40} strokeWidth={1} style={{ color: '#6B7280', margin: '0 auto 16px' }} />
              <p style={{ fontSize: 14, color: '#6B7280' }}>No approvals yet.</p>
            </div>
          )}
          {agents.map(agent => {
            // v0.8.124 — EINE Berechnung (core/agents/agent-overview.ts), dieselbe wie Agentendetail und Statement:
            // Total Sold = tatsächlicher Verkaufspreis; Forderung an den Agenten und unsere Schuld (Agentenanteil)
            // getrennt; die Kundenrechnung bei „I collected" gehört dem Kundenkonto und ist keine Agentenforderung.
            // Vorher: Sold = Abrechnungsbetrag (bei „I collected" 130 + 60 = 190) und Paid = Kundenrechnung.
            const myTransfers = transfers.filter(t => t.agentId === agent.id);
            const ov = agentOverview(myTransfers, (iid) => invoices.find(i => i.id === iid));
            const activeTransfers = myTransfers.filter(t => t.status === 'transferred');
            // Plan §Agent §Status (User-Spec): Aktiv = mindestens ein Item beim Agent.
            const isActive = activeTransfers.length > 0;
            return (
              <Card key={agent.id} hoverable onClick={() => navigate(`/agents/${agent.id}`)}>
                <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
                  <h3 style={{ fontSize: 16, color: '#0F0F10', fontWeight: 500 }}>{agent.name}</h3>
                  <span style={{ fontSize: 12, color: isActive ? '#7EAA6E' : '#AA6E6E' }}>
                    {isActive ? 'Active' : 'Inactive'}
                  </span>
                </div>
                {agent.company && <p style={{ fontSize: 12, color: '#6B7280', marginBottom: 8 }}>{agent.company}</p>}
                {agent.phone && <p style={{ fontSize: 12, color: '#4B5563', marginBottom: 4 }}>{agent.phone}</p>}
                <div style={{ borderTop: '1px solid #E5E9EE', marginTop: 12, paddingTop: 12 }}>
                  <div className="flex justify-between" style={{ fontSize: 12, marginBottom: 4 }}>
                    <span style={{ color: '#6B7280' }}>Items with Agent</span>
                    <span style={{ color: '#0F0F10' }}>{activeTransfers.length}</span>
                  </div>
                </div>
                <div style={{ borderTop: '1px solid #E5E9EE', marginTop: 10, paddingTop: 10, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase' }}>Total Given</div>
                    <div className="font-mono" data-agent-card-given style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={ov.totalGiven}/> BHD</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase' }}>Total Sold</div>
                    <div className="font-mono" data-agent-card-sold style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={ov.totalSold}/> BHD</div>
                  </div>
                  <div title="What the agent owes us (agent collected)">
                    <div style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase' }}>Agent Receivable</div>
                    <div className="font-mono" data-agent-card-receivable style={{ fontSize: 13, color: ov.agentReceivable > 0 ? '#AA6E6E' : '#6B7280' }}><Bhd v={ov.agentReceivable}/> BHD</div>
                  </div>
                  <div title="What we owe the agent (agent share, I collected)">
                    <div style={{ fontSize: 10, color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase' }}>Agent Payable</div>
                    <div className="font-mono" data-agent-card-payable style={{ fontSize: 13, color: ov.agentPayable > 0 ? '#AA6E6E' : '#6B7280' }}><Bhd v={ov.agentPayable}/> BHD</div>
                  </div>
                </div>
                {(ov.customerReceivable > 0.0005 || ov.agentReclaim > 0.0005) && (
                  <div style={{ marginTop: 8, fontSize: 11, color: '#6B7280', display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {ov.agentReclaim > 0.0005 && <span data-agent-card-reclaim>Agent owes back (reclaim): <Bhd v={ov.agentReclaim}/> BHD</span>}
                    {ov.customerReceivable > 0.0005 && (
                      <span data-agent-card-customer-receivable title="I collected from customer — the open customer invoice belongs to the customer's account, not to the agent">
                        Customer receivable (customer account): <Bhd v={ov.customerReceivable}/> BHD
                      </span>
                    )}
                  </div>
                )}
                <div style={{ borderTop: '1px solid #E5E9EE', marginTop: 10, paddingTop: 8, display: 'flex', justifyContent: 'flex-end' }}>
                  <button onClick={(e) => { e.stopPropagation(); setEditAgent(agent); setEditAgentForm({ ...agent }); }}
                    className="cursor-pointer" style={{ padding: '3px 10px', fontSize: 11, border: '1px solid #D5D9DE', color: '#6B7280', borderRadius: 4, background: 'none' }}>
                    Edit
                  </button>
                </div>
              </Card>
            );
          })}
        </div>
      ) : (
        /* Transfers tab — geteilte Komponente, alle Klienten gemischt */
        <>
          <DateRangeFilter from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t); }} testId="approval-transfers" />
          <TransferTable transfers={filteredTransfers} showAgentColumn />
        </>
      )}

      <PrintItemsFilterModal
        open={showPrintAll}
        onClose={() => setShowPrintAll(false)}
        kind="approval"
        scope="all"
        contextLabel={`${agents.length} agent${agents.length === 1 ? '' : 's'}`}
        onConfirm={(filter: ItemListFilter) => {
          runApprovalPrint({
            filter,
            scope: 'aggregate',
            agents,
            transfers,
            invoices,
            products,
            categories,
            resolveImageUrl: approvalPrintImageUrl,
          }).catch((e) => { console.error('[Approval-Druck]', e); alert('Print failed: ' + (e instanceof Error ? e.message : String(e))); });
        }}
      />

      <PrintItemsFilterModal
        open={showExcelAll}
        onClose={() => setShowExcelAll(false)}
        kind="approval"
        scope="all"
        action="excel"
        contextLabel={`${agents.length} agent${agents.length === 1 ? '' : 's'}`}
        onConfirm={(filter: ItemListFilter) => {
          setExcelBusy(true);
          exportApprovalsToExcel({ filter, scope: 'aggregate', agents, transfers, invoices, products, categories })
            .catch((e) => { console.error('[Approval-Excel]', e); alert('Excel export failed: ' + (e instanceof Error ? e.message : String(e))); })
            .finally(() => setExcelBusy(false));
        }}
      />

      {/* QuickCustomerModal — vom "+" im Transfer-Modal aufgerufen, um direkt
          einen neuen Customer anzulegen und ihn als Empfänger des Transfers
          auszuwählen. */}
      <QuickCustomerModal open={showQuickCustomer} onClose={() => setShowQuickCustomer(false)}
        onCreated={(id) => {
          loadCustomers();
          setTimeout(() => {
            setTransferForm(f => ({ ...f, customerId: id }));
          }, 50);
        }} />

      {/* New Transfer Modal — vereinfachter Approval-Flow (User-Spec):
          Customer direkt wählen oder neu anlegen. Approval-Account wird
          automatisch beim Speichern erzeugt/aktualisiert. */}
      <Modal open={showNewTransfer} onClose={() => setShowNewTransfer(false)} title="New Transfer" width={620}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <WriteError text={w.fehler} />
          {/* Customer Select + New Client */}
          <div>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>CLIENT</span>
            <div className="flex items-end gap-2">
              <div style={{ flex: 1 }}>
                <SearchSelect
                  placeholder="Search clients..."
                  options={customerOptions}
                  value={transferForm.customerId || ''}
                  onChange={cid => setTransferForm({ ...transferForm, customerId: cid || undefined })}
                />
              </div>
              <button onClick={() => setShowQuickCustomer(true)}
                title="New Client"
                className="cursor-pointer flex items-center justify-center"
                style={{ width: 38, height: 38, borderRadius: 8, border: '1px solid #D5D9DE', background: '#FFFFFF', color: '#0F0F10', fontSize: 18, fontWeight: 300, marginBottom: 2 }}>
                +
              </button>
            </div>
          </div>

          {/* Product Select — mit Suche + Hover-Preview-Card (2026-05-18) */}
          <div>
            <div className="flex items-center justify-between" style={{ marginBottom: 8 }}>
              <span className="text-overline">ITEMS</span>
              <span style={{ fontSize: 10, color: '#9CA3AF' }} data-transfer-selected-count>
                {auswahl.length} selected · {filteredTransferProducts.length} / {availableProducts.length}
              </span>
            </div>
            <div className="flex items-center gap-2" style={{
              padding: '7px 10px', marginBottom: 6,
              background: '#F2F7FA', border: '1px solid #E5E9EE', borderRadius: 6,
            }}>
              <Search size={13} style={{ color: '#6B7280', flexShrink: 0 }} />
              <input
                value={transferSearch}
                onChange={e => setTransferSearch(e.target.value)}
                placeholder="Search brand, name, SKU, reference, attributes..."
                className="flex-1 outline-none"
                style={{ background: 'transparent', border: 'none', fontSize: 12, color: '#0F0F10' }}
                autoFocus={false}
              />
              {transferSearch && (
                <button
                  onClick={() => setTransferSearch('')}
                  className="cursor-pointer"
                  style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 11, padding: 0 }}
                  title="Clear"
                >
                  ×
                </button>
              )}
            </div>
            <div
              ref={transferListRef}
              style={{ maxHeight: 220, overflowY: 'auto' }}
              onMouseLeave={() => setTransferHovered(null)}
            >
              {filteredTransferProducts.length === 0 ? (
                <div style={{ padding: '16px 10px', fontSize: 12, color: '#9CA3AF', textAlign: 'center' }}>
                  {transferSearch ? 'No items match.' : 'No items in stock.'}
                </div>
              ) : filteredTransferProducts.map(p => {
                const res = productReservations.get(p.id);
                const gewaehlt = auswahl.some((x) => x.productId === p.id);
                const voll = !gewaehlt && auswahl.length >= TRANSFER_BATCH_MAX;
                return (
                  <div
                    key={p.id}
                    data-transfer-product={p.id}
                    onClick={() => { if (!voll) auswahlUmschalten(p); }}
                    onMouseEnter={e => {
                      setTransferHovered({ id: p.id, rect: (e.currentTarget as HTMLDivElement).getBoundingClientRect() });
                    }}
                    className="cursor-pointer rounded transition-colors"
                    style={{
                      padding: '8px 10px', marginBottom: 2, opacity: voll ? 0.5 : 1,
                      background: gewaehlt ? 'rgba(15,15,16,0.06)' : 'transparent',
                      border: `1px solid ${gewaehlt ? '#0F0F10' : 'transparent'}`,
                    }}>
                    <div className="flex justify-between items-center">
                      <input type="checkbox" checked={gewaehlt} readOnly tabIndex={-1} data-transfer-product-check={p.id}
                        style={{ width: 16, height: 16, marginRight: 10, accentColor: '#0F0F10', pointerEvents: 'none', flexShrink: 0 }} />
                      <div style={{ minWidth: 0, flex: 1, paddingRight: 8 }}>
                        <div style={{ fontSize: 13, color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {productDisplayName(p)}
                        </div>
                        {p.sku && (
                          <div className="font-mono" style={{ fontSize: 10, color: '#9CA3AF', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {p.sku}
                          </div>
                        )}
                        {res && res.qty > 0 && (
                          <div style={{ fontSize: 10, color: '#D97706', marginTop: 2 }}>
                            🔒 {res.qty} reserviert ({res.orderNumbers.slice(0, 2).join(', ')}{res.orderNumbers.length > 2 ? '…' : ''})
                          </div>
                        )}
                      </div>
                      <span className="font-mono" style={{ fontSize: 12, color: '#4B5563', flexShrink: 0 }}>
                        <Bhd v={p.plannedSalePrice || p.purchasePrice}/> BHD
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* v0.7.22 — Abrechnungsmodell: Full vs. Our Price + Split. Owner 14.11.2026 — gilt für alle gewählten Stücke; je
              Stück unten überschreibbar. */}
          <div>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>SETTLEMENT MODEL{auswahl.length > 1 ? ' (ALL ITEMS)' : ''}</span>
            <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
              {([
                { key: 'full', label: 'Full amount to us' },
                { key: 'split', label: 'Our Price + Split' },
              ] as const).map(m => {
                const active = (transferForm.settlementModel || 'full') === m.key;
                return (
                  <button key={m.key} type="button"
                    onClick={() => setTransferForm({ ...transferForm, settlementModel: m.key })}
                    className="cursor-pointer rounded-lg transition-all"
                    style={{
                      padding: '8px 14px', fontSize: 12,
                      border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                      color: active ? '#0F0F10' : '#6B7280',
                      background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                    }}>{m.label}</button>
                );
              })}
            </div>
            <div style={{ fontSize: 11, color: '#6B7280', marginTop: 8, lineHeight: 1.5 }}>
              {(transferForm.settlementModel || 'full') === 'full'
                ? 'Customer owes us the full sale price — no profit share for them.'
                : 'We get Our Price; anything above it is split. Below Our Price: we receive only the actual amount.'}
            </div>
          </div>

          {(transferForm.settlementModel === 'split') && (
            <div>
              <Input label="SHOP'S SHARE OF EXCESS (%)" type="number" placeholder="50"
                value={transferForm.excessSplitPct ?? 50}
                onChange={e => setTransferForm({ ...transferForm, excessSplitPct: clampTransferSplitPct(e.target.value) })} />
              <div style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }}>
                Above Our Price: shop keeps {transferForm.excessSplitPct ?? 50}%, customer keeps {Math.max(0, 100 - (transferForm.excessSplitPct ?? 50))}%.
              </div>
            </div>
          )}

          {/* v0.8.121 — die beiden Abzüge des Agentenanteils, nur für einen späteren „I collected from customer"-Verkauf. */}
          <AgentDeductCheckboxes withPlan
            value={{ deductVat: transferForm.deductVat === true, deductCardFees: transferForm.deductCardFees === true, plan: transferForm.collectionPlan ?? null }}
            onChange={(v) => setTransferForm({ ...transferForm, deductVat: v.deductVat, deductCardFees: v.deductCardFees, collectionPlan: v.plan ?? undefined })} />

          {/* Owner 14.11.2026 — die gewählten Stücke: je Stück „Our Price" (vorbelegt), auf Wunsch eigenes Modell und eigener
              Anteil, entfernbar. Jedes Stück wird ein eigener Transfer (eigene Nummer, eigener Preis, eigener Status). */}
          <div data-transfer-selected>
            <span className="text-overline" style={{ marginBottom: 8, display: 'block' }}>SELECTED ITEMS ({auswahl.length}/{TRANSFER_BATCH_MAX})</span>
            {auswahl.length === 0 ? (
              <div style={{ fontSize: 12, color: '#9CA3AF', padding: '8px 0' }}>Tick one or more items above.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
                {auswahl.map((x) => {
                  const p = products.find((q) => q.id === x.productId);
                  const gemeinsam = transferForm.settlementModel || 'full';
                  const wirksam = x.settlementModel || gemeinsam;
                  return (
                    <div key={x.productId} data-transfer-item={x.productId}
                      style={{ border: '1px solid #E5E9EE', borderRadius: 8, padding: '8px 10px', background: '#FAFBFC' }}>
                      <div className="flex justify-between items-center" style={{ marginBottom: 6 }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 13, color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {p ? productDisplayName(p) : x.productId}
                          </div>
                          {p?.sku && <div className="font-mono" style={{ fontSize: 10, color: '#9CA3AF' }}>{p.sku}</div>}
                        </div>
                        <button type="button" title="Remove from selection" data-transfer-item-remove={x.productId}
                          onClick={() => setAuswahl((a) => a.filter((y) => y.productId !== x.productId))}
                          className="cursor-pointer" style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 16, padding: '0 4px' }}>×</button>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: wirksam === 'split' ? '1fr 1fr 90px' : '1fr 1fr', gap: 8, alignItems: 'end' }}>
                        <Input required label="OUR PRICE (BHD)" type="number" placeholder="Amount we want to receive"
                          value={x.ourPrice} onChange={(e) => auswahlAendern(x.productId, { ourPrice: e.target.value })}
                          data-transfer-item-price={x.productId} />
                        <div>
                          <span className="text-overline" style={{ display: 'block', marginBottom: 6 }}>MODEL</span>
                          <select value={x.settlementModel || ''} data-transfer-item-model={x.productId}
                            onChange={(e) => auswahlAendern(x.productId, {
                              settlementModel: (e.target.value || undefined) as AuswahlStueck['settlementModel'], excessSplitPct: undefined,
                            })}
                            style={{ width: '100%', padding: '9px 8px', fontSize: 12, border: '1px solid #D5D9DE', borderRadius: 6, background: '#FFFFFF' }}>
                            <option value="">As above ({gemeinsam === 'split' ? 'Split' : 'Full'})</option>
                            <option value="full">Full</option>
                            <option value="split">Split</option>
                          </select>
                        </div>
                        {wirksam === 'split' && (
                          <Input label="SHARE (%)" type="number"
                            placeholder={String(gemeinsam === 'split' ? (transferForm.excessSplitPct ?? 50) : 50)}
                            value={x.excessSplitPct ?? ''}
                            onChange={(e) => auswahlAendern(x.productId, { excessSplitPct: e.target.value === '' ? undefined : clampTransferSplitPct(e.target.value) })}
                            data-transfer-item-pct={x.productId} />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {auswahl.length >= TRANSFER_BATCH_MAX && (
              <div style={{ fontSize: 11, color: '#B45309', marginTop: 6 }}>At most {TRANSFER_BATCH_MAX} items in one transfer.</div>
            )}
            {auswahlProblem && (
              <div style={{ fontSize: 11, color: '#B45309', marginTop: 6 }} data-transfer-problem>{auswahlProblem}</div>
            )}
          </div>

          {/* BUSINESS-DATE — der Tag der Übergabe ist wählbar (nachträglich erfasst); vorbelegt mit heute. */}
          <div data-transfer-date>
            <Input label="TRANSFER DATE" type="date" value={transferForm.transferredAt || todayIso()} max={latestBusinessDate()}
              onChange={e => setTransferForm({ ...transferForm, transferredAt: e.target.value || undefined })} />
          </div>

          <Input label="RETURN BY (DATE)" type="date" value={transferForm.returnBy || ''} onChange={e => setTransferForm({ ...transferForm, returnBy: e.target.value })} />

          <StaffSelect value={transferForm.staffId || ''} onChange={(id) => setTransferForm({ ...transferForm, staffId: id || undefined })}
            helper="Who handed over the items (optional)." />

          <Input label="NOTES (OPTIONAL)" value={transferForm.notes || ''} data-transfer-notes
            onChange={(e) => setTransferForm({ ...transferForm, notes: e.target.value || undefined })} />

          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowNewTransfer(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleCreateTransfer()} data-create-transfer
              disabled={!transferForm.customerId || auswahl.length === 0 || !!auswahlProblem || w.busy}>
              {auswahl.length > 1 ? `Transfer ${auswahl.length} items` : 'Transfer Item'}
            </Button>
          </div>
        </div>

        {/* Hover-Preview-Karte: anchored an der gehoverten Row, fixed positioning
            via Portal damit overflow:hidden im Modal die Karte nicht abschneidet.
            Bevorzugt rechts vom Modal, faellt nach links wenn kein Platz. */}
        {showNewTransfer && transferHovered && createPortal(
          (() => {
            const product = availableProducts.find(p => p.id === transferHovered.id);
            if (!product) return null;
            const PREVIEW_W = 320;
            const r = transferHovered.rect;
            const spaceRight = window.innerWidth - r.right - 16;
            const placeRight = spaceRight >= PREVIEW_W + 8;
            const left = placeRight
              ? r.right + 8
              : Math.max(8, r.left - PREVIEW_W - 8);
            // Oben an der Zeile; ganz im Fenster hält sie die gemeinsame Regel (floating-fit), lange Karten scrollen innen.
            const top = Math.max(8, r.top);
            return (
              <div ref={transferPreviewRef} data-agent-transfer-hover-card style={{
                position: 'fixed',
                top, left, width: PREVIEW_W,
                zIndex: 100001,
                pointerEvents: 'none',
              }}>
                <ProductHoverCard product={product} categories={categories} />
              </div>
            );
          })(),
          document.body
        )}
      </Modal>

      {/* Edit Agent Modal */}
      <Modal open={!!editAgent} onClose={() => setEditAgent(null)} title={`Edit Approval — ${editAgent?.name || ''}`} width={480}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <WriteError text={agentFehler} />
          {agentDuplicateMatches.length > 0 && (
            <DuplicateWarningBanner
              matches={agentDuplicateMatches}
              entityLabel="approval / agent"
            />
          )}
          <Input required label="NAME" value={editAgentForm.name || ''} onChange={e => setEditAgentForm({ ...editAgentForm, name: e.target.value })} />
          <Input label="COMPANY" value={editAgentForm.company || ''} onChange={e => setEditAgentForm({ ...editAgentForm, company: e.target.value })} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <PhoneInput label="PHONE" value={editAgentForm.phone || ''} onChange={v => setEditAgentForm({ ...editAgentForm, phone: v })} />
            <PhoneInput label="WHATSAPP" value={editAgentForm.whatsapp || ''} onChange={v => setEditAgentForm({ ...editAgentForm, whatsapp: v })} />
          </div>
          <Input label="EMAIL" value={editAgentForm.email || ''} onChange={e => setEditAgentForm({ ...editAgentForm, email: e.target.value })} />
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>STATUS</span>
            <div className="flex gap-2">
              {[true, false].map(v => (
                <button key={String(v)} onClick={() => setEditAgentForm({ ...editAgentForm, active: v })}
                  className="cursor-pointer rounded"
                  style={{ padding: '7px 14px', fontSize: 12,
                    border: `1px solid ${(editAgentForm.active ?? true) === v ? '#0F0F10' : '#D5D9DE'}`,
                    color: (editAgentForm.active ?? true) === v ? '#0F0F10' : '#6B7280',
                    background: (editAgentForm.active ?? true) === v ? 'rgba(15,15,16,0.06)' : 'transparent',
                  }}>{v ? 'Active' : 'Inactive'}</button>
              ))}
            </div>
          </div>
          <div>
            <SearchSelect
              label="LINKED CUSTOMER (for Convert-to-Invoice)"
              placeholder="Pick existing customer (optional)…"
              options={customerOptions}
              value={editAgentForm.customerId || ''}
              onChange={cid => setEditAgentForm({ ...editAgentForm, customerId: cid || undefined })}
            />
            <p style={{ fontSize: 11, color: '#6B7280', marginTop: 4 }}>
              Set automatically on the first Convert. Change here only if needed.
            </p>
          </div>
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>NOTES</span>
            <textarea value={editAgentForm.notes || ''}
              onChange={e => setEditAgentForm({ ...editAgentForm, notes: e.target.value })}
              rows={3}
              style={{ width: '100%', background: 'transparent', border: '1px solid #D5D9DE', borderRadius: 6, padding: '8px 10px', fontSize: 13, color: '#0F0F10' }} />
          </div>
          <div className="flex justify-between gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="danger" {...primaryOnlyDeleteProps()} onClick={async () => {
              if (blockDeleteOnClient()) return;
              if (editAgent && await window.confirm(`Delete approval "${editAgent.name}"?`)) {
                try {
                  deleteAgent(editAgent.id);
                  setEditAgent(null);
                } catch (e) {
                  alert(e instanceof Error ? e.message : String(e));
                }
              }
            }}>Delete</Button>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setEditAgent(null)}>Cancel</Button>
              <Button variant="primary" disabled={w.busy} data-agent-save onClick={() => {
                if (!editAgent) return;
                // CENTRAL-UI-PARITY R6C — am Primary die Hausfunktion, auf PC2 `agents.update`; nur das
                // Geänderte reist, die Umsatzsummen des Agenten nie.
                setAgentFehler('');
                void saveAgentUpdate({ remote: w.remote, save: (a) => w.save('agents.update', a) }, editAgent, editAgentForm)
                  .then((r) => { if (r.kind === 'ok') setEditAgent(null); else setAgentFehler(`Could not save: ${fehlertext(r)}`); });
              }}>Save</Button>
            </div>
          </div>
        </div>
      </Modal>
    </PageLayout>
  );
}
