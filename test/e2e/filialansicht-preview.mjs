// MULTI-BRANCH READ-ONLY — isoliertes Preview für die Owner-Abnahme mit echter Maus und Tastatur (Plan V4 §6).
// Run: node test/e2e/filialansicht-preview.mjs   (nach dem e2e-Build). Aufräumen: node test/e2e/filialansicht-preview.mjs --aufraeumen
// Benutzt nur die Test-exe mit Test-Kennung, Test-Datenordner und einen Test-„Drive“-Ordner unter %TEMP%.
import { spawn, execFileSync } from 'node:child_process';
import { e2ePreflight, PROD_IDENT } from './_e2e-preflight.mjs';
import { killTestImage } from './_e2e-process.mjs';
import { mkdirSync, rmSync, existsSync, readdirSync, statSync, readFileSync, writeFileSync, renameSync, copyFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const REPO = process.cwd();
const APP = join(REPO, 'src-tauri/target/debug/lataif.exe');
const IDENT = 'com.lataif.app.e2e';
const V_IDENT = IDENT + '.filialansicht';
const MAIN_CDP = 9223, V_CDP = 9233, PORT = 3011;
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';

const RUN = join(os.tmpdir(), 'lataif-filialansicht-s15', 'run-' + Date.now());
const APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const MAIN_DATA = join(APPDATA, IDENT), MAIN_LOCAL = join(LOCALAPPDATA, IDENT);
const V_DATA = join(APPDATA, V_IDENT), V_LOCAL = join(LOCALAPPDATA, V_IDENT);
const BIZ_DB = join(MAIN_DATA, 'lataif.db');
// Produktion nur LESEND beobachten: Datenort aus dem Zeiger des Hauptprogramms (kein Produktionspfad im Test).
const PROD_ZEIGER = join(APPDATA, PROD_IDENT, 'data-location.json');
const PROD_ROOT = (() => { try { return String(JSON.parse(readFileSync(PROD_ZEIGER, 'utf8')).dataRoot || ''); } catch { return ''; } })();
const PROD = [PROD_ZEIGER, ...(PROD_ROOT ? [join(PROD_ROOT, 'lataif.db'), join(PROD_ROOT, 'lataif_sync_server.db')] : [])];

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  x ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const env = (extra = {}) => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp'), ...extra });
const sig = (f) => { try { const s = statSync(f); return `${s.size}:${s.mtimeMs}:${createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 16)}`; } catch { return 'fehlt'; } };
const ls = (d) => { try { return readdirSync(d).sort(); } catch { return []; } };
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();
const norm = (p) => String(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map(); this.logs = [];
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.consoleAPICalled') this.logs.push(m.params.type + ' ' + (m.params.args || []).map((a) => String(a.value ?? a.description ?? '')).join(' '));
      if (m.method === 'Page.javascriptDialogOpening') this.ws.send(JSON.stringify({ id: ++this.id, method: 'Page.handleJavaScriptDialog', params: { accept: true } }));
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    });
  }
  async send(method, params = {}) { await this.ready; const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: `(async()=>{ ${expr} })()`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch {} }
}
async function attach(port, urlRe, timeoutMs = 90000) {
  const end = Date.now() + timeoutMs; let page = null;
  while (Date.now() < end) {
    try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); page = l.find((t) => t.type === 'page' && urlRe.test(t.url) && t.webSocketDebuggerUrl); if (page) break; } catch {}
    await sleep(400);
  }
  if (!page) throw new Error(`CDP-Seite auf ${port} kam nicht`);
  const c = new CDP(page.webSocketDebuggerUrl);
  await c.send('Runtime.enable'); await c.send('Page.enable');
  return c;
}
/** Test-exe-Prozesse mit Befehlszeile (nur exakt unser Pfad). */
function testProzesse() {
  const out = ps(`Get-CimInstance Win32_Process -Filter "Name='lataif.exe'" | Where-Object { $_.ExecutablePath -eq '${APP.replace(/'/g, "''")}' } | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }`);
  return out ? out.split(/\r?\n/).map((l) => { const [pid, ...r] = l.split('|'); return { pid: Number(pid), cmd: r.join('|') }; }) : [];
}
const viewerPids = () => testProzesse().filter((p) => p.cmd.includes('--filialansicht')).map((p) => p.pid);
const mainPids = () => testProzesse().filter((p) => !p.cmd.includes('--filialansicht')).map((p) => p.pid);
const listenPorts = (pid) => { const o = ps(`(Get-NetTCPConnection -State Listen -OwningProcess ${pid} -EA SilentlyContinue | Select-Object -ExpandProperty LocalPort) -join ','`); return o ? o.split(',').map(Number) : []; };
async function waitFor(fn, ms = 30000, step = 400) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(step); } return null; }
function killAll() { try { killTestImage('lataif.exe'); } catch {} }
async function allesWeg() { await waitFor(() => testProzesse().length === 0, 30000); }
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)}); if(!b) return 'NO'; b.click(); return 'OK';`);
const invokeErr = (c, cmd, args = {}) => c.ev(`try { const r = await window.__TAURI_INTERNALS__.invoke(${S(cmd)}, ${S(args)}); return 'OK:' + JSON.stringify(r).slice(0, 60); } catch (e) { return 'ERR:' + String(e && e.message ? e.message : e); }`);
async function ensureSignedIn(c) {
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    if (await exists(c, 'a[href="/settings"]')) return true;
    if (await exists(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
      await setVal(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'E2E Co');
      await setVal(c, 'input[placeholder="e.g. Main Store"]', 'E2E Branch');
      await clickText(c, 'Next'); await waitFor(() => exists(c, 'input[placeholder="Full name"]'));
      await setVal(c, 'input[placeholder="Full name"]', 'E2E Admin');
      await setVal(c, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
      await setVal(c, 'input[placeholder="Choose a password"]', ONBOARD_PW);
      await clickText(c, 'Next'); await waitFor(() => exists(c, 'input[placeholder="10"]'));
      await setVal(c, 'input[placeholder="10"]', '10');
      await c.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;`);
    } else if (await exists(c, 'input[type="email"]')) {
      await setVal(c, 'input[type="email"]', OWNER_EMAIL);
      await setVal(c, 'input[type="password"]', ONBOARD_PW);
      await c.ev(`[...document.querySelectorAll('button')].find(b=>/sign in/i.test(b.textContent))?.click(); return 1;`);
    }
    await sleep(700);
  }
  throw new Error('Hauptprogramm: Oberfläche kam nicht');
}
function startMain() {
  e2ePreflight({ appPath: APP, appDataDir: MAIN_DATA, port: PORT, env: env() });
  spawn(APP, [], { env: env(), stdio: 'ignore' });
  return attach(MAIN_CDP, /tauri\.localhost\/(?!filialansicht)/);
}
function startViewer(cdp = V_CDP) {
  const child = spawn(APP, ['--filialansicht'], { env: env({ LATAIF_E2E_FILIALANSICHT_CDP: String(cdp) }), stdio: 'ignore' });
  return child;
}
/** Schließen wie ein Benutzer (Fenster-X): WM_CLOSE an das Hauptfenster des Prozesses. */
const fensterSchliessen = (pid) => { try { ps('(Get-Process -Id ' + pid + ').CloseMainWindow() | Out-Null'); } catch {} };
const kunden = () => { let db; try { db = new DatabaseSync(BIZ_DB, { readOnly: true }); return db.prepare("SELECT COUNT(*) AS n FROM customers WHERE first_name = 'Stufe0'").get().n; } catch { return -1; } finally { try { db?.close(); } catch {} } };


