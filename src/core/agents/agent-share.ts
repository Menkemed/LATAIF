// ════════════════════════════════════════════════════════════════════════════
// AGENT SALE „I collected from customer" (Owner 03.12.2026, v0.8.121)
//
// Beim „Create Invoice" eines verkauften Agent-Transfers gibt es zwei Abrechnungsarten:
//
//   AGENT     „Agent collected" — wie bisher: der Agent kassiert, wir stellen die Abrechnung (Our Price + Anteil) in
//             Rechnung. Unverändert, OHNE die neuen VAT-/Kartengebühr-Abzüge.
//   CUSTOMER  „I collected from customer" — WIR kassieren: normale Kundenrechnung an den Endkunden über den VOLLEN
//             Verkaufspreis (bestehende VAT- und Zahlungslogik, keine Agentenangaben auf der Rechnung). Der Agent hat
//             einen Anteil am Überschuss über Our Price — Aufwand und Verbindlichkeit (`postAgentShareMovement`).
//
// Der Anteil ist ABGELEITET, nie getippt: aus Transfer (Modell, Our Price, Split-%), der Kundenrechnung (Brutto und
// VAT nach Gutschriften/Retouren) und den tatsächlichen Kartengebühren der Rechnung (Normal/Amex/Debit, gemischte
// Zahlungen — die gebuchten CardFees-Ausgaben). Er entsteht bei Rechnungserstellung (unabhängig von Kundenzahlungen)
// und wird nach jeder relevanten Änderung neu berechnet; gebucht wird NUR die Differenz (SHARE-Bewegung).
//
//   Split:  Überschuss = Rechnungsbrutto − Our Price (≤ 0 → kein Anteil, „unter Our Price" wie bisher)
//           Basis      = Überschuss − (Deduct VAT ? Rechnungs-VAT : 0) − (Deduct card fees ? Kartengebühren : 0), ≥ 0
//           Anteil     = Basis × (100 − Shop-%) / 100
//   Full:   kein Agentenanteil (bestehende Regel: der volle Verkaufspreis gehört uns).
//
// Referenz TRF-2026-00030: Cost 130, Our Price 130, Verkauf 250, Split 50/50 → Kundenrechnung 250, Margin-VAT 10,909,
// Anteil ohne Abzüge 60.
//
// Atomik: Jede Buchung an Rechnung, Zahlung, Kartengebühr oder Gutschrift einer „I collected"-Rechnung merkt den
// Abgleich für das Ende der äußersten Transaktion vor (`runAtOuterCommit`). Scheitert der Abgleich, wird die GANZE
// Transaktion verworfen (rollback-only) — nie Rechnung ohne Anteil. Wiederholung/Sync: der Abgleich vergleicht Soll
// mit Gebuchtem und bucht nur die Differenz (idempotent); der Spiegel bucht nie neu (er übernimmt Hauptbuchzeilen).
// ════════════════════════════════════════════════════════════════════════════
import { v4 as uuid } from 'uuid';
import { getDatabase } from '@/core/db/database';
import { query, currentBranchId, currentUserId } from '@/core/db/helpers';
import { runAtOuterCommit, markRollbackOnly, ledgerLevelOpen } from '@/core/db/transaction-context';
import {
  onLedgerSourceTouched, postAgentShareMovement, reverseSource, hasLedgerEntries, hasReversalFor,
  type SourceModule,
} from '@/core/ledger/posting';
import { DEFAULT_AGENT_SPLIT_PCT } from '@/core/agent/economics';
import { trackChange } from '@/core/sync/sync-service';
import { TransferActionRejected, plannedForCustomer } from '@/core/agents/transfer-rules';
import { accountingOpeningDate } from '@/core/accounting/opening-date';

export type CollectionMode = 'AGENT' | 'CUSTOMER';
export type ShareMovementKind = 'SHARE' | 'PAYMENT' | 'REPAYMENT' | 'OFFSET';
export type ShareCashMethod = 'cash' | 'bank' | 'benefit';

/** Ein fachliches Nein — vor jedem Schreiben geworfen; die Wege (Primary, PC2) geben es als Urteil weiter. */
export class AgentShareRejected extends TransferActionRejected {
  constructor(code: string, message: string) { super(code, message); this.name = 'AgentShareRejected'; }
}

