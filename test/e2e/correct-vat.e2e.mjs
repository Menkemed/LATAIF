// CORRECT VAT — Zwei-App-E2E (Primary + PC2, isoliert com.lataif.app.e2e, Port 3011). Run: node test/e2e/correct-vat.e2e.mjs (nach dem e2e-Build).
//   1/2 Create Invoice: Steuerart ohne Vorauswahl, ohne Wahl gesperrt (PC2 VAT 10 %, Primary Zero)  3 PC2 Correct VAT FINAL  4 Primary gemischt  5 PC2 Rückgabe → Nein
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, closeTestWindow, startedPids } from './_e2e-process.mjs';
import { maus, mausText, tippe } from './_e2e-mouse.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e';
const CLIENT_IDENT = 'com.lataif.app.e2e.client';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'lo-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-correctvat', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const SEED = join(process.cwd(), 'src-tauri', 'target', 'debug', 'examples', 'e2e_scope_seed.exe');
const CLIENT_HOME = join(RUN, 'client-home');
const CLIENT_APPDATA = join(CLIENT_HOME, 'Roaming');
const CLIENT_DATA_DIR = join(CLIENT_APPDATA, CLIENT_IDENT);

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  x ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const aufraeumen = () => { killStarted(); killTestImage('lataif.exe'); killTestImage('lataif-e2e-client.exe'); };
const WACHHUND = setTimeout(() => { console.log('  x ABBRUCH: Zeitgrenze erreicht — der Lauf steht.'); aufraeumen(); process.exit(1); }, 30 * 60 * 1000);

const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const clientEnv = () => ({
  ...process.env, APPDATA: CLIENT_APPDATA, LOCALAPPDATA: join(CLIENT_HOME, 'Local'),
  TEMP: join(CLIENT_HOME, 'tmp'), TMP: join(CLIENT_HOME, 'tmp'), LATAIF_E2E_SYNC_PORT: String(PORT),
});
function dbQ(file, sql, params = []) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); return db.prepare(sql).all(...params); }
  catch (e) { console.log('      (db) ' + String(e)); return []; }
  finally { try { db?.close(); } catch { /* zu */ } }
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    });
  }
  async send(method, params = {}) { await this.ready; const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch { /* zu */ } }
}
async function attachOnly(cdpPort, budget = 60000) {
  const end = Date.now() + budget; let page = null;
  while (Date.now() < end) {
    try { const l = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); page = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl); if (page) break; } catch { /* noch nicht */ }
    await sleep(500);
  }
  if (!page) throw new Error('no CDP page on ' + cdpPort);
  const c = new CDP(page.webSocketDebuggerUrl); await c.send('Runtime.enable'); return c;
}
async function attach(cdpPort, exe, env) { spawnTracked(exe, [], { env, stdio: 'ignore', detached: true }).unref(); return attachOnly(cdpPort, 120000); }
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=[...document.querySelectorAll(${S(sel)})].pop(); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const klick = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; e.click(); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].filter(x=>x.textContent.trim()===${S(t)}).pop(); if(!b) return 'NO:'+${S(t)}; if (b.disabled) return 'DISABLED'; b.click(); return 'OK';`);
async function waitFor(c, sel, t = 45000) {
  const end = Date.now() + t;
  while (Date.now() < end) { if (await exists(c, sel)) return true; await sleep(300); }
  let seen = '(nichts)'; try { seen = String(await c.ev('return document.body.innerText.slice(0,300);')).replace(/\s+/g, ' '); } catch { /* egal */ }
  throw new Error(`waitFor ${sel} — Bildschirm sagt: ${seen}`);
}
async function warteBis(c, ausdruck, t = 30000) { const end = Date.now() + t; while (Date.now() < end) { if (await c.ev(`return !!(${ausdruck});`)) return true; await sleep(350); } return false; }
async function warteAuf(pruefe, t = 30000) { const end = Date.now() + t; while (Date.now() < end) { if (pruefe()) return true; await sleep(400); } return pruefe(); }
async function waitInvoke(c) { const end = Date.now() + 60000; while (Date.now() < end) { if (await c.ev('return !!(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);')) return; await sleep(400); } throw new Error('no invoke'); }
const SHELL = 'a[href="/settings"]';
const geh = (c, route) => c.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`);
async function gehFrisch(c, route) { await geh(c, '/tasks'); await sleep(700); await geh(c, route); await sleep(1500); }
const spuelen = (p) => p.ev('return await window.__TAURI_INTERNALS__.invoke("flush_database_now").catch((e)=>String(e));');
const q = (sel) => `document.querySelector(${S(sel)})`;
const alleOk = (r) => (r.every((x) => x === 'OK') ? 'OK' : r.join(' | '));

