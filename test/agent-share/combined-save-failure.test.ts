// Approval-Sammelrechnung bei Speicherfehlern (Owner 22.12.2026, Prüfung vor v0.8.144). Run: node test/agent-share/combined-save-failure.test.ts
// Echte database.ts, echte Datei, echter Speicherweg (Temp → prüfen → umbenennen), echte Warteschlange, echter PC2-Auftrag,
// echter Abgleich gegen einen Testserver. Gestellt ist nur die Dateischicht, die auf Wunsch scheitert. „Neustart" ist ein
// eigener Prozess, der die Datei öffnet, wie sie auf der Platte liegt.
//   Eltern-Lauf: A Anlegen · B/C Korrektur offen/teilbezahlt · D Abbruch an JEDER Schreibanweisung · E PC2 · F Abgleich · H COMMIT scheitert · G Herkunft
import { copyFileSync, existsSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { commitWirdAbgelehnt, datei, ende, lade, ok, ordner, platte, server, serverStarten, SQL, wirft, type Db } from './_echte-db.ts';

interface Auftrag { was: 'stand' | 'anlegen' | 'korrigieren' | 'pc2'; tids?: string[]; inv?: string; kennung?: string }
interface Antwort { stand: string; ergebnis: string; art: string }
const auftrag: Auftrag | null = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : null;
if (auftrag) copyFileSync(process.argv[3], datei);

const D = await lade<typeof import('../../src/core/db/database.ts')>('src/core/db/database.ts');
await D.initDatabase();
const db = D.getDatabase() as unknown as Db;
const house = await lade<typeof import('../../src/core/agents/transfer-house.ts')>('src/core/agents/transfer-house.ts');
const combined = await lade<typeof import('../../src/core/agents/combined-sale-date.ts')>('src/core/agents/combined-sale-date.ts');
const action = await lade<typeof import('../../src/core/data/primary-action.ts')>('src/core/data/primary-action.ts');
const notice = await lade<typeof import('../../src/core/data/unsaved-notice.ts')>('src/core/data/unsaved-notice.ts');
const shared = await lade<typeof import('../../src/core/data/shared-write.ts')>('src/core/data/shared-write.ts');
const registry = await lade<typeof import('../../src/core/bridge/command-registry.ts')>('src/core/bridge/command-registry.ts');
await lade('src/core/bridge/lifecycle-commands.ts');
const durability = await lade<typeof import('../../src/core/bridge/durability-state.ts')>('src/core/bridge/durability-state.ts');
const sync = await lade<typeof import('../../src/core/sync/sync-service.ts')>('src/core/sync/sync-service.ts');
const { useInvoiceStore } = await lade<typeof import('../../src/stores/invoiceStore.ts')>('src/stores/invoiceStore.ts');
const { useAgentStore } = await lade<typeof import('../../src/stores/agentStore.ts')>('src/stores/agentStore.ts');
const { useProductStore } = await lade<typeof import('../../src/stores/productStore.ts')>('src/stores/productStore.ts');
const { useCustomerStore } = await lade<typeof import('../../src/stores/customerStore.ts')>('src/stores/customerStore.ts');

const NOW = '2026-11-20T10:00:00.000Z', ALT = '2026-11-30', NEU = '2026-11-26';
const TABELLEN = ['invoices', 'invoice_lines', 'agent_transfers', 'agent_settlement_payments', 'agent_share_movements', 'payments', 'ledger_entries', 'products',
  'stock_lots', 'customers', 'customer_credits', 'item_partner_movements', 'purchase_line_partners', 'purchases', 'purchase_lines', 'expenses',
  'document_sequences', 'audit_log', 'remote_command_ledger', 'sync_changelog'];
/** Der ganze fachliche Inhalt einer Datenbank — Zeile für Zeile, damit „unverändert" wirklich unverändert heißt. */
const standVon = (d: Db): string => TABELLEN.map((t) => {
  const da = d.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [t]).length > 0;
  return t + '=' + (da ? JSON.stringify(d.exec(`SELECT * FROM ${t} ORDER BY rowid`)[0]?.values ?? []) : 'fehlt');
}).join('\n');
const stand = (): string => standVon(db);
const plattenStand = (): string => { const d = new SQL.Database(readFileSync(datei)); try { return standVon(d); } finally { d.close(); } };
const eins = (sql: string, p: unknown[] = [], d: Db = db): unknown => d.exec(sql, p)[0]?.values?.[0]?.[0];
const zahl = (sql: string, p: unknown[] = []): number => Number(eins(sql, p) ?? 0);
const lesen = (): void => {
  useProductStore.getState().loadProducts(); useCustomerStore.getState().loadCustomers(); useInvoiceStore.getState().loadInvoices();
  useAgentStore.getState().loadAgents(); useAgentStore.getState().loadTransfers();
};
const steuern = (tids: readonly string[]) => Object.fromEntries(tids.map((t, i) => [t, i % 2 ? 'VAT_10' : 'MARGIN'])) as never;
const anlegen = (tids: readonly string[], tag = ALT) => house.convertTransfersOnPrimary(tids, { customerId: 'cust-2' } as never, steuern(tids), tag);
const korrigieren = (w: { tids: readonly string[]; inv: string }, tag = NEU) => combined.correctCombinedSaleDatesOnPrimary({ invoiceId: w.inv, invoiceDate: tag,
  saleDates: Object.fromEntries(w.tids.map((t) => [t, tag])), reason: 'sold then, entered later',
  expected: { invoice: zahl('SELECT revision FROM invoices WHERE id=?', [w.inv]), transfers: Object.fromEntries(w.tids.map((t) => [t, zahl('SELECT revision FROM agent_transfers WHERE id=?', [t])])) } });
