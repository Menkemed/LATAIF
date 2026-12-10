// ════════════════════════════════════════════════════════════════════════════
// v0.8.121 (Owner 03.12.2026) — Agent Sale „I collected from customer". Zwei-App-E2E (Primary + PC2), echte Maus/Tastatur.
// Gezielt, keine Regression des ganzen Agentenmoduls. Run: node test/e2e/agent-i-collected.e2e.mjs
//
//   A  PC2: Transfer an den Agenten (Our Price 130, Split 50 %), „Sold" 250 ohne Abzüge ⇒ Forderung 190 (wie bisher).
//      „Create Invoice" → „I collected from customer", Endkunde ⇒ EIN `transfers.convert_to_invoice` mit collection
//      CUSTOMER; Kundenrechnung 250 (Margin-VAT 10,909) an den Endkunden; Forderung am Agenten rückgebucht; Anteil 60
//      als Aufwand/Verbindlichkeit; Wareneinsatz 130 genau einmal. Pay agent share 25 (Cash) ⇒ offen 35; Reverse mit
//      Grund ⇒ offen 60. Je EIN `agents.share_movement`.
//   B  Primary: zweiter Transfer, „Sold" 250 MIT „Deduct VAT" ⇒ Abzug gespeichert; I collected ⇒ Anteil 54,545;
//      dritter Transfer „Sold" 200 (Agent collected, offen 165) ⇒ Verrechnung 20 gegen diese Forderung.
//   C  Primary: Regression Agent collected — vierter Transfer, „Sold" 250, Create Invoice wie bisher an den Agenten ⇒
//      Rechnung 190, kein Agentenanteil.
//   D  Agentenseite: Forderungen/Verbindlichkeiten getrennt, „Settlement Statement" vorhanden; PC2 sieht dieselben Zahlen.
//   E  PC2 (Finalisierung 03.12.): „New Transfer" mit Vormerkung „I collected" OHNE Abzüge; „Sold"; ein ALTER PC2 (Rumpf
//      wie v0.8.101, roh an den echten Primary) kann weder „Create Invoice" ohne Wahl noch eine Agentenabrechnung buchen —
//      nichts geändert; „Create Invoice" am PC2 ist mit „I collected" vorbelegt.
//   F  Primary: Vormerkung vor der Rechnung im Panel auf „Agent collected" geändert ⇒ der alte Rumpf rechnet wie bisher ab.
//   G  PC2: Rückforderung (Abzug nach voller Auszahlung) — Verrechnung mit offenem Anteil (offset_reclaim), Storno des
//      Paars, Rückzahlung per Bank.
//   H  Last Name optional: New Client, Edit Client (Nachname leeren) und Schnellanlage (+ New Client) — Primary und PC2.
//   I  v0.8.122: SALE DATE im „Sold", INVOICE DATE (vorbelegt Verkaufstag) im „Create Invoice", „Correct sale date" an der
//      Detailseite (Nummer bleibt, alles periodengerecht); PC2 ohne den Knopf, sieht den neuen Tag.
//
// PROZESS-ISOLATION (Gerüst aus transfer-multi-edit.e2e.mjs): gestartet nur über `spawnTracked`, beendet nur, was dieser
// Lauf gestartet hat oder was am EXAKTEN Test-Pfad läuft. Ports 3011/9223/9224, Datenordner com.lataif.app.e2e(.client).
// Die installierte Produktions-App, E:\LATAIF\Data und die Ports 3001/3443 werden nie berührt. Nur künstliche Testdaten.
// ════════════════════════════════════════════════════════════════════════════
import { steuerWaehlen } from './_e2e-tax-scheme.mjs';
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
const OWNER_PW = 'aic-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-aic', 'run-' + Date.now());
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
// Die Welt des Laufs (künstliche Testdaten): ein Agent (als Kunde angelegt), zwei Endkunden, vier eigene Stücke
// (Einstand 130, Margin) — wie der Referenzfall TRF-2026-00030 (Cost 130, Verkauf 250, Split 50/50).
// ══════════════════════════════════════════════════════════════════════════════
function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
    const now = new Date().toISOString();
    if (!db.prepare("SELECT id FROM categories WHERE id = 'cat-watch'").get()) {
      insert(db, 'categories', { id: 'cat-watch', branch_id, name: 'Watch', icon: 'Watch', color: '#000', attributes: '[]', scope_options: '[]', condition_options: '[]', active: 1, sort_order: 0, created_at: now, updated_at: now });
    }
    for (const [id, first, last] of [['aic-agent', 'Ali', 'Agent'], ['aic-kunde', 'Sara', 'Endkunde'], ['aic-kunde2', 'Huda', 'Endkunde'],
      ['aic-ln-p', 'Nora', 'Primaryname'], ['aic-ln-c', 'Noor', 'Clientname']]) {
      insert(db, 'customers', { id, branch_id, first_name: first, last_name: last, country: 'BH', language: 'en', vip_level: 'NONE', preferences: '[]', customer_type: 'PRIVATE', sales_stage: 'active', created_at: now, updated_at: now });
    }
    for (let i = 1; i <= 7; i++) {
      const id = 'aic-p' + i;
      insert(db, 'products', { id, branch_id, category_id: 'cat-watch', brand: 'Omega', name: 'AIC Piece ' + i, sku: 'AIC-P' + i, condition: 'Pre-Owned', scope_of_delivery: '[]', purchase_price: 130, purchase_currency: 'BHD', planned_sale_price: 250, stock_status: 'in_stock', tax_scheme: 'MARGIN', days_in_stock: 0, quantity: 1, images: '[]', attributes: '{}', source_type: 'OWN', created_at: now, updated_at: now });
      insert(db, 'stock_lots', { id: id + '-lot', branch_id, product_id: id, unit_cost: 130, qty_total: 1, qty_remaining: 1, status: 'ACTIVE', acquired_at: now, created_at: now });
    }
  } finally { db.close(); }
}
const SZENEN = (process.env.E2E_SZENEN || '').toUpperCase();
const szene = (k) => !SZENEN || SZENEN.includes(k);

const transferVon = (pid) => dbQ(BIZ_DB, `SELECT id, transfer_number AS nr, agent_price AS preis, settlement_model AS modell, excess_split_pct AS pct,
  status, revision, invoice_id AS inv, settlement_amount AS settle, settlement_paid_amount AS paid FROM agent_transfers WHERE product_id = ? AND status != 'cancelled'`, [pid])[0] || null;
const sammlung = (tid) => dbQ(BIZ_DB, 'SELECT mode, deduct_vat AS dv, deduct_card_fees AS dc, invoice_id AS inv, planned_mode AS plan FROM agent_transfer_collection WHERE transfer_id = ?', [tid])[0] || null;
const kunde = (where, params = []) => dbQ(BIZ_DB, `SELECT id, first_name AS vor, last_name AS nach FROM customers WHERE ${where}`, params)[0] || null;
/** Ein ALTER PC2 (v0.8.101): derselbe Weg (POST /api/command, Anmeldung des PC2), aber der Rumpf ohne die neuen Felder. */
const altPc2 = (c, op, payload) => c.ev(`const r = await window.__ofetch(window.__cmdUrl, { method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: window.__auth },
  body: JSON.stringify({ op: ${S(op)}, commandId: crypto.randomUUID(), payload: ${S(payload)} }) });
  return r.status + ' ' + (await r.text());`);
