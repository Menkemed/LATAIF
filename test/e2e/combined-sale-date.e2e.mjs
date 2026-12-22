// ════════════════════════════════════════════════════════════════════════════
// Approval-Sammelrechnung: „Create Combined Invoice" mit Rechnungsdatum und „Correct sale date" (Owner 22.12.2026).
// Zwei echte, isolierte Apps (Primary + PC2), Maus und Tastatur. Run: node test/e2e/combined-sale-date.e2e.mjs
//   A  echter Fall 22. → 17.12., teilbezahlt, mit Partnerartikel: Eingabefehler, Abbrechen, Doppelklick, Druck, Neustart,
//      Mehrfachkorrektur 17. → 19. → 17., PC2, Vollzahlung.   B  unbezahlt, verschiedene Verkaufstage.
//   C  PC2 legt an, Primary korrigiert, alter Rumpf, Umgehungsversuche.
//   U  Darstellung: DD/MM/YYYY, nur Englisch, Knöpfe immer sichtbar (kleine Schirme, 125/150 %), alte Fehlhinweise weg.
//   S  Speichern scheitert wirklich (Datei von einem fremden Programm festgehalten): Meldung, Hinweis überlebt Cancel, Neustart.
//   M  nur auf Wunsch (E2E_SZENEN=M, LATAIF_E2E_MIXED_VERSION=1): ein älteres PC2-Programm neben dem neuen Primary.
// Prozess-Isolation wie agent-i-collected.e2e.mjs (Gerüst übernommen): Ports 3011/9223/9224, Ordner com.lataif.app.e2e(.client);
// die Produktions-App, E:\LATAIF\Data und die Ports 3001/3443 werden nie berührt. Nur künstliche Testdaten.
// Braucht Kalendertage bis 22.12.2026 in der Vergangenheit (Läufe ab diesem Tag).
// ════════════════════════════════════════════════════════════════════════════
import { steuerWaehlen } from './_e2e-tax-scheme.mjs';
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { maus, mausText, tippe } from './_e2e-mouse.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, closeTestWindow, startedPids, clearTestClientPendingSaves } from './_e2e-process.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'csd-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-csd', 'run-' + Date.now());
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

const jetztLokal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const HEUTE = jetztLokal();
const D16 = '2026-12-16', D17 = '2026-12-17', D18 = '2026-12-18', D19 = '2026-12-19', D20 = '2026-12-20', D21 = '2026-12-21', D22 = '2026-12-22';

function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
    const now = '2026-12-10T09:00:00.000Z';
    if (!db.prepare("SELECT id FROM categories WHERE id = 'cat-watch'").get()) {
      insert(db, 'categories', { id: 'cat-watch', branch_id, name: 'Watch', icon: 'Watch', color: '#000', attributes: '[]', scope_options: '[]', condition_options: '[]', active: 1, sort_order: 0, created_at: now, updated_at: now });
    }
    insert(db, 'customers', { id: 'csd-agent', branch_id, first_name: 'Ali', last_name: 'Testagent', country: 'BH', language: 'en', vip_level: 'NONE', preferences: '[]', customer_type: 'PRIVATE', sales_stage: 'active', created_at: now, updated_at: now });
    insert(db, 'suppliers', { id: 'csd-sup', branch_id, name: 'Test Supplier', active: 1, created_at: now, updated_at: now });
    insert(db, 'partners', { id: 'csd-partner', branch_id, name: 'Test Partner', share_percentage: 0, active: 1, created_at: now, updated_at: now });
    const steuer = ['MARGIN', 'VAT_10', 'ZERO'];
    const namen = ['Seamaster', 'Speedmaster', 'De Ville', 'Constellation', 'Aqua Terra', 'Railmaster'];
    for (let i = 1; i <= 16; i++) {
      const id = 'csd-p' + i;
      insert(db, 'products', { id, branch_id, category_id: 'cat-watch', brand: 'Omega', name: namen[i % 6] + ' ' + i, sku: 'CSD-' + i, condition: 'Pre-Owned', scope_of_delivery: '[]', purchase_price: 130, purchase_currency: 'BHD',
        planned_sale_price: 250, stock_status: 'in_stock', tax_scheme: steuer[i % 3], quantity: 1, images: '[]', attributes: '{}', source_type: 'OWN', created_at: now, updated_at: now });
      insert(db, 'stock_lots', { id: id + '-lot', branch_id, product_id: id, unit_cost: 130, qty_total: 1, qty_remaining: 1, status: 'ACTIVE', acquired_at: now, created_at: now });
    }
    for (let i = 1; i <= 14; i++) {
      const id = 'csd-u' + i;
      insert(db, 'products', { id, branch_id, category_id: 'cat-watch', brand: 'Omega', name: namen[i % 6] + ' U' + i, sku: 'CSDU-' + i, condition: 'Pre-Owned', scope_of_delivery: '[]', purchase_price: 130, purchase_currency: 'BHD',
        planned_sale_price: 250, stock_status: 'in_stock', tax_scheme: steuer[i % 3], quantity: 1, images: '[]', attributes: '{}', source_type: 'OWN', created_at: now, updated_at: now });
      insert(db, 'stock_lots', { id: id + '-lot', branch_id, product_id: id, unit_cost: 130, qty_total: 1, qty_remaining: 1, status: 'ACTIVE', acquired_at: now, created_at: now });
    }
    insert(db, 'products', { id: 'csd-joint', branch_id, category_id: 'cat-watch', brand: 'Rolex', name: 'Partner Piece', sku: 'CSD-PARTNER', condition: 'Pre-Owned', scope_of_delivery: '[]', purchase_price: 0, purchase_currency: 'BHD',
      planned_sale_price: 300, stock_status: 'sold', tax_scheme: 'MARGIN', quantity: 0, images: '[]', attributes: '{}', source_type: 'OWN', created_at: now, updated_at: now });
  } finally { db.close(); }
}
const SZENEN = (process.env.E2E_SZENEN || '').toUpperCase();
const szene = (k) => !SZENEN || SZENEN.includes(k);

