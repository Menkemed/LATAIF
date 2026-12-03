// ════════════════════════════════════════════════════════════════════════════
// v0.8.121 — „I collected from customer": die Handlungen am Agentenanteil, EINE Folge für Primary und PC2.
//
//   • `setTransferCollectionInHouse` — die beiden Abzüge (Deduct VAT / Deduct Credit Card Fees) am Transfer festlegen
//     (beim Transfer, nach dem Verkauf, und nach „Create Invoice" mit „I collected": dann nur Differenzbuchung);
//   • `agentShareActionInHouse` — Pay agent share, Rückzahlung einer Überzahlung, manuelle Verrechnung, Storno.
//
// Beide laufen in der Transaktion des Aufrufers (`…OnPrimary` bzw. der Fernbefehl); jede abgefangene Buchung und jeder
// nicht geschriebene Abgleich-Eintrag bricht die GANZE Handlung ab. Die Regeln selbst stehen in `agent-share.ts`.
// ════════════════════════════════════════════════════════════════════════════
import { query, currentBranchId } from '@/core/db/helpers';
import { saveDatabaseDurably } from '@/core/db/database';
import { beginLedgerTransaction, commitLedgerTransaction, rollbackLedgerTransaction, watchLedgerPosts } from '@/core/ledger/posting';
import { logAuditOrThrow } from '@/core/audit/audit-log';
import { runExclusive } from '@/core/bridge/command-scheduler';
import { watchSyncTracks } from '@/core/sync/sync-service';
import { useAgentStore } from '@/stores/agentStore';
import {
  AgentShareRejected, offsetAgentReclaim, offsetAgentShare, payAgentShare, readCollection, reconcileAgentShare, recordAgentShareRepayment,
  reverseAgentShareMovement, shareStateOfTransfer, writeCollection,
  type AgentShareMovement, type CollectionMode, type ShareCashMethod,
} from './agent-share';

export interface AuditActor { userId?: string; branchId?: string }

function transferInBranch(transferId: string, branchId: string): Record<string, unknown> {
  const r = query('SELECT id, revision, status, invoice_id, agent_id FROM agent_transfers WHERE id = ? AND branch_id = ?', [transferId, branchId])[0];
  if (!r) throw new AgentShareRejected('TRANSFER_NOT_FOUND', 'no such transfer in this branch');
  return r;
}

function assertRevision(row: Record<string, unknown>, expectedRevision: number | undefined): void {
  if (expectedRevision !== undefined && Number(row.revision ?? 0) !== expectedRevision) {
    throw new AgentShareRejected('RECORD_CHANGED',
      `this transfer changed since you opened it (you saw ${expectedRevision}, it is now ${Number(row.revision ?? 0)}) — reopen it`);
  }
}

// ── Die beiden Abzüge ─────────────────────────────────────────────────────

export interface CollectionFlags {
  deductVat: boolean; deductCardFees: boolean;
  /** Vormerkung der Abrechnungsart: fehlt = unverändert, null = keine Vormerkung. Nur vor der Rechnung änderbar. */
  plan?: CollectionMode | null;
}
export interface CollectionSet extends CollectionFlags { transferId: string; changed: boolean; shareDelta: number; plannedMode: CollectionMode | null }

/**
 * Die Abzüge festlegen. Gilt AUSSCHLIESSLICH für „I collected from customer": solange der Transfer keine Rechnung hat, ist es
 * die Vorwahl für „Create Invoice"; nach einer „I collected"-Rechnung wird der Anteil neu gerechnet (nur die Differenz gebucht,
 * eine Überzahlung wird zur Rückforderung). Ein mit „Agent collected" umgewandelter oder stornierter Transfer: Nein.
 */
export function setTransferCollectionInHouse(
  transferId: string, flags: CollectionFlags, branchId: string, opts: { expectedRevision?: number; actor?: AuditActor } = {},
): CollectionSet {
  const row = transferInBranch(transferId, branchId);
  assertRevision(row, opts.expectedRevision);
  const status = String(row.status ?? '');
  if (status === 'cancelled' || status === 'returned') {
    throw new AgentShareRejected('TRANSFER_CLOSED', `this transfer is "${status}" — there is no sale to set deductions for`);
  }
  const cur = readCollection(transferId);
  if (row.invoice_id && cur.mode !== 'CUSTOMER') {
    throw new AgentShareRejected('TRANSFER_AGENT_COLLECTED',
      'this transfer was invoiced as "Agent collected" — the deductions apply only to "I collected from customer"');
  }
  const want = { deductVat: flags.deductVat === true, deductCardFees: flags.deductCardFees === true };
  const plannedMode = flags.plan !== undefined ? flags.plan : cur.plannedMode;
  if (plannedMode !== cur.plannedMode && row.invoice_id) {
    throw new AgentShareRejected('TRANSFER_ALREADY_INVOICED',
      'this transfer already has an invoice — who collected can only be changed before "Create Invoice"');
  }
  if (cur.deductVat === want.deductVat && cur.deductCardFees === want.deductCardFees && plannedMode === cur.plannedMode) {
    return { transferId, ...want, plannedMode, changed: false, shareDelta: 0 };
  }
  const buchung = watchLedgerPosts('agent share deductions');
  const abgleich = watchSyncTracks('agent share deductions');
  writeCollection(transferId, { ...want, plannedMode });
  const flagsMoved = cur.deductVat !== want.deductVat || cur.deductCardFees !== want.deductCardFees;
  const shareDelta = flagsMoved && cur.mode === 'CUSTOMER' && cur.invoiceId ? reconcileAgentShare(transferId) : 0;
  if (flagsMoved) {
    logAuditOrThrow({
      module: 'Agent', entityType: 'agent_transfers', entityId: transferId, action: 'UPDATE', field: 'agent_share_deductions',
      oldValue: { deductVat: cur.deductVat, deductCardFees: cur.deductCardFees },
      newValue: { ...want, shareDelta }, actor: opts.actor,
    });
  }
  if (plannedMode !== cur.plannedMode) {
    logAuditOrThrow({
      module: 'Agent', entityType: 'agent_transfers', entityId: transferId, action: 'UPDATE', field: 'collection_plan',
      oldValue: cur.plannedMode, newValue: plannedMode, actor: opts.actor,
    });
  }
  buchung();
  abgleich();
  return { transferId, ...want, plannedMode, changed: true, shareDelta };
}

