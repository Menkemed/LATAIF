// ════════════════════════════════════════════════════════════════════════════
// INVOICE-LINE-DESCRIPTION — Artikel-Description in der Hover-Karte der Artikelauswahl und im
// aufklappbaren Details-Bereich der Rechnungszeile (Neue Rechnung), Primary + PC2, echte Maus.
// Run: node test/e2e/invoice-line-description.e2e.mjs        (Bilder: LATAIF_SHOTS=<ordner>)
//
//   NORM  normale Description: in der Karte genau einmal, ganz, Karte im Fenster.
//   LANG  lange Description (≈ 700 Zeichen + ein 90-Zeichen-Wort ohne Leerzeichen): ganz, nichts
//         abgeschnitten, kein waagerechter Überlauf, Karte im Fenster.
//   LEER  ohne Description: kein Description-Feld.
//   DOPP  Description = Artikelname: nicht doppelt (wie auf der Rechnung, `extraDescription`).
//   NUR   Artikel ohne Specs, nur Description: der Details-Knopf ist da, der Bereich zeigt sie.
//   DET   Details ein → Description ganz; aus → weg.
//
// PROZESS-ISOLATION (Gerüst consignment-payout-a): beendet nur, was dieser Lauf gestartet hat oder was am EXAKTEN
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
const OWNER_PW = 'desc-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-line-desc', 'run-' + Date.now());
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
const NORM = '18K white gold case, diamond bezel 2.10 ct, box and papers, serviced 2025.';
const LANGWORT = 'REF-' + 'X9'.repeat(43);   // 90 Zeichen ohne Leerzeichen
const LANG = ('Full set from the original owner. Sapphire crystal, automatic movement with 70 h power reserve, '
  + 'bracelet sized for a 17.5 cm wrist with two spare links. Light hairlines on the clasp, no dents, no polishing. '
  + 'Warranty card dated March 2021, service papers from the authorised dealer, outer and inner box, hang tag and booklet. ').repeat(2)
  + LANGWORT + ' End of description.';
