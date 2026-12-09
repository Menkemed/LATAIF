// Plan §Supplier §8: Detail-View mit Ledger + Purchase/Payment/Return-Historie
import { SettleOrderGoldModal } from '@/components/gold/SettleOrderGoldModal';
import { useEffect, useMemo, useState } from 'react';
import { useRecordDraft } from '@/core/forms/useRecordDraft';
import { draftConflictQuestion } from '@/core/forms/edit-draft';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, Building2, Edit3, Link2, Save, Trash2, Unlink, User } from 'lucide-react';
import { LinkSupplierClientModal, UnlinkSupplierClientModal } from '@/components/suppliers/LinkSupplierClientModal';
import type { Customer } from '@/core/models/types';
import { useCustomerStore } from '@/stores/customerStore';
import { useInvoiceStore } from '@/stores/invoiceStore';
import { useGoBack } from '@/hooks/useGoBack';
import { useReturnToList } from '@/hooks/useListNav';
import { Button } from '@/components/ui/Button';
import { primaryOnlyDeleteProps, blockDeleteOnClient } from '@/core/data/primary-only';
import { Card } from '@/components/ui/Card';
import { Bhd } from '@/components/ui/Bhd';
import { KPICard } from '@/components/ui/KPICard';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { SoftWarn } from '@/components/ui/SoftWarn';
import { PhoneInput } from '@/components/ui/PhoneInput';
import { validateCpr, validatePhone } from '@/core/contacts/contact-validate';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import { useSupplierStore, supplierCreditsFor, type SupplierCreditDisplay } from '@/stores/supplierStore';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useExpenseStore } from '@/stores/expenseStore';
import { useGoldStore } from '@/stores/goldStore';
import { SettleGoldModal, type SettleGoldMode } from '@/components/repairs/SettleGoldModal';
import { PayExpenseModal } from '@/components/expenses/PayExpenseModal';
import { PaySupplierModal } from '@/components/expenses/PaySupplierModal';
import type { GoldPayable } from '@/core/models/types';
import { computeExpenseSettlement } from '@/core/finance/expenseSettlement';
import type { Supplier } from '@/core/models/types';
// CENTRAL-UI-PARITY R2D — die Seite liest ueber gemeinsame Ladefunktionen.
import { useSharedRead } from '@/core/data/shared-read';
import { usePartyBalances } from '@/core/parties/use-party-balances';
import { OpeningBalancesSection } from '@/components/parties/OpeningBalancesSection';
import { usePermission } from '@/hooks/usePermission';
import { refNumbersFor, supplierDetailReadsFor, type SupplierDetailReads } from '@/core/data/page-reads';
import { useSharedWrite, fehlertext } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { saveSupplierActive, saveSupplierUpdate } from '@/core/masterdata/masterdata-save';
// CENTRAL-UI-PARITY R6D — „Refund Credit" ist EINE Buchung (`suppliers.refund_credit`); die Guthaben-
// Karte liest die filialgebundene Auskunft `suppliers.credits.get` (auch auf PC2).
import { PAYABLES_OP } from '@/core/payables/payables-house';
import { saveSupplierRefund, saveSupplierCreditRepayment } from '@/core/payables/payables-save';
import { IdentityPhotoField } from '@/components/identity/IdentityPhotoField';
import { customerFullName } from '@/core/customers/customer-name';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

