// Plan §Purchases + §Purchase Returns — Detail page
import { ChangePaymentMethod } from '@/components/payments/ChangePaymentMethod';
import { PurchaseLineDetail } from '@/components/purchases/PurchaseLineDetail';
import { CollectionProductThumb } from '@/components/products/CollectionProductThumb';
import { useMediaScope } from '@/hooks/useMediaScope';
import { useEffect, useMemo, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowLeftRight, CreditCard, XCircle, RotateCcw, Printer, Edit3 } from 'lucide-react';
import { useGoBack } from '@/hooks/useGoBack';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Bhd } from '@/components/ui/Bhd';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { usePurchaseStore } from '@/stores/purchaseStore';
import { useSupplierStore } from '@/stores/supplierStore';
import { useProductStore } from '@/stores/productStore';
import { useEmployeeStore } from '@/stores/employeeStore';
// PARTNER-ITEMS — Beteiligung je Zeile, Übernahme durch LATAIF und Partnerwechsel der unverkauften Stücke.
import { usePartnerStore } from '@/stores/partnerStore';
import { OwnershipChangeModal, type OwnershipTarget } from '@/components/partners/OwnershipChangeModal';
import { HistoryDrawer } from '@/components/shared/HistoryPanel';
import type { PurchaseIdentityReference, PurchaseStatus } from '@/core/models/types';
import { getProductSpecs } from '@/core/utils/product-format';
import { printPurchasePdf } from '@/core/pdf/purchase-pdf';
// CENTRAL-UI-PARITY R6D — „Add Payment" (bar/Bank/Benefit) und der Credit-Modus sind je EINE
// Buchung (`purchases.record_payment` / `purchases.apply_credit`); das verfuegbare Guthaben kommt
// aus der filialgebundenen Auskunft `suppliers.credits.get` — auch auf PC2.
import { useSharedRead } from '@/core/data/shared-read';
import { useSharedWrites, fehlertext } from '@/core/data/shared-write';
import { WriteError } from '@/components/shared/WriteError';
import { supplierCreditsFor } from '@/stores/supplierStore';
import { PAYABLES_OP } from '@/core/payables/payables-house';
import { savePurchaseCredit, savePurchasePayment, viaWrites } from '@/core/payables/payables-save';
// CENTRAL-UI-PARITY R6F — „Confirm Return" und „Confirm Cancel" sind je EINE Buchung
// (`purchases.return_to_supplier` / `purchases.cancel`): am Primary die Hausfolge in einer Klammer,
// auf PC2 der geprüfte Befehl mit der gesehenen Fassung. Summen, Erstattung, Bestand rechnet der Primary.
import { PURCHASE_LIFECYCLE_OP } from '@/core/purchases/purchase-lifecycle-house';
import { savePurchaseCancel, savePurchasePaymentDate, savePurchasePaymentVoid, savePurchaseReturn, savePurchaseReturnCancel } from '@/core/purchases/purchase-house';
import { latestBusinessDate } from '@/core/utils/business-date';
// PURCHASE-EDIT — Bearbeiten (eigene Maske), eine falsch erfasste Zahlung stornieren (D14, nur Owner).
import { PURCHASE_EDIT_OP } from '@/core/purchases/purchase-edit-house';
import { usePermission } from '@/hooks/usePermission';
import { SettleBalanceLauncher } from '@/components/parties/SettleBalanceLauncher';
import { loadPurchaseIdentityPhoto, purchaseIdentityDataUrl, revokeIdentityPhoto, type IdentityPhotoView } from '@/core/identity/identity-photo-view';
import { productDisplayName } from '@/core/products/display-name';
import { PartnerItemInfo } from '@/components/partners/PartnerItemInfo';

