// ════════════════════════════════════════════════════════════════════════════
// HOVER-FIT — gemeinsame Positionierung der Artikel-Hover-Karten (`src/components/ui/floating-fit.ts`) in den neu
// angeschlossenen Bereichen, Primary + PC2, echte Maus. Run: node test/e2e/hover-fit.e2e.mjs  (Bilder: LATAIF_SHOTS=<ordner>)
//
//   INV   Collections → „Stock Check": Maus über eine Zeile (auch ganz rechts/unten) → Karte ganz im Fenster.
//   AGT   Agents → „New Transfer": Maus über ein Stück → Karte ganz im Fenster.
//   TRD   Transfer-Detail: die eingebettete Karte zeigt die lange Description ganz, ohne waagerechten Überlauf.
//   HOCH  kleines Fenster (1400 × 520): die Karte ist höher als das Fenster → auf Fensterhöhe begrenzt, scrollt innen,
//         das Mausrad dreht die Karte; der Inhalt bleibt vollständig (nichts gekürzt).
//   PICK  Auswahlliste der Neuen Rechnung (SearchSelect, jetzt auch über die gemeinsame Regel) im kleinen Fenster.
//
// PROZESS-ISOLATION wie consignment-payout-a: nur eigene Prozesse/exakter Test-Pfad, Ports 3011/9223/9224,
// Datenordner com.lataif.app.e2e(.client). Produktion, E:\LATAIF\Data, 3001/3443 werden nie berührt.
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
const OWNER_PW = 'fit-owner-' + Math.random().toString(36).slice(2);

const RUN = join(os.tmpdir(), 'lataif-hover-fit', 'run-' + Date.now());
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
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; const p=e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(p,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'OK';`);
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
const fenster = (c, w, h) => c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
const esc = async (c) => {
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
};

// ── Artikel ──────────────────────────────────────────────────────────────────
const LANGWORT = 'REF-' + 'X9'.repeat(43);
const LANG = ('Full set from the original owner. Sapphire crystal, automatic movement with 70 h power reserve, '
  + 'bracelet sized for a 17.5 cm wrist with two spare links. Light hairlines on the clasp, no dents, no polishing. '
  + 'Warranty card dated March 2021, service papers from the authorised dealer, outer and inner box, hang tag and booklet. ').repeat(2)
  + LANGWORT + ' End of description.';
const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const ARTIKEL = [
  { id: 'fit-lang', brand: 'Audemars', name: 'Royal Oak Fit', sku: 'FIT-LANG', desc: LANG, status: 'in_stock' },
  { id: 'fit-kurz', brand: 'Omega', name: 'Seamaster Fit', sku: 'FIT-KURZ', desc: 'Steel, blue dial.', status: 'in_stock' },
  { id: 'fit-tr', brand: 'Rolex', name: 'Daytona Transfer Fit', sku: 'FIT-TR', desc: LANG, status: 'with_agent' },
];

function seed() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branchId = db.prepare('SELECT id FROM branches LIMIT 1').get().id;
    const owner = db.prepare('SELECT id FROM users ORDER BY created_at LIMIT 1').get().id;
    const cat = (db.prepare("SELECT id FROM categories WHERE id = 'cat-watch'").get() || db.prepare('SELECT id FROM categories LIMIT 1').get()).id;
    const now = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF');
    for (const a of ARTIKEL) {
      db.prepare(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, condition, scope_of_delivery,
          purchase_price, purchase_currency, planned_sale_price, stock_status, tax_scheme, days_in_stock,
          quantity, images, attributes, source_type, created_at, updated_at)
        VALUES (?,?,?,?,?,?,'Pre-Owned','[]', 100,'BHD', 150, ?,'VAT_10',0, 1, '[]', ?, 'OWN', ?, ?)`)
        .run(a.id, branchId, cat, a.brand, a.name, a.sku, a.status, JSON.stringify({ description: a.desc }), now, now);
      db.prepare(`INSERT INTO stock_lots (id, branch_id, product_id, unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
        VALUES (?,?,?, 100, 1, 1, 'ACTIVE', ?, ?)`).run('lot-' + a.id, branchId, a.id, now, now);
    }
    db.prepare(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
      VALUES ('fit-agent', ?, 'Ali', 'Agent', 'BH', 'en', 'NONE', '[]', 'PRIVATE', 'active', ?, ?)`).run(branchId, now, now);
    // Ein bestehender Transfer (nur zum Ansehen der eingebetteten Karte im Transfer-Detail).
    const cols = db.prepare('PRAGMA table_info(agent_transfers)').all();
    const werte = { id: 'fit-transfer', branch_id: branchId, transfer_number: 'TRF-FIT-1', agent_id: 'fit-agent', product_id: 'fit-tr',
      agent_price: 200, commission_rate: 0, status: 'transferred', transferred_at: now, created_at: now, updated_at: now, created_by: owner };
    for (const c of cols) if (c.notnull && c.dflt_value === null && !c.pk && werte[c.name] === undefined) werte[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : '';
    const namen = Object.keys(werte).filter((k) => cols.some((c) => c.name === k));
    db.prepare(`INSERT INTO agent_transfers (${namen.join(',')}) VALUES (${namen.map(() => '?').join(',')})`).run(...namen.map((k) => werte[k]));
    db.exec('PRAGMA foreign_keys = ON');
  } finally { db.close(); }
}

// ── Messen ───────────────────────────────────────────────────────────────────
/** Maus auf (x, y) bewegen (über einen Zwischenpunkt, damit mouseenter feuert). */
async function mausAuf(c, x, y) {
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.max(2, x - 30), y: Math.max(2, y - 20) });
  await sleep(60);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
}
/** Punkt in einem Element (Bruchteil fx/fy der Breite/Höhe), vorher ins Bild gerollt. */
const punkt = (c, sel, fx = 0.5, fy = 0.5) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return null; e.scrollIntoView({block:'nearest'});
  const r=e.getBoundingClientRect(); return { x: Math.round(r.left + r.width * ${fx}), y: Math.round(r.top + r.height * ${fy}) };`);
