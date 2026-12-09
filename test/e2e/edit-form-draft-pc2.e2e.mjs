// ════════════════════════════════════════════════════════════════════════════
// B1.2 — Bearbeitungsmasken Kunde, Lieferant, Auftrag: Neuladen verwirft keine Eingaben mehr. Zwei echte, isolierte
// Anwendungen: Test-Primary (com.lataif.app.e2e, Port 3011) und Test-Client als zweites Gerät (com.lataif.app.e2e.client).
// Run: node test/e2e/edit-form-draft-pc2.e2e.mjs
//      Negativkontrolle: Primary aus dem alten Stand, B12_ALT=1 LATAIF_E2E_MIXED_VERSION=1 — Verlust und übertragene Maske ERWARTET.
//      B1.3-Negativkontrolle: Primary aus dem Stand B1.2 (edf761cd), B13_ALT=1 LATAIF_E2E_MIXED_VERSION=1.
//
//   je Maske  F1 sofort tippen → das zweite Gerät ändert ein ANDERES Feld → Eingabe bleibt, Änderung sichtbar → Save speichert beides
//             F2 das zweite Gerät ändert DASSELBE Feld → Save fragt; „Nein" speichert nichts, „Ja" speichert ausdrücklich
//             F3 Abbrechen und neu öffnen → gespeicherter Stand
//   W  Datensatzwechsel (Zurück) bei offener Maske → keine übertragene Maske (Kunde; W2 Kommission)
//   B1.3: dieselben Szenarien für „Edit Consignment“ (Modal), Payout-Modell/Status/Einlieferer/Artikel unverändert
//   ISOLATION  Datenbankpfad, Sync-Ziel des Clients (127.0.0.1:3011), Laufmarke nicht in der Produktion, Produktions-App unberührt
// Gerüst aus purchase-edit-pc2.e2e.mjs. Die installierte Produktions-App, ihr Datenordner und ihre Ports werden nie berührt.
// ════════════════════════════════════════════════════════════════════════════
import { maus, mausText } from './_e2e-mouse.mjs';
// PROZESS-ISOLATION: gestartet nur über `spawnTracked`, beendet nur, was dieser Lauf gestartet hat oder was am EXAKTEN
// Test-Pfad läuft. Ports 3011/9223/9224, Datenordner com.lataif.app.e2e(.client).
// Die installierte Produktions-App, ihr Datenordner und ihre Ports werden nie berührt.
// ════════════════════════════════════════════════════════════════════════════
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, foreignProcesses, closeTestWindow, startedPids } from './_e2e-process.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync, readdirSync, readFileSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e';
const CLIENT_IDENT = 'com.lataif.app.e2e.client';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'b12-owner-' + Math.random().toString(36).slice(2);
const MGR_ID = 'pe-manager', MGR_EMAIL = 'manager.pe@lataif.com', MGR_NAME = 'PE Manager';

const RUN = join(os.tmpdir(), 'lataif-b12-edit-draft', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const REAL_LOCAL = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const WV2_DIR = join(REAL_LOCAL, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const MEDIA_ROOT = join(APP_DATA_DIR, 'media');
const SEED = join(process.cwd(), 'src-tauri', 'target', 'debug', 'examples', 'e2e_scope_seed.exe');
const CLIENT_HOME = join(RUN, 'client-home');
const CLIENT_APPDATA = join(CLIENT_HOME, 'Roaming');
const CLIENT_DATA_DIR = join(CLIENT_APPDATA, CLIENT_IDENT);

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) PASS++; else { FAIL++; fails.push(m); console.log('  x ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const T0 = Date.now();
const aufraeumen = () => { killStarted(); killTestImage('lataif.exe'); killTestImage('lataif-e2e-client.exe'); };
const WACHHUND = setTimeout(() => {
  console.log('  x ABBRUCH: Zeitgrenze erreicht — der Lauf steht.');
  aufraeumen();
  process.exit(1);
}, 100 * 60 * 1000);

const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const clientEnv = () => ({
  ...process.env,
  APPDATA: CLIENT_APPDATA, LOCALAPPDATA: join(CLIENT_HOME, 'Local'),
  TEMP: join(CLIENT_HOME, 'tmp'), TMP: join(CLIENT_HOME, 'tmp'),
  LATAIF_E2E_SYNC_PORT: String(PORT),
});
const seedCmd = (...args) => execFileSync(SEED, args, { env: { ...process.env, E2E_OWNER_PW: OWNER_PW }, encoding: 'utf8' }).trim();
function dbQ(file, sql, params = []) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); return db.prepare(sql).all(...params); }
  catch (e) { console.log('      (db) ' + String(e)); return []; }
  finally { try { db?.close(); } catch { /* zu */ } }
}
const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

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

