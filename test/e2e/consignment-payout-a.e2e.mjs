// ════════════════════════════════════════════════════════════════════════════
// v0.8.125 CONSIGNMENT PAYOUT LÖSUNG A — Zwei-App-E2E in der echten Test-App (Primary + PC2), Maus und Tastatur.
// Run: node test/e2e/consignment-payout-a.e2e.mjs
//
//   SEED  vier ECHTE Alt-Fälle aus der Verkaufsfolge v0.8.124 (`test/e2e/fixtures/consignor-loss-legacy-0124.json`, erzeugt von
//         `test/v0125/gen-legacy-e2e-fixture.ts`): Einkauf 250 + ConsignorLoss 100 PENDING (Agreed 350, verkauft 250).
//         A gemischt wie SINV-58/CON-6 (28.11.), B nur Kommission (28.11.), C 20.09. (Q3/2026 eingereicht), D 20.06. (vor dem
//         Buchungsstichtag 01.07.2026).
//   N  Neue Verkäufe über PC2 (consignments.record_sale): Gewinn 500, Null 350, Verlust 250 (ohne Bestätigung ⇒ Nein),
//      gemischt (eigene Ware + Kommission 250): Einkauf immer 350, keine ConsignorLoss-Ausgabe, Wareneinsatz 350.
//   A  Primary „Edit Invoice" (SINV wie 58, voll bezahlt): Hinweis, Haken per Maus, Grund per Tastatur, Speichern ⇒ derselbe
//      Einkauf 350, Ausgabe storniert, Gesamtschuld 350 und Ergebnis unverändert, Originaltag, Rechnung unverändert, Audit, Sync.
//   B  PC2 „Edit Invoice": dasselbe als EIN Fernauftrag invoices.update mit migrateConsignorLoss.
//   C  PC2: Q3/2026 eingereicht ⇒ Nein, nichts geändert.   D  Primary: vor dem Stichtag ⇒ Nein, nichts geändert.
//   P  Auszahlung: Teil- und Restzahlung des Verlust-Einkaufs, volle Auszahlung des umgestellten Einkaufs ⇒ Schuld 0.
//   E  Hauptbuch/Lager/AP/AR, PC2 ohne Datenbank, Prozess-Isolation.
//
// PROZESS-ISOLATION (Gerüst mixed-invoice-p4): gestartet nur über `spawnTracked`, beendet nur, was dieser Lauf gestartet hat
// oder was am EXAKTEN Test-Pfad läuft. Ports 3011/9223/9224, Datenordner com.lataif.app.e2e(.client). Die installierte
// Produktions-App, E:\LATAIF\Data und die Ports 3001/3443 werden nie berührt.
// ════════════════════════════════════════════════════════════════════════════
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { maus, tippe } from './_e2e-mouse.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, foreignProcesses, closeTestWindow, startedPids, clearTestClientPendingSaves } from './_e2e-process.mjs';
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
const OWNER_PW = 'p3-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-payout-a', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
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
    this.events = [];
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.consoleAPICalled' && /error|warn/.test(m.params?.type || '')) {
        this.events.push(`${m.params.type}: ${(m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')}`.slice(0, 400));
      }
      if (m.method === 'Runtime.exceptionThrown') {
        this.events.push(`exception: ${m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || ''}`.slice(0, 400));
      }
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
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
async function click(c, sel) {
  const r = await c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; if (e.disabled) return 'DISABLED'; e.click(); return 'OK';`);
  if (r !== 'OK') throw new Error(`click ${sel} → ${r}`);
}
/** Klick ohne Abbruch: 'OK' oder der Grund. */
const klick = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; e.click(); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)}); if(!b) return 'NO:'+${S(t)}; if (b.disabled) return 'DISABLED'; b.click(); return 'OK';`);
/** Den Knopf `sel` in der Karte, die `karte` zeigt — die kleinste Umgebung mit genau diesem einen Knopf. */
const klickInKarte = (c, karte, sel) => c.ev(`const kand=[...document.querySelectorAll(${S(sel)})]; for (const x of kand) { let p=x; for(let i=0;i<12&&p;i++){ p=p.parentElement; if(!p) break; if ((p.innerText||'').includes(${S(karte)})) { if (p.querySelectorAll(${S(sel)}).length===1) { if (x.disabled) return 'DISABLED'; x.click(); return 'OK'; } break; } } } return 'NO-KARTE:'+${S(karte)};`);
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
const alleOk = (r) => { const schlecht = r.filter((x) => x !== 'OK'); return schlecht.length ? 'FELD:' + schlecht.join(',') : 'OK'; };
const q = (sel) => `document.querySelector(${S(sel)})`;

