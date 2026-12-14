import { create } from 'zustand';
// CENTRAL-C3A — der durable Nummerngeber. `getNextNumber` rechnete ueber den Bestand und gab
// die Nummer einer geloeschten Zeile erneut aus.
import { ensureLegacySequence, legacySpec } from '@/core/db/legacy-sequences';
import type { SqlDb } from '@/core/sync/apply-change';
import { v4 as uuid } from 'uuid';
import type { Consignment, ConsignmentStatus, TaxScheme } from '@/core/models/types';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId, getNextDocumentNumber } from '@/core/db/helpers';
import { eventBus } from '@/core/events/event-bus';
import { trackInsert, trackUpdate, trackDelete } from '@/core/sync/track';
import { trackProductRow } from '@/core/lots/lot-queries';
import { consignorMirrorNote } from '@/core/masterdata/masterdata-rules';
import { postConsignmentPayout, hasLedgerEntries, reverseConsignmentPayouts } from '@/core/ledger/posting';
import { ledgerPostOrLog } from '@/core/ledger/posting';
// CENTRAL-UI-PARITY R6F — Rückgabe nach dem Verkauf und Verkaufsstorno wohnen in EINER Hausfolge
// (dieselbe für PC2); der Store ist nur noch der Anschluss, in der Klammer des Hauses.
import { atomar } from '@/core/payables/payables-house';
import {
  cancelConsignmentSaleInHouse, localConsignmentActor, returnConsignmentAfterSaleInHouse,
} from '@/core/consignment/consignment-reversal-house';
import { useSupplierStore } from './supplierStore';
import { usePurchaseStore } from './purchaseStore';
import { computeConsignmentSale } from '@/core/consignment/economics';
// CONSIGNMENT-INTEGRITY F7 — nur dieser Verkauf darf Kommissionsware auf eine Rechnung setzen.
import { withConsignmentSalePermit } from '@/core/consignment/consignment-sale-link';
// CONSIGNMENT MULTI-SALE (D5) — die Rechnung samt Zahlungen über DENSELBEN Weg wie „Save Invoice" (Mehrfachzahlung,
// Kartenmarke und -gebühr, Zahlungstag, Nummernkreis) — keine zweite Zahlungslogik.
import { createInvoiceInHouse, type InvoiceCreateLine, type InvoiceCreatePayment } from '@/core/invoices/invoice-create-house';
import { consignmentLineAmounts, consignmentVatShortfall, consignorLotCost, consignorPurchaseAmount } from '@/core/invoices/mixed-invoice';
import { consignorSidesFor } from '@/core/consignment/consignor-side';
import { payoutModelLock, buildPayoutPatch, PayoutPatchError, PAYOUT_EDITABLE_SQL, type PayoutInput } from '@/core/consignment/payout-edit';
// CENTRAL-UI-PARITY — auf einem Rechner ohne Datenbank holt derselbe Aufruf den Stand vom Primary.
import { hydrateFromPrimary } from '@/core/data/primary-source';
// CENTRAL-UI-PARITY R1 — der Ausweis der Leseanfrage reist als Parameter, nicht als globaler
// Zustand: am Primary aus der eigenen Sitzung, aus der Ferne aus dem geprueften Absender.
import { localReadContext, type BusinessReadContext } from '@/core/data/read-context';

// ZIEL.md §3a — Posting-Service ist der einzige Schreibpfad für Finanzbuchungen.
function safePost(label: string, fn: () => void): void {
  ledgerPostOrLog(label, fn);   // RELEASE B — in einer Transaktion weiterreichen
}

// Plan 2026-05 §Consignment: Consignor lebt in customers (für Customer-Facing-Use),
// die Auszahlung läuft aber als Purchase die einen Supplier braucht. Mapping per
// (Name + Phone). Beim ersten Verkauf wird der Supplier-Mirror angelegt — gleiche
// Person, zwei Rollen (Customer + Supplier mit gleichem Namen).
//
// Direkter SQL-Lookup (statt Store-State) damit der Helper unabhängig von
// loadCustomers/loadSuppliers-Reihenfolge oder HMR-Modul-Duplikaten funktioniert.
/** Ein fachliches Nein beim Zuordnen des Kommittenten zu seiner Lieferanten-Rolle. */
export class ConsignorSupplierError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; this.name = 'ConsignorSupplierError'; }
}

export function findOrCreateSupplierForConsignor(consignorCustomerId: string): string {
  const custRows = query(
    `SELECT first_name, last_name, phone, email, branch_id FROM customers WHERE id = ?`,
    [consignorCustomerId]
  );
  if (custRows.length === 0) {
    throw new Error(`Consignor customer ${consignorCustomerId} not found — cannot resolve supplier`);
  }
  const c = custRows[0];
  const fullName = `${(c.first_name as string) || ''} ${(c.last_name as string) || ''}`.trim();
  const phone = ((c.phone as string) || '').trim();
  // CUSTOMER-SUPPLIER-ROLE-LINK V2 — Kommittent und Lieferanten-Rolle gehören in DIESE Filiale. Sonst
  // entsteht weder ein Lieferant noch eine Verbindlichkeit (der Verkauf bricht als Ganzes ab).
  const branchId = currentBranchId();
  if (String(c.branch_id ?? '') !== branchId) {
    throw new ConsignorSupplierError('CONSIGNOR_BRANCH_MISMATCH',
      'the consignor belongs to another branch — no supplier role and no payout are booked here');
  }

  // 1) Die ausdrückliche Lieferanten-Rolle dieses Kunden hat IMMER Vorrang.
  const rolle = query(`SELECT id FROM suppliers WHERE branch_id = ? AND linked_customer_id = ? LIMIT 1`, [branchId, consignorCustomerId]);
  if (rolle.length > 0) return rolle[0].id as string;

  // 2) Der bisherige Kommissions-Spiegel — erkennbar an seiner Notiz mit GENAU dieser Kunden-Kennung.
  //    Unter unverknüpften Lieferanten; mehr als einer ist mehrdeutig → fail-closed.
  const eindeutig = (rows: Array<Record<string, unknown>>, was: string): string | null => {
    if (rows.length === 1) return rows[0].id as string;
    if (rows.length > 1) {
      throw new ConsignorSupplierError('CONSIGNOR_SUPPLIER_AMBIGUOUS',
        `${rows.length} unlinked suppliers match this consignor by ${was} — link the right one to the customer first`);
    }
    return null;
  };
  const spiegel = eindeutig(query(
    `SELECT id FROM suppliers WHERE branch_id = ? AND linked_customer_id IS NULL AND notes LIKE ? ESCAPE '\\'`,
    [branchId, '%' + consignorMirrorNote(consignorCustomerId).replace(/[\\%_]/g, (m) => '\\' + m) + '%'],
  ), 'their mirror note');
  if (spiegel) return spiegel;

  // 3) Die bestehende Identitätsregel — Telefon zuerst, Name nur hilfsweise — aber nur, wenn GENAU EIN
  //    unverknüpfter Lieferant passt. Ein Namens-Treffer mit einer ANDEREN Telefonnummer ist eine andere
  //    Person und kein Treffer. Keine Ähnlichkeitssuche.
  if (phone) {
    const byPhone = eindeutig(query(
      `SELECT id FROM suppliers WHERE branch_id = ? AND linked_customer_id IS NULL AND REPLACE(TRIM(phone), ' ', '') = ?`,
      [branchId, phone.replace(/\s+/g, '')],
    ), 'phone');
    if (byPhone) return byPhone;
  }
  if (fullName) {
    const byName = eindeutig(query(
      `SELECT id FROM suppliers WHERE branch_id = ? AND linked_customer_id IS NULL AND LOWER(TRIM(name)) = ?
          AND (? = '' OR phone IS NULL OR TRIM(phone) = '')`,
      [branchId, fullName.toLowerCase(), phone],
    ), 'name');
    if (byName) return byName;
  }

  // Kein Match → neuen Supplier anlegen via SupplierStore (postet nichts ins Ledger,
  // nur Domain-Insert + branch_id-Handling).
  const created = useSupplierStore.getState().createSupplier({
    name: fullName || 'Unnamed Consignor',
    phone: (c.phone as string) || undefined,
    email: (c.email as string) || undefined,
    notes: consignorMirrorNote(consignorCustomerId),
  }, { linkedCustomerId: consignorCustomerId });
  return created.id;
}

