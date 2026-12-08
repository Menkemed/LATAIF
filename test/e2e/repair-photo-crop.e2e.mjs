// ════════════════════════════════════════════════════════════════════════════
// v0.8.129 — Repair-Fotos zuschneiden (New + Edit Repair), Primary UND PC2, echte Maus/Tastatur.
//
// Testdaten (keine Produktionsdaten): frischer Testordner, Onboarding, ein Testkunde; Fotos sind Canvas-Bilder.
// Geprüft:
//   NEW (Primary)  drei Fotos: 1 zuschneiden (Rad-Zoom, Ziehen, Regler, Formate, Reset, Vorschau, Apply → quadratisch),
//                  2 „Without cropping" (bleibt hoch 1:2), 3 Esc = Abbrechen (kein Foto, New Repair bleibt offen).
//   EDIT (Primary) Zuschneiden eines gespeicherten Fotos: Abbrechen ändert nichts; Apply + Cancel (Bearbeiten) ändert
//                  nichts (Anzeige lädt neu, Datenbank gleich); Apply + Save ersetzt genau diesen Platz (3:4).
//   PC2            New Repair mit zugeschnittenem Foto; Edit: gespeichertes Foto zuschneiden + neues Foto mit Zuschnitt,
//                  Save → am Primary gespeichert. PC2 hat keine eigene Datenbank.
//   Andere Module  bekommen keinen Zuschnitt (Collection-Neuanlage: kein Zuschnitt-Knopf im Code-Aufruf).
// Isolation wie alle E2E: nur com.lataif.app.e2e + PC2-Home im Temp; Passwörter zufällig je Lauf, nie ausgegeben.
// Aufruf: node test/e2e/repair-photo-crop.e2e.mjs   (nach dem E2E-Build: Primary- + Client-Test-Binary)
// ════════════════════════════════════════════════════════════════════════════
import { e2ePreflight } from './_e2e-preflight.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, closeTestWindow, startedPids, foreignProcesses, clearTestClientPendingSaves } from './_e2e-process.mjs';
import { maus, mausText, tippe } from './_e2e-mouse.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e', CLIENT_IDENT = 'com.lataif.app.e2e.client';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const SEED = join(process.cwd(), 'src-tauri', 'target', 'debug', 'examples', 'e2e_scope_seed.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'crop-onb-' + Math.random().toString(36).slice(2);
const OWNER_PW = 'crop-own-' + Math.random().toString(36).slice(2);
const RUN = join(os.tmpdir(), 'lataif-repair-crop', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const CLIENT_HOME = join(RUN, 'client-home');
const CLIENT_APPDATA = join(CLIENT_HOME, 'Roaming');
const SHOTS = process.env.LATAIF_SHOTS || '';

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  x ' + m); } return !!c; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const aufraeumen = () => { killStarted(); killTestImage('lataif.exe'); killTestImage('lataif-e2e-client.exe'); };
const WACHHUND = setTimeout(() => { console.log('  x ABBRUCH: Zeitgrenze'); aufraeumen(); process.exit(1); }, 25 * 60 * 1000);
const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const clientEnv = () => ({ ...process.env, APPDATA: CLIENT_APPDATA, LOCALAPPDATA: join(CLIENT_HOME, 'Local'), TEMP: join(CLIENT_HOME, 'tmp'), TMP: join(CLIENT_HOME, 'tmp'), LATAIF_E2E_SYNC_PORT: String(PORT) });

class CDP {
  constructor(u) { this.ws = new WebSocket(u); this.id = 0; this.p = new Map(); this.ready = new Promise((a, b) => { this.ws.addEventListener('open', a); this.ws.addEventListener('error', b); }); this.ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && this.p.has(m.id)) { const { a, b } = this.p.get(m.id); this.p.delete(m.id); m.error ? b(new Error(m.error.message)) : a(m.result); } }); }
  async send(method, params = {}) { await this.ready; const id = ++this.id; return new Promise((a, b) => { this.p.set(id, { a, b }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(x) { const r = await this.send('Runtime.evaluate', { expression: `(async () => { ${x} })()`, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; }
  close() { try { this.ws.close(); } catch { /* zu */ } }
}
async function attachOnly(port, budget = 120000) {
  const end = Date.now() + budget;
  while (Date.now() < end) { try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); const p = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl); if (p) { const c = new CDP(p.webSocketDebuggerUrl); await c.send('Runtime.enable'); return c; } } catch { /* noch nicht */ } await sleep(500); }
  throw new Error('no CDP page on ' + port);
}
const attach = (port, exe, env) => { spawnTracked(exe, [], { env, stdio: 'ignore', detached: true }).unref(); return attachOnly(port); };
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
async function waitFor(c, sel, t = 60000) { const e = Date.now() + t; while (Date.now() < e) { try { if (await exists(c, sel)) return true; } catch { /* baut */ } await sleep(300); } throw new Error('waitFor ' + sel); }
async function warte(c, x, t = 20000) { const e = Date.now() + t; while (Date.now() < e) { try { if (await c.ev(`return !!(${x});`)) return true; } catch { /* baut */ } await sleep(250); } return false; }
async function waitInvoke(c) { if (!(await warte(c, 'window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke', 60000))) throw new Error('no invoke'); }
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const click = (c, sel) => c.ev(`document.querySelector(${S(sel)})?.click(); return 1;`);
const clickText = (c, t) => c.ev(`[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)})?.click(); return 1;`);
const SHELL = 'a[href="/settings"]';
const spuelen = (p) => p.ev('return await window.__TAURI_INTERNALS__.invoke("flush_database_now").catch((e)=>String(e));');
const geh = async (c, route) => { await c.ev(`history.pushState({}, '', '/tasks'); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`); await sleep(400); await c.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`); await sleep(900); };
const mitte = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return null; const b=e.getBoundingClientRect(); return {x:b.x+b.width/2, y:b.y+b.height/2};`);
const taste = async (c, key, code, vk) => { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }); };
async function foto(c, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const { data } = await c.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name + '.png'), Buffer.from(data, 'base64'));
}
const dbQ = (sql, p = []) => { const d = new DatabaseSync(BIZ_DB, { readOnly: true }); try { return d.prepare(sql).all(...p); } finally { d.close(); } };
const links = (rid) => dbQ(`SELECT media_id m FROM media_links WHERE entity_type='repair' AND entity_id=? AND deleted_at IS NULL ORDER BY sort_order`, [rid]).map((x) => x.m);

