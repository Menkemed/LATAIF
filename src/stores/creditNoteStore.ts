// ═══════════════════════════════════════════════════════════
// LATAIF — Credit Notes (Storno-Rechnungen)
// Industry Standard: jeder Sales Return → 1 Credit Note (CN-YYYY-NNNNN).
// Eigenständige Steuerurkunde mit eigener Page + PDF + History-Verlinkung.
// ═══════════════════════════════════════════════════════════

import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { CreditNote } from '@/core/models/types';
import { getDatabase, saveDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId, getNextDocumentNumber } from '@/core/db/helpers';
import { trackInsert, trackDelete } from '@/core/sync/track';
import { postCreditNote, hasLedgerEntries, reverseSource } from '@/core/ledger/posting';
import { rethrowInLedgerTx } from '@/core/ledger/posting';
import { planCreditNoteCreditTeardown } from '@/core/credit/overpayment-teardown';
// CENTRAL-UI-PARITY — auf einem Rechner ohne Datenbank holt derselbe Aufruf den Stand vom Primary.
import { hydrateFromPrimary } from '@/core/data/primary-source';
// CENTRAL-UI-PARITY R1 — der Ausweis der Leseanfrage reist als Parameter, nicht als globaler
// Zustand: am Primary aus der eigenen Sitzung, aus der Ferne aus dem geprueften Absender.
import { localReadContext, type BusinessReadContext } from '@/core/data/read-context';
import { isClientMode } from '@/core/bridge/client-mode';
import { canonicalRole } from '@/core/models/types';
import { useAuthStore } from '@/stores/authStore';

/**
 * B1-Abschluss V3 (Owner 09.11.2026) — ein fachliches Nein beim Löschen einer Gutschrift, mit festem Code.
 * `CREDIT_NOTE_VIA_RETURN`: die Gutschrift gehört zu einer Rückgabe. Das Löschen kehrte ihre ganze Buchung um — auch
 * eine schon AUSGEZAHLTE Erstattung (Kasse im Hauptbuch zurück, das Geld ist aber fort) — und ließe die Rückgabe ohne
 * Gutschrift stehen; nach einem Rechnungsstorno lag die Forderung wieder auf der stornierten Rechnung. Der kontrollierte
 * Weg ist „Cancel Return" (Owner, mit allen Sperren: ausgezahlt, Guthaben verbraucht, Ware weiterverkauft, Rechnung storniert).
 */
export class CreditNoteDeleteRejected extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CreditNoteDeleteRejected';
    this.code = code;
  }
}
export const CREDIT_NOTE_VIA_RETURN = 'CREDIT_NOTE_VIA_RETURN';
export const CREDIT_NOTE_ADMIN_ONLY = 'CREDIT_NOTE_ADMIN_ONLY';
export const CREDIT_NOTE_PRIMARY_ONLY = 'CREDIT_NOTE_PRIMARY_ONLY';
const CREDIT_NOTE_ADMIN_ONLY_TEXT = 'Only an Admin (the owner or another user with the Admin role) can delete a credit note.';
/**
 * Owner 09.11.2026 — wer eine UNABHÄNGIGE Gutschrift (ohne Rückgabe) löschen darf: Admin und Owner. Im Rollenmodell der
 * Software sind das dieselbe Rolle: `ADMIN` (in der Benutzerverwaltung „Admin"; `usePermission().isOwner`, Altwert
 * 'owner'). Manager, Sales und Accountant nicht — auch nicht über `usePermission().isAdmin`, das den Manager einschließt.
 */
export function mayDeleteCreditNote(role: string | null | undefined): boolean {
  return canonicalRole(role) === 'ADMIN';
}
/** Warum „Delete" für diese Gutschrift nicht angeboten wird — dieselben Regeln wie `deleteCreditNote` (ohne Datenbank). */
export function creditNoteDeleteBlock(cn: { status?: string; salesReturnId?: string | null }, role: string | null | undefined): string | null {
  if (cn.status === 'CANCELLED') return 'This credit note is cancelled — it stays on record as a historical document.';
  if (cn.salesReturnId) return 'This credit note belongs to a return — undo it with "Cancel Return" on the invoice (Admin only).';
  if (!mayDeleteCreditNote(role)) return CREDIT_NOTE_ADMIN_ONLY_TEXT;
  return null;
}

