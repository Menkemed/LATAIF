// Geteilte Transfer-Tabelle für Approval-Modul.
// Wird in AgentList (Tab "Transfers", alle Klienten) und in AgentDetail
// (gefiltert auf einen Klienten) verwendet — damit beide Ansichten
// garantiert dieselbe Render- + Action-Logik haben und immer synchron sind.
import { markTransferReturnedOnPrimary, markTransferSoldOnPrimary } from '@/core/data/store-actions-on-primary';
import { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FileText } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { TransferEditModal } from '@/components/agents/TransferEditModal';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { StatusDot } from '@/components/ui/StatusDot';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import { displayDay, displayDaysIn } from '@/core/utils/display-date';
import { formatInvoiceDisplayShort } from '@/core/utils/invoiceNumber';
import { useAgentStore } from '@/stores/agentStore';
import { useProductStore } from '@/stores/productStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import type { AgentTransfer, Invoice } from '@/core/models/types';
import { Bhd } from '@/components/ui/Bhd';
import { useSharedWrites, nichtAmClient, fehlertext } from '@/core/data/shared-write';
import { COMMAND_ID_CONFLICT, PENDING_CONTEXT_MISMATCH } from '@/core/bridge/client-command-save';
import { WriteError } from '@/components/shared/WriteError';
import { isDurabilityDegraded } from '@/core/bridge/durability-state';
import { withUnsavedNotice } from '@/core/data/unsaved-notice';
import {
  canCombineTransfer, canConvertTransfer, transferBillTo, transferConvertBody, transferConvertManyBody, transferICollectedBlocker,
  transferTaxSchemesIssue, type TransferTaxScheme,
} from '@/core/agents/transfer-rules';
import { TransferTaxSchemeFields } from '@/components/agents/TransferTaxSchemeFields';
import { computeAgentShare } from '@/core/agents/agent-share';
import { AgentCollectionChoice, AgentDeductCheckboxes, deductFlagsBody, deductFlagsOf, type DeductFlags } from '@/components/agents/AgentCollectionFields';
import {
  canUndoTransferConvert, convertTransferOnPrimary, convertTransfersOnPrimary, transferUndoBody, undoTransferConversionOnPrimary,
} from '@/core/agents/transfer-house';
import { productDisplayName } from '@/core/products/display-name';
import { ProductTitleHover } from '@/components/products/ProductTitleHover';
import { computeAgentTransferSale } from '@/core/agent/economics';
import { useListState } from '@/hooks/useListNav';
import { customerFullName } from '@/core/customers/customer-name';


// Display-Status (User-Spec: Transfer ↔ Invoice synchron). Wenn der Transfer
// einer Invoice zugeordnet ist, leiten wir den sichtbaren Status aus dem
// Zahlungsstand der Invoice ab — keine separate Wahrheit, kein Auseinanderlaufen.
//   invoice paid≈gross  → settled
//   invoice 0<paid<gross → partial   (orange "Partially Paid")
//   invoice paid≈0      → sold       (= verkauft, Geld noch nicht da)
// Sold-Transfer ohne Invoice = "unpaid" (Forderung steht aber noch nicht
// formal in der Buchhaltung, erst Create Invoice macht den Eintrag sauber).
// Mit Invoice leitet sich der Display-Status komplett aus dem Invoice-Zahlungsstand ab.
type TransferDisplayStatus = 'transferred' | 'unpaid' | 'partial' | 'settled' | 'returned' | 'cancelled';

function deriveTransferDisplayStatus(t: AgentTransfer, invoice?: Invoice): TransferDisplayStatus {
  if (t.status === 'returned') return 'returned';
  // Owner 14.11.2026 — ein per „Remove" stornierter Verkauf bleibt als Beleg stehen.
  if (t.status === 'cancelled') return 'cancelled';
  if (t.status === 'transferred') return 'transferred';
  // v0.8.121 — „I collected": der Stand des Agentenanteils (wir schulden), nicht der Zahlungsstand der Kundenrechnung.
  if (t.collectionMode === 'CUSTOMER' && t.invoiceId && t.agentShare) {
    const s = t.agentShare;
    if (Math.abs(s.outstanding) <= 0.0005) return 'settled';
    if (s.paid + s.offset > 0.0005) return 'partial';
    return 'unpaid';
  }
  if (t.invoiceId && invoice) {
    const paid = invoice.paidAmount || 0;
    const gross = invoice.grossAmount || 0;
    if (gross > 0 && paid >= gross - 0.005) return 'settled';
    if (paid > 0.005) return 'partial';
    return 'unpaid';
  }
  // sold ohne Invoice = unpaid (Forderung wartet auf Create Invoice).
  // Legacy-Felder settlementStatus bleiben für historische Daten respektiert,
  // aber im neuen Flow sollten sie nicht mehr verwendet werden.
  if (t.settlementStatus === 'paid') return 'settled';
  if (t.settlementStatus === 'partial') return 'partial';
  return 'unpaid';
}

const STATUS_FILTERS: { value: '' | TransferDisplayStatus; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'transferred', label: 'On Approval' },
  { value: 'unpaid', label: 'Unpaid' },
  { value: 'partial', label: 'Partially Paid' },
  { value: 'settled', label: 'Settled' },
  { value: 'returned', label: 'Returned' },
  { value: 'cancelled', label: 'Cancelled' },
];

interface TransferTableProps {
  transfers: AgentTransfer[];
  showAgentColumn?: boolean;
  emptyMessage?: string;
}