const uuid = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const vonPc2 = (tids: readonly string[], kennung: string, revs: readonly number[]) => registry.executeCommand('transfers.convert_many_to_invoice',
  { input: { transfers: tids.map((id, i) => ({ id, expectedRevision: revs[i] })), customerId: 'cust-2', taxSchemes: steuern(tids), invoiceDate: ALT } },
  { commandId: kennung, tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN', payloadHash: 'h-' + kennung });
/** So sieht es das Formular: dieselbe Weiche wie in TransferTable. */
const maske = async <T,>(f: () => Promise<T>) => { const r = await shared.runSharedWrite(false, { local: () => notice.withUnsavedNotice(f), remote: () => ({}) }, null); return r.kind === 'ok' ? { kind: 'ok', code: '', message: '' } : r; };

if (auftrag) {
  lesen();
  let ergebnis = '', art = '';
  if (auftrag.was === 'anlegen') { const r = await maske(() => anlegen(auftrag.tids!)); art = r.kind; ergebnis = r.message; }
  if (auftrag.was === 'korrigieren') { const r = await maske(() => korrigieren({ tids: auftrag.tids!, inv: auftrag.inv! })); art = r.kind; ergebnis = r.message; }
  if (auftrag.was === 'pc2') { const r = await vonPc2(auftrag.tids!, auftrag.kennung!, auftrag.tids!.map((t) => zahl('SELECT revision FROM agent_transfers WHERE id=?', [t]))); art = r.kind; ergebnis = JSON.stringify(r); }
  if (auftrag.was !== 'stand') await D.saveDatabaseDurably();
  writeFileSync(process.argv[4], JSON.stringify({ stand: stand(), ergebnis, art } satisfies Antwort));
  writeFileSync(process.argv[4] + '.db', readFileSync(datei));
  process.exit(0);
}

// ── Aufbau ──
const { useSupplierStore } = await lade<typeof import('../../src/stores/supplierStore.ts')>('src/stores/supplierStore.ts');
const { usePurchaseStore } = await lade<typeof import('../../src/stores/purchaseStore.ts')>('src/stores/purchaseStore.ts');
const { usePartnerStore } = await lade<typeof import('../../src/stores/partnerStore.ts')>('src/stores/partnerStore.ts');
const { useAuthStore } = await lade<typeof import('../../src/stores/authStore.ts')>('src/stores/authStore.ts');
useAuthStore.setState({ session: { userId: 'user-test', branchId: 'branch-main', role: 'ADMIN' } as never });
const purchaseHouse = await lade<typeof import('../../src/core/purchases/purchase-house.ts')>('src/core/purchases/purchase-house.ts');
db.run("INSERT OR IGNORE INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
db.run("INSERT OR IGNORE INTO categories (id, branch_id, name, icon, color, created_at, updated_at) VALUES ('cat-w','branch-main','W','w','#000',?,?)", [NOW, NOW]);
db.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
  VALUES ('cust-2','branch-main','Agent','Test','BH','en',0,'[]','collector','active',?,?)`, [NOW, NOW]);
db.run("INSERT INTO suppliers (id, branch_id, name, active, created_at, updated_at) VALUES ('sup-1','branch-main','Lieferant',1,?,?)", [NOW, NOW]);
db.run("INSERT INTO partners (id, branch_id, name, share_percentage, active, created_at, updated_at) VALUES ('pa-b','branch-main','Bashir',0,1,?,?)", [NOW, NOW]);

let nr = 0;
/** Zwei verkaufte Approval-Artikel, der zweite zu 40 % einem Partner — alles auf der Platte. */
async function verkauft(): Promise<string[]> {
  const tids: string[] = [];
  for (const partner of [false, true]) {
    const p = 'p' + (++nr);
    db.run(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition, scope_of_delivery, purchase_price, purchase_currency,
        planned_sale_price, stock_status, tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
      VALUES (?,'branch-main','cat-w','Rolex',?,?,0,'Pre-Owned','[]',0,'BHD',250,'sold',?,0,'[]','{}','OWN',?,?)`, [p, 'M ' + p, 'SKU-' + p, partner ? 'VAT_10' : 'MARGIN', NOW, NOW]);
    useSupplierStore.getState().loadSuppliers(); usePurchaseStore.getState().loadPurchases(); usePartnerStore.getState().loadPartners(); lesen();
    await purchaseHouse.createPurchaseOnPrimary({ supplierId: 'sup-1', purchaseDate: '2026-11-18', taxScheme: 'ZERO', paymentAmount: 130, paymentMethod: 'bank', notes: '', staffId: '',
      lines: [{ mode: 'existing', productId: p, brand: 'Rolex', name: 'M ' + p, sku: 'SKU-' + p, categoryId: 'cat-w', quantity: 1, unitPrice: 130,
        ...(partner ? { partnerShares: [{ partnerId: 'pa-b', sharePct: 40 }] } : {}) }] } as never);
    lesen();
    const t = await house.createTransferOnPrimary({ customerId: 'cust-2', productId: p, ourPrice: 200, settlementModel: 'full', transferredAt: '2026-11-20' } as never);
    await action.runOnPrimary(() => { useAgentStore.getState().markTransferSold(t.id, 200, undefined, true); }, lesen);
    await action.runOnPrimary(() => { useAgentStore.getState().updateTransfer(t.id, { soldAt: ALT + 'T12:00:00.000Z' }); }, lesen);
    tids.push(t.id);
  }
  await D.saveDatabaseDurably(); lesen();
  return tids;
}
const rechnungen = (tids: readonly string[]): number => zahl(`SELECT COUNT(DISTINCT il.invoice_id) FROM invoice_lines il JOIN agent_transfers t ON t.product_id = il.product_id
  JOIN invoices i ON i.id = il.invoice_id AND i.status != 'CANCELLED' WHERE t.id IN (${tids.map(() => '?').join(',')})`, [...tids]);