async function attachOnly(cdpPort, budget = 60000, notId = null) {
  const end = Date.now() + budget; let page = null;
  while (Date.now() < end) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      page = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl && t.id !== notId);
      if (page) break;
    } catch { /* noch nicht oben */ }
    await sleep(500);
  }
  if (!page) throw new Error('no CDP page on ' + cdpPort);
  const c = new CDP(page.webSocketDebuggerUrl);
  c.pageId = page.id;
  await c.send('Runtime.enable');
  return c;
}
async function attach(cdpPort, exe, env) {
  spawnTracked(exe, [], { env, stdio: 'ignore', detached: true }).unref();
  return attachOnly(cdpPort, 120000);
}
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
async function click(c, sel) {
  const r = await c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; if (e.disabled) return 'DISABLED'; e.click(); return 'OK';`);
  if (r !== 'OK') throw new Error(`click ${sel} → ${r}`);
}
const klick = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; e.click(); return 'OK';`);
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
  while (Date.now() < end) { try { if (await c.ev(`return !!(${ausdruck});`)) return true; } catch { /* Seite wechselt */ } await sleep(350); }
  return false;
}
async function waitInvoke(c) {
  const end = Date.now() + 60000;
  while (Date.now() < end) { if (await c.ev('return !!(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);')) return; await sleep(400); }
  throw new Error('no invoke');
}
const SHELL = 'a[href="/settings"]';
const alleOk = (r) => { const schlecht = r.filter((x) => x !== 'OK'); return schlecht.length ? 'FELD:' + schlecht.join(',') : 'OK'; };
const q = (sel) => `document.querySelector(${S(sel)})`;

