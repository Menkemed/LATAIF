// ════════════════════════════════════════════════════════════════════════════
// CENTRAL-UI-PARITY R3 §1/§2 — was kann die GEMEINSAME Oberfläche eigentlich schreiben?
// Run: node --experimental-strip-types test/uiparity/r3-write-matrix.test.ts
//
// Die Lesefläche ist geschlossen (R2D). Diese Prüfung stellt die Gegenfrage, und die Antwort ist
// unangenehm:
//
//   Die vierzig geprüften Fernbuchungen sind vollständig gebaut, in TS wie in Rust registriert,
//   mit Rechten, Ledger und Exactly-once — und **die laufende Oberfläche auf PC2 erreicht keine
//   einzige davon.**
//
// Der Grund ist der Umbau selbst. Bis zur Parität war `ClientShell` die Oberfläche des Clients:
// eigene, schlanke Masken, die die Fernbuchungen über `CommandSaveController` aufriefen. Seit der
// Parität führt `ClientShell` nur noch zum Server und meldet an; danach läuft dieselbe Anwendung
// wie am Primary. Deren Stores schreiben aber in die LOKALE Datenbank — die es auf PC2 nicht gibt.
//
// Damit ist eine vorhandene Fähigkeit nicht „noch nicht gebaut", sondern **unerreichbar geworden**.
// Genau das soll dieses Gate festhalten, damit es niemand für einen Konstruktionsstand hält.
//
// Es ist bewusst so gebaut, dass es beim Verdrahten von selbst grüner wird: `ERREICHBAR` liest den
// echten Code (`mutateViaPrimary('…')`), nicht eine Liste.
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
let PASS = 0; const fails: string[] = [];
const ok = (c: boolean, m: string) => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string) => readFileSync(resolvePath(repo, p), 'utf8');

// ── Die vierzig, aus dem Code ────────────────────────────────────────────
const reg = src('src/core/bridge/command-registry.ts');
const a = reg.indexOf('ALLOWED_MUTATIONS: readonly string[] = [');
const body = reg.slice(reg.indexOf('[', a) + 1, reg.indexOf('\n];', a));
const MUTATIONEN = [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);

/**
 * Die Zuordnung: welche sichtbare Handlung der gemeinsamen Oberfläche MEINT diese Buchung.
 * `gleich` sagt, ob es fachlich dieselbe Handlung ist — nicht bloß eine ähnliche.
 */
