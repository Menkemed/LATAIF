// ════════════════════════════════════════════════════════════════════════════
// GROUP-ITEMS-UI (v0.8.115) — „Group items" bei vielen Artikeln, Primary und PC2, echte Maus/Mausrad, Fenster 1280 × 680.
// Run: node test/e2e/group-items-ui.e2e.mjs   (nach den beiden E2E-Builds wie purchase-add-variant-ui.e2e.mjs)
//   Liste scrollt bis zur letzten Zeile, Kopf bleibt stehen, Suchfeld/Knöpfe sichtbar, Auswahl bleibt; Hover-Karte im Fenster,
//   über dem Dialog, lässt Klicks durch; Vorschau scrollt; Speichern wie bisher; keine unnötigen Anfragen; PC2 ohne lokale DB.
//
// PROZESS-ISOLATION: gestartet nur über `spawnTracked`, beendet nur, was dieser Lauf gestartet hat oder was am
// EXAKTEN Test-Pfad läuft. Ports 3011/9223/9224, Datenordner com.lataif.app.e2e(.client).
// Die installierte Produktions-App, E:\LATAIF\Data und die Ports 3001/3443 werden nie berührt.
// ════════════════════════════════════════════════════════════════════════════
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, closeTestWindow, startedPids } from './_e2e-process.mjs';
import { maus, mausText, waehle, tippe } from './_e2e-mouse.mjs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e';
const CLIENT_IDENT = 'com.lataif.app.e2e.client';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'pav-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-purchvariant', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
/** v0.8.111 MEDIA STORAGE — gemessene Bildgrößen je Fall (am Ende ausgegeben). */
const MESSWERTE = [];
/** v0.8.112 — je Varianten-Picker: erschien die Hover-Karte? */
const HOVER = [];
const SEED = join(process.cwd(), 'src-tauri', 'target', 'debug', 'examples', 'e2e_scope_seed.exe');
const CLIENT_HOME = join(RUN, 'client-home');
const CLIENT_APPDATA = join(CLIENT_HOME, 'Roaming');
const CLIENT_DATA_DIR = join(CLIENT_APPDATA, CLIENT_IDENT);

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  x ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const aufraeumen = () => { killStarted(); killTestImage('lataif.exe'); killTestImage('lataif-e2e-client.exe'); };
const WACHHUND = setTimeout(() => { console.log('  x ABBRUCH: Zeitgrenze erreicht — der Lauf steht.'); aufraeumen(); process.exit(1); }, 30 * 60 * 1000);