const bewegungen = (tid) => dbQ(BIZ_DB, 'SELECT id, kind, amount, method, target_transfer_id AS ziel, reversed_at AS rev FROM agent_share_movements WHERE transfer_id = ? ORDER BY created_at', [tid]);
const anteil = (tid) => r3(bewegungen(tid).filter((m) => m.kind === 'SHARE').reduce((s, m) => s + Number(m.amount), 0));
const offen = (tid) => {
  const b = bewegungen(tid).filter((m) => !m.rev);
  const sum = (k) => b.filter((m) => m.kind === k).reduce((s, m) => s + Number(m.amount), 0);
  return r3(sum('SHARE') - sum('PAYMENT') - sum('OFFSET') + sum('REPAYMENT'));
};
const rechnung = (id) => dbQ(BIZ_DB, 'SELECT id, customer_id AS kunde, gross_amount AS brutto, vat_amount AS vat, status FROM invoices WHERE id = ?', [id])[0] || null;
const saldo = (where, params = []) => r3(dbQ(BIZ_DB, `SELECT COALESCE(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END), 0) AS s FROM ledger_entries WHERE ${where}`, params)[0]?.s);
const forderung = (tid) => saldo("source_module = 'AGENT_TRANSFER_SOLD' AND source_id = ? AND account = 'ACCOUNTS_RECEIVABLE'", [tid]);
const provision = () => saldo("account = 'AGENT_COMMISSION'");
const wareneinsatz = () => saldo("account = 'COGS'");
const ausgeglichen = () => saldo('1 = 1') === 0;

const markiereFeld = (c, label) => c.ev(`document.querySelectorAll('[data-e2e-feld]').forEach(x=>x.removeAttribute('data-e2e-feld'));
  const l=[...document.querySelectorAll('label')].filter(x=>x.textContent.trim().replace(/\\*$/,'').trim()===${S(label)}).pop();
  if(!l) return false; const e=l.parentElement.querySelector('input,textarea'); if(!e) return false; e.setAttribute('data-e2e-feld','1'); return true;`);
const zeileKnopf = (c, nr, was) => c.ev(`document.querySelectorAll('[data-e2e-zeile]').forEach(x=>x.removeAttribute('data-e2e-zeile'));
  const row=[...document.querySelectorAll('div')].find(d=>d.style&&d.style.gridTemplateColumns&&d.style.cursor==='pointer'&&d.textContent.includes(${S(nr)}));
  if(!row) return 'KEINE-ZEILE:'+${S(nr)}; const el=row.querySelector('[data-transfer-'+${S(was)}+']'); if(!el) return 'KEIN-ELEMENT:'+${S(was)};
  el.setAttribute('data-e2e-zeile','1'); return 'OK';`);

