// ════════════════════════════════════════════════════════════════════════════
// INVOICE-PICK-AVAILABILITY — Artikelauswahl ohne schon belegte Stücke (Invoice neu + Edit, Order) und interne
// VAT-Anzeige (Margin VAT, Total VAT (internal)) in „3 · PRICING" und Summary. Primary + PC2, echte Maus.
// Run: node test/e2e/invoice-pick-availability.e2e.mjs        (Bilder: LATAIF_SHOTS=<ordner>)
//
//   EINZEL  Einzelstück in Zeile 1 → in Zeile 2 nicht mehr wählbar; Zeile entfernt → wieder da.
//   MEHR    3 Stück: Zeile nimmt 2 → Rest „stock 1 (2 on this invoice)"; nimmt 3 → weg; wieder 2 → da.
//   LOSE    zwei Einkäufe je 1 Stück: zwei Zeilen bekommen zwei verschiedene Lose; dritte Zeile: weg.
//   EDIT    gespeicherte Zeile zählt nicht doppelt; neue Zeilen nur aus dem Rest.
//   ORDER   ein Artikel nur in einer Zeile.
//   OFFER   derselbe Artikel zwei Kunden angeboten (v0.8.128): nach dem ersten Angebot weiter wählbar.
//   VAT     Standard: wie bisher · Margin: + Margin VAT (internal) · gemischt: = Total VAT (internal) ·
//           ZERO und negative Marge: keine Zusatzzeile · VAT-Art-Wechsel und Menge: sofort.
//
// PROZESS-ISOLATION (Gerüst invoice-line-description): beendet nur, was dieser Lauf gestartet hat oder was am EXAKTEN
// Test-Pfad läuft. Ports 3011/9223/9224, Datenordner com.lataif.app.e2e(.client). Produktion, E:\LATAIF\Data und
// die Produktionsports werden nie berührt.
// ════════════════════════════════════════════════════════════════════════════
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { maus } from './_e2e-mouse.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, foreignProcesses, closeTestWindow, startedPids, clearTestClientPendingSaves } from './_e2e-process.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e';
const CLIENT_IDENT = 'com.lataif.app.e2e.client';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'pick-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-pick-avail', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const SEED = join(process.cwd(), 'src-tauri', 'target', 'debug', 'examples', 'e2e_scope_seed.exe');
const CLIENT_HOME = join(RUN, 'client-home');
const CLIENT_APPDATA = join(CLIENT_HOME, 'Roaming');
const SHOTS = process.env.LATAIF_SHOTS || '';

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  x ' + m); } return !!c; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const aufraeumen = () => { killStarted(); killTestImage('lataif.exe'); killTestImage('lataif-e2e-client.exe'); };
const WACHHUND = setTimeout(() => { console.log('  x ABBRUCH: Zeitgrenze'); aufraeumen(); process.exit(1); }, 30 * 60 * 1000);

const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const clientEnv = () => ({
  ...process.env,
  APPDATA: CLIENT_APPDATA, LOCALAPPDATA: join(CLIENT_HOME, 'Local'),
  TEMP: join(CLIENT_HOME, 'tmp'), TMP: join(CLIENT_HOME, 'tmp'),
  LATAIF_E2E_SYNC_PORT: String(PORT),
});