const ARTIKEL = [
  { id: 'hv-norm', brand: 'Patek', name: 'Nautilus Norm', sku: 'HV-NORM', cond: 'Pre-Owned', desc: NORM },
  { id: 'hv-lang', brand: 'Audemars', name: 'Royal Oak Lang', sku: 'HV-LANG', cond: 'Pre-Owned', desc: LANG },
  { id: 'hv-leer', brand: 'Omega', name: 'Speedmaster Leer', sku: 'HV-LEER', cond: 'Pre-Owned', desc: null },
  { id: 'hv-dopp', brand: 'Cartier', name: 'Tank Must Dopp', sku: 'HV-DOPP', cond: 'Pre-Owned', desc: 'Tank Must Dopp' },
  { id: 'hv-nur', brand: 'Tudor', name: 'Black Bay Nur', sku: null, cond: null, desc: 'Only a description, no specs.' },
];
const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branchId = db.prepare('SELECT id FROM branches LIMIT 1').get().id;
    const cat = (db.prepare("SELECT id FROM categories WHERE id = 'cat-watch'").get() || db.prepare('SELECT id FROM categories LIMIT 1').get()).id;
    const now = new Date().toISOString();
    for (const a of ARTIKEL) {
      const attrs = a.desc === null ? {} : { description: a.desc };
      db.prepare(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, condition, scope_of_delivery,
          purchase_price, purchase_currency, planned_sale_price, stock_status, tax_scheme, days_in_stock,
          quantity, images, attributes, source_type, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,'[]', 100,'BHD', 150,'in_stock','VAT_10',0, 1, '[]', ?, 'OWN', ?, ?)`)
        .run(a.id, branchId, cat, a.brand, a.name, a.sku, a.cond, JSON.stringify(attrs), now, now);
      db.prepare(`INSERT INTO stock_lots (id, branch_id, product_id, unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
        VALUES (?,?,?, 100, 1, 1, 'ACTIVE', ?, ?)`).run('lot-' + a.id, branchId, a.id, now, now);
    }
    db.prepare(`INSERT INTO customers (id, branch_id, first_name, last_name, phone, created_at, updated_at) VALUES ('hv-kunde', ?, 'Hover', 'Kunde', '+973 0000', ?, ?)`).run(branchId, now, now);
    db.prepare(`INSERT INTO offers (id, branch_id, offer_number, customer_id, status, subtotal, total, created_at, updated_at)
      VALUES ('hv-offer', ?, 'OFF-2026-09001', 'hv-kunde', 'draft', 450, 450, ?, ?)`).run(branchId, now, now);
    ['hv-lang', 'hv-nur', 'hv-leer'].forEach((pid, i) => db.prepare(`INSERT INTO offer_lines (id, offer_id, product_id, unit_price, tax_scheme, line_total, position)
      VALUES (?, 'hv-offer', ?, 150, 'VAT_10', 150, ?)`).run('hv-ol-' + i, pid, i + 1));
    return cat;
  } finally { db.close(); }
}

// ── Messen ───────────────────────────────────────────────────────────────────
const TRIGGER = '[data-ss-trigger="Pick product..."]';
/** Auswahl öffnen (Mausklick auf das Feld). */
async function oeffne(c) {
  if (await exists(c, '[data-ss-option]')) return 'OK';
  const r = await maus(c, TRIGGER);
  if (r !== 'OK') return r;
  return (await warte(c, `document.querySelector('[data-ss-option]')`, 8000)) ? 'OK' : 'KEINE-LISTE';
}
/** Echte Mausbewegung auf die Option (mouseenter wie eine Hand), dann die Karte messen. */
async function hover(c, id) {
  const p = await c.ev(`const e=document.querySelector('[data-ss-option="${id}"]'); if(!e) return null; e.scrollIntoView({block:'nearest'});
    const r=e.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };`);
  if (!p) return { fehler: 'OPTION-FEHLT' };
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: Math.max(2, p.y - 40) });
  await sleep(80);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
  const oben = await c.ev(`const t=document.elementFromPoint(${p.x}, ${p.y}); return !!t && !!t.closest('[data-ss-option="${id}"]');`);
  if (!oben) return { fehler: 'VERDECKT' };
  if (!(await warte(c, `document.querySelector('[data-hover-cost]')`, 5000))) return { fehler: 'KEINE-KARTE' };
  await sleep(250);
  return c.ev(`const kost=document.querySelector('[data-hover-cost]'); let k=kost; while (k && k.parentElement && k.parentElement !== document.body && getComputedStyle(k.parentElement).position !== 'fixed') k=k.parentElement;
    const r=k.getBoundingClientRect(); const d=k.querySelector('[data-hover-description]');
    const ueber=[k, ...k.querySelectorAll('*')].filter(e=>e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== 'visible' && getComputedStyle(e).textOverflow !== 'ellipsis').length;
    const titel=k.innerText;
    return { karten: document.querySelectorAll('[data-hover-cost]').length, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
      imFenster: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, fenster: [innerWidth, innerHeight],
      desc: d ? d.textContent : null, descVoll: d ? (d.scrollHeight <= d.clientHeight + 1 && d.scrollWidth <= d.clientWidth + 1) : null,
      descBreite: d ? [d.scrollWidth, d.clientWidth] : null, ueber, text: titel };`);
}
const vorkommen = (hay, nadel) => nadel ? hay.split(nadel).length - 1 : 0;

/** Artikel in Zeile 1 wählen (Mausklick auf die Option). */
async function waehleArtikel(c, id) {
  const r = await oeffne(c); if (r !== 'OK') return r;
  const k = await maus(c, `[data-ss-option="${id}"]`);
  if (k !== 'OK') return k;
  return (await warte(c, `!document.querySelector('[data-ss-option]')`, 5000)) ? 'OK' : 'LISTE-OFFEN';
}
const details = (c) => c.ev(`const p=document.querySelector('[data-line-details="0"]'); if(!p) return null;
  const d=p.querySelector('[data-line-description]'); const t=d ? d.lastElementChild : null; const panel=p.parentElement;
  return { desc: t ? t.textContent : null, voll: t ? (t.scrollWidth <= t.clientWidth + 1 && t.scrollHeight <= t.clientHeight + 1) : null,
    panelUeber: panel.scrollWidth > panel.clientWidth + 1, seitenUeber: document.documentElement.scrollWidth > innerWidth + 1,
    anzahl: document.querySelectorAll('[data-line-description]').length, text: p.innerText };`);

const detailsAt = (c, i) => c.ev(`const p=document.querySelector('[data-line-details="${i}"]'); if(!p) return null;
  const d=p.querySelector('[data-line-description]'); const t=d ? d.lastElementChild : null; const panel=p.parentElement;
  const specs=[...p.querySelectorAll('[data-line-spec]')].map(e => { const v=e.lastElementChild; return v.scrollWidth <= v.clientWidth + 1 && v.scrollHeight <= v.clientHeight + 1; });
  return { desc: t ? t.textContent : null, voll: t ? (t.scrollWidth <= t.clientWidth + 1 && t.scrollHeight <= t.clientHeight + 1) : null,
    panelUeber: panel.scrollWidth > panel.clientWidth + 1, seitenUeber: document.documentElement.scrollWidth > innerWidth + 1,
    anzahl: p.querySelectorAll('[data-line-description]').length, specs: specs.length, specsVoll: specs.every(Boolean), text: p.innerText };`);
const OFFER_FAELLE = [['hv-lang', norm(LANG), 'LANG'], ['hv-nur', 'Only a description, no specs.', 'NUR'], ['hv-leer', null, 'LEER']];
async function offerZeile(c, wo, maske, i, erwartet, name) {
  if (!(await warte(c, `document.querySelector('[data-line-toggle="${i}"]')`, 5000))) { ok(false, `${wo} ${maske} ${name} kein Details-Knopf`); return; }
  ok(!(await exists(c, `[data-line-details="${i}"]`)), `${wo} ${maske} ${name} zu Beginn zugeklappt`);
  const ein = await maus(c, `[data-line-toggle="${i}"]`) === 'OK' && await warte(c, `document.querySelector('[data-line-details="${i}"]')`, 3000);
  const d = await detailsAt(c, i);
  if (name === 'LANG') await foto(c, `${wo}-${maske.toLowerCase()}-details-lang`);
  ok(ein && d && (erwartet === null ? d.desc === null && d.anzahl === 0 : norm(d.desc) === erwartet && d.anzahl === 1 && d.voll),
    `${wo} ${maske} ${name} ${erwartet === null ? 'keine Description' : 'Description ganz, genau einmal'} (${d ? (d.desc || '').length + ' Zeichen' : 'kein Bereich'})`);
  ok(d && !d.panelUeber && !d.seitenUeber && d.specsVoll, `${wo} ${maske} ${name} Specs vollständig, kein Überlauf (${d && d.specs} Specs)`);
  if (name === 'LANG') ok(d && d.specs > 0, `${wo} ${maske} LANG Specs sichtbar`);
  ok(await maus(c, `[data-line-toggle="${i}"]`) === 'OK' && await warte(c, `!document.querySelector('[data-line-details="${i}"]')`, 3000), `${wo} ${maske} ${name} Details aus`);
}

async function pruefeApp(c, wo) {
  await c.send('Page.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await c.ev('window.alert = () => {}; window.confirm = () => true; return 1;');
  await geh(c, '/invoices/new');
  ok(await warte(c, `document.querySelector(${S(TRIGGER)})`, 30000), `${wo} Neue Rechnung offen, Artikelauswahl da`);
  ok(await oeffne(c) === 'OK', `${wo} Auswahl per Mausklick geöffnet`);
  ok(await warte(c, `${S(ARTIKEL.map((a) => a.id))}.every(id => document.querySelector('[data-ss-option="'+id+'"]'))`, 15000), `${wo} alle 5 Testartikel in der Liste`);

  // NORM
  const kn = await hover(c, 'hv-norm');
  await foto(c, `${wo}-hover-norm`);
  ok(kn.desc !== null && norm(kn.desc) === NORM && kn.karten === 1, `${wo} NORM Karte zeigt die Description (${kn.fehler || S(kn.desc)})`);
  ok(vorkommen(kn.text || '', NORM) === 1, `${wo} NORM genau einmal in der Karte`);
  ok(kn.imFenster && kn.descVoll && kn.ueber === 0, `${wo} NORM ganz, im Fenster, kein Überlauf (${S(kn.rect)} in ${S(kn.fenster)}, ueber ${kn.ueber})`);
  // LANG
  const kl = await hover(c, 'hv-lang');
  await foto(c, `${wo}-hover-lang`);
  ok(kl.desc !== null && norm(kl.desc) === norm(LANG), `${wo} LANG ganze Description, nichts gekürzt (${kl.fehler || (kl.desc || '').length + ' Zeichen von ' + norm(LANG).length})`);
  ok(kl.descVoll && kl.ueber === 0, `${wo} LANG langes Wort umbrochen, kein waagerechter Überlauf (${S(kl.descBreite)}, ueber ${kl.ueber})`);
  ok(kl.imFenster, `${wo} LANG Karte ganz im Fenster (${S(kl.rect)} in ${S(kl.fenster)})`);
  // LEER
  const ke = await hover(c, 'hv-leer');
  ok(!ke.fehler && ke.desc === null && ke.karten === 1, `${wo} LEER keine Description, Karte sonst da (${ke.fehler || 'ok'})`);
  // DOPP
  const kd = await hover(c, 'hv-dopp');
  ok(!kd.fehler && kd.desc === null && vorkommen(kd.text, 'Tank Must Dopp') === 1, `${wo} DOPP Description = Name: nicht doppelt (${kd.fehler || vorkommen(kd.text, 'Tank Must Dopp') + '×'})`);
  // Weg mit der Maus: die Karte verschwindet mit der Liste.
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 700, y: 40, button: 'left', clickCount: 1 });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 700, y: 40, button: 'left', clickCount: 1 });
  await warte(c, `!document.querySelector('[data-ss-option]')`, 3000);

  // DET — lange Description im Details-Bereich
  ok(await waehleArtikel(c, 'hv-lang') === 'OK', `${wo} DET LANG per Mausklick gewählt`);
  ok(!(await exists(c, '[data-line-details="0"]')), `${wo} DET zu Beginn zugeklappt`);
  ok(await maus(c, '[data-invoice-line-toggle="0"]') === 'OK' && await warte(c, `document.querySelector('[data-line-details="0"]')`, 3000), `${wo} DET Details ein (Mausklick)`);
  const dl = await details(c);
  await foto(c, `${wo}-details-lang`);
  ok(dl && norm(dl.desc) === norm(LANG) && dl.anzahl === 1, `${wo} DET LANG ganz, genau einmal (${dl ? (dl.desc || '').length + ' Zeichen' : 'kein Bereich'})`);
  ok(dl && dl.voll && !dl.panelUeber && !dl.seitenUeber, `${wo} DET LANG kein Abschneiden, kein Überlauf (${S(dl && { v: dl.voll, p: dl.panelUeber, s: dl.seitenUeber })})`);
  ok(await maus(c, '[data-invoice-line-toggle="0"]') === 'OK' && await warte(c, `!document.querySelector('[data-line-details="0"]')`, 3000), `${wo} DET Details aus (Mausklick) — Bereich weg`);
  // NORM / LEER / DOPP / NUR im Details-Bereich
  for (const [id, erwartet, name] of [['hv-norm', NORM, 'NORM'], ['hv-leer', null, 'LEER'], ['hv-dopp', null, 'DOPP'], ['hv-nur', 'Only a description, no specs.', 'NUR']]) {
    const w = await waehleArtikel(c, id);
    const knopf = await exists(c, '[data-invoice-line-toggle="0"]');
    if (!knopf) { ok(false, `${wo} DET ${name} kein Details-Knopf (${w})`); continue; }
    if (await exists(c, '[data-line-details="0"]')) await maus(c, '[data-invoice-line-toggle="0"]');
    await maus(c, '[data-invoice-line-toggle="0"]');
    await warte(c, `document.querySelector('[data-line-details="0"]')`, 3000);
    const d = await details(c);
    if (name === 'NUR') await foto(c, `${wo}-details-nur`);
    ok(w === 'OK' && d && (erwartet === null ? d.desc === null && d.anzahl === 0 : norm(d.desc) === erwartet && d.anzahl === 1 && d.voll),
      `${wo} DET ${name} ${erwartet === null ? 'keine Description im Bereich' : 'Description im Bereich'} (${w}, ${S(d && d.desc)})`);
    if (name === 'DOPP') ok(d && vorkommen(d.text, 'Tank Must Dopp') === 0, `${wo} DET DOPP Name steht nicht zusätzlich als Description`);
    await maus(c, '[data-invoice-line-toggle="0"]');
    await warte(c, `!document.querySelector('[data-line-details="0"]')`, 3000);
  }
  // EINKAUF + ORDER — derselbe Details-Bereich (gemeinsame Komponente): Specs vollständig + Description
  for (const [route, maske] of [['/purchases/new', 'EINKAUF'], ['/orders/new', 'ORDER']]) {
    await geh(c, route);
    ok(await warte(c, `document.querySelector('[data-line-source="0"]')`, 20000), `${wo} ${maske} Maske offen`);
    await setVal(c, '[data-line-source="0"]', 'existing');
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    ok(await warte(c, `document.querySelector(${S(TRIGGER)})`, 8000), `${wo} ${maske} Quelle Existing, Artikelauswahl da`);
    for (const [id, erwartet, name] of [['hv-lang', norm(LANG), 'LANG'], ['hv-nur', 'Only a description, no specs.', 'NUR'], ['hv-leer', null, 'LEER']]) {
      const w = await waehleArtikel(c, id);
      if (!(await warte(c, `document.querySelector('[data-line-toggle="0"]')`, 3000))) { ok(false, `${wo} ${maske} ${name} kein Details-Knopf (${w})`); continue; }
      if (await exists(c, '[data-line-details="0"]')) { await maus(c, '[data-line-toggle="0"]'); await warte(c, `!document.querySelector('[data-line-details="0"]')`, 3000); }
      const ein = await maus(c, '[data-line-toggle="0"]') === 'OK' && await warte(c, `document.querySelector('[data-line-details="0"]')`, 3000);
      const d = await details(c);
      const specs = await c.ev(`return [...document.querySelectorAll('[data-line-details="0"] [data-line-spec]')].map(e => { const v=e.lastElementChild; return { l: e.getAttribute('data-line-spec'), voll: v.scrollWidth <= v.clientWidth + 1 && v.scrollHeight <= v.clientHeight + 1 }; });`);
      if (name === 'LANG') await foto(c, `${wo}-${maske.toLowerCase()}-details-lang`);
      ok(w === 'OK' && ein && d && (erwartet === null ? d.desc === null && d.anzahl === 0 : norm(d.desc) === erwartet && d.anzahl === 1 && d.voll),
        `${wo} ${maske} ${name} ${erwartet === null ? 'keine Description' : 'Description ganz im Bereich'} (${w}, ${d ? (d.desc || '').length + ' Zeichen' : 'kein Bereich'})`);
      ok(d && !d.panelUeber && !d.seitenUeber && specs.every(x => x.voll), `${wo} ${maske} ${name} Specs vollständig, kein Überlauf (${specs.length} Specs)`);
      if (name === 'LANG') ok(specs.some(x => x.l === 'Condition' || x.l === 'Reference' || x.l === 'SKU') || specs.length > 0, `${wo} ${maske} LANG Specs sichtbar (${S(specs.map(x => x.l))})`);
      ok(await maus(c, '[data-line-toggle="0"]') === 'OK' && await warte(c, `!document.querySelector('[data-line-details="0"]')`, 3000), `${wo} ${maske} ${name} Details aus`);
    }
  }
  // OFFER — Angebotsansicht (Testangebot mit LANG/NUR/LEER)
  await geh(c, '/offers/hv-offer');
  ok(await warte(c, `document.querySelectorAll('[data-offer-line]').length === 3`, 20000), `${wo} OFFER Angebot mit 3 Zeilen offen`);
  for (let i = 0; i < OFFER_FAELLE.length; i++) await offerZeile(c, wo, 'OFFER', i, OFFER_FAELLE[i][1], OFFER_FAELLE[i][2]);
  // OFFER-NEU — Dialog „New Offer", Artikel per Mausklick gewählt
  await geh(c, '/offers');
  ok(await warte(c, `document.querySelector('[data-offer-new]')`, 20000) && await maus(c, '[data-offer-new]') === 'OK', `${wo} OFFER-NEU Dialog per Mausklick geöffnet`);
  const MS = '[data-ssm-trigger="Search products by brand, name, SKU..."]';
  ok(await warte(c, `document.querySelector(${S(MS)})`, 8000) && await maus(c, MS) === 'OK' && await warte(c, `document.querySelector('[data-ss-option="hv-lang"]')`, 8000), `${wo} OFFER-NEU Artikelliste offen`);
  for (const [id] of OFFER_FAELLE) { await maus(c, `[data-ss-option="${id}"]`); await sleep(150); }
  const kopf = await c.ev(`const e=[...document.querySelectorAll('*')].find(x => x.children.length === 0 && x.textContent.trim() === 'New Offer' && !x.closest('button')); if(!e) return null; const r=e.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };`);
  if (kopf) { await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: kopf.x, y: kopf.y, button: 'left', clickCount: 1 }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: kopf.x, y: kopf.y, button: 'left', clickCount: 1 }); }
  ok(await warte(c, `document.querySelectorAll('[data-offer-new-price]').length === 3`, 5000), `${wo} OFFER-NEU 3 Artikel gewählt`);
  for (let i = 0; i < OFFER_FAELLE.length; i++) await offerZeile(c, wo, 'OFFER-NEU', i, OFFER_FAELLE[i][1], OFFER_FAELLE[i][2]);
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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'Desc Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'Desc Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'Desc Admin');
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
  ok(!!cat, `SETUP 5 Testartikel mit Los angelegt (Kategorie ${cat})`);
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
  await pruefeApp(primary, 'PRIMARY');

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
  await pruefeApp(client, 'PC2');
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
if (FAIL > 0) { console.log(`\nFAIL — invoice line description: ${PASS} passed, ${FAIL} failed`); for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log(`\nPASS — invoice line description: ${PASS} passed, 0 failed`);
