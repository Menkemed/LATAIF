// MULTI-BRANCH READ-ONLY — Stufen 1–5 (Plan V4): integrierter Nachweis mit isolierter Filiale und isoliertem Austauschordner.
// Run: node test/e2e/filialansicht-stufen1-5.e2e.mjs   (nach dem e2e-Build: tauri build --debug --no-bundle --features e2e
//      --config src-tauri/tauri.e2e.conf.json). Dauer ≈ 6–8 min (enthält den echten 3-Minuten-Nachlauf).
//
// Dieselbe Test-exe ist zugleich „Filiale“ (schreibt Abzüge in einen Temp-Ordner = Drive) und „Owner“ (trägt diese
// Filiale ein und öffnet sie über die Filialauswahl im Nur-Lesen-Prozess). Geprüft: Verschlüsselung (DB, Fotos,
// Schlüsseldatei, DPAPI), nur bei Änderung, nachlaufender Takt, drei Abzüge, Filialauswahl, Passwort, vollständige
// Oberfläche, Fotos, Schreibsperre, Manipulation, Reihenfolge, fremde Filial-ID, Offline, eigene Daten unberührt,
// Aktualisieren (Seite bleibt), Fenster nach vorn, Passwortwechsel, Schlüssel erneuern, Schließen vor dem Update.
// Produktion (Datenort des Hauptprogramms, dessen Kennung und Ports) wird nie berührt.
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