// Der Beobachter: Fernaufträge, ihre Antworten, Datenbankgriffe, Kern-Aufrufe, Dialoge — und EINE
// verlorene Antwort auf Wunsch.
const BEOBACHTER = `
  if (window.__r6dInstalliert) { /* schon da */ } else {
  window.__r6dInstalliert = true;
  window.__cmds = []; window.__answers = []; window.__dbHits = []; window.__invokes = []; window.__alerts = []; window.__dropNext = null;
  window.alert = (m) => { window.__alerts.push(String(m)); };
  window.confirm = () => true;
  const merke = (t) => window.__dbHits.push(String(t).slice(0, 200));
  window.addEventListener('error', (e) => { if (/Database not initialized/.test(String(e.message))) merke(e.message); });
  window.addEventListener('unhandledrejection', (e) => { if (/Database not initialized/.test(String(e.reason))) merke(e.reason); });
  const oe = console.error;
  console.error = (...a) => { const t = a.map((x) => (x && x.message) ? x.message : String(x)).join(' '); if (/Database not initialized/.test(t)) merke(t); oe(...a); };
  const ow = console.warn;
  console.warn = (...a) => { const t = a.map((x) => (x && x.message) ? x.message : String(x)).join(' '); if (/Database not initialized/.test(t)) merke(t); ow(...a); };
  (function haken() {
    const t = window.__TAURI_INTERNALS__;
    if (t && t.invoke && !t.__r6d) {
      const oi = t.invoke.bind(t);
      t.invoke = (cmd, args, opts) => { window.__invokes.push(String(cmd)); return oi(cmd, args, opts); };
      t.__r6d = true;
    } else if (!t || !t.__r6d) setTimeout(haken, 30);
  })();
  const of = window.fetch;
  window.fetch = async (...a) => {
    let url = '';
    try { url = String(a[0] && a[0].url ? a[0].url : a[0]); } catch (e) { url = ''; }
    let body = null;
    if (/\\/api\\/command$/.test(url)) {
      try { body = JSON.parse((a[1] && a[1].body) || '{}'); let auth = ''; try { const h = (a[1] && a[1].headers) || {}; auth = h.Authorization || h.authorization || ''; } catch (e) { auth = ''; } window.__cmds.push({ op: body.op, commandId: body.commandId, payload: body.payload, url, auth }); } catch (e) { /* kein lesbarer Rumpf */ }
    }
    if (body && window.__dropNext && body.op === window.__dropNext) {
      // Die Anfrage GEHT hinaus und wird am Primary ausgeführt — nur die Antwort kommt nie an.
      window.__dropNext = null;
      const r0 = await of(...a);
      try { await r0.text(); } catch (e) { /* egal */ }
      window.__answers.push({ op: body.op, commandId: body.commandId, dropped: true });
      throw new TypeError('R6D: simulated lost response');
    }
    const r = await of(...a);
    if (body && body.op && !/\\.(get|list)$/.test(String(body.op))) {
      try {
        const j = await r.clone().json();
        window.__answers.push({ op: body.op, commandId: body.commandId, status: r.status, ok: !!(j && j.ok === true), error: (j && j.error) || null, replayed: !!(j && j.value && j.value.replayed) });
      } catch (e) { window.__answers.push({ op: body.op, commandId: body.commandId, status: r.status, unreadable: true }); }
    }
    return r;
  };
  }
`;
const DIALOGE_PRIMARY = 'window.__alerts = window.__alerts || []; window.alert = (m) => { window.__alerts.push(String(m)); }; window.confirm = () => true; return 1;';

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
// Datenbankgriffe und Kern-Aufrufe über ALLE Seiten des Laufs (ein Neuladen leert die Fensterlisten).
const ALLE_TREFFER = [], ALLE_AUFRUFE = [];
async function ernte(c) {
  try { ALLE_TREFFER.push(...(await treffer(c))); ALLE_AUFRUFE.push(...(await aufrufe(c))); } catch { /* Seite schon weg */ }
}
async function lade(c, route) {
  await ernte(c);
  await steuer.ev(`location.replace(${S(route)}); return 1;`);
  try { c.close(); } catch { /* zu */ }
  await sleep(3200);
  return attachOnly(CLIENT_CDP, 30000);
}
const geh = (p, route) => p.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`);
/** Am Primary frisch einsteigen: über eine andere Seite, damit die Zielseite neu lädt (frische Fassung). */
async function gehFrisch(p, route) {
  await geh(p, '/tasks');
  await sleep(700);
  await geh(p, route);
  await sleep(900);
}
const kommandos = (c) => c.ev('return JSON.stringify(window.__cmds || []);').then((s) => JSON.parse(s || '[]'));
const buchungen = async (c) => (await kommandos(c)).filter((x) => !/\.(list|get)$/.test(String(x.op)) && !/^store\.|^page\.|^domain\.|^session\./.test(String(x.op)));
const antworten = (c) => c.ev('return JSON.stringify(window.__answers || []);').then((s) => JSON.parse(s || '[]'));
const treffer = (c) => c.ev('return JSON.stringify(window.__dbHits || []);').then((s) => JSON.parse(s || '[]'));
const aufrufe = (c) => c.ev('return JSON.stringify(window.__invokes || []);').then((s) => JSON.parse(s || '[]'));
const spuelen = (p) => p.ev('return await window.__TAURI_INTERNALS__.invoke("flush_database_now").catch((e)=>String(e));');
const FEHLER_SEL = '[data-save-error],[data-gold-settle-error],[data-material-error],[data-gold-usage-error],[data-scrap-form-error]';
const fehlerText = (c, sel = FEHLER_SEL) => c.ev(`return [...document.querySelectorAll(${S(sel)})].map(e=>e.textContent).join(' | ');`).catch(() => '');
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
let primary = null, client = null;

async function warteAuf(pruefe, runden = 40) {
  for (let i = 0; i < runden; i++) {
    await spuelen(primary);
    if (pruefe()) return true;
    await sleep(400);
  }
  return false;
}

/**
 * Der Primary synchronisiert (Auto-LAN) mit seinem EIGENEN Sync-Server: alle 30 s schiebt er seine
 * Änderungen hoch und spielt sie als Echo wieder ein (applyUpsert → UPDATE → der Fassungs-Trigger
 * zählt +1). Das ist ein Hintergrundlauf, der mit der geprüften Buchung nichts zu tun hat — gemessen
 * im ersten Lauf: ohne Warten traf er zwischen „Seite geladen" und „Speichern" und machte die
 * gesehene Fassung alt (RECORD_CHANGED ohne fremde Änderung). Deshalb wird vor jedem Laden und vor
 * jedem Vergleich gewartet, bis der Primary nichts mehr zu schieben hat und sein Echo eingespielt ist.
 */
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
      // Nicht 30 s auf den Zeitgeber warten: derselbe Lauf über den Knopf „Sync Now" des Primary
      // (Einstellungen → Sync / Server). Nur dieser Knopf — nie „Disconnect".
      angestossen = true;
      await geh(primary, '/settings?tab=sync');
      if (await warteBis(primary, "[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Sync Now')", 8000)) {
        await clickText(primary, 'Sync Now');
      }
    }
    await sleep(700);
  }
  console.log('      (sync) der Echo-Lauf des Primary kam nicht zur Ruhe');
  return false;
}

// ── Datenbank-Blick ──────────────────────────────────────────────────────────
const idSet = (t) => new Set(dbQ(BIZ_DB, `SELECT id FROM ${t}`).map((r) => r.id));
const neueZeilen = (t, vorher, where = '1=1', params = []) => dbQ(BIZ_DB, `SELECT * FROM ${t} WHERE ${where}`, params).filter((r) => !vorher.has(r.id));
const zeile = (t, id) => dbQ(BIZ_DB, `SELECT * FROM ${t} WHERE id = ?`, [id])[0] || {};
const zahl = (sql, params = []) => Number(Object.values(dbQ(BIZ_DB, sql, params)[0] || { n: 0 })[0] || 0);
const ledgerMax = () => zahl('SELECT COALESCE(MAX(rowid), 0) AS m FROM ledger_entries');
const buchungenSeit = (row) => dbQ(BIZ_DB, 'SELECT account, direction, amount, source_module, transaction_id, reverses_entry_id FROM ledger_entries WHERE rowid > ? ORDER BY rowid', [row]);
const ledgerNorm = (rows) => S(rows.map((r) => [r.account, r.direction, Math.round(Number(r.amount) * 1000), r.source_module, r.reverses_entry_id ? 'R' : '']).map((x) => S(x)).sort());
const bestand21 = () => zahl("SELECT COALESCE(SUM(weight_grams), 0) AS g FROM precious_metals WHERE metal_type = 'gold' AND status = 'in_stock' AND karat = '21K'");
const spotSilber = () => Number(dbQ(BIZ_DB, "SELECT value FROM settings WHERE key = 'spot_price.silver'")[0]?.value ?? NaN);

const clickIncludes = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes(${S(t)})); if(!b) return 'NO:'+${S(t)}; if (b.disabled) return 'DISABLED'; b.click(); return 'OK';`);