// Neuer Sold-Flow (2026-05): Sold → Auto-Invoice (Käufer) + Auto-Purchase
// (Consignor) + optionale Consignor-Loss-Expense bei Sale unter Agreed Price
// (nur Model 2). Ersetzt markSold/markPaidOut Kombi — Bezahlung läuft jetzt
// über die normalen Invoice-Payment + Purchase-Payment + Expense-Payment-Pfade.
export interface RecordSaleParams {
  salePrice: number;
  buyerId: string;                     // jetzt PFLICHT — Invoice braucht Customer
  saleDate?: string;                   // YYYY-MM-DD, default heute
  notes?: string;
  acknowledgeShortfall?: boolean;      // Model 2 + sub-agreed → Bestätigung Pflicht
  specialMark?: boolean;               // 2026-05-16 — Number-Type fuer erzeugte Invoice
}

export interface RecordSaleResult {
  invoiceId: string;
  purchaseId: string;
  expenseId?: string;                  // nur wenn Consignor-Loss erzeugt wurde
  consignorLossAmount: number;         // 0 wenn kein Verlust
  consignorPayout: number;
  ourCommission: number;
}

/** CONSIGNMENT MULTI-SALE — ein Artikel des Verkaufs: welche Kommission, zu welchem Preis, ggf. die Bestätigung der Unterdeckung. */
export interface RecordSalesItem {
  consignmentId: string;
  salePrice: number;
  acknowledgeShortfall?: boolean;
  /** CONSIGNMENT-SALE-TAX — die Steuerart der Rechnungszeile; fehlt = die des Artikels (sonst MARGIN). */
  taxScheme?: TaxScheme;
  /** CONSIGNOR-PURCHASE-VAT — der Einkauf beim Einlieferer: ohne VAT (Privatperson, Vorgabe) oder VAT 10 % (er stellt eine
   *  Steuerrechnung). Die Auszahlung bleibt der Betrag inkl. VAT. Je Einlieferer EINE Wahl (ein Einkauf). */
  consignorTaxScheme?: 'ZERO' | 'VAT_10';
  /** MIXED-INVOICE E7 (Owner A) — Bestätigung des negativen LATAIF-Ergebnisses unter VAT 10 % (gemischte Rechnung, Record Sale, Handy). */
  acknowledgeVatShortfall?: boolean;
}

/**
 * CONSIGNMENT MULTI-SALE — EIN Verkauf an EINEN Käufer: eine Rechnung mit einer Zeile je Artikel, je Artikel ein
 * Einkauf beim Einlieferer (Verbindlichkeiten je Consignor getrennt), Zahlungen wie bei „Save Invoice".
 */
export interface RecordSalesParams {
  items: RecordSalesItem[];
  buyerId: string;
  saleDate?: string;                   // YYYY-MM-DD, default heute — zugleich das Rechnungsdatum (D1)
  notes?: string;
  specialMark?: boolean;
  payments?: InvoiceCreatePayment[];
  /**
   * MIXED-INVOICE P3 — die gemischte Rechnung (Maske „Direct Sale", nur ADMIN/MANAGER, geprüft im Haus): die eigenen
   * Zeilen stehen auf DERSELBEN Rechnung vor den Kommissionszeilen, die Notiz ist die der Rechnung, der Mitarbeiter
   * gilt; E7 wird je Kommissionszeile verlangt. Ohne dieses Feld bleibt „Record Sale" genau wie bisher.
   */
  mixed?: { ownLines: InvoiceCreateLine[]; staffId?: string };
}

export interface RecordSalesResult {
  invoiceId: string;
  items: Array<RecordSaleResult & { consignmentId: string }>;
  paymentIds: string[];
}

interface ConsignmentStore {
  consignments: Consignment[];
  loading: boolean;
  loadConsignments: () => void;
  getConsignment: (id: string) => Consignment | undefined;
  createConsignment: (data: Partial<Consignment> & { productData?: Record<string, unknown> }) => Consignment;
  updateConsignment: (id: string, data: Partial<Consignment>) => void;
  /** Das Payout-Modell eines bestehenden Consignments aendern — wirft, wenn bereits etwas gebucht ist. */
  updateConsignmentPayoutModel: (id: string, input: PayoutInput) => void;
  // Legacy single-step Sold (DEPRECATED — wird durch recordSale ersetzt).
  // Bleibt vorerst funktional, damit alte UIs nicht brechen. Entfernen sobald
  // alle Call-Sites migriert sind.
  markSold: (id: string, salePrice: number, buyerId?: string, saleMethod?: 'cash' | 'bank') => void;
  // Neuer atomic Sold-Flow: Auto-Invoice + Auto-Purchase + optional Consignor-Loss.
  recordSale: (id: string, params: RecordSaleParams) => RecordSaleResult;
  // CONSIGNMENT MULTI-SALE — derselbe Flow für einen oder mehrere Artikel auf EINER Rechnung, samt Zahlungen.
  recordSales: (params: RecordSalesParams) => RecordSalesResult;
  // Vollständige Sale-Stornierung (Plan 2026-05): reverst Invoice + Auto-Purchase
  // + Loss-Expense (alle 3 Records die recordSale erzeugt) und setzt das
  // Consignment zurück auf 'active'. Für „Verkauf war ein Fehler"-Fälle wie
  // Buyer == Consignor.
  cancelSale: (id: string) => void;
  markPaidOut: (id: string, method: string, reference?: string) => void;
  // Plan §8 #2 — Partial Payouts. Akkumuliert bis payoutAmount erreicht ist.
  recordPartialPayout: (id: string, amount: number, method: string, reference?: string) => void;
  markReturned: (id: string) => void;
  // Plan §Commission §13: Return nach Verkauf (Endkunde bringt zurück).
  // Option A: RETURN_TO_OWNER (Ware verlässt System), Option B: KEEP_AS_OWN (wird eigene Ware).
  markReturnedAfterSale: (id: string, disposition: 'RETURN_TO_OWNER' | 'KEEP_AS_OWN') => void;
  deleteConsignment: (id: string) => void;
}