const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const clientEnv = () => ({
  ...process.env, APPDATA: CLIENT_APPDATA, LOCALAPPDATA: join(CLIENT_HOME, 'Local'),
  TEMP: join(CLIENT_HOME, 'tmp'), TMP: join(CLIENT_HOME, 'tmp'), LATAIF_E2E_SYNC_PORT: String(PORT),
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
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    });
  }
  async send(method, params = {}) { await this.ready; const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch { /* zu */ } }
}
async function attachOnly(cdpPort, budget = 60000) {
  // Robust gegen eine gerade neu ladende Seite: Ziel neu suchen und erneut verbinden, bis die Zeit um ist.
  const end = Date.now() + budget; let letzter = '';
  while (Date.now() < end) {
    let page = null;
    try { const l = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); page = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl); letzter = JSON.stringify(l.map((t) => t.type + ' ' + t.url)); } catch (e) { letzter = 'kein CDP: ' + e.message; }
    if (page) {
      try { const c = new CDP(page.webSocketDebuggerUrl); await c.send('Runtime.enable'); return c; } catch (e) { letzter = 'Verbindung: ' + (e?.message || e?.type || e); }
    }
    await sleep(1000);
  }
  throw new Error('no CDP page on ' + cdpPort + ' ' + letzter);
}
async function attach(cdpPort, exe, env) { spawnTracked(exe, [], { env, stdio: 'ignore', detached: true }).unref(); return attachOnly(cdpPort, 120000); }
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=[...document.querySelectorAll(${S(sel)})].pop(); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const klick = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO:'+${S(sel)}; if (e.disabled) return 'DISABLED:'+${S(sel)}; e.click(); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].filter(x=>x.textContent.trim()===${S(t)}).pop(); if(!b) return 'NO:'+${S(t)}; if (b.disabled) return 'DISABLED'; b.click(); return 'OK';`);
async function waitFor(c, sel, t = 45000) {
  const end = Date.now() + t;
  while (Date.now() < end) { if (await exists(c, sel)) return true; await sleep(300); }
  let seen = '(nichts)'; try { seen = String(await c.ev('return document.body.innerText.slice(0,300);')).replace(/\s+/g, ' '); } catch { /* egal */ }
  throw new Error(`waitFor ${sel} — Bildschirm sagt: ${seen}`);
}
async function warteBis(c, ausdruck, t = 30000) { const end = Date.now() + t; while (Date.now() < end) { if (await c.ev(`return !!(${ausdruck});`)) return true; await sleep(350); } return false; }
async function warteAuf(pruefe, t = 30000) { const end = Date.now() + t; while (Date.now() < end) { if (pruefe()) return true; await sleep(400); } return pruefe(); }
async function waitInvoke(c) { const end = Date.now() + 60000; while (Date.now() < end) { if (await c.ev('return !!(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);')) return; await sleep(400); } throw new Error('no invoke'); }
const SHELL = 'a[href="/settings"]';
const geh = (c, route) => c.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`);
async function gehFrisch(c, route) { await geh(c, '/tasks'); await sleep(700); await geh(c, route); await sleep(1500); }
const spuelen = (p) => p.ev('return await window.__TAURI_INTERNALS__.invoke("flush_database_now").catch((e)=>String(e));');
const q = (sel) => `document.querySelector(${S(sel)})`;
const alleOk = (r) => (r.every((x) => x === 'OK') ? 'OK' : r.join(' | '));
const text = (c, sel) => c.ev(`return (document.querySelector(${S(sel)})?.textContent || '').replace(/\\s+/g, ' ').trim();`);

const HAKEN = `
  if (!window.__pvHaken) {
    window.__pvHaken = true; window.__cmds = []; window.__alerts = []; window.__dbHits = [];
    window.alert = (m) => { window.__alerts.push(String(m)); };
    window.confirm = () => true;
    const merke = (t) => window.__dbHits.push(String(t).slice(0, 200));
    const oe = console.error; console.error = (...a) => { const t = a.map((x) => (x && x.message) ? x.message : String(x)).join(' '); if (/Database not initialized/.test(t)) merke(t); oe(...a); };
    const of = window.fetch;
    window.fetch = async (...a) => {
      let url = ''; try { url = String(a[0] && a[0].url ? a[0].url : a[0]); } catch (e) { url = ''; }
      try { const ob = JSON.parse((a[1] && a[1].body) || '{}'); if (ob && ob.op && window.__ops) window.__ops.push(ob.op); } catch (e) { /* kein JSON */ }
      if (/\\/api\\/command$/.test(url)) { try { const b = JSON.parse((a[1] && a[1].body) || '{}'); window.__cmds.push({ op: b.op }); } catch (e) { /* egal */ } }
      return of(...a);
    };
  }