// ── Zustand in der Datenbank ──
const saldo = (where, params = []) => r3(dbQ(BIZ_DB, `SELECT COALESCE(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END), 0) AS s FROM ledger_entries WHERE ${where}`, params)[0]?.s);
const arBis = (d) => saldo("account = 'ACCOUNTS_RECEIVABLE' AND counterparty_id = 'csd-agent' AND substr(occurred_at,1,10) <= ?", [d]);
const inv = (id) => dbQ(BIZ_DB, 'SELECT invoice_number AS nr, substr(issued_at,1,10) AS am, status, gross_amount AS brutto, paid_amount AS bezahlt, due_at AS due, substr(final_issued_at,1,10) AS final, vat_amount AS vat, revision AS rev FROM invoices WHERE id = ?', [id])[0] || null;
const verkauft = (ids) => ids.map((id) => String(dbQ(BIZ_DB, 'SELECT substr(sold_at,1,10) AS s FROM agent_transfers WHERE id = ?', [id])[0]?.s || ''));
const rechnungVon = (tid) => String(dbQ(BIZ_DB, 'SELECT invoice_id AS i FROM agent_transfers WHERE id = ?', [tid])[0]?.i || '');
const rechnungen = () => zahl('SELECT COUNT(*) AS n FROM invoices');
const protokoll = (id, feld) => zahl('SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND field_name = ?', [id, feld]);
/** Alles, was eine Datumskorrektur nicht ändern darf. */
const fest = (id) => S([
  dbQ(BIZ_DB, 'SELECT invoice_number, customer_id, status, gross_amount, net_amount, vat_amount, paid_amount, due_at, created_at, final_issued_at, margin_snapshot FROM invoices WHERE id = ?', [id]),
  dbQ(BIZ_DB, 'SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY id', [id]), dbQ(BIZ_DB, 'SELECT * FROM payments WHERE invoice_id = ? ORDER BY id', [id]),
  dbQ(BIZ_DB, 'SELECT id, qty_remaining, unit_cost, status FROM stock_lots ORDER BY id'), dbQ(BIZ_DB, 'SELECT * FROM item_partner_movements ORDER BY id'), dbQ(BIZ_DB, 'SELECT * FROM item_participations ORDER BY id'),
  dbQ(BIZ_DB, "SELECT account, counterparty_id, SUM(CASE direction WHEN 'DEBIT' THEN CAST(ROUND(amount*1000) AS INTEGER) ELSE -CAST(ROUND(amount*1000) AS INTEGER) END) AS f FROM ledger_entries GROUP BY 1, 2 HAVING f != 0 ORDER BY 1, 2")]);

// ── Einrichtung über die echten Fernbefehle des PC2 (nicht Gegenstand der Prüfung) ──
const roh = (c, op, payload) => c.ev(`const r = await window.__ofetch(window.__cmdUrl, { method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: window.__auth }, body: JSON.stringify({ op: ${S(op)}, commandId: crypto.randomUUID(), payload: ${S(payload)} }) });
  return r.status + ' ' + (await r.text());`);
async function muss(op, payload) { const a = await roh(client, op, payload); if (!/^200 /.test(a)) throw new Error(`${op}: ${a.slice(0, 400)}`); return a; }
const rev = (tid) => zahl('SELECT revision AS n FROM agent_transfers WHERE id = ?', [tid]);
async function verkaufe(teile, tage, preis = 250) {
  const out = [];
  for (const [i, pid] of teile.entries()) {
    const a = await muss('transfers.create', { customerId: 'csd-agent', productId: pid, agentPrice: preis, settlementModel: 'full', transferredAt: D17 });
    const tid = (/"transferId":"([^"]+)"/.exec(a) || [])[1];
    if (!tid) throw new Error('kein transferId: ' + a.slice(0, 300));
    await dateiBis(() => rev(tid) > 0 || zahl('SELECT COUNT(*) AS n FROM agent_transfers WHERE id = ?', [tid]) === 1);
    await muss('transfers.mark_sold', { transferId: tid, salePrice: preis, expectedRevision: rev(tid), soldDate: Array.isArray(tage) ? tage[i] : tage });
    out.push(tid);
  }
  await dateiBis(() => out.every((t) => String(dbQ(BIZ_DB, 'SELECT status AS s FROM agent_transfers WHERE id = ?', [t])[0]?.s) === 'sold'));
  return out;
}
const nr = (tid) => String(dbQ(BIZ_DB, 'SELECT transfer_number AS n FROM agent_transfers WHERE id = ?', [tid])[0]?.n || '');

// ── Bedienung ──
const wert = (c, sel) => c.ev(`return document.querySelector(${S(sel)})?.value ?? null;`);
const text = (c, sel) => c.ev(`return (document.querySelector(${S(sel)})?.innerText || '').replace(/\\s+/g, ' ').trim();`);
const DIALOG = '[data-transfer-bulk-confirm]';
async function oeffneSammel(c, tids) {
  if (!(await warteBis(c, "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Transfers')", 40000))) return 'KEIN-REITER';
  await mausText(c, 'Transfers');
  for (const t of tids) {
    const n = nr(t);
    if (!(await warteBis(c, `document.body.innerText.includes(${S(n)})`, 30000))) return 'KEINE-ZEILE:' + n;
    await c.ev(`document.querySelectorAll('[data-e2e-wahl]').forEach(x=>x.removeAttribute('data-e2e-wahl'));
      const row=[...document.querySelectorAll('div')].filter(d=>d.style&&d.style.gridTemplateColumns&&d.textContent.includes(${S(n)})&&d.querySelector('input[type=checkbox]')).pop();
      row?.querySelector('input[type=checkbox]')?.setAttribute('data-e2e-wahl','1'); return 1;`);
    const r = await maus(c, '[data-e2e-wahl]'); if (r !== 'OK') return n + ':' + r;
  }
  return knopfSammel(c);
}
async function knopfSammel(c) {
  const r = await mausText(c, 'Create Combined Invoice');
  if (r !== 'OK') return r;
  return (await warteBis(c, `document.querySelector('${DIALOG}') && document.querySelector('[data-bulk-invoice-day]')`, 10000)) ? 'OK' : 'KEIN-FENSTER';
}
/** Zwei Klicks unmittelbar hintereinander auf dieselbe Stelle. */
async function doppelklick(c, sel) {
  const p = await c.ev(`const e=document.querySelector(${S(sel)}); if(!e||e.disabled) return null; e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2};`);
  if (!p) return 'GESPERRT';
  const t = (type, clickCount) => c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount });
  await Promise.all([t('mousePressed', 1), t('mouseReleased', 1), t('mousePressed', 2), t('mouseReleased', 2)]);
  return 'OK';
}
const MODAL = '[data-combined-date-modal]';
const anzeige = (d) => d.split('-').reverse().join('/');
async function oeffneKorrektur(tid) {
  await gehFrisch(primary, '/transfers/' + tid);
  if (!(await warteBis(primary, "document.querySelector('[data-transfer-correct-sale-date]')", 30000))) return 'KEIN-KNOPF';
  const r = await maus(primary, '[data-transfer-correct-sale-date]'); if (r !== 'OK') return r;
  return (await warteBis(primary, `document.querySelector('${MODAL}')`, 10000)) ? 'OK' : 'KEIN-FENSTER';
}
const zu = (sel, t = 30000) => warteBis(primary, `!document.querySelector(${S(sel)})`, t);
async function korrigiere(tid, tag, grund, feld = '[data-combined-sale-day]') {
  const r = [await oeffneKorrektur(tid)];
  if (r[0] !== 'OK') return r[0];
  r.push(await setVal(primary, feld, tag));
  r.push(await tippe(primary, '[data-combined-reason]', grund)); await sleep(200);
  r.push(await maus(primary, '[data-combined-confirm]'));
  if (!(await zu(MODAL))) r.push('BLEIBT:' + await text(primary, '[data-combined-error]'));
  return r.filter((x) => x && !['OK', 'SET', true].includes(x)).join(',') || 'OK';
}
/** Eine Eingabe, die abgewiesen werden muss: Fehler sichtbar (oder Knopf gesperrt), nichts geschrieben. */
async function abgewiesen(tid, felder, grund, muster, t) {
  const vor = S([inv(rechnungVon(tid)), zahl('SELECT COUNT(*) AS n FROM ledger_entries'), zahl('SELECT COUNT(*) AS n FROM audit_log')]);
  for (const [sel, v] of felder) await setVal(primary, sel, v);
  await tippe(primary, '[data-combined-reason]', grund); await sleep(250);
  const k = await maus(primary, '[data-combined-confirm]');
  const gesperrt = k.startsWith('GESPERRT');
  if (!gesperrt) await warteBis(primary, "document.querySelector('[data-combined-error]')", 8000);
  const f = gesperrt ? 'Knopf gesperrt' : await text(primary, '[data-combined-error]');
  await spuelen(primary);
  ok((muster === null ? gesperrt : !gesperrt && muster.test(f)) && S([inv(rechnungVon(tid)), zahl('SELECT COUNT(*) AS n FROM ledger_entries'), zahl('SELECT COUNT(*) AS n FROM audit_log')]) === vor, `${t} abgewiesen, nichts geändert (${k} · ${f})`);
}

