// CENTRAL-C1 — welche Aufträge dieser Renderer überhaupt annimmt.
//
// Die Netzwerkseite nennt einen Namen. Dieser Name darf niemals ein JavaScript-Funktionsname sein
// und niemals frei gewählt: hier steht eine feste Liste, und was nicht darin steht, wird abgewiesen,
// bevor irgendetwas läuft. Rust prüft dieselbe Liste ein zweites Mal, bevor es überhaupt sendet —
// zwei Riegel, weil das Netz auf der anderen Seite liegt.
//
// C1 registriert absichtlich EINE Operation: eine Probe. Sie beweist den ganzen Weg (Anfrage →
// Warteschlange → Ausführung → Antwort → HTTP) und rührt keine Geschäftsdaten an. Rechnung,
// Verkauf, Einkauf, Transfer und Kommission kommen erst, wenn Transaktionsgrenzen und die vier
// Alt-Nummernkreise stehen.

import { runExclusive, businessWriteScheduler } from './command-scheduler';
import { DURABILITY_DEGRADED, DurabilityError, requireDurableOrFail } from './durability-state';
import { TRANSACTION_UNHEALTHY, TransactionUnhealthyError, assertTransactionHealthy } from '../db/transaction-health';
import { CommandNotEvaluated, CommandRejected } from './mutation-engine';
import { paymentOpForPayload, permissionForOp, requiredPermissionLabel, roleMayRunOp } from './command-permissions';
import { maintenanceGateActive, maintenanceRefusal } from './maintenance-gate';

/** Was ein Auftrag zurückgeben darf. */
export type CommandResult = { readonly [k: string]: unknown };

/** Ein fachliches Nein — kein Fehler des Systems, sondern eine Antwort. */
export class BusinessError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BusinessError';
    this.code = code;
  }
}

/**
 * Wer einen Auftrag verantwortet — vom AUTHENTIFIZIERTEN Absender, durch Rust gereicht, nie aus
 * dem Rumpf. Eine Auskunft braucht sie nicht; eine Buchung schon: der durable Nachweis wird auf
 * genau diese Kennung geschlüsselt.
 */
export interface CommandActor {
  commandId: string;
  tenantId: string;
  branchId: string;
  userId: string;
  payloadHash: string;
  /**
   * CENTRAL-C4 — die Rolle des Fragenden, aus denselben geprueften Anspruechen wie Mandant,
   * Filiale und Benutzer. Sie ist ausdruecklich NICHT Teil der Bindung des durablen Nachweises
   * (die bleibt Kennung + Mandant + Filiale + Benutzer + Operation + Rumpf-Fingerabdruck) —
   * sie entscheidet nur, OB dieser Auftrag ueberhaupt laufen darf.
   */
  role?: string;
}

export type CommandHandler = (payload: unknown, actor?: CommandActor) => Promise<CommandResult> | CommandResult;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Rust prüft die Kennung bereits, bevor es sendet. Hier steht der zweite Riegel — dieselbe
 * Begründung wie bei der Namensliste: was über das Netz kommt, wird zweimal geprüft.
 */
export function isUsableActor(a: CommandActor | undefined): a is CommandActor {
  return !!a && UUID.test(a.commandId) && !!a.tenantId && !!a.branchId && !!a.userId && !!a.payloadHash;
}

/**
 * Welche Art von Auftrag das ist. Absichtlich eine KLASSE und kein Name: eine Sperre gegen fünf
 * bekannte Namen hätte ein später hinzugefügtes `invoice.save` einfach durchgelassen.
 *
 *   • `probe` — beweist den Weg, rührt nichts an.
 *   • `read`  — liest, läuft parallel.
 *   • `mutation` — verändert Geschäftsdaten.
 */
export type CommandClass = 'probe' | 'read' | 'mutation';

