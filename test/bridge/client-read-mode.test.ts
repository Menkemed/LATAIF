// ════════════════════════════════════════════════════════════════════════════
// CENTRAL-C2 — ein zweiter Rechner, der liest und sonst nichts.
// Run: node test/bridge/client-read-mode.test.ts
//
// Drei Zusagen, die alle drei kippen könnten, ohne dass es jemand merkt:
//
//   • Der Client legt **keine** Geschäftsdatenbank an. Nicht beim Start, nicht bei Netzverlust,
//     nicht „nur zum Zwischenspeichern". Täte er es, gäbe es zwei Wahrheiten — und genau das
//     sollte der ganze Umbau abschaffen.
//   • Gelesen wird aus der **Autorität**, nicht aus der Datei auf der Platte. Die hinkt hinterher:
//     `saveDatabase()` ist fire-and-forget mit über 200 Aufrufern.
//   • Lesen läuft **nicht mitten in einer Buchung**. Rechnungen und Einkäufe sind von außen
//     unteilbar (ihre Stores enthalten kein `await`), der Produktweg mit Medien ist es NICHT.
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier.startsWith('@/')) {
      const p = resolvePath(repo, 'src', specifier.slice(2));
      return { url: pathToFileURL(existsSync(p) ? p : p + '.ts').href, shortCircuit: true };
    }
    if (specifier.startsWith('.') && context.parentURL) {
      const p = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(p) && existsSync(p + '.ts')) return { url: pathToFileURL(p + '.ts').href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
} as never);

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
/** Derselbe Text ohne Kommentare: ein Satz, der etwas ERKLAERT, ist kein Aufruf. */
const code = (p: string): string => src(p)
  .split(/\r?\n/)
  .filter((l) => {
    const t = l.trim();
    return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
  })
  .join('\n');
/** Läuft einen Baum ab und übergibt jede TypeScript-Datei mit ihrem Inhalt. */
function walk(dir: string, visit: (p: string, text: string) => void): void {
  for (const name of readdirSync(dir)) {
    const p = resolvePath(dir, name);
    if (statSync(p).isDirectory()) { walk(p, visit); continue; }
    if (!/\.(ts|tsx)$/.test(name)) continue;
    visit(p, readFileSync(p, 'utf8'));
  }
}

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Ein Browser-Ersatz, damit `client-mode` unter node laeuft. Nur Schluessel und Werte, kein Zauber.
const memory = new Map<string, string>();
(globalThis as { window?: unknown }).window = {
  localStorage: {
    getItem: (k: string) => (memory.has(k) ? memory.get(k)! : null),
    setItem: (k: string, v: string) => { memory.set(k, String(v)); },
    removeItem: (k: string) => { memory.delete(k); },
  },
};

const cm = await import('../../src/core/bridge/client-mode.ts');
const rr = await import('../../src/core/bridge/remote-read.ts');
const { CommandScheduler } = await import('../../src/core/bridge/command-scheduler.ts');

// ── 1) Die Weiche: ohne Wahl bleibt alles wie es war ──────────────────────
{
  ok(cm.runtimeMode() === 'primary', 'MODE ohne ausdrueckliche Wahl ist dieser Rechner der Primary');
  ok(cm.isClientMode() === false, 'MODE …und kein Client');
  ok(cm.clientConfig() === null, 'MODE es ist kein Server hinterlegt');

  cm.enterClientMode('192.168.1.5:3001');
  ok(cm.isClientMode(), 'MODE nach der Wahl ist er Client');
  ok(cm.clientConfig()?.serverUrl === 'http://192.168.1.5:3001',
    `MODE die Adresse wird vervollstaendigt (${cm.clientConfig()?.serverUrl})`);
  cm.enterClientMode('https://pc1.local:3443/');
  ok(cm.clientConfig()?.serverUrl === 'https://pc1.local:3443',
    `MODE …und der Schraegstrich am Ende faellt weg (${cm.clientConfig()?.serverUrl})`);

  let threw = false;
  try { cm.enterClientMode('   '); } catch { threw = true; }
  ok(threw, 'MODE eine leere Adresse ist keine Adresse');

  cm.leaveClientMode();
  ok(!cm.isClientMode() && cm.clientConfig() === null, 'MODE und der Weg zurueck loescht den Kontrollzustand');
}