const groessen = (rid) => dbQ(`SELECT l.media_id m,
    (SELECT g.byte_size FROM media_objects o JOIN media_blobs b ON b.tenant_id=o.tenant_id AND b.blob_id=o.master_blob_id
       JOIN media_blob_generations g ON g.tenant_id=b.tenant_id AND g.blob_id=b.blob_id AND g.generation_no=b.current_generation_no
      WHERE o.tenant_id=l.tenant_id AND o.media_id=l.media_id) AS main,
    (SELECT g.byte_size FROM media_variants v JOIN media_blobs b ON b.tenant_id=v.tenant_id AND b.blob_id=v.blob_id
       JOIN media_blob_generations g ON g.tenant_id=b.tenant_id AND g.blob_id=b.blob_id AND g.generation_no=b.current_generation_no
      WHERE v.tenant_id=l.tenant_id AND v.media_id=l.media_id AND v.variant_type='thumbnail' AND v.deleted_at IS NULL LIMIT 1) AS thumb
  FROM media_links l WHERE l.entity_type='repair' AND l.entity_id=? AND l.deleted_at IS NULL ORDER BY l.sort_order`, [rid]);
const imProfil = (rows, mainMax) => rows.length > 0 && rows.every((x) => x.main > 0 && x.main <= mainMax && x.thumb > 0 && x.thumb <= 10000);

// Testbilder: Rand rot, Mitte grün mit Nummer — so zeigt der Ausschnitt sichtbar, was er nahm.
const DATEIEN_JS = `
  const bild = async (w, h, nr) => { const cv = document.createElement('canvas'); cv.width = w; cv.height = h; const x = cv.getContext('2d');
    x.fillStyle = '#B91C1C'; x.fillRect(0, 0, w, h); x.fillStyle = '#15803D'; x.fillRect(w * 0.3, h * 0.3, w * 0.4, h * 0.4);
    x.fillStyle = '#fff'; x.font = 'bold ' + Math.round(Math.min(w, h) / 5) + 'px Arial'; x.fillText(String(nr), w * 0.45, h * 0.55);
    const b = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9)); return new File([b], 'f' + nr + '.jpg', { type: 'image/jpeg' }); };`;
const dateienLegen = (c, scope, maße) => c.ev(`${DATEIEN_JS}
  const dt = new DataTransfer(); let n = 1; for (const [w, h] of ${S(maße)}) dt.items.add(await bild(w, h, n++));
  const inp = [...document.querySelectorAll(${S(scope + ' input[type=file][multiple]')})].pop(); if (!inp) return 'KEIN-EINGANG';
  inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true })); return 'OK';`);