// Der Beobachter am PC2: Fernaufträge und ihre Antworten, Datenbankgriffe — und EINE verlorene Antwort auf Wunsch.
const BEOBACHTER = `
  if (!window.__peInstalliert) {
  window.__peInstalliert = true;
  window.__cmds = []; window.__answers = []; window.__dbHits = []; window.__dropNext = null;
  window.alert = () => {}; window.confirm = () => true;
  const merke = (t) => window.__dbHits.push(String(t).slice(0, 200));
  window.addEventListener('error', (e) => { if (/Database not initialized/.test(String(e.message))) merke(e.message); });
  window.addEventListener('unhandledrejection', (e) => { if (/Database not initialized/.test(String(e.reason))) merke(e.reason); });
  const of = window.fetch;
  window.fetch = async (...a) => {
    let url = '';
    try { url = String(a[0] && a[0].url ? a[0].url : a[0]); } catch (e) { url = ''; }
    let body = null;
    if (/\\/api\\/command$/.test(url)) {
      try { body = JSON.parse((a[1] && a[1].body) || '{}'); let auth = ''; try { const h = (a[1] && a[1].headers) || {}; auth = h.Authorization || h.authorization || ''; } catch (e) { auth = ''; } window.__cmds.push({ op: body.op, commandId: body.commandId, url, auth }); } catch (e) { /* kein Rumpf */ }
    }
    if (body && window.__dropNext && body.op === window.__dropNext) {
      // Die Anfrage GEHT hinaus und wird am Primary ausgeführt — nur die Antwort kommt nie an.
      window.__dropNext = null;
      const r0 = await of(...a);
      try { await r0.text(); } catch (e) { /* egal */ }
      window.__answers.push({ op: body.op, commandId: body.commandId, dropped: true });
      throw new TypeError('PE: simulated lost response');
    }
    const r = await of(...a);
    if (body && body.op && !/\\.(get|list)$/.test(String(body.op))) {
      try { const j = await r.clone().json(); window.__answers.push({ op: body.op, commandId: body.commandId, status: r.status, ok: !!(j && j.ok === true), error: (j && j.error) || null, replayed: !!(j && j.value && j.value.replayed) }); }
      catch (e) { window.__answers.push({ op: body.op, commandId: body.commandId, status: r.status, unreadable: true }); }
    }
    return r;
  };
  }
`;
let steuer = null;
async function beobachterLegen() {
  steuer = await attachOnly(CLIENT_CDP, 30000);
  await steuer.send('Page.enable', {});
  await steuer.send('Page.addScriptToEvaluateOnNewDocument', { source: BEOBACHTER });
}
const ALLE_CMDS = [], ALLE_ANTWORTEN = [], ALLE_TREFFER = [];
const kommandos = (c) => c.ev('return JSON.stringify(window.__cmds || []);').then((s) => JSON.parse(s || '[]'));
const antworten = (c) => c.ev('return JSON.stringify(window.__answers || []);').then((s) => JSON.parse(s || '[]'));
const treffer = (c) => c.ev('return JSON.stringify(window.__dbHits || []);').then((s) => JSON.parse(s || '[]'));
async function merke(c) {
  try { ALLE_CMDS.push(...(await kommandos(c))); ALLE_ANTWORTEN.push(...(await antworten(c))); ALLE_TREFFER.push(...(await treffer(c))); } catch { /* Seite weg */ }
  try { await c.ev('window.__cmds = []; window.__answers = []; window.__dbHits = []; return 1;'); } catch { /* Seite weg */ }
}
async function lade(c, route) {
  await merke(c);
  await steuer.ev(`location.replace(${S(route)}); return 1;`);
  try { c.close(); } catch { /* zu */ }
  await sleep(3200);
  return attachOnly(CLIENT_CDP, 30000);
}
const geh = (p, route) => p.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`);
async function gehFrisch(p, route) { await geh(p, '/tasks'); await sleep(700); await geh(p, route); await sleep(900); }
const spuelen = (p) => p.ev('return await window.__TAURI_INTERNALS__.invoke("flush_database_now").catch((e)=>String(e));');
const fehlerText = (c) => c.ev("return [...document.querySelectorAll('[data-save-error]')].map(e=>e.textContent).join(' | ');").catch(() => '');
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

// ── Datenbank-Blick ──────────────────────────────────────────────────────────
const zahl = (sql, params = []) => Number(Object.values(dbQ(BIZ_DB, sql, params)[0] || { n: 0 })[0] || 0);
const zeile = (t, id) => dbQ(BIZ_DB, `SELECT * FROM ${t} WHERE id = ?`, [id])[0] || {};
const saldo = (account, extra = '', p = []) => Math.round(zahl(`SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END), 0) AS n FROM ledger_entries WHERE account = ? ${extra}`, [account, ...p]) * 1000) / 1000;
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const lineOf = (pid) => dbQ(BIZ_DB, 'SELECT * FROM purchase_lines WHERE purchase_id = ? ORDER BY position', [pid]);
const lotsOf = (pid) => dbQ(BIZ_DB, "SELECT unit_cost, qty_total, qty_remaining, acquired_at FROM stock_lots WHERE purchase_id = ? AND status != 'CANCELLED' ORDER BY id", [pid]);
const editsOf = (pid) => dbQ(BIZ_DB, 'SELECT edit_no, reason, kinds, correction_kind, edited_by FROM purchase_edits WHERE purchase_id = ? ORDER BY edit_no', [pid]);
const snapOf = (pid) => { try { return JSON.parse(String(zeile('purchases', pid).supplier_snapshot || 'null')); } catch { return null; } };
const activeLinks = (productId) => dbQ(BIZ_DB, "SELECT media_id FROM media_links WHERE entity_type = 'product' AND entity_id = ? AND deleted_at IS NULL ORDER BY sort_order", [productId]).map((r) => String(r.media_id));
const retiredLinks = (productId) => zahl("SELECT COUNT(*) AS n FROM media_links WHERE entity_type = 'product' AND entity_id = ? AND deleted_at IS NOT NULL", [productId]);
const masterHash = (mediaId) => String(dbQ(BIZ_DB, `SELECT g.stored_blob_hash h FROM media_objects o JOIN media_blobs b ON b.tenant_id = o.tenant_id AND b.blob_id = o.master_blob_id
    JOIN media_blob_generations g ON g.tenant_id = b.tenant_id AND g.blob_id = b.blob_id AND g.generation_no = b.current_generation_no WHERE o.media_id = ?`, [mediaId])[0]?.h || '');
const fileOnDisk = (h) => { for (const ext of ['jpg', 'jpeg', 'png', 'webp']) if (existsSync(join(MEDIA_ROOT, 'tenant-1', h.slice(0, 2), `${h}.${ext}`))) return true; return false; };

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
/** Ein Fernauftrag von PC2 mit DESSEN Anmeldung, genau wie die Maske ihn schickt. */
async function sende(c, op, payload) {
  const auth = [...ALLE_CMDS, ...(await kommandos(c))].map((x) => x.auth).find(Boolean) || '';
  const url = `http://127.0.0.1:${PORT}/api/command`;
  return JSON.parse(await c.ev(`const r = await fetch(${S(url)}, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: ${S(auth)} }, body: JSON.stringify({ op: ${S(op)}, commandId: crypto.randomUUID(), payload: ${S(payload)} }) }); let b = null; try { b = await r.json(); } catch (e) { b = null; } return JSON.stringify({ status: r.status, body: b });`));
}
/** Dateien (einfarbige JPEGs) in ein Datei-Feld legen — wie eine Auswahl im Dialog. `finde` liefert das Feld. */
/** Die Welt des Laufs: ein Kunde, ein Lieferant, ein Auftrag (ohne Anzahlung — keine Buchung). */
const IDS = { kunde: 'b12-kunde', kunde2: 'b12-kunde-2', lief: 'b12-lief', auftrag: 'b12-auftrag', kom: 'b13-kom-1', kom2: 'b13-kom-2' };
function seedBusiness() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
    const now = new Date().toISOString();
    insert(db, 'customers', { id: IDS.kunde, branch_id, first_name: 'Ali', last_name: 'Kunde', phone: '+973 3600 0101', company: 'Alt GmbH', email: 'alt@kunde.bh', created_at: now, updated_at: now });
    insert(db, 'customers', { id: IDS.kunde2, branch_id, first_name: 'Sara', last_name: 'Zwei', phone: '+973 3600 0202', company: 'Zwei Co', created_at: now, updated_at: now });
    insert(db, 'suppliers', { id: IDS.lief, branch_id, name: 'B12 Lieferant', phone: '+973 1700 0101', email: 'alt@lief.bh', address: 'Manama', active: 1, created_at: now, updated_at: now });
    insert(db, 'orders', { id: IDS.auftrag, branch_id, order_number: 'ORD-B12-1', customer_id: IDS.kunde, status: 'pending', requested_brand: 'Rolex', requested_model: 'Datejust',
      agreed_price: 5000, deposit_amount: 0, supplier_name: 'Alt Lieferant', supplier_price: 4000, notes: 'alt', created_at: now, updated_at: now });
    // B1.3 — zwei aktive Kommissionen (Modell percent 15 %), je ein Artikel des Einlieferers.
    insert(db, 'categories', { id: 'b13-cat', branch_id, name: 'B13 Watch', icon: 'w', color: '#000', attributes: '[]', created_at: now, updated_at: now });
    for (const [kid, pid, nr] of [[IDS.kom, 'b13-prod-1', 'CON-B13-1'], [IDS.kom2, 'b13-prod-2', 'CON-B13-2']]) {
      insert(db, 'products', { id: pid, branch_id, category_id: 'b13-cat', brand: 'Rolex', name: 'Kommission ' + nr, sku: nr, condition: 'Used', status: 'in_stock', quantity: 1, attributes: '{}', images: '[]', created_at: now, updated_at: now });
      insert(db, 'consignments', { id: kid, branch_id, consignment_number: nr, consignor_id: IDS.kunde, product_id: pid, agreed_price: 5000, commission_rate: 15, commission_type: 'percent',
        status: 'active', agreement_date: now.slice(0, 10), notes: 'alt', revision: 1, created_at: now, updated_at: now });
    }
  } finally { db.close(); }
}
const ALT_BUILD = process.env.B12_ALT === '1';   // Negativkontrolle mit dem Stand VOR B1.2: Verlust wird ERWARTET
// Negativkontrolle mit dem Stand B1.2 (vor B1.3): Kommission verliert Eingaben, die übrigen Masken schreiben nach einer
// Rückfrage den veralteten Klick-Stand.
const ALT13 = process.env.B13_ALT === '1';
const NEG = ALT_BUILD || ALT13;
const PROD_DB_FILE = 'E:/LATAIF/Data/lataif.db', PROD_SRV_FILE = 'E:/LATAIF/Data/lataif_sync_server.db';
const MARKE = 'B12-E2E-' + Date.now().toString(36);   // eindeutige Spur dieses Laufs (für den Isolationsbeweis)