// CENTRAL-C3E — auch der Lesebefehl der Bruecke bildet eine Zeile auf einen Consignment ab. Er
// tut es mit DIESER Funktion statt mit einer zweiten: die Sperre des Auszahlungsmodells wird gegen
// dieselbe Form gefragt, die auch der Store benutzt.
export function rowToConsignment(row: Record<string, unknown>): Consignment {
  return {
    // R4C — die Fassung reist mit.
    revision: row.revision === undefined || row.revision === null ? undefined : Number(row.revision),
    id: row.id as string,
    consignmentNumber: row.consignment_number as string,
    consignorId: row.consignor_id as string,
    productId: row.product_id as string,
    agreedPrice: (row.agreed_price as number) || 0,
    minimumPrice: row.minimum_price as number | undefined,
    commissionType: (row.commission_type as 'percent' | 'fixed' | 'consignor_fixed' | 'cost_split' | undefined) || 'percent',
    commissionValue: row.commission_value as number | undefined,
    commissionRate: (row.commission_rate as number) || 15,
    commissionAmount: row.commission_amount as number | undefined,
    excessSplitPct: row.excess_split_pct as number | undefined,
    payoutAmount: row.payout_amount as number | undefined,
    payoutPaidAmount: (row.payout_paid_amount as number) || 0,
    payoutStatus: (row.payout_status as Consignment['payoutStatus']) || 'pending',
    payoutMethod: row.payout_method as string | undefined,
    saleMethod: (row.sale_method as 'cash' | 'bank' | null) ?? null,
    payoutDate: row.payout_date as string | undefined,
    payoutReference: row.payout_reference as string | undefined,
    status: (row.status as ConsignmentStatus) || 'active',
    agreementDate: row.agreement_date as string,
    expiryDate: row.expiry_date as string | undefined,
    salePrice: row.sale_price as number | undefined,
    buyerId: row.buyer_id as string | undefined,
    invoiceId: row.invoice_id as string | undefined,
    notes: row.notes as string | undefined,
    staffId: (row.staff_id as string) || undefined,
    // P5 (E12) — Gruppe; eine Altzeile (NULL) ist eine Gruppe aus einem Stück.
    groupId: (row.group_id as string) || undefined,
    groupSeq: row.group_seq === undefined || row.group_seq === null ? undefined : Number(row.group_seq),
    groupQuantity: row.group_quantity === undefined || row.group_quantity === null ? undefined : Number(row.group_quantity),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    createdBy: row.created_by as string | undefined,
  };
}