const DLG = '[data-crop-dialog]';
const dialogDa = (c) => warte(c, `document.querySelector(${S(DLG)}) && document.querySelector('[data-crop-preview]')`, 15000);
const dialogWeg = (c) => warte(c, `!document.querySelector(${S(DLG)})`, 10000);
// Vorschau: ihr Seitenverhältnis kommt aus dem Vorschaubild selbst (eine Pixelangabe gibt es seit v0.8.129 nicht mehr).
const vorschau = (c) => c.ev(`const i=document.querySelector('[data-crop-preview]'); return { src: i ? i.src.length + ':' + i.src.slice(-40) : '', ratio: i && i.naturalHeight ? i.naturalWidth / i.naturalHeight : 0, zoom: document.querySelector('[data-crop-zoom-value]')?.textContent || '' };`);
const verh = (v) => v.ratio;
// Kamera ohne echte Webcam: getUserMedia liefert einen Videostrom aus einer 1920×1080-Leinwand (blau, gelbes Quadrat mittig).
const kameraStub = (c) => c.ev(`const cv=document.createElement('canvas'); cv.width=1920; cv.height=1080; const g=cv.getContext('2d');
  // Rauschen: ein solches Bild ist als JPEG weit über 30/60 KB — das Größenprofil muss beim Speichern wirklich greifen.
  const rausch=document.createElement('canvas'); rausch.width=1920; rausch.height=1080; const rg=rausch.getContext('2d'); const id=rg.createImageData(1920,1080);
  // Verlauf + mäßiges Rauschen wie ein echtes Foto (reines Zufallsrauschen ist kein Foto: der Normalisierer lehnt es zu Recht ab, ImageDetailInsufficient).
  for (let i=0;i<id.data.length;i+=4){ const p=i/4, x=p%1920, y=(p/1920)|0, n=(Math.random()-0.5)*70; id.data[i]=60+x/12+n; id.data[i+1]=90+y/10+n; id.data[i+2]=150+n; id.data[i+3]=255; }
  rg.putImageData(id,0,0);
  const draw=()=>{ g.drawImage(rausch,0,0); g.fillStyle='#FACC15'; g.fillRect(760,340,400,400); g.fillStyle='#111'; g.font='bold 220px Arial'; g.fillText('C',880,620); };
  draw(); window.__camTimer = window.__camTimer || setInterval(draw, 100);
  const gum = async () => cv.captureStream(10);
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = gum; else Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: gum } });
  return 'OK';`);
async function kameraAufnahme(c, scope) {
  if (await maus(c, scope + ' [data-image-upload-camera]') !== 'OK') return 'KEIN-KAMERA-KNOPF';
  if (!(await warte(c, `document.querySelector('[data-camera-take]') && !document.querySelector('[data-camera-take]').disabled && document.querySelector('[data-camera-capture] video').videoWidth > 0`, 20000))) return 'KAMERA-NICHT-BEREIT';
  return maus(c, '[data-camera-take]');
}
async function rad(c, deltaY) { const p = await mitte(c, '[data-crop-stage]'); await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY }); await sleep(250); }
async function ziehen(c, dx, dy) {
  const p = await mitte(c, '[data-crop-stage]');
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 5; i++) await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x + dx * i / 5, y: p.y + dy * i / 5, button: 'left', buttons: 1 });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x + dx, y: p.y + dy, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(250);
}
// Seitenverhältnisse der Fotos in einem Bereich (natürliche Größe).
const fotoVerh = (c, scope) => c.ev(`const im=(${S(scope)}==='UPLOAD' ? [...document.querySelectorAll('img')].filter(i=>i.parentElement && i.parentElement.querySelector('[data-image-upload-replace]')) : [...document.querySelectorAll(${S(scope + ' img')})]).filter(i=>!i.closest('[data-crop-dialog]'));
  return im.map(i => i.naturalWidth ? Math.round(i.naturalWidth / i.naturalHeight * 100) / 100 : 0);`);