// ── Zahlungen, Rückforderung, Verrechnung, Storno ──────────────────────────

export type AgentShareAction =
  | { action: 'pay' | 'repay'; transferId: string; amount: number; method: ShareCashMethod; date: string; note?: string | null }
  | { action: 'offset'; transferId: string; targetTransferId: string; amount: number; date: string; note?: string | null }
  /** Rückforderung dieses Transfers mit dem offenen Agentenanteil eines anderen „I collected"-Transfers verrechnen. */
  | { action: 'offset_reclaim'; transferId: string; targetTransferId: string; amount: number; date: string; note?: string | null }
  | { action: 'reverse'; movementId: string; reason: string };

export interface AgentShareActionDone {
  movement: AgentShareMovement;
  transferId: string;
  outstanding: number;
}

export function agentShareActionInHouse(a: AgentShareAction, branchId: string, opts: { actor?: AuditActor } = {}): AgentShareActionDone {
  let transferId: string;
  if (a.action === 'reverse') {
    const m = query('SELECT transfer_id, branch_id FROM agent_share_movements WHERE id = ?', [a.movementId])[0];
    if (!m || String(m.branch_id ?? '') !== branchId) throw new AgentShareRejected('AGENT_SHARE_MOVEMENT_NOT_FOUND', 'no such agent share entry in this branch');
    transferId = String(m.transfer_id);
  } else {
    transferId = a.transferId;
    transferInBranch(transferId, branchId);
    if (a.action === 'offset' || a.action === 'offset_reclaim') transferInBranch(a.targetTransferId, branchId);
  }
  const buchung = watchLedgerPosts(`agent share ${a.action}`);
  const abgleich = watchSyncTracks(`agent share ${a.action}`);
  let movement: AgentShareMovement;
  if (a.action === 'reverse') movement = reverseAgentShareMovement(a.movementId, a.reason);
  else if (a.action === 'offset') movement = offsetAgentShare(a);
  else if (a.action === 'offset_reclaim') movement = offsetAgentReclaim(a);
  else movement = a.action === 'pay' ? payAgentShare(a) : recordAgentShareRepayment(a);
  logAuditOrThrow({
    module: 'Agent', entityType: 'agent_share_movements', entityId: movement.id,
    action: a.action === 'reverse' ? 'STATUS_CHANGE' : 'PAYMENT',
    newValue: {
      action: a.action, kind: movement.kind, transferId, amount: movement.amount, method: movement.method,
      occurredAt: movement.occurredAt, targetTransferId: movement.targetTransferId, reason: a.action === 'reverse' ? a.reason : undefined,
    },
    actor: opts.actor,
  });
  buchung();
  abgleich();
  return { movement, transferId, outstanding: shareStateOfTransfer(transferId).outstanding };
}

// ── Am Primary ─────────────────────────────────────────────────────────────

function frisch(): void {
  useAgentStore.getState().loadAgents();
  useAgentStore.getState().loadTransfers();
}

function amPrimary<T>(work: () => T): Promise<T> {
  return runExclusive(async () => {
    beginLedgerTransaction();
    let out: T;
    try {
      out = work();
      commitLedgerTransaction();
    } catch (e) {
      rollbackLedgerTransaction();
      frisch();
      throw e;
    }
    await saveDatabaseDurably();
    frisch();
    return out;
  });
}

export function setTransferCollectionOnPrimary(transferId: string, flags: CollectionFlags, expectedRevision?: number): Promise<CollectionSet> {
  return amPrimary(() => setTransferCollectionInHouse(transferId, flags, currentBranchId(), { expectedRevision }));
}

export function agentShareActionOnPrimary(a: AgentShareAction): Promise<AgentShareActionDone> {
  return amPrimary(() => agentShareActionInHouse(a, currentBranchId()));
}

// ── Die Rümpfe des zweiten Rechners ─────────────────────────────────────────

export function transferCollectionBody(t: { id: string; revision?: number }, flags: CollectionFlags): Record<string, unknown> {
  return {
    transferId: t.id, expectedRevision: t.revision, deductVat: flags.deductVat === true, deductCardFees: flags.deductCardFees === true,
    ...(flags.plan !== undefined ? { collectionPlan: flags.plan } : {}),
  };
}

export function agentShareActionBody(a: AgentShareAction): Record<string, unknown> {
  return { ...a };
}
