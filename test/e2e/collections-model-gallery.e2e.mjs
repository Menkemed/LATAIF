// ════════════════════════════════════════════════════════════════════════════
// v0.8.128 — Collections-Modellkarte „großes Bild + Mini-Bilder" (Variante D), Primary UND PC2, echte Maus.
//
// Testdaten (keine Produktionsdaten): frischer Testordner, Onboarding, Artikel MIT echten Fotos über den Fernweg
// (`/api/staging/media` + `products.create`), Modelle über `product_models.group`.
//   GL  — 8 Stücke, 7 verschiedene Fotos (Stück 8 hat DASSELBE Foto wie Stück 1 → nur einmal), je Stück eine Description.
//   EIN — 2 Stücke mit demselben Foto → bisherige Darstellung (ein Bild, keine Mini-Bilder).
// Geprüft je Rechner, bei 1500 und 1000 px Fensterbreite:
//   • Mini-Bilder je verschiedenem Foto, Reihenfolge = Größenfolge, Duplikat raus; Bildbereich 180 px; Mini 42–48 px;
//     Leiste fest 54 px, ohne sichtbare Scrollleiste, scrollt waagrecht (Mausrad schiebt sie, die Seite bleibt stehen).
//   • Maus auf JEDES Mini-Bild (auch nach Rad-Scrollen, Ziel erst durch Scrollen sichtbar): groß genau dieses Stück,
//     Bezeichnung mittig darunter, schwarzer Rahmen nur am aktiven.
//   • Klick auf Mini-Bild und auf das große Bild öffnet genau dieses Stück.
// Isolation wie alle E2E: nur com.lataif.app.e2e + PC2-Home im Temp; Passwörter zufällig je Lauf, nie ausgegeben.
// Aufruf: node test/e2e/collections-model-gallery.e2e.mjs   (nach scratchpad build-e2e: Primary- + Client-Test-Binary)
// ════════════════════════════════════════════════════════════════════════════
import { assertE2eClientBinary, e2ePreflight } from './_e2e-preflight.mjs';
import { killStarted, killTestImage, spawnTracked, waitTestImageGone, closeTestWindow, startedPids, foreignProcesses, clearTestClientPendingSaves } from './_e2e-process.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const IDENT = 'com.lataif.app.e2e', CLIENT_IDENT = 'com.lataif.app.e2e.client';
const APP_CDP = 9223, CLIENT_CDP = 9224, PORT = 3011;
const APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif.exe');
const CLIENT_APP = join(process.cwd(), 'src-tauri', 'target', 'debug', 'lataif-e2e-client.exe');
const SEED = join(process.cwd(), 'src-tauri', 'target', 'debug', 'examples', 'e2e_scope_seed.exe');
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'gal-onb-' + Math.random().toString(36).slice(2);
const OWNER_PW = 'gal-own-' + Math.random().toString(36).slice(2);
const RUN = join(os.tmpdir(), 'lataif-model-gallery', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SERVER_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const CLIENT_HOME = join(RUN, 'client-home');
const CLIENT_APPDATA = join(CLIENT_HOME, 'Roaming');
const SHOTS = process.env.LATAIF_SHOTS || '';
const CAT = 'gal-cat';
const GL = ['Pink stone', 'Black onyx', 'Red 10 motif', 'Sunshine', 'White Mop', 'Turquoise 1x Diamond', 'Green malachite'];

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  x ' + m); } return !!c; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const aufraeumen = () => { killStarted(); killTestImage('lataif.exe'); killTestImage('lataif-e2e-client.exe'); };
const WACHHUND = setTimeout(() => { console.log('  x ABBRUCH: Zeitgrenze'); aufraeumen(); process.exit(1); }, 30 * 60 * 1000);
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
const geh = async (c, route) => { await c.ev(`history.pushState({}, '', ${S(route)}); window.dispatchEvent(new PopStateEvent('popstate')); return 1;`); await sleep(1000); };
const mausBei = (c, x, y) => c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
async function klickBei(c, x, y) { await mausBei(c, x, y); await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }); }
const mitte = (c, sel) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return null; const b=e.getBoundingClientRect(); return {x:b.x+b.width/2, y:b.y+b.height/2};`);
async function foto(c, name, sel) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const b = await c.ev(`const e=document.querySelector(${S(sel)}); const b=e.getBoundingClientRect(); return {x:b.x,y:b.y,w:b.width,h:b.height};`);
  const { data } = await c.send('Page.captureScreenshot', { format: 'png', clip: { x: Math.max(0, b.x - 6), y: Math.max(0, b.y - 6), width: b.w + 12, height: b.h + 12, scale: 1 } });
  writeFileSync(join(SHOTS, name + '.png'), Buffer.from(data, 'base64'));
}

function seedKategorie() {
  const db = new DatabaseSync(BIZ_DB);
  try {
    const branch = db.prepare('SELECT id FROM branches LIMIT 1').get().id;
    const now = new Date().toISOString();
    const attrs = [{ key: 'size', label: 'Size', type: 'text', required: false }, { key: 'description', label: 'Description', type: 'text', required: false }];
    db.prepare(`INSERT INTO categories (id, branch_id, name, icon, color, attributes, scope_options, condition_options, active, sort_order, created_at, updated_at)
      VALUES (?, ?, 'GalJewel', 'Gem', '#715DE3', ?, '[]', '["New"]', 1, 0, ?, ?)`).run(CAT, branch, JSON.stringify(attrs), now, now);
  } finally { db.close(); }
}

// Liste neu betreten (Suche leer), Karte ins Bild.
async function zurKarte(c, card) {
  await geh(c, '/tasks'); await geh(c, '/collection');
  if (!(await warte(c, `document.querySelector(${S(card)})`, 30000))) return false;
  await c.ev(`document.querySelector(${S(card)}).scrollIntoView({block:'center'}); return 1;`); await sleep(400);
  return true;
}
// Mini-Bild i so sichtbar machen, wie ein Mensch es täte: Mausrad über der Leiste, bis es ganz zu sehen ist.
async function sichtbarPerRad(c, card, id) {
  for (let t = 0; t < 12; t++) {
    const r = await c.ev(`const s=document.querySelector(${S(card + ' [data-model-gallery-strip]')}).getBoundingClientRect(); const e=document.querySelector(${S(card + ` [data-model-segment="${id}"]`)}).getBoundingClientRect(); return e.left>=s.left-0.5&&e.right<=s.right+0.5 ? 0 : (e.left < s.left ? -1 : 1);`);
    if (r === 0) return true;
    const sm = await mitte(c, card + ' [data-model-gallery-strip]');
    await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sm.x, y: sm.y, deltaX: 0, deltaY: 60 * r }); await sleep(120);
  }
  return false;
}

async function pruefe(c, wo, G, E) {
  const card = `[data-model-card="${G.modelKey}"]`, single = `[data-model-card="${E.modelKey}"]`;
  const erwartet = G.ids.slice(0, 7); // Stück 8 = gleiches Foto wie Stück 1
  for (const breite of [1500, 1000]) {
    await c.send('Emulation.setDeviceMetricsOverride', { width: breite, height: 1000, deviceScaleFactor: 1, mobile: false });
    ok(await zurKarte(c, card) && await warte(c, `document.querySelector(${S(card + ' [data-model-gallery]')})`, 30000), `${wo} ${breite}px: Modellkarte zeigt großes Bild + Mini-Bilder`);
    const ids = await c.ev(`return [...document.querySelectorAll(${S(card + ' [data-model-segment]')})].map(e=>e.dataset.modelSegment);`);
    ok(S(ids) === S(erwartet), `${wo} ${breite}px: 7 Mini-Bilder in Größenfolge, Stück 8 (gleiches Foto wie Stück 1) nur einmal`);
    ok(await warte(c, `[...document.querySelectorAll(${S(card + ' [data-model-gallery] img')})].filter(i=>i.complete&&i.naturalWidth>0).length >= 8`, 40000), `${wo} ${breite}px: alle Fotos geladen (7 Mini + 1 groß)`);
    const m = await c.ev(`const g=document.querySelector(${S(card + ' [data-model-gallery]')}); const s=g.querySelector('[data-model-gallery-strip]'); const t=g.querySelector('[data-model-segment]').getBoundingClientRect();
      return { bereich: g.parentElement.getBoundingClientRect().height, mini: Math.round(t.width), leiste: s.offsetHeight, scroll: s.scrollWidth > s.clientWidth + 1, ox: getComputedStyle(s).overflowX };`);
    ok(m.bereich === 180 && m.mini >= 42 && m.mini <= 48 && m.leiste === 54 && m.ox === 'auto' && (m.scroll || breite > 1000),
      `${wo} ${breite}px: Bildbereich 180 px, Mini ${m.mini} px, Leiste ${m.leiste} px ohne sichtbare Scrollleiste, waagrecht scrollbar (${m.scroll ? 'überläuft' : 'passt'})`);
    // Rad über der Leiste: schiebt sie, die Seite bleibt.
    if (m.scroll) {
      await c.ev(`document.querySelector(${S(card + ' [data-model-gallery-strip]')}).scrollLeft = 0; return 1;`);
      const sm = await mitte(c, card + ' [data-model-gallery-strip]'); await mausBei(c, sm.x, sm.y);
      const vor = await c.ev('return [window.scrollY, document.querySelector("main")?.scrollTop||0].join(",");');
      await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sm.x, y: sm.y, deltaX: 0, deltaY: 120 }); await sleep(300);
      const sl = await c.ev(`return document.querySelector(${S(card + ' [data-model-gallery-strip]')}).scrollLeft;`);
      const nach = await c.ev('return [window.scrollY, document.querySelector("main")?.scrollTop||0].join(",");');
      ok(sl > 0 && vor === nach, `${wo} ${breite}px: Mausrad über der Leiste schiebt sie seitwärts (${sl} px), die Seite bleibt stehen`);
    }
    ok(await warte(c, `document.querySelector(${S(single)}) && !document.querySelector(${S(single + ' [data-model-gallery]')})`, 10000) &&
      await (async () => { await c.ev(`document.querySelector(${S(single)}).scrollIntoView({block:'center'}); return 1;`); return warte(c, `[...document.querySelectorAll(${S(single + ' img')})].some(i=>i.complete&&i.naturalWidth>0)`, 30000); })(),
      `${wo} ${breite}px: Modell mit nur einem Foto bleibt wie bisher (ein Bild, keine Mini-Bilder)`);
    await c.ev(`document.querySelector(${S(card)}).scrollIntoView({block:'center'}); return 1;`); await sleep(300);
    // Hover — Reihenfolge mit Sprüngen hin und her; das Ziel wird per Mausrad sichtbar gemacht (Zusammenspiel Scroll/Hover).
    let gut = 0; const folge = [6, 0, 3, 6, 1, 5, 2, 4, 6, 0];
    for (const i of folge) {
      const id = ids[i];
      const sicht = await sichtbarPerRad(c, card, id);
      const z = await mitte(c, card + ` [data-model-segment="${id}"]`);
      const punkt = await c.ev(`return document.elementFromPoint(${z.x},${z.y})?.closest('[data-model-segment]')?.dataset.modelSegment || '-';`);
      await mausBei(c, z.x, z.y);
      const st = (await warte(c, `document.querySelector(${S(card + ' [data-model-gallery-main]')})?.dataset.modelGalleryMain === ${S(id)}`, 2000), await c.ev(`const g=document.querySelector(${S(card)}); const L=g.querySelector('[data-model-gallery-label]'); const M=g.querySelector('[data-model-gallery-main]');
        const lb=L.getBoundingClientRect(), mb=M.getBoundingClientRect();
        const schwarz=[...g.querySelectorAll('[data-model-segment]')].filter(e=>getComputedStyle(e).borderTopWidth==='2px'&&getComputedStyle(e).borderTopColor==='rgb(15, 15, 16)').map(e=>e.dataset.modelSegment);
        return { main: M.dataset.modelGalleryMain, label: L.textContent, mittig: Math.abs((lb.left+lb.right)/2-(mb.left+mb.right)/2) < 2, unter: lb.top >= mb.bottom - 1, schwarz };`));
      const soll = G.desc[G.ids.indexOf(id)];
      const richtig = sicht && punkt === id && st.main === id && st.label === soll && st.mittig && st.unter && S(st.schwarz) === S([id]);
      if (richtig) gut++; else console.log('    Hover Mini ' + (i + 1) + ': ' + S({ sicht, punkt: punkt === id ? 'ok' : punkt, st, soll }));
    }
    ok(gut === folge.length, `${wo} ${breite}px: Maus auf jedes Mini-Bild (auch nach Rad-Scrollen) zeigt genau dieses Stück groß, Bezeichnung mittig darunter, nur es schwarz umrandet (${gut}/${folge.length})`);
    await foto(c, `${wo}-${breite}-hover`, card);
    // Klick: Mini-Bild (letztes, erst per Rad sichtbar) und großes Bild (nach Hover auf Mini 3).
    for (const [i, art] of [[6, 'Mini-Bild'], [2, 'großes Bild']]) {
      await zurKarte(c, card); await warte(c, `document.querySelector(${S(card + ' [data-model-gallery]')})`, 20000);
      const id = ids[i];
      await sichtbarPerRad(c, card, id);
      const z = await mitte(c, card + ` [data-model-segment="${id}"]`); await mausBei(c, z.x, z.y);
      await warte(c, `document.querySelector(${S(card + ' [data-model-gallery-main]')})?.dataset.modelGalleryMain === ${S(id)}`, 2000);
      const ziel = art === 'Mini-Bild' ? z : await mitte(c, card + ' [data-model-gallery-main]');
      await klickBei(c, ziel.x, ziel.y);
      ok(await warte(c, `location.pathname === ${S('/collection/' + id)}`, 10000), `${wo} ${breite}px: Klick auf ${art} öffnet genau dieses Stück (${G.desc[G.ids.indexOf(id)]})`);
    }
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

  // ── Einrichten: Onboarding, Kategorie, Server-Konto ──
  primary = await attach(APP_CDP, APP, appEnv());
  await waitInvoke(primary);
  await waitFor(primary, '[data-first-run-gate], input[type="email"], input[placeholder="e.g. Al-Khalifa Luxury"]', 90000);
  if (await exists(primary, '[data-first-run-new]')) { await click(primary, '[data-first-run-new]'); await sleep(1500); }
  await waitFor(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"], input[type="email"]', 60000);
  if (await exists(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
    await setVal(primary, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'Gal Co');
    await setVal(primary, 'input[placeholder="e.g. Main Store"]', 'Gal Branch');
    await clickText(primary, 'Next'); await waitFor(primary, 'input[placeholder="Full name"]');
    await setVal(primary, 'input[placeholder="Full name"]', 'Gal Admin');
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
  seedKategorie();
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

  // ── Artikel mit echten Fotos über den Fernweg, dann Modelle ──
  const api = async (pfad, body, token) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${pfad}`, { signal: AbortSignal.timeout(90000), method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* kein JSON */ }
    return { status: r.status, j };
  };
  const befehl = (op, payload, token) => api('/api/command', { op, commandId: randomUUID(), payload }, token);
  const login = await api('/api/auth/login', { email: OWNER_EMAIL, password: OWNER_PW });
  const TOKEN = login.j?.token;
  ok(login.status === 200 && !!TOKEN, `SETUP Anmeldung am Primary-Server (${login.status})`);
  const bild = (nr) => primary.ev(`const w=600,h=600; const c=document.createElement('canvas'); c.width=w; c.height=h; const g=c.getContext('2d');
    g.fillStyle='#ffffff'; g.fillRect(0,0,w,h); g.fillStyle='hsl(${(nr * 53) % 360},65%,45%)'; for (const [x,y] of [[300,190],[190,300],[410,300],[300,410]]) { g.beginPath(); g.arc(x,y,110,0,6.283); g.fill(); }
    g.fillStyle='#fff'; g.font='bold 90px Arial'; g.fillText('${nr}', 270, 330); return c.toDataURL('image/jpeg', 0.8).split(',')[1];`);
  const ablegen = async (b64) => { const r = await api('/api/staging/media', { mime: 'image/jpeg', dataBase64: b64 }, TOKEN); return r.status === 201 ? String(r.j?.stagingId || '') : `FEHLER:${r.status}`; };
  const anlegen = async (name, size, description, b64) => {
    const sid = await ablegen(b64);
    const r = await befehl('products.create', { categoryId: CAT, brand: 'GalBrand', name, attributes: { size, description }, stagingIds: [sid] }, TOKEN);
    return r.status === 200 && r.j?.ok ? String(r.j.value.productId) : `FEHLER:${r.status}:${S(r.j).slice(0, 160)}`;
  };
  const G = { ids: [], desc: [] }, E = { ids: [] };
  const bilder = []; for (let i = 0; i < GL.length; i++) bilder.push(await bild(i + 1));
  for (let i = 0; i < GL.length; i++) { G.ids.push(await anlegen('Gal Flower', String(i + 1).padStart(2, '0'), GL[i], bilder[i])); G.desc.push(GL[i]); }
  G.ids.push(await anlegen('Gal Flower', '08', 'Pink stone copy', bilder[0])); G.desc.push('Pink stone copy'); // gleiches Foto wie Stück 1
  const einB = await bild(99);
  for (const z of ['01', '02']) E.ids.push(await anlegen('Gal Love', z, '', einB));
  ok([...G.ids, ...E.ids].every((x) => !x.startsWith('FEHLER')), `SETUP 10 Artikel mit Fotos angelegt (${S([...G.ids, ...E.ids].filter((x) => x.startsWith('FEHLER')))})`);
  for (const [M, ids] of [[G, G.ids], [E, E.ids]]) {
    const r = await befehl('product_models.group', { productIds: ids }, TOKEN);
    M.modelKey = r.j?.value?.modelKey;
    ok(r.status === 200 && r.j?.ok && !!M.modelKey, `SETUP Modell gruppiert (${ids.length} Stücke, ${r.status})`);
  }
  await spuelen(primary);
  {
    const d = new DatabaseSync(BIZ_DB, { readOnly: true });
    try {
      const key = (pid) => d.prepare(`SELECT g.storage_key k FROM media_links l JOIN media_objects o ON o.media_id=l.media_id JOIN media_blobs b ON b.blob_id=o.master_blob_id
        JOIN media_blob_generations g ON g.blob_id=b.blob_id AND g.generation_no=b.current_generation_no WHERE l.entity_type='product' AND l.entity_id=? AND l.deleted_at IS NULL LIMIT 1`).get(pid)?.k;
      const mid = (pid) => d.prepare(`SELECT media_id m FROM media_links WHERE entity_type='product' AND entity_id=? AND deleted_at IS NULL LIMIT 1`).get(pid)?.m;
      ok(key(G.ids[0]) && key(G.ids[0]) === key(G.ids[7]) && mid(G.ids[0]) !== mid(G.ids[7]) && new Set(G.ids.slice(0, 7).map(key)).size === 7 && key(E.ids[0]) === key(E.ids[1]),
        'SETUP Stück 1 und 8 haben dasselbe Foto unter verschiedenen Medien-IDs; 7 verschiedene Fotos; das Ein-Foto-Modell teilt eines');
    } finally { d.close(); }
  }
  // Primary-Store frisch (Artikel kamen über den Fernweg).
  await primary.ev('location.reload(); return 1;'); await sleep(4000);
  primary.close(); primary = await attachOnly(APP_CDP); await waitFor(primary, SHELL, 90000);

  console.log('── Primary');
  await pruefe(primary, 'PRIMARY', G, E);

  // ── PC2 ──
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
  console.log('── PC2');
  await pruefe(client, 'PC2', G, E);
  ok(!existsSync(join(CLIENT_APPDATA, CLIENT_IDENT, 'lataif.db')), 'PC2 hat keine eigene Geschäftsdatenbank');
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
if (FAIL > 0) { console.log(`\nFAIL — collections model gallery: ${PASS} passed, ${FAIL} failed`); for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log(`\nPASS — collections model gallery: ${PASS} passed, 0 failed`);