export const useConsignmentStore = create<ConsignmentStore>((set, get) => ({
  consignments: [],
  // Teststandard Regel 2: true bis zur ersten Ladung — die Detailseite zeigt „Loading…" statt kurz „not found".
  loading: true,

  loadConsignments: () => {
    if (hydrateFromPrimary('store.consignments.get', (d) => set({ ...(d as object), loading: false } as never))) return;
    try {
      set({ ...loadConsignmentsFor(localReadContext()), loading: false });
    } catch { set({ consignments: [], loading: false }); }
  },

  getConsignment: (id) => get().consignments.find(c => c.id === id),

  createConsignment: (data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const id = uuid();
    let branchId: string, userId: string;
    try { branchId = currentBranchId(); userId = currentUserId(); }
    catch { branchId = 'branch-main'; userId = 'user-owner'; }

    // CENTRAL-C3A — die Nummer kommt aus dem durablen Zaehler, nicht aus dem Bestand: ein
    // geloeschter Datensatz darf seine Nummer nicht wieder freigeben.
    ensureLegacySequence(db as unknown as SqlDb, legacySpec('CON'), new Date().toISOString(), new Date().getFullYear());
    const consignmentNumber = getNextDocumentNumber('CON');

    // Update product status to consignment
    if (data.productId) {
      // Plan §Commission §4: source_type = CONSIGNMENT beim Intake
      db.run(`UPDATE products SET stock_status = 'consignment', source_type = 'CONSIGNMENT', updated_at = ? WHERE id = ?`, [now, data.productId]);

      // 2026-05-16 — Erwarteten Cost beim Intake setzen, damit die Product-Detail-
      // Seite nicht "Cost: 0 BHD" zeigt solange noch kein Auto-Purchase existiert.
      // Formel:
      //   - percent  → agreedPrice * (1 - rate/100)   (Anteil der dem Consignor zusteht)
      //   - consignor_fixed (= Agreed+Excess) → agreedPrice (Garantie an den Consignor)
      // Wird nur gesetzt wenn aktuell 0 (placeholder), damit echte Cost-Daten
      // (z.B. nach echtem Sale via recordSale) nicht ueberschrieben werden.
      const agreed = Number(data.agreedPrice) || 0;
      const rate = Number(data.commissionRate ?? 15);
      const ctype = (data.commissionType || 'percent') as string;
      // v0.7.10 — cost_split: expected cost = consignor's cost floor (= agreedPrice),
      // analog zu consignor_fixed. Excess wird ggf. spaeter beim Sale gesplittet,
      // aendert aber nicht den Erwartungswert beim Intake.
      const expectedCost = (ctype === 'consignor_fixed' || ctype === 'cost_split')
        ? agreed
        : Math.max(0, agreed * (1 - rate / 100));
      if (expectedCost > 0) {
        db.run(
          `UPDATE products SET purchase_price = ? WHERE id = ? AND COALESCE(purchase_price, 0) = 0`,
          [expectedCost, data.productId]
        );
      }
      // LAN-Sync (Bug-1-Fix): EIN finaler Product-Full-Row-Snapshot NACH allen Intake-
      // Mutationen (stock_status, source_type, purchase_price/Expected-Cost). Zuvor lief
      // trackProductRow VOR dem purchase_price-Update → der Expected-Cost-Platzhalter
      // wurde nie nach Geraet B repliziert (solange kein weiteres Product-Event folgte).
      trackProductRow(data.productId);
    }

    db.run(
      `INSERT INTO consignments (id, branch_id, consignment_number, consignor_id, product_id,
        agreed_price, minimum_price, commission_rate, commission_type, commission_value,
        excess_split_pct,
        status, agreement_date, expiry_date,
        notes, staff_id, created_at, updated_at, created_by,
        group_id, group_seq, group_quantity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, branchId, consignmentNumber, data.consignorId, data.productId,
       data.agreedPrice || 0, data.minimumPrice || null,
       data.commissionRate || 15,
       data.commissionType || 'percent',
       data.commissionValue ?? null,
       // Nur fuer cost_split persistieren; sonst NULL (kein Drift in der Semantik
       // bei anderen Modi).
       data.commissionType === 'cost_split' ? (data.excessSplitPct ?? 50) : null,
       data.agreementDate || now.split('T')[0], data.expiryDate || null,
       data.notes || null, data.staffId || null, now, now, userId,
       // P5 (E12) — nur ein Stück einer Gruppe trägt die Kennung; eine Einzelaufnahme bleibt NULL wie bisher.
       data.groupId || null,
       data.groupId ? (data.groupSeq ?? null) : null,
       data.groupId ? (data.groupQuantity ?? null) : null]
    );

    saveDatabase();
    trackInsert('consignments', id, { consignmentNumber, consignorId: data.consignorId });
    eventBus.emit('consignment.created', 'consignment', id, { consignorId: data.consignorId });
    get().loadConsignments();
    return get().getConsignment(id)!;
  },

  updateConsignment: (id, data) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const fields: string[] = [];
    const values: unknown[] = [];
    const map: Record<string, string> = {
      consignorId: 'consignor_id', agreedPrice: 'agreed_price', minimumPrice: 'minimum_price',
      commissionRate: 'commission_rate', commissionType: 'commission_type', commissionValue: 'commission_value',
      // Der Shop-Anteil gehoert zum Modell. Ohne diese Zuordnung liesse sich `cost_split` zwar
      // speichern, sein einziger Parameter aber nicht — der Datensatz truege dann den Anteil des
      // vorigen Modells weiter.
      excessSplitPct: 'excess_split_pct',
      expiryDate: 'expiry_date', notes: 'notes',
      status: 'status', salePrice: 'sale_price', commissionAmount: 'commission_amount',
      payoutAmount: 'payout_amount', payoutStatus: 'payout_status',
      payoutPaidAmount: 'payout_paid_amount',
      payoutMethod: 'payout_method', payoutDate: 'payout_date', payoutReference: 'payout_reference',
      saleMethod: 'sale_method',
      // Plan 2026-05 §Sold-Flow: Buyer + Invoice-Verlinkung muss persistieren,
      // sonst zeigt /consignment/:id keine Invoice und der Sold-Flow ist unvollständig.
      buyerId: 'buyer_id', invoiceId: 'invoice_id',
      staffId: 'staff_id',
    };
    for (const [k, v] of Object.entries(data)) {
      const col = map[k]; if (col) { fields.push(`${col} = ?`); values.push(v ?? null); }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = ?'); values.push(now); values.push(id);
    db.run(`UPDATE consignments SET ${fields.join(', ')} WHERE id = ?`, values);
    saveDatabase();
    trackUpdate('consignments', id, data);
    get().loadConsignments();
  },

  // Das Payout-Modell eines BESTEHENDEN Consignments aendern.
  //
  // Bewusst ein eigener Weg statt eines weiteren Feldes in `updateConsignment`: hier haengt eine
  // Bedingung dran, die kein anderer Aufrufer haben darf. Ist schon etwas gebucht, wird NICHT
  // geschrieben — und zwar hier, nicht erst in der Oberflaeche, damit die Sperre auch dann gilt,
  // wenn ein Bildschirm veraltet ist. Der Feldsatz kommt vollstaendig aus der SSOT, also wird
  // Modell und Parameter in EINEM Update geschrieben; ein Zwischenzustand existiert nicht.
  updateConsignmentPayoutModel: (id, input) => {
    const db = getDatabase();
    // 1. Die Erlaubnis wird gegen die DATENBANK gefragt, nicht gegen den Bildschirm und nicht
    //    gegen die geladene Liste — die kann aelter sein als die Datenbank (ein Sync-Pull schreibt
    //    zuerst und laedt die Stores erst danach nach).
    const rows = query(`SELECT * FROM consignments WHERE id = ?`, [id]);
    const fresh = rows.length > 0 ? rowToConsignment(rows[0]) : null;
    const lock = payoutModelLock(fresh);
    if (lock.locked) throw new PayoutPatchError(lock.reason ?? 'The payout model can no longer be changed.');

    // 2. Und dieselbe Bedingung steht IM Update. Damit gilt die Erlaubnis fuer denselben Zustand,
    //    auf den geschrieben wird: entsteht dazwischen doch eine Bindung, trifft das Update keine
    //    Zeile, statt eine bereits abgerechnete zu ueberschreiben.
    const patch = buildPayoutPatch(input);
    const now = new Date().toISOString();
    db.run(
      `UPDATE consignments
          SET commission_type = ?, commission_rate = ?, excess_split_pct = ?, updated_at = ?
        WHERE id = ? AND ${PAYOUT_EDITABLE_SQL}`,
      [patch.commissionType, patch.commissionRate, patch.excessSplitPct, now, id]
    );

    // 3. Und es wird nachgelesen, statt geglaubt: nur was wirklich in der Zeile steht, gilt als
    //    gespeichert — und nur dann werden Persistenz, Sync und Liste angefasst.
    const after = query(`SELECT commission_type, excess_split_pct FROM consignments WHERE id = ?`, [id]);
    const stored = after[0];
    if (!stored || stored.commission_type !== patch.commissionType
      || (stored.excess_split_pct ?? null) !== patch.excessSplitPct) {
      throw new PayoutPatchError(
        'The payout model was not changed — the consignment is no longer free (a sale or payout was recorded).'
      );
    }
    saveDatabase();
    trackUpdate('consignments', id, {
      commissionType: patch.commissionType,
      commissionRate: patch.commissionRate,
      excessSplitPct: patch.excessSplitPct,
    });
    get().loadConsignments();
  },

  markSold: (id, salePrice, buyerId, saleMethod) => {
    const con = get().getConsignment(id);
    if (!con) return;
    let payout: number;
    let commission: number;
    if (con.commissionType === 'consignor_fixed') {
      payout = con.commissionValue || 0;
      commission = salePrice - payout;
    } else if (con.commissionType === 'cost_split') {
      // v0.7.10 — wird vom neuen recordSale-Pfad bevorzugt verwendet, aber
      // markSold (Legacy) muss konsistent rechnen: Profit ueber Cost gemaess
      // shopPct splitten.
      const cost = con.agreedPrice || 0;
      const shopPct = con.excessSplitPct ?? 50;
      if (salePrice >= cost) {
        const profit = salePrice - cost;
        commission = profit * (shopPct / 100);
        payout = cost + profit * ((100 - shopPct) / 100);
      } else {
        payout = cost;
        commission = salePrice - cost; // negative = Verlust
      }
    } else if (con.commissionType === 'fixed') {
      commission = con.commissionValue || 0;
      payout = salePrice - commission;
    } else {
      commission = salePrice * (con.commissionRate / 100);
      payout = salePrice - commission;
    }
    // B2.2 G0 — Kommission und Artikel sind EIN Vorgang: beide Zeilen samt Changelog in EINER Transaktion (`atomar`,
    // innerhalb einer schon offenen Klammer ein Teil von ihr). Vorher schrieb jede für sich — scheiterte der Artikel,
    // blieb die Kommission „sold" mit einem Changelog-Eintrag stehen.
    try {
      atomar(() => {
        get().updateConsignment(id, {
          status: 'sold', salePrice, buyerId,
          commissionAmount: commission, payoutAmount: payout,
          saleMethod: saleMethod ?? null,
        });
        // Update product — quantity-aware.
        const db = getDatabase();
        db.run(
          `UPDATE products SET
             quantity = CASE WHEN COALESCE(quantity,1) > 1 THEN COALESCE(quantity,1) - 1 ELSE 0 END,
             stock_status = CASE WHEN COALESCE(quantity,1) > 1 THEN stock_status ELSE 'sold' END,
             updated_at = ? WHERE id = ?`,
          [new Date().toISOString(), con.productId]);
        trackProductRow(con.productId);   // LAN-Sync Phase 1b
      });
    } catch (e) {
      get().loadConsignments();   // die Liste zeigte sonst den zurückgenommenen Stand
      throw e;
    }
    saveDatabase();
    eventBus.emit('consignment.sold', 'consignment', id, { salePrice, commission, payout });
  },

  // ── Neuer Sold-Flow: Auto-Invoice + Auto-Purchase + (optional) Consignor-Loss-Expense.
  // Plan 2026-05: Eine Wahrheit pro Verpflichtung — Invoice = Käufer-AR,
  // Purchase = Consignor-AP, Expense = Loss-Tracking. Bezahlung läuft über
  // die normalen Zahlungspfade (Invoice-Payment, Purchase-Payment, Expense-Payment).
  // Der Einzelverkauf ist derselbe Weg mit EINEM Artikel (dieselbe Rechnung, derselbe Einkauf, dieselben Regeln).
  recordSale: (id, params) => {
    const r = get().recordSales({
      items: [{ consignmentId: id, salePrice: params.salePrice, acknowledgeShortfall: params.acknowledgeShortfall }],
      buyerId: params.buyerId,
      saleDate: params.saleDate,
      notes: params.notes,
      specialMark: params.specialMark,
    });
    const it = r.items[0];
    return {
      invoiceId: it.invoiceId, purchaseId: it.purchaseId, expenseId: it.expenseId,
      consignorLossAmount: it.consignorLossAmount, consignorPayout: it.consignorPayout, ourCommission: it.ourCommission,
    };
  },

  // CONSIGNMENT MULTI-SALE — EIN Verkauf an EINEN Käufer: eine Rechnung mit einer Zeile je Artikel, je Artikel
  // ein Einkauf beim Einlieferer, die Zahlungen wie bei „Save Invoice". Erst wird JEDER Artikel geprüft, dann
  // geschrieben — in der Klammer des Aufrufers (Haus: runOnPrimary / runRemoteCommand).
  recordSales: (params) => {
    if (!Array.isArray(params.items) || params.items.length === 0) throw new Error('Select at least one consignment to sell');
    if (!params.buyerId) throw new Error('Buyer is required (Invoice needs a customer)');
    const saleDate = params.saleDate || new Date().toISOString().split('T')[0];

    // ── Prüfen, für JEDEN Artikel, bevor irgendetwas geschrieben wird ──
    const seen = new Set<string>();
    const artikel = new Set<string>();
    const plan = params.items.map((item) => {
      const con = get().getConsignment(item.consignmentId);
      if (!con) throw new Error(`Consignment ${item.consignmentId} not found`);
      if (seen.has(con.id)) throw new Error(`Consignment ${con.consignmentNumber} is selected twice — each item is sold once`);
      seen.add(con.id);
      // Eine Rechnungszeile gehört über (Rechnung, Artikel) zu GENAU einer Kommission — derselbe Artikel zweimal
      // auf einer Rechnung wäre nicht mehr eindeutig zuzuordnen (Rückgabe, Storno).
      if (artikel.has(con.productId)) {
        throw new Error(`Consignment ${con.consignmentNumber}: the same item cannot be sold twice on one invoice`);
      }
      artikel.add(con.productId);
      if (con.status !== 'active') {
        throw new Error(`Consignment ${con.consignmentNumber} is ${con.status} — cannot record sale`);
      }
      if (!Number.isFinite(item.salePrice) || item.salePrice <= 0) {
        throw new Error(`Sale price must be positive (${con.consignmentNumber})`);
      }
      // Plan 2026-05: Buyer != Consignor. Wenn der Consignor seine eigene Ware
      // „kauft", ist das wirtschaftlich kein Verkauf, sondern eine Rückgabe —
      // die müsste über den Return-Flow laufen. Wir blocken hier strikt, sonst
      // entstehen sinnlose AR/AP-Posts gegen denselben Kontakt.
      if (params.buyerId === con.consignorId) {
        throw new Error(
          'Buyer cannot be the same as the consignor. ' +
          'If the consignor is taking the item back, use "Return" instead — ' +
          'no sale, no invoice, no purchase needed.'
        );
      }

      // Unsupported-Type-Guard bleibt (legacy 'fixed' o.ä. nie über recordSale).
      const ctype = con.commissionType || 'percent';
      if (ctype !== 'percent' && ctype !== 'consignor_fixed' && ctype !== 'cost_split') {
        throw new Error(`Unsupported commission type "${ctype}" — use percent / consignor_fixed / cost_split`);
      }

      // Payout/Loss/Commission — SSOT: computeConsignmentSale (core/consignment/economics.ts).
      // Dieselbe Funktion nutzen alle Anzeige-Vorschauen, damit Buchung == Vorschau.
      const econ = computeConsignmentSale(con, item.salePrice);
      // Verkauf unter dem Consignor-Floor (Kost bei cost_split / Agreed bei
      // consignor_fixed) muss explizit bestätigt werden — sonst Abbruch, damit
      // kein versehentlicher Consignor-Loss gebucht wird (Variante B). Je Artikel.
      if (econ.belowFloor && !item.acknowledgeShortfall) {
        throw new Error(
          `Sale ${item.salePrice} below consignor floor ${econ.floor} (${con.consignmentNumber}). Confirm shortfall (acknowledgeShortfall=true) — the consignor still gets the agreed payout (purchase), the difference is LATAIF's loss on the sale.`
        );
      }
      if (item.taxScheme !== undefined && !(['MARGIN', 'VAT_10', 'ZERO'] as string[]).includes(String(item.taxScheme))) {
        throw new Error(`Unknown tax scheme "${String(item.taxScheme)}" (${con.consignmentNumber})`);
      }
      if (item.consignorTaxScheme !== undefined && item.consignorTaxScheme !== 'ZERO' && item.consignorTaxScheme !== 'VAT_10') {
        throw new Error(`Unknown VAT for the consignor's purchase "${String(item.consignorTaxScheme)}" (${con.consignmentNumber})`);
      }
      return {
        con, salePrice: item.salePrice, econ, taxScheme: item.taxScheme, consignorTaxScheme: item.consignorTaxScheme ?? 'ZERO',
        acknowledgeVatShortfall: item.acknowledgeVatShortfall === true,
      };
    });
    // CONSIGNOR-JOINT-PURCHASE — je Einlieferer EIN Einkauf: also auch EINE Steuerwahl für seinen Einkauf.
    {
      const wahl = new Map<string, string>();
      for (const p of plan) {
        const w = wahl.get(p.con.consignorId);
        if (w !== undefined && w !== p.consignorTaxScheme) {
          throw new Error(`Consignment ${p.con.consignmentNumber}: one consignor gets one purchase — choose the same VAT for all his items`);
        }
        wahl.set(p.con.consignorId, p.consignorTaxScheme);
      }
    }

    const db = getDatabase();
    const lines: Parameters<typeof createInvoiceInHouse>[0]['lines'] = [];
    // 1. Je Artikel: Steuer der Rechnungszeile (ähnlich agentStore convertTransferToInvoice) und der Betrag des Einkaufs.
    const teile = plan.map(({ con, salePrice, econ, taxScheme, consignorTaxScheme, acknowledgeVatShortfall }) => {
      const prod = query(
        `SELECT id, tax_scheme, purchase_price, brand, name FROM products WHERE id = ?`,
        [con.productId]
      )[0];
      // CONSIGNMENT-SALE-TAX — die im Verkaufsdialog gewählte Steuerart; ohne Wahl die des Artikels (sonst MARGIN).
      const scheme = (taxScheme || (prod?.tax_scheme as TaxScheme | undefined) || 'MARGIN') as TaxScheme;
      // VAT-CONSISTENCY (v0.8.99) — die Margen-VAT rechnet mit dem Einstand, den der Einlieferer-Einkauf unten wirklich
      // aktiviert (Auszahlung bzw. Verkaufspreis bei Unterdeckung; mit Einkaufs-VAT netto) — nicht mehr mit dem bei der
      // Aufnahme geschätzten `products.purchase_price` (Prozent-Modell: Agreed × (1 − Satz), z. B. 800 statt 960).
      const purchasePrice = consignorLotCost(econ, salePrice, consignorTaxScheme);
      // MIXED-INVOICE P3 — dieselbe Rechnung der Zeile wie bisher, jetzt an EINER Stelle (auch die Maske rechnet damit).
      // v0.7.1 — NBR: MARGIN persistiert internalVat.
      const { rate, calc, persistedVat } = consignmentLineAmounts(salePrice, scheme, purchasePrice);
      // MIXED-INVOICE E7 (Owner-Entscheidung A) — für JEDEN Kommissionsverkauf (gemischte Rechnung, „Record Sale", Handy):
      // ein negatives LATAIF-Ergebnis unter VAT 10 % braucht die ausdrückliche Bestätigung je Zeile — sonst Abbruch, bevor
      // irgendetwas geschrieben ist. Die Rechnung selbst (Provision vom Brutto, VAT trägt LATAIF) bleibt unverändert.
      {
        const ergebnis = consignmentVatShortfall(econ, scheme, persistedVat);
        if (ergebnis !== null && !acknowledgeVatShortfall) {
          throw new Error(
            `${con.consignmentNumber}: with VAT 10 % the LATAIF result is ${ergebnis.toFixed(3)} BHD — the commission is taken from the price incl. VAT, the VAT is carried by LATAIF. Confirm the negative result on the line (acknowledgeVatShortfall=true).`
          );
        }
      }
      // v0.8.125 (Owner-Entscheidung Lösung A) — der Einkauf trägt IMMER die vereinbarte Auszahlung, auch unter dem Boden
      // (Agreed 350, verkauft 250 → Einkauf 350). Keine eigene Verlust-Ausgabe mehr: der Verlust ist der negative Rohertrag
      // der Zeile (Wareneinsatz 350 gegen 250). Vorher: Einkauf = Verkaufspreis + ConsignorLoss-Ausgabe.
      const purchaseAmount = consignorPurchaseAmount(econ, salePrice);
      return { con, salePrice, econ, scheme, rate, calc, persistedVat, purchasePrice, purchaseAmount, consignorTaxScheme };
    });

    // 2. Consignor-Purchase ZUERST anlegen — sonst hat das Consignment-Produkt beim Invoice-Insert noch keinen Stock-Lot,
    // und der FIFO-Auto-Pick in createDirectInvoice findet nichts. Reihenfolge: Purchase (= Lot entsteht) → Invoice
    // (= Lot wird konsumiert + Cost-Snapshot zieht lot.unit_cost).
    // CONSIGNOR-JOINT-PURCHASE — EIN Einkauf je Einlieferer und Verkauf, eine Zeile je Artikel; jede Zeile nennt ihre
    // Kommission (Rückgabe und Storno wirken je Zeile). Ein einzelner Artikel trägt die Kommission zusätzlich am Einkauf
    // (wie bisher). CONSIGNOR-PURCHASE-VAT — ohne VAT (Privatperson) oder VAT 10 % (Steuerrechnung des Einlieferers);
    // der Zeilenbetrag ist brutto (= die Auszahlung), die Vorsteuer wird daraus herausgerechnet.
    const gruppen = new Map<string, typeof teile>();
    for (const t of teile) gruppen.set(t.con.consignorId, [...(gruppen.get(t.con.consignorId) ?? []), t]);
    const einkaufJe = new Map<string, { purchaseId: string; supplierId: string }>();
    for (const [consignorId, gruppe] of gruppen) {
      // Find-or-Create Supplier für den Consignor (1 Person, 2 Rollen)
      const consignorSupplierId = findOrCreateSupplierForConsignor(consignorId);
      const vat = gruppe[0].consignorTaxScheme;
      const purchase = usePurchaseStore.getState().createPurchase({
        supplierId: consignorSupplierId,
        purchaseDate: saleDate,
        notes: `Consignor payout · ${gruppe.map((t) => t.con.consignmentNumber).join(', ')}${params.notes ? ' · ' + params.notes : ''}`,
        // PURCHASE-EDIT B6 — die Kommission als Spalte (nur beim Einkauf GENAU einer Kommission).
        sourceConsignmentId: gruppe.length === 1 ? gruppe[0].con.id : undefined,
        lines: gruppe.map((t) => ({
          productId: t.con.productId,
          quantity: 1,
          unitPrice: t.purchaseAmount,
          taxScheme: vat,
          vatRate: vat === 'VAT_10' ? 10 : 0,
          sourceConsignmentId: t.con.id,
        })),
      });
      for (const t of gruppe) {
        einkaufJe.set(t.con.id, { purchaseId: purchase.id, supplierId: consignorSupplierId });
        // 2b. Cost-Snapshot auf das Produkt selbst schreiben — Consignment-Produkte werden mit purchase_price=0
        // angelegt; ohne diese Zeile bleibt der Cost auf der Product-Detail-Seite auf 0 obwohl der Auto-Purchase einen
        // Lot mit echtem unit_cost erzeugt hat. Nur wenn aktuell 0 (= placeholder): echte Cost-Daten bleiben.
        db.run(
          `UPDATE products SET purchase_price = ? WHERE id = ? AND COALESCE(purchase_price, 0) = 0`,
          [t.purchaseAmount, t.con.productId]
        );
      }
    }

    // 3. Die Rechnungszeilen in der Reihenfolge der Auswahl.
    const seiten = teile.map((t) => {
      lines.push({
        productId: t.con.productId,
        unitPrice: t.calc.netAmount,
        purchasePrice: t.purchasePrice,
        taxScheme: t.scheme,
        vatRate: t.rate,
        vatAmount: t.persistedVat,
        lineTotal: t.calc.grossAmount,
      });
      const e = einkaufJe.get(t.con.id)!;
      return { con: t.con, salePrice: t.salePrice, econ: t.econ, consignorSupplierId: e.supplierId, purchaseId: e.purchaseId };
    });

    // 3. Buyer-Invoice — EINE für den ganzen Verkauf, datiert auf den Verkaufstag (D1), samt Zahlungen (D5)
    // über denselben Weg wie „Save Invoice". Der auto-FIFO findet je Zeile den frisch angelegten Lot aus
    // Schritt 2 und konsumiert ihn. Kommissionsware ist dort nur für GENAU diese Artikel erlaubt.
    const nummern = plan.map((p) => p.con.consignmentNumber).join(', ');
    // MIXED-INVOICE P3 — die gemischte Rechnung: die eigenen Zeilen vorn auf DERSELBEN Rechnung (Los, Einstand, Bestand
    // nach den Regeln von „Save Invoice"), die Notiz und der Mitarbeiter der Maske. Die Erlaubnis für Kommissionsware gilt
    // weiter NUR für die gewählten Kommissionsartikel — eine eigene Zeile mit Kommissionsware weist das Haus ab.
    const mixed = params.mixed;
    const invoice = withConsignmentSalePermit(plan.map((p) => p.con.productId), () => createInvoiceInHouse({
      customerId: params.buyerId,
      lines: mixed ? [...mixed.ownLines, ...lines] : lines,
      notes: mixed ? (params.notes || undefined) : `Consignment sale · ${nummern}`,
      issuedDate: saleDate,
      ...(mixed?.staffId ? { staffId: mixed.staffId } : {}),
      specialMark: params.specialMark === true,
      ...(params.payments && params.payments.length > 0 ? { payments: params.payments } : {}),
    }, currentBranchId()));

    const items = seiten.map(({ con, salePrice, econ, purchaseId }) => {
      const consignorPayout = econ.payout;
      const ourCommission = econ.commission;
      const consignorLoss = econ.loss;

      // 4. v0.8.125 (Lösung A) — keine Consignor-Loss-Ausgabe mehr: die volle Auszahlung steht am Einkauf (Schritt 2), der
      // Verlust ist der negative Rohertrag der Zeile. `consignorLoss` bleibt als Kennzahl im Ergebnis (Anzeige/Auswertung).
      const expenseId: string | undefined = undefined;

      // 5. Consignment-Status + Verlinkungen
      get().updateConsignment(con.id, {
        status: 'sold',
        salePrice,
        buyerId: params.buyerId,
        commissionAmount: ourCommission,
        payoutAmount: consignorPayout,
        invoiceId: invoice.invoiceId,
      });

      // 6. Produkt: NUR quantity dekrementieren + last_sale_price merken.
      // Plan §Sales §Partial-Payment-Reservation (2026-05-16): stock_status NICHT
      // mehr explizit auf 'sold' setzen — der Invoice-Flow markiert das Produkt
      // automatisch korrekt: 'consignment' → 'consignment_reserved' (PARTIAL) →
      // 'sold' (FINAL via invoice.paid event). Ein hartes 'sold' hier wuerde
      // den Reserved-Lifecycle ueberspringen, sodass ein Teilzahlungs-Verkauf
      // sofort als komplett bezahlt aussieht.
      // MIXED-INVOICE P3 — auf der gemischten Rechnung kein zweiter Mengenabzug: die Rechnung hat das Los des
      // Auto-Einkaufs schon verbraucht und die Menge daraus gesetzt (Plan P3: den Doppelabzug nicht übertragen).
      if (mixed) {
        db.run(`UPDATE products SET last_sale_price = ?, updated_at = ? WHERE id = ?`,
          [salePrice, new Date().toISOString(), con.productId]);
      } else {
        db.run(
          `UPDATE products SET
             quantity = CASE WHEN COALESCE(quantity,1) > 1 THEN COALESCE(quantity,1) - 1 ELSE 0 END,
             last_sale_price = ?, updated_at = ? WHERE id = ?`,
          [salePrice, new Date().toISOString(), con.productId]
        );
      }

      eventBus.emit('consignment.sale_recorded', 'consignment', con.id, {
        invoiceId: invoice.invoiceId,
        purchaseId,
        expenseId,
        consignorPayout,
        ourCommission,
        consignorLoss,
      });
      return {
        consignmentId: con.id,
        invoiceId: invoice.invoiceId,
        purchaseId,
        expenseId,
        consignorLossAmount: consignorLoss,
        consignorPayout,
        ourCommission,
      };
    });
    saveDatabase();
    return { invoiceId: invoice.invoiceId, items, paymentIds: invoice.paymentIds ?? [] };
  },

  // ── Cancel Sale: vollständiges Undo des recordSale-Flows ────────────────
  // CENTRAL-UI-PARITY R6F — die Folge wohnt in `cancelConsignmentSaleInHouse` (dieselbe für
  // `consignments.cancel_sale` von PC2): eigene Rückgabe nach dem Verkauf über den Retourenstorno
  // (Gutschrift CANCELLED statt gelöscht), Rechnung über die Grundlage `reverseInvoiceInHouse`,
  // Auto-Einkauf, Verlust-Ausgabe, Auszahlungen, Artikel und Kommission — strikt, in EINER Klammer.
  // Vorher löschte dieser Store Gutschrift und Retoure hart und schluckte die Fehler von vier
  // Teilschritten. Die Maske ruft `cancelConsignmentSaleOnPrimary`; dieser Anschluss bleibt für
  // programmatische Aufrufer (allein atomar, in einer offenen Handlung ein Teil von ihr).
  cancelSale: (id) => {
    atomar(() => cancelConsignmentSaleInHouse(id, localConsignmentActor(), currentBranchId()));
    get().loadConsignments();
  },

  markPaidOut: (id, method, reference) => {
    const con = get().getConsignment(id);
    const full = con?.payoutAmount || 0;
    const alreadyPaid = con?.payoutPaidAmount || 0;
    const delta = Math.max(0, full - alreadyPaid);
    const payoutDate = new Date().toISOString().split('T')[0];
    get().updateConsignment(id, {
      status: 'paid_out', payoutStatus: 'paid',
      payoutPaidAmount: full,
      payoutMethod: method, payoutDate,
      payoutReference: reference,
    });
    eventBus.emit('consignment.paid_out', 'consignment', id, {});

    // ZIEL.md §3a — nur den Delta posten (was JETZT gezahlt wird), Vorzahlungen
    // sind bereits über recordPartialPayout im Ledger.
    if (con && delta > 0) {
      const ledgerMethod: 'cash' | 'bank' = method === 'cash' ? 'cash' : 'bank';
      const synthId = uuid();
      safePost(`postConsignmentPayout(${synthId}) [markPaidOut]`, () => {
        if (hasLedgerEntries('CONSIGNMENT_PAYOUT', synthId)) return;
        postConsignmentPayout({
          id: synthId, consignmentId: id, consignorId: con.consignorId,
          amount: delta, method: ledgerMethod, paidAt: payoutDate,
        });
      });
    }
  },

  // Plan §8 #2 — Teilausgleich. Mehrfach aufrufbar bis payoutAmount erreicht.
  recordPartialPayout: (id, amount, method, reference) => {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Consignment payout amount must be a positive number.');
    }
    const con = get().getConsignment(id);
    if (!con) return;
    const target = con.payoutAmount || 0;
    const newPaid = target > 0 ? Math.min(target, (con.payoutPaidAmount || 0) + amount) : (con.payoutPaidAmount || 0) + amount;
    const appliedAmount = newPaid - (con.payoutPaidAmount || 0);  // tatsächlich neu gezahlt (geclamped)
    const fully = target > 0 && newPaid >= target - 0.005;
    const newPayoutStatus: Consignment['payoutStatus'] = fully ? 'paid' : (newPaid > 0 ? 'partial' : 'pending');
    const newStatus = fully ? 'paid_out' : con.status;
    const payoutDate = new Date().toISOString().split('T')[0];
    get().updateConsignment(id, {
      status: newStatus,
      payoutStatus: newPayoutStatus,
      payoutPaidAmount: newPaid,
      payoutMethod: method,
      payoutDate,
      payoutReference: reference,
    });
    if (fully) eventBus.emit('consignment.paid_out', 'consignment', id, {});

    // ZIEL.md §3a — Cash-Bewegung an Consignor.
    if (appliedAmount > 0) {
      const ledgerMethod: 'cash' | 'bank' = method === 'cash' ? 'cash' : 'bank';
      const synthId = uuid();
      safePost(`postConsignmentPayout(${synthId}) [partial]`, () => {
        if (hasLedgerEntries('CONSIGNMENT_PAYOUT', synthId)) return;
        postConsignmentPayout({
          id: synthId, consignmentId: id, consignorId: con.consignorId,
          amount: appliedAmount, method: ledgerMethod, paidAt: payoutDate,
        });
      });
    }
  },

  markReturned: (id) => {
    const con = get().getConsignment(id);
    if (!con) return;
    const db = getDatabase();
    // Plan §Commission §12: Ware NICHT verkauft → zurück an Besitzer.
    // Produkt verlässt System (stock_status = returned).
    db.run(`UPDATE products SET stock_status = 'returned', updated_at = ? WHERE id = ?`,
      [new Date().toISOString(), con.productId]);
    trackProductRow(con.productId);   // LAN-Sync Phase 1b
    // Status-String bleibt lowercase 'returned' für Backward-Compat zu UI-Filtern.
    get().updateConsignment(id, { status: 'returned', payoutStatus: 'returned' });
    saveDatabase();
    eventBus.emit('consignment.returned', 'consignment', id, {});
  },

  // Plan §Commission §13: Endkunde bringt Ware zurück (nach Verkauf).
  // CENTRAL-UI-PARITY R6F — die Folge wohnt in `returnConsignmentAfterSaleInHouse` (dieselbe für
  // `consignments.return_after_sale` von PC2): die Retoure über das Retourenhaus (Bruttopreis der
  // Rechnung, Gutschrift, Erstattung, durable Nummer), der Wareneinsatz zurück, bei „Return to Owner"
  // Einkauf und Verlust storniert, bei „Keep" Einstand = Auszahlung (v0.7.11) — strikt, EINE Klammer.
  // Vorher baute dieser Store eine zweite Retourenlogik (Nettopreis, Gutschrift von Hand, verschluckte
  // Buchung, Nummer aus der Uhrzeit). Die Maske ruft `returnConsignmentAfterSaleOnPrimary`.
  markReturnedAfterSale: (id, disposition) => {
    atomar(() => returnConsignmentAfterSaleInHouse(id, { disposition }, currentBranchId()));
    get().loadConsignments();
  },

  deleteConsignment: (id) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const con = get().getConsignment(id);
    // L-05 — Store-Guard: nur aktive Consignments sind loeschbar. Ein sold/paid_out/
    // returned-Consignment haengt an Auto-Invoice + Auto-Purchase (+ ggf. Payouts);
    // ein blosser DELETE wuerde diese Ledger-Records verwaisen lassen. Korrekter
    // Teardown = cancelSale (reverst Invoice+Purchase+Payouts). Die UI zeigt Delete
    // ohnehin nur bei 'active'; dieser Guard schuetzt programmatische/kuenftige Pfade.
    if (con && con.status !== 'active') {
      throw new Error(`Consignment ${con.consignmentNumber} is "${con.status}" — nur aktive Consignments koennen geloescht werden. Bitte zuerst "Cancel Sale".`);
    }
    if (con && con.status === 'active') {
      db.run(`UPDATE products SET stock_status = 'in_stock', updated_at = ? WHERE id = ?`,
        [now, con.productId]);
      trackProductRow(con.productId);   // LAN-Sync Phase 1b
    }
    // M-22 — Edge-Fall: 'con' ist nicht mehr im Store (null), aber im Ledger haengen
    // noch Payouts. Nach dem L-05-Guard gelangen nur noch active (= ohne Payouts) oder
    // null-con-Faelle hierher; der Reverse raeumt verwaiste Payouts idempotent ab.
    try {
      reverseConsignmentPayouts(id, now);
    } catch (e) {
      console.warn('[deleteConsignment] payout reversal failed:', e);
    }
    db.run(`DELETE FROM consignments WHERE id = ?`, [id]);
    saveDatabase();
    trackDelete('consignments', id);
    get().loadConsignments();
  },
}));

/**
 * CENTRAL-UI-PARITY R2A — die gemeinsame Ladefunktion fuer Kommissionen.
 *
 * Zustandsfrei: kein `set`, kein `get`, kein `currentBranchId()`. Die Filiale kommt aus dem
 * Ausweis, den der Aufrufer mitbringt — am Primary aus der eigenen Sitzung, aus der Ferne aus dem
 * geprueften Absender. Damit koennen beide Wege dieselbe Funktion benutzen, ohne dass das Lesen
 * des einen den Bildschirm des anderen anfasst.
 */
export function loadConsignmentsFor(ctx: BusinessReadContext): { consignments: Consignment[] } {
  const rows = query('SELECT * FROM consignments WHERE branch_id = ? ORDER BY created_at DESC', [ctx.branchId]);
  // D4 — die Seite des Einlieferers je Kommission (eine Ableitung für alle Masken, reist mit nach PC2).
  const seiten = consignorSidesFor(ctx.branchId, rows);
  return {
    consignments: rows.map((r) => {
      const c = rowToConsignment(r);
      const s = seiten.get(c.id);
      return s ? { ...c, consignorSide: s } : c;
    }),
  };
}