/** Die schwebende Karte messen: im Fenster (alle vier Seiten), Description ganz, innen scrollbar statt gekürzt. */
const miss = (c, sel) => c.ev(`const k=document.querySelector(${S(sel)}); if(!k) return null; const r=k.getBoundingClientRect();
  const d=k.querySelector('[data-hover-description]'); const st=getComputedStyle(k);
  return { rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], fenster: [innerWidth, innerHeight],
    imFenster: r.left >= 8 - 0.5 && r.top >= 8 - 0.5 && r.right <= innerWidth - 8 + 0.5 && r.bottom <= innerHeight - 8 + 0.5,
    desc: d ? d.textContent : null, scrollt: k.scrollHeight > k.clientHeight + 1, overflowY: st.overflowY,
    waagerecht: k.scrollWidth > k.clientWidth + 1, scrollTop: k.scrollTop };`);
async function rad(c, x, y, dy) { await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }); await sleep(250); }

/** Prüfung einer Karte bei normalem und kleinem Fenster. `hin` bewegt die Maus und liefert den Punkt. */
async function karte(c, wo, name, sel, hin, offen) {
  for (const [w, h, art] of [[1400, 900, 'normal'], [1400, 520, 'klein']]) {
    await fenster(c, w, h); await sleep(400);
    if (offen) await offen();
    const p = await hin();
    if (!p) { ok(false, `${wo} ${name} ${art}: Ziel fehlt`); continue; }
    const da = await warte(c, `document.querySelector(${S(sel)})`, 6000);
    await sleep(400);
    const m = da ? await miss(c, sel) : null;
    await foto(c, `${wo}-${name}-${art}`);
    ok(!!m && m.imFenster, `${wo} ${name} ${art}: Karte ganz im Fenster (${m ? S(m.rect) + ' in ' + S(m.fenster) : 'keine Karte'})`);
    ok(!!m && norm(m.desc) === norm(LANG) && !m.waagerecht, `${wo} ${name} ${art}: Description vollständig, kein seitlicher Überlauf (${m ? (m.desc || '').length : '-'} Zeichen)`);
    if (art === 'klein') {
      ok(!!m && m.scrollt && m.overflowY === 'auto', `${wo} ${name} klein: höher als das Fenster → begrenzt, innen scrollbar (${m && m.overflowY})`);
      await rad(c, p.x, p.y, 240);
      const nach = await miss(c, sel);
      ok(!!nach && nach.scrollTop > 0, `${wo} ${name} klein: Mausrad dreht die Karte (scrollTop ${nach && nach.scrollTop})`);
      await foto(c, `${wo}-${name}-klein-gescrollt`);
    }
  }
  await fenster(c, 1400, 900);
}