`;
async function hakenLegen(c) {
  await c.send('Page.enable', {});
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: HAKEN });
  await c.ev(HAKEN + ' return 1;');
}
const befehle = (c) => c.ev('return JSON.stringify(window.__cmds || []);').then((s) => JSON.parse(s || '[]'));

// ══════════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════════
// Stammdaten: ein Lieferant, zwei Ausgangsartikel ohne Modell (Branded Gold Jewelry, Eigenware).
const CAT = 'cat-branded-gold-jewelry';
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
function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch_id = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
    const now = '2026-11-20T08:00:00.000Z';
    insert(db, 'suppliers', { id: 'pv-sup', branch_id, name: 'PV Gold Dealer', active: 1, created_at: now, updated_at: now });
    const art = (id, sku, karat, size, name = 'Love Bracelet') => insert(db, 'products', {
      id, branch_id, category_id: CAT, brand: 'Cartier', name, sku, condition: 'New', scope_of_delivery: '["Box"]',
      purchase_price: 2500, purchase_currency: 'BHD', planned_sale_price: 3300, stock_status: 'in_stock', tax_scheme: 'MARGIN', days_in_stock: 0,
      quantity: 1, images: '[]', attributes: JSON.stringify({ item_type: 'Bracelet', karat, size, model_number: 'B6067417' }), source_type: 'OWN',
      created_at: now, updated_at: now });
    art('pv-a', 'CAR-PV-A', '18K Yellow', '17');
    art('pv-c', 'CAR-PV-C', '18K Rose', '19', 'Juste un Clou');
    for (let i = 1; i <= 40; i++) { const n = String(i).padStart(2, '0'); insert(db, 'products', {
      id: 'gi-' + n, branch_id, category_id: CAT, brand: 'Van Cleef & Arpels', name: 'Alhambra Bracelet', sku: 'VCA-GI-' + n, condition: 'New', scope_of_delivery: '["Box"]',
      purchase_price: 2000 + i, purchase_currency: 'BHD', planned_sale_price: 3000 + i, stock_status: 'in_stock', tax_scheme: 'MARGIN', days_in_stock: 0,
      quantity: 1, images: '[]', attributes: JSON.stringify({ item_type: 'Bracelet', karat: '18K Yellow', size: String(15 + (i % 4)), weight: 10 + i / 10, description: 'Stone ' + n }), source_type: 'OWN',
      created_at: now, updated_at: now }); }
  } finally { try { db.close(); } catch { /* zu */ } }
}
const zaehle = (t) => dbQ(BIZ_DB, `SELECT COUNT(*) AS n FROM ${t}`)[0]?.n;
const modelOf = (id) => dbQ(BIZ_DB, 'SELECT model_key AS k FROM product_models WHERE product_id = ?', [id])[0]?.k ?? null;
const neueArtikel = () => dbQ(BIZ_DB, "SELECT id, sku, attributes, tax_scheme, planned_sale_price, purchase_price FROM products WHERE id NOT IN ('pv-a', 'pv-c') AND id NOT LIKE 'bulk-%' ORDER BY created_at, rowid");
const setByLabelPrefix = (c, prefix, v) => c.ev(
  `const l=[...document.querySelectorAll('label')].filter(x=>x.textContent.trim().startsWith(${S(prefix)})).pop();`
  + `if(!l) return 'NO-LABEL:'+${S(prefix)}; const e=l.parentElement.querySelector('input,textarea'); if(!e) return 'NO-INPUT';`
  + `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, ${S(v)});`
  + `e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const setNth = (c, sel, nr, v) => c.ev(
  `const e=document.querySelectorAll(${S(sel)})[${nr}]; if(!e) return 'NO:'+${S(sel)}+'#'+${nr};`
  + `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
async function ssPick(c, placeholder, optionId) {
  const a = await c.ev(`const l=[...document.querySelectorAll('[data-ss-trigger=${S(placeholder)}]')]; const e=l[l.length-1]; if(!e) return 'NO'; e.click(); return 'OK';`);
  if (a !== 'OK') return 'KEIN-AUSLOESER:' + placeholder;
  if (!(await warteBis(c, `document.querySelector('[data-ss-option=${S(optionId)}]')`, 10000))) return 'KEIN-EINTRAG:' + optionId;
  const r = await maus(c, `[data-ss-option=${S(optionId)}]`);
  await sleep(300);
  return r;
}
// Echtes Foto (übernommen aus r5e-order-purchase-parity): ein kleines PNG, über das Dateifeld gewählt.
// v0.8.111 MEDIA STORAGE — mit `gross` ein großes, verrauschtes Foto (1600×1200, wie eine Kamera), damit die Größenklasse wirklich greifen muss.
function writePhoto(file, farbe, gross = false) {
  const w = gross ? 1600 : 96, h = gross ? 1200 : 64;
  let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed & 0xff; };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      if (gross) { raw[o] = ((x >> 2) + rnd()) & 0xff; raw[o + 1] = ((y >> 2) + rnd()) & 0xff; raw[o + 2] = (farbe + rnd()) & 0xff; }
      else { raw[o] = (x * 5) & 0xff; raw[o + 1] = (y * 7) & 0xff; raw[o + 2] = farbe; }
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0;
  });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]));
}

async function fotoWaehlen(c, file) {
  await c.send('DOM.enable', {});
  const { root } = await c.send('DOM.getDocument', { depth: -1 });
  // Seit f1ae493e (v0.8.87) trägt ImageUpload ein zweites, verstecktes Feld zum ERSETZEN eines Platzes (ohne `multiple`,
  // es steht zuletzt): ein Foto dort ohne gewählten Platz wird verworfen. Hinzufügen geht über das Feld mit `multiple`.
  const hinzu = await c.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'input[type="file"][accept="image/*"][multiple]' });
  const { nodeIds } = hinzu.nodeIds?.length ? hinzu : await c.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'input[type="file"][accept="image/*"]' });
  if (!nodeIds || nodeIds.length === 0) return 'KEIN-FELD';
  await c.send('DOM.setFileInputFiles', { files: [file], nodeId: nodeIds[nodeIds.length - 1] });
  return 'OK';
}

const PHOTO = join(RUN, 'pv-photo.png');
const PHOTO_GROSS = join(RUN, 'pv-photo-gross.png');
const JPEGS = "[...document.querySelectorAll('img')].filter(i=>/^data:image\\/jpeg/.test(i.src)).length";
const c2price = (c) => c.ev(`const l=[...document.querySelectorAll('[data-purchase-edit-add-price]')]; const e=l[l.length-1]; if(!e) return 'KEIN-PREISFELD'; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'2500'); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
// Collections-Maske (übernommen aus article-variants-ui): Element per JS finden, mit der echten Maus/Tastatur bedienen.
async function mausAuf(c, findeJs, name) {
  const da = await c.ev(`document.querySelectorAll('[data-e2e-ziel]').forEach(x=>x.removeAttribute('data-e2e-ziel')); const e=(()=>{ ${findeJs} })(); if(!e) return false; e.setAttribute('data-e2e-ziel','1'); return true;`);
  if (!da) return 'FEHLT:' + name;
  return maus(c, '[data-e2e-ziel]');
}
const chipIn = (box, text) => `const b=document.querySelector(${S(box)}); return b ? [...b.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(text)}) : null;`;
async function tippeIn(c, findeJs, wert, name) {
  const da = await c.ev(`document.querySelectorAll('[data-e2e-feld]').forEach(x=>x.removeAttribute('data-e2e-feld')); const e=(()=>{ ${findeJs} })(); if(!e) return false; e.setAttribute('data-e2e-feld','1'); return true;`);
  if (!da) return 'FEHLT:' + name;
  return tippe(c, '[data-e2e-feld]', wert);
}
const maskenBilder = (c) => c.ev(`return [...document.querySelectorAll('img')].filter(i=>/^data:image/.test(i.src||'')).length;`);
async function setFile(c, path) {
  const vorher = await maskenBilder(c);
  for (let versuch = 0; versuch < 2; versuch++) {
    const r = await c.send('Runtime.evaluate', { expression: `document.querySelector('input[type=file][accept="image/*"]')`, returnByValue: false });
    if (!r.result?.objectId) return 'KEIN-DATEIFELD';
    await c.send('DOM.setFileInputFiles', { objectId: r.result.objectId, files: [path] });
    const end = Date.now() + 15000;
    while (Date.now() < end) { if ((await maskenBilder(c)) > vorher) return 'OK'; await sleep(400); }
    await c.send('DOM.setFileInputFiles', { objectId: r.result.objectId, files: [] });
    await sleep(500);
  }
  return 'FOTO-NICHT-UEBERNOMMEN';
}
/** Purchase → „Variant of existing" → Ausgangsartikel → Maske: Karat & Color, Größe, Gewicht, Verkaufspreis, Steuerart. */
async function varianteImEinkauf(c, idx, anchorId, { karat, size, weight, sale, tax, price }) {
  const r = [];
  r.push(await waehle(c, `[data-line-source="${idx}"]`, 'variant'));
  r.push((await warteBis(c, q('[data-variant-picker]'), 10000)) ? 'OK' : 'KEIN-PICKER');
  // v0.8.112 — Hover-Karte: Liste öffnen, mit der echten Maus über den Eintrag fahren, die Karte (Foto/Preise/Attribute) erscheint.
  r.push(await c.ev(`const l=[...document.querySelectorAll('[data-ss-trigger="Search collection..."]')]; const e=l[l.length-1]; if(!e) return 'KEIN-AUSLOESER'; e.click(); return 'OK';`));
  r.push((await warteBis(c, `document.querySelector('[data-ss-option=${S(anchorId)}]')`, 10000)) ? 'OK' : 'KEIN-EINTRAG');
  const punkt = await c.ev(`const e=document.querySelector('[data-ss-option=${S(anchorId)}]'); e.scrollIntoView({block:'nearest'}); const b=e.getBoundingClientRect(); return {x:b.x+b.width/2,y:b.y+b.height/2};`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: punkt.x, y: punkt.y });
  const karte = await warteBis(c, q('[data-hover-cost]'), 8000);
  HOVER.push(karte);
  r.push(karte ? 'OK' : 'KEINE-HOVER-KARTE');
  r.push(await maus(c, `[data-ss-option=${S(anchorId)}]`));
  await sleep(300);
  r.push((await warteBis(c, q('[data-variant-hint]'), 10000)) ? 'OK' : 'KEINE-MASKE');
  const vorbelegt = await c.ev(`return JSON.stringify({ brand: [...document.querySelectorAll('label')].find(l=>l.textContent.trim().startsWith('BRAND'))?.parentElement.querySelector('input')?.value,
    karat: (document.querySelector('[data-variant-karat-confirm] b')?.textContent || ''), tax: [...document.querySelectorAll('[data-variant-tax]')].some(b=>getComputedStyle(b).color==='rgb(15, 15, 16)') });`);
  if (karat) r.push(await mausText(c, karat));
  r.push(await setByLabelPrefix(c, 'SIZE', size));
  r.push(await setByLabelPrefix(c, 'WEIGHT', weight));
  r.push(await setByLabelPrefix(c, 'SALE PRICE', sale));
  r.push(await maus(c, `[data-variant-tax="${tax}"]`));
  r.push(await maus(c, '[data-variant-karat-confirm] input'));
  await sleep(300);
  r.push(await mausText(c, 'Use this Item'));
  const trotzdem = "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Create anyway')";
  if (await warteBis(c, trotzdem, 2000)) r.push(await mausText(c, 'Create anyway'));
  r.push((await warteBis(c, q(`[data-line-variant="${idx}"]`), 10000)) ? 'OK' : 'KEINE-VARIANTENZEILE');
  r.push(await setNth(c, 'input[type="number"][min="0"][step="0.001"]', idx, String(price)));
  return { r: alleOk(r), vorbelegt: JSON.parse(vorbelegt) };
}
async function speichern(c) {
  const vor = zaehle('purchases');
  const r = await maus(c, '[data-purchase-save]');
  await spuelen(primary).catch(() => null);
  const gut = await warteAuf(() => zaehle('purchases') === vor + 1, 30000);
  if (!gut) console.log('      Fehler: ' + await c.ev("return (document.body.innerText.match(/Line \\d[^\\n]*|could not[^\\n]*|choose[^\\n]*/i)||[''])[0];"));
  return r === 'OK' && gut ? 'OK' : r + (gut ? '' : ' | NICHT-GESPEICHERT');
}
let primary = null, client = null;
try {
  assertE2eClientBinary(CLIENT_APP);
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  for (const d of [RUN, CLIENT_APPDATA, join(CLIENT_HOME, 'Local'), join(CLIENT_HOME, 'tmp'), join(RUN, 'tmp')]) mkdirSync(d, { recursive: true });
  if (existsSync(APP_DATA_DIR)) rmSync(APP_DATA_DIR, { recursive: true, force: true });
  console.log(e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() }));

  // ── Einrichten ───────────────────────────────────────────────────────────
  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, '[data-first-run-gate], input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(primary, '[data-first-run-new]')) { await klick(primary, '[data-first-run-new]'); await sleep(1500); }
  await waitFor(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"], input[type="email"]', 60000);
  if (await exists(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'PV Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'PV Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'PV Admin');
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
  await hakenLegen(primary);
  await primary.ev('return await window.__TAURI_INTERNALS__.invoke("sync_server_start", {}).catch((e)=>String(e));').catch(() => null);
  {
    const end = Date.now() + 60000; let oben = false;
    while (Date.now() < end) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) { oben = true; break; } } catch { /* noch nicht */ } await sleep(500); }
    ok(oben, 'SETUP der Primary antwortet auf dem Netz');
  }
  client = await attach(CLIENT_CDP, CLIENT_APP, clientEnv());
  await waitInvoke(client);
  await client.ev('localStorage.clear(); return 1;');
  await client.ev('location.reload(); return 1;'); await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP);
  await waitFor(client, '[data-first-run-gate]', 90000);
  await klick(client, '[data-first-run-connect]');
  await waitFor(client, '[data-first-run-server]', 20000);
  await setVal(client, '[data-first-run-server]', `127.0.0.1:${PORT}`);
  await klick(client, '[data-first-run-connect-go]');
  await sleep(3500);
  client.close(); client = await attachOnly(CLIENT_CDP);
  await waitFor(client, 'input[type="password"]', 60000);
  await setVal(client, 'input[type="email"]', OWNER_EMAIL);
  await setVal(client, 'input[type="password"]', OWNER_PW);
  await klick(client, '[data-client-signin]');
  await waitFor(client, SHELL, 90000);
  await hakenLegen(client);
  ok(!existsSync(join(CLIENT_DATA_DIR, 'lataif.db')), 'SETUP PC2 ohne Geschäftsdatenbank, angemeldet');

  ok(zaehle('products') >= 42 && zaehle('product_models') === 0, 'SETUP 42 Artikel ohne Modell, kein Modell');
  const vorher = { ledger: zaehle('ledger_entries') };
  // ── GI Group items bei vielen Artikeln (Primary und PC2), kleine Bildschirmgröße 1280 × 680 ──
  const listeInfo = (c) => c.ev(`const l=document.querySelector('[data-group-list]'); if(!l) return null; const r=l.getBoundingClientRect(); const th=l.querySelector('th'); const tr=th?th.getBoundingClientRect():null;
    return { sh:l.scrollHeight, ch:l.clientHeight, st:l.scrollTop, top:r.top, bottom:r.bottom, cx:r.left+r.width/2, cy:r.top+r.height/2, thTop: tr?tr.top:null };`);
  const sichtbarOben = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return false; const r=e.getBoundingClientRect(); if(r.bottom>innerHeight||r.top<0||!r.width) return false; const t=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2); return !!t&&(t===e||e.contains(t));`);
  const rad = async (c, x, y, dy) => { await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }); await sleep(450); };
  const angehakt = (c, ids) => c.ev(`return ${S(ids)}.filter(id=>document.querySelector('[data-group-check="'+id+'"]')?.checked).length;`);
  const ids = (von, bis) => Array.from({ length: bis - von + 1 }, (_, i) => 'gi-' + String(von + i).padStart(2, '0'));
  const vorherArtikel = S(dbQ(BIZ_DB, "SELECT id, sku, name, purchase_price, planned_sale_price, stock_status, images, attributes FROM products WHERE id LIKE 'gi-%' ORDER BY id"));
  for (const [c, wer, auswahl, sollModelle] of [[primary, 'PRIMARY', ids(1, 30), 30], [client, 'PC2', ids(31, 40), 40]]) {
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 680, deviceScaleFactor: 1, mobile: false });
    await gehFrisch(c, '/collection');
    await warteBis(c, q('[data-open-group-items]'), 45000);
    const r = [await maus(c, '[data-open-group-items]')];
    r.push((await warteBis(c, `document.querySelectorAll('[data-group-row]').length >= 40`, 20000)) ? 'OK' : 'ZU-WENIG-ZEILEN');
    const l0 = await listeInfo(c);
    ok(l0 && l0.sh > l0.ch + 200 && l0.bottom <= 680, `GI ${wer} die Liste hat eine eigene Scrollfläche im Fenster (${S(l0)})`);
    // Auswahl per echter Maus
    for (const id of auswahl) r.push(await maus(c, `[data-group-check="${id}"]`));
    // zurück nach oben, dann mit dem Mausrad bis ganz nach unten
    for (let i = 0; i < 12; i++) await rad(c, l0.cx, l0.cy, -1200);
    for (let i = 0; i < 12; i++) await rad(c, l0.cx, l0.cy, 1200);
    const l1 = await listeInfo(c);
    const letzte = await c.ev(`const rows=[...document.querySelectorAll('[data-group-row]')]; const e=rows[rows.length-1]; const l=document.querySelector('[data-group-list]').getBoundingClientRect(); const b=e.getBoundingClientRect(); return b.top>=l.top-1 && b.bottom<=l.bottom+1;`);
    ok(l1.st + l1.ch >= l1.sh - 2 && letzte, `GI ${wer} Mausrad scrollt bis zur letzten Zeile (${S({ st: l1.st, ch: l1.ch, sh: l1.sh, letzte })})`);
    ok(l1.thTop !== null && Math.abs(l1.thTop - l1.top) <= 3, `GI ${wer} Spaltenüberschriften bleiben beim Scrollen oben stehen (${l1.thTop} / ${l1.top})`);
    ok(await sichtbarOben(c, '[data-group-preview]') && await sichtbarOben(c, '[data-group-search]'), `GI ${wer} Suchfeld und Preview-Knopf bleiben sichtbar und bedienbar`);
    ok((await angehakt(c, auswahl)) === auswahl.length && new RegExp('^' + auswahl.length + ' selected').test(await c.ev(`return [...document.querySelectorAll('[data-group-items-modal] span')].map(s=>s.textContent.trim()).find(t=>/ selected/.test(t))||'';`)),
      `GI ${wer} die Auswahl bleibt beim Scrollen erhalten (${auswahl.length} angehakt)`);
    // Hover-Karte: an einer Zeile unten in der Liste — die Karte bleibt im Fenster, fängt keine Klicks ab
    await c.ev('window.__ops = []; return 1;');
    const schreibVor = (await befehle(c)).filter((x) => !/\.get$|^page\.|^store\./.test(x.op || '')).length;
    const ziel = await c.ev(`const l=document.querySelector('[data-group-list]').getBoundingClientRect(); const e=[...document.querySelectorAll('[data-group-row] [data-product-title-hover]')].filter(x=>{const b=x.getBoundingClientRect(); return b.bottom<l.bottom-4 && b.top>l.top+30;}).pop(); if(!e) return null; const b=e.getBoundingClientRect(); return {x:b.left+Math.min(16,b.width/2), y:b.top+b.height/2, id:e.getAttribute('data-product-title-hover')};`);
    if (ziel) await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ziel.x, y: ziel.y });
    const karte = ziel && await warteBis(c, q('[data-product-title-hover-card] [data-hover-cost]'), 10000);
    await sleep(900);
    const k = JSON.parse(await c.ev(`const k=document.querySelector('[data-product-title-hover-card]'); if(!k) return '{}'; const r=k.getBoundingClientRect();
      return JSON.stringify({ imFenster: r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight, klickDurch: getComputedStyle(k).pointerEvents==='none', ueberModal: Number(getComputedStyle(k).zIndex)>9999, text: k.innerText.replace(/\\s+/g,' ').slice(0,120) });`) || '{}');
    // während die Karte offen ist: ein weiteres Häkchen setzen und wieder entfernen (echte Maus)
    // ein schon gewähltes Stück abwählen und wieder wählen (Auswahl danach unverändert)
    const frei = auswahl[auswahl.length - 1];
    const tipp1 = await maus(c, `[data-group-check="${frei}"]`); const an = await c.ev(`return !document.querySelector('[data-group-check="${frei}"]')?.checked;`);
    const tipp2 = await maus(c, `[data-group-check="${frei}"]`); const aus = await c.ev(`return !!document.querySelector('[data-group-check="${frei}"]')?.checked;`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 3, y: 3 });
    const weg = await warteBis(c, `!document.querySelector('[data-product-title-hover-card]')`, 3000);
    ok(karte && k.imFenster && k.klickDurch && k.ueberModal && weg, `GI ${wer} Hover-Karte am Namen: über dem Dialog, nicht abgeschnitten, beim Wegfahren weg (${S({ ziel: ziel?.id, karte, ...k, weg })})`);
    ok(tipp1 === 'OK' && an && tipp2 === 'OK' && aus, `GI ${wer} Hover behindert keine Eingabe: Häkchen setzen/entfernen geht (${tipp1}/${an}/${tipp2}/${aus})`);
    const ops = JSON.parse(await c.ev('return JSON.stringify(window.__ops || []);'));
    const schreibNach = (await befehle(c)).filter((x) => !/\.get$|^page\.|^store\./.test(x.op || '')).length;
    ok(ops.every((o) => o === 'product.lots.get') && ops.length <= 2 && schreibNach === schreibVor, `GI ${wer} keine unnötigen Anfragen beim Hover und Scrollen (${S(ops)}, Aufträge +${schreibNach - schreibVor})`);
    // Vorschau: eigene Scrollfläche, Speichern sichtbar
    r.push(await maus(c, '[data-group-preview]'));
    r.push((await warteBis(c, q('[data-group-save]'), 10000)) ? 'OK' : 'KEINE-VORSCHAU');
    const v = await listeInfo(c);
    if (auswahl.length >= 20) ok(v && v.sh > v.ch + 50, `GI ${wer} Vorschautabelle scrollt (${S(v)})`);
    if (v) { for (let i = 0; i < 10; i++) await rad(c, v.cx, v.cy, 1200); }
    const v2 = await listeInfo(c);
    ok(v2 && v2.st + v2.ch >= v2.sh - 2 && await sichtbarOben(c, '[data-group-save]'), `GI ${wer} Vorschau bis zur letzten Zeile, „Save model" sichtbar (${S(v2)})`);
    r.push(await maus(c, '[data-group-save]'));
    const gespeichert = await warteAuf(() => dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM product_models WHERE product_id LIKE 'gi-%'")[0]?.n === sollModelle, 30000);
    ok(alleOk(r) === 'OK' && gespeichert, `GI ${wer} Gruppieren und Speichern wie bisher (${alleOk(r)}; Zuordnungen ${dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM product_models WHERE product_id LIKE 'gi-%'")[0]?.n})`);
    await c.send('Emulation.clearDeviceMetricsOverride', {});
  }
  ok(S(dbQ(BIZ_DB, "SELECT id, sku, name, purchase_price, planned_sale_price, stock_status, images, attributes FROM products WHERE id LIKE 'gi-%' ORDER BY id")) === vorherArtikel,
    'GI keine Artikelzeile geändert (nur die Zuordnung)');
  ok(dbQ(BIZ_DB, "SELECT COUNT(DISTINCT model_key) AS n FROM product_models WHERE product_id LIKE 'gi-%'")[0]?.n === 2, 'GI zwei Modelle (Primary 30, PC2 10)');
  ok((await client.ev('return window.__dbHits.length;')) === 0, 'GI PC2 greift auf keine lokale Datenbank zu');
  const alerts = [...JSON.parse(await primary.ev('return JSON.stringify(window.__alerts);')), ...JSON.parse(await client.ev('return JSON.stringify(window.__alerts);'))];
  ok(alerts.length === 0, `GI keine Browser-Meldung (${S(alerts)})`);
} catch (e) {
  FAIL++; fails.push('harness: ' + (e?.message ?? e)); console.error(e);
} finally {
  clearTimeout(WACHHUND);
  try { primary?.close(); client?.close(); } catch { /* zu */ }
  aufraeumen();
  await waitTestImageGone('lataif.exe').catch(() => null); await waitTestImageGone('lataif-e2e-client.exe').catch(() => null);
  try { rmSync(RUN, { recursive: true, force: true }); } catch { /* bleibt */ }

  console.log(`\nGROUP-ITEMS UI: ${PASS} passed, ${FAIL} failed`);

  if (FAIL > 0) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
}
