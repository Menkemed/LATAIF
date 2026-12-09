// B1 (Release B) — Eingabeverlust kurz nach dem Öffnen der Artikelmaske. Abnahme in der ECHTEN isolierten E2E-App
// (com.lataif.app.e2e, Port 3011) mit echter Maus und Tastatur über CDP. Produktion (com.lataif.app, 3001/3443) bleibt unberührt.
// Run: node test/e2e/product-edit-input-loss-ui.e2e.mjs   (nach `npx tauri build --debug --no-bundle --features e2e --config src-tauri/tauri.e2e.conf.json`
//      und `cargo build --manifest-path src-tauri/Cargo.toml --features e2e --examples`)
//      Negativkontrolle: mit einem Build des alten Stands und B1_ALT=1 — dann werden Verlust (R1) und übertragene Maske (R5) ERWARTET.
//
//   R1  deterministisch: Eingabe genau zwischen dem Commit „Galerie fertig" (draftSeeded) und dessen Effekt (E2E-Seed-Haken + MutationObserver)
//   R2  echte Tastatur sofort nach dem Öffnen, speichern, neu öffnen
//   R3  mehrere schnelle Änderungen (Notiz, Verkaufs- und Mindestpreis)
//   R4  Abbrechen und erneut öffnen
//   R5  Wechsel zwischen Artikeln bei offener Maske (Zurück-Navigation)
//   R6  Galerie, Medien, Dateien unverändert;  R7  nach dem Abgleich unverändert
// Gerüst aus article-variants-ui.e2e.mjs.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { rmSync, mkdirSync, existsSync, statSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import { deflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { e2ePreflight } from './_e2e-preflight.mjs';
import { killTestImage, spawnTracked, testProcesses } from './_e2e-process.mjs';
import { maus, mausText, tippe } from './_e2e-mouse.mjs';

const REPO = process.cwd();
const APP = join(REPO, 'src-tauri/target/debug/lataif.exe');
const SEED = join(REPO, 'src-tauri/target/debug/examples/e2e_scope_seed.exe');
const IDENT = 'com.lataif.app.e2e';
const CDP_PORT = 9223, PORT = 3011;
const OWNER_EMAIL = 'admin@lataif.com', ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'e2e-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
const RUN = join(os.tmpdir(), 'lataif-b1-edit-e2e', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const WV2_DIR = join(REAL_LOCALAPPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const PROD_LOCATOR = join(REAL_APPDATA, 'com.lataif.app', 'data-location.json');
function prodDataDb() {
  try { const r = JSON.parse(readFileSync(PROD_LOCATOR, 'utf8')); return r.path || r.root || r.dataRoot ? join(String(r.path || r.root || r.dataRoot), 'lataif.db') : null; }
  catch { return null; }
}

let PASS = 0, FAIL = 0; const fails = []; const MSG = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  ✗ ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const seedTool = (mode, arg) => execFileSync(SEED, [mode, arg ?? SERVER_DB], { env: { ...process.env, E2E_OWNER_PW: OWNER_PW }, encoding: 'utf8' }).trim();

function dbQ(sql, params = [], file = BIZ_DB) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); return db.prepare(sql).all(...params); }
  catch (e) { console.log('      (db) ' + String(e)); return []; }
  finally { try { db?.close(); } catch { /* zu */ } }
}
const one = (sql, p = []) => dbQ(sql, p)[0] || {};
const zahl = (sql, p = []) => Number(Object.values(one(sql, p))[0] ?? 0);

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Page.javascriptDialogOpening') {
        MSG.push(`${m.params.type}: ${m.params.message}`);
        this.ws.send(JSON.stringify({ id: ++this.id, method: 'Page.handleJavaScriptDialog', params: { accept: true } }));
      }
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    });
  }
  async send(method, params = {}) { await this.ready; const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: `(async()=>{ ${expr} })()`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* zu */ } }
}