/** Primary: Seite frisch öffnen, Edit mit der echten Maus. */
async function editAuf(route, editText) {
  await gehFrisch(primary, route); await sleep(1200);
  if (!(await warteBis(primary, `[...document.querySelectorAll('button')].some(x=>x.textContent.trim()===${S(editText)})`, 20000))) return 'KEIN-EDIT';
  return mausText(primary, editText);
}
const feld = (label) => `(() => { const l=[...document.querySelectorAll('label')].filter(x=>x.textContent.trim().replace(/\\*$/,'').trim()===${S(label)}).pop(); return l ? l.parentElement.querySelector('input,textarea') : null; })()`;
const wert = (label) => primary.ev(`const e=${feld(label)}; return e ? e.value : '(kein Feld)';`);
async function tippeFeld(label, text) {
  const da = await primary.ev(`document.querySelectorAll('[data-e2e-feld]').forEach(x=>x.removeAttribute('data-e2e-feld')); const e=${feld(label)}; if(!e) return false; e.setAttribute('data-e2e-feld','1'); return true;`);
  if (!da) return 'FEHLT:' + label;
  const r = await maus(primary, '[data-e2e-feld]'); if (r !== 'OK') return r;
  await primary.ev(`const e=document.querySelector('[data-e2e-feld]'); e.focus(); e.select && e.select(); return 1;`);
  for (const ch of text) await primary.send('Input.insertText', { text: ch });
  return 'OK';
}
/** Rückfragen am Primary mitschreiben; Antwort steuerbar. */
const fragenStub = (antwort) => primary.ev(`window.__fragen = window.__fragen || []; window.__antwort = ${antwort ? 'true' : 'false'}; window.confirm = async (m) => { window.__fragen.push(String(m)); return window.__antwort; }; window.alert = () => {}; return 1;`);
const fragen = () => primary.ev('const f = window.__fragen || []; window.__fragen = []; return f;');
/** PC2 ändert im Hintergrund; danach warten, bis der Primary-Datensatz den Wert trägt und der Laden neu gelesen hat. */
async function hintergrund(op, payload, tabelle, id, spalte, soll) {
  const r = await sende(client, op, payload);
  const okSend = r.status === 200 && r.body?.ok === true;
  const end = Date.now() + 20000;
  while (Date.now() < end && String(zeile(tabelle, id)[spalte] ?? '') !== String(soll)) await sleep(300);
  await sleep(2500);   // der Primary liest seinen Laden nach dem Hausauftrag neu
  return okSend ? 'OK' : 'SEND:' + S(r).slice(0, 200);
}
const rev = (t, id) => Number(zeile(t, id).revision || 0);
/** Der volle Auftrag für orders.update (wie die Maske ihn schickt), aus dem aktuellen Stand. */
const orderBody = () => { const z = zeile('orders', IDS.auftrag); return { id: IDS.auftrag, agreedPrice: z.agreed_price ?? null, depositAmount: z.deposit_amount ?? null, supplierName: z.supplier_name ?? null, supplierPrice: z.supplier_price ?? null, expectedDelivery: z.expected_delivery ?? null, notes: z.notes ?? null, orderDate: z.order_date ?? null }; };

