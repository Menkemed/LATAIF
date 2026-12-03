// ═════════════════════════════════════════════════════════════════
// v0.8.123 — „Change payment method" vom zweiten Rechner.
//
// DIESELBE Hausfolge wie am Primary (`payment-method-change.ts`), in der Transaktion des Auftrags, mit durablem
// Nachweis je Kennung (Wiederholung = eingefrorenes Ergebnis, nichts doppelt). Der Rumpf trägt nur Art, Kennung,
// neuen Weg, Kartenart, Grund und die gesehene Fassung; WAS gebucht wird, entscheidet das Haus.
//
//   payments.change_method  {kind: purchase|expense|invoice|repair|order, paymentId, newMethod: cash|bank|benefit|card,
//                            cardBrand?: normal|amex|debit (nur bei card), reason, expectedRevision?}
// ═════════════════════════════════════════════════════════════════

import { getDatabase, saveDatabaseDurably } from '@/core/db/database';
import { beginLedgerTransaction, commitLedgerTransaction, rollbackLedgerTransaction } from '@/core/ledger/posting';
import { InvoiceActionRejected } from '@/core/invoices/invoice-cancel';
import {
  changePaymentMethodInHouse, PaymentMethodChangeRejected, PAYMENT_KINDS, MONEY_METHODS,
  type PaymentMethodChangeRequest, type PaymentKind, type MoneyMethod,
} from '@/core/payments/payment-method-change';
import { BusinessError, registerCommand, type CommandActor } from './command-registry';
import { CommandNotEvaluated, CommandRejected, runRemoteCommand, type CommandOutcome, type EngineDeps } from './mutation-engine';
import type { CommandIdentity } from './command-ledger';
import { assertHouseBranch } from './remote-create-support';

// Bewusst als Literal (gleich `payment-method-house.ts`): der Befehl zieht keine Masken-Stores in die Brücke.
export const OP_PAYMENTS_CHANGE_METHOD = 'payments.change_method';

/** Ein unbrauchbarer Rumpf — eine Antwort, keine Störung (vor dem Nachweis geworfen, also nicht eingefroren). */
export class PaymentMethodPayloadError extends Error {
  readonly code = 'PAYMENT_METHOD_PAYLOAD_INVALID';
  constructor(message: string) { super(message); this.name = 'PaymentMethodPayloadError'; }
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const BRANDS = ['normal', 'amex', 'debit'] as const;

export function parseChangePaymentMethod(raw: unknown): PaymentMethodChangeRequest {
  if (!isPlain(raw)) throw new PaymentMethodPayloadError('payload must be an object');
  for (const k of Object.keys(raw)) {
    if (!['kind', 'paymentId', 'newMethod', 'cardBrand', 'reason', 'expectedRevision'].includes(k)) {
      throw new PaymentMethodPayloadError(`unknown field: ${k}`);
    }
  }
  if (!(PAYMENT_KINDS as readonly unknown[]).includes(raw.kind)) {
    throw new PaymentMethodPayloadError(`kind must be ${PAYMENT_KINDS.join(', ')}`);
  }
  if (typeof raw.paymentId !== 'string' || !raw.paymentId.trim() || raw.paymentId.length > 200) {
    throw new PaymentMethodPayloadError('paymentId is required');
  }
  if (!(MONEY_METHODS as readonly unknown[]).includes(raw.newMethod)) {
    throw new PaymentMethodPayloadError(`newMethod must be ${MONEY_METHODS.join(', ')}`);
  }
  if (raw.cardBrand !== undefined && raw.cardBrand !== null) {
    if (raw.newMethod !== 'card') throw new PaymentMethodPayloadError('cardBrand only goes with card');
    if (!(BRANDS as readonly unknown[]).includes(raw.cardBrand)) throw new PaymentMethodPayloadError('cardBrand must be normal, amex or debit');
  }
  if (typeof raw.reason !== 'string' || raw.reason.length > 500) {
    throw new PaymentMethodPayloadError('reason must be text (at most 500 characters)');
  }
  if (raw.expectedRevision !== undefined && raw.expectedRevision !== null
    && (typeof raw.expectedRevision !== 'number' || !Number.isInteger(raw.expectedRevision) || raw.expectedRevision < 0)) {
    throw new PaymentMethodPayloadError('expectedRevision must be a whole number');
  }
  return {
    kind: raw.kind as PaymentKind,
    paymentId: raw.paymentId.trim(),
    newMethod: raw.newMethod as MoneyMethod,
    ...(raw.newMethod === 'card' ? { cardBrand: (raw.cardBrand ?? 'normal') as 'normal' | 'amex' | 'debit' } : {}),
    reason: raw.reason,
    ...(typeof raw.expectedRevision === 'number' ? { expectedRevision: raw.expectedRevision } : {}),
  };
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

export function runChangePaymentMethod(d: EngineDeps, identity: CommandIdentity, raw: unknown): Promise<CommandOutcome> {
  const req = parseChangePaymentMethod(raw);
  return runRemoteCommand(d, identity, () => {
    assertHouseBranch(identity);
    try {
      return changePaymentMethodInHouse(req, { branchId: identity.branchId, userId: identity.userId, now: d.now() }) as unknown as Record<string, unknown>;
    } catch (err) {
      // Fachliches Nein (auch Stichtag / gemeldetes Quartal = InvoiceActionRejected, VatPeriodFiled) — eingefroren.
      if (err instanceof PaymentMethodChangeRejected || err instanceof InvoiceActionRejected) {
        throw new CommandRejected((err as { code: string }).code, err.message);
      }
      throw err;
    }
  });
}

async function execute(payload: unknown, actor?: CommandActor): Promise<Record<string, unknown>> {
  const op = OP_PAYMENTS_CHANGE_METHOD;
  if (!actor) throw new Error(`${op} needs an authenticated identity`);
  const body = (payload as { input?: unknown } | null)?.input ?? payload;
  let outcome: CommandOutcome;
  try {
    outcome = await runChangePaymentMethod(deps(), { ...actor, op }, body);
  } catch (err) {
    if (err instanceof PaymentMethodPayloadError) throw new BusinessError(err.code, err.message);
    throw err;
  }
  if (outcome.kind === 'rejected') {
    if (!outcome.frozen) throw new CommandNotEvaluated(outcome.code, outcome.message);
    throw new BusinessError(outcome.code, outcome.message);
  }
  return { ...(outcome.value as Record<string, unknown>), replayed: outcome.replayed };
}

registerCommand(OP_PAYMENTS_CHANGE_METHOD, {
  kind: 'mutation',
  handler: (payload, actor?: CommandActor) => execute(payload, actor),
});
