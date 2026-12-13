// MULTI-BRANCH READ-ONLY — Stufe 0 (Plan V4): Nachweis der vollständigen Trennung des Startmodus `--filialansicht`.
// Run: node test/e2e/filialansicht-stufe0.e2e.mjs   (nach dem e2e-Build: tauri build --debug --no-bundle --features e2e
//      --config src-tauri/tauri.e2e.conf.json)
//
// Dieselbe Test-exe läuft zweimal: Hauptprogramm (ohne Argument) und Nur-Lesen-Prozess (`--filialansicht`).
//   T1  Getrennte Kennung, AppData, LocalAppData, WebView-Profil, Instanzsperre, Prozess.
//   T2  Getrennter localStorage, IndexedDB, Cache Storage — in beide Richtungen.
//   T3  Kein Datenort-Zeiger, keine Datenbank, keine Medien im Nur-Lesen-Prozess; Zeiger des Hauptprogramms unberührt.
//   T4  Keine Server, kein Abgleich, keine Bridge, kein Dateisystem: keine offenen Ports, Befehle abgelehnt.
//   T5  Gleichzeitiger Betrieb: das Hauptprogramm legt einen Kunden an und speichert dauerhaft, während der
//       Nur-Lesen-Prozess läuft; ein zweiter Nur-Lesen-Start endet still; ein zweiter Hauptstart wird weiter abgewiesen.
//   T6  Schließen des Nur-Lesen-Prozesses lässt das Hauptprogramm laufen; Nur-Lesen allein (ohne Hauptprogramm) startet
//       und berührt das Profil des Hauptprogramms nicht.
// Produktion (Datenort des Hauptprogramms, dessen Kennung und Ports) wird nie berührt — nur Zeitstempel/Hashes werden gelesen.
import { spawn, execFileSync } from 'node:child_process';
import { e2ePreflight, PROD_IDENT } from './_e2e-preflight.mjs';
import { killTestImage } from './_e2e-process.mjs';
import { mkdirSync, rmSync, existsSync, readdirSync, statSync, readFileSync } from 'node:fs';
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

