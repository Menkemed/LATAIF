// ═══════════════════════════════════════════════════════════════════════════
// REPAIR-ATTRS-STONES (v0.8.139, Release-Prüfung) — die Vormerkungen aus docs/ai/release-pruefung-vormerkungen.md am
// GEBAUTEN Primary, mit der echten /mobile-Seite (Edge) und PC2 (lataif-e2e-client.exe). Geruest: pre-g5-mobile-repair.
// Run: node test/e2e/repair-attrs-stones.e2e.mjs
//   T1 Übertragungsweg  /mobile traegt repairFields; New Repair: Watch vorgewählt, Dial/Bezel/Material, Karat nur bei Gold
//   T2 Mobile → Desktop  Watch-Reparatur mit Merkmalen am Telefon; der Primary zeigt sie
//   T3 Mobile Edit       ein Merkmal am Telefon; andere, nicht gezeigte Merkmale und die Item Description bleiben
//   T4 Kategorie-Wechsel Gold → Watch am Telefon: nur Watch-Merkmale
//   S1–S5 Steinliste     PC2 legt an/ändert (Auftrag an den Primary), Telefon ändert Karat (Steine bleiben),
//                        Watch mit Steinen abgewiesen, ungültige Zeilen abgewiesen
//
// PROZESS-ISOLATION wie pre-g5-mobile-repair: nur eigene Prozesse, Produktion und Ports 3001/3443 unberuehrt.
// die Zeitgrenze ist der WACHHUND unten, er raeumt vorher auf.
// ════════════════════════════════════════════════════════════════════════════
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import {
  killStarted, killTestImage, killTestPid, killOwnChild, spawnTracked, waitTestImageGone,
  foreignProcesses, pathOfPid, startedPids, waitPidGone,
} from './_e2e-process.mjs';
import { edgeBrowserEndpoint, closeEdge, waitEdgeProfileGone } from './_e2e-browser.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e';
const CLIENT_IDENT = 'com.lataif.app.e2e.client';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
// Eigener Debug-Port je Lauf: ein liegengebliebener Test-Browser eines frueheren Laufs darf NIE die
// Seite sein, die hier gemessen wird — genau das hat einmal eine alte Seite als „aktuell" gezeigt.
const EDGE_CDP = 9700 + Math.floor(Math.random() * 280);
const BASE = `http://127.0.0.1:${PORT}`;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const SEED = join(process.cwd(), 'src-tauri', 'target', 'debug', 'examples', 'e2e_scope_seed.exe');
const EDGE = existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
  ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  : 'C:/Program Files/Microsoft/Edge/Application/msedge.exe';

const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'preg5-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-repair-attrs', 'run-' + Date.now());
const EDGE_PROFILE = join(RUN, 'edge-profile');
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const CLIENT_HOME = join(RUN, 'client-home');
const CLIENT_APPDATA = join(CLIENT_HOME, 'Roaming');
// PC2 legt seinen Fenster-Speicher (EBWebView: Server, Ausweis, Sitzung) und seine offenen Speichervorgaenge
// (`pending-saves`) unter dem ECHTEN LocalAppData seiner Test-Kennung ab — die Umleitung ueber die Umgebung
// greift dort nicht. Ohne Neuanfang startet PC2 mit dem Ausweis eines frueheren Laufs fuer einen Server, den
// es nicht mehr gibt: keine Erststart-Maske, keine Anmeldemaske, jede Anfrage 401. Dieser Ordner gehoert nur
// der Test-Kennung (nie der Produktion) und wird deshalb zu Beginn geleert — wie APP_DATA_DIR des Primary.
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const CLIENT_LOCAL_STATE = join(REAL_LOCALAPPDATA, CLIENT_IDENT);
const STAGING_ROOT = join(APP_DATA_DIR, 'command-staging');

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) PASS++; else { FAIL++; fails.push(m); console.log('  x ' + m); } return !!c; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const T0 = Date.now();
const MESS = {};
const RV = { mobileEdit: false, categorySwitch: false, stones: false };

let edgeProc = null;
let edgeBrowserWs = '';
/** Den Test-Browser ueber seine EIGENE Debug-Verbindung schliessen — warum, steht in `_e2e-browser.mjs`. */
async function edgeSchliessen() {
  if (await closeEdge(edgeBrowserWs, EDGE_CDP)) edgeBrowserWs = '';
  return !edgeBrowserWs;
}
const aufraeumen = () => {
  try { killOwnChild(edgeProc); } catch { /* schon weg */ }
  // Nur der EIGENE Test-Browser (PID + Startpfad geprüft, samt Prozessbaum) — nie nach Name oder
  // Befehlszeile: jeder Lauf hat ein eigenes Profil unter RUN, ein Rest eines früheren Laufs stört nicht.
  killStarted(); killTestImage('lataif.exe'); killTestImage('lataif-e2e-client.exe');
};
// `PREG5_WACHHUND_MS` verkuerzt die Grenze — nur um den Aufraeumweg bei einer Zeitueberschreitung zu beweisen.
const WACHHUND = setTimeout(async () => {
  console.log('  x ABBRUCH: Zeitgrenze erreicht — der Lauf steht.');
  await edgeSchliessen();
  aufraeumen();
  await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  const rest = await waitEdgeProfileGone(EDGE_PROFILE);
  console.log('  ABBRUCH-AUFRAEUMEN ' + JSON.stringify({ edgeGestartet: !!edgeProc, browserZu: !edgeBrowserWs, reste: rest }));
  process.exit(1);
}, Number(process.env.PREG5_WACHHUND_MS) || 70 * 60 * 1000);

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

