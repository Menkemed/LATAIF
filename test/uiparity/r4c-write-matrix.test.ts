// ════════════════════════════════════════════════════════════════════════════
// CENTRAL-UI-PARITY R4C §1/§2/§7/§10 — die vierzig Buchungen gegen den echten Quelltext.
// Run: node --experimental-strip-types test/uiparity/r4c-write-matrix.test.ts
//
// Die Matrix (`_r4c-write-matrix.ts`) ist die eine Quelle. Dieses Gate sorgt dafür, dass sie
// nicht zur Erzählung wird:
//
//   • genau vierzig Zeilen, eine je freigegebener Buchung — keine erfunden, keine vergessen;
//   • jede Zeile nennt eine Datei, die es gibt, und eine lokale Funktion, die dort wirklich steht;
//   • `verdrahtet` ist keine Behauptung: die Datei muss die Buchung über die gemeinsame Weiche
//     rufen, und die lokale Funktion darf im Speicherweg NUR im Primary-Anschluss stehen;
//   • `enger` heißt: NICHT verdrahtet — und der Grund steht dabei;
//   • die Registry bleibt bei 107. R4C fügt keine Buchung hinzu.
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
let PASS = 0; const fails: string[] = [];
const ok = (c: boolean, m: string) => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string) => readFileSync(resolvePath(repo, p), 'utf8');
const codeOf = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const { R4C_MATRIX, R5F1_NEUE_BUCHUNGEN } = await import('./_r4c-write-matrix.ts');
// R5F.1 — die Matrix bleibt die der ursprünglichen vierzig; die EINE seither freigegebene Buchung
// (`invoices.cancel`) steht daneben und läuft durch dieselben Prüfungen ihres Anschlusses.
const ALLE = [...R4C_MATRIX, ...R5F1_NEUE_BUCHUNGEN];
const NEU = R5F1_NEUE_BUCHUNGEN.map((z) => z.op);
// R6C — elf weitere Buchungen (Stammdaten, Inventur). Die Vierziger-Matrix bleibt abgeschlossen; ihre
// Einordnung steht in der R6A-SSOT, ihre Beweise in test/r6c.
const R6C = ['suppliers.create', 'suppliers.update', 'agents.update', 'partners.create', 'partners.update', 'employees.create', 'employees.update',
  'inventory.start', 'inventory.save', 'inventory.finish', 'inventory.record_check',
  // R6D — achtundzwanzig Geld-/Steuer-/Gold-/Metall-Buchungen; Beweise in test/r6d.
  'tax.record_payment', 'banking.transfer', 'partners.record_tx', 'debts.create', 'debts.update', 'debts.record_payment',
  'expenses.create', 'expenses.update', 'expenses.record_payment', 'expenses.template_create', 'expenses.template_update',
  'purchases.record_payment', 'purchases.apply_credit', 'suppliers.pay', 'suppliers.apply_credit', 'suppliers.refund_credit',
  'gold.payables.settle', 'gold.customer_credits.settle', 'repairs.record_gold_usage', 'repairs.add_material',
  'orders.add_cost', 'orders.remove_cost', 'metals.create', 'metals.update_status', 'metals.set_spot_price',
  'scrap_trades.create', 'scrap_trades.update', 'scrap_trades.cancel',
  // R6E — acht Angebots-/Rechnungs-/Retouren-/Transfer-/Nachrichten-Buchungen; Beweise in test/r6e.
  'offers.create', 'offers.update', 'offers.set_status', 'offers.convert_to_invoice', 'invoices.set_butterfly', 'returns.cancel', 'transfers.undo_convert', 'customers.log_message',
  // R6F — vierzehn Einkaufs-/Auftrags-/Kommissions-/Produktions-/Büro-Buchungen; Beweise in test/r6f.
  'purchases.return_to_supplier', 'purchases.cancel', 'purchases.dismiss_inbox', 'orders.cancel', 'orders.update_line_status', 'orders.mark_line_ordered', 'orders.update_line', 'consignments.return_after_sale', 'consignments.cancel_sale', 'production.create', 'tasks.create', 'tasks.update', 'documents.upload', 'documents.set_ocr',
  // POST-PARITY R7A (PP-2) — eins: der Fertigungsabschluss (ProductionDetail — Complete Production); Beweise in test/r7a.
  'production.complete',
  // MEDIA-INBOX — eins: der Einkaufs-Posteingang des Telefons (Mobile — Purchase: Send photo to inbox);
  // Beweise in test/media-business/purchase-inbox.
  'purchase_inbox.create',
  // PARTNER-ITEMS — vier: Geld gemeinsam gekaufter Artikel (PartnersPage — Jointly bought items); Beweise in test/partner-items.
  'partner_items.record_movement', 'partner_items.settle_sale', 'partner_items.offset', 'partner_items.cancel_movement', 'partner_items.take_over', 'partner_items.change_partners',
  // BULK METAL V1 — vier: die manuellen Lot-Aktionen (BulkMetalsPage — Lot detail: Write off, Close, Correct, Reverse),
  // am Primary ausgeführt mit action_id-Replay; Recht: isAdmin (Write off/Close/Correct), isOwner (Reverse).
  'bulk_metals.write_off', 'bulk_metals.close_lot', 'bulk_metals.correct_weight', 'bulk_metals.reverse_adjustment',
  // STOCK CORRECTION — zwei: Bestandsabgang und Storno (ProductDetail — Stock corrections), am Primary mit action_id-Replay;
  // Recht: isOwner; Beweise in test/old-stock und test/stock-adjustment.
  'stock_adjustments.issue', 'stock_adjustments.cancel',
  // OLD STOCK — eins: weitere Stücke Altbestand (ProductDetail — Stock corrections: Add old stock), nur Owner, keine Buchung.
  'stock_adjustments.add_old_stock',
  // OPENING BALANCES & SETTLEMENT — drei: Eröffnungsposten erfassen/stornieren (Edit Client / Supplier Edit, nur Owner, keine
  // Buchung) und „Receive Payment“ am Kunden (Recht wie „Record Payment“); Beweise in test/opening-balances.
  'opening_balances.create', 'opening_balances.cancel', 'customers.settle',
  // COLLECTION INITIAL QTY — „Correct initial qty“ (ProductDetail → Stock corrections, nur Owner, keine Buchung); Beweise in
  // test/stock-correction.
  'stock_adjustments.correct_initial',
  // B1 OPENING ACCOUNTING — Settings → Opening Balances (nur Owner, keine Buchung); Beweise in test/opening-accounting.
  'opening_accounts.create', 'opening_accounts.cancel',
  // PURCHASE-EDIT — drei: Einkauf bearbeiten (Notiz/Mitarbeiter/Ausweisfoto), korrigieren (nur Owner), Zahlung stornieren
  // (nur Owner); Beweise in test/purchase-edit.
  'purchases.update', 'purchases.correct', 'purchases.void_payment',
  // v0.8.94 — eins: das Datum einer erfassten Einkaufszahlung berichtigen (nur Owner); Beweise in test/purchase-payment-date.
  'purchases.correct_payment_date',
  // CUSTOMER ACCOUNT C — zwei: „Settle Balance" und „Undo settlement" im Kundenkonto (Recht wie „Record Payment", ohne Geld);
  // Beweise in test/customer-account/c-settle-balance und test/e2e/c-settle-balance.
  'customers.settle_balance', 'customers.settlement_reverse',
  // v0.8.101 (Owner 11.11.2026) — eins: „Cancel return" an einer gebuchten Lieferantenrückgabe (nur Owner, Geld nur bestätigt);
  // Beweise in test/partner-items/supplier-return-cancel und test/e2e/b23-purchase-offset (Schritt L).
  'purchases.cancel_return',
  // Owner 14.11.2026 — eins: „Remove" eines Approval-Transfers (TransferEditModal — Liste und Detailseite; löschen ohne
  // Buchung, stornieren nach dem Verkauf); Beweise in test/transfer-correction (K9) und test/e2e/transfer-multi-edit.
  'transfers.remove', 'invoices.correct_final_date', 'invoices.correct_vat', 'product_models.group', 'product_models.ungroup', 'product_models.merge_photos', 'transfers.set_collection', 'agents.share_movement', 'payments.change_method', 'item_costs.change'];