async function pruefeApp(c, wo) {
  await c.send('Page.enable');
  await fenster(c, 1400, 900);
  await c.ev('window.alert = () => {}; window.confirm = () => true; return 1;');

  // INV — Inventur
  await geh(c, '/collection');
  ok(await warte(c, `document.querySelector('[data-testid="open-inventory"]') && !document.querySelector('[data-testid="open-inventory"]').disabled`, 30000), `${wo} INV Collections offen, Stock Check bereit`);
  const invOffen = async () => {
    if (await exists(c, '[data-inv-row="fit-lang"]')) return;
    await maus(c, '[data-testid="open-inventory"]');
    await warte(c, `document.querySelector('[data-inv-row="fit-lang"]')`, 15000);
  };
  await karte(c, wo, 'INV', '[data-inventory-hover-card]', async () => {
    const p = await punkt(c, '[data-inv-row="fit-lang"]', 0.92, 0.5);   // rechts in der Zeile: die Karte muss nach links ausweichen
    if (p) await mausAuf(c, p.x, p.y);
    return p;
  }, invOffen);
  // Karte verschwindet, wenn die Maus die Zeile verlässt (bestehendes Verhalten).
  await mausAuf(c, 5, 5);
  ok(await warte(c, `!document.querySelector('[data-inventory-hover-card]')`, 3000), `${wo} INV Maus weg: Karte weg`);
  await esc(c); await sleep(400);
  if (await exists(c, '[data-inv-row]')) { await clickText(c, 'Close'); await sleep(400); }

  // AGT — New Transfer
  await geh(c, '/agents');
  ok(await warte(c, `[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='New Transfer')`, 30000), `${wo} AGT Agenten offen`);
  const agtOffen = async () => {
    if (await exists(c, '[data-transfer-product="fit-lang"]')) return;
    await c.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='New Transfer')?.setAttribute('data-e2e-nt','1'); return 1;`);
    await maus(c, '[data-e2e-nt]');
    await warte(c, `document.querySelector('[data-transfer-product="fit-lang"]')`, 15000);
  };
  await karte(c, wo, 'AGT', '[data-agent-transfer-hover-card]', async () => {
    const p = await punkt(c, '[data-transfer-product="fit-lang"]', 0.5, 0.5);
    if (p) await mausAuf(c, p.x, p.y);
    return p;
  }, agtOffen);
  await mausAuf(c, 5, 5);
  await esc(c); await sleep(400);

  // TRD — Transfer-Detail (eingebettete Karte, keine schwebende)
  await geh(c, '/transfers/fit-transfer');
  ok(await warte(c, `document.querySelector('[data-hover-description]')`, 30000), `${wo} TRD Transfer-Detail offen, Karte mit Description`);
  const t = await c.ev(`const d=document.querySelector('[data-hover-description]'); let k=d; for(let i=0;i<6&&k;i++) k=k.parentElement;
    return { desc: d.textContent, dVoll: d.scrollWidth <= d.clientWidth + 1, seite: document.documentElement.scrollWidth <= innerWidth + 1,
      kartenUeber: [...document.querySelectorAll('[data-hover-cost]')].map(x=>{ let p=x; while(p && p.style && p.style.width!=='320px' && p.parentElement) p=p.parentElement; return p.scrollWidth > p.clientWidth + 1; }) };`);
  await foto(c, `${wo}-TRD`);
  ok(norm(t.desc) === norm(LANG) && t.dVoll && t.seite, `${wo} TRD Description vollständig, umbrochen, kein Überlauf der Seite`);

  // PICK — Auswahlliste der Neuen Rechnung im kleinen Fenster
  await geh(c, '/invoices/new');
  ok(await warte(c, `document.querySelector('[data-ss-trigger="Pick product..."]')`, 30000), `${wo} PICK Neue Rechnung offen`);
  await karte(c, wo, 'PICK', '[data-e2e-pick]', async () => {
    await esc(c); await sleep(200);
    await maus(c, '[data-ss-trigger="Pick product..."]');
    await warte(c, `document.querySelector('[data-ss-option="fit-lang"]')`, 8000);
    await sleep(500);   // am PC2 lädt die Liste nach — erst wenn sie steht, liegt die Option fest
    let p = null;
    for (let i = 0; i < 2; i++) {
      p = await punkt(c, '[data-ss-option="fit-lang"]', 0.5, 0.5);
      if (p) await mausAuf(c, p.x, p.y);
      if (await warte(c, `document.querySelector('[data-hover-cost]')`, 3000)) break;
    }
    // gemessen wird das schwebende Element um die Karte (position: fixed)
    await c.ev(`const k=document.querySelector('[data-hover-cost]'); let e=k; while(e && getComputedStyle(e).position!=='fixed') e=e.parentElement; if(e) e.setAttribute('data-e2e-pick','1'); return 1;`);
    return p;
  });
  await esc(c);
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
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'Fit Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'Fit Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'Fit Admin');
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
  seed();
  ok(true, 'SETUP 3 Testartikel, Agent, ein Transfer');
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
if (FAIL > 0) { console.log(`\nFAIL — hover fit: ${PASS} passed, ${FAIL} failed`); for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log(`\nPASS — hover fit: ${PASS} passed, 0 failed`);