// ── CDP ─────────────────────────────────────────────────────────────────────
class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.events = []; this.requests = []; this.antworten = []; this.paused = null;
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Network.requestWillBeSent') this.requests.push(String(m.params?.request?.url || ''));
      if (m.method === 'Network.responseReceived') {
        const u = String(m.params?.response?.url || '');
        if (/\/api\//.test(u)) this.antworten.push(u.replace(/^https?:\/\/[^/]+/, '') + ' → ' + m.params?.response?.status);
      }
      if (m.method === 'Fetch.requestPaused' && this.paused) this.paused(m.params);
      if (m.method === 'Runtime.consoleAPICalled') {
        this.events.push(`${m.params.type}: ${(m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')}`.slice(0, 300));
      }
      if (m.method === 'Runtime.exceptionThrown') {
        this.events.push(`exception: ${m.params?.exceptionDetails?.exception?.description || ''}`.slice(0, 300));
      }
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      }
    });
  }
  async send(method, params = {}, ms = 180000) {
    await this.ready; const id = ++this.id;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`CDP ${method}: keine Antwort in ${ms / 1000} s`)); }, ms);
      this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch { /* zu */ } }
}

async function attachOnly(cdpPort, match, budget = 120000) {
  const end = Date.now() + budget; let page = null;
  while (Date.now() < end) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      page = l.find((t) => t.type === 'page' && match.test(t.url) && t.webSocketDebuggerUrl);
      if (page) break;
    } catch { /* noch nicht oben */ }
    await sleep(400);
  }
  if (!page) throw new Error('no CDP page on ' + cdpPort);
  const c = new CDP(page.webSocketDebuggerUrl);
  await c.send('Runtime.enable');
  return c;
}
async function attachApp(cdpPort, exe, env) {
  spawnTracked(exe, [], { env, stdio: 'ignore', detached: true }).unref();
  return attachOnly(cdpPort, /tauri\.localhost/);
}

const q = (sel) => `document.querySelector(${S(sel)})`;
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const klick = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED'; e.click(); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)}); if(!b) return 'NO:'+${S(t)}; b.click(); return 'OK';`);
const text = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); return e ? e.textContent.trim() : '';`);
async function warteBis(c, expr, budget = 60000) {
  const end = Date.now() + budget;
  while (Date.now() < end) {
    try { if (await c.ev(`return !!(${expr});`)) return true; } catch { /* Seite baut noch */ }
    await sleep(400);
  }
  return false;
}
const waitFor = (c, sel, budget = 60000) => warteBis(c, q(sel), budget);
async function warteAuf(pruef, sekunden = 30) {
  for (let i = 0; i < sekunden * 2; i++) { if (pruef()) return true; await sleep(500); }
  return false;
}
const waitInvoke = (c) => warteBis(c, 'window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke', 120000);

// ── Telefon (echte /mobile-Seite in Edge) ───────────────────────────────────
async function startEdge(url) {
  mkdirSync(EDGE_PROFILE, { recursive: true });
  edgeProc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${EDGE_PROFILE}`, `--remote-debugging-port=${EDGE_CDP}`, url,
  ], { stdio: 'ignore' });
  // Genau DIESE Seite, nicht irgendeine: der Vergleich geht gegen die volle Adresse dieses Laufs.
  const c = await attachOnly(EDGE_CDP, new RegExp('^' + url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 60000);
  await c.send('Network.enable', {}, 15000);
  // Die Browser-Verbindung DIESES Browsers — damit wird er am Ende geschlossen (siehe `edgeSchliessen`).
  edgeBrowserWs = await edgeBrowserEndpoint(EDGE_CDP);
  return c;
}

/** Ein echtes, kleines JPEG als Daten-URL — auf der Seite gerechnet, wie ein Kamerabild. */
const MAKE_PHOTO = (seed) => `
  const c = document.createElement('canvas'); c.width = 240; c.height = 180;
  const x = c.getContext('2d');
  x.fillStyle = 'hsl(' + (${seed} * 47 % 360) + ',60%,50%)'; x.fillRect(0, 0, 240, 180);
  x.fillStyle = '#111'; x.font = '28px sans-serif'; x.fillText('P${seed}', 20, 100);
  return c.toDataURL('image/jpeg', 0.9);`;