const forderung = (): number => zahl("SELECT CAST(ROUND(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END)*1000) AS INTEGER) FROM ledger_entries WHERE account='ACCOUNTS_RECEIVABLE'");
const umsatz = (): number => zahl("SELECT CAST(ROUND(SUM(CASE WHEN direction='DEBIT' THEN -amount ELSE amount END)*1000) AS INTEGER) FROM ledger_entries WHERE account LIKE '%REVENUE%'");
const summe0 = (): boolean => Math.abs(zahl("SELECT SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END) FROM ledger_entries")) < 0.001;

let lauf = 0;
function neustart(a: Auftrag, quelle = datei): Antwort {
  const b = `${ordner}/n${++lauf}`;
  writeFileSync(b + '.in', JSON.stringify(a)); copyFileSync(quelle, b + '.quelle');
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), b + '.in', b + '.quelle', b + '.out'], { encoding: 'utf8' });
  if (!existsSync(b + '.out')) throw new Error('Neustart-Lauf brach ab: ' + r.stdout + r.stderr.slice(0, 800));
  return JSON.parse(readFileSync(b + '.out', 'utf8'));
}
const zaehle = (a: Antwort, tabelle: string): number => (JSON.parse(a.stand.split('\n').find((x) => x.startsWith(tabelle + '='))!.slice(tabelle.length + 1)) as unknown[]).length;

/** Die drei Arten, wie nach dem COMMIT die Datei nicht entsteht. */
const PANNEN: Array<{ name: string; an: () => void; aus: () => Promise<void> }> = [
  { name: 'Platte voll', an: () => { platte.vorSchreiben = () => { throw new Error('disk full'); }; }, aus: async () => { platte.vorSchreiben = null; } },
  { name: 'Umbenennen verweigert', an: () => { platte.vorUmbenennen = () => { throw new Error('access denied'); }; }, aus: async () => { platte.vorUmbenennen = null; } },
];
const meldungen = new Set<string>();

