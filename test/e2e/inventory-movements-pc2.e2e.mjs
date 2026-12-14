// UX-0136 Nr. 8 — Inventory-Report Bewegungen: Primary und PC2 zeigen dieselben Bestandskorrekturen (PC2 über stock_adjustments.period.get).
// Zwei-App-E2E (isoliert com.lataif.app.e2e, Port 3011). Run: node test/e2e/inventory-movements-pc2.e2e.mjs (nach dem e2e-Build).
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, closeTestWindow, startedPids } from './_e2e-process.mjs';
import { maus, mausText, tippe, waehle } from './_e2e-mouse.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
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

const RUN = join(os.tmpdir(), 'lataif-invmoves', 'run-' + Date.now());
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
// Seed: ein eigener Artikel, ein Kommissionsartikel; drei gebuchte Bestandskorrekturen im laufenden Monat
// (ISSUE, RECEIPT, CORRECTION), eine stornierte und eine aus dem Vorjahr — die beiden letzten dürfen nirgends erscheinen.
const NOWISO = new Date().toISOString();
const TODAY = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
const OLD_DAY = `${new Date().getFullYear() - 1}-06-15`;
const P_OWN = 'mv-own', P_CON = 'mv-con';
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
function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
    const now = NOWISO;
    if (!db.prepare("SELECT id FROM categories WHERE id = 'cat-watch'").get()) {
      insert(db, 'categories', { id: 'cat-watch', branch_id, name: 'Watch', icon: 'Watch', color: '#000', attributes: '[]', scope_options: '[]', condition_options: '[]', active: 1, sort_order: 0, created_at: now, updated_at: now });
    }
    for (const [id, src, price] of [[P_OWN, 'OWN', 100], [P_CON, 'CONSIGNMENT', 40]]) {
      insert(db, 'products', { id, branch_id, category_id: 'cat-watch', brand: 'Rolex', name: 'MV ' + id, sku: id.toUpperCase(), condition: 'Pre-Owned', scope_of_delivery: '[]',
        purchase_price: price, purchase_currency: 'BHD', planned_sale_price: 500, stock_status: 'in_stock', tax_scheme: 'MARGIN', days_in_stock: 0, quantity: 5,
        images: '[]', attributes: '{}', source_type: src, created_at: now, updated_at: now });
    }
    const adj = (id, pid, direction, quantity, before, after, business_date, status = 'POSTED') => insert(db, 'stock_adjustments', {
      id, branch_id, adjustment_number: 'ADJ-E2E-' + id, product_id: pid, direction, quantity, qty_before: before, qty_after: after,
      accounting: 'ACCOUNTING_RECONCILIATION_PENDING', value_booked: 0, lots_json: '[]', reason_category: 'OTHER', reason: 'e2e',
      business_date, status, action_id: 'act-' + id, payload_hash: 'h-' + id, created_by: 'e2e', created_at: now, revision: 0,
    });
    adj('a1', P_OWN, 'ISSUE', 2, 7, 5, TODAY);
    adj('a2', P_OWN, 'RECEIPT', 1, 4, 5, TODAY);
    adj('a3', P_CON, 'CORRECTION', 3, 8, 5, TODAY);
    adj('a4', P_OWN, 'ISSUE', 1, 6, 5, TODAY, 'CANCELLED');
    adj('a5', P_OWN, 'ISSUE', 4, 9, 5, OLD_DAY);
  } finally { try { db.close(); } catch { /* zu */ } }
}