/**
 * CENTRAL-C3B — welche verändernden Fernaufträge es gibt. NAMENTLICH, nicht als Schalter.
 *
 * In C3A stand hier ein `REMOTE_MUTATIONS_ENABLED = false`. Dieses Tor auf `true` zu drehen wäre
 * bequem und falsch gewesen: es hätte in einem Zug JEDE künftige `kind: 'mutation'` registrierbar
 * gemacht — auch ein später hinzugefügtes `products.create` oder `invoice.delete`, das nie
 * jemand geprüft hat. Freigegeben wird deshalb ein NAME, und die Liste ist so lang wie die Zahl
 * der Operationen, die wirklich durchdacht sind.
 *
 * Wer eine weitere Mutation freischalten will, kommt an dieser Liste vorbei — und damit an der
 * Frage, ob ihr Weg dieselben Beweise hat wie dieser: durabler Nachweis in derselben Transaktion,
 * Bestandsprüfung vor der Wirkung, eingefrorenes Urteil, Wiederholung ohne zweite Wirkung.
 */
export const ALLOWED_MUTATIONS: readonly string[] = [
  'invoices.create',
  'customers.create', 'customers.update',
  'products.create', 'products.update',
  'invoices.update', 'invoices.record_payment',
  'purchases.create',
  'consignments.create', 'consignments.update',
  'orders.create', 'orders.update',
  'repairs.create', 'repairs.update',
  'transfers.create', 'transfers.update', 'transfers.mark_returned',
  'invoices.apply_credit', 'invoices.update_payment', 'invoices.delete_payment',
  'orders.convert_to_invoice',
  'consignments.record_payout',
  'transfers.mark_sold', 'transfers.mark_settled',
  // CENTRAL-C3H — die sechzehn Aktionen, die C3G ausdruecklich als `B_DEFERRED` liegen liess.
  // Jede von ihnen stand in der geprueften Matrix, keine kam dazu, und keine Klasse-C-Aktion ist
  // dabei. Der Grund, warum sie ueberhaupt noch fehlten, steht in `lifecycle-commands.ts`: die
  // Umwandlung eines Auftrags war freigegeben, das Tor davor (`orders.update_status`) nicht —
  // der Weg endete in einer Sackgasse.
  'returns.create', 'returns.approve', 'returns.refund', 'returns.record_refund_payment',
  'orders.update_status', 'orders.add_payment', 'orders.delete_payment',
  'consignments.record_sale', 'consignments.mark_returned',
  'repairs.update_status', 'repairs.create_invoice',
  'repairs.add_line', 'repairs.update_line', 'repairs.cancel_line',
  'transfers.convert_to_invoice', 'transfers.convert_many_to_invoice',
  // CENTRAL-UI-PARITY R5F.1 — der Rechnungsstorno, die EINE ausdrücklich freigegebene neue Buchung.
  'invoices.cancel',
  // CENTRAL-UI-PARITY R6C — Stammdaten: eine fachliche Aktion, ein Name (drei „+ New Supplier" sind
  // EIN `suppliers.create`; „Deactivate" ist `suppliers.update` mit dem Zielwert).
  'suppliers.create', 'suppliers.update', 'agents.update',
  'partners.create', 'partners.update', 'employees.create', 'employees.update',
  // CENTRAL-UI-PARITY R6C — die Inventur über den Primary: Lauf beginnen, Arbeitsblatt speichern,
  // Lauf abschließen, und der Einzel-Check am Artikel. Keine davon ändert Bestand oder Hauptbuch.
  'inventory.start', 'inventory.save', 'inventory.finish', 'inventory.record_check',
  // CENTRAL-UI-PARITY R6D — Steuer, Bank, Gesellschafter, Darlehen: eine fachliche Absicht, ein Name.
  // „Einlage", „Entnahme" und „Gewinnverteilung" sind EINE Geldbewegung eines Gesellschafters mit Art.
  'tax.record_payment', 'banking.transfer', 'partners.record_tx',
  'debts.create', 'debts.update', 'debts.record_payment',
  // R6D — Ausgaben, Vorlagen, Einkaufszahlung, Lieferant bezahlen/Guthaben. „Pay" an vier Stellen
  // (Ausgabenliste, Lieferant, Auftrag, Reparatur) ist EIN `expenses.record_payment`; „Pausieren"
  // ist `expenses.template_update` mit dem Zielwert.
  'expenses.create', 'expenses.update', 'expenses.record_payment',
  'expenses.template_create', 'expenses.template_update',
  'purchases.record_payment', 'purchases.apply_credit',
  'suppliers.pay', 'suppliers.apply_credit', 'suppliers.refund_credit',
  // R6D — Gold: EINE Abrechnung je Gold-Topf (Verbindlichkeit beim Werkstattlieferanten,
  // Kundengold), die Art der Abrechnung ist ein Feld. Kosten/Material mit Gold-Schuld.
  'gold.payables.settle', 'gold.customer_credits.settle',
  'repairs.record_gold_usage', 'repairs.add_material',
  'orders.add_cost', 'orders.remove_cost',
  // R6D — Edelmetall und Schrotthandel. „Verkaufen" und „Schmelzen" sind ein Zustandswechsel.
  'metals.create', 'metals.update_status', 'metals.set_spot_price',
  'scrap_trades.create', 'scrap_trades.update', 'scrap_trades.cancel',
  // CENTRAL-UI-PARITY R6E — das Angebot: EINE fachliche Speicherung (Kopf und Positionen zusammen),
  // EIN Zustandswechsel (senden/annehmen/ablehnen), EINE Umwandlung über den Rechnungsweg des Hauses.
  'offers.create', 'offers.update', 'offers.set_status', 'offers.convert_to_invoice',
  // R6E — Rechnungs-Lebenszyklus: das Butterfly-Kennzeichen, der Retourenstorno, die Rücknahme einer
  // Transfer-Umwandlung (Storno statt Löschen) und das Nachrichtenprotokoll am Kunden.
  'invoices.set_butterfly', 'returns.cancel', 'transfers.undo_convert', 'customers.log_message',
  // CENTRAL-UI-PARITY R6F — Einkauf zurückgeben/stornieren, Inbox-Foto verwerfen; der Auftrag (Storno mit Geld,
  // Zeilenstatus, „beim Lieferanten bestellt", Position bearbeiten); die Kommission nach dem Verkauf; die
  // Produktion; Aufgaben und Dokumente. „Löschen" bleibt Primary-only.
  'purchases.return_to_supplier', 'purchases.cancel', 'purchases.dismiss_inbox',
  'orders.cancel', 'orders.update_line_status', 'orders.mark_line_ordered', 'orders.update_line',
  'consignments.return_after_sale', 'consignments.cancel_sale',
  'production.create', 'tasks.create', 'tasks.update', 'documents.upload', 'documents.set_ocr',
  // POST-PARITY R7A (PP-2) — der Fertigungsabschluss: Arbeit und Gemeinkosten eines bestätigten Belegs
  // genau einmal als Ausgabe (bar bezahlt) gebucht, Beleg COMPLETED — an beiden Rechnern dieselbe Hausfolge.
  'production.complete',
  // MEDIA-INBOX — das Telefon legt einen Posteingangs-Eintrag an. Vorher war das ein allgemeiner
  // Abgleich-Push mit einer Daten-URL in der Zeile, an jeder Geschäftsregel vorbei; jetzt ist es
  // eine benannte Handlung mit geprüftem Absender, Filiale, Auftragskennung und Medienreferenz.
  // Sie steht am ENDE: die Liste wächst chronologisch, und ihre Reihenfolge ist Vertrag.
  'purchase_inbox.create',
  // PARTNER-ITEMS — Geld gemeinsam gekaufter Artikel vom zweiten Rechner: Beitrag/Auszahlung,
  // (Nach-)Abrechnung eines Verkaufs, Verrechnung zweier Artikel, Storno einer Partnerbuchung. Alle
  // buchen am Primary in der Transaktion des Auftrags (partner-item-commands.ts).
  'partner_items.record_movement', 'partner_items.settle_sale', 'partner_items.offset', 'partner_items.cancel_movement',
  // PARTNER-ITEMS — Übernahme durch LATAIF und Partnerwechsel der unverkauften Stücke (zum aktuellen
  // Lager-Einstand, ohne Geldbewegung). Die Lieferantenrückgabe nutzt `purchases.return_to_supplier`.
  'partner_items.take_over', 'partner_items.change_partners',
  // BULK METAL V1 — die manuellen Aktionen an einem Bulk-Lot (Hausfolge mit action_id-Replay): Lot
  // korrigieren, Teil-Schwund abschreiben, Lot schließen, die letzte Abschreibung stornieren.
  'bulk_metals.write_off', 'bulk_metals.close_lot', 'bulk_metals.correct_weight', 'bulk_metals.reverse_adjustment',
  // STOCK CORRECTION — Bestandsabgang und sein Storno auch vom zweiten Rechner (nur Owner, C5): dieselbe Hausfolge am
  // Primary mit action_id-Replay, Herkunft des Lagerwerts aus dem Hauptbuch, Protokoll und Sync in der Transaktion.
  'stock_adjustments.issue', 'stock_adjustments.cancel',
  // OLD STOCK — weitere Stücke Altbestand eines erfassten Artikels (nur Owner): Menge, Beleg, Protokoll, Sync, keine Buchung.
  'stock_adjustments.add_old_stock',
  // OPENING BALANCES — Eröffnungsposten von Kunden/Lieferanten erfassen und stornieren (nur Owner; Beleg, keine Buchung).
  'opening_balances.create', 'opening_balances.cancel',
  // SETTLEMENT — „Receive Payment" über offene Rechnungen eines Kunden (der vorhandene Rechnungszahlungsweg, eine Transaktion).
  'customers.settle',
  // INITIAL QTY — die erste Mengeneingabe eines unberührten Artikels berichtigen (nur Owner; Beleg, keine Buchung).
  'stock_adjustments.correct_initial',
  // B1 OPENING ACCOUNTING — Eröffnungsbelege der übrigen Saldoarten erfassen/ersetzen und stornieren (nur Owner; keine Buchung).
  'opening_accounts.create', 'opening_accounts.cancel',
  // PURCHASE-EDIT — einen bestehenden Einkauf bearbeiten (D1–D14): Notiz/Mitarbeiter/Ausweisfoto nach den Rechten des
  // Einkaufs, die Finanzkorrektur (Datum, Lieferant, Preise, Mengen, Einstandskorrektur verkaufter Stücke) und das
  // Stornieren einer falsch erfassten Zahlung nur Owner/Admin. Dieselbe Hausfolge am Primary, Pflicht-Fassung und -Grund.
  'purchases.update', 'purchases.correct', 'purchases.void_payment',
  // v0.8.94 — das Datum einer erfassten Einkaufszahlung berichtigen (nur Owner; Gegenbuchung heute, Neubuchung am
  // richtigen Tag, Grund und Verlauf; gesperrt in eingereichten/VAT-bezahlten Quartalen).
  'purchases.correct_payment_date',
  // CUSTOMER ACCOUNT C — „Settle Balance" im Kundenkonto (Rechnungen gegen Store Credit / We Borrowed, ohne Geld, eine
  // STL-Nummer, eine Transaktion) und die Aufhebung einer ganzen STL. Recht wie „Record Payment".
  'customers.settle_balance', 'customers.settlement_reverse',
  // v0.8.101 (Owner 11.11.2026) — „Cancel return": EINE gebuchte Lieferantenrückgabe zurücknehmen, der Einkauf bleibt (nur Owner;
  // Geld an den Lieferanten nur bestätigt, sonst Nein mit offenem Betrag).
  'purchases.cancel_return',
  // Owner 14.11.2026 — „Remove" eines Approval-Transfers (Primary == PC2): dieselbe Hausfolge `removeTransferInHouse` —
  // ohne Buchung löschen, nach dem Verkauf mit Gegenbuchung stornieren, mit Rechnung/Zahlung ein Nein; Grund, Fassung,
  // Periodenschutz. Nur DIESER Vorgang; jedes andere Löschen bleibt Primary-only (R6B).
  'transfers.remove',
  // Owner 19.11.2026 — „Correct final invoice date" (nur ADMIN): abschließende Zahlung und festes Endrechnungsdatum gemeinsam
  // berichtigen, die Nummer bleibt; Hausfolge `correctFinalInvoiceDateInHouse` mit Grund, Fassung, Stichtag und VAT-Sperren.
  'invoices.correct_final_date',
  // Owner 10.12.2026 — „Correct VAT" (nur ADMIN): Steuerart je Rechnungszeile berichtigen, Brutto/Zahlungen/Nummer/Datum
  // bleiben; Hausfolge `correctInvoiceVatInHouse` mit Grund, Fassung, Sperren und Gegen-/Neubuchung.
  'invoices.correct_vat',
  // Owner 23.11.2026 — Artikelvarianten (Lösung E): Artikel zu einem Modell verbinden, aus dem Modell nehmen bzw. die
  // Gruppierung aufheben, „Merge Photos" (gemeinsames bestehendes Bild, Rückgängig). Hausfolge `product-models.ts` —
  // nur die Zuordnung bzw. die Bildverweise; Artikel, Lose und Buchungen bleiben unberührt.
  'product_models.group', 'product_models.ungroup', 'product_models.merge_photos',
  // v0.8.121 — „I collected from customer": die Abzüge am Transfer (Deduct VAT / Card Fees) und der Agentenanteil
  // (Pay agent share, Rückzahlung, manuelle Verrechnung, Storno). Hausfolge `agent-share-house.ts`, Primary == PC2.
  'transfers.set_collection', 'agents.share_movement',
  // v0.8.123 — „Change payment method" (nur ADMIN): Einkauf, Ausgabe, Rechnung, Reparatur, Anzahlung — Rückbuchung und
  // Neubuchung am Originaltag, Kartengebühr und Agentenanteil mit. Hausfolge `payment-method-change.ts`, Primary == PC2.
  'payments.change_method',
  // Owner 11.12.2026 — „Costs & History" am Artikel (ADMIN/MANAGER): Zusatzkosten als EINE Ausgabe (auch auf mehrere Artikel
  // verteilt), bestehende Ausgabe verknüpfen, Arbeit ohne Kosten, ändern, entfernen. Hausfolge `item-costs.ts`, Primary == PC2.
  'item_costs.change',
];