/** Der gemeinsame Ablauf für A, B, C: scheitern, wiederholen, abstürzen, erholen. */
async function pruefe(name: string, panne: (typeof PANNEN)[number], tids: string[], tat: () => Promise<unknown>, neu: Auftrag, erwarteteRechnungen: number): Promise<void> {
  const N = `${name} · ${panne.name}`;
  const vorher = stand(), arVorher = forderung(), umVorher = umsatz();
  ok(plattenStand() === vorher, `${N}: Ausgangslage — Speicher und Platte gleich`);
  panne.an();
  const r = await maske(tat);
  const nachher = stand();
  meldungen.add(r.message);
  ok(r.kind !== 'ok' && r.message !== '', `${N}: keine Erfolgsmeldung (${r.kind}: ${r.message})`);
  ok(nachher !== vorher && summe0(), `${N}: der Vorgang ist im Speicher vollständig gebucht, Hauptbuch ausgeglichen`);
  ok(rechnungen(tids) === erwarteteRechnungen, `${N}: genau ${erwarteteRechnungen} Rechnung (${rechnungen(tids)})`);
  ok(plattenStand() === vorher, `${N}: die Datei trägt vollständig den alten Stand, nichts Halbes`);
  ok(durability.isDurabilityDegraded(), `${N}: der Rechner weiß, dass etwas ungespeichert ist`);
  ok(/not saved to disk yet — do not enter it again/.test(r.message) && r.kind === 'business_error' && r.code === 'NOT_SAVED_YET', `${N}: verständliche Meldung`);
  // Wiederholen, solange die Platte nicht schreibt: nichts wird ein zweites Mal gebucht.
  const w1 = await maske(tat);
  ok(w1.kind !== 'ok' && stand() === nachher, `${N}: Wiederholung bei defekter Platte abgewiesen, nichts verändert (${w1.message.slice(0, 70)})`);
  ok(w1.kind === 'business_error' && w1.code === 'DURABILITY_DEGRADED' && /nothing was done now/.test(w1.message), `${N}: Wiederholung sagt, dass jetzt nichts geschah`);
  // Absturz jetzt: der Neustart findet den alten Stand und bucht dieselbe Eingabe genau einmal.
  const alt = neustart({ was: 'stand' });
  ok(alt.stand === vorher, `${N}: Neustart nach dem Ausfall = Stand vor dem Vorgang`);
  const nochmal = neustart(neu);
  ok(nochmal.art === 'ok' && zaehle(nochmal, 'invoices') === zahl('SELECT COUNT(*) FROM invoices') && zaehle(nochmal, 'ledger_entries') === zahl('SELECT COUNT(*) FROM ledger_entries')
    && zaehle(nochmal, 'payments') === zahl('SELECT COUNT(*) FROM payments'), `${N}: nach dem Neustart erneut eingegeben — genau einmal gebucht (${nochmal.art} ${nochmal.ergebnis})`);
  // Die Platte schreibt wieder: die Wiederholung speichert nach, bucht aber nicht doppelt.
  await panne.aus();
  const w2 = await maske(tat);
  await D.saveDatabaseDurably();
  ok(!/do not enter it again/.test(w2.message), `${N}: ein echtes Nein bleibt ein echtes Nein`);
  ok(w2.kind !== 'ok' && stand() === nachher, `${N}: Wiederholung danach — als schon erledigt abgewiesen, nichts doppelt (${w2.message.slice(0, 70)})`);
  ok(plattenStand() === nachher && !durability.isDurabilityDegraded(), `${N}: der Vorgang steht jetzt vollständig auf der Platte`);
  ok(neustart({ was: 'stand' }).stand === nachher, `${N}: Neustart danach = derselbe Stand`);
  ok(forderung() === arVorher && (name.startsWith('A') || umsatz() === umVorher), `${N}: Forderung nicht doppelt (${(forderung() - arVorher) / 1000}), Umsatz ${(umsatz() - umVorher) / 1000}`);
  lesen();
}

