// RELEASE B — Abschluss-E2E in der ECHTEN isolierten E2E-App (com.lataif.app.e2e, Port 3011): die Primary-Masken der
// Geldvorgänge laufen jetzt in EINER Transaktion. Run: node test/e2e/release-b-final.e2e.mjs (nach dem e2e-Build).
//   A  Rechnung bar bezahlt → Zahlung an der Detailseite löschen: Hauptbuch storniert, Changelog
//   B  Anzahlung 77 mit Hauptbuchfehler mitten im Vorgang (Test-Trigger) → nichts gebucht, Nein an der Maske
//   C  Anzahlung 100 vollständig, dann löschen · D Kommission löschen · E Beenden: Datei = Stand
// Gerüst aus final-date-correction-ui.e2e.mjs. Produktion (com.lataif.app, 3001/3443) bleibt unberührt.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { rmSync, mkdirSync, existsSync, statSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { e2ePreflight } from './_e2e-preflight.mjs';
import { killTestImage, spawnTracked, testProcesses } from './_e2e-process.mjs';
import { maus, tippe } from './_e2e-mouse.mjs';

const REPO = process.cwd();
const APP = join(REPO, 'src-tauri/target/debug/lataif.exe');
const SEED = join(REPO, 'src-tauri/target/debug/examples/e2e_scope_seed.exe');
const IDENT = 'com.lataif.app.e2e';
const CDP_PORT = 9223, PORT = 3011;
const OWNER_EMAIL = 'admin@lataif.com', ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'e2e-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
const RUN = join(os.tmpdir(), 'lataif-final-date-e2e', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const WV2_DIR = join(REAL_LOCALAPPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const PROD_LOCATOR = join(REAL_APPDATA, 'com.lataif.app', 'data-location.json');
function prodDataDb() {
  try { const r = JSON.parse(readFileSync(PROD_LOCATOR, 'utf8')); return r.path || r.root || r.dataRoot ? join(String(r.path || r.root || r.dataRoot), 'lataif.db') : null; }
  catch { return null; }
}

let PASS = 0, FAIL = 0; const fails = []; const MSG = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  ✗ ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const seedTool = (mode, arg) => execFileSync(SEED, [mode, arg ?? SERVER_DB], { env: { ...process.env, E2E_OWNER_PW: OWNER_PW }, encoding: 'utf8' }).trim();
// Bestätigungen (App-Dialog/Plugin) — Antwort wie ein Mensch, Text festhalten.
const antwort = (c, ja) => c.ev(`window.__dlg = window.__dlg || []; window.confirm = async (m) => { window.__dlg.push(String(m)); return ${ja ? 'true' : 'false'}; }; return 'OK';`);

function dbQ(sql, params = [], file = BIZ_DB) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); return db.prepare(sql).all(...params); }
  catch (e) { console.log('      (db) ' + String(e)); return []; }
  finally { try { db?.close(); } catch { /* zu */ } }
}
const one = (sql, p = []) => dbQ(sql, p)[0] || {};
const zahl = (sql, p = []) => Number(Object.values(one(sql, p))[0] ?? 0);

// ── CDP ─────────────────────────────────────────────────────────────────────
class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Page.javascriptDialogOpening') {
        MSG.push(`${m.params.type}: ${m.params.message}`);
        this.ws.send(JSON.stringify({ id: ++this.id, method: 'Page.handleJavaScriptDialog', params: { accept: true } }));
      }
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    });
  }
  async send(method, params = {}) { await this.ready; const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: `(async()=>{ ${expr} })()`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* zu */ } }
}

