// ═════════════════════════════════════════════════════════════════
// v0.8.121 — „I collected from customer": der Agentenanteil vom zweiten Rechner.
//
// DIESELBE Hausfolge wie am Primary (`agent-share-house.ts`), in der Transaktion des Auftrags, mit durablem Nachweis je
// Kennung (Wiederholung = eingefrorenes Ergebnis, nichts doppelt). Der Rumpf trägt nur Kennungen, Beträge und Tage;
// WAS gebucht wird, entscheidet das Haus.
//
//   transfers.set_collection  {transferId, expectedRevision, deductVat, deductCardFees}
//   agents.share_movement     {action: 'pay'|'repay', transferId, amount, method, date, note?}
//                             {action: 'offset', transferId, targetTransferId, amount, date, note?}
//                             {action: 'offset_reclaim', transferId, targetTransferId, amount, date, note?}
//                             {action: 'reverse', movementId, reason}
//
// Gelesen wird der Anteil mit `store.agents.get` (Schlüssel `shareMovements`, je Transfer `agentShare`) — kein eigener Lesebefehl.
// ═════════════════════════════════════════════════════════════════

import { getDatabase, saveDatabaseDurably } from '@/core/db/database';
import { beginLedgerTransaction, commitLedgerTransaction, rollbackLedgerTransaction } from '@/core/ledger/posting';
import { TransferActionRejected } from '@/core/agents/transfer-rules';
import { agentShareActionInHouse, setTransferCollectionInHouse, type AgentShareAction } from '@/core/agents/agent-share-house';
import { BusinessError, registerCommand, type CommandActor } from './command-registry';
import { CommandNotEvaluated, CommandRejected, runRemoteCommand, type CommandOutcome, type EngineDeps } from './mutation-engine';
import type { CommandIdentity } from './command-ledger';
import { assertHouseBranch } from './remote-create-support';

export const OP_TRANSFERS_SET_COLLECTION = 'transfers.set_collection';
export const OP_AGENTS_SHARE_MOVEMENT = 'agents.share_movement';

/** Ein unbrauchbarer Rumpf — eine Antwort, keine Störung (vor dem Nachweis geworfen, also nicht eingefroren). */
export class AgentSharePayloadError extends Error {
  readonly code = 'AGENT_SHARE_PAYLOAD_INVALID';
  constructor(message: string) { super(message); this.name = 'AgentSharePayloadError'; }
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= 200;
function onlyKeys(raw: Record<string, unknown>, allowed: readonly string[]): void {
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) throw new AgentSharePayloadError(`unknown field: ${k}`);
}
function reqId(v: unknown, what: string): string {
  if (!isId(v)) throw new AgentSharePayloadError(`${what} is required`);
  return String(v).trim();
}
function flag(v: unknown, what: string): boolean {
  if (typeof v !== 'boolean') throw new AgentSharePayloadError(`${what} must be true or false`);
  return v;
}
function amount(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new AgentSharePayloadError('amount must be a positive number');
  return v;
}
function day(v: unknown): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new AgentSharePayloadError('date must be a day (YYYY-MM-DD)');
  return v;
}
function note(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > 500) throw new AgentSharePayloadError('note must be text (at most 500 characters)');
  return v;
}

export interface SetCollectionRequest {
  transferId: string; expectedRevision: number; deductVat: boolean; deductCardFees: boolean;
  /** Vormerkung: fehlt = unverändert, null = keine. */
  plan?: 'AGENT' | 'CUSTOMER' | null;
}

export function parseSetCollection(raw: unknown): SetCollectionRequest {
  if (!isPlain(raw)) throw new AgentSharePayloadError('payload must be an object');
  onlyKeys(raw, ['transferId', 'expectedRevision', 'deductVat', 'deductCardFees', 'collectionPlan']);
  if (raw.collectionPlan !== undefined && raw.collectionPlan !== null && raw.collectionPlan !== 'AGENT' && raw.collectionPlan !== 'CUSTOMER') {
    throw new AgentSharePayloadError('collectionPlan must be AGENT, CUSTOMER or null');
  }
  if (typeof raw.expectedRevision !== 'number' || !Number.isInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
    throw new AgentSharePayloadError('expectedRevision is required');
  }
  return {
    transferId: reqId(raw.transferId, 'transferId'), expectedRevision: raw.expectedRevision,
    deductVat: flag(raw.deductVat, 'deductVat'), deductCardFees: flag(raw.deductCardFees, 'deductCardFees'),
    ...(raw.collectionPlan !== undefined ? { plan: raw.collectionPlan as 'AGENT' | 'CUSTOMER' | null } : {}),
  };
}