const faelle: Array<{ tids: string[]; inv: string }> = [];
for (const p of PANNEN) {
  const tids = await verkauft();
  await pruefe('A Anlegen', p, tids, () => anlegen(tids), { was: 'anlegen', tids }, 1);
  faelle.push({ tids, inv: String(eins('SELECT invoice_id FROM agent_transfers WHERE id=?', [tids[0]])) });
}
for (const [i, w] of faelle.entries()) await pruefe('B Korrektur offen', PANNEN[i], w.tids, () => korrigieren(w), { was: 'korrigieren', ...w }, 1);
for (const [i, w] of faelle.entries()) {
  // Teilbezahlt, danach zurück auf den 30. — die zweite Korrektur derselben Rechnung.
  await action.runOnPrimary(() => { useInvoiceStore.getState().recordPayment(w.inv, 100, 'cash'); useInvoiceStore.getState().recordPayment(w.inv, 50, 'bank_transfer'); }, lesen);
  await korrigieren(w, ALT);
  const zahlungen = JSON.stringify(db.exec('SELECT * FROM payments WHERE invoice_id=?', [w.inv]));
  await pruefe('C Korrektur teilbezahlt', PANNEN[i], w.tids, () => korrigieren(w), { was: 'korrigieren', ...w }, 1);
  ok(JSON.stringify(db.exec('SELECT * FROM payments WHERE invoice_id=?', [w.inv])) === zahlungen && zahl('SELECT COUNT(*) FROM payments WHERE invoice_id=?', [w.inv]) === 2, 'C Zahlungen Zeile für Zeile unverändert');
}

// ── A2 · Fremd veränderte Datei: das Programm überschreibt sie nicht und meldet keinen Erfolg ──
{
  const tids = await verkauft(); const vorher = stand(); const letzteMarke = statSync(datei).mtime;
  utimesSync(datei, new Date(), new Date(Date.now() + 60_000));
  const r = await maske(() => anlegen(tids));
  ok(r.kind !== 'ok' && plattenStand() === vorher && rechnungen(tids) === 1, `A2 fremd geänderte Datei: kein Erfolg, Datei unberührt (${r.message.slice(0, 60)})`);
  const mitte = stand(); const w = await maske(() => anlegen(tids));
  ok(w.kind !== 'ok' && stand() === mitte, 'A2 Wiederholung abgewiesen, nichts doppelt');
  ok(neustart({ was: 'anlegen', tids }).art === 'ok', 'A2 Neustart: genau einmal neu eingeben geht');
  // Weiter im selben Prozess: die Datei wieder so, wie das Programm sie kennt, gibt es nur nach einem Neustart — hier wird die Marke zurückgesetzt.
  utimesSync(datei, new Date(), letzteMarke);
  await D.saveDatabaseDurably(); lesen();
}

// ── D · Abbruch an JEDER Schreibanweisung (auch mitten in der Ledger-Korrektur) und beim COMMIT ──
async function abbruch(name: string, tat: () => Promise<unknown>): Promise<void> {
  const roh = db.run.bind(db); let k = 0, bei = -1, treffer = '';
  // Der Begleiteintrag „Zeile geändert" (track.ts → logAudit) darf laut v0.8.143 fehlen, ohne den Vorgang zu kippen; der
  // eigentliche Nachweis der Korrektur (logAuditOrThrow) nicht. Der tolerierte Fall wird eigens geprüft (D Begleiteintrag).
  let begleitend = 0;
  const toleriert = (sql: string): boolean => /INTO audit_log/i.test(sql) && !/logAuditOrThrow/.test(new Error().stack ?? '');
  const kern = (sql: string): boolean => /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql);
  db.run = (sql: string, p?: unknown[]) => { if (kern(sql) && toleriert(sql)) begleitend++; else if (kern(sql) && k++ === bei) { treffer = sql.trim().replace(/\s+/g, ' ').slice(0, 60); throw new Error('simulated abort'); } return roh(sql, p); };
  const tiefe = Error.stackTraceLimit; Error.stackTraceLimit = 30;
  const vorher = stand(); let still = 0, ledger = 0, stellen = 0; const offen: string[] = [];
  for (bei = 0; bei < 2000; bei++) {
    k = 0; treffer = '';
    const r = await maske(tat);
    if (!treffer) { ok(r.kind === 'ok' && stellen > 0, `D ${name}: danach gelingt derselbe Vorgang (${stellen} Stellen, davon ${ledger} im Hauptbuch) ${r.message}`); break; }
    stellen++; if (/ledger_entries/i.test(treffer)) ledger++;
    if (r.kind === 'ok') { still++; offen.push(treffer); break; }
    if (stand() !== vorher || plattenStand() !== vorher) { offen.push('REST ' + treffer); break; }
  }
  db.run = roh as never; Error.stackTraceLimit = tiefe;
  ok(begleitend > 0, `D ${name}: Begleiteinträge ausgenommen`);
  ok(still === 0 && offen.length === 0, `D ${name}: jeder Abbruch wird gemeldet und vollständig zurückgenommen (${offen.join(' | ')})`);
  ok(ledger > 0 && summe0(), `D ${name}: Hauptbuch-Stellen getroffen (${ledger}), ausgeglichen`);
  await D.saveDatabaseDurably(); lesen();
}
{
  const tids = await verkauft();
  await abbruch('Anlegen', () => anlegen(tids));
  const w = { tids, inv: String(eins('SELECT invoice_id FROM agent_transfers WHERE id=?', [tids[0]])) };
  await abbruch('Korrektur offen', () => korrigieren(w));
  await action.runOnPrimary(() => { useInvoiceStore.getState().recordPayment(w.inv, 100, 'cash'); }, lesen);
  await abbruch('Korrektur teilbezahlt', () => korrigieren(w, ALT));
}

