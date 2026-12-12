// ════════════════════════════════════════════════════════════════════════════
// AI-OPT-UI (Phase 1, 1a–1d + 2) — echte App, Primary + PC2 (optional der alte PC2 v0.8.101 über LATAIF_E2E_CLIENT_EXE).
// Run: node test/e2e/ai-opt-ui.e2e.mjs   (nach den beiden E2E-Builds wie purchase-add-variant-ui.e2e.mjs)
// KEIN echter KI-Aufruf: api.openai.com ist im Fenster gestubbt, der Rust-Weg geht an eine lokale Attrappe
// (LATAIF_E2E_AI_UPSTREAM); der Schlüssel ist ein Platzhalter.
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
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync, openSync, closeSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
// AI-OPT Phase 2 — der Bestand liegt gemischt vor: gerade Nummern als Float16-BLOB, ungerade als JSON-Text.
import { encodeEmbedding, isF16Blob, decodeEmbedding } from '../../src/core/ai/embedding-codec.ts';
// PERFORMANCE C1 — Belegaufträge der Wartung, die die Bereinigung nie löschen darf.
import { protectedIngestRequestIds } from '../../src/core/media/ingest-job-retention.ts';

const IDENT = 'com.lataif.app.e2e';
const CLIENT_IDENT = 'com.lataif.app.e2e.client';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
// LATAIF_E2E_CLIENT_EXE: ein anderer PC2-Client (z. B. der alte v0.8.101 aus dem Probe-Checkout) gegen den neuen Primary.
const CLIENT_APP = process.env.LATAIF_E2E_CLIENT_EXE || join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'pav-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-aiopt', 'run-' + Date.now());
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