class CDP {
  constructor(u) {
    this.ws = new WebSocket(u); this.id = 0; this.p = new Map();
    this.ready = new Promise((a, b) => { this.ws.addEventListener('open', a); this.ws.addEventListener('error', b); });
    this.ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && this.p.has(m.id)) { const { res, rej } = this.p.get(m.id); this.p.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } });
  }
  async send(method, params = {}) { await this.ready; const id = ++this.id; return new Promise((res, rej) => { this.p.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(x) { const r = await this.send('Runtime.evaluate', { expression: `(async () => { ${x} })()`, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; }
  close() { try { this.ws.close(); } catch { /* zu */ } }
}
async function attachOnly(cdpPort, budget = 60000) {
  const end = Date.now() + budget;
  while (Date.now() < end) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      const p = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl);
      if (p) { const c = new CDP(p.webSocketDebuggerUrl); await c.send('Runtime.enable'); return c; }
    } catch { /* noch nicht oben */ }
    await sleep(500);
  }
  throw new Error('no CDP page on ' + cdpPort);
}
async function attach(cdpPort, exe, env) { spawnTracked(exe, [], { env, stdio: 'ignore', detached: true }).unref(); return attachOnly(cdpPort, 120000); }
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; const p=e.tagName==='SELECT'?HTMLSelectElement.prototype:(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype); Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
const click = (c, sel) => c.ev(`document.querySelector(${S(sel)})?.click(); return 1;`);
const clickText = (c, t) => c.ev(`[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)})?.click(); return 1;`);
async function waitFor(c, sel, t = 45000) {
  const end = Date.now() + t;
  while (Date.now() < end) { if (await exists(c, sel)) return true; await sleep(300); }
  throw new Error('waitFor ' + sel);
}
async function warte(c, x, t = 15000) { const e = Date.now() + t; while (Date.now() < e) { try { if (await c.ev(`return !!(${x});`)) return true; } catch { /* baut */ } await sleep(250); } return false; }
async function waitInvoke(c) { const e = Date.now() + 60000; while (Date.now() < e) { if (await c.ev('return !!(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);')) return; await sleep(400); } throw new Error('no invoke'); }
const SHELL = 'a[href="/settings"]';
const spuelen = (p) => p.ev('return await window.__TAURI_INTERNALS__.invoke("flush_database_now").catch((e)=>String(e));');
const geh = async (c, route) => { await c.ev(`history.pushState({}, '', '/tasks'); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`); await sleep(500); await c.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`); await sleep(900); };
async function foto(c, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const r = await c.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name + '.png'), Buffer.from(r.data, 'base64'));
}

// ── Die Artikel ──────────────────────────────────────────────────────────────
// ── Seed: je Rechner (p = Primary, c = PC2) ein eigener Satz, damit die gespeicherte Rechnung des einen den anderen nicht stört.
// eins  Einzelstück, MARGIN, Einstand 100, Preis 150 → Margin VAT 50·10/110 = 4.545
// drei  3 Stück auf einem Los, VAT_10, Preis 100
// zwei  2 Stück auf zwei Losen (je 1), VAT_10
// null  ZERO, 1 Stück · neg  MARGIN mit Einstand 500 > Preis 150 (negative Marge)
const SAETZE = ['p', 'c'];
const ART = (x) => [
  { id: x + '-eins', name: 'Eins ' + x, scheme: 'MARGIN', cost: 100, price: 150, lots: [1] },
  { id: x + '-drei', name: 'Drei ' + x, scheme: 'VAT_10', cost: 50, price: 100, lots: [3] },
  { id: x + '-zwei', name: 'Zwei ' + x, scheme: 'VAT_10', cost: 40, price: 80, lots: [1, 1] },
  { id: x + '-null', name: 'Null ' + x, scheme: 'ZERO', cost: 30, price: 60, lots: [1] },
  { id: x + '-neg', name: 'Neg ' + x, scheme: 'MARGIN', cost: 500, price: 150, lots: [1] },
];
function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branchId = db.prepare('SELECT id FROM branches LIMIT 1').get().id;
    const cat = (db.prepare("SELECT id FROM categories WHERE id = 'cat-watch'").get() || db.prepare('SELECT id FROM categories LIMIT 1').get()).id;
    const now = new Date().toISOString();
    for (const x of SAETZE) for (const a of ART(x)) {
      const qty = a.lots.reduce((s, n) => s + n, 0);
      db.prepare(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, condition, scope_of_delivery,
          purchase_price, purchase_currency, planned_sale_price, stock_status, tax_scheme, days_in_stock,
          quantity, images, attributes, source_type, created_at, updated_at)
        VALUES (?,?,?,'PickTest',?,?,'Pre-Owned','[]', ?,'BHD', ?,'in_stock',?,0, ?, '[]', '{}', 'OWN', ?, ?)`)
        .run(a.id, branchId, cat, a.name, a.id.toUpperCase(), a.cost, a.price, a.scheme, qty, now, now);
      a.lots.forEach((n, i) => db.prepare(`INSERT INTO stock_lots (id, branch_id, product_id, unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
        VALUES (?,?,?, ?, ?, ?, 'ACTIVE', ?, ?)`).run('lot-' + a.id + '-' + (i + 1), branchId, a.id, a.cost, n, n, new Date(Date.now() - (10 - i) * 86400000).toISOString(), now));
    }
    db.prepare(`INSERT INTO customers (id, branch_id, first_name, last_name, phone, created_at, updated_at) VALUES ('pa-kunde', ?, 'Pick', 'Kunde', '+973 0001', ?, ?)`).run(branchId, now, now);
    db.prepare(`INSERT INTO customers (id, branch_id, first_name, last_name, phone, created_at, updated_at) VALUES ('pa-kunde2', ?, 'Zweit', 'Kundin', '+973 0002', ?, ?)`).run(branchId, now, now);
    return cat;
  } finally { db.close(); }
}

