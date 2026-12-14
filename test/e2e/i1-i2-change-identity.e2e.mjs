// ════════════════════════════════════════════════════════════════════════════
// B2-I1/I2 — dauerhafte Änderungskennung und Pull/Eigenecho per Kennung, im ECHTEN Zwei-App-Lauf. Test-Primary
// (com.lataif.app.e2e, Port 3011) und Test-Client als zweites Gerät (com.lataif.app.e2e.client). Gerüst aus self-echo-b21a.
// Run: node test/e2e/i1-i2-change-identity.e2e.mjs
//      Negativkontrolle: Primary aus dem Stand VOR I1 (ebf3ea72), I2_ALT=1 LATAIF_E2E_MIXED_VERSION=1 — Schutzprüfungen ROT erwartet.
//   H  historischer Eintrag ohne Kennung · S1 Rückstand > 100, Kennung je Eintrag, Echo per Kennung, PC2-Fassungsprüfung
//   S2 verlorene Push-Antwort + Neustart · S3 fehlende/falsche Einzelbestätigung · S4 gleiche Kennung, anderer Inhalt (409)
//   S6 Wiederherstellung einer älteren Sicherung (Testordner) · Gesamtbild · ISOLATION
// Die installierte Produktions-App, ihr Datenordner und ihre Ports werden nie berührt.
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
const OWNER_PW = 'i2-owner-' + Math.random().toString(36).slice(2);
const MGR_ID = 'pe-manager', MGR_EMAIL = 'manager.pe@lataif.com', MGR_NAME = 'PE Manager';

const RUN = join(os.tmpdir(), 'lataif-i2-change-identity', 'run-' + Date.now());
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
    // H — ein historischer Eintrag OHNE Kennung (wie vor I1 geschrieben), noch ungesendet.
    const k2 = db.prepare('SELECT * FROM customers WHERE id = ?').get(IDS.kunde2);
    const hist = { ...k2, notes: MARKE + '-HIST' };
    db.prepare('UPDATE customers SET notes = ? WHERE id = ?').run(hist.notes, IDS.kunde2);
    db.prepare("INSERT INTO sync_changelog (table_name, record_id, branch_id, action, data, synced, created_at) VALUES ('customers', ?, ?, 'update', ?, 0, ?)")
      .run(IDS.kunde2, branch_id, JSON.stringify(hist), now);
  } finally { db.close(); }
}
const ALT_BUILD = process.env.I2_ALT === '1';   // Negativkontrolle: Primary VOR I1   // Negativkontrolle: Primary VOR B2.1a   // Negativkontrolle mit dem Stand VOR B1.2: Verlust wird ERWARTET
// Negativkontrolle mit dem Stand B1.2 (vor B1.3): Kommission verliert Eingaben, die übrigen Masken schreiben nach einer
// Rückfrage den veralteten Klick-Stand.
const ALT13 = false;
const NEG = ALT_BUILD || ALT13;
// Produktion wird hier weder geöffnet noch gelesen (Gate process-isolation): ob sie unberührt bleibt, prüft
// test/e2e/production-isolation-control.mjs; diese Suite beweist ihre Isolation über Identität, Datenpfad, Port und Laufmarke.
const MARKE = 'I2-E2E-' + Date.now().toString(36);   // eindeutige Spur dieses Laufs (für den Isolationsbeweis)