const RUN = join(os.tmpdir(), 'lataif-filialansicht-s0', 'run-' + Date.now());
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
console.log('MULTI-BRANCH READ-ONLY Stufe 0 — Trennung des Startmodus --filialansicht');
const PROD_VOR = PROD.map(sig);
killAll(); await allesWeg();
for (const d of [MAIN_DATA, MAIN_LOCAL, V_DATA, V_LOCAL]) rmSync(d, { recursive: true, force: true });
mkdirSync(join(RUN, 'tmp'), { recursive: true });
let m, v;
try {
  // ── Hauptprogramm normal starten, anmelden, eigene Browser-Daten anlegen ──
  m = await startMain(); await ensureSignedIn(m);
  ok(await m.ev('return window.__LATAIF_FILIALANSICHT__ === undefined;'), 'Hauptprogramm: kein Nur-Lesen-Kennzeichen (normaler Start)');
  await m.ev(`localStorage.setItem('stufe0_haupt', 'H');
    await new Promise((res, rej) => { const r = indexedDB.open('stufe0-haupt', 1); r.onupgradeneeded = () => r.result.createObjectStore('x'); r.onsuccess = () => { r.result.close(); res(1); }; r.onerror = () => rej(r.error); });
    await caches.open('stufe0-haupt-cache'); return 1;`);
  const mainPid = mainPids()[0];
  const zeigerVor = sig(join(MAIN_DATA, 'data-location.json'));
  const mainLocalVor = ls(MAIN_LOCAL);

  // ── Nur-Lesen-Prozess daneben starten ──
  startViewer();
  v = await attach(V_CDP, /tauri\.localhost\/filialansicht\.html/);
  await waitFor(() => exists(v, '[data-filialansicht-status], [data-filialansicht-fehler]'), 30000);
  const st = await v.ev(`return await window.__TAURI_INTERNALS__.invoke('filialansicht_status');`);
  const vPid = viewerPids()[0];
  console.log('  Status: ' + S(st));

  console.log('T1 Kennung, Ordner, Profil, Sperre, Prozess');
  ok(await v.ev('return window.__LATAIF_FILIALANSICHT__ === true;'), 'Nur-Lesen-Fenster trägt das Kennzeichen und lädt filialansicht.html');
  ok(st.mode === 'filialansicht' && st.identifier === V_IDENT, `eigene Kennung ${st.identifier}`);
  ok(norm(st.appDataDir) === norm(V_DATA) && norm(st.appDataDir) !== norm(MAIN_DATA), `eigenes AppData (${st.appDataDir})`);
  ok(norm(st.appLocalDataDir) === norm(V_LOCAL) && norm(st.appLocalDataDir) !== norm(MAIN_LOCAL), `eigenes LocalAppData (${st.appLocalDataDir})`);
  ok(norm(st.webviewDataDir).startsWith(norm(V_LOCAL) + '\\') && !norm(st.webviewDataDir).startsWith(norm(MAIN_LOCAL) + '\\'), `eigenes WebView-Profil (${st.webviewDataDir})`);
  ok(existsSync(st.webviewDataDir) && ls(st.webviewDataDir).length > 0, 'WebView-Profil liegt tatsächlich dort (Dateien vorhanden)');
  ok(norm(st.instanceLock).startsWith(norm(V_LOCAL) + '\\') && existsSync(st.instanceLock), `eigene Instanzsperre (${st.instanceLock})`);
  ok(Number.isInteger(mainPid) && Number.isInteger(vPid) && mainPid !== vPid && st.pid === vPid, `zwei Prozesse derselben exe (Haupt ${mainPid}, Nur-Lesen ${vPid})`);

  console.log('T2 localStorage, IndexedDB, Cache Storage getrennt');
  const vLs = await v.ev('return Object.keys(localStorage);');
  ok(vLs.length === 0, `Nur-Lesen sieht keinen localStorage des Hauptprogramms (${S(vLs)})`);
  const vIdb = await v.ev('return (await indexedDB.databases()).map(d => d.name);');
  ok(vIdb.length === 0, `Nur-Lesen sieht keine IndexedDB des Hauptprogramms (${S(vIdb)})`);
  const vCaches = await v.ev('return await caches.keys();');
  ok(vCaches.length === 0, `Nur-Lesen sieht keinen Cache des Hauptprogramms (${S(vCaches)})`);
  await v.ev(`localStorage.setItem('stufe0_viewer', 'V');
    await new Promise((res, rej) => { const r = indexedDB.open('stufe0-viewer', 1); r.onupgradeneeded = () => r.result.createObjectStore('x'); r.onsuccess = () => { r.result.close(); res(1); }; r.onerror = () => rej(r.error); });
    await caches.open('stufe0-viewer-cache'); return 1;`);
  const mSieht = await m.ev(`return { ls: localStorage.getItem('stufe0_viewer'), session: !!localStorage.getItem('lataif_session'), haupt: localStorage.getItem('stufe0_haupt'),
    idb: (await indexedDB.databases()).map(d => d.name), caches: await caches.keys() };`);
  ok(mSieht.ls === null && !mSieht.idb.includes('stufe0-viewer') && !mSieht.caches.includes('stufe0-viewer-cache'), 'Hauptprogramm sieht nichts aus dem Nur-Lesen-Profil');
  ok(mSieht.session && mSieht.haupt === 'H' && mSieht.idb.includes('stufe0-haupt'), 'Hauptprogramm behält Sitzung, localStorage und IndexedDB');

  console.log('T3 Kein Datenort-Zeiger, keine Daten im Nur-Lesen-Prozess');
  const vDataFiles = ls(V_DATA);
  ok(!vDataFiles.includes('data-location.json') && !vDataFiles.includes('lataif.db') && !vDataFiles.includes('media'), `Nur-Lesen-AppData ohne Zeiger, Datenbank, Medien (${S(vDataFiles)})`);
  const vLocalFiles = ls(V_LOCAL);
  ok(vLocalFiles.every((f) => ['.lataif-instance.lock', 'filialansicht-webview'].includes(f)), `Nur-Lesen-LocalAppData nur Sperre + WebView-Profil (${S(vLocalFiles)})`);
  ok(sig(join(MAIN_DATA, 'data-location.json')) === zeigerVor, 'Datenort-Zeiger des Hauptprogramms unverändert');
  ok(S(ls(MAIN_LOCAL)) === S(mainLocalVor), 'LocalAppData des Hauptprogramms unverändert (keine fremden Dateien)');

  console.log('T4 Keine Server, kein Abgleich, keine Bridge, kein Dateisystem');
  const vPorts = listenPorts(vPid);
  ok(vPorts.length === 0, `Nur-Lesen-Prozess lauscht auf keinem Port (${S(vPorts)})`);
  const verboten = {};
  for (const cmd of ['sync_server_start', 'sync_server_status', 'media_read_verified', 'finalize_application_shutdown', 'get_backup_location']) verboten[cmd] = await invokeErr(v, cmd);
  verboten['fs.exists'] = await invokeErr(v, 'plugin:fs|exists', { path: BIZ_DB });
  verboten['fs.readFile'] = await invokeErr(v, 'plugin:fs|read_file', { path: BIZ_DB });
  verboten['updater'] = await invokeErr(v, 'plugin:updater|check', {});
  ok(Object.values(verboten).every((r) => r.startsWith('ERR:')), 'Befehle des Hauptprogramms, Dateisystem und Updater im Nur-Lesen-Prozess abgelehnt');
  console.log('    ' + S(Object.fromEntries(Object.entries(verboten).map(([k, r]) => [k, r.slice(0, 70)]))));
  const vLogs = v.logs.join('\n');
  ok(!/\[DB\]|\[sync\]|\[bridge\]|\[media\]|LATAIF starting/.test(vLogs), 'Nur-Lesen-Konsole: keine Datenbank-, Abgleich-, Bridge- oder Medienmeldung');

  console.log('T5 Gleichzeitiger Betrieb');
  const dbVor = sig(BIZ_DB), kundenVor = kunden();
  await m.ev(`history.pushState({}, '', '/clients'); dispatchEvent(new PopStateEvent('popstate')); return 1;`);
  await waitFor(() => clickText(m, 'New Client').then((r) => r === 'OK'), 20000, 600);
  await waitFor(() => exists(m, 'input[placeholder="Ahmed"]'), 20000);
  await setVal(m, 'input[placeholder="Ahmed"]', 'Stufe0');
  await m.ev(`document.querySelector('[data-create-client]').click(); return 1;`);
  const gespeichert = await waitFor(() => kunden() === kundenVor + 1 && sig(BIZ_DB) !== dbVor, 30000, 500);
  ok(!!gespeichert, `Hauptprogramm legt einen Kunden an und speichert dauerhaft, während Nur-Lesen läuft (${kundenVor} → ${kunden()})`);
  ok((await invokeErr(m, 'sync_server_status')).startsWith('OK:'), 'Befehle des Hauptprogramms funktionieren dort weiter');
  ok(viewerPids().length === 1 && viewerPids()[0] === vPid, 'Nur-Lesen-Prozess läuft weiter');
  // zweiter Nur-Lesen-Start: endet still an der eigenen Sperre
  startViewer(9234);
  const zweiterWeg = await waitFor(() => viewerPids().length === 1, 20000);
  await sleep(1500);
  ok(!!zweiterWeg && viewerPids().length === 1 && viewerPids()[0] === vPid, 'zweiter Nur-Lesen-Start endet still (eigene Sperre), der erste läuft weiter');
  // zweiter Hauptstart: wird wie bisher abgewiesen
  spawn(APP, [], { env: env(), stdio: 'ignore' });
  await sleep(2000);
  const zweiterHauptWeg = await waitFor(() => mainPids().length === 1, 25000);
  ok(!!zweiterHauptWeg && mainPids()[0] === mainPid, 'zweiter Hauptstart wird weiter abgewiesen; Sperre des Hauptprogramms unverändert');

  console.log('T6 Schließen und alleiniger Start');
  fensterSchliessen(vPid); v.close(); v = null;
  const vZu = await waitFor(() => viewerPids().length === 0, 20000);
  ok(!!vZu, 'Nur-Lesen-Fenster schließt, Prozess endet');
  ok(mainPids().length === 1 && mainPids()[0] === mainPid && await exists(m, 'a[href="/settings"]'), 'Hauptprogramm läuft nach dem Schließen unverändert weiter');
  fensterSchliessen(mainPid); m.close(); m = null;
  await waitFor(() => mainPids().length === 0, 60000);
  if (mainPids().length) { killAll(); await allesWeg(); }
  const zeigerNach = sig(join(MAIN_DATA, 'data-location.json'));
  const mainLocalNach = ls(MAIN_LOCAL);
  startViewer();
  v = await attach(V_CDP, /tauri\.localhost\/filialansicht\.html/);
  await waitFor(() => exists(v, '[data-filialansicht-status]'), 30000);
  ok(mainPids().length === 0 && viewerPids().length === 1, 'Nur-Lesen startet allein, ohne Hauptprogramm');
  ok(await v.ev(`return localStorage.getItem('stufe0_viewer');`) === 'V', 'eigenes Profil bleibt über Neustarts erhalten');
  await sleep(1500);
  ok(sig(join(MAIN_DATA, 'data-location.json')) === zeigerNach && S(ls(MAIN_LOCAL)) === S(mainLocalNach), 'Profil und Zeiger des Hauptprogramms vom alleinigen Nur-Lesen-Start unberührt');
  const vPid2 = viewerPids()[0];
  ok(vPid2 !== vPid, 'es ist ein neuer Nur-Lesen-Prozess (' + vPid2 + ')');
  fensterSchliessen(vPid2); v.close(); v = null;
  ok(!!(await waitFor(() => viewerPids().length === 0, 20000)), 'alleiniger Nur-Lesen-Prozess endet beim Schließen');
} catch (e) {
  FAIL++; fails.push('Abbruch: ' + (e?.stack || e)); console.log('  x Abbruch: ' + (e?.stack || e));
} finally {
  try { m?.close(); } catch {} try { v?.close(); } catch {}
  killAll(); await allesWeg();
  ok(S(PROD.map(sig)) === S(PROD_VOR), 'Produktion (Datenbanken am Datenort des Hauptprogramms, dessen Zeiger) unberührt');
  for (const d of [MAIN_DATA, MAIN_LOCAL, V_DATA, V_LOCAL]) rmSync(d, { recursive: true, force: true });
  rmSync(RUN, { recursive: true, force: true });
}
console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — Filialansicht Stufe 0: ${PASS} passed, ${FAIL} failed`);
if (FAIL) console.log(fails.map((f) => ' - ' + f).join('\n'));
process.exit(FAIL ? 1 : 0);
