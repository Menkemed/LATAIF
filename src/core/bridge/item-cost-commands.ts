// ════════════════════════════════════════════════════════════════════════════
// ADDITIONAL COSTS & ITEM HISTORY (Owner 11.12.2026) — die Fernbefehle der Karte „Costs & History" am Artikel.
//
// PC2 schickt nur Absicht (Artikel, Kategorie, Betrag, Aufteilung, action_id …). Ausgabe, Buchung, Zuordnung, Protokoll und
// das Replay einer schon ausgeführten action_id macht am Primary DIESELBE Hausfolge wie die Maske des Primary
// (`core/products/item-costs.ts`), in der Transaktion des Auftrags. Die Rolle kommt aus dem geprüften Absender:
// `command-permissions` verlangt ADMIN/MANAGER, die Hausfolge prüft es noch einmal. Ein fachliches Nein
// (`ItemCostRejected`) wird zum eingefrorenen Urteil.
// ════════════════════════════════════════════════════════════════════════════
import { remoteReadContext } from '@/core/data/read-context';
import { CommandNotEvaluated, CommandRejected, runRemoteCommand, type CommandOutcome } from './mutation-engine';
import { BusinessError, registerCommand, type CommandActor, type CommandResult } from './command-registry';
import { assertHouseBranch } from './remote-create-support';
import { OP_ITEM_COSTS_PRODUCT_GET } from './store-read-ops';
import { stockDeps } from './stock-adjustment-commands';
import {
  ITEM_COST_KEYS, ItemCostRejected, OP_ITEM_COSTS_CHANGE, changeItemCostsInHouse, itemCostsFor,
} from '@/core/products/item-costs';

export { OP_ITEM_COSTS_CHANGE, OP_ITEM_COSTS_PRODUCT_GET };

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function only(raw: unknown): Record<string, unknown> {
  if (!isPlain(raw)) throw new BusinessError('ITEM_COST_PAYLOAD_INVALID', 'payload must be an object');
  for (const k of Object.keys(raw)) {
    if (!(ITEM_COST_KEYS as readonly string[]).includes(k)) {
      throw new BusinessError('ITEM_COST_PAYLOAD_INVALID', `unknown field: ${k} — the primary decides bookings and shares`);
    }
  }
  return raw;
}

registerCommand(OP_ITEM_COSTS_CHANGE, {
  kind: 'mutation',
  handler: async (payload, actor?: CommandActor) => {
    if (!actor) throw new Error(`${OP_ITEM_COSTS_CHANGE} needs an authenticated identity`);
    const input = only((payload as { input?: unknown } | null)?.input ?? payload);
    const deps = stockDeps();
    const identity = { ...actor, op: OP_ITEM_COSTS_CHANGE };
    const role = (actor as { role?: string }).role;
    const outcome: CommandOutcome = await runRemoteCommand(deps, identity, () => {
      assertHouseBranch(identity);
      try {
        return changeItemCostsInHouse(input, { branchId: identity.branchId, userId: identity.userId, now: deps.now(), role }) as unknown as Record<string, unknown>;
      } catch (err) {
        if (err instanceof ItemCostRejected) throw new CommandRejected(err.code, err.message);
        throw err;
      }
    });
    if (outcome.kind === 'rejected') {
      if (!outcome.frozen) throw new CommandNotEvaluated(outcome.code, outcome.message);
      throw new BusinessError(outcome.code, outcome.message);
    }
    return { ...(outcome.value as Record<string, unknown>), replayed: outcome.replayed };
  },
});

interface Envelope { readonly actor?: { tenantId?: string; branchId?: string; userId?: string; role?: string }; readonly input?: Record<string, unknown> }

registerCommand(OP_ITEM_COSTS_PRODUCT_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = remoteReadContext(actor ?? (payload as Envelope | null)?.actor);
    const input = (payload as Envelope | null)?.input ?? {};
    const productId = input.productId;
    if (typeof productId !== 'string' || productId.trim() === '') throw new BusinessError('INPUT_REQUIRED', 'productId is required');
    return { data: { ...itemCostsFor(ctx, productId, { choices: input.choices, lookupSku: input.lookupSku }) } };
  },
});