/** Ein Foto in die Maske legen — ueber den Datei-Eingang der Kamera (Vorgabe) oder der Galerie (MOBILE-REPAIR-GALLERY). */
async function fotoLegen(phone, seed, eingang = 'rpPhotoInput') {
  return phone.ev(`
    const dataUrl = await (async () => { ${MAKE_PHOTO(seed)} })();
    const res = await fetch(dataUrl); const blob = await res.blob();
    const file = new File([blob], 'p${seed}.jpg', { type: 'image/jpeg' });
    const dt = new DataTransfer(); dt.items.add(file);
    const inp = document.getElementById(${S(eingang)});
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return 'OK';`);
}
const fotoZahl = (phone) => phone.ev("return document.querySelectorAll('#rpPhotoStrip .photo-thumb').length;");

// ── Geschaeftsdaten lesen ───────────────────────────────────────────────────
const repZeile = (nr) => dbQ(BIZ_DB, 'SELECT * FROM repairs WHERE repair_number = ?', [nr])[0] || null;
const repById = (id) => dbQ(BIZ_DB, 'SELECT * FROM repairs WHERE id = ?', [id])[0] || null;
const repAnzahl = () => Number(dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM repairs')[0]?.n || 0);
const nachweisFuer = (op) => Number(dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM remote_command_ledger WHERE op = ?', [op])[0]?.n || 0);
// MEDIA-REPAIR (seit 2026-09-20) — die Fotos einer Reparatur liegen im Medienkern: Verknuepfung → Medium →
// aktuelle Generation. `repairs.images` ist nur noch der Altweg und wird beim Speichern geleert.
const fotosVon = (id) => dbQ(BIZ_DB, `SELECT l.media_id AS media, g.stored_blob_hash AS hash, g.byte_size AS bytes,
    g.mime_type AS mime, g.gen_status AS stand
  FROM media_links l
  JOIN media_objects o ON o.tenant_id = l.tenant_id AND o.media_id = l.media_id
  JOIN media_blobs b ON b.tenant_id = o.tenant_id AND b.blob_id = o.master_blob_id
  JOIN media_blob_generations g ON g.tenant_id = b.tenant_id AND g.blob_id = b.blob_id AND g.generation_no = b.current_generation_no
  WHERE l.entity_type = 'repair' AND l.entity_id = ? AND l.media_role = 'gallery' AND l.deleted_at IS NULL
  ORDER BY l.sort_order ASC`, [id]);
const fotoGut = (f) => f.mime === 'image/jpeg' && Number(f.bytes) > 0 && Number(f.bytes) <= 100000 && f.stand === 'available';
const bildspalteLeer = (id) => { const v = String(repById(id)?.images ?? ''); return v === '' || v === '[]' || v === 'null'; };
const stagingDateien = () => {
  const out = [];
  const lauf = (d) => { if (!existsSync(d)) return; for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) lauf(p); else out.push(p); } };
  lauf(STAGING_ROOT);
  return out;
};

// ════════════════════════════════════════════════════════════════════════════
let primary = null, phone = null, client = null;
let REP_ID = '', REP_NR = '';
const STEMPEL = Date.now().toString(36);
const ISSUE1 = 'Crown loose ' + STEMPEL;
const ISSUE2 = 'Crown loose and glass scratched ' + STEMPEL;
const BRAND = 'Rolex ' + STEMPEL;
const KUNDE_VOR = 'PreG5', KUNDE_NACH = 'Phone ' + STEMPEL;