interface CreditNoteStore {
  creditNotes: CreditNote[];
  loading: boolean;
  loadCreditNotes: () => void;
  getCreditNote: (id: string) => CreditNote | undefined;
  getCreditNotesForInvoice: (invoiceId: string) => CreditNote[];
  getCreditNotesForCustomer: (customerId: string) => CreditNote[];
  /**
   * Auto-creation by salesReturnStore. Splits the return total into:
   *  - cashRefundAmount = min(totalAmount, customerPaidOnInvoice)
   *  - receivableCancelAmount = totalAmount - cashRefund
   */
  createCreditNote: (input: {
    invoiceId: string;
    customerId: string;
    salesReturnId?: string;
    totalAmount: number;
    vatAmount: number;
    cashRefundAmount: number;
    receivableCancelAmount: number;
    refundMethod?: 'cash' | 'bank' | 'benefit' | 'card' | 'credit' | 'other';
    reason?: string;
    notes?: string;
    issuedAt?: string;
  }) => CreditNote;
  deleteCreditNote: (id: string) => void;
}

function rowToCN(row: Record<string, unknown>): CreditNote {
  return {
    id: row.id as string,
    creditNoteNumber: row.credit_note_number as string,
    branchId: row.branch_id as string,
    invoiceId: row.invoice_id as string,
    salesReturnId: (row.sales_return_id as string | undefined) || undefined,
    customerId: row.customer_id as string,
    issuedAt: row.issued_at as string,
    totalAmount: (row.total_amount as number) || 0,
    vatAmount: (row.vat_amount as number) || 0,
    cashRefundAmount: (row.cash_refund_amount as number) || 0,
    receivableCancelAmount: (row.receivable_cancel_amount as number) || 0,
    refundMethod: (row.refund_method as CreditNote['refundMethod']) || undefined,
    reason: (row.reason as string | undefined) || undefined,
    notes: (row.notes as string | undefined) || undefined,
    createdAt: row.created_at as string,
    createdBy: (row.created_by as string | undefined) || undefined,
    // R6E-CN — der Storno reist mit: Liste und Detail zeigen die Gutschrift als Historie, klar markiert.
    status: (row.status as CreditNote['status']) || 'ISSUED',
    cancelledAt: (row.cancelled_at as string | null) || undefined,
    cancelledBy: (row.cancelled_by as string | null) || undefined,
    cancelReason: (row.cancel_reason as string | null) || undefined,
  };
}