function fmt(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

const STATUS_COLORS: Record<PurchaseStatus, string> = {
  DRAFT: '#9CA3AF', UNPAID: '#DC2626', PARTIALLY_PAID: '#D97706',
  PAID: '#16A34A', CANCELLED: '#6B7280',
};

export function PurchaseDetail() {
  const { tenantId: mediaTenant, branchId: mediaBranch } = useMediaScope();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const goBack = useGoBack('/purchases');
  const { purchases, loadPurchases, returns, loadReturns } = usePurchaseStore();
  const { employees, loadEmployees } = useEmployeeStore();
  const { suppliers, loadSuppliers } = useSupplierStore();
  const w = useSharedWrites();
  const [creditTick, setCreditTick] = useState(0);
  const [payFehler, setPayFehler] = useState('');
  const { products, loadProducts, categories, loadCategories } = useProductStore();

  const [showPayment, setShowPayment] = useState(false);
  // B2/B3 — „Settle Balance" am Einkauf: offene Rechnungen des AUSDRÜCKLICH verknüpften Kunden (derselbe Dialog wie im Konto).
  const [settleOpen, setSettleOpen] = useState(false);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<'cash' | 'bank' | 'benefit' | 'credit'>('bank');
  const [payRef, setPayRef] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  // Return state
  const [showReturn, setShowReturn] = useState(false);
  const [returnLines, setReturnLines] = useState<Record<string, { include: boolean; quantity: number; unitPrice: number; addedCostRefund?: number }>>({});
  const [returnMethod, setReturnMethod] = useState<'cash' | 'bank' | 'benefit' | 'credit'>('bank');
  const [returnNotes, setReturnNotes] = useState('');
  const [retFehler, setRetFehler] = useState('');
  const [cancelFehler, setCancelFehler] = useState('');
  // D14 — Storno einer Zahlung: welche, warum; das Modal schließt nur bei Erfolg.
  const [voidPay, setVoidPay] = useState<{ id: string; label: string } | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voidFehler, setVoidFehler] = useState('');
  // v0.8.94 — „Edit date": das Datum EINER erfassten Zahlung berichtigen (Betrag, Weg, Beleg bleiben).
  const [datePay, setDatePay] = useState<{ id: string; label: string; paidAt: string } | null>(null);
  const [newPayDate, setNewPayDate] = useState('');
  const [dateReason, setDateReason] = useState('');
  const [dateFehler, setDateFehler] = useState('');
  // v0.8.101 — „Cancel return": welche Rückgabe, warum, und (bei Geld) die bestätigte Rückzahlung an den Lieferanten.
  const [cancelRet, setCancelRet] = useState<{ id: string; number: string; geld: number; weg: string; guthaben: number } | null>(null);
  const [cancelRetGrund, setCancelRetGrund] = useState('');
  const [cancelRetRepaid, setCancelRetRepaid] = useState(false);
  const [cancelRetArt, setCancelRetArt] = useState<'entry_error' | 'reversed' | ''>('');
  const [cancelRetBeleg, setCancelRetBeleg] = useState('');
  // v0.8.124 — Weg der Rückzahlung an den Lieferanten (vorausgewählt: der ursprüngliche Erstattungsweg).
  const [cancelRetWeg, setCancelRetWeg] = useState<'cash' | 'bank' | 'benefit'>('cash');
  const [cancelRetFehler, setCancelRetFehler] = useState('');
  const perm = usePermission();

  useEffect(() => { loadPurchases(); loadSuppliers(); loadReturns(); loadProducts(); loadCategories(); loadEmployees(); }, [loadPurchases, loadSuppliers, loadReturns, loadProducts, loadCategories, loadEmployees]);
  const { partners, loadPartners } = usePartnerStore();
  useEffect(() => { loadPartners(); }, [loadPartners]);
  const [own, setOwn] = useState<{ mode: 'TAKEOVER' | 'CHANGE'; target: OwnershipTarget } | null>(null);

  const purchase = useMemo(() => purchases.find(p => p.id === id), [purchases, id]);
  const supplier = useMemo(() => purchase ? suppliers.find(s => s.id === purchase.supplierId) : undefined, [purchase, suppliers]);

  // MEDIA-IDENTITY §7 — der Ausweis, wie er BEIM KAUF galt: die eingefrorene Referenz des Belegs,
  // über den geprüften Leser (Primary: Hash-Prüfung; PC2: `/api/media` mit Ausweis und eigener
  // Regel für historische Fassungen) als Objekt-URL, die mit der Seite wieder verschwindet. Die
  // Referenz reist als Text in die Abhängigkeit: dieselbe Fassung lädt nicht bei jedem Neuzeichnen neu.
  const idReferenz = JSON.stringify(purchase?.supplierSnapshot?.identity ?? null);
  const [idAnsicht, setIdAnsicht] = useState<{ key: string; view: IdentityPhotoView | null; fehler: string } | null>(null);
  useEffect(() => {
    const ref = JSON.parse(idReferenz) as PurchaseIdentityReference | null;
    if (!ref) return;
    let lebt = true;
    let sicht: IdentityPhotoView | null = null;
    void loadPurchaseIdentityPhoto(ref)
      .then((v) => { if (!lebt) { revokeIdentityPhoto(v); return; } sicht = v; setIdAnsicht({ key: idReferenz, view: v, fehler: '' }); })
      .catch((e) => { if (lebt) setIdAnsicht({ key: idReferenz, view: null, fehler: e instanceof Error ? e.message : String(e) }); });
    return () => { lebt = false; revokeIdentityPhoto(sicht); };
  }, [idReferenz]);
  // Nur die Ansicht DIESER Referenz zählt — eine ältere eines anderen Belegs nie.
  const idAktuell = idAnsicht && idAnsicht.key === idReferenz ? idAnsicht : null;
  const idPhotoUrl = idAktuell?.view?.url ?? null;
  // Das offene Guthaben DIESES Lieferanten in DIESER Filiale — dieselbe Zahl, gegen die das Haus beim
  // Einloesen prueft (vorher: getLedger ueber alle Filialen, auf PC2 immer 0). `v` holt nach einer
  // Buchung auf PC2 frisch nach.
  const supplierCredits = useSharedRead(
    'suppliers.credits.get', { supplierId: purchase?.supplierId ?? '', v: creditTick },
    (ctx) => supplierCreditsFor(ctx, purchase?.supplierId ?? ''),
    { credits: [], availableAmount: 0 }, [purchase?.supplierId, purchases, returns, creditTick],
  );
  const creditAvailable = supplierCredits.availableAmount;
  const linkedReturns = useMemo(() => returns.filter(r => r.purchaseId === id), [returns, id]);


  const canPay = !!purchase && perm.canRecordPayments && purchase.status !== 'CANCELLED' && purchase.status !== 'PAID' && purchase.remainingAmount > 0;
  const canCancel = !!purchase && purchase.status !== 'CANCELLED' && purchase.status !== 'PAID';
  const canReturn = !!purchase && purchase.status !== 'CANCELLED' && linkedReturns.filter(r => r.status !== 'CANCELLED').length === 0;

  // R6D — Credit-Modus: das Haus waehlt die Guthabenzeilen (FIFO, nur dieser Lieferant in dieser
  // Filiale) und nimmt den Betrag nur GANZ an (≤ offen und ≤ verfuegbar). Vorher lief die Schleife
  // hier in der Maske — ohne Klammer, ueber Guthaben aller Filialen, mit stillem Fehlbetrag.
  // Bar/Bank/Benefit: Rest und Status guthabenbewusst im Haus. Das Modal schliesst NUR bei Erfolg.
  async function handleAddPayment() {
    const amt = parseFloat(payAmount);
    if (!amt || amt <= 0 || !purchase || w.busy) return;
    setPayFehler('');
    const r = payMethod === 'credit'
      ? await savePurchaseCredit(viaWrites(w, PAYABLES_OP.PURCHASES_APPLY_CREDIT), purchase, amt)
      : await savePurchasePayment(viaWrites(w, PAYABLES_OP.PURCHASES_RECORD_PAYMENT), purchase, amt, payMethod, payRef || undefined);
    if (r.kind !== 'ok') { setPayFehler(fehlertext(r)); return; }
    setCreditTick((t) => t + 1);
    setShowPayment(false);
    setPayAmount('');
    setPayRef('');
  }

  function openReturnModal() {
    const init: Record<string, { include: boolean; quantity: number; unitPrice: number }> = {};
    purchase!.lines.forEach(l => {
      init[l.id] = { include: false, quantity: l.quantity, unitPrice: l.unitPrice };
    });
    setReturnLines(init);
    setRetFehler('');
    setShowReturn(true);
  }

  const returnTotal = useMemo(() => {
    return (purchase?.lines || []).reduce((s, l) => {
      const r = returnLines[l.id];
      if (r?.include) return s + r.quantity * r.unitPrice;
      return s;
    }, 0);
  }, [returnLines, purchase]);
  // v0.8.101 — getrennt erstattete Zusatzkosten: kommen zur Erstattung dazu, mindern den Einkauf aber nicht.
  const returnAddedTotal = useMemo(() => (purchase?.lines || []).reduce((s, l) => {
    const r = returnLines[l.id];
    return r?.include ? s + (r.addedCostRefund ?? 0) : s;
  }, 0), [returnLines, purchase]);

  // CENTRAL-UI-PARITY R4A — diese Weiche stand frueher VOR dem Haken darueber. Am Primary fiel
  // das kaum auf, weil der Einkauf beim ersten Zeichnen meist schon geladen war; auf einem
  // Rechner ohne Datenbank kommt er erst mit der Antwort — der erste Aufbau nahm die kurze
  // Fassung, der zweite die lange, und React zaehlte mehr Haken als zuvor (#310). Sie steht
  // deshalb jetzt hinter ALLEN Haken.
  if (!purchase) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ height: '100vh', background: '#FFFFFF' }}>
        <p style={{ color: '#6B7280' }}>Purchase not found</p>
      </div>
    );
  }

  // R6F — vorher zwei Store-Aufrufe (`createReturn`, dann `confirmReturn`), jeder mit eigenem
  // Speichern und verschluckter Buchung. Jetzt EINE Handlung; das Modal schliesst NUR bei Erfolg.
  // Es reist nur, was der Mensch hier waehlt: Zeile, Menge, Stueckpreis, Erstattungsweg, Notiz.
  async function handleCreateReturn() {
    if (!purchase || w.busy) return;
    const lines = purchase.lines
      .filter(l => returnLines[l.id]?.include)
      .map(l => ({
        purchaseLineId: l.id,
        quantity: returnLines[l.id].quantity,
        unitPrice: returnLines[l.id].unitPrice,
        ...((returnLines[l.id].addedCostRefund ?? 0) > 0 ? { addedCostRefund: returnLines[l.id].addedCostRefund } : {}),
      }));
    if (lines.length === 0) return;
    setRetFehler('');
    const r = await savePurchaseReturn(viaWrites(w, PURCHASE_LIFECYCLE_OP.RETURN_TO_SUPPLIER), purchase, {
      refundMethod: returnMethod,
      notes: returnNotes || undefined,
      lines,
    });
    if (r.kind !== 'ok') { setRetFehler(fehlertext(r)); return; }
    setCreditTick((t) => t + 1);
    setShowReturn(false);
    setReturnNotes('');
  }

  // R6F — „Confirm Cancel": EINE Buchung gegen die gesehene Fassung (vorher: Store-Aufruf ohne
  // Klammer, Buchungen verschluckt, Modal schloss auch bei Fehler).
  async function handleCancelPurchase() {
    if (!purchase || w.busy) return;
    setCancelFehler('');
    const r = await savePurchaseCancel(viaWrites(w, PURCHASE_LIFECYCLE_OP.CANCEL), purchase);
    if (r.kind !== 'ok') { setCancelFehler(fehlertext(r)); return; }
    setCreditTick((t) => t + 1);
    setConfirmCancel(false);
  }

  // v0.8.101 — „Cancel return": EINE Buchung gegen die gesehene Fassung; das Modal schließt nur bei Erfolg.
  async function handleCancelReturn() {
    if (!purchase || !cancelRet || w.busy) return;
    setCancelRetFehler('');
    const r = await savePurchaseReturnCancel(viaWrites(w, PURCHASE_LIFECYCLE_OP.CANCEL_RETURN), purchase,
      { returnId: cancelRet.id, reason: cancelRetGrund, kind: cancelRetArt as 'entry_error' | 'reversed',
        refundRepaid: cancelRetArt === 'reversed' && cancelRetRepaid, repaymentReference: cancelRetArt === 'reversed' ? cancelRetBeleg : undefined,
        ...(cancelRetArt === 'reversed' && cancelRetRepaid ? { repaymentMethod: cancelRetWeg } : {}) });
    if (r.kind !== 'ok') { setCancelRetFehler(fehlertext(r)); return; }
    setCreditTick((t) => t + 1);
    setCancelRet(null);
  }

  // D14 — „Void payment": EINE Buchung gegen die gesehene Fassung; die Zahlung bleibt als stornierte Zeile.
  async function handleVoidPayment() {
    if (!purchase || !voidPay || w.busy) return;
    setVoidFehler('');
    const r = await savePurchasePaymentVoid(viaWrites(w, PURCHASE_EDIT_OP.VOID_PAYMENT), purchase, voidPay.id, voidReason);
    if (r.kind !== 'ok') { setVoidFehler(fehlertext(r)); return; }
    setCreditTick((t) => t + 1);
    setVoidPay(null);
    setVoidReason('');
  }

  // v0.8.94 — „Edit date": EINE Buchung gegen die gesehene Fassung; dieselbe Zahlung, der richtige Tag.
  async function handlePaymentDate() {
    if (!purchase || !datePay || w.busy) return;
    setDateFehler('');
    const r = await savePurchasePaymentDate(viaWrites(w, PURCHASE_EDIT_OP.CORRECT_PAYMENT_DATE), purchase, datePay.id, newPayDate, dateReason);
    if (r.kind !== 'ok') { setDateFehler(fehlertext(r)); return; }
    setDatePay(null);
    setDateReason('');
  }

  const getProductName = (pid?: string) => {
    if (!pid) return '—';
    const p = products.find(pr => pr.id === pid);
    return p ? productDisplayName(p) : pid.slice(0, 8);
  };

  return (
    <div className="app-content" style={{ background: '#FFFFFF' }}>
      <div style={{ padding: '32px 48px 64px', maxWidth: 1500 }}>

        {/* Header */}
        <div className="flex items-center justify-between" style={{ marginBottom: 32 }}>
          <button onClick={goBack}
            className="flex items-center gap-2 cursor-pointer"
            style={{ background: 'none', border: 'none', color: '#6B7280', fontSize: 13 }}
          >
            <ArrowLeft size={16} /> Back
          </button>
          <div className="flex gap-2">
            {canPay && <Button variant="primary" onClick={() => { setPayFehler(''); setShowPayment(true); }} data-purchase-pay-open><CreditCard size={14} /> Add Payment</Button>}
            {canPay && supplier?.linkedCustomerId && (
              <Button variant="secondary" onClick={() => setSettleOpen(true)} data-purchase-settle-open><ArrowLeftRight size={14} /> Settle Balance</Button>
            )}
            {canReturn && <Button variant="secondary" onClick={openReturnModal} data-purchase-return-open><RotateCcw size={14} /> Return to Supplier</Button>}
            <Button variant="ghost" onClick={async () => printPurchasePdf({
              purchase, supplier, products, categories,
              // Für den Druck werden die Bytes einmal geholt — nichts davon bleibt liegen.
              identityDataUrl: await purchaseIdentityDataUrl(purchase.supplierSnapshot?.identity).catch(() => null),
            })}>
              <Printer size={14} /> Print
            </Button>
            <Button variant="ghost" onClick={() => setShowHistory(true)}>History</Button>
            {purchase.status !== 'CANCELLED' && (
              <Button variant="secondary" onClick={() => navigate(`/purchases/${purchase.id}/edit`)} data-purchase-edit><Edit3 size={14} /> Edit</Button>
            )}
            {canCancel && <Button variant="danger" onClick={() => { setCancelFehler(''); setConfirmCancel(true); }} data-purchase-cancel><XCircle size={14} /> Cancel</Button>}
          </div>
        </div>

        {/* Hero */}
        <div className="animate-fade-in" style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 32, marginBottom: 32 }}>
          <div>
            <span className="text-overline">PURCHASE</span>
            <h1 className="text-display-m" style={{ color: '#0F0F10', marginTop: 4 }}>{purchase.purchaseNumber}</h1>
            <p style={{ fontSize: 13, color: '#6B7280', marginTop: 6 }}>{purchase.purchaseDate}</p>
            <div style={{ marginTop: 14 }}>
              <span style={{
                fontSize: 11, fontWeight: 600, letterSpacing: '0.06em',
                color: STATUS_COLORS[purchase.status],
                textTransform: 'uppercase',
              }}>{purchase.status}</span>
            </div>
          </div>
          <Card>
            <div className="flex justify-between" style={{ fontSize: 13, marginBottom: 8 }}>
              <span style={{ color: '#6B7280' }}>Total</span>
              <span className="font-mono" style={{ color: '#0F0F10' }}><Bhd v={purchase.totalAmount}/> BHD</span>
            </div>
            <div className="flex justify-between" style={{ fontSize: 13, marginBottom: 8 }}>
              <span style={{ color: '#6B7280' }}>Paid</span>
              <span className="font-mono" style={{ color: '#16A34A' }}><Bhd v={purchase.paidAmount}/> BHD</span>
            </div>
            <div className="flex justify-between" style={{ fontSize: 15, paddingTop: 10, borderTop: '1px solid #E5E9EE' }}>
              <span style={{ color: '#0F0F10' }}>Outstanding (Payable)</span>
              <span className="font-mono" style={{ color: purchase.remainingAmount > 0 ? '#DC2626' : '#6B7280', fontWeight: 500 }}>
                <Bhd v={purchase.remainingAmount}/> BHD
              </span>
            </div>
          </Card>
        </div>

        {/* Supplier — Snapshot at Purchase Date hat Vorrang vor live Supplier
            (Salesforce-Audit-Pattern). Live wird nur als Fallback fuer historische
            Records ohne Snapshot oder bei geloeschtem Supplier verwendet. */}
        {(() => {
          const snap = purchase.supplierSnapshot;
          const sName = snap?.name ?? supplier?.name ?? '—';
          const sPhone = snap?.phone ?? supplier?.phone;
          const sCpr = snap?.cpr ?? supplier?.cpr;
          // MEDIA-IDENTITY §7 — die Fassung, die BEIM KAUF galt (asynchron über den geprüften
          // Leser geholt). Nur wenn der Beleg keine Referenz trägt, gilt der Altbestand.
          // Trägt der Beleg eine Referenz, gilt NUR sie — nie der heutige Ausweis des Lieferanten,
          // der inzwischen ein anderer sein kann. Ohne Referenz: der Altbestand wie bisher.
          const hatReferenz = !!snap?.identity;
          const sCprImage = hatReferenz ? idPhotoUrl : (snap?.cprImage ?? supplier?.cprImage);
          const idFehler = hatReferenz ? (idAktuell?.fehler ?? '') : '';
          const drifted = !!snap && !!supplier && (
            snap.name !== supplier.name ||
            snap.phone !== supplier.phone ||
            snap.cpr !== supplier.cpr ||
            snap.address !== supplier.address
          );
          return (
            <Card>
              <div className="flex justify-between items-start">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-overline">SUPPLIER</span>
                    {snap && (
                      <span title="Snapshot zum Ankaufszeitpunkt — Beleg-Audit-Trail"
                        style={{ fontSize: 9, padding: '2px 6px', borderRadius: 999, background: 'rgba(126,170,110,0.12)', color: '#5C8550', border: '1px solid rgba(126,170,110,0.3)' }}>
                        SNAPSHOT
                      </span>
                    )}
                    {drifted && (
                      <span title="Supplier wurde nach dem Ankaufstag geaendert"
                        style={{ fontSize: 9, padding: '2px 6px', borderRadius: 999, background: 'rgba(170,149,110,0.12)', color: '#7A6B4F', border: '1px solid rgba(170,149,110,0.3)' }}>
                        EDITED SINCE
                      </span>
                    )}
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <div
                      style={{ fontSize: 15, color: '#0F0F10', cursor: supplier ? 'pointer' : 'default', textDecoration: supplier ? 'underline' : 'none' }}
                      onClick={() => supplier && navigate(`/suppliers/${supplier.id}`)}
                    >
                      {sName}
                    </div>
                    {sPhone && <div style={{ fontSize: 12, color: '#6B7280' }}>{sPhone}</div>}
                    {sCpr && (
                      <div style={{ fontSize: 12, color: '#4B5563', marginTop: 6 }}>
                        <span style={{ color: '#9CA3AF', fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', marginRight: 6 }}>CPR</span>
                        <span className="font-mono">{sCpr}</span>
                      </div>
                    )}
                  </div>
                </div>
                {sCprImage && (
                  <img
                    src={sCprImage}
                    alt="CPR / ID Card"
                    data-purchase-identity-photo
                    style={{ maxWidth: 140, maxHeight: 90, border: '1px solid #E5E9EE', borderRadius: 4, objectFit: 'contain', background: '#F2F7FA' }}
                  />
                )}
                {idFehler && (
                  <div data-purchase-identity-error style={{ maxWidth: 160, fontSize: 11, color: '#AA6E6E' }}>
                    The ID document of this purchase could not be loaded ({idFehler}).
                  </div>
                )}
              </div>
            </Card>
          );
        })()}

        {/* Lines */}
        <div style={{ marginTop: 20 }}><Card>
          <span className="text-overline">LINE ITEMS</span>
          <div style={{ marginTop: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '3fr 1fr 0.6fr 1fr 1fr', gap: 12, padding: '8px 0', borderBottom: '1px solid #E5E9EE' }}>
              {['PRODUCT', 'DESCRIPTION', 'QTY', 'UNIT PRICE', 'LINE TOTAL'].map(h => (
                <span key={h} className="text-overline" style={{ fontSize: 10 }}>{h}</span>
              ))}
            </div>
            {purchase.lines.map(l => {
              const lineProduct = products.find(p => p.id === l.productId);
              const lineSpecs = getProductSpecs(lineProduct, categories);
              return (
                <div key={l.id} style={{ display: 'grid', gridTemplateColumns: '3fr 1fr 0.6fr 1fr 1fr', gap: 12, padding: '10px 0', borderBottom: '1px solid rgba(229,225,214,0.5)', alignItems: 'start' }}>
                  <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', minWidth: 0 }}>
                    {/* Artikelbild links vom Text, etwa so hoch wie vier Zeilen (dieselbe Bildkomponente wie Collection), nur Anzeige. */}
                    <div data-purchase-line-thumb={l.id} style={{ width: 76, height: 76, flexShrink: 0, borderRadius: 8, background: '#F2F4F6', border: '1px solid #E5E9EE', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      {lineProduct && <CollectionProductThumb product={lineProduct} tenantId={mediaTenant} branchId={mediaBranch} iconSize={24} imgStyle={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
                    </div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                    <span style={{ fontSize: 13, color: '#0F0F10' }}>{getProductName(l.productId)}</span>
                    {/* PURCHASE ADD VARIANT — die kompakte Merkmalzeile wie in New/Edit Purchase (Karat & Color, Größe, Gewicht …). */}
                    <PurchaseLineDetail product={lineProduct} categories={categories} dataKey={l.id} />
                    {/* Specs-Grid (Brand/Model/SKU/Color/Karat/Size/...) — dass der User
                        sofort sieht WAS gekauft wurde, nicht nur den Namen. */}
                    {lineSpecs.length > 0 && (
                      <div style={{
                        display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                        columnGap: 16, rowGap: 1,
                        marginTop: 4, fontSize: 10, color: '#444',
                      }}>
                        {lineSpecs.map((s, i) => (
                          <div key={i} style={{ display: 'flex', gap: 4, lineHeight: 1.4 }}>
                            <span style={{ color: '#9CA3AF' }}>{s.label}:</span>
                            <span style={{ color: '#374151', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.value}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    {/* PARTNER-ITEMS — gemeinsam gekauft: wer welchen Anteil und Kostenanteil hält. */}
                    {(() => {
                      const part = purchase.participations?.find(pp => pp.purchaseLineId === l.id);
                      const os = purchase.ownership?.find(o => o.purchaseLineId === l.id);
                      const hasPartners = partners.some(p => p.active);
                      const current = part && !part.ended ? part.parties.filter(pt => pt.partnerId).map(pt => ({ partnerId: pt.partnerId as string, sharePct: pt.sharePct })) : [];
                      const target: OwnershipTarget | null = os ? {
                        purchaseLineId: l.id, label: getProductName(l.productId), qty: os.qty, value: os.value, current,
                      } : null;
                      return (
                        <>
                          {part && (
                            <div style={{ marginTop: 6, fontSize: 11, color: '#7B4AAA' }} data-purchase-line-partners={l.id}>
                              {part.ended
                                ? <>Partnership ended ({part.ended.reason === 'CHANGE' ? 'partners changed' : 'taken over by LATAIF'}) — last: </>
                                : <>Bought jointly: </>}
                              {part.parties.map(pt => `${pt.name}${pt.active ? '' : ' (inactive)'} ${pt.sharePct} % · ${pt.costShare.toFixed(3)} BHD`).join(' · ')}
                              {(part.history ?? []).length > 0 && (
                                <div style={{ color: '#9CA3AF' }}>Earlier: {(part.history ?? []).map(h => `${h.parties} (${h.reason === 'CHANGE' ? 'changed' : 'taken over'})`).join(' → ')}</div>
                              )}
                            </div>
                          )}
                          {target && os && (os.canTakeOver || (os.canChange && hasPartners) || (os.blocker && part)) && (
                            <div className="flex gap-2" style={{ marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }} data-purchase-line-ownership={l.id}>
                              {os.canTakeOver && (
                                <Button variant="ghost" onClick={() => setOwn({ mode: 'TAKEOVER', target })} data-purchase-line-takeover={l.id}>Take over (LATAIF alone)</Button>
                              )}
                              {os.canChange && hasPartners && (
                                <Button variant="ghost" onClick={() => setOwn({ mode: 'CHANGE', target })} data-purchase-line-change={l.id}>
                                  {current.length > 0 ? 'Change partners' : 'Add partners to unsold pieces'}
                                </Button>
                              )}
                              {os.blocker && part && <span style={{ fontSize: 11, color: '#9CA3AF' }}>{os.blocker}</span>}
                            </div>
                          )}
                        </>
                      );
                    })()}
                    </div>
                  </div>
                  <span style={{ fontSize: 12, color: '#6B7280' }}>{l.description || '—'}</span>
                  <span className="font-mono" style={{ fontSize: 12, color: '#4B5563' }}>{l.quantity}</span>
                  <span className="font-mono" style={{ fontSize: 13, color: '#4B5563' }}><Bhd v={l.unitPrice}/></span>
                  <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={l.lineTotal}/></span>
                </div>
              );
            })}
          </div>
        </Card></div>

        {/* PARTNER-INTEGRATION (17.12.2026) — Partnerartikel dieses Einkaufs: Zahlungsstand, erfassen/bearbeiten/stornieren hier. */}
        {purchase.participations && purchase.participations.length > 0 && <PartnerItemInfo purchaseId={purchase.id} />}

        {/* Payments */}
        <div style={{ marginTop: 20 }}><Card>
          <span className="text-overline">PAYMENTS</span>
          {purchase.payments.length === 0 ? (
            <p style={{ fontSize: 13, color: '#6B7280', textAlign: 'center', padding: '24px 0' }}>No payments recorded.</p>
          ) : (
            <div style={{ marginTop: 10 }}>
              {purchase.payments.map(p => (
                <div key={p.id} className="flex justify-between" style={{ padding: '8px 0', borderBottom: '1px solid rgba(229,225,214,0.5)', opacity: p.voidedAt ? 0.6 : 1 }}
                  data-purchase-payment={p.id} {...(p.voidedAt ? { 'data-purchase-payment-voided': '' } : {})}>
                  <div>
                    <span style={{ fontSize: 13, color: '#0F0F10', textDecoration: p.voidedAt ? 'line-through' : 'none' }}>{p.paidAt}</span>
                    {p.method === 'offset' && p.reference === 'PARTNER-DIRECT' ? (
                      <span style={{ fontSize: 11, color: '#6D28D9', marginLeft: 10 }} data-purchase-payment-partner-direct=""
                        title={p.note || undefined}>PARTNER · no cash{p.note ? ` · ${p.note}` : ''}</span>
                    ) : p.method === 'offset' ? (
                      <span style={{ fontSize: 11, color: '#6D28D9', marginLeft: 10 }} data-purchase-payment-offset={p.reference ?? ''}
                        title={p.note || undefined}>OFFSET {p.reference ?? ''} · no cash{p.note ? ` · ${p.note.replace(/^Offset \S+ · /, '').replace(/ · no cash$/, '')}` : ''}</span>
                    ) : (
                      <span style={{ fontSize: 11, color: '#6B7280', marginLeft: 10 }}>{p.method.toUpperCase()}</span>
                    )}
                    {p.reference && p.method !== 'offset' && <span style={{ fontSize: 11, color: '#9CA3AF', marginLeft: 10 }}>Ref: {p.reference}</span>}
                    {p.voidedAt && (
                      <span style={{ fontSize: 10, marginLeft: 10, padding: '1px 6px', borderRadius: 999, background: 'rgba(220,38,38,0.08)', color: '#B91C1C' }}
                        title={p.voidReason ? `Voided: ${p.voidReason}` : 'Voided'}>
                        VOIDED {p.voidedAt.slice(0, 10)}{p.voidReason ? ` · ${p.voidReason}` : ''}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono" style={{ fontSize: 13, color: p.voidedAt ? '#9CA3AF' : '#16A34A', textDecoration: p.voidedAt ? 'line-through' : 'none' }}><Bhd v={p.amount}/> BHD</span>
                    {/* v0.8.123 — „Change method" (Owner, Grund, Originaltag); Guthaben/Verrechnung zeigen keinen Knopf. */}
                    {!p.voidedAt && purchase.status !== 'CANCELLED' && (
                      <ChangePaymentMethod paymentId={p.id} currentMethod={p.method}
                        // v0.8.123 — der automatische Einkauf beim Einlieferer: der Weg der Kommissionsauszahlung (nur der Weg).
                        kind={(purchase as { sourceConsignmentId?: string }).sourceConsignmentId || /^Consignor payout/.test(purchase.notes ?? '') ? 'consignment_payout' : 'purchase'}
                        revision={(purchase as { revision?: number }).revision} onDone={() => loadPurchases()} />
                    )}
                    {!p.voidedAt && perm.isOwner && purchase.status !== 'CANCELLED' && p.method !== 'credit' && p.method !== 'offset' && (
                      <Button variant="ghost" onClick={() => {
                        setDateFehler(''); setDateReason(''); setNewPayDate(String(p.paidAt).slice(0, 10));
                        setDatePay({ id: p.id, label: `${p.paidAt} · ${p.method.toUpperCase()} · ${fmt(p.amount)} BHD`, paidAt: String(p.paidAt).slice(0, 10) });
                      }} data-purchase-payment-date={p.id}>Edit date</Button>
                    )}
                    {/* B2/B3 — eine Verrechnung wird auf der Rechnung bzw. im Kundenkonto aufgehoben, nie hier storniert. */}
                    {!p.voidedAt && perm.isOwner && purchase.status !== 'CANCELLED' && p.method !== 'offset' && (
                      <Button variant="ghost" onClick={() => { setVoidFehler(''); setVoidReason(''); setVoidPay({ id: p.id, label: `${p.paidAt} · ${p.method.toUpperCase()} · ${fmt(p.amount)} BHD` }); }}
                        data-purchase-payment-void={p.id}>Void</Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card></div>

        {/* PURCHASE-EDIT D1 — Einstandskorrekturen verkaufter Stücke (eigener Beleg; die Rechnung bleibt). */}
        {(purchase.costCorrections ?? []).length > 0 && (
          <div style={{ marginTop: 20 }} data-purchase-cost-corrections><Card>
            <span className="text-overline">COST CORRECTIONS (SOLD PIECES)</span>
            <div style={{ marginTop: 10 }}>
              {(purchase.costCorrections ?? []).map(c => (
                <div key={c.id} className="flex justify-between" style={{ padding: '8px 0', borderBottom: '1px solid rgba(229,225,214,0.5)', opacity: c.status === 'ACTIVE' ? 1 : 0.55 }}>
                  <div>
                    <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}>{c.correctionNumber}</span>
                    <span style={{ fontSize: 11, color: '#6B7280', marginLeft: 10 }}>invoice {c.invoiceNumber || '—'} · {c.quantity} pc</span>
                    <span style={{ fontSize: 11, color: '#9CA3AF', marginLeft: 10 }}>sale month {c.economicDate.slice(0, 7)} · booked {c.bookingDate}</span>
                    {c.status !== 'ACTIVE' && <span style={{ fontSize: 10, marginLeft: 10, color: '#6B7280' }}>{c.status}</span>}
                    {c.status === 'ACTIVE' && c.vatStatus === 'REVIEW' && (
                      <span style={{ fontSize: 10, marginLeft: 10, padding: '1px 6px', borderRadius: 999, background: 'rgba(180,83,9,0.1)', color: '#B45309' }}
                        title="A possible VAT effect is marked for the accountant. Nothing is added to a VAT return automatically.">
                        VAT TO REVIEW{c.vatEstimate ? ` · est. ${fmt(c.vatEstimate)}` : ''}
                      </span>
                    )}
                  </div>
                  <span className="font-mono" style={{ fontSize: 13, color: c.amount < 0 ? '#16A34A' : '#DC2626' }}>{c.amount < 0 ? '−' : '+'}<Bhd v={Math.abs(c.amount)}/> BHD cost</span>
                </div>
              ))}
            </div>
          </Card></div>
        )}

        {/* Linked Returns */}
        {linkedReturns.length > 0 && (
          <div style={{ marginTop: 20 }}><Card>
            <span className="text-overline">RETURNS</span>
            <div style={{ marginTop: 10 }}>
              {linkedReturns.map(r => (
                <div key={r.id} className="flex justify-between" style={{ padding: '10px 0', borderBottom: '1px solid rgba(229,225,214,0.5)' }}>
                  <div>
                    <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}>{r.returnNumber}</span>
                    <span style={{ fontSize: 11, color: '#6B7280', marginLeft: 10 }}>{r.status}</span>
                    <span style={{ fontSize: 11, color: '#9CA3AF', marginLeft: 10 }}>{r.returnDate}</span>
                  </div>
                  <div className="flex gap-4">
                    <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}>−<Bhd v={r.totalAmount}/></span>
                    {r.refundAmount > 0 && (
                      <span className="font-mono" style={{ fontSize: 12, color: '#16A34A' }}>refund <Bhd v={r.refundAmount}/> {r.refundMethod}</span>
                    )}
                    {(r.addedCostRefund ?? 0) > 0 && (
                      <span className="font-mono" style={{ fontSize: 12, color: '#16A34A' }} data-purchase-return-added-shown={r.id}>+ added costs <Bhd v={r.addedCostRefund ?? 0}/></span>
                    )}
                    {r.status === 'CANCELLED' && (r.refundRepaidAmount ?? 0) > 0 && (
                      <span className="font-mono" style={{ fontSize: 12, color: '#DC2626' }} data-purchase-return-repaid-shown={r.id}>
                        repaid <Bhd v={r.refundRepaidAmount ?? 0}/> {r.refundRepaidMethod || r.refundMethod}{r.cancelledAt ? ` · ${r.cancelledAt.slice(0, 10)}` : ''}{r.refundRepaidReference ? ` · ref ${r.refundRepaidReference}` : ''}
                      </span>
                    )}
                    {r.status === 'CANCELLED' && r.cancelKind === 'ENTRY_ERROR' && (
                      <span style={{ fontSize: 11, color: '#B45309' }} data-purchase-return-entry-error-shown={r.id}>
                        entry error — no money moved{r.cancelledAt ? ` · corrected ${r.cancelledAt.slice(0, 10)}` : ''}
                      </span>
                    )}
                    {r.status === 'CANCELLED' && r.cancelReason && (
                      <span style={{ fontSize: 11, color: '#6B7280' }} title={r.cancelReason}>cancelled: {r.cancelReason}</span>
                    )}
                    {perm.isOwner && purchase.status !== 'CANCELLED' && (r.status === 'CONFIRMED' || r.status === 'COMPLETED') && (
                      <button type="button" className="cursor-pointer" data-purchase-return-cancel={r.id} disabled={w.busy}
                        style={{ fontSize: 11, color: '#DC2626', background: 'none', border: 'none', padding: 0, textDecoration: 'underline' }}
                        onClick={() => {
                          const geldweg = r.refundMethod && r.refundMethod !== 'credit';
                          setCancelRet({ id: r.id, number: r.returnNumber, weg: r.refundMethod || '',
                            geld: geldweg ? (r.refundAmount || 0) + (r.addedCostRefund ?? 0) : 0,
                            guthaben: r.refundMethod === 'credit' ? (r.refundAmount || 0) + (r.addedCostRefund ?? 0) : 0 });
                          setCancelRetGrund(''); setCancelRetRepaid(false); setCancelRetFehler(''); setCancelRetArt(''); setCancelRetBeleg('');
                          setCancelRetWeg(r.refundMethod === 'bank' || r.refundMethod === 'benefit' ? r.refundMethod : 'cash');
                        }}>
                        Cancel return
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </Card></div>
        )}

        {purchase.staffId && (() => {
          const e = employees.find(x => x.id === purchase.staffId);
          return (
            <div style={{ marginTop: 20 }}><Card>
              <span className="text-overline">STAFF</span>
              <p
                style={{ fontSize: 13, color: '#3D7FFF', marginTop: 8, cursor: 'pointer', textDecoration: 'underline' }}
                onClick={() => e && navigate(`/employees/${e.id}`)}>
                {e ? `${e.name}${e.role ? ` · ${e.role}` : ''}` : '—'}
              </p>
            </Card></div>
          );
        })()}

        {purchase.notes && (
          <div style={{ marginTop: 20 }}><Card>
            <span className="text-overline">NOTES</span>
            <p style={{ fontSize: 13, color: '#4B5563', marginTop: 8, lineHeight: 1.6 }}>{purchase.notes}</p>
          </Card></div>
        )}
      </div>

      {/* Payment Modal */}
      {settleOpen && supplier?.linkedCustomerId && (
        <SettleBalanceLauncher
          customerId={supplier.linkedCustomerId}
          focus={{ sourceId: purchase.id }}
          onClose={() => setSettleOpen(false)}
          onDone={() => { setSettleOpen(false); loadPurchases(); }}
        />
      )}
      <Modal open={showPayment} onClose={() => setShowPayment(false)} title="Add Payment" width={420}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Input required label={`AMOUNT (max ${fmt(purchase.remainingAmount)} BHD outstanding)`} type="number" step="0.01"
            value={payAmount} onChange={e => setPayAmount(e.target.value)} autoFocus disabled={w.busy} data-purchase-pay-amount />
          <div>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>METHOD</span>
            <div className="flex gap-2" style={{ marginTop: 6 }}>
              {(['cash', 'bank', 'benefit', 'credit'] as const).map(m => {
                const active = payMethod === m;
                const disabled = w.busy || (m === 'credit' && creditAvailable <= 0);
                return (
                  <button key={m} onClick={() => !disabled && setPayMethod(m)} className="cursor-pointer rounded"
                    disabled={disabled}
                    data-purchase-pay-method={m}
                    style={{ padding: '8px 16px', fontSize: 13,
                      border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                      color: disabled ? '#D5D9DE' : (active ? '#0F0F10' : '#6B7280'),
                      background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                      opacity: disabled ? 0.5 : 1,
                      cursor: disabled ? 'not-allowed' : 'pointer',
                    }}>{m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : m === 'benefit' ? 'Benefit' : `Credit (${fmt(creditAvailable)})`}</button>
                );
              })}
            </div>
            {payMethod === 'credit' && (
              <p style={{ fontSize: 11, color: '#AA956E', marginTop: 6 }} data-purchase-credit-available>
                Available supplier credit: <span className="font-mono"><Bhd v={creditAvailable}/> BHD</span>
              </p>
            )}
          </div>
          {payMethod !== 'credit' && (
            <Input label="REFERENCE (optional)" placeholder="Transaction ID / check no" value={payRef} onChange={e => setPayRef(e.target.value)} disabled={w.busy} data-purchase-pay-reference />
          )}
          <WriteError text={payFehler} />
          <div className="flex justify-end gap-3" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <Button variant="ghost" onClick={() => setShowPayment(false)} disabled={w.busy}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleAddPayment()} disabled={w.busy || !payAmount || parseFloat(payAmount) <= 0}
              {...(payMethod === 'credit' ? { 'data-purchase-credit-save': '' } : { 'data-purchase-pay-save': '' })}>
              {w.busy ? 'Saving…' : payMethod === 'credit' ? 'Apply Credit' : 'Record Payment'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Return Modal */}
      <Modal open={showReturn} onClose={() => setShowReturn(false)} title="Return to Supplier (PRET)" width={680}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <p style={{ fontSize: 12, color: '#6B7280' }}>
            Plan §Purchase Returns: select items to return. Payable is reduced first; any surplus becomes a refund.
          </p>
          <div style={{ border: '1px solid #E5E9EE', borderRadius: 8, overflow: 'hidden' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '0.3fr 2fr 0.8fr 1fr 1fr 1fr', gap: 10, padding: '10px 12px', background: '#F2F7FA', borderBottom: '1px solid #E5E9EE' }}>
              {['', 'PRODUCT', 'QTY', 'UNIT PRICE', 'ADDED COSTS REFUNDED', 'LINE TOTAL'].map(h => (
                <span key={h} className="text-overline" style={{ fontSize: 10 }}>{h}</span>
              ))}
            </div>
            {purchase.lines.map(l => {
              const r = returnLines[l.id] || { include: false, quantity: l.quantity, unitPrice: l.unitPrice };
              return (
                <div key={l.id} style={{ display: 'grid', gridTemplateColumns: '0.3fr 2fr 0.8fr 1fr 1fr 1fr', gap: 10, padding: '10px 12px', borderBottom: '1px solid #E5E9EE', alignItems: 'center' }}>
                  <input type="checkbox" checked={r.include} disabled={w.busy} data-purchase-return-line={l.id}
                    onChange={e => setReturnLines({ ...returnLines, [l.id]: { ...r, include: e.target.checked } })} />
                  <span style={{ fontSize: 12, color: '#0F0F10' }}>{getProductName(l.productId)}</span>
                  <input type="number" value={r.quantity} min={0} max={l.quantity} disabled={w.busy} data-purchase-return-qty={l.id}
                    onChange={e => setReturnLines({ ...returnLines, [l.id]: { ...r, quantity: parseFloat(e.target.value) || 0 } })}
                    className="font-mono" style={{ padding: '4px 8px', fontSize: 12, background: 'transparent', border: '1px solid #D5D9DE', borderRadius: 4, color: '#0F0F10' }} />
                  <input type="number" step="0.01" value={r.unitPrice} disabled={w.busy} data-purchase-return-price={l.id}
                    onChange={e => setReturnLines({ ...returnLines, [l.id]: { ...r, unitPrice: parseFloat(e.target.value) || 0 } })}
                    className="font-mono" style={{ padding: '4px 8px', fontSize: 12, background: 'transparent', border: '1px solid #D5D9DE', borderRadius: 4, color: '#0F0F10' }} />
                  {/* v0.8.101 — was der Lieferant für aktivierte Zusatzkosten (Reparatur, Polieren, Werkstattgold) zusätzlich erstattet; der Rest des Buchwerts wird als Verlust gebucht. */}
                  <input type="number" step="0.001" min={0} value={r.addedCostRefund ?? 0} disabled={w.busy} data-purchase-return-added={l.id}
                    onChange={e => setReturnLines({ ...returnLines, [l.id]: { ...r, addedCostRefund: Math.max(0, parseFloat(e.target.value) || 0) } })}
                    className="font-mono" style={{ padding: '4px 8px', fontSize: 12, background: 'transparent', border: '1px solid #D5D9DE', borderRadius: 4, color: '#0F0F10' }} />
                  <span className="font-mono" style={{ fontSize: 12, color: '#0F0F10' }}><Bhd v={r.quantity * r.unitPrice + (r.addedCostRefund ?? 0)}/></span>
                </div>
              );
            })}
          </div>

          <div>
            <p style={{ fontSize: 11, color: '#6B7280', marginBottom: 8 }} data-purchase-return-added-hint>
              The unit price is what the supplier credits for the item (at most the purchase price). If the item carries added costs (repair, polishing, workshop gold),
              enter what the supplier refunds for them under “Added costs refunded” — the part of the book value that is not refunded is booked as a loss, nothing stays as stock value.
              That refund is booked without VAT, exactly like the added costs themselves (they carry no input VAT); a supplier credit holds the total of both.
            </p>
            <span className="text-overline" style={{ marginBottom: 6, display: 'block' }}>REFUND METHOD (if paid)</span>
            <div className="flex gap-2" style={{ marginTop: 6 }}>
              {(['cash', 'bank', 'benefit', 'credit'] as const).map(m => {
                const active = returnMethod === m;
                return (
                  <button key={m} onClick={() => setReturnMethod(m)} className="cursor-pointer rounded"
                    disabled={w.busy} data-purchase-return-method={m}
                    style={{ padding: '7px 14px', fontSize: 12,
                      border: `1px solid ${active ? '#0F0F10' : '#D5D9DE'}`,
                      color: active ? '#0F0F10' : '#6B7280',
                      background: active ? 'rgba(15,15,16,0.06)' : 'transparent',
                    }}>{m === 'cash' ? 'Cash' : m === 'bank' ? 'Bank' : m === 'benefit' ? 'Benefit' : 'Supplier Credit'}</button>
                );
              })}
            </div>
          </div>

          <Input label="NOTES" placeholder="e.g. damaged goods" value={returnNotes} onChange={e => setReturnNotes(e.target.value)} disabled={w.busy} data-purchase-return-notes />

          <div className="flex justify-between" style={{ paddingTop: 12, borderTop: '1px solid #E5E9EE' }}>
            <span style={{ fontSize: 14, color: '#6B7280' }}>Return Total</span>
            <span className="font-mono" style={{ fontSize: 16, color: '#DC2626' }}><Bhd v={returnTotal}/> BHD</span>
          </div>
          {returnAddedTotal > 0 && (
            <div className="flex justify-between" style={{ marginTop: -8 }} data-purchase-return-added-total>
              <span style={{ fontSize: 12, color: '#6B7280' }}>+ Added costs refunded (not part of the purchase) · total refund <Bhd v={returnTotal + returnAddedTotal}/></span>
              <span className="font-mono" style={{ fontSize: 13, color: '#0F0F10' }}><Bhd v={returnAddedTotal}/> BHD</span>
            </div>
          )}

          <WriteError text={retFehler} />
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setShowReturn(false)} disabled={w.busy}>Cancel</Button>
            <Button variant="primary" onClick={() => void handleCreateReturn()} disabled={w.busy || returnTotal <= 0} data-purchase-return-confirm>
              {w.busy ? 'Saving…' : 'Confirm Return'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Cancel Confirm */}
      <Modal open={confirmCancel} onClose={() => setConfirmCancel(false)} title="Cancel Purchase" width={400}>
        <p style={{ fontSize: 14, color: '#4B5563', marginBottom: 20 }}>
          Cancel purchase <strong style={{ color: '#0F0F10' }}>{purchase.purchaseNumber}</strong>?
          Payable will be cleared. This cannot be undone.
          {linkedReturns.some(r => r.status !== 'CANCELLED') && (
            <span style={{ display: 'block', marginTop: 8, fontSize: 12, color: '#7A6B4F' }}>
              Its supplier return will be cancelled as well.
            </span>
          )}
        </p>
        <WriteError text={cancelFehler} />
        <div className="flex justify-end gap-3">
          <Button variant="ghost" onClick={() => setConfirmCancel(false)} disabled={w.busy}>Cancel</Button>
          <Button variant="danger" onClick={() => void handleCancelPurchase()} disabled={w.busy} data-purchase-cancel-confirm>
            {w.busy ? 'Cancelling…' : 'Confirm Cancel'}
          </Button>
        </div>
      </Modal>

      {/* v0.8.101 — „Cancel return": eine gebuchte Lieferantenrückgabe zurücknehmen; der Einkauf bleibt. Zwei Arten: Erfassungsfehler
          (nichts erstattet — die falsche Buchung wird korrigiert, keine Zahlung) oder echte Rückgabe rückgängig (Geld nur mit
          nachgewiesener Rückzahlung: Bestätigung + Beleg; sonst nennt das Nein den offenen Betrag). */}
      <Modal open={!!cancelRet} onClose={() => setCancelRet(null)} title="Cancel Supplier Return" width={480}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-purchase-return-cancel-dialog>
          <p style={{ fontSize: 13, color: '#4B5563' }}>
            Cancel <strong style={{ color: '#0F0F10' }}>{cancelRet?.number}</strong>? The returned items come back into stock at the book value they left with,
            a loss booked with the return is reversed, partner shares are set back and the purchase amounts are restored. The return stays visible as cancelled.
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span className="text-overline">WHAT HAPPENED?</span>
            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, color: '#0F0F10' }}>
              <input type="radio" name="cancel-return-kind" checked={cancelRetArt === 'entry_error'} onChange={() => setCancelRetArt('entry_error')} disabled={w.busy}
                data-purchase-return-cancel-kind="entry_error" style={{ marginTop: 3 }} />
              <span><strong>Entry error</strong> — this return was recorded by mistake; the supplier took nothing back and refunded nothing.
                {cancelRet && cancelRet.geld > 0 ? ' The booked refund is corrected — no money is paid.' : ''}</span>
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, color: '#0F0F10' }}>
              <input type="radio" name="cancel-return-kind" checked={cancelRetArt === 'reversed'} onChange={() => setCancelRetArt('reversed')} disabled={w.busy}
                data-purchase-return-cancel-kind="reversed" style={{ marginTop: 3 }} />
              <span><strong>Return undone</strong> — the return really happened and the item is back with us.</span>
            </label>
          </div>
          {cancelRet && cancelRet.geld > 0 && cancelRetArt === 'reversed' && (
            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, color: '#0F0F10' }}>
              <input type="checkbox" checked={cancelRetRepaid} onChange={e => setCancelRetRepaid(e.target.checked)} disabled={w.busy} data-purchase-return-cancel-repaid style={{ marginTop: 3 }} />
              <span>The supplier paid <strong><Bhd v={cancelRet.geld}/> BHD</strong> back by {cancelRet.weg} with this return. I have repaid this amount to the supplier{' '}
                (it is booked as a separate repayment today; the original refund stays).</span>
            </label>
          )}
          {cancelRet && cancelRet.geld > 0 && cancelRetArt === 'reversed' && cancelRetRepaid && (
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: '#0F0F10' }}>
              <span>Repaid by</span>
              <select value={cancelRetWeg} onChange={e => setCancelRetWeg(e.target.value as 'cash' | 'bank' | 'benefit')} disabled={w.busy}
                data-purchase-return-cancel-method style={{ padding: '4px 6px', fontSize: 13, border: '1px solid #D5D9DE', borderRadius: 4 }}>
                <option value="cash">Cash</option><option value="bank">Bank</option><option value="benefit">Benefit</option>
              </select>
            </label>
          )}
          {cancelRet && cancelRet.geld > 0 && cancelRetArt === 'reversed' && (
            <Input required label="REPAYMENT REFERENCE" value={cancelRetBeleg} onChange={e => setCancelRetBeleg(e.target.value)} disabled={w.busy}
              data-purchase-return-cancel-ref placeholder="e.g. bank transfer reference or receipt number" />
          )}
          {cancelRet && cancelRet.guthaben > 0 && (
            <p style={{ fontSize: 12, color: '#6B7280' }}>The supplier credit from this return (<Bhd v={cancelRet.guthaben}/> BHD) is removed — only possible while it is unused.</p>
          )}
          <Input required label="REASON" value={cancelRetGrund} onChange={e => setCancelRetGrund(e.target.value)} disabled={w.busy} data-purchase-return-cancel-reason
            placeholder="e.g. supplier sent the watch back" />
          <WriteError text={cancelRetFehler} />
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setCancelRet(null)} disabled={w.busy}>Close</Button>
            <Button variant="danger" onClick={() => void handleCancelReturn()} disabled={w.busy || !cancelRetGrund.trim() || !cancelRetArt} data-purchase-return-cancel-confirm>
              {w.busy ? 'Cancelling…' : 'Cancel Return'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* D14 — eine falsch erfasste Zahlung stornieren (die Zeile bleibt, ihre Buchung wird heute gegengebucht). */}
      <Modal open={!!voidPay} onClose={() => setVoidPay(null)} title="Void Payment" width={440}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <p style={{ fontSize: 13, color: '#4B5563' }}>
            Void <strong style={{ color: '#0F0F10' }}>{voidPay?.label}</strong>? The payment stays visible as voided, its booking is reversed today,
            and a supplier credit it used is given back. Record the correct payment afterwards.
          </p>
          <Input required label="REASON" value={voidReason} onChange={e => setVoidReason(e.target.value)} disabled={w.busy} data-purchase-void-reason
            placeholder="e.g. amount entered wrongly" />
          <WriteError text={voidFehler} />
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setVoidPay(null)} disabled={w.busy}>Cancel</Button>
            <Button variant="danger" onClick={() => void handleVoidPayment()} disabled={w.busy || !voidReason.trim()} data-purchase-void-confirm>
              {w.busy ? 'Voiding…' : 'Void Payment'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* v0.8.94 — das Datum einer erfassten Zahlung berichtigen: dieselbe Zahlung (Betrag, Weg, Beleg), der richtige
          Tag; die Buchung wird heute gegengebucht und am richtigen Tag neu gebucht. Gesperrt in eingereichten oder
          VAT-bezahlten Quartalen, vor dem Eröffnungsstichtag, vor dem Einkauf und in der Zukunft. */}
      <Modal open={!!datePay} onClose={() => setDatePay(null)} title="Edit Payment Date" width={440}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <p style={{ fontSize: 13, color: '#4B5563' }}>
            Correct the date of <strong style={{ color: '#0F0F10' }}>{datePay?.label}</strong>. Amount, method and reference stay;
            the booking is moved to the correct day (reversed today, booked again on that day). The correction is logged.
          </p>
          <Input label="CORRECT PAYMENT DATE" type="date" value={newPayDate} max={latestBusinessDate()}
            min={purchase.purchaseDate ? String(purchase.purchaseDate).slice(0, 10) : undefined}
            onChange={e => setNewPayDate(e.target.value)} disabled={w.busy} data-purchase-payment-date-input />
          <Input required label="REASON" value={dateReason} onChange={e => setDateReason(e.target.value)} disabled={w.busy}
            placeholder="e.g. wrong day entered" data-purchase-payment-date-reason />
          <WriteError text={dateFehler} />
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setDatePay(null)} disabled={w.busy}>Cancel</Button>
            <Button variant="primary" onClick={() => void handlePaymentDate()} data-purchase-payment-date-confirm
              disabled={w.busy || !dateReason.trim() || !newPayDate || newPayDate === datePay?.paidAt}>
              {w.busy ? 'Saving…' : 'Save Date'}
            </Button>
          </div>
        </div>
      </Modal>

      <OwnershipChangeModal mode={own?.mode ?? null} target={own?.target ?? null} partners={partners} onClose={() => setOwn(null)} />

      <HistoryDrawer
        open={showHistory}
        onClose={() => setShowHistory(false)}
        entityType="purchases"
        entityId={purchase.id}
        title={`History · ${purchase.purchaseNumber}`}
      />
    </div>
  );
}
