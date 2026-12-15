// MULTI-BRANCH READ-ONLY — Final Acceptance (Plan V4 §12): drei isolierte Filialen (Gold City eigen, Yateem Center und
// Babul Bahrain fremd) mit eindeutig verschiedenen Geschäftsdaten; abweichende App-Versionen; unberechtigter Direktstart.
// Nur Test-exe (e2e-Build), Test-Kennung, Test-Datenordner, Test-„Drive“ unter %TEMP%.
// Run: node test/e2e/filialansicht-final.e2e.mjs
import { spawn, execFileSync } from 'node:child_process';
import { e2ePreflight, PROD_IDENT } from './_e2e-preflight.mjs';
import { killTestImage } from './_e2e-process.mjs';
import { mkdirSync, rmSync, existsSync, readdirSync, statSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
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
// Final Acceptance: Datentrennung (drei Filialen), Versionskompatibilität, unberechtigter Direktstart
const PARK = join(RUN, 'park');
const FIL = {
  'Babul Bahrain': { firma: 'Babul Bahrain Jewellery', kunden: ['BabulKundeAli', 'BabulKundeSara'], pw: 'babul-geheim-2026', version: '9.9.9', cdp: 9234 },
  'Yateem Center': { firma: 'Yateem Center Jewellery', kunden: ['YateemKundeOmar', 'YateemKundeLina'], pw: 'yateem-geheim-2026', version: '0.8.100', cdp: 9233 },
};
const GOLD = { firma: 'Gold City Jewellery', kunden: ['GoldCityKundeHassan'] };
const ALLE_KUNDEN = [...Object.values(FIL).flatMap((f) => f.kunden), ...GOLD.kunden];
const kundenListe = () => { let db; try { db = new DatabaseSync(BIZ_DB, { readOnly: true }); return db.prepare('SELECT first_name AS n FROM customers ORDER BY first_name').all().map((r) => r.n); } catch { return null; } finally { try { db?.close(); } catch {} } };
async function anmeldenAls(c, firma, filiale) {
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    if (await exists(c, 'a[href="/settings"]')) return true;
    if (await exists(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
      await setVal(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]', firma);
      await setVal(c, 'input[placeholder="e.g. Main Store"]', filiale);
      await clickText(c, 'Next'); await waitFor(() => exists(c, 'input[placeholder="Full name"]'));
      await setVal(c, 'input[placeholder="Full name"]', 'Owner ' + filiale);
      await setVal(c, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
      await setVal(c, 'input[placeholder="Choose a password"]', ONBOARD_PW);
      await clickText(c, 'Next'); await waitFor(() => exists(c, 'input[placeholder="10"]'));
      await setVal(c, 'input[placeholder="10"]', '10');
      await c.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;`);
    }
    await sleep(700);
  }
  throw new Error('Oberfläche kam nicht (' + filiale + ')');
}
function startMainMit(extra) {
  e2ePreflight({ appPath: APP, appDataDir: MAIN_DATA, port: PORT, env: env(extra) });
  spawn(APP, [], { env: env(extra), stdio: 'ignore' });
  return attach(MAIN_CDP, /tauri\.localhost\/(?!filialansicht)/);
}
async function hauptZu() { const p = mainPids()[0]; if (p) fensterSchliessen(p); try { m?.close(); } catch {} m = null; await waitFor(() => mainPids().length === 0, 60000); }
function fotoAblegen(mediaRoot, inhalt) {
  const bytes = Buffer.from(inhalt + '-'.repeat(200));
  const hash = createHash('sha256').update(bytes).digest('hex');
  const d = join(mediaRoot, 'tenant-1', hash.slice(0, 2)); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, hash + '.jpg'), bytes);
  return { hash, bytes };
}
const fotoLesen = (c, hash) => c.ev(`try { const b = await window.__TAURI_INTERNALS__.invoke('media_read_verified_raw', { tenantScope: 'tenant-1', hash: ${S(hash)}, extension: 'jpg' }); const u = new Uint8Array(b); return Array.from(u.slice(0, 14)).map(x=>String.fromCharCode(x)).join(''); } catch (e) { return 'ERR:' + String(e); }`);
const viewerStart = (f, id, ordner, cdp) => spawn(APP, ['--filialansicht', id, ordner, f], { env: env({ LATAIF_E2E_FILIALANSICHT_CDP: String(cdp) }), stdio: 'ignore' });
const clientsText = async (c) => { await gehe(c, '/clients'); await waitFor(() => c.ev(`return /CLIENT|Client/.test(document.body.innerText);`), 20000, 400); await sleep(1500); return c.ev('return document.body.innerText;'); };

console.log('MULTI-BRANCH FINAL ACCEPTANCE — drei isolierte Filialen, Versionen, Direktstart');
const PROD_VOR = PROD.map(sig);
killAll(); await allesWeg();
for (const d of [MAIN_DATA, MAIN_LOCAL, ...viewerDirs()]) rmSync(d, { recursive: true, force: true });
mkdirSync(join(RUN, 'tmp'), { recursive: true }); mkdirSync(DRIVE, { recursive: true }); mkdirSync(PARK, { recursive: true });
let m, v;
const offen = [];
try {
  console.log('T1 zwei fremde Filialen mit eigenen Geschäftsdaten und abweichender App-Version');
  for (const [name, f] of Object.entries(FIL)) {
    m = await startMainMit({ LATAIF_E2E_ABZUG_APPVERSION: f.version });
    await anmeldenAls(m, f.firma, name);
    for (const k of f.kunden) ok(await neuerKunde(k), `${name}: Kunde ${k} gespeichert`);
    const paths = await inv(m, 'get_runtime_paths');
    f.foto = fotoAblegen(paths.mediaRoot, 'FOTO-' + name.replace(/\s/g, ''));
    const vorher = ls(DRIVE);
    const st = await inv(m, 'filialabzug_einrichten', { ordner: DRIVE, filialName: name, passwort: f.pw });
    f.id = st.konfig.filialId; f.ordner = join(DRIVE, 'lataif-filiale-' + f.id);
    ok(!vorher.includes('lataif-filiale-' + f.id), `${name}: eigene Filial-ID ${f.id}`);
    ok(!!(await waitFor(() => ls(f.ordner).some((n) => n.endsWith('.lataif')) && ls(join(f.ordner, 'fotos')).length > 0, 60000, 500)), `${name}: Abzug und Foto verschlüsselt im eigenen Ordner`);
    await hauptZu();
    renameSync(MAIN_DATA, join(PARK, f.id + '-data')); renameSync(MAIN_LOCAL, join(PARK, f.id + '-local'));
  }
  ok(FIL['Babul Bahrain'].id !== FIL['Yateem Center'].id, 'zwei verschiedene Filial-IDs, zwei getrennte Ordner');

  console.log('T2 eigene Filiale Gold City');
  m = await startMain(); await anmeldenAls(m, GOLD.firma, 'Gold City');
  for (const k of GOLD.kunden) ok(await neuerKunde(k), `Gold City: Kunde ${k} gespeichert`);
  const paths = await inv(m, 'get_runtime_paths');
  const goldFoto = fotoAblegen(paths.mediaRoot, 'FOTO-GoldCity');
  const eigeneKunden = kundenListe();
  ok(S(eigeneKunden) === S(GOLD.kunden), `eigene Datenbank enthält nur eigene Kunden (${S(eigeneKunden)})`);

  console.log('T3 unberechtigter Direktstart (Filiale hier nicht eingetragen)');
  const B = FIL['Babul Bahrain'];
  const roh = viewerStart('Babul Bahrain', B.id, B.ordner, B.cdp);
  v = await attach(B.cdp, /tauri\.localhost\//, 60000);
  // Beim Anhängen kann die Seite noch laden: erst die Tauri-Brücke abwarten, dann fragen.
  { const end = Date.now() + 30000; while (Date.now() < end && !(await v.ev('return !!window.__TAURI_INTERNALS__;').catch(() => false))) await sleep(300); }
  const infoErr = await invokeErr(v, 'filialansicht_info');
  ok(/NICHT_BERECHTIGT/.test(infoErr), `Direktstart ohne Eintrag: Info abgelehnt (${infoErr.slice(0, 60)})`);
  ok(/NICHT_BERECHTIGT/.test(await invokeErr(v, 'filialansicht_entsperren', { passwort: B.pw })), 'Direktstart ohne Eintrag: Entsperren mit richtigem Passwort abgelehnt');
  ok(/NICHT_BERECHTIGT/.test(await invokeErr(v, 'filialansicht_laden')), 'Direktstart ohne Eintrag: kein Abzug');
  ok(/NICHT_BERECHTIGT/.test(await invokeErr(v, 'filialansicht_db')), 'Direktstart ohne Eintrag: keine Datenbank');
  ok(/NICHT_BERECHTIGT/.test(await fotoLesen(v, B.foto.hash)), 'Direktstart ohne Eintrag: keine Fotos');
  ok(!!(await waitFor(() => v.ev(`return /not registered on this computer/.test(document.body.innerText);`), 20000, 400)), 'Fenster nennt den Grund, zeigt keine Daten');
  const rohLocal = join(LOCALAPPDATA, `${V_IDENT}.${B.id}`);
  ok(!existsSync(join(rohLocal, 'offline')) && !existsSync(join(rohLocal, 'filialschluessel.dpapi')), 'nichts entschlüsselt oder offline abgelegt');
  try { v.close(); } catch {} v = null; fensterSchliessen(roh.pid); await waitFor(() => viewerPids().length === 0, 20000);

  console.log('T4 eintragen; beide Nur-Lesen-Fenster gleichzeitig');
  for (const [name, f] of Object.entries(FIL)) await inv(m, 'filialen_extern_hinzufuegen', { ordner: f.ordner, name });
  const goldVor = sig(BIZ_DB), goldMedien = mediaSig(paths.mediaRoot);
  const fenster = {};
  for (const [name, f] of Object.entries(FIL)) { viewerStart(name, f.id, f.ordner, f.cdp); fenster[name] = await attach(f.cdp, /tauri\.localhost\//, 60000); }
  ok(viewerPids().length === 2, 'zwei getrennte Nur-Lesen-Prozesse');
  // Passwort der anderen Filiale öffnet nicht
  await entsperren(fenster['Yateem Center'], B.pw);
  ok(!!(await waitFor(() => fenster['Yateem Center'].ev(`return /Wrong password/.test(document.querySelector('[data-filialansicht-fehler]')?.textContent || '');`), 15000)), 'Passwort von Babul Bahrain öffnet Yateem Center nicht');
  for (const [name, f] of Object.entries(FIL)) {
    const c = fenster[name];
    await entsperren(c, f.pw);
    ok(!!(await waitFor(() => torPhase(c).then((p) => p === 'app'), 60000)), `${name}: Abzug mit App-Version ${f.version} geöffnet (Version allein erzwingt kein Update)`);
    const g = await inv(c, 'filialansicht_laden');
    ok(g.appVersion === f.version, `${name}: Manifest trägt ${g.appVersion}`);
  }
  for (const [name, f] of Object.entries(FIL)) {
    const c = fenster[name];
    const text = await clientsText(c);
    const fremd = ALLE_KUNDEN.filter((k) => !f.kunden.includes(k) && text.includes(k));
    ok(f.kunden.every((k) => text.includes(k)) && fremd.length === 0, `${name}: nur eigene Kunden sichtbar (fremd: ${S(fremd)})`);
    const st = await inv(c, 'filialansicht_status');
    ok(st.identifier.endsWith('.' + f.id), `${name}: eigene Kennung ${st.identifier.split('.').slice(-1)[0].slice(0, 8)}…`);
    ok((await fotoLesen(c, f.foto.hash)).startsWith('FOTO-' + name.replace(/\s/g, '').slice(0, 9)), `${name}: eigenes Foto entschlüsselt`);
    const anderes = Object.entries(FIL).find(([n]) => n !== name)[1];
    ok(/MEDIA_NOT_FOUND/.test(await fotoLesen(c, anderes.foto.hash)) && /MEDIA_NOT_FOUND/.test(await fotoLesen(c, goldFoto.hash)), `${name}: Fotos anderer Filialen nicht lesbar`);
  }
  for (const c of Object.values(fenster)) { try { c.close(); } catch {} }
  const nV = await inv(m, 'filialansichten_schliessen');
  await waitFor(() => viewerPids().length === 0, 30000);
  ok(nV === 2 && viewerPids().length === 0, `beide Nur-Lesen-Fenster geschlossen (${nV})`);
  ok(sig(BIZ_DB) === goldVor && mediaSig(paths.mediaRoot) === goldMedien, 'Gold City: eigene Datenbank und Medien byte-gleich');
  ok(S(kundenListe()) === S(GOLD.kunden), 'Gold City: weiterhin nur eigene Kunden');
  const goldTitel = await m.ev(`return document.body.innerText;`);
  ok(!/BabulKunde|YateemKunde/.test(goldTitel), 'Gold City: Oberfläche zeigt keine fremden Kunden');
  ok(await neuerKunde('GoldCityNachher'), 'Gold City arbeitet normal weiter');
  ok(S(kundenListe()) === S([...GOLD.kunden, 'GoldCityNachher'].sort()), 'Gold City: nur eigene Änderung');
  for (const [name, f] of Object.entries(FIL)) {
    const db = new DatabaseSync(join(PARK, f.id + '-data', 'lataif.db'), { readOnly: true });
    const k = db.prepare('SELECT first_name AS n FROM customers ORDER BY first_name').all().map((r) => r.n); db.close();
    ok(S(k) === S([...f.kunden].sort()), `${name}: Filialdatenbank unverändert nur eigene Kunden`);
  }
} catch (e) {
  FAIL++; fails.push('Abbruch: ' + (e?.stack || e)); console.log('  x Abbruch: ' + (e?.stack || e));
} finally {
  try { m?.close(); } catch {} try { v?.close(); } catch {}
  killAll(); await allesWeg();
  ok(S(PROD.map(sig)) === S(PROD_VOR), 'Produktion (Datenbanken am Datenort des Hauptprogramms, dessen Zeiger) unberührt');
  for (const d of [MAIN_DATA, MAIN_LOCAL, ...viewerDirs()]) rmSync(d, { recursive: true, force: true });
  rmSync(RUN, { recursive: true, force: true });
}
console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — Filialansicht Final Acceptance: ${PASS} passed, ${FAIL} failed`);
if (FAIL) console.log(fails.map((f) => ' - ' + f).join('\n'));
process.exit(FAIL ? 1 : 0);