export interface CommandSpec {
  readonly kind: CommandClass;
  readonly handler: CommandHandler;
}

/** Die Probe: sagt nur, wer geantwortet hat und was sie bekommen hat. */
export const OP_PROBE = 'bridge.probe';

const REGISTRY = new Map<string, CommandSpec>();

export function registerCommand(op: string, spec: CommandSpec): void {
  if (REGISTRY.has(op)) throw new Error(`[bridge] duplicate command: ${op}`);
  // Der Riegel: eine verändernde Fernoperation gibt es nur, wenn ihr Name ausdrücklich freigegeben ist.
  if (spec.kind === 'mutation' && !ALLOWED_MUTATIONS.includes(op)) {
    throw new Error(
      `[bridge] refusing to register a mutating remote command (${op}): only ${ALLOWED_MUTATIONS.join(', ')} `
      + 'may change business data from another machine.'
    );
  }
  REGISTRY.set(op, spec);
}

export function knownCommands(): string[] {
  return [...REGISTRY.keys()].sort();
}

/** Die Ausgänge, die auch Rust kennt (`bridge::Reply`). */
export type Reply =
  | { kind: 'ok'; value: CommandResult }
  | { kind: 'business_error'; code: string; message: string }
  | { kind: 'infrastructure_error'; code: string }
  /** POST-PARITY R7C R3 — nachweislich NICHT ausgeführt: die Kennung steht im durablen Nachweis für
   *  eine andere Anfrage. Rust antwortet damit wie beim Konflikt aus seinem Kennungsspeicher (409,
   *  `outcome: not_executed`) — auch nach Verdrängung oder Neustart. */
  | { kind: 'not_executed'; code: string; message: string };