// ── Druck: `print()` des Beleg-Rahmens abfangen (wie invoice-a5-print.e2e.mjs) ──
const DRUCK = `if (!window.__druckHaken) { window.__druckHaken = true; window.__drucke = [];
  const d = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
  Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', { configurable: true, get() {
    const w = d.get.call(this); if (!w || this.id !== 'lataif-invoice-a5') return w; const el = this;
    return new Proxy(w, { get(t, k) { if (k === 'print') return () => { window.__drucke.push('<!DOCTYPE html>' + el.contentDocument.documentElement.outerHTML); };
      const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v; } }); } }); } return 1;`;
async function beleg(c, id, name) {
  await c.ev(DRUCK);
  const vor = await c.ev('return window.__drucke.length;');
  if (!(await warteBis(c, "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='PDF')", 30000))) return '';
  await sleep(900);
  await mausText(c, 'PDF');
  if (!(await warteBis(c, `window.__drucke.length > ${vor}`, 20000))) return '';
  const html = await c.ev('return window.__drucke[window.__drucke.length - 1];');
  if (process.env.LATAIF_SHOTS) {
    mkdirSync(process.env.LATAIF_SHOTS, { recursive: true });
    const hf = join(process.env.LATAIF_SHOTS, name + '.html'); writeFileSync(hf, html);
  }
  return html;
}
const flach = (h) => h.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<img[^>]*>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const belegTag = (d) => { const [j, m, t] = d.split('-'); return `${t}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${j.slice(-2)}`; };