async function formular(name, { route, editText, saveSel, tabelle, id, opUpdate, feldA, spalteA, feldB, spalteB, sollB, sollB2, payloadB, payloadA, werte }) {
  console.log(`\n  ── ${name}`);
  const alt = ALT_BUILD || (ALT13 && name === 'Kommission');   // diese Maske verliert Eingaben im alten Stand
  const staleAlt = ALT13 && !alt;                             // diese Maske schreibt nach der Rückfrage veraltet
  await fragenStub(true);
  // F1 sofort tippen (zwei Felder schnell), dann Hintergrund-Änderung eines ANDEREN Feldes, dann speichern.
  ok(await editAuf(route, editText) === 'OK', `${name} F1 Maske geöffnet (echte Maus)`);
  const eA = werte?.eA ?? `${MARKE} ${name} A`;
  ok(await tippeFeld(feldA, eA) === 'OK', `${name} F1 sofort getippt: ${feldA}`);
  const hB = await hintergrund(opUpdate, payloadB(rev(tabelle, id)), tabelle, id, spalteB, sollB);
  ok(hB === 'OK', `${name} F1 PC2 ändert im Hintergrund ${feldB} (${hB})`);
  const nachA = await wert(feldA), nachB = await wert(feldB);
  if (alt) ok(nachA !== eA, `${name} F1-NEG alter Stand: die Eingabe ist nach dem Neuladen weg (${S(nachA)})`);
  else ok(nachA === eA && nachB === String(sollB), `${name} F1 Eingabe bleibt (${S(nachA)}), die Hintergrund-Änderung ist sichtbar (${S(nachB)})`);
  const r1 = await maus(primary, saveSel);
  await warteBis(primary, `!document.querySelector(${S(saveSel)})`, 20000); await spuelen(primary); await sleep(800);
  const z1 = zeile(tabelle, id);
  ok(r1 === 'OK' && (alt || (String(z1[spalteA]) === eA && String(z1[spalteB]) === String(sollB))) && (await fragen()).length === 0,
    `${name} F1 gespeichert: eigene Eingabe UND fremde Änderung stehen in der Datenbank, keine Rückfrage (${S([z1[spalteA], z1[spalteB]])})`);

  // F2 dasselbe Feld gleichzeitig: Rückfrage, „Nein" speichert nichts, „Ja" speichert die eigene Eingabe.
  ok(await editAuf(route, editText) === 'OK', `${name} F2 Maske geöffnet`);
  const mein = werte?.mein ?? `${MARKE} ${name} mein`, fremd = werte?.fremd ?? `${MARKE} ${name} fremd`;
  await tippeFeld(feldA, mein);
  ok(await hintergrund(opUpdate, payloadA(rev(tabelle, id), fremd), tabelle, id, spalteA, fremd) === 'OK', `${name} F2 PC2 ändert dasselbe Feld ${feldA}`);
  if (!alt) {
    ok(await wert(feldA) === mein, `${name} F2 die Maske behält die eigene Eingabe`);
    await fragenStub(false);
    await maus(primary, saveSel); await sleep(1500);
    const f = await fragen();
    ok(f.length === 1 && f[0].includes(fremd) && f[0].includes(mein) && String(zeile(tabelle, id)[spalteA]) === fremd && await exists(primary, saveSel),
      `${name} F2 Save fragt (nennt beide Werte); „Nein" → nichts gespeichert, Maske bleibt offen`);
    // F2b B1.3 — „Ja", aber WÄHREND der offenen Rückfrage ändert das zweite Gerät ein anderes Feld: kein Schreiben des
    // veralteten Klick-Stands; Hinweis, die Maske zeigt den neuesten Stand mit der Eingabe.
    await primary.ev(`window.__fragen = []; window.confirm = (m) => { window.__fragen.push(String(m)); return new Promise((r) => { window.__freigabe = r; }); }; return 1;`);
    await maus(primary, saveSel);
    const gefragt = await warteBis(primary, '(window.__fragen || []).length === 1', 10000);
    const h2 = await hintergrund(opUpdate, payloadB(rev(tabelle, id), sollB2), tabelle, id, spalteB, sollB2);
    await primary.ev('window.__freigabe && window.__freigabe(true); return 1;'); await sleep(1800); await spuelen(primary);
    const zS = zeile(tabelle, id);
    const hinweis = await primary.ev(`return /changed again while you were deciding/.test(document.body.innerText);`);
    if (staleAlt) ok(gefragt && h2 === 'OK' && !hinweis && String(zS[spalteA]) === mein && (await fragen()).length === 1,
      `${name} F2b-NEG alter Stand: nach „Ja" wird der Klick-Stand ohne erneute Prüfung geschrieben (${S([zS[spalteA], zS[spalteB], 'soll ' + sollB2])})`);
    if (!staleAlt) {
    ok(gefragt && h2 === 'OK' && String(zS[spalteA]) === fremd && String(zS[spalteB]) === String(sollB2) && hinweis && await exists(primary, saveSel)
      && await wert(feldA) === mein && await wert(feldB) === String(sollB2) && (await fragen()).length === 1,
      `${name} F2b „Ja" nach erneuter Änderung → nichts geschrieben, Hinweis sichtbar, Maske zeigt neuesten Stand + Eingabe (${S([zS[spalteA], zS[spalteB], hinweis])})`);
    await fragenStub(true);
    await maus(primary, saveSel);
    await warteBis(primary, `!document.querySelector(${S(saveSel)})`, 20000); await spuelen(primary); await sleep(800);
    const zJ = zeile(tabelle, id);
    ok(String(zJ[spalteA]) === mein && String(zJ[spalteB]) === String(sollB2) && (await fragen()).length === 1,
      `${name} F2 „Ja" → die eigene Eingabe ist ausdrücklich gespeichert, die neuere fremde Änderung bleibt (${S([zJ[spalteA], zJ[spalteB]])})`);
    } else if (await exists(primary, saveSel)) { await mausText(primary, 'Cancel'); await sleep(500); }
  } else {
    await mausText(primary, 'Cancel'); await sleep(500);
  }
  // F3 Abbrechen und neu öffnen: der gespeicherte Stand.
  ok(await editAuf(route, editText) === 'OK', `${name} F3 Maske geöffnet`);
  await tippeFeld(feldA, werte?.verworfen ?? 'wird verworfen');
  await mausText(primary, 'Cancel'); await sleep(600);
  ok(await editAuf(route, editText) === 'OK', `${name} F3 neu geöffnet`);
  const gespeichert = String(zeile(tabelle, id)[spalteA] ?? '');
  ok(await wert(feldA) === gespeichert, `${name} F3 die Maske zeigt den gespeicherten Wert (${S(gespeichert)})`);
  await mausText(primary, 'Cancel'); await sleep(500);
}