/** Schutzprüfung: normal grün Pflicht; in der Negativkontrolle wird gezählt, wie viele ROT sind. */
const SCHUTZ = [];
const schutz = (c, m) => { SCHUTZ.push({ c: !!c, m }); if (!NEG) ok(c, m); else console.log(`  ${c ? 'grün' : 'ROT '}  ${m}`); };
// Push-Steuerung am Primary (dauerhaft bis zurückgesetzt): 'drop' = Anfrage geht hinaus, Antwort verloren;
// 'noresults' = Antwort ohne Einzelbestätigung; 'wrongid' = Bestätigung für eine fremde Kennung;
// 'mutate' = derselbe Eintrag mit derselben Kennung, aber anderem Inhalt.
const PUSH_HOOK = `
  if (!window.__i2Hook) {
    window.__i2Hook = true; window.__i2PushModus = null; window.__i2PushLog = [];
    const of = window.fetch;
    window.fetch = async (...a) => {
      let url = ''; try { url = String(a[0] && a[0].url ? a[0].url : a[0]); } catch (e) { url = ''; }
      const m = window.__i2PushModus;
      if (!/\\/api\\/sync\\/push$/.test(url) || !m) return of(...a);
      let init = a[1] || {};
      if (m === 'mutate') {
        const b = JSON.parse(init.body || '{}'); const c = (b.changes || []).find((x) => x.change_id) || (b.changes || [])[0];
        if (c) { const d = JSON.parse(c.data); d.notes = '${MARKE} MUTIERT'; c.data = JSON.stringify(d); }
        init = { ...init, body: JSON.stringify(b) };
        const r = await of(a[0], init); window.__i2PushLog.push(m + ':' + r.status); return r;
      }
      const r = await of(...a); try { await r.clone().text(); } catch (e) { /* egal */ }
      window.__i2PushLog.push(m + ':' + r.status);
      if (m === 'drop') throw new TypeError('I2: simulated lost push response');
      const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (m === 'noresults') return j({ synced: 1 });
      if (m === 'wrongid') return j({ synced: 0, results: [{ change_id: '00000000-0000-4000-8000-000000000000', status: 'duplicate', server_id: 1 }] });
      return r;
    };
  }
  return 1;`;
let PRIMARY_PID = null;
async function stoppen() {
  await spuelen(primary).catch(() => null);
  try { primary.close(); } catch { /* zu */ }
  primary = null;
  await closeTestWindow(PRIMARY_PID, APP); await waitTestImageGone('lataif.exe');
}
async function starten() {
  primary = await attach(APP_CDP, APP, appEnv());
  PRIMARY_PID = startedPids().pop();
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
  const end = Date.now() + 60000;
  while (Date.now() < end) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) break; } catch { /* noch nicht */ } await sleep(500); }
  await primary.ev(PUSH_HOOK);
}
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