// ── Helfer ───────────────────────────────────────────────────────────────────
const TRIGGER = '[data-ss-trigger="Pick product..."]';
async function ESC(c) {
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  // Eine offene Liste schließt bei mousedown außerhalb (wie ein Klick ins Leere).
  await c.ev("document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); return 1;");
  await sleep(300);
}
/** Das i-te Element einer Liste für einen echten Mausklick markieren. */
const markiere = (c, sel, i) => c.ev(`document.querySelectorAll('[data-e2e-m]').forEach(e => e.removeAttribute('data-e2e-m')); const e=[...document.querySelectorAll(${S(sel)})][${i}]; if(!e) return false; e.setAttribute('data-e2e-m','1'); return true;`);
async function mausNr(c, sel, i) { if (!(await markiere(c, sel, i))) return 'FEHLT:' + sel + '#' + i; return maus(c, '[data-e2e-m="1"]'); }
const zeilen = (c) => c.ev(`return document.querySelectorAll(${S(TRIGGER)}).length;`);
/** Auswahl der Zeile i per Maus öffnen und die Optionen (id → Text) lesen; danach schließen. */
async function optionen(c, i) {
  await ESC(c);
  const r = await mausNr(c, TRIGGER, i);
  if (r !== 'OK') return { fehler: r };
  if (!(await warte(c, `document.querySelector('[data-ss-option]')`, 8000))) return { fehler: 'KEINE-LISTE' };
  await sleep(200);
  const o = await c.ev(`return Object.fromEntries([...document.querySelectorAll('[data-ss-option]')].map(e => [e.getAttribute('data-ss-option'), e.innerText.replace(/\\s+/g, ' ')]));`);
  await ESC(c);
  return o;
}
async function waehle(c, i, id) {
  await ESC(c);
  const r = await mausNr(c, TRIGGER, i); if (r !== 'OK') return r;
  if (!(await warte(c, `document.querySelector('[data-ss-option="${id}"]')`, 8000))) { await ESC(c); return 'NICHT-IN-LISTE:' + id; }
  const k = await maus(c, `[data-ss-option="${id}"]`);
  await sleep(400);
  return k;
}
async function knopf(c, text) {
  await c.ev(`document.querySelectorAll('[data-e2e-k]').forEach(e => e.removeAttribute('data-e2e-k')); const b=[...document.querySelectorAll('button')].find(x => x.textContent.trim() === ${S(text)}); if (b) b.setAttribute('data-e2e-k','1'); return 1;`);
  const r = await maus(c, '[data-e2e-k="1"]');
  await sleep(400);
  return r;
}
/** Menge der Zeile i tippen (Mausklick ins Feld, markieren, Zahl per Tastatur). */
async function menge(c, i, n) {
  const r = await maus(c, `[data-invoice-line-qty="${i}"]`); if (r !== 'OK') return r;
  await c.ev(`document.querySelector('[data-invoice-line-qty="${i}"]').select(); return 1;`);
  await c.send('Input.insertText', { text: String(n) });
  await sleep(400);
  return (await c.ev(`return document.querySelector('[data-invoice-line-qty="${i}"]').value;`)) === String(n) ? 'OK' : 'WERT';
}
async function entferne(c, i) { const r = await mausNr(c, 'button[title="Diese Zeile entfernen"]', i); await sleep(400); return r; }
const zahl = (t) => { const m = String(t || '').match(/(-?[\d,]+\.\d+)/); return m ? Number(m[1].replace(/,/g, '')) : null; };
const anzeige = (c) => c.ev(`const t = (s) => { const e=document.querySelector(s); return e ? e.innerText.replace(/\\s+/g,' ') : null; };
  return { mv: t('[data-invoice-margin-vat]'), tot: t('[data-invoice-vat-combined]'), smv: t('[data-invoice-summary-margin-vat]'), stot: t('[data-invoice-summary-vat-combined]') };`);