// ── §1 Die Matrix deckt sich mit der Freigabeliste ──────────────────────
const registry = src('src/core/bridge/command-registry.ts');
const erlaubt = [...(/export const ALLOWED_MUTATIONS: readonly string\[\] = \[([\s\S]*?)\];/
  .exec(registry)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);

ok(erlaubt.length === 40 + NEU.length + R6C.length && JSON.stringify(NEU) === JSON.stringify(['invoices.cancel']) && R6C.every((o) => erlaubt.includes(o) && !R4C_MATRIX.some((z) => z.op === o)),
  `1 die Freigabeliste zaehlt die vierzig plus invoices.cancel plus die elf aus R6C und die achtundzwanzig aus R6D (+ acht aus R6E, vierzehn aus R6F, eins aus R7A (production.complete), Posteingang, sechs PARTNER-ITEMS, vier BULK METAL V1) (keine davon in der Vierziger-Matrix) (${erlaubt.length})`);
ok(R4C_MATRIX.length === 40, `1 die Matrix zaehlt vierzig Zeilen (${R4C_MATRIX.length})`);
for (const z of R5F1_NEUE_BUCHUNGEN) {
  ok(erlaubt.includes(z.op) && !R4C_MATRIX.some((x) => x.op === z.op), `1 ${z.op}: freigegeben, und NICHT in der Vierziger-Matrix`);
  ok(new RegExp(`\\b${z.lokal}\\(`).test(codeOf(src('src/' + z.ort))), `1 ${z.op}: ${z.lokal}() steht wirklich in ${z.ort.split('/').pop()}`);
}
{
  const inMatrix = new Set(R4C_MATRIX.map((z) => z.op));
  const fehlend = erlaubt.filter((o) => !inMatrix.has(o) && !NEU.includes(o) && !R6C.includes(o));
  const erfunden = R4C_MATRIX.map((z) => z.op).filter((o) => !erlaubt.includes(o));
  ok(fehlend.length === 0, `1 keine Buchung fehlt in der Matrix (${fehlend.join(', ') || 'keine'})`);
  ok(erfunden.length === 0, `1 und keine Zeile erfindet einen Namen (${erfunden.join(', ') || 'keine'})`);
  ok(inMatrix.size === 40, `1 …jede genau einmal (${inMatrix.size})`);
}

// ── §1 Jede Zeile zeigt auf echten Quelltext ────────────────────────────
for (const z of R4C_MATRIX) {
  if (z.ort === '(keine)') {
    ok(z.paritaet === 'keine-ui', `1 ${z.op}: „(keine)" nur fuer eine fehlende Handlung`);
    continue;
  }
  const pfad = 'src/' + z.ort;
  ok(existsSync(resolvePath(repo, pfad)), `1 ${z.op}: die genannte Datei gibt es (${z.ort})`);
  if (!existsSync(resolvePath(repo, pfad))) continue;
  const s = codeOf(src(pfad));
  // MEDIA-IDENTITY §2 — die Hausfunktion steht in der Maske ODER in der gemeinsamen
  // Speicherfolge, die die Maske ruft. Was zählt: sie wird gerufen, und nur an EINER Stelle.
  const anschluss = z.anschluss ? codeOf(src('src/' + z.anschluss)) : s;
  ok(new RegExp(`\\b${z.lokal}\\(`).test(anschluss),
    `1 ${z.op}: ${z.lokal}() steht wirklich in ${(z.anschluss ?? z.ort).split('/').pop()}`);
}

// ── §2/§7 Die Einordnung ist vollstaendig und widerspruchsfrei ──────────
for (const z of R4C_MATRIX) {
  if (z.paritaet === 'enger') {
    ok(z.verdrahtet === false, `2 ${z.op}: „enger" heisst NICHT verdrahtet`);
    ok(z.luecke === 'B', `7 ${z.op}: „enger" ist Klasse B`);
    ok(z.grund.length > 60, `7 ${z.op}: der Grund ist ausformuliert (${z.grund.length} Zeichen)`);
  }
  if (z.paritaet === 'keine-ui') {
    ok(z.verdrahtet === false, `2 ${z.op}: ohne Handlung gibt es nichts zu verdrahten`);
    ok(z.luecke === null, `7 ${z.op}: keine Luecke in der Oberflaeche`);
  }
  if (z.verdrahtet) {
    ok(z.paritaet === 'exakt', `2 ${z.op}: verdrahtet wird nur, was exakt passt`);
    ok(z.luecke === null, `7 ${z.op}: eine verdrahtete Handlung hat keine Luecke`);
  }
}

// ── §3 „verdrahtet" ist im Quelltext nachweisbar ────────────────────────
// Der Typparameter darf verschachtelt sein (`useSharedWrite<Record<string, unknown>>('…')`) —
// deshalb genuegsam bis zum ersten `>(`, nicht `[^>]*`.
const RUFT = (s: string, op: string) =>
  new RegExp(`(useSharedWrite<.*?>\\(|\\w+\\.(ok|save)(<[^>]*>)?\\()\\s*'${op.replace(/\./g, '\\.')}'`).test(s);
for (const z of ALLE.filter((x) => x.verdrahtet)) {
  const s = codeOf(src('src/' + z.ort));
  ok(RUFT(s, z.op), `3 ${z.op}: ${z.ort.split('/').pop()} ruft die Buchung ueber die gemeinsame Weiche`);
  // Und die lokale Funktion steht im SPEICHERWEG nur im Primary-Anschluss. Ausserhalb darf sie
  // vorkommen — dann gehoert sie zu einer ANDEREN Handlung derselben Buchung, und die ist in der
  // Matrix als eigener Fall benannt (z. B. die Materialzeile einer Reparatur).
  const ohneAnschluss = s.replace(/local: [\s\S]*?(?=\n\s*remote:)/g, '');
  const imWeg = new RegExp(`\\w+\\.ok\\('${z.op.replace(/\./g, '\\.')}'[\\s\\S]{0,900}`).exec(ohneAnschluss)?.[0] ?? '';
  const frei = (imWeg.match(new RegExp(`\\b${z.lokal}\\(`, 'g')) || []).length;
  // `deletePayment`/`updatePayment` heissen in mehreren Stores gleich; gezaehlt wird nur, was
  // AUSSERHALB der Anschluesse steht — dort darf die Funktion nicht mehr aufgerufen werden.
  ok(frei === 0, `3 ${z.op}: ${z.lokal}() steht nur noch im Primary-Anschluss (${frei} frei)`);
}

// ── §3 Was NICHT verdrahtet ist, ruft die Buchung auch nicht ────────────
for (const z of R4C_MATRIX.filter((x) => !x.verdrahtet && x.ort !== '(keine)')) {
  const s = codeOf(src('src/' + z.ort));
  ok(!RUFT(s, z.op), `3 ${z.op}: nicht verdrahtet — und wird auch nicht heimlich gerufen`);
}

// ── §4 Der asynchrone Vertrag an jeder verdrahteten Stelle ──────────────
{
  const dateien = [...new Set(ALLE.filter((z) => z.verdrahtet).map((z) => z.ort))];
  for (const f of dateien) {
    const s = codeOf(src('src/' + f));
    // …oder über die gemeinsame Speicherfolge, die ihrerseits die Weiche ruft (MEDIA-IDENTITY §2).
    ok(/await \w+\.ok\(|await \w+\.save\(|await save[A-Z]\w*\(/.test(s), `4 ${f.split('/').pop()}: gespeichert wird mit await`);
    ok(/\w+\.busy/.test(s), `4 ${f.split('/').pop()}: …und der Knopf ist waehrenddessen gesperrt`);
    ok(/<WriteError text=|data-save-error/.test(s), `4 ${f.split('/').pop()}: …und der Ausgang wird angezeigt`);
    ok(!/isClientMode\(\)/.test(s), `4 …die Seite fragt nicht selbst nach der Betriebsart`);
  }
}

// ── §5 Fassungsbasierte Buchungen nennen die gesehene Fassung ───────────
{
  const REVISION_OPS = [...(src('src/core/bridge/lifecycle-commands.ts')
    + src('src/core/bridge/financial-commands.ts')
    + src('src/core/bridge/invoice-lifecycle-commands.ts')
    + src('src/core/bridge/service-commands.ts')
    + src('src/core/bridge/commercial-commands.ts')
    + src('src/core/bridge/return-commands.ts'))
    .matchAll(/onlyKnownFields\(raw, \[([^\]]*)\]\)/g)]
    .filter((m) => m[1].includes("'expectedRevision'")).length;
  ok(REVISION_OPS >= 15, `5 die meisten Geldbuchungen verlangen die gesehene Fassung (${REVISION_OPS})`);

  for (const z of ALLE.filter((x) => x.verdrahtet)) {
    const s = codeOf(src('src/' + z.ort));
    const treffer = new RegExp(`\\w+\\.ok\\('${z.op.replace(/\./g, '\\.')}'[\\s\\S]{0,1200}`).exec(s)?.[0] ?? '';
    // Das Fenster reicht bewusst UEBER den Aufruf hinaus: das frische Lesen steht danach.
    const stelle = treffer.slice(0, 1200);
    if (!/expectedRevision/.test(stelle.slice(0, 700))) continue;
    // Zwei zulaessige Formen, und beide sagen dasselbe: entweder die Fassung steht direkt in
    // der Handlung, oder die Seite hat EINEN Helfer dafuer (`fassungVon`/`fassungOderNichts`) —
    // der ist bei mehreren Handlungen je Seite die ehrlichere Form, nicht die schwaechere.
    ok(/const fassung = \w+(\?)?\.revision;/.test(s) || /\?\.revision;/.test(s),
      `5 ${z.op}: die Fassung kommt aus dem gelesenen Datensatz, nicht aus der Luft`);
    ok(/if \(w\.remote && !fassung\)/.test(s) || /if \(w\.remote && !rev\)/.test(s),
      `5 ${z.op}: ohne gelesene Fassung wird am Client gar nicht erst geschickt`);
    ok(/load(Invoices|Orders|Consignments|Repairs|RepairLines|Transfers|SalesReturns|Payments)\(/.test(stelle),
      `5 ${z.op}: nach dem Erfolg wird frisch gelesen — die naechste Handlung braucht die NEUE Fassung`);
  }
  // Und die Fassung steht wirklich im gemeinsamen Lesestand.
  for (const [datei, name] of [
    ['src/stores/invoiceStore.ts', 'rowToInvoice'],
    ['src/stores/orderStore.ts', 'rowToOrder'],
    ['src/stores/consignmentStore.ts', 'rowToConsignment'],
    ['src/stores/repairStore.ts', 'rowToRepair'],
    ['src/stores/agentStore.ts', 'rowToTransfer'],
    ['src/stores/salesReturnStore.ts', 'rowToReturn'],
  ] as const) {
    const s = src(datei);
    const rumpf = s.slice(s.indexOf('function ' + name + '('), s.indexOf('function ' + name + '(') + 900);
    ok(/revision: row\.revision/.test(rumpf), `5 ${name}() reicht die Fassung durch`);
  }
}

// ── §8 Kein stiller lokaler Weg unter den nicht migrierten Handlungen ───
{
  const dateien = readdirSync(resolvePath(repo, 'src/stores')).filter((f) => f.endsWith('.ts'));
  let geprueft = 0; const ohne: string[] = [];
  for (const f of dateien) {
    const s = codeOf(src('src/stores/' + f));
    for (const m of s.matchAll(/^ {2}(create|update|delete|record|add|remove|cancel|convert|apply|edit|mark|insert)[A-Za-z0-9_]*: \(?[^\n]*\) => \{([\s\S]*?)\n {2}\},/gm)) {
      if (!/\bdb\.run\(|\bgetDatabase\(|\bquery\(/.test(m[2])) continue;
      geprueft++;
      if (!/getDatabase\(\)|withTransaction|beginLedgerTransaction|query\(/.test(m[2])) ohne.push(f + ':' + m[1]);
    }
  }
  ok(geprueft > 40, `8 der Riegel wurde an ${geprueft} schreibenden Store-Aktionen geprueft`);
  ok(ohne.length === 0, `8 keine schreibende Store-Aktion kommt ohne Datenbank aus (${ohne.join(', ') || 'keine'})`);
}

// ── §10 Die Registry bleibt, wie sie war ────────────────────────────────
{
  const ops = src('src/core/bridge/store-read-ops.ts');
  const parity = [...ops.matchAll(/export const OP_[A-Z_]+ = '([^']+)'/g)].length;
  ok(parity === 67, `10 neunundfuenfzig typisierte Auskuenfte (R6C: +2 Inventur; R6D: +3; A5: +1; BULK METAL V1: +4; STOCK CORRECTION: +1) (${parity})`);
  ok(erlaubt.length === 140, `10 (v0.8.94 + purchases.correct_payment_date) vierzig Buchungen plus die eine aus R5F.1 plus elf aus R6C plus achtundzwanzig aus R6D plus acht aus R6E plus vierzehn aus R6F plus eins aus R7A (production.complete) plus Posteingang plus sechs PARTNER-ITEMS plus vier BULK METAL V1 plus zwei STOCK CORRECTION (${erlaubt.length})`);
  const rust = src('src-tauri/src/bridge.rs');
  const rustOps = [...(/pub const REMOTE_OPS: &\[&str\] = &\[([\s\S]*?)\];/.exec(rust)?.[1] ?? '')
    .matchAll(/OP_[A-Z_]+/g)].length;
  ok(rustOps === 229, `10 und Rust laesst dieselben 214 Namen durch (v0.8.94 + purchases.correct_payment_date) (PRE-G5 + PARTNER-ITEMS + BULK METAL V1 + STOCK CORRECTION) (${rustOps})`);
}

// ── R5A — Auftrag → Rechnung: EINE Handlung, EINE Buchung ───────────────
{
  const z = R4C_MATRIX.find((x) => x.op === 'orders.convert_to_invoice');
  ok(!!z && z.verdrahtet === true && z.luecke === null,
    'R5A die Auftragsumwandlung ist geschlossen');
  // Die Rechnung dahinter wohnt jetzt in einer Domaenendatei — nicht mehr in der Komponente.
  const dom = codeOf(src('src/core/orders/order-payment-carryover.ts'));
  ok(/export function carryOverOrderPaymentsToInvoice\(/.test(dom),
    'R5A der Anzahlungsuebertrag ist eine Domaenenfunktion');
  // CUSTOM-ORDER K2 — die Anzahlung wird ANGERECHNET (nicht umgebucht): order-deposit-apply hält den Vertrag —
  // Überschuss-Guthaben zurücknehmen, je Anzahlung eine Zahlung 'order_deposit', Rest bleibt offen.
  const apply = codeOf(src('src/core/orders/order-deposit-apply.ts'));
  ok(/applyOrderDepositsToInvoice\(/.test(dom) && /teardownOrderOverpayCredit\(/.test(apply) && /recordPayment\(/.test(apply)
    && /recordPayment\(invoiceId, take, ORDER_DEPOSIT_METHOD,/.test(apply)
    && /export const ORDER_DEPOSIT_METHOD = 'order_deposit';/.test(src('src/core/orders/order-deposit-sql.ts'))
    && /INSERT INTO order_deposit_applications/.test(apply),
    'R5A …und er enthaelt den ganzen Vertrag: Umkehr, Anrechnung, Ueberschuss');
  // Beide Seiten rufen DIESELBE — kopiert ist nichts.
  // CUSTOM-ORDER K2/Review — der Fernbefehl UND die Ansicht rufen die Hausfolge; nur die Hausfolge ruft den Übertrag
  // (neuer Weg und Altweg).
  ok(/convertOrderToInvoiceInHouse\(/.test(codeOf(src('src/core/bridge/financial-commands.ts')))
    && /convertOrderToInvoiceInHouse\(/.test(codeOf(src('src/pages/orders/OrderDetail.tsx'))),
    'R5A Ansicht und Fernbefehl rufen DIESELBE Hausfolge');
  const hf = codeOf(src('src/core/orders/order-convert-house.ts'));
  ok((hf.match(/carryOverOrderPaymentsToInvoice\(/g) ?? []).length === 2 && /order-payment-carryover/.test(src('src/core/orders/order-convert-house.ts')),
    'R5A die Hausfolge ruft dieselbe Funktion (neuer Weg + Altweg) und importiert sie von dort');
  ok(!/carryOverOrderPaymentsToInvoice\(/.test(codeOf(src('src/pages/orders/OrderDetail.tsx'))), 'R5A …die Ansicht rechnet keinen Übertrag selbst');
  const ui = codeOf(src('src/pages/orders/OrderDetail.tsx'));
  ok(!/const poolRows = query\(/.test(ui),
    'R5A in der Oberflaeche steht keine Uebertragungsrechnung mehr');
  // Kein Nacheinander mehrerer Befehle fuer eine Handlung.
  const stelle = /if \(w\.remote\) \{\s*const fassung = order\.revision;[\s\S]{0,1600}?orders\.convert_to_invoice[\s\S]{0,600}?\n    \}/.exec(ui)?.[0] ?? '';
  ok(stelle.length > 100, 'R5A der Client-Weg der Umwandlung ist auffindbar');
  ok((stelle.match(/\w+\.(ok|save)(<[^>]*>)?\(/g) || []).length === 1,
    'R5A …und er schickt GENAU EINE Buchung, kein Nacheinander');

  // Die Kartenart der Anzahlung reist mit — gerechnet wird die Gebuehr im Haus.
  const lc = codeOf(src('src/core/bridge/lifecycle-commands.ts'));
  ok(/'note', 'cardBrand'\]/.test(lc), 'R5A die Anzahlung nimmt die Kartenart entgegen');
  ok(/CARD_BRANDS as readonly string\[\]/.test(lc),
    'R5A …geprueft gegen die Liste des Hauses');
  ok(!/computeCardFee|cardFeeRate/.test(lc),
    'R5A …und die Gebuehr rechnet der Fernbefehl NICHT selbst');
  const cf = src('src/core/finance/card-fees.ts');
  // v0.8.87 — dritte Kartenart Debit (eigener Satz in Settings).
  ok(/export const CARD_BRANDS = \['normal', 'amex', 'debit'\] as const;/.test(cf)
    && /export type CardBrand = typeof CARD_BRANDS\[number\];/.test(cf),
    'R5A die Kartenarten sind ein WERT, aus dem der Typ folgt');
}

// ── R4C.4 — die Arbeitsarten: EINE Liste, zwei Leser ────────────────────
{
  const typen = src('src/core/models/types.ts');
  const treffer = /export const REPAIR_WORK_TYPES = \[([\s\S]*?)\] as const;/.exec(typen);
  ok(!!treffer, 'S die Arbeitsarten stehen als LISTE da, nicht nur als Typ');
  const werte = [...(treffer?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  ok(werte.length === 8 && werte.includes('service') && werte.includes('spare_part'),
    `S …und es sind die acht des Hauses (${werte.join(',')})`);
  ok(/export type RepairWorkType = typeof REPAIR_WORK_TYPES\[number\];/.test(typen),
    'S der Typ wird aus der Liste abgeleitet — nicht daneben gepflegt');

  const lc = codeOf(src('src/core/bridge/lifecycle-commands.ts'));
  ok(/const WORK_TYPES = REPAIR_WORK_TYPES;/.test(lc),
    'S der Fernbefehl liest dieselbe Liste');
  ok(!/const WORK_TYPES = \['/.test(lc),
    'S …und hat keine eigene mehr');
  ok(/import \{ REPAIR_WORK_TYPES \} from '@\/core\/models\/types';/.test(src('src/core/bridge/lifecycle-commands.ts')),
    'S …sie kommt aus der Quelle des Hauses');

  // Seit dem Repair-Redesign (59031bd) zeichnet die gemeinsame Maske `RepairWorkLineForm` die Auswahl.
  const ui = codeOf(src('src/pages/repairs/RepairDetail.tsx')) + codeOf(src('src/components/repairs/RepairWorkParts.tsx'));
  ok(/REPAIR_WORK_TYPES\.map\(/.test(ui) && /<RepairWorkLineForm\b/.test(ui),
    'S und die Maske zeichnet ihre Auswahl aus derselben Liste');
  ok(!/<option value="polishing">/.test(ui),
    'S …statt aus abgeschriebenen Eintraegen');
  // Kein Alias auf Verdacht: die alten Fernwoerter tauchen im Vertrag nicht mehr auf.
  for (const alt of ['labor', 'polish', 'diamond', 'parts']) {
    ok(!new RegExp(`WORK_TYPES[\\s\\S]{0,200}'${alt}'`).test(lc),
      `S kein Alias auf Verdacht: '${alt}' steht nicht mehr im Vertrag`);
  }
}

// ── R5A.1 — die Auftragspositionen erreichen den zweiten Rechner ────────
{
  const st = codeOf(src('src/stores/orderStore.ts'));
  ok(st.includes('export function rowToOrderLine('),
    'R5A.1 die Zeilen-Abbildung hat einen Namen — der Lesestand benutzt dieselbe');
  ok(st.includes('orderLines: zeilen.map(rowToOrderLine)'),
    'R5A.1 …und der gemeinsame Lesestand traegt die Positionen mit');
  ok(st.includes('if (readsFromPrimary()) return (get().orderLines'),
    'R5A.1 der Client nimmt sie von dort, der Primary bleibt bei seiner Datenbank');
  ok(st.includes('JOIN orders o ON o.id = ol.order_id') && st.includes('WHERE o.branch_id = ?'),
    'R5A.1 …und sie sind an die Filiale des Ausweises gebunden');
}

// ── R5A.2 — nach „abrechenbar": dieselbe Zeilenrechnung, und die Wahl reist mit ──
{
  const dom = codeOf(src('src/core/orders/order-invoice-lines.ts'));
  ok(/export function buildOrderInvoiceLines\(/.test(dom) && /vatEngine\.calculateNet\(/.test(dom),
    'R5A.2 die Rechnungszeilen eines Auftrags sind eine Domaenenfunktion');
  const ui = codeOf(src('src/pages/orders/OrderDetail.tsx'));
  const fc = codeOf(src('src/core/bridge/financial-commands.ts'));
  // CUSTOM-ORDER K2 — die Zeilen baut die gemeinsame Hausfolge; Ansicht und Fernbefehl rufen sie.
  const house = codeOf(src('src/core/orders/order-convert-house.ts'));
  ok(/buildOrderInvoiceLines\(/.test(house) && /convertOrderToInvoiceInHouse\(/.test(ui) && /convertOrderToInvoiceInHouse\(/.test(fc),
    'R5A.2 Ansicht und Fernbefehl rufen DIESELBE');
  ok(!/for \(const ol of billableLines\)/.test(ui), 'R5A.2 …und in der Ansicht steht keine zweite');
  ok(!/net \* rate \/ 100/.test(fc), 'R5A.2 der Fernbefehl setzt die Steuer nicht mehr selbst obendrauf');
  ok(/'taxSchemes', 'specialMark', 'markComplete', 'invoiceDate', 'legacyScheme'\]/.test(fc), 'R5A.2 die Wahl der Dialoge ist Teil des Vertrags (seit K2 mit Rechnungsdatum, Review: Altweg)');
  ok(/TAX_SCHEMES as readonly unknown\[\]/.test(fc), 'R5A.2 …das Schema geprueft gegen die Liste des Hauses');
  ok(/export const TAX_SCHEMES = \['VAT_10', 'ZERO', 'MARGIN'\] as const;/.test(src('src/core/models/types.ts'))
    && /export type TaxSchemeCanonical = typeof TAX_SCHEMES\[number\];/.test(src('src/core/models/types.ts')),
    'R5A.2 die Steuerschemata sind ein WERT, aus dem der Typ folgt');
  ok(/req\.specialMark === true/.test(house), 'R5A.2 die Nummernart erreicht die Rechnung');
  ok(/ORDER_LINES_CHANGED/.test(house), 'R5A.2 eine andere als die gezeigte Zeilenmenge wird abgelehnt');
  // CUSTOM-ORDER K2 — der Artikel des Sonderstücks entsteht IM HAUS (SKU, Kategorie, Bilder, Verknüpfung), auf beiden Wegen.
  ok(!/ORDER_LINE_WITHOUT_PRODUCT/.test(fc) && /function createCustomPieceProduct\(/.test(house) && /allocateSkuOnCreate\(/.test(house),
    'R5A.2 …und der Artikel entsteht in der Hausfolge, nicht im Fernbefehl');
  ok(/\.\.\.\(legacyScheme \? \{ legacyScheme \} : \{ taxSchemes \}\),\s*specialMark: specialMark === true, markComplete: markCompleteOnConvert === true/.test(ui),
    'R5A.2 der Client schickt, was der Dialog bestaetigt hat (Schema je Zeile oder — Altweg — die eine Steuerart)');
  // CUSTOM-ORDER Review — der Altweg legt keinen Artikel mehr vor dem Dialog an: am Client gibt es dafür kein Nein mehr,
  // er schickt dieselbe Absicht wie der Primary an die Hausfolge.
  ok(!/converting an order without saved tax schemes/.test(ui) && !/createProduct\(/.test(ui),
    'R5A.2 der Altweg geht auch vom Client über die Hausfolge — kein lokaler Schreibversuch, kein Artikel vor dem Dialog');
  ok(!/converting an order line that has no article yet/.test(ui), 'R5A.2 …eine Position ohne Artikel ist auf dem Client kein Nein mehr (K2: das Haus legt ihn an)');
  ok(/markConvertedLinesDelivered\(/.test(house) && /markComplete: markCompleteOnConvert === true/.test(ui),
    'R5A.2 „abschliessen" laeuft ueber dieselbe Funktion');
  ok(/if \(r\.kind !== 'ok'\) setFehler\(fehlertext\(r\)\);/.test(codeOf(src('src/core/data/shared-write.ts'))),
    'R5A.2 auch `save` legt den Grund in die Anzeige — kein Ausgang verschwindet still');
}

// ── R5B — Artikel und Kommission anlegen: EINE Vorbereitung, EIN Vorgang ──
{
  const pc = codeOf(src('src/core/products/product-create.ts'));
  ok(/export function planProductCreate\(/.test(pc) && /validateProductFields\(/.test(pc)
    && /stripStaleAttributes\(/.test(pc) && /isSkuTaken\(typed\)/.test(pc),
    'R5B die Vorbereitung eines Artikels ist EINE Funktion: Pflichtfelder, Streichen, SKU-Riegel, Vergabe');
  const wl = codeOf(src('src/pages/watches/WatchList.tsx'));
  const prod = codeOf(src('src/core/bridge/product-commands.ts'));
  ok(/planProductCreate\(/.test(wl) && /planProductCreate\(/.test(prod),
    'R5B …Anlegemaske und Fernbefehl rufen sie beide');
  ok(!/stripStaleAttributes\(/.test(wl) && !/allocateSkuOnCreate\(undefined, form\.brand/.test(wl),
    'R5B …und in der Maske steht keine zweite Vorbereitung');
  ok(/assertHouseBranch\(identity\)/.test(prod), 'R5B der Fernbefehl legt nur in DIESER Filiale an');
  ok(/stockStatus: 'the primary decides stockStatus/.test(prod) && /sourceType: 'the primary decides sourceType/.test(prod),
    'R5B …Bestandsstatus und Herkunft eines neuen Artikels bestimmt der Primary');
  ok(/stageDataUrls\(form\.images/.test(wl) && /productCreateRequest\(form, stagingIds\)/.test(wl),
    'R5B die Maske legt ihre Bilder in die vorhandene Zwischenablage — der Auftrag nennt nur Kennungen');

  const cc = codeOf(src('src/core/consignment/consignment-create.ts'));
  ok(/export async function createConsignmentWithProduct\(/.test(cc) && /createProductWithMedia\(/.test(cc)
    && /createConsignment\(/.test(cc) && /buildPayoutPatch\(/.test(cc) && /planProductCreate\(/.test(cc),
    'R5B die Kommission ist EIN Vorgang: Artikel über den Medienweg, Kommission, Modell über die SSOT');
  ok(/beginLedgerTransaction\(\)/.test(cc) && /rollbackLedgerTransaction\(\)/.test(cc) && /runExclusive\(/.test(cc),
    'R5B …am Primary in EINER Klammer, exklusiv');
  const com = codeOf(src('src/core/bridge/commercial-commands.ts'));
  ok(/createConsignmentWithProduct\(/.test(com) && !/store\.createProduct\(/.test(com),
    'R5B …und der Fernbefehl ruft DENSELBEN Vorgang, keinen eigenen Produktweg');
  ok(/assertHouseBranch\(identity\)/.test(com) && /parseStagingIds\(raw\.stagingIds/.test(com),
    'R5B …mit derselben Filialregel und denselben Bildkennungen');
  const cl = codeOf(src('src/pages/consignments/ConsignmentList.tsx'));
  ok(!/createProduct\(\{/.test(cl) && !/setTimeout\(\(\) => \{\s*try \{\s*const newProduct/.test(cl),
    'R5B die Kommissionsmaske schreibt nicht mehr in zwei getrennten Schritten');
  ok(/stageDataUrls\(bilder\)/.test(cl) && /consignmentCreateRequest\(input, stagingIds\)/.test(cl),
    'R5B …und legt ihre Bilder in dieselbe Zwischenablage');
  const ps = codeOf(src('src/stores/productStore.ts'));
  ok(/peekSku: \(seed\) => \{\s*[\s\S]{0,400}?if \(readsFromPrimary\(\)\) return '';/.test(ps),
    'R5B die SKU-Vorschau rüttelt auf einem Rechner ohne Datenbank nicht an einer Datenbank');
  // Das angelegte Bild muss auf dem zweiten Rechner auch SICHTBAR sein: die Galerie kommt dort
  // über die bestehende Auskunft (`products.get`) und die angemeldete Medienroute — kein neuer Weg.
  const hook = codeOf(src('src/hooks/useProductMediaPresentation.ts'));
  const cms = codeOf(src('src/core/media/client-media-source.ts'));
  ok(/const remote = readsFromPrimary\(\);/.test(hook) && /enabled && !remote/.test(hook) && /loadRemoteGallery\(/.test(hook),
    'R5B die Galerie liest auf dem zweiten Rechner beim Primary, der lokale Resolver bleibt aus');
  ok(/remoteRead<[^>]*>\('products\.get'/.test(cms) && /\/api\/media\?key=/.test(cms) && !/getDatabase|acquireDbLease/.test(cms),
    'R5B …über die bestehende Auskunft und die angemeldete Medienroute, ohne Datenbank');
}

// ── R5B FINAL — die vier nachgezogenen Test-Harnesses stellen NUR Infrastruktur ──
{
  for (const f of ['commercial-documents', 'commercial-revision-coverage', 'lifecycle-actions', 'financial-actions']) {
    const t = src(`test/bridge/${f}.test.ts`);
    // Gestellt wird nur der Weg zu Rust (dieselbe IPC-Stelle wie im Produkttest) …
    ok(/if \(specifier === '@tauri-apps\/api\/core'\) \{\s*return \{ url: pathToFileURL\(resolvePath\(repo, 'test\/bridge\/_tauri-shim\.ts'\)\)/.test(t),
      `HARNESS ${f}: nur die IPC-Grenze zu Rust ist gestellt`);
    // … und die Datenbank ist die ECHTE sql.js-Testdatenbank, auch auf dem Weg des Medien-Orchestrators.
    ok(/specifier === '@\/core\/db\/database' \|\| specifier === '\.\.\/db\/database\.ts'\) \{\s*return \{ url: pathToFileURL\(resolvePath\(repo, 'test\/sync\/_db-shim\.ts'\)\)/.test(t),
      `HARNESS ${f}: …die Datenbank ist dieselbe echte Testdatenbank, für jeden Importweg`);
    ok(/applyMediaSchema\(db as never\);/.test(t) && /media-schema\.ts/.test(t),
      `HARNESS ${f}: …mit dem ECHTEN Medienschema, keinem Ersatz`);
    ok(!/\.skip\(|\bskip\(|process\.exit\(0\)/.test(t), `HARNESS ${f}: kein Überspringen`);
  }
  const shim = src('test/bridge/_tauri-shim.ts');
  ok(!/INSERT INTO|UPDATE |DELETE FROM/i.test(shim), 'HARNESS der Stellvertreter schreibt keine Geschäftsdaten — er transportiert nur');
}

// ── R5C — Reparatur anlegen, ändern, abrechnen: EINE Regelstelle, EIN Anschluss je Seite ──
{
  const rules = codeOf(src('src/core/repairs/repair-rules.ts'));
  ok(/export function planRepairCreate\(/.test(rules) && /export function buildRepairEditPatch\(/.test(rules)
    && /export function repairInvoiceBlocker\(/.test(rules), 'R5C die Regeln der Reparatur stehen an EINER Stelle');
  ok(!/getDatabase|\bquery\(|useRepairStore/.test(rules),
    'R5C …ohne Datenbank und ohne Store — auch der Rechner ohne Datenbank laedt sie');
  const house = codeOf(src('src/core/repairs/repair-house.ts'));
  ok(/beginLedgerTransaction\(\)/.test(house) && /rollbackLedgerTransaction\(\)/.test(house) && /runExclusive\(/.test(house),
    'R5C am Primary laufen alle drei in EINER Klammer, exklusiv');
  const sc = codeOf(src('src/core/bridge/service-commands.ts'));
  ok(/planRepairCreate\(/.test(sc) && /buildRepairEditPatch\(/.test(sc), 'R5C der Fernbefehl ruft DIESELBEN Regeln');
  ok(!/const TAX_SCHEMES = \[/.test(sc) && !/const REPAIR_TYPES = \[/.test(sc), 'R5C …und hat keine eigenen Listen mehr');
  const lc = codeOf(src('src/core/bridge/lifecycle-commands.ts'));
  ok(/repairInvoiceBlocker\(/.test(lc) && !/REPAIR_INVOICE_VERDICTS/.test(lc),
    'R5C die Rechnung fragt dieselbe Regel „abrechenbar" — keine Textmuster mehr');
  ok(/repairInvoiceBlocker\(r\)/.test(codeOf(src('src/stores/repairStore.ts'))), 'R5C …ebenso der Store');
  const list = codeOf(src('src/pages/repairs/RepairList.tsx'));
  const detail = codeOf(src('src/pages/repairs/RepairDetail.tsx'));
  ok(/canInvoiceRepair\(/.test(list) && /canInvoiceRepair\(/.test(detail),
    'R5C Liste und Detailseite zeigen den Rechnungsknopf nach derselben Regel');
  for (const [datei, s] of [['RepairList', list], ['RepairDetail', detail]] as const) {
    ok(!/\['internal', 'external', 'hybrid'\]/.test(s) && !/\['ZERO', 'VAT_10'\]/.test(s),
      `R5C ${datei} zeichnet Reparaturart und Steuer aus den Listen des Hauses`);
    for (const f of ['createRepair', 'updateRepair', 'createCombinedRepairInvoice', 'createDirectInvoice']) {
      ok(!new RegExp(`\\b${f}\\(`).test(s), `R5C ${datei} ruft ${f}() nicht mehr direkt — nur ueber den Anschluss`);
    }
  }
  ok(/\[null, \.\.\.REPAIR_INTERNAL_PAID_FROM\]/.test(detail) && /\[null, \.\.\.REPAIR_CUSTOMER_PAID_FROM\]/.test(detail)
    && /CARD_BRANDS\.map\(/.test(detail),
    'R5C Zahlwege und Kartenarten der Maske sind genau die Listen, gegen die der Fernbefehl prueft');
}

// ── Der Stand, offen benannt ────────────────────────────────────────────
const verdrahtet = ALLE.filter((z) => z.verdrahtet);
const offenExakt = R4C_MATRIX.filter((z) => z.paritaet === 'exakt' && !z.verdrahtet);
const luecken = R4C_MATRIX.filter((z) => z.luecke !== null);
const ohneUi = R4C_MATRIX.filter((z) => z.paritaet === 'keine-ui');
console.log(`\n  Stand: ${verdrahtet.length} verdrahtet · ${offenExakt.length} exakt aber offen · `
  + `${luecken.length} Luecken (Klasse B) · ${ohneUi.length} ohne Handlung`);
if (offenExakt.length > 0) console.log('  offen: ' + offenExakt.map((z) => z.op).join(', '));

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — central ui parity r4c: 40 mutation matrix: ${PASS} passed, ${fails.length} failed`);
if (fails.length > 0) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('CENTRAL_UI_R4C_40_MUTATIONS_RECONCILED');
console.log('CENTRAL_UI_R4C_SEMANTIC_PARITY_CLASSIFIED');
console.log('CENTRAL_UI_R4C_ASYNC_WRITE_UI_PROVED');
console.log('CENTRAL_UI_R4C_REVISION_PATHS_PROVED');
console.log('CENTRAL_UI_R4C_REMAINING_WRITE_GAPS_EXACT');
console.log('CENTRAL_UI_R4C4_REPAIR_WORKTYPE_VOCABULARY_AUDITED');
console.log('CENTRAL_UI_R4C4_REPAIR_WORKTYPE_SSOT_PROVED');
console.log('CENTRAL_UI_R5A_CLASS_B_SCOPE_FROZEN');
console.log('CENTRAL_UI_R5A_ORDER_PAYMENT_SEMANTICS_AUDITED');
console.log('CENTRAL_UI_R5A_ATOMIC_ORDER_CONVERSION_PROVED');
console.log('CENTRAL_UI_R5A_SHARED_ORDER_PAYMENT_DOMAIN_PROVED');
console.log('CENTRAL_UI_R5A_MATRIX_UPDATED');
console.log('CENTRAL_UI_R5A1_CONVERSION_PRECOMMAND_BLOCKER_AUDITED');
console.log('CENTRAL_UI_R5A1_BILLABLE_LINE_PARITY_PROVED');
console.log('CENTRAL_UI_R5B_SCOPE_FROZEN');
console.log('CENTRAL_UI_R5B_PRODUCT_CREATE_SEMANTICS_AUDITED');
console.log('CENTRAL_UI_R5B_CONSIGNMENT_CREATE_SEMANTICS_AUDITED');
console.log('CENTRAL_UI_R5B_CONSIGNMENT_CREATE_ATOMIC_DOMAIN_PROVED');
console.log('CENTRAL_UI_R5B_TEST_HARNESSES_AUDITED');