try {
  assertE2eClientBinary(CLIENT_APP);
  const fremdVorher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'B21A Co');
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
  PRIMARY_PID = startedPids().pop();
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
  await primary.ev(PUSH_HOOK);


  // ══ B2-I1/I2 — dauerhafte Kennung + Pull/Echo per Kennung, am ECHTEN Primary mit PC2 als zweiter App ════════════
  const K = IDS.kunde, K2 = IDS.kunde2;
  const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const serverKopf = () => Number(dbQ(SERVER_DB, 'SELECT COALESCE(MAX(id), 0) AS m FROM sync_changelog')[0]?.m || 0);
  const stand = () => zahl('SELECT COALESCE(MAX(last_sync_id), 0) AS n FROM sync_cursor');
  const hatKennung = dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM pragma_table_info('sync_changelog') WHERE name = 'change_id'")[0]?.n === 1;
  const lokalZ = (wo) => hatKennung
    ? dbQ(BIZ_DB, 'SELECT id, change_id, synced, echo_pending FROM sync_changelog WHERE data LIKE ? ORDER BY id', ['%' + wo + '%'])
    : dbQ(BIZ_DB, 'SELECT id, NULL AS change_id, synced, echo_pending FROM sync_changelog WHERE data LIKE ? ORDER BY id', ['%' + wo + '%']);
  const srvZ = (wo) => dbQ(SERVER_DB, 'SELECT id, operation_id, protocol_version FROM sync_changelog WHERE data LIKE ? ORDER BY id', ['%' + wo + '%']);
  async function syncJetzt() {
    await geh(primary, '/settings?tab=sync');
    if (await warteBis(primary, "[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Sync Now')", 8000)) await clickText(primary, 'Sync Now');
  }
  async function bisServer(wo, t = 30000) { const end = Date.now() + t; while (Date.now() < end) { if (srvZ(wo).length > 0) return true; await sleep(250); } return false; }
  const pushModus = (m) => primary.ev(`window.__i2PushModus = ${S(m)}; return 1;`);
  console.log(`\n  ── I1/I2 Primary ${hatKennung ? 'mit' : 'OHNE'} Kennungsspalte`);

  // ── H historischer Eintrag ohne Kennung (vor dem ersten Abgleich angelegt) ──────────────────────────────────
  {
    const l = lokalZ(MARKE + '-HIST'); const s = srvZ(MARKE + '-HIST');
    ok(l.length === 1 && l[0].change_id === null && Number(l[0].synced) === 1, `H der historische Eintrag ging ohne erfundene Kennung hinaus (${S(l)})`);
    ok(s.length === 1 && s[0].operation_id === null, `H …und liegt auf dem Server ohne Kennung (${S(s)})`);
    ok(Number(l[0]?.echo_pending) === 0, 'H sein Echo wurde über B2.1a (Inhalt) erkannt und verbraucht');
    ok(String(zeile('customers', K2).notes) === MARKE + '-HIST', 'H der Stand bleibt');
  }

  // ── S1 Rückstand > 100, Kennung je Eintrag, Echo nach Kennung, PC2-Fassungsprüfung ────────────────────────
  let versuch = 0, sauber = false, X = '', Y = '', revX = 0, revY = 0, kopfVorher = 0;
  while (!sauber && versuch < 3) {
    versuch++;
    ok(await syncRuhe(), `S1 Versuch ${versuch}: Ausgangslage ohne Rückstand`);
    kopfVorher = serverKopf();
    X = `${MARKE} X${versuch}`; Y = `${MARKE} Y${versuch}`;
    const a = await sende(client, 'customers.update', { id: K, phone: X });
    revX = rev('customers', K);
    for (let i = 0; i < 110; i++) await sende(client, 'customers.update', { id: K2, notes: `${MARKE} f${versuch}-${i}` });
    const b = await sende(client, 'customers.update', { id: K, phone: Y });
    revY = rev('customers', K);
    const offen = zahl('SELECT COUNT(*) AS n FROM sync_changelog WHERE synced = 0');
    sauber = a.body?.ok === true && b.body?.ok === true && serverKopf() === kopfVorher && offen >= 112;
    console.log(`      (Versuch ${versuch}: ${offen} ungesendet, Server ${kopfVorher}→${serverKopf()}, Fassung X ${revX} / Y ${revY})`);
  }
  ok(sauber, 'S1 der Rückstand steht: X, 110 andere, Y — alles ungesendet');
  {
    const neu = lokalZ(`${MARKE} f${versuch}-`);
    const ids = neu.map((r) => r.change_id);
    schutz(neu.length === 110 && ids.every((c) => c && UUID4.test(c)) && new Set(ids).size === 110, `S1 jeder neue Eintrag trägt eine eigene UUID v4 (${ids.filter((c) => c && UUID4.test(c)).length}/110)`);
  }
  await syncJetzt();
  let gelaufen = false;
  { const end = Date.now() + 30000; while (Date.now() < end) { if (stand() >= kopfVorher + 100) { gelaufen = true; break; } await sleep(150); } }
  ok(gelaufen, `S1 ein Lauf hat höchstens 100 geschoben und die Echos geholt (Stand ${stand()}, Server ${serverKopf()})`);
  const nachLauf = zeile('customers', K);
  ok(nachLauf.phone === Y && Number(nachLauf.revision) === revY, `S1 das eigene Echo X setzt den ungesendeten Stand Y nicht zurück, Fassung bleibt ${revY} (${S([nachLauf.phone, nachLauf.revision])})`);
  const pc2 = await sende(client, 'customers.update', { id: K, phone: `${MARKE} PC2-alt`, expectedRevision: revX });
  ok(pc2.body?.ok !== true && /RECORD_CHANGED/.test(S(pc2.body)), `S1 PC2-Konfliktprüfung: der veraltete Auftrag (gesehen ${revX}) wird abgelehnt`);
  ok(await syncRuhe(), 'S1 alle Läufe zur Ruhe gekommen');
  {
    const s = srvZ(`${MARKE} f${versuch}-`);
    const ops = s.map((r) => r.operation_id);
    schutz(s.length === 110 && ops.every(Boolean) && new Set(ops).size === 110 && s.every((r) => Number(r.protocol_version) === 3),
      `S1 der Server hält je Änderung genau eine Zeile mit ihrer Kennung (operation_id, Protokoll 3) (${s.length}, ${new Set(ops.filter(Boolean)).size})`);
    const l = lokalZ(`${MARKE} f${versuch}-`);
    schutz(l.every((r, i) => r.change_id === ops[i]), 'S1 lokale Kennung = Server-Kennung, Eintrag für Eintrag');
    schutz(zahl('SELECT COUNT(*) AS n FROM sync_changelog WHERE echo_pending = 1') === 0 && l.every((r) => Number(r.echo_pending) === 0),
      'S1 Echos per Kennung zugeordnet: keine Inhaltsmarkierung für Einträge mit Kennung');
    ok(zeile('customers', K).phone === Y && String(zeile('customers', K2).notes) === `${MARKE} f${versuch}-109`, 'S1 Endstand Y, die 110 anderen vollständig');
  }

  // ── S2 verlorene Push-Antwort, dann Neustart des Primary (unterbrochener Abgleich) ──────────────────────────
  {
    const W = MARKE + ' S2';
    await sende(client, 'customers.update', { id: K2, notes: W });
    await pushModus('drop');
    await syncJetzt();
    ok(await bisServer(W), 'S2 der Server hat die Änderung festgeschrieben, die Antwort ging verloren');
    const vorNeustart = lokalZ(W);
    ok(vorNeustart.length === 1 && Number(vorNeustart[0].synced) === 0, `S2 lokal gilt sie als ungesendet (${S(vorNeustart)})`);
    await stoppen(); await starten();
    ok(await syncRuhe(), 'S2 nach dem Neustart zur Ruhe gekommen');
    const s = srvZ(W), l = lokalZ(W);
    schutz(s.length === 1, `S2 erneutes Senden nach Neustart legt keine zweite Server-Zeile an (${s.length})`);
    schutz(l.length === 1 && Number(l[0].synced) === 1 && l[0].change_id === s[0]?.operation_id, `S2 dieselbe Kennung, als Wiederholung bestätigt (${S(l)} / ${S(s)})`);
    ok(String(zeile('customers', K2).notes) === W, 'S2 der Stand bleibt');
  }

  // ── S3 fehlende oder falsche Einzelbestätigung markiert nichts ─────────────────────────────────────────────
  {
    const W = MARKE + ' S3';
    await sende(client, 'customers.update', { id: K2, notes: W });
    await pushModus('noresults');
    await syncJetzt();
    ok(await bisServer(W), 'S3 angekommen (Antwort ohne results)');
    await sleep(1500); await spuelen(primary);
    schutz(Number(lokalZ(W)[0]?.synced) === 0, `S3 Antwort ohne Einzelbestätigung: nichts als gesendet markiert (${S(lokalZ(W))})`);
    await pushModus('wrongid');
    await syncJetzt(); await sleep(2500); await spuelen(primary);
    schutz(Number(lokalZ(W)[0]?.synced) === 0, `S3 Bestätigung für eine fremde Kennung: nichts markiert (${S(lokalZ(W))})`);
    await pushModus(null);
    ok(await syncRuhe(), 'S3 danach zur Ruhe gekommen');
    schutz(srvZ(W).length === 1 && Number(lokalZ(W)[0]?.synced) === 1, `S3 genau eine Server-Zeile, jetzt bestätigt (${srvZ(W).length})`);
  }

  // ── S4 gleiche Kennung, anderer Inhalt: ausdrücklicher Konflikt, kein Überschreiben ─────────────────────────
  {
    const W = MARKE + ' S4';
    await sende(client, 'customers.update', { id: K2, notes: W });
    await pushModus('drop');
    await syncJetzt();
    ok(await bisServer(W), 'S4 der Server hat die Änderung');
    await pushModus('mutate');
    await syncJetzt(); await sleep(3000); await spuelen(primary);
    const l = lokalZ(W);
    schutz(srvZ(MARKE + ' MUTIERT').length === 0 && srvZ(W).length === 1, `S4 der Server überschreibt nichts und legt nichts an (${srvZ(MARKE + ' MUTIERT').length} / ${srvZ(W).length})`);
    schutz(l.length === 1 && Number(l[0].synced) === 2, `S4 der Konflikteintrag wird sichtbar zurückgehalten (synced ${l[0]?.synced})`);
    const log = await primary.ev('return JSON.stringify(window.__i2PushLog || []);');
    ok(/409/.test(String(log)), `S4 der Server antwortet 409 (${String(log).slice(0, 160)})`);
    await pushModus(null);
    // §15.5 Kaskade (7b8e7105, v0.8.134): eine SPÄTERE Änderung an DEMSELBEN Datensatz hängt vom festgehaltenen Konflikt ab —
    // sie bleibt ebenfalls sichtbar zurückgehalten (synced 2), statt auf einem ungeklärten Stand aufzusetzen.
    const W2 = MARKE + ' S4b';
    await sende(client, 'customers.update', { id: K2, notes: W2 });
    ok(await syncRuhe(), 'S4 der Abgleich kommt danach zur Ruhe');
    schutz(srvZ(W2).length === 0 && lokalZ(W2).length === 1 && Number(lokalZ(W2)[0]?.synced) === 2 && String(zeile('customers', K2).notes) === W2,
      `S4 eine spätere Änderung an DEMSELBEN Kunden bleibt mit dem Konflikt zurückgehalten (Kaskade), lokal gespeichert (Server ${srvZ(W2).length}, lokal ${S(lokalZ(W2))})`);
    // …andere Datensätze gehen weiter.
    const W3 = MARKE + ' S4c';
    await sende(client, 'customers.update', { id: K, notes: W3 });
    ok(await syncRuhe(), 'S4 spätere Änderungen an anderen Datensätzen gehen weiter');
    ok(srvZ(W3).length === 1 && Number(lokalZ(W3)[0]?.synced) === 1 && String(zeile('customers', K).notes) === W3,
      `S4 …einmal auf dem Server, bestätigt, Stand S4c (Server ${srvZ(W3).length}, lokal ${S(lokalZ(W3))})`);
  }

  // ── S6 Wiederherstellung einer älteren Sicherung ──────────────────────────────────────────────────────────
  {
    const SICHERUNG = join(RUN, 'sicherung-lataif.db');
    await syncRuhe(); await stoppen();
    copyFileSync(BIZ_DB, SICHERUNG);
    await starten();
    const VERW = MARKE + ' S6-verworfen';
    await sende(client, 'customers.update', { id: K, phone: VERW });
    ok(await syncRuhe(), 'S6 die spätere Arbeit ist gesendet');
    const verworfenLokal = lokalZ(VERW)[0];
    await stoppen();
    copyFileSync(SICHERUNG, BIZ_DB);                           // ältere Sicherung zurück (nur Testordner)
    await starten();
    console.log(`      (direkt nach dem Start mit der Sicherung: Telefon ${S(zeile('customers', K).phone)})`);
    ok(await syncRuhe(), 'S6 nach der Wiederherstellung zur Ruhe gekommen');
    ok(zeile('customers', K).phone === VERW, `S6 die Änderung aus der verworfenen Zeitlinie kommt vom Server zurück (${zeile('customers', K).phone})`);
    const NEU = MARKE + ' S6-neu';
    await sende(client, 'customers.update', { id: K, phone: NEU });
    ok(await syncRuhe(), 'S6 neue Arbeit nach der Wiederherstellung gesendet');
    const neuLokal = lokalZ(NEU)[0];
    console.log(`      (lokale Laufnummer verworfen ${verworfenLokal?.id} / neu ${neuLokal?.id})`);
    schutz(neuLokal && Number(neuLokal.synced) === 1 && neuLokal.change_id && neuLokal.change_id !== verworfenLokal?.change_id && srvZ(NEU).length === 1,
      `S6 neue Kennung, kein Konflikt, eine Server-Zeile (${S(neuLokal)})`);
    ok(zeile('customers', K).phone === NEU, 'S6 Endstand: die neue Arbeit');
  }

  // ── Gesamtbild ───────────────────────────────────────────────────────────────────────────────────────────
  {
    const doppelt = Number(dbQ(SERVER_DB, 'SELECT COUNT(*) AS n FROM (SELECT operation_id FROM sync_changelog WHERE operation_id IS NOT NULL GROUP BY tenant_id, operation_id HAVING COUNT(*) > 1)')[0]?.n ?? -1);
    ok(doppelt === 0, 'GESAMT keine Kennung doppelt auf dem Server');
    const mehrfach = Number(dbQ(SERVER_DB, `SELECT COUNT(*) AS n FROM (SELECT data FROM sync_changelog WHERE data LIKE ? GROUP BY record_id, action, data HAVING COUNT(*) > 1)`, ['%' + MARKE + '%'])[0]?.n ?? -1);
    schutz(mehrfach === 0, `GESAMT kein Inhalt dieses Laufs doppelt auf dem Server (${mehrfach})`);
    ok(zahl('SELECT COUNT(*) AS n FROM sync_changelog WHERE synced = 0') === 0 && zahl('SELECT COUNT(*) AS n FROM sync_changelog WHERE synced = 2') === 2, `GESAMT nichts ungesendet, genau der Konflikteintrag und seine Folgeänderung (Kaskade) zurückgehalten (${S(dbQ(BIZ_DB, 'SELECT id, table_name, record_id, action, synced FROM sync_changelog WHERE synced != 1 ORDER BY id'))})`);
  }

  // ISOLATION: Pfade, Ports, Spuren
  const pfad = dbQ(BIZ_DB, 'SELECT 1')[0] ? BIZ_DB : '';
  ok(/com\.lataif\.app\.e2e/.test(pfad) && !/E:[\\/]LATAIF/i.test(pfad), `ISOLATION Test-Datenbank ${pfad}`);
  const spurT = zahl("SELECT COUNT(*) AS n FROM sync_changelog WHERE data LIKE ?", ['%' + MARKE + '%']);
  ok(spurT > 0, `ISOLATION Laufmarke ${MARKE}: Test-Changelog ${spurT} Zeilen (im Test-Primary, Port 3011)`);
  ok(zahl('SELECT COUNT(*) AS n FROM customers WHERE id IN (?, ?)', [IDS.kunde, IDS.kunde2]) === 2, 'ISOLATION die Testdatensätze liegen in der Test-Datenbank');
  const clientZiel = await client.ev(`return JSON.stringify(Object.keys(localStorage).filter(k=>/server|host|url/i.test(k)).map(k=>localStorage.getItem(k)).join(' '));`).catch(() => '');
  const zielAdressen = String(clientZiel).match(/(?:\d{1,3}\.){3}\d{1,3}:\d+|localhost:\d+/g) ?? [];   // jede Adresse muss der Test-Primary sein
  ok(zielAdressen.length > 0 && zielAdressen.every((z) => z === '127.0.0.1:3011'), `ISOLATION Sync-Ziel des Test-Clients ${String(clientZiel).slice(0, 120)}`);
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
const rotSchutz = SCHUTZ.filter((x) => !x.c).length;
console.log(`\ni1/i2 change identity e2e${ALT_BUILD ? ' (NEGATIVKONTROLLE vor I1)' : ''}: ${PASS} passed, ${FAIL} failed, Schutz ${SCHUTZ.length - rotSchutz}/${SCHUTZ.length} grün (${Math.round((Date.now() - T0) / 1000)} s)`);
if (ALT_BUILD) { for (const f of fails) console.log('  (alt) ' + f); }
if (FAIL && !ALT_BUILD) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
if (ALT_BUILD) { console.log(rotSchutz > 0 ? `I2_NEGATIVE_CONTROL_REPRODUCED (${rotSchutz} von ${SCHUTZ.length} Schutzprüfungen ROT)` : 'I2_NEGATIVE_CONTROL_NOT_REPRODUCED'); process.exit(rotSchutz > 0 ? 0 : 1); }
console.log('I1_I2_CHANGE_IDENTITY_E2E_PROVED');
process.exit(0);