async function neueReparatur(c, issue, kategorie = '') {
  await geh(c, '/repairs');
  await warte(c, `[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='New Repair')`, 30000);
  await mausText(c, 'New Repair');
  await warte(c, `document.querySelector('[data-create-repair]')`, 15000); await sleep(300);
  await maus(c, '[data-ss-trigger="Search clients by name, company, phone..."]');
  await warte(c, `document.querySelector('[data-ss-option="k"]')`, 15000);
  await maus(c, '[data-ss-option="k"]'); await sleep(200);
  if (kategorie) { await mausText(c, kategorie); await sleep(400); await mausText(c, 'Ring'); await sleep(200); }
  await tippe(c, 'textarea[placeholder="Describe the issue or requested repair..."]', issue);
  await maus(c, '[data-repair-create-inhouse]'); await sleep(200);
  await tippe(c, '[data-repair-create-charge]', '50');
}
async function anlegenSpeichern(c) {
  const vor = await c.ev('return location.pathname;');
  await maus(c, '[data-create-repair]');
  const weiter = await warte(c, `/\\/repairs\\/.+/.test(location.pathname) && location.pathname !== ${S(vor)}`, 40000);
  if (!weiter) {
    console.log('      (Anlegen blieb stehen: ' + await c.ev(`return [...document.querySelectorAll('div,p,span')].filter(e=>e.children.length===0 && /rgb\\((220, 38, 38|185, 28, 28)\\)/.test(getComputedStyle(e).color) && e.textContent.trim()).map(e=>e.textContent.trim()).slice(0,5).join(' | ');`) + ')');
    await foto(c, 'xx-anlegen-stehen');
  }
  return c.ev(`return decodeURIComponent(location.pathname.split('/').pop());`);
}
const HERO = '[data-repair-hero-photo]';
async function bearbeiten(c, rid) {
  await geh(c, `/repairs/${rid}`);
  await warte(c, `document.querySelector('[data-repair-photo-main] img') && document.querySelector('[data-repair-photo-main] img').naturalWidth > 0`, 30000);
  await mausText(c, 'Edit');
  return warte(c, `document.querySelector(${S(HERO + ' input[type=file]')}) && [...document.querySelectorAll(${S(HERO + ' img')})].every(i=>i.naturalWidth>0)`, 15000);
}
const speichernEdit = async (c) => { await maus(c, '[data-repair-save]'); return warte(c, `!document.querySelector('[data-repair-save]')`, 40000); };

function seedKunde() {
  const d = new DatabaseSync(BIZ_DB);
  try {
    const b = d.prepare('SELECT id FROM branches LIMIT 1').get().id; const now = new Date().toISOString();
    d.prepare("INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at) VALUES ('k', ?, 'E2E', 'Kunde', 'BH', 'en', 'NONE', '[]', 'PRIVATE', 'active', ?, ?)").run(b, now, now);
  } finally { d.close(); }
}