// Fernaufträge (Ops) mitschreiben, Dialoge abfangen, Datenbankgriffe ohne Datenbank merken.
const HAKEN = `
  if (!window.__loHaken) {
    window.__loHaken = true; window.__cmds = []; window.__alerts = []; window.__dbHits = [];
    window.alert = (m) => { window.__alerts.push(String(m)); };
    window.confirm = () => true;
    const merke = (t) => window.__dbHits.push(String(t).slice(0, 200));
    const oe = console.error; console.error = (...a) => { const t = a.map((x) => (x && x.message) ? x.message : String(x)).join(' '); if (/Database not initialized/.test(t)) merke(t); oe(...a); };
    const ow = console.warn; console.warn = (...a) => { const t = a.map((x) => (x && x.message) ? x.message : String(x)).join(' '); if (/Database not initialized/.test(t)) merke(t); ow(...a); };
    const of = window.fetch;
    window.fetch = async (...a) => {
      let url = ''; try { url = String(a[0] && a[0].url ? a[0].url : a[0]); } catch (e) { url = ''; }
      if (/\\/api\\/command$/.test(url)) { try { const b = JSON.parse((a[1] && a[1].body) || '{}'); window.__cmds.push({ op: b.op }); } catch (e) { /* egal */ } }
      return of(...a);
    };
  }
`;
async function hakenLegen(c) {
  await c.send('Page.enable', {});
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: HAKEN });
  await c.ev(HAKEN + ' return 1;');
}
const befehle = (c) => c.ev('return JSON.stringify(window.__cmds || []);').then((s) => JSON.parse(s || '[]'));

// ══════════════════════════════════════════════════════════════════════════════
// Seed: zwei Rechnungen (mit Buchung wie postInvoiceIssued), eine mit Rückgabe, zwei verkaufte Approval-Transfers.
const NOWISO = new Date().toISOString();
const R = {
  // id, Zeilen [scheme, brutto, vat], bezahlt, status
  CV1: [[['VAT_10', 1100, 100]], 1100, 'FINAL'],
  CV2: [[['MARGIN', 500, 36.364], ['VAT_10', 220, 20]], 0, 'PARTIAL'],
  CV3: [[['VAT_10', 330, 30]], 0, 'PARTIAL'],
};
const ID = (x) => 'cv-' + x.toLowerCase();
const LID = (x, i) => `${ID(x)}-l${i + 1}`;
const TRF = [['cv-trf-1', 'TRF-2026-09101', 440], ['cv-trf-2', 'TRF-2026-09102', 330]];