// ══════════════════════════════════════════════════════════════════════════════
// Die Welt: die Zeilen der vier Alt-Fälle (v0.8.124) + Buchungsstichtag 01.07.2026 + Q3/2026 eingereicht
// ══════════════════════════════════════════════════════════════════════════════
const FIX = JSON.parse(readFileSync(join(process.cwd(), 'test', 'e2e', 'fixtures', 'consignor-loss-legacy-0124.json'), 'utf8'));
const F = FIX.ids;
function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id;
    if (!branch_id) throw new Error('keine Filiale nach dem Onboarding');
    const owner = (db.prepare('SELECT id FROM users ORDER BY created_at LIMIT 1').get() || {}).id;
    if (!owner) throw new Error('kein Benutzer nach dem Onboarding');
    const map = (v) => (v === FIX.branch ? branch_id : v === 'user-test' || v === 'user-pc2' ? owner : v);
    // Die Tabellen kommen alphabetisch; die Fremdschlüssel werden erst nach dem Einfügen geprüft (foreign_key_check).
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    for (const [t, rows] of Object.entries(FIX.tables)) {
      if (t === 'remote_command_ledger' || t === 'tasks') continue;   // Fernauftrags-Protokoll und automatische Preis-Erinnerungen des Generators gehören nicht zur Welt
      const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name);
      if (!cols.length) throw new Error('Tabelle fehlt in der App: ' + t);
      for (const roh of rows) {
        const row = Object.fromEntries(Object.entries(roh).map(([k, v]) => [k, map(v)]));
        const namen = Object.keys(row).filter((k) => cols.includes(k));
        const sql = `INTO ${t} (${namen.join(', ')}) VALUES (${namen.map(() => '?').join(', ')})`;
        if (t === 'document_sequences') {
          db.prepare('INSERT OR IGNORE ' + sql).run(...namen.map((k) => row[k]));
          db.prepare('UPDATE document_sequences SET next_number = MAX(next_number, ?) WHERE doc_type = ?').run(row.next_number, row.doc_type);
        } else if (t === 'ledger_sequence' || t === 'sku_sequences') {
          db.prepare('INSERT OR IGNORE ' + sql).run(...namen.map((k) => row[k]));
        } else {
          db.prepare('INSERT ' + sql).run(...namen.map((k) => row[k]));
        }
      }
    }
    const max = Number(db.prepare('SELECT COALESCE(MAX(entry_no), 0) AS m FROM ledger_entries WHERE branch_id = ?').get(branch_id).m);
    db.prepare('INSERT OR IGNORE INTO ledger_sequence (branch_id, next_no, updated_at) VALUES (?, ?, ?)').run(branch_id, max + 1, new Date().toISOString());
    db.prepare('UPDATE ledger_sequence SET next_no = MAX(next_no, ?) WHERE branch_id = ?').run(max + 1, branch_id);
    const now = new Date().toISOString();
    db.prepare('INSERT OR REPLACE INTO settings (branch_id, key, value, category, updated_at) VALUES (?, ?, ?, ?, ?)').run(branch_id, 'accounting.opening_date', '2026-07-01', 'accounting', now);
    insert(db, 'vat_filings', { id: 'e2e-vat-q3', branch_id, year: 2026, quarter: 3, filed_at: '2026-10-10T09:00:00.000Z', filed_by: 'e2e', note: 'E2E Q3 eingereicht', created_at: now });
    const fk = db.prepare('PRAGMA foreign_key_check').all();
    if (fk.length) throw new Error('Fremdschlüssel offen: ' + JSON.stringify(fk.slice(0, 3)));
    db.exec('COMMIT');
    db.exec('PRAGMA foreign_keys = ON');
  } catch (e) { try { db.exec('ROLLBACK'); } catch { /* zu */ } throw e; } finally { db.close(); }
}
const konto = (acc) => zahl("SELECT ROUND(COALESCE(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END),0),3) AS n FROM ledger_entries WHERE account = ?", [acc]);
const BILANZ = ['CASH', 'BANK', 'CARD_CLEARING', 'BENEFIT', 'ACCOUNTS_RECEIVABLE', 'ACCOUNTS_PAYABLE', 'INVENTORY', 'VAT_OUTPUT', 'VAT_INPUT', 'MARGIN_VAT',
  'SUPPLIER_CREDIT', 'CUSTOMER_CREDIT', 'CUSTOMER_DEPOSITS', 'GOLD_CREDIT_CLEARING'];