const MOCK_PORT = 3047;
const mockReq = [];
let mockServer = null;
// Attrappe der KI für den Rust-Weg (PC2/Handy-Identify): antwortet wie die Chat-API, mit Token-Angaben. Nie OpenAI.
async function startMock() {
  const http = await import('node:http');
  mockServer = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      mockReq.push({ url: req.url, bytes: b.length });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ brand: 'Rolex', name: 'Submariner Date', condition: 'Pre-Owned', attributes: {} }) } }], usage: { prompt_tokens: 4100, completion_tokens: 350 } }));
    });
  });
  await new Promise((r) => mockServer.listen(MOCK_PORT, '127.0.0.1', r));
}
// Platzhalter, damit „KI eingerichtet" gilt — kein OpenAI-Schlüssel; jede Anfrage geht an Stub oder Attrappe.
function writeFakeKey() {
  const SEED_OBF = Buffer.from('lataif-2026-key-obf');
  const plain = Buffer.from('sk-e2e-placeholder-not-a-real-key');
  const obf = Buffer.from(plain.map((x, i) => x ^ SEED_OBF[i % SEED_OBF.length]));
  writeFileSync(join(APP_DATA_DIR, 'openai.key'), obf.toString('base64'));
}
const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp'), LATAIF_E2E_AI_UPSTREAM: 'http://127.0.0.1:' + MOCK_PORT + '/v1/chat/completions' });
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
  const end = Date.now() + budget; let page = null;
  while (Date.now() < end) {
    try { const l = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); page = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl); if (page) break; } catch { /* noch nicht */ }
    await sleep(500);
  }
  if (!page) throw new Error('no CDP page on ' + cdpPort);
  const c = new CDP(page.webSocketDebuggerUrl); await c.send('Runtime.enable'); return c;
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
const SPUELEN_MS = [];
const spuelen = async (p) => { const t0 = performance.now(); const r = await p.ev('return await window.__TAURI_INTERNALS__.invoke("flush_database_now").catch((e)=>String(e));'); SPUELEN_MS.push(performance.now() - t0); return r; };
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
      if (url.indexOf('https://api.openai.com/') === 0) {
        window.__ai = window.__ai || [];
        const body = JSON.parse((a[1] && a[1].body) || '{}');
        const path = url.slice('https://api.openai.com'.length);
        const h = (t) => { let x = 2166136261; for (let i = 0; i < t.length; i++) { x ^= t.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; } return x; };
        const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (path === '/v1/embeddings') {
          window.__ai.push({ path, art: 'embedding' });
          let s = h(String(body.input)); const v = [];
          for (let i = 0; i < 1536; i++) { s = (Math.imul(s, 1103515245) + 12345) >>> 0; v.push((s / 4294967296) - 0.5); }
          return json({ data: [{ embedding: v }], usage: { prompt_tokens: 90, total_tokens: 90 } });
        }
        const sys = JSON.stringify(body.messages || []);
        if (sys.indexOf('duplicate-detection assistant') >= 0) {
          window.__ai.push({ path, art: 'paarvergleich' });
          return json({ choices: [{ message: { content: JSON.stringify({ isMatch: true, confidence: 'high', reason: 'stub: same photo' }) } }], usage: { prompt_tokens: 1500, completion_tokens: 30 } });
        }
        if (sys.indexOf('visual duplicate detection') >= 0) {
          window.__ai.push({ path, art: 'beschreibung' });
          if (window.__kiVerzoegerung) await new Promise((r) => setTimeout(r, window.__kiVerzoegerung));
          return json({ choices: [{ message: { content: window.__gleicheBeschreibung ? 'Stub description GLEICH' : 'Stub description ' + h(sys) } }], usage: { prompt_tokens: 800, completion_tokens: 120 } });
        }
        window.__ai.push({ path, art: 'andere' });
        return json({ choices: [{ message: { content: '{}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      }
      const antwort = await of(...a);
      try {
        const ob = JSON.parse((a[1] && a[1].body) || '{}');
        if (ob && ob.op === 'store.products.get' && window.__resp) { const t = await antwort.clone().text(); window.__resp.push({ op: ob.op, bytes: t.length, vektor: t.indexOf('"imageEmbedding"') >= 0 }); }
      } catch (e) { /* egal */ }
      return antwort;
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
    const vek = (seed) => { let s = seed >>> 0; const v = []; for (let i = 0; i < 1536; i++) { s = (Math.imul(s, 1103515245) + 12345) >>> 0; v.push((s / 4294967296) - 0.5); } const n = Math.sqrt(v.reduce((a, y) => a + y * y, 0)); return v.map((y) => +(y / n).toFixed(6)); };
    for (let i = 1; i <= 20; i++) {
      const n = String(i).padStart(2, '0');
      const saat = i <= 2 ? 100 : i <= 4 ? 200 : i <= 6 ? 300 : 1000 + i * 7;
      insert(db, 'products', { id: 'ai-' + n, branch_id, category_id: CAT, brand: 'Chopard', name: 'Happy ' + i, sku: 'CHO-AI-' + n, condition: 'New', scope_of_delivery: '["Box"]',
        purchase_price: 1000 + i, purchase_currency: 'BHD', planned_sale_price: 1500 + i, stock_status: 'in_stock', tax_scheme: 'MARGIN', days_in_stock: 0, quantity: 1, images: '[]',
        attributes: JSON.stringify({ item_type: 'Bracelet', karat: '18K Yellow', ...(i === 5 ? { serial_number: 'S-5' } : i === 6 ? { serial_number: 'S-6' } : {}) }),
        image_description: 'seed ' + saat, image_embedding: i % 2 === 0 ? encodeEmbedding(vek(saat)) : JSON.stringify(vek(saat)), source_type: 'OWN', created_at: now, updated_at: now });
    }
    insert(db, 'product_models', { product_id: 'ai-03', model_key: 'mdl-ai-34', branch_id, created_at: now });
    insert(db, 'product_models', { product_id: 'ai-04', model_key: 'mdl-ai-34', branch_id, created_at: now });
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
  await startMock();
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  for (const d of [RUN, CLIENT_APPDATA, join(CLIENT_HOME, 'Local'), join(CLIENT_HOME, 'tmp'), join(RUN, 'tmp')]) mkdirSync(d, { recursive: true });
  if (existsSync(APP_DATA_DIR)) rmSync(APP_DATA_DIR, { recursive: true, force: true });
  console.log(e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() }));

  // ── Einrichten ───────────────────────────────────────────────────────────
  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await primary.ev("localStorage.removeItem('lataif_openai_key'); return 1;").catch(() => null);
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
  // ── PERFORMANCE C1: vor dem Start 620 alte erledigte Foto-Aufträge + geschützte Fälle in die Test-Datenbank ──
  const C1_ALT = '2026-09-01T08:00:00.000Z', C1_JUNG = new Date(Date.now() - 5 * 86400000).toISOString();
  const C1_SCHUTZ = protectedIngestRequestIds()[0];
  const MEDIEN = ['media_objects', 'media_blobs', 'media_links', 'media_variants', 'media_blob_generations'];
  const medienStand = () => S(MEDIEN.map((t) => [t, dbQ(BIZ_DB, `SELECT COUNT(*) AS n FROM ${t}`)[0]?.n]));
  const c1 = (where) => dbQ(BIZ_DB, `SELECT COUNT(*) AS n FROM media_ingest_jobs WHERE ${where}`)[0]?.n ?? -1;
  let c1Medien0 = '';
  {
    const db = new DatabaseSync(BIZ_DB);
    try {
      const branch = (db.prepare('SELECT id FROM branches LIMIT 1').get() || {}).id || 'branch-main';
      const job = (id, req, state, completed, entity) => db.prepare(`INSERT INTO media_ingest_jobs (tenant_id, job_id, ingest_request_id, branch_id,
          requested_entity_type, requested_entity_id, requested_role, state, result_json, created_at, completed_at, updated_at)
          VALUES ('c1-tenant', ?, ?, ?, 'product', ?, 'stock_image', ?, '{"c1":1}', ?, ?, ?)`).run(id, req, branch, entity, state, C1_ALT, completed, C1_ALT);
      db.exec('BEGIN');
      for (let i = 0; i < 620; i++) job(`job-c1alt-${i}`, `c1alt-${i}`, 'ready', C1_ALT, `c1-p${i}`);
      job('job-c1-schutz', C1_SCHUTZ, 'ready', C1_ALT, 'c1-schutz');
      job('job-c1-fehl', 'c1-fehl', 'failed', C1_ALT, 'c1-fehl');
      job('job-c1-jung', 'c1-jung', 'ready', C1_JUNG, 'c1-jung');
      db.exec('COMMIT');
    } finally { db.close(); }
    c1Medien0 = medienStand();
  }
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
  {
    // C1 — erster Start: genau EIN Stapel (500) der 620 alten erledigten Aufträge weg; Geschütztes, Fehler, Junges bleibt; Medien unverändert.
    const weg = await warteAuf(() => { spuelen(primary).catch(() => null); return c1("job_id LIKE 'job-c1alt-%'") <= 120; }, 30000);
    await sleep(2500); await spuelen(primary).catch(() => null);
    const rest = c1("job_id LIKE 'job-c1alt-%'");
    ok(weg && rest === 120, `C1-E1 erster Start: genau 500 alte erledigte Foto-Aufträge bereinigt, 120 für den nächsten Start (${rest})`);
    ok(c1("job_id IN ('job-c1-schutz','job-c1-fehl','job-c1-jung')") === 3, 'C1-E2 Wartungs-Beleg, fehlgeschlagener und junger Auftrag bleiben');
    ok(medienStand() === c1Medien0, `C1-E3 keine Foto-/Mediendaten gelöscht (${medienStand()})`);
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

  ok(zaehle('products') >= 22 && zaehle('product_models') === 2, 'SETUP Bestand: 22 Artikel, ein Modell mit zwei Stücken');
  const vorher = { ledger: zaehle('ledger_entries') };
  // ══ AI-OPT Phase 1 — 1a PC2-Liste, 2 Duplikat-Scan, 1c Wiederverwendung, 1d Zählwerk, PC2-Identify über den Primary ══
  const KI = () => primary.ev('return JSON.stringify(window.__ai || []);').then((s) => JSON.parse(s || '[]'));
  const zaehlwerk = () => primary.ev('return JSON.stringify(await window.__TAURI_INTERNALS__.invoke("ai_usage_get"));').then((s) => JSON.parse(s || '{}'));
  const monat = new Date().toISOString().slice(0, 7);
  const eintrag = (z, k) => z?.months?.[monat]?.[k] || {};
  ok(dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM products WHERE id LIKE 'ai-%' AND image_embedding IS NOT NULL")[0]?.n === 20, 'SETUP 20 Artikel mit gespeichertem Embedding (Bildspeicher-Bestand ohne Altbild)');
  ok(dbQ(BIZ_DB, "SELECT image_embedding AS e FROM products WHERE id LIKE 'ai-%'").filter((r) => isF16Blob(r.e)).length === 10, 'SETUP Bestand gemischt: 10 × Float16-BLOB, 10 × JSON-Text');

  // ── A 1a: Artikelliste an den PC2 — Größe und Inhalt messen ──
  {
    await client.ev('window.__resp = []; return 1;');
    await gehFrisch(client, '/collection');
    await warteBis(client, `(window.__resp || []).some((x) => x.op === 'store.products.get')`, 45000);
    const r = JSON.parse(await client.ev(`return JSON.stringify((window.__resp || []).filter((x) => x.op === 'store.products.get').pop() || null);`));
    MESSWERTE.push({ pc2Artikelliste: r });
    console.log('      PC2 store.products.get: ' + S(r));
    ok(r && r.bytes > 0 && r.vektor === false, `A1 PC2-Artikelliste ohne KI-Vektor (${r ? r.bytes + ' Byte, Vektor ' + r.vektor : 'keine Antwort'})`);
    const karten = await warteBis(client, `/chopard/i.test(document.body.innerText)`, 30000);
    ok(karten, 'A2 PC2 zeigt die Artikel wie bisher (Collection)');
    await gehFrisch(client, '/collection/ai-07');
    ok(await warteBis(client, `document.body.innerText.includes('Happy 7')`, 30000), 'A3 PC2 öffnet einen Artikel wie bisher');
  }

  const neuesStueck = async (name, size, datei = PHOTO) => {
    const t = [];
    await gehFrisch(primary, '/collection');
    t.push(await mausText(primary, 'New Item'));
    t.push((await warteBis(primary, q('#new-field-categoryId'), 20000)) ? 'OK' : 'KEINE-MASKE');
    t.push(await mausAuf(primary, chipIn('#new-field-categoryId', 'Branded Gold Jewelry'), 'Kategorie')); await sleep(500);
    t.push(await mausAuf(primary, chipIn('#new-field-attr_item_type', 'Bracelet'), 'Item type'));
    t.push(await tippeIn(primary, `return document.querySelector('#new-field-attr_size input');`, size, 'Size'));
    t.push(await mausAuf(primary, chipIn('#new-field-attr_karat', '18K Rose'), 'Karat'));
    t.push(await setFile(primary, datei));
    t.push(await tippeIn(primary, `return document.querySelector('#new-field-brand input');`, 'Bulgari', 'Brand'));
    t.push(await tippeIn(primary, `return document.querySelector('#new-field-name input');`, name, 'Name'));
    await sleep(900);
    const anyway = "[...document.querySelectorAll('button')].some(x=>/create anyway/i.test(x.textContent||''))";
    if (!(await primary.ev(`return ${anyway};`))) t.push(await maus(primary, '[data-create-product]'));
    await sleep(1200);
    if (await primary.ev(`return ${anyway};`)) t.push(await mausAuf(primary, "return [...document.querySelectorAll('button')].filter(x=>/create anyway/i.test(x.textContent||'')).pop();", 'Create anyway'));
    t.push((await warteBis(primary, "!document.querySelector('#new-field-categoryId')", 40000)) ? 'OK' : 'MASKE-BLIEB-OFFEN');
    await spuelen(primary).catch(() => null);
    return alleOk(t);
  };
  const ki = (id) => dbQ(BIZ_DB, 'SELECT image_hash AS h, image_description AS d, image_embedding AS e FROM products WHERE id = ?', [id])[0] || {};
  const idVon = (name) => dbQ(BIZ_DB, 'SELECT id FROM products WHERE name = ?', [name])[0]?.id;
  // ── B 2: Duplikat-Scan in den Einstellungen erfasst Bildspeicher-Artikel (vorher: alle als „ohne Foto" gezählt) ──
  const scanne = async () => {
    await gehFrisch(primary, '/settings?tab=duplicates');
    const knopf = `[...document.querySelectorAll('button')].find((b) => /Find Duplicates \\(AI\\)|Re-scan with AI/.test(b.textContent || ''))`;
    if (!(await warteBis(primary, knopf, 30000))) return { r: 'KEIN-KNOPF' };
    if (await primary.ev(`return !!(${knopf}).disabled;`)) return { r: 'KNOPF-GESPERRT' };
    const vor = (await KI()).length;
    // PERFORMANCE C2 — die Kennzahlen der Stufe 1 (voll/inkrementell, geändert, Vergleiche) aus dem App-Protokoll.
    await primary.ev("window.__s1 = []; const o = console.info.bind(console); console.info = (...a) => { try { if (a[0] === '[duplicate-scan] stage 1') window.__s1.push(a[1]); } catch { /* */ } o(...a); }; return 1;");
    const r = await mausAuf(primary, `return ${knopf};`, 'Scan');
    const fertig = await warteBis(primary, `![...document.querySelectorAll('button')].some((b) => /Scanning|Pre-Filter|AI Vision Check/.test(b.textContent || ''))`, 60000);
    await sleep(800);
    const text = await primary.ev(`return document.body.innerText;`);
    const neu = (await KI()).slice(vor);
    const s1 = await primary.ev('return JSON.stringify((window.__s1 || []).slice(-1)[0] || null);').then((x) => JSON.parse(x || 'null')).catch(() => null);
    return { r, fertig, text, neu, s1 };
  };
  {
    const s = await scanne();
    MESSWERTE.push({ c2Erster: s.s1 });
    const msg = (s.text || '').match(/Stage-1 fand \d+ Kandidaten[^\n]*|API-Key fehlt — Stage 2[^\n]*|Keine Produkte mit AI-Embedding[^\n]*|Keine aehnlichen Produkte[^\n]*/)?.[0] || s.r;
    MESSWERTE.push({ scanOhneSchluessel: msg });
    console.log('      Scan ohne Schlüssel: ' + msg);
    ok(s.r === 'OK' && /API-Key fehlt — Stage 2/.test(msg) && (s.neu || []).length === 0,
      `B1 Scan zählt die Bildspeicher-Artikel: Stufe 1 läuft, ohne Schlüssel klare Meldung, keine KI-Anfrage (${msg})`);
  }

  // ── Z: Artikel mit Bildspeicher-Foto, angelegt OHNE Schlüssel → kein Embedding (der Backfill-Fall) ──
  const PHOTO_Z = join(RUN, 'pv-photo-z.png');
  writePhoto(PHOTO_Z, 60);
  const zr = await neuesStueck('Serpenti Zeta', '18', PHOTO_Z);
  const Z = idVon('Serpenti Zeta');
  await spuelen(primary).catch(() => null);
  ok(zr === 'OK' && !!Z && !ki(Z).e && !!dbQ(BIZ_DB, "SELECT 1 AS x FROM media_links WHERE entity_type = 'product' AND entity_id = ? AND deleted_at IS NULL", [Z])[0],
    `F0 Artikel mit Bildspeicher-Foto ohne Embedding angelegt (ohne Schlüssel keine KI) (${zr})`);

  // ── Schlüssel-Platzhalter: über Einstellungen → AI gespeichert wie vom Owner (kein echter Schlüssel; Stub/Attrappe) ──
  writeFakeKey();
  await gehFrisch(primary, '/settings?tab=ai');
  await warteBis(primary, q('input[type="password"]'), 20000);
  const sk = [await tippe(primary, 'input[type="password"]', 'sk-e2e-placeholder-not-a-real-key')];
  sk.push(await mausText(primary, 'Save'));
  await sleep(1500);
  ok(alleOk(sk) === 'OK' && (await KI()).length === 0, `SETUP Schlüssel gespeichert — Speichern allein fragt die KI nicht (${alleOk(sk)})`);
  ok(Array.isArray(await KI()), 'SETUP KI-Stub aktiv vor jeder KI-Anfrage');

  // ── F 1: Backfill erfasst Bildspeicher-Fotos; gültige Embeddings bleiben unberührt ──
  {
    const bestandVor = S(dbQ(BIZ_DB, "SELECT id, image_hash, image_description, image_embedding FROM products WHERE id LIKE 'ai-%' ORDER BY id"));
    await gehFrisch(primary, '/settings?tab=duplicates');
    const knopf = "[...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim().startsWith('Backfill Embeddings'))";
    const zahl = await warteBis(primary, `(${knopf}) && (${knopf}).textContent.includes('(1)') && !(${knopf}).disabled`, 20000);
    const vor = (await KI()).length;
    const r = zahl ? await mausAuf(primary, `return ${knopf};`, 'Backfill') : 'KNOPF-OHNE-ZAHL';
    const fertig = await warteBis(primary, "/Backfill (fertig|abgebrochen)/.test(document.body.innerText)", 40000);
    await spuelen(primary).catch(() => null);
    const neu = (await KI()).slice(vor);
    const text = (await primary.ev('return document.body.innerText;')).match(/Backfill (fertig|abgebrochen)[^\n]*/)?.[0] || '';
    ok(r === 'OK' && fertig && /1 gespeichert/.test(text) && neu.filter((x) => x.art === 'beschreibung').length === 1 && neu.filter((x) => x.art === 'embedding').length === 1,
      `F1 Backfill: genau der Artikel mit Bildspeicher-Foto ohne Embedding — 2 KI-Anfragen (${r}; ${text}; ${S(neu.map((x) => x.art))})`);
    ok(!!ki(Z).e && /^ai1\|/.test(String(ki(Z).h)), 'F2 Embedding und Schlüssel des Artikels gespeichert');
    ok(S(dbQ(BIZ_DB, "SELECT id, image_hash, image_description, image_embedding FROM products WHERE id LIKE 'ai-%' ORDER BY id")) === bestandVor, 'F3 die 20 vorhandenen Embeddings unverändert (kein Schlüssel nachgetragen, nichts neu berechnet)');
  }


  // ── C 1c/1d: zwei Artikel mit DEMSELBEN Foto — nur der erste fragt die KI ──
  writePhoto(PHOTO, 140);
  let X, Y;
  {
    const vor = (await KI()).length;
    const r = await neuesStueck('Serpenti Alpha', '16');
    X = idVon('Serpenti Alpha');
    const fertig = await warteAuf(() => { spuelen(primary).catch(() => null); return !!X && !!ki(X).e; }, 40000);
    const neu = (await KI()).slice(vor);
    ok(r === 'OK' && fertig && /^ai1\|gpt-4o-mini\|text-embedding-3-small\|[0-9a-f]{8}\|[0-9a-f]{64}$/.test(String(ki(X).h)),
      `C1 neuer Artikel mit Foto: Beschreibung + Embedding gespeichert, Schlüssel = Fotoinhalt + Modelle + Prompt-Version (${r}; ${String(ki(X).h).slice(0, 48)}…)`);
    ok(neu.filter((x) => x.path === '/v1/chat/completions' && x.art === 'beschreibung').length === 1 && neu.filter((x) => x.path === '/v1/embeddings').length === 1,
      `C2 genau zwei KI-Anfragen für das neue Foto (${S(neu.map((x) => x.art))})`);
    const e = ki(X).e;
    ok(isF16Blob(e) && e.length === 4 + 1536 * 2 && decodeEmbedding(e)?.length === 1536, `C2b neues Embedding als Float16-BLOB gespeichert (${e?.length} Byte statt ≈ 29 KB JSON)`);
  }
  {
    const vor = (await KI()).length;
    const r = await neuesStueck('Serpenti Beta', '17');
    Y = idVon('Serpenti Beta');
    const fertig = await warteAuf(() => { spuelen(primary).catch(() => null); return !!Y && !!ki(Y).e; }, 40000);
    await sleep(1500);
    const neu = (await KI()).slice(vor);
    MESSWERTE.push({ zweitesGleichesFoto: neu.map((x) => x.art) });
    ok(r === 'OK' && fertig && ki(Y).h === ki(X).h && S(ki(Y).e) === S(ki(X).e) && ki(Y).d === ki(X).d,
      `C3 zweiter Artikel mit DEMSELBEN Foto: Beschreibung und Embedding übernommen (gleicher Schlüssel) (${r})`);
    ok(neu.filter((x) => x.art === 'beschreibung' || x.art === 'embedding').length === 0, `C4 dabei KEINE KI-Anfrage (${S(neu.map((x) => x.art))})`);
  }
  {
    const z = await zaehlwerk();
    const d = eintrag(z, 'photo_description|gpt-4o-mini'); const e = eintrag(z, 'photo_embedding|text-embedding-3-small');
    MESSWERTE.push({ zaehlwerk: z?.months?.[monat] });
    // 2 Anfragen je Art: Backfill (Z) + erster Artikel (X); 1 gespart: zweiter Artikel mit demselben Foto (Y)
    ok(d.calls === 2 && d.reused === 1 && e.calls === 2 && e.reused === 1 && d.input_tokens === 1600 && d.output_tokens === 240 && e.input_tokens === 180,
      `C5 Zählwerk: je 2 Anfragen (Backfill + neuer Artikel), je 1 gespart, Tokens aus der Antwort (${S({ d, e })})`);
    const datei = join(APP_DATA_DIR, 'ai-usage.json');
    const groesse = existsSync(datei) ? statSync(datei).size : -1;
    ok(groesse > 0 && groesse < 4096, `C6 Zählwerk ist eine kleine Datei im Datenordner (${groesse} Byte), kein Datenbank-Eintrag`);
    const vektorImProtokoll = dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM sync_changelog WHERE table_name = 'products' AND data LIKE '%image_embedding%[%'")[0]?.n;
    ok(vektorImProtokoll === 0, `C7 kein Vektor im Änderungsprotokoll (${vektorImProtokoll})`);
    await gehFrisch(primary, '/settings?tab=ai');
    ok(await warteBis(primary, q('[data-ai-usage-row="photo_description|gpt-4o-mini"]'), 20000), 'C8 Einstellungen → AI zeigt das Zählwerk');
  }

  // ── D 2: Scan mit Schlüssel — Kandidaten mit Foto werden verglichen, Modellstücke/verschiedene Seriennummern nicht ──
  {
    const vorArtikel = dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM products')[0]?.n;
    const s = await scanne();
    const vergleiche = (s.neu || []).filter((x) => x.art === 'paarvergleich');
    MESSWERTE.push({ scanMitSchluessel: { vergleiche: vergleiche.length } });
    // P3: Alpha und Beta tragen DASSELBE Foto (Fall C) und sind keine Modellgruppe → Bildurteil „identisch" ohne KI-Aufruf.
    ok(s.r === 'OK' && vergleiche.length === 0 && /AI checks: 0 new, 1 reused/.test(s.text || ''),
      `D1 Scan: identisches Foto ohne KI-Paarvergleich; Paare ohne Foto, Modellstücke und verschiedene Seriennummern ohne KI (${vergleiche.length}; ${(s.text || '').match(/AI checks:[^\n]*/)?.[0]})`);
    ok(/Serpenti Alpha/.test(s.text || '') && /Serpenti Beta/.test(s.text || ''), 'D2 die bestätigte Gruppe wird angezeigt (zur Entscheidung, nichts automatisch)');
    await spuelen(primary).catch(() => null);
    ok(dbQ(BIZ_DB, 'SELECT COUNT(*) AS n FROM products')[0]?.n === vorArtikel, 'D3 keine automatische Löschung oder Zusammenführung');
    const s2 = await scanne();
    ok(s2.r === 'OK' && (s2.neu || []).filter((x) => x.art === 'paarvergleich').length === 0 && /Serpenti Alpha/.test(s2.text || ''), 'D4 Wiederholungs-Scan: wieder kein KI-Aufruf, gleiche Gruppe');
    ok(s.s1?.mode === 'incremental' && s.s1.changed >= 3, `C2-E1 Scan nach Neuanlagen (Z, Alpha, Beta): Stufe 1 inkrementell, nur Neue verglichen (${S(s.s1)})`);
    ok(s2.s1?.mode === 'incremental' && s2.s1.changed === 0 && s2.s1.comparisons === 0, `C2-E2 Wiederholungs-Scan ohne Änderung: 0 Vergleiche, gleiche Gruppe (${S(s2.s1)})`);
    const cacheRoh = await primary.ev("return localStorage.getItem('lataif.duplicatePairCache') || '';");
    ok(!/Serpenti|ai-/.test(cacheRoh), `D5 Paar-Cache ohne Artikel-ID/Namen (${cacheRoh.length} Zeichen)`);
  }

  // ── G 1b: weiteres Foto an X (Hauptfoto bleibt) — keine KI-Anfrage, KI-Daten unverändert ──
  {
    const vorKi = S(ki(X));
    const PHOTO_2 = join(RUN, 'pv-photo-2.png');
    writePhoto(PHOTO_2, 200);
    await gehFrisch(primary, '/collection/' + X + '?edit=1');
    await warteBis(primary, q('[data-save-product]'), 30000);
    const vor = (await KI()).length;
    const g = [await setFile(primary, PHOTO_2)];
    g.push(await maus(primary, '[data-save-product]'));
    const zwei = await warteAuf(() => { spuelen(primary).catch(() => null); return dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM media_links WHERE entity_type = 'product' AND entity_id = ? AND deleted_at IS NULL", [X])[0]?.n === 2; }, 40000);
    await sleep(4000);
    const neu = (await KI()).slice(vor);
    ok(alleOk(g) === 'OK' && zwei && neu.length === 0 && S(ki(X)) === vorKi, `G1 weiteres Foto hinzugefügt: Galerie 2 Fotos, keine KI-Anfrage, Schlüssel/Beschreibung/Embedding unverändert (${alleOk(g)}; ${neu.length})`);
  }
  // ── H Neustart der App-Seite: keine KI-Anfrage, wenn nichts fehlt ──
  {
    await primary.ev('location.reload(); return 1;').catch(() => null);
    await sleep(3500);
    primary.close(); primary = await attachOnly(APP_CDP);
    await waitFor(primary, SHELL, 90000);
    await hakenLegen(primary);
    await sleep(6000);
    const nachStart = await KI();
    ok(nachStart.length === 0, `H1 nach dem Neuladen keine KI-Anfrage (alle Embeddings gültig) (${S(nachStart.map((x) => x.art))})`);
  }
  // ── I Suchlogik: Primary und PC2 finden dasselbe ──
  {
    const suche = async (c) => {
      await gehFrisch(c, '/collection');
      const feld = await c.ev("const i=[...document.querySelectorAll('input')].find(x=>/search/i.test(x.placeholder||'')); if(!i) return ''; i.setAttribute('data-e2e-suche','1'); return 'OK';");
      if (feld !== 'OK') return 'KEIN-SUCHFELD';
      await tippe(c, '[data-e2e-suche]', 'Happy 1');
      await sleep(1500);
      const t = await c.ev('return document.body.innerText;');
      return [...new Set(t.match(/Happy 1[0-9]?(?![0-9])/g) || [])].sort().join(',');
    };
    const p = await suche(primary); const k = await suche(client);
    ok(p && p === k && p.split(',').length >= 2, `I1 Textsuche „Happy 1": Primary und PC2 gleiche Treffer (${p} | ${k})`);
  }

  // ── E PC2 „AI Identify" läuft über den Primary und wird dort gezählt ──
  {
    // Der PC2 merkt sich „KI am Primary: nein“ vom Start — neu laden, damit er den Schlüssel-Platzhalter sieht.
    await client.ev('location.reload(); return 1;').catch(() => null); await sleep(3500);
    client.close(); client = await attachOnly(CLIENT_CDP); await waitFor(client, SHELL, 90000); await hakenLegen(client);
    const vorMock = mockReq.length;
    const t = [];
    await gehFrisch(client, '/collection');
    t.push(await mausText(client, 'New Item'));
    t.push((await warteBis(client, q('#new-field-categoryId'), 20000)) ? 'OK' : 'KEINE-MASKE');
    t.push(await mausAuf(client, chipIn('#new-field-categoryId', dbQ(BIZ_DB, "SELECT name FROM categories WHERE id = 'cat-watch'")[0]?.name || 'Watches'), 'Kategorie')); await sleep(600);
    const vorBilder = await client.ev(`return ${JPEGS};`);
    t.push(await setFile(client, PHOTO));
    await warteBis(client, `${JPEGS} > ${vorBilder}`, 15000);
    const frei = await warteBis(client, `${q('[data-ai-identify]')} && !${q('[data-ai-identify]')}.disabled`, 20000);
    const grund = await client.ev(`return (document.querySelector('[data-ai-reason]')?.textContent || '') + ' | Bilder ' + (${JPEGS}) + ' | Knopf ' + !!document.querySelector('[data-ai-identify]');`) + ' | Schlüsseldatei ' + existsSync(join(APP_DATA_DIR, 'openai.key'));
    if (frei) t.push(await maus(client, '[data-ai-identify]'));
    const gefragt = await warteAuf(() => mockReq.length > vorMock, 60000);
    await sleep(1500);
    const z = await zaehlwerk();
    const id = eintrag(z, 'identify_remote|gpt-4o');
    ok(alleOk(t) === 'OK' && frei && gefragt && id.calls === 1 && id.input_tokens === 4100 && id.output_tokens === 350,
      `E1 PC2 AI Identify über den Primary: eine KI-Anfrage, im Zählwerk des Primary mit Tokens (${alleOk(t)}; frei ${frei} (${grund}); gefragt ${gefragt}; Attrappe ${mockReq.length - vorMock}; ${S(id)})`);
    await client.ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1;`).catch(() => null);
  }
  {
    const alerts = [...JSON.parse(await primary.ev('return JSON.stringify(window.__alerts);')), ...JSON.parse(await client.ev('return JSON.stringify(window.__alerts);'))];
    ok(alerts.length === 0, `ENDE keine Browser-Meldung (${S(alerts)})`);
    ok((await client.ev('return window.__dbHits.length;')) === 0, 'ENDE PC2 greift auf keine lokale Datenbank zu');
  }
  // ── P3 v0.8.119: Paar-Cache mit ZWEI VERSCHIEDENEN Fotos — Speichern, Wiederverwenden, nach App-Neustart ──
  const paarvergleiche = (s) => (s.neu || []).filter((x) => x.art === 'paarvergleich').length;
  let G = null, Dl = null;
  {
    // Der WebView-Speicher des E2E-Profils überlebt Läufe — für einen echten ERSTEN Scan den Paar-Cache leeren.
    await primary.ev("localStorage.removeItem('lataif.duplicatePairCache'); return 1;");
    await primary.ev('window.__gleicheBeschreibung = true; return 1;');
    const PG = join(RUN, 'pv-photo-g.png'), PD = join(RUN, 'pv-photo-d.png');
    writePhoto(PG, 30); writePhoto(PD, 230);
    const rg = await neuesStueck('Serpenti Gamma', '17', PG);
    const rd = await neuesStueck('Serpenti Delta', '17', PD);
    G = idVon('Serpenti Gamma'); Dl = idVon('Serpenti Delta');
    const beide = await warteAuf(() => { spuelen(primary).catch(() => null); return !!G && !!Dl && !!ki(G).e && !!ki(Dl).e; }, 40000);
    ok(rg === 'OK' && rd === 'OK' && beide && ki(G).h !== ki(Dl).h, `P3-E1 zwei Artikel mit verschiedenen Fotos, gleiche (simulierte) Beschreibung → ähnliche Vektoren (${rg}/${rd})`);
    const s1 = await scanne();
    ok(s1.r === 'OK' && paarvergleiche(s1) === 1 && /AI checks: 1 new/.test(s1.text || '') && /Serpenti Gamma/.test(s1.text || ''),
      `P3-E2 erster Scan: genau EIN simulierter Fotovergleich (Gamma/Delta), Ergebnis angezeigt (${paarvergleiche(s1)}; ${(s1.text || '').match(/AI checks:[^\n]*/)?.[0]})`);
    ok(s1.s1?.mode === 'incremental' && s1.s1.changed === 2, `C2-E3 nach Galerie-Bearbeitung (G1) und Neuladen nur die 2 neuen Artikel verglichen (${S(s1.s1)})`);
    const roh = await primary.ev("return localStorage.getItem('lataif.duplicatePairCache') || '';");
    const cache = (() => { try { return JSON.parse(roh); } catch { return null; } })();
    ok(cache && Object.keys(cache.e || {}).length === 1 && !/Serpenti|Gamma|Delta/.test(roh) && !roh.includes(String(G)), `P3-E3 Cache gespeichert: 1 Bildurteil, ohne Artikel-ID/Namen (${roh.length} Zeichen)`);
    const s2 = await scanne();
    ok(s2.r === 'OK' && paarvergleiche(s2) === 0 && /AI checks: 0 new, 2 reused/.test(s2.text || '') && /Serpenti Gamma/.test(s2.text || ''),
      `P3-E4 erneuter Scan: kein KI-Aufruf, Urteil aus dem Cache (${(s2.text || '').match(/AI checks:[^\n]*/)?.[0]})`);
  }

  // ── P4 v0.8.119: Search by Photo am Primary (simulierte KI), Abbruch, Doppelklick, PC2 gesperrt ──
  {
    const PS_FOTO = join(RUN, 'pv-photo-suche.png');
    writePhoto(PS_FOTO, 90, true);
    await gehFrisch(primary, '/collection');
    const auf = await mausAuf(primary, "return document.querySelector('[data-photo-search-open]');", 'Search by Photo');
    const offen = await warteBis(primary, q('[data-photo-search]'), 15000);
    const hinweis = await text(primary, '[data-photo-search-hint]');
    ok(auf === 'OK' && offen && hinweis === 'For best results, use a front-facing photo.', `P4-1 Knopf neben der Suche öffnet die Fotosuche mit Hinweis (${auf}; ${hinweis})`);
    const setzeFoto = async () => {
      const r = await primary.send('Runtime.evaluate', { expression: "document.querySelector('[data-photo-search-file]')", returnByValue: false });
      if (!r.result?.objectId) return false;
      await primary.send('DOM.setFileInputFiles', { objectId: r.result.objectId, files: [PS_FOTO] });
      return warteBis(primary, q('[data-photo-search-preview]'), 15000);
    };
    ok(await setzeFoto(), 'P4-2 Foto gewählt: Vorschau sichtbar');
    // Abbruch während der Beschreibung
    await primary.ev('window.__kiVerzoegerung = 4000; return 1;');
    let vor = (await KI()).length;
    await mausAuf(primary, "return document.querySelector('[data-photo-search-run]');", 'Search');
    const fortschritt = await warteBis(primary, q('[data-photo-search-progress]'), 8000);
    const doppelt = await primary.ev("const b=document.querySelector('[data-photo-search-run]'); return b ? (b.click(), 'KLICK') : 'GESPERRT';");
    await mausAuf(primary, "return document.querySelector('[data-photo-search-cancel]');", 'Cancel');
    await sleep(5000);
    let neu = (await KI()).slice(vor);
    ok(fortschritt && doppelt === 'GESPERRT' && neu.filter((x) => x.art === 'beschreibung').length === 1 && neu.filter((x) => x.art === 'embedding').length === 0
      && !(await exists(primary, '[data-photo-search-results]')) && !(await exists(primary, '[data-photo-search-error]')),
      `P4-3 Fortschritt sichtbar, kein zweiter Start, Abbruch: kein Embedding, kein Ergebnis, keine Fehlermeldung (${S(neu.map((x) => x.art))}; ${doppelt})`);
    // Suche bis zum Ende
    await primary.ev('window.__kiVerzoegerung = 0; return 1;');
    const zVor = await zaehlwerk();
    vor = (await KI()).length;
    await mausAuf(primary, "return document.querySelector('[data-photo-search-run]');", 'Search');
    const fertig = await warteBis(primary, q('[data-photo-search-results]'), 30000);
    neu = (await KI()).slice(vor);
    const treffer = await primary.ev("return [...document.querySelectorAll('[data-photo-search-hit]')].map(e=>e.getAttribute('data-photo-search-hit'));");
    ok(fertig && treffer.length > 0 && treffer.length <= 20 && treffer.slice(0, 2).includes(G) && treffer.slice(0, 2).includes(Dl),
      `P4-4 bis zu 20 Treffer, die ähnlichsten (Gamma/Delta) vorne (${treffer.length})`);
    ok(neu.filter((x) => x.art === 'beschreibung').length === 1 && neu.filter((x) => x.art === 'embedding').length === 1 && neu.filter((x) => x.art === 'paarvergleich').length === 0,
      `P4-5 genau zwei KI-Aufrufe (Beschreibung + Embedding), keine Nachprüfung (${S(neu.map((x) => x.art))})`);
    await sleep(1500);
    const zNach = await zaehlwerk();
    const d = eintrag(zNach, 'photo_search_description|gpt-4o-mini'), e = eintrag(zNach, 'photo_search_embedding|text-embedding-3-small');
    const d0 = eintrag(zVor, 'photo_search_description|gpt-4o-mini');
    ok((d.calls || 0) - (d0.calls || 0) === 1 && (e.calls || 0) >= 1 && (d.input_tokens || 0) >= 800, `P4-6 Suchkosten im KI-Zählwerk (photo_search_*) (${S(d)} / ${S(e)})`);
    const karten = await primary.ev("return document.querySelectorAll('[data-photo-search-hit] img, [data-photo-search-hit] svg').length;");
    ok(karten > 0, 'P4-7 Treffer als Artikel-Detailkarten (Foto/Angaben)');
    await spuelen(primary).catch(() => null);
    const gespeichert = dbQ(BIZ_DB, "SELECT COUNT(*) AS n FROM products WHERE image_description LIKE '%GLEICH%'")[0]?.n;
    const lsGross = await primary.ev('let n=0; for (let i=0;i<localStorage.length;i++){ const v=localStorage.getItem(localStorage.key(i))||""; if (v.includes("data:image")) n++; } return n;');
    ok(gespeichert === 2 && lsGross === 0, `P4-8 Kundenfoto/Suchvektor nicht gespeichert (nur die 2 Artikel tragen die Beschreibung; kein Foto im lokalen Speicher: ${lsGross})`);
    await primary.ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1;").catch(() => null);
    // ── PC2 (v0.8.119): dieselbe Suche über den Primary — KI und Vergleich dort, Kosten nur dort ──
    await gehFrisch(client, '/collection');
    if (process.env.LATAIF_E2E_MIXED_VERSION === '1') {
      // Mischbetrieb mit dem alten PC2 (v0.8.101): er kennt den Knopf nicht; seine Collection läuft wie bisher.
      const altKnopf = await client.ev("return !!document.querySelector('[data-photo-search-open]');");
      const karten = await client.ev("return document.body.innerText.includes('Serpenti Gamma');");
      ok(!altKnopf && karten, `P4-9 alter PC2 v0.8.101: kein Fotosuche-Knopf, Collection unverändert (${altKnopf}/${karten})`);
    } else {
      const pc2Auf = await mausAuf(client, "return document.querySelector('[data-photo-search-open]');", 'Search by Photo (PC2)');
      const pc2Offen = await warteBis(client, q('[data-photo-search][data-photo-search-remote="1"]'), 15000);
      const pc2Hinweis = await text(client, '[data-photo-search-hint]');
      ok(pc2Auf === 'OK' && pc2Offen && pc2Hinweis === 'For best results, use a front-facing photo.', `P4-9 PC2: derselbe Knopf, derselbe Dialog (über den Primary) (${pc2Auf})`);
      const pc2Foto = async () => {
        const r = await client.send('Runtime.evaluate', { expression: "document.querySelector('[data-photo-search-file]')", returnByValue: false });
        if (!r.result?.objectId) return false;
        await client.send('DOM.setFileInputFiles', { objectId: r.result.objectId, files: [PS_FOTO] });
        return warteBis(client, q('[data-photo-search-preview]'), 15000);
      };
      ok(await pc2Foto(), 'P4-10 PC2: Foto gewählt, Vorschau');
      const zP0 = await zaehlwerk();
      const kiPrim0 = (await KI()).length;
      const kiPc20 = JSON.parse(await client.ev('return JSON.stringify(window.__ai || []);') || '[]').length;
      await mausAuf(client, "return document.querySelector('[data-photo-search-run]');", 'Search (PC2)');
      const pc2Fertig = await warteBis(client, q('[data-photo-search-results]'), 45000);
      const pc2Treffer = await client.ev("return [...document.querySelectorAll('[data-photo-search-hit]')].map(e=>e.getAttribute('data-photo-search-hit'));");
      ok(pc2Fertig && pc2Treffer.length > 0 && pc2Treffer.length <= 20 && pc2Treffer.slice(0, 2).includes(G) && pc2Treffer.slice(0, 2).includes(Dl),
        `P4-11 PC2: gleiche Treffer wie am Primary (Gamma/Delta vorne, ${pc2Treffer.length} ≤ 20)`);
      const kiPrim = (await KI()).slice(kiPrim0);
      const kiPc2 = JSON.parse(await client.ev('return JSON.stringify(window.__ai || []);') || '[]').slice(kiPc20);
      ok(kiPrim.filter((x) => x.art === 'beschreibung').length === 1 && kiPrim.filter((x) => x.art === 'embedding').length === 1 && kiPc2.length === 0,
        `P4-12 KI nur am Primary (Primary ${S(kiPrim.map((x) => x.art))}, PC2 ${kiPc2.length})`);
      await sleep(1500);
      const zP = await zaehlwerk();
      const dd = (eintrag(zP, 'photo_search_description|gpt-4o-mini').calls || 0) - (eintrag(zP0, 'photo_search_description|gpt-4o-mini').calls || 0);
      ok(dd === 1, `P4-13 Kosten genau einmal im Zählwerk des Primary (+${dd})`);
      const karten = await client.ev("return document.querySelectorAll('[data-photo-search-hit] img, [data-photo-search-hit] svg').length;");
      ok(karten > 0, 'P4-14 PC2: Treffer als Artikel-Detailkarten');
      // Abbruch über das Netz: Verzögerung in der KI-Attrappe AM PRIMARY, Abbruch am PC2
      await primary.ev('window.__kiVerzoegerung = 4000; return 1;');
      const vorAbbruch = (await KI()).length;
      await mausAuf(client, "return document.querySelector('[data-photo-search-run]');", 'Search (PC2) erneut');
      const pc2Fort = await warteBis(client, q('[data-photo-search-progress]'), 8000);
      const pc2Doppelt = await client.ev("return document.querySelector('[data-photo-search-run]') ? 'KLICKBAR' : 'GESPERRT';");
      await sleep(1200);
      await mausAuf(client, "return document.querySelector('[data-photo-search-cancel]');", 'Cancel (PC2)');
      await sleep(5000);
      const nachAbbruch = (await KI()).slice(vorAbbruch);
      ok(pc2Fort && pc2Doppelt === 'GESPERRT' && nachAbbruch.filter((x) => x.art === 'embedding').length === 0 && !(await exists(client, '[data-photo-search-error]')),
        `P4-15 PC2: Fortschritt, kein Doppelstart, Abbruch erreicht den Primary (kein Embedding) (${S(nachAbbruch.map((x) => x.art))}; ${pc2Doppelt})`);
      await primary.ev('window.__kiVerzoegerung = 0; return 1;');
      // Primary danach frei: eine neue Suche vom PC2 läuft wieder durch
      await mausAuf(client, "return document.querySelector('[data-photo-search-run]');", 'Search (PC2) nach Abbruch');
      ok(await warteBis(client, q('[data-photo-search-results]'), 45000), 'P4-16 nach dem Abbruch ist der Primary wieder frei (neue Suche vom PC2 läuft durch)');
      await client.ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1;").catch(() => null);
    }
  }

  // ── P3 v0.8.119: nach einem App-Neustart wird das gespeicherte Bildurteil wiederverwendet ──
  {
    const altPid = startedPids().find((pid) => pid);
    primary.close(); primary = null;
    for (const pid of startedPids()) await closeTestWindow(pid, APP).catch(() => null);
    await waitTestImageGone('lataif.exe');
    primary = await attach(APP_CDP, APP, appEnv());
    await waitInvoke(primary);
    await hakenLegen(primary);
    await waitFor(primary, SHELL + ', input[type="password"]', 90000);
    if (!(await exists(primary, SHELL))) {
      await setVal(primary, 'input[type="email"]', OWNER_EMAIL);
      await setVal(primary, 'input[type="password"]', ONBOARD_PW);
      await primary.ev("document.querySelector('button[type=submit]')?.click(); return 1;");
    }
    await waitFor(primary, SHELL, 90000);
    await hakenLegen(primary);
    const s3 = await scanne();
    ok(!!altPid && s3.r === 'OK' && paarvergleiche(s3) === 0 && /AI checks: 0 new, 2 reused/.test(s3.text || '') && /Serpenti Gamma/.test(s3.text || ''),
      `P3-E5 nach App-Neustart: Urteil aus dem gespeicherten Cache, kein KI-Aufruf (${(s3.text || '').match(/AI checks:[^\n]*/)?.[0]})`);
    ok(s3.s1?.mode === 'incremental' && s3.s1.changed === 0 && s3.s1.comparisons === 0, `C2-E4 nach App-Neustart: Stufe-1-Stand übernommen, 0 Vergleiche (${S(s3.s1)})`);
    await spuelen(primary).catch(() => null);
    const rest = c1("job_id LIKE 'job-c1alt-%'");
    ok(rest === 0 && c1("job_id IN ('job-c1-schutz','job-c1-fehl','job-c1-jung')") === 3, `C1-E4 nach weiteren Starts: alle alten erledigten bereinigt, Geschütztes bleibt (${rest})`);
    // C2 — Bearbeitung eines relevanten Merkmals (Kategorie) mit echter Maus: nur dieser Artikel neu, Gruppe verschwindet / kommt zurück.
    const kategorie = async (id, name) => {
      const t = [];
      await gehFrisch(primary, '/collection/' + id + '?edit=1');
      t.push((await warteBis(primary, q('[data-save-product]'), 30000)) ? 'OK' : 'KEINE-MASKE');
      t.push(await mausAuf(primary, chipIn('#field-categoryId', name), 'Kategorie')); await sleep(600);
      // Ein Kategoriewechsel leert die Merkmale (gewollt) — Pflichtfelder neu wählen, wie ein Mitarbeiter.
      t.push(await mausAuf(primary, chipIn('#field-attr_item_type', 'Bracelet'), 'Item type')); await sleep(300);
      t.push(await mausAuf(primary, chipIn('#field-attr_karat', '18K Rose'), 'Karat')); await sleep(300);
      t.push(await maus(primary, '[data-save-product]'));
      const neuKat = name === 'Original Gold Jewelry' ? 'cat-original-gold-jewelry' : CAT;
      t.push((await warteAuf(() => { spuelen(primary).catch(() => null); return dbQ(BIZ_DB, 'SELECT category_id AS c FROM products WHERE id = ?', [id])[0]?.c === neuKat; }, 30000)) ? 'OK' : 'NICHT-GESPEICHERT');
      return alleOk(t);
    };
    const k1 = await kategorie(Dl, 'Original Gold Jewelry');
    const s4 = await scanne();
    ok(k1 === 'OK' && s4.s1?.mode === 'incremental' && s4.s1.changed === 1 && !/Serpenti Gamma/.test(s4.text || ''),
      `C2-E5 Delta in andere Kategorie bearbeitet: nur 1 Artikel neu verglichen, Gruppe Gamma/Delta entfällt (${k1}; ${S(s4.s1)})`);
    const k2 = await kategorie(Dl, 'Branded Gold Jewelry');
    const s5 = await scanne();
    ok(k2 === 'OK' && s5.s1?.mode === 'incremental' && s5.s1.changed === 1 && /Serpenti Gamma/.test(s5.text || '') && paarvergleiche(s5) === 0,
      `C2-E6 zurück bearbeitet: Gruppe wieder da, Urteil aus dem Cache, kein KI-Aufruf (${k2}; ${S(s5.s1)})`);
  }

  // ── P1: Datenordner-Sperre an der ECHTEN App (Datenordner = ${APP_DATA_DIR}) ──
  {
    const AKTIV = join(APP_DATA_DIR, 'LATAIF-AKTIV.lock'), SPERRE = join(APP_DATA_DIR, 'WARTUNG-LAEUFT.lock');
    const MS = join(process.cwd(), 'scripts', 'maint', 'manuelle-sicherung.mjs');
    const F16 = join(process.cwd(), 'scripts', 'maint', 'embedding-f16.mjs');
    const MOD = join(process.cwd(), 'scripts', 'maint', 'datenordner-sperre.mjs');
    const shaDb = () => createHash('sha256').update(readFileSync(BIZ_DB)).digest('hex');
    const belegt = () => { try { closeSync(openSync(AKTIV, 'r+')); return false; } catch (e) { return e.code === 'EBUSY' || e.code === 'EPERM'; } };
    ok(belegt(), 'P1-1 laufende App hält LATAIF-AKTIV.lock exklusiv');
    const sich = spawnSync(process.execPath, [MS, 'sichern', '--quelle', APP_DATA_DIR, '--ziel', RUN, '--name', '2026-12-01_e2e-sperre', '--ruhe-sekunden', '0', '--nur-pfad', join(RUN, 'x', 'lataif.exe')], { encoding: 'utf8' });
    ok(sich.status !== 0 && /LATAIF läuft/.test(sich.stderr + sich.stdout) && !existsSync(SPERRE), 'P1-2 Sicherung bei laufender App verweigert, keine Sperre zurückgelassen');
    const f16 = spawnSync(process.execPath, [F16, 'umstellen', '--db', BIZ_DB, '--bestaetigen', 'lataif.db'], { encoding: 'utf8' });
    ok(f16.status !== 0 && /LATAIF läuft/.test(f16.stdout + f16.stderr) && !existsSync(SPERRE), 'P1-3 embedding-f16 bei laufender App verweigert');
    // Primary + PC2 schließen (PC2 zuerst)
    const pids = startedPids();
    try { client?.close(); primary?.close(); } catch { /* zu */ }
    client = null; primary = null;
    for (const pid of pids.reverse()) { await closeTestWindow(pid, APP).catch(() => null); await closeTestWindow(pid, CLIENT_APP).catch(() => null); }
    await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
    ok(!belegt(), 'P1-4 nach dem Schließen ist der Datenordner frei');
    // Startzeit (warm): Prozessstart bis Anmeldemaske/Shell; danach geordnet schließen
    const startMs = [];
    const starte = async (stdio = 'ignore') => spawnTracked(APP, [], { env: appEnv(), stdio, detached: false });
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const kind = await starte();
      const c = await attachOnly(APP_CDP, 120000);
      await waitFor(c, SHELL + ', input[type="password"]', 90000);
      startMs.push(Math.round(performance.now() - t0));
      c.close(); await closeTestWindow(kind.pid, APP); await waitTestImageGone('lataif.exe');
    }
    MESSWERTE.push({ appStartWarmMs: startMs });
    ok(startMs.length === 3, `P1-5 App-Start bis zur ersten Maske gemessen (${startMs.join(' / ')} ms)`);
    // Wartungssperre liegt → die App startet nicht, die Datenbank bleibt unberührt
    const shaVor = shaDb();
    writeFileSync(SPERRE, JSON.stringify({ werkzeug: 'e2e-probe', stand: 'laeuft', pid: process.pid, rechner: os.hostname() }));
    {
      const kind = await starte(['ignore', 'pipe', 'pipe']);
      let err = ''; kind.stderr.on('data', (d) => { err += d; });
      const code = await new Promise((r) => { const t = setTimeout(() => r('LAEUFT'), 30000); kind.once('exit', (c) => { clearTimeout(t); r(c); }); });
      ok(code === 1 && /maintenance lock present/.test(err) && shaDb() === shaVor && !belegt(), `P1-6 Wartungssperre: App beendet sich sofort (Code ${code}), Datenbank unverändert`);
      if (code === 'LAEUFT') { killStarted(); await waitTestImageGone('lataif.exe'); }
    }
    rmSync(SPERRE);
    // Gleichzeitige Starts (App und Werkzeug im selben Augenblick): nie beide weiter
    const kindJs = `const S = await import(${S('file:///' + MOD.split('\\').join('/'))}); try { const h = S.wartungBeginnen(${S(APP_DATA_DIR)}, { werkzeug: 'e2e-gleichzeitig', stand: 'laeuft' }); console.log('GEWONNEN'); await new Promise((r) => setTimeout(r, 12000)); h.beenden(); } catch (e) { console.log('VERWEIGERT ' + e.message); }`;
    const ergebnisse = [];
    for (let i = 0; i < 4; i++) {
      // abwechselnd: Werkzeug und App im selben Augenblick / App zuerst, Werkzeug mitten in deren Start (0,3–1,5 s)
      const werkzeugStarten = () => spawnTracked(process.execPath, ['--input-type=module', '-e', kindJs], { stdio: ['ignore', 'pipe', 'pipe'] }, { node: process.execPath, app: APP, client: CLIENT_APP });
      let werkzeug, app;
      if (i % 2 === 0) { werkzeug = werkzeugStarten(); app = await starte(['ignore', 'pipe', 'pipe']); }
      else { app = await starte(['ignore', 'pipe', 'pipe']); await sleep([300, 1500][(i - 1) / 2] ?? 800); werkzeug = werkzeugStarten(); }
      let wOut = ''; werkzeug.stdout.on('data', (d) => { wOut += d; });
      const appCode = await new Promise((r) => { const t = setTimeout(() => r('LAEUFT'), 9000); app.once('exit', (c) => { clearTimeout(t); r(c); }); });
      await warteAuf(() => /GEWONNEN|VERWEIGERT/.test(wOut), 15000);
      const gewonnen = /GEWONNEN/.test(wOut);
      ergebnisse.push(`${gewonnen ? 'Werkzeug' : 'App'}(${appCode})`);
      ok(gewonnen ? appCode === 1 : appCode === 'LAEUFT', `P1-7.${i + 1} gleichzeitiger Start: genau einer läuft weiter (${gewonnen ? 'Werkzeug gewann, App beendet' : 'App gewann, Werkzeug verweigert'}: ${appCode})`);
      if (appCode === 'LAEUFT') { await closeTestWindow(app.pid, APP); }
      await new Promise((r) => (werkzeug.exitCode !== null ? r(0) : werkzeug.once('exit', r)));
      await waitTestImageGone('lataif.exe');
      ok(!existsSync(SPERRE) && !belegt(), `P1-7.${i + 1} danach keine Sperre übrig`);
    }
    MESSWERTE.push({ gleichzeitig: ergebnisse });
    // Recovery: Werkzeug hart abgestürzt → Sperre liegt, App startet nicht; derselbe Werkzeuglauf übernimmt und gibt frei
    const tot = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(SPERRE, JSON.stringify({ werkzeug: 'embedding-f16', stand: 'umstellen', pid: Number(tot), rechner: os.hostname() }));
    {
      const kind = await starte(['ignore', 'pipe', 'pipe']);
      const code = await new Promise((r) => { const t = setTimeout(() => r('LAEUFT'), 30000); kind.once('exit', (c) => { clearTimeout(t); r(c); }); });
      ok(code === 1, `P1-8 verwaiste Sperre nach Absturz: App startet nicht (${code})`);
      if (code === 'LAEUFT') { killStarted(); await waitTestImageGone('lataif.exe'); }
    }
    const rec = spawnSync(process.execPath, [F16, 'umstellen', '--db', BIZ_DB, '--bestaetigen', 'lataif.db'], { encoding: 'utf8' });
    ok(rec.status === 0 && !existsSync(SPERRE), `P1-9 Recovery: Werkzeug übernimmt die eigene verwaiste Sperre, läuft durch, gibt frei (${(rec.stdout.match(/"geaendert": \d+/) || [''])[0]})`);
    {
      const kind = await starte();
      const c = await attachOnly(APP_CDP, 120000);
      const da = await waitFor(c, SHELL + ', input[type="password"]', 90000).then(() => true).catch(() => false);
      ok(da && belegt(), 'P1-10 danach startet die App normal und hält den Datenordner');
      c.close(); await closeTestWindow(kind.pid, APP); await waitTestImageGone('lataif.exe');
    }
  }
  {
    const z = [...SPUELEN_MS].sort((a, b) => a - b);
    const med = z.length ? Math.round(z[Math.floor(z.length / 2)]) : null;
    MESSWERTE.push({ speichernMs: { n: z.length, p50: med, max: z.length ? Math.round(z[z.length - 1]) : null, dbBytes: existsSync(BIZ_DB) ? statSync(BIZ_DB).size : null } });
    ok(z.length > 0, `MESS Speichern (flush_database_now nach den Änderungen der Fälle): n=${z.length}, p50 ${med} ms, max ${z.length ? Math.round(z[z.length - 1]) : '-'} ms`);
  }
} catch (e) {
  FAIL++; fails.push('harness: ' + (e?.message ?? e)); console.error(e);
} finally {
  clearTimeout(WACHHUND);
  try { primary?.close(); client?.close(); } catch { /* zu */ }
  aufraeumen();
  await waitTestImageGone('lataif.exe').catch(() => null); await waitTestImageGone('lataif-e2e-client.exe').catch(() => null);
  try { rmSync(RUN, { recursive: true, force: true }); } catch { /* bleibt */ }
  try { mockServer && mockServer.close(); } catch { /* zu */ }
  console.log(`\nAI-OPT UI: ${PASS} passed, ${FAIL} failed`);
  console.log('MESSWERTE ' + JSON.stringify(MESSWERTE));
  if (FAIL > 0) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
}
