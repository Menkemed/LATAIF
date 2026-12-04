// ════════════════════════════════════════════════════════════════════════════
// v0.8.123 — „Change payment method". Zwei-App-E2E (Primary + PC2), echte Maus/Tastatur, nur künstliche Testdaten.
// Run: node test/e2e/payment-method-change.e2e.mjs
//
//   A  PC2: Einkauf wie PUR-50 (1,075 BHD am 01.12.2026 per Bank) → „Change method" Cash mit Grund ⇒ EIN
//      `payments.change_method`; Bank am 01.12. +1,075 Korrektur, Cash am 01.12. −1,075; Nummer/Betrag/Tag/Schuld gleich.
//   B  PC2: Rechnungszahlung Karte 250 (Gebühr 5,5) → Cash ⇒ Gebühr storniert, Clearing netto 0, Cash +250 am Zahltag.
//      Ein ALTER PC2 (Rumpf v0.8.101, `invoices.update_payment` nur mit Weg) ⇒ klares Nein, nichts geändert.
//   C  Primary: Ausgabe Bank → Cash im Fenster „Edit Expense".
//   D  Primary: Reparatur-Kundenzahlung Karte → Bank (Gebühr storniert).
//   E  Primary: Anzahlung am Auftrag Bank → Benefit; PC2 sieht den neuen Weg.
//   F  Sync: jede neue Buchung (Gegen- und Neubuchung) und jede geänderte Zahlungszeile liegt beim Sync-Server.
//
// PROZESS-ISOLATION wie agent-i-collected.e2e.mjs: Ports 3011/9223/9224, Datenordner com.lataif.app.e2e(.client).
// Die installierte Produktions-App, E:\LATAIF\Data und die Ports 3001/3443 werden nie berührt.
// ════════════════════════════════════════════════════════════════════════════
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { maus, mausText, tippe, waehle } from './_e2e-mouse.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, closeTestWindow, startedPids, clearTestClientPendingSaves } from './_e2e-process.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'pm-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-pm', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const SEED = join(process.cwd(), 'src-tauri', 'target', 'debug', 'examples', 'e2e_scope_seed.exe');
const CLIENT_HOME = join(RUN, 'client-home');
const CLIENT_APPDATA = join(CLIENT_HOME, 'Roaming');

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) PASS++; else { FAIL++; fails.push(m); console.log('  x ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const r3 = (x) => Math.round(Number(x || 0) * 1000) / 1000;
const nah = (a, b, tol = 0.0015) => Math.abs(Number(a) - Number(b)) <= tol;
const T0 = Date.now();
const aufraeumen = () => { killStarted(); killTestImage('lataif.exe'); killTestImage('lataif-e2e-client.exe'); };
const WACHHUND = setTimeout(() => {
  console.log('  x ABBRUCH: Zeitgrenze erreicht — der Lauf steht.');
  aufraeumen();
  process.exit(1);
}, 30 * 60 * 1000);

const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const clientEnv = () => ({
  ...process.env,
  APPDATA: CLIENT_APPDATA, LOCALAPPDATA: join(CLIENT_HOME, 'Local'),
  TEMP: join(CLIENT_HOME, 'tmp'), TMP: join(CLIENT_HOME, 'tmp'),
  LATAIF_E2E_SYNC_PORT: String(PORT),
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
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready; const id = ++this.id;
    return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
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
    try {
      const l = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      page = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl);
      if (page) break;
    } catch { /* noch nicht oben */ }
    await sleep(500);
  }
  if (!page) throw new Error('no CDP page on ' + cdpPort);
  const c = new CDP(page.webSocketDebuggerUrl);
  await c.send('Runtime.enable');
  return c;
}
async function attach(cdpPort, exe, env) {
  spawnTracked(exe, [], { env, stdio: 'ignore', detached: true }).unref();
  return attachOnly(cdpPort, 120000);
}
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
async function click(c, sel) {
  const r = await c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; if (e.disabled) return 'DISABLED'; e.click(); return 'OK';`);
  if (r !== 'OK') throw new Error(`click ${sel} → ${r}`);
}
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)}); if(!b) return 'NO:'+${S(t)}; if (b.disabled) return 'DISABLED'; b.click(); return 'OK';`);
async function waitFor(c, sel, t = 45000) {
  const end = Date.now() + t;
  while (Date.now() < end) { if (await exists(c, sel)) return true; await sleep(300); }
  let seen = '(nichts)';
  try { seen = String(await c.ev('return document.body.innerText.slice(0,300);')).replace(/\s+/g, ' '); } catch { /* egal */ }
  throw new Error(`waitFor ${sel} — Bildschirm sagt: ${seen}`);
}
async function warteBis(c, ausdruck, t = 30000) {
  const end = Date.now() + t;
  while (Date.now() < end) { if (await c.ev(`return !!(${ausdruck});`)) return true; await sleep(350); }
  return false;
}
async function waitInvoke(c) {
  const end = Date.now() + 60000;
  while (Date.now() < end) { if (await c.ev('return !!(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);')) return; await sleep(400); }
  throw new Error('no invoke');
}
const SHELL = 'a[href="/settings"]';

// Beobachter am PC2: Fernaufträge und jeder Griff nach einer lokalen Datenbank.
const BEOBACHTER = `
  if (!window.__b1Installiert) {
  window.__b1Installiert = true;
  window.__cmds = []; window.__dbHits = [];
  window.alert = () => {}; window.confirm = () => true;
  const merke = (t) => window.__dbHits.push(String(t).slice(0, 200));
  window.addEventListener('error', (e) => { if (/Database not initialized/.test(String(e.message))) merke(e.message); });
  window.addEventListener('unhandledrejection', (e) => { if (/Database not initialized/.test(String(e.reason))) merke(e.reason); });
  const of = window.fetch;
  window.__ofetch = of;
  window.fetch = async (...a) => {
    let url = '';
    try { url = String(a[0] && a[0].url ? a[0].url : a[0]); } catch (e) { url = ''; }
    if (/\\/api\\/command$/.test(url)) {
      try { window.__cmdUrl = url; window.__auth = (a[1] && a[1].headers && a[1].headers.Authorization) || window.__auth; } catch (e) { /* egal */ }
      try { const body = JSON.parse((a[1] && a[1].body) || '{}'); window.__cmds.push({ op: body.op, payload: body.payload }); } catch (e) { /* kein Rumpf */ }
    }
    return of(...a);
  };
  }
`;
const DIALOGE_PRIMARY = 'window.alert = () => {}; window.confirm = () => true; return 1;';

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

let steuer = null;
async function beobachterLegen() {
  steuer = await attachOnly(CLIENT_CDP, 30000);
  await steuer.send('Page.enable', {});
  await steuer.send('Page.addScriptToEvaluateOnNewDocument', { source: BEOBACHTER });
}
async function lade(c, route) {
  await steuer.ev(`location.replace(${S(route)}); return 1;`);
  try { c.close(); } catch { /* zu */ }
  await sleep(3200);
  return attachOnly(CLIENT_CDP, 30000);
}
const geh = (p, route) => p.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`);
async function gehFrisch(p, route) { await geh(p, '/tasks'); await sleep(700); await geh(p, route); await sleep(900); }
const kommandos = (c) => c.ev('return JSON.stringify(window.__cmds || []);').then((s) => JSON.parse(s || '[]'));
const treffer = (c) => c.ev('return JSON.stringify(window.__dbHits || []);').then((s) => JSON.parse(s || '[]'));
const spuelen = (p) => p.ev('return await window.__TAURI_INTERNALS__.invoke("flush_database_now").catch((e)=>String(e));');
const zahl = (sql, params = []) => Number(Object.values(dbQ(BIZ_DB, sql, params)[0] || { n: 0 })[0] || 0);
let primary = null, client = null;

async function syncRuhe(t = 75000) {
  const end = Date.now() + t;
  let angestossen = false;
  while (Date.now() < end) {
    await spuelen(primary);
    const offen = zahl('SELECT COUNT(*) AS n FROM sync_changelog WHERE synced = 0');
    const stand = zahl('SELECT COALESCE(MAX(last_sync_id), 0) AS m FROM sync_cursor');
    const kopf = Number(dbQ(SERVER_DB, 'SELECT COALESCE(MAX(id), 0) AS m FROM sync_changelog')[0]?.m || 0);
    if (offen === 0 && stand >= kopf) return true;
    if (!angestossen) {
      angestossen = true;
      await geh(primary, '/settings?tab=sync');
      if (await warteBis(primary, "[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Sync Now')", 8000)) await clickText(primary, 'Sync Now');
    }
    await sleep(700);
  }
  console.log('      (sync) der Echo-Lauf des Primary kam nicht zur Ruhe');
  try { console.log('      (sync) ' + String(await primary.ev("return (localStorage.getItem('lataif_sync_url')||'-') + ' | ' + document.body.innerText.replace(/\s+/g,' ').slice(0,700);"))); } catch (e) { console.log('      (sync) ' + e); }
  return false;
}
async function foto(c, name, sel) {
  const dir = process.env.LATAIF_SHOTS || '';
  if (!dir) return;
  try {
    const fsx = await import('node:fs');
    fsx.mkdirSync(dir, { recursive: true });
    if (sel) { await c.ev(`document.querySelector(${S(sel)})?.scrollIntoView({ block: 'start' }); return 1;`); await sleep(250); }
    const r = await c.send('Page.captureScreenshot', { format: 'png' });
    fsx.writeFileSync(join(dir, name + '.png'), Buffer.from(r.data, 'base64'));
  } catch (e) { console.log('  (Foto ' + name + ' nicht möglich: ' + String(e).slice(0, 80) + ')'); }
}
async function dateiBis(pruefe, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { await spuelen(primary).catch(() => null); if (pruefe()) return true; await sleep(700); }
  return false;
}


// ══════════════════════════════════════════════════════════════════════════════
// Die Welt des Laufs (künstliche Testdaten, mit stimmigen Buchungen am Originaltag).
// ══════════════════════════════════════════════════════════════════════════════
const DAY = '2026-12-01';
const T_PAY = `${DAY}T12:00:00.000Z`;
let SEED_AT = '';
function buche(db, branch_id, mod, id, lines, cp) {
  const tx = 'tx-' + mod + '-' + id;
  let no = Number(db.prepare('SELECT COALESCE(MAX(entry_no), 0) AS m FROM ledger_entries WHERE branch_id = ?').get(branch_id).m) + 1;
  for (const [account, direction, amount] of lines) {
    db.prepare(`INSERT INTO ledger_entries (id, branch_id, entry_no, transaction_id, occurred_at, recorded_at, account, direction, amount, currency,
        counterparty_type, counterparty_id, source_module, source_id, metadata_json, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'BHD', ?, ?, ?, ?, '{}', 'seed', ?)`).run(
      `le-${mod}-${id}-${no}`, branch_id, no, tx, T_PAY, SEED_AT, account, direction, amount,
      cp ? cp[0] : null, cp ? cp[1] : null, mod, id, SEED_AT);
    no++;
  }
}
function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
    SEED_AT = new Date().toISOString();
    const now = SEED_AT;
    insert(db, 'customers', { id: 'pm-kunde', branch_id, first_name: 'Mona', last_name: 'Kunde', country: 'BH', language: 'en', vip_level: 'NONE', preferences: '[]', customer_type: 'PRIVATE', sales_stage: 'active', created_at: now, updated_at: now });
    insert(db, 'suppliers', { id: 'pm-sup', branch_id, name: 'PM Lieferant', active: 1, created_at: now, updated_at: now });
    // A — Einkauf wie PUR-50: 1,075 am 01.12., per Bank bezahlt.
    insert(db, 'purchases', { id: 'pm-pur', branch_id, purchase_number: 'PUR-E2E-50', supplier_id: 'pm-sup', status: 'PAID', total_amount: 1.075, paid_amount: 1.075, purchase_date: DAY, created_at: now, updated_at: now });
    insert(db, 'purchase_payments', { id: 'pm-pur-pay', purchase_id: 'pm-pur', amount: 1.075, method: 'bank', paid_at: DAY, created_at: now });
    buche(db, branch_id, 'PURCHASE', 'pm-pur', [['INVENTORY', 'DEBIT', 1.075], ['ACCOUNTS_PAYABLE', 'CREDIT', 1.075]], ['SUPPLIER', 'pm-sup']);
    buche(db, branch_id, 'PURCHASE_PAYMENT', 'pm-pur-pay', [['ACCOUNTS_PAYABLE', 'DEBIT', 1.075], ['BANK', 'CREDIT', 1.075]], ['SUPPLIER', 'pm-sup']);
    // B — Rechnung 250, per Karte (normal) bezahlt, Gebühr 5,5 (Erfassung = Gebühr: dieselbe created_at).
    insert(db, 'invoices', { id: 'pm-inv', branch_id, invoice_number: 'INV-E2E-1', customer_id: 'pm-kunde', status: 'PAID', net_amount: 250, vat_amount: 0, gross_amount: 250, paid_amount: 250, issued_at: T_PAY, created_at: now, updated_at: now });
    insert(db, 'payments', { id: 'pm-inv-pay', branch_id, invoice_id: 'pm-inv', amount: 250, method: 'card', card_brand: 'normal', received_at: T_PAY, created_at: now });
    buche(db, branch_id, 'PAYMENT', 'pm-inv-pay', [['CARD_CLEARING', 'DEBIT', 250], ['ACCOUNTS_RECEIVABLE', 'CREDIT', 250]], ['CUSTOMER', 'pm-kunde']);
    insert(db, 'expenses', { id: 'pm-fee', branch_id, expense_number: 'EXP-E2E-CF', category: 'CardFees', amount: 5.5, paid_amount: 5.5, payment_method: 'bank', status: 'PAID', expense_date: DAY, related_module: 'invoice', related_entity_id: 'pm-inv', created_at: now });
    buche(db, branch_id, 'EXPENSE', 'pm-fee', [['EXPENSES_OPERATING', 'DEBIT', 5.5], ['CARD_CLEARING', 'CREDIT', 5.5]]);
    // C — Ausgabe 40, per Bank bezahlt.
    insert(db, 'expenses', { id: 'pm-exp', branch_id, expense_number: 'EXP-E2E-1', category: 'Miscellaneous', amount: 40, paid_amount: 40, payment_method: 'bank', status: 'PAID', expense_date: DAY, description: 'PM Ausgabe', created_at: now });
    insert(db, 'expense_payments', { id: 'pm-exp-pay', expense_id: 'pm-exp', amount: 40, method: 'bank', paid_at: DAY, created_at: now });
    buche(db, branch_id, 'EXPENSE', 'pm-exp', [['EXPENSES_OPERATING', 'DEBIT', 40], ['ACCOUNTS_PAYABLE', 'CREDIT', 40]]);
    buche(db, branch_id, 'EXPENSE_PAYMENT', 'pm-exp-pay', [['ACCOUNTS_PAYABLE', 'DEBIT', 40], ['BANK', 'CREDIT', 40]]);
    // D — Reparatur 100, Kunde zahlte per Karte (normal), Gebühr 2,2.
    insert(db, 'repairs', { id: 'pm-rep', branch_id, repair_number: 'REP-E2E-1', customer_id: 'pm-kunde', issue_description: 'Band', status: 'ready', internal_cost: 0,
      charge_to_customer: 100, customer_paid_from: 'card', customer_card_brand: 'normal', customer_paid_amount: 100, customer_payment_method: 'card',
      customer_payment_status: 'PAID', customer_payment_date: DAY, customer_payment_ledger_id: 'pm-rep-pay', received_at: T_PAY, created_at: now, updated_at: now });
    buche(db, branch_id, 'REPAIR_PAYMENT', 'pm-rep-pay', [['CARD_CLEARING', 'DEBIT', 100], ['REPAIR_REVENUE', 'CREDIT', 100]], ['CUSTOMER', 'pm-kunde']);
    insert(db, 'expenses', { id: 'pm-rfee', branch_id, expense_number: 'EXP-E2E-CF2', category: 'CardFees', amount: 2.2, paid_amount: 2.2, payment_method: 'bank', status: 'PAID', expense_date: DAY, related_module: 'repair', related_entity_id: 'pm-rep', created_at: now });
    buche(db, branch_id, 'EXPENSE', 'pm-rfee', [['EXPENSES_OPERATING', 'DEBIT', 2.2], ['CARD_CLEARING', 'CREDIT', 2.2]]);
    // E — Auftrag mit Anzahlung 50 per Bank.
    insert(db, 'orders', { id: 'pm-ord', branch_id, order_number: 'ORD-E2E-1', customer_id: 'pm-kunde', requested_brand: 'Rolex', requested_model: 'Daytona', status: 'pending', agreed_price: 500, created_at: now, updated_at: now });
    insert(db, 'order_payments', { id: 'pm-ord-pay', order_id: 'pm-ord', amount: 50, paid_at: DAY, method: 'bank', created_at: now });
    buche(db, branch_id, 'ORDER_PAYMENT', 'pm-ord-pay', [['BANK', 'DEBIT', 50], ['CUSTOMER_DEPOSITS', 'CREDIT', 50]], ['CUSTOMER', 'pm-kunde']);
    // G — v0.8.123: Darlehen 300 gegeben (Bank), Rückzahlung 100 per Bank am 01.12.
    insert(db, 'debts', { id: 'pm-debt', branch_id, loan_number: 'LOAN-E2E-1', direction: 'MONEY_GIVEN', counterparty: 'PM Darlehen', amount: 300, source: 'bank', status: 'open', revision: 1, created_at: T_PAY, updated_at: now });
    buche(db, branch_id, 'LOAN', 'pm-debt', [['LOAN_RECEIVABLE', 'DEBIT', 300], ['BANK', 'CREDIT', 300]]);
    insert(db, 'debt_payments', { id: 'pm-dp', debt_id: 'pm-debt', amount: 100, source: 'bank', paid_at: T_PAY, created_at: now });
    buche(db, branch_id, 'LOAN_PAYMENT', 'pm-dp', [['BANK', 'DEBIT', 100], ['LOAN_RECEIVABLE', 'CREDIT', 100]]);
    // H — v0.8.123: Steuerzahlung 20 für 2026 Q3 (bezahlt am 01.12., Q4 bleibt offen — sonst sperrt die VAT-Sperre alles im Dezember).
    insert(db, 'tax_payments', { id: 'pm-tax', branch_id, year: 2026, quarter: 3, amount: 20, source: 'bank', paid_at: T_PAY, created_at: now });
    buche(db, branch_id, 'TAX_PAYMENT', 'pm-tax', [['TAX_PAID', 'DEBIT', 20], ['BANK', 'CREDIT', 20]]);
    // J — v0.8.123 (2): Einkaufsrückgabe, Erstattung 30 per Bank.
    insert(db, 'purchase_returns', { id: 'pm-prt', branch_id, return_number: 'PRT-E2E-1', purchase_id: 'pm-pur', supplier_id: 'pm-sup', status: 'COMPLETED', total_amount: 30,
      return_date: DAY, refund_amount: 30, refund_method: 'bank', created_at: now });
    buche(db, branch_id, 'PURCHASE_RETURN', 'pm-prt', [['BANK', 'DEBIT', 30], ['INVENTORY', 'CREDIT', 30]], ['SUPPLIER', 'pm-sup']);
    // K — Kommission: „Pay Out Consignor" 340 in Cash.
    db.exec('PRAGMA foreign_keys = OFF');
    insert(db, 'consignments', { id: 'pm-con', branch_id, consignment_number: 'CON-E2E-1', consignor_id: 'pm-kunde', product_id: 'pm-con-ware', agreed_price: 400, commission_rate: 15,
      payout_amount: 340, payout_status: 'paid', payout_method: 'cash', payout_date: DAY, status: 'paid_out', agreement_date: DAY, created_at: now, updated_at: now });
    buche(db, branch_id, 'CONSIGNMENT_PAYOUT', 'pm-cpo', [['EXPENSES_OPERATING', 'DEBIT', 340], ['CASH', 'CREDIT', 340]], ['CUSTOMER', 'pm-kunde']);
    db.prepare(`UPDATE ledger_entries SET metadata_json = '{"consignmentId":"pm-con","kind":"consignor_payout","method":"cash"}' WHERE source_module = 'CONSIGNMENT_PAYOUT' AND source_id = 'pm-cpo'`).run();
    // L — Auftrag storniert, Erstattung 60 per Bank.
    insert(db, 'orders', { id: 'pm-ordc', branch_id, order_number: 'ORD-E2E-C', customer_id: 'pm-kunde', requested_brand: 'Rolex', requested_model: 'GMT', status: 'cancelled', agreed_price: 500, created_at: now, updated_at: now });
    buche(db, branch_id, 'ORDER_CANCEL', 'refund:pm-ordc', [['CUSTOMER_DEPOSITS', 'DEBIT', 60], ['BANK', 'CREDIT', 60]], ['CUSTOMER', 'pm-kunde']);
    // M — Verkaufsrückgabe, Erstattung 25 per Bank (Gutschrift).
    insert(db, 'sales_returns', { id: 'pm-sr', branch_id, return_number: 'RET-E2E-1', invoice_id: 'pm-inv', customer_id: 'pm-kunde', status: 'COMPLETED', total_amount: 25,
      return_date: DAY, refund_amount: 25, refund_paid_amount: 25, refund_method: 'bank', created_at: now });
    insert(db, 'credit_notes', { id: 'pm-cn', branch_id, credit_note_number: 'CN-E2E-1', invoice_id: 'pm-inv', sales_return_id: 'pm-sr', customer_id: 'pm-kunde', issued_at: T_PAY,
      total_amount: 25, vat_amount: 0, cash_refund_amount: 25, receivable_cancel_amount: 0, refund_method: 'bank', status: 'ISSUED', created_at: now });
    buche(db, branch_id, 'CREDIT_NOTE', 'pm-cn', [['REVENUE', 'DEBIT', 25], ['BANK', 'CREDIT', 25]], ['CUSTOMER', 'pm-kunde']);
    // N — Altgold, gebucht: Ankauf 500 Cash, Verkauf 900 Cash.
    insert(db, 'scrap_trades', { id: 'pm-sgt', branch_id, trade_number: 'SGT-E2E-1', seller_name: 'V', buyer_name: 'K', weight_grams: 10, karat: '21K', purchase_price: 500, sale_price: 900,
      profit: 400, trade_date: DAY, status: 'completed', version: 1, created_at: now, updated_at: now });
    insert(db, 'scrap_trade_lines', { id: 'pm-sgt-l', scrap_trade_id: 'pm-sgt', weight_grams: 10, karat: '21K', purchase_price: 500, sale_price: 900, profit: 400, position: 0, created_at: now });
    insert(db, 'scrap_trade_payments', { id: 'pm-sgt-o', scrap_trade_id: 'pm-sgt', direction: 'OUT', method: 'cash', amount: 500, position: 0, created_at: now });
    insert(db, 'scrap_trade_payments', { id: 'pm-sgt-i', scrap_trade_id: 'pm-sgt', direction: 'IN', method: 'cash', amount: 900, position: 0, created_at: now });
    buche(db, branch_id, 'SCRAP_TRADE', 'pm-sgt', [['CASH', 'DEBIT', 400], ['REVENUE', 'CREDIT', 400]]);
    // P — v0.8.124: interne Umbuchung 80 Kasse → Bank am 01.12. („Correct Transfer").
    insert(db, 'bank_transfers', { id: 'pm-tf', branch_id, amount: 80, direction: 'CASH_TO_BANK', transfer_date: DAY, notes: 'PM Einzahlung', created_at: now });
    buche(db, branch_id, 'BANK_TRANSFER', 'pm-tf', [['BANK', 'DEBIT', 80], ['CASH', 'CREDIT', 80]], ['INTERNAL', null]);
    // Q — v0.8.124: stornierte Einkaufsrückgabe, Erstattung 45 per Bank erhalten, bar zurückgezahlt (eigene Rückzahlungsbuchung).
    insert(db, 'purchase_returns', { id: 'pm-prr', branch_id, return_number: 'PRT-E2E-2', purchase_id: 'pm-pur', supplier_id: 'pm-sup', status: 'CANCELLED', total_amount: 45,
      return_date: DAY, refund_amount: 45, refund_method: 'bank', cancel_kind: 'REVERSED', cancelled_at: T_PAY, refund_repaid_amount: 45, refund_repaid_reference: 'QUITT-E2E',
      refund_repaid_method: 'cash', refund_repaid_id: 'pm-rpy', created_at: now });
    buche(db, branch_id, 'PURCHASE_RETURN', 'pm-prr', [['BANK', 'DEBIT', 45], ['ACCOUNTS_PAYABLE', 'CREDIT', 45]], ['SUPPLIER', 'pm-sup']);
    buche(db, branch_id, 'PURCHASE_RETURN_REPAYMENT', 'pm-rpy', [['ACCOUNTS_PAYABLE', 'DEBIT', 45], ['CASH', 'CREDIT', 45]], ['SUPPLIER', 'pm-sup']);
  } finally { db.close(); }
}
const saldo = (where, params = []) => r3(dbQ(BIZ_DB, `SELECT COALESCE(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END), 0) AS s FROM ledger_entries WHERE ${where}`, params)[0]?.s);
const netto = (account, mod, id, day) => saldo(`account = ? AND source_module = ? AND source_id = ?${day ? ' AND substr(occurred_at,1,10) = ?' : ''}`, day ? [account, mod, id, day] : [account, mod, id]);
const tage = (mod, id) => dbQ(BIZ_DB, 'SELECT DISTINCT substr(occurred_at,1,10) AS d FROM ledger_entries WHERE source_module = ? AND source_id = ?', [mod, id]).map((r) => r.d);
const ausgeglichen = () => saldo('1 = 1') === 0;
const wert = (sql, params = []) => Object.values(dbQ(BIZ_DB, sql, params)[0] || { v: '' })[0];
const altPc2 = (c, op, payload) => c.ev(`const r = await window.__ofetch(window.__cmdUrl, { method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: window.__auth },
  body: JSON.stringify({ op: ${S(op)}, commandId: crypto.randomUUID(), payload: ${S(payload)} }) });
  return r.status + ' ' + (await r.text());`);

/** „Change method" an einer Zahlung: Knopf → Weg (ggf. Karte) → Grund (Tastatur) → bestätigen. */
async function wegAendern(c, payId, method, reason, brand) {
  const r = [];
  if (!(await warteBis(c, `document.querySelector('[data-change-method="${payId}"]')`, 40000))) return 'KEIN-KNOPF';
  r.push(await maus(c, `[data-change-method="${payId}"]`));
  if (!(await warteBis(c, `document.querySelector('[data-change-method-form="${payId}"]')`, 10000))) return 'KEIN-FORMULAR';
  r.push(await waehle(c, `[data-change-method-form="${payId}"] [data-change-method-select]`, method));
  await sleep(200);
  if (brand) r.push(await waehle(c, `[data-change-method-form="${payId}"] [data-change-method-brand]`, brand));
  r.push(await tippe(c, `[data-change-method-form="${payId}"] [data-change-method-reason]`, reason));
  await sleep(200);
  r.push(await maus(c, `[data-change-method-form="${payId}"] [data-change-method-save]`));
  if (!(await warteBis(c, `!document.querySelector('[data-change-method-form="${payId}"]')`, 45000))) {
    r.push('FORMULAR-BLEIBT:' + (await c.ev(`return document.querySelector('[data-change-method-form="${payId}"] [data-save-error]')?.innerText || '';`)));
  }
  const schlecht = r.filter((x) => x !== 'OK');
  return schlecht.length ? schlecht.join(',') : 'OK';
}
const anzahl = (c, op) => kommandos(c).then((l) => l.filter((x) => x.op === op).length);
const SZENEN = (process.env.E2E_SZENEN || '').toUpperCase();
const szene = (k) => !SZENEN || SZENEN.includes(k);

try {
  assertE2eClientBinary(CLIENT_APP);
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  clearTestClientPendingSaves();
  for (const d of [RUN, CLIENT_APPDATA, join(CLIENT_HOME, 'Local'), join(CLIENT_HOME, 'tmp'), join(RUN, 'tmp')]) mkdirSync(d, { recursive: true });
  if (existsSync(APP_DATA_DIR)) rmSync(APP_DATA_DIR, { recursive: true, force: true });
  console.log(e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() }));

  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, '[data-first-run-gate], input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(primary, '[data-first-run-new]')) { await click(primary, '[data-first-run-new]'); await sleep(1500); }
  await waitFor(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"], input[type="email"]', 60000);
  if (await exists(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'PM Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'PM Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'PM Admin');
    await setVal(primary, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
    await setVal(primary, 'input[placeholder="Choose a password"]', ONBOARD_PW);
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="10"]');
    await setVal(primary, 'input[placeholder="10"]', '10');
    await primary.ev("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;");
  }
  await waitFor(primary, SHELL, 60000);
  await spuelen(primary).catch(() => null);
  await sleep(1200);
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
  await primary.ev(DIALOGE_PRIMARY);
  await primary.ev('return await window.__TAURI_INTERNALS__.invoke("sync_server_start", {}).catch((e)=>String(e));').catch(() => null);
  {
    const end = Date.now() + 60000; let oben = false;
    while (Date.now() < end) {
      try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) { oben = true; break; } } catch { /* noch nicht */ }
      await sleep(500);
    }
    ok(oben, 'SETUP der Primary antwortet auf dem Netz');
  }
  client = await attach(CLIENT_CDP, CLIENT_APP, clientEnv());
  await waitInvoke(client);
  await client.ev('localStorage.clear(); return 1;');
  await client.ev('location.reload(); return 1;'); await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP);
  await waitFor(client, '[data-first-run-gate]', 90000);
  await click(client, '[data-first-run-connect]');
  await waitFor(client, '[data-first-run-server]', 20000);
  await setVal(client, '[data-first-run-server]', `127.0.0.1:${PORT}`);
  await click(client, '[data-first-run-connect-go]');
  await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP);
  await waitFor(client, 'input[type="password"]', 60000);
  await setVal(client, 'input[type="email"]', OWNER_EMAIL);
  await setVal(client, 'input[type="password"]', OWNER_PW);
  await click(client, '[data-client-signin]');
  await waitFor(client, SHELL, 90000);
  ok(true, 'CONNECT frischer PC2 ohne Datenbank, Anmeldung');
  await beobachterLegen();
  await syncRuhe();

  const OP = 'payments.change_method';
  const serverHat = (table, id, like) => Number(dbQ(SERVER_DB, `SELECT COUNT(*) AS n FROM sync_changelog WHERE table_name = ? AND record_id = ?${like ? ' AND data LIKE ?' : ''}`,
    like ? [table, id, like] : [table, id])[0]?.n || 0);
  const ap0 = saldo("account = 'ACCOUNTS_PAYABLE' AND counterparty_id = 'pm-sup'");

  // ── A PC2: Einkauf wie PUR-50, Bank → Cash ──
  if (szene('A')) {
    client = await lade(client, '/purchases/pm-pur');
    const c0 = await anzahl(client, OP);
    // Ohne Grund ist „Change method" gesperrt.
    await waitFor(client, '[data-change-method="pm-pur-pay"]', 40000);
    await maus(client, '[data-change-method="pm-pur-pay"]');
    await waitFor(client, '[data-change-method-form="pm-pur-pay"]', 10000);
    await waehle(client, '[data-change-method-form="pm-pur-pay"] [data-change-method-select]', 'cash');
    const gesperrt = await client.ev("return !!document.querySelector('[data-change-method-form=\"pm-pur-pay\"] [data-change-method-save]')?.disabled;");
    await mausText(client, 'Cancel');
    ok(gesperrt, 'A PC2 ohne Grund lässt sich nicht speichern');
    const r = await wegAendern(client, 'pm-pur-pay', 'cash', 'PUR-50 test: paid in cash, booked as bank');
    ok(r === 'OK', `A PC2 „Change method" Bank → Cash mit Grund (${r})`);
    await dateiBis(() => wert('SELECT method AS v FROM purchase_payments WHERE id = ?', ['pm-pur-pay']) === 'cash', 30000);
    ok(netto('BANK', 'PURCHASE_PAYMENT', 'pm-pur-pay', DAY) === 0 && netto('CASH', 'PURCHASE_PAYMENT', 'pm-pur-pay', DAY) === -1.075,
      `A Bank am 01.12. +1,075 Korrektur (netto 0), Cash am 01.12. −1,075 (${netto('BANK', 'PURCHASE_PAYMENT', 'pm-pur-pay', DAY)} / ${netto('CASH', 'PURCHASE_PAYMENT', 'pm-pur-pay', DAY)})`);
    ok(zahl("SELECT COUNT(*) AS n FROM ledger_entries WHERE source_module = 'PURCHASE_PAYMENT' AND source_id = 'pm-pur-pay' AND account = 'BANK' AND direction = 'DEBIT' AND substr(occurred_at,1,10) = ?", [DAY]) === 1,
      'A genau eine Bank-Gegenbuchung +1,075 am 01.12.');
    ok(S(tage('PURCHASE_PAYMENT', 'pm-pur-pay')) === S([DAY]), `A alle Buchungen am Originaltag (${S(tage('PURCHASE_PAYMENT', 'pm-pur-pay'))})`);
    const z = dbQ(BIZ_DB, 'SELECT id, amount, paid_at AS tag FROM purchase_payments WHERE purchase_id = ?', ['pm-pur']);
    ok(z.length === 1 && z[0].id === 'pm-pur-pay' && r3(z[0].amount) === 1.075 && z[0].tag === DAY
      && wert('SELECT purchase_number AS v FROM purchases WHERE id = ?', ['pm-pur']) === 'PUR-E2E-50', 'A Nummer, Zahlung, Betrag und Tag unverändert');
    ok(saldo("account = 'ACCOUNTS_PAYABLE' AND counterparty_id = 'pm-sup'") === ap0 && ausgeglichen(), 'A Lieferantenschuld unverändert, ausgeglichen');
    ok(zahl("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = 'pm-pur-pay' AND field_name = 'payment_method' AND new_value LIKE '%paid in cash%'") === 1
      && zahl("SELECT COUNT(*) AS n FROM purchase_edits WHERE purchase_id = 'pm-pur' AND kinds LIKE '%PAYMENT_METHOD%'") === 1, 'A Audit mit Grund + Bearbeitungsverlauf');
    ok((await anzahl(client, OP)) === c0 + 1 && (await treffer(client)).length === 0, 'A PC2 genau EIN payments.change_method, keine lokale Datenbank');
    await gehFrisch(client, '/tasks'); client = await lade(client, '/purchases/pm-pur');
    ok(await warteBis(client, "document.querySelector('[data-purchase-payment=\"pm-pur-pay\"]')?.innerText.includes('CASH')", 30000), 'A PC2 zeigt CASH');
  }

  // ── B PC2: Rechnung Karte → Cash; alter PC2 ohne Grund ⇒ Nein ──
  if (szene('B')) {
    client = await lade(client, '/invoices/pm-inv');
    await waitFor(client, SHELL, 30000);
    const rev = Number(wert('SELECT revision AS v FROM invoices WHERE id = ?', ['pm-inv']));
    const alt = await altPc2(client, 'invoices.update_payment', { invoiceId: 'pm-inv', paymentId: 'pm-inv-pay', expectedRevision: rev, method: 'cash' });
    ok(/PAYMENT_METHOD_REASON_REQUIRED/.test(alt) && wert('SELECT method AS v FROM payments WHERE id = ?', ['pm-inv-pay']) === 'card',
      `B alter PC2 (Weg ohne Grund) ⇒ klares Nein, nichts geändert (${String(alt).slice(0, 140)})`);
    const c0 = await anzahl(client, OP);
    if (!(await warteBis(client, "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Manage payments →')", 40000))) ok(false, 'B kein „Manage payments"');
    await mausText(client, 'Manage payments →');
    ok(!(await exists(client, '[data-manage-payment-method="pm-inv-pay"] select')), 'B keine Weg-Auswahl ohne Grund mehr in „Manage payments"');
    const r = await wegAendern(client, 'pm-inv-pay', 'cash', 'customer paid cash, card was keyed by mistake');
    ok(r === 'OK', `B PC2 „Change method" Karte → Cash (${r})`);
    await dateiBis(() => wert('SELECT method AS v FROM payments WHERE id = ?', ['pm-inv-pay']) === 'cash', 30000);
    ok(netto('CARD_CLEARING', 'PAYMENT', 'pm-inv-pay') === 0 && netto('CASH', 'PAYMENT', 'pm-inv-pay', DAY) === 250, 'B Clearing netto 0, Cash +250 am Zahltag');
    ok(wert('SELECT status AS v FROM expenses WHERE id = ?', ['pm-fee']) === 'CANCELLED' && netto('EXPENSES_OPERATING', 'EXPENSE', 'pm-fee') === 0
      && S(tage('EXPENSE', 'pm-fee')) === S([DAY]), 'B Kartengebühr am Originaltag zurückgenommen');
    ok(zahl("SELECT COUNT(*) AS n FROM expenses WHERE category = 'CardFees' AND related_entity_id = 'pm-inv' AND status != 'CANCELLED'") === 0, 'B keine neue Gebühr (Bar)');
    ok(saldo("account = 'ACCOUNTS_RECEIVABLE' AND counterparty_id = 'pm-kunde' AND source_module = 'PAYMENT'") === -250 && ausgeglichen(), 'B Forderung unverändert, ausgeglichen');
    ok((await anzahl(client, OP)) === c0 + 1, 'B PC2 genau EIN payments.change_method');
  }

  // ── C Primary: Ausgabe Bank → Cash ──
  if (szene('C')) {
    await gehFrisch(primary, '/expenses');
    await waitFor(primary, '[data-expense-row="pm-exp"]', 40000);
    await maus(primary, '[data-expense-row="pm-exp"]');
    await waitFor(primary, '[data-expense-payments]', 15000);
    const r = await wegAendern(primary, 'pm-exp-pay', 'cash', 'rent paid in cash');
    ok(r === 'OK', `C Primary „Change method" Ausgabe Bank → Cash (${r})`);
    await dateiBis(() => wert('SELECT method AS v FROM expense_payments WHERE id = ?', ['pm-exp-pay']) === 'cash', 30000);
    ok(netto('BANK', 'EXPENSE_PAYMENT', 'pm-exp-pay', DAY) === 0 && netto('CASH', 'EXPENSE_PAYMENT', 'pm-exp-pay', DAY) === -40
      && wert('SELECT payment_method AS v FROM expenses WHERE id = ?', ['pm-exp']) === 'cash', 'C Bank netto 0, Cash −40 am 01.12., Anzeige-Weg cash');
  }

  // ── D Primary: Reparatur Karte → Bank ──
  if (szene('D')) {
    await gehFrisch(primary, '/repairs/pm-rep');
    const r = await wegAendern(primary, 'pm-rep-pay', 'bank', 'customer paid by transfer');
    ok(r === 'OK', `D Primary „Change method" Reparatur Karte → Bank (${r})`);
    await dateiBis(() => wert('SELECT customer_paid_from AS v FROM repairs WHERE id = ?', ['pm-rep']) === 'bank', 30000);
    ok(netto('CARD_CLEARING', 'REPAIR_PAYMENT', 'pm-rep-pay') === 0 && netto('BANK', 'REPAIR_PAYMENT', 'pm-rep-pay', DAY) === 100
      && wert('SELECT status AS v FROM expenses WHERE id = ?', ['pm-rfee']) === 'CANCELLED' && ausgeglichen(), 'D Clearing 0, Bank +100 am 01.12., Gebühr zurück');
  }

  // ── E Primary: Anzahlung Bank → Benefit; PC2 sieht es ──
  if (szene('E')) {
    await gehFrisch(primary, '/orders/pm-ord');
    const r = await wegAendern(primary, 'pm-ord-pay', 'benefit', 'paid via benefit');
    ok(r === 'OK', `E Primary „Change method" Anzahlung Bank → Benefit (${r})`);
    await dateiBis(() => wert('SELECT method AS v FROM order_payments WHERE id = ?', ['pm-ord-pay']) === 'benefit', 30000);
    ok(netto('BANK', 'ORDER_PAYMENT', 'pm-ord-pay', DAY) === 0 && netto('BENEFIT', 'ORDER_PAYMENT', 'pm-ord-pay', DAY) === 50
      && saldo("account = 'CUSTOMER_DEPOSITS' AND source_module = 'ORDER_PAYMENT'") === -50, 'E Bank 0, Benefit +50 am 01.12., Anzahlung unverändert');
    client = await lade(client, '/orders/pm-ord');
    ok(await warteBis(client, "document.body.innerText.includes('benefit')", 30000), 'E PC2 sieht den neuen Weg');
  }

  // ── G PC2: Darlehensrückzahlung in Banking, Bank → Cash ──
  if (szene('G')) {
    client = await lade(client, '/banking');
    const c0 = await anzahl(client, OP);
    const r = await wegAendern(client, 'pm-dp', 'cash', 'repayment came in cash');
    ok(r === 'OK', `G PC2 Banking „Change method" Darlehensrückzahlung Bank → Cash (${r})`);
    await dateiBis(() => wert('SELECT source AS v FROM debt_payments WHERE id = ?', ['pm-dp']) === 'cash', 30000);
    ok(netto('BANK', 'LOAN_PAYMENT', 'pm-dp', DAY) === 0 && netto('CASH', 'LOAN_PAYMENT', 'pm-dp', DAY) === 100
      && S(tage('LOAN_PAYMENT', 'pm-dp')) === S([DAY]), 'G Bank netto 0, Cash +100 — alles am 01.12.');
    ok(netto('LOAN_RECEIVABLE', 'LOAN_PAYMENT', 'pm-dp') === -100 && r3(wert('SELECT amount AS v FROM debt_payments WHERE id = ?', ['pm-dp'])) === 100
      && String(wert('SELECT paid_at AS v FROM debt_payments WHERE id = ?', ['pm-dp'])).slice(0, 10) === DAY && ausgeglichen(), 'G Forderung, Betrag und Tag unverändert, ausgeglichen');
    ok(zahl("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = 'pm-dp' AND field_name = 'payment_method' AND new_value LIKE '%in cash%'") === 1, 'G Audit mit Grund');
    ok((await anzahl(client, OP)) === c0 + 1 && (await treffer(client)).length === 0, 'G PC2 genau EIN payments.change_method, keine lokale Datenbank');
  }

  // ── H Primary: Steuerzahlung in Analytics → Finance, Bank → Cash ──
  if (szene('H')) {
    await gehFrisch(primary, '/analytics');
    await warteBis(primary, "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='FINANCE')", 30000);
    await mausText(primary, 'FINANCE');
    const r = await wegAendern(primary, 'pm-tax', 'cash', 'VAT paid at the counter in cash');
    ok(r === 'OK', `H Primary „Change method" Steuerzahlung Bank → Cash (${r})`);
    await dateiBis(() => wert('SELECT source AS v FROM tax_payments WHERE id = ?', ['pm-tax']) === 'cash', 30000);
    ok(netto('BANK', 'TAX_PAYMENT', 'pm-tax', DAY) === 0 && netto('CASH', 'TAX_PAYMENT', 'pm-tax', DAY) === -20
      && netto('TAX_PAID', 'TAX_PAYMENT', 'pm-tax') === 20 && S(tage('TAX_PAYMENT', 'pm-tax')) === S([DAY]) && ausgeglichen(),
      'H Bank 0, Cash −20, Steuer bezahlt 20 — alles am 01.12., ausgeglichen');
  }

  // ── I Reparatur: gebuchte Zahlung — „Save" ändert den Weg nicht (Maske gesperrt, alter PC2 Nein) ──
  if (szene('I') && wert('SELECT customer_paid_from AS v FROM repairs WHERE id = ?', ['pm-rep']) === 'bank') {
    await gehFrisch(primary, '/repairs/pm-rep');
    await waitFor(primary, '[data-repair-edit-open]', 30000);
    await maus(primary, '[data-repair-edit-open]');
    await waitFor(primary, '[data-repair-paid-from="bank"]', 15000);
    const zu = await primary.ev(`const q = (o) => document.querySelector('[data-repair-paid-from="' + o + '"]');
      return JSON.stringify({ hinweis: !!document.querySelector('[data-repair-paid-from-locked]'), cash: !!q('cash')?.disabled, card: !!q('card')?.disabled, bank: !!q('bank')?.disabled, none: !!q('null')?.disabled });`);
    const z = JSON.parse(zu);
    ok(z.hinweis && z.cash && z.card && !z.bank && !z.none, `I Primary Maske: andere Wege gesperrt, Hinweis auf „Change method" (${zu})`);
    await mausText(primary, 'Cancel').catch(() => null);
    const l0 = zahl("SELECT COUNT(*) AS n FROM ledger_entries WHERE source_module = 'REPAIR_PAYMENT'");
    const revR = Number(wert('SELECT revision AS v FROM repairs WHERE id = ?', ['pm-rep']));
    const alt = await altPc2(client, 'repairs.update', { id: 'pm-rep', expectedRevision: revR, customerPaidFrom: 'cash' });
    ok(/REPAIR_PAYMENT_METHOD_VIA_CHANGE_METHOD/.test(alt) && wert('SELECT customer_paid_from AS v FROM repairs WHERE id = ?', ['pm-rep']) === 'bank'
      && zahl("SELECT COUNT(*) AS n FROM ledger_entries WHERE source_module = 'REPAIR_PAYMENT'") === l0,
      `I alter PC2 (Weg über „Save") ⇒ klares Nein, nichts gebucht (${String(alt).slice(0, 140)})`);
  }

  // ── J PC2: Einkaufsrückgabe-Erstattung in Banking, Bank → Cash ──
  if (szene('J')) {
    client = await lade(client, '/banking');
    const c0 = await anzahl(client, OP);
    const r = await wegAendern(client, 'pm-prt', 'cash', 'supplier refunded in cash');
    ok(r === 'OK', `J PC2 Banking „Change method" Einkaufsrückgabe Bank → Cash (${r})`);
    await dateiBis(() => wert('SELECT refund_method AS v FROM purchase_returns WHERE id = ?', ['pm-prt']) === 'cash', 30000);
    ok(netto('BANK', 'PURCHASE_RETURN', 'pm-prt') === 0 && netto('CASH', 'PURCHASE_RETURN', 'pm-prt', DAY) === 30 && netto('INVENTORY', 'PURCHASE_RETURN', 'pm-prt') === -30
      && S(tage('PURCHASE_RETURN', 'pm-prt')) === S([DAY]) && ausgeglichen(), 'J Bank 0, Cash +30 am 01.12., Lager unverändert');
    ok((await anzahl(client, OP)) === c0 + 1 && (await treffer(client)).length === 0, 'J PC2 genau EIN payments.change_method, keine lokale Datenbank');
  }

  // ── K Primary: Kommissionsauszahlung in Banking, Cash → Bank (nur der Weg) ──
  if (szene('K')) {
    await gehFrisch(primary, '/banking');
    const r = await wegAendern(primary, 'pm-cpo', 'bank', 'consignor was paid by bank transfer');
    ok(r === 'OK', `K Primary „Change method" Kommissionsauszahlung Cash → Bank (${r})`);
    await dateiBis(() => wert('SELECT payout_method AS v FROM consignments WHERE id = ?', ['pm-con']) === 'bank_transfer', 30000);
    ok(netto('CASH', 'CONSIGNMENT_PAYOUT', 'pm-cpo') === 0 && netto('BANK', 'CONSIGNMENT_PAYOUT', 'pm-cpo', DAY) === -340
      && netto('EXPENSES_OPERATING', 'CONSIGNMENT_PAYOUT', 'pm-cpo') === 340 && S(tage('CONSIGNMENT_PAYOUT', 'pm-cpo')) === S([DAY]) && ausgeglichen(), 'K Cash 0, Bank −340 am 01.12., Aufwand unverändert');
    ok(wert("SELECT status || '/' || payout_status || '/' || payout_amount AS v FROM consignments WHERE id = ?", ['pm-con']) === 'paid_out/paid/340.0', 'K Status und Betrag der Kommission unverändert');
  }

  // ── L Primary: Auftragsstorno-Erstattung in Banking, Bank → Benefit ──
  if (szene('L')) {
    await gehFrisch(primary, '/banking');
    const r = await wegAendern(primary, 'pm-ordc', 'benefit', 'refund went out via benefit');
    ok(r === 'OK', `L Primary „Change method" Auftragsstorno-Erstattung Bank → Benefit (${r})`);
    await dateiBis(() => netto('BENEFIT', 'ORDER_CANCEL', 'refund:pm-ordc', DAY) === -60, 30000);
    ok(netto('BANK', 'ORDER_CANCEL', 'refund:pm-ordc') === 0 && netto('CUSTOMER_DEPOSITS', 'ORDER_CANCEL', 'refund:pm-ordc') === 60
      && S(tage('ORDER_CANCEL', 'refund:pm-ordc')) === S([DAY]) && ausgeglichen(), 'L Bank 0, Benefit −60 am 01.12., Anzahlungskonto unverändert');
  }

  // ── M PC2: Verkaufsrückgabe-Erstattung in Banking, Bank → Cash ──
  if (szene('M')) {
    client = await lade(client, '/banking');
    const r = await wegAendern(client, 'pm-sr', 'cash', 'customer got the refund in cash');
    ok(r === 'OK', `M PC2 Banking „Change method" Verkaufsrückgabe Bank → Cash (${r})`);
    await dateiBis(() => wert('SELECT refund_method AS v FROM sales_returns WHERE id = ?', ['pm-sr']) === 'cash', 30000);
    ok(netto('BANK', 'CREDIT_NOTE', 'pm-cn') === 0 && netto('CASH', 'CREDIT_NOTE', 'pm-cn', DAY) === -25 && wert('SELECT refund_method AS v FROM credit_notes WHERE id = ?', ['pm-cn']) === 'cash'
      && S(tage('CREDIT_NOTE', 'pm-cn')) === S([DAY]) && ausgeglichen(), 'M Bank 0, Cash −25 am 01.12., Gutschrift trägt den Weg');
  }

  // ── N Altgold: alter PC2 ändert den Weg einer gebuchten Teilzahlung über „Save" ⇒ Nein ──
  if (szene('N')) {
    const l0 = zahl("SELECT COUNT(*) AS n FROM ledger_entries WHERE source_module = 'SCRAP_TRADE'");
    const alt = await altPc2(client, 'scrap_trades.update', { tradeId: 'pm-sgt', expectedVersion: 1, sellerName: 'V', buyerName: 'K', tradeDate: DAY,
      lines: [{ weightGrams: 10, karat: '21K', purchasePrice: 500, salePrice: 900 }], paymentsOut: [{ method: 'bank', amount: 500 }], paymentsIn: [{ method: 'cash', amount: 900 }] });
    ok(/SCRAP_PAYMENT_METHOD_VIA_CHANGE_METHOD/.test(alt) && wert('SELECT method AS v FROM scrap_trade_payments WHERE id = ?', ['pm-sgt-o']) === 'cash'
      && zahl("SELECT COUNT(*) AS n FROM ledger_entries WHERE source_module = 'SCRAP_TRADE'") === l0 && Number(wert('SELECT version AS v FROM scrap_trades WHERE id = ?', ['pm-sgt'])) === 1,
      `N alter PC2 Altgold-Weg über „Save" ⇒ klares Nein, nichts gebucht (${String(alt).slice(0, 140)})`);
  }

  // ── P v0.8.124 „Correct Transfer": PC2 Von korrigieren (Kasse → Benefit), Primary beide Konten (Bank → Kasse) ──
  if (szene('P')) {
    client = await lade(client, '/banking');
    const c0 = await anzahl(client, OP);
    const f = '[data-correct-transfer-form="pm-tf"]';
    const r = [];
    if (!(await warteBis(client, "document.querySelector('[data-correct-transfer=\"pm-tf\"]')", 40000))) r.push('KEIN-KNOPF');
    r.push(await maus(client, '[data-correct-transfer="pm-tf"]'));
    await waitFor(client, f, 10000);
    // Von = Nach ⇒ gesperrt mit Hinweis.
    r.push(await waehle(client, `${f} [data-correct-transfer-from]`, 'bank'));
    r.push(await tippe(client, `${f} [data-correct-transfer-reason]`, 'cash was benefit'));
    await sleep(200);
    const gleichGesperrt = await client.ev(`return !!document.querySelector('${f} [data-correct-transfer-save]')?.disabled && document.querySelector('${f}').innerText.includes('different accounts');`);
    r.push(await waehle(client, `${f} [data-correct-transfer-from]`, 'benefit'));
    await sleep(200);
    r.push(await maus(client, `${f} [data-correct-transfer-save]`));
    if (!(await warteBis(client, `!document.querySelector('${f}')`, 45000))) r.push('FORMULAR-BLEIBT');
    const schlecht = r.filter((x) => x !== 'OK');
    ok(gleichGesperrt, 'P PC2 Von = Nach: Speichern gesperrt mit Hinweis');
    ok(schlecht.length === 0, `P PC2 „Correct Transfer" Kasse → Benefit (${schlecht.join(',') || 'OK'})`);
    await dateiBis(() => wert('SELECT direction AS v FROM bank_transfers WHERE id = ?', ['pm-tf']) === 'BENEFIT_TO_BANK', 30000);
    ok(netto('CASH', 'BANK_TRANSFER', 'pm-tf') === 0 && netto('BENEFIT', 'BANK_TRANSFER', 'pm-tf', DAY) === -80 && netto('BANK', 'BANK_TRANSFER', 'pm-tf', DAY) === 80
      && S(tage('BANK_TRANSFER', 'pm-tf')) === S([DAY]) && ausgeglichen(), 'P Kasse 0, Benefit −80, Bank +80 — alles am 01.12., ausgeglichen');
    ok(r3(wert('SELECT amount AS v FROM bank_transfers WHERE id = ?', ['pm-tf'])) === 80 && wert('SELECT transfer_date AS v FROM bank_transfers WHERE id = ?', ['pm-tf']) === DAY
      && wert('SELECT notes AS v FROM bank_transfers WHERE id = ?', ['pm-tf']) === 'PM Einzahlung', 'P Betrag, Tag, Notiz und Kennung unverändert');
    ok(zahl("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = 'pm-tf' AND field_name = 'direction' AND new_value LIKE '%cash was benefit%'") === 1, 'P Audit mit Grund');
    ok((await anzahl(client, OP)) === c0 + 1 && (await treffer(client)).length === 0, 'P PC2 genau EIN payments.change_method, keine lokale Datenbank');
    // Primary: beide Konten zugleich.
    await gehFrisch(primary, '/banking');
    const q = [];
    if (!(await warteBis(primary, "document.querySelector('[data-correct-transfer=\"pm-tf\"]')", 40000))) q.push('KEIN-KNOPF');
    q.push(await maus(primary, '[data-correct-transfer="pm-tf"]'));
    await waitFor(primary, f, 10000);
    q.push(await waehle(primary, `${f} [data-correct-transfer-from]`, 'bank'));
    q.push(await waehle(primary, `${f} [data-correct-transfer-to]`, 'cash'));
    q.push(await tippe(primary, `${f} [data-correct-transfer-reason]`, 'was a withdrawal'));
    await sleep(200);
    q.push(await maus(primary, `${f} [data-correct-transfer-save]`));
    if (!(await warteBis(primary, `!document.querySelector('${f}')`, 45000))) q.push('FORMULAR-BLEIBT');
    const sq = q.filter((x) => x !== 'OK');
    ok(sq.length === 0, `P Primary „Correct Transfer" Bank → Kasse (${sq.join(',') || 'OK'})`);
    await dateiBis(() => wert('SELECT direction AS v FROM bank_transfers WHERE id = ?', ['pm-tf']) === 'BANK_TO_CASH', 30000);
    ok(netto('BENEFIT', 'BANK_TRANSFER', 'pm-tf') === 0 && netto('BANK', 'BANK_TRANSFER', 'pm-tf', DAY) === -80 && netto('CASH', 'BANK_TRANSFER', 'pm-tf', DAY) === 80
      && S(tage('BANK_TRANSFER', 'pm-tf')) === S([DAY]) && ausgeglichen(), 'P Benefit 0, Bank −80, Kasse +80 — beide Konten am 01.12.');
    ok(zahl("SELECT COUNT(*) AS n FROM ledger_entries e1 WHERE source_module = 'BANK_TRANSFER' AND source_id = 'pm-tf' AND reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)") === 2,
      'P genau zwei wirksame Zeilen (kein Geld doppelt)');
    await foto(primary, 'p-correct-transfer', '[data-banking-transfer="pm-tf"]');
  }

  // ── Q v0.8.124 PC2: Rückzahlung an den Lieferanten (stornierte Rückgabe) in Banking, Kasse → Bank ──
  if (szene('Q')) {
    client = await lade(client, '/banking');
    const c0 = await anzahl(client, OP);
    const apQ = saldo("account = 'ACCOUNTS_PAYABLE' AND counterparty_id = 'pm-sup'");
    const r = await wegAendern(client, 'pm-rpy', 'bank', 'repaid by bank transfer');
    ok(r === 'OK', `Q PC2 Banking „Change method" Rückzahlung Kasse → Bank (${r})`);
    await dateiBis(() => wert('SELECT refund_repaid_method AS v FROM purchase_returns WHERE id = ?', ['pm-prr']) === 'bank', 30000);
    ok(netto('CASH', 'PURCHASE_RETURN_REPAYMENT', 'pm-rpy') === 0 && netto('BANK', 'PURCHASE_RETURN_REPAYMENT', 'pm-rpy', DAY) === -45
      && netto('BANK', 'PURCHASE_RETURN', 'pm-prr') === 45 && wert('SELECT refund_method AS v FROM purchase_returns WHERE id = ?', ['pm-prr']) === 'bank'
      && S(tage('PURCHASE_RETURN_REPAYMENT', 'pm-rpy')) === S([DAY]) && ausgeglichen(), 'Q Kasse 0, Bank −45 am Tag der Rückzahlung; ursprüngliche Erstattung (Bank +45) unberührt');
    ok(saldo("account = 'ACCOUNTS_PAYABLE' AND counterparty_id = 'pm-sup'") === apQ, 'Q Lieferantenschuld unverändert');
    ok((await anzahl(client, OP)) === c0 + 1 && (await treffer(client)).length === 0, 'Q PC2 genau EIN payments.change_method, keine lokale Datenbank');
  }

  // ── R v0.8.124 Primary: „Cancel return" — Rückzahlungsweg wählbar, vorausgewählt der Erstattungsweg (nur ansehen, nicht speichern) ──
  if (szene('R')) {
    await gehFrisch(primary, '/purchases/pm-pur');
    const r = [];
    if (!(await warteBis(primary, "document.querySelector('[data-purchase-return-cancel=\"pm-prt\"]')", 40000))) r.push('KEIN-KNOPF');
    r.push(await maus(primary, '[data-purchase-return-cancel="pm-prt"]'));
    await waitFor(primary, '[data-purchase-return-cancel-kind="reversed"]', 10000);
    r.push(await maus(primary, '[data-purchase-return-cancel-kind="reversed"]'));
    await waitFor(primary, '[data-purchase-return-cancel-repaid]', 10000);
    const ohne = await primary.ev("return !document.querySelector('[data-purchase-return-cancel-method]');");
    r.push(await maus(primary, '[data-purchase-return-cancel-repaid]'));
    await waitFor(primary, '[data-purchase-return-cancel-method]', 10000);
    const weg = wert('SELECT refund_method AS v FROM purchase_returns WHERE id = ?', ['pm-prt']);
    const sel = JSON.parse(await primary.ev("const s = document.querySelector('[data-purchase-return-cancel-method]'); return JSON.stringify({ v: s.value, o: [...s.options].map((x) => x.value) });"));
    r.push(await waehle(primary, '[data-purchase-return-cancel-method]', 'benefit'));
    const gewaehlt = await primary.ev("return document.querySelector('[data-purchase-return-cancel-method]').value;");
    await foto(primary, 'r-cancel-return-method', '[data-purchase-return-cancel-method]');
    await mausText(primary, 'Close');
    const schlecht = r.filter((x) => x !== 'OK');
    ok(schlecht.length === 0 && ohne && sel.v === weg && S(sel.o) === S(['cash', 'bank', 'benefit']) && gewaehlt === 'benefit',
      `R Primary Weg erst nach „repaid", vorausgewählt der Erstattungsweg ${weg}, frei wählbar (${schlecht.join(',') || S(sel)})`);
    ok(wert('SELECT status AS v FROM purchase_returns WHERE id = ?', ['pm-prt']) === 'COMPLETED', 'R nichts gespeichert (nur angesehen)');
  }

  // ── F Sync: jede neue Buchung und jede geänderte Zeile liegt beim Sync-Server ──
  {
    await syncRuhe();
    const neu = dbQ(BIZ_DB, `SELECT id FROM ledger_entries WHERE created_at > ? AND source_id IN ('pm-pur-pay','pm-inv-pay','pm-fee','pm-exp-pay','pm-rep-pay','pm-rfee','pm-ord-pay','pm-dp','pm-tax','pm-prt','pm-cpo','refund:pm-ordc','pm-cn','pm-tf','pm-rpy')`, [SEED_AT]).map((x) => x.id);
    const fehlt = neu.filter((id) => serverHat('ledger_entries', id) === 0);
    ok(neu.length >= 20 && fehlt.length === 0, `F alle ${neu.length} neuen Buchungen (Gegen- und Neubuchungen) beim Sync-Server (fehlt: ${fehlt.length})`);
    ok(serverHat('purchase_payments', 'pm-pur-pay', '%cash%') > 0 && serverHat('payments', 'pm-inv-pay', '%cash%') > 0 && serverHat('expense_payments', 'pm-exp-pay', '%cash%') > 0
      && serverHat('repairs', 'pm-rep', '%bank%') > 0 && serverHat('order_payments', 'pm-ord-pay', '%benefit%') > 0 && serverHat('expenses', 'pm-fee', '%CANCELLED%') > 0
      && (!szene('G') || serverHat('debt_payments', 'pm-dp', '%cash%') > 0)
      && (!szene('J') || serverHat('purchase_returns', 'pm-prt', '%cash%') > 0) && (!szene('K') || serverHat('consignments', 'pm-con', '%bank_transfer%') > 0)
      && (!szene('M') || (serverHat('sales_returns', 'pm-sr', '%cash%') > 0 && serverHat('credit_notes', 'pm-cn', '%cash%') > 0))
      && (!szene('P') || serverHat('bank_transfers', 'pm-tf', '%BANK_TO_CASH%') > 0) && (!szene('Q') || serverHat('purchase_returns', 'pm-prr', '%bank%') > 0),
      'F geänderte Zahlungszeilen und stornierte Gebühr beim Sync-Server');
    ok(ausgeglichen(), 'F Hauptbuch ausgeglichen');
  }

} catch (e) {
  ok(false, 'ABBRUCH: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
} finally {
  clearTimeout(WACHHUND);
  try { client?.close(); } catch { /* zu */ }
  try { primary?.close(); } catch { /* zu */ }
  try { steuer?.close(); } catch { /* zu */ }
  aufraeumen();
}
console.log(`\npayment-method-change e2e: ${PASS} passed, ${FAIL} failed (${Math.round((Date.now() - T0) / 1000)} s)`);
if (FAIL) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log('PAYMENT_METHOD_CHANGE_E2E_PROVED');
process.exit(0);