const gewinn = () => -zahl(`SELECT ROUND(COALESCE(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END),0),3) AS n FROM ledger_entries
  WHERE account NOT IN (${BILANZ.map((b) => `'${b}'`).join(',')})`);
/** Was der Einlieferer für diese Kommission noch bekommt: offener Einkauf + offene Alt-Ausgabe. */
const schuld = (cid) => zahl(`SELECT ROUND(COALESCE((SELECT SUM(p.remaining_amount) FROM purchases p WHERE p.status NOT IN ('CANCELLED','DRAFT')
    AND (p.source_consignment_id = ? OR EXISTS (SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.source_consignment_id = ?))), 0)
  + COALESCE((SELECT SUM(amount - paid_amount) FROM expenses WHERE category = 'ConsignorLoss' AND status != 'CANCELLED' AND related_entity_id = ?), 0), 3) AS n`, [cid, cid, cid]);
const verluste = () => zahl("SELECT COUNT(*) AS n FROM expenses WHERE category = 'ConsignorLoss'");

try {
  assertE2eClientBinary(CLIENT_APP);
  const fremdVorher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'BM Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'BM Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'BM Admin');
    await setVal(primary, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
    await setVal(primary, 'input[placeholder="Choose a password"]', ONBOARD_PW);
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="10"]');
    await setVal(primary, 'input[placeholder="10"]', '10');
    await primary.ev("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;");
  }
  await waitFor(primary, SHELL, 60000);
  await spuelen(primary).catch(() => null);
  await sleep(1200);
  // Regulär schließen (`closeTestWindow`): ein hartes Beenden direkt nach dem Onboarding verliert die neueste Sitzung,
  // wenn sie noch nicht in der Datei steht („not-issued-here") — der Neustart stünde dann an der Anmeldemaske.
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
  const LEDGER_BASIS = ledgerMax();

  // ══ MIXED-INVOICE P4 — Hilfen dieses Laufs ═══════════════════════════════════════════════════════
  /** Ein Fernauftrag von PC2 mit DESSEN Anmeldung, genau wie die Maske ihn schickt (Aufbau der Welt). */
  async function sende(c, op, payload) {
    const auth = (await kommandos(c)).map((x) => x.auth).find(Boolean) || '';
    const url = `http://127.0.0.1:${PORT}/api/command`;
    return JSON.parse(await c.ev(`const r = await fetch(${S(url)}, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: ${S(auth)} }, body: JSON.stringify({ op: ${S(op)}, commandId: crypto.randomUUID(), payload: ${S(payload)} }) }); let b = null; try { b = await r.json(); } catch (e) { b = null; } return JSON.stringify({ status: r.status, body: b });`));
  }
  /** Sichtabnahme: ein Bild der sichtbaren Maske, nur wenn LATAIF_SHOTS gesetzt ist (ändert nichts am Lauf). */
  async function foto(c, name, sel) {
    const dir = process.env.LATAIF_SHOTS || '';
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true });
      if (sel) { await c.ev(`document.querySelector(${S(sel)})?.scrollIntoView({ block: 'center' }); return 1;`); await sleep(250); }
      const r = await c.send('Page.captureScreenshot', { format: 'png' });
      (await import('node:fs')).writeFileSync(join(dir, name + '.png'), Buffer.from(r.data, 'base64'));
    } catch (e) { console.log('  (Foto ' + name + ' nicht möglich: ' + String(e).slice(0, 80) + ')'); }
  }
  const kon = (id) => zeile('consignments', id);
  const GRUND = 'textarea[placeholder^="Explain why this invoice"]';
  const maskenFehler = async (c) => { try { return String(await c.ev("const e = document.querySelector('[data-save-error]'); return e ? 'FEHLER: ' + e.textContent : 'KEIN-FEHLERKASTEN @ ' + location.pathname + ' :: ' + document.body.innerText.slice(0, 300).replace(/\\s+/g, ' ');")); } catch (e) { return 'EV-FEHLER: ' + String(e).slice(0, 200); } };
  const einkaufVon = (cid) => dbQ(BIZ_DB, `SELECT p.* FROM purchases p WHERE p.status != 'CANCELLED'
    AND (p.source_consignment_id = ? OR EXISTS (SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.source_consignment_id = ?))
    ORDER BY p.rowid DESC`, [cid, cid])[0] || {};
  const zeileKon = (inv, cid) => dbQ(BIZ_DB, `SELECT ROUND(il.purchase_price_snapshot,3) AS c, ROUND(il.line_total,3) AS g, il.tax_scheme AS t
    FROM invoice_lines il JOIN consignments c ON c.product_id = il.product_id WHERE il.invoice_id = ? AND c.id = ?`, [inv, cid])[0] || {};
  const losKon = (cid) => zahl(`SELECT sl.unit_cost AS n FROM stock_lots sl JOIN consignments c ON c.product_id = sl.product_id WHERE c.id = ? AND sl.status != 'CANCELLED' ORDER BY sl.created_at DESC LIMIT 1`, [cid]);
  const los = (pid) => dbQ(BIZ_DB, 'SELECT id FROM stock_lots WHERE product_id = ? AND qty_remaining > 0 ORDER BY acquired_at, id LIMIT 1', [pid])[0]?.id || null;
  const rechnungKopf = (inv) => S(dbQ(BIZ_DB, 'SELECT invoice_number, status, ROUND(gross_amount,3) AS g, ROUND(vat_amount,3) AS v, ROUND(paid_amount,3) AS p, issued_at, final_issued_at FROM invoices WHERE id = ?', [inv])[0] || {});
  const altStand = (f) => S([Number(zeile('purchases', f.pur).total_amount), zeile('purchases', f.pur).status, zeile('expenses', f.exp).status, Number(zeile('expenses', f.exp).amount), zeileKon(f.inv, f.kon).c, losKon(f.kon)]);
  const ALT = S([250, 'UNPAID', 'PENDING', 100, 250, 250]);
  const serverHat = (table, id, like) => Number(dbQ(SERVER_DB, `SELECT COUNT(*) AS n FROM sync_changelog WHERE table_name = ? AND record_id = ?${like ? ' AND data LIKE ?' : ''}`,
    like ? [table, id, like] : [table, id])[0]?.n || 0);
  async function kommission(name) {
    const r = await sende(client, 'consignments.create', {
      consignorId: 'cust-3', product: { brand: 'E2E', name, categoryId: 'cat-w', condition: 'Pre-Owned' }, agreedPrice: 350, payout: { model: 'consignor_fixed' },
    });
    await spuelen(primary);
    return String(r.body?.value?.consignmentId || '');
  }
  const posten = (cid, preis, ack) => ({ consignmentId: cid, expectedRevision: Number(kon(cid).revision), salePrice: preis, acknowledgeShortfall: ack, taxScheme: 'ZERO', consignorTaxScheme: 'ZERO' });

  // ── SEED: die vier Alt-Fälle stehen wie in v0.8.124 ─────────────────────────────────────────────────
  for (const k of ['A', 'B', 'C', 'D']) {
    ok(altStand(F[k]) === ALT && schuld(F[k].kon) === 350 && kon(F[k].kon).status === 'sold',
      `SEED Alt-Fall ${k}: Einkauf 250 UNPAID, ConsignorLoss 100 PENDING, Wareneinsatz und Los 250, Schuld 350 (${altStand(F[k])})`);
  }

  // ── N Neue Verkäufe über PC2: Einkauf = Auszahlung 350, keine Verlust-Ausgabe ─────────────────────────────
  client = await lade(client, '/consignments');
  await waitFor(client, SHELL, 30000);
  const KG = await kommission('Gewinn N'), KN = await kommission('Null N'), KV = await kommission('Verlust N'), KM = await kommission('Gemischt N');
  ok([KG, KN, KV, KM].every((k) => k && kon(k).status === 'active'), 'N vier neue Kommissionen (Agreed 350, consignor_fixed)');
  const verlusteVor = verluste();
  for (const [name, cid, preis] of [['Gewinn', KG, 500], ['Null', KN, 350]]) {
    const r = await sende(client, 'consignments.record_sale', { items: [posten(cid, preis, false)], buyerId: 'cust-2', specialMark: false });
    await spuelen(primary);
    const inv = kon(cid).invoice_id, ek = einkaufVon(cid);
    ok(r.body?.ok === true && inv && Number(ek.total_amount) === 350 && zeileKon(inv, cid).c === 350 && zeileKon(inv, cid).g === preis
      && Number(zeile('invoices', inv).margin_snapshot) === preis - 350 && Number(kon(cid).payout_amount) === 350 && Number(kon(cid).commission_amount) === preis - 350,
      `N ${name} ${preis}: Einkauf 350, Wareneinsatz 350, Marge ${preis - 350}, Provision ${preis - 350} (${S(r.body?.error || 'ok')} ${ek.total_amount} ${zeile('invoices', inv).margin_snapshot})`);
  }
  {
    const nein = await sende(client, 'consignments.record_sale', { items: [posten(KV, 250, false)], buyerId: 'cust-2', specialMark: false });
    await spuelen(primary);
    ok(nein.body?.ok !== true && /SALE_BELOW_FLOOR|SHORTFALL/.test(S(nein.body?.error || '')) && kon(KV).status === 'active',
      `N Verlust 250 ohne Bestätigung ⇒ Nein, nichts verkauft (${S(nein.body?.error || '').slice(0, 120)})`);
    const r = await sende(client, 'consignments.record_sale', { items: [posten(KV, 250, true)], buyerId: 'cust-2', specialMark: false });
    await spuelen(primary);
    const inv = kon(KV).invoice_id, ek = einkaufVon(KV);
    ok(r.body?.ok === true && Number(ek.total_amount) === 350 && Number(ek.remaining_amount) === 350 && zeileKon(inv, KV).c === 350
      && Number(zeile('invoices', inv).margin_snapshot) === -100 && Number(kon(KV).commission_amount) === -100 && schuld(KV) === 350,
      `N Verlust 250 (bestätigt): Einkauf 350 (volle Auszahlung), Marge −100, Provision −100, Schuld 350 (${S(r.body?.error || 'ok')} ${ek.total_amount})`);
  }
  {
    const r = await sende(client, 'consignments.record_sale', {
      items: [posten(KM, 250, true)], buyerId: 'cust-2', specialMark: false,
      ownLines: [{ productId: 'own-2', lotId: los('own-2'), quantity: 1, unitPrice: 600, scheme: 'VAT_10' }],
    });
    await spuelen(primary);
    const inv = kon(KM).invoice_id, ek = einkaufVon(KM);
    const zeilen = dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM invoice_lines WHERE invoice_id = ?', [inv])[0]?.n;
    ok(r.body?.ok === true && Number(zeilen) === 2 && Number(zeile('invoices', inv).gross_amount) === 910 && Number(ek.total_amount) === 350 && zeileKon(inv, KM).c === 350,
      `N gemischt (Goldkette 600 + VAT, Kommission 250): Rechnung 910, 2 Zeilen, Einkauf 350, Wareneinsatz 350 (${S(r.body?.error || 'ok')} ${zeile('invoices', inv).gross_amount})`);
  }
  ok(verluste() === verlusteVor, `N keine neue ConsignorLoss-Ausgabe bei neuen Verkäufen (${verlusteVor} → ${verluste()})`);

  // ── A Primary „Edit Invoice": der Alt-Fall wie SINV-58 (voll bezahlt, FINAL) — Haken per Maus, Grund per Tastatur ──
  {
    const zahlung = await sende(client, 'invoices.record_payment', { invoiceId: F.A.inv, amount: Number(zeile('invoices', F.A.inv).gross_amount), method: 'cash', specialMarkOnFinal: false });
    await spuelen(primary);
    ok(zahlung.body?.ok === true && zeile('invoices', F.A.inv).status === 'FINAL', `A Rechnung A voll bezahlt, FINAL wie SINV-58 (${S(zahlung.body?.error || 'ok')} ${zeile('invoices', F.A.inv).status})`);
    await syncRuhe();
    const kopf = rechnungKopf(F.A.inv), ekKopf = S([zeile('purchases', F.A.pur).purchase_number, zeile('purchases', F.A.pur).purchase_date]);
    const sVor = schuld(F.A.kon), gVor = gewinn(), cogsVor = konto('COGS'), opVor = konto('EXPENSES_OPERATING'), apVor = konto('ACCOUNTS_PAYABLE');
    const vatVor = S([konto('VAT_OUTPUT'), konto('VAT_INPUT'), konto('MARGIN_VAT')]), expVor = zahl('SELECT COUNT(*) AS n FROM expenses');
    const basis = ledgerMax();
    await gehFrisch(primary, `/invoices/${F.A.inv}/edit`);
    const r = [];
    const box = `[data-mixed-legacy-loss="${F.A.kon}"]`, haken = `[data-mixed-legacy-loss-move="${F.A.kon}"]`;
    if (!(await warteBis(primary, `document.querySelector('${box}')`, 45000))) r.push('KEIN-HINWEIS:' + (await maskenFehler(primary)));
    const text = String(await primary.ev(`return document.querySelector('${box}')?.innerText || '';`));
    const expNr = zeile('expenses', F.A.exp).expense_number;
    ok(text.includes(expNr) && /old consignor loss expense/.test(text) && /recorded before v0\.8\.125/.test(text) && /Move it into the consignor purchase/.test(text),
      `A Primary: Hinweis nennt ${expNr} und den Haken (${text.replace(/\s+/g, ' ').slice(0, 220)})`);
    const eigene = String(await primary.ev(`return [...document.querySelectorAll('[data-ss-trigger="Pick product..."]')].map(e=>e.innerText).join('|');`));
    ok(/Goldkette eigen/.test(eigene), `A Primary: die eigene Zeile der gemischten Rechnung steht in der Maske (${eigene.slice(0, 120)})`);
    ok(!(await primary.ev(`return !!document.querySelector('${haken}')?.checked;`)), 'A Primary: Haken anfangs leer');
    await foto(primary, 'v0125-a1-primary-hinweis', box);
    r.push(await maus(primary, haken)); await sleep(400);
    ok(await primary.ev(`return !!document.querySelector('${haken}')?.checked;`), 'A Primary: Haken per Mausklick gesetzt');
    await foto(primary, 'v0125-a2-primary-haken', box);
    r.push(await tippe(primary, GRUND, 'CON-6-Regel v0.8.125: Verlust in den Einkauf'));
    r.push(await maus(primary, '[data-invoice-save]'));
    if (!(await warteBis(primary, "!document.querySelector('[data-invoice-save]')", 45000))) r.push('NICHT-GESPEICHERT:' + (await maskenFehler(primary)));
    await spuelen(primary);
    ok(alleOk(r) === 'OK', `A Primary: Maske mit echter Maus/Tastatur gespeichert (${alleOk(r)})`);
    const ek = zeile('purchases', F.A.pur);
    ok(Number(ek.total_amount) === 350 && Number(ek.remaining_amount) === 350 && ek.status === 'UNPAID' && S([ek.purchase_number, ek.purchase_date]) === ekKopf,
      `A derselbe Einkauf (${ek.purchase_number}, ${ek.purchase_date}) trägt jetzt 350, unbezahlt`);
    ok(zeile('expenses', F.A.exp).status === 'CANCELLED' && zahl('SELECT COUNT(*) AS n FROM expenses') === expVor, `A ${expNr} storniert, keine neue Ausgabe`);
    ok(rechnungKopf(F.A.inv) === kopf, `A Rechnung: Nummer, Status, Brutto, VAT, bezahlt, Datum, Endrechnungsdatum unverändert (${kopf.slice(0, 140)})`);
    ok(zeileKon(F.A.inv, F.A.kon).c === 350 && losKon(F.A.kon) === 350, 'A Wareneinsatz der Zeile und Los = 350');
    ok(schuld(F.A.kon) === sVor && sVor === 350 && konto('ACCOUNTS_PAYABLE') === apVor, `A Gesamtverbindlichkeit 350 unverändert (${sVor} → ${schuld(F.A.kon)}), AP unverändert`);
    ok(gewinn() === gVor && konto('COGS') === cogsVor + 100 && konto('EXPENSES_OPERATING') === opVor - 100,
      `A Ergebnis unverändert (${gVor} → ${gewinn()}), Verlust 100 von der Ausgabe in den Wareneinsatz (COGS ${cogsVor} → ${konto('COGS')})`);
    ok(S([konto('VAT_OUTPUT'), konto('VAT_INPUT'), konto('MARGIN_VAT')]) === vatVor, 'A VAT (Ausgang, Vorsteuer, Margen-VAT) unverändert');
    const tage = [...new Set(dbQ(BIZ_DB, 'SELECT substr(occurred_at,1,10) AS d FROM ledger_entries WHERE rowid > ?', [basis]).map((x) => x.d))];
    const tx = dbQ(BIZ_DB, `SELECT transaction_id, ROUND(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END), 3) AS d FROM ledger_entries WHERE rowid > ? GROUP BY transaction_id`, [basis]);
    ok(tage.length === 1 && tage[0] === '2026-11-28' && tx.length > 0 && tx.every((t) => Number(t.d) === 0),
      `A alle Gegen- und Neubuchungen am Originaltag 28.11.2026, ausgeglichen (${S(tage)}, ${tx.length} Transaktionen)`);
    const audit = String(dbQ(BIZ_DB, "SELECT new_value AS v FROM audit_log WHERE field_name = 'mixed_invoice_correction' AND entity_id = ? ORDER BY rowid DESC LIMIT 1", [F.A.inv])[0]?.v || '');
    ok(audit.includes(`"lossMigrated":["${F.A.kon}"]`) && audit.includes('CON-6-Regel v0.8.125'), `A Protokoll: lossMigrated + Grund (${audit.slice(0, 160)})`);
    await syncRuhe();
    ok(serverHat('purchases', F.A.pur, '%350%') > 0 && serverHat('expenses', F.A.exp, '%CANCELLED%') > 0, 'A Sync: Einkauf 350 und stornierte Ausgabe stehen im Sync-Server');
  }

  // ── B PC2 „Edit Invoice": dieselbe Umstellung als EIN Fernauftrag ────────────────────────────────────
  {
    await syncRuhe();
    const kopf = rechnungKopf(F.B.inv), sVor = schuld(F.B.kon), gVor = gewinn(), basis = ledgerMax();
    client = await lade(client, `/invoices/${F.B.inv}/edit`);
    const r = [];
    const box = `[data-mixed-legacy-loss="${F.B.kon}"]`, haken = `[data-mixed-legacy-loss-move="${F.B.kon}"]`;
    if (!(await warteBis(client, `document.querySelector('${box}')`, 45000))) r.push('KEIN-HINWEIS:' + (await maskenFehler(client)));
    await foto(client, 'v0125-b1-pc2-hinweis', box);
    r.push(await maus(client, haken)); await sleep(400);
    const gesetzt = await client.ev(`return !!document.querySelector('${haken}')?.checked;`);
    r.push(await tippe(client, GRUND, 'Alt-Fall B umstellen'));
    const vor = (await kommandos(client)).filter((x) => x.op === 'invoices.update').length;
    r.push(await maus(client, '[data-invoice-save]'));
    if (!(await warteBis(client, "!document.querySelector('[data-invoice-save]')", 45000))) r.push('NICHT-GESPEICHERT:' + (await maskenFehler(client)));
    await spuelen(primary);
    const cmds = (await kommandos(client)).filter((x) => x.op === 'invoices.update');
    const body = cmds.at(-1)?.payload || {};
    const mig = body.migrateConsignorLoss || body.consignment?.migrateConsignorLoss;
    ok(alleOk(r) === 'OK' && gesetzt && cmds.length === vor + 1 && S(mig) === S([F.B.kon]),
      `B PC2: Haken per Maus, EIN Fernauftrag invoices.update mit migrateConsignorLoss (${alleOk(r)} ${S(mig)})`);
    ok(altStand(F.B) === S([350, 'UNPAID', 'CANCELLED', 100, 350, 350]) && schuld(F.B.kon) === sVor && gewinn() === gVor && rechnungKopf(F.B.inv) === kopf,
      `B Primary: Einkauf 350, Ausgabe storniert, Wareneinsatz/Los 350, Schuld ${sVor} und Ergebnis unverändert, Rechnung unverändert (${altStand(F.B)})`);
    const tage = [...new Set(dbQ(BIZ_DB, 'SELECT substr(occurred_at,1,10) AS d FROM ledger_entries WHERE rowid > ?', [basis]).map((x) => x.d))];
    ok(tage.length === 1 && tage[0] === '2026-11-28', `B Buchungen am Originaltag (${S(tage)})`);
    const audit = String(dbQ(BIZ_DB, "SELECT new_value AS v FROM audit_log WHERE field_name = 'mixed_invoice_correction' AND entity_id = ? ORDER BY rowid DESC LIMIT 1", [F.B.inv])[0]?.v || '');
    ok(audit.includes(`"lossMigrated":["${F.B.kon}"]`), 'B Protokoll: lossMigrated');
  }

  // ── C PC2: Q3/2026 eingereicht ⇒ Nein, nichts geändert ─────────────────────────────────────────────
  // ── D Primary: vor dem Buchungsstichtag 01.07.2026 ⇒ Nein, nichts geändert ─────────────────────────────
  for (const [k, wer, muster] of [['C', 'pc2', /VAT return for Q3\/2026|already filed|VAT_PERIOD/i], ['D', 'primary', /opening cut-off|before the opening|OPENING/i]]) {
    await syncRuhe();
    const f = F[k], kopf = rechnungKopf(f.inv), basis = ledgerMax();
    let c;
    if (wer === 'pc2') { client = await lade(client, `/invoices/${f.inv}/edit`); c = client; } else { await gehFrisch(primary, `/invoices/${f.inv}/edit`); c = primary; }
    const box = `[data-mixed-legacy-loss="${f.kon}"]`, haken = `[data-mixed-legacy-loss-move="${f.kon}"]`;
    let meldung = '';
    if (await warteBis(c, `document.querySelector('${box}') && document.querySelector('[data-invoice-save]')`, 30000)) {
      const r = [await maus(c, haken)]; await sleep(300);
      r.push(await tippe(c, GRUND, `Alt-Fall ${k} gesperrt?`));
      r.push(await maus(c, '[data-invoice-save]')); await sleep(2500);
      meldung = alleOk(r) + ' ' + (await maskenFehler(c));
    } else {
      meldung = 'MASKE-GESPERRT ' + (await maskenFehler(c));
    }
    await spuelen(primary);
    await foto(c, `v0125-${k.toLowerCase()}-${wer}-sperre`, '[data-save-error]');
    ok(muster.test(meldung) && altStand(f) === ALT && rechnungKopf(f.inv) === kopf && ledgerMax() === basis,
      `${k} ${wer}: ${k === 'C' ? 'eingereichtes Quartal' : 'vor dem Stichtag'} ⇒ Nein mit Grund, nichts gebucht (${meldung.replace(/\s+/g, ' ').slice(0, 220)})`);
  }

  // ── P Auszahlung: Teil- und Restzahlung des Verlust-Einkaufs, volle Auszahlung des umgestellten Einkaufs ─────────
  {
    const pv = einkaufVon(KV).id;
    const z1 = await sende(client, 'purchases.record_payment', { purchaseId: pv, expectedRevision: Number(zeile('purchases', pv).revision), amount: 100, method: 'cash' });
    await spuelen(primary);
    ok(z1.body?.ok === true && Number(zeile('purchases', pv).remaining_amount) === 250 && schuld(KV) === 250, `P Teilzahlung 100 an den Einlieferer: offen 250 (${S(z1.body?.error || 'ok')})`);
    const z2 = await sende(client, 'purchases.record_payment', { purchaseId: pv, expectedRevision: Number(zeile('purchases', pv).revision), amount: 250, method: 'cash' });
    await spuelen(primary);
    ok(z2.body?.ok === true && zeile('purchases', pv).status === 'PAID' && schuld(KV) === 0, `P Restzahlung 250: Einkauf PAID, Schuld 0 (volle Auszahlung 350) (${S(z2.body?.error || 'ok')})`);
    const z3 = await sende(client, 'purchases.record_payment', { purchaseId: F.A.pur, expectedRevision: Number(zeile('purchases', F.A.pur).revision), amount: 350, method: 'cash' });
    await spuelen(primary);
    ok(z3.body?.ok === true && zeile('purchases', F.A.pur).status === 'PAID' && schuld(F.A.kon) === 0 && zeile('expenses', F.A.exp).status === 'CANCELLED',
      `P umgestellter Einkauf A mit 350 voll ausgezahlt: PAID, Schuld 0, Alt-Ausgabe bleibt storniert (${S(z3.body?.error || 'ok')})`);
  }

  // ── E Hauptbuch: jede Buchung ausgeglichen, Lager = Lose, AP = offene Einkäufe/Ausgaben, AR = offene Rechnungen ─────
  {
    await spuelen(primary);
    const tx = dbQ(BIZ_DB, `SELECT transaction_id, ROUND(SUM(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END), 3) AS d
                              FROM ledger_entries GROUP BY transaction_id`);
    ok(tx.length > 0 && tx.every((t) => Number(t.d) === 0), `LEDGER jede Buchung ausgeglichen (${tx.length} Transaktionen)`);
    const lose = zahl("SELECT COALESCE(ROUND(SUM(qty_remaining * unit_cost), 3), 0) AS n FROM stock_lots WHERE status = 'ACTIVE'");
    ok(Math.abs(konto('INVENTORY') - lose) < 0.005, `LEDGER INVENTORY ${konto('INVENTORY')} = Σ Lose ${lose}`);
    const ap = zahl(`SELECT ROUND(COALESCE((SELECT SUM(remaining_amount) FROM purchases WHERE status NOT IN ('CANCELLED','DRAFT')), 0)
      + COALESCE((SELECT SUM(MAX(0, amount - paid_amount)) FROM expenses WHERE status != 'CANCELLED' AND supplier_id IS NOT NULL), 0), 3) AS n`);
    ok(Math.abs(-konto('ACCOUNTS_PAYABLE') - ap) < 0.005, `LEDGER AP ${-konto('ACCOUNTS_PAYABLE')} = offene Einkäufe/Ausgaben ${ap}`);
    const ar = zahl("SELECT COALESCE(ROUND(SUM(gross_amount - paid_amount), 3), 0) AS n FROM invoices WHERE status != 'CANCELLED'");
    ok(Math.abs(konto('ACCOUNTS_RECEIVABLE') - ar) < 0.005, `LEDGER AR ${konto('ACCOUNTS_RECEIVABLE')} = offene Rechnungen ${ar}`);
    ok(!existsSync(join(CLIENT_DATA_DIR, 'lataif.db')), 'SAFETY PC2 hat keine eigene Geschäftsdatenbank angelegt');
    ok((await treffer(client)).length === 0, 'SAFETY PC2 hat nie eine lokale Datenbank angefragt');
    const fremdNachher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
    ok(S(fremdVorher) === S(fremdNachher), 'ISOLATION fremde LATAIF-Prozesse unberührt');
  }

} catch (e) {
  ok(false, 'ABBRUCH: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
} finally {
  clearTimeout(WACHHUND);
  try { client?.close(); } catch { /* zu */ }
  try { primary?.close(); } catch { /* zu */ }
  aufraeumen();
}
console.log(`\nconsignment-payout-a e2e: ${PASS} passed, ${FAIL} failed (${Math.round((Date.now() - T0) / 1000)} s)`);
if (FAIL) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
console.log('CONSIGNMENT_PAYOUT_A_E2E_PROVED');
process.exit(0);