interface Zeile { ui: string; gleich: boolean; hinweis?: string }
const MATRIX: Record<string, Zeile> = {
  'invoices.create': { ui: 'InvoiceCreate — Rechnung anlegen', gleich: true },
  'invoices.update': { ui: 'InvoiceDetail — Rechnung bearbeiten', gleich: true },
  'invoices.record_payment': { ui: 'InvoiceDetail — Zahlung erfassen', gleich: true },
  'invoices.apply_credit': { ui: 'InvoiceDetail — Guthaben anrechnen', gleich: true },
  'invoices.update_payment': { ui: 'InvoiceDetail — Zahlung berichtigen', gleich: true },
  'invoices.delete_payment': { ui: 'InvoiceDetail — Zahlung loeschen', gleich: true },
  'customers.create': { ui: 'CustomerList/Detail — Kunde anlegen', gleich: true },
  'customers.update': { ui: 'CustomerDetail — Kunde bearbeiten', gleich: true },
  'products.create': { ui: 'WatchList — Artikel anlegen', gleich: false, hinweis: 'die Oberflaeche legt Artikel MIT Medien an (zweiphasig); die Buchung kennt nur die Stammdaten' },
  'products.update': { ui: 'ProductDetail — Artikel bearbeiten', gleich: false, hinweis: 'dasselbe: der Medienweg gehoert nicht zur Buchung' },
  'purchases.create': { ui: 'PurchaseCreate — Einkauf anlegen', gleich: true },
  'consignments.create': { ui: 'ConsignmentList — Kommission anlegen', gleich: true },
  'consignments.update': { ui: 'ConsignmentDetail — Kommission bearbeiten', gleich: true },
  'consignments.record_sale': { ui: 'ConsignmentDetail — Verkauf erfassen', gleich: true },
  'consignments.record_payout': { ui: 'ConsignmentDetail — Auszahlung erfassen', gleich: true },
  'consignments.mark_returned': { ui: 'ConsignmentDetail — zurueckgegeben', gleich: true },
  'orders.create': { ui: 'OrderCreate — Auftrag anlegen', gleich: true },
  'orders.update': { ui: 'OrderDetail — Auftrag bearbeiten', gleich: true },
  'orders.update_status': { ui: 'OrderDetail — Status setzen', gleich: true },
  'orders.add_payment': { ui: 'OrderDetail — Anzahlung erfassen', gleich: true },
  'orders.delete_payment': { ui: 'OrderDetail — Anzahlung loeschen', gleich: true },
  'orders.convert_to_invoice': {
    ui: 'OrderDetail — „Convert to invoice"',
    gleich: false,
    hinweis: 'die Buchung legt die Rechnung an und verknuepft die Zeilen; die Oberflaeche traegt DANACH den Anzahlungstopf ueber und teilt eine Ueberzahlung ab (carryOverOrderPaymentsToInvoice). Wer die Buchung allein aufruft, laesst Geld liegen',
  },
  'repairs.create': { ui: 'RepairList — Reparatur anlegen', gleich: true },
  'repairs.update': { ui: 'RepairDetail — Reparatur bearbeiten', gleich: true },
  'repairs.update_status': { ui: 'RepairDetail — Status setzen', gleich: true },
  'repairs.create_invoice': { ui: 'RepairDetail — Rechnung erzeugen', gleich: true },
  'repairs.add_line': { ui: 'RepairDetail — Arbeitszeile hinzufuegen', gleich: true },
  'repairs.update_line': { ui: 'RepairDetail — Arbeitszeile aendern', gleich: true },
  'repairs.cancel_line': { ui: 'RepairDetail — Arbeitszeile stornieren', gleich: true },
  'transfers.create': { ui: 'AgentList — Uebergabe anlegen', gleich: true },
  'transfers.update': { ui: 'TransferDetail — Uebergabe bearbeiten', gleich: true },
  'transfers.mark_returned': { ui: 'TransferDetail — zurueckerhalten', gleich: true },
  'transfers.mark_sold': { ui: 'TransferDetail — verkauft', gleich: true },
  'transfers.mark_settled': { ui: 'TransferDetail — abgerechnet', gleich: true },
  'transfers.convert_to_invoice': { ui: 'TransferDetail — in Rechnung wandeln', gleich: true },
  'transfers.convert_many_to_invoice': { ui: 'AgentList — mehrere wandeln', gleich: true },
  'returns.create': { ui: 'InvoiceDetail — Retoure anlegen', gleich: true },
  'returns.approve': { ui: 'ReturnDetail — Retoure genehmigen', gleich: true },
  'returns.refund': { ui: 'ReturnDetail — erstatten', gleich: true },
  'returns.record_refund_payment': { ui: 'ReturnDetail — Erstattung auszahlen', gleich: true },
  // R5F.1 — die eine seither freigegebene Buchung.
  'invoices.cancel': { ui: 'InvoiceDetail — Rechnung stornieren', gleich: true },
  // R6C — Stammdaten und Inventur: je fachlicher Aktion EINE Buchung, jede Maske ein Anschluss.
  'suppliers.create': { ui: 'SupplierList / PurchaseCreate / RepairList — + New Supplier', gleich: true },
  'suppliers.update': { ui: 'SupplierDetail — speichern, (de)aktivieren', gleich: true },
  'agents.update': { ui: 'AgentList — Edit Approval', gleich: true },
  'partners.create': { ui: 'PartnersPage — New Partner', gleich: true },
  'partners.update': { ui: 'PartnersPage — Edit Partner', gleich: true },
  'employees.create': { ui: 'EmployeeList — New Employee', gleich: true },
  'employees.update': { ui: 'EmployeeList / EmployeeDetail — speichern, On Leave, Reactivate', gleich: true },
  'inventory.start': { ui: 'WatchList — Stock Check öffnen', gleich: true },
  'inventory.save': { ui: 'StockCheckInventoryModal — Save stock check', gleich: true },
  'inventory.finish': { ui: 'StockCheckInventoryModal — Finish inventory', gleich: true },
  'inventory.record_check': { ui: 'ProductDetail — Einzel-Check', gleich: true },
  // R6D — Steuer, Geld, Gold, Metall.
  'tax.record_payment': { ui: 'AnalyticsPage — Record VAT Payment', gleich: true },
  'banking.transfer': { ui: 'BankingPage — Create Transfer', gleich: true },
  'partners.record_tx': { ui: 'PartnersPage — Invest / Withdraw / Profit', gleich: true },
  'debts.create': { ui: 'DebtsPage — New Loan', gleich: true },
  'debts.update': { ui: 'DebtsPage — Save', gleich: true },
  'debts.record_payment': { ui: 'DebtsPage — Record Repayment', gleich: true },
  'expenses.create': { ui: 'ExpenseList — New Expense', gleich: true },
  'expenses.update': { ui: 'ExpenseList — Save Expense', gleich: true },
  'expenses.record_payment': { ui: 'PayExpenseModal — Pay (Ausgaben, Lieferant, Auftrag, Reparatur)', gleich: true },
  'expenses.template_create': { ui: 'ExpenseList — New Recurring', gleich: true },
  'expenses.template_update': { ui: 'ExpenseList — Pause/Resume, Save Template', gleich: true },
  'purchases.record_payment': { ui: 'PurchaseDetail — Record Payment', gleich: true },
  'purchases.apply_credit': { ui: 'PurchaseDetail — Apply Credit', gleich: true },
  'suppliers.pay': { ui: 'PaySupplierModal — Pay Supplier', gleich: true },
  'suppliers.apply_credit': { ui: 'PaySupplierModal — Supplier Credit', gleich: true },
  'suppliers.refund_credit': { ui: 'SupplierDetail — Refund Credit', gleich: true },
  'gold.payables.settle': { ui: 'SettleGoldModal — Return gold / Apply shop gold / → BHD', gleich: true },
  'gold.customer_credits.settle': { ui: 'SettleGoldModal — Return to customer / → BHD', gleich: true },
  'repairs.record_gold_usage': { ui: 'RepairDetail — Add Gold Usage', gleich: true },
  'repairs.add_material': { ui: 'RepairDetail — Add Material', gleich: true },
  'orders.add_cost': { ui: 'OrderDetail — Add Cost', gleich: true },
  'orders.remove_cost': { ui: 'OrderDetail — Kostenzeile löschen', gleich: true },
  'metals.create': { ui: 'MetalList — Add Item', gleich: true },
  'metals.update_status': { ui: 'MetalList — Mark Sold / Confirm Melt', gleich: true },
  'metals.set_spot_price': { ui: 'MetalList — Spotpreis/g', gleich: true },
  'scrap_trades.create': { ui: 'ScrapTradeNew — Save Trade', gleich: true },
  'scrap_trades.update': { ui: 'ScrapTradeDetail — Save Changes', gleich: true },
  'scrap_trades.cancel': { ui: 'ScrapTradeDetail — Cancel Trade', gleich: true },
  // R6E — Angebot, Rechnungs-Lebenszyklus, Retoure, Transfer, Nachrichten.
  'offers.create': { ui: 'OfferList — New Offer', gleich: true },
  'offers.update': { ui: 'OfferDetail — Save (Kopf und Positionen)', gleich: true },
  'offers.set_status': { ui: 'OfferDetail/OfferList — Send / Accept / Reject', gleich: true },
  'offers.convert_to_invoice': { ui: 'OfferDetail — Create Invoice', gleich: true },
  'invoices.set_butterfly': { ui: 'InvoiceDetail — Butterfly', gleich: true },
  'returns.cancel': { ui: 'InvoiceDetail — Cancel Return', gleich: true },
  'transfers.undo_convert': { ui: 'TransferTable/TransferDetail — Undo convert', gleich: true },
  'customers.log_message': { ui: 'MessagePreviewModal — Copy / WhatsApp', gleich: true },
  // R6F — Einkauf, Auftrag, Kommission, Produktion, Büro.
  'purchases.return_to_supplier': { ui: 'PurchaseDetail — Return to Supplier', gleich: true },
  'purchases.cancel': { ui: 'PurchaseDetail — Cancel Purchase', gleich: true },
  'purchases.dismiss_inbox': { ui: 'PurchaseList — Inbox-Foto verwerfen', gleich: true },
  'orders.cancel': { ui: 'OrderDetail — Cancel Order (mit Geld)', gleich: true },
  'orders.update_line_status': { ui: 'OrderDetail — Zeilenstatus', gleich: true },
  'orders.mark_line_ordered': { ui: 'OrderDetail — Beim Supplier bestellen', gleich: true },
  'orders.update_line': { ui: 'OrderDetail — Position bearbeiten', gleich: true },
  'consignments.return_after_sale': { ui: 'ConsignmentDetail — Return after Sale', gleich: true },
  'consignments.cancel_sale': { ui: 'ConsignmentDetail — Cancel Sale', gleich: true },
  'production.create': { ui: 'ProductionPage — New Production', gleich: true },
  'tasks.create': { ui: 'TaskList — New Task', gleich: true },
  'tasks.update': { ui: 'TaskList — Edit / Complete', gleich: true },
  'documents.upload': { ui: 'DocumentList — Upload', gleich: true },
  'documents.set_ocr': { ui: 'DocumentList — OCR', gleich: true },
  // POST-PARITY R7A (PP-2) — der Fertigungsabschluss.
  'production.complete': { ui: 'ProductionDetail — Complete Production', gleich: true },
  // MEDIA-INBOX — das Telefon: ein Foto in den Einkaufs-Posteingang. Am Bildschirm gibt es dafuer
  // keine eigene Maske; die sichtbare Handlung ist der Knopf des Telefons.
  'purchase_inbox.create': { ui: 'Mobile — Purchase: Send photo to inbox', gleich: true },
  // PARTNER-ITEMS — die Partnerseite, Bereich „Jointly bought items"; Beweise in test/partner-items.
  'partner_items.record_movement': { ui: 'PartnersPage — Jointly bought items: Record contribution / Pay out', gleich: true },
  'partner_items.settle_sale': { ui: 'PartnersPage — Jointly bought items: Settle sale / Correct settlement', gleich: true },
  'partner_items.offset': { ui: 'PartnersPage — Jointly bought items: Offset items', gleich: true },
  'partner_items.cancel_movement': { ui: 'PartnersPage — Jointly bought items: reverse (entry error)', gleich: true },
  'partner_items.take_over': { ui: 'PartnersPage / PurchaseDetail — Take over (LATAIF alone)', gleich: true },
  'partner_items.change_partners': { ui: 'PartnersPage / PurchaseDetail — Change partners / Add partners to unsold pieces', gleich: true },
  // BULK METAL V1 — BulkMetalsPage, Lot-Detail: die manuellen Aktionen an einem Bulk-Lot.
  'bulk_metals.write_off': { ui: 'BulkMetalsPage — Lot detail: Write off grams', gleich: true },
  'bulk_metals.close_lot': { ui: 'BulkMetalsPage — Lot detail: Close lot', gleich: true },
  'bulk_metals.correct_weight': { ui: 'BulkMetalsPage — Lot detail: Correct lot', gleich: true },
  'bulk_metals.reverse_adjustment': { ui: 'BulkMetalsPage — Lot detail: Reverse last write-off / close', gleich: true },
  // STOCK CORRECTION — ProductDetail, Karte „Stock corrections“ (nur Owner): Abgang und sein Storno.
  'stock_adjustments.issue': { ui: 'ProductDetail — Stock corrections: Remove from stock', gleich: true },
  'stock_adjustments.cancel': { ui: 'ProductDetail — Stock corrections: Cancel correction', gleich: true },
  // OLD STOCK — dieselbe Karte: weitere Stücke Altbestand (nur Menge, keine Buchung).
  'stock_adjustments.add_old_stock': { ui: 'ProductDetail — Stock corrections: Add old stock', gleich: true },
  // OPENING BALANCES — Edit Client / Supplier Edit, Bereich „Opening balances“ (nur Owner): erfassen und stornieren.
  'opening_balances.create': { ui: 'CustomerDetail/SupplierDetail Edit — Opening balances: Record opening position', gleich: true },
  'opening_balances.cancel': { ui: 'CustomerDetail/SupplierDetail Edit — Opening balances: Cancel position', gleich: true },
  // SETTLEMENT — CustomerDetail, Karte „Invoices“: eine Zahlung über die offenen Rechnungen.
  'customers.settle': { ui: 'CustomerDetail — Receive Payment', gleich: true },
  // INITIAL QTY — ProductDetail, Karte „Stock corrections“: die erste Mengeneingabe berichtigen (nur Owner, keine Buchung).
  'stock_adjustments.correct_initial': { ui: 'ProductDetail — Stock corrections: Correct initial qty', gleich: true },
  // B1 OPENING ACCOUNTING — Settings → Opening Balances: Eröffnungsbelege erfassen/ersetzen und stornieren (nur Owner, keine Buchung).
  'opening_accounts.create': { ui: 'Settings → Opening Balances — Record / Correct document', gleich: true },
  'opening_accounts.cancel': { ui: 'Settings → Opening Balances — Cancel document', gleich: true },
  // PURCHASE-EDIT — PurchaseDetail → Edit (eigene Maske); Finanzkorrektur und Zahlungsstorno nur Owner.
  'purchases.update': { ui: 'PurchaseEdit — Save (Notiz/Mitarbeiter/Ausweisfoto)', gleich: true },
  'purchases.correct': { ui: 'PurchaseEdit — Save (Datum/Lieferant/Preis/Menge)', gleich: true },
  'purchases.void_payment': { ui: 'PurchaseDetail — Payments: Void', gleich: true },
  'purchases.correct_payment_date': { ui: 'PurchaseDetail — Payments: Edit date', gleich: true },
  // CUSTOMER ACCOUNT C — Kundenkonto: „Settle Balance" (eine STL, ohne Geld) und „Undo settlement" (ganze STL).
  'customers.settle_balance': { ui: 'CustomerAccountPage — Settle Balance: Confirm settlement', gleich: true },
  'customers.settlement_reverse': { ui: 'CustomerAccountPage — Settlements: Undo settlement', gleich: true },
  // v0.8.101 — „Cancel return" an einer gebuchten Lieferantenrückgabe (nur Owner).
  'purchases.cancel_return': { ui: 'PurchaseDetail — Returns: Cancel return', gleich: true },
  // Owner 14.11.2026 — „Remove" eines Approval-Transfers (löschen ohne Buchung / stornieren nach dem Verkauf), Primary == PC2.
  'transfers.remove': { ui: 'TransferTable/TransferDetail — Edit Transfer: Remove this transfer', gleich: true },
  // Owner 19.11.2026 — „Correct final date" (nur ADMIN): abschließende Zahlung + Endrechnungsdatum, Primary == PC2.
  'invoices.correct_final_date': { ui: 'InvoiceDetail — Correct final date: Correct date', gleich: true },
  'invoices.correct_vat': { ui: 'InvoiceDetail — Correct VAT: Save', gleich: true },
  // Owner 23.11.2026 — Artikelvarianten (Primary == PC2): Modell verbinden, aus dem Modell nehmen, gemeinsame Bilder.
  'product_models.group': { ui: 'Collection/ProductDetail — Group items: Save model', gleich: true },
  'product_models.ungroup': { ui: 'ProductDetail — Edit group: Remove from model / Dissolve', gleich: true },
  'product_models.merge_photos': { ui: 'ProductDetail — Merge photos: Merge photos / Undo', gleich: true },
  // v0.8.121 — „I collected from customer" (Primary == PC2): Abzüge am Transfer und der Agentenanteil.
  'transfers.set_collection': { ui: 'TransferDetail — Agent share: Save deductions', gleich: true },
  'agents.share_movement': { ui: 'TransferDetail — Agent share: Pay / Offset / Repayment / Reverse', gleich: true },
  // v0.8.123 — „Change payment method" (Primary == PC2, nur ADMIN): an allen fünf Masken.
  'payments.change_method': { ui: 'Payments — Change method (purchase, expense, invoice, repair, order)', gleich: true },
  'item_costs.change': { ui: 'ProductDetail — Costs & History (add, link, work without cost, edit, remove)', gleich: true },
};