export const useCreditNoteStore = create<CreditNoteStore>((set, get) => ({
  creditNotes: [],
  loading: false,

  loadCreditNotes: () => {
    if (hydrateFromPrimary('store.credit_notes.get', (d) => set(d as never))) return;
    try {
      set({ loading: true });
      set({ ...loadCreditNotesFor(localReadContext()), loading: false });
    } catch {
      set({ creditNotes: [], loading: false });
    }
  },

  getCreditNote: (id) => get().creditNotes.find(cn => cn.id === id),
  getCreditNotesForInvoice: (invoiceId) => get().creditNotes.filter(cn => cn.invoiceId === invoiceId),
  getCreditNotesForCustomer: (customerId) => get().creditNotes.filter(cn => cn.customerId === customerId),

  createCreditNote: (input) => {
    // Plausibilität: Beträge nicht-negativ, Summe = Total (Invariant für Buchhaltung).
    if (!Number.isFinite(input.totalAmount) || input.totalAmount < 0) {
      throw new Error('Credit note total must be non-negative.');
    }
    if (input.cashRefundAmount < 0 || input.receivableCancelAmount < 0) {
      throw new Error('Credit note components must be non-negative.');
    }
    const sumComponents = (input.cashRefundAmount || 0) + (input.receivableCancelAmount || 0);
    if (Math.abs(sumComponents - input.totalAmount) > 0.005) {
      throw new Error(`Credit note components (${sumComponents.toFixed(3)}) must equal total (${input.totalAmount.toFixed(3)}).`);
    }
    // L-01-Echtfix (Credit-Modell Slice 2): 'credit' wird jetzt sauber unterstuetzt —
    // postCreditNote bucht den cashRefund-Anteil auf CUSTOMER_CREDIT (Liability, via
    // Slice 1) statt faelschlich auf BANK, und unten wird eine einloesbare
    // customer_credits-Row angelegt. Der frühere Riegel/Throw entfaellt.
    // CN-Summe (kumulativ inkl. existierender CNs für diese Invoice) darf Invoice-Brutto nicht überschreiten.
    // Sonst entsteht Phantom-Refund wenn mehrere Returns auf einer Invoice CNs erzeugen.
    const invRow = query('SELECT gross_amount FROM invoices WHERE id = ?', [input.invoiceId])[0];
    const invGross = (invRow?.gross_amount as number) || 0;
    if (invGross > 0) {
      // R6E-CN — eine stornierte Gutschrift gibt ihren Anteil am Deckel frei (wie vorher das Löschen).
      const existingRow = query(
        `SELECT COALESCE(SUM(total_amount), 0) AS s FROM credit_notes WHERE invoice_id = ? AND status != 'CANCELLED'`,
        [input.invoiceId]
      )[0];
      const existingTotal = Number(existingRow?.s || 0);
      const wouldBe = existingTotal + input.totalAmount;
      if (wouldBe > invGross + 0.005) {
        throw new Error(
          `Credit notes for this invoice (${wouldBe.toFixed(3)}) would exceed invoice gross (${invGross.toFixed(3)}). Existing CNs: ${existingTotal.toFixed(3)}.`
        );
      }
    }

    const db = getDatabase();
    const branchId = currentBranchId();
    let userId: string | null = null;
    try { userId = currentUserId(); } catch { /* user might not be loaded */ }
    const id = uuid();
    const number = getNextDocumentNumber('CN');
    const now = new Date().toISOString();
    const issuedAt = input.issuedAt || now.split('T')[0];

    db.run(
      `INSERT INTO credit_notes (
         id, branch_id, credit_note_number, invoice_id, sales_return_id, customer_id,
         issued_at, total_amount, vat_amount, cash_refund_amount, receivable_cancel_amount,
         refund_method, reason, notes, created_at, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, branchId, number, input.invoiceId, input.salesReturnId || null, input.customerId,
        issuedAt, input.totalAmount, input.vatAmount, input.cashRefundAmount, input.receivableCancelAmount,
        input.refundMethod || null, input.reason || null, input.notes || null, now, userId,
      ]
    );
    saveDatabase();

    trackInsert('credit_notes', id, {
      creditNoteNumber: number, invoiceId: input.invoiceId, totalAmount: input.totalAmount,
    });

    const cn: CreditNote = {
      id, creditNoteNumber: number, branchId,
      invoiceId: input.invoiceId, salesReturnId: input.salesReturnId,
      customerId: input.customerId, issuedAt,
      totalAmount: input.totalAmount, vatAmount: input.vatAmount,
      cashRefundAmount: input.cashRefundAmount, receivableCancelAmount: input.receivableCancelAmount,
      refundMethod: input.refundMethod, reason: input.reason, notes: input.notes,
      createdAt: now, createdBy: userId || undefined, status: 'ISSUED',
    };
    set(state => ({ creditNotes: [cn, ...state.creditNotes] }));

    // ZIEL.md §3a — Ledger-Posting für Credit Note.
    try {
      if (!hasLedgerEntries('CREDIT_NOTE', id)) postCreditNote(cn);
    } catch (err) {
      rethrowInLedgerTx(err);   // RELEASE B
      console.error(`[ledger] postCreditNote(${id}) failed:`, err);
    }

    // L-01-Echtfix — Store-Guthaben: bei refundMethod='credit' eine einloesbare
    // customer_credits-Row anlegen (Spiegel des supplier_credits-Musters). Nur der
    // bereits BEZAHLTE Anteil (cashRefundAmount) wird Guthaben; receivableCancel ist
    // reine AR-Stornierung. source_id=CN-id → deleteReturn baut die Row symmetrisch ab.
    // Der Ledger-Post CR CUSTOMER_CREDIT lief bereits via postCreditNote.
    if (input.refundMethod === 'credit' && (input.cashRefundAmount || 0) > 0) {
      const creditId = uuid();
      db.run(
        `INSERT INTO customer_credits (id, branch_id, customer_id, amount, used_amount, status,
           source_type, source_id, note, created_at, created_by)
         VALUES (?, ?, ?, ?, 0, 'OPEN', 'sales_return', ?, ?, ?, ?)`,
        [creditId, branchId, input.customerId, input.cashRefundAmount, id,
         `Store-Guthaben aus Return (CN ${number})`, now, userId]
      );
      trackInsert('customer_credits', creditId, {
        customerId: input.customerId, amount: input.cashRefundAmount, sourceCnId: id,
      });
      saveDatabase();
    }

    return cn;
  },

  deleteCreditNote: (id) => {
    // V3 — am Schreibweg, nicht nur in der Maske: am PC2 gibt es keine Geschäftsdatenbank (und keinen Fernbefehl dafür).
    if (isClientMode()) {
      throw new CreditNoteDeleteRejected(CREDIT_NOTE_PRIMARY_ONLY, 'A credit note is deleted on the main computer only.');
    }
    // V3 / Owner 09.11.2026 — nur Admin (und damit Owner), aus der Sitzung des Primary; Manager, Sales, Accountant nicht.
    let actorRole: string | undefined;
    try { actorRole = useAuthStore.getState().role(); } catch { actorRole = undefined; }
    if (!mayDeleteCreditNote(actorRole)) {
      throw new CreditNoteDeleteRejected(CREDIT_NOTE_ADMIN_ONLY, CREDIT_NOTE_ADMIN_ONLY_TEXT);
    }
    const db = getDatabase();

    // R6E-CN — eine STORNIERTE Gutschrift ist die Spur ihres Stornos (Nummer, wann, wer, warum);
    // ihre Buchung ist schon umgekehrt. Sie zu löschen hieße, genau diese Spur zu vernichten.
    const stRow = query('SELECT status FROM credit_notes WHERE id = ?', [id])[0];
    if (stRow && String(stRow.status) === 'CANCELLED') {
      throw new Error('This credit note is cancelled — it stays on record as a historical document.');
    }
    // V3 — eine Gutschrift einer Rückgabe wird nie direkt gelöscht: nur „Cancel Return" nimmt sie kontrolliert zurück.
    // Vor jedem Schreiben; unabhängige Gutschriften (ohne Rückgabe) behalten ihren bisherigen Löschweg.
    const zuRueckgabe = query(
      `SELECT sr.return_number FROM credit_notes cn LEFT JOIN sales_returns sr ON sr.id = cn.sales_return_id
        WHERE cn.id = ? AND COALESCE(cn.sales_return_id, '') != ''`,
      [id]
    )[0];
    if (zuRueckgabe) {
      const nr = String(zuRueckgabe.return_number ?? '');
      throw new CreditNoteDeleteRejected(CREDIT_NOTE_VIA_RETURN,
        `This credit note belongs to return ${nr || '(unknown)'} — it is not deleted directly. Undo it with "Cancel Return" on the invoice (Admin only). Nothing was changed.`);
    }

    // Credit-Modell Slice 3.5 / B2 — Guard GANZ OBEN: ein CN darf NICHT geloescht werden, wenn
    // das daraus entstandene Store-Guthaben bereits (teil-)eingeloest wurde (used_amount>0).
    // B2-Fix: die UNBENUTZTEN customer_credits-Zeilen werden nach dem Ledger-Reverse mitgeloescht
    // (vorher blieben sie als einloesbares Phantom-Guthaben stehen — B0-Fund). planCreditNoteCredit-
    // Teardown blockt used, liefert sonst die zu loeschenden IDs (gleiche Regel wie deleteReturn).
    const cnCredits = (query(
      `SELECT id, amount, used_amount FROM customer_credits WHERE source_type = 'sales_return' AND source_id = ?`,
      [id]
    ) as { id: string; amount: number; used_amount: number }[]).map(r => ({
      id: r.id, amount: Number(r.amount) || 0, usedAmount: Number(r.used_amount) || 0,
    }));
    const teardown = planCreditNoteCreditTeardown(cnCredits);
    if (teardown.blocked) {
      throw new Error('Cannot delete this return because its customer credit has already been used.');
    }

    // H-02 — Ledger-Storno VOR dem Löschen, sonst bleiben REVENUE/AR/VAT/Cash-
    // Buchungen der Credit Note verwaist (SSOT-Korruption, per UI nicht reparierbar).
    // hasLedgerEntries() ist false für Alt-CNs ohne Ledger → die löschen normal weiter.
    // Bewusst KEIN Fehler-Swallow: schlägt der Storno fehl, läuft der DELETE NICHT —
    // sonst entstünden genau die Waisen, die wir verhindern wollen.
    if (hasLedgerEntries('CREDIT_NOTE', id)) {
      reverseSource('CREDIT_NOTE', id, new Date().toISOString());
    }
    // B2 — unbenutzte Store-Guthaben-Zeilen abbauen (Ledger-CR ist via reverseSource oben
    // bereits gedreht). Ohne das bliebe ein einloesbares Phantom-Guthaben ohne Ledger-Deckung.
    for (const creditId of teardown.deleteCreditIds) {
      db.run('DELETE FROM customer_credits WHERE id = ?', [creditId]);
      trackDelete('customer_credits', creditId);
    }
    db.run('DELETE FROM credit_notes WHERE id = ?', [id]);
    saveDatabase();
    trackDelete('credit_notes', id);
    set(state => ({ creditNotes: state.creditNotes.filter(cn => cn.id !== id) }));
  },
}));

/**
 * CENTRAL-UI-PARITY R2A — die gemeinsame Ladefunktion fuer Gutschriften.
 *
 * Zustandsfrei: kein `set`, kein `get`, kein `currentBranchId()`. Die Filiale kommt aus dem
 * Ausweis, den der Aufrufer mitbringt — am Primary aus der eigenen Sitzung, aus der Ferne aus dem
 * geprueften Absender. Damit koennen beide Wege dieselbe Funktion benutzen, ohne dass das Lesen
 * des einen den Bildschirm des anderen anfasst.
 */
export function loadCreditNotesFor(ctx: BusinessReadContext): { creditNotes: CreditNote[] } {
  const rows = query(
    'SELECT * FROM credit_notes WHERE branch_id = ? ORDER BY issued_at DESC, created_at DESC',
    [ctx.branchId],
  );
  return { creditNotes: rows.map(rowToCN) };
}