// Inventory-Report öffnen (laufender Monat) und Summen + Zeilen der Bewegungen lesen.
async function bewegungen(c) {
  await gehFrisch(c, '/business-reports');
  await warteBis(c, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Inventory')`, 40000);
  await mausText(c, 'Inventory');
  await warteBis(c, q('[data-report-movements="ADJUSTMENT"]'), 30000);
  // Fernantworten abwarten (PC2): bis die Korrekturen da sind, längstens 20 s.
  await warteBis(c, `document.querySelectorAll('[data-report-movements="ADJUSTMENT"] [data-report-movement]').length >= 3`, 20000);
  await sleep(1200);
  return JSON.parse(await c.ev(`return JSON.stringify([...document.querySelectorAll('[data-report-movements]')].map(s => ({
    k: s.getAttribute('data-report-movements'),
    sum: s.querySelector('[data-report-movements-sum]')?.getAttribute('data-report-movements-sum') || '',
    rows: [...s.querySelectorAll('[data-report-movement]')].map(r => r.getAttribute('data-report-movement') + '=' + r.textContent.replace(/\\s+/g, ' ').trim()),
  })));`));
}
const zustand = () => S([dbQ(BIZ_DB, 'SELECT id, status, quantity, qty_after, revision FROM stock_adjustments ORDER BY id'),
  dbQ(BIZ_DB, 'SELECT id, quantity, purchase_price, stock_status FROM products ORDER BY id'),
  dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM ledger_entries')]);

let primary = null, client = null;
const VOR = {};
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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'MV Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'MV Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'MV Admin');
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
  const VORHER = zustand();

  // ── 1 PRIMARY: Bewegungen lokal ────────────────────────────────────────────────────────────────────────────────
  const prim = await bewegungen(primary);
  const pAdj = prim.find((s) => s.k === 'ADJUSTMENT') || { rows: [], sum: '' };
  ok(pAdj.rows.length === 3 && pAdj.rows.every((r) => /^adj:a[123]=/.test(r)),
    `1 PRIMARY drei gebuchte Korrekturen im Zeitraum, ohne Storno und Vorjahr (${S(pAdj.rows.map((r) => r.split('=')[0]))})`);
  // eigen: −2 + 1 = −1 Stück × 100 = −100; Kommission: 5 − 8 = −3 Stück × 40 = −120
  ok(pAdj.sum === '-1|-100.000|-3|-120.000', `1 PRIMARY Summen eigen/Kommission (${pAdj.sum})`);

  // ── 2 PC2: dieselbe Seite über den Primary ────────────────────────────────────────────────────────────────────
  const cmdsVor = (await befehle(client)).length;
  const pc2 = await bewegungen(client);
  const cmds = (await befehle(client)).slice(cmdsVor).map((x) => x.op);
  ok(cmds.includes('stock_adjustments.period.get'), `2 PC2 fragt stock_adjustments.period.get beim Primary (${S([...new Set(cmds)])})`);
  ok(S(pc2) === S(prim), `2 PC2 zeigt in allen fünf Abschnitten genau dasselbe wie der Primary (${S(pc2.map((s) => s.k + ':' + s.sum))})`);
  ok(!(await client.ev(`return document.body.innerText.includes('only listed on the main PC');`)), '2 PC2 kein Hinweis „only listed on the main PC" mehr');
  const dbHits = JSON.parse(await client.ev('return JSON.stringify(window.__dbHits || []);'));
  ok(dbHits.length === 0, `2 PC2 greift nicht auf eine lokale Datenbank (${S(dbHits.slice(0, 2))})`);

  // ── 3 Nur lesen: nichts verändert, kein Schreibbefehl ─────────────────────────────────────────────────────────
  const reg = readFileSync(join(process.cwd(), 'src', 'core', 'bridge', 'command-registry.ts'), 'utf8');
  const MUT = new Set((reg.slice(reg.indexOf('ALLOWED_MUTATIONS'), reg.indexOf('];', reg.indexOf('ALLOWED_MUTATIONS'))).match(/'[a-z_.]+'/g) || []).map((x) => x.slice(1, -1)));
  const schreib = cmds.filter((o) => MUT.has(o));
  ok(schreib.length === 0, `3 PC2 schickt beim Report keinen Schreibbefehl (${S(schreib)})`);
  await spuelen(primary).catch(() => null); await sleep(800);
  ok(zustand() === VORHER, '3 Korrekturen, Artikel und Hauptbuch am Primary unverändert');

} catch (e) {
  FAIL++; fails.push('harness: ' + (e?.message ?? e)); console.error(e);
} finally {
  clearTimeout(WACHHUND);
  try { primary?.close(); client?.close(); } catch { /* zu */ }
  aufraeumen();
  await waitTestImageGone('lataif.exe').catch(() => null); await waitTestImageGone('lataif-e2e-client.exe').catch(() => null);
  try { rmSync(RUN, { recursive: true, force: true }); } catch { /* bleibt */ }
  console.log(`\nINVENTORY MOVEMENTS (Primary + PC2): ${PASS} passed, ${FAIL} failed`);
  if (FAIL > 0) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
  console.log('INVENTORY_MOVEMENTS_PC2_E2E_PROVED');
}