let primary = null, client = null;
const fremdVorher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
try {
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  clearTestClientPendingSaves();
  for (const d of [RUN, CLIENT_APPDATA, join(CLIENT_HOME, 'Local'), join(CLIENT_HOME, 'tmp'), join(RUN, 'tmp')]) mkdirSync(d, { recursive: true });
  if (existsSync(APP_DATA_DIR)) rmSync(APP_DATA_DIR, { recursive: true, force: true });
  console.log(e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() }));

  // ── Einrichten: Onboarding, Kunde, Server-Konto ──
  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, '[data-first-run-gate], input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(primary, '[data-first-run-new]')) { await click(primary, '[data-first-run-new]'); await sleep(1500); }
  await waitFor(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"], input[type="email"]', 60000);
  if (await exists(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'Crop Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'Crop Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'Crop Admin');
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
  seedKunde();
  execFileSync(SEED, ['seed-primary', SERVER_DB], { env: { ...process.env, E2E_OWNER_PW: OWNER_PW }, encoding: 'utf8' });

  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, SHELL + ', input[type="password"]', 90000);
  if (!(await exists(primary, SHELL))) {
    await setVal(primary, 'input[type="email"]', OWNER_EMAIL); await setVal(primary, 'input[type="password"]', ONBOARD_PW);
    await primary.ev("document.querySelector('button[type=submit]')?.click(); return 1;");
  }
  await waitFor(primary, SHELL, 90000);
  await primary.ev('return await window.__TAURI_INTERNALS__.invoke("sync_server_start", {}).catch((e)=>String(e));').catch(() => null);
  { const end = Date.now() + 60000; let oben = false; while (Date.now() < end) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) { oben = true; break; } } catch { /* noch nicht */ } await sleep(500); } ok(oben, 'SETUP Primary antwortet auf dem Netz'); }
  await primary.ev('window.alert = () => {}; return 1;');
  await primary.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 950, deviceScaleFactor: 1, mobile: false });

  // ══ NEW (Primary) ══
  console.log('── Primary New Repair');
  await neueReparatur(primary, 'Crop new');
  ok(await dateienLegen(primary, '', [[800, 400], [400, 800], [600, 600]]) === 'OK', 'NEW drei Fotos gewählt');
  ok(await dialogDa(primary), 'NEW Zuschnitt-Fenster öffnet sich für Foto 1, mit Vorschau');
  let v0 = await vorschau(primary);
  ok(v0.zoom === '100 %' && Math.abs(verh(v0) - 1) < 0.01 && await primary.ev(`return document.querySelector('[data-crop-format="square"]').getAttribute('aria-pressed')==='true';`),
    `NEW Vorgabe Quadrat, 100 %, Vorschau quadratisch (${v0.ratio})`);
  await rad(primary, -400);
  let v1 = await vorschau(primary);
  ok(parseInt(v1.zoom) > 100 && v1.src !== v0.src, `NEW Mausrad zoomt, Vorschau folgt (${v1.zoom})`);
  ok(await primary.ev('return window.scrollY;') === 0, 'NEW Mausrad scrollt die Seite nicht');
  await ziehen(primary, 80, 0);
  let v2 = await vorschau(primary);
  ok(v2.src !== v1.src && v2.zoom === v1.zoom, 'NEW Ziehen verschiebt den Ausschnitt (Vorschau ändert sich, Zoom gleich)');
  await setVal(primary, '[data-crop-zoom]', '250'); await sleep(300);
  ok((await vorschau(primary)).zoom === '250 %', 'NEW Schieberegler setzt den Zoom (250 %)');
  ok(await maus(primary, '[data-crop-format="portrait"]') === 'OK', 'NEW Format Hoch 3:4 gewählt');
  await sleep(400);
  const vp = await vorschau(primary);
  ok(Math.abs(verh(vp) - 0.75) < 0.01 && vp.zoom === '100 %', `NEW Hoch 3:4 → Vorschau 3:4, Zoom zurück auf 100 % (${vp.ratio})`);
  await maus(primary, '[data-crop-format="free"]'); await sleep(400);
  ok(Math.abs(verh(await vorschau(primary)) - 2) < 0.01, 'NEW Original ratio → ganzes Foto (2:1)');
  ok(await primary.ev(`return document.querySelector('[data-crop-format="free"]').textContent.trim()==='Original ratio' && !document.querySelector('[data-crop-preview-size]') && !/\\d+ × \\d+ px/.test(document.querySelector('[data-crop-dialog]').textContent);`), 'NEW Format heißt „Original ratio“, keine Pixelangabe mehr');
  await rad(primary, -400); await sleep(300);
  const vf = await vorschau(primary);
  ok(parseInt(vf.zoom) > 100 && Math.abs(verh(vf) - 2) < 0.01, `NEW Original ratio: Zoom möglich, Ausschnitt bleibt 2:1 (${vf.zoom})`);
  await maus(primary, '[data-crop-format="square"]'); await sleep(300);
  await rad(primary, -300);
  await maus(primary, '[data-crop-reset]'); await sleep(300);
  ok((await vorschau(primary)).zoom === '100 %', 'NEW Reset → 100 %');
  await rad(primary, -400); await sleep(300);
  await foto(primary, '01-primary-new-zuschnitt');
  ok(await maus(primary, '[data-crop-confirm]') === 'OK', 'NEW Apply für Foto 1');
  await sleep(800);
  ok(await dialogDa(primary), 'NEW Zuschnitt-Fenster für Foto 2');
  ok(await maus(primary, '[data-crop-original]') === 'OK', 'NEW Foto 2: Without cropping');
  await sleep(600);
  ok(await dialogDa(primary), 'NEW Zuschnitt-Fenster für Foto 3');
  await taste(primary, 'Escape', 'Escape', 27);
  ok(await dialogWeg(primary), 'NEW Foto 3: Esc bricht den Zuschnitt ab');
  await sleep(500);
  ok(await exists(primary, '[data-create-repair]'), 'NEW Esc schließt nur den Zuschnitt, New Repair bleibt offen');
  const nv = await fotoVerh(primary, 'UPLOAD');
  ok(nv.length === 2 && nv[0] === 1 && nv[1] === 0.5, `NEW zwei Fotos: zugeschnitten quadratisch + unverändert 1:2; Foto 3 nicht übernommen (${S(nv)})`);
  ok(await exists(primary, '[data-image-upload-crop="0"]'), 'NEW jedes Foto hat den Zuschnitt-Knopf');
  await foto(primary, '02-primary-new-fotos');
  const rid = await anlegenSpeichern(primary);
  await spuelen(primary);
  const l0 = links(rid);
  ok(l0.length === 2, `NEW gespeichert mit zwei Fotos (${l0.length})`);

  // ══ EDIT (Primary) ══
  console.log('── Primary Edit Repair');
  ok(await bearbeiten(primary, rid), 'EDIT Bearbeiten zeigt die gespeicherten Fotos');
  const e0 = await fotoVerh(primary, HERO);
  ok(S(e0) === S([1, 0.5]), `EDIT gespeichert: quadratisch + 1:2 (${S(e0)})`);
  const srcVor = await primary.ev(`return [...document.querySelectorAll(${S(HERO + ' img')})].map(i=>i.src);`);
  await maus(primary, '[data-image-upload-crop="1"]');
  ok(await dialogDa(primary), 'EDIT Zuschnitt eines gespeicherten Fotos öffnet');
  await maus(primary, '[data-crop-cancel]');
  ok(await dialogWeg(primary), 'EDIT Abbrechen schließt');
  ok(S(await primary.ev(`return [...document.querySelectorAll(${S(HERO + ' img')})].map(i=>i.src);`)) === S(srcVor), 'EDIT Abbrechen ändert kein Foto');
  await maus(primary, '[data-image-upload-crop="1"]'); await dialogDa(primary);
  await maus(primary, '[data-crop-original]'); await dialogWeg(primary);
  ok(S(await primary.ev(`return [...document.querySelectorAll(${S(HERO + ' img')})].map(i=>i.src);`)) === S(srcVor), 'EDIT „Without cropping" bei gespeichertem Foto ändert nichts');
  // Apply, dann Bearbeiten abbrechen → nichts gespeichert, Anzeige wieder gespeicherter Stand.
  await maus(primary, '[data-image-upload-crop="1"]'); await dialogDa(primary);
  await maus(primary, '[data-crop-confirm]'); await dialogWeg(primary); await sleep(800);
  ok(S(await fotoVerh(primary, HERO)) === S([1, 1]), 'EDIT nach Apply zeigt den neuen Ausschnitt (quadratisch)');
  await mausText(primary, 'Cancel'); await sleep(1500);
  await spuelen(primary);
  ok(S(links(rid)) === S(l0), 'EDIT Apply + Cancel (Bearbeiten): Datenbank unverändert');
  ok(await warte(primary, `document.querySelectorAll('[data-repair-photo-thumb]').length===2 && [...document.querySelectorAll('[data-repair-photo-thumb] img')].every(i=>i.naturalWidth>0)`, 15000)
    && S(await fotoVerh(primary, '[data-repair-photo-thumb="1"]')) === S([0.5]), 'EDIT nach Cancel zeigt wieder das gespeicherte Foto (1:2)');
  // Apply + Save → genau dieser Platz ersetzt (3:4).
  await bearbeiten(primary, rid);
  await maus(primary, '[data-image-upload-crop="1"]'); await dialogDa(primary);
  await maus(primary, '[data-crop-format="portrait"]'); await sleep(400);
  await rad(primary, -300);
  await foto(primary, '03-primary-edit-zuschnitt');
  await maus(primary, '[data-crop-confirm]'); await dialogWeg(primary); await sleep(800);
  ok(await speichernEdit(primary), 'EDIT Save');
  await spuelen(primary); await sleep(800);
  const l1 = links(rid);
  ok(l1.length === 2 && l1[0] === l0[0] && l1[1] !== l0[1], `EDIT Save ersetzt genau Foto 2, Foto 1 bleibt (${l1.length})`);
  ok(await warte(primary, `document.querySelectorAll('[data-repair-photo-thumb] img').length===2 && [...document.querySelectorAll('[data-repair-photo-thumb] img')].every(i=>i.naturalWidth>0)`, 20000)
    && S(await fotoVerh(primary, '[data-repair-photo-thumb="1"]')) === S([0.75]), 'EDIT gespeichertes Foto 2 ist jetzt 3:4');
  await foto(primary, '04-primary-detail');

  // ══ PC2 ══
  client = await attach(CLIENT_CDP, CLIENT_APP, clientEnv());
  await waitInvoke(client);
  await client.ev('localStorage.clear(); return 1;'); await client.ev('location.reload(); return 1;'); await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP);
  await waitFor(client, '[data-first-run-gate]', 90000);
  await click(client, '[data-first-run-connect]'); await waitFor(client, '[data-first-run-server]', 20000);
  await setVal(client, '[data-first-run-server]', `127.0.0.1:${PORT}`); await click(client, '[data-first-run-connect-go]'); await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP);
  await waitFor(client, 'input[type="password"]', 60000);
  await setVal(client, 'input[type="email"]', OWNER_EMAIL); await setVal(client, 'input[type="password"]', OWNER_PW);
  await click(client, '[data-client-signin]');
  await waitFor(client, SHELL, 90000);
  ok(true, 'SETUP PC2 ohne Datenbank verbunden und angemeldet');
  await client.ev('window.alert = () => {}; return 1;');
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 950, deviceScaleFactor: 1, mobile: false });
  console.log('── PC2');
  // New Repair mit einem zugeschnittenen Foto.
  await neueReparatur(client, 'Crop PC2', 'Gold-Diamond Jewellery');
  ok(await dateienLegen(client, '', [[900, 450]]) === 'OK', 'PC2 NEW Foto gewählt');
  ok(await dialogDa(client), 'PC2 NEW Zuschnitt-Fenster');
  await rad(client, -400); await ziehen(client, -60, 0);
  await foto(client, '05-pc2-new-zuschnitt');
  await maus(client, '[data-crop-confirm]'); await dialogWeg(client); await sleep(800);
  ok(S(await fotoVerh(client, 'UPLOAD')) === S([1]), 'PC2 NEW Foto quadratisch übernommen');
  // Kamera (ohne echte Webcam: Test-Videostrom 1920×1080): der Zuschnitt bekommt das volle Kamerabild.
  await kameraStub(client);
  ok(await kameraAufnahme(client, '') === 'OK', 'PC2 NEW Kamera: Foto aufgenommen');
  ok(await dialogDa(client), 'PC2 NEW Kamera: Zuschnitt-Fenster öffnet sich nach der Aufnahme');
  const kamNat = await client.ev(`const i=document.querySelector('[data-crop-stage] img'); return [i.naturalWidth, i.naturalHeight];`);
  ok(S(kamNat) === S([1920, 1080]), `PC2 NEW Kamera: Zuschnitt aus voller Auflösung (${kamNat.join('×')}, nicht 800 px)`);
  await rad(client, -600); await ziehen(client, 400, 0); // Ausschnitt ins Rauschen: groß genug, dass das Größenprofil greifen muss
  await foto(client, '05b-pc2-kamera-zuschnitt');
  await maus(client, '[data-crop-confirm]'); await dialogWeg(client); await sleep(800);
  const kamUp = await client.ev(`const im=[...document.querySelectorAll('img')].filter(i=>i.parentElement && i.parentElement.querySelector('[data-image-upload-replace]')); const i=im[im.length-1]; return [i.naturalWidth, i.naturalHeight, Math.round((i.src.length - i.src.indexOf(',') - 1) * 3 / 4)];`);
  ok(kamUp[2] > 30000, `PC2 NEW Kamera: vor dem Speichern ${kamUp[2]} B (> 30 000 B) — das Größenprofil muss greifen`);
  ok(kamUp[0] === kamUp[1] && kamUp[0] <= 800 && kamUp[0] > 0, `PC2 NEW Kamera: quadratisch zugeschnitten, danach normalisiert (${kamUp.join('×')}, ≤ 800 px)`);
  const rid2 = await anlegenSpeichern(client);
  await sleep(1500); await spuelen(primary);
  ok(links(rid2).length === 2, `PC2 NEW am Primary gespeichert mit zwei Fotos (${links(rid2).length})`);
  ok(dbQ('SELECT item_category_id c FROM repairs WHERE id=?', [rid2])[0]?.c === 'cat-gold-jewelry', 'PC2 NEW Reparatur hat die Schmuck-Kategorie');
  { const g = groessen(rid2); ok(imProfil(g, 30000), `GRÖSSE PC2 NEW Schmuck: Hauptbild ≤ 30 000 B, Vorschau ≤ 10 000 B (${S(g.map((x) => [x.main, x.thumb]))})`); }
  // Edit: gespeichertes Foto zuschneiden + neues Foto mit Zuschnitt.
  ok(await bearbeiten(client, rid), 'PC2 EDIT zeigt die gespeicherten Fotos (über den Primary)');
  await maus(client, '[data-image-upload-crop="0"]'); await dialogDa(client);
  await maus(client, '[data-crop-format="portrait"]'); await sleep(400);
  await maus(client, '[data-crop-confirm]'); await dialogWeg(client); await sleep(800);
  ok(await dateienLegen(client, HERO, [[500, 500]]) === 'OK', 'PC2 EDIT neues Foto gewählt');
  ok(await dialogDa(client), 'PC2 EDIT Zuschnitt-Fenster für das neue Foto');
  await maus(client, '[data-crop-format="free"]'); await sleep(300);
  await foto(client, '06-pc2-edit-zuschnitt');
  await maus(client, '[data-crop-confirm]'); await dialogWeg(client); await sleep(800);
  ok(S(await fotoVerh(client, HERO)) === S([0.75, 0.75, 1]), `PC2 EDIT Anzeige: Foto 1 jetzt 3:4, Foto 2 3:4, neues 1:1 (${S(await fotoVerh(client, HERO))})`);
  ok(await speichernEdit(client), 'PC2 EDIT Save');
  await sleep(1500); await spuelen(primary);
  const l2 = links(rid);
  ok(l2.length === 3 && l2[0] !== l1[0] && l2[1] === l1[1], `PC2 EDIT am Primary: Foto 1 ersetzt, Foto 2 bleibt, drittes Foto neu (${l2.length})`);
  ok(await warte(client, `document.querySelectorAll('[data-repair-photo-thumb] img').length===3 && [...document.querySelectorAll('[data-repair-photo-thumb] img')].every(i=>i.naturalWidth>0)`, 20000)
    && S(await fotoVerh(client, '[data-repair-photo-thumb]')) === S([0.75, 0.75, 1]), 'PC2 Detail zeigt die gespeicherten Ausschnitte');
  await foto(client, '07-pc2-detail');
  { const g = groessen(rid); ok(imProfil(g, 60000), `GRÖSSE ohne Kategorie (Primary + PC2 bearbeitet): Hauptbild ≤ 60 000 B, Vorschau ≤ 10 000 B (${S(g.map((x) => [x.main, x.thumb]))})`); }
  // Primary: Kamera mit „Without cropping" — volles Bild, danach derselbe Normalisierer.
  await primary.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 950, deviceScaleFactor: 1, mobile: false });
  await kameraStub(primary);
  ok(await bearbeiten(primary, rid2), 'PRIMARY EDIT Schmuck-Reparatur geöffnet');
  ok(await kameraAufnahme(primary, HERO) === 'OK', 'PRIMARY EDIT Kamera: Foto aufgenommen');
  ok(await dialogDa(primary), 'PRIMARY EDIT Kamera: Zuschnitt-Fenster');
  ok(S(await primary.ev(`const i=document.querySelector('[data-crop-stage] img'); return [i.naturalWidth, i.naturalHeight];`)) === S([1920, 1080]), 'PRIMARY EDIT Kamera: volle Auflösung im Zuschnitt');
  await maus(primary, '[data-crop-original]'); await dialogWeg(primary); await sleep(800);
  const pu = await primary.ev(`const im=[...document.querySelectorAll('[data-repair-hero-photo] img')]; const i=im[im.length-1]; return [im.length, i.naturalWidth, i.naturalHeight];`);
  ok(pu[0] === 3 && pu[1] === 800 && pu[2] === 450, `PRIMARY EDIT Kamera ohne Zuschnitt: ganzes Bild, normalisiert auf 800×450 (${S(pu)})`);
  ok(await speichernEdit(primary), 'PRIMARY EDIT Save');
  await spuelen(primary); await sleep(800);
  { const g = groessen(rid2); ok(g.length === 3 && imProfil(g, 30000), `GRÖSSE Primary Schmuck nach Kamera: Hauptbild ≤ 30 000 B, Vorschau ≤ 10 000 B (${S(g.map((x) => [x.main, x.thumb]))})`); }
  ok(!existsSync(join(CLIENT_APPDATA, CLIENT_IDENT, 'lataif.db')), 'PC2 hat keine eigene Geschäftsdatenbank');

  // Andere Module ohne Zuschnitt: nur die zwei Repair-Aufrufe setzen `crop`.
  {
    // Alle .tsx unter src: wer setzt die Eigenschaft `crop` (eigene Zeile im <ImageUpload …>-Aufruf)?
    const alle = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? alle(join(d, e.name)) : e.name.endsWith('.tsx') ? [join(d, e.name)] : []);
    const mitCrop = alle(join(process.cwd(), 'src')).filter((f) => /^\s*crop\s*$/m.test(readFileSync(f, 'utf8').replace(/\r/g, '')))
      .map((f) => f.slice(join(process.cwd(), 'src').length + 1).replace(/\\/g, '/')).sort();
    ok(S(mitCrop) === S(['pages/repairs/RepairDetail.tsx', 'pages/repairs/RepairList.tsx']), `nur New/Edit Repair haben den Zuschnitt, andere Module unverändert (${S(mitCrop)})`);
  }
  const fremdNachher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
  ok(S(fremdNachher.filter((p) => fremdVorher.includes(p))) === S(fremdVorher), 'ISOLATION fremde lataif.exe unberührt');
} catch (e) {
  FAIL++; fails.push('ABBRUCH: ' + String(e && e.stack ? e.stack : e)); console.log('  x ABBRUCH: ' + String(e && e.stack ? e.stack : e));
} finally {
  try { primary?.close(); } catch { /* zu */ }
  try { client?.close(); } catch { /* zu */ }
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  try { rmSync(RUN, { recursive: true, force: true }); } catch { /* bleibt */ }
  clearTimeout(WACHHUND);
}
if (FAIL > 0) { console.log(`\nFAIL — repair photo crop: ${PASS} passed, ${FAIL} failed`); for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log(`\nPASS — repair photo crop: ${PASS} passed, 0 failed`);