{
  // Alle Begleiteinträge scheitern: der Vorgang ist trotzdem vollständig, es fehlen NUR diese Protokollzeilen.
  const tids = await verkauft(); const roh = db.run.bind(db); let weg = 0; const tiefe = Error.stackTraceLimit; Error.stackTraceLimit = 30;
  db.run = (sql: string, p?: unknown[]) => { if (/INTO audit_log/i.test(sql) && !/logAuditOrThrow/.test(new Error().stack ?? '')) { weg++; throw new Error('simulated abort'); } return roh(sql, p); };
  const l0 = zahl('SELECT COUNT(*) FROM ledger_entries'); const a = await maske(() => anlegen(tids)); const l1 = zahl('SELECT COUNT(*) FROM ledger_entries');
  const w = { tids, inv: String(eins('SELECT invoice_id FROM agent_transfers WHERE id=?', [tids[0]])) };
  const k = await maske(() => korrigieren(w)); db.run = roh as never; Error.stackTraceLimit = tiefe;
  ok(weg > 0 && a.kind === 'ok' && k.kind === 'ok' && l1 > l0 && summe0() && rechnungen(tids) === 1
    && zahl("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'issued_at'", [w.inv]) === 1
    && tids.every((t) => zahl("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND field_name = 'sold_at'", [t]) === 1), `D Begleiteintrag fehlt (${weg}): Buchung und Korrekturnachweis vollständig`);
  await D.saveDatabaseDurably(); lesen();
}

// ── E · PC2-Auftrag, während der Primary nicht speichern kann ──
{
  const tids = await verkauft(); const vorher = stand(); const revs = tids.map((t) => zahl('SELECT revision FROM agent_transfers WHERE id=?', [t]));
  PANNEN[0].an();
  const r = await vonPc2(tids, uuid(1), revs); const mitte = stand();
  ok(r.kind === 'infrastructure_error' && r.code === 'DURABILITY_DEGRADED', `E PC2 bekommt keinen Erfolg, sondern „offen" (${JSON.stringify(r)})`);
  ok(plattenStand() === vorher && rechnungen(tids) === 1, 'E Platte alt und vollständig, im Speicher genau eine Rechnung');
  const lies = await registry.executeCommand('store.agents.get', {}, undefined);
  ok(lies.kind !== 'ok', `E PC2 liest solange nichts Ungespeichertes (${JSON.stringify(lies).slice(0, 80)})`);
  const w1 = await vonPc2(tids, uuid(1), revs); const w2 = await vonPc2(tids, uuid(2), revs);
  ok(w1.kind !== 'ok' && w2.kind !== 'ok' && stand() === mitte, 'E Wiederholung (gleiche und neue Kennung) bucht nichts');
  const nach = neustart({ was: 'pc2', tids, kennung: uuid(1) });
  ok(nach.art === 'ok' && /"replayed":false/.test(nach.ergebnis) && zaehle(nach, 'invoices') === zahl('SELECT COUNT(*) FROM invoices') && zaehle(nach, 'ledger_entries') === zahl('SELECT COUNT(*) FROM ledger_entries'), 'E Neustart: dieselbe Kennung läuft genau einmal');
  await PANNEN[0].aus();
  const w3 = await vonPc2(tids, uuid(1), revs);
  ok(w3.kind === 'ok' && (w3.value as { replayed?: boolean }).replayed === true && stand() === mitte && plattenStand() === mitte, 'E Platte wieder da: dieselbe Kennung liefert das eine Ergebnis, erst nach dem Speichern');
  const w4 = await vonPc2(tids, uuid(3), revs);
  ok(w4.kind === 'business_error' && rechnungen(tids) === 1, `E neue Kennung danach: fachliches Nein (${(w4 as { code?: string }).code})`);
  lesen();
}