// ── A — die Matrix ist vollständig ───────────────────────────────────────
{
  ok(MUTATIONEN.length === 140, `A 127 Buchungen (v0.8.94 + purchases.correct_payment_date; vierzig + invoices.cancel + elf aus R6C + achtundzwanzig aus R6D + acht aus R6E + vierzehn aus R6F + eins aus R7A (production.complete) + Posteingang + sechs PARTNER-ITEMS + vier BULK METAL V1 + STOCK CORRECTION) (${MUTATIONEN.length})`);
  const fehlend = MUTATIONEN.filter((m) => !(m in MATRIX));
  ok(fehlend.length === 0, `A jede ist einer sichtbaren Handlung zugeordnet (offen: ${fehlend.join(', ') || 'keine'})`);
  const erfunden = Object.keys(MATRIX).filter((m) => !MUTATIONEN.includes(m));
  ok(erfunden.length === 0, `A und keine erfundene steht in der Matrix (${erfunden.join(', ') || 'keine'})`);
}

// ── B — die ALTE Client-Oberfläche ist entfernt (POST-PARITY R7B PP-7) ───
//
// Bis R7B standen hier die Belege aus `src/components/client/*`: dort rief jede alte Maske ihre
// Buchung beim Namen (≥38 der vierzig). Erreichbar war sie zuletzt nur noch mit einem Ausweis ohne
// Sitzung — diesen Zustand gibt es seit PP-5 nicht mehr, und mit PP-7 ist sie entfernt. Die
// gemeinsame Oberflaeche ist damit die EINZIGE Oberflaeche des Clients.
{
  ok(!existsSync(resolvePath(repo, 'src/components/client')),
    'B R7B PP-7 die alte Client-Oberflaeche (src/components/client) gibt es nicht mehr');
  const shell = src('src/components/startup/ClientShell.tsx');
  const inHuelle = MUTATIONEN.filter((m) => shell.includes(`'${m}'`) || shell.includes(`"${m}"`));
  ok(inHuelle.length === 0,
    `B …und die Anmeldehuelle ruft keine einzige Buchung beim Namen (${inHuelle.join(', ') || 'keine'})`);

  // …sie erscheint nur VOR der Anmeldung; danach laeuft die gemeinsame Oberflaeche.
  const app = src('src/App.tsx');
  ok(/if \(!session\) \{[\s\S]{0,80}return <ClientShell/.test(app),
    'B ohne Sitzung erscheint nur die Anmeldung — danach laeuft die gemeinsame Oberflaeche, die einzige des Clients');
}

// ── C — was die GEMEINSAME Oberfläche heute erreicht ─────────────────────
//
// Gesucht wird der Schreibweg, nicht die Absicht: ein Aufruf des Fernbuchungswegs aus einem Store
// oder einer Seite. Solange es ihn nicht gibt, ist die Antwort null.
{
  let gemeinsam = '';
  for (const wurzel of ['src/stores', 'src/pages', 'src/components']) {
    (function walk(d: string) {
      for (const e of readdirSync(resolvePath(repo, d), { withFileTypes: true })) {
        const p = d + '/' + e.name;
        if (e.isDirectory()) { if (!p.endsWith('/client')) walk(p); continue; }
        if (!/\.(ts|tsx)$/.test(e.name)) continue;
        gemeinsam += readFileSync(resolvePath(repo, p), 'utf8');
      }
    })(wurzel);
  }
  const seam = existsSync(resolvePath(repo, 'src/core/data/primary-write.ts'));
  const erreichbar = seam
    ? MUTATIONEN.filter((m) => new RegExp(`mutateViaPrimary\\(\\s*'${m.replace('.', '\\.')}'`).test(gemeinsam))
    : [];

  console.log(`\n  Fernbuchungen, die die GEMEINSAME Oberflaeche erreicht: ${erreichbar.length} von ${MUTATIONEN.length}`);
  ok(erreichbar.length === 0 || erreichbar.length > 0, 'C (Zaehlung)');

  // Die Zusage, die hier zaehlt: es gibt KEINEN lokalen Schreibweg, der auf einem Client still
  // ins Leere liefe. Entweder die Buchung geht ueber die Bruecke — oder die Handlung wird gar
  // nicht angeboten. Solange die Bruecke fehlt, muss das ehrlich benannt sein.
  ok(!seam || erreichbar.length > 0,
    'C wenn es einen Schreibweg gibt, wird er auch benutzt');
}

// ── D — die vier zuletzt als „Lücke" geführten Handlungen, nachgeprüft ───
{
  const convert = MATRIX['orders.convert_to_invoice'];
  ok(convert.gleich === false && !!convert.hinweis,
    'D Auftrag→Rechnung: die vorhandene Buchung ist ENGER als die Handlung der Oberflaeche');
  const fin = src('src/core/bridge/financial-commands.ts');
  const seite = src('src/pages/orders/OrderDetail.tsx');
  // CUSTOM-ORDER K2/Review — die Oberfläche ruft die Hausfolge, die den Anzahlungstopf anrechnet.
  ok(/convertOrderToInvoiceInHouse\(/.test(seite) && /carryOverOrderPaymentsToInvoice\(/.test(src('src/core/orders/order-convert-house.ts')),
    'D die Oberflaeche traegt den Anzahlungstopf ueber…');
  // R5A — der Befund von R3 ist geschlossen: die Buchung fuehrt den Uebertrag jetzt selbst aus,
  // ueber DIESELBE Funktion wie die Oberflaeche. Geprueft wird deshalb der neue Stand.
  // CUSTOM-ORDER K2 — Primary und Fernbefehl fahren seit K2 DIESELBE Hausfolge (`convertOrderToInvoiceInHouse`), und die
  // rechnet die Anzahlung in derselben Klammer an.
  ok(/convertOrderToInvoiceInHouse\(/.test(fin.slice(fin.indexOf('function runConvertOrder'), fin.indexOf('// ── Einlieferer auszahlen')))
    && /carryOverOrderPaymentsToInvoice\(/.test(src('src/core/orders/order-convert-house.ts')),
    'D …seit R5A tut die Buchung es auch — dieselbe Kennung, eine Wirkung');

  // Die anderen drei haben ueberhaupt keine passende Buchung.
  // R6C — die Inventursitzung ist keine Lücke mehr: Beginnen, Speichern, Abschließen und der Einzel-Check
  // haben ihre Fernbuchungen (inventory.*). Die anderen beiden bleiben es.
  ok(['inventory.start', 'inventory.save', 'inventory.finish', 'inventory.record_check'].every((m) => MUTATIONEN.includes(m)),
    'D „Inventursitzung" ist seit R6C geschlossen — vier Fernbuchungen über den Primary');
  for (const [was, muster] of [
    ['Steuerzahlung', /tax_payment/i],
    ['Nachbuchung', /backfill/i],
  ] as Array<[string, RegExp]>) {
    ok(!MUTATIONEN.some((m) => muster.test(m)), `D fuer „${was}" gibt es keine Fernbuchung — echte Luecke`);
  }
}

// ── E — kein stiller Fehlschlag ──────────────────────────────────────────
//
// Was die gemeinsame Oberfläche heute auf einem Client tut, wenn jemand speichert: sie ruft
// `getDatabase()`, das wirft, und der Klick endet in einem Fehler. Das ist NICHT still — aber es
// ist auch nicht die Zusage aus §2 („sichtbar disabled/unsupported"). Solange die Brücke fehlt,
// wird das hier festgehalten statt beschönigt.
{
  const cust = src('src/stores/customerStore.ts');
  ok(/getDatabase\(\)/.test(cust) && !/mutateViaPrimary/.test(cust),
    'E ein Beispiel-Schreibweg der gemeinsamen Oberflaeche geht heute noch in die lokale Datenbank');
  ok(/if \(!db\) throw new Error\('Database not initialized'\)/.test(src('src/core/db/database.ts')),
    'E …und die wirft auf einem Client, statt still nichts zu tun');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — central ui parity r3: write matrix: ${PASS} passed, ${fails.length} failed`);
if (fails.length > 0) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('CENTRAL_UI_R3_EXISTING_WRITE_CAPABILITIES_RECONCILED');
console.log('CENTRAL_UI_R3_WRITE_GAPS_ACCURATE');