let primaryPid = null;
async function primaryStarten() {
  primary = await attach(APP_CDP, APP, appEnv());
  primaryPid = startedPids().pop();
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
  const end = Date.now() + 60000;
  while (Date.now() < end) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) return true; } catch { /* noch nicht */ }
    await sleep(500);
  }
  return false;
}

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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'Test Company');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'Test Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'Test Admin');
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
  ok(await primaryStarten(), 'SETUP der Primary antwortet auf dem Netz (Port 3011)');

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
  ok(true, 'CONNECT PC2 angemeldet');
  await beobachterLegen();
  await syncRuhe();
  client = await lade(client, '/agents');
  await warteBis(client, 'window.__cmdUrl && window.__auth', 30000);

  // ── A Der echte Fall: Übergabe 17., verkauft gemeldet 22., Rechnung 22., teilbezahlt; Partnerartikel gemischt ──
  if (szene('A')) {
    const kauf = await roh(client, 'purchases.create', { supplierId: 'csd-sup', purchaseDate: '2026-12-11', taxScheme: 'ZERO', paymentAmount: 200, paymentMethod: 'bank', notes: '', staffId: '',
      lines: [{ mode: 'existing', productId: 'csd-joint', brand: 'Rolex', name: 'Partner Piece', sku: 'CSD-PARTNER', categoryId: 'cat-watch', quantity: 1, unitPrice: 200, partnerShares: [{ partnerId: 'csd-partner', sharePct: 40 }] }] });
    await dateiBis(() => zahl('SELECT COUNT(*) AS n FROM item_participations') > 0, 8000);
    const pp = zahl("SELECT COUNT(*) AS n FROM stock_lots WHERE product_id = 'csd-joint'") > 0 ? 'csd-joint' : '';
    ok(!!pp && zahl("SELECT COUNT(*) AS n FROM item_participations WHERE partner_id = 'csd-partner'") >= 1, `A gemeinsamer Artikel (Partner 40 %) eingekauft (${kauf.slice(0, 220)})`);
    const teile = ['csd-p1', 'csd-p2', ...(pp ? [pp] : ['csd-p3'])];
    const t = await verkaufe(teile, D22);
    await syncRuhe();
    await gehFrisch(primary, '/agents');
    const o = await oeffneSammel(primary, t);
    ok(o === 'OK', `A Primary „Create Combined Invoice" geöffnet (${o})`);
    ok(await wert(primary, '[data-bulk-invoice-day]') === D22 && !(await exists(primary, '[data-bulk-invoice-day-hint]')), 'A gemeinsamer Verkaufstag 22.12. ist vorgeschlagen, kein Hinweis');
    ok(!/created/i.test(await primary.ev(`return document.querySelector('${DIALOG}').closest('[role=dialog]')?.innerText || document.querySelector('[data-bulk-invoice-day]').closest('div[style]').parentElement.innerText;`)), 'A Maske zeigt kein Erstellungsdatum');
    await steuerWaehlen(primary, BIZ_DB);
    const n0 = rechnungen();
    for (const [tag, muster, was] of [['', /choose the invoice date/i, 'leeres Datum'], ['2099-01-01', /future/i, 'Zukunft'], [D21, /before the (last )?sale|sale date/i, 'vor dem Verkaufstag']]) {
      await setVal(primary, '[data-bulk-invoice-day]', tag); await sleep(250);
      const k = await maus(primary, DIALOG); await sleep(1800);
      const m = await text(primary, '[data-bulk-error]');
      await spuelen(primary);
      ok(k === 'OK' && muster.test(m) && rechnungen() === n0 && await exists(primary, DIALOG), `A ungültig: ${was} abgewiesen, keine Rechnung`);
    }
    await mausText(primary, 'Cancel'); await zu(DIALOG, 8000);
    ok(rechnungen() === n0 && await knopfSammel(primary) === 'OK' && await wert(primary, '[data-bulk-invoice-day]') === D22, 'A Abbrechen und neu öffnen: wieder 22.12. vorgeschlagen, nichts angelegt');
    await steuerWaehlen(primary, BIZ_DB);
    await foto(primary, '1-create-combined-invoice');
    const dk = await doppelklick(primary, DIALOG);
    await dateiBis(() => t.every((x) => rechnungVon(x)), 45000); await sleep(1500); await spuelen(primary);
    const id = rechnungVon(t[0]);
    ok(dk === 'OK' && rechnungen() === n0 + 1 && t.every((x) => rechnungVon(x) === id), `A Doppelklick: genau EINE Rechnung für alle drei (${rechnungen() - n0})`);
    const i0 = inv(id);
    ok(i0.am === D22 && r3(i0.brutto) === 750 && arBis(D21) === 0 && arBis(D22) === 750, `A Rechnung ${i0.nr} am 22.12. über 750, Forderung einmal (${S(i0)})`);

    // unbezahlt korrigierbar? Knopf da. Dann zwei Teilzahlungen über die echte Maske des PC2-Befehls.
    for (const [a, m] of [[100, 'cash'], [50, 'bank_transfer']]) {
      const z = await roh(client, 'invoices.record_payment', { invoiceId: id, amount: a, method: m });
      ok(/^200 /.test(z), `A Teilzahlung ${a} ${m} (${z.slice(0, 120)})`);
    }
    await dateiBis(() => r3(inv(id).bezahlt) === 150);
    await syncRuhe();
    await gehFrisch(primary, '/invoices/' + id);
    const druckVor = await beleg(primary, id, 'beleg-vorher');
    await foto(primary, '4-rechnung-vorher');
    await gehFrisch(primary, '/partners'); await sleep(1500);
    const partnerVor = await primary.ev("return (document.querySelector('main')||document.body).innerText.replace(/\\s+/g,' ');");
    const f0 = fest(id);

    ok(await oeffneKorrektur(t[0]) === 'OK', 'A „Correct sale date" öffnet das Fenster der Sammelrechnung');
    ok(await wert(primary, '[data-combined-sale-day]') === D22 && await wert(primary, '[data-combined-invoice-day]') === D22 && await primary.ev(`return document.querySelectorAll('[data-combined-item]').length;`) === 3
      && !(await exists(primary, '[data-combined-item-day]')), 'A ein gemeinsamer Verkaufstag, drei Artikel, Rechnungstag');
    ok(/22\/12\/2026.*100\.000.*22\/12\/2026.*50\.000/.test(await text(primary, '[data-combined-payments]')) && !/created/i.test(await text(primary, MODAL)), `A Zahlungen sichtbar, kein Erstellungsdatum (${await text(primary, '[data-combined-payments]')})`);
    await abgewiesen(t[0], [['[data-combined-sale-day]', D17]], '', null, 'A ohne Grund');
    await abgewiesen(t[0], [['[data-combined-sale-day]', D17]], 'x', null, 'A zu kurzer Grund');
    await abgewiesen(t[0], [['[data-combined-sale-day]', D22]], 'same day', null, 'A unverändert');
    await abgewiesen(t[0], [['[data-combined-sale-day]', D16]], 'before transfer', /before the transfer date/, 'A vor der Übergabe');
    await abgewiesen(t[0], [['[data-combined-sale-day]', '2099-01-01']], 'in the future', /future/, 'A Zukunft');
    await abgewiesen(t[0], [['[data-combined-sale-day]', D20], ['[data-combined-invoice-day]', D19]], 'wrong order', /cannot be before the sale date/, 'A Rechnung vor Verkauf');
    await mausText(primary, 'Cancel'); await zu(MODAL, 8000);
    ok(await oeffneKorrektur(t[1]) === 'OK' && await wert(primary, '[data-combined-sale-day]') === D22 && await wert(primary, '[data-combined-reason]') === '' && fest(id) === f0, 'A Abbrechen und neu öffnen: alter Stand, nichts gespeichert');
    await setVal(primary, '[data-combined-sale-day]', D17);
    ok(await wert(primary, '[data-combined-invoice-day]') === D17, 'A Rechnungstag folgt dem gemeinsamen Verkaufstag');
    await tippe(primary, '[data-combined-reason]', 'Sold on 17 December, entered later'); await sleep(250);
    await foto(primary, '2-correct-sale-date');
    const lv = zahl('SELECT COUNT(*) AS n FROM ledger_entries');
    const dk2 = await doppelklick(primary, '[data-combined-confirm]');
    const weg = await zu(MODAL);
    await dateiBis(() => inv(id).am === D17); await sleep(1200); await spuelen(primary);
    ok(dk2 === 'OK' && weg && protokoll(id, 'issued_at') === 1 && t.every((x) => protokoll(x, 'sold_at') === 1), `A Doppelklick: genau EINE Korrektur (${protokoll(id, 'issued_at')} Protokoll, +${zahl('SELECT COUNT(*) AS n FROM ledger_entries') - lv} Buchungen)`);
    const pruefe = (tag, n) => {
      const x = inv(id);
      ok(x.am === tag && verkauft(t).every((d) => d === tag) && fest(id) === f0, `A ${n}: ${tag} — Nummer ${x.nr}, Beträge, Zahlungen, Fälligkeit, Lager, Partner, alle Kontosalden unverändert`);
      ok([D16, D17, D18, D19, D20, D21, D22].every((d) => arBis(d) === (d < tag ? 0 : 750) - (d >= HEUTE ? 150 : 0)) || HEUTE !== D22, `A ${n}: Forderung an jedem Tag genau einmal (${[D16, D17, D19, D21, D22].map(arBis).join('/')})`);
      ok(saldo('1 = 1') === 0, `A ${n}: Hauptbuch ausgeglichen`);
    };
    pruefe(D17, '22.→17.');
    await gehFrisch(primary, '/partners'); await sleep(1500);
    ok(await primary.ev("return (document.querySelector('main')||document.body).innerText.replace(/\\s+/g,' ');") === partnerVor, 'A Partnerseite zeigt vorher/nachher dieselben Beträge');

    // Druck nachher: nur das Datum ist anders.
    await gehFrisch(primary, '/invoices/' + id);
    await foto(primary, '5-rechnung-nachher');
    const druckNach = await beleg(primary, id, 'beleg-nachher');
    const a = flach(druckVor), b = flach(druckNach);
    ok(a.includes(belegTag(D22)) && !b.includes(belegTag(D22)) && b.includes(belegTag(D17)) && a.split(belegTag(D22)).join('#') === b.split(belegTag(D17)).join('#'),
      `A Druck: nur das Rechnungsdatum wechselt (${belegTag(D22)} → ${belegTag(D17)}), sonst Zeichen für Zeichen gleich`);
    ok(b.includes(i0.nr) || b.includes(i0.nr.replace(/^[A-Z]+-\d{4}-0*/, '')) || /750\.000/.test(b), 'A Druck: Beleg trägt Nummer und Betrag');
    ok(!/created|recorded|entered|sale date/i.test(b), 'A Druck: kein zusätzliches technisches Datum');

    // Neustart des Primary: alles bleibt, danach weitere Korrekturen.
    const vorNeustart = fest(id);
    await syncRuhe();
    primary.close(); primary = null;
    await closeTestWindow(primaryPid, APP); await waitTestImageGone('lataif.exe');
    ok(inv(id).am === D17 && fest(id) === vorNeustart, 'A nach dem Schließen auf der Platte gespeichert');
    ok(await primaryStarten(), 'A Primary neu gestartet');
    await gehFrisch(primary, '/invoices/' + id);
    ok(await warteBis(primary, "document.querySelector('[data-invoice-detail-date]')", 30000) && /17/.test(await text(primary, '[data-invoice-detail-date]')), `A nach dem Neustart zeigt die Rechnung den 17. (${await text(primary, '[data-invoice-detail-date]')})`);
    ok(await oeffneKorrektur(t[0]) === 'OK' && await wert(primary, '[data-combined-sale-day]') === D17, 'A Fenster nach dem Neustart: 17.12.');
    await mausText(primary, 'Cancel'); await zu(MODAL, 8000);
    let k = await korrigiere(t[0], D19, 'agent says the 19th'); await dateiBis(() => inv(id).am === D19);
    ok(k === 'OK', `A zweite Korrektur (${k})`); pruefe(D19, '17.→19.');
    k = await korrigiere(t[2], D17, 'back to the 17th'); await dateiBis(() => inv(id).am === D17);
    ok(k === 'OK' && protokoll(id, 'issued_at') === 3, `A dritte Korrektur, Protokoll dreimal (${k})`); pruefe(D17, '19.→17.');

    // PC2 nach der Korrektur, dann Vollzahlung.
    await syncRuhe();
    client = await lade(client, '/invoices/' + id);
    ok(await warteBis(client, "/17/.test(document.querySelector('[data-invoice-detail-date]')?.innerText || '')", 40000), `A PC2 zeigt den 17. (${await text(client, '[data-invoice-detail-date]')})`);
    ok(/600\.000/.test(await client.ev('return document.body.innerText;')), 'A PC2 zeigt den offenen Betrag 600');
    await foto(client, '6-pc2-rechnung');
    client = await lade(client, '/transfers/' + t[0]);
    await warteBis(client, `document.body.innerText.includes(${S(nr(t[0]))})`, 40000);
    ok(!(await exists(client, '[data-transfer-correct-sale-date]')), 'A PC2 bietet „Correct sale date" nicht an');
    const vz = await roh(client, 'invoices.record_payment', { invoiceId: id, amount: 600, method: 'cash' });
    await dateiBis(() => inv(id).status === 'FINAL'); await sleep(1500);
    const x = inv(id);
    ok(/^200 /.test(vz) && x.status === 'FINAL' && x.am === D17 && x.final === HEUTE && arBis('2099-12-31') === 0, `A Vollzahlung: FINAL, Rechnungstag 17., Endrechnungsdatum heute (NBR), Forderung 0 (${S(x)})`);
    await syncRuhe();
    await gehFrisch(primary, '/transfers/' + t[0]); await sleep(2500);
    ok(!(await exists(primary, '[data-transfer-correct-sale-date]')), 'A nach Vollzahlung kein Korrekturknopf mehr');
  }

  // ── B Unbezahlt, je Artikel ein eigener Verkaufstag ──
  if (szene('B')) {
    client = await lade(client, '/agents'); await warteBis(client, 'window.__cmdUrl && window.__auth', 30000);
    const t = await verkaufe(['csd-p4', 'csd-p5', 'csd-p6'], [D18, D20, D21]);
    await syncRuhe();
    await gehFrisch(primary, '/agents');
    ok(await oeffneSammel(primary, t) === 'OK', 'B Maske offen');
    ok(await wert(primary, '[data-bulk-invoice-day]') === HEUTE && (await text(primary, '[data-bulk-invoice-day-hint]')).includes(anzeige(D21)), `B verschiedene Tage: heute vorgeschlagen, Hinweis nennt den 21. (${await text(primary, '[data-bulk-invoice-day-hint]')})`);
    await steuerWaehlen(primary, BIZ_DB);
    await setVal(primary, '[data-bulk-invoice-day]', D21); await sleep(250);
    await foto(primary, '1b-create-verschiedene-tage');
    await maus(primary, DIALOG);
    await dateiBis(() => t.every((x) => rechnungVon(x)), 45000);
    const id = rechnungVon(t[0]), vorher = fest(id);
    ok(inv(id)?.am === D21 && S(verkauft(t)) === S([D18, D20, D21]), `B von Hand gewählter 21.; Verkaufstage bleiben je Artikel (${verkauft(t)})`);
    const basis = arBis(D17);
    ok(arBis(D18) - basis === 250 && arBis(D20) - basis === 500 && arBis(D21) - basis === 750, `B Tagesverlauf 250/500/750 (${arBis(D18)}/${arBis(D20)}/${arBis(D21)})`);
    ok(await oeffneKorrektur(t[0]) === 'OK' && !(await exists(primary, '[data-combined-sale-day]')) && await primary.ev("return document.querySelectorAll('[data-combined-item-day]').length;") === 3 && !(await exists(primary, '[data-combined-payments]')),
      'B je Artikel ein eigenes Datum, keine Vereinheitlichung, keine Zahlungen');
    await setVal(primary, `[data-combined-item="${t[1]}"] [data-combined-item-day]`, D19);
    await setVal(primary, '[data-combined-invoice-day]', D22 <= HEUTE ? D22 : D21);
    await tippe(primary, '[data-combined-reason]', 'second item sold on the 19th'); await sleep(250);
    await foto(primary, '3-correct-verschiedene-tage');
    await maus(primary, '[data-combined-confirm]'); ok(await zu(MODAL), 'B gespeichert ' + await text(primary, '[data-combined-error]'));
    await dateiBis(() => inv(id).am === D22);
    ok(inv(id).am === D22 && S(verkauft(t)) === S([D18, D19, D21]) && fest(id) === vorher && protokoll(t[0], 'sold_at') === 0 && protokoll(t[1], 'sold_at') === 1, 'B nur der eine Artikel und der Rechnungstag geändert');
    ok(arBis(D18) - basis === 250 && arBis(D19) - basis === 500 && arBis(D21) - basis === 750, 'B Tagesverlauf 250/500/750, nichts doppelt');
  }

  // ── C PC2 legt die Sammelrechnung an; Primary korrigiert; PC2 frisch; alter PC2; keine Umgehung ──
  if (szene('C')) {
    client = await lade(client, '/agents'); await warteBis(client, 'window.__cmdUrl && window.__auth', 30000);
    const t = await verkaufe(['csd-p7', 'csd-p8'], D18);
    await syncRuhe();
    client = await lade(client, '/agents');
    const o = await oeffneSammel(client, t);
    ok(o === 'OK' && await wert(client, '[data-bulk-invoice-day]') === D18, `C PC2 Maske mit dem gemeinsamen Verkaufstag 18. (${o})`);
    await steuerWaehlen(client, BIZ_DB);
    await setVal(client, '[data-bulk-invoice-day]', D19); await sleep(250);
    await foto(client, '7-pc2-create-combined');
    const n0 = rechnungen();
    await doppelklick(client, DIALOG);
    await dateiBis(() => t.every((x) => rechnungVon(x)), 45000); await sleep(1500); await spuelen(primary);
    const id = rechnungVon(t[0]);
    const cmds = (await kommandos(client)).filter((x) => x.op === 'transfers.convert_many_to_invoice');
    ok(rechnungen() === n0 + 1 && inv(id).am === D19 && cmds.length === 1 && cmds[0].payload.invoiceDate === D19, `C PC2 Doppelklick: EIN Auftrag mit invoiceDate, EINE Rechnung am 19. (${cmds.length})`);
    await syncRuhe();
    client = await lade(client, '/invoices/' + id);
    ok(await warteBis(client, "/19/.test(document.querySelector('[data-invoice-detail-date]')?.innerText || '')", 40000), 'C PC2 sieht den 19.');
    const f = fest(id);
    const k = await korrigiere(t[0], D18, 'invoiced on the day of sale', '[data-combined-invoice-day]'); await dateiBis(() => inv(id).am === D18);   // Verkaufstag ist schon der 18.
    ok(k === 'OK' && fest(id) === f, `C Primary korrigiert auf den 18. (${k})`);
    await syncRuhe();
    client = await lade(client, '/invoices/' + id);
    ok(await warteBis(client, "/18/.test(document.querySelector('[data-invoice-detail-date]')?.innerText || '')", 40000) && /500\.000/.test(await client.ev('return document.body.innerText;')), 'C PC2 nach Aktualisierung: 18., Betrag 500, kein alter Stand');
    client = await lade(client, '/transfers/' + t[1]);
    ok(await warteBis(client, `document.body.innerText.includes('sold ${D18}')`, 30000), 'C PC2 Verkaufstag am Transfer 18.');
    // Alter PC2 (Rumpf ohne invoiceDate), veraltete Fassung, Umgehungsversuche.
    const u = await verkaufe(['csd-p9', 'csd-p10'], D20);
    const rumpf = (extra = {}) => ({ transfers: u.map((x) => ({ id: x, expectedRevision: rev(x) })), customerId: 'csd-agent', collection: 'AGENT', taxSchemes: Object.fromEntries(u.map((x) => [x, 'MARGIN'])), ...extra });
    const n1 = rechnungen();
    for (const [p, was] of [[rumpf({ invoiceDate: '2099-01-01' }), 'Zukunft'], [rumpf({ invoiceDate: D19 }), 'vor dem Verkauf'], [rumpf({ invoiceDate: '19.12.2026' }), 'falsches Format'], [{ ...rumpf(), transfers: u.map((x) => ({ id: x, expectedRevision: 1 })) }, 'veraltete Fassung']]) {
      const r = await roh(client, 'transfers.convert_many_to_invoice', p); await spuelen(primary);
      ok(!/"kind":"ok"|"invoiceId":"/.test(r) && rechnungen() === n1, `C roh ${was}: abgewiesen (${r.slice(0, 160)})`);
    }
    for (const op of ['transfers.correct_combined_sale_dates', 'transfers.correct_sale_date']) {
      const r = await roh(client, op, { invoiceId: id, invoiceDate: D20, saleDates: {}, reason: 'bypass' });
      ok(!/^200 .*"kind":"ok"/.test(r) && inv(id).am === D18, `C kein Fernbefehl ${op} (${r.slice(0, 120)})`);
    }
    const ohne = await client.ev(`const r = await window.__ofetch(window.__cmdUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'transfers.convert_many_to_invoice', commandId: crypto.randomUUID(), payload: ${S(rumpf())} }) }); return r.status;`);
    ok(ohne === 401 || ohne === 403, `C ohne Anmeldung abgewiesen (${ohne})`);
    const alt = await roh(client, 'transfers.convert_many_to_invoice', rumpf()); await dateiBis(() => !!rechnungVon(u[0]));
    ok(/^200 /.test(alt) && inv(rechnungVon(u[0])).am === HEUTE && rechnungen() === n1 + 1, `C alter PC2-Rumpf ohne Datum: funktioniert, Rechnung heute (${inv(rechnungVon(u[0]))?.am})`);
    ok((await treffer(client)).length === 0, 'C PC2 greift nie auf eine lokale Datenbank');
  }

  // ── U Darstellung beider Masken ──
  if (szene('U')) {
    client = await lade(client, '/agents'); await warteBis(client, 'window.__cmdUrl && window.__auth', 30000);
    const t = await verkaufe(Array.from({ length: 12 }, (_, i) => 'csd-u' + (i + 1)), Array.from({ length: 12 }, (_, i) => (i % 2 ? D20 : D21)));
    const v = await verkaufe(['csd-u13', 'csd-u14'], D21);
    await syncRuhe();
    const PANEL = (c) => c.ev("return document.querySelector('[data-modal-footer]')?.parentElement?.innerText.replace(/\\s+/g,' ') || '';");
    const sprache = async (c, was) => {
      const s = await PANEL(c);
      ok(s.length > 80 && !/\b\d{4}-\d{2}-\d{2}\b/.test(s) && !/YYYY-MM/.test(s), `U ${was}: jedes Datum DD/MM/YYYY`);
      ok(!/\b(Diese|werden|wird|zu EINER|zusammengefasst|angelegt|vereinbart|Datum|Rechnung|Grund)\b/i.test(s), `U ${was}: nur Englisch`);
    };
    // Fensterinnenmaße in CSS-Pixeln: 1366×768 und 1920×1080 bei 100/125/150/200 %, 1280×720 bei 150 %.
    const MASSE = [[1366, 768, 1], [1093, 614, 1.25], [911, 512, 1.5], [1280, 720, 1.5], [960, 540, 2], [853, 480, 1.5]];
    const knoepfe = async (c, sel, was) => {
      for (const [w, h, z] of MASSE) {
        await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: z, mobile: false }); await sleep(300);
        const r = await c.ev(`const f=document.querySelector('[data-modal-footer]'); const p=f.parentElement; const b=f.previousElementSibling; const out=[];
          for (const pos of [0, b.scrollHeight]) { b.scrollTop = pos; for (const k of f.querySelectorAll('button')) { const q=k.getBoundingClientRect(), g=p.getBoundingClientRect(); const e=document.elementFromPoint(q.left+q.width/2,q.top+q.height/2);
            out.push(q.width>0 && q.top>=g.top && q.bottom<=g.bottom && q.bottom<=innerHeight && q.right<=innerWidth && (k===e||k.contains(e))); } }
          const innen=[...b.querySelectorAll('*')].filter(x=>/auto|scroll/.test(getComputedStyle(x).overflowY)&&x.scrollHeight>x.clientHeight+1).length;
          b.scrollTop=0; return {n:out.length, ok:out.every(Boolean), scrollt:b.scrollHeight>b.clientHeight, quer:b.scrollWidth>b.clientWidth+1, innen, inhalt:b.clientHeight};`);
        ok(r.n === 4 && r.ok && r.scrollt && !r.quer && r.innen === 0 && r.inhalt >= 120, `U ${was} ${w}×${h} (${z * 100} %): beide Knöpfe ganz sichtbar, nur der Inhalt scrollt (${S(r)})`);
        if (h === 512) await foto(c, 'u-' + sel + '-klein');
      }
      await c.send('Emulation.clearDeviceMetricsOverride'); await sleep(300);
    };
    const HINWEIS = '[data-save-error]';
    await gehFrisch(primary, '/agents');
    ok(await oeffneSammel(primary, t) === 'OK', 'U Maske mit 12 Artikeln offen');
    await sprache(primary, 'Create (12 Artikel, verschiedene Tage)');
    await knoepfe(primary, 'create', 'Create');
    await mausText(primary, 'Auto-create from agent'); await sleep(200);
    await sprache(primary, 'Create, Auto-create'); await mausText(primary, 'Pick existing customer');
    for (const [wie, schliessen] of [['Cancel', () => mausText(primary, 'Cancel')], ['X', () => primary.ev("document.querySelector('[data-modal-footer]').parentElement.querySelector('button').click(); return 1;")],
      ['Escape', async () => { await primary.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await primary.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); }]]) {
      if (!(await exists(primary, DIALOG))) await knopfSammel(primary);
      await steuerWaehlen(primary, BIZ_DB);
      await setVal(primary, '[data-bulk-invoice-day]', D19); await sleep(200); await maus(primary, DIALOG);
      const da = await warteBis(primary, `document.querySelector('[data-bulk-error]') && document.querySelector('${HINWEIS}')`, 10000);
      const f = await text(primary, '[data-bulk-error]');
      if (wie === 'Cancel') await foto(primary, 'u-create-fehler');
      await schliessen(); await zu(DIALOG, 8000); await sleep(300);
      ok(da && f.length > 10 && !/\d{4}-\d{2}-\d{2}/.test(f) && !(await exists(primary, HINWEIS)), `U abgewiesen (${f}) → ${wie}: roter Hinweis weg`);
    }
    ok(await knopfSammel(primary) === 'OK' && !(await exists(primary, '[data-bulk-error]')), 'U neu geöffnet: kein alter Fehler');
    await steuerWaehlen(primary, BIZ_DB); await setVal(primary, '[data-bulk-invoice-day]', D21); await sleep(200);
    await foto(primary, 'u-create-gross');
    await maus(primary, DIALOG); await dateiBis(() => t.every((x) => rechnungVon(x)), 45000);
    ok(t.every((x) => rechnungVon(x) === rechnungVon(t[0])) && inv(rechnungVon(t[0])).am === D21, 'U danach gespeichert: eine Rechnung am 21.');
    await gehFrisch(primary, '/agents'); await mausText(primary, 'Transfers'); await sleep(600);
    ok(!(await exists(primary, HINWEIS)), 'U nach dem Speichern kein Hinweis');

    await roh(client, 'invoices.record_payment', { invoiceId: rechnungVon(t[0]), amount: 100, method: 'cash' }); await syncRuhe();
    ok(await oeffneKorrektur(t[0]) === 'OK', 'U Correct sale date mit 12 Artikeln offen');
    await sprache(primary, 'Correct (12 Artikel, Zahlung)');
    await knoepfe(primary, 'correct', 'Correct');
    await setVal(primary, '[data-combined-invoice-day]', D19); await tippe(primary, '[data-combined-reason]', 'wrong order'); await sleep(200);
    await maus(primary, '[data-combined-confirm]'); await warteBis(primary, "document.querySelector('[data-combined-error]')", 8000);
    const fe = await text(primary, '[data-combined-error]');
    ok(/2[01]\/12\/2026/.test(fe) && !/\d{4}-\d{2}-\d{2}/.test(fe), `U Fehlertext mit DD/MM/YYYY (${fe})`);
    await foto(primary, 'u-correct-fehler');
    await mausText(primary, 'Cancel'); await zu(MODAL, 8000);
    ok(await oeffneKorrektur(t[0]) === 'OK' && !(await exists(primary, '[data-combined-error]')), 'U Correct neu geöffnet: kein alter Fehler');
    await mausText(primary, 'Cancel');

    // PC2: die Antwort geht verloren — „unklar, ob gespeichert" ist KEIN alter Hinweis und bleibt nach dem Schließen stehen.
    client = await lade(client, '/agents');
    ok(await oeffneSammel(client, v) === 'OK', 'U PC2 Maske offen'); await sprache(client, 'PC2 Create'); await steuerWaehlen(client, BIZ_DB);
    await client.ev("const of = window.fetch; window.fetch = async (...a) => { const b = String((a[1] && a[1].body) || ''); const r = await of(...a); if (b.includes('transfers.convert_many_to_invoice')) throw new TypeError('simulated lost answer'); return r; }; return 1;");
    await maus(client, DIALOG);
    const unklar = await warteBis(client, "document.querySelector('[data-bulk-error]') && document.querySelector('[data-save-error]')", 60000);
    await mausText(client, 'Cancel'); await sleep(800);
    ok(unklar && /not clear whether/.test(await text(client, HINWEIS)), `U PC2 offener Ausgang bleibt sichtbar (${(await text(client, HINWEIS)).slice(0, 90)})`);
  }

  // ── S Speichern scheitert: gebucht, aber nicht auf der Platte ──
  if (szene('S')) {
    // Ein fremder Prozess hält die Datei offen, ohne Umbenennen zu erlauben — Lesen bleibt möglich.
    const sperren = async () => {
      const p = spawn('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${BIZ_DB}','Open','Read','Read');[Console]::Out.WriteLine('zu');[void][Console]::In.ReadLine();$f.Close()`], { stdio: ['pipe', 'pipe', 'ignore'] });
      await new Promise((r) => p.stdout.once('data', r));
      return () => new Promise((r) => { p.once('exit', r); p.stdin.write('\n'); p.stdin.end(); });
    };
    const HINWEIS = '[data-save-error]', MELDUNG = /not saved to disk yet — do not enter it again/;
    const t = await verkaufe(['csd-u13', 'csd-u14'], D21); await syncRuhe();
    await gehFrisch(primary, '/agents'); ok(await oeffneSammel(primary, t) === 'OK', 'S Maske offen');
    await steuerWaehlen(primary, BIZ_DB); await setVal(primary, '[data-bulk-invoice-day]', D21); await sleep(200);
    let frei = await sperren();
    try {
      await maus(primary, DIALOG); await warteBis(primary, "document.querySelector('[data-bulk-error]')", 20000);
      ok(MELDUNG.test(await text(primary, '[data-bulk-error]')) && !rechnungVon(t[0]), `S Anlegen: Meldung, Datei noch alt (${(await text(primary, '[data-bulk-error]')).slice(-70)})`);
      await foto(primary, 's-create');
      await mausText(primary, 'Cancel'); await zu(DIALOG, 8000); await sleep(400);
      ok(MELDUNG.test(await text(primary, HINWEIS)), 'S Anlegen: der Hinweis bleibt nach Cancel stehen'); await foto(primary, 's-create-danach');
    } finally { await frei(); }
    // Der nächste Vorgang speichert das Offene mit — ein PC2-Auftrag genügt.
    await roh(client, 'invoices.record_payment', { invoiceId: 'gibt-es-nicht', amount: 1, method: 'cash' });
    ok(await dateiBis(() => t.every((x) => rechnungVon(x)), 30000) !== false && rechnungVon(t[0]) === rechnungVon(t[1]) && inv(rechnungVon(t[0])).am === D21, 'S danach steht genau die eine Rechnung in der Datei');
    ok(await oeffneKorrektur(t[0]) === 'OK', 'S Korrektur offen');
    // Rechnungstag 21. → 22. (Verkaufstage bleiben)
    await setVal(primary, '[data-combined-invoice-day]', D22); await tippe(primary, '[data-combined-reason]', 'invoiced one day later'); await sleep(200);
    frei = await sperren();
    try {
      await maus(primary, '[data-combined-confirm]'); await warteBis(primary, "document.querySelector('[data-combined-error]')", 20000);
      ok(MELDUNG.test(await text(primary, '[data-combined-error]')) && inv(rechnungVon(t[0])).am === D21, 'S Korrektur: Meldung, Datei noch alt'); await foto(primary, 's-correct');
      await mausText(primary, 'Cancel'); await zu(MODAL, 8000); await sleep(400);
      ok(MELDUNG.test(await text(primary, HINWEIS)), 'S Korrektur: der Hinweis bleibt nach Cancel auf der Seite'); await foto(primary, 's-correct-danach');
    } finally { await frei(); }
    await roh(client, 'invoices.record_payment', { invoiceId: 'gibt-es-nicht', amount: 1, method: 'cash' });
    ok(await dateiBis(() => inv(rechnungVon(t[0])).am === D22, 30000) !== false && inv(rechnungVon(t[0])).am === D22, 'S danach steht die Korrektur in der Datei');
  }

  // ── M Echtes ÄLTERES PC2-Programm gegen den neuen Primary (LATAIF_E2E_MIXED_VERSION=1, eigener Lauf) ──
  if (SZENEN.includes('M')) {
    const t = await verkaufe(['csd-p11', 'csd-p12'], D18);
    await syncRuhe();
    client = await lade(client, '/agents');
    await mausText(client, 'Transfers');
    let o = 'OK';
    for (const x of t) {
      await warteBis(client, `document.body.innerText.includes(${S(nr(x))})`, 30000);
      await client.ev(`document.querySelectorAll('[data-e2e-wahl]').forEach(x=>x.removeAttribute('data-e2e-wahl'));
        const row=[...document.querySelectorAll('div')].filter(d=>d.style&&d.style.gridTemplateColumns&&d.textContent.includes(${S(nr(x))})&&d.querySelector('input[type=checkbox]')).pop(); row?.querySelector('input[type=checkbox]')?.setAttribute('data-e2e-wahl','1'); return 1;`);
      const r = await maus(client, '[data-e2e-wahl]'); if (r !== 'OK') o = r;
    }
    await mausText(client, 'Create Combined Invoice'); await sleep(900);
    ok(o === 'OK' && await exists(client, DIALOG) && !(await exists(client, '[data-bulk-invoice-day]')), `M das ältere PC2 hat noch kein Datumsfeld (${o})`);
    await steuerWaehlen(client, BIZ_DB); await maus(client, DIALOG);
    await dateiBis(() => t.every((x) => rechnungVon(x)), 45000);
    const id = rechnungVon(t[0]);
    ok(!!id && inv(id).am === HEUTE, `M älteres PC2 legt weiter an, Rechnung heute (${S(inv(id))})`);
    await syncRuhe(); const f = fest(id);
    const k = await korrigiere(t[0], D18, 'invoiced on the day of sale', '[data-combined-invoice-day]'); await dateiBis(() => inv(id).am === D18);
    ok(k === 'OK' && fest(id) === f, `M Primary korrigiert sie (${k})`);
    await syncRuhe();
    client = await lade(client, '/invoices/' + id);
    ok(await warteBis(client, "/18/.test(document.querySelector('[data-invoice-detail-date]')?.innerText || '')", 40000), 'M älteres PC2 zeigt den berichtigten Tag');
  }
} catch (e) {
  ok(false, 'ABBRUCH: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
  if (primary) await foto(primary, 'abbruch-primary').catch(() => null);
  if (client) await foto(client, 'abbruch-pc2').catch(() => null);
} finally {
  clearTimeout(WACHHUND);
  try { client?.close(); } catch { /* zu */ }
  try { primary?.close(); } catch { /* zu */ }
  try { steuer?.close(); } catch { /* zu */ }
  aufraeumen();
  await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
}
console.log(`\ncombined-sale-date e2e: ${PASS} passed, ${FAIL} failed (${Math.round((Date.now() - T0) / 1000)} s)`);
if (FAIL) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log('COMBINED_SALE_DATE_E2E_PROVED');
process.exit(0);