// ── F · Abgleich bei gescheitertem Speichern ──
{
  serverStarten(); sync.setSyncConfig('http://test.invalid', 't'); await sync.syncNow(); await sync.syncNow(); await D.saveDatabaseDurably();
  const tids = await verkauft(); await sync.syncNow(); await sync.syncNow(); await D.saveDatabaseDurably();
  const rein = async (name: string, tat: () => Promise<unknown>): Promise<void> => {
    const n0 = server.log.length; PANNEN[0].an();
    let waehrend = 0; server.beiPush = () => { waehrend++; };
    // Der Abgleich wird angestoßen, WÄHREND der Vorgang läuft, und danach noch einmal.
    const v = maske(tat); const s1 = sync.syncNow(); const r = await v; await s1; await sync.syncNow();
    ok(r.kind !== 'ok' && server.log.length === n0 && waehrend === 0, `F ${name}: nichts Ungespeichertes geht zum Server (${server.log.length - n0})`);
    ok(zahl('SELECT COUNT(*) FROM sync_changelog WHERE synced = 0') > 0, `F ${name}: die Änderungen warten weiter`);
    await PANNEN[0].aus(); server.beiPush = null;
    await sync.syncNow(); await sync.syncNow(); await D.saveDatabaseDurably();
    ok(server.log.length > n0 && zahl('SELECT COUNT(*) FROM sync_changelog WHERE synced = 0') === 0, `F ${name}: sobald gespeichert ist, geht alles einmal hinaus (${server.log.length - n0})`);
    const ids = server.log.map((x) => x.change_id); ok(new Set(ids).size === ids.length, `F ${name}: kein Eintrag doppelt am Server`);
    lesen();
  };
  await rein('Anlegen', () => anlegen(tids));
  const w = { tids, inv: String(eins('SELECT invoice_id FROM agent_transfers WHERE id=?', [tids[0]])) };
  await rein('Korrektur', () => korrigieren(w));
  sync.setSyncConfig('', '');
}