const lose = (c) => c.ev(`return [...document.querySelectorAll('select[title="Pick which stock lot (charge) is being sold"]')].map(s => ({ v: s.value, t: [...s.options].map(o => o.text).join(' | ') }));`);
const near = (a, b) => a !== null && Math.abs(a - b) < 0.0015;
async function neueRechnung(c) {
  await geh(c, '/invoices/new');
  return warte(c, `document.querySelector(${S(TRIGGER)}) && document.querySelector('[data-invoice-save]')`, 30000);
}

async function pruefeApp(c, wo, x) {
  await c.send('Page.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await c.ev('window.alert = () => {}; window.confirm = () => true; return 1;');
  const id = (n) => x + '-' + n;
  const eigene = (o) => Object.keys(o).filter((k) => k.startsWith(x + '-')).join(',');

  // ── EINZEL + VAT nur Margin
  ok(await neueRechnung(c), `${wo} Neue Rechnung offen`);
  ok(await waehle(c, 0, id('eins')) === 'OK', `${wo} EINZEL Zeile 1: Einzelstück per Maus gewählt`);
  let a = await anzeige(c);
  ok(near(zahl(a.mv), 4.545) && a.tot === null && near(zahl(a.smv), 4.545) && a.stot === null,
    `${wo} VAT nur Margin: + Margin VAT (internal) 4.545 in Pricing + Summary, keine Total-Zeile (${S(a)})`);
  ok(/Margin VAT \(internal\)/.test(a.mv || ''), `${wo} VAT Margin-Zeile als intern gekennzeichnet`);
  ok(await knopf(c, 'Add Product') === 'OK' && await zeilen(c) === 2, `${wo} Add Product → 2 Zeilen`);
  let o = await optionen(c, 1);
  ok(!o.fehler && !(id('eins') in o) && (id('drei') in o), `${wo} EINZEL in Zeile 2 nicht mehr wählbar, andere schon (${o.fehler || eigene(o)})`);
  o = await optionen(c, 0);
  ok(!o.fehler && (id('eins') in o), `${wo} EINZEL eigene Zeile behält ihren Artikel`);

  // ── MEHR + VAT gemischt
  { const w = await waehle(c, 1, id('drei')); const m = await menge(c, 1, 2); ok(w === 'OK' && m === 'OK', `${wo} MEHR Zeile 2: 3-Stück-Artikel, Menge 2 (${w}/${m})`); }
  a = await anzeige(c);
  ok(near(zahl(a.mv), 4.545) && near(zahl(a.tot), 20 + 4.545) && near(zahl(a.stot), 20 + 4.545),
    `${wo} VAT gemischt: = Total VAT (internal) 20 + 4.545 (${S(a)})`);
  ok(/Total VAT \(internal\)/.test(a.tot || '') && /Total VAT \(internal\)/.test(a.stot || ''), `${wo} VAT Total als intern gekennzeichnet (Pricing + Summary)`);
  await foto(c, `${wo}-vat-gemischt`);
  ok(await knopf(c, 'Add Product') === 'OK' && await zeilen(c) === 3, `${wo} dritte Zeile`);
  o = await optionen(c, 2);
  ok(!o.fehler && /stock 1 \(2 on this invoice\)/.test(o[id('drei')] || ''), `${wo} MEHR Rest 1 angezeigt (${o.fehler || o[id('drei')]})`);
  ok(await menge(c, 1, 3) === 'OK', `${wo} MEHR Menge 3`);
  a = await anzeige(c);
  ok(near(zahl(a.tot), 30 + 4.545), `${wo} VAT folgt der Menge sofort (${a.tot})`);
  o = await optionen(c, 2);
  ok(!o.fehler && !(id('drei') in o), `${wo} MEHR alle 3 belegt → nicht mehr wählbar`);
  ok(await menge(c, 1, 2) === 'OK', `${wo} MEHR Menge zurück auf 2`);
  o = await optionen(c, 2);
  ok(!o.fehler && (id('drei') in o), `${wo} MEHR nach Reduzieren wieder wählbar`);

  // ── VAT-Art-Wechsel: Zeile 2 auf Margin; der Kundenbetrag 220 bleibt → Margin VAT sofort 4.545 + (220 − 100) × 10/110 = 15.454
  ok(await setVal(c, '[data-invoice-line-scheme="1"]', 'MARGIN') === 'OK', `${wo} VAT-Art Zeile 2 → Margin`);
  await sleep(400);
  a = await anzeige(c);
  ok(near(zahl(a.mv), 15.454) && a.tot === null, `${wo} VAT-Art-Wechsel sofort: nur Margin (${a.mv}), keine Total-Zeile`);
  await setVal(c, '[data-invoice-line-scheme="1"]', 'auto'); await sleep(300);

  // ── Entfernen: Zeile 1 (Einzelstück) weg → wieder wählbar, Margin-Zeile weg
  ok(await entferne(c, 0) === 'OK' && await zeilen(c) === 2, `${wo} EINZEL Zeile 1 entfernt`);
  o = await optionen(c, 1);
  a = await anzeige(c);
  ok(!o.fehler && (id('eins') in o), `${wo} EINZEL nach Entfernen wieder wählbar`);
  ok(a.mv === null && a.tot === null && a.smv === null && a.stot === null, `${wo} VAT nur Standard: bisherige Darstellung, keine Zusatzzeile`);

  // ── LOSE: zwei Einkäufe je 1 Stück
  ok(await waehle(c, 1, id('zwei')) === 'OK', `${wo} LOSE Zeile: Artikel mit zwei Losen`);
  ok(await knopf(c, 'Add Product') === 'OK', `${wo} LOSE weitere Zeile`);
  ok(await waehle(c, 2, id('zwei')) === 'OK', `${wo} LOSE derselbe Artikel ein zweites Mal wählbar (2 Stück)`);
  const l = await lose(c);
  ok(l.length === 2 && l[0].v && l[1].v && l[0].v !== l[1].v, `${wo} LOSE zwei Zeilen → zwei verschiedene Lose (${S(l.map((z) => z.v))})`);
  ok(l.length === 2 && /0 free/.test(l[1].t), `${wo} LOSE Los-Auswahl zeigt das andere Los als 0 free (${l[1] && l[1].t})`);
  ok(await knopf(c, 'Add Product') === 'OK', `${wo} LOSE vierte Zeile`);
  o = await optionen(c, 3);
  ok(!o.fehler && !(id('zwei') in o), `${wo} LOSE beide Stücke belegt → nicht mehr wählbar`);
  await foto(c, `${wo}-lose`);

  // ── ZERO und negative Marge: keine Zusatzzeile
  ok(await neueRechnung(c) && await waehle(c, 0, id('null')) === 'OK', `${wo} ZERO-Artikel gewählt`);
  a = await anzeige(c);
  ok(a.mv === null && a.tot === null, `${wo} VAT ZERO: keine Zusatzzeile`);
  ok(await waehle(c, 0, id('neg')) === 'OK', `${wo} Artikel mit negativer Marge gewählt`);
  a = await anzeige(c);
  ok(a.mv === null && a.tot === null, `${wo} VAT negative Marge: Margin VAT 0, keine Zusatzzeile (erwartet)`);

  // ── EDIT: Rechnung mit 1 von 3 Stück speichern (Zahlung später), dann ändern
  ok(await neueRechnung(c), `${wo} EDIT neue Rechnung`);
  ok(await waehle(c, 0, id('drei')) === 'OK', `${wo} EDIT 3-Stück-Artikel, Menge 1`);
  {
    await ESC(c);
    const r = await mausNr(c, '[data-ss-trigger="Search clients..."]', 0);
    const k = r === 'OK' && await warte(c, `document.querySelector('[data-ss-option="pa-kunde"]')`, 8000) ? await maus(c, '[data-ss-option="pa-kunde"]') : r;
    ok(k === 'OK', `${wo} EDIT Kunde gewählt (${k})`);
  }
  await sleep(300);
  ok(await maus(c, '[data-invoice-pay-later]') === 'OK', `${wo} EDIT Zahlung später`);
  await sleep(300);
  ok(await maus(c, '[data-invoice-save]') === 'OK', `${wo} EDIT Speichern per Mausklick`);
  const gespeichert = await warte(c, `/^\\/invoices\\/[^/]+$/.test(location.pathname) && location.pathname !== '/invoices/new'`, 20000);
  const invId = gespeichert ? await c.ev(`return location.pathname.split('/')[2];`) : null;
  ok(!!invId, `${wo} EDIT Rechnung angelegt (${invId})`);
  if (invId) {
    await geh(c, `/invoices/${invId}/edit`);
    ok(await warte(c, `document.querySelector('[data-invoice-line-qty="0"]') && document.querySelector('[data-invoice-save]')`, 30000), `${wo} EDIT Maske offen`);
    await sleep(1200);
    ok(await knopf(c, 'Add Product') === 'OK', `${wo} EDIT Add Product`);
    o = await optionen(c, 1);
    ok(!o.fehler && /stock 2\b/.test(o[id('drei')] || '') && !/on this invoice\)/.test(o[id('drei')] || ''),
      `${wo} EDIT gespeicherte Zeile zählt nicht doppelt: Rest 2 (${o.fehler || o[id('drei')]})`);
    ok(await waehle(c, 1, id('drei')) === 'OK' && await menge(c, 1, 2) === 'OK', `${wo} EDIT neue Zeile nimmt die 2 übrigen`);
    ok(await knopf(c, 'Add Product') === 'OK', `${wo} EDIT dritte Zeile`);
    o = await optionen(c, 2);
    ok(!o.fehler && !(id('drei') in o), `${wo} EDIT Rest ausgeschöpft → nicht mehr wählbar`);
    await foto(c, `${wo}-edit`);
  }

  // ── ORDER: ein Artikel nur in einer Zeile
  await geh(c, '/orders/new');
  ok(await warte(c, `document.querySelector(${S(TRIGGER)})`, 30000), `${wo} ORDER Maske offen`);
  ok(await waehle(c, 0, id('drei')) === 'OK', `${wo} ORDER Zeile 1 Artikel gewählt`);
  ok(await knopf(c, 'Add Item') === 'OK' && await zeilen(c) === 2, `${wo} ORDER Add Item`);
  o = await optionen(c, 1);
  ok(!o.fehler && !(id('drei') in o) && (id('eins') in o), `${wo} ORDER Artikel der anderen Zeile nicht wählbar (${o.fehler || eigene(o)})`);
  // ── OFFER (v0.8.128): derselbe Artikel zwei Kunden anbieten — nach dem ersten Angebot bleibt er in der Auswahl.
  const MS = '[data-ssm-trigger="Search products by brand, name, SKU..."]';
  const KS = '[data-ss-trigger="Search clients by name, company, phone..."]';
  async function neuesAngebot(kunde) {
    await geh(c, '/offers');
    const r = [];
    r.push(await warte(c, `document.querySelector('[data-offer-new]')`, 20000) ? await maus(c, '[data-offer-new]') : 'KEIN-KNOPF');
    r.push(await warte(c, `document.querySelector(${S(KS)})`, 8000) ? await maus(c, KS) : 'KEINE-KUNDENWAHL');
    r.push(await warte(c, `document.querySelector('[data-ss-option="${kunde}"]')`, 8000) ? await maus(c, `[data-ss-option="${kunde}"]`) : 'KUNDE-FEHLT');
    await sleep(300);
    r.push(await maus(c, MS));
    const da = await warte(c, `document.querySelector('[data-ss-option="${id('null')}"]')`, 8000);
    r.push(da ? await maus(c, `[data-ss-option="${id('null')}"]`) : 'ARTIKEL-FEHLT');
    // Liste schließen: Mausklick auf den Dialogtitel (wie invoice-line-description), nicht Escape (schlösse den Dialog).
    const kopf = await c.ev(`const e=[...document.querySelectorAll('*')].find(x => x.children.length === 0 && x.textContent.trim() === 'New Offer' && !x.closest('button')); if(!e) return null; const r=e.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };`);
    if (kopf) { await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: kopf.x, y: kopf.y, button: 'left', clickCount: 1 }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: kopf.x, y: kopf.y, button: 'left', clickCount: 1 }); }
    await sleep(300);
    r.push(await warte(c, `document.querySelectorAll('[data-offer-new-price]').length === 1`, 5000) ? 'OK' : 'KEINE-ZEILE');
    r.push(await maus(c, '[data-offer-create-save]'));
    r.push(await warte(c, `!document.querySelector('[data-offer-create-save]')`, 15000) ? 'OK' : 'DIALOG-OFFEN');
    return r.every((x) => x === 'OK') ? 'OK' : r.join(',');
  }
  const erstes = await neuesAngebot('pa-kunde');
  ok(erstes === 'OK', `${wo} OFFER erstes Angebot (Kunde 1) gespeichert (${erstes})`);
  const zweites = await neuesAngebot('pa-kunde2');
  ok(zweites === 'OK', `${wo} OFFER derselbe Artikel im zweiten Angebot wählbar und gespeichert (Kunde 2) (${zweites})`);
  await geh(c, '/offers');
  ok(await warte(c, `[...document.querySelectorAll('[data-offer-row-send]')].length >= 2`, 15000), `${wo} OFFER beide Angebote in der Liste`);
  await foto(c, `${wo}-offer-zwei`);

  // ── OFFER-LISTE Layout: Knöpfe der Status-Spalte nie über dem Datum — breit und schmal.
  const layout = () => c.ev(`return [...document.querySelectorAll('[data-offer-row-status]')].map(s => {
    const id = s.getAttribute('data-offer-row-status'); const d = document.querySelector('[data-offer-row-date="' + id + '"]');
    const rechts = Math.max(...[...s.children].map(k => k.getBoundingClientRect().right));
    const dr = d.getBoundingClientRect();
    return { ueber: rechts > dr.left + 0.5, datumVoll: d.scrollWidth <= d.clientWidth + 1 };
  });`);
  for (const breite of [1400, 1000]) {
    await c.send('Emulation.setDeviceMetricsOverride', { width: breite, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(600);
    const l = await layout();
    const seite = await c.ev('return document.documentElement.scrollWidth <= innerWidth + 1;');
    ok(l.length >= 2 && l.every((z) => !z.ueber && z.datumVoll) && seite, `${wo} OFFER-LISTE ${breite}px: Knöpfe überlappen das Datum nicht, Datum ganz (${S(l)})`);
    await foto(c, `${wo}-offer-liste-${breite}`);
  }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });

  // ── OFFER LÖSCHEN über die Oberfläche (nur Primary; PC2: Knopf gesperrt — Löschen ist Primary-only).
  const zeilenMit = () => c.ev(`return [...document.querySelectorAll('[data-offer-row-delete]')].map(b => ({ id: b.getAttribute('data-offer-row-delete'), text: b.parentElement.parentElement.innerText, gesperrt: b.disabled }));`);
  const z = (await zeilenMit()).filter((r) => /Pick Kunde|Zweit Kundin/.test(r.text));
  const eins = z.find((r) => /Zweit Kundin/.test(r.text)), zwei = z.find((r) => /Pick Kunde/.test(r.text));
  if (wo === 'PRIMARY') {
    // Der durable Stand auf der Platte (das Speichern ist asynchron): bis zu 10 s auf den erwarteten Wert warten,
    // dann den gelesenen melden. Zusätzlich der Stand im Speicher der App (sofort gültig).
    const platte = async (pid) => { await spuelen(c).catch(() => null); const d = new DatabaseSync(BIZ_DB, { readOnly: true }); try { return d.prepare('SELECT stock_status AS s FROM products WHERE id = ?').get(pid)?.s; } finally { d.close(); } };
    const stand = async (pid, erwartet) => { const end = Date.now() + 10000; let s = await platte(pid); while (s !== erwartet && Date.now() < end) { await sleep(500); s = await platte(pid); } return s; };
    ok(await stand(id('null'), 'offered') === 'offered', `${wo} OFFER Artikel nach zwei Angeboten offered`);
    ok(!!eins && await maus(c, `[data-offer-row-delete="${eins.id}"]`) === 'OK' && await warte(c, `!document.querySelector('[data-offer-row-delete="${eins.id}"]')`, 10000),
      `${wo} OFFER erstes Angebot per Mausklick gelöscht`);
    const nachEins = await stand(id('null'), 'offered');
    ok(nachEins === 'offered', `${wo} OFFER weiteres offenes Angebot: Artikel bleibt offered (${nachEins})`);
    ok(!!zwei && await maus(c, `[data-offer-row-delete="${zwei.id}"]`) === 'OK' && await warte(c, `!document.querySelector('[data-offer-row-delete="${zwei.id}"]')`, 10000),
      `${wo} OFFER letztes Angebot per Mausklick gelöscht`);
    const nachZwei = await stand(id('null'), 'in_stock');
    ok(nachZwei === 'in_stock', `${wo} OFFER letztes Angebot gelöscht: Artikel wieder in_stock (${nachZwei})`);
    // Verkauft/gebunden bleibt unberührt: geprüft in test/r6e/offer-parity.test.ts §8 (Löschen nach Verkauf).
  } else {
    ok(!!eins && eins.gesperrt && !!zwei && zwei.gesperrt, `${wo} OFFER Löschen auf PC2 gesperrt (Primary-only, unverändert)`);
  }
  await c.send('Emulation.clearDeviceMetricsOverride');
}

