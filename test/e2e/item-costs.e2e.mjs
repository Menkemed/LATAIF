// ADDITIONAL COSTS & ITEM HISTORY — Zwei-App-E2E (Primary + PC2, isoliert com.lataif.app.e2e, Port 3011). Run: node test/e2e/item-costs.e2e.mjs (nach dem e2e-Build).
// 1 Primary Add cost über zwei Artikel  2 PC2 Add cost  3 PC2 Link expense  4 PC2 Work without cost  5 PC2 Remove (Ausgabe storniert)
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, closeTestWindow, startedPids } from './_e2e-process.mjs';
import { maus, mausText, tippe, waehle } from './_e2e-mouse.mjs';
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

const RUN = join(os.tmpdir(), 'lataif-itemcosts', 'run-' + Date.now());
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
// Seed: zwei Artikel im Bestand (je ein Los zu 100) und eine offene Ausgabe zum Verknüpfen.
const NOWISO = new Date().toISOString();
const P1 = 'ic-p1', P2 = 'ic-p2', EXP_LINK = 'ic-exp-link';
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
    for (const id of [P1, P2]) {
      insert(db, 'products', { id, branch_id, category_id: 'cat-watch', brand: 'Rolex', name: 'IC ' + id, sku: id.toUpperCase(), condition: 'Pre-Owned', scope_of_delivery: '[]',
        purchase_price: 100, purchase_currency: 'BHD', planned_sale_price: 500, stock_status: 'in_stock', tax_scheme: 'MARGIN', days_in_stock: 0, quantity: 1,
        images: '[]', attributes: '{}', source_type: 'OWN', created_at: now, updated_at: now });
      insert(db, 'stock_lots', { id: 'lot-' + id, branch_id, product_id: id, unit_cost: 100, qty_total: 1, qty_remaining: 1, status: 'ACTIVE', acquired_at: now, created_at: now });
    }
    insert(db, 'expenses', { id: EXP_LINK, branch_id, expense_number: 'EXP-2026-IC001', category: 'Transport', amount: 25, payment_method: 'bank',
      expense_date: now.slice(0, 10), description: 'courier to Dubai', status: 'PENDING', paid_amount: 0, created_at: now });
  } finally { try { db.close(); } catch { /* zu */ } }
}

const eintraege = (pid) => dbQ(BIZ_DB, `SELECT id, amount AS a, origin AS o, status AS s, expense_id AS x, category AS c, remove_reason AS g FROM item_cost_entries WHERE product_id = ? ORDER BY created_at, id`, [pid]);
const ausgabe = (id) => dbQ(BIZ_DB, 'SELECT amount AS a, status AS s, category AS c, related_module AS m FROM expenses WHERE id = ?', [id])[0] || {};
const artikel = (pid) => S(dbQ(BIZ_DB, `SELECT p.purchase_price AS pp, p.stock_status AS st, l.unit_cost AS uc, l.qty_remaining AS q FROM products p JOIN stock_lots l ON l.product_id = p.id WHERE p.id = ?`, [pid]));
const saldo = () => Math.round(Number(dbQ(BIZ_DB, "SELECT SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END) AS s FROM ledger_entries")[0]?.s || 0) * 1000) / 1000;
const zusatz = (c) => c.ev(`const t=[...document.querySelectorAll('[data-item-cost-summary] > div')].find(d=>d.textContent.includes('Total Additional Expenses')); return t ? t.textContent : '';`);