// ═══════════════════════════════════════════════════════════════════════════
// Stufen 1–5: zusätzliche Hilfen
const DRIVE = join(RUN, 'drive');            // isolierter „Google Drive“-Austauschordner
const DRIVE_WEG = join(RUN, 'drive-offline');
const PW1 = 'yateem-geheim-2026', PW2 = 'yateem-neu-2027', PW3 = 'yateem-erneuert-2028';
const viewerDirs = () => [APPDATA, LOCALAPPDATA].flatMap((b) => ls(b).filter((n) => n.startsWith(V_IDENT)).map((n) => join(b, n)));
const inv = (c, cmd, args = {}) => c.ev(`return await window.__TAURI_INTERNALS__.invoke(${S(cmd)}, ${S(args)});`);
const kundenName = (n) => { let db; try { db = new DatabaseSync(BIZ_DB, { readOnly: true }); return db.prepare('SELECT COUNT(*) AS n FROM customers WHERE first_name = ?').get(n).n; } catch { return -1; } finally { try { db?.close(); } catch {} } };
const alleKunden = () => { let db; try { db = new DatabaseSync(BIZ_DB, { readOnly: true }); return db.prepare('SELECT COUNT(*) AS n FROM customers').get().n; } catch { return -1; } finally { try { db?.close(); } catch {} } };
const gehe = (c, pfad) => c.ev(`history.pushState({}, '', ${S(pfad)}); dispatchEvent(new PopStateEvent('popstate')); return 1;`);
async function neuerKunde(name) {
  const vor = kundenName(name), dbVor = sig(BIZ_DB);
  await gehe(m, '/clients');
  await waitFor(() => clickText(m, 'New Client').then((r) => r === 'OK'), 20000, 600);
  await waitFor(() => exists(m, 'input[placeholder="Ahmed"]'), 20000);
  await setVal(m, 'input[placeholder="Ahmed"]', name);
  await m.ev(`document.querySelector('[data-create-client]').click(); return 1;`);
  return !!(await waitFor(() => kundenName(name) === vor + 1 && sig(BIZ_DB) !== dbVor, 30000, 400));
}
const filialDir = () => { const d = ls(DRIVE).find((n) => n.startsWith('lataif-filiale-')); return d ? join(DRIVE, d) : null; };
const abzuege = () => ls(filialDir() || DRIVE).filter((n) => /^abzug-.*\.lataif$/.test(n));
const seqs = () => abzuege().map((n) => Number(n.slice(-19, -7))).sort((a, b) => a - b);
const enthaelt = (buf, s) => buf.includes(Buffer.from(s));
const mediaSig = (root) => { const h = createHash('sha256'); const walk = (d) => { for (const n of ls(d)) { const p = join(d, n); const st = statSync(p); if (st.isDirectory()) walk(p); else h.update(p + ':' + st.size + ':' + createHash('sha256').update(readFileSync(p)).digest('hex')); } }; walk(root); return h.digest('hex').slice(0, 16); };
async function viewerOeffnenPerSidebar() {
  await gehe(m, '/');
  if (!(await exists(m, '[data-externe-filiale="Yateem Center"]'))) await waitFor(() => m.ev(`const b=document.querySelector('.px-4.pb-5 > div.cursor-pointer'); if(!b) return false; b.click(); return true;`), 15000, 500);
  const eintrag = await waitFor(() => exists(m, '[data-externe-filiale="Yateem Center"]'), 15000, 500);
  if (!eintrag) return null;
  await m.ev(`document.querySelector('[data-externe-filiale="Yateem Center"]').click(); return 1;`);
  return attach(V_CDP, /tauri\.localhost\//, 60000);
}
const torPhase = (c) => c.ev(`return document.querySelector('[data-filialansicht-tor]')?.getAttribute('data-filialansicht-tor') ?? (document.querySelector('[data-filialansicht-leiste]') ? 'app' : 'nichts');`);
async function entsperren(c, pw) {
  await waitFor(() => torPhase(c).then((p) => p === 'passwort'), 30000, 400);
  await setVal(c, '[data-filialansicht-passwort]', pw);
  await c.ev(`document.querySelector('[data-filialansicht-entsperren]').click(); return 1;`);
}
const imViewerSichtbar = async (c, name) => { await gehe(c, '/clients'); return !!(await waitFor(() => c.ev(`return document.body.innerText.includes(${S(name)});`), 15000, 400)); };


// ═══════════════════════════════════════════════════════════════════════════
// Preview für die Owner-Abnahme (echte Maus und Tastatur). Bereitet vor und LÄSST DAS PROGRAMM OFFEN:
//   * Hauptprogramm „Gold City“ (Test-exe, eigene Test-Kennung, eigener Testordner — nie die Produktion)
//   * zwei Filialen im Test-„Drive“-Ordner: „Yateem Center“ und „Babul Bahrain“, je mit eigenen Testkunden
//   * beide als externe Filialen eingetragen → erscheinen in der Filialauswahl
//   * der eigene Abzug ist danach wieder NICHT eingerichtet: in Settings → Branch Views selbst ausprobieren
// Aufräumen danach: node test/e2e/filialansicht-preview.mjs --aufraeumen
const PREVIEW = join(os.tmpdir(), 'lataif-filialansicht-preview');
const PDRIVE = join(PREVIEW, 'drive');
const PASSWORT = { 'Yateem Center': 'preview-yateem-2026', 'Babul Bahrain': 'preview-babul-2026' };
const aufraeumen = () => { for (const d of [MAIN_DATA, MAIN_LOCAL, ...viewerDirs(), PREVIEW, join(os.tmpdir(), 'lataif-filialansicht-s15')]) rmSync(d, { recursive: true, force: true }); };
if (process.argv.includes('--aufraeumen')) {
  killAll(); await allesWeg(); aufraeumen();
  console.log('Preview entfernt (Test-Kennung, Test-Ordner, Nur-Lesen-Profile, Test-Drive).');
  process.exit(0);
}
async function ensureSignedInAls(c, firma, filiale) {
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    if (await exists(c, 'a[href="/settings"]')) return true;
    if (await exists(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
      await setVal(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]', firma);
      await setVal(c, 'input[placeholder="e.g. Main Store"]', filiale);
      await clickText(c, 'Next'); await waitFor(() => exists(c, 'input[placeholder="Full name"]'));
      await setVal(c, 'input[placeholder="Full name"]', 'Owner');
      await setVal(c, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
      await setVal(c, 'input[placeholder="Choose a password"]', ONBOARD_PW);
      await clickText(c, 'Next'); await waitFor(() => exists(c, 'input[placeholder="10"]'));
      await setVal(c, 'input[placeholder="10"]', '10');
      await c.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;`);
    } else if (await exists(c, 'input[type="email"]')) {
      await setVal(c, 'input[type="email"]', OWNER_EMAIL);
      await setVal(c, 'input[type="password"]', ONBOARD_PW);
      await c.ev(`[...document.querySelectorAll('button')].find(b=>/sign in/i.test(b.textContent))?.click(); return 1;`);
    }
    await sleep(700);
  }
  throw new Error('Oberfläche kam nicht');
}
function filialeVergessen() {
  for (const f of [join(MAIN_DATA, 'filialabzug.json'), join(MAIN_LOCAL, 'filialabzug.key')]) rmSync(f, { force: true });
}
const neueOrdner = (vorher) => ls(PDRIVE).filter((n) => n.startsWith('lataif-filiale-') && !vorher.includes(n));
// Optional: --quelle <sicherung-yateem> <sicherung-babul> — je Filiale eine KOPIE einer Sicherung (nur lataif.db und
// die Fotos aus tenant-1). Die Sicherung selbst wird nur gelesen. lataif_sync_server.db wird bewusst NICHT kopiert:
// sie trägt den Sicherungsort; die Test-exe sichert so weiter nur in ihren Testordner. Kein OpenAI-Schlüssel (eigene Datei).
const qi = process.argv.indexOf('--quelle');
const QUELLE = qi > 0 ? { 'Yateem Center': process.argv[qi + 1], 'Babul Bahrain': process.argv[qi + 2] } : null;
if (QUELLE) for (const q of Object.values(QUELLE)) if (!q || !existsSync(join(q, 'lataif.db')) || !existsSync(join(q, 'tenant-1'))) { console.log('Sicherung unvollständig: ' + q); process.exit(1); }
const EIGEN = join(PREVIEW, 'eigen');
const MEDIA = join(MAIN_DATA, 'media');
async function hauptZu() { if (!m) return; const p = mainPids()[0]; if (p) fensterSchliessen(p); m.close(); m = null; await waitFor(() => mainPids().length === 0, 60000); }
const zaehle = (d) => { let n = 0; for (const e of fs_readdir(d)) n += e.isDirectory() ? zaehle(join(d, e.name)) : 1; return n; };
function fs_readdir(d) { try { return readdirSync(d, { withFileTypes: true }); } catch { return []; } }
async function filialeAusSicherung(name) {
  await hauptZu();
  if (!existsSync(EIGEN)) { mkdirSync(EIGEN, { recursive: true }); renameSync(BIZ_DB, join(EIGEN, 'lataif.db')); renameSync(MEDIA, join(EIGEN, 'media')); }
  rmSync(BIZ_DB, { force: true }); rmSync(MEDIA, { recursive: true, force: true });
  copyFileSync(join(QUELLE[name], 'lataif.db'), BIZ_DB);
  cpSync(join(QUELLE[name], 'tenant-1'), join(MEDIA, 'tenant-1'), { recursive: true });
  filialeVergessen();
  m = await startMain();
  await waitFor(() => inv(m, 'filialabzug_status').then(() => true, () => false), 120000, 1000);
  const vorher = ls(PDRIVE);
  const st = await inv(m, 'filialabzug_einrichten', { ordner: PDRIVE, filialName: name, passwort: PASSWORT[name] });
  const d = join(PDRIVE, 'lataif-filiale-' + st.konfig.filialId);
  await waitFor(() => neueOrdner(vorher).length === 1 && ls(d).some((n) => n.endsWith('.lataif')), 300000, 1000);
  const soll = zaehle(join(MEDIA, 'tenant-1'));
  await waitFor(() => zaehle(join(d, 'fotos')) >= soll, 600000, 2000);
  console.log(`  ✓ ${name}: Kopie der Sicherung als Abzug (${soll} Fotos verschlüsselt) — ${d}`);
  await hauptZu();
  return d;
}

console.log('MULTI-BRANCH — Preview für die Owner-Abnahme wird vorbereitet (isoliert, Test-exe)');
killAll(); await allesWeg(); aufraeumen();
mkdirSync(join(RUN, 'tmp'), { recursive: true }); mkdirSync(PDRIVE, { recursive: true });
let m;
try {
  m = await startMain(); await ensureSignedInAls(m, 'Gold City Jewellery', 'Gold City');
  const ordner = {};
  if (QUELLE) {
    for (const name of ['Yateem Center', 'Babul Bahrain']) ordner[name] = await filialeAusSicherung(name);
    // eigene Test-Filiale „Gold City“ zurück
    rmSync(BIZ_DB, { force: true }); rmSync(MEDIA, { recursive: true, force: true });
    renameSync(join(EIGEN, 'lataif.db'), BIZ_DB); renameSync(join(EIGEN, 'media'), MEDIA); rmSync(EIGEN, { recursive: true, force: true });
    filialeVergessen();
    m = await startMain(); await ensureSignedInAls(m, 'Gold City Jewellery', 'Gold City');
  }
  for (const [name, kunden] of QUELLE ? [] : [['Babul Bahrain', ['Babul Kunde Ali', 'Babul Kunde Sara']], ['Yateem Center', ['Yateem Kunde Omar', 'Yateem Kunde Lina', 'Yateem Kunde Noor']]]) {
    for (const k of kunden) await neuerKunde(k);
    const vorher = ls(PDRIVE);
    filialeVergessen();
    const st = await inv(m, 'filialabzug_einrichten', { ordner: PDRIVE, filialName: name, passwort: PASSWORT[name] });
    await waitFor(() => neueOrdner(vorher).length === 1 && ls(join(PDRIVE, neueOrdner(vorher)[0])).some((n) => n.endsWith('.lataif')), 60000, 500);
    ordner[name] = join(PDRIVE, 'lataif-filiale-' + st.konfig.filialId);
    console.log(`  ✓ ${name}: Abzug geschrieben (${ordner[name]})`);
  }
  filialeVergessen();
  for (const k of ['Gold City Kunde Hassan']) await neuerKunde(k);
  for (const [name, d] of Object.entries(ordner)) await inv(m, 'filialen_extern_hinzufuegen', { ordner: d, name });
  // Neustart, damit der Abzugsdienst ohne Einrichtung startet (eigene Filiale = Gold City, nichts eingerichtet)
  fensterSchliessen(mainPids()[0]); m.close(); m = null;
  await waitFor(() => mainPids().length === 0, 60000);
  // Das offene Programm überlebt das Ende dieses Skripts (eigene Prozessgruppe).
  e2ePreflight({ appPath: APP, appDataDir: MAIN_DATA, port: PORT, env: env() });
  spawn(APP, [], { env: env(), stdio: 'ignore', detached: true }).unref();
  m = await attach(MAIN_CDP, /tauri\.localhost\/(?!filialansicht)/); await ensureSignedInAls(m, 'Gold City Jewellery', 'Gold City');
  const liste = await inv(m, 'filialen_extern_liste');
  console.log('  ✓ externe Filialen: ' + liste.map((f) => `${f.name} (#${f.seq})`).join(', '));
  m.close(); m = null;
  console.log(`
PREVIEW BEREIT — das Fenster „LATAIF E2E Harness“ ist offen (Test-exe, nie Produktionsdaten).
  Anmeldung (falls gefragt): ${OWNER_EMAIL} / ${ONBOARD_PW}
  Filialauswahl oben links (Gold City ▾): Yateem Center, Babul Bahrain — Read only
  Passwörter der Filialen:  Yateem Center = ${PASSWORT['Yateem Center']}   Babul Bahrain = ${PASSWORT['Babul Bahrain']}
  Settings → Branch Views: eigenen Abzug einrichten (Ordner z. B. ${PDRIVE}), Filialen verwalten
  Test-Drive-Ordner: ${PDRIVE}
  Danach aufräumen: node test/e2e/filialansicht-preview.mjs --aufraeumen`);
  process.exit(0);
} catch (e) {
  console.log('  x Abbruch: ' + (e?.stack || e));
  try { m?.close(); } catch {}
  killAll(); await allesWeg();
  process.exit(1);
}