async function startApp() {
  e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() });
  spawnTracked(APP, [], { env: appEnv(), stdio: 'ignore' });
  const end = Date.now() + 60000; let page = null;
  while (Date.now() < end) {
    try { const l = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); page = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl); if (page) break; } catch { /* noch nicht */ }
    await sleep(400);
  }
  if (!page) throw new Error('app CDP page did not come up');
  const c = new CDP(page.webSocketDebuggerUrl);
  await c.send('Runtime.enable'); await c.send('Page.enable'); await c.send('DOM.enable');
  return c;
}
function stopApp() { try { killTestImage('lataif.exe'); } catch { /* weg */ } }
async function waitGoneAndFree() {
  const end = Date.now() + 25000;
  while (Date.now() < end) {
    let n = 0;
    try { n = parseInt(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -State Listen -LocalPort ${PORT} -EA SilentlyContinue).Count`], { encoding: 'utf8' }).trim() || '0', 10); } catch { n = 0; }
    if (!n && testProcesses('lataif.exe').length === 0) return true;
    await sleep(500);
  }
  return false;
}
async function waitInvoke(c) {
  const end = Date.now() + 60000;
  while (Date.now() < end) { if (await c.ev('return !!(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);')) return; await sleep(400); }
  throw new Error('no invoke');
}
const q = (sel) => `document.querySelector(${S(sel)})`;
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=[...document.querySelectorAll(${S(sel)})].pop(); if(!e) return 'NO:'+${S(sel)}; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].filter(x=>x.textContent.trim()===${S(t)}).pop(); if(!b) return 'NO:'+${S(t)}; b.click(); return 'OK';`);
async function warteBis(c, ausdruck, t = 30000) { const end = Date.now() + t; while (Date.now() < end) { if (await c.ev(`return !!(${ausdruck});`)) return true; await sleep(350); } return false; }
async function warteAuf(pruefe, t = 20000) { const end = Date.now() + t; while (Date.now() < end) { if (pruefe()) return true; await sleep(400); } return pruefe(); }
const geh = (c, route) => c.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`);
async function gehFrisch(c, route) { await geh(c, '/tasks'); await sleep(700); await geh(c, route); await sleep(1400); }
const pageText = (c) => c.ev('return document.body.innerText;');
const alleOk = (r) => { const b = r.filter((x) => x !== 'OK'); return b.length ? 'FEHLER:' + b.join(',') : 'OK'; };

/** Markiert das Element, das ein JS-Ausdruck findet, und klickt es mit der echten Maus. */
async function mausAuf(c, findeJs, name) {
  const da = await c.ev(`document.querySelectorAll('[data-e2e-ziel]').forEach(x=>x.removeAttribute('data-e2e-ziel')); const e=(()=>{ ${findeJs} })(); if(!e) return false; e.setAttribute('data-e2e-ziel','1'); return true;`);
  if (!da) return 'FEHLT:' + name;
  return maus(c, '[data-e2e-ziel]');
}
const chipIn = (box, text) => `const b=document.querySelector(${S(box)}); return b ? [...b.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(text)}) : null;`;
/** Tippt mit der echten Tastatur in das Eingabefeld unter einem Feld-Kasten / einer Beschriftung. */
async function tippeIn(c, findeJs, wert, name) {
  const da = await c.ev(`document.querySelectorAll('[data-e2e-feld]').forEach(x=>x.removeAttribute('data-e2e-feld')); const e=(()=>{ ${findeJs} })(); if(!e) return false; e.setAttribute('data-e2e-feld','1'); return true;`);
  if (!da) return 'FEHLT:' + name;
  return tippe(c, '[data-e2e-feld]', wert);
}
const inputUnterLabel = (label) => `const l=[...document.querySelectorAll('label')].filter(x=>x.textContent.trim().replace(/\\*$/,'').trim()===${S(label)}).pop(); return l ? l.parentElement.querySelector('input,textarea') : null;`;

// ── Anmelden ───────────────────────────────────────────────────────────────
async function waitFor(c, sel, t = 45000) { const end = Date.now() + t; while (Date.now() < end) { if (await exists(c, sel)) return true; await sleep(300); } throw new Error('waitFor ' + sel); }
async function frontendLogin(c) {
  await waitFor(c, 'input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'E2E Co');
    await setVal(c, 'input[placeholder="e.g. Main Store"]', 'E2E Branch');
    await clickText(c, 'Next'); await waitFor(c, 'input[placeholder="Full name"]');
    await setVal(c, 'input[placeholder="Full name"]', 'E2E Admin');
    await setVal(c, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
    await setVal(c, 'input[placeholder="Choose a password"]', ONBOARD_PW);
    await clickText(c, 'Next'); await waitFor(c, 'input[placeholder="10"]');
    await setVal(c, 'input[placeholder="10"]', '10');
    await c.ev("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;");
  } else {
    await setVal(c, 'input[type="email"]', OWNER_EMAIL);
    await setVal(c, 'input[type="password"]', ONBOARD_PW);
    await c.ev("[...document.querySelectorAll('button')].find(b=>/sign in/i.test(b.textContent))?.click(); return 1;");
  }
  await waitFor(c, 'a[href="/settings"]', 30000);
}
async function ensureSignedIn(c) {
  const end = Date.now() + 150000;
  while (Date.now() < end) {
    if (await exists(c, 'a[href="/settings"]')) return true;
    if (await exists(c, 'input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]')) { try { await frontendLogin(c); return true; } catch { await sleep(1000); } }
    await sleep(400);
  }
  throw new Error('app shell never appeared');
}

// ── Testbilder: echte, verschiedene PNG-Dateien ─────────────────────────────
function crc32(buf) { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; }
function pngFile(name, rgb) {
  const w = 64, h = 48; const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; const ring = Math.abs(Math.hypot(x - 32, (y - 24) * 1.3) - 16) < 4; raw[o] = ring ? 200 : rgb[0]; raw[o + 1] = ring ? 160 : rgb[1]; raw[o + 2] = ring ? 60 : rgb[2]; }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  const p = join(RUN, name); writeFileSync(p, png); return p;
}
const PHOTO_INPUT = 'input[type=file][accept="image/*"]';
// Das ERSTE Dateifeld der Maske fügt hinzu (das zweite ersetzt ein Bild). Gezählt werden die Daten-URL-Vorschauen der Maske.
const maskenBilder = (c) => c.ev(`return [...document.querySelectorAll('img')].filter(i=>/^data:image/.test(i.src||'')).length;`);
async function setFile(c, path) {
  const vorher = await maskenBilder(c);
  for (let versuch = 0; versuch < 2; versuch++) {
    const r = await c.send('Runtime.evaluate', { expression: `document.querySelector(${S(PHOTO_INPUT)})`, returnByValue: false });
    if (!r.result?.objectId) return 'KEIN-DATEIFELD';
    await c.send('DOM.setFileInputFiles', { objectId: r.result.objectId, files: [path] });
    const end = Date.now() + 15000;
    while (Date.now() < end) { if ((await maskenBilder(c)) > vorher) return 'OK'; await sleep(400); }
    await c.send('DOM.setFileInputFiles', { objectId: r.result.objectId, files: [] });
    await sleep(500);
  }
  return 'FOTO-NICHT-UEBERNOMMEN';
}

// ── Datenblick ─────────────────────────────────────────────────────────────
const PRODUCT_FIELDS = 'id, sku, brand, name, category_id, attributes, purchase_price, planned_sale_price, min_sale_price, stock_status, tax_scheme, source_type, quantity, images';
const produkte = () => dbQ(`SELECT ${PRODUCT_FIELDS} FROM products WHERE brand = 'Cartier' ORDER BY created_at`);
const modelle = () => dbQ('SELECT product_id, model_key FROM product_models ORDER BY product_id');
const hauptbild = (pid) => one(`SELECT media_id FROM media_links WHERE entity_type='product' AND entity_id = ? AND deleted_at IS NULL ORDER BY sort_order LIMIT 1`, [pid]).media_id || null;
const galerie = (pid) => dbQ(`SELECT media_id FROM media_links WHERE entity_type='product' AND entity_id = ? AND deleted_at IS NULL ORDER BY sort_order`, [pid]).map((r) => r.media_id);
const dateien = () => zahl('SELECT COUNT(*) AS n FROM media_blob_generations');
// Bilddateien auf der Platte: alles unter einem Ordner `media` im Datenbereich der E2E-App (wo immer der Datenort liegt).
const medienDateienAufPlatte = () => {
  let n = 0;
  const walk = (d, inMedia) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name), inMedia || e.name === 'media');
      else if (inMedia && /\.(jpe?g|png|webp)$/i.test(e.name)) n++;
    }
  };
  walk(APP_DATA_DIR, false);
  return n;
};

async function neuerArtikel(c, { size, weight, sale, photo, expectDuplicate }) {
  const r = [];
  r.push(await mausText(c, 'New Item'));
  if (!(await warteBis(c, q('#new-field-categoryId'), 20000))) return 'KEINE-MASKE';
  r.push(await mausAuf(c, chipIn('#new-field-categoryId', 'Branded Gold Jewelry'), 'Kategorie'));
  await sleep(500);
  // Erst alles außer Marke/Name: die Live-Duplikatprüfung startet erst mit Marke oder Name (sie würde sonst beim
  // Tippen der weiteren Felder die Maske überdecken — beim zweiten Stück desselben Modells ist sie erwartet).
  r.push(await mausAuf(c, chipIn('#new-field-attr_item_type', 'Bracelet'), 'Item type'));
  r.push(await tippeIn(c, `return document.querySelector('#new-field-attr_size input');`, size, 'Size'));
  r.push(await mausAuf(c, chipIn('#new-field-attr_karat', '18K Yellow'), 'Karat'));
  r.push(await tippeIn(c, `return document.querySelector('#new-field-attr_weight input');`, weight, 'Weight'));
  if (photo) r.push(await setFile(c, photo));
  r.push(await tippeIn(c, inputUnterLabel('SALE PRICE (BHD)'), sale, 'Sale'));
  r.push(await tippeIn(c, `return document.querySelector('#new-field-brand input');`, 'Cartier', 'Brand'));
  r.push(await tippeIn(c, `return document.querySelector('#new-field-name input');`, 'Love Bracelet', 'Name'));
  if (!(await c.ev(`return [...document.querySelectorAll('button')].some(x=>/create anyway/i.test(x.textContent||''));`))) {
    r.push(await maus(c, '[data-create-product]'));
  }
  await sleep(1200);
  if (await c.ev(`return [...document.querySelectorAll('button')].some(x=>/create anyway/i.test(x.textContent||''));`)) {
    if (!expectDuplicate) MSG.push('Duplikatwarnung bei ' + size);
    r.push(await mausAuf(c, `return [...document.querySelectorAll('button')].filter(x=>/create anyway/i.test(x.textContent||'')).pop();`, 'Create anyway'));
  }
  const zu = await warteBis(c, `!document.querySelector('#new-field-categoryId')`, 40000);
  r.push(zu ? 'OK' : 'MASKE-BLIEB-OFFEN');
  return alleOk(r);
}

// ═════════════════════════════════════════════════════════════════════════
console.log('B1 — Eingabeverlust Artikelmaske: UI-Abnahme in der isolierten E2E-App\n');
const prodMtime = (f) => (f && existsSync(f) ? statSync(f).mtimeMs : 0);
const PROD_DB_FILE = prodDataDb();
const PROD_BEFORE = { data: prodMtime(PROD_DB_FILE), appdata: prodMtime(PROD_LOCATOR) };
const notes = (pid) => one('SELECT notes FROM products WHERE id = ?', [pid]).notes ?? null;
const NOTES = `const sp=[...document.querySelectorAll('span')].find(s=>s.textContent.trim()==='NOTES'); return sp?.parentElement?.querySelector('textarea') ?? null;`;
const notesWert = (c) => c.ev(`const e=(()=>{ ${NOTES} })(); return e ? e.value : '(keine Maske)';`);
const imEdit = (c) => exists(c, '[data-save-product]');
/** Artikelseite öffnen und „Edit" mit der echten Maus. */
async function editOeffnen(c, pid, { halten = false } = {}) {
  await gehFrisch(c, '/collection/' + pid);
  if (!(await warteBis(c, `[...document.querySelectorAll('button')].some(x=>x.textContent.trim()==='Edit')`, 20000))) return 'KEIN-EDIT';
  if (halten) await c.ev('window.__e2eHoldGallerySeed = true; return 1;');
  const r = await mausText(c, 'Edit');
  if (r !== 'OK') return r;
  return (await warteBis(c, q('[data-save-product]'), 15000)) ? 'OK' : 'KEINE-MASKE';
}
/** Echte Tastatur, Zeichen für Zeichen, direkt nach dem Öffnen (kein Warten auf irgendetwas). */
async function tippeZeichen(c, findeJs, text) {
  const da = await c.ev(`document.querySelectorAll('[data-e2e-feld]').forEach(x=>x.removeAttribute('data-e2e-feld')); const e=(()=>{ ${findeJs} })(); if(!e) return false; e.setAttribute('data-e2e-feld','1'); return true;`);
  if (!da) return 'FEHLT';
  const r = await maus(c, '[data-e2e-feld]'); if (r !== 'OK') return r;
  await c.ev(`const e=document.querySelector('[data-e2e-feld]'); e.focus(); e.select && e.select(); return 1;`);
  for (const ch of text) await c.send('Input.insertText', { text: ch });
  return 'OK';
}
async function speichern(c) {
  const r = await maus(c, '[data-save-product]');
  if (r !== 'OK') return r;
  return (await warteBis(c, `!document.querySelector('[data-save-product]')`, 20000)) ? 'OK' : 'NICHT-GESPEICHERT';
}
const ALT_BUILD = process.env.B1_ALT === '1';   // Negativkontrolle mit dem alten Stand: Verlust wird ERWARTET
let c;
try {
  stopApp(); await waitGoneAndFree();
  rmSync(APP_DATA_DIR, { recursive: true, force: true }); rmSync(WV2_DIR, { recursive: true, force: true });
  mkdirSync(APP_DATA_DIR, { recursive: true }); mkdirSync(join(RUN, 'tmp'), { recursive: true });
  const FOTO = [pngFile('a.png', [240, 236, 228]), pngFile('b.png', [222, 232, 242])];
  ok(seedTool('seed-primary') === 'SEED_PRIMARY_OK', 'SETUP isolierter Server als Primary (Owner = ADMIN)');
  c = await startApp(); await waitInvoke(c); await ensureSignedIn(c);
  await c.ev('window.confirm = async () => true; return 1;');
  await gehFrisch(c, '/collection');
  const a1 = await neuerArtikel(c, { size: '16', weight: '30.12', sale: '3150', photo: FOTO[0] });
  const a2 = await neuerArtikel(c, { size: '17', weight: '31.40', sale: '3250', photo: FOTO[1], expectDuplicate: true });
  await warteAuf(() => produkte().length === 2 && produkte().every((p) => hauptbild(p.id)), 30000);
  const [p1, p2] = produkte().map((p) => p.id);
  ok(p1 && p2, `SETUP zwei Artikel mit Galeriefoto über New Item (${a1}/${a2})`);
  const galVorher = S([galerie(p1), galerie(p2)]), dateienVorher = dateien(), platteVorher = medienDateienAufPlatte();

  // R1 — deterministisch: die Eingabe trifft genau zwischen den Commit „Galerie fertig" (draftSeeded) und dessen Effekt.
  ok(await editOeffnen(c, p1, { halten: true }) === 'OK', 'R1 Maske geöffnet, Galerie-Seed angehalten (E2E-Haken)');
  ok(await exists(c, '#media-loading-notice'), 'R1 vor dem Seed: Hinweis „Images loading…" sichtbar');
  await c.ev(`const ta=(()=>{ ${NOTES} })(); const notice=document.querySelector('#media-loading-notice');
    window.__b1 = 'wartet';
    const mo=new MutationObserver(()=>{ if(document.querySelector('#media-loading-notice')) return; mo.disconnect();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(ta,'R1 zwischen Commit und Effekt');
      ta.dispatchEvent(new Event('input',{bubbles:true})); window.__b1='eingegeben'; });
    mo.observe(document.body,{childList:true,subtree:true});
    window.__e2eHoldGallerySeed = false; window.__e2eResumeGallerySeed(); return 1;`);
  await warteBis(c, `window.__b1==='eingegeben'`, 10000);
  await sleep(1500);
  const r1 = await notesWert(c);
  if (ALT_BUILD) ok(r1 === '', `R1-NEG alter Stand: die Eingabe ist verloren (Wert ${S(r1)}) — Fehler reproduziert`);
  else ok(r1 === 'R1 zwischen Commit und Effekt', `R1 die Eingabe zwischen Commit und Effekt bleibt (${S(r1)})`);
  ok(await speichern(c) === 'OK', 'R1 gespeichert');
  await sleep(800);
  if (ALT_BUILD) ok(notes(p1) === '' || notes(p1) === null, `R1-NEG alter Stand: gespeichert wird die leere Notiz (${S(notes(p1))})`);
  else ok(notes(p1) === 'R1 zwischen Commit und Effekt', `R1 in der Datenbank (${S(notes(p1))})`);

  // R2 — echte Tastatur, sofort nach dem Öffnen, Zeichen für Zeichen; dann speichern und neu öffnen.
  const T2 = 'Sofort nach dem Oeffnen getippt';
  ok(await editOeffnen(c, p2) === 'OK', 'R2 Maske geöffnet');
  ok(await tippeZeichen(c, NOTES, T2) === 'OK', 'R2 Notiz sofort mit der Tastatur getippt');
  await sleep(1500);
  const r2 = await notesWert(c);
  ok(ALT_BUILD || r2 === T2, `R2 Wert steht nach 1,5 s (${S(r2)})`);
  ok(await speichern(c) === 'OK', 'R2 gespeichert');
  await sleep(800);
  ok(ALT_BUILD || notes(p2) === T2, `R2 in der Datenbank (${S(notes(p2))})`);
  ok(await editOeffnen(c, p2) === 'OK' && (ALT_BUILD || (await notesWert(c)) === T2), 'R2 neu geöffnet: die Maske zeigt den gespeicherten Wert');
  await mausText(c, 'Cancel'); await sleep(500);

  // R3 — mehrere schnelle Änderungen direkt nach dem Öffnen (Notiz, Verkaufspreis, Mindestpreis).
  ok(await editOeffnen(c, p1) === 'OK', 'R3 Maske geöffnet');
  const r3 = [await tippeZeichen(c, NOTES, 'R3 schnell'), await tippeZeichen(c, inputUnterLabel('SALE PRICE (BHD)'), '3333'), await tippeZeichen(c, inputUnterLabel('MIN SALE PRICE (BHD)'), '3000')];
  ok(r3.every((x) => x === 'OK'), 'R3 drei Felder sofort getippt');
  ok(await speichern(c) === 'OK', 'R3 gespeichert');
  await sleep(800);
  const z3 = one('SELECT notes, planned_sale_price s, min_sale_price m FROM products WHERE id = ?', [p1]);
  ok(ALT_BUILD || (z3.notes === 'R3 schnell' && Number(z3.s) === 3333 && Number(z3.m) === 3000), `R3 alle drei Werte in der Datenbank (${S(z3)})`);

  // R4 — Abbrechen und erneut öffnen: der gespeicherte Stand, nicht der verworfene Entwurf.
  ok(await editOeffnen(c, p2) === 'OK', 'R4 Maske geöffnet');
  await tippeZeichen(c, NOTES, 'wird verworfen');
  ok(await mausText(c, 'Cancel') === 'OK', 'R4 Cancel');
  await sleep(500);
  ok(await editOeffnen(c, p2) === 'OK', 'R4 neu geöffnet');
  const r4 = await notesWert(c);
  ok(ALT_BUILD || r4 === T2, `R4 die Maske zeigt den gespeicherten Wert, nicht den verworfenen (${S(r4)})`);
  ok(notes(p2) === (ALT_BUILD ? notes(p2) : T2), 'R4 Datenbank unverändert');
  await mausText(c, 'Cancel'); await sleep(500);

  // R5 — Wechsel zwischen Artikeln während offener Maske (Zurück-Navigation): nichts vom anderen Artikel übernehmen.
  const p1Vorher = S(one('SELECT notes, planned_sale_price, updated_at FROM products WHERE id = ?', [p1]));
  // Direkt Artikel 1 → Artikel 2 (dieselbe Seiteninstanz), dann Edit an Artikel 2 und Zurück zu Artikel 1.
  await gehFrisch(c, '/collection/' + p1);
  await geh(c, '/collection/' + p2); await sleep(1400);
  ok(await warteBis(c, "[...document.querySelectorAll('button')].some(x=>x.textContent.trim()==='Edit')", 20000) && await mausText(c, 'Edit') === 'OK' && await warteBis(c, q('[data-save-product]'), 15000),
    'R5 Artikel 2 in Bearbeitung (über die Seite von Artikel 1 erreicht)');
  await tippeZeichen(c, NOTES, 'nur fuer Artikel 2');
  await c.ev('history.back(); return 1;'); await sleep(1500);
  const r5Pfad = await c.ev('return location.pathname;');
  const r5Edit = await imEdit(c);
  const r5Wert = r5Edit ? await notesWert(c) : null;
  if (ALT_BUILD) ok(r5Pfad === "/collection/" + p1 && r5Edit, `R5-NEG alter Stand: nach dem Wechsel steht die Maske noch offen über Artikel 1 (Notiz ${S(r5Wert)}, Pfad ${r5Pfad})`);
  else ok(r5Pfad === '/collection/' + p1 && !r5Edit, `R5 nach dem Wechsel: Artikel 1 in der Ansicht, keine übertragene Maske (${r5Pfad})`);
  if (r5Edit) await mausText(c, 'Cancel');
  ok(S(one('SELECT notes, planned_sale_price, updated_at FROM products WHERE id = ?', [p1])) === p1Vorher, 'R5 Artikel 1 in der Datenbank unverändert');
  ok(ALT_BUILD || notes(p2) === T2, 'R5 Artikel 2 unverändert (der Entwurf wurde nicht gespeichert)');

  // R6 — Galerie und Medien unverändert, nichts neu komprimiert, kein Altbild.
  await sleep(3000);
  ok(S([galerie(p1), galerie(p2)]) === galVorher && dateien() === dateienVorher && medienDateienAufPlatte() === platteVorher,
    `R6 Galerie-Links, Generationen und Dateien unverändert (${dateien()} / ${medienDateienAufPlatte()})`);
  ok(produkte().every((p) => p.images === '[]' || p.images === null), 'R6 keine eingebetteten Bilder in den Artikeln');
  // R7 — nach dem Abgleich bleiben die gespeicherten Werte (kein Echo überschreibt sie).
  await sleep(6000);
  ok(ALT_BUILD || (notes(p2) === T2 && notes(p1) === 'R3 schnell'), `R7 nach 6 s Abgleich unverändert (${S([notes(p1), notes(p2)])})`);
  c.close();
} catch (e) {
  FAIL++; fails.push('suite error: ' + (e && e.message ? e.message : String(e)));
  console.log('E2E ERROR:', e && e.stack ? e.stack : e);
} finally {
  stopApp(); await waitGoneAndFree();
}
ok(prodMtime(PROD_DB_FILE) === PROD_BEFORE.data && prodMtime(PROD_LOCATOR) === PROD_BEFORE.appdata,
  `ISOLATION Produktionsdatenbank und Produktions-Zeiger unverändert (Änderungszeit; ${PROD_DB_FILE || 'kein Zeiger gefunden'})`);
console.log('\nMeldungen/Dialoge:'); for (const m of MSG) console.log('   · ' + m);
console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — B1 product edit input loss UI e2e${ALT_BUILD ? ' (NEGATIVKONTROLLE alter Stand)' : ''}: ${PASS} passed, ${FAIL} failed`);
if (FAIL) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