export function TransferTable({ transfers, showAgentColumn = true, emptyMessage }: TransferTableProps) {
  const navigate = useNavigate();
  const { agents, transfers: allTransfers } = useAgentStore();
  // CENTRAL-UI-PARITY R4C.2 — dieselbe Tabelle, zwei Anschluesse hinter jeder Handlung.
  const { loadTransfers } = useAgentStore();
  const w = useSharedWrites();
  /** Die gesehene Fassung DIESES Transfers — ohne sie schickt der Client gar nicht erst. */
  function fassungVon(transferId: string, was: string): number | null {
    const rev = allTransfers.find((t) => t.id === transferId)?.revision;
    if (w.remote && !rev) { alert(fehlertext(nichtAmClient(was + ' (no revision loaded)'))); return null; }
    return rev ?? 0;
  }

  /** R4C.2 — zurueckgenommen. Bestandswirksam: das Stueck kommt zurueck ins Lager. */
  async function transferZurueck(transferId: string) {
    const fassung = fassungVon(transferId, 'returning this transfer');
    if (fassung === null) return;
    if (!await w.ok('transfers.mark_returned', {
      local: async () => { await markTransferReturnedOnPrimary(transferId); return {}; },
      remote: () => ({ id: transferId, expectedRevision: fassung }),
    })) return;
    loadTransfers();
  }

  /** R4C.2 — verkauft. Der Preis unter „Our Price" braucht die ausdrueckliche Bestaetigung — dieselbe wie auf der
   *  Detailseite (Checkbox im Dialog); ohne sie lehnten beide Rechner den Verkauf aus der Liste immer ab. */
  async function transferVerkauft(transferId: string, salePrice: number, ack: boolean, flags?: DeductFlags, day?: string): Promise<boolean> {
    const tag = day && day !== heuteJetzt() ? day : undefined;
    const fassung = fassungVon(transferId, 'marking this transfer sold');
    if (fassung === null) return false;
    if (!await w.ok('transfers.mark_sold', {
      local: async () => { await markTransferSoldOnPrimary(transferId, salePrice, undefined, ack, flags, tag ? { soldDate: tag } : undefined); return {}; },
      remote: () => ({ transferId, salePrice, expectedRevision: fassung, ...(ack ? { acknowledgeBelowPrice: true } : {}), ...(tag ? { soldDate: tag } : {}),
        ...(flags ? deductFlagsBody(flags, findTransfer(transferId)?.collectionPlan ?? null) : {}) }),
    })) return false;
    loadTransfers();
    return true;
  }

  /** R6E — „Undo": die Rechnung wird STORNIERT (nicht mehr geloescht), jeder Transfer dieser Rechnung
   *  steht wieder ohne Rechnung und die Verkaufsforderung wieder da. Am Primary dieselbe Hausfolge. */
  async function umwandlungZuruecknehmen(transferId: string) {
    if (!(await window.confirm('Undo convert? The invoice will be cancelled and the transfer reset to "Sold".'))) return;
    const fassung = fassungVon(transferId, 'undoing this conversion');
    if (fassung === null) return;
    if (!await w.ok('transfers.undo_convert', {
      local: () => undoTransferConversionOnPrimary(transferId, fassung || undefined),
      remote: () => transferUndoBody({ id: transferId, revision: fassung }),
    })) return;
    loadTransfers();
    useInvoiceStore.getState().loadInvoices();
  }

  const { products, categories } = useProductStore();
  const { customers } = useCustomerStore();
  const { invoices } = useInvoiceStore();

  const [filterStatus, setFilterStatus] = useListState<'' | TransferDisplayStatus>('transferFilterStatus', '');

  // Sold
  const [soldModal, setSoldModal] = useState<string | null>(null);
  // v0.8.122 — Verkaufstag (vorbelegt heute; ein anderer Tag geht als soldDate mit).
  const [soldDay, setSoldDay] = useState('');
  const heuteJetzt = (): string => (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  const [soldPrice, setSoldPrice] = useState(0);
  const [soldAck, setSoldAck] = useState(false);
  const [soldFlags, setSoldFlags] = useState<DeductFlags>({ deductVat: false, deductCardFees: false });

  // Convert (single)
  const [convertModal, setConvertModal] = useState<string | null>(null);
  // v0.8.122 — Rechnungsdatum (vorbelegt: Verkaufstag; heute = wie bisher, ohne Feld im Rumpf).
  const [invDay, setInvDay] = useState('');
  const [convertCustomerId, setConvertCustomerId] = useState<string>('');
  const [convertMode, setConvertMode] = useState<'existing' | 'auto'>('existing');
  const [convertError, setConvertError] = useState('');
  // v0.8.121 — wer hat kassiert, und die beiden Abzüge (vorbelegt vom Transfer).
  const [convertCollection, setConvertCollection] = useState<'AGENT' | 'CUSTOMER'>('AGENT');
  const [convertFlags, setConvertFlags] = useState<DeductFlags>({ deductVat: false, deductCardFees: false });
  const [convertAgentCustomerId, setConvertAgentCustomerId] = useState('');
  // Owner 10.12.2026 — gewählte Steuerart je Transfer (keine Vorauswahl).
  const [convertSchemes, setConvertSchemes] = useState<Record<string, TransferTaxScheme>>({});
  const [bulkSchemes, setBulkSchemes] = useState<Record<string, TransferTaxScheme>>({});

  // Bulk Convert (Combined Invoice — User-Spec)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkModal, setBulkModal] = useState(false);
  const [bulkCustomerId, setBulkCustomerId] = useState<string>('');
  const [bulkMode, setBulkMode] = useState<'existing' | 'auto'>('existing');
  const [bulkError, setBulkError] = useState('');
  // Rechnungsdatum der Sammelrechnung: gemeinsamer Verkaufstag vorgeschlagen, sonst heute; frühestens der letzte Verkaufstag.
  const [bulkDay, setBulkDay] = useState('');
  // Steht der Hinweis in der Liste (`w.fehler`) von einer abgewiesenen Sammelrechnung? Dann geht er mit dem Fenster.
  const bulkAbgewiesen = useRef(false);

  // Edit / History
  const [editTransfer, setEditTransfer] = useState<AgentTransfer | null>(null);
  const [historyTransferId, setHistoryTransferId] = useState<string | null>(null);

  const customerOptions = useMemo(() => customers.map(c => ({
    id: c.id,
    label: `${customerFullName(c)}${c.company ? ` — ${c.company}` : ''}`.trim(),
    subtitle: c.phone || c.email || undefined,
  })), [customers]);

  // Wir filtern hier nochmals auf Status — auf den abgeleiteten Display-Status,
  // damit "Settled" eine voll bezahlte Invoice meint und nicht den rohen
  // Transfer-Status. Die übergebenen Transfers sind bereits vom Parent
  // vorgefiltert (z.B. nach Agent in der Detail-Page).
  const filtered = useMemo(() => {
    if (!filterStatus) return transfers;
    return transfers.filter(t => {
      const linkedInvoice = t.invoiceId ? invoices.find(i => i.id === t.invoiceId) : undefined;
      return deriveTransferDisplayStatus(t, linkedInvoice) === filterStatus;
    });
  }, [transfers, filterStatus, invoices]);

  // Bulk-Convert (Combined Invoice): nur sold-Transfers ohne Invoice-Link — DIESELBE Regel, die auch
  // der Fernbefehl fragt (R5D).
  const isEligibleForBulk = (t: AgentTransfer) => canCombineTransfer(t);

  // Selektion gegen aktuelle Realität abgleichen — Transfers können sich
  // im Store geändert haben (Sold zu Settled konvertiert, gelöscht, …).
  const validSelectedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const id of selectedIds) {
      const t = allTransfers.find(x => x.id === id);
      if (t && isEligibleForBulk(t)) ids.add(id);
    }
    return ids;
  }, [selectedIds, allTransfers]);
  const selectedTransfers = useMemo(
    () => allTransfers.filter(t => validSelectedIds.has(t.id)),
    [validSelectedIds, allTransfers],
  );
  const selectedAgentIds = useMemo(
    () => new Set(selectedTransfers.map(t => t.agentId)),
    [selectedTransfers],
  );
  const sameAgent = selectedAgentIds.size <= 1;
  const selectedTotal = selectedTransfers.reduce((s, t) => s + (t.settlementAmount || 0), 0);

  const toggleSelect = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const clearSelection = () => setSelectedIds(new Set());

  function openBulkModal() {
    if (validSelectedIds.size === 0) return;
    if (!sameAgent) {
      setBulkError('All selected items must be from the same approval / agent.');
      setBulkModal(true);
      return;
    }
    const agent = agents.find(a => a.id === selectedTransfers[0].agentId);
    let initialCustomerId = agent?.customerId || '';
    if (!initialCustomerId && agent) {
      const norm = (s?: string) => (s || '').replace(/\s+/g, '').toLowerCase();
      const phoneA = norm(agent.phone);
      const emailA = norm(agent.email);
      const whatsAppA = norm(agent.whatsapp);
      const match = customers.find(c => {
        if (phoneA && norm(c.phone) === phoneA) return true;
        if (emailA && norm(c.email) === emailA) return true;
        if (whatsAppA && norm(c.whatsapp) === whatsAppA) return true;
        return false;
      });
      if (match) initialCustomerId = match.id;
    }
    setBulkCustomerId(initialCustomerId);
    setBulkMode('existing');
    setBulkError('');
    setBulkSchemes({});
    const tage = new Set(selectedTransfers.map((t) => (t.soldAt || '').slice(0, 10)));
    setBulkDay(tage.size === 1 && [...tage][0] ? [...tage][0] : heuteJetzt());
    setBulkModal(true);
  }

  /** Abbrechen, X, Escape, Hintergrund: Hinweise dieses Fensters gehen mit. Ein offener Ausgang oder fremder Hinweis bleibt —
   *  und alles, solange Gebuchtes noch nicht auf der Platte steht. */
  function closeBulkModal() {
    setBulkModal(false);
    setBulkError('');
    if (bulkAbgewiesen.current && !isDurabilityDegraded()) w.clear();
    bulkAbgewiesen.current = false;
  }

  async function handleBulkConfirm() {
    const ids = Array.from(validSelectedIds);
    if (ids.length === 0) return;
    if (!sameAgent) { setBulkError('All selected items must be from the same approval / agent.'); return; }
    const agent = agents.find(a => a.id === selectedTransfers[0].agentId);
    if (!agent) { setBulkError('Agent not found.'); return; }
    // R5D — „BILL TO": ein gewählter Kunde, oder „Auto-create from agent". Den neuen Kunden legt das
    // Haus in DERSELBEN Klammer an wie die Rechnung — nicht mehr vorab und getrennt.
    const billTo = transferBillTo(bulkMode, bulkCustomerId);
    if (!billTo) { setBulkError('Please pick a customer or choose auto-create.'); return; }
    // Jeder Transfer mit SEINER gesehenen Fassung, in der Reihenfolge der Auswahl — dieselbe
    // Reihenfolge wie am Primary, sonst stuenden die Zeilen der Rechnung anders.
    const auswahl = ids.map((id) => allTransfers.find((x) => x.id === id)).filter((x): x is AgentTransfer => !!x);
    const schemeIssue = transferTaxSchemesIssue(ids, bulkSchemes);
    if (schemeIssue) { setBulkError(schemeIssue); return; }
    const gewaehlt = Object.fromEntries(ids.map((id) => [id, bulkSchemes[id]])) as Record<string, TransferTaxScheme>;
    if (w.remote && auswahl.some((x) => !x.revision)) {
      setBulkError(fehlertext(nichtAmClient('creating this invoice (no revision loaded)')));
      return;
    }
    if (!bulkDay) { setBulkError('Please choose the invoice date.'); return; }
    const tag = bulkDay && bulkDay !== heuteJetzt() ? bulkDay : undefined;
    const r = await w.save('transfers.convert_many_to_invoice', {
      local: () => withUnsavedNotice(() => convertTransfersOnPrimary(ids, billTo, gewaehlt, tag)),
      remote: () => transferConvertManyBody(auswahl, billTo, gewaehlt, tag),
    });
    // Nur ein klares Nein ist mit dem Schließen erledigt; „unklar, ob gespeichert“ und ein Kennungskonflikt bleiben stehen.
    bulkAbgewiesen.current = r.kind === 'business_error'
      || (r.kind === 'not_executed' && r.code !== COMMAND_ID_CONFLICT && r.code !== PENDING_CONTEXT_MISMATCH);
    if (r.kind !== 'ok') { setBulkError(fehlertext(r)); return; }
    setBulkModal(false);
    setBulkError('');
    setSelectedIds(new Set());
    loadTransfers();
    navigate(`/invoices/${r.value.invoiceId}`);
  }

  // Wenn allTransfers im Store geupdated wird (Sold/Settle/etc.), reflektieren
  // beide Views das automatisch — garantiert durch Zustand-Subscriptions.
  // Wir nutzen `allTransfers` hier nur für Modal-Zugriffe nach ID, wo der
  // gefilterte `transfers`-Prop nicht reicht.
  const findTransfer = (id: string) => allTransfers.find(t => t.id === id) || transfers.find(t => t.id === id);

  function openConvertModal(transferId: string) {
    const t = findTransfer(transferId);
    if (!t) return;
    const agent = agents.find(a => a.id === t.agentId);
    let initialCustomerId = agent?.customerId || '';
    if (!initialCustomerId && agent) {
      const norm = (s?: string) => (s || '').replace(/\s+/g, '').toLowerCase();
      const phoneA = norm(agent.phone);
      const emailA = norm(agent.email);
      const whatsAppA = norm(agent.whatsapp);
      const match = customers.find(c => {
        if (phoneA && norm(c.phone) === phoneA) return true;
        if (emailA && norm(c.email) === emailA) return true;
        if (whatsAppA && norm(c.whatsapp) === whatsAppA) return true;
        return false;
      });
      if (match) initialCustomerId = match.id;
    }
    setConvertCustomerId(initialCustomerId);
    setConvertAgentCustomerId(initialCustomerId);
    setConvertMode('existing');
    setConvertError('');
    // Die Vormerkung belegt die Wahl vor (änderbar); ohne Vormerkung wie bisher „Agent collected".
    setConvertCollection(t.collectionPlan === 'CUSTOMER' ? 'CUSTOMER' : 'AGENT');
    setConvertFlags({ deductVat: t.deductVat === true, deductCardFees: t.deductCardFees === true });
    setInvDay(t.soldAt ? t.soldAt.slice(0, 10) : heuteJetzt());
    setConvertSchemes({});
    setConvertModal(transferId);
  }

  async function handleConvertConfirm() {
    if (!convertModal) return;
    const t = findTransfer(convertModal);
    if (!t) return;
    const agent = agents.find(a => a.id === t.agentId);
    if (!agent) { setConvertError('Agent not found.'); return; }
    // R5D — dieselbe Wahl wie bei der Sammelrechnung: gewählter Kunde oder neu aus dem Agenten.
    const iCollected = convertCollection === 'CUSTOMER';
    const billTo = transferBillTo(iCollected ? 'existing' : convertMode, convertCustomerId);
    if (!billTo) { setConvertError(iCollected ? 'Please pick the end customer who bought the item.' : 'Please pick a customer or choose auto-create.'); return; }
    if (iCollected && agent.customerId && convertCustomerId === agent.customerId) {
      setConvertError('"I collected from customer" bills the END customer — not the agent. Pick the buyer.'); return;
    }
    const schemeIssue = transferTaxSchemesIssue([t.id], convertSchemes);
    if (schemeIssue) { setConvertError(schemeIssue); return; }
    const taxScheme = convertSchemes[t.id];
    const fassung = fassungVon(t.id, 'creating this invoice');
    if (fassung === null) return;
    const collection = iCollected ? { mode: 'CUSTOMER' as const, ...convertFlags } : undefined;
    const r = await w.save('transfers.convert_to_invoice', {
      local: () => convertTransferOnPrimary(t.id, billTo, taxScheme, collection, invDay && invDay !== heuteJetzt() ? invDay : undefined),
      remote: () => ({
        ...transferConvertBody({ id: t.id, revision: fassung, deductVat: t.deductVat, deductCardFees: t.deductCardFees, collectionPlan: t.collectionPlan }, billTo, collection, taxScheme),
        ...(invDay && invDay !== heuteJetzt() ? { invoiceDate: invDay } : {}),
      }),
    });
    if (r.kind !== 'ok') { setConvertError(fehlertext(r)); return; }
    setConvertModal(null);
    loadTransfers();
    navigate(`/invoices/${r.value.invoiceId}`);
  }

  // Spalten-Layout — Checkbox vorne, Agent-Spalte optional (in Detail-Page redundant).
  // "OUR PRICE" zeigt den ursprünglich vereinbarten agentPrice — bleibt sichtbar
  // auch nachdem Sold den AMOUNT auf actualSalePrice hochzieht; so ist die Differenz
  // zwischen Vereinbart und Tatsächlich auf einen Blick zu sehen.
  const gridCols = showAgentColumn
    ? '36px 90px minmax(0,1fr) minmax(0,1fr) minmax(0,1.3fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.8fr) minmax(0,1.4fr)'
    : '36px 90px minmax(0,1fr) minmax(0,1.6fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,0.8fr) minmax(0,1.4fr)';
  const headers = showAgentColumn
    ? ['', 'DATE', 'DOCUMENT', 'AGENT', 'ITEM', 'OUR PRICE', 'AMOUNT', 'PAID', 'OUTSTANDING', 'STATUS', 'ACTIONS']
    : ['', 'DATE', 'DOCUMENT', 'ITEM', 'OUR PRICE', 'AMOUNT', 'PAID', 'OUTSTANDING', 'STATUS', 'ACTIONS'];

  return (
    <div>
      {/* R4C.2 — der Ausgang jeder Handlung dieser Tabelle, an einer Stelle. */}
      <WriteError text={w.fehler} />
      {/* Bulk-Action-Toolbar — sichtbar sobald mind. 1 sold-Transfer selektiert */}
      {validSelectedIds.size > 0 && (
        <div style={{
          marginBottom: 12, padding: '10px 14px', borderRadius: 8,
          background: sameAgent ? 'rgba(113,93,227,0.06)' : 'rgba(220,38,38,0.06)',
          border: `1px solid ${sameAgent ? 'rgba(113,93,227,0.3)' : 'rgba(220,38,38,0.3)'}`,
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
        }}>
          <div style={{ fontSize: 12, color: '#0F0F10' }}>
            <strong>{validSelectedIds.size} sold transfer(s)</strong> selected
            {sameAgent ? (
              <> · combined settlement <span className="font-mono"><Bhd v={selectedTotal}/> BHD</span></>
            ) : (
              <span style={{ color: '#DC2626', marginLeft: 8 }}>
                · all selections must be from the same approval / agent
              </span>
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={clearSelection}>Clear</Button>
            <Button variant="primary" onClick={openBulkModal} disabled={!sameAgent}>
              <FileText size={14} /> Create Combined Invoice
            </Button>
          </div>
        </div>
      )}

      {/* Filter-Pills */}
      <div className="flex gap-1" style={{ marginBottom: 16 }}>
        {STATUS_FILTERS.map(sf => (
          <button key={sf.value} onClick={() => setFilterStatus(sf.value)}
            className="cursor-pointer transition-all duration-200" style={{
              padding: '5px 12px', fontSize: 11, borderRadius: 999, border: 'none',
              background: filterStatus === sf.value ? 'rgba(15,15,16,0.08)' : 'transparent',
              color: filterStatus === sf.value ? '#0F0F10' : '#6B7280',
            }}>{sf.label}</button>
        ))}
      </div>

      {/* Header */}
      <div style={{ display: 'grid', gridTemplateColumns: gridCols, gap: 12, padding: '0 12px 10px' }}>
        {headers.map((h, i) => (
          <span key={i} className="text-overline">{h}</span>
        ))}
      </div>
      <div style={{ borderTop: '1px solid #E5E9EE' }} />

      {filtered.length === 0 && (
        <div style={{ padding: '48px 0', textAlign: 'center', fontSize: 13, color: '#6B7280' }}>
          {emptyMessage || (transfers.length === 0 ? 'No transfers yet.' : 'No transfers in this filter.')}
        </div>
      )}

      {filtered.map(t => {
        const agent = agents.find(a => a.id === t.agentId);
        const product = products.find(p => p.id === t.productId);
        const linkedInvoice = t.invoiceId ? invoices.find(i => i.id === t.invoiceId) : undefined;
        const amount = linkedInvoice
          ? linkedInvoice.grossAmount
          : ((t.settlementAmount ?? t.actualSalePrice ?? t.agentPrice) || 0);
        const paid = linkedInvoice
          ? (linkedInvoice.paidAmount || 0)
          : (t.settlementStatus === 'paid'
            ? (t.settlementAmount ?? amount)
            : (t.settlementStatus === 'partial' ? (t.settlementPaidAmount || 0) : 0));
        // v0.8.121 — „I collected from customer": die Kundenrechnung gehört dem Endkunden; aus Sicht des Agenten zeigt die
        // Zeile den Agentenanteil (wir schulden), nicht die Rechnung — Forderung und Verbindlichkeit nie vermischt.
        const iCol = t.collectionMode === 'CUSTOMER' && !!t.invoiceId && !!t.agentShare;
        const shareAmount = iCol ? (t.agentShare?.share ?? 0) : amount;
        const sharePaid = iCol ? ((t.agentShare?.paid ?? 0) + (t.agentShare?.offset ?? 0) - (t.agentShare?.repaid ?? 0)) : paid;
        const outstanding = iCol ? (t.agentShare?.outstanding ?? 0) : Math.max(0, amount - paid);
        const date = (t.transferredAt || t.createdAt || '').split('T')[0];
        const docLabel = linkedInvoice ? `${t.transferNumber} → ${formatInvoiceDisplayShort(linkedInvoice)}` : t.transferNumber;
        const openTarget = `/transfers/${t.id}`;
        const eligible = isEligibleForBulk(t);
        const checked = validSelectedIds.has(t.id);
        return (
          <ClickableTransferRow
            key={t.id}
            onOpen={() => navigate(openTarget)}
            checked={checked}
            gridCols={gridCols}
          >
            <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              onClick={e => e.stopPropagation()}>
              {eligible ? (
                <input type="checkbox" checked={checked} onChange={() => toggleSelect(t.id)}
                  onClick={e => e.stopPropagation()}
                  title="Select for combined invoice"
                  style={{ cursor: 'pointer', width: 16, height: 16, accentColor: '#715DE3' }} />
              ) : null}
            </span>
            <span style={{ fontSize: 11, color: '#6B7280' }}>{date || '—'}</span>
            <span className="font-mono" style={{ fontSize: 11, color: '#715DE3', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
              title={`Open ${linkedInvoice ? 'invoice' : 'approval'}`}>
              {docLabel}
              {iCol && (
                <span data-transfer-i-collected title="I collected from customer — amounts show the agent share"
                  style={{ display: 'block', fontSize: 10, color: '#6B7280' }}>
                  I collected
                </span>
              )}
            </span>
            {showAgentColumn && (
              <span style={{ fontSize: 12, color: '#0F0F10' }}>{agent?.name || '—'}</span>
            )}
            <span style={{ fontSize: 12, color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              <ProductTitleHover product={product} categories={categories}>{product ? productDisplayName(product) : '—'}</ProductTitleHover>
            </span>
            <span className="font-mono" style={{ fontSize: 12, color: '#4B5563' }} title="Originally agreed price (Our Price)"><Bhd v={t.agentPrice || 0}/></span>
            <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}
              title={iCol ? 'Agent share (we owe the agent) — the customer invoice is on the invoice page' : undefined}><Bhd v={shareAmount}/></span>
            <span className="font-mono" style={{ fontSize: 12, color: sharePaid > 0 ? '#7EAA6E' : '#6B7280' }}
              title={iCol ? 'Paid to the agent or offset against an agent receivable' : undefined}><Bhd v={sharePaid}/></span>
            <span className="font-mono" style={{ fontSize: 12, color: Math.abs(outstanding) > 0.0005 ? '#AA6E6E' : '#6B7280' }}
              title={iCol ? (outstanding < 0 ? 'Reclaim — the agent owes this back' : 'Still owed to the agent') : undefined}
              data-transfer-row-outstanding><Bhd v={outstanding}/></span>
            <StatusDot status={deriveTransferDisplayStatus(t, linkedInvoice)} />
            <div className="flex gap-1 flex-wrap" onClick={e => e.stopPropagation()}>
              {t.status === 'transferred' && (
                <>
                  <button data-transfer-sold onClick={() => { setSoldModal(t.id); setSoldPrice(t.agentPrice); setSoldAck(false); setSoldFlags(deductFlagsOf(t)); setSoldDay(heuteJetzt()); }}
                    className="cursor-pointer" style={{ padding: '3px 8px', fontSize: 11, border: '1px solid #7EAA6E', color: '#7EAA6E', borderRadius: 4, background: 'none' }}>Sold</button>
                  <button data-transfer-return onClick={() => void transferZurueck(t.id)} disabled={w.busy}
                    className="cursor-pointer" style={{ padding: '3px 8px', fontSize: 11, border: '1px solid #6B7280', color: '#6B7280', borderRadius: 4, background: 'none' }}>Return</button>
                </>
              )}
              {canConvertTransfer(t) && (
                // Sold ohne Invoice = Unpaid. Einziger Folge-Schritt: Create Invoice.
                // Direkt-Settle-Pfad ist abgeschafft — Zahlungen laufen exklusiv über die Invoice.
                <button data-transfer-convert onClick={() => openConvertModal(t.id)}
                  className="cursor-pointer flex items-center gap-1"
                  style={{ padding: '4px 10px', fontSize: 11, border: '1px solid #715DE3', color: '#FFFFFF', borderRadius: 4, background: '#715DE3', fontWeight: 500 }}>
                  <FileText size={11} /> Create Invoice
                </button>
              )}
              {t.invoiceId && (() => {
                const canUndo = canUndoTransferConvert(t, linkedInvoice);
                return (
                  <>
                    <button onClick={() => navigate(`/invoices/${t.invoiceId}`)}
                      className="cursor-pointer flex items-center gap-1" style={{ padding: '3px 8px', fontSize: 11, border: '1px solid #715DE3', color: '#715DE3', borderRadius: 4, background: 'rgba(113,93,227,0.06)' }}>
                      <FileText size={11} /> View Invoice
                    </button>
                    {canUndo && (
                      <button data-transfer-undo disabled={w.busy} onClick={() => void umwandlungZuruecknehmen(t.id)}
                        title="Undo convert (only possible while invoice is unpaid)"
                        className="cursor-pointer" style={{ padding: '3px 8px', fontSize: 11, border: '1px solid #D5D9DE', color: '#6B7280', borderRadius: 4, background: 'none' }}>
                        Undo
                      </button>
                    )}
                  </>
                );
              })()}
              <button data-transfer-edit onClick={() => { w.clear(); setEditTransfer(t); }}
                className="cursor-pointer" style={{ padding: '3px 8px', fontSize: 11, border: '1px solid #D5D9DE', color: '#0F0F10', borderRadius: 4, background: 'none' }}>
                Edit
              </button>
              <button onClick={() => setHistoryTransferId(t.id)}
                className="cursor-pointer" style={{ padding: '3px 8px', fontSize: 11, border: '1px solid #D5D9DE', color: '#6B7280', borderRadius: 4, background: 'none' }}>
                History
              </button>
            </div>
          </ClickableTransferRow>
        );
      })}

      {/* Sold Modal — User-Spec: tatsächlicher Verkaufspreis darf vom Our Price abweichen.
          z.B. Our Price 285.000, tatsächlich verkauft 280.000 → das System speichert
          den Actual-Wert, ohne den ursprünglichen Our Price zu überschreiben. */}
      <Modal open={!!soldModal} onClose={() => { setSoldModal(null); setSoldAck(false); }} title="Record Sale" width={420}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {soldModal && (() => {
            const t = findTransfer(soldModal);
            if (!t) return null;
            const ourPrice = t.agentPrice || 0;
            return (
              <div style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12 }}>
                <div className="flex justify-between">
                  <span style={{ color: '#6B7280' }}>Our Price (vereinbart)</span>
                  <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={ourPrice}/> BHD</span>
                </div>
              </div>
            );
          })()}
          <WriteError text={w.fehler} />
          <Input required label="ACTUAL SALE PRICE (BHD)" type="number"
            placeholder="Actually sold — may differ"
            value={soldPrice || ''}
            onChange={e => { setSoldPrice(Number(e.target.value)); setSoldAck(false); }} />
          <Input label="SALE DATE" type="date" value={soldDay} max={heuteJetzt()}
            min={(soldModal ? (findTransfer(soldModal)?.transferredAt || '').slice(0, 10) : '') || undefined}
            onChange={e => setSoldDay(e.target.value)} data-sold-day />
          <AgentDeductCheckboxes withPlan value={soldFlags} onChange={setSoldFlags} />
          {(() => {
            // Dieselbe Unter-Preis-Warnung wie auf der Detailseite (nur split): ohne Bestätigung kein Verkauf.
            const t = soldModal ? findTransfer(soldModal) : undefined;
            const needsAck = !!t && (t.settlementModel || 'full') === 'split' && soldPrice > 0
              && computeAgentTransferSale(t, soldPrice).belowPrice;
            return (
              <>
                {needsAck && t && (
                  <div data-transfer-sold-below style={{
                    padding: '12px 14px', borderRadius: 8,
                    background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.30)',
                    fontSize: 12, color: '#DC2626',
                  }}>
                    <div style={{ fontWeight: 600, marginBottom: 6 }}>
                      ⚠ Sale below Our Price (<Bhd v={t.agentPrice || 0}/> BHD)
                    </div>
                    <div style={{ marginBottom: 10, color: '#7A2A2A' }}>
                      No split — we receive only the actual amount (<Bhd v={soldPrice}/> BHD).
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer" style={{ fontSize: 12 }}>
                      <input type="checkbox" checked={soldAck} onChange={e => setSoldAck(e.target.checked)} data-transfer-sold-ack />
                      <span>I confirm the below-price sale</span>
                    </label>
                  </div>
                )}
                <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
                  <Button variant="ghost" onClick={() => { setSoldModal(null); setSoldAck(false); }}>Cancel</Button>
                  <Button variant="primary" onClick={() => {
                    if (soldModal && soldPrice > 0) {
                      void transferVerkauft(soldModal, soldPrice, needsAck && soldAck, soldFlags, soldDay).then((gut) => { if (gut) { setSoldModal(null); setSoldAck(false); } });
                    }
                  }} disabled={soldPrice <= 0 || (needsAck && !soldAck) || w.busy} data-transfer-sold-confirm>Confirm Sale</Button>
                </div>
              </>
            );
          })()}
        </div>
      </Modal>

      {/* Create Invoice Modal — vorher "Convert Transfer to Invoice".
          Sold-Transfer ohne Invoice bekommt eine echte Invoice. Ab da
          läuft Payment + VAT + Customer-Outstanding über die Invoice. */}
      <Modal open={!!convertModal} onClose={() => setConvertModal(null)} title="Create Invoice from Transfer" width={460}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Input label="INVOICE DATE" type="date" value={invDay} max={heuteJetzt()}
            min={(convertModal ? (findTransfer(convertModal)?.soldAt || '').slice(0, 10) : '') || undefined}
            onChange={e => setInvDay(e.target.value)} data-convert-invoice-day />
          {convertModal && (() => {
            const t = findTransfer(convertModal);
            if (!t) return null;
            const agent = agents.find(a => a.id === t.agentId);
            const settlement = t.settlementAmount || 0;
            const iCollected = convertCollection === 'CUSTOMER';
            const iBlock = transferICollectedBlocker(t);
            const sale = t.actualSalePrice || 0;
            const preview = computeAgentShare({ settlementModel: t.settlementModel, ourPrice: t.agentPrice || 0, shopPct: t.excessSplitPct,
              invoiceGross: sale, invoiceVat: 0, cardFees: 0, deductVat: false, deductCardFees: false });
            return (
              <>
                <AgentCollectionChoice value={convertCollection} disabledCustomer={!!iBlock} disabledReason={iBlock?.message}
                  onChange={(v) => {
                    setConvertCollection(v); setConvertError('');
                    // Die Kundenrechnung geht an den Endkunden — nicht an den Agenten.
                    setConvertCustomerId(v === 'CUSTOMER' ? '' : convertAgentCustomerId);
                    if (v === 'CUSTOMER') setConvertMode('existing');
                  }} />
                {iCollected ? (
                  <div data-i-collected-summary style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12 }}>
                    <div className="flex justify-between" style={{ marginBottom: 4 }}>
                      <span style={{ color: '#6B7280' }}>Transfer</span>
                      <span className="font-mono" style={{ color: '#0F0F10' }}>{t.transferNumber}</span>
                    </div>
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
                ) : (<>
                <div style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12 }}>
                  <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: '#6B7280' }}>Transfer</span>
                    <span className="font-mono" style={{ color: '#0F0F10' }}>{t.transferNumber}</span>
                  </div>
                  <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: '#6B7280' }}>Agent</span>
                    <span style={{ color: '#0F0F10' }}>{agent?.name || '—'}</span>
                  </div>
                  <div className="flex justify-between">
                    <span style={{ color: '#6B7280' }}>Settlement (Forderung)</span>
                    <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={settlement}/> BHD</span>
                  </div>
                </div>
                <p style={{ fontSize: 12, color: '#6B7280' }}>
                  This receivable from the agent is created as a regular invoice.
                  Pick an existing customer or have one auto-created from the agent's data.
                </p>
                </>)}
                <TransferTaxSchemeFields items={[{ id: t.id, label: t.transferNumber }]} value={convertSchemes}
                  onChange={(v) => { setConvertSchemes(v); setConvertError(''); }} />
                <div>
                  <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>{iCollected ? 'END CUSTOMER' : 'BILL TO'}</span>
                  {!iCollected && <div className="flex gap-2" style={{ marginBottom: 10 }}>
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
                  {iCollected || convertMode === 'existing' ? (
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
              </>
            );
          })()}
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setConvertModal(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleConvertConfirm()} data-transfer-convert-confirm
              disabled={w.busy || !convertModal || !!transferTaxSchemesIssue([convertModal], convertSchemes)}>
              <FileText size={14} /> Create Invoice
            </Button>
          </div>
        </div>
      </Modal>

      {/* Owner 14.11.2026 — „Edit Transfer" und „Remove": EIN Fenster für Liste und Detailseite (TransferEditModal). */}
      {editTransfer && (
        <TransferEditModal transfer={editTransfer} onClose={() => setEditTransfer(null)}
          onDone={() => { setEditTransfer(null); loadTransfers(); useInvoiceStore.getState().loadInvoices(); }} />
      )}

      {/* Bulk Combined-Invoice Modal */}
      <Modal open={bulkModal} onClose={closeBulkModal} title="Create Combined Invoice" width={520} footer={
        <>
          {bulkError && (
            <div style={{ marginBottom: 10, padding: '8px 12px', background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.3)', borderRadius: 6, fontSize: 12, color: '#DC2626' }} data-bulk-error>
              {displayDaysIn(bulkError)}
            </div>
          )}
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={closeBulkModal}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleBulkConfirm()} data-transfer-bulk-confirm
              disabled={!sameAgent || validSelectedIds.size === 0 || w.busy || !!transferTaxSchemesIssue(Array.from(validSelectedIds), bulkSchemes)}>
              <FileText size={14} /> Create Invoice
            </Button>
          </div>
        </>
      }>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {(() => {
            if (selectedTransfers.length === 0) {
              return <p style={{ fontSize: 12, color: '#6B7280' }}>No transfers selected.</p>;
            }
            const agent = agents.find(a => a.id === selectedTransfers[0].agentId);
            const verkaufstage = selectedTransfers.map((t) => (t.soldAt || '').slice(0, 10)).filter(Boolean).sort();
            const letzter = verkaufstage[verkaufstage.length - 1];
            return (
              <>
                <Input label="INVOICE DATE" type="date" value={bulkDay} min={letzter || undefined} max={heuteJetzt()}
                  onChange={e => { setBulkDay(e.target.value); setBulkError(''); }} data-bulk-invoice-day />
                {letzter && verkaufstage[0] !== letzter && (
                  <p style={{ fontSize: 12, color: '#6B7280', margin: '-8px 0 0' }} data-bulk-invoice-day-hint>
                    The items were sold on different days — the earliest possible invoice date is {displayDay(letzter)}.
                  </p>
                )}

                <div style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8, fontSize: 12 }}>
                  <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: '#6B7280' }}>Approval</span>
                    <span style={{ color: '#0F0F10' }}>{agent?.name || '—'}</span>
                  </div>
                  <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: '#6B7280' }}>Items</span>
                    <span className="font-mono" style={{ color: '#0F0F10' }}>{selectedTransfers.length}</span>
                  </div>
                  <div className="flex justify-between">
                    <span style={{ color: '#6B7280' }}>Combined Settlement</span>
                    <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={selectedTotal}/> BHD</span>
                  </div>
                </div>

                <div style={{ border: '1px solid #E5E9EE', borderRadius: 6 }}>
                  {selectedTransfers.map(t => {
                    const product = products.find(p => p.id === t.productId);
                    return (
                      <div key={t.id} style={{
                        display: 'grid', gridTemplateColumns: '110px 1fr auto',
                        gap: 8, padding: '8px 12px', alignItems: 'center', fontSize: 12,
                        borderBottom: '1px solid rgba(229,225,214,0.6)',
                      }}>
                        <span className="font-mono" style={{ color: '#4B5563', fontSize: 11 }}>{t.transferNumber}</span>
                        <span style={{ color: '#0F0F10', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <ProductTitleHover product={product} categories={categories}>{product ? productDisplayName(product) : '—'}</ProductTitleHover>
                        </span>
                        <span className="font-mono" style={{ color: '#0F0F10' }}>
                          <Bhd v={t.settlementAmount || 0}/> BHD
                        </span>
                      </div>
                    );
                  })}
                </div>

                <TransferTaxSchemeFields items={selectedTransfers.map((x) => ({ id: x.id, label: x.transferNumber }))} value={bulkSchemes}
                  onChange={(v) => { setBulkSchemes(v); setBulkError(''); }} />

                <p style={{ fontSize: 12, color: '#6B7280' }}>
                  {selectedTransfers.length === 1 ? 'This item will be billed on one invoice.' : `These ${selectedTransfers.length} items will be combined into one invoice.`}{' '}
                  Each transfer is linked to the new invoice and cannot be invoiced twice.
                </p>

                <div>
                  <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>BILL TO</span>
                  <div className="flex gap-2" style={{ marginBottom: 10 }}>
                    {(['existing', 'auto'] as const).map(m => (
                      <button key={m} onClick={() => setBulkMode(m)}
                        className="cursor-pointer rounded transition-all"
                        style={{ padding: '7px 14px', fontSize: 12,
                          border: `1px solid ${bulkMode === m ? '#0F0F10' : '#D5D9DE'}`,
                          color: bulkMode === m ? '#0F0F10' : '#6B7280',
                          background: bulkMode === m ? 'rgba(15,15,16,0.06)' : 'transparent',
                        }}>{m === 'existing' ? 'Pick existing customer' : 'Auto-create from agent'}</button>
                    ))}
                  </div>
                  {bulkMode === 'existing' ? (
                    <SearchSelect
                      placeholder="Search customers…"
                      options={customerOptions}
                      value={bulkCustomerId}
                      onChange={setBulkCustomerId}
                    />
                  ) : (
                    <div style={{ padding: '10px 14px', background: '#F2F7FA', border: '1px solid #E5E9EE', borderRadius: 6, fontSize: 12, color: '#4B5563' }}>
                      New customer: <strong style={{ color: '#0F0F10' }}>{agent?.name}</strong>
                      {agent?.company ? ` · ${agent.company}` : ''}
                      {agent?.phone ? ` · ${agent.phone}` : ''}
                    </div>
                  )}
                </div>
              </>
            );
          })()}
        </div>
      </Modal>

      {/* History Drawer */}
      <HistoryDrawer
        open={!!historyTransferId}
        onClose={() => setHistoryTransferId(null)}
        entityType="agent_transfers"
        entityId={historyTransferId || ''}
        title="Transfer History"
      />
    </div>
  );
}

// ── Klickbare Transfer-Zeile (Pattern wie ProductionRow) ────────────
// 2026-05-18: User-Spec — die ganze Zeile soll klickbar sein. Inhalte
// (Checkbox + Action-Buttons) stoppen propagation, damit Klicks dort die
// Zeile nicht oeffnen. Hover-Background gibt visuelles Feedback.

function ClickableTransferRow({
  onOpen, checked, gridCols, children,
}: {
  onOpen: () => void;
  checked: boolean;
  gridCols: string;
  children: React.ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <div
      onClick={onOpen}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'grid',
        gridTemplateColumns: gridCols,
        gap: 12, padding: '12px', alignItems: 'center',
        borderBottom: '1px solid rgba(229,225,214,0.6)',
        cursor: 'pointer',
        background: checked
          ? 'rgba(113,93,227,0.04)'
          : hovered ? '#F8FAFB' : 'transparent',
      }}
    >
      {children}
    </div>
  );
}