function insert(db, tabelle, werte) {
  const spalten = db.prepare(`PRAGMA table_info(${tabelle})`).all();
  const namen = spalten.map((r) => r.name);
  const daten = { ...werte };
  for (const sp of spalten) {
    if (!sp.notnull || sp.dflt_value !== null || sp.pk) continue;
    if (daten[sp.name] !== undefined) continue;
    const t = String(sp.type || '').toUpperCase();
    daten[sp.name] = /INT|REAL|NUM/.test(t) ? 0 : (/_at$|date/i.test(sp.name) ? new Date().toISOString() : '');
  }
  const nutzbar = Object.keys(daten).filter((k) => namen.includes(k));
  db.prepare(`INSERT INTO ${tabelle} (${nutzbar.join(', ')}) VALUES (${nutzbar.map(() => '?').join(', ')})`).run(...nutzbar.map((k) => daten[k]));
}
function buche(db, branch_id, src, srcId, lineId, am, konto, richtung, betrag, meta = {}) {
  const nr = Number(db.prepare('SELECT COALESCE(MAX(entry_no), 0) AS n FROM ledger_entries').get().n) + 1;
  insert(db, 'ledger_entries', { id: `${srcId}-${nr}`, branch_id, entry_no: nr, transaction_id: srcId + '-tx', occurred_at: am, recorded_at: am,
    account: konto, direction: richtung, amount: betrag, currency: 'BHD', counterparty_type: 'CUSTOMER', counterparty_id: 'cv-kunde',
    source_module: src, source_id: srcId, source_line_id: lineId, metadata_json: JSON.stringify(meta), created_by: 'e2e-seed', created_at: am });
}
function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
    const now = NOWISO;
    if (!db.prepare("SELECT id FROM categories WHERE id = 'cat-watch'").get()) {
      insert(db, 'categories', { id: 'cat-watch', branch_id, name: 'Watch', icon: 'Watch', color: '#000', attributes: '[]', scope_options: '[]', condition_options: '[]', active: 1, sort_order: 0, created_at: now, updated_at: now });
    }
    insert(db, 'customers', { id: 'cv-kunde', branch_id, first_name: 'Vat', last_name: 'Customer', phone: '+973 3600 0404', country: 'BH', language: 'en',
      vip_level: 'NONE', preferences: '[]', customer_type: 'PRIVATE', sales_stage: 'active', created_at: now, updated_at: now });
    const produkt = (id, stock, source, tax, qty) => {
      insert(db, 'products', { id, branch_id, category_id: 'cat-watch', brand: 'Rolex', name: 'CV ' + id, sku: id.toUpperCase(), condition: 'Pre-Owned', scope_of_delivery: '[]',
        purchase_price: 100, purchase_currency: 'BHD', planned_sale_price: 500, stock_status: stock, tax_scheme: tax, days_in_stock: 0, quantity: qty,
        images: '[]', attributes: '{}', source_type: source, created_at: now, updated_at: now });
      insert(db, 'stock_lots', { id: 'lot-' + id, branch_id, product_id: id, unit_cost: 100, qty_total: 1, qty_remaining: qty, status: qty ? 'ACTIVE' : 'EXHAUSTED', acquired_at: now, created_at: now });
    };
    const tag = new Date(Date.now() - 2 * 86400000).toISOString();
    for (const [name, [zeilen, bezahlt, status]] of Object.entries(R)) {
      const id = ID(name);
      let gross = 0, vat = 0, net = 0; const spaeter = [];   // Zeilen erst nach dem Kopf (Fremdschlüssel)
      zeilen.forEach(([sc, g, v], i) => {
        const pid = `${id}-p${i + 1}`;
        produkt(pid, 'sold', 'OWN', sc, 0);
        const unit = sc === 'VAT_10' ? g - v : g;
        spaeter.push({ id: LID(name, i), invoice_id: id, product_id: pid, lot_id: 'lot-' + pid, quantity: 1, unit_price: unit,
          purchase_price_snapshot: 100, vat_rate: 10, tax_scheme: sc, vat_amount: v, line_total: g, position: i + 1, stock_taken: 1 });
        gross += g; vat += v; net += unit;
      });
      insert(db, 'invoices', { id, branch_id, invoice_number: (status === 'FINAL' ? 'INV-2026-CV' : 'PINV-2026-CV') + name.slice(2), customer_id: 'cv-kunde', status, currency: 'BHD',
        net_amount: net, vat_rate_snapshot: 10, vat_amount: vat, gross_amount: gross, tax_scheme_snapshot: zeilen.length > 1 ? 'mixed' : zeilen[0][0],
        purchase_price_snapshot: 100 * zeilen.length, sale_price_snapshot: net, margin_snapshot: net - 100 * zeilen.length, paid_amount: bezahlt,
        issued_at: tag, created_at: tag, updated_at: tag, revision: 1,
        number_finalized_at: status === 'FINAL' ? tag : null, final_issued_at: status === 'FINAL' ? tag : null });
      for (const z of spaeter) insert(db, 'invoice_lines', z);
      // Die Buchung der Rechnung, wie postInvoiceIssued sie schreibt (Forderung / Umsatz / VAT / Wareneinsatz).
      zeilen.forEach(([sc, g, v], i) => {
        const l = LID(name, i);
        buche(db, branch_id, 'INVOICE', id, l, tag, 'ACCOUNTS_RECEIVABLE', 'DEBIT', g);
        buche(db, branch_id, 'INVOICE', id, l, tag, 'REVENUE', 'CREDIT', Math.round((g - v) * 1000) / 1000);
        buche(db, branch_id, 'INVOICE', id, l, tag, sc === 'MARGIN' ? 'MARGIN_VAT' : 'VAT_OUTPUT', 'CREDIT', v);
        buche(db, branch_id, 'INVOICE', id, l, tag, 'COGS', 'DEBIT', 100, { kind: 'cogs' });
        buche(db, branch_id, 'INVOICE', id, l, tag, 'INVENTORY', 'CREDIT', 100, { kind: 'cogs' });
      });
      if (bezahlt > 0) {
        const payId = id + '-pay';
        insert(db, 'payments', { id: payId, branch_id, invoice_id: id, amount: bezahlt, method: 'cash', received_at: tag, created_at: tag });
        buche(db, branch_id, 'PAYMENT', payId, null, tag, 'CASH', 'DEBIT', bezahlt, { invoiceId: id });
        buche(db, branch_id, 'PAYMENT', payId, null, tag, 'ACCOUNTS_RECEIVABLE', 'CREDIT', bezahlt, { invoiceId: id });
      }
    }
    insert(db, 'sales_returns', { id: 'cv-ret', branch_id, return_number: 'RET-CV-1', invoice_id: ID('CV3'), customer_id: 'cv-kunde', status: 'REQUESTED', return_date: now, created_at: now });
    insert(db, 'agents', { id: 'cv-agent', branch_id, name: 'Karim CV', company: 'KM', phone: '+97333000999', commission_rate: 0, active: 1, customer_id: 'cv-kunde', created_at: now, updated_at: now });
    for (const [id, nr, betrag] of TRF) {
      produkt('p-' + id, 'sold', 'AGENT', 'MARGIN', 0);
      // wie im r5d-Abnahmelauf: das Los des Approval-Stücks steht noch (die Umwandlung entnimmt es)
      db.prepare("UPDATE stock_lots SET qty_remaining = 1, status = 'ACTIVE' WHERE product_id = ?").run('p-' + id);   // der Artikel trägt MARGIN — die Rechnung darf es NICHT still übernehmen
      insert(db, 'agent_transfers', {
        id, branch_id, transfer_number: nr, agent_id: 'cv-agent', product_id: 'p-' + id, agent_price: betrag - 50,
        commission_rate: 0, commission_type: 'percent', commission_value: 0, commission_amount: 0,
        settlement_model: 'full', status: 'sold', transferred_at: now, sold_at: now, actual_sale_price: betrag,
        settlement_amount: betrag, settlement_paid_amount: 0, settlement_status: 'pending', revision: 1, created_at: now, updated_at: now,
      });
    }
  } finally { try { db.close(); } catch { /* zu */ } }
}