let primary = null, client = null;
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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'Pick Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'Pick Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'Pick Admin');
    await setVal(primary, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
    await setVal(primary, 'input[placeholder="Choose a password"]', ONBOARD_PW);
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="10"]');
    await setVal(primary, 'input[placeholder="10"]', '10');
    await primary.ev("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;");
  }
  await waitFor(primary, SHELL, 60000);
  await spuelen(primary).catch(() => null);
  await sleep(1200);
  const onboardingPid = startedPids().pop();
  primary.close(); primary = null;
  await closeTestWindow(onboardingPid, APP); await waitTestImageGone('lataif.exe');
  const cat = seed();
  ok(!!cat, `SETUP Testartikel mit Losen angelegt (Kategorie ${cat})`);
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
  await primary.ev('return await window.__TAURI_INTERNALS__.invoke("sync_server_start", {}).catch((e)=>String(e));').catch(() => null);
  {
    const end = Date.now() + 60000; let oben = false;
    while (Date.now() < end) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) { oben = true; break; } } catch { /* noch nicht */ } await sleep(500); }
    ok(oben, 'SETUP der Primary antwortet auf dem Netz');
  }

  console.log('── Primary');
  await pruefeApp(primary, 'PRIMARY', 'p');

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
  ok(true, 'SETUP PC2 ohne Datenbank verbunden und angemeldet');
  console.log('── PC2');
  await pruefeApp(client, 'PC2', 'c');
  ok(!existsSync(join(CLIENT_APPDATA, CLIENT_IDENT, 'lataif.db')), 'PC2 hat keine eigene Geschäftsdatenbank');
  const fremdNachher = foreignProcesses('lataif.exe').map((p) => p.pid).sort();
  ok(S(fremdNachher.filter((p) => fremdVorher.includes(p))) === S(fremdVorher), 'ISOLATION fremde lataif.exe unberührt');
  if (SHOTS) console.log('  Bilder: ' + SHOTS);
} catch (e) {
  FAIL++; fails.push('ABBRUCH: ' + String(e && e.stack ? e.stack : e)); console.log('  x ABBRUCH: ' + String(e && e.stack ? e.stack : e));
} finally {
  try { primary?.close(); } catch { /* zu */ }
  try { client?.close(); } catch { /* zu */ }
  aufraeumen(); await waitTestImageGone('lataif.exe'); await waitTestImageGone('lataif-e2e-client.exe');
  clearTimeout(WACHHUND);
}
if (FAIL > 0) { console.log(`\nFAIL — invoice pick availability: ${PASS} passed, ${FAIL} failed`); for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log(`\nPASS — invoice pick availability: ${PASS} passed, 0 failed`);