const R3 = (n: number): number => Math.round((Number(n) || 0) * 1000) / 1000;
const EPS = 0.0005;
const tableReady = (): boolean => {
  try { return query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'agent_share_movements'").length > 0; }
  catch { return false; }
};

// ── Abrechnungsart je Transfer ────────────────────────────────────────────

export interface TransferCollection {
  transferId: string;
  mode: CollectionMode;
  deductVat: boolean;
  deductCardFees: boolean;
  invoiceId: string | null;
  /** Vormerkung der Abrechnungsart (v0.8.121): unabhängig von den Abzügen; null = nicht vorgemerkt (wie bisher). */
  plannedMode: CollectionMode | null;
}

export { plannedForCustomer };

export function readCollection(transferId: string): TransferCollection {
  const r = tableReady()
    ? query('SELECT * FROM agent_transfer_collection WHERE transfer_id = ?', [transferId])[0]
    : undefined;
  return {
    transferId,
    mode: r?.mode === 'CUSTOMER' ? 'CUSTOMER' : 'AGENT',
    deductVat: Number(r?.deduct_vat ?? 0) === 1,
    deductCardFees: Number(r?.deduct_card_fees ?? 0) === 1,
    invoiceId: r?.invoice_id ? String(r.invoice_id) : null,
    plannedMode: r?.planned_mode === 'CUSTOMER' ? 'CUSTOMER' : r?.planned_mode === 'AGENT' ? 'AGENT' : null,
  };
}

/** Schreibt die Zeile (anlegen oder ändern). Nur die genannten Felder ändern sich. */
export function writeCollection(
  transferId: string,
  patch: Partial<Pick<TransferCollection, 'mode' | 'deductVat' | 'deductCardFees' | 'invoiceId' | 'plannedMode'>>,
  opts: { branchId?: string; userId?: string | null; now?: string } = {},
): TransferCollection {
  const cur = readCollection(transferId);
  const next: TransferCollection = {
    transferId,
    mode: patch.mode ?? cur.mode,
    deductVat: patch.deductVat ?? cur.deductVat,
    deductCardFees: patch.deductCardFees ?? cur.deductCardFees,
    invoiceId: patch.invoiceId !== undefined ? patch.invoiceId : cur.invoiceId,
    plannedMode: patch.plannedMode !== undefined ? patch.plannedMode : cur.plannedMode,
  };
  // Nichts geändert ⇒ nichts schreiben (z. B. „Sold" ohne Abzüge: keine leere Zeile, keine Schreiblast).
  if (next.mode === cur.mode && next.deductVat === cur.deductVat && next.deductCardFees === cur.deductCardFees
    && (next.invoiceId ?? null) === (cur.invoiceId ?? null) && next.plannedMode === cur.plannedMode) return next;
  const now = opts.now ?? new Date().toISOString();
  let branchId = opts.branchId;
  if (!branchId) {
    const t = query('SELECT branch_id FROM agent_transfers WHERE id = ?', [transferId])[0];
    branchId = t?.branch_id ? String(t.branch_id) : currentBranchId();
  }
  const userId = opts.userId !== undefined ? opts.userId : (() => { try { return currentUserId(); } catch { return null; } })();
  getDatabase().run(
    `INSERT INTO agent_transfer_collection (transfer_id, branch_id, mode, deduct_vat, deduct_card_fees, invoice_id, planned_mode, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(transfer_id) DO UPDATE SET mode = excluded.mode, deduct_vat = excluded.deduct_vat,
       deduct_card_fees = excluded.deduct_card_fees, invoice_id = excluded.invoice_id, planned_mode = excluded.planned_mode,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    [transferId, branchId, next.mode, next.deductVat ? 1 : 0, next.deductCardFees ? 1 : 0, next.invoiceId, next.plannedMode, now, userId],
  );
  // Die Fassung des Transfers steigt mit (Trigger auf UPDATE) — eine offene Maske mit dem alten Stand wird abgewiesen.
  if (cur.mode !== next.mode || cur.deductVat !== next.deductVat || cur.deductCardFees !== next.deductCardFees
    || cur.plannedMode !== next.plannedMode) {
    getDatabase().run('UPDATE agent_transfers SET updated_at = ? WHERE id = ?', [now, transferId]);
    trackChange('agent_transfers', transferId, 'update', {});
  }
  return next;
}

// ── Die Rechnung des Anteils (rein, ohne Datenbank) ─────────────────────────

export interface AgentShareInput {
  settlementModel?: 'full' | 'split' | null;
  /** Our Price (agent_price) — NICHT der Einkaufspreis; der bestimmt nur die Margin-VAT der Rechnung. */
  ourPrice: number;
  /** Shop-Anteil am Überschuss (%), Standard 50. */
  shopPct?: number | null;
  /** Rechnungsbrutto nach Gutschriften/Retouren. */
  invoiceGross: number;
  /** Rechnungs-VAT nach Gutschriften (Margin: die Margin-VAT; Standard: die ausgewiesene VAT). */
  invoiceVat: number;
  /** Tatsächliche, nicht erstattete Kartengebühren der Rechnung. */
  cardFees: number;
  deductVat: boolean;
  deductCardFees: boolean;
}

export interface AgentShareBasis {
  model: 'full' | 'split';
  ourPrice: number;
  shopPct: number;
  agentPct: number;
  invoiceGross: number;
  excess: number;
  vatDeducted: number;
  cardFeesDeducted: number;
  base: number;
  share: number;
}

export function computeAgentShare(i: AgentShareInput): AgentShareBasis {
  const model: 'full' | 'split' = i.settlementModel === 'split' ? 'split' : 'full';
  const shopPct = i.shopPct === null || i.shopPct === undefined || !Number.isFinite(Number(i.shopPct))
    ? DEFAULT_AGENT_SPLIT_PCT : Number(i.shopPct);
  const agentPct = Math.max(0, 100 - shopPct);
  const ourPrice = R3(i.ourPrice);
  const gross = R3(i.invoiceGross);
  const none = { model, ourPrice, shopPct, agentPct, invoiceGross: gross, excess: 0, vatDeducted: 0, cardFeesDeducted: 0, base: 0, share: 0 };
  if (model === 'full') return none;
  const excess = R3(gross - ourPrice);
  if (excess <= EPS) return { ...none, excess: Math.max(0, excess) };
  const vatDeducted = i.deductVat ? R3(Math.max(0, i.invoiceVat)) : 0;
  const cardFeesDeducted = i.deductCardFees ? R3(Math.max(0, i.cardFees)) : 0;
  const base = R3(Math.max(0, excess - vatDeducted - cardFeesDeducted));
  return { ...none, excess, vatDeducted, cardFeesDeducted, base, share: R3(base * agentPct / 100) };
}

// ── Soll aus der Datenbank ───────────────────────────────────────────────

interface TransferRow { id: string; agentId: string; branchId: string; settlementModel: string; agentPrice: number; shopPct: number | null }

function transferRow(transferId: string): TransferRow | null {
  const r = query('SELECT id, agent_id, branch_id, settlement_model, agent_price, excess_split_pct FROM agent_transfers WHERE id = ?', [transferId])[0];
  if (!r) return null;
  return {
    id: String(r.id), agentId: String(r.agent_id ?? ''), branchId: String(r.branch_id ?? ''),
    settlementModel: String(r.settlement_model ?? 'full'), agentPrice: Number(r.agent_price ?? 0),
    shopPct: r.excess_split_pct === null || r.excess_split_pct === undefined ? null : Number(r.excess_split_pct),
  };
}

/** Was die Rechnung gerade sagt: Brutto und VAT nach Gutschriften, die behaltenen Kartengebühren. */
export function invoiceFigures(invoiceId: string): { live: boolean; gross: number; vat: number; cardFees: number } {
  const inv = query('SELECT status, gross_amount, vat_amount FROM invoices WHERE id = ?', [invoiceId])[0];
  if (!inv || String(inv.status ?? '') === 'CANCELLED') return { live: false, gross: 0, vat: 0, cardFees: 0 };
  const cn = query(
    `SELECT COALESCE(SUM(total_amount), 0) AS t, COALESCE(SUM(vat_amount), 0) AS v FROM credit_notes
      WHERE invoice_id = ? AND status != 'CANCELLED'`, [invoiceId])[0];   // Spalte mit Vorgabe ISSUED (nie NULL)
  // Die VAT der Rechnung aus ihren ZEILEN (unverändert durch Retouren) minus der wirksamen Gutschriften. Nicht aus
  // `invoices.vat_amount`: die Retoure mindert ihn beim Genehmigen schon selbst — sonst zählte sie doppelt.
  const lineVat = query('SELECT COUNT(*) AS n, COALESCE(SUM(vat_amount), 0) AS v FROM invoice_lines WHERE invoice_id = ?', [invoiceId])[0];
  const originalVat = Number(lineVat?.n ?? 0) > 0 ? Number(lineVat?.v ?? 0) : Number(inv.vat_amount ?? 0);
  const fee = query(
    `SELECT COALESCE(SUM(amount), 0) AS f FROM expenses
      WHERE category = 'CardFees' AND related_module = 'invoice' AND related_entity_id = ? AND COALESCE(status, 'PAID') != 'CANCELLED'`,
    [invoiceId])[0];
  return {
    live: true,
    gross: R3(Math.max(0, Number(inv.gross_amount ?? 0) - Number(cn?.t ?? 0))),
    vat: R3(Math.max(0, originalVat - Number(cn?.v ?? 0))),
    cardFees: R3(Number(fee?.f ?? 0)),
  };
}

/** Der Soll-Anteil eines Transfers. 0 bei „Agent collected", ohne/stornierter Rechnung oder Full-Modell. */
export function agentShareTarget(transferId: string): AgentShareBasis & { invoiceId: string | null; mode: CollectionMode } {
  const col = readCollection(transferId);
  const t = transferRow(transferId);
  const zero = computeAgentShare({ settlementModel: (t?.settlementModel as 'full' | 'split') ?? 'full', ourPrice: t?.agentPrice ?? 0,
    shopPct: t?.shopPct, invoiceGross: 0, invoiceVat: 0, cardFees: 0, deductVat: col.deductVat, deductCardFees: col.deductCardFees });
  if (!t || col.mode !== 'CUSTOMER' || !col.invoiceId) return { ...zero, share: 0, invoiceId: col.invoiceId, mode: col.mode };
  const f = invoiceFigures(col.invoiceId);
  if (!f.live) return { ...zero, share: 0, invoiceId: col.invoiceId, mode: col.mode };
  const b = computeAgentShare({
    settlementModel: t.settlementModel as 'full' | 'split', ourPrice: t.agentPrice, shopPct: t.shopPct,
    invoiceGross: f.gross, invoiceVat: f.vat, cardFees: f.cardFees, deductVat: col.deductVat, deductCardFees: col.deductCardFees,
  });
  return { ...b, invoiceId: col.invoiceId, mode: col.mode };
}

// ── Stand je Transfer ───────────────────────────────────────────────────

export interface AgentShareMovement {
  id: string; transferId: string; agentId: string; kind: ShareMovementKind; amount: number; method: string | null;
  occurredAt: string; targetTransferId: string | null; note: string | null; basis: string | null;
  createdAt: string; reversedAt: string | null; reverseReason: string | null;
}

const rowToMovement = (r: Record<string, unknown>): AgentShareMovement => ({
  id: String(r.id), transferId: String(r.transfer_id), agentId: String(r.agent_id), kind: String(r.kind) as ShareMovementKind,
  amount: Number(r.amount ?? 0), method: r.method ? String(r.method) : null, occurredAt: String(r.occurred_at ?? ''),
  targetTransferId: r.target_transfer_id ? String(r.target_transfer_id) : null, note: r.note ? String(r.note) : null,
  basis: r.basis ? String(r.basis) : null, createdAt: String(r.created_at ?? ''),
  reversedAt: r.reversed_at ? String(r.reversed_at) : null, reverseReason: r.reverse_reason ? String(r.reverse_reason) : null,
});

export function shareMovements(filter: { transferId?: string; agentId?: string; branchId?: string }): AgentShareMovement[] {
  if (!tableReady()) return [];
  const where: string[] = []; const args: unknown[] = [];
  if (filter.transferId) { where.push('transfer_id = ?'); args.push(filter.transferId); }
  if (filter.agentId) { where.push('agent_id = ?'); args.push(filter.agentId); }
  if (filter.branchId) { where.push('branch_id = ?'); args.push(filter.branchId); }
  return query(`SELECT * FROM agent_share_movements ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY occurred_at ASC, created_at ASC`, args)
    .map(rowToMovement);
}

export interface AgentShareState {
  /** Gebuchter Anteil (Summe der SHARE-Bewegungen). */
  share: number;
  paid: number;
  offset: number;
  repaid: number;
  /** > 0: wir schulden dem Agenten; < 0: Rückforderung an den Agenten. */
  outstanding: number;
  /** Ist irgendeine Auszahlung, Verrechnung oder Rückzahlung (nicht storniert) da? */
  hasSettlement: boolean;
}

export function shareStateOf(movements: readonly AgentShareMovement[]): AgentShareState {
  let share = 0, paid = 0, offset = 0, repaid = 0, hasSettlement = false;
  for (const m of movements) {
    // v0.8.122 — eine SHARE-Bewegung ist nur storniert, wenn ihr Tag berichtigt wurde (`moveShareToDate`: dieselbe
    // Summe steht dann als neue Bewegung am richtigen Tag). Von Hand wird der Anteil nie storniert.
    if (m.reversedAt) continue;
    if (m.kind === 'SHARE') { share += m.amount; continue; }
    hasSettlement = true;
    if (m.kind === 'PAYMENT') paid += m.amount;
    else if (m.kind === 'OFFSET') offset += m.amount;
    else if (m.kind === 'REPAYMENT') repaid += m.amount;
  }
  share = R3(share); paid = R3(paid); offset = R3(offset); repaid = R3(repaid);
  return { share, paid, offset, repaid, outstanding: R3(share - paid - offset + repaid), hasSettlement };
}

export function shareStateOfTransfer(transferId: string): AgentShareState {
  return shareStateOf(shareMovements({ transferId }));
}

/** Die aktive (nicht stornierte) Verrechnung, die eine Agent-collected-Forderung dieses Transfers mindert. */
export function activeOffsetsAgainst(targetTransferId: string): number {
  if (!tableReady()) return 0;
  const r = query(`SELECT COALESCE(SUM(amount), 0) AS s FROM agent_share_movements
                    WHERE kind = 'OFFSET' AND target_transfer_id = ? AND reversed_at IS NULL`, [targetTransferId])[0];
  return R3(Number(r?.s ?? 0));
}

/** Sperre an Rückgabe, Löschen, Bearbeiten und Umwandeln einer Agent-collected-Forderung mit aktiver Verrechnung. */
export function assertNoActiveOffsetAgainst(transferId: string, action: string): void {
  const amt = activeOffsetsAgainst(transferId);
  if (amt > EPS) {
    throw new AgentShareRejected('TRANSFER_HAS_AGENT_OFFSET',
      `${amt.toFixed(3)} BHD of this transfer's settlement was offset against an agent share — reverse that offset first, then ${action}. Nothing was changed.`);
  }
}

// ── Abgleich: Soll gegen Gebuchtes, nur die Differenz ───────────────────────

function insertMovement(m: Omit<AgentShareMovement, 'createdAt' | 'reversedAt' | 'reverseReason'> & { branchId: string }, now: string): void {
  const userId = (() => { try { return currentUserId(); } catch { return null; } })();
  getDatabase().run(
    `INSERT INTO agent_share_movements (id, branch_id, transfer_id, agent_id, kind, amount, method, occurred_at, target_transfer_id,
       basis, note, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [m.id, m.branchId, m.transferId, m.agentId, m.kind, R3(m.amount), m.method, m.occurredAt, m.targetTransferId, m.basis, m.note, now, userId],
  );
}

/**
 * Bucht die Differenz zwischen Soll-Anteil und gebuchtem Anteil (eine SHARE-Bewegung). Gibt die Differenz zurück.
 * Wirft bei einem Buchungsfehler — der Aufrufer (Transaktion) rollt dann alles zurück.
 */
export function reconcileAgentShare(transferId: string, occurredAt?: string): number {
  if (!tableReady()) return 0;
  const t = transferRow(transferId);
  if (!t) return 0;
  const target = agentShareTarget(transferId);
  const posted = shareStateOfTransfer(transferId).share;
  const diff = R3(target.share - posted);
  if (Math.abs(diff) < EPS) return 0;
  const now = new Date().toISOString();
  const id = uuid();
  const at = occurredAt ?? now;
  const { invoiceId, mode, ...basis } = target;
  insertMovement({
    id, branchId: t.branchId, transferId, agentId: t.agentId, kind: 'SHARE', amount: diff, method: null, occurredAt: at,
    targetTransferId: null, basis: JSON.stringify({ ...basis, invoiceId, mode, postedBefore: posted }),
    note: posted === 0 ? 'Agent share' : 'Agent share recalculated (difference)',
  }, now);
  postAgentShareMovement({ id, agentId: t.agentId, transferId, kind: 'SHARE', amount: diff, occurredAt: at });
  return diff;
}

/**
 * v0.8.122 — „Correct sale date": der gebuchte Anteil wandert auf den berichtigten Tag. Jede lebende SHARE-Bewegung
 * wird an IHREM Tag gegengebucht (Hauptbuch: Spiegel des Originals) und als storniert markiert; dieselbe Summe steht
 * danach als neue SHARE-Bewegung am neuen Tag (Aufwand an Verbindlichkeit). Der Stand (Anteil, offen) bleibt gleich.
 * In der Transaktion des Aufrufers. Gibt die Zahl der verschobenen Bewegungen zurück.
 */
export function moveShareToDate(transferId: string, occurredAt: string, reason: string): number {
  if (!tableReady()) return 0;
  const t = transferRow(transferId);
  if (!t) return 0;
  const live = shareMovements({ transferId }).filter((m) => m.kind === 'SHARE' && !m.reversedAt);
  const zuVerschieben = live.filter((m) => m.occurredAt.slice(0, 10) !== occurredAt.slice(0, 10));
  if (zuVerschieben.length === 0) return 0;
  const now = new Date().toISOString();
  const userId = (() => { try { return currentUserId(); } catch { return null; } })();
  for (const m of zuVerschieben) {
    getDatabase().run('UPDATE agent_share_movements SET reversed_at = ?, reversed_by = ?, reverse_reason = ? WHERE id = ?',
      [now, userId, reason, m.id]);
    if (hasLedgerEntries('AGENT_SHARE', m.id) && !hasReversalFor('AGENT_SHARE', m.id)) {
      reverseSource('AGENT_SHARE', m.id, now, { mirrorOriginalDates: true });
    }
    const id = uuid();
    insertMovement({
      id, branchId: t.branchId, transferId, agentId: t.agentId, kind: 'SHARE', amount: m.amount, method: null, occurredAt,
      // Die Grundlage (Rechnung, Abzüge) bleibt dieselbe — die Anzeige liest sie aus der letzten SHARE-Bewegung.
      targetTransferId: null, basis: m.basis,
      note: `${m.note || 'Agent share'} — moved from ${m.occurredAt.slice(0, 10)} (sale date corrected)`,
    }, now);
    postAgentShareMovement({ id, agentId: t.agentId, transferId, kind: 'SHARE', amount: m.amount, occurredAt });
  }
  return zuVerschieben.length;
}

// ── Haken: welche Buchung betrifft eine „I collected"-Rechnung? ───────────────

function invoiceOfSource(sourceModule: SourceModule, sourceId: string, metadata: ReadonlyArray<Record<string, unknown>>): string | null {
  for (const m of metadata) {
    if (typeof m.invoiceId === 'string' && m.invoiceId) return m.invoiceId;
    if (m.relatedModule === 'invoice' && typeof m.relatedEntityId === 'string') return m.relatedEntityId;
  }
  switch (sourceModule) {
    case 'INVOICE': return sourceId;
    case 'PAYMENT': return (query('SELECT invoice_id FROM payments WHERE id = ?', [sourceId])[0]?.invoice_id as string | undefined) ?? null;
    case 'CREDIT_NOTE': return (query('SELECT invoice_id FROM credit_notes WHERE id = ?', [sourceId])[0]?.invoice_id as string | undefined) ?? null;
    case 'EXPENSE': {
      const e = query('SELECT related_module, related_entity_id FROM expenses WHERE id = ?', [sourceId])[0];
      return e && e.related_module === 'invoice' ? String(e.related_entity_id ?? '') || null : null;
    }
    default: return null;
  }
}

const RELEVANT: ReadonlySet<string> = new Set(['INVOICE', 'PAYMENT', 'CREDIT_NOTE', 'EXPENSE', 'REFUND', 'SALES_RETURN_COGS']);

/** Merkt den Abgleich eines Transfers für das Ende der äußersten Transaktion vor — scheitert er, wird nichts committet. */
export function scheduleAgentShareReconcile(transferId: string): void {
  if (!ledgerLevelOpen()) {
    // Ohne Klammer (Altpfad eines Stores): sofort, und noch einmal, wenn die laufende Folge fertig ist — dann stehen auch
    // Status/Beträge, die NACH der Buchung geschrieben werden. Der zweite Lauf bucht nur, wenn noch eine Differenz bleibt.
    reconcileAgentShare(transferId);
    queueMicrotask(() => {
      try { reconcileAgentShare(transferId); } catch (err) { console.error(`[agent-share] late reconcile of ${transferId} failed:`, err); }
    });
    return;
  }
  runAtOuterCommit(`agent-share:${transferId}`, () => {
    try { reconcileAgentShare(transferId); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Fail closed: die Rechnungsänderung darf nicht ohne den passenden Agentenanteil bestehen.
      if (ledgerLevelOpen()) markRollbackOnly(`agent share of transfer ${transferId} could not be updated: ${msg}`);
      throw err;
    }
  });
}

function onSource(sourceModule: SourceModule, sourceId: string, metadata: ReadonlyArray<Record<string, unknown>>): void {
  if (sourceModule === 'AGENT_SHARE' || !RELEVANT.has(sourceModule)) return;
  if (!tableReady()) return;
  const invoiceId = invoiceOfSource(sourceModule, sourceId, metadata);
  if (!invoiceId) return;
  const rows = query(`SELECT transfer_id FROM agent_transfer_collection WHERE invoice_id = ? AND mode = 'CUSTOMER'`, [invoiceId]);
  for (const r of rows) scheduleAgentShareReconcile(String(r.transfer_id));
}

onLedgerSourceTouched(onSource);

// ── Auszahlen, Rückzahlung, Verrechnung, Storno ───────────────────────────

export interface ShareMoneyInput {
  transferId: string;
  amount: number;
  method: ShareCashMethod;
  /** Geschäftstag JJJJ-MM-TT (Zahlungsdatum). */
  date: string;
  note?: string | null;
}

const isDate = (d: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const todayLocal = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
/** Der Tag einer Zahlung/Verrechnung: ein echter Tag, nicht in der Zukunft, nicht vor dem Buchungsstichtag dieser Datenbank. */
function assertMoneyDay(date: string, what: string): void {
  if (!isDate(date)) throw new AgentShareRejected('AGENT_SHARE_DATE_INVALID', `the ${what} date must be a day (YYYY-MM-DD)`);
  if (date > todayLocal()) throw new AgentShareRejected('AGENT_SHARE_DATE_FUTURE', `the ${what} date cannot be in the future`);
  const cutoff = accountingOpeningDate();
  if (date < cutoff) {
    throw new AgentShareRejected('CORRECTION_BEFORE_OPENING_CUTOFF',
      `the ${what} date ${date} is before the opening cut-off (${cutoff}) — nothing was changed`);
  }
}
function assertMethod(m: unknown): asserts m is ShareCashMethod {
  if (m !== 'cash' && m !== 'bank' && m !== 'benefit') throw new AgentShareRejected('AGENT_SHARE_METHOD_INVALID', 'choose cash, bank or Benefit');
}

function shareTransferOrThrow(transferId: string): TransferRow {
  const t = transferRow(transferId);
  if (!t) throw new AgentShareRejected('TRANSFER_NOT_FOUND', 'no such transfer');
  if (readCollection(transferId).mode !== 'CUSTOMER') {
    throw new AgentShareRejected('TRANSFER_NOT_I_COLLECTED', 'this transfer was not invoiced as "I collected from customer" — there is no agent share to pay');
  }
  return t;
}

function moneyMovement(kind: 'PAYMENT' | 'REPAYMENT', inp: ShareMoneyInput): AgentShareMovement {
  assertMethod(inp.method);
  const amount = R3(inp.amount);
  if (!(amount > 0)) throw new AgentShareRejected('AGENT_SHARE_AMOUNT_INVALID', 'the amount must be more than 0');
  assertMoneyDay(inp.date, 'payment');
  const t = shareTransferOrThrow(inp.transferId);
  const st = shareStateOfTransfer(inp.transferId);
  if (kind === 'PAYMENT' && amount > st.outstanding + EPS) {
    throw new AgentShareRejected('AGENT_SHARE_OVERPAY',
      `only ${Math.max(0, st.outstanding).toFixed(3)} BHD of the agent share is open — nothing was paid`);
  }
  if (kind === 'REPAYMENT' && amount > -st.outstanding + EPS) {
    throw new AgentShareRejected('AGENT_SHARE_NOTHING_TO_RECLAIM',
      `the agent owes back only ${Math.max(0, -st.outstanding).toFixed(3)} BHD on this transfer — nothing was recorded`);
  }
  const now = new Date().toISOString();
  const id = uuid();
  const occurredAt = `${inp.date}T12:00:00.000Z`;
  const m = { id, branchId: t.branchId, transferId: t.id, agentId: t.agentId, kind, amount, method: inp.method, occurredAt,
    targetTransferId: null, basis: null, note: inp.note?.trim() || (kind === 'PAYMENT' ? 'Agent share paid' : 'Agent share repaid by agent') };
  insertMovement(m, now);
  postAgentShareMovement({ id, agentId: t.agentId, transferId: t.id, kind, amount, method: inp.method, occurredAt });
  return { ...m, createdAt: now, reversedAt: null, reverseReason: null };
}

/** „Pay agent share" — voll oder teilweise, mit Zahlungsdatum und Zahlungsweg. */
export function payAgentShare(inp: ShareMoneyInput): AgentShareMovement { return moneyMovement('PAYMENT', inp); }

/** Der Agent zahlt eine Überzahlung (Rückforderung) zurück. */
export function recordAgentShareRepayment(inp: ShareMoneyInput): AgentShareMovement { return moneyMovement('REPAYMENT', inp); }

export interface ShareOffsetInput { transferId: string; targetTransferId: string; amount: number; date: string; note?: string | null }

/** Was an einer Agent-collected-Forderung (Transfer ohne Rechnung) noch offen ist — für die Verrechnung. */
export function agentCollectedOpen(targetTransferId: string): { open: number; agentId: string; customerId: string | null; ok: boolean; why?: string } {
  const r = query(
    `SELECT t.agent_id, t.status, t.invoice_id, t.settlement_amount, t.settlement_paid_amount, a.customer_id
       FROM agent_transfers t LEFT JOIN agents a ON a.id = t.agent_id WHERE t.id = ?`, [targetTransferId])[0];
  if (!r) return { open: 0, agentId: '', customerId: null, ok: false, why: 'no such transfer' };
  const agentId = String(r.agent_id ?? '');
  const customerId = r.customer_id ? String(r.customer_id) : null;
  if (readCollection(targetTransferId).mode === 'CUSTOMER') return { open: 0, agentId, customerId, ok: false, why: 'that transfer is "I collected" — the agent owes nothing on it' };
  if (String(r.status) !== 'sold') return { open: 0, agentId, customerId, ok: false, why: 'only a sold, not yet settled transfer can be offset' };
  if (r.invoice_id) return { open: 0, agentId, customerId, ok: false, why: 'that transfer already has an invoice — settle the invoice instead' };
  if (!customerId) return { open: 0, agentId, customerId, ok: false, why: 'the agent has no client record, so the sale has no booked receivable' };
  if (!hasLedgerEntries('AGENT_TRANSFER_SOLD', targetTransferId) || hasReversalFor('AGENT_TRANSFER_SOLD', targetTransferId)) {
    // Ein Umkehr-Zyklus kann wieder eine lebende Buchung haben — dann gilt die letzte.
    const live = query(`SELECT 1 FROM ledger_entries e1 WHERE e1.source_module = 'AGENT_TRANSFER_SOLD' AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
                          AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id) LIMIT 1`, [targetTransferId]);
    if (live.length === 0) return { open: 0, agentId, customerId, ok: false, why: 'that sale has no open receivable in the books' };
  }
  const open = R3(Number(r.settlement_amount ?? 0) - Number(r.settlement_paid_amount ?? 0));
  return { open, agentId, customerId, ok: open > EPS, why: open > EPS ? undefined : 'nothing is open on that transfer' };
}

/**
 * Manuelle Verrechnung: der offene Agentenanteil eines „I collected"-Transfers mindert eine offene „Agent collected"-
 * Forderung an DENSELBEN Agenten. Nie automatisch. Der Ziel-Transfer gilt um den Betrag als bezahlt.
 */
export function offsetAgentShare(inp: ShareOffsetInput): AgentShareMovement {
  const amount = R3(inp.amount);
  if (!(amount > 0)) throw new AgentShareRejected('AGENT_SHARE_AMOUNT_INVALID', 'the amount must be more than 0');
  assertMoneyDay(inp.date, 'offset');
  if (inp.transferId === inp.targetTransferId) throw new AgentShareRejected('AGENT_SHARE_OFFSET_SAME', 'a transfer cannot be offset against itself');
  const t = shareTransferOrThrow(inp.transferId);
  const st = shareStateOfTransfer(inp.transferId);
  if (amount > st.outstanding + EPS) {
    throw new AgentShareRejected('AGENT_SHARE_OVERPAY', `only ${Math.max(0, st.outstanding).toFixed(3)} BHD of the agent share is open — nothing was offset`);
  }
  const target = agentCollectedOpen(inp.targetTransferId);
  if (!target.ok) throw new AgentShareRejected('AGENT_SHARE_OFFSET_TARGET', `cannot offset: ${target.why}. Nothing was changed.`);
  if (target.agentId !== t.agentId) throw new AgentShareRejected('AGENT_SHARE_OFFSET_OTHER_AGENT', 'an offset is only possible with the SAME agent');
  if (amount > target.open + EPS) {
    throw new AgentShareRejected('AGENT_SHARE_OFFSET_TOO_MUCH', `only ${target.open.toFixed(3)} BHD is open on that transfer — nothing was offset`);
  }
  const now = new Date().toISOString();
  const id = uuid();
  const occurredAt = `${inp.date}T12:00:00.000Z`;
  const m = { id, branchId: t.branchId, transferId: t.id, agentId: t.agentId, kind: 'OFFSET' as const, amount, method: 'offset',
    occurredAt, targetTransferId: inp.targetTransferId, basis: null, note: inp.note?.trim() || 'Agent share offset against agent receivable' };
  insertMovement(m, now);
  postAgentShareMovement({ id, agentId: t.agentId, transferId: t.id, kind: 'OFFSET', amount, occurredAt,
    receivableCustomerId: target.customerId, targetTransferId: inp.targetTransferId });
  applyTargetSettlement(inp.targetTransferId, amount, now);
  return { ...m, createdAt: now, reversedAt: null, reverseReason: null };
}

export interface ReclaimOffsetInput { transferId: string; targetTransferId: string; amount: number; date: string; note?: string | null }

/**
 * Manuelle Verrechnung einer RÜCKFORDERUNG: der Agent schuldet auf Transfer X zurück (Anteil nach Retoure/Korrektur unter
 * dem Ausgezahlten), und wir schulden ihm auf Transfer Y (`I collected`, offener Anteil) — derselbe Agent. Nie automatisch,
 * kein Geld. Zwei verbundene Zeilen: an X eine Rückzahlung (method 'offset'), an Y eine Auszahlung (method 'offset');
 * Storno einer Seite storniert beide.
 */
export function offsetAgentReclaim(inp: ReclaimOffsetInput): AgentShareMovement {
  const amount = R3(inp.amount);
  if (!(amount > 0)) throw new AgentShareRejected('AGENT_SHARE_AMOUNT_INVALID', 'the amount must be more than 0');
  assertMoneyDay(inp.date, 'offset');
  if (inp.transferId === inp.targetTransferId) throw new AgentShareRejected('AGENT_SHARE_OFFSET_SAME', 'a transfer cannot be offset against itself');
  const x = shareTransferOrThrow(inp.transferId);
  const y = shareTransferOrThrow(inp.targetTransferId);
  if (y.agentId !== x.agentId) throw new AgentShareRejected('AGENT_SHARE_OFFSET_OTHER_AGENT', 'an offset is only possible with the SAME agent');
  const sx = shareStateOfTransfer(x.id);
  if (amount > -sx.outstanding + EPS) {
    throw new AgentShareRejected('AGENT_SHARE_NOTHING_TO_RECLAIM',
      `the agent owes back only ${Math.max(0, -sx.outstanding).toFixed(3)} BHD on this transfer — nothing was offset`);
  }
  const sy = shareStateOfTransfer(y.id);
  if (amount > sy.outstanding + EPS) {
    throw new AgentShareRejected('AGENT_SHARE_OFFSET_TOO_MUCH', `only ${Math.max(0, sy.outstanding).toFixed(3)} BHD of that agent share is open — nothing was offset`);
  }
  const now = new Date().toISOString();
  const idX = uuid(); const idY = uuid();
  const occurredAt = `${inp.date}T12:00:00.000Z`;
  const note = inp.note?.trim() || null;
  const mx = { id: idX, branchId: x.branchId, transferId: x.id, agentId: x.agentId, kind: 'REPAYMENT' as const, amount, method: 'offset',
    occurredAt, targetTransferId: y.id, basis: JSON.stringify({ pair: idY, ledger: true }), note: note || 'Reclaim offset against agent share' };
  const my = { id: idY, branchId: y.branchId, transferId: y.id, agentId: y.agentId, kind: 'PAYMENT' as const, amount, method: 'offset',
    occurredAt, targetTransferId: x.id, basis: JSON.stringify({ pair: idX, ledger: false }), note: note || 'Agent share offset against reclaim' };
  insertMovement(mx, now);
  insertMovement(my, now);
  postAgentShareMovement({ id: idX, agentId: x.agentId, transferId: x.id, kind: 'RECLAIM_OFFSET', amount, occurredAt, targetTransferId: y.id });
  return { ...mx, createdAt: now, reversedAt: null, reverseReason: null };
}

/** Die verbundene Zeile einer Rückforderungs-Verrechnung (oder null). */
function reclaimPair(m: AgentShareMovement): { pair: string; ledger: boolean } | null {
  if (m.method !== 'offset' || (m.kind !== 'PAYMENT' && m.kind !== 'REPAYMENT') || !m.basis) return null;
  try {
    const b = JSON.parse(m.basis) as { pair?: unknown; ledger?: unknown };
    return typeof b.pair === 'string' ? { pair: b.pair, ledger: b.ledger === true } : null;
  } catch { return null; }
}

/** Der Ziel-Transfer: um `delta` mehr (oder weniger) bezahlt — dieselben Felder wie „Settle". */
function applyTargetSettlement(targetTransferId: string, delta: number, now: string): void {
  const r = query('SELECT settlement_amount, settlement_paid_amount, settled_at FROM agent_transfers WHERE id = ?', [targetTransferId])[0];
  const total = Number(r?.settlement_amount ?? 0);
  const paid = R3(Math.max(0, Number(r?.settlement_paid_amount ?? 0) + delta));
  const full = paid >= total - 0.005;
  getDatabase().run(
    `UPDATE agent_transfers SET settlement_paid_amount = ?, settlement_status = ?, status = ?, settled_at = ?, updated_at = ? WHERE id = ?`,
    [paid, full ? 'paid' : paid > EPS ? 'partial' : 'pending', full ? 'settled' : 'sold', full ? (r?.settled_at ?? now) : null, now, targetTransferId],
  );
  trackChange('agent_transfers', targetTransferId, 'update', {});
}

/** Storno einer Auszahlung, Rückzahlung oder Verrechnung (mit Grund). Der Anteil selbst wird nie von Hand storniert. */
export function reverseAgentShareMovement(movementId: string, reason: string): AgentShareMovement {
  const why = String(reason ?? '').trim();
  if (!why) throw new AgentShareRejected('AGENT_SHARE_REASON_REQUIRED', 'a reason is required');
  const r = query('SELECT * FROM agent_share_movements WHERE id = ?', [movementId])[0];
  if (!r) throw new AgentShareRejected('AGENT_SHARE_MOVEMENT_NOT_FOUND', 'no such agent share entry');
  const m = rowToMovement(r);
  if (m.kind === 'SHARE') throw new AgentShareRejected('AGENT_SHARE_NOT_REVERSIBLE', 'the agent share itself follows the invoice — it cannot be reversed by hand');
  if (m.reversedAt) throw new AgentShareRejected('AGENT_SHARE_ALREADY_REVERSED', 'this entry was already reversed');
  if (m.kind === 'OFFSET' && m.targetTransferId) {
    const tgt = query('SELECT invoice_id FROM agent_transfers WHERE id = ?', [m.targetTransferId])[0];
    if (tgt?.invoice_id) throw new AgentShareRejected('AGENT_SHARE_OFFSET_TARGET_INVOICED', 'the offset transfer has an invoice since — undo that first');
  }
  const now = new Date().toISOString();
  const userId = (() => { try { return currentUserId(); } catch { return null; } })();
  const paar = reclaimPair(m);
  if (paar) {
    // Rückforderungs-Verrechnung: beide Seiten zusammen; das Hauptbuch hängt an der Rückzahlungsseite.
    const other = query('SELECT reversed_at FROM agent_share_movements WHERE id = ?', [paar.pair])[0];
    if (!other) throw new AgentShareRejected('AGENT_SHARE_MOVEMENT_NOT_FOUND', 'the other side of this offset is missing — nothing was changed');
    getDatabase().run('UPDATE agent_share_movements SET reversed_at = ?, reversed_by = ?, reverse_reason = ? WHERE id IN (?, ?)',
      [now, userId, why, movementId, paar.pair]);
    reverseSource('AGENT_SHARE', paar.ledger ? movementId : paar.pair, now);
    return { ...m, reversedAt: now, reverseReason: why };
  }
  getDatabase().run('UPDATE agent_share_movements SET reversed_at = ?, reversed_by = ?, reverse_reason = ? WHERE id = ?', [now, userId, why, movementId]);
  reverseSource('AGENT_SHARE', movementId, now);
  if (m.kind === 'OFFSET' && m.targetTransferId) applyTargetSettlement(m.targetTransferId, -m.amount, now);
  return { ...m, reversedAt: now, reverseReason: why };
}

// ── Übersicht je Agent (Forderungen und Verbindlichkeiten getrennt) ──────────

export interface AgentAccountSummary {
  /** Was der Agent uns aus „Agent collected"-Verkäufen noch schuldet (offene Abrechnungen ohne Rechnung). */
  receivable: number;
  /** Was wir dem Agenten aus „I collected"-Verkäufen schulden (> 0) — Rückforderungen getrennt. */
  payable: number;
  /** Was der Agent uns aus Überzahlungen zurückschuldet. */
  reclaim: number;
}

export function agentAccountSummary(agentId: string): AgentAccountSummary {
  const rec = query(
    `SELECT COALESCE(SUM(MAX(0, COALESCE(t.settlement_amount, 0) - COALESCE(t.settlement_paid_amount, 0))), 0) AS r
       FROM agent_transfers t
      WHERE t.agent_id = ? AND t.status = 'sold' AND t.invoice_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_transfer_collection c WHERE c.transfer_id = t.id AND c.mode = 'CUSTOMER')`,
    [agentId])[0];
  let payable = 0, reclaim = 0;
  const byTransfer = new Map<string, AgentShareMovement[]>();
  for (const m of shareMovements({ agentId })) {
    const list = byTransfer.get(m.transferId) ?? [];
    list.push(m); byTransfer.set(m.transferId, list);
  }
  for (const list of byTransfer.values()) {
    const o = shareStateOf(list).outstanding;
    if (o > 0) payable += o; else reclaim += -o;
  }
  return { receivable: R3(Number(rec?.r ?? 0)), payable: R3(payable), reclaim: R3(reclaim) };
}