const zeileDb = (lid) => dbQ(BIZ_DB, 'SELECT tax_scheme AS s, vat_amount AS v, line_total AS g, unit_price AS u FROM invoice_lines WHERE id = ?', [lid])[0] || {};
const kopfDb = (id) => dbQ(BIZ_DB, 'SELECT gross_amount AS g, paid_amount AS p, vat_amount AS v, status, invoice_number AS nr, revision AS r FROM invoices WHERE id = ?', [id])[0] || {};
const saldo = () => Math.round(Number(dbQ(BIZ_DB, "SELECT SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END) AS s FROM ledger_entries")[0]?.s || 0) * 1000) / 1000;
const lebend = (id) => {
  const o = {};
  for (const r of dbQ(BIZ_DB, `SELECT e1.account AS a, SUM(CASE e1.direction WHEN 'DEBIT' THEN e1.amount ELSE -e1.amount END) AS s FROM ledger_entries e1
      WHERE e1.source_module = 'INVOICE' AND e1.source_id = ? AND e1.reverses_entry_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id) GROUP BY e1.account`, [id])) o[r.a] = Math.round(Number(r.s) * 1000) / 1000;
  return o;
};
const zahlung = (id) => S(dbQ(BIZ_DB, `SELECT p.amount, p.method, p.received_at, (SELECT COUNT(*) FROM ledger_entries WHERE source_module = 'PAYMENT' AND source_id = p.id) AS n
  FROM payments p WHERE invoice_id = ?`, [id]));
const MVAT_1100 = Math.round(Math.max(0, 1100 - 100) * 10 / 110 * 1000) / 1000;   // vatEngine.marginVatOfLine(1100, 100, 1, 10)