async function karte(c, pid) {
  await gehFrisch(c, `/collection/${pid}`);
  return warteBis(c, q('[data-item-cost-add]'), 40000);
}
async function maske(c, knopf) {
  const r = [await maus(c, knopf)];
  r.push((await warteBis(c, q('[data-item-cost-save]'), 10000)) ? 'OK' : 'KEINE-MASKE');
  return r;
}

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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'IC Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'IC Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'IC Admin');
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
  VOR.p1 = artikel(P1); VOR.p2 = artikel(P2);

  // ── 1 PRIMARY: Add cost (Shipping 30) gleich auf zwei Artikel verteilt, offen ────────────────────────────────────
  let exp1 = null;
  {
    const da = await karte(primary, P1);
    const r = da ? await maske(primary, '[data-item-cost-add]') : ['KEINE-KARTE'];
    r.push(await tippe(primary, '[data-item-cost-description]', 'DHL to Geneva'));
    r.push(await tippe(primary, '[data-item-cost-amount]', '30'));
    r.push(await tippe(primary, '[data-item-cost-other]', P2.toUpperCase()));
    await sleep(1800);
    r.push(await mausText(primary, 'Add item'));
    const zwei = await warteBis(primary, `document.querySelectorAll('[data-item-cost-split]').length === 1`, 8000);
    r.push(zwei ? 'OK' : 'KEIN-ZWEITER-ARTIKEL');
    r.push(await maus(primary, '[data-item-cost-save]'));
    const gebucht = await warteAuf(() => eintraege(P1).length === 1 && eintraege(P2).length === 1);
    const e1 = eintraege(P1)[0] || {}, e2 = eintraege(P2)[0] || {};
    exp1 = e1.x || null;
    const x = exp1 ? ausgabe(exp1) : {};
    ok(alleOk(r) === 'OK' && gebucht, `1 PRIMARY Add cost über zwei Artikel (echte Maus/Tastatur) (${alleOk(r)})`);
    ok(e1.a === 15 && e2.a === 15 && e1.x === e2.x && e1.o === 'CREATED' && x.a === 30 && x.c === 'Transport' && x.m === 'item_cost',
      `1 EINE Ausgabe 30 (Transport, item_cost), gleich verteilt 15/15 (${S([e1, e2, x])})`);
    ok(artikel(P1) === VOR.p1 && artikel(P2) === VOR.p2 && saldo() === 0,
      `1 Einkaufspreis, Lagerwert und Los unverändert, Hauptbuch ausgeglichen (${artikel(P1)})`);
    await warteBis(primary, `/15\\.000/.test(${q('[data-item-cost-summary]')}?.textContent || '')`, 8000);
    ok(/15\.000/.test(await zusatz(primary)), `1 Übersicht Primary: Zusatzkosten 15.000 (${await zusatz(primary)})`);
  }

  // ── 2 PC2: Add cost (Polishing 12) nur an P1 ──────────────────────────────────────────────────────────────────────
  let polish = null;
  {
    const da = await karte(client, P1);
    const r = da ? await maske(client, '[data-item-cost-add]') : ['KEINE-KARTE'];
    r.push(await waehle(client, '[data-item-cost-category]', 'POLISHING'));
    r.push(await tippe(client, '[data-item-cost-description]', 'case polished'));
    r.push(await tippe(client, '[data-item-cost-amount]', '12'));
    await sleep(300);
    r.push(await maus(client, '[data-item-cost-save]'));
    await spuelen(primary).catch(() => null);
    const da2 = await warteAuf(() => eintraege(P1).length === 2);
    polish = eintraege(P1).find((e) => e.c === 'POLISHING') || {};
    const x = polish.x ? ausgabe(polish.x) : {};
    if (!da2) console.log('      Maske: ' + await client.ev("return JSON.stringify({ m: document.querySelector('[data-item-cost-msg]')?.textContent || '', a: window.__alerts, cmds: window.__cmds });"));
    ok(alleOk(r) === 'OK' && da2 && polish.a === 12 && polish.o === 'CREATED' && x.a === 12 && x.c === 'RepairCosts',
      `2 PC2 Add cost Polishing 12 über den Primary (${alleOk(r)}, ${S([polish, x])})`);
  }

  // ── 3 PC2: bestehende Ausgabe verknüpfen (EXP-2026-IC001, 25) ────────────────────────────────────────────────────
  {
    const r = await maske(client, '[data-item-cost-link]');
    const hatWahl = await warteBis(client, `[...(${q('[data-item-cost-expense]')}?.options || [])].some(o => o.value === ${S(EXP_LINK)})`, 10000);
    r.push(hatWahl ? 'OK' : 'KEINE-AUSGABE-ZUR-WAHL');
    r.push(await waehle(client, '[data-item-cost-expense]', EXP_LINK));
    r.push(await tippe(client, '[data-item-cost-description]', 'courier share'));
    await sleep(300);
    r.push(await maus(client, '[data-item-cost-save]'));
    await spuelen(primary).catch(() => null);
    const da = await warteAuf(() => eintraege(P1).some((e) => e.x === EXP_LINK));
    const e = eintraege(P1).find((x) => x.x === EXP_LINK) || {};
    ok(alleOk(r) === 'OK' && da && e.o === 'LINKED' && e.a === 25 && ausgabe(EXP_LINK).a === 25 && ausgabe(EXP_LINK).s !== 'CANCELLED',
      `3 PC2 Link expense: Eintrag LINKED 25, Ausgabe unverändert (${alleOk(r)}, ${S(e)})`);
  }

  // ── 4 PC2: Arbeit ohne Kosten ────────────────────────────────────────────────────────────────────────────────────
  {
    const vorAusgaben = dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM expenses')[0]?.n;
    const r = await maske(client, '[data-item-cost-note]');
    r.push(await tippe(client, '[data-item-cost-description]', 'bracelet cleaned in house'));
    await sleep(300);
    r.push(await maus(client, '[data-item-cost-save]'));
    await spuelen(primary).catch(() => null);
    const da = await warteAuf(() => eintraege(P1).some((e) => e.o === 'NOTE'));
    const e = eintraege(P1).find((x) => x.o === 'NOTE') || {};
    ok(alleOk(r) === 'OK' && da && e.a === 0 && !e.x && dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM expenses')[0]?.n === vorAusgaben,
      `4 PC2 Work without cost: Eintrag ohne Betrag, keine Ausgabe (${alleOk(r)}, ${S(e)})`);
  }

  // ── 5 PC2: Polishing entfernen (mit Grund) → eigene Ausgabe storniert ────────────────────────────────────────────
  {
    await karte(client, P1);
    const sel = `[data-item-cost-id="${polish?.id}"] [data-item-cost-remove]`;
    const r = [(await warteBis(client, q(sel), 15000)) ? 'OK' : 'KEIN-ENTFERNEN'];
    r.push(await maus(client, sel));
    r.push((await warteBis(client, q('[data-item-cost-reason]'), 10000)) ? 'OK' : 'KEIN-DIALOG');
    r.push(await tippe(client, '[data-item-cost-reason]', 'booked twice'));
    await sleep(300);
    r.push(await maus(client, '[data-item-cost-confirm-remove]'));
    await spuelen(primary).catch(() => null);
    const weg = await warteAuf(() => (eintraege(P1).find((e) => e.id === polish?.id) || {}).s === 'REMOVED');
    const e = eintraege(P1).find((x) => x.id === polish?.id) || {};
    ok(alleOk(r) === 'OK' && weg && e.g === 'booked twice' && ausgabe(polish?.x).s === 'CANCELLED' && saldo() === 0,
      `5 PC2 Remove: Eintrag REMOVED mit Grund, eigene Ausgabe storniert, Hauptbuch ausgeglichen (${alleOk(r)}, ${S([e, ausgabe(polish?.x)])})`);
    ok(dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_type = 'item_cost'")[0]?.n >= 5, '5 Audit: Anlegen, Verknüpfen, Arbeit und Entfernen protokolliert');
    // PC2 zeigt (vom Primary gelesen) 15 + 25 = 40 Zusatzkosten; der entfernte Eintrag bleibt sichtbar markiert.
    await warteBis(client, `/40\\.000/.test(${q('[data-item-cost-summary]')}?.textContent || '')`, 15000);
    const z = await zusatz(client);
    const markiert = await client.ev(`return !!document.querySelector('[data-item-cost-id="${polish?.id}"][data-item-cost-status="REMOVED"]');`);
    ok(/40\.000/.test(z) && markiert, `5 PC2 Übersicht: Zusatzkosten 40.000, entfernter Eintrag markiert (${z}, ${markiert})`);
  }

  ok(artikel(P1) === VOR.p1 && artikel(P2) === VOR.p2, `Einkaufspreis/Lagerwert/Los beider Artikel nach allem unverändert (${artikel(P1)} / ${artikel(P2)})`);
  const ops = (await befehle(client)).map((x) => x.op).filter((o) => o === 'item_costs.change');
  ok(ops.length === 4, `PC2: genau vier Aufträge item_costs.change an den Primary (${ops.length})`);
  ok((await client.ev('return window.__dbHits.length;')) === 0, 'PC2 greift auf keine lokale Datenbank zu');
} catch (e) {
  FAIL++; fails.push('harness: ' + (e?.message ?? e)); console.error(e);
} finally {
  clearTimeout(WACHHUND);
  try { primary?.close(); client?.close(); } catch { /* zu */ }
  aufraeumen();
  await waitTestImageGone('lataif.exe').catch(() => null); await waitTestImageGone('lataif-e2e-client.exe').catch(() => null);
  try { rmSync(RUN, { recursive: true, force: true }); } catch { /* bleibt */ }
  console.log(`\nITEM COSTS (Primary + PC2): ${PASS} passed, ${FAIL} failed`);
  if (FAIL > 0) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
  console.log('ADDITIONAL_COSTS_E2E_PROVED');
}