export function parseShareMovement(raw: unknown): AgentShareAction {
  if (!isPlain(raw)) throw new AgentSharePayloadError('payload must be an object');
  const action = raw.action;
  if (action === 'pay' || action === 'repay') {
    onlyKeys(raw, ['action', 'transferId', 'amount', 'method', 'date', 'note']);
    if (raw.method !== 'cash' && raw.method !== 'bank' && raw.method !== 'benefit') throw new AgentSharePayloadError('method must be cash, bank or benefit');
    return { action, transferId: reqId(raw.transferId, 'transferId'), amount: amount(raw.amount), method: raw.method, date: day(raw.date), note: note(raw.note) };
  }
  if (action === 'offset' || action === 'offset_reclaim') {
    onlyKeys(raw, ['action', 'transferId', 'targetTransferId', 'amount', 'date', 'note']);
    return {
      action, transferId: reqId(raw.transferId, 'transferId'), targetTransferId: reqId(raw.targetTransferId, 'targetTransferId'),
      amount: amount(raw.amount), date: day(raw.date), note: note(raw.note),
    };
  }
  if (action === 'reverse') {
    onlyKeys(raw, ['action', 'movementId', 'reason']);
    if (typeof raw.reason !== 'string' || !raw.reason.trim() || raw.reason.length > 500) throw new AgentSharePayloadError('a reason is required');
    return { action, movementId: reqId(raw.movementId, 'movementId'), reason: raw.reason };
  }
  throw new AgentSharePayloadError('action must be pay, repay, offset, offset_reclaim or reverse');
}

function deps(): EngineDeps {
  return {
    db: getDatabase() as never,
    begin: beginLedgerTransaction,
    commit: commitLedgerTransaction,
    rollback: rollbackLedgerTransaction,
    durableSave: saveDatabaseDurably,
    now: () => new Date().toISOString(),
  };
}

function inHouse<T>(fn: () => T): T {
  try { return fn(); } catch (err) {
    // AgentShareRejected ist ein TransferActionRejected — ein fachliches Nein, eingefroren.
    if (err instanceof TransferActionRejected) throw new CommandRejected(err.code, err.message);
    throw err;
  }
}

export function runSetCollection(d: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseSetCollection(raw);
  return runRemoteCommand(d, identity, () => {
    assertHouseBranch(identity);
    return inHouse(() => setTransferCollectionInHouse(req.transferId, req, identity.branchId, {
      expectedRevision: req.expectedRevision, actor: { userId: identity.userId, branchId: identity.branchId },
    })) as unknown as Record<string, unknown>;
  });
}

export function runShareMovement(d: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseShareMovement(raw);
  return runRemoteCommand(d, identity, () => {
    assertHouseBranch(identity);
    return inHouse(() => agentShareActionInHouse(req, identity.branchId, {
      actor: { userId: identity.userId, branchId: identity.branchId },
    })) as unknown as Record<string, unknown>;
  });
}

async function execute(
  run: (d: EngineDeps, identity: CommandIdentity, raw: unknown) => Promise<CommandOutcome>,
  op: string,
  payload: unknown,
  actor?: CommandActor,
): Promise<Record<string, unknown>> {
  if (!actor) throw new Error(`${op} needs an authenticated identity`);
  const body = (payload as { input?: unknown } | null)?.input ?? payload;
  let outcome: CommandOutcome;
  try {
    outcome = await run(deps(), { ...actor, op }, body);
  } catch (err) {
    if (err instanceof AgentSharePayloadError) throw new BusinessError(err.code, err.message);
    throw err;
  }
  if (outcome.kind === 'rejected') {
    if (!outcome.frozen) throw new CommandNotEvaluated(outcome.code, outcome.message);
    throw new BusinessError(outcome.code, outcome.message);
  }
  return { ...(outcome.value as Record<string, unknown>), replayed: outcome.replayed };
}

registerCommand(OP_TRANSFERS_SET_COLLECTION, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runSetCollection, OP_TRANSFERS_SET_COLLECTION, payload, actor),
});
registerCommand(OP_AGENTS_SHARE_MOVEMENT, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(runShareMovement, OP_AGENTS_SHARE_MOVEMENT, payload, actor),
});