try {
  assertE2eClientBinary(CLIENT_APP);
  if (!existsSync(SEED)) throw new Error('e2e_scope_seed.exe fehlt: ' + SEED);
  if (!existsSync(EDGE)) throw new Error('Edge nicht gefunden: ' + EDGE);
  const fremdVorher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  for (const d of [RUN, CLIENT_APPDATA, join(CLIENT_HOME, 'Local'), join(CLIENT_HOME, 'tmp'), join(RUN, 'tmp')]) mkdirSync(d, { recursive: true });
  if (existsSync(APP_DATA_DIR)) rmSync(APP_DATA_DIR, { recursive: true, force: true });
  if (existsSync(CLIENT_LOCAL_STATE)) rmSync(CLIENT_LOCAL_STATE, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
  console.log(e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() }));

  // ══ SETUP — Primary einrichten, Server-Zugang setzen, Server starten ═══════════════════════════
  primary = await attachApp(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, '[data-first-run-gate], input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(primary, '[data-first-run-new]')) { await klick(primary, '[data-first-run-new]'); await sleep(1500); }
  await waitFor(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"], input[type="email"]', 60000);
  if (await exists(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'PreG5 Repair Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'PreG5 Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'PreG5 Admin');
    await setVal(primary, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
    await setVal(primary, 'input[placeholder="Choose a password"]', ONBOARD_PW);
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="10"]');
    await setVal(primary, 'input[placeholder="10"]', '10');
    await primary.ev("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;");
  }
  const SHELL = 'a[href="/settings"]';
  await waitFor(primary, SHELL, 90000);
  // Regulaer schliessen, den Server-Zugang setzen, neu starten.
  const pid1 = startedPids().pop();
  primary.close(); primary = null;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid1} -ErrorAction Stop).CloseMainWindow()`], { encoding: 'utf8', windowsHide: true });
  if (!await waitPidGone(pid1, 120000)) killTestPid(pid1, APP);
  execFileSync(SEED, ['seed-primary', SERVER_DB], { env: { ...process.env, E2E_OWNER_PW: OWNER_PW }, encoding: 'utf8' });

  primary = await attachApp(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, SHELL, 120000);
  await primary.ev('window.alert = () => {}; window.confirm = () => true; return 1;');
  await primary.ev('return await window.__TAURI_INTERNALS__.invoke("sync_server_start", {}).catch((e)=>String(e));').catch(() => null);
  let gesund = false;
  for (let i = 0; i < 120 && !gesund; i++) { try { gesund = (await fetch(`${BASE}/api/health`)).ok; } catch { /* noch nicht */ } if (!gesund) await sleep(500); }
  ok(gesund, 'SETUP der Primary antwortet auf dem Netz');

  // ══ SETUP — Telefon: die echte /mobile-Seite, Anmeldung mit dem Server-Zugang ══════════════════
  phone = await startEdge(`${BASE}/mobile`);
  await waitFor(phone, '#login', 60000);
  await setVal(phone, '#email', OWNER_EMAIL);
  await setVal(phone, '#password', OWNER_PW);
  await klick(phone, '#loginBtn');
  const angemeldet = await warteBis(phone, `${q('#modePicker')} && !document.getElementById('modePicker').classList.contains('hidden')`, 60000);
  ok(angemeldet, 'SETUP das Telefon ist angemeldet (echte Seite, echter Zugang)');

  // ══ Hilfen dieser Suite ═══════════════════════════════════════════════════════════════════════
  const attrsVon = (id) => { try { return JSON.parse(String(repById(id)?.item_attributes || '{}')); } catch { return {}; } };
  const fassung = (id) => Number(repById(id)?.revision || 0);
  const waehle = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'FEHLT'; e.value=${S(v)}; e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
  // Derselbe Fernbefehl, den die Oberflaeche von PC2 bzw. des Telefons benutzt (/api/command am Primary).
  const befehl = async (c, tokenKey, op, payload) => {
    const r = await c.ev(`
      const token = localStorage.getItem(${S(tokenKey)});
      const res = await fetch('${BASE}/api/command', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ op: ${S(op)}, commandId: crypto.randomUUID(), payload: ${S(payload)} }) });
      const txt = await res.text(); return JSON.stringify({ status: res.status, body: txt.slice(0, 600) });`);
    const o = JSON.parse(String(r)); try { o.json = JSON.parse(o.body); } catch { o.json = null; } return o;
  };
  const angenommen = (o) => o.status === 200 && !/"kind":"rejected"|"error"/.test(o.body);
  const HEUTE = new Date().toISOString().slice(0, 10);
  const telefonOeffne = async (nr) => {
    await klick(phone, '[data-back-repair]');
    await warteBis(phone, `!document.getElementById('repairHome').classList.contains('hidden')`, 20000);
    // Die Kopfzeile leeren: sonst gilt die noch offene Fassung derselben Reparatur schon als geladen.
    await phone.ev("document.getElementById('rpHeadline').textContent=''; return 1;");
    await setVal(phone, '#rpSearch', nr);
    await klick(phone, '#rpSearchBtn');
    await warteBis(phone, `[...document.querySelectorAll('#rpList button')].filter((b) => b.textContent.includes(${S(nr)})).length === 1`, 60000);
    await phone.ev(`const b=[...document.querySelectorAll('#rpList button')].find((x) => x.textContent.includes(${S(nr)})); if(b) b.click(); return 1;`);
    return warteBis(phone, `document.getElementById('rpHeadline').textContent === ${S(nr)}`, 60000);
  };
  const telefonSpeichern = async () => {
    await phone.ev(`document.getElementById('rpSuccess').textContent=''; document.getElementById('rpError').textContent=''; return 1;`);
    await klick(phone, '#rpSaveBtn');
    const gut = await warteBis(phone, `/Changes saved/.test(document.getElementById('rpSuccess').textContent)`, 120000);
    if (!gut) console.log('      (Telefon) Fehler: ' + String(await text(phone, '#rpError')));
    return gut;
  };
  const desktopZeigt = async (c, id, muster) => {
    // Erst die Liste (laedt die Reparaturen neu — auch die, die per Fernbefehl ohne diese Oberflaeche entstanden), dann das Detail.
    await c.ev("history.pushState({}, '', '/repairs'); window.dispatchEvent(new PopStateEvent('popstate')); return 1;");
    await sleep(2500);
    await c.ev(`history.pushState({}, '', '/repairs/' + ${S(id)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`);
    return warteBis(c, muster.map((m) => `document.body.innerText.includes(${S(m)})`).join(' && '), 60000);
  };
  let KUNDE_ID = '', W_ID = '', W_NR = '';

  // ══ T1 — Übertragungsweg: /mobile traegt repairFields, New Repair zeigt die Watch-Felder ═══════════
  {
    const html = await (await fetch(`${BASE}/mobile`)).text();
    ok(html.includes('__MOBILE_FIELD_SCHEMA__') && /"repairFields"\s*:/.test(html) && html.includes('"cat-gold-jewelry"'),
      `T1 die /mobile-Seite des gebauten Primary traegt window.__MOBILE_FIELD_SCHEMA__.repairFields (${html.length} Zeichen)`);
    await klick(phone, '.mode-btn[data-mode="repair"]');
    await warteBis(phone, `!document.getElementById('repairHome').classList.contains('hidden')`, 30000);
    await klick(phone, '#rpNewBtn');
    await warteBis(phone, `!document.getElementById('formRepair').classList.contains('hidden')`, 20000);
    const sicht = JSON.parse(String(await phone.ev(`const sichtbar = (k) => { const r = document.getElementById('rparow_' + k); return !!r && !r.classList.contains('hidden'); };
      return JSON.stringify({ kat: document.getElementById('rpCategory').value, felder: [...document.querySelectorAll('[data-rp-attr]')].map((e) => e.dataset.rpAttr),
        dial: sichtbar('dial'), bezel: sichtbar('bezel'), material: sichtbar('material'), karat: sichtbar('karat_color'),
        beschreibung: /item description/i.test(document.getElementById('formRepair').innerText) });`)));
    await waehle(phone, '#rpa_material', 'Solid Gold');
    const karatBeiGold = await phone.ev(`const r = document.getElementById('rparow_karat_color'); return !!r && !r.classList.contains('hidden');`);
    await waehle(phone, '#rpa_material', 'Steel');
    MESS.t1 = sicht;
    ok(sicht.kat === 'cat-watch' && sicht.dial && sicht.bezel && sicht.material && !sicht.karat && karatBeiGold === true
      && !sicht.felder.includes('stones') && !sicht.beschreibung,
      `T1 New Repair am Telefon: Watch vorgewählt, Dial/Bezel/Material sichtbar, Karat nur bei Gold, kein Steinfeld, keine Item Description (${S(sicht)})`);
  }

  // ══ T2 — Mobile → Desktop: Watch-Reparatur mit Merkmalen am Telefon, Desktop zeigt sie ═══════════
  {
    await setVal(phone, '#rpCustomerFirst', KUNDE_VOR);
    await setVal(phone, '#rpCustomerLast', KUNDE_NACH);
    await klick(phone, '#rpCustomerCreateBtn');
    await warteBis(phone, `!document.getElementById('rpCustomerPicked').classList.contains('hidden')`, 60000);
    KUNDE_ID = String(dbQ(BIZ_DB, 'SELECT id FROM customers WHERE first_name = ? AND last_name = ?', [KUNDE_VOR, KUNDE_NACH])[0]?.id || '');
    await setVal(phone, '#rpIssue', ISSUE1);
    await setVal(phone, '#rpBrand', BRAND);
    await setVal(phone, '#rpModel', 'Datejust');
    await waehle(phone, '#rpa_dial', 'Blue E2E');
    await waehle(phone, '#rpa_bezel', 'Fluted E2E');
    await waehle(phone, '#rpa_material', 'Steel');
    await klick(phone, '#rpSaveBtn');
    const gespeichert = await warteBis(phone, `!document.getElementById('rpSuccess').classList.contains('hidden')`, 60000);
    const neu = dbQ(BIZ_DB, 'SELECT id, repair_number, item_category_id FROM repairs ORDER BY rowid DESC LIMIT 1')[0] || {};
    W_ID = String(neu.id || ''); W_NR = String(neu.repair_number || '');
    const a = attrsVon(W_ID);
    MESS.t2 = { nr: W_NR, kat: neu.item_category_id, a };
    ok(gespeichert && KUNDE_ID && neu.item_category_id === 'cat-watch' && a.dial === 'Blue E2E' && a.bezel === 'Fluted E2E' && a.material === 'Steel',
      `T2 Telefon legt die Watch-Reparatur mit Dial/Bezel/Material an, gespeichert in itemAttributes (${S(MESS.t2)})`);
    ok(await desktopZeigt(primary, W_ID, ['Blue E2E', 'Fluted E2E']), 'T2 der Primary zeigt Dial und Bezel in Repair Detail');
  }

  // ══ SETUP PC2 — derselbe Datensatz auf dem zweiten Rechner ═════════════════════════════════════
  client = await attachApp(CLIENT_CDP, CLIENT_APP, clientEnv());
  await waitInvoke(client);
  const pc2Frisch = await waitFor(client, '[data-first-run-gate]', 120000);
  ok(pc2Frisch && !existsSync(join(CLIENT_LOCAL_STATE, 'pending-saves')),
    `SETUP PC2 beginnt frisch: Erststart-Maske, kein Ausweis und kein offener Speichervorgang eines frueheren Laufs (${pc2Frisch})`);
  await klick(client, '[data-first-run-connect]');
  await waitFor(client, '[data-first-run-server]', 20000);
  await setVal(client, '[data-first-run-server]', `127.0.0.1:${PORT}`);
  await klick(client, '[data-first-run-connect-go]');
  await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP, /tauri\.localhost/);
  // Die Anmeldung ist erst fertig, wenn der Ausweis wirklich liegt — die Oberflaeche allein ist
  // kein Beweis (ein zu frueher Klick auf ein noch nicht bereites Formular sendet nichts).
  let pc2Da = false, pc2Token = 0;
  for (let versuch = 0; versuch < 3 && !pc2Da; versuch++) {
    // Die EIGENEN Kennzeichen der Anmeldemaske — generische Felder treffen sonst die Oberflaeche
    // dahinter, und dann wird still nichts gesendet.
    await waitFor(client, '[data-client-signin]', 60000);
    await setVal(client, '[data-client-email]', OWNER_EMAIL);
    await setVal(client, '[data-client-password]', OWNER_PW);
    await sleep(400);
    await klick(client, '[data-client-signin]');
    const shell = await warteBis(client, `${q(SHELL)} && (localStorage.getItem('lataif_client_token') || '').length > 0`, 60000);
    pc2Token = Number(await client.ev("return (localStorage.getItem('lataif_client_token') || '').length;").catch(() => 0));
    pc2Da = shell && pc2Token > 0;
    if (!pc2Da) {
      const bild = String(await client.ev("return JSON.stringify({ knopf: !!document.querySelector('[data-client-signin]'), gesperrt: (document.querySelector('[data-client-signin]') || {}).disabled, email: (document.querySelector('[data-client-email]') || {}).value, text: document.body.innerText.slice(0, 220) });").catch((e) => String(e)));
      console.log(`      (PC2) Anmeldeversuch ${versuch + 1}: Oberflaeche ${shell}, Ausweis ${pc2Token} Zeichen — ${bild.slice(0, 320)}`);
      await sleep(2000);
    }
  }
  ok(pc2Da, `SETUP PC2 ist angemeldet (ohne eigene Datenbank; Ausweis ${pc2Token} Zeichen)`);

  const PC2 = 'lataif_client_token', TEL = 'lataif_mobile_token';

  // ══ T3 — Mobile Edit: ein Merkmal am Telefon, der Rest und die Item Description bleiben ═══════════
  {
    ok(await desktopZeigt(client, W_ID, ['Blue E2E', 'Fluted E2E']), 'T3 PC2 zeigt die Merkmale der Telefon-Reparatur');
    // PC2 gibt der Reparatur eine Item Description und ein Merkmal, das das Telefon nicht zeigt.
    const vorher = attrsVon(W_ID);
    const p = await befehl(client, PC2, 'repairs.update', { id: W_ID, expectedRevision: fassung(W_ID), itemDescription: 'Desc from PC2 ' + STEMPEL,
      itemCategoryId: 'cat-watch', itemAttributes: { ...vorher, alt_merkmal: 'bleibt' } });
    ok(angenommen(p) && attrsVon(W_ID).alt_merkmal === 'bleibt', `T3 PC2 setzt Item Description + verstecktes Merkmal (${p.status} ${p.body.slice(0, 120)})`);
    const offen = await telefonOeffne(W_NR);
    await waehle(phone, '#rpa_dial', 'Green E2E');
    const gut = offen && await telefonSpeichern();
    const a = attrsVon(W_ID); const z = repById(W_ID) || {};
    MESS.t3 = { a, desc: z.item_description };
    ok(gut && a.dial === 'Green E2E' && a.bezel === 'Fluted E2E' && a.material === 'Steel' && a.alt_merkmal === 'bleibt'
      && String(z.item_description) === 'Desc from PC2 ' + STEMPEL,
      `T3 Telefon ändert Dial — Bezel, Material, das nicht gezeigte Merkmal und die Item Description bleiben (${S(MESS.t3)})`);
    RV.mobileEdit = gut;
  }

  // ══ T4 — Kategorie-Wechsel am Telefon: Gold → Watch, nur Watch-Merkmale bleiben ═══════════════════
  {
    const c = await befehl(client, PC2, 'repairs.create', { customerId: KUNDE_ID, issueDescription: 'Gold ring ' + STEMPEL, receivedAt: HEUTE,
      itemCategoryId: 'cat-gold-jewelry', itemAttributes: { item_type: 'Ring', karat: '18K Yellow', weight: 4.2 } });
    const gid = String(c.json?.value?.repairId || dbQ(BIZ_DB, 'SELECT id FROM repairs ORDER BY rowid DESC LIMIT 1')[0]?.id || '');
    const gnr = String(repById(gid)?.repair_number || '');
    ok(angenommen(c) && attrsVon(gid).item_type === 'Ring', `T4 PC2 legt eine Gold-Reparatur an (${gnr})`);
    const offen = await telefonOeffne(gnr);
    await waehle(phone, '#rpCategory', 'cat-watch');
    await setVal(phone, '#rpBrand', 'Cartier E2E');
    await setVal(phone, '#rpModel', 'Tank');
    await waehle(phone, '#rpa_dial', 'Black E2E');
    const gut = offen && await telefonSpeichern();
    const z = repById(gid) || {}; const a = attrsVon(gid);
    MESS.t4 = { kat: z.item_category_id, a };
    ok(gut && z.item_category_id === 'cat-watch' && a.dial === 'Black E2E' && !('item_type' in a) && !('karat' in a) && !('weight' in a),
      `T4 nach dem Wechsel Gold → Watch nur Watch-Merkmale, keine Reste der alten Kategorie (${S(MESS.t4)})`);
    RV.categorySwitch = gut && z.item_category_id === 'cat-watch' && !('item_type' in a);
  }

  // ══ S1–S6 — Repair mit Steinliste über PC2 (Auftrag an den Primary), Telefon, ungültige Zeilen ═══════
  {
    const steine = [{ type: 'diamond', qty: 2, carat: 0.5 }, { type: 'emerald', qty: 1, carat: 0.3 }];
    const c = await befehl(client, PC2, 'repairs.create', { customerId: KUNDE_ID, issueDescription: 'Necklace stones ' + STEMPEL, receivedAt: HEUTE,
      itemCategoryId: 'cat-gold-jewelry', itemAttributes: { item_type: 'Necklace', karat: '18K Yellow', stones: steine } });
    const sid = String(c.json?.value?.repairId || dbQ(BIZ_DB, 'SELECT id FROM repairs ORDER BY rowid DESC LIMIT 1')[0]?.id || '');
    const snr = String(repById(sid)?.repair_number || '');
    const a1 = attrsVon(sid);
    MESS.s1 = { nr: snr, status: c.status, a: a1, body: angenommen(c) ? '' : c.body.slice(0, 200) };
    ok(angenommen(c) && Array.isArray(a1.stones) && a1.stones.length === 2 && a1.stones[0].type === 'diamond' && Number(a1.diamond_weight) === 0.5,
      `S1 PC2 legt eine Gold-Diamond-Reparatur mit 2 Steinzeilen an — kein INVALID_ITEM_ATTRIBUTES, Diamond Weight aus den Zeilen (${S(MESS.s1)})`);
    ok(await desktopZeigt(primary, sid, ['Diamond', 'Emerald']), 'S1 der Primary zeigt die Steinzeilen beim Öffnen');

    const e = await befehl(client, PC2, 'repairs.update', { id: sid, expectedRevision: fassung(sid), itemCategoryId: 'cat-gold-jewelry',
      itemAttributes: { ...a1, stones: [{ type: 'diamond', qty: 5, carat: 1.2 }] } });
    const a2 = attrsVon(sid);
    ok(angenommen(e) && a2.stones.length === 1 && a2.stones[0].qty === 5 && Number(a2.diamond_weight) === 1.2 && a2.item_type === 'Necklace',
      `S2 PC2 ändert die Steine, der Rest bleibt, Diamond Weight neu aus den Zeilen (${S(a2)})`);
    ok(await desktopZeigt(client, sid, ['Diamond', 'Necklace']), 'S2 PC2 zeigt die geänderte Steinliste');
    ok(await desktopZeigt(primary, sid, ['Diamond', 'Necklace']), 'S2 der Primary zeigt die geänderte Steinliste');

    const offen = await telefonOeffne(snr);
    const keinSteinfeld = await phone.ev(`return !document.querySelector('[data-rp-attr="stones"]') && !document.querySelector('#attr_stones');`);
    await waehle(phone, '#rpa_karat', '21K Yellow');
    await setVal(phone, '#rpIssue', 'Necklace stones changed on phone ' + STEMPEL);
    const gut = offen && await telefonSpeichern();
    const a3 = attrsVon(sid);
    MESS.s3 = { keinSteinfeld, a: a3 };
    ok(gut && keinSteinfeld === true && a3.karat === '21K Yellow' && JSON.stringify(a3.stones) === JSON.stringify(a2.stones),
      `S3 Telefon: kein Steinfeld, Karat + Problem geändert, Steinliste unverändert (${S(MESS.s3)})`);

    const r0 = fassung(sid);
    const w1 = await befehl(client, PC2, 'repairs.update', { id: sid, expectedRevision: r0, itemCategoryId: 'cat-watch', itemAttributes: { stones: a3.stones, dial: 'x' } });
    ok(!angenommen(w1) && /STONES_INVALID|INVALID_ITEM_ATTRIBUTES|STONES_NOT_FOR_CATEGORY/.test(w1.body) && fassung(sid) === r0 && repById(sid)?.item_category_id === 'cat-gold-jewelry',
      `S4 Wechsel auf Watch MIT Steinen wird abgewiesen, nichts geändert (${w1.body.slice(0, 140)})`);
    const w2 = await befehl(client, PC2, 'repairs.update', { id: sid, expectedRevision: r0, itemCategoryId: 'cat-watch', itemAttributes: { dial: 'Silver E2E' } });
    const a4 = attrsVon(sid);
    ok(angenommen(w2) && repById(sid)?.item_category_id === 'cat-watch' && !('stones' in a4) && !('karat' in a4) && a4.dial === 'Silver E2E',
      `S4 Wechsel Gold → Watch ohne Steine: nur Watch-Merkmale gespeichert (${S(a4)})`);

    // S5 — ungültige Steinzeilen an einer neuen Gold-Reparatur
    const c2 = await befehl(client, PC2, 'repairs.create', { customerId: KUNDE_ID, issueDescription: 'Ring invalid ' + STEMPEL, receivedAt: HEUTE,
      itemCategoryId: 'cat-gold-jewelry', itemAttributes: { item_type: 'Ring', stones: [{ type: 'diamond', qty: 1, carat: 0.2 }] } });
    const iid = String(c2.json?.value?.repairId || dbQ(BIZ_DB, 'SELECT id FROM repairs ORDER BY rowid DESC LIMIT 1')[0]?.id || '');
    const ri = fassung(iid); const vorI = JSON.stringify(attrsVon(iid));
    const n1 = await befehl(client, PC2, 'repairs.update', { id: iid, expectedRevision: ri, itemAttributes: { item_type: 'Ring', stones: [{ type: 'diamond', qty: -2 }] } });
    const n2 = await befehl(client, PC2, 'repairs.update', { id: iid, expectedRevision: ri, itemAttributes: { item_type: 'Ring', stones: 'drei Diamanten' } });
    const n3 = await befehl(phone, TEL, 'repairs.update', { id: iid, expectedRevision: ri, itemAttributes: { item_type: 'Ring', extra: { a: 1 } } });
    MESS.s5 = { n1: n1.body.slice(0, 90), n2: n2.body.slice(0, 90), n3: n3.body.slice(0, 90) };
    ok(angenommen(c2) && [n1, n2, n3].every((x) => !angenommen(x)) && fassung(iid) === ri && JSON.stringify(attrsVon(iid)) === vorI,
      `S5 Menge negativ, Steine als Text, fremdes Objekt-Merkmal: abgewiesen, nichts geändert (${S(MESS.s5)})`);
    RV.stones = angenommen(c) && angenommen(e) && gut && !angenommen(w1) && angenommen(w2) && [n1, n2, n3].every((x) => !angenommen(x));
  }

  const fremdNachher = foreignProcesses('lataif.exe').map((p) => p.pid);
  ok(fremdVorher.every((pid) => fremdNachher.includes(pid)), `ISOLATION jede fremde lataif.exe von vorher laeuft noch (${fremdVorher.length} geprueft)`);
} catch (e) {
  FAIL++; fails.push('ABBRUCH: ' + String(e && e.stack ? e.stack : e));
  console.log('  x ABBRUCH: ' + String(e && e.stack ? e.stack : e));
  try { console.log('      (Telefon-Konsole) ' + (phone?.events || []).slice(-10).join('\n      ')); } catch { /* egal */ }
  try { console.log('      (Primary-Konsole) ' + (primary?.events || []).slice(-10).join('\n      ')); } catch { /* egal */ }
} finally {
  try { primary?.close(); } catch { /* zu */ }
  try { phone?.close(); } catch { /* zu */ }
  try { client?.close(); } catch { /* zu */ }
  await edgeSchliessen();
  aufraeumen();
  await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
}

// Der Test-Browser ist zu — und mit ihm jeder Prozess seines Profils (nur gelesen, nichts beendet).
const reste = await waitEdgeProfileGone(EDGE_PROFILE);
ok(!edgeBrowserWs && reste === 0, `AUFRAEUMEN der Test-Browser ist geschlossen, kein Prozess seines Profils laeuft noch (${reste})`);
MESS.aufraeumen = { browserZu: !edgeBrowserWs, reste };

clearTimeout(WACHHUND);
console.log('\n  Repair Merkmale + Steine          Ergebnis');
for (const [k, v] of Object.entries(RV)) console.log(`  ${k.padEnd(34)}${v === true ? 'ja' : 'NEIN'}`);
console.log('  Messung ' + JSON.stringify(MESS));
const dauer = Math.round((Date.now() - T0) / 1000);
const ZEILE = `repair-attrs-stones: mobile repairFields, mobile→desktop, mobile edit, category switch, stone list via pc2 + phone, invalid rows refused: ${PASS} passed, ${FAIL} failed (${dauer}s)`;
if (FAIL > 0) {
  console.log(`\nFAIL — ${ZEILE}`);
  for (const f of fails) console.log('  - ' + f);
  process.exit(1);
}
if (Object.values(RV).every((v) => v === true)) console.log('REPAIR_ATTRS_STONES_E2E_PROVED');
console.log(`\nPASS — ${ZEILE}`);