console.log('MULTI-BRANCH READ-ONLY Stufen 1–5 — integrierter Nachweis mit isolierter Filiale und isoliertem Austauschordner');
const PROD_VOR = PROD.map(sig);
killAll(); await allesWeg();
for (const d of [MAIN_DATA, MAIN_LOCAL, ...viewerDirs()]) rmSync(d, { recursive: true, force: true });
mkdirSync(join(RUN, 'tmp'), { recursive: true }); mkdirSync(DRIVE, { recursive: true });
let m, v;
try {
  m = await startMain(); await ensureSignedIn(m);
  const mainPid = mainPids()[0];
  const paths = await inv(m, 'get_runtime_paths');

  console.log('S2 Filiale einrichten und erster Abzug');
  ok(await neuerKunde('Filiale1'), 'Filiale speichert normal (Kunde Filiale1)');
  // ein Foto im Medienbestand der Filiale (Dateiname = Inhalt-Hash, wie der Medienspeicher es ablegt)
  const fotoBytes = Buffer.from('FOTO-INHALT-' + Date.now() + '-'.repeat(200));
  const fotoHash = createHash('sha256').update(fotoBytes).digest('hex');
  const fotoDir = join(paths.mediaRoot, 'tenant-1', fotoHash.slice(0, 2)); mkdirSync(fotoDir, { recursive: true });
  writeFileSync(join(fotoDir, fotoHash + '.jpg'), fotoBytes);
  const zu = await m.ev(`try { await window.__TAURI_INTERNALS__.invoke('filialabzug_einrichten', { ordner: ${S(DRIVE)}, filialName: 'Yateem Center', passwort: 'kurz' }); return 'OK'; } catch (e) { return String(e); }`);
  ok(/ZU_KURZ/.test(zu) && ls(DRIVE).length === 0, 'zu kurzes Passwort abgelehnt, nichts im Ordner angelegt');
  let st = await inv(m, 'filialabzug_einrichten', { ordner: DRIVE, filialName: 'Yateem Center', passwort: PW1 });
  ok(st.eingerichtet && st.konfig?.aktiv && /^[0-9a-f-]{36}$/.test(st.konfig.filialId), `eingerichtet, dauerhafte Filial-ID ${st.konfig?.filialId}`);
  const FID = st.konfig.filialId;
  ok(!!(await waitFor(() => seqs().length === 1, 30000)), `erster Abzug geschrieben (${S(abzuege())})`);
  const fd = filialDir();
  ok(fd && fd.endsWith('lataif-filiale-' + FID) && existsSync(join(fd, 'schluessel.json')), 'Filialordner mit Schlüsseldatei');
  const a1 = readFileSync(join(fd, abzuege()[0]));
  ok(!enthaelt(a1, 'SQLite format 3') && !enthaelt(a1, 'Filiale1') && !enthaelt(a1, 'Yateem'), 'Abzug verschlüsselt: weder SQLite-Kopf noch Kundenname noch Filialname im Klartext');
  const sd = JSON.parse(readFileSync(join(fd, 'schluessel.json'), 'utf8'));
  ok(sd.filialId === FID && sd.kdf?.mKib > 0 && !JSON.stringify(sd).includes(PW1), 'Schlüsseldatei: nur verpackter Datenschlüssel (argon2id), kein Passwort');
  const keyLokal = readFileSync(join(MAIN_LOCAL, 'filialabzug.key'));
  ok(keyLokal.length > 100 && !enthaelt(keyLokal, sd.keyId), 'Datenschlüssel lokal per Windows-DPAPI geschützt');
  const fotoEnc = join(fd, 'fotos', 'tenant-1', fotoHash.slice(0, 2), fotoHash + '.jpg.enc');
  ok(existsSync(fotoEnc) && !enthaelt(readFileSync(fotoEnc), 'FOTO-INHALT'), 'Foto verschlüsselt abgelegt');
  st = await inv(m, 'filialabzug_jetzt');
  ok(seqs().length === 1, 'ohne Änderung kein neuer Abzug (nur bei Änderung)');

  console.log('S2 Nachlaufender 3-Minuten-Takt (§9.3)');
  ok(await neuerKunde('Filiale2'), 'Kunde Filiale2 gespeichert');
  ok(!!(await waitFor(async () => (await inv(m, 'filialabzug_status')).lauf.vorgemerkt === true, 10000, 300)) && seqs().length === 1, 'Änderung innerhalb der Sperrzeit: vorgemerkt, noch kein Abzug');
  const t0 = Date.now();
  // Nur für Entwicklungsläufe: S15_SCHNELL=1 überspringt das echte Warten (Abnahme immer ohne).
  if (process.env.S15_SCHNELL) await inv(m, 'filialabzug_jetzt');
  const nachlauf = await waitFor(() => seqs().length === 2, 200000, 2000);
  ok(!!nachlauf, `vorgemerkte Änderung kommt ohne weiteres Speichern an (nach ${Math.round((Date.now() - t0) / 1000)} s)`);

  console.log('S1 Aufbewahrung: drei gültige Abzüge, automatisch bereinigt');
  for (const n of ['Filiale3', 'Filiale4']) { await neuerKunde(n); await inv(m, 'filialabzug_jetzt'); }
  ok(S(seqs()) === S([2, 3, 4]), `nur die drei neuesten bleiben (${S(seqs())})`);
  ok(ls(fd).every((n) => !n.includes('.tmp-')), 'keine halben Dateien im Ordner');

  console.log('S5 Owner: Filiale eintragen, Filialauswahl');
  // ein fremder Ordner ohne Schlüsseldatei daneben: der Austauschordner wird trotzdem eindeutig der richtigen Filiale zugeordnet
  const fremd = join(DRIVE, 'lataif-filiale-11111111-2222-4333-8444-555555555555'); mkdirSync(fremd);
  await inv(m, 'filialen_extern_hinzufuegen', { ordner: DRIVE, name: 'Yateem Center' });
  rmSync(fremd, { recursive: true, force: true });
  const zweimal = await m.ev(`try { await window.__TAURI_INTERNALS__.invoke('filialen_extern_hinzufuegen', { ordner: ${S(fd)}, name: 'Nochmal' }); return 'OK'; } catch (e) { return String(e); }`);
  ok(/SCHON_EINGETRAGEN/.test(zweimal), 'dieselbe Filiale (gleiche Filial-ID) nicht doppelt eintragbar');
  // ein Abzug einer fremden Filial-ID im Filialordner wird ignoriert
  writeFileSync(join(fd, 'abzug-11111111-2222-4333-8444-555555555555-000000000777.lataif'), Buffer.from('fremd'));
  const liste = await inv(m, 'filialen_extern_liste');
  ok(liste.length === 1 && liste[0].filialId === FID && liste[0].erreichbar && liste[0].seq === 4, `eingetragen über die Filial-ID aus der Schlüsseldatei, Stand #${liste[0]?.seq}`);
  const dbVorAnsicht = sig(BIZ_DB), medienVor = mediaSig(paths.mediaRoot), kundenVorAnsicht = alleKunden();

  console.log('S3/S4 Nur-Lesen-Fenster über die Filialauswahl');
  v = await viewerOeffnenPerSidebar();
  ok(!!v, 'Klick auf „Yateem Center“ in der Filialauswahl öffnet das Nur-Lesen-Fenster');
  const vPid = viewerPids()[0];
  ok(Number.isInteger(vPid) && vPid !== mainPid, `eigener Prozess (${vPid})`);
  await entsperren(v, 'falsches-passwort');
  ok(!!(await waitFor(() => v.ev(`return /Wrong password/.test(document.querySelector('[data-filialansicht-fehler]')?.textContent || '');`), 15000)), 'falsches Filial-Passwort abgelehnt');
  await entsperren(v, PW1);
  ok(!!(await waitFor(() => torPhase(v).then((p) => p === 'app'), 60000)), 'richtiges Passwort: vollständige Oberfläche lädt');
  ok(await v.ev(`return /Yateem Center/.test(document.querySelector('[data-filialansicht-leiste]')?.textContent||'') && /READ ONLY/.test(document.body.innerText);`), 'Leiste „Yateem Center — READ ONLY — as of …“');
  ok(await imViewerSichtbar(v, 'Filiale4'), 'Daten der Filiale sichtbar (Kunde Filiale4 in der Kundenliste)');
  const vSt = await inv(v, 'filialansicht_status');
  ok(vSt.identifier === `${V_IDENT}.${FID}` && norm(vSt.appLocalDataDir) === norm(join(LOCALAPPDATA, `${V_IDENT}.${FID}`)), `eigene Kennung/Ordner je Filiale (${vSt.identifier})`);
  ok(listenPorts(vPid).length === 0, 'Nur-Lesen-Prozess lauscht auf keinem Port');
  // Foto über denselben Befehl wie im Hauptprogramm lesen (liefert Kopf + Länge oder den Fehler)
  const fotoLies = () => v.ev(`try { const b = await window.__TAURI_INTERNALS__.invoke('media_read_verified_raw', { tenantScope: 'tenant-1', hash: ${S(fotoHash)}, extension: 'jpg' }); const u = new Uint8Array(b); return Array.from(u.slice(0, 12)).map(x=>String.fromCharCode(x)).join('') + ':' + u.length; } catch (e) { return 'ERR:' + String(e); }`);
  const fotoSoll = 'FOTO-INHALT-:' + fotoBytes.length;
  const foto = await fotoLies();
  ok(foto === 'FOTO-INHALT-:' + fotoBytes.length, 'Foto im Nur-Lesen-Fenster entschlüsselt und geprüft (gleicher Befehl wie im Hauptprogramm)');

  console.log('S4 Technisch erzwungene Schreibsperre');
  const sperre = {};
  for (const cmd of ['filialabzug_hinweis', 'get_runtime_paths', 'sync_server_status', 'finalize_application_shutdown', 'filialabzug_einrichten']) sperre[cmd] = await invokeErr(v, cmd);
  sperre['fs.write'] = await invokeErr(v, 'plugin:fs|write_text_file', { path: BIZ_DB, data: 'x' });
  sperre['fs.exists'] = await invokeErr(v, 'plugin:fs|exists', { path: BIZ_DB });
  sperre['updater'] = await invokeErr(v, 'plugin:updater|check', {});
  ok(Object.values(sperre).every((r) => r.startsWith('ERR:')), 'kein Schreib-, Datei-, Abgleich- oder Updater-Befehl im Nur-Lesen-Prozess');
  console.log('    ' + S(Object.fromEntries(Object.entries(sperre).map(([k, r]) => [k, r.slice(0, 60)]))));
  await gehe(v, '/clients');
  ok(!!(await waitFor(() => v.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='New Client'); return !!b && b.style.display==='none';`), 10000, 400)), 'Knopf „New Client“ im Nur-Lesen-Fenster ausgeblendet');
  // trotzdem (per Skript) gedrückt: die Schreibsperre hält
  const neuKnopf = await waitFor(() => clickText(v, 'New Client').then((r) => r === 'OK'), 5000, 500);
  if (neuKnopf && await waitFor(() => exists(v, 'input[placeholder="Ahmed"]'), 5000)) {
    await setVal(v, 'input[placeholder="Ahmed"]', 'ViewerSchreibt');
    await v.ev(`document.querySelector('[data-create-client]')?.click(); return 1;`);
    await sleep(2500);
  }
  await gehe(v, '/'); await gehe(v, '/clients'); await sleep(1500);
  ok(!(await v.ev(`return document.body.innerText.includes('ViewerSchreibt');`)), `Anlegen im Nur-Lesen-Fenster scheitert (${neuKnopf ? 'Knopf gedrückt' : 'Knopf ausgeblendet'})`);
  const vDateien = viewerDirs().flatMap((d) => ls(d));
  ok(!vDateien.some((n) => /\.db$|data-location/.test(n)), `keine Datenbank, kein Zeiger im Nur-Lesen-Profil (${S(vDateien)})`);

  console.log('S3 Manipulation, Reihenfolge, Offline');
  ok((await inv(v, 'filialansicht_laden')).seq === 4, 'fremder Abzug (andere Filial-ID, #777) im Ordner ignoriert');
  const neuester = join(fd, abzuege().at(-1));
  const kaputt = Buffer.from(readFileSync(neuester)); kaputt[kaputt.length - 40] ^= 0xff;
  writeFileSync(join(fd, `abzug-${FID}-000000000099.lataif`), kaputt);
  let r = await inv(v, 'filialansicht_laden');
  ok(r.seq === 4 && r.neu === false && r.abgelehnt.some((x) => x.includes('000000000099')), `manipulierter/halber Abzug #99 abgelehnt, Stand bleibt #${r.seq}`);
  rmSync(join(fd, `abzug-${FID}-000000000099.lataif`));
  for (const n of abzuege().filter((x) => !x.endsWith('000000000002.lataif'))) rmSync(join(fd, n));
  r = await inv(v, 'filialansicht_laden');
  ok(r.seq === 4, `älterer Abzug (#2) ersetzt nie den neueren (#${r.seq})`);
  const offlineDir = join(LOCALAPPDATA, `${V_IDENT}.${FID}`, 'offline');
  ok(ls(offlineDir).filter((n) => n.endsWith('.lataif')).length >= 1 && ls(offlineDir).every((n) => !n.endsWith('.db')), `verschlüsselte Offline-Kopie im eigenen Profil (${S(ls(offlineDir))})`);
  // Drive fehlt: Fenster schließen, Ordner weg, neu öffnen → Offline-Kopie
  fensterSchliessen(vPid); v.close(); v = null;
  await waitFor(() => viewerPids().length === 0, 20000);
  renameSync(DRIVE, DRIVE_WEG);
  v = await viewerOeffnenPerSidebar();
  ok(!!v && !!(await waitFor(() => torPhase(v).then((p) => p === 'app'), 60000)), 'ohne erreichbaren Ordner: Nur-Lesen startet ohne Passwortabfrage (DPAPI) aus der Offline-Kopie');
  ok(await v.ev(`return /offline/.test(document.querySelector('[data-filialansicht-stand]')?.textContent||'');`), 'Leiste zeigt „offline“');
  ok(await fotoLies() === fotoSoll, 'ohne Ordner: Foto aus dem Offline-Cache entschlüsselt');
  {
    const prof = join(LOCALAPPDATA, `${V_IDENT}.${FID}`);
    const alle = (d) => ls(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? alle(p) : [p]; });
    const cache = alle(join(prof, 'fotos-cache')), off = alle(join(prof, 'offline'));
    ok(cache.length >= 1 && cache.every((p) => p.endsWith('.enc') && !enthaelt(readFileSync(p), 'FOTO-INHALT')), `Offline-Fotos nur verschlüsselt (${cache.length} Datei(en), kein Klartext)`);
    ok(off.some((p) => p.endsWith('.lataif')) && off.every((p) => !enthaelt(readFileSync(p), 'SQLite format 3') && !enthaelt(readFileSync(p), 'Filiale1')), 'Offline-Datenbanken nur verschlüsselt (kein SQLite-Kopf, kein Kundenname)');
  }
  ok(await neuerKunde('FilialeOhneDrive'), 'Filiale speichert normal weiter, obwohl der Ordner fehlt');
  const fehl = await m.ev(`try { await window.__TAURI_INTERNALS__.invoke('filialabzug_jetzt'); return 'OK'; } catch (e) { return String(e); }`);
  ok(/NICHT_ERREICHBAR/.test(fehl), 'Abzug meldet nur „Ordner nicht erreichbar“, ohne die Arbeit zu blockieren');
  renameSync(DRIVE_WEG, DRIVE);
  ok(mediaSig(paths.mediaRoot) === medienVor, 'eigene Medien während der gesamten Nur-Lesen-Nutzung byte-gleich');
  ok(alleKunden() === kundenVorAnsicht + 1 && kundenName('ViewerSchreibt') === 0, 'eigene Datenbank: nur die eigene Änderung (FilialeOhneDrive), nichts aus dem Nur-Lesen-Fenster');

  console.log('S4/S5 Aktualisieren, Seite bleibt');
  await inv(m, 'filialabzug_jetzt');
  await gehe(v, '/clients');
  await v.ev(`document.querySelector('[data-filialansicht-aktualisieren]').click(); return 1;`);
  await sleep(1500);
  v.close(); v = await attach(V_CDP, /tauri\.localhost\//, 30000);
  ok(!!(await waitFor(() => torPhase(v).then((p) => p === 'app'), 60000)), 'neuer Stand: Fenster lädt neu');
  ok(await v.ev(`return location.pathname;`) === '/clients', 'dieselbe Seite bleibt (/clients)');
  ok(await imViewerSichtbar(v, 'FilialeOhneDrive'), 'neuer Kunde der Filiale sichtbar');
  ok(await v.ev(`return !/offline/.test(document.querySelector('[data-filialansicht-stand]')?.textContent||'');`), 'Ordner wieder da: Stand aus dem Filialordner');
  // zweiter Klick: kein zweiter Prozess
  await viewerOeffnenPerSidebar().then((c) => c?.close()).catch(() => {});
  await sleep(2500);
  ok(viewerPids().length === 1, 'erneuter Klick holt das offene Fenster nach vorn, kein zweiter Prozess');

  console.log('S1 Passwortwechsel und Schlüssel erneuern (§9.1)');
  await inv(m, 'filialabzug_passwort', { passwort: PW2, erneuern: false });
  ok(JSON.parse(readFileSync(join(fd, 'schluessel.json'), 'utf8')).keyId === sd.keyId, 'Passwortwechsel: Datenschlüssel bleibt, nur die Schlüsseldatei neu');
  r = await inv(v, 'filialansicht_laden');
  ok(r.seq >= 5, 'Ansicht liest nach dem Passwortwechsel ohne neue Eingabe weiter');
  ok(existsSync(fotoEnc) && await fotoLies() === fotoSoll, 'Passwortwechsel: bestehendes Foto weiter entschlüsselt (gleicher Datenschlüssel)');
  await inv(m, 'filialabzug_passwort', { passwort: PW3, erneuern: true });
  await waitFor(async () => (await inv(m, 'filialabzug_status')).lauf.letzteSeq > r.seq, 60000, 1000);
  const sd3 = JSON.parse(readFileSync(join(fd, 'schluessel.json'), 'utf8'));
  ok(sd3.keyId !== sd.keyId, 'Schlüssel erneuert: neuer Datenschlüssel');
  ok(seqs().length === 1, `Abzüge mit altem Schlüssel automatisch entfernt (${S(seqs())})`);
  const fotoNeu = readFileSync(fotoEnc).toString('latin1');
  ok(fotoNeu.includes(sd3.keyId), 'Fotos automatisch mit dem neuen Schlüssel neu verschlüsselt');
  fensterSchliessen(viewerPids()[0]); v.close(); v = null; await waitFor(() => viewerPids().length === 0, 20000);
  v = await viewerOeffnenPerSidebar();
  await entsperren(v, PW1);
  ok(!!(await waitFor(() => v.ev(`return !!document.querySelector('[data-filialansicht-fehler]');`), 15000)), 'altes Passwort nach Erneuerung abgelehnt');
  await entsperren(v, PW3);
  ok(!!(await waitFor(() => torPhase(v).then((p) => p === 'app'), 60000)), 'neues Passwort: Ansicht öffnet den neuen Stand');
  ok(await fotoLies() === fotoSoll, 'nach Schlüsselerneuerung: bestehendes Foto mit dem neuen Schlüssel lesbar');

  console.log('S5 Update schließt die Nur-Lesen-Fenster');
  const n = await inv(m, 'filialansichten_schliessen');
  ok(n === 1 && viewerPids().length === 0, `vor dem Update: Nur-Lesen-Prozess beendet (${n}), Hauptprogramm läuft (${mainPids().length})`);
  v.close(); v = null;
  ok(mainPids()[0] === mainPid && await exists(m, 'a[href="/settings"]'), 'Hauptprogramm durchgehend unberührt in Betrieb');
} catch (e) {
  FAIL++; fails.push('Abbruch: ' + (e?.stack || e)); console.log('  x Abbruch: ' + (e?.stack || e));
} finally {
  try { m?.close(); } catch {} try { v?.close(); } catch {}
  killAll(); await allesWeg();
  ok(S(PROD.map(sig)) === S(PROD_VOR), 'Produktion (Datenbanken am Datenort des Hauptprogramms, dessen Zeiger) unberührt');
  for (const d of [MAIN_DATA, MAIN_LOCAL, ...viewerDirs()]) rmSync(d, { recursive: true, force: true });
  rmSync(RUN, { recursive: true, force: true });
}
console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — Filialansicht Stufen 1–5: ${PASS} passed, ${FAIL} failed`);
if (FAIL) console.log(fails.map((f) => ' - ' + f).join('\n'));
process.exit(FAIL ? 1 : 0);