async function vatDialog(c, id) {
  await gehFrisch(c, `/invoices/${id}`);
  if (!(await warteBis(c, q('[data-invoice-correct-vat]'), 30000))) return 'KEIN-KNOPF';
  const r = [await maus(c, '[data-invoice-correct-vat]')];
  r.push((await warteBis(c, q('[data-vat-fix-reason]'), 10000)) ? 'OK' : 'KEIN-DIALOG');
  return alleOk(r);
}
async function vatSpeichern(c, wahl, grund) {
  const r = [];
  for (const [lid, sc] of wahl) r.push(await maus(c, `[data-vat-fix-scheme="${lid}:${sc}"]`));
  r.push(await tippe(c, '[data-vat-fix-reason]', grund));
  await sleep(300);
  r.push(await maus(c, '[data-vat-fix-save]'));
  return alleOk(r);
}
const inZeile = (c, nr, was) => c.ev(
  `const row=[...document.querySelectorAll('div')].find(d=>d.style&&d.style.gridTemplateColumns&&d.style.cursor==='pointer'&&d.textContent.includes(${S(nr)}));`
  + `if(!row) return 'KEINE-ZEILE:'+${S(nr)}; const el=row.querySelector('[data-transfer-'+${S(was)}+']');`
  + `if(!el) return 'KEIN-ELEMENT:'+${S(was)}; el.setAttribute('data-e2e-zeile','1'); return 'OK';`);