function fmtDate(iso?: string): string {
  if (!iso) return '\u2014';
  return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

// Klartext-Labels fuer die drei Credit-Quellen in der SUPPLIER-CREDITS-Card.
const CREDIT_KIND_LABEL: Record<SupplierCreditDisplay['kind'], string> = {
  standalone: 'Standalone',
  purchase_overpay: 'Purchase Overpayment',
  return: 'Purchase Return Credit',
  order_cost_overpay: 'Order Cost Overpayment',
  repayment_claim: 'Repayment Claim (Order Cost)',
};

/** B1.2 — eine Seite je Datensatz: wechselt nur die id (Zurück/Vor, Verknüpfung), beginnt die Seite frisch — keine offene
 * Maske, kein Ausgangsstand und kein Entwurf des vorigen Datensatzes. */
export function SupplierDetail() {
  const { id } = useParams<{ id: string }>();
  return <SupplierDetailPage key={id ?? ''} />;
}

// Der Bildwunsch (`cprImage`) beginnt unverändert — den gespeicherten Stand zeigt IdentityPhotoField selbst.
const LIEFERANT_STRIKT = ['cprImage'] as const;
const lieferantAlsForm = (s: Supplier): Partial<Supplier> => ({ ...s, cprImage: undefined });

function SupplierDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const goBack = useGoBack('/suppliers');
  // LIST NAVIGATION UX (v0.8.98) — nach dem Löschen: kam man direkt aus der Liste, zurück dorthin (Suche, Filter,
  // Position); sonst frisch zur Liste wie bisher.
  const returnToList = useReturnToList('/suppliers');
  const { suppliers, loadSuppliers, deleteSupplier } = useSupplierStore();
  // CENTRAL-UI-PARITY R6C — „Save" und „Deactivate/Reactivate" sind EINE Buchung (`suppliers.update`):
  // am Primary die Hausfunktion, auf PC2 die Fernbuchung. Nur das Geänderte reist; der Aktiv-
  // Schalter schickt den Zielwert, keinen Umschalter.
  const aendern = useSharedWrite<{ id: string }>('suppliers.update');
  const [aenderFehler, setAenderFehler] = useState('');
  const { purchases, loadPurchases } = usePurchaseStore();
  // v0.7.7 — Pay-direkt-am-Supplier. expenses + recordExpensePayment kommen
  // via Store; Modal lebt in src/components/expenses/PayExpenseModal.
  // expenses-Array als Dep fuer die workshopExpenses-Liste, damit nach einer
  // Pay-Aktion (state-Update via recordExpensePayment) die Tabelle live re-
  // rendert ohne F5.
  const { expenses, loadExpenses } = useExpenseStore();
  const [payExpenseId, setPayExpenseId] = useState<string | null>(null);
  // v0.7.7 — Bulk-Pay an den Supplier (FIFO + Override). Boolean reicht;
  // supplierId kommt direkt aus dem URL-Param.
  const [showPaySupplierModal, setShowPaySupplierModal] = useState(false);
  // v0.7.12 — Cross-Link Supplier → Customer-Mirror. Spiegel-Logik zur
  // CustomerDetail-Seite (Phone primaer, Name Fallback).
  const { customers, loadCustomers } = useCustomerStore();
  // Ohne Selektor: die Seite rendert neu, wenn sich Rechnungen ändern — der Rollen-Saldo liest dann frisch.
  const { loadInvoices } = useInvoiceStore();
  // v0.4.4 — KEIN useGoldStore() ohne Selector: das ganze Store-Objekt aendert
  // bei jeder Mutation seine Referenz. In einer useEffect-Dependency + loadAll()
  // im Effect → Endlos-Loop (SupplierDetail fror beim Oeffnen ein, zeigte
  // "Supplier not found"). Stabile Selektoren — Actions sind referenz-stabil.
  const goldLoadAll = useGoldStore(s => s.loadAll);
  const getGoldOwedBySupplier = useGoldStore(s => s.getGoldOwedBySupplier);
  const getGoldPayablesBySupplier = useGoldStore(s => s.getGoldPayablesBySupplier);
  const goldPayables = useGoldStore(s => s.goldPayables);
  const [settleModal, setSettleModal] = useState<{ open: boolean; mode: SettleGoldMode; payable?: GoldPayable }>({ open: false, mode: 'settle_supplier_return' });
  // CUSTOM-ORDER K3a — BHD-Begleichung einer Order-Goldschuld.
  const [settleOrderGold, setSettleOrderGold] = useState<GoldPayable | null>(null);
  const [editing, setEditing] = useState(false);
  // OPENING BALANCES — der Bereich „Opening balances" nur für den Owner; eine nicht erfasste Eingabe schützt „Save".
  const perm = usePermission();
  const [openingDirty, setOpeningDirty] = useState(false);
  const [form, setForm] = useState<Partial<Supplier>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  // Refund-Slice: lokaler Refresh-Tick (loadSuppliers allein triggert weder die ledger-
  // noch die Credit-Memo neu — beide haengen daher zusaetzlich an refreshKey). refundCredit =
  // die im Confirm-Modal anstehende Credit-Zeile; refundBusy sperrt den Commit-Button (Re-Entry-Schutz).
  const [refreshKey, setRefreshKey] = useState(0);
  const [refundCredit, setRefundCredit] = useState<SupplierCreditDisplay | null>(null);
  // R6D — der Wächter der Rückbuchung: busy sperrt den Commit-Button (Re-Entry-Schutz), und ein
  // offener Ausgang wiederholt DIESELBE Absicht.
  const erstatten = useSharedWrite<Record<string, unknown>>(PAYABLES_OP.SUPPLIERS_REFUND_CREDIT);
  const [refundFehler, setRefundFehler] = useState('');
  // CUSTOM-ORDER Kostenkorrektur — „Record Repayment" auf eine Rückforderung aus einer Order-Kostenzeile (dieselbe
  // Buchung suppliers.refund_credit wie bei der Konsignations-Rückforderung).
  const [repayCredit, setRepayCredit] = useState<SupplierCreditDisplay | null>(null);
  const [repayAmount, setRepayAmount] = useState('');
  const [repayMethod, setRepayMethod] = useState<'cash' | 'bank' | 'benefit'>('bank');
  const [repayDate, setRepayDate] = useState('');

  useEffect(() => {
    loadSuppliers(); loadPurchases(); loadExpenses(); loadCustomers(); loadInvoices(); goldLoadAll();
  }, [loadSuppliers, loadPurchases, loadExpenses, loadCustomers, loadInvoices, goldLoadAll]);

  // Plan repair-multi-supplier — Gold-Buckets fuer diesen Supplier
  const goldOwedSummary = useMemo(() => id ? getGoldOwedBySupplier(id) : [], [id, getGoldOwedBySupplier, goldPayables]);
  const supplierGoldPayables = useMemo(() => id ? getGoldPayablesBySupplier(id) : [], [id, getGoldPayablesBySupplier, goldPayables]);

  // Quell-Beleg (ORD-… / REP-…) je Gold-Payable — fuer einen ehrlichen Link in
  // der GOLD-OWED-Liste. Eine Gold-Schuld kann aus einem Repair ODER einer
  // (Custom-)Order stammen; vorher zeigte die Spalte nur Repairs als UUID-Fragment.
  // CENTRAL-UI-PARITY R2D — die Belegnummern der Quellen kommen aus EINER Auskunft statt aus
  // einer Abfrage je Zeile; die Filiale steht in beiden Abfragen.
  const goldRefIds = useMemo(() => ({
    orders: supplierGoldPayables.map((gp) => gp.sourceOrderId).filter((x): x is string => !!x),
    repairs: supplierGoldPayables.map((gp) => gp.sourceRepairId).filter((x): x is string => !!x),
  }), [supplierGoldPayables]);
  const goldRefs = useSharedRead('refs.numbers.get', goldRefIds, (ctx) => refNumbersFor(ctx, goldRefIds),
    { orders: {}, repairs: {}, consignments: {} }, [goldRefIds]);
  const goldSourceMap = useMemo(() => {
    const m: Record<string, { num: string; path: string }> = {};
    for (const gp of supplierGoldPayables) {
      if (gp.sourceOrderId && goldRefs.orders[gp.sourceOrderId]) {
        m[gp.id] = { num: goldRefs.orders[gp.sourceOrderId], path: `/orders/${gp.sourceOrderId}` };
      } else if (gp.sourceRepairId && goldRefs.repairs[gp.sourceRepairId]) {
        m[gp.id] = { num: goldRefs.repairs[gp.sourceRepairId], path: `/repairs/${gp.sourceRepairId}` };
      }
    }
    return m;
  }, [supplierGoldPayables, goldRefs]);

  const supplier = useMemo(() => suppliers.find(s => s.id === id), [suppliers, id]);

  // v0.7.12 — Cross-Link Supplier → Customer-Mirror. Matching-Logik identisch
  // zu CustomerDetail (Phone primaer, Name Fallback). Wenn Supplier auch als
  // Customer existiert (typisch bei Consignor-Auto-Mirror), zeigen wir eine
  // Card mit offenen Receivables + Link zum Customer-Profil.
  // CUSTOMER-SUPPLIER-ROLE-LINK — bestätigt ist NUR `linked_customer_id`; ein Telefon-/Namens-
  // treffer ist höchstens ein möglicher Treffer (ohne Saldo, ohne automatische Verknüpfung).
  const linkedCustomer = useMemo(
    () => (supplier?.linkedCustomerId ? customers.find(c => c.id === supplier.linkedCustomerId) : undefined),
    [supplier, customers],
  );
  const possibleCustomer = useMemo(() => {
    if (!supplier || supplier.linkedCustomerId) return undefined;
    const norm = (s?: string) => (s || '').replace(/\s+/g, '').toLowerCase();
    const phoneA = norm(supplier.phone);
    if (phoneA) {
      const byPhone = customers.find(c => norm(c.phone) === phoneA);
      if (byPhone) return byPhone;
    }
    const fullName = (supplier.name || '').trim().toLowerCase();
    return fullName ? customers.find(c => customerFullName(c).toLowerCase() === fullName) : undefined;
  }, [supplier, customers]);
  // V3 — „Link to Client": eine Rolle je Kunde. Hat der mögliche Treffer schon einen Lieferanten, gibt es dort keinen Link-Knopf.
  const possibleCustomerHasRole = useMemo(
    () => !!possibleCustomer && suppliers.some(s => s.linkedCustomerId === possibleCustomer.id),
    [possibleCustomer, suppliers],
  );
  const [linkModal, setLinkModal] = useState<{ suggested?: Customer } | null>(null);
  const [unlinkOpen, setUnlinkOpen] = useState(false);

  // Der Saldo der Kundenrolle aus DERSELBEN Funktion wie die Kunden-Detailseite (`getCustomerStats`:
  // Total Receivable, offene Rechnungen) — keine eigene Summe, keine Verrechnung mit diesem Lieferanten.
  // PARTY-BALANCES S0 — Lieferanten- und Rollensaldo aus EINER Auskunft (`parties.balances.get`): am Primary lokal,
  // am PC2 vom Primary. Ohne Antwort `null` → „n/a", nie 0,000.
  const balances = usePartyBalances(
    { customerIds: linkedCustomer ? [linkedCustomer.id] : [], supplierIds: id ? [id] : [] },
    [purchases, expenses], refreshKey,
  );
  const linkedCustomerStats = linkedCustomer ? balances.customer(linkedCustomer.id) : null;

  // Formular-Synchronisierung (R6C), seit B1.2 über useRecordDraft: Neuladen setzt die offene Maske nicht mehr zurück —
  // aktuelle Daten, darüber die Eingaben dieser Maske. MEDIA-IDENTITY §3: `cprImage` ist im Formular der WUNSCH
  // (`undefined` unverändert, `null` entfernen, Daten-URL neu), siehe lieferantAlsForm.
  const entwurf = useRecordDraft(supplier, editing, setForm, lieferantAlsForm, undefined, LIEFERANT_STRIKT);

  // v0.7.7 — expenses als Dep, damit Pay-Action auf Workshop-Expenses die KPIs
  // (TOTAL PAID / OUTSTANDING) live aktualisiert. Vorher trigger nur Purchase-
  // Aenderungen einen Re-Calc, Workshop-Expense-Payments wurden in der KPI
  // ignoriert obwohl getLedger() sie summiert.
  // refreshKey-Dep: nach einem Refund (deleteStandaloneSupplierCredit) faellt die CREDIT BALANCE
  // sonst nicht neu — loadSuppliers() aktualisiert nur das suppliers-Array, nicht purchases/expenses.
  const knownLedger = balances.supplier(id);
  const ledger = knownLedger ?? { totalPurchases: 0, totalPaid: 0, outstandingBalance: 0, creditBalance: 0 };
  const kpi = (v: number): string => (knownLedger ? fmt(v) : 'n/a');

  // SUPPLIER-CREDITS-Card: alle offenen Credits typisiert. getSupplierCreditsForDisplay ist eine
  // reine DB-Query (an kein reaktives Store-Array gebunden), daher EXPLIZITE Deps:
  //   - refreshKey         → nach erfolgreichem Refund (+ PaySupplier-onClose, s.u.)
  //   - purchases/expenses → eine Credit-erzeugende Mutation (Purchase-Überzahlung, PaySupplier-Bulk
  //                          auf Purchase ODER auf supplier-verknüpfte Expense/Standalone) ändert
  //                          eines dieser Arrays → die Card aktualisiert sofort, ohne Remount.
  // R6D — die Karte liest die filialgebundene Auskunft (dieselbe Zeile, dieselbe Refund-Eignung wie
  // am Primary); `v` holt nach einer Buchung auf PC2 frisch nach.
  const supplierCredits = useSharedRead(
    'suppliers.credits.get', { supplierId: id ?? '', v: refreshKey },
    (ctx) => supplierCreditsFor(ctx, id ?? ''),
    { credits: [], availableAmount: 0 }, [id, refreshKey, purchases, expenses],
  ).credits;

  const supplierPurchases = useMemo(
    () => id ? purchases.filter(p => p.supplierId === id).sort((a, b) => b.purchaseDate.localeCompare(a.purchaseDate)) : [],
    [purchases, id]
  );

  // CENTRAL-UI-PARITY R2D — Zahlungen, Retouren und Werkstatt-Ausgaben dieses Lieferanten:
  // eine gemeinsame Ladefunktion statt dreier Abfragen in der Seite, und jede traegt die
  // Filiale des Anfragenden mit.
  const supplierReads = useSharedRead(
    'page.supplier_detail.get', { supplierId: id ?? '' },
    (ctx) => supplierDetailReadsFor(ctx, id ?? ''),
    { payments: [], returns: [], expenses: [] } as SupplierDetailReads,
    [id, purchases, expenses, refreshKey],
  );
  const payments = supplierReads.payments;
  const returns = supplierReads.returns;
  const workshopExpenses = useMemo(() => supplierReads.expenses.map((e) => ({
    id: e.id, expenseNumber: e.expenseNumber, description: e.description,
    amount: e.amount, paidAmount: e.paidAmount, creditPaid: e.creditPaid,
    expenseDate: e.expenseDate, status: e.status, module: e.relatedModule || 'repair',
    linkId: e.relatedEntityId, sourceNumber: e.orderNumber || e.repairNumber,
  })), [supplierReads]);

  if (!supplier) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ height: '100vh', background: '#FFFFFF' }}>
        <p style={{ color: '#6B7280' }}>Supplier not found</p>
      </div>
    );
  }

  async function handleSave() {
    if (!id || !supplier) return;
    setAenderFehler('');
    // OPENING BALANCES — „Save" speichert nur die Stammdaten; eine begonnene Eröffnungsposition wird nie mitgespeichert.
    if (openingDirty && !(await window.confirm(
      'The opening position below is not recorded yet. "Save" only saves the supplier details — save them without it?',
    ))) return;
    // B1.2 — dasselbe Feld wurde inzwischen woanders geändert: nie still überschreiben.
    const konflikte = entwurf.conflicts(form);
    if (konflikte.length > 0 && !(await window.confirm(draftConflictQuestion(konflikte)))) return;
    const r = await saveSupplierUpdate(aendern, supplier, form);
    if (r.kind !== 'ok') { setAenderFehler(`Could not save the supplier: ${fehlertext(r)}`); return; }
    setEditing(false);
  }

  function handleDelete() {
    if (!id) return;
    if (blockDeleteOnClient()) { setConfirmDelete(false); return; }
    try {
      deleteSupplier(id);
      setConfirmDelete(false);
      returnToList();
    } catch (e) {
      // Supplier ist verknuepft (Guard) → Meldung zeigen, NICHT navigieren,
      // Daten bleiben unveraendert. Stattdessen deaktivieren empfohlen.
      setConfirmDelete(false);
      alert(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleRefundCredit() {
    if (!refundCredit || erstatten.busy) return;
    // Das Haus ist autoritativ: es prueft used_amount/Asset-Leg FRISCH und weist jeden Block/Race ab
    // (kein stiller No-op). Daher KEIN optimistisches Entfernen — die Liste aktualisiert sich erst
    // ueber refreshKey, NACHDEM die Buchung zurueckkommt. Ein Nein bleibt im Modal stehen.
    setRefundFehler('');
    const r = await saveSupplierRefund(erstatten, refundCredit.id);
    setRefreshKey(k => k + 1);
    if (r.kind !== 'ok') { setRefundFehler(fehlertext(r)); return; }
    setRefundCredit(null);
  }

  async function handleRecordRepayment() {
    if (!repayCredit || erstatten.busy) return;
    const amount = Number(repayAmount);
    if (!(amount > 0)) { setRefundFehler('Enter the amount that came back.'); return; }
    if (amount > repayCredit.remaining + 0.0005) { setRefundFehler(`At most ${repayCredit.remaining.toFixed(3)} BHD is still open.`); return; }
    setRefundFehler('');
    const r = await saveSupplierCreditRepayment(erstatten, {
      creditId: repayCredit.id, amount, method: repayMethod, receivedDate: repayDate || undefined,
    });
    setRefreshKey(k => k + 1);
    if (r.kind !== 'ok') { setRefundFehler(fehlertext(r)); return; }
    setRepayCredit(null);
  }

  async function handleToggleActive() {
    if (!id || !supplier) return;
    // Deaktivieren/Reaktivieren — aendert NUR das active-Flag, keine Historie,
    // Ledger-Daten oder offenen Verbindlichkeiten. Verknuepfte Records bleiben.
    // R6C — der ZIELWERT reist, kein Umschalter: eine Wiederholung schaltet nicht zurück.
    setAenderFehler('');
    const r = await saveSupplierActive(aendern, supplier, !supplier.active);
    if (r.kind !== 'ok') setAenderFehler(`Could not change the status: ${fehlertext(r)}`);
  }

  return (
    <div className="app-content" style={{ background: '#FFFFFF' }}>
      <div style={{ padding: '32px 48px 64px', maxWidth: 1500 }}>
        {/* Header */}
        <div className="flex items-center justify-between" style={{ marginBottom: 32 }}>
          <button onClick={goBack}
            className="flex items-center gap-2 cursor-pointer transition-colors"
            style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 13 }}>
            <ArrowLeft size={16} /> Back
          </button>
          <div className="flex gap-2">
            {editing ? (
              <>
                <Button variant="ghost" onClick={() => { setEditing(false); setForm({ ...supplier, cprImage: undefined }); }}>Cancel</Button>
                <Button variant="primary" onClick={() => void handleSave()} disabled={aendern.busy} data-supplier-save><Save size={14} /> Save</Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setShowHistory(true)}>History</Button>
                {!linkedCustomer && (
                  <Button variant="ghost" onClick={() => setLinkModal({})} data-supplier-link-client><Link2 size={14} /> Link to Client</Button>
                )}
                <Button variant="secondary" onClick={() => setEditing(true)}><Edit3 size={14} /> Edit</Button>
              </>
            )}
          </div>
        </div>
        <WriteError text={aenderFehler} />

        {/* Hero */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 32, marginBottom: 40 }}>
          <div className="rounded-xl flex items-center justify-center"
            style={{ height: 180, background: '#F2F7FA', border: '1px solid #E5E9EE' }}>
            <Building2 size={48} strokeWidth={0.8} style={{ color: '#6B7280' }} />
          </div>
          <div>
            <span className="text-overline">SUPPLIER</span>
            {editing ? (
              <Input required label="" value={form.name || ''} onChange={e => setForm({ ...form, name: e.target.value })} />
            ) : (
              <div className="flex items-center gap-3" style={{ marginTop: 4 }}>
                <h1 className="font-display" style={{ fontSize: 28, color: '#0F0F10', lineHeight: 1.2 }}>{supplier.name}</h1>
                {!supplier.active && (
                  <span style={{ fontSize: 11, padding: '2px 10px', borderRadius: 999, color: '#6B7280', background: 'rgba(107,114,128,0.10)' }}>Inactive</span>
                )}
                {supplier.isWorkshop && (
                  <span data-supplier-workshop-badge style={{ fontSize: 11, padding: '2px 10px', borderRadius: 999, color: '#3D7FFF', background: 'rgba(61,127,255,0.08)' }}>Workshop</span>
                )}
              </div>
            )}
            <div style={{ marginTop: 20 }}>
              {editing ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div>
                    <PhoneInput label="PHONE" value={form.phone || ''} onChange={v => setForm({ ...form, phone: v })} />
                    <SoftWarn warning={validatePhone(form.phone).warning} />
                  </div>
                  <Input label="EMAIL" value={form.email || ''} onChange={e => setForm({ ...form, email: e.target.value })} />
                  <Input label="ADDRESS" value={form.address || ''} onChange={e => setForm({ ...form, address: e.target.value })} />
                  <div>
                    <Input label="CPR / ID NUMBER" value={form.cpr || ''} onChange={e => setForm({ ...form, cpr: e.target.value })} />
                    <SoftWarn warning={validateCpr(form.cpr).warning} />
                  </div>
                  {/* MEDIA-IDENTITY §3/§4 — das Ausweisdokument ist ein Medium, keine Spalte. Das
                      Feld zeigt das gespeicherte (ueber den geprueften Leser) und nimmt ein neues
                      oder ein Entfernen entgegen; bei einem verknuepften Lieferanten zeigt es das
                      Dokument des Kunden und bietet nichts zum Aendern an. */}
                  <IdentityPhotoField
                    label="CPR / ID CARD PHOTO"
                    refDoc={supplier.identity}
                    legacy={supplier.identity ? null : supplier.cprImage}
                    value={form.cprImage as string | null | undefined}
                    onChange={(next) => setForm({ ...form, cprImage: next as string | undefined })}
                    editable
                  />
                  <div>
                    <span className="text-overline" style={{ marginBottom: 6 }}>NOTES</span>
                    <textarea
                      value={form.notes || ''}
                      onChange={e => setForm({ ...form, notes: e.target.value })}
                      className="w-full outline-none"
                      rows={3}
                      style={{ marginTop: 6, background: 'transparent', borderBottom: '1px solid #D5D9DE', padding: '8px 0', fontSize: 14, color: '#0F0F10' }} />
                  </div>
                  {/* REPAIR-WORKSHOP-FILTER — eine reine Einordnung: nur dann in Repair → Workshop wählbar.
                      Einkäufe, Zahlungen und Buchungen dieses Lieferanten bleiben, wie sie sind. */}
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 13, color: '#4B5563', cursor: 'pointer' }}>
                    <input type="checkbox" checked={form.isWorkshop === true} onChange={e => setForm({ ...form, isWorkshop: e.target.checked })}
                      data-supplier-is-workshop style={{ marginTop: 3 }} />
                    <span>
                      <strong style={{ color: '#0F0F10', fontWeight: 500 }}>Is Workshop</strong>
                      <span style={{ display: 'block', fontSize: 11, color: '#6B7280', marginTop: 2 }}>
                        Selectable as workshop in repairs. Purchases, payments and bookings are not affected.
                      </span>
                    </span>
                  </label>
                </div>
              ) : (
                <>
                  {supplier.phone && <div style={{ fontSize: 13, color: '#4B5563' }}>{supplier.phone}</div>}
                  {supplier.email && <div style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>{supplier.email}</div>}
                  {supplier.address && <div style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>{supplier.address}</div>}
                  {supplier.cpr && (
                    <div style={{ fontSize: 13, color: '#4B5563', marginTop: 8 }}>
                      <span style={{ color: '#9CA3AF', fontSize: 11, letterSpacing: '0.06em', textTransform: 'uppercase', marginRight: 6 }}>CPR</span>
                      <span className="font-mono">{supplier.cpr}</span>
                    </div>
                  )}
                  {(supplier.identity || supplier.cprImage) && (
                    <div style={{ marginTop: 10 }}>
                      <IdentityPhotoField
                        label="CPR / ID CARD"
                        refDoc={supplier.identity}
                        legacy={supplier.identity ? null : supplier.cprImage}
                        value={undefined}
                        onChange={() => { /* Ansicht */ }}
                      />
                    </div>
                  )}
                  {supplier.notes && <div style={{ fontSize: 13, color: '#4B5563', marginTop: 12, lineHeight: 1.5 }}>{supplier.notes}</div>}
                </>
              )}
            </div>
          </div>
        </div>

        {/* v0.7.12 — Cross-Link Supplier → Customer-Mirror. Sichtbar wenn
            dieselbe Person auch als Customer existiert. Zeigt offene
            Receivables-Summe + Link zum Customer-Profil. */}
        {linkedCustomer && (
          <div style={{ marginBottom: 16 }} data-linked-client-card>
            <button
              onClick={() => navigate(`/clients/${linkedCustomer.id}`)}
              className="cursor-pointer w-full text-left"
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '14px 18px', borderRadius: 12,
                border: '1px solid rgba(61,127,255,0.30)',
                background: 'rgba(61,127,255,0.05)',
                gap: 16,
              }}
              title="Open the client view to see invoices, receivables, and gold credits"
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{
                  width: 36, height: 36, borderRadius: 8,
                  background: 'rgba(61,127,255,0.10)', color: '#3D7FFF',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}>
                  <User size={16} />
                </div>
                <div>
                  <div style={{ fontSize: 13, color: '#0F0F10', fontWeight: 500 }}>
                    Linked Client {'·'} {customerFullName(linkedCustomer)}
                  </div>
                  <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>
                    Separate client account {'—'} not netted with this supplier's balance.
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 24, textAlign: 'right' }}>
                <div>
                  <div className="text-overline">Open Invoices</div>
                  <div className="font-mono" style={{ fontSize: 14, color: '#0F0F10' }} data-linked-client-open-count>
                    {linkedCustomerStats ? linkedCustomerStats.openInvoiceCount : 'n/a'}
                  </div>
                </div>
                <div>
                  <div className="text-overline">Client Receivable {'·'} Open</div>
                  <div className="font-mono" style={{ fontSize: 16, color: (linkedCustomerStats?.outstanding ?? 0) > 0 ? '#3D7FFF' : '#6B7280', fontWeight: 600 }} data-linked-client-open>
                    {linkedCustomerStats ? <><Bhd v={linkedCustomerStats.outstanding}/> BHD</> : 'n/a'}
                  </div>
                  <div style={{ fontSize: 10, color: '#9CA3AF', marginTop: 2 }}>View Client {'↗'}</div>
                </div>
              </div>
            </button>
            <div className="flex justify-end" style={{ marginTop: 6 }}>
              <Button variant="ghost" onClick={() => setUnlinkOpen(true)} data-supplier-unlink-client>
                <Unlink size={14} /> Unlink client
              </Button>
            </div>
          </div>
        )}
        {!linkedCustomer && possibleCustomer && (
          <div style={{ marginBottom: 16 }} data-client-possible-match>
            <button
              onClick={() => navigate(`/clients/${possibleCustomer.id}`)}
              className="cursor-pointer w-full text-left"
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '10px 18px', borderRadius: 12, border: '1px dashed #D5D9DE', background: '#FAFBFC', gap: 16,
              }}
              title="Same phone or name — not linked. Link the two roles to see the balance here."
            >
              <div style={{ fontSize: 12, color: '#6B7280' }}>
                Possible match {'·'} client {'“'}{customerFullName(possibleCustomer)}{'”'} (same phone or name, not linked {'—'} no balance shown)
              </div>
              <div style={{ fontSize: 11, color: '#9CA3AF' }}>View Client {'↗'}</div>
            </button>
            {!possibleCustomerHasRole && (
              <div className="flex justify-end" style={{ marginTop: 6 }}>
                <Button variant="secondary" onClick={() => setLinkModal({ suggested: possibleCustomer })} data-client-possible-link>
                  <Link2 size={14} /> Link to this client
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Ledger KPIs (Plan §Supplier §3 + §4 + §10 + §Purchase Returns §8) */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 16, marginBottom: 16 }}>
          <KPICard label="PURCHASES + EXPENSES" value={kpi(ledger.totalPurchases)} unit={knownLedger ? 'BHD' : ''} />
          <KPICard label="TOTAL PAID" value={kpi(ledger.totalPaid)} unit={knownLedger ? 'BHD' : ''} />
          <KPICard label="OUTSTANDING" value={kpi(ledger.outstandingBalance)} unit={`${knownLedger ? 'BHD' : 'not available'} · ${supplierPurchases.filter(p => p.status !== 'PAID' && p.status !== 'CANCELLED').length + workshopExpenses.filter(e => e.status !== 'PAID' && e.status !== 'CANCELLED').length} open`} />
          <KPICard label="CREDIT BALANCE" value={kpi(ledger.creditBalance)} unit={knownLedger ? 'BHD available' : ''} />
        </div>

        {/* OPENING BALANCES — erfasste, noch nicht gebuchte Eröffnungsposten (nur lesen). */}
        <OpeningBalancesSection partyType="SUPPLIER" partyId={supplier.id} mode="summary" canRecord={false} />

        {/* v0.7.12 — Bulk-Pay Action erweitert: sichtbar wenn IRGENDWAS offen
            ist (Workshop/Service-Expense, Consignor-Loss-Expense, Purchase).
            Vorher nur workshopExpenses → Consignor-Payouts via Purchase blieben
            aussen vor und brauchten manuelle PurchaseDetail-Klicks. */}
        {perm.canRecordPayments && (workshopExpenses.filter(e => e.status !== 'PAID' && e.status !== 'CANCELLED').length > 0
          || supplierPurchases.filter(p => p.status !== 'PAID' && p.status !== 'CANCELLED').length > 0) && (
          <div style={{ marginBottom: 32, display: 'flex', justifyContent: 'flex-end' }}>
            <Button variant="primary" onClick={() => setShowPaySupplierModal(true)} data-supplier-pay-open>
              💰 Pay Supplier — Bulk
            </Button>
          </div>
        )}

        {/* Purchases List */}
        <Card>
          <div className="flex justify-between items-center" style={{ marginBottom: 12 }}>
            <span className="text-overline">PURCHASES ({supplierPurchases.length})</span>
          </div>
          {supplierPurchases.length === 0 ? (
            <p style={{ fontSize: 13, color: '#6B7280', padding: '20px 0' }}>No purchases yet.</p>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr 1fr 1fr', gap: 12, fontSize: 12 }}>
              <span className="text-overline">NUMBER</span>
              <span className="text-overline">DATE</span>
              <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>TOTAL</span>
              <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>PAID</span>
              <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>REMAINING</span>
              <span className="text-overline">STATUS</span>
              {supplierPurchases.map(p => (
                <div key={p.id} style={{ display: 'contents', cursor: 'pointer' }}
                  onClick={() => navigate(`/purchases/${p.id}`)}>
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{p.purchaseNumber}</span>
                  <span style={{ fontSize: 12, color: '#4B5563', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{fmtDate(p.purchaseDate)}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={p.totalAmount}/></span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#16A34A', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={p.paidAmount}/></span>
                  <span className="font-mono" style={{ fontSize: 12, color: p.remainingAmount > 0 ? '#DC2626' : '#6B7280', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={p.remainingAmount}/></span>
                  <span style={{ fontSize: 11, padding: '8px 0', borderTop: '1px solid #E5E9EE', color: '#4B5563' }}>{p.status}</span>
                </div>
              ))}
            </div>
          )}
        </Card>

        {/* Workshop / Service Payables — Repair- UND Order-Kostenzeilen */}
        {workshopExpenses.length > 0 && (
          <div style={{ marginTop: 24 }}>
            <Card>
              <span className="text-overline" style={{ marginBottom: 12 }}>WORKSHOP &amp; SERVICE COSTS ({workshopExpenses.length})</span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.8fr 0.8fr 1fr 1fr 1fr 1fr 0.8fr', gap: 12, fontSize: 12, marginTop: 12 }}>
                <span className="text-overline">EXPENSE #</span>
                <span className="text-overline">DESCRIPTION</span>
                <span className="text-overline">SOURCE</span>
                <span className="text-overline">DATE</span>
                <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>AMOUNT</span>
                <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>PAID</span>
                <span className="text-overline">STATUS</span>
                <span className="text-overline" style={{ textAlign: 'right' }}>ACTION</span>
                {workshopExpenses.map(e => {
                  // Settlement-SSOT: settled = cash + credit; eine credit-beglichene Expense gilt als Paid.
                  const settlement = computeExpenseSettlement(e.amount, e.paidAmount, e.creditPaid, e.status);
                  const remaining = settlement.remaining;
                  const settled = settlement.settled;
                  // Link nur wenn die Quelle noch existiert (JOIN lieferte eine Nummer).
                  const target = (e.linkId && e.sourceNumber)
                    ? (e.module === 'order' ? `/orders/${e.linkId}` : `/repairs/${e.linkId}`)
                    : null;
                  const canPay = settlement.status !== 'PAID' && e.status !== 'CANCELLED' && remaining > 0;
                  return (
                    <div key={e.id} style={{ display: 'contents' }}>
                      <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{e.expenseNumber}</span>
                      <span style={{ fontSize: 12, color: '#4B5563', padding: '8px 0', borderTop: '1px solid #E5E9EE', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.description}</span>
                      <span
                        className="font-mono"
                        onClick={() => target && navigate(target)}
                        style={{ fontSize: 11, color: target ? '#3D7FFF' : '#9CA3AF', padding: '8px 0', borderTop: '1px solid #E5E9EE', cursor: target ? 'pointer' : 'default' }}
                      >
                        {e.sourceNumber || (e.module === 'order' ? 'Order' : 'Repair')}
                      </span>
                      <span style={{ fontSize: 12, color: '#4B5563', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{fmtDate(e.expenseDate)}</span>
                      <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={e.amount}/></span>
                      <span className="font-mono" style={{ fontSize: 12, color: '#16A34A', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={settled}/></span>
                      <span style={{
                        fontSize: 11, padding: '8px 0', borderTop: '1px solid #E5E9EE',
                        color: settlement.status === 'PAID' ? '#16A34A' : remaining > 0 ? '#DC2626' : '#6B7280',
                        fontWeight: remaining > 0 ? 600 : 400,
                      }}>
                        {settlement.status === 'PAID' ? 'Paid' : remaining > 0 ? `${fmt(remaining)} pending` : e.status}
                      </span>
                      <span style={{ padding: '6px 0', borderTop: '1px solid #E5E9EE', textAlign: 'right' }}>
                        {canPay ? (
                          <button
                            onClick={() => setPayExpenseId(e.id)}
                            style={{
                              fontSize: 11, padding: '4px 12px', border: '1px solid #0F0F10',
                              borderRadius: 4, background: '#0F0F10', color: '#FFFFFF',
                              cursor: 'pointer', fontWeight: 500,
                            }}
                            title="Record payment for this expense">
                            Pay
                          </button>
                        ) : (
                          <span style={{ fontSize: 11, color: '#9CA3AF' }}>—</span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            </Card>
          </div>
        )}

        {/* Gold-Owed (Plan repair-multi-supplier) — KPI-Karte + Liste der OPEN Gold-Payables.
            Bewusst SEPARAT von BHD-Money-Payables: Gold bleibt Gold, Geld bleibt Geld. */}
        {(goldOwedSummary.length > 0 || supplierGoldPayables.length > 0) && (
          <div style={{ marginTop: 24 }}>
            <Card>
              <div className="flex justify-between items-start" style={{ marginBottom: 14 }}>
                <span className="text-overline">GOLD OWED · BY KARAT</span>
                {goldOwedSummary.length > 0 && (
                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    {goldOwedSummary.map(s => (
                      <div key={s.karat} style={{
                        padding: '6px 12px', borderRadius: 6,
                        background: 'rgba(198,163,109,0.08)',
                        border: '1px solid rgba(198,163,109,0.3)',
                      }}>
                        <span className="font-mono" style={{ fontSize: 16, color: '#0F0F10' }}>
                          {s.totalGrams.toFixed(3)}g
                        </span>
                        <span style={{ fontSize: 11, color: '#8A7548', marginLeft: 6 }}>{s.karat}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {supplierGoldPayables.length === 0 ? (
                <p style={{ fontSize: 13, color: '#6B7280', padding: '20px 0' }}>No gold-payables.</p>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 0.9fr 0.8fr 1fr 1fr 1.4fr', gap: 12, fontSize: 12 }}>
                  <span className="text-overline">DATE</span>
                  <span className="text-overline">SOURCE</span>
                  <span className="text-overline">KARAT</span>
                  <span className="text-overline" style={{ textAlign: 'right' }}>WEIGHT (g)</span>
                  <span className="text-overline" style={{ textAlign: 'right' }}>SETTLED (g)</span>
                  <span className="text-overline">ACTIONS</span>
                  {supplierGoldPayables.map(gp => {
                    const remaining = Math.max(0, gp.weightGrams - gp.fulfilledGrams);
                    return (
                      <div key={gp.id} style={{ display: 'contents' }}>
                        <span style={{ fontSize: 12, color: '#4B5563', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{fmtDate(gp.createdAt)}</span>
                        {(() => {
                          const src = goldSourceMap[gp.id];
                          return (
                            <span className="font-mono" style={{ fontSize: 11, color: src ? '#3D7FFF' : '#9CA3AF', padding: '8px 0', borderTop: '1px solid #E5E9EE', cursor: src ? 'pointer' : 'default' }}
                              onClick={() => src && navigate(src.path)}>
                              {src ? src.num : '—'}
                            </span>
                          );
                        })()}
                        <span style={{ fontSize: 12, color: '#4B5563', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{gp.karat}</span>
                        <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{gp.weightGrams.toFixed(3)}</span>
                        <span className="font-mono" style={{ fontSize: 12, color: gp.status === 'FULFILLED' ? '#16A34A' : '#6B7280', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>
                          {gp.fulfilledGrams.toFixed(3)}
                        </span>
                        <div style={{ padding: '6px 0', borderTop: '1px solid #E5E9EE', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {/* CUSTOM-ORDER K3a — Goldschuld einer Order: nur „Settle in BHD" (Wert, Teil, Kurs). C1: „Return gold"
                              ist keine Begleichung einer Schuld, die wir haben — der Knopf entfällt für alle. */}
                          {gp.status === 'OPEN' && remaining > 0 && gp.sourceOrderId && (
                            <button data-gold-settle-open="order_money" onClick={() => setSettleOrderGold(gp)}
                              style={{ fontSize: 10, padding: '3px 8px', border: '1px solid #C6A36D', borderRadius: 4, background: 'rgba(198,163,109,0.08)', color: '#8A7548', cursor: 'pointer' }}>
                              Settle in BHD
                            </button>
                          )}
                          {/* CUSTOM-ORDER Review (C1) — UNSER Gold beim Goldschmied (they_owe): er gibt es zurück — seine Balance ↓,
                              unser Bestand ↑; eine Goldschuld derselben Werkstatt bleibt davon unberührt. */}
                          {gp.status === 'OPEN' && remaining > 0 && gp.direction === 'they_owe' && (
                            <button data-gold-settle-open="settle_supplier_return" onClick={() => setSettleModal({ open: true, mode: 'settle_supplier_return', payable: gp })}
                              style={{ fontSize: 10, padding: '3px 8px', border: '1px solid #D5D9DE', borderRadius: 4, background: 'transparent', color: '#0F0F10', cursor: 'pointer' }}>
                              Return gold
                            </button>
                          )}
                          {gp.status === 'OPEN' && remaining > 0 && !gp.sourceOrderId && gp.direction !== 'they_owe' && (
                            <>
                              <button onClick={() => setSettleModal({ open: true, mode: 'apply_shop_to_supplier', payable: gp })}
                                style={{ fontSize: 10, padding: '3px 8px', border: '1px solid #D5D9DE', borderRadius: 4, background: 'transparent', color: '#0F0F10', cursor: 'pointer' }}>
                                Apply shop gold
                              </button>
                              <button onClick={() => setSettleModal({ open: true, mode: 'convert_supplier_money', payable: gp })}
                                style={{ fontSize: 10, padding: '3px 8px', border: '1px solid #C6A36D', borderRadius: 4, background: 'rgba(198,163,109,0.08)', color: '#8A7548', cursor: 'pointer' }}>
                                → BHD
                              </button>
                            </>
                          )}
                          {gp.status !== 'OPEN' && (
                            <span style={{ fontSize: 10, color: '#6B7280' }}>{gp.status}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          </div>
        )}

        {/* Payments History */}
        <div style={{ marginTop: 24 }}>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12 }}>PAYMENTS ({payments.length})</span>
            {payments.length === 0 ? (
              <p style={{ fontSize: 13, color: '#6B7280', padding: '20px 0' }}>No payments yet.</p>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr 1fr', gap: 12, fontSize: 12 }}>
                <span className="text-overline">PURCHASE</span>
                <span className="text-overline">DATE</span>
                <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>AMOUNT</span>
                <span className="text-overline">METHOD</span>
                <span className="text-overline">REFERENCE</span>
                {payments.map(p => (
                  <div key={p.id} style={{ display: 'contents' }}>
                    <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{p.purchaseNumber}</span>
                    <span style={{ fontSize: 12, color: '#4B5563', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{fmtDate(p.paidAt)}</span>
                    <span className="font-mono" style={{ fontSize: 12, color: '#16A34A', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={p.amount}/></span>
                    <span style={{ fontSize: 11, padding: '8px 0', borderTop: '1px solid #E5E9EE', color: '#4B5563' }}>{p.method}</span>
                    <span style={{ fontSize: 11, padding: '8px 0', borderTop: '1px solid #E5E9EE', color: '#6B7280' }}>{p.reference || '\u2014'}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* Returns (PRET) */}
        <div style={{ marginTop: 24 }}>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12 }}>PURCHASE RETURNS ({returns.length})</span>
            {returns.length === 0 ? (
              <p style={{ fontSize: 13, color: '#6B7280', padding: '20px 0' }}>No returns yet.</p>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr 1fr', gap: 12, fontSize: 12 }}>
                <span className="text-overline">NUMBER</span>
                <span className="text-overline">DATE</span>
                <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>AMOUNT</span>
                <span className="text-overline">REFUND METHOD</span>
                <span className="text-overline">STATUS</span>
                {returns.map(r => (
                  <div key={r.id} style={{ display: 'contents' }}>
                    <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{r.returnNumber}</span>
                    <span style={{ fontSize: 12, color: '#4B5563', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{fmtDate(r.returnDate)}</span>
                    <span className="font-mono" style={{ fontSize: 12, color: '#DC2626', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={r.totalAmount}/></span>
                    <span style={{ fontSize: 11, padding: '8px 0', borderTop: '1px solid #E5E9EE', color: '#4B5563' }}>{r.refundMethod || '\u2014'}</span>
                    <span style={{ fontSize: 11, padding: '8px 0', borderTop: '1px solid #E5E9EE', color: '#4B5563' }}>{r.status}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* Supplier Credits — alle offenen Credits typisiert. Refund nur fuer unbenutzte
            standalone Credits mit eindeutigem Live-Asset-Leg; sonst Aktion {'—'}. */}
        <div style={{ marginTop: 24 }}>
          <Card>
            <span className="text-overline" style={{ marginBottom: 12 }}>SUPPLIER CREDITS ({supplierCredits.length})</span>
            {supplierCredits.length === 0 ? (
              <p style={{ fontSize: 13, color: '#6B7280', padding: '20px 0' }}>No open credits.</p>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr 1fr 1fr 1fr 1fr 1fr', gap: 12, fontSize: 12, marginTop: 12 }}>
                <span className="text-overline">DATE</span>
                <span className="text-overline">TYPE</span>
                <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>AMOUNT</span>
                <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>USED</span>
                <span className="text-overline" style={{ display: 'block', textAlign: 'right' }}>AVAILABLE</span>
                <span className="text-overline">METHOD</span>
                <span className="text-overline" style={{ textAlign: 'right' }}>ACTION</span>
                {supplierCredits.map(c => (
                  <div key={c.id} style={{ display: 'contents' }}>
                    <span style={{ fontSize: 12, color: '#4B5563', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{fmtDate(c.createdAt)}</span>
                    <span style={{ fontSize: 12, color: '#0F0F10', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}>{CREDIT_KIND_LABEL[c.kind]}</span>
                    <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={c.amount}/></span>
                    <span className="font-mono" style={{ fontSize: 12, color: '#6B7280', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={c.usedAmount}/></span>
                    <span className="font-mono" style={{ fontSize: 12, color: c.remaining > 0 ? '#AA956E' : '#6B7280', textAlign: 'right', padding: '8px 0', borderTop: '1px solid #E5E9EE' }}><Bhd v={c.remaining}/></span>
                    <span style={{ fontSize: 12, padding: '8px 0', borderTop: '1px solid #E5E9EE', color: c.kind === 'standalone' ? (c.method ? '#4B5563' : '#B45309') : '#9CA3AF' }}>
                      {c.kind === 'standalone' ? (c.method ?? 'Unavailable') : '—'}
                    </span>
                    <span style={{ padding: '6px 0', borderTop: '1px solid #E5E9EE', textAlign: 'right' }}>
                      {/* B2/B3 Sicherheitsabschluss — Geld vom Lieferanten zurück: dasselbe Recht wie jede Zahlung. */}
                      {!perm.canRecordPayments ? (
                        <span style={{ fontSize: 11, color: '#9CA3AF' }}>{'—'}</span>
                      ) : c.kind === 'repayment_claim' ? (
                        <button
                          onClick={() => { setRefundFehler(''); setRepayAmount(c.remaining.toFixed(3)); setRepayDate(''); setRepayCredit(c); }}
                          data-supplier-repay-open={c.id}
                          style={{
                            fontSize: 11, padding: '4px 12px', border: '1px solid #0F0F10',
                            borderRadius: 4, background: 'transparent', color: '#0F0F10',
                            cursor: 'pointer', fontWeight: 500,
                          }}
                          title="The supplier paid this claim back (fully or partly)">
                          Record Repayment
                        </button>
                      ) : c.refundable ? (
                        <button
                          onClick={() => { setRefundFehler(''); setRefundCredit(c); }}
                          data-supplier-refund-open={c.id}
                          style={{
                            fontSize: 11, padding: '4px 12px', border: '1px solid #DC2626',
                            borderRadius: 4, background: 'transparent', color: '#DC2626',
                            cursor: 'pointer', fontWeight: 500,
                          }}
                          title="Refund this unused credit to the original Cash/Bank/Benefit account">
                          Refund Credit
                        </button>
                      ) : (
                        <span style={{ fontSize: 11, color: '#9CA3AF' }}>{'—'}</span>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* OPENING BALANCES — eigener Bereich mit eigener Bestätigung (nur Owner); nicht Teil von „Save". */}
        {editing && perm.isOwner && (
          <OpeningBalancesSection partyType="SUPPLIER" partyId={supplier.id} mode="edit" canRecord onDirtyChange={setOpeningDirty} />
        )}

        {/* Danger zone */}
        {editing && (
          <div style={{ marginTop: 24, display: 'flex', gap: 12 }}>
            <Button variant="secondary" onClick={() => void handleToggleActive()} disabled={aendern.busy} data-supplier-toggle-active>
              {supplier.active ? 'Deactivate Supplier' : 'Reactivate Supplier'}
            </Button>
            <Button variant="danger" {...primaryOnlyDeleteProps()} onClick={() => setConfirmDelete(true)}>
              <Trash2 size={14} /> Delete Supplier
            </Button>
          </div>
        )}
      </div>

      {linkModal && (
        <LinkSupplierClientModal
          open
          supplier={supplier}
          suggested={linkModal.suggested}
          onClose={() => setLinkModal(null)}
          onLinked={() => { setLinkModal(null); setRefreshKey(k => k + 1); }}
        />
      )}
      {unlinkOpen && linkedCustomer && (
        <UnlinkSupplierClientModal
          open
          supplier={supplier}
          customer={linkedCustomer}
          onClose={() => setUnlinkOpen(false)}
          onUnlinked={() => { setUnlinkOpen(false); setRefreshKey(k => k + 1); }}
        />
      )}

      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete Supplier" width={400}>
        <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 20 }}>
          Delete supplier <strong style={{ color: '#0F0F10' }}>{supplier.name}</strong>? This only works if the supplier has no linked records (purchases, expenses, payables, etc.) — otherwise mark it as inactive instead.
        </p>
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="danger" onClick={handleDelete}>Delete</Button>
        </div>
      </Modal>

      <Modal open={!!refundCredit} onClose={() => { if (!erstatten.busy) setRefundCredit(null); }} title="Refund Supplier Credit" width={440}>
        {refundCredit && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 16px', marginBottom: 16, fontSize: 13 }}>
              <span style={{ color: '#6B7280' }}>Supplier</span>
              <span style={{ color: '#0F0F10', fontWeight: 500 }}>{supplier.name}</span>
              <span style={{ color: '#6B7280' }}>Credit amount</span>
              <span className="font-mono" style={{ color: '#0F0F10', fontWeight: 600 }}><Bhd v={refundCredit.amount}/> BHD</span>
              <span style={{ color: '#6B7280' }}>Original method</span>
              <span style={{ color: '#0F0F10', fontWeight: 500 }}>{refundCredit.method}</span>
            </div>
            <p style={{ fontSize: 13, color: '#4B5563', marginBottom: 10, lineHeight: 1.5 }}>
              The supplier is returning this amount to the original Cash/Bank/Benefit account.
            </p>
            <div style={{ padding: '10px 12px', borderRadius: 8, background: 'rgba(220,38,38,0.06)', border: '1px solid rgba(220,38,38,0.25)', marginBottom: 20 }}>
              <p style={{ fontSize: 12, color: '#B91C1C', lineHeight: 1.5 }}>
                Only completely unused standalone credits can be refunded.
              </p>
            </div>
            <WriteError text={refundFehler} />
            <div className="flex justify-end gap-3">
              <Button variant="ghost" onClick={() => setRefundCredit(null)} disabled={erstatten.busy}>Cancel</Button>
              <Button variant="danger" onClick={() => void handleRefundCredit()} disabled={erstatten.busy} data-supplier-refund-save>
                {erstatten.busy ? 'Refunding…' : 'Refund Credit'}
              </Button>
            </div>
          </>
        )}
      </Modal>

      <Modal open={!!repayCredit} onClose={() => { if (!erstatten.busy) setRepayCredit(null); }} title="Record Repayment" width={440}>
        {repayCredit && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 16px', marginBottom: 16, fontSize: 13 }}>
              <span style={{ color: '#6B7280' }}>Supplier</span>
              <span style={{ color: '#0F0F10', fontWeight: 500 }}>{supplier.name}</span>
              <span style={{ color: '#6B7280' }}>Still open</span>
              <span className="font-mono" style={{ color: '#0F0F10', fontWeight: 600 }}><Bhd v={repayCredit.remaining}/> BHD</span>
            </div>
            <div style={{ display: 'grid', gap: 12, marginBottom: 16 }}>
              <Input label="AMOUNT RECEIVED (BHD)" type="number" value={repayAmount} onChange={e => setRepayAmount(e.target.value)} data-supplier-repay-amount />
              <label style={{ fontSize: 12, color: '#6B7280' }}>
                METHOD
                <select value={repayMethod} onChange={e => setRepayMethod(e.target.value as 'cash' | 'bank' | 'benefit')} data-supplier-repay-method
                  style={{ display: 'block', width: '100%', marginTop: 4, padding: '8px 10px', border: '1px solid #D5D9DE', borderRadius: 6, fontSize: 13 }}>
                  <option value="bank">Bank</option>
                  <option value="cash">Cash</option>
                  <option value="benefit">Benefit</option>
                </select>
              </label>
              <Input label="DATE RECEIVED (empty = today)" type="date" value={repayDate} onChange={e => setRepayDate(e.target.value)} data-supplier-repay-date />
            </div>
            <WriteError text={refundFehler} />
            <div className="flex justify-end gap-3">
              <Button variant="ghost" onClick={() => setRepayCredit(null)} disabled={erstatten.busy}>Cancel</Button>
              <Button variant="primary" onClick={() => void handleRecordRepayment()} disabled={erstatten.busy} data-supplier-repay-save>
                {erstatten.busy ? 'Saving…' : 'Record Repayment'}
              </Button>
            </div>
          </>
        )}
      </Modal>

      <HistoryDrawer
        open={showHistory}
        onClose={() => setShowHistory(false)}
        entityType="suppliers"
        entityId={supplier.id}
        title={`History · ${supplier.name}`}
      />

      {settleOrderGold && (
        <SettleOrderGoldModal open payable={settleOrderGold} onClose={() => setSettleOrderGold(null)} />
      )}
      <SettleGoldModal
        open={settleModal.open}
        mode={settleModal.mode}
        payable={settleModal.payable}
        onClose={() => setSettleModal({ open: false, mode: 'settle_supplier_return' })}
      />

      {/* v0.7.7 — Pay-direkt-am-Supplier. recordExpensePayment triggert auch
          die Cross-Store-Reloads (Repair- + Order-Detail), damit dort der
          A/P-Chip ohne F5 auf "Paid" flippt. */}
      <PayExpenseModal
        expenseId={payExpenseId}
        onClose={() => setPayExpenseId(null)}
      />

      {/* v0.7.7 — Bulk-Pay an den Supplier: eine Summe (z.B. 50 BHD),
          FIFO-Allocation auf alle offenen Workshop-Expenses. Erzeugt N
          recordExpensePayment-Calls, jede Expense kriegt ihren eigenen
          sauberen Ledger-Eintrag. */}
      <PaySupplierModal
        supplierId={showPaySupplierModal ? supplier.id : null}
        supplierName={supplier.name}
        onClose={() => { setShowPaySupplierModal(false); setRefreshKey(k => k + 1); }}
      />
    </div>
  );
}