async function startApp() {
  e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() });
  spawnTracked(APP, [], { env: appEnv(), stdio: 'ignore' });
  const end = Date.now() + 60000; let page = null;
  while (Date.now() < end) {
    try { const l = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); page = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl); if (page) break; } catch { /* noch nicht */ }
    await sleep(400);
  }
  if (!page) throw new Error('app CDP page did not come up');
  const c = new CDP(page.webSocketDebuggerUrl);
  await c.send('Runtime.enable'); await c.send('Page.enable');
  return c;
}
function stopApp() { try { killTestImage('lataif.exe'); } catch { /* weg */ } }
async function waitGoneAndFree() {
  const end = Date.now() + 25000;
  while (Date.now() < end) {
    let n = 0;
    try { n = parseInt(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -State Listen -LocalPort ${PORT} -EA SilentlyContinue).Count`], { encoding: 'utf8' }).trim() || '0', 10); } catch { n = 0; }
    if (!n) return true;
    await sleep(500);
  }
  return false;
}
async function stopUndWeg() { stopApp(); await waitGoneAndFree(); const end = Date.now() + 20000; while (Date.now() < end && testProcesses('lataif.exe').length) await sleep(400); await sleep(1500); }
async function waitInvoke(c) {
  const end = Date.now() + 60000;
  while (Date.now() < end) { if (await c.ev('return !!(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);')) return; await sleep(400); }
  throw new Error('no invoke');
}

// ── Klick-Helfer ────────────────────────────────────────────────────────────
const q = (sel) => `document.querySelector(${S(sel)})`;
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const klick = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; e.click(); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].filter(x=>x.textContent.trim()===${S(t)}).pop(); if(!b) return 'NO:'+${S(t)}; if (b.disabled) return 'DISABLED'; b.click(); return 'OK';`);
const setVal = (c, sel, v) => c.ev(`const e=[...document.querySelectorAll(${S(sel)})].pop(); if(!e) return 'NO:'+${S(sel)}; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const setByLabel = (c, label, v) => c.ev(
  `const l=[...document.querySelectorAll('label')].filter(x=>x.textContent.trim().replace(/\\*$/,'').trim()===${S(label)}).pop();`
  + `if(!l) return 'NO-LABEL:'+${S(label)}; const e=l.parentElement.querySelector('input,textarea'); if(!e) return 'NO-INPUT';`
  + `const p=e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;`
  + `Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const waehleNth = (c, eintrag, nr, wert) => c.ev(
  `const l=[...document.querySelectorAll('select')].filter(x=>[...x.options].some(o=>o.textContent.includes(${S(eintrag)})));`
  + `const s=l[${nr}]; if(!s) return 'NO-SELECT:'+${S(eintrag)}+'#'+${nr}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s, ${S(wert)});`
  + `s.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const setNth = (c, sel, nr, v) => c.ev(
  `const e=document.querySelectorAll(${S(sel)})[${nr}]; if(!e) return 'NO:'+${S(sel)}+'#'+${nr};`
  + `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const alleOk = (r) => { const b = r.filter((x) => x !== 'OK'); return b.length ? 'FELD:' + b.join(',') : 'OK'; };
async function warteBis(c, ausdruck, t = 30000) {
  const end = Date.now() + t;
  while (Date.now() < end) { if (await c.ev(`return !!(${ausdruck});`)) return true; await sleep(350); }
  return false;
}
async function warteAuf(pruefe, t = 20000) { const end = Date.now() + t; while (Date.now() < end) { if (pruefe()) return true; await sleep(400); } return pruefe(); }
const geh = (c, route) => c.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`);
async function gehFrisch(c, route) { await geh(c, '/tasks'); await sleep(700); await geh(c, route); await sleep(1200); }
async function ssPick(c, placeholder, optionId, nr = -1) {
  const a = await c.ev(`const l=[...document.querySelectorAll('[data-ss-trigger=${S(placeholder)}]')]; const e=${nr}<0?l[l.length-1]:l[${nr}]; if(!e) return 'NO'; e.click(); return 'OK';`);
  if (a !== 'OK') return 'KEIN-AUSLOESER:' + placeholder;
  if (!(await warteBis(c, `document.querySelector('[data-ss-option=${S(optionId)}]')`, 10000))) return 'KEIN-EINTRAG:' + optionId;
  await c.ev(`document.querySelector('[data-ss-option=${S(optionId)}]').click(); return 1;`);
  await sleep(300);
  return 'OK';
}
async function nummerWahl(c) {
  if (!(await warteBis(c, q('[data-final-number-confirm]'), 15000))) return 'KEIN-NUMMERNDIALOG';
  const r = [await klick(c, '[data-final-number-normal]')]; await sleep(250);
  r.push(await klick(c, '[data-final-number-confirm]'));
  return alleOk(r);
}
const fehlerText = (c) => c.ev(`const e=[...document.querySelectorAll('[data-save-error],[role=alert]')].map(x=>x.textContent.trim()).filter(Boolean); const red=[...document.querySelectorAll('div')].filter(d=>d.children.length<=2 && /rgb\\(220, 38, 38\\)|#DC2626/i.test(getComputedStyle(d).color) && (d.textContent||'').length>20).map(d=>d.textContent.trim()); return [...e, ...red].join(' | ').slice(0, 400);`);
const pageText = (c) => c.ev('return document.body.innerText;');

// ── Anmelden ────────────────────────────────────────────────────────────────
async function waitFor(c, sel, t = 45000) { const end = Date.now() + t; while (Date.now() < end) { if (await exists(c, sel)) return true; await sleep(300); } throw new Error('waitFor ' + sel); }
async function frontendLogin(c) {
  await waitFor(c, 'input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'E2E Co');
    await setVal(c, 'input[placeholder="e.g. Main Store"]', 'E2E Branch');
    await clickText(c, 'Next'); await waitFor(c, 'input[placeholder="Full name"]');
    await setVal(c, 'input[placeholder="Full name"]', 'E2E Admin');
    await setVal(c, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
    await setVal(c, 'input[placeholder="Choose a password"]', ONBOARD_PW);
    await clickText(c, 'Next'); await waitFor(c, 'input[placeholder="10"]');
    await setVal(c, 'input[placeholder="10"]', '10');
    await c.ev("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;");
  } else {
    await setVal(c, 'input[type="email"]', OWNER_EMAIL);
    await setVal(c, 'input[type="password"]', ONBOARD_PW);
    await c.ev("[...document.querySelectorAll('button')].find(b=>/sign in/i.test(b.textContent))?.click(); return 1;");
  }
  await waitFor(c, 'a[href="/settings"]', 30000);
}
async function ensureSignedIn(c) {
  const end = Date.now() + 150000;
  while (Date.now() < end) {
    if (await exists(c, 'a[href="/settings"]')) return true;
    if (await exists(c, 'input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]')) { try { await frontendLogin(c); return true; } catch { await sleep(1000); } }
    await sleep(400);
  }
  throw new Error('app shell never appeared');
}

// ── Testdaten (isoliert, bei gestoppter App) ────────────────────────────────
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
  db.prepare(`INSERT INTO ${tabelle} (${nutzbar.join(', ')}) VALUES (${nutzbar.map(() => '?').join(', ')})`).run(...nutzbar.map((k) => daten[k] === undefined ? null : daten[k]));
}
function seedBusiness() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
    const now = new Date().toISOString();
    if (!db.prepare("SELECT id FROM categories WHERE id = 'cat-watch'").get()) {
      insert(db, 'categories', { id: 'cat-watch', branch_id, name: 'Watch', icon: 'Watch', color: '#000', attributes: '[]', scope_options: '[]', condition_options: '[]', active: 1, sort_order: 0, created_at: now, updated_at: now });
    }
    insert(db, 'customers', { id: 'rb-k1', branch_id, first_name: 'Layla', last_name: 'Release', country: 'BH', language: 'en', vip_level: 'NONE', preferences: '[]', customer_type: 'PRIVATE', sales_stage: 'active', created_at: now, updated_at: now });
    insert(db, 'customers', { id: 'rb-k2', branch_id, first_name: 'Omar', last_name: 'Kommission', country: 'BH', language: 'en', vip_level: 'NONE', preferences: '[]', customer_type: 'PRIVATE', sales_stage: 'active', created_at: now, updated_at: now });
    insert(db, 'products', { id: 'rb-inv', branch_id, category_id: 'cat-watch', brand: 'Omega', name: 'Speedmaster Release B', sku: 'RB-INV', condition: 'Pre-Owned', scope_of_delivery: '[]', purchase_price: 400, purchase_currency: 'BHD', planned_sale_price: 1000, stock_status: 'in_stock', tax_scheme: 'MARGIN', days_in_stock: 0, quantity: 1, images: '[]', attributes: '{"dial":"Black","material":"Steel"}', source_type: 'OWN', created_at: now, updated_at: now });
    insert(db, 'stock_lots', { id: 'lot-rb-inv', branch_id, product_id: 'rb-inv', unit_cost: 400, qty_total: 1, qty_remaining: 1, status: 'ACTIVE', acquired_at: now, created_at: now });
    insert(db, 'orders', { id: 'rb-ord', branch_id, order_number: 'ORD-RB-1', customer_id: 'rb-k1', status: 'pending', agreed_price: 1000, deposit_amount: 0, created_at: now, updated_at: now });
    insert(db, 'products', { id: 'rb-con-p', branch_id, category_id: 'cat-watch', brand: 'Patek', name: 'Nautilus Kommission', sku: 'RB-CON', condition: 'Pre-Owned', scope_of_delivery: '[]', purchase_price: 0, purchase_currency: 'BHD', stock_status: 'consignment', tax_scheme: 'MARGIN', days_in_stock: 0, quantity: 1, images: '[]', attributes: '{}', source_type: 'CONSIGNMENT', created_at: now, updated_at: now });
    insert(db, 'consignments', { id: 'rb-con', branch_id, consignment_number: 'CON-RB-1', consignor_id: 'rb-k2', product_id: 'rb-con-p', agreed_price: 1000, commission_rate: 20, status: 'active', created_at: now, updated_at: now });
    // Der Plattenfehler mitten im Vorgang: die Hauptbuchzeile einer Anzahlung über 77 BHD scheitert.
    db.exec(`CREATE TRIGGER IF NOT EXISTS rb_e2e_fail BEFORE INSERT ON ledger_entries
      WHEN NEW.source_module = 'ORDER_PAYMENT' AND NEW.amount = 77 BEGIN SELECT RAISE(ABORT, 'RB-E2E Fehler mitten im Vorgang'); END;`);
  } finally { try { db.close(); } catch { /* zu */ } }
}
const log = (t, id) => zahl('SELECT COUNT(*) AS n FROM sync_changelog WHERE table_name = ? AND record_id = ?', [t, id]);
const netto = (mod, sid) => Math.round(zahl("SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),0) AS n FROM ledger_entries WHERE source_module = ? AND source_id = ? AND account = 'CASH'", [mod, sid]) * 1000) / 1000;

async function rechnungHeute(c) {
  await gehFrisch(c, '/invoices/new');
  if (!(await warteBis(c, q('[data-ss-trigger="Search clients..."]'), 20000))) return 'KEINE-MASKE';
  const r = [await ssPick(c, 'Search clients...', 'rb-k1'), await ssPick(c, 'Pick product...', 'rb-inv')];
  await sleep(500);
  r.push(await klick(c, '[data-invoice-pay-method="cash"]')); r.push(await klick(c, '[data-invoice-pay-full]'));
  await sleep(400);
  r.push(await klick(c, '[data-invoice-save]'));
  if (r.every((x) => x === 'OK')) { await sleep(600); if (await exists(c, '[data-final-number-confirm]')) r.push(await nummerWahl(c)); }
  return alleOk(r);
}
async function anzahlung(c, betrag) {
  await gehFrisch(c, '/orders/rb-ord');
  if (!(await warteBis(c, `[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Add Payment')`, 20000))) return 'KEIN-KNOPF';
  const r = [await c.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Add Payment').click(); return 'OK';`)];
  await sleep(500);
  r.push(await setByLabel(c, 'AMOUNT (BHD)', String(betrag))); await sleep(300);
  r.push(await maus(c, '[data-save-order-payment]'));
  await sleep(2500);
  return alleOk(r);
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('RELEASE B — Abschluss-E2E in der isolierten E2E-App\n');
const prodMtime = (f) => (f && existsSync(f) ? statSync(f).mtimeMs : 0);
const PROD_DB_FILE = prodDataDb();
const PROD_BEFORE = { data: prodMtime(PROD_DB_FILE), appdata: prodMtime(PROD_LOCATOR) };
let c;
try {
  stopApp(); await waitGoneAndFree();
  rmSync(APP_DATA_DIR, { recursive: true, force: true }); rmSync(WV2_DIR, { recursive: true, force: true });
  mkdirSync(APP_DATA_DIR, { recursive: true }); mkdirSync(join(RUN, 'tmp'), { recursive: true });
  ok(seedTool('seed-primary') === 'SEED_PRIMARY_OK', 'SETUP isolierter Server als Primary (Owner = ADMIN)');
  c = await startApp(); await waitInvoke(c); await ensureSignedIn(c);
  c.close(); stopApp(); await waitGoneAndFree();
  seedBusiness();
  c = await startApp(); await waitInvoke(c); await ensureSignedIn(c); await sleep(1500);
  await antwort(c, true);

  // A — Rechnung voll bezahlt, dann die Zahlung an der Detailseite löschen (InvoiceDetail → deleteInvoicePaymentOnPrimary)
  {
    const m = await rechnungHeute(c);
    await warteAuf(() => !!one("SELECT invoice_id FROM invoice_lines WHERE product_id = 'rb-inv'").invoice_id);
    const RID = one("SELECT invoice_id FROM invoice_lines WHERE product_id = 'rb-inv'").invoice_id;
    const PID = one('SELECT id FROM payments WHERE invoice_id = ?', [RID]).id;
    ok(!!RID && !!PID && netto('PAYMENT', PID) > 0, `A1 Rechnung über /invoices/new mit Barzahlung (${m}; Kasse ${netto('PAYMENT', PID)})`);
    await gehFrisch(c, `/invoices/${RID}`);
    await warteBis(c, `[...document.querySelectorAll('button')].some(b=>b.textContent.includes('Manage payments'))`, 15000);
    await c.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Manage payments'))?.click(); return 1;`);
    await warteBis(c, `[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='×')`, 15000);
    const k = await c.ev(`const b=[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='×').pop(); if(!b) return 'NO'; b.click(); return 'OK';`);
    ok(await warteAuf(() => zahl('SELECT COUNT(*) AS n FROM payments WHERE id = ?', [PID]) === 0, 20000),
      `A2 Zahlung gelöscht (Klick ${k})`);
    ok(netto('PAYMENT', PID) === 0 && log('payments', PID) >= 2 && zahl('SELECT paid_amount AS n FROM invoices WHERE id = ?', [RID]) === 0,
      `A3 Hauptbuch storniert (Kasse netto ${netto('PAYMENT', PID)}), Rechnung offen, Löschung im Changelog (${log('payments', PID)})`);
  }

  // B — Anzahlung über 77: das Hauptbuch scheitert mitten im Vorgang → nichts gebucht, Nein an der Maske
  {
    const vorher = S([dbQ("SELECT * FROM order_payments WHERE order_id = 'rb-ord'"), log('orders', 'rb-ord'), zahl('SELECT COUNT(*) AS n FROM ledger_entries'), zahl('SELECT COUNT(*) AS n FROM sync_changelog')]);
    const m = await anzahlung(c, 77);
    await sleep(1500);
    const err = await fehlerText(c);
    const nachher = S([dbQ("SELECT * FROM order_payments WHERE order_id = 'rb-ord'"), log('orders', 'rb-ord'), zahl('SELECT COUNT(*) AS n FROM ledger_entries'), zahl('SELECT COUNT(*) AS n FROM sync_changelog')]);
    ok(m === 'OK' && nachher === vorher && /RB-E2E|fail|error|nicht/i.test(err),
      `B1 Fehler mitten im Vorgang: keine Anzahlung, kein Hauptbuch, kein Changelog; Maske zeigt „${err.slice(0, 120)}"`);
    MSG.push('B1 ' + err.slice(0, 200));
  }
  // C — Anzahlung über 100 gelingt vollständig, dann an der Detailseite löschen
  {
    const m = await anzahlung(c, 100);
    ok(await warteAuf(() => zahl("SELECT COUNT(*) AS n FROM order_payments WHERE order_id = 'rb-ord'") === 1, 20000), `C1 Anzahlung 100 gebucht (${m})`);
    const OP = one("SELECT id FROM order_payments WHERE order_id = 'rb-ord'").id;
    ok(netto('ORDER_PAYMENT', OP) === 100 && log('order_payments', OP) === 1, `C2 Hauptbuch Kasse +100, Changelog-Eintrag (${log('order_payments', OP)})`);
    await gehFrisch(c, '/orders/rb-ord');
    await warteBis(c, `[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Delete')`, 15000);
    const k = await c.ev(`const b=[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='Delete').pop(); if(!b) return 'NO'; b.click(); return 'OK';`);
    ok(await warteAuf(() => zahl("SELECT COUNT(*) AS n FROM order_payments WHERE order_id = 'rb-ord'") === 0, 20000)
      && netto('ORDER_PAYMENT', OP) === 0 && log('order_payments', OP) === 2, `C3 Anzahlung gelöscht, Hauptbuch netto 0, Löschung im Changelog (Klick ${k})`);
  }
  // D — Kommission löschen (ConsignmentDetail → deleteConsignmentOnPrimary)
  {
    await gehFrisch(c, '/consignments/rb-con');
    await warteBis(c, `[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Delete')`, 15000);
    const r = [await c.ev(`const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Delete'); if(!b) return 'NO'; b.click(); return 'OK';`)];
    await sleep(600);
    r.push(await c.ev(`const b=[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='Delete').pop(); if(!b) return 'NO'; b.click(); return 'OK';`));
    ok(await warteAuf(() => zahl("SELECT COUNT(*) AS n FROM consignments WHERE id = 'rb-con'") === 0, 20000)
      && one("SELECT stock_status FROM products WHERE id = 'rb-con-p'").stock_status === 'in_stock'
      && log('consignments', 'rb-con') >= 1 && log('products', 'rb-con-p') >= 1,
      `D1 Kommission gelöscht, Artikel eigener Bestand, beides im Changelog (${alleOk(r)})`);
  }
  // E — Neustart: alles durabel
  c.close(); stopApp(); await waitGoneAndFree();
  ok(zahl("SELECT COUNT(*) AS n FROM order_payments WHERE order_id = 'rb-ord'") === 0 && zahl("SELECT COUNT(*) AS n FROM consignments WHERE id = 'rb-con'") === 0
    && zahl("SELECT COUNT(*) AS n FROM ledger_entries WHERE source_module = 'ORDER_PAYMENT' AND amount = 77") === 0,
    'E1 nach dem Beenden: Datei zeigt denselben Stand, keine 77er-Buchung');
} catch (e) {
  FAIL++; fails.push('suite error: ' + (e && e.message ? e.message : String(e)));
  console.log('E2E ERROR:', e && e.stack ? e.stack : e);
} finally {
  stopApp(); await waitGoneAndFree();
}
ok(prodMtime(PROD_DB_FILE) === PROD_BEFORE.data && prodMtime(PROD_LOCATOR) === PROD_BEFORE.appdata,
  `ISOLATION Produktionsdatenbank und Produktions-Zeiger unverändert (Änderungszeit; ${PROD_DB_FILE || 'kein Zeiger gefunden'})`);
console.log('\nMeldungen/Dialoge:'); for (const m of MSG) console.log('   · ' + m);
console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — Release B Abschluss-E2E: ${PASS} passed, ${FAIL} failed`);
if (FAIL) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