// ── 2) Der Client oeffnet KEINE Geschaeftsdatenbank ───────────────────────
//
// Das ist die eine Zusage, die man nicht an einem Screenshot erkennt. Deshalb wird sie an der
// echten Startreihenfolge und an den Modulen selbst geprueft.
{
  const app = src('src/App.tsx');
  const clientAt = app.indexOf('if (isClientMode()) {');
  const firstRunAt = app.indexOf('isFirstRunPending().then(');
  const initAt = app.indexOf('    initDatabase()');
  ok(clientAt > 0 && clientAt < firstRunAt, 'DBLESS die Client-Weiche kommt VOR der Erstlauf-Frage');
  ok(clientAt < initAt, 'DBLESS …und vor jedem `initDatabase()`');
  // POST-PARITY R7B PP-5 — der Zweig ist um das Verwerfen eines unbrauchbaren Ausweises
  // gewachsen; das Fenster reicht bis zum Ruecksprung, weiter nicht.
  ok(/if \(isClientMode\(\)\) \{[\s\S]{0,1200}return \(\) => \{ cancelled = true; \};/.test(app),
    'DBLESS im Client-Modus kehrt der Start zurueck, ohne eine Datenbank zu oeffnen');
  // CENTRAL-UI-PARITY — hier hat sich die Zusage GEAENDERT, und zwar bewusst: frueher endete der
  // Client-Modus in einer eigenen, schlanken Oberflaeche. Jetzt fuehrt `ClientShell` nur noch zum
  // Server und meldet an; danach laeuft DIESELBE Anwendung wie am Primary. Was NICHT nachgibt: es
  // wird weiterhin keine Datenbank geoeffnet, und ohne Sitzung gibt es keine Anwendung.
  ok(/if \(!session\) \{[\s\S]{0,40}return <ClientShell onSignedIn=/.test(app),
    'PARITY ohne Sitzung fuehrt der Client-Modus zur Verbinden-/Anmeldeoberflaeche');
  ok(/const clientMode = isClientMode\(\);/.test(app) && /if \(!clientMode && !dbReady\)/.test(app),
    'PARITY …und mit Sitzung rendert er die normale Anwendung, ohne auf eine Datenbank zu warten');

  // Die Client-Module duerfen die Datenschicht gar nicht erst kennen.
  for (const f of ['src/core/bridge/client-mode.ts', 'src/core/bridge/remote-read.ts', 'src/components/startup/ClientShell.tsx']) {
    const t = code(f);
    ok(!/getDatabase|initDatabase|@\/core\/db\//.test(t), `DBLESS ${f} fasst die lokale Datenbank nicht an`);
  }
  // Kein Zwischenspeicher fuer Geschaeftsdaten, kein Ausgangskorb.
  const shell = src('src/components/startup/ClientShell.tsx');
  ok(!/outbox|queue|cache/i.test(shell), 'DBLESS die Oberflaeche kennt weder Ausgangskorb noch Zwischenspeicher');
  const mode = src('src/core/bridge/client-mode.ts');
  const keys = mode.match(/const KEY_[A-Z_]+ = '[^']+'/g) || [];
  ok(keys.length === 3, `DBLESS lokal liegen genau drei Kontrollwerte (${keys.length})`);
  ok(/lataif_runtime_mode|lataif_client_server_url|lataif_client_token/.test(mode),
    'DBLESS …Modus, Adresse, Sitzung — nichts Fachliches');
}

// ── 3) Gelesen wird aus der Autoritaet, nicht von der Platte ──────────────
{
  const reads = src('src/core/bridge/read-commands.ts');
  ok(/import \{ getDatabase \} from '@\/core\/db\/database'/.test(reads),
    'AUTH die Lesebefehle laufen auf der sql.js-Datenbank des Primary');
  ok(/kind: 'read'/.test(reads), 'AUTH …und sind als Lesevorgang ausgewiesen');
  const registered = (reads.match(/^registerCommand\(/gm) || []).length;
  ok(registered === 20, `AUTH zwanzig Leseoperationen (v0.8.91: die SKU-Vorschau) (${registered})`);
  ok(!/kind: 'mutation'/.test(reads), 'AUTH und keine einzige veraendernde');

  // Und in Rust wird KEINE neue Leseroute auf die Datei gelegt.
  const routes = src('src-tauri/src/sync/routes.rs');
  const bridgeRs = src('src-tauri/src/bridge.rs');
  // Die Zulassungsliste selbst, nicht nur die Konstanten daneben: ein Name, der nur DEFINIERT ist,
  // erreicht den Renderer nicht.
  const allowList = bridgeRs.slice(
    bridgeRs.indexOf('pub const REMOTE_OPS'),
    bridgeRs.indexOf('];', bridgeRs.indexOf('pub const REMOTE_OPS')),
  );
  const ops = [
    ['products.list', 'OP_PRODUCTS_LIST'], ['products.get', 'OP_PRODUCTS_GET'],
    ['customers.list', 'OP_CUSTOMERS_LIST'], ['customers.get', 'OP_CUSTOMERS_GET'],
    ['invoices.list', 'OP_INVOICES_LIST'], ['invoices.get', 'OP_INVOICES_GET'],
  ];
  for (const [op, konst] of ops) {
    ok(bridgeRs.includes(`${konst}: &str = "${op}"`), `AUTH ${op} has a name in Rust`);
    ok(allowList.includes(konst), `AUTH …and stands on the allow list itself (${op})`);
  }
  ok(allowList.includes('OP_PROBE'), 'AUTH the probe is still on it');
  ok(!/fn products_list|fn customers_list|fn invoices_list/.test(routes),
    'AUTH es gibt keine neue Rust-Route, die die Datei liest');
  const dtoOnly = code('src/core/bridge/read-commands.ts').includes('SELECT *');
  ok(!dtoOnly, 'AUTH keine Abfrage holt einfach alle Spalten');
}

// ── 4) Der Client bestimmt nichts ─────────────────────────────────────────
{
  const reads = src('src/core/bridge/read-commands.ts');
  // Suchtext, Kennung und Obergrenze kommen gebunden in die Abfrage — nie in den SQL-Text.
  ok(/const like = `%\$\{q\.toLowerCase\(\)\}%`/.test(reads) && /LIKE \?/.test(reads),
    'INPUT der Suchtext ist ein Parameter, kein SQL');
  ok(/Math\.min\(Math\.floor\(raw\), MAX_ROWS\)/.test(reads), 'INPUT eine Obergrenze bleibt eine Obergrenze');
  ok(/allowed\.includes\(status\)/.test(reads), 'INPUT ein Status kommt aus einer festen Liste');
  ok(/id\.length > 64/.test(reads), 'INPUT eine Kennung ist begrenzt');
  ok(/BRANCH_REQUIRED/.test(reads), 'INPUT ohne Filiale aus dem geprueften Token wird nicht gelesen');
  // Der Client darf die Filiale NICHT selbst setzen: sie kommt aus `actor`, das die Route baut.
  ok(/\(p as Envelope \| null\)\?\.actor\?\.branchId/.test(reads),
    'INPUT die Filiale kommt aus dem Absender, nicht aus der Eingabe');
}

// ── 5) Lesen nie mitten in einer Buchung ──────────────────────────────────
//
// Der Befund, der diesen Abschnitt noetig macht: `invoiceStore` und `purchaseStore` enthalten KEIN
// `await` — ihre Wirkung passiert in einem Zug. `productStore` hat 21 `await`-Punkte, weil der
// Medienweg mehrphasig ist. Ein Lesen dazwischen saehe ein Produkt ohne seine Bilder.
{
  ok((src('src/stores/invoiceStore.ts').match(/await /g) || []).length === 0,
    'CONSISTENCY Rechnungen sind von aussen unteilbar');
  ok((src('src/stores/purchaseStore.ts').match(/await /g) || []).length === 0,
    'CONSISTENCY Einkaeufe auch');
  const productAwaits = (src('src/stores/productStore.ts').match(/await /g) || []).length;
  ok(productAwaits > 10, `CONSISTENCY der Produktweg mit Medien aber NICHT (${productAwaits} await-Punkte)`);

  const s = new CommandScheduler();
  const events: string[] = [];
  let writeActive = false;
  let readInsideWrite = 0;

  const write = () => s.run(async () => {
    writeActive = true;
    events.push('w:start');
    await tick(20);                 // genau die Luecke, die es beim Produktweg wirklich gibt
    events.push('w:end');
    writeActive = false;
  });
  const read = (n: number) => s.runShared(async () => {
    if (writeActive) readInsideWrite += 1;
    events.push(`r${n}:start`);
    await tick(10);
    events.push(`r${n}:end`);
  });

  const w = write();
  const r1 = read(1); const r2 = read(2); const r3 = read(3);
  await Promise.all([w, r1, r2, r3]);

  ok(readInsideWrite === 0, `CONSISTENCY kein Lesen begann waehrend der Buchung (${readInsideWrite})`);
  ok(events.indexOf('r1:start') > events.indexOf('w:end'),
    `CONSISTENCY …die Leser warten auf ihr Ende (${events.join(' ')})`);
  ok(s.peakConcurrentReaders() === 3,
    `CONSISTENCY untereinander laufen sie aber gleichzeitig (Spitze ${s.peakConcurrentReaders()})`);

  // Und umgekehrt: ein Schreiber wartet auf laufende Leser.
  const s2 = new CommandScheduler();
  let readersActive = 0;
  let writeDuringRead = 0;
  const slowRead = () => s2.runShared(async () => { readersActive += 1; await tick(20); readersActive -= 1; });
  const late = () => s2.run(async () => { if (readersActive > 0) writeDuringRead += 1; await tick(1); });
  const reads = [slowRead(), slowRead()];
  const later = late();
  await Promise.all([...reads, later]);
  ok(writeDuringRead === 0, `CONSISTENCY und eine Buchung beginnt nie waehrend eines Lesens (${writeDuringRead})`);

  const registry = src('src/core/bridge/command-registry.ts');
  const flat = registry.replace(/\s+/g, ' ');
  const readBranch = flat.slice(flat.indexOf("if (spec.kind === 'read')"), flat.indexOf("else if (spec.kind === 'probe')"));
  ok(readBranch.length > 0 && readBranch.includes('await businessWriteScheduler.runShared('),
    'CONSISTENCY die Lesebefehle nehmen wirklich diese Spur');
}

// ── 6) Nichts Veraenderndes, auch nicht spaeter ───────────────────────────
{
  const { registerCommand, knownCommands, ALLOWED_MUTATIONS } =
    await import('../../src/core/bridge/command-registry.ts');

  // C3B hat einen veraendernden Namen freigegeben, C3C zwei weitere. Fuer den Clientmodus aendert
  // das nichts an der Sache, um die es hier geht: er schreibt nie SELBST, sondern schickt jeden
  // dieser Namen an den Primary — und alles, was nicht namentlich darauf steht, bleibt
  // unregistrierbar.
  ok(ALLOWED_MUTATIONS.join(',') === 'invoices.create,customers.create,customers.update,products.create,products.update,invoices.update,invoices.record_payment,purchases.create,consignments.create,consignments.update,orders.create,orders.update,repairs.create,repairs.update,transfers.create,transfers.update,transfers.mark_returned,invoices.apply_credit,invoices.update_payment,invoices.delete_payment,orders.convert_to_invoice,consignments.record_payout,transfers.mark_sold,transfers.mark_settled,returns.create,returns.approve,returns.refund,returns.record_refund_payment,orders.update_status,orders.add_payment,orders.delete_payment,consignments.record_sale,consignments.mark_returned,repairs.update_status,repairs.create_invoice,repairs.add_line,repairs.update_line,repairs.cancel_line,transfers.convert_to_invoice,transfers.convert_many_to_invoice,invoices.cancel,suppliers.create,suppliers.update,agents.update,partners.create,partners.update,employees.create,employees.update,inventory.start,inventory.save,inventory.finish,inventory.record_check,tax.record_payment,banking.transfer,partners.record_tx,debts.create,debts.update,debts.record_payment,expenses.create,expenses.update,expenses.record_payment,expenses.template_create,expenses.template_update,purchases.record_payment,purchases.apply_credit,suppliers.pay,suppliers.apply_credit,suppliers.refund_credit,gold.payables.settle,gold.customer_credits.settle,repairs.record_gold_usage,repairs.add_material,orders.add_cost,orders.remove_cost,metals.create,metals.update_status,metals.set_spot_price,scrap_trades.create,scrap_trades.update,scrap_trades.cancel,offers.create,offers.update,offers.set_status,offers.convert_to_invoice,invoices.set_butterfly,returns.cancel,transfers.undo_convert,customers.log_message,purchases.return_to_supplier,purchases.cancel,purchases.dismiss_inbox,orders.cancel,orders.update_line_status,orders.mark_line_ordered,orders.update_line,consignments.return_after_sale,consignments.cancel_sale,production.create,tasks.create,tasks.update,documents.upload,documents.set_ocr,production.complete,purchase_inbox.create,partner_items.record_movement,partner_items.settle_sale,partner_items.offset,partner_items.cancel_movement,partner_items.take_over,partner_items.change_partners'
    // BULK METAL V1
    + ',bulk_metals.write_off,bulk_metals.close_lot,bulk_metals.correct_weight,bulk_metals.reverse_adjustment'
    // STOCK CORRECTION
    + ',stock_adjustments.issue,stock_adjustments.cancel,stock_adjustments.add_old_stock'
    + ',opening_balances.create,opening_balances.cancel,customers.settle,stock_adjustments.correct_initial,opening_accounts.create,opening_accounts.cancel,purchases.update,purchases.correct,purchases.void_payment,purchases.correct_payment_date,customers.settle_balance,customers.settlement_reverse,purchases.cancel_return,transfers.remove,invoices.correct_final_date,invoices.correct_vat,product_models.group,product_models.ungroup,product_models.merge_photos,transfers.set_collection,agents.share_movement,payments.change_method,item_costs.change',
    `READONLY vierundzwanzig namentlich freigegebene Mutationen (${ALLOWED_MUTATIONS.join(', ')})`);
  // Die Lesebefehle ziehen die ganze Datenschicht mit; hier zaehlt ihre Registrierung im Quelltext.
  const readSrc = code('src/core/bridge/read-commands.ts');
  const registeredReads = readSrc.split('\n').filter((l) => l.startsWith('registerCommand(')).length;
  const known = knownCommands();
  ok(known.length === 1 && known[0] === 'bridge.probe',
    `READONLY geladen ist zunaechst nur die Probe (${known.join(',')})`);
  ok(registeredReads === 20, `READONLY plus zwanzig Lesevorgaenge im Quelltext (v0.8.91: die SKU-Vorschau) (${registeredReads})`);
  ok(!/registerCommand\('[a-z.]*(create|edit|delete|sell|import|save|update)/i.test(readSrc),
    'READONLY und kein Name klingt nach Veraenderung');

  // Namen, die auf KEINER Liste stehen. `products.create` stand hier bis C3C — seit es
  // namentlich freigegeben ist, waere es die falsche Probe: geprueft wird die Sperre, nicht die
  // Liste.
  for (const name of ['products.import', 'invoice.save', 'products.delete']) {
    let refused = false;
    try { registerCommand(name, { kind: 'mutation', handler: () => ({ ok: true }) }); } catch { refused = true; }
    ok(refused, `READONLY ${name} kann nicht registriert werden`);
  }

  // C3B bot die Huelle GENAU EINEN schreibenden Weg an — das Rechnungsformular. POST-PARITY R7B
  // PP-7: seit die alte Client-Oberflaeche entfernt ist, hat die Huelle GAR KEINEN mehr. Sie meldet
  // an; geschrieben wird danach nur in der gemeinsamen Oberflaeche ueber die gemeinsame Weiche.
  const shell = code('src/components/startup/ClientShell.tsx');
  ok(!/products\.create|customers\.create|\.update|\.delete/.test(shell),
    'READONLY die Client-Oberflaeche ruft keinen schreibenden Befehl');
  ok(!/read-only/.test(shell), 'READONLY …und behauptet nicht mehr, sie sei nur lesend');
  ok(!/ClientInvoiceCreate|InvoiceSaveController|CommandSaveController|executeCommand|mutateViaPrimary|useSharedWrite|remoteRead\(/.test(shell),
    'READONLY R7B PP-7 die Huelle hat keinen schreibenden Weg mehr — auch nicht das Rechnungsformular');
  ok(!existsSync(resolvePath(repo, 'src/components/client')),
    'READONLY R7B PP-7 …und die alten Client-Formulare (src/components/client) gibt es nicht mehr');
}

// ── 7) Server weg: sagen, nicht erfinden ──────────────────────────────────
{
  cm.enterClientMode('http://127.0.0.1:65500');
  cm.setClientToken('a-token');

  // Kein Netz: `fetch` wirft.
  const dead = (): Promise<Response> => Promise.reject(new Error('ECONNREFUSED'));
  let caught: InstanceType<typeof rr.RemoteReadError> | null = null;
  try { await rr.remoteRead('products.list', {}, dead as never); }
  catch (e) { caught = e as InstanceType<typeof rr.RemoteReadError>; }
  ok(caught?.code === rr.ERR_UNAVAILABLE, `OFFLINE ein unerreichbarer Server heisst genau das (${caught?.code})`);
  ok(cm.clientConfig()?.token === 'a-token', 'OFFLINE die Sitzung bleibt — es war kein Anmeldefehler');

  // Abgelaufene Sitzung: die Sitzung wird verworfen, aber NICHT lokal ausgewichen.
  const unauthorized = (): Promise<Response> =>
    Promise.resolve({ status: 401, ok: false, json: async () => ({}) } as unknown as Response);
  let second: InstanceType<typeof rr.RemoteReadError> | null = null;
  try { await rr.remoteRead('products.list', {}, unauthorized as never); }
  catch (e) { second = e as InstanceType<typeof rr.RemoteReadError>; }
  ok(second?.code === rr.ERR_UNAUTHENTICATED && second?.needsAuth === true,
    `OFFLINE eine abgelaufene Sitzung verlangt eine neue Anmeldung (${second?.code})`);
  ok(cm.clientConfig()?.token === null, 'OFFLINE …und die alte wird weggeworfen');

  // Und der Weg zurueck: mit Antwort geht es weiter.
  cm.setClientToken('fresh');
  const good = (): Promise<Response> => Promise.resolve({
    status: 200, ok: true, json: async () => ({ ok: true, value: { items: [{ id: 'p1' }] } }),
  } as unknown as Response);
  const value = await rr.remoteRead<{ items: unknown[] }>('products.list', {}, good as never);
  ok(value.items.length === 1, 'OFFLINE nach der Wiederverbindung wird wieder gelesen');

  // Nirgends ein Ausweichen auf eine lokale Datenbank.
  const remote = src('src/core/bridge/remote-read.ts');
  ok(!/getDatabase|initDatabase|fallback/i.test(remote), 'OFFLINE es gibt keinen lokalen Ersatz');
  ok(/setClientToken\(null\)/.test(remote), 'OFFLINE eine verbrauchte Sitzung wird nicht weiterbenutzt');
  cm.leaveClientMode();
}

// ── 8) Der dritte Weg auf der Erstlauf-Weiche ─────────────────────────────
{
  const gate = src('src/components/startup/FirstRunGate.tsx');
  ok(/data-first-run-new/.test(gate) && /data-first-run-recover/.test(gate) && /data-first-run-connect/.test(gate),
    'GATE drei ausdrueckliche Wege: einrichten, wiederherstellen, verbinden');
  ok(/enterClientMode\(serverUrl\)/.test(gate), 'GATE der dritte merkt sich nur die Adresse');
  // Er darf NICHTS anlegen: kein setup, kein adopt in diesem Zweig.
  const panel = gate.slice(gate.indexOf('data-first-run-connect-panel'), gate.indexOf('data-first-run-connect-back'));
  ok(!/setUpNewInstallation|adoptDataLocation|initDatabase/.test(panel),
    'GATE …und richtet dabei nichts ein');
}

// ── 9) Medien nur ueber die angemeldete Route ─────────────────────────────
{
  // POST-PARITY R7B PP-7 — die Bilder der alten Huelle sind mit ihr gegangen. Der lebende Weg ist
  // die Galerie der gemeinsamen Oberflaeche auf dem zweiten Rechner (R5B): `client-media-source`.
  const media = code('src/core/media/client-media-source.ts');
  ok(/\$\{c\.serverUrl\}\/api\/media\?key=\$\{encodeURIComponent\(keys\[i\]\)\}/.test(media),
    'MEDIA Bilder kommen ueber die bestehende Medienroute');
  ok(/Authorization: `Bearer \$\{c\.token\}`/.test(media), 'MEDIA …mit der Anmeldung, nie ohne');
  ok(/if \(!c\?\.token\) throw new Error\('NOT_AUTHENTICATED'\)/.test(media),
    'MEDIA …ohne Anmeldung wird gar nicht erst gefragt');
  ok(/if \(!res\.ok\) throw new Error\(`MEDIA_UNAVAILABLE_\$\{res\.status\}`\)/.test(media),
    'MEDIA ein fehlendes Bild bleibt ein fehlendes Bild — die Galerie ist dann ein Fehler, nie eine halbe');
  ok(!/file:\/\/|\\\\\\\\|smb:/.test(media), 'MEDIA kein Pfad, keine Netzfreigabe');
  ok(!/\/api\/media/.test(src('src/components/startup/ClientShell.tsx')),
    'MEDIA R7B PP-7 die Anmeldehuelle hat keinen eigenen Medienweg mehr');

  const reads = src('src/core/bridge/read-commands.ts');
  // Seit C3C-FINAL nennt `products.get` neben dem Speicherschluessel auch die MEDIENKENNUNG:
  // ohne sie kann ein zweiter Rechner keine Galerie planen („behalte dieses Bild" ist eine
  // Aussage ueber eine Identitaet). Beides kommt aus DERSELBEN Abfrage in DERSELBEN Ordnung —
  // zwei Abfragen waeren zwei Meinungen darueber, welches Bild an Platz i steht.
  ok(/mediaKeys: gal\.map\(\(g\) => g\.key\)/.test(reads) && /mediaIds: gal\.map\(\(g\) => g\.mediaId\)/.test(reads),
    'MEDIA der Primary nennt Schluessel UND Kennung, aus einer Abfrage…');
  ok((reads.match(/FROM media_links l/g) || []).length === 1,
    'MEDIA …und es gibt nur EINE Galerie-Abfrage im Lesebefehl');
  ok(!/base64|dataUrl|imageBytes/.test(reads), 'MEDIA …und er schickt keine Bilddaten');
}

// ── 10) Der ECHTE Schreibweg, nicht nur der der Brücke ────────────────────
//
// Der Befund, der diesen Abschnitt nötig machte: die Leser-Schreiber-Ordnung schützte zunächst nur
// Aufträge, die durch `executeCommand` kamen. Ein Klick auf dem Primary rief `createProductWithMedia`
// direkt — an der Schranke vorbei. Genau dieser Weg ist mehrphasig, also war er der einzige, der
// sie gebraucht hätte.
//
// Der Umfang des Riegels folgt aus einer Zählung, nicht aus einem Gefühl: NUR `async` Aktionen
// können überhaupt unterbrochen werden, weil ein Lesevorgang erst an einem `await` drankommt. Von
// allen 28 Stores haben genau drei überhaupt `async` Aktionen, und nur vier davon fassen
// Geschäftsdaten an.
{
  const store = code('src/stores/productStore.ts');
  const docs = code('src/stores/documentStore.ts');

  for (const [file, text, name] of [
    ['productStore', store, 'createProductWithMedia'],
    ['productStore', store, 'editProductWithMedia'],
    ['productStore', store, 'editProductTextDurably'],
    ['documentStore', docs, 'uploadDocument'],
    ['documentStore', docs, 'extractOcr'],
  ]) {
    // CENTRAL-C3C: die Produktaktionen betreten die Spur jetzt ueber die ausdrueckliche Form
    // (`runExclusiveUnless(ctx?.alreadySerialised, …)`) — dieselbe eine Reihenfolge, nur mit
    // einem Weg fuer den Aufrufer, der BEWEISBAR schon drin ist. Die Dokumentaktionen haben
    // ihn nicht und stellen sich weiterhin schlicht an.
    ok(new RegExp(`${name}: \\([^)]*\\) => runExclusive(Unless\\(ctx\\?\\.alreadySerialised, )?\\(?async`).test(text)
      || new RegExp(`${name}: \\([^)]*\\) => runExclusiveUnless\\(ctx\\?\\.alreadySerialised, async`).test(text),
      `REALWRITE ${file}.${name} betritt die Spur`);
    ok(!new RegExp(`${name}: async \\(`).test(text), `REALWRITE …und nicht mehr daran vorbei (${name})`);
  }

  // Und es gibt keinen weiteren mehrphasigen Geschaeftsschreiber, der uebersehen waere.
  //
  // CENTRAL-UI-PARITY R2C: seitdem gibt es auch wartende LESE-Aktionen — der Beleginhalt und der
  // Steuerbericht kommen auf Abruf vom Primary. Die gehoeren ausdruecklich NICHT in die
  // Schreibspur; die Frage dieses Gates ist eine andere: schreibt hier jemand mehrphasig, ohne
  // sich anzustellen? Also wird nicht mehr die blosse Zahl geprueft, sondern der RUMPF.
  let asyncActions = [];
  walk(resolvePath(repo, 'src/stores'), (p, text) => {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s{2}([A-Za-z][A-Za-z0-9_]*): async \(/);
      if (!m) continue;
      let body = '';
      for (let j = i + 1; j < lines.length && !/^\s{2}\},?\s*$/.test(lines[j]); j++) body += lines[j] + '\n';
      asyncActions.push({
        id: p.slice(repo.length + 1).split('\\').join('/') + ':' + m[1],
        schreibt: /\bdb\.run\(|saveDatabase|getDatabase\(|INSERT INTO|UPDATE \w+ SET|DELETE FROM/.test(body),
      });
    }
  });
  const ERLAUBT = {
    'src/stores/authStore.ts:login': 'die Anmeldung',
    'src/stores/analyticsStore.ts:vatExportRows': 'liest den Steuerbericht auf Abruf',
    'src/stores/documentStore.ts:getContent': 'liest den Inhalt genau eines Belegs',
    // R6F — ein Anschluss: die Hausfolge läuft über `createProductionOnPrimary` → `runOnPrimary` (Schreibspur).
    'src/stores/productionStore.ts:createRecord': 'Anschluss an createProductionOnPrimary (runOnPrimary)',
    // PRODUCTION-DELETE-ATOMICITY — derselbe Anschluss: `deleteProductionOnPrimary` → `runOnPrimary` (nur am Primary).
    'src/stores/productionStore.ts:deleteRecord': 'Anschluss an deleteProductionOnPrimary (runOnPrimary)',
  };
  const unbekannt = asyncActions.filter((a) => !(a.id in ERLAUBT)).map((a) => a.id);
  ok(unbekannt.length === 0,
    `REALWRITE keine unbedachte async-Aktion in den Bestaenden (${unbekannt.join(', ') || 'keine'})`);
  const schreibende = asyncActions.filter((a) => a.schreibt && a.id !== 'src/stores/authStore.ts:login').map((a) => a.id);
  ok(schreibende.length === 0,
    `REALWRITE …und keine davon schreibt an der Spur vorbei (${schreibende.join(', ') || 'keine'})`);

  // Die Automatisierung schreibt eigenes SQL — aber SYNCHRON, also unteilbar.
  for (const f of ['src/core/automation/automation-handlers.ts', 'src/core/automation/daily-sweep.ts']) {
    ok((src(f).match(/await /g) || []).length === 0,
      `REALWRITE ${f} laeuft synchron durch — ein Lesen kann dort nicht hinein`);
  }
}

// ── 11) Der Ablauf, den §1 verlangt — an der echten Warteschlange ─────────
//
// Schreiber betritt die Spur → hält an einem kontrollierten Punkt → ein ECHTER Lesebefehl trifft
// ein → er darf sein SQL noch nicht ausführen → Schreiber endet → erst dann liest er, und sieht
// ausschließlich den Endzustand.
{
  const { registerCommand: reg, executeCommand: exec } =
    await import('../../src/core/bridge/command-registry.ts');
  const { businessWriteScheduler: lane, runExclusive: enter } =
    await import('../../src/core/bridge/command-scheduler.ts');

  const events = [];
  let phase = 'before';                 // der beobachtbare Zwischenzustand des Schreibers
  let readSawPhase = null;
  let release;
  const held = new Promise((r) => { release = r; });

  reg('test.c2read', {
    kind: 'read',
    handler: () => {
      events.push('read:sql');
      readSawPhase = phase;             // was der Lesevorgang WIRKLICH sieht
      return { phase };
    },
  });

  // 1./2. Der Schreiber betritt dieselbe Spur wie die echten Aktionen und haelt an.
  const writer = enter(async () => {
    events.push('write:start');
    phase = 'half';                     // Produkt geschrieben, Galerie noch nicht
    await held;                         // genau die Luecke, die der Medienweg wirklich hat
    phase = 'done';
    events.push('write:end');
  });

  await tick(5);
  ok(events.join(',') === 'write:start', `BARRIER der Schreiber haelt mitten drin (${events.join(',')})`);

  // 3./4. Der Lesebefehl trifft ein — und darf sein SQL NICHT ausfuehren.
  const read = exec('test.c2read', {});
  await tick(20);
  ok(!events.includes('read:sql'),
    `BARRIER der Lesebefehl wartet, statt den Zwischenzustand zu sehen (${events.join(',')})`);

  // 5./6. Der Schreiber endet, erst danach liest der Befehl — und sieht nur den Endzustand.
  release();
  const answer = await read;
  await writer;
  ok(events.join(',') === 'write:start,write:end,read:sql',
    `BARRIER die Reihenfolge stimmt (${events.join(',')})`);
  ok(readSawPhase === 'done', `BARRIER und gelesen wurde ausschliesslich der Endzustand (${readSawPhase})`);
  ok(answer.kind === 'ok' && answer.value.phase === 'done', 'BARRIER …auch in der Antwort an den Client');
  ok(lane.stats().depth === 0, 'BARRIER danach ist die Spur leer');
}

// ── 12) Die Zulassungsliste, Name für Name ────────────────────────────────
//
// Die frühere Rechnung „Produkte 3 + Kunden 2 + Rechnungen 2 = 7 Lesevorgänge" ging von einer
// eigenen Suchoperation aus. Die gibt es nicht: die Suche ist ein PARAMETER von `products.list`.
// Es sind sechs Lesevorgänge plus die Probe.
{
  const bridgeRs = src('src-tauri/src/bridge.rs');
  const list = bridgeRs.slice(
    bridgeRs.indexOf('pub const REMOTE_OPS'),
    bridgeRs.indexOf('];', bridgeRs.indexOf('pub const REMOTE_OPS')),
  );
  const names = (list.match(/OP_[A-Z_]+/g) || []).filter((n) => n !== 'REMOTE_OPS');
  const resolved = names.map((n) => {
    const m = bridgeRs.match(new RegExp(`${n}: &str = "([^"]+)"`));
    return m ? m[1] : `?${n}`;
  });

  const probes = resolved.filter((o) => o === 'bridge.probe');
  const reads = resolved.filter((o) => o.endsWith('.list') || o.endsWith('.get'));
  const mutations = resolved.filter((o) => !probes.includes(o) && !reads.includes(o));

  // CENTRAL-UI-PARITY: dazu 47 Store-Auskuenfte, mit denen PC2 DIESELBE Oberflaeche fuellt
  ok(resolved.length === 230, `ALLOWLIST zweihundertsechzehn Namen (PRE-G5 + PARTNER-ITEMS + BULK METAL V1 + STOCK CORRECTION) insgesamt (${resolved.length})`);
  ok(probes.length === 1, `ALLOWLIST genau eine Probe (${probes.length})`);
  const storeReads = reads.filter((o) => ['store.products.get', 'store.customers.get', 'store.invoices.get', 'order_payments.get', 'session.context.get', 'store.suppliers.get', 'store.sales_returns.get', 'store.credit_notes.get', 'store.orders.get', 'store.consignments.get', 'store.purchases.get', 'store.repairs.get', 'store.agents.get', 'store.expenses.get', 'store.recurring_expenses.get', 'store.banking.get', 'store.payables.get', 'store.debts.get', 'store.gold.get', 'store.metals.get', 'store.scrap_trades.get', 'store.employees.get', 'store.partners.get', 'store.tasks.get', 'store.documents.get', 'store.offers.get', 'store.production.get', 'store.analytics.get', 'analytics.vat_export.get', 'documents.content.get', 'page.dashboard.get', 'page.invoice_list.get', 'page.order_list.get', 'page.customer_detail.get', 'page.order_detail.get', 'page.supplier_detail.get', 'page.product_detail.get', 'page.purchase_create.get', 'refs.numbers.get', 'metals.stock_by_karat.get', 'search.global.get', 'page.reconciliation.get', 'ledger.balances.get', 'finance.receivables.get', 'inventory.lot_aggregates.get', 'product.lots.get', 'product.lots.batch.get', 'expenses.credit_paid.get', 'inventory.session.get', 'inventory.checks.get', 'metals.spot_prices.get', 'debts.payments.get', 'suppliers.credits.get', 'page.invoice_print.get',
    // BULK METAL V1
    'page.bulk_metals.get', 'bulk_metals.lots_for_sale.get', 'bulk_metals.lot_detail.get', 'bulk_metals.allocation_preview.get', 'stock_adjustments.product.get', 'page.old_stock.get', 'parties.balances.get', 'parties.account.get', 'page.opening_balances.get', 'page.opening_accounting.get', 'purchase.edit_check.get', 'page.cost_corrections.get'].includes(o));
  // CENTRAL-UI-PARITY — achtzehn Auskuenfte aus C2, dazu 48 typisierte Auskuenfte fuer die
  // gemeinsame Oberflaeche. Beides ist Lesen; getrennt gezaehlt, damit die Herkunft sichtbar bleibt.
  ok(reads.length === 89 && storeReads.length === 66,
    `ALLOWLIST 19 Auskuenfte + 59 typisierte Auskuenfte (${reads.length}/${storeReads.length})`);
  ok(mutations.join(',') === 'invoices.create,customers.create,customers.update,products.create,products.update,invoices.update,invoices.record_payment,purchases.create,consignments.create,consignments.update,orders.create,orders.update,repairs.create,repairs.update,transfers.create,transfers.update,transfers.mark_returned,invoices.apply_credit,invoices.update_payment,invoices.delete_payment,orders.convert_to_invoice,consignments.record_payout,transfers.mark_sold,transfers.mark_settled,returns.create,returns.approve,returns.refund,returns.record_refund_payment,orders.update_status,orders.add_payment,orders.delete_payment,consignments.record_sale,consignments.mark_returned,repairs.update_status,repairs.create_invoice,repairs.add_line,repairs.update_line,repairs.cancel_line,transfers.convert_to_invoice,transfers.convert_many_to_invoice,invoices.cancel,suppliers.create,suppliers.update,agents.update,partners.create,partners.update,employees.create,employees.update,inventory.start,inventory.save,inventory.finish,inventory.record_check,tax.record_payment,banking.transfer,partners.record_tx,debts.create,debts.update,debts.record_payment,expenses.create,expenses.update,expenses.record_payment,expenses.template_create,expenses.template_update,purchases.record_payment,purchases.apply_credit,suppliers.pay,suppliers.apply_credit,suppliers.refund_credit,gold.payables.settle,gold.customer_credits.settle,repairs.record_gold_usage,repairs.add_material,orders.add_cost,orders.remove_cost,metals.create,metals.update_status,metals.set_spot_price,scrap_trades.create,scrap_trades.update,scrap_trades.cancel,offers.create,offers.update,offers.set_status,offers.convert_to_invoice,invoices.set_butterfly,returns.cancel,transfers.undo_convert,customers.log_message,purchases.return_to_supplier,purchases.cancel,purchases.dismiss_inbox,orders.cancel,orders.update_line_status,orders.mark_line_ordered,orders.update_line,consignments.return_after_sale,consignments.cancel_sale,production.create,tasks.create,tasks.update,documents.upload,documents.set_ocr,production.complete,purchase_inbox.create,partner_items.record_movement,partner_items.settle_sale,partner_items.offset,partner_items.cancel_movement,partner_items.take_over,partner_items.change_partners'
    // BULK METAL V1
    + ',bulk_metals.write_off,bulk_metals.close_lot,bulk_metals.correct_weight,bulk_metals.reverse_adjustment'
    // STOCK CORRECTION
    + ',stock_adjustments.issue,stock_adjustments.cancel,stock_adjustments.add_old_stock'
    + ',opening_balances.create,opening_balances.cancel,customers.settle,stock_adjustments.correct_initial,opening_accounts.create,opening_accounts.cancel,purchases.update,purchases.correct,purchases.void_payment,purchases.correct_payment_date,customers.settle_balance,customers.settlement_reverse,purchases.cancel_return,transfers.remove,invoices.correct_final_date,invoices.correct_vat,product_models.group,product_models.ungroup,product_models.merge_photos,transfers.set_collection,agents.share_movement,payments.change_method,item_costs.change',
    `ALLOWLIST und GENAU diese vierzig veraendernden (${mutations.join(', ') || 'keine'})`);
  // Loeschen steht auf KEINER Liste: es hat einen eigenen Referenz-Vertrag, und der ist von aussen
  // nicht durchdacht.
  ok(!mutations.some((o) => o.endsWith('.delete')),
    'ALLOWLIST und kein Loeschen — das hat einen eigenen Vertrag');
  ok(resolved.join(',') === 'bridge.probe,products.list,products.get,customers.list,customers.get,invoices.list,invoices.get,invoices.create,customers.create,customers.update,products.create,products.update,invoices.update,invoices.record_payment,suppliers.list,categories.list,purchases.list,purchases.get,consignments.list,consignments.get,orders.list,orders.get,purchases.create,consignments.create,consignments.update,orders.create,orders.update,repairs.list,repairs.get,transfers.list,transfers.get,repairs.create,repairs.update,transfers.create,transfers.update,transfers.mark_returned,invoices.apply_credit,invoices.update_payment,invoices.delete_payment,orders.convert_to_invoice,consignments.record_payout,transfers.mark_sold,transfers.mark_settled,returns.create,returns.approve,returns.refund,returns.record_refund_payment,orders.update_status,orders.add_payment,orders.delete_payment,consignments.record_sale,consignments.mark_returned,repairs.update_status,repairs.create_invoice,repairs.add_line,repairs.update_line,repairs.cancel_line,transfers.convert_to_invoice,transfers.convert_many_to_invoice,invoices.cancel,store.products.get,store.customers.get,store.invoices.get,order_payments.get,session.context.get,store.suppliers.get,store.sales_returns.get,store.credit_notes.get,store.orders.get,store.consignments.get,store.purchases.get,store.repairs.get,store.agents.get,store.expenses.get,store.recurring_expenses.get,store.banking.get,store.payables.get,store.debts.get,store.gold.get,store.metals.get,store.scrap_trades.get,store.employees.get,store.partners.get,store.tasks.get,store.documents.get,store.offers.get,store.production.get,store.analytics.get,analytics.vat_export.get,documents.content.get,page.dashboard.get,page.invoice_list.get,page.order_list.get,page.customer_detail.get,page.order_detail.get,page.supplier_detail.get,page.product_detail.get,page.purchase_create.get,refs.numbers.get,metals.stock_by_karat.get,search.global.get,page.reconciliation.get,ledger.balances.get,finance.receivables.get,inventory.lot_aggregates.get,product.lots.get,product.lots.batch.get,expenses.credit_paid.get,suppliers.create,suppliers.update,agents.update,partners.create,partners.update,employees.create,employees.update,inventory.start,inventory.save,inventory.finish,inventory.record_check,inventory.session.get,inventory.checks.get,tax.record_payment,banking.transfer,partners.record_tx,debts.create,debts.update,debts.record_payment,expenses.create,expenses.update,expenses.record_payment,expenses.template_create,expenses.template_update,purchases.record_payment,purchases.apply_credit,suppliers.pay,suppliers.apply_credit,suppliers.refund_credit,gold.payables.settle,gold.customer_credits.settle,repairs.record_gold_usage,repairs.add_material,orders.add_cost,orders.remove_cost,metals.create,metals.update_status,metals.set_spot_price,scrap_trades.create,scrap_trades.update,scrap_trades.cancel,metals.spot_prices.get,debts.payments.get,suppliers.credits.get,offers.create,offers.update,offers.set_status,offers.convert_to_invoice,invoices.set_butterfly,returns.cancel,transfers.undo_convert,customers.log_message,purchases.return_to_supplier,purchases.cancel,purchases.dismiss_inbox,orders.cancel,orders.update_line_status,orders.mark_line_ordered,orders.update_line,consignments.return_after_sale,consignments.cancel_sale,production.create,tasks.create,tasks.update,documents.upload,documents.set_ocr,production.complete,products.duplicates.get,purchase_inbox.create,partner_items.record_movement,partner_items.settle_sale,partner_items.offset,partner_items.cancel_movement,partner_items.take_over,partner_items.change_partners,page.invoice_print.get'
    // BULK METAL V1
    + ',bulk_metals.write_off,bulk_metals.close_lot,bulk_metals.correct_weight,bulk_metals.reverse_adjustment'
    + ',page.bulk_metals.get,bulk_metals.lots_for_sale.get,bulk_metals.lot_detail.get,bulk_metals.allocation_preview.get'
    // STOCK CORRECTION
    + ',stock_adjustments.issue,stock_adjustments.cancel,stock_adjustments.add_old_stock,stock_adjustments.product.get,page.old_stock.get'
    + ',opening_balances.create,opening_balances.cancel,customers.settle,parties.balances.get,parties.account.get,page.opening_balances.get,stock_adjustments.correct_initial,opening_accounts.create,opening_accounts.cancel,page.opening_accounting.get,purchases.update,purchases.correct,purchases.void_payment,purchases.correct_payment_date,purchase.edit_check.get,page.cost_corrections.get'
    // v0.8.91 — die SKU-Vorschau
    + ',products.sku_preview.get,customers.settle_balance,customers.settlement_reverse,purchases.cancel_return,transfers.remove,invoices.correct_final_date,invoices.correct_vat,product_models.group,product_models.ungroup,product_models.merge_photos,transfers.set_collection,agents.share_movement,payments.change_method,item_costs.change,item_costs.product.get,products.by_photo.get,stock_adjustments.period.get',
    `ALLOWLIST in dieser Reihenfolge (${resolved.join(',')})`);
  // Die Artikelsuche ist ein PARAMETER von `products.list` und bekommt keine eigene Operation.
  // Seit R2D gibt es GENAU EINE Suchoperation, und sie ist etwas anderes: die uebergreifende
  // Suche ueber Artikel, Kunden und sieben Belegarten, die vorher als neun Abfragen in einer
  // Komponente lag. Eine zweite waere ein Rueckschritt.
  const suchOps = resolved.filter((o) => /search/.test(o));
  ok(suchOps.join(',') === 'search.global.get', `ALLOWLIST genau eine Suchoperation, und zwar die uebergreifende (${suchOps.join(',') || 'keine'})`);
  ok(/searchOf\(p\)/.test(src('src/core/bridge/read-commands.ts')), 'ALLOWLIST …die Suche ist ein Parameter von products.list');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — central c2 client read mode: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
console.log('CENTRAL_C2_CLIENT_DBLESS_STARTUP_PROVED');
console.log('CENTRAL_C2_READ_AUTHORITY_PROVED');
console.log('CENTRAL_C2_READ_WRITE_CONSISTENCY_PROVED');
console.log('CENTRAL_C2_CORE_READS_PROVED');
console.log('CENTRAL_C2_READ_ONLY_ENFORCEMENT_PROVED');
console.log('CENTRAL_C2_REMOTE_MEDIA_PROVED');
console.log('CENTRAL_C2_OFFLINE_FAIL_CLOSED_PROVED');
console.log('CENTRAL_C2_REAL_PRIMARY_WRITE_READ_BARRIER_PROVED');
console.log('CENTRAL_C2_REMOTE_OP_ALLOWLIST_EXACT_PROVED');