/** „New Transfer": Agent wählen, EIN Artikel, Split mit Anteil, Preis per Tastatur. */
async function neueUebergabe(c, kunde, id, preis, pct, plan) {
  const r = [];
  if (!(await warteBis(c, "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='New Transfer')", 40000))) return 'KEIN-KNOPF';
  r.push(await mausText(c, 'New Transfer'));
  if (!(await warteBis(c, "document.querySelector('[data-create-transfer]')", 15000))) return 'KEINE-MASKE';
  r.push(await maus(c, '[data-ss-trigger="Search clients..."]')); await sleep(400);
  r.push(await maus(c, `[data-ss-option="${kunde}"]`)); await sleep(300);
  if (!(await warteBis(c, `document.querySelector('[data-transfer-product="${id}"]')`, 15000))) return 'KEIN-STUECK:' + id;
  r.push(await maus(c, `[data-transfer-product="${id}"]`)); await sleep(250);
  r.push(await mausText(c, 'Our Price + Split')); await sleep(300);
  r.push((await markiereFeld(c, "SHOP'S SHARE OF EXCESS (%)")) ? 'OK' : 'KEIN-ANTEIL');
  r.push(await tippe(c, '[data-e2e-feld]', pct));
  r.push(await tippe(c, `[data-transfer-item-price="${id}"]`, preis));
  if (plan) { r.push(await maus(c, `[data-collection-plan="${plan}"]`)); await sleep(200); }
  await sleep(300);
  r.push(await maus(c, '[data-create-transfer]'));
  if (!(await warteBis(c, "!document.querySelector('[data-create-transfer]')", 45000))) r.push('MASKE-BLEIBT');
  const schlecht = r.filter((x) => x !== 'OK');
  return schlecht.length ? 'FELD:' + schlecht.join(',') : 'OK';
}
async function zurListe(c, nr) {
  if (!(await warteBis(c, "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Transfers')", 40000))) return 'KEIN-REITER';
  const r = await mausText(c, 'Transfers');
  if (r !== 'OK') return r;
  return (await warteBis(c, `document.body.innerText.includes(${S(nr)})`, 30000)) ? 'OK' : 'KEINE-ZEILE:' + nr;
}
/** „Sold" in der Listenzeile: Preis per Tastatur, auf Wunsch „Deduct VAT" ankreuzen, bestätigen. */
async function verkaufen(c, nr, preis, deductVat) {
  const l = await zurListe(c, nr);
  if (l !== 'OK') return l;
  const z = await zeileKnopf(c, nr, 'sold');
  if (z !== 'OK') return z;
  const m = await maus(c, '[data-e2e-zeile]');
  if (m !== 'OK') return 'SOLD:' + m;
  if (!(await warteBis(c, "document.querySelector('[data-transfer-sold-confirm]')", 15000))) return 'KEIN-FENSTER';
  if (!(await exists(c, '[data-deduct-vat]')) || !(await exists(c, '[data-deduct-card-fees]'))) return 'KEINE-ABZUEGE';
  const vorbelegt = await c.ev("return document.querySelector('[data-deduct-vat]').checked || document.querySelector('[data-deduct-card-fees]').checked;");
  if (vorbelegt) return 'ABZUG-VORBELEGT';
  const p = (await markiereFeld(c, 'ACTUAL SALE PRICE (BHD)')) ? await tippe(c, '[data-e2e-feld]', preis) : 'KEIN-FELD';
  if (p !== 'OK') return 'PREIS:' + p;
  if (deductVat) { const d = await maus(c, '[data-deduct-vat]'); if (d !== 'OK') return 'ABZUG:' + d; }
  const k = await maus(c, '[data-transfer-sold-confirm]');
  return k === 'OK' ? 'OK' : 'CONFIRM:' + k;
}
/** „Create Invoice" in der Listenzeile; `endkunde` ⇒ „I collected from customer", sonst wie bisher an den Agenten. */
async function rechnungAnlegen(c, nr, endkunde, fotoName) {
  const l = await zurListe(c, nr);
  if (l !== 'OK') return l;
  const z = await zeileKnopf(c, nr, 'convert');
  if (z !== 'OK') return z;
  const m = await maus(c, '[data-e2e-zeile]');
  if (m !== 'OK') return 'CONVERT:' + m;
  if (!(await warteBis(c, "document.querySelector('[data-transfer-convert-confirm]') && document.querySelector('[data-collection=\"CUSTOMER\"]')", 15000))) return 'KEIN-FENSTER';
  await sleep(300);
  letzteVorwahl = await exists(c, '[data-i-collected-summary]');
  if (endkunde) {
    const w = await maus(c, '[data-collection="CUSTOMER"]'); if (w !== 'OK') return 'WAHL:' + w;
    if (!(await warteBis(c, "document.querySelector('[data-i-collected-summary]')", 8000))) return 'KEINE-UEBERSICHT';
    const t = await maus(c, '[data-ss-trigger="Search customers…"]'); if (t !== 'OK') return 'SUCHE:' + t;
    await sleep(400);
    const o = await maus(c, `[data-ss-option="${endkunde}"]`); if (o !== 'OK') return 'KUNDE:' + o;
    await sleep(300);
  }
  if (fotoName) await foto(c, fotoName);
  const k = (await steuerWaehlen(c, BIZ_DB), await maus(c, '[data-transfer-convert-confirm]'));
  return k === 'OK' ? 'OK' : 'CONFIRM:' + k;
}
/** Im Panel des Transfers: Pay / Offset mit Betrag per Tastatur. */
async function anteilBuchen(c, art, betrag) {
  const knopf = art === 'pay' ? '[data-agent-share-pay]' : '[data-agent-share-offset]';
  if (!(await warteBis(c, `document.querySelector(${S(knopf)})`, 30000))) return 'KEIN-KNOPF:' + art;
  const a = await maus(c, knopf); if (a !== 'OK') return 'OEFFNEN:' + a;
  if (!(await warteBis(c, "document.querySelector('[data-agent-share-amount]')", 8000))) return 'KEINE-MASKE';
  const t = await tippe(c, '[data-agent-share-amount]', betrag); if (t !== 'OK') return 'BETRAG:' + t;
  const k = await maus(c, '[data-agent-share-confirm]');
  if (k !== 'OK') return 'CONFIRM:' + k;
  return (await warteBis(c, "!document.querySelector('[data-agent-share-form]')", 20000)) ? 'OK' : 'MASKE-BLEIBT';
}
let letzteVorwahl = null;
/** Panel-Formular (pay/repay/offset_reclaim): öffnen, Ziel/Methode wählen, Betrag per Tastatur, bestätigen. */
async function panelBuchen(c, knopf, { ziel, methode, betrag } = {}) {
  if (!(await warteBis(c, `document.querySelector(${S(knopf)})`, 30000))) return 'KEIN-KNOPF:' + knopf;
  const a = await maus(c, knopf); if (a !== 'OK') return 'OEFFNEN:' + a;
  if (!(await warteBis(c, "document.querySelector('[data-agent-share-amount]')", 8000))) return 'KEINE-MASKE';
  if (ziel) { const z = await waehle(c, '[data-agent-share-target]', ziel); if (z !== 'OK') return 'ZIEL:' + z; }
  if (methode) { const m = await waehle(c, '[data-agent-share-method]', methode); if (m !== 'OK') return 'METHODE:' + m; }
  if (betrag !== undefined) { const t = await tippe(c, '[data-agent-share-amount]', betrag); if (t !== 'OK') return 'BETRAG:' + t; }
  const k = await maus(c, '[data-agent-share-confirm]');
  if (k !== 'OK') return 'CONFIRM:' + k;
  return (await warteBis(c, "!document.querySelector('[data-agent-share-form]')", 20000)) ? 'OK' : 'MASKE-BLEIBT';
}
/** Die NEUESTE Auszahlung/Verrechnung im Verlauf stornieren (mit Grund). */
async function letzteStornieren(c, grund) {
  const da = await c.ev(`document.querySelectorAll('[data-e2e-storno]').forEach(x=>x.removeAttribute('data-e2e-storno'));
    const b=[...document.querySelectorAll('[data-agent-share-reverse]')].pop(); if(!b) return false; b.setAttribute('data-e2e-storno','1'); return true;`);
  if (!da) return 'KEIN-STORNO';
  const r = [await maus(c, '[data-e2e-storno]')];
  if (!(await warteBis(c, "document.querySelector('[data-agent-share-reverse-reason]')", 8000))) return 'KEIN-GRUND';
  r.push(await tippe(c, '[data-agent-share-reverse-reason]', grund));
  r.push(await maus(c, '[data-agent-share-reverse-confirm]'));
  return r.every((x) => x === 'OK') ? 'OK' : r.join(',');
}
/** Ein Feld per Beschriftung füllen (Tastatur). */
async function feld(c, label, wert) {
  if (!(await markiereFeld(c, label))) return 'KEIN-FELD:' + label;
  return tippe(c, '[data-e2e-feld]', wert);
}
const figuren = (c) => c.ev("return (document.querySelector('[data-agent-share-figures]')?.innerText || '').replace(/\\s+/g, ' ');");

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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'AIC Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'AIC Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'AIC Admin');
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

  // ── A PC2: Referenzfall 130 / 250 / 50 % — I collected from customer ──
  let a1 = null;
  if (szene('A')) {
    client = await lade(client, '/agents');
    const n = await neueUebergabe(client, 'aic-agent', 'aic-p1', '130', '50');
    ok(n === 'OK', `A PC2 „New Transfer" an den Agenten: Our Price 130, Split 50 % (${n})`);
    await dateiBis(() => transferVon('aic-p1'));
    a1 = transferVon('aic-p1');
    ok(a1 && Number(a1.preis) === 130 && a1.modell === 'split' && Number(a1.pct) === 50 && a1.status === 'transferred' && !sammlung(a1.id),
      `A Transfer angelegt, ohne Abzüge keine Abrechnungszeile (${S(a1)})`);
    const v = await verkaufen(client, a1.nr, '250', false);
    ok(v === 'OK', `A PC2 „Sold" 250, Abzüge sichtbar und nicht vorbelegt (${v})`);
    await dateiBis(() => transferVon('aic-p1')?.status === 'sold');
    ok(forderung(a1.id) === 190, `A wie bisher: Forderung am Agenten 190 (= 130 + 50 % von 120) (${forderung(a1.id)})`);
    const vorC = (await kommandos(client)).filter((x) => x.op === 'transfers.convert_to_invoice').length;
    const r = await rechnungAnlegen(client, a1.nr, 'aic-kunde', 'aic-a-pc2-convert');
    ok(r === 'OK', `A PC2 „Create Invoice" → „I collected from customer", Endkunde gewählt (${r})`);
    await dateiBis(() => !!transferVon('aic-p1')?.inv, 45000);
    a1 = transferVon('aic-p1');
    const cc = (await kommandos(client)).filter((x) => x.op === 'transfers.convert_to_invoice');
    const pl = cc.at(-1)?.payload || {};
    ok(cc.length === vorC + 1 && pl.collection === 'CUSTOMER' && pl.customerId === 'aic-kunde' && pl.deductVat === false && pl.deductCardFees === false,
      `A EIN Fernauftrag mit collection CUSTOMER und Endkunde (${S(pl)})`);
    const inv = rechnung(a1.inv);
    ok(inv && inv.kunde === 'aic-kunde' && r3(inv.brutto) === 250 && nah(inv.vat, 10.909),
      `A Kundenrechnung an den Endkunden über 250, Margin-VAT 10,909 (${S(inv)})`);
    ok(sammlung(a1.id)?.mode === 'CUSTOMER' && sammlung(a1.id)?.inv === a1.inv, `A Abrechnungsart CUSTOMER an der Rechnung (${S(sammlung(a1.id))})`);
    ok(forderung(a1.id) === 0, `A die Verkaufsforderung am Agenten ist rückgebucht (${forderung(a1.id)})`);
    ok(anteil(a1.id) === 60 && provision() === 60 && offen(a1.id) === 60, `A Agentenanteil 60 als Aufwand und Verbindlichkeit (${anteil(a1.id)} / ${provision()} / offen ${offen(a1.id)})`);
    ok(wareneinsatz() === 130, `A Wareneinsatz 130 genau einmal (${wareneinsatz()})`);
    ok(ausgeglichen(), 'A das Hauptbuch ist ausgeglichen');

    // Pay agent share 25 (Cash) am PC2, dann Reverse mit Grund.
    client = await lade(client, '/transfers/' + a1.id);
    await waitFor(client, '[data-agent-share-figures]', 40000);
    const f0 = await figuren(client);
    ok(/Agent share \(50%\)\s*60\.000/.test(f0) && /Outstanding \(we owe the agent\)\s*60\.000/.test(f0), `A Panel am PC2: Anteil 60, offen 60 (${f0.slice(0, 200)})`);
    const vorM = (await kommandos(client)).filter((x) => x.op === 'agents.share_movement').length;
    const p = await anteilBuchen(client, 'pay', '25');
    ok(p === 'OK', `A PC2 „Pay agent share" 25 per Tastatur (${p})`);
    await dateiBis(() => offen(a1.id) === 35);
    const pay = bewegungen(a1.id).find((m) => m.kind === 'PAYMENT');
    const cm = (await kommandos(client)).filter((x) => x.op === 'agents.share_movement');
    ok(cm.length === vorM + 1 && cm.at(-1)?.payload?.action === 'pay' && Number(cm.at(-1)?.payload?.amount) === 25 && cm.at(-1)?.payload?.method === 'cash'
      && pay && Number(pay.amount) === 25 && pay.method === 'cash' && offen(a1.id) === 35,
      `A EIN agents.share_movement (pay 25 cash) ⇒ offen 35 (${S(cm.at(-1)?.payload)})`);
    ok(saldo("source_module = 'AGENT_SHARE' AND account = 'CASH'") === -25 && ausgeglichen(), 'A Kasse −25, Hauptbuch ausgeglichen');
    ok(await warteBis(client, "/Outstanding \\(we owe the agent\\)\\s*35\\.000/.test(document.querySelector('[data-agent-share-figures]')?.innerText || '')", 20000),
      'A das Panel zeigt offen 35');
    const rv = [await maus(client, '[data-agent-share-reverse]')];
    if (rv[0] === 'OK') {
      await waitFor(client, '[data-agent-share-reverse-reason]', 8000);
      rv.push(await tippe(client, '[data-agent-share-reverse-reason]', 'paid twice by mistake'));
      rv.push(await maus(client, '[data-agent-share-reverse-confirm]'));
    }
    ok(rv.every((x) => x === 'OK'), `A PC2 „Reverse" mit Grund (${rv.join(',')})`);
    await dateiBis(() => offen(a1.id) === 60);
    const pr = dbQ(BIZ_DB, 'SELECT reversed_at AS r, reverse_reason AS g FROM agent_share_movements WHERE id = ?', [pay?.id])[0] || {};
    ok(!!pr.r && pr.g === 'paid twice by mistake' && offen(a1.id) === 60 && saldo("source_module = 'AGENT_SHARE' AND account = 'CASH'") === 0 && ausgeglichen(),
      `A Auszahlung storniert: offen wieder 60, Kasse 0 (${S(pr)})`);
    ok((await kommandos(client)).filter((x) => x.op === 'agents.share_movement').length === vorM + 2, 'A genau zwei agents.share_movement vom PC2');
  }

  // ── B Primary: Deduct VAT beim Verkauf, Verrechnung gegen eine offene Agent-collected-Forderung ──
  let b2 = null, b3 = null;
  if (szene('B')) {
    await syncRuhe();
    await gehFrisch(primary, '/agents');
    ok(await neueUebergabe(primary, 'aic-agent', 'aic-p2', '130', '50') === 'OK', 'B Primary „New Transfer" aic-p2 (130, Split 50 %)');
    await dateiBis(() => transferVon('aic-p2'));
    await gehFrisch(primary, '/agents');
    ok(await neueUebergabe(primary, 'aic-agent', 'aic-p3', '130', '50') === 'OK', 'B Primary „New Transfer" aic-p3 (130, Split 50 %)');
    await dateiBis(() => transferVon('aic-p3'));
    b2 = transferVon('aic-p2'); b3 = transferVon('aic-p3');
    const v2 = await verkaufen(primary, b2.nr, '250', true);
    ok(v2 === 'OK', `B „Sold" 250 mit „Deduct VAT" (${v2})`);
    await dateiBis(() => transferVon('aic-p2')?.status === 'sold' && sammlung(b2.id));
    ok(S(sammlung(b2.id) && [sammlung(b2.id).mode, sammlung(b2.id).dv, sammlung(b2.id).dc]) === S(['AGENT', 1, 0]) && forderung(b2.id) === 190,
      `B Abzug beim Verkauf gespeichert, Agent-collected-Forderung unverändert 190 (${S(sammlung(b2.id))}, ${forderung(b2.id)})`);
    const v3 = await verkaufen(primary, b3.nr, '200', false);
    ok(v3 === 'OK', `B „Sold" aic-p3 für 200 (bleibt Agent collected, offen 165) (${v3})`);
    await dateiBis(() => transferVon('aic-p3')?.status === 'sold');
    ok(forderung(b3.id) === 165, `B Forderung aic-p3 165 (${forderung(b3.id)})`);
    const r = await rechnungAnlegen(primary, b2.nr, 'aic-kunde2');
    ok(r === 'OK', `B Primary „I collected from customer" für aic-p2 (${r})`);
    await dateiBis(() => !!transferVon('aic-p2')?.inv, 45000);
    b2 = transferVon('aic-p2');
    const inv = rechnung(b2.inv);
    ok(inv && inv.kunde === 'aic-kunde2' && r3(inv.brutto) === 250 && nah(anteil(b2.id), 54.545) && forderung(b2.id) === 0,
      `B Rechnung 250 an den Endkunden; Anteil nach VAT-Abzug 54,545 (= 50 % von 250 − 130 − 10,909) (${anteil(b2.id)})`);
    await gehFrisch(primary, '/transfers/' + b2.id);
    await waitFor(primary, '[data-agent-share-figures]', 30000);
    const f = await figuren(primary);
    ok(/VAT deducted\s*10\.909/.test(f), `B Panel zeigt den VAT-Abzug (${f.slice(0, 220)})`);
    const o = await anteilBuchen(primary, 'offset', '20');
    ok(o === 'OK', `B „Offset against agent receivable" 20 gegen ${b3.nr} (${o})`);
    await dateiBis(() => bewegungen(b2.id).some((m) => m.kind === 'OFFSET'));
    const off = bewegungen(b2.id).find((m) => m.kind === 'OFFSET');
    b3 = transferVon('aic-p3');
    ok(off && Number(off.amount) === 20 && off.ziel === b3.id && nah(offen(b2.id), 34.545) && r3(b3.paid) === 20 && ausgeglichen(),
      `B verrechnet: Ziel ${b3.nr}, offen 34,545, dort 20 beglichen (${S(off)}, paid ${b3.paid})`);
  }

  // ── C Primary: Regression Agent collected — Create Invoice wie bisher ──
  if (szene('C')) {
    await gehFrisch(primary, '/agents');
    ok(await neueUebergabe(primary, 'aic-agent', 'aic-p4', '130', '50') === 'OK', 'C Primary „New Transfer" aic-p4');
    await dateiBis(() => transferVon('aic-p4'));
    let c4 = transferVon('aic-p4');
    ok(await verkaufen(primary, c4.nr, '250', false) === 'OK', 'C „Sold" 250 ohne Abzüge');
    await dateiBis(() => transferVon('aic-p4')?.status === 'sold');
    const komm = provision();
    const r = await rechnungAnlegen(primary, c4.nr, null);
    ok(r === 'OK', `C „Create Invoice" Agent collected (Standard) (${r})`);
    await dateiBis(() => !!transferVon('aic-p4')?.inv, 45000);
    c4 = transferVon('aic-p4');
    const inv = rechnung(c4.inv);
    ok(inv && inv.kunde === 'aic-agent' && r3(inv.brutto) === 190 && bewegungen(c4.id).length === 0 && !sammlung(c4.id) && provision() === komm,
      `C wie bisher: Rechnung 190 an den Agenten, kein Agentenanteil, keine Provision (${S(inv)})`);
    ok(ausgeglichen(), 'C das Hauptbuch ist ausgeglichen');
  }

  // ── D Agentenseite + PC2-Parität ──
  if (szene('D') && a1) {
    const agentId = dbQ(BIZ_DB, 'SELECT agent_id AS a FROM agent_transfers WHERE id = ?', [a1.id])[0]?.a;
    await gehFrisch(primary, '/agents/' + agentId);
    await waitFor(primary, '[data-agent-share-summary]', 30000);
    ok(await exists(primary, '[data-agent-statement-print]'), 'D „Settlement Statement" auf der Agentenseite');
    const payP = String(await primary.ev("return document.querySelector('[data-agent-share-payable]')?.innerText || '';"));
    const soll = r3(offen(a1.id) + (b2 ? offen(b2.id) : 0));
    ok(payP.replace(/[^0-9.]/g, '') === soll.toFixed(3), `D Primary: wir schulden dem Agenten ${soll.toFixed(3)} (${payP})`);
    const zeile = String(await primary.ev(`const row=[...document.querySelectorAll('div')].find(d=>d.style&&d.style.gridTemplateColumns&&d.style.cursor==='pointer'&&d.textContent.includes(${S(a1.nr)}));
      return row ? (row.querySelector('[data-transfer-i-collected]') ? 'IC:' : 'NO-IC:') + (row.querySelector('[data-transfer-row-outstanding]')?.innerText || '') : 'KEINE-ZEILE';`));
    ok(zeile === 'IC:' + offen(a1.id).toFixed(3), `D Agentenzeile ${a1.nr}: „I collected", offen = Agentenanteil statt Rechnungsbetrag (${zeile})`);
    // v0.8.124 — KPIs aus EINER Berechnung (agentOverview): Agent Payable = offene Anteile („I collected"), nie die Kundenrechnung.
    const kpis = (c) => c.ev("return JSON.stringify(['given','sold','receivable','payable'].map((k) => (document.querySelector('[data-agent-kpi-' + k + ']')?.innerText || '').replace(/[^0-9.\\-]/g, '')));");
    const kP = JSON.parse(await kpis(primary));
    ok(kP.every((x) => x !== '') && Number(kP[3]).toFixed(3) === soll.toFixed(3), `D Primary KPI Agent Payable = offene Anteile ${soll.toFixed(3)} (${S(kP)})`);
    await foto(primary, 'aic-d-primary-agent', '[data-agent-share-summary]');
    await syncRuhe();
    client = await lade(client, '/agents/' + agentId);
    await waitFor(client, '[data-agent-share-summary]', 40000);
    const payC = String(await client.ev("return document.querySelector('[data-agent-share-payable]')?.innerText || '';"));
    ok(payC === payP && await exists(client, '[data-agent-statement-print]'), `D PC2 zeigt dieselbe Verbindlichkeit (${payC}) und den Statement-Knopf`);
    const kC = JSON.parse(await kpis(client));
    ok(S(kC) === S(kP), `D PC2 dieselben KPIs Given/Sold/Receivable/Payable (${S(kC)} = ${S(kP)})`);
    if (b2) {
      client = await lade(client, '/transfers/' + b2.id);
      await waitFor(client, '[data-agent-share-figures]', 40000);
      const f = await figuren(client);
      ok(/VAT deducted\s*10\.909/.test(f) && /Offset against agent receivable\s*20\.000/.test(f), `D PC2 liest Abzug und Verrechnung am Primary (${f.slice(0, 220)})`);
    }
    ok(S(await treffer(client)) === '[]', 'PC2 griff nie nach einer lokalen Datenbank');
  }

  // ── E PC2: Vormerkung „I collected" ohne Abzüge; alter PC2 geschützt; Create Invoice vorbelegt ──
  let e5 = null;
  if (szene('E')) {
    await syncRuhe();
    client = await lade(client, '/agents');
    const n = await neueUebergabe(client, 'aic-agent', 'aic-p5', '130', '50', 'CUSTOMER');
    ok(n === 'OK', `E PC2 „New Transfer" mit Vormerkung „I collected from customer", ohne Abzüge (${n})`);
    await dateiBis(() => transferVon('aic-p5') && sammlung(transferVon('aic-p5').id));
    e5 = transferVon('aic-p5');
    const cr = (await kommandos(client)).filter((x) => x.op === 'transfers.create').at(-1)?.payload || {};
    const sm = sammlung(e5.id) || {};
    ok(cr.collectionPlan === 'CUSTOMER' && cr.deductVat === undefined && cr.deductCardFees === undefined
      && sm.plan === 'CUSTOMER' && sm.dv === 0 && sm.dc === 0 && sm.mode === 'AGENT',
      `E Vormerkung gespeichert, unabhängig von den Abzügen (${S(cr)} → ${S(sm)})`);
    const v = await verkaufen(client, e5.nr, '250', false);
    ok(v === 'OK', `E PC2 „Sold" 250 (${v})`);
    await dateiBis(() => transferVon('aic-p5')?.status === 'sold');
    e5 = transferVon('aic-p5');
    const ms = (await kommandos(client)).filter((x) => x.op === 'transfers.mark_sold').at(-1)?.payload || {};
    ok(ms.collectionPlan === 'CUSTOMER' && sammlung(e5.id)?.plan === 'CUSTOMER' && forderung(e5.id) === 190,
      `E Verkauf behält die Vormerkung, Forderung wie bisher 190 (${S(ms)})`);
    // Ein ALTER PC2 — derselbe Primary, Rumpf ohne die neuen Felder.
    const stand = () => S([zahl('SELECT COUNT(*) AS n FROM invoices'), forderung(e5.id), transferVon('aic-p5')?.paid, transferVon('aic-p5')?.revision,
      zahl('SELECT COUNT(*) AS n FROM ledger_entries')]);
    const vor = stand();
    const r1 = String(await altPc2(client, 'transfers.convert_to_invoice', { transferId: e5.id, customerId: 'aic-agent', expectedRevision: Number(e5.revision) }));
    const r2 = String(await altPc2(client, 'transfers.mark_settled', { transferId: e5.id, amount: 190, method: 'cash', expectedRevision: Number(e5.revision) }));
    const r3x = String(await altPc2(client, 'transfers.convert_many_to_invoice', { transfers: [{ id: e5.id, expectedRevision: Number(e5.revision) }], customerId: 'aic-agent' }));
    ok(/TRANSFER_COLLECTION_CHOICE_REQUIRED/.test(r1) && /TRANSFER_COLLECTION_CHOICE_REQUIRED/.test(r3x),
      `E alter PC2: „Create Invoice"/Sammelrechnung ohne Wahl am Primary abgewiesen (${r1.slice(0, 120)})`);
    ok(/I_COLLECTED_PLANNED/.test(r2), `E alter PC2: keine Agentenabrechnung auf den vorgemerkten Transfer (${r2.slice(0, 120)})`);
    await spuelen(primary).catch(() => null); await sleep(800);
    ok(stand() === vor, `E nichts geändert (Rechnungen, Forderung, Zahlung, Fassung, Hauptbuch) (${stand()})`);
    // Aktueller PC2: „Create Invoice" ist mit „I collected" vorbelegt.
    const vorC = (await kommandos(client)).filter((x) => x.op === 'transfers.convert_to_invoice').length;
    const r = await rechnungAnlegen(client, e5.nr, 'aic-kunde', 'aic-e-pc2-vorwahl');
    ok(r === 'OK' && letzteVorwahl === true, `E PC2 „Create Invoice": Vorauswahl „I collected from customer" (Vorwahl ${letzteVorwahl}, ${r})`);
    await dateiBis(() => !!transferVon('aic-p5')?.inv, 45000);
    e5 = transferVon('aic-p5');
    const cc = (await kommandos(client)).filter((x) => x.op === 'transfers.convert_to_invoice');
    const inv = rechnung(e5.inv);
    ok(cc.length === vorC + 1 && cc.at(-1)?.payload?.collection === 'CUSTOMER' && inv && inv.kunde === 'aic-kunde' && r3(inv.brutto) === 250
      && anteil(e5.id) === 60 && sammlung(e5.id)?.mode === 'CUSTOMER' && sammlung(e5.id)?.plan === 'CUSTOMER' && ausgeglichen(),
      `E „I collected" abgerechnet: Rechnung 250 an den Endkunden, Anteil 60 (${S(inv)})`);
  }

  // ── F Primary: Vormerkung vor der Rechnung ändern ⇒ alter PC2 rechnet wieder wie bisher ab ──
  if (szene('F')) {
    await gehFrisch(primary, '/agents');
    ok(await neueUebergabe(primary, 'aic-agent', 'aic-p6', '130', '50', 'CUSTOMER') === 'OK', 'F Primary „New Transfer" mit Vormerkung „I collected"');
    await dateiBis(() => transferVon('aic-p6') && sammlung(transferVon('aic-p6').id));
    let f6 = transferVon('aic-p6');
    ok(sammlung(f6.id)?.plan === 'CUSTOMER', `F Vormerkung am Primary gespeichert (${S(sammlung(f6.id))})`);
    ok(await verkaufen(primary, f6.nr, '250', false) === 'OK', 'F „Sold" 250');
    await dateiBis(() => transferVon('aic-p6')?.status === 'sold');
    await gehFrisch(primary, '/transfers/' + f6.id);
    await waitFor(primary, '[data-collection-plan-choice]', 30000);
    const w = [await maus(primary, '[data-collection-plan="AGENT"]')];
    await sleep(300);
    w.push(await maus(primary, '[data-agent-deducts-save]'));
    ok(w.every((x) => x === 'OK'), `F im Panel auf „Agent collected" umgestellt und gespeichert (${w.join(',')})`);
    await dateiBis(() => sammlung(f6.id)?.plan === 'AGENT');
    ok(sammlung(f6.id)?.plan === 'AGENT' && zahl("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND field_name = 'collection_plan'", [f6.id]) === 1,
      `F Vormerkung geändert, Audit-Eintrag (${S(sammlung(f6.id))})`);
    await syncRuhe();
    f6 = transferVon('aic-p6');
    // v0.8.132 (Correct VAT): ohne Steuerart lehnt der Primary ab, nichts entsteht; mit der Steuerart des Artikels wie bisher.
    const r0 = String(await altPc2(client, 'transfers.convert_to_invoice', { transferId: f6.id, customerId: 'aic-agent', expectedRevision: Number(f6.revision) }));
    await sleep(1500);
    ok(/TAX_SCHEME_REQUIRED/.test(r0) && !transferVon('aic-p6')?.inv, `F ohne Steuerart: Nein (TAX_SCHEME_REQUIRED), keine Rechnung (${r0.slice(0, 60)})`);
    const sc = dbQ(BIZ_DB, 'SELECT tax_scheme AS s FROM products WHERE id = ?', ['aic-p6'])[0]?.s;
    const r = String(await altPc2(client, 'transfers.convert_to_invoice', { transferId: f6.id, customerId: 'aic-agent', expectedRevision: Number(f6.revision), taxScheme: sc === 'ZERO' || sc === 'VAT_10' ? sc : 'MARGIN' }));
    await dateiBis(() => !!transferVon('aic-p6')?.inv, 30000);
    f6 = transferVon('aic-p6');
    const inv = f6.inv ? rechnung(f6.inv) : null;
    ok(/^200 /.test(r) && inv && inv.kunde === 'aic-agent' && r3(inv.brutto) === 190 && bewegungen(f6.id).length === 0 && ausgeglichen(),
      `F alter PC2 nach Vormerkung „Agent collected": Rechnung 190 an den Agenten wie bisher, kein Anteil (${r.slice(0, 80)} ${S(inv)})`);
    await gehFrisch(primary, '/transfers/' + f6.id);
    await sleep(1500);
    ok(!(await exists(primary, '[data-collection-plan-choice]')), 'F nach der Rechnung keine Vormerkung mehr änderbar');
  }

  // ── G PC2: Rückforderung — Verrechnung mit offenem Anteil, Storno des Paars, Rückzahlung per Bank ──
  if (szene('G') && e5 && a1) {
    await syncRuhe();
    client = await lade(client, '/transfers/' + e5.id);
    await waitFor(client, '[data-agent-share-figures]', 40000);
    const p = await panelBuchen(client, '[data-agent-share-pay]', { betrag: '60' });
    ok(p === 'OK', `G PC2 „Pay agent share" 60 (voll) (${p})`);
    await dateiBis(() => offen(e5.id) === 0);
    const d = [await maus(client, '[data-deduct-vat]')];
    await sleep(300);
    d.push(await maus(client, '[data-agent-deducts-save]'));
    ok(d.every((x) => x === 'OK'), `G nachträglich „Deduct VAT" gespeichert (${d.join(',')})`);
    await dateiBis(() => nah(offen(e5.id), -5.455));
    ok(nah(anteil(e5.id), 54.545) && nah(offen(e5.id), -5.455), `G Anteil 54,545 < ausgezahlt 60 ⇒ Rückforderung 5,455 (${anteil(e5.id)} / ${offen(e5.id)})`);
    const vorA1 = offen(a1.id);
    const o = await panelBuchen(client, '[data-agent-share-offset-reclaim]', { ziel: a1.id, betrag: '3' });
    ok(o === 'OK', `G „Offset against agent share" 3 gegen ${a1.nr} (${o})`);
    await dateiBis(() => nah(offen(e5.id), -2.455));
    const om = (await kommandos(client)).filter((x) => x.op === 'agents.share_movement').at(-1)?.payload || {};
    ok(om.action === 'offset_reclaim' && om.targetTransferId === a1.id && Number(om.amount) === 3
      && nah(offen(e5.id), -2.455) && nah(offen(a1.id), vorA1 - 3) && ausgeglichen(),
      `G verrechnet: Rückforderung 2,455 offen, Anteil ${a1.nr} ${r3(vorA1 - 3)} offen (${S(om)})`);
    const s = await letzteStornieren(client, 'offset entered by mistake');
    ok(s === 'OK', `G Storno der Verrechnung mit Grund (${s})`);
    await dateiBis(() => nah(offen(e5.id), -5.455));
    const paar = dbQ(BIZ_DB, "SELECT transfer_id AS t, kind, reversed_at AS r FROM agent_share_movements WHERE method = 'offset' AND kind IN ('PAYMENT', 'REPAYMENT')", []);
    ok(paar.length === 2 && paar.every((x) => !!x.r) && nah(offen(e5.id), -5.455) && nah(offen(a1.id), vorA1) && ausgeglichen(),
      `G beide Seiten storniert: Rückforderung wieder 5,455, ${a1.nr} wieder ${vorA1} (${S(paar)})`);
    const rp = await panelBuchen(client, '[data-agent-share-repay]', { methode: 'bank' });
    ok(rp === 'OK', `G „Record repayment by agent" per Bank (Vorschlag 5,455) (${rp})`);
    await dateiBis(() => nah(offen(e5.id), 0));
    const rep = bewegungen(e5.id).find((m) => m.kind === 'REPAYMENT' && m.method === 'bank' && !m.rev);
    ok(rep && nah(rep.amount, 5.455) && nah(offen(e5.id), 0) && ausgeglichen(), `G Rückforderung beglichen (${S(rep)})`);
  }

  // ── H Last Name optional — New Client, Edit Client, Schnellanlage; Primary und PC2 ──
  if (szene('H')) {
    const pc2Ops = [];
    const merkeOps = async (wer) => { if (wer === 'PC2') pc2Ops.push(...(await kommandos(client)).map((x) => x.op)); };
    for (const [wer, tag, bestand] of [['Primary', 'P', 'aic-ln-p'], ['PC2', 'C', 'aic-ln-c']]) {
      const c = () => (wer === 'Primary' ? primary : client);
      const geheZu = async (route) => { if (wer === 'Primary') await gehFrisch(primary, route); else client = await lade(client, route); };
      // New Client
      await geheZu('/clients');
      const a = [await mausText(c(), 'New Client')];
      if (!(await warteBis(c(), "document.querySelector('[data-create-client]')", 15000))) a.push('KEINE-MASKE');
      a.push(await feld(c(), 'FIRST NAME', 'Mona' + tag));
      a.push(await maus(c(), '[data-create-client]'));
      await dateiBis(() => kunde('first_name = ?', ['Mona' + tag]));
      await merkeOps(wer);
      const k1 = kunde('first_name = ?', ['Mona' + tag]);
      ok(a.every((x) => x === 'OK') && k1 && !k1.nach, `H ${wer} New Client nur mit Vorname gespeichert (${a.join(',')} ${S(k1)})`);
      // Edit Client: vorhandenen Nachnamen leeren
      await geheZu('/clients/' + bestand);
      const b = [await mausText(c(), 'Edit Client')];
      if (!(await warteBis(c(), "document.querySelector('[data-save-client]')", 15000))) b.push('KEINE-MASKE');
      b.push(await feld(c(), 'LAST NAME', ''));
      b.push(await maus(c(), '[data-save-client]'));
      await dateiBis(() => !kunde('id = ?', [bestand])?.nach);
      await merkeOps(wer);
      const k2 = kunde('id = ?', [bestand]);
      ok(b.every((x) => x === 'OK') && k2 && !k2.nach && !!k2.vor, `H ${wer} Edit Client: Nachname geleert, gespeichert (${b.join(',')} ${S(k2)})`);
      // Schnellanlage aus „New Invoice"
      await geheZu('/invoices/new');
      const q = [];
      if (!(await warteBis(c(), "[...document.querySelectorAll('button')].some(x=>x.textContent.trim()==='+ New Client')", 30000))) q.push('KEIN-KNOPF');
      q.push(await mausText(c(), '+ New Client'));
      if (!(await warteBis(c(), "document.querySelector('[data-quick-customer-save]')", 15000))) q.push('KEINE-MASKE');
      q.push(await feld(c(), 'FIRST NAME', 'Rana' + tag));
      q.push(await maus(c(), '[data-quick-customer-save]'));
      await dateiBis(() => kunde('first_name = ?', ['Rana' + tag]));
      await merkeOps(wer);
      const k3 = kunde('first_name = ?', ['Rana' + tag]);
      ok(q.every((x) => x === 'OK') && k3 && !k3.nach, `H ${wer} Schnellanlage nur mit Vorname (${q.join(',')} ${S(k3)})`);
      if (wer === 'PC2') {
        const ops = pc2Ops;
        ok(ops.filter((x) => x === 'customers.create').length >= 2 && ops.includes('customers.update'),
          'H PC2 über die Fernbefehle customers.create / customers.update');
      }
    }
  }

  // ── I v0.8.122 Verkaufstag / Rechnungsdatum / „Correct sale date" — Primary (Maus), PC2 sieht keinen Knopf ──
  if (szene('I')) {
    const TAG = '2026-11-26', TAG2 = '2026-11-27';
    const tage = (mod, id) => dbQ(BIZ_DB, `SELECT DISTINCT substr(e1.occurred_at,1,10) AS d FROM ledger_entries e1 WHERE e1.source_module = ? AND e1.source_id = ?
      AND e1.reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries e2 WHERE e2.reverses_entry_id = e1.id)`, [mod, id]).map((r) => r.d);
    const kopf = (id) => dbQ(BIZ_DB, 'SELECT invoice_number AS nr, issued_at AS am, status, gross_amount AS brutto FROM invoices WHERE id = ?', [id])[0] || null;
    const verkauftAm = (tid) => String(dbQ(BIZ_DB, 'SELECT sold_at AS s FROM agent_transfers WHERE id = ?', [tid])[0]?.s || '');
    await syncRuhe();
    // I1 New Transfer mit Übergabetag 20.11.
    await gehFrisch(primary, '/agents');
    const n = [];
    if (!(await warteBis(primary, "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='New Transfer')", 40000))) n.push('KEIN-KNOPF');
    n.push(await mausText(primary, 'New Transfer'));
    if (!(await warteBis(primary, "document.querySelector('[data-create-transfer]')", 15000))) n.push('KEINE-MASKE');
    n.push(await maus(primary, '[data-ss-trigger="Search clients..."]')); await sleep(400);
    n.push(await maus(primary, '[data-ss-option="aic-agent"]')); await sleep(300);
    if (!(await warteBis(primary, "document.querySelector('[data-transfer-product=\"aic-p7\"]')", 15000))) n.push('KEIN-STUECK');
    n.push(await maus(primary, '[data-transfer-product="aic-p7"]')); await sleep(250);
    n.push(await mausText(primary, 'Our Price + Split')); await sleep(300);
    n.push((await markiereFeld(primary, "SHOP'S SHARE OF EXCESS (%)")) ? 'OK' : 'KEIN-ANTEIL');
    n.push(await tippe(primary, '[data-e2e-feld]', '50'));
    n.push(await tippe(primary, '[data-transfer-item-price="aic-p7"]', '130'));
    n.push((await markiereFeld(primary, 'TRANSFER DATE')) ? await setVal(primary, '[data-e2e-feld]', '2026-11-20') : 'KEIN-DATUM');
    await sleep(300);
    n.push(await maus(primary, '[data-create-transfer]'));
    if (!(await warteBis(primary, "!document.querySelector('[data-create-transfer]')", 45000))) n.push('MASKE-BLEIBT');
    ok(n.every((x) => x === 'OK'), `I „New Transfer" aic-p7 mit Übergabetag 20.11. (${n.join(',')})`);
    await dateiBis(() => transferVon('aic-p7'));
    let i1 = transferVon('aic-p7');
    ok(String(dbQ(BIZ_DB, 'SELECT transferred_at AS t FROM agent_transfers WHERE id = ?', [i1.id])[0]?.t || '').startsWith('2026-11-20'), 'I Übergabetag 20.11. gespeichert');
    // I2 „Sold" in der Liste mit SALE DATE 26.11.
    const s = [await zurListe(primary, i1.nr)];
    s.push(await zeileKnopf(primary, i1.nr, 'sold'));
    s.push(await maus(primary, '[data-e2e-zeile]'));
    if (!(await warteBis(primary, "document.querySelector('[data-transfer-sold-confirm]') && document.querySelector('[data-sold-day]')", 15000))) s.push('KEIN-FENSTER');
    const vorbelegt = await primary.ev("return document.querySelector('[data-sold-day]')?.value || '';");
    s.push((await markiereFeld(primary, 'ACTUAL SALE PRICE (BHD)')) ? await tippe(primary, '[data-e2e-feld]', '250') : 'KEIN-PREIS');
    s.push(await setVal(primary, '[data-sold-day]', TAG));
    s.push(await maus(primary, '[data-transfer-sold-confirm]'));
    ok(s.every((x) => x === 'OK'), `I „Sold" 250 mit SALE DATE 26.11. (vorbelegt ${vorbelegt}) (${s.join(',')})`);
    ok(vorbelegt === new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10), `I SALE DATE ist mit heute vorbelegt (${vorbelegt})`);
    await dateiBis(() => transferVon('aic-p7')?.status === 'sold');
    ok(verkauftAm(i1.id) === `${TAG}T12:00:00.000Z` && S(tage('AGENT_TRANSFER_SOLD', i1.id)) === S([TAG]) && forderung(i1.id) === 190,
      `I Verkaufstag 26.11., Forderung 190 am 26.11. (${verkauftAm(i1.id)} ${S(tage('AGENT_TRANSFER_SOLD', i1.id))})`);
    // I3 „Create Invoice" in der Liste: INVOICE DATE mit dem Verkaufstag vorbelegt, „I collected".
    const l = [await zurListe(primary, i1.nr), await zeileKnopf(primary, i1.nr, 'convert'), await maus(primary, '[data-e2e-zeile]')];
    if (!(await warteBis(primary, "document.querySelector('[data-convert-invoice-day]') && document.querySelector('[data-collection=\"CUSTOMER\"]')", 15000))) l.push('KEIN-FENSTER');
    const invVor = await primary.ev("return document.querySelector('[data-convert-invoice-day]')?.value || '';");
    l.push(await maus(primary, '[data-collection="CUSTOMER"]'));
    if (!(await warteBis(primary, "document.querySelector('[data-i-collected-summary]')", 8000))) l.push('KEINE-UEBERSICHT');
    l.push(await maus(primary, '[data-ss-trigger="Search customers…"]')); await sleep(400);
    l.push(await maus(primary, '[data-ss-option="aic-kunde"]')); await sleep(300);
    l.push((await steuerWaehlen(primary, BIZ_DB), await maus(primary, '[data-transfer-convert-confirm]')));
    ok(l.every((x) => x === 'OK') && invVor === TAG, `I „Create Invoice" — INVOICE DATE vorbelegt mit dem Verkaufstag (${invVor}) (${l.join(',')})`);
    await dateiBis(() => !!transferVon('aic-p7')?.inv, 45000);
    i1 = transferVon('aic-p7');
    const k0 = kopf(i1.inv);
    ok(k0 && k0.am === `${TAG}T00:00:00.000Z` && r3(k0.brutto) === 250 && S(tage('INVOICE', i1.inv)) === S([TAG]),
      `I Rechnung ${k0?.nr} am 26.11. über 250, gebucht am 26.11. (${S(k0)})`);
    ok(anteil(i1.id) === 60 && bewegungen(i1.id).every((m) => dbQ(BIZ_DB, 'SELECT substr(occurred_at,1,10) AS d FROM agent_share_movements WHERE id = ?', [m.id])[0]?.d === TAG),
      'I Agentenanteil 60 am 26.11.');
    ok(forderung(i1.id) === 0 && ausgeglichen(), 'I Agent 0, ausgeglichen');
    // I4 Detailseite: „Correct sale date" → 27.11.; Nummer bleibt.
    await gehFrisch(primary, '/transfers/' + i1.id);
    const c = [];
    if (!(await warteBis(primary, "document.querySelector('[data-transfer-correct-sale-date]')", 30000))) c.push('KEIN-KNOPF');
    c.push(await maus(primary, '[data-transfer-correct-sale-date]'));
    if (!(await warteBis(primary, "document.querySelector('[data-sale-date-modal]')", 10000))) c.push('KEIN-FENSTER');
    const sdVor = await primary.ev("return document.querySelector('[data-sale-date-day]')?.value || '';");
    c.push(await setVal(primary, '[data-sale-date-day]', TAG2));
    c.push(await tippe(primary, '[data-sale-date-reason]', 'agent sold on the 27th'));
    c.push(await maus(primary, '[data-sale-date-confirm]'));
    if (!(await warteBis(primary, "!document.querySelector('[data-sale-date-modal]')", 30000))) c.push('FENSTER-BLEIBT:' + (await primary.ev("return document.querySelector('[data-sale-date-error]')?.innerText || '';")));
    ok(c.every((x) => x === 'OK') && sdVor === TAG, `I „Correct sale date" 26.11. → 27.11. mit Grund (${sdVor}) (${c.join(',')})`);
    await dateiBis(() => String(kopf(i1.inv)?.am || '').startsWith(TAG2), 30000);
    const k1 = kopf(i1.inv);
    ok(k1 && k1.nr === k0.nr && k1.status !== 'CANCELLED' && k1.am === `${TAG2}T00:00:00.000Z` && zahl("SELECT COUNT(*) AS n FROM invoices WHERE customer_id = 'aic-kunde' AND gross_amount = 250 AND status != 'CANCELLED' AND id = ?", [i1.inv]) === 1,
      `I Nummer bleibt ${k1?.nr}, Datum 27.11. (${S(k1)})`);
    // Die alte SHARE-Bewegung ist gegengebucht (reversed_at); lebend bleibt genau eine über 60 am 27.11.
    const lebend = bewegungen(i1.id).filter((m) => m.kind === 'SHARE' && !m.rev);
    const lebendTag = lebend.map((m) => dbQ(BIZ_DB, 'SELECT substr(occurred_at,1,10) AS d FROM agent_share_movements WHERE id = ?', [m.id])[0]?.d);
    ok(verkauftAm(i1.id).startsWith(TAG2) && S(tage('INVOICE', i1.inv)) === S([TAG2]) && lebend.length === 1 && r3(lebend[0].amount) === 60
      && S(lebendTag) === S([TAG2]) && S(tage('AGENT_SHARE', lebend[0].id)) === S([TAG2]) && offen(i1.id) === 60,
      `I Verkauf, Rechnungsbuchung und Anteil am 27.11.; Anteil 60 offen (${S(tage('INVOICE', i1.inv))} ${S(lebendTag)} ${S(bewegungen(i1.id))})`);
    ok(saldo("account = 'ACCOUNTS_RECEIVABLE' AND source_id = ?", [i1.inv]) === 250 && ausgeglichen(), 'I Forderung Endkunde 250, ausgeglichen');
    ok(zahl("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND field_name = 'sold_at'", [i1.id]) === 1, 'I Protokoll mit Grund');
    // I5 PC2: kein „Correct sale date" (nur am Primary), das neue Datum kommt an.
    await syncRuhe();
    client = await lade(client, '/transfers/' + i1.id);
    await waitFor(client, '[data-agent-share-figures]', 40000);
    ok(!(await exists(client, '[data-transfer-correct-sale-date]')), 'I PC2 zeigt „Correct sale date" nicht (nur am Primary)');
    ok(await warteBis(client, `document.body.innerText.includes('sold ${TAG2}')`, 30000), 'I PC2 sieht den berichtigten Verkaufstag');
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
console.log(`\nagent-i-collected e2e: ${PASS} passed, ${FAIL} failed (${Math.round((Date.now() - T0) / 1000)} s)`);
if (FAIL) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log('AGENT_I_COLLECTED_E2E_PROVED');
process.exit(0);