async function transferListe(c) {
  await gehFrisch(c, '/agents');
  if (!(await warteBis(c, "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Transfers')", 40000))) return false;
  await mausText(c, 'Transfers');
  return warteBis(c, `document.body.innerText.includes(${S(TRF[0][1])})`, 30000);
}
/** „Create Invoice" eines Transfers: zuerst OHNE Steuerwahl (gesperrt), dann mit der gewählten Steuerart. */
async function umwandeln(c, tid, nr, scheme) {
  if (!(await transferListe(c))) return { r: 'KEINE-LISTE' };
  if (await inZeile(c, nr, 'convert') !== 'OK') return { r: 'KEIN-KNOPF' };
  await c.ev("document.querySelectorAll('[data-e2e-zeile]').forEach(e=>e.removeAttribute('data-e2e-zeile')); return 1;");
  await inZeile(c, nr, 'convert');
  const r = [await maus(c, '[data-e2e-zeile]')];
  r.push((await warteBis(c, q('[data-transfer-convert-confirm]'), 15000)) ? 'OK' : 'KEINE-MASKE');
  const gesperrt = await c.ev(`return !!document.querySelector('[data-transfer-convert-confirm]')?.disabled;`);
  const vorgewaehlt = await c.ev(`return [...document.querySelectorAll('[data-testid^="transfer-tax-${tid}-"]')].filter(b=>b.getAttribute('aria-pressed')==='true').length;`);
  r.push(await maus(c, `[data-testid="transfer-tax-${tid}-${scheme}"]`));
  await sleep(250);
  r.push(await maus(c, '[data-transfer-convert-confirm]'));
  // Ein offener Vorgang aus einem früheren Lauf (die Ablage des Test-PC2 liegt fest unter %LOCALAPPDATA%): die Maske
  // fragt nach — „press save again" ist die vorgesehene Antwort des Benutzers (wie im r5d-Abnahmelauf).
  const nachfrage = await warteBis(c, "/An earlier save of this kind/.test(document.body.innerText)", 4000);
  return { r: alleOk(r), gesperrt, vorgewaehlt, nachfrage };
}
let primary = null, client = null;
try {
  assertE2eClientBinary(CLIENT_APP);
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  for (const d of [RUN, CLIENT_APPDATA, join(CLIENT_HOME, 'Local'), join(CLIENT_HOME, 'tmp'), join(RUN, 'tmp')]) mkdirSync(d, { recursive: true });
  if (existsSync(APP_DATA_DIR)) rmSync(APP_DATA_DIR, { recursive: true, force: true });
  // Sauberes PC2-Testprofil: offene Speichervorgänge des TEST-PC2 liegen fest unter dem echten %LOCALAPPDATA%\com.lataif.app.e2e.client
  // (nicht unter dem Lauf-Ordner) und überlebten sonst frühere Läufe. Nur genau dieser Test-Ordner.
  { const pend = join(process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local'), CLIENT_IDENT, 'pending-saves');
    if (/com\.lataif\.app\.e2e\.client[\\/]pending-saves$/.test(pend) && existsSync(pend)) rmSync(pend, { recursive: true, force: true }); }
  console.log(e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() }));

  // ── Einrichten ───────────────────────────────────────────────────────────
  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, '[data-first-run-gate], input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(primary, '[data-first-run-new]')) { await klick(primary, '[data-first-run-new]'); await sleep(1500); }
  await waitFor(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"], input[type="email"]', 60000);
  if (await exists(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'CV Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'CV Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'CV Admin');
    await setVal(primary, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
    await setVal(primary, 'input[placeholder="Choose a password"]', ONBOARD_PW);
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="10"]');
    await setVal(primary, 'input[placeholder="10"]', '10');
    await primary.ev("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;");
  }
  await waitFor(primary, SHELL, 60000);
  await spuelen(primary).catch(() => null); await sleep(1200);
  const onboardingPid = startedPids().pop();
  primary.close(); primary = null;
  await closeTestWindow(onboardingPid, APP); await waitTestImageGone('lataif.exe');
  seed();
  execFileSync(SEED, ['seed-primary', SERVER_DB], { env: { ...process.env, E2E_OWNER_PW: OWNER_PW }, encoding: 'utf8' });

  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, SHELL + ', input[type="password"]', 90000);
  if (!(await exists(primary, SHELL))) {
    await setVal(primary, 'input[type="email"]', OWNER_EMAIL);
    await setVal(primary, 'input[type="password"]', ONBOARD_PW);
    await primary.ev("document.querySelector('button[type=submit]')?.click(); return 1;");
  }
  await waitFor(primary, SHELL, 90000);
  await hakenLegen(primary);
  await primary.ev('return await window.__TAURI_INTERNALS__.invoke("sync_server_start", {}).catch((e)=>String(e));').catch(() => null);
  {
    const end = Date.now() + 60000; let oben = false;
    while (Date.now() < end) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) { oben = true; break; } } catch { /* noch nicht */ } await sleep(500); }
    ok(oben, 'SETUP der Primary antwortet auf dem Netz');
  }
  client = await attach(CLIENT_CDP, CLIENT_APP, clientEnv());
  await waitInvoke(client);
  await client.ev('localStorage.clear(); return 1;');
  await client.ev('location.reload(); return 1;'); await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP);
  await waitFor(client, '[data-first-run-gate]', 90000);
  await klick(client, '[data-first-run-connect]');
  await waitFor(client, '[data-first-run-server]', 20000);
  await setVal(client, '[data-first-run-server]', `127.0.0.1:${PORT}`);
  await klick(client, '[data-first-run-connect-go]');
  await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP);
  await waitFor(client, 'input[type="password"]', 60000);
  await setVal(client, 'input[type="email"]', OWNER_EMAIL);
  await setVal(client, 'input[type="password"]', OWNER_PW);
  await klick(client, '[data-client-signin]');
  await waitFor(client, SHELL, 90000);
  await hakenLegen(client);

  // ── 1 PC2: Create Invoice ohne Vorauswahl gesperrt; VAT 10 % gewählt (Artikel trägt MARGIN) ──────────────────────
  {
    const [tid, nr, betrag] = TRF[0];
    const u = await umwandeln(client, tid, nr, 'VAT_10');
    await spuelen(primary).catch(() => null);
    const inv = await warteAuf(() => !!dbQ(BIZ_DB, 'SELECT invoice_id AS i FROM agent_transfers WHERE id = ?', [tid])[0]?.i);
    const invId = dbQ(BIZ_DB, 'SELECT invoice_id AS i FROM agent_transfers WHERE id = ?', [tid])[0]?.i;
    const z = dbQ(BIZ_DB, 'SELECT tax_scheme AS s, vat_amount AS v, line_total AS g FROM invoice_lines WHERE invoice_id = ?', [invId]);
    ok(u.r === 'OK' && u.gesperrt === true && u.vorgewaehlt === 0, `1 PC2 Create Invoice: ohne Wahl gesperrt, keine Vorauswahl (${u.r}, gesperrt ${u.gesperrt}, vorgewählt ${u.vorgewaehlt})`);
    ok(inv && z.length === 1 && z[0].s === 'VAT_10' && Math.abs(z[0].g - betrag) < 0.0005 && Math.abs(z[0].v - 40) < 0.0005,
      `1 Rechnung mit der GEWÄHLTEN Steuerart VAT 10 % (Artikel: MARGIN), Brutto = Abrechnungsbetrag (${S(z)})`);
    if (!inv) console.log('      Maske: ' + await client.ev("return JSON.stringify({ f: [...document.querySelectorAll('[data-save-error]')].map((e) => e.textContent).join(' | '), a: window.__alerts, t: document.body.innerText.slice(0, 1500), cmds: window.__cmds });"));
    const ops = (await befehle(client)).filter((x) => x.op === 'transfers.convert_to_invoice');
    ok(ops.length === 1 && !u.nachfrage, `1 genau ein Auftrag transfers.convert_to_invoice, keine Nachfrage nach einem alten Vorgang (${ops.length}, ${u.nachfrage})`);
    // Ein zweiter Klick auf denselben Vorgang (Save-Retry) legt keine zweite Rechnung an.
    const r2 = await client.ev("const b=document.querySelector('[data-transfer-convert-confirm]'); if (b && !b.disabled) { b.click(); return 'geklickt'; } return 'zu';");
    await sleep(2500); await spuelen(primary).catch(() => null);
    const anzahl = dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM invoices WHERE notes LIKE ?', ['%' + nr + '%'])[0]?.n;
    ok(anzahl === 1, `1 keine doppelte Rechnung durch Save-Retry (${anzahl} Rechnung, Maske ${r2})`);
  }
  // ── 2 Primary: Create Invoice, Zero-rated gewählt ──────────────────────────────────────────────────────────────────
  {
    const [tid, nr] = TRF[1];
    const u = await umwandeln(primary, tid, nr, 'ZERO');
    const invId = (await warteAuf(() => !!dbQ(BIZ_DB, 'SELECT invoice_id AS i FROM agent_transfers WHERE id = ?', [tid])[0]?.i))
      ? dbQ(BIZ_DB, 'SELECT invoice_id AS i FROM agent_transfers WHERE id = ?', [tid])[0]?.i : null;
    const z = invId ? dbQ(BIZ_DB, 'SELECT tax_scheme AS s, vat_amount AS v FROM invoice_lines WHERE invoice_id = ?', [invId]) : [];
    ok(u.r === 'OK' && u.gesperrt === true && u.vorgewaehlt === 0 && z.length === 1 && z[0].s === 'ZERO' && z[0].v === 0,
      `2 PRIMARY Create Invoice: gesperrt bis zur Wahl, Zero-rated gebucht (${u.r}, ${S(z)})`);
  }

  // ── 3 PC2: Correct VAT an einer voll bezahlten Endrechnung (VAT 10 % → Margin) ───────────────────────────────────
  {
    const id = ID('CV1'), lid = LID('CV1', 0);
    const vorK = kopfDb(id), vorZ = zahlung(id);
    const r1 = await vatDialog(client, id);
    const r2 = r1 === 'OK' ? await vatSpeichern(client, [[lid, 'MARGIN']], 'scheme chosen wrongly at sale') : 'NICHT-GEÖFFNET';
    await spuelen(primary).catch(() => null);
    const gespeichert = await warteAuf(() => zeileDb(lid).s === 'MARGIN');
    if (!gespeichert) console.log('      Dialog: ' + await client.ev("return JSON.stringify({ f: document.querySelector('[data-save-error]')?.textContent || '', a: window.__alerts });"));
    const k = kopfDb(id), z = zeileDb(lid), l = lebend(id);
    ok(r1 === 'OK' && r2 === 'OK' && gespeichert, `3 PC2 Correct VAT über den Primary (echte Maus/Tastatur) (${r1} / ${r2})`);
    ok(z.g === 1100 && Math.abs(z.v - MVAT_1100) < 0.0005 && k.g === vorK.g && k.p === vorK.p && k.nr === vorK.nr && k.status === 'FINAL' && zahlung(id) === vorZ,
      `3 Brutto 1100, Bezahltes, Nummer ${k.nr}, Status und Zahlung unverändert; Margin-VAT ${z.v}`);
    ok(l.ACCOUNTS_RECEIVABLE === 1100 && Math.abs((l.MARGIN_VAT || 0) + MVAT_1100) < 0.0005 && !l.VAT_OUTPUT && saldo() === 0,
      `3 Hauptbuch: Storno + Neubuchung, Forderung 1100, Margin-VAT, ausgeglichen (${S(l)})`);
    ok(dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM invoice_edits WHERE invoice_id = ? AND new_snapshot LIKE '%\"kind\":\"VAT\"%' AND reason = 'scheme chosen wrongly at sale'", [id])[0]?.n === 1
      && dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND field_name = 'tax_scheme'", [id])[0]?.n === 1,
    '3 Historie und Audit mit Grund');
    // PC2 zeigt die neue Aufteilung (vom Primary gelesen).
    await gehFrisch(client, `/invoices/${id}`);
    const zeigt = await warteBis(client, "/Margin/i.test(document.body.innerText)", 15000);
    ok(zeigt, '3 PC2 Detailseite zeigt die berichtigte Steuerart');
  }
  // ── 4 Primary: gemischte Rechnung, nur Zeile 2 (VAT 10 % → Zero-rated), unbezahlt ──────────────────────────────
  {
    const id = ID('CV2'), l1 = LID('CV2', 0), l2 = LID('CV2', 1);
    const vor1 = S(zeileDb(l1)), vorK = kopfDb(id);
    const r1 = await vatDialog(primary, id);
    const r2 = r1 === 'OK' ? await vatSpeichern(primary, [[l2, 'ZERO']], 'strap is zero-rated') : 'NICHT-GEÖFFNET';
    const gespeichert = await warteAuf(() => zeileDb(l2).s === 'ZERO');
    ok(r1 === 'OK' && r2 === 'OK' && gespeichert && zeileDb(l2).v === 0 && zeileDb(l2).g === 220 && S(zeileDb(l1)) === vor1
      && kopfDb(id).g === vorK.g && kopfDb(id).status === 'PARTIAL' && saldo() === 0,
    `4 PRIMARY gemischt: nur Zeile 2 → Zero-rated, Zeile 1 und Brutto unverändert (${r1} / ${r2})`);
  }
  // ── 5 PC2: Rechnung mit Rückgabe → Nein an der Maske, nichts geändert ──────────────────────────────────────────────
  {
    const id = ID('CV3'), lid = LID('CV3', 0);
    const vor = S([zeileDb(lid), kopfDb(id), lebend(id)]);
    const edits = dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM invoice_edits')[0]?.n;
    const r1 = await vatDialog(client, id);
    const r2 = r1 === 'OK' ? await vatSpeichern(client, [[lid, 'MARGIN']], 'should be refused') : 'NICHT-GEÖFFNET';
    const fehler = (await warteBis(client, "/return or credit note/i.test(document.querySelector('[data-save-error]')?.textContent || '')", 15000));
    await spuelen(primary).catch(() => null);
    ok(r1 === 'OK' && r2 === 'OK' && fehler && S([zeileDb(lid), kopfDb(id), lebend(id)]) === vor && dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM invoice_edits')[0]?.n === edits,
      `5 PC2 Rückgabe: Nein mit Grund an der Maske, nichts geschrieben (${r1} / ${r2}, Meldung ${fehler})`);
  }
  const ops = (await befehle(client)).map((x) => x.op);
  ok(ops.filter((o) => o === 'invoices.correct_vat').length === 2, `PC2 Correct VAT ging zweimal als Auftrag an den Primary (${ops.filter((o) => o === 'invoices.correct_vat').length})`);
  ok((await client.ev('return window.__dbHits.length;')) === 0, 'PC2 greift auf keine lokale Datenbank zu');
} catch (e) {
  FAIL++; fails.push('harness: ' + (e?.message ?? e)); console.error(e);
} finally {
  clearTimeout(WACHHUND);
  try { primary?.close(); client?.close(); } catch { /* zu */ }
  aufraeumen();
  await waitTestImageGone('lataif.exe').catch(() => null); await waitTestImageGone('lataif-e2e-client.exe').catch(() => null);
  try { rmSync(RUN, { recursive: true, force: true }); } catch { /* bleibt */ }
  console.log(`\nCORRECT VAT (Primary + PC2): ${PASS} passed, ${FAIL} failed`);
  if (FAIL > 0) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
}