/** Der Kennungskonflikt nach außen — derselbe Code wie `BridgeError::CommandIdConflict` in Rust. */
export const BRIDGE_COMMAND_ID_CONFLICT = 'BRIDGE_COMMAND_ID_CONFLICT';

/**
 * Führt einen Auftrag aus und übersetzt JEDEN Ausgang in eine Antwort. Diese Funktion wirft nicht:
 * ein Auftrag, der niemanden erreicht, ist eine offene Anfrage auf der anderen Seite, und die
 * läuft dann in eine Zeitgrenze statt in eine Begründung.
 */
export async function executeCommand(op: string, payload: unknown, actor?: CommandActor): Promise<Reply> {
  const spec = REGISTRY.get(op);
  if (!spec) return { kind: 'infrastructure_error', code: 'BRIDGE_OP_NOT_REGISTERED' };
  // Eine Buchung ohne Absender gibt es nicht: ohne Kennung könnte der durable Nachweis nicht
  // geschrieben werden, und ohne ihn wäre jede Wiederholung ein zweites Mal buchen.
  if (spec.kind === 'mutation' && !isUsableActor(actor)) {
    console.error('[bridge] refusing a mutation without an authenticated identity:', op);
    return { kind: 'infrastructure_error', code: 'BRIDGE_IDENTITY_MISSING' };
  }
  // WARTUNGSMODUS (Owner-Wartung, z. B. Bildmigration) — der zweite Riegel nach Rust: kein Handler, keine
  // Transaktion, kein Nachweis. Lesen bleibt erlaubt.
  if (spec.kind === 'mutation' && maintenanceGateActive()) {
    console.warn('[bridge] refusing a mutation during owner maintenance:', op);
    return maintenanceRefusal();
  }
  // CENTRAL-C4 — und darf dieser Absender das ueberhaupt? Geprueft wird VOR dem Handler: ein
  // Nein hier ist wie ein unbekannter Name — kein `runRemoteCommand`, kein Domaenenaufruf,
  // keine Zeile im durablen Nachweis, keine Wirkung. Die Regel ist abgeschrieben von dem
  // Bildschirm, der dieselbe Aktion am Primary bewacht (`command-permissions`); wo der Primary
  // kein Tor hat, hat der Fernweg auch keins.
  if (spec.kind === 'mutation' && permissionForOp(op) && !roleMayRunOp(actor?.role, op)) {
    console.warn('[bridge] refusing an operation this account may not run:', op);
    return {
      kind: 'business_error',
      code: 'PERMISSION_DENIED',
      message: `this account may not run ${op} — it needs ${requiredPermissionLabel(op)}`,
    };
  }
  // B2/B3 SICHERHEITSABSCHLUSS — Anlegen mit Zahlung (Einkauf mit Anzahlung, Ausgabe „Pay now"/„Partial", Dauerauftrag mit
  // Sofortzahlung): der Zahlungsteil verlangt das Recht der Zahlungsoperation. Dieselbe Stelle, dieselbe Wirkung eines Neins.
  if (spec.kind === 'mutation') {
    const zahlOp = paymentOpForPayload(op, (payload as { input?: unknown } | null)?.input ?? payload);
    if (zahlOp && !roleMayRunOp(actor?.role, zahlOp)) {
      console.warn('[bridge] refusing a payment this account may not record:', op, zahlOp);
      return {
        kind: 'business_error',
        code: 'PERMISSION_DENIED',
        message: `this account may not record a payment with ${op} — it needs ${requiredPermissionLabel(zahlOp)} (save it without a payment)`,
      };
    }
  }
  try {
    let value: CommandResult;
    if (spec.kind === 'read') {
      // Lesevorgänge laufen nebeneinander, aber nicht MITTEN in einer Buchung: der Produktweg mit
      // Medien hat mehrere Phasen, und ein Lesen dazwischen sähe ein Produkt ohne seine Bilder.
      //
      // CENTRAL-C3A: und nicht auf einem Stand, der nicht auf der Platte steht. Eine Auskunft an
      // einen anderen Rechner ist eine Bestätigung — „diese Rechnung existiert". Verschwände sie
      // beim nächsten Absturz, hätte der Client sie trotzdem gesehen und danach gehandelt.
      value = await businessWriteScheduler.runShared(async () => {
        // Eine Auskunft aus einer Datenbank mit offener, nicht zurueckgenommener Transaktion waere
        // schmutzig: die Teilwirkung ist dort sichtbar. Also gar keine Auskunft.
        assertTransactionHealthy();
        await requireDurableOrFail();
        return spec.handler(payload);
      });
    } else if (spec.kind === 'probe') {
      // Die Probe bleibt ungesperrt: sie liest nichts und bestätigt nichts. Gerade wenn das
      // Speichern klemmt, muss man von außen noch feststellen können, dass der Weg lebt.
      value = await businessWriteScheduler.run(() => spec.handler(payload));
    } else {
      value = await runExclusive(() => spec.handler(payload, actor));
    }
    return { kind: 'ok', value };
  } catch (err) {
    if (err instanceof BusinessError) {
      return { kind: 'business_error', code: err.code, message: err.message };
    }
    // Das endgültige Urteil der Domäne — genau das, was der durable Nachweis eingefroren hat.
    // Der Client darf es als Antwort nehmen und NICHT einfach wiederholen.
    if (err instanceof CommandRejected) {
      return { kind: 'business_error', code: err.code, message: err.message };
    }
    // Kein Urteil, sondern ein Nicht-Zustandekommen (dieselbe Kennung, anderer Rumpf). Das ist
    // ausdrücklich KEIN fachliches Nein: der Vorgang wurde nie bewertet.
    if (err instanceof CommandNotEvaluated) {
      // R7C R3 — die Kennungskollision ist belegt (der Nachweis hält die Kennung für eine andere
      // Anfrage): DIESE Anfrage lief nachweislich nicht. Früher kam sie als Störung (500, ohne
      // `outcome`) an und sah beim Client wie „unbekannt" aus — anders als derselbe Konflikt aus dem
      // Kennungsspeicher der Brücke.
      if (err.code === 'COMMAND_ID_CONFLICT') {
        return { kind: 'not_executed', code: BRIDGE_COMMAND_ID_CONFLICT, message: 'this command id is already used for a different request' };
      }
      // Die Maschine hat zurückgerollt und nichts festgehalten (`runRemoteCommand`): auch das ist eine klare
      // Antwort. Als Störung sah es beim Client wie „keine Antwort" aus und blieb als offener Vorgang stehen.
      return { kind: 'not_executed', code: err.code, message: err.message };
    }
    if (err instanceof TransactionUnhealthyError) {
      // Auch das ist KEIN fachliches Nein: dieser Rechner kann nichts mehr bestaetigen, bis er
      // neu startet. Der Ausgang eines laufenden Auftrags bleibt offen.
      console.error('[bridge] refusing on an unsound database:', op, err.message);
      return { kind: 'infrastructure_error', code: TRANSACTION_UNHEALTHY };
    }
    if (err instanceof DurabilityError) {
      // KEIN fachliches Nein: der Ausgang ist offen. Der Client darf daraus nicht schließen, dass
      // nichts passiert ist — nur, dass dieser Rechner gerade nichts bestätigen kann.
      console.warn('[bridge] refusing while unsaved:', op, err.message);
      return { kind: 'infrastructure_error', code: DURABILITY_DEGRADED };
    }
    // Alles andere ist eine Störung, und ihr Text bleibt beim Betreiber: eine fremde Anfrage
    // bekommt einen Code, keine Innereien.
    console.warn('[bridge] command failed:', op, err);
    return { kind: 'infrastructure_error', code: 'BRIDGE_COMMAND_FAILED' };
  }
}

// ── Die eine registrierte Operation ───────────────────────────────────────

registerCommand(OP_PROBE, {
  // Die Probe läuft durch die Warteschlange, obwohl sie nichts ändert: nur so beweist der
  // Ende-zu-Ende-Test, dass der Weg tatsächlich durch die Reihung führt.
  kind: 'probe',
  handler: (payload) => ({
    ok: true,
    echo: (payload as { echo?: unknown } | null)?.echo ?? null,
    at: new Date().toISOString(),
  }),
});