// ── H · Das COMMIT selbst scheitert (Owner 22.12.2026): alles zurück, Folgendes wird gespeichert, genau eine Buchung ──
//    ECHT = SQLite lehnt ab (aufgeschobene Fremdschlüssel-Prüfung) · GESTELLT = die Anweisung wirft
const ARTEN: Array<[string, () => () => void]> = [
  ['ECHT', () => commitWirdAbgelehnt(db)],
  ['GESTELLT', () => { const roh = db.run; db.run = (sql: string, p?: unknown[]) => { if (/^\s*COMMIT/i.test(sql)) throw new Error('commit failed'); return roh.call(db, sql, p); }; return () => { db.run = roh; }; }],
];
serverStarten(); sync.setSyncConfig('http://test.invalid', 't');
for (const [art, an] of ARTEN) {
  let w = { tids: [] as string[], inv: '' }; let revs: number[] = [];
  const wege: Array<[string, () => Promise<unknown>, () => boolean]> = [
    ['Sammelrechnung', () => anlegen(w.tids), () => rechnungen(w.tids) === 1],
    ['Korrektur', () => korrigieren(w), () => String(eins('SELECT issued_at FROM invoices WHERE id=?', [w.inv])).startsWith(NEU)],
    ['Zahlung', () => action.runOnPrimary(() => { useInvoiceStore.getState().recordPayment(w.inv, 100, 'cash'); }, lesen), () => zahl('SELECT COUNT(*) FROM payments WHERE invoice_id=?', [w.inv]) === 1],
    ['Einzelrechnung', () => house.convertTransferOnPrimary(w.tids[0], { customerId: 'cust-2' } as never, 'MARGIN', undefined, ALT), () => rechnungen([w.tids[0]]) === 1],
    ['PC2-Auftrag', async () => { const r = await vonPc2(w.tids, uuid(art === 'ECHT' ? 91 : 92), revs); if (r.kind !== 'ok') throw new Error(JSON.stringify(r)); }, () => rechnungen(w.tids) === 1],
  ];
  for (const [name, tat, fertig] of wege) {
    const N = `H ${art} ${name}`;
    if (name === 'Korrektur' || name === 'Zahlung') w.inv = String(eins('SELECT invoice_id FROM agent_transfers WHERE id=?', [w.tids[0]]));
    else { w = { tids: await verkauft(), inv: '' }; revs = w.tids.map((t) => zahl('SELECT revision FROM agent_transfers WHERE id=?', [t])); }
    await sync.syncNow(); await sync.syncNow(); await D.saveDatabaseDurably(); lesen();
    const vorher = stand(), n0 = server.log.length;
    const aus = an(); const a = await maske(tat); aus();
    ok(a.kind !== 'ok' && (name === 'PC2-Auftrag' || (art === 'ECHT' ? /FOREIGN KEY constraint failed/ : /commit failed/).test(a.message)), `${N}: kein Erfolg, ursprünglicher Fehler (${a.message})`);
    ok(stand() === vorher && plattenStand() === vorher, `${N}: im Speicher sofort alles zurück, Datei alt`);
    // Eine einfache Änderung ohne Klammer — genau sie ging vorher still verloren.
    db.run('UPDATE customers SET notes=? WHERE id=?', [N, 'cust-2']); await D.saveDatabase();
    ok(eins('SELECT notes FROM customers WHERE id=?', ['cust-2']) === N && plattenStand() === stand(), `${N}: einfache Änderung danach steht im Speicher und auf der Platte`);
    await sync.syncNow(); ok(server.log.length === n0, `${N}: nichts vom gescheiterten Vorgang geht zum Server`);
    lesen(); const b = await maske(tat); await D.saveDatabaseDurably();
    ok(b.kind === 'ok' && fertig() && summe0(), `${N}: derselbe Vorgang danach gelingt genau einmal (${b.message})`);
    const nr = db.exec('SELECT invoice_number FROM invoices')[0].values.map((x) => x[0]), eno = db.exec('SELECT entry_no FROM ledger_entries ORDER BY entry_no')[0].values.map((x) => Number(x[0]));
    ok(new Set(nr).size === nr.length && eno.every((x, i) => i === 0 || x === eno[i - 1] + 1), `${N}: Belegnummern eindeutig, Hauptbuch-Nummern lückenlos`);
    ok(zahl('SELECT COUNT(*) FROM sync_changelog WHERE group_id IS NOT NULL AND group_size IS NULL') === 0, `${N}: keine offene Sync-Gruppe`);
    await sync.syncNow(); await sync.syncNow(); const ids = server.log.map((x) => x.change_id);
    ok(server.log.length > n0 && new Set(ids).size === ids.length, `${N}: danach geht alles genau einmal hinaus`);
    await D.saveDatabaseDurably(); if (name !== 'Zahlung') ok(neustart({ was: 'stand' }).stand === stand(), `${N}: Neustart zeigt denselben Stand`);
    lesen();
  }
}
sync.setSyncConfig('', '');

// ── G · Herkunft: derselbe Ausfall an den schon in v0.8.143 vorhandenen Einzelvorgängen ──
{
  const [t1] = await verkauft(); PANNEN[0].an();
  const r = await maske(() => house.convertTransferOnPrimary(t1, { customerId: 'cust-2' } as never, 'MARGIN'));
  console.log(`  Einzelrechnung (v0.8.143): ${JSON.stringify(r)}; Liste zeigt Rechnung: ${!!useAgentStore.getState().getTransfer(t1)?.invoiceId}`);
  ok(r.kind !== 'ok', 'G Einzelrechnung: ebenfalls kein Erfolg'); await PANNEN[0].aus(); await D.saveDatabaseDurably(); lesen();
  PANNEN[0].an();
  const g = await maske(() => house.correctTransferSaleDateOnPrimary(t1, NEU, 'sold then'));
  console.log(`  Einzelkorrektur (v0.8.143): ${JSON.stringify(g)}`);
  ok(g.kind !== 'ok', 'G Einzelkorrektur: ebenfalls kein Erfolg'); await PANNEN[0].aus(); await D.saveDatabaseDurably();
}
console.log('  Meldungen an den Benutzer:', JSON.stringify([...meldungen]));
ok(await wirft(() => D.flushDatabase()) === '', 'am Ende alles gespeichert');
ende('COMBINED-SAVE-FAILURE');