try {
  assertE2eClientBinary(CLIENT_APP);
  const fremdVorher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
  const prodVorher = { p: dbQ(PROD_DB_FILE, 'SELECT MAX(id) m FROM sync_changelog')[0]?.m, s: dbQ(PROD_SRV_FILE, 'SELECT MAX(id) m FROM sync_changelog')[0]?.m };
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  for (const d of [RUN, CLIENT_APPDATA, join(CLIENT_HOME, 'Local'), join(CLIENT_HOME, 'tmp'), join(RUN, 'tmp')]) mkdirSync(d, { recursive: true });
  if (existsSync(APP_DATA_DIR)) rmSync(APP_DATA_DIR, { recursive: true, force: true });
  if (existsSync(WV2_DIR)) rmSync(WV2_DIR, { recursive: true, force: true });
  e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() });

  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, '[data-first-run-gate], input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(primary, '[data-first-run-new]')) {
    await click(primary, '[data-first-run-new]');
    const alt = primary.pageId; primary.close(); await sleep(2500);
    primary = await attachOnly(APP_CDP, 90000, alt);
  }
  await waitFor(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"], input[type="email"]', 60000);
  if (await exists(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'B12 Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'B12 Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'B12 Admin');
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
  seedBusiness();
  seedCmd('seed-primary', SERVER_DB);

  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, SHELL + ', input[type="password"]', 90000);
  if (!(await exists(primary, SHELL))) {
    await setVal(primary, 'input[type="email"]', OWNER_EMAIL);
    await setVal(primary, 'input[type="password"]', ONBOARD_PW);
    await primary.ev("document.querySelector('button[type=submit]')?.click(); return 1;");
  }
  await waitFor(primary, SHELL, 90000);
  await primary.send('Page.enable', {});
  await primary.ev('return await window.__TAURI_INTERNALS__.invoke("sync_server_start", {}).catch((e)=>String(e));').catch(() => null);
  {
    const end = Date.now() + 60000; let oben = false;
    while (Date.now() < end) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) { oben = true; break; } } catch { /* noch nicht */ } await sleep(500); }
    ok(oben, 'SETUP der Test-Primary antwortet auf Port ' + PORT);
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
  ok(true, 'SETUP Test-Client (zweites Gerät, Port ' + PORT + ') verbunden');
  await beobachterLegen();
  client = await lade(client, '/clients');
  await waitFor(client, SHELL, 30000);
  // Eine Anmeldung des Clients für `sende` entsteht mit dem ersten Lesebefehl der Seite.
  await sleep(2500);

  await formular('Kunde', {
    route: '/clients/' + IDS.kunde, editText: 'Edit Client', saveSel: '[data-save-client]', tabelle: 'customers', id: IDS.kunde, opUpdate: 'customers.update',
    feldA: 'COMPANY', spalteA: 'company', feldB: 'EMAIL', spalteB: 'email', sollB: 'neu@pc2.bh',
    sollB2: 'zwei@pc2.bh', payloadB: (r, v) => ({ id: IDS.kunde, email: v ?? 'neu@pc2.bh', ...(r ? { expectedRevision: r } : {}) }),
    payloadA: (r, v) => ({ id: IDS.kunde, company: v, ...(r ? { expectedRevision: r } : {}) }),
  });
  await formular('Lieferant', {
    route: '/suppliers/' + IDS.lief, editText: 'Edit', saveSel: '[data-supplier-save]', tabelle: 'suppliers', id: IDS.lief, opUpdate: 'suppliers.update',
    feldA: 'ADDRESS', spalteA: 'address', feldB: 'EMAIL', spalteB: 'email', sollB: 'neu@pc2.bh',
    sollB2: 'zwei@pc2.bh', payloadB: (r, v) => ({ id: IDS.lief, email: v ?? 'neu@pc2.bh', ...(r ? { expectedRevision: r } : {}) }),
    payloadA: (r, v) => ({ id: IDS.lief, address: v, ...(r ? { expectedRevision: r } : {}) }),
  });
  await formular('Auftrag', {
    route: '/orders/' + IDS.auftrag, editText: 'Edit', saveSel: '[data-order-save]', tabelle: 'orders', id: IDS.auftrag, opUpdate: 'orders.update',
    feldA: 'SUPPLIER NAME', spalteA: 'supplier_name', feldB: 'SUPPLIER PRICE (BHD)', spalteB: 'supplier_price', sollB: 4100,
    sollB2: 4200, payloadB: (r, v) => ({ ...orderBody(), supplierPrice: v ?? 4100, ...(r ? { expectedRevision: r } : {}) }),
    payloadA: (r, v) => ({ ...orderBody(), supplierName: v, ...(r ? { expectedRevision: r } : {}) }),
  });

  // W Datensatzwechsel: Kunde 2 über die Seite von Kunde 1 erreicht, Edit, Zurück → keine übertragene Maske.
  console.log('\n  ── Datensatzwechsel');
  await gehFrisch(primary, '/clients/' + IDS.kunde); await sleep(1000);
  await geh(primary, '/clients/' + IDS.kunde2); await sleep(1400);
  await mausText(primary, 'Edit Client');
  await tippeFeld('COMPANY', 'nur fuer Kunde 2');
  const k1Vorher = S(zeile('customers', IDS.kunde));
  await primary.ev('history.back(); return 1;'); await sleep(1500);
  const offen = await exists(primary, '[data-save-client]');
  if (ALT_BUILD) ok(offen, `W-NEG alter Stand: nach Zurück steht die Maske von Kunde 2 über Kunde 1 (${S(await wert('COMPANY'))})`);
  else ok(!offen && (await primary.ev('return location.pathname;')) === '/clients/' + IDS.kunde, 'W nach Zurück: Kunde 1 in der Ansicht, keine übertragene Maske');
  if (offen) await mausText(primary, 'Cancel');
  ok(S(zeile('customers', IDS.kunde)) === k1Vorher && zeile('customers', IDS.kunde2).company === 'Zwei Co', 'W beide Kunden in der Datenbank unverändert');

  // B1.3 Kommission: dieselben Szenarien in der Maske „Edit Consignment" (Modal); das Payout-Modell bleibt unberührt.
  const modellVorher = S([zeile('consignments', IDS.kom).commission_type, zeile('consignments', IDS.kom).commission_rate]);
  await formular('Kommission', {
    route: '/consignments/' + IDS.kom, editText: 'Edit', saveSel: '[data-save-consignment]', tabelle: 'consignments', id: IDS.kom, opUpdate: 'consignments.update',
    feldA: 'MINIMUM PRICE (BHD)', spalteA: 'minimum_price', feldB: 'AGREED PRICE (BHD)', spalteB: 'agreed_price', sollB: 6100,
    werte: { eA: '4321', mein: '4555', fremd: '4666', verworfen: '1' },
    sollB2: 6200, payloadB: (r, v) => ({ id: IDS.kom, agreedPrice: v ?? 6100, ...(r ? { expectedRevision: r } : {}) }),
    payloadA: (r, v) => ({ id: IDS.kom, minimumPrice: Number(v), ...(r ? { expectedRevision: r } : {}) }),
  });
  const k = zeile('consignments', IDS.kom);
  ok(S([k.commission_type, k.commission_rate]) === modellVorher && k.status === 'active' && k.consignor_id === IDS.kunde && k.product_id === 'b13-prod-1',
    `Kommission Modell, Status, Einlieferer und Artikel unverändert (${S([k.commission_type, k.commission_rate, k.status])})`);
  console.log('\n  ── Datensatzwechsel Kommission');
  await gehFrisch(primary, '/consignments/' + IDS.kom); await sleep(1000);
  await geh(primary, '/consignments/' + IDS.kom2); await sleep(1400);
  await mausText(primary, 'Edit');
  await tippeFeld('MINIMUM PRICE (BHD)', '999');
  const kom1Vorher = S(zeile('consignments', IDS.kom));
  await primary.ev('history.back(); return 1;'); await sleep(1500);
  const kOffen = await exists(primary, '[data-save-consignment]');
  if (NEG) ok(kOffen, `W2-NEG alter Stand: nach Zurück steht die Maske über Kommission 1 offen (${S(await wert('MINIMUM PRICE (BHD)'))})`);
  else ok(!kOffen && (await primary.ev('return location.pathname;')) === '/consignments/' + IDS.kom, 'W2 nach Zurück: Kommission 1 in der Ansicht, keine übertragene Maske');
  if (kOffen) await mausText(primary, 'Cancel');
  ok(S(zeile('consignments', IDS.kom)) === kom1Vorher && zeile('consignments', IDS.kom2).minimum_price == null, 'W2 beide Kommissionen in der Datenbank unverändert');

  // ISOLATION: Pfade, Ports, Spuren
  const pfad = dbQ(BIZ_DB, 'SELECT 1')[0] ? BIZ_DB : '';
  ok(/com\.lataif\.app\.e2e/.test(pfad) && !/E:[\\/]LATAIF/i.test(pfad), `ISOLATION Test-Datenbank ${pfad}`);
  const prodNachher = { p: dbQ(PROD_DB_FILE, 'SELECT MAX(id) m FROM sync_changelog')[0]?.m, s: dbQ(PROD_SRV_FILE, 'SELECT MAX(id) m FROM sync_changelog')[0]?.m };
  const spurP = Number(dbQ(PROD_DB_FILE, "SELECT COUNT(*) n FROM sync_changelog WHERE data LIKE ?", ['%' + MARKE + '%'])[0]?.n ?? -1);
  const spurS = Number(dbQ(PROD_SRV_FILE, "SELECT COUNT(*) n FROM sync_changelog WHERE data LIKE ?", ['%' + MARKE + '%'])[0]?.n ?? -1);
  const spurT = zahl("SELECT COUNT(*) AS n FROM sync_changelog WHERE data LIKE ?", ['%' + MARKE + '%']);
  ok(spurP === 0 && spurS === 0 && spurT > 0, `ISOLATION Laufmarke ${MARKE}: Test-Changelog ${spurT} Zeilen, Produktion Primary ${spurP} / Server ${spurS}`);
  ok(dbQ(PROD_DB_FILE, 'SELECT COUNT(*) n FROM customers WHERE id IN (?, ?)', [IDS.kunde, IDS.kunde2])[0]?.n === 0, 'ISOLATION keine Testdatensätze in der Produktion');
  const clientZiel = await client.ev(`return JSON.stringify(Object.keys(localStorage).filter(k=>/server|host|url/i.test(k)).map(k=>localStorage.getItem(k)).join(' '));`).catch(() => '');
  ok(/127\.0\.0\.1:3011/.test(String(clientZiel)) && !/:(3001|3443)\b/.test(String(clientZiel)), `ISOLATION Sync-Ziel des Test-Clients ${String(clientZiel).slice(0, 120)}`);
  console.log(`      (Produktion während des Laufs: Changelog Primary ${prodVorher.p}→${prodNachher.p}, Server ${prodVorher.s}→${prodNachher.s} — Owner-Betrieb)`);
  const fremdNachher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
  ok(S(fremdVorher) === S(fremdNachher), 'ISOLATION fremde LATAIF-Prozesse (die Produktions-App) unberührt');
} catch (e) {
  ok(false, 'ABBRUCH: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
} finally {
  clearTimeout(WACHHUND);
  try { steuer?.close(); } catch { /* zu */ }
  try { client?.close(); } catch { /* zu */ }
  try { primary?.close(); } catch { /* zu */ }
  aufraeumen();
}
console.log(`\nb12/b13 edit-form-draft e2e${ALT_BUILD ? ' (NEGATIVKONTROLLE vor B1.2)' : ALT13 ? ' (NEGATIVKONTROLLE Stand B1.2)' : ''}: ${PASS} passed, ${FAIL} failed (${Math.round((Date.now() - T0) / 1000)} s)`);
if (FAIL) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log(ALT_BUILD ? 'B12_NEGATIVE_CONTROL_REPRODUCED' : ALT13 ? 'B13_NEGATIVE_CONTROL_REPRODUCED' : 'B13_EDIT_FORM_DRAFT_E2E_PROVED');
process.exit(0);
