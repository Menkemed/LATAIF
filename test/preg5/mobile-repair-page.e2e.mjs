// PRE-G5 MOBILE REPAIR — die Repair-Oberflaeche in einem ECHTEN Browser, gegen einen Attrappen-Server.
//
// Warum zusaetzlich zum Zwei-App-Lauf: dort kostet ein Versuch zehn Minuten (zwei Tauri-Apps,
// Onboarding, echte Datenbank). Hier laufen DIESELBEN drei Dateien (`mobile_repair.html`,
// `mobile_repair_commands.js`, `mobile_repair_ui.js`) in einem echten Edge — mit echtem DOM, echtem
// IndexedDB, echtem fetch — gegen erfundene Antworten. Alles, was zwischen „Attrappe" und „Browser"
// unterschiedlich ist (DOM-Eigenheiten, Ereignisse, Speicher), faellt hier in Sekunden auf.
//
// Der Server ist ein reiner Testserver auf einem freien Port; er beruehrt weder die Produktion noch
// eine Datenbank. Edge laeuft mit eigenem Profil und wird nur ueber die eigene PID beendet.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { edgeBrowserEndpoint, closeEdge, waitEdgeProfileGone } from '../e2e/_e2e-browser.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EDGE = existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
  ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  : 'C:/Program Files/Microsoft/Edge/Application/msedge.exe';
const CDP_PORT = 9300 + Math.floor(Math.random() * 600); // eigener Port je Lauf: nie an eine fremde/alte Sitzung geraten
const RUN = join(os.tmpdir(), 'lataif-preg5-page', 'run-' + Date.now());
const PROFILE = join(RUN, 'edge');
// Edge wird ueber seine eigene Debug-Verbindung geschlossen — `edge.kill()` trifft nur das Startprogramm (`_e2e-browser.mjs`).
let edgeWs = '', edgeRest = -1;

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) PASS++; else { FAIL++; fails.push(m); console.log('  x ' + m); } return !!c; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);

// ── Die Seite: dieselben drei Dateien, dazu die Helfer, die die echte Seite ihnen gibt ──────────
const html = readFileSync(join(repo, 'src-tauri/src/sync/mobile_repair.html'), 'utf8');
const commands = readFileSync(join(repo, 'src-tauri/src/sync/mobile_repair_commands.js'), 'utf8');
const datumRegel = readFileSync(join(repo, 'src-tauri/src/sync/mobile_business_date.js'), 'utf8');
const kontakt = readFileSync(join(repo, 'src-tauri/src/sync/mobile_contact.js'), 'utf8');
const ui = readFileSync(join(repo, 'src-tauri/src/sync/mobile_repair_ui.js'), 'utf8');
// Die Helfer sind WOERTLICH die der Seite (`mobile_page.rs`) — wer sie hier nachbaut, testet seine
// Nachbildung. Deshalb werden sie aus der Seite geschnitten.
const page = readFileSync(join(repo, 'src-tauri/src/sync/mobile_page.rs'), 'utf8');
// MOBILE-CONTACT — die Stile der echten Seite, fuer die Sichtpruefung bei 360 px.
const SEITEN_CSS = (() => { const pg = page.split(String.fromCharCode(13)).join(''); return pg.slice(pg.indexOf('<style>') + 7, pg.indexOf('</style>')); })();
/** Eine Funktion aus der Seite holen — ueber die Klammerbilanz, nicht ueber ein Endemuster. */
function funktionAusSeite(kopf) {
  const a = page.indexOf(kopf);
  if (a < 0) throw new Error('Helfer nicht gefunden: ' + kopf);
  let tiefe = 0, i = page.indexOf('{', a);
  const start = i;
  for (; i < page.length; i++) {
    if (page[i] === '{') tiefe += 1;
    else if (page[i] === '}') { tiefe -= 1; if (tiefe === 0) break; }
  }
  if (tiefe !== 0) throw new Error('Klammern unausgeglichen: ' + kopf);
  return page.slice(a, start) + page.slice(start, i + 1);
}
const helferEl = funktionAusSeite('function el(tag, attrs, text) {');
const helferUuid = funktionAusSeite('function uuid() {');
const helferResize = funktionAusSeite('function resizePhoto(file, maxDim, quality) {');
// Die aufklappbaren Abschnitte sind Sache der SEITE — auch sie woertlich, nicht nachgebaut.
const helferFolds = funktionAusSeite('function foldsWire() {');

// Die Helfer der echten Seite als globale Bausteine — WOERTLICH aus `mobile_page.rs` geschnitten,
// damit dieser Test keine Nachbildung prueft.
const SHIM = `window.__PROTOKOLL = [];
window.onerror = function (m, s, l, c, err) { window.__PROTOKOLL.push('onerror: ' + m + ' @' + l + ':' + c + ' ' + ((err && err.stack) || '')); };
window.addEventListener('unhandledrejection', function (e) { window.__PROTOKOLL.push('unhandled: ' + ((e.reason && (e.reason.stack || e.reason.message)) || String(e.reason))); });
var TOKEN_KEY = 'lataif_mobile_token';
localStorage.setItem(TOKEN_KEY, 'token-test');
var $ = function (id) { return document.getElementById(id); };
var show = function (id) { $(id).classList.remove('hidden'); };
var hide = function (id) { $(id).classList.add('hidden'); };
var setText = function (id, t) { var e = $(id); e.textContent = t; if (t) e.classList.remove('hidden'); else e.classList.add('hidden'); };
var SCREENS = ['repairHome', 'formRepair'];
function screen(id) { SCREENS.forEach(function (s) { hide(s); }); show(id); }
${helferEl}
${helferUuid}
${helferResize}
${helferFolds}
foldsWire();
var idbReq = function (req) { return new Promise(function (res, rej) { req.onsuccess = function () { res(req.result); }; req.onerror = function () { rej(req.error); }; }); };
// HOTFIX F3 — das Feldschema wie auf der echten Seite (window.__MOBILE_FIELD_SCHEMA__ → SCHEMA).
window.__MOBILE_FIELD_SCHEMA__ = ${readFileSync(join(repo, 'src-tauri/src/sync/mobile_field_schema.json'), 'utf8')};
var SCHEMA = window.__MOBILE_FIELD_SCHEMA__;
var echtesFetch = window.fetch.bind(window);
window.fetch = function (u, o) { window.__PROTOKOLL.push('fetch ' + u); return echtesFetch(u, o); };
`;
const UI_DATEI = `(function () {\n${ui}\n  window.__rpHomeOpen = rpHomeOpen;\n})();\n`;

const SEITE = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>repair page test</title></head><body>
${html}
<script src="/business-date.js"></script>
<script src="/contact.js"></script>
<script src="/commands.js"></script>
<script src="/shim.js"></script>
<script src="/ui.js"></script>
</body></html>`;

// Beim Suchen eines Fehlers hilft die Seite selbst: `PREG5_DUMP=<datei>` schreibt sie und endet.
if (process.env.PREG5_DUMP) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.env.PREG5_DUMP, SEITE);
  console.log('Seite geschrieben: ' + process.env.PREG5_DUMP);
  process.exit(0);
}

// ── Der Attrappen-Server ────────────────────────────────────────────────────────────────────────
let antwortGeber = () => ({ status: 200, body: { ok: true, value: {} } });
const gesehen = [];
const server = createServer((req, res) => {
  if (req.method === 'GET') {
    const js = { '/business-date.js': datumRegel, '/contact.js': kontakt, '/commands.js': commands, '/shim.js': SHIM, '/ui.js': UI_DATEI }[req.url];
    if (js !== undefined) {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(js);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(SEITE);
    return;
  }
  let roh = '';
  req.on('data', (c) => { roh += c; });
  req.on('end', () => {
    let body = null; try { body = JSON.parse(roh); } catch { body = null; }
    gesehen.push({ url: req.url, body });
    const a = antwortGeber(req.url, body);
    res.writeHead(a.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(a.body === null ? {} : a.body));
  });
});

// ── CDP ─────────────────────────────────────────────────────────────────────────────────────────
class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map(); this.konsole = [];
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.consoleAPICalled') {
        this.konsole.push(m.params.type + ': ' + (m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
      if (m.method === 'Log.entryAdded') { this.konsole.push('log: ' + m.params.entry.level + ' ' + m.params.entry.text + ' @' + (m.params.entry.url || '') + ':' + (m.params.entry.lineNumber ?? '?')); }
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params?.exceptionDetails; this.konsole.push('pos: Zeile ' + (d?.lineNumber ?? '?') + ' Spalte ' + (d?.columnNumber ?? '?'));
        this.konsole.push('exception: ' + (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || ''));
      }
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      }
    });
  }
  async send(method, params = {}, ms = 30000) {
    await this.ready; const id = ++this.id;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error('CDP ' + method + ' ohne Antwort')); }, ms);
      this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: '(async () => { ' + expr + ' })()', awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch { /* zu */ } }
}

let edge = null, c = null;
try {
  if (!existsSync(EDGE)) throw new Error('Edge nicht gefunden: ' + EDGE);
  mkdirSync(PROFILE, { recursive: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port + '/';

  edge = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + PROFILE, '--remote-debugging-port=' + CDP_PORT, url], { stdio: 'ignore' });
  let seite = null;
  for (let i = 0; i < 60 && !seite; i++) {
    try {
      const l = await (await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list')).json();
      seite = l.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && /127\.0\.0\.1/.test(t.url));
    } catch { /* noch nicht */ }
    if (!seite) await sleep(300);
  }
  if (!seite) throw new Error('Edge kam nicht hoch');
  c = new CDP(seite.webSocketDebuggerUrl);
  edgeWs = await edgeBrowserEndpoint(CDP_PORT);
  await c.send('Runtime.enable');
  await c.send('Log.enable').catch(() => {});
  await sleep(600);
  const geladen = await c.ev("return !!document.getElementById('rpSaveBtn') && typeof window.__rpHomeOpen === 'function';");
  ok(geladen, 'die Seite laedt: Markup + Befehlsmodul + Oberflaeche');

  // ── §1 Erfassen: der Mensch sieht die Bestaetigung ───────────────────────────────────────────
  antwortGeber = (url, body) => {
    if (/staging/.test(url)) return { status: 201, body: { stagingId: 'a'.repeat(64) } };
    const op = body && body.op;
    if (op === 'customers.create') return { status: 200, body: { ok: true, value: { customerId: 'c1', name: 'Mo Kunde' } } };
    if (op === 'repairs.create') return { status: 200, body: { ok: true, value: { repairId: 'rep-1', repairNumber: 'REP-2026-00042' } } };
    if (op === 'repairs.get') {
      return { status: 200, body: { ok: true, value: { id: 'rep-1', repairNumber: 'REP-2026-00042', revision: 1, status: 'received', issueDescription: 'Krone lose', notes: '', repairType: 'internal', actualCost: null, chargeToCustomer: null, receivedAt: '2026-08-15T12:00:00.000Z', images: [], lines: [], openLineTotal: 0, allowedStatusTargets: ['diagnosed'] } } };
    }
    return { status: 200, body: { ok: true, value: { items: [] } } };
  };
  await c.ev("document.getElementById('rpNewBtn').click(); return 1;");
  await sleep(300);
  // MOBILE-CONTACT — Vorwahl + Nummer + Ausweisnummer wie am Rechner; bei 360 px ohne Querscrollen.
  const kontaktVor = await c.ev(`const s = document.getElementById('rpCustomerPhoneIso');
    return { n: s.options.length, iso: s.value, erst: s.options[0].textContent, platz: document.getElementById('rpCustomerPhone').placeholder };`);
  ok(kontaktVor.n === 8 && kontaktVor.iso === 'BH' && kontaktVor.erst === '🇧🇭 +973' && kontaktVor.platz === '3612 3456',
    `KONTAKT Auswahl wie am Rechner, Bahrain vorgewaehlt (${S(kontaktVor)})`);
  const kontaktHinweis = await c.ev(`const s = document.getElementById('rpCustomerPhoneIso'), n = document.getElementById('rpCustomerPhone'), i = document.getElementById('rpCustomerPersonalId');
    s.value = 'SA'; s.dispatchEvent(new Event('change', { bubbles: true }));
    n.value = '12'; n.dispatchEvent(new Event('input', { bubbles: true }));
    const kurz = document.getElementById('rpCustomerPhoneHint').textContent;
    n.value = '5 1234 5678'; n.dispatchEvent(new Event('input', { bubbles: true }));
    i.value = ' 900123456 '; i.dispatchEvent(new Event('input', { bubbles: true }));
    return { platz: n.placeholder, kurz: kurz, danach: document.getElementById('rpCustomerPhoneHint').textContent, ausweis: document.getElementById('rpCustomerPersonalIdHint').textContent };`);
  ok(/too short/.test(kontaktHinweis.kurz) && kontaktHinweis.danach === '' && kontaktHinweis.ausweis === '' && kontaktHinweis.platz !== '3612 3456',
    `KONTAKT Land gewechselt: eigener Platzhalter, weicher Hinweis beim Tippen (${S(kontaktHinweis)})`);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
  const schmal = await c.ev(`const st = document.createElement('style'); st.textContent = ${S(SEITEN_CSS)}; document.head.appendChild(st);
    await new Promise((r) => setTimeout(r, 150));
    const s = document.getElementById('rpCustomerPhoneIso').getBoundingClientRect(), n = document.getElementById('rpCustomerPhone').getBoundingClientRect(), i = document.getElementById('rpCustomerPersonalId').getBoundingClientRect();
    const r = { quer: document.documentElement.scrollWidth, fenster: window.innerWidth, eineZeile: Math.abs(s.top - n.top) < 2, auswahl: Math.round(s.width), nummer: Math.round(n.width), rechts: Math.round(Math.max(n.right, i.right)) };
    st.remove(); return r;`);
  await c.send('Emulation.clearDeviceMetricsOverride');
  ok(schmal.fenster === 360 && schmal.quer <= 360 && schmal.eineZeile && schmal.nummer >= 150 && schmal.rechts <= 360,
    `KONTAKT 360 px: Vorwahl und Nummer in einer Zeile, kein Querscrollen (${S(schmal)})`);
  await c.ev("document.getElementById('rpCustomerFirst').value='Mo'; document.getElementById('rpCustomerLast').value='Kunde'; document.getElementById('rpCustomerCreateBtn').click(); return 1;");
  await sleep(800);
  const kundeOk = await c.ev("return !document.getElementById('rpCustomerPicked').classList.contains('hidden');");
  ok(kundeOk, 'der Kunde wird angelegt und gewaehlt');
  const kontaktAuftrag = gesehen.filter((g) => g.body && g.body.op === 'customers.create').map((g) => g.body.payload)[0] || {};
  ok(kontaktAuftrag.phone === '+966512345678' && kontaktAuftrag.personalId === '900123456',
    `KONTAKT customers.create traegt die Nummer international und die Ausweisnummer (${S({ phone: kontaktAuftrag.phone, personalId: kontaktAuftrag.personalId })})`);
  const kontaktLeer = await c.ev("return { iso: document.getElementById('rpCustomerPhoneIso').value, nr: document.getElementById('rpCustomerPhone').value, id: document.getElementById('rpCustomerPersonalId').value };");
  ok(kontaktLeer.iso === 'BH' && kontaktLeer.nr === '' && kontaktLeer.id === '', `KONTAKT danach wieder Bahrain und leer (${S(kontaktLeer)})`);

  // BUSINESS-DATE — „Received Date": heute vorbelegt, Zukunft geht nicht hinaus, rückdatiert reist mit.
  const heute = new Date().toISOString().split('T')[0];
  const morgen = new Date(Date.now() + 86400000).toISOString().split('T')[0];
  const annahme = await c.ev("const e = document.getElementById('rpReceivedDate'); return { value: e.value, max: e.max, disabled: e.disabled, sichtbar: e.offsetParent !== null };");
  ok(annahme.value === heute && annahme.max === morgen && !annahme.disabled && annahme.sichtbar,
    `§1 DATUM „Received Date" heute vorbelegt, spaetester Tag morgen, waehlbar (${S(annahme)})`);
  await c.ev("document.getElementById('rpIssue').value='Krone lose'; document.getElementById('rpReceivedDate').value='2099-01-01'; document.getElementById('rpSaveBtn').click(); await new Promise((r) => setTimeout(r, 500)); return 1;");
  ok(/Received date cannot be in the future/.test(await c.ev("return document.getElementById('rpError').textContent;"))
    && gesehen.filter((g) => g.body && g.body.op === 'repairs.create').length === 0, '§1 DATUM Zukunft: kein Auftrag, Grund in Worten');
  await c.ev("document.getElementById('rpReceivedDate').value='2026-08-15'; return 1;");

  await c.ev("document.getElementById('rpIssue').value='Krone lose'; document.getElementById('rpSaveBtn').click(); return 1;");
  for (let i = 0; i < 40; i++) {
    const fertig = await c.ev("return !document.getElementById('rpSaveBtn').disabled;");
    if (fertig) break;
    await sleep(250);
  }
  await sleep(400);
  const zustand = await c.ev(`return JSON.stringify({
    erfolg: document.getElementById('rpSuccess').textContent,
    erfolgSichtbar: !document.getElementById('rpSuccess').classList.contains('hidden'),
    fehler: document.getElementById('rpError').textContent,
    knopf: document.getElementById('rpSaveBtn').textContent,
    protokoll: (window.__PROTOKOLL || []).slice(-12),
  });`);
  const z = JSON.parse(zustand);
  ok(z.erfolgSichtbar && /REP-2026-00042/.test(z.erfolg),
    `§1 die Maske meldet den Erfolg mit der Nummer des Primary (${S(z.erfolg)} / Fehler ${S(z.fehler)})`);
  if (!z.erfolgSichtbar) {
    console.log('      (Diagnose) Konsole: ' + c.konsole.slice(-10).join(' ~ '));
    console.log('      (Diagnose) Seitenprotokoll: ' + S(z.protokoll));
  }
  const create = gesehen.filter((g) => g.body && g.body.op === 'repairs.create');
  ok(create.length === 1, `§1 genau EIN Anlagebefehl (${create.length})`);
  ok(create[0] && !/data:/.test(JSON.stringify(create[0].body)), '§1 im Befehl reisen KEINE Bildbytes');
  ok(create[0] && create[0].body.payload.receivedAt === '2026-08-15', `§1 DATUM der Auftrag traegt den gewaehlten Tag (${create[0] && create[0].body.payload.receivedAt})`);
  const annahmeDanach = await c.ev("const e = document.getElementById('rpReceivedDate'); return { value: e.value, disabled: e.disabled };");
  ok(annahmeDanach.value === '2026-08-15' && annahmeDanach.disabled === true, `§1 DATUM an der gespeicherten Reparatur nur Auskunft (${S(annahmeDanach)})`);

  // ── §2 Aendern: Rueckmeldung und Fassung ─────────────────────────────────────────────────────
  gesehen.length = 0;
  await c.ev("document.getElementById('rpNotes').value='Am Schalter abgegeben'; document.getElementById('rpSaveBtn').click(); return 1;");
  for (let i = 0; i < 40; i++) {
    const fertig = await c.ev("return !document.getElementById('rpSaveBtn').disabled;");
    if (fertig) break;
    await sleep(250);
  }
  await sleep(400);
  const z2 = JSON.parse(await c.ev(`return JSON.stringify({
    erfolg: document.getElementById('rpSuccess').textContent,
    sichtbar: !document.getElementById('rpSuccess').classList.contains('hidden'),
    fehler: document.getElementById('rpError').textContent,
    protokoll: (window.__PROTOKOLL || []).slice(-8),
  });`));
  const update = gesehen.filter((g) => g.body && g.body.op === 'repairs.update');
  ok(z2.sichtbar && /Changes saved/.test(z2.erfolg), `§2 die Aenderung wird bestaetigt (${S(z2.erfolg)} / ${S(z2.fehler)})`);
  ok(update.length === 1, `§2 genau EIN Aenderungsbefehl (${update.length})`);
  ok(update[0] && update[0].body.payload.expectedRevision === 1 && update[0].body.payload.notes === 'Am Schalter abgegeben',
    `§2 er traegt die gelesene Fassung und nur das geaenderte Feld (${S(update[0] && update[0].body.payload)})`);
  if (!z2.sichtbar) console.log('      (Diagnose §2) ' + S(z2.protokoll) + ' | ' + c.konsole.slice(-8).join(' ~ '));

  // ── §3 Aendern MIT neuem Foto: der Bildplan haelt die gespeicherten und haengt das neue an ────
  gesehen.length = 0;
  // Die Maske steht auf der Reparatur; sie hat ein gespeichertes Bild (aus `repairs.get`).
  antwortGeber = (url, body) => {
    if (/staging/.test(url)) return { status: 201, body: { stagingId: 'c'.repeat(64) } };
    const op = body && body.op;
    if (op === 'repairs.get') {
      return { status: 200, body: { ok: true, value: { id: 'rep-1', repairNumber: 'REP-2026-00042', revision: 2, status: 'received', issueDescription: 'Krone lose', notes: 'Am Schalter abgegeben', repairType: 'internal', actualCost: null, chargeToCustomer: null, workshopSupplierId: '', images: ['data:image/jpeg;base64,AAAA'], lines: [], openLineTotal: 0, allowedStatusTargets: ['diagnosed'] } } };
    }
    if (op === 'repairs.update') return { status: 200, body: { ok: true, value: { repairId: 'rep-1' } } };
    return { status: 200, body: { ok: true, value: { items: [] } } };
  };
  // Erst neu laden, damit die Maske ein GESPEICHERTES Bild kennt.
  await c.ev("window.__rpHomeOpen(); return 1;");
  await sleep(400);
  await c.ev("document.getElementById('rpSearch').value=''; return 1;");
  antwortGeber = ((frueher) => (url, body) => {
    const op = body && body.op;
    if (op === 'repairs.list') return { status: 200, body: { ok: true, value: { items: [{ id: 'rep-1', repairNumber: 'REP-2026-00042', itemBrand: 'Rolex', itemModel: 'DJ', status: 'received' }] } } };
    return frueher(url, body);
  })(antwortGeber);
  await c.ev("document.getElementById('rpSearchBtn').click(); return 1;");
  await sleep(600);
  await c.ev("const b=document.querySelectorAll('#rpList button')[0]; if (b) b.click(); return 1;");
  await sleep(700);
  const vorFoto = await c.ev("return document.querySelectorAll('#rpPhotoStrip .photo-thumb').length;");
  ok(vorFoto === 1, `§3 das gespeicherte Bild steht in der Maske (${vorFoto})`);

  // Ein neues Foto wie von der Kamera: ueber den Datei-Eingang.
  await c.ev(`
    const c2 = document.createElement('canvas'); c2.width = 40; c2.height = 30;
    const x = c2.getContext('2d'); x.fillStyle = '#c33'; x.fillRect(0, 0, 40, 30);
    const dataUrl = c2.toDataURL('image/jpeg', 0.9);
    const blob = await (await fetch(dataUrl)).blob();
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'neu.jpg', { type: 'image/jpeg' }));
    const inp = document.getElementById('rpPhotoInput');
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return 1;`);
  for (let i = 0; i < 30; i++) {
    const n = await c.ev("return document.querySelectorAll('#rpPhotoStrip .photo-thumb').length;");
    if (n === 2) break;
    await sleep(200);
  }
  const nachFoto = await c.ev("return document.querySelectorAll('#rpPhotoStrip .photo-thumb').length;");
  ok(nachFoto === 2, `§3 das neue Foto liegt daneben (${nachFoto})`);

  await c.ev("document.getElementById('rpSaveBtn').click(); return 1;");
  for (let i = 0; i < 60; i++) {
    const fertig = await c.ev("return !document.getElementById('rpSaveBtn').disabled;");
    if (fertig) break;
    await sleep(250);
  }
  await sleep(400);
  const z3 = JSON.parse(await c.ev(`return JSON.stringify({
    erfolg: document.getElementById('rpSuccess').textContent,
    sichtbar: !document.getElementById('rpSuccess').classList.contains('hidden'),
    fehler: document.getElementById('rpError').textContent,
    protokoll: (window.__PROTOKOLL || []).slice(-10),
  });`));
  const up3 = gesehen.filter((g) => g.body && g.body.op === 'repairs.update');
  ok(z3.sichtbar, `§3 die Aenderung mit Foto wird bestaetigt (${S(z3.erfolg)} / Fehler ${S(z3.fehler)})`);
  ok(up3.length === 1 && !("repairType" in up3[0].body.payload) && !("actualCost" in up3[0].body.payload) && !("chargeToCustomer" in up3[0].body.payload),
    `§3 kein Feld im Rumpf, das die Maske nicht zeigt (${S(up3[0] && Object.keys(up3[0].body.payload))})`);
  // Das gespeicherte Bild dieser Auskunft ist ALTBESTAND (nur `images`, keine Medienkennung): seit
  // MEDIA-REPAIR wird es beim ersten Speichern mit in die Ablage genommen, statt als `{keep:0}` auf
  // die alte Bildspalte zu zeigen. Der Plan traegt also zwei Ablagekennungen, in der Reihenfolge der Maske.
  ok(up3.length === 1 && S(up3[0].body.payload.photos) === S([{ stagingId: 'c'.repeat(64) }, { stagingId: 'c'.repeat(64) }])
    && gesehen.filter((g) => /staging/.test(g.url)).length === 2,
    `§3 der Bildplan: das Altbestandsfoto wird uebernommen, das neue haengt dahinter — zwei Ablagekennungen (${S(up3[0] && up3[0].body.payload.photos)})`);
  if (!z3.sichtbar) console.log('      (Diagnose §3) ' + S(z3.protokoll) + ' | ' + c.konsole.slice(-10).join(' ~ '));

  // ── §4 Werkstattwege: Arbeitszeile, Storno, Material, Gold, Rechnung ─────────────────────────
  {
    const rep = {
      id: 'rep-1', repairNumber: 'REP-2026-00042', revision: 5, status: 'ready',
      issueDescription: 'Krone lose', notes: '', repairType: 'internal', actualCost: null,
      chargeToCustomer: 40, workshopSupplierId: '', images: [], openLineTotal: 12,
      lines: [{ id: 'line-1', workType: 'service', costAmount: 12, status: 'OPEN', editable: true }],
      allowedStatusTargets: [], invoiceId: '',
    };
    antwortGeber = (url, body) => {
      const op = body && body.op;
      if (op === 'repairs.get') return { status: 200, body: { ok: true, value: rep } };
      if (op === 'repairs.list') return { status: 200, body: { ok: true, value: { items: [{ id: 'rep-1', repairNumber: 'REP-2026-00042', status: 'ready' }] } } };
      if (op === 'suppliers.list') return { status: 200, body: { ok: true, value: { items: [{ id: 'sup-1', name: 'Gold Souq Works' }] } } };
      return { status: 200, body: { ok: true, value: {} } };
    };
    await c.ev("window.__rpHomeOpen(); return 1;");
    await sleep(500);
    await c.ev("document.getElementById('rpSearchBtn').click(); return 1;");
    await sleep(600);
    await c.ev("const b=document.querySelectorAll('#rpList button')[0]; if (b) b.click(); return 1;");
    await sleep(900);
    const werkstattDa = await c.ev("return !document.getElementById('rpWorkCard').classList.contains('hidden') && document.querySelectorAll('#rpLineSupplier option').length >= 2;");
    ok(werkstattDa, '§4 die Werkstattkarte steht an einer bestehenden Reparatur, mit Lieferanten');

    // Die vier Werkstattwege liegen ZU — ein Telefon hat wenig Platz. Der Kopf ist der Schalter.
    const zu = await c.ev(`return Array.from(document.querySelectorAll('#rpWorkCard .fold'))
      .map((f) => f.id + ':' + (f.querySelector('.fold-body').classList.contains('hidden') ? 'zu' : 'auf')).join(',');`);
    ok(zu === 'rpFoldLine:zu,rpFoldMaterial:zu,rpFoldGold:zu,rpFoldInvoice:zu',
      `§4b beim Oeffnen liegen alle vier Abschnitte zu (${zu})`);
    const aufklappen = async (id) => c.ev(`document.querySelector('[data-fold="${id}"]').click();
      return document.getElementById('${id}').classList.contains('open')
        && !document.querySelector('#${id} .fold-body').classList.contains('hidden');`);
    ok(await aufklappen('rpFoldLine'), '§4b ein Tipp auf den Kopf klappt den Abschnitt auf');
    const nurEiner = await c.ev(`return document.querySelector('#rpFoldMaterial .fold-body').classList.contains('hidden');`);
    ok(nurEiner, '§4b …und nur diesen einen — die anderen bleiben, wie sie waren');
    ok(await c.ev(`document.querySelector('[data-fold="rpFoldLine"]').click();
      return document.querySelector('#rpFoldLine .fold-body').classList.contains('hidden')
        && !document.getElementById('rpFoldLine').classList.contains('open');`),
      '§4b derselbe Tipp klappt ihn wieder zu');
    for (const f of ['rpFoldLine', 'rpFoldMaterial', 'rpFoldGold', 'rpFoldInvoice']) await aufklappen(f);

    const knopf = async (id, vorbereiten) => {
      gesehen.length = 0;
      if (vorbereiten) await c.ev(vorbereiten + ' return 1;');
      await c.ev(`document.getElementById('${id}').click(); return 1;`);
      for (let i = 0; i < 40; i++) {
        if (gesehen.some((g) => g.body && g.body.op && g.body.op !== 'repairs.get' && g.body.op !== 'suppliers.list')) break;
        await sleep(200);
      }
      await sleep(400);
      return gesehen.filter((g) => g.body && g.body.op && g.body.op !== 'repairs.get' && g.body.op !== 'suppliers.list');
    };

    const linie = await knopf('rpLineAddBtn', "document.getElementById('rpLineCost').value='12.5'; document.getElementById('rpLineType').value='polishing'; document.getElementById('rpLineSupplier').value='sup-1';");
    ok(linie.length === 1 && linie[0].body.op === 'repairs.add_line'
      && linie[0].body.payload.costAmount === 12.5 && linie[0].body.payload.expectedRevision === 5
      && linie[0].body.payload.supplierId === 'sup-1',
    `§4 „Add work line" sendet repairs.add_line mit Betrag, Art, Lieferant und Fassung (${S(linie[0] && linie[0].body.payload)})`);

    // REPAIR-REDESIGN — eine WERKSTATTZEILE ohne Betrag geht nicht hinaus; eigene Arbeit ohne Betrag ist 0.000.
    const ohneBetrag = await knopf('rpLineAddBtn', "document.getElementById('rpLineCost').value=''; document.getElementById('rpLineSupplier').value='sup-1';");
    const meldung = await c.ev("return document.getElementById('rpWorkMsg').textContent;");
    ok(ohneBetrag.length === 0 && /workshop line needs a cost above zero/.test(meldung),
      `§4 Werkstattzeile ohne Betrag: NICHTS geht hinaus, die Maske sagt es (${S(meldung)})`);
    const eigen0 = await knopf('rpLineAddBtn', "document.getElementById('rpLineCost').value=''; document.getElementById('rpLineType').value='polishing'; document.getElementById('rpLineSupplier').value='__INHOUSE__';");
    ok(eigen0.length === 1 && eigen0[0].body.op === 'repairs.add_line' && eigen0[0].body.payload.costAmount === 0
      && !('supplierId' in eigen0[0].body.payload),
      `§4 eigene Arbeit ohne Betrag geht als 0.000 hinaus, ohne Lieferant (${S(eigen0[0] && eigen0[0].body.payload)})`);

    const material = await knopf('rpMatAddBtn', "document.getElementById('rpMatKind').value='gold'; document.getElementById('rpMatText').value='21K Draht'; document.getElementById('rpMatSupplier').value='sup-1'; document.getElementById('rpMatCost').value='30'; document.getElementById('rpMatWeight').value='3.5'; document.getElementById('rpMatKarat').value='21K';");
    ok(material.length === 1 && material[0].body.op === 'repairs.add_material'
      && material[0].body.payload.rows.length === 1 && material[0].body.payload.rows[0].weightGrams === 3.5
      && material[0].body.payload.rows[0].karat === '21K' && !('caratPerPiece' in material[0].body.payload.rows[0]),
    `§4 „Add material" sendet repairs.add_material als eine Position (${S(material[0] && material[0].body.payload.rows)})`);

    const gold = await knopf('rpGoldAddBtn', "document.getElementById('rpGoldSource').value='customer'; document.getElementById('rpGoldSource').dispatchEvent(new Event('change')); document.getElementById('rpGoldKarat').value='18K'; document.getElementById('rpGoldReceived').value='8'; document.getElementById('rpGoldUsed').value='6'; document.getElementById('rpGoldLeftover').value='credit';");
    ok(gold.length === 1 && gold[0].body.op === 'repairs.record_gold_usage'
      && gold[0].body.payload.leftover === 'credit' && !('supplierId' in gold[0].body.payload),
    `§4 „Record gold" sendet Kundengold ohne Lieferant (${S(gold[0] && gold[0].body.payload)})`);

    const rechnung = await knopf('rpInvoiceBtn', "document.getElementById('rpTaxScheme').value='VAT_10';");
    ok(rechnung.length === 1 && rechnung[0].body.op === 'repairs.create_invoice'
      && rechnung[0].body.payload.taxScheme === 'VAT_10' && rechnung[0].body.payload.expectedRevision === 5,
    `§4 „Create invoice" sendet repairs.create_invoice mit Steuerart und Fassung (${S(rechnung[0] && rechnung[0].body.payload)})`);

    // Storno: zwei Klicks (der erste fragt nach), dann geht genau ein Befehl hinaus.
    gesehen.length = 0;
    await c.ev("const b=document.querySelector('[data-line-cancel]'); b.click(); return 1;");
    const nachfrage = await c.ev("return document.querySelector('[data-line-cancel]').textContent;");
    const sofort = gesehen.filter((g) => g.body && g.body.op === 'repairs.cancel_line').length;
    await c.ev("const b=document.querySelector('[data-line-cancel]'); b.click(); return 1;");
    for (let i = 0; i < 40; i++) { if (gesehen.some((g) => g.body && g.body.op === 'repairs.cancel_line')) break; await sleep(200); }
    const storno = gesehen.filter((g) => g.body && g.body.op === 'repairs.cancel_line');
    ok(/Really cancel/.test(nachfrage) && sofort === 0 && storno.length === 1
      && storno[0].body.payload.lineId === 'line-1' && storno[0].body.payload.expectedRevision === 5,
    `§4 „Cancel line" fragt erst nach und sendet dann genau einmal (${S(nachfrage)}; ${S(storno[0] && storno[0].body.payload)})`);

    // Eine bereits fakturierte Reparatur bietet keine zweite Rechnung an.
    rep.invoiceId = 'inv-1';
    await c.ev("window.__rpHomeOpen(); return 1;");
    await sleep(400);
    await c.ev("document.getElementById('rpSearchBtn').click(); return 1;");
    await sleep(500);
    await c.ev("const b=document.querySelectorAll('#rpList button')[0]; if (b) b.click(); return 1;");
    await sleep(800);
    const versteckt = await c.ev("return document.getElementById('rpInvoiceBtn').classList.contains('hidden');");
    ok(versteckt, '§4 eine fakturierte Reparatur bietet keine zweite Rechnung an');
  }

  // ── §5 MOBILE-REPAIR-GALLERY: Kamera ODER Galerie im echten Browser ───────────────────────────
  //
  // Dieselben Felder, dieselbe Groessenregel (`resizePhoto` der Seite, woertlich), dieselbe Ablage.
  // Galeriebilder kommen DAZU, Doppeltes nicht; ein gestoerter Upload speichert nichts, und das
  // erneute Speichern laedt nur nach, was noch fehlt.
  {
    gesehen.length = 0;
    // Upload 1 = Ausweis, 2 = erstes Reparaturfoto, 3 = zweites → scheitert EINMAL (Verbindung weg).
    let uploadNr = 0, stagingFehler = 1;
    antwortGeber = (url, body) => {
      if (/staging/.test(url)) {
        uploadNr += 1;
        if (uploadNr === 3 && stagingFehler > 0) { stagingFehler -= 1; return { status: 503, body: { code: 'MEDIA_STORE_BUSY' } }; }
        // Die Kennung ist der Hash der Bytes — wie am Primary.
        return { status: 201, body: { stagingId: createHash('sha256').update(String(body && body.dataBase64)).digest('hex') } };
      }
      const op = body && body.op;
      if (op === 'customers.create') return { status: 200, body: { ok: true, value: { customerId: 'c-gal', name: 'Gal Lerie' } } };
      if (op === 'repairs.create') return { status: 200, body: { ok: true, value: { repairId: 'rep-gal', repairNumber: 'REP-2026-00077' } } };
      if (op === 'repairs.get') {
        return { status: 200, body: { ok: true, value: { id: 'rep-gal', repairNumber: 'REP-2026-00077', revision: 1, status: 'received', issueDescription: 'Band gerissen', notes: '', images: [], mediaIds: [], lines: [], openLineTotal: 0, allowedStatusTargets: [] } } };
      }
      return { status: 200, body: { ok: true, value: { items: [] } } };
    };
    await c.ev("document.getElementById('rpNewBtn').click(); return 1;");
    await sleep(300);

    const felder = await c.ev(`const k = document.getElementById('rpPhotoInput'), g = document.getElementById('rpGalleryInput'),
      ik = document.getElementById('rpCustomerIdPhoto'), ig = document.getElementById('rpCustomerIdPhotoGallery');
      return { kCap: k.getAttribute('capture'), kMulti: k.multiple, gCap: g.hasAttribute('capture'), gMulti: g.multiple, gAccept: g.accept,
        ikCap: ik.getAttribute('capture'), igCap: ig.hasAttribute('capture'),
        lk: document.getElementById('rpTakePhoto').htmlFor, lg: document.getElementById('rpChooseGallery').htmlFor,
        lik: document.getElementById('rpCustomerIdTake').htmlFor, lig: document.getElementById('rpCustomerIdGallery').htmlFor };`);
    ok(felder.kCap === 'environment' && felder.kMulti && !felder.gCap && felder.gMulti && felder.gAccept === 'image/*'
      && felder.ikCap === 'environment' && !felder.igCap
      && felder.lk === 'rpPhotoInput' && felder.lg === 'rpGalleryInput' && felder.lik === 'rpCustomerIdPhoto' && felder.lig === 'rpCustomerIdPhotoGallery',
      `§5 echte Felder: Kamera mit capture, Galerie ohne — fuer Reparaturfotos und Ausweis (${S(felder)})`);

    // 360 px Telefonbreite mit den Stilen der echten Seite: beide Knoepfe nebeneinander, kein Querscrollen.
    await c.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
    const knoepfe = await c.ev(`const st = document.createElement('style'); st.textContent = ${S(SEITEN_CSS)}; document.head.appendChild(st);
      await new Promise((r) => setTimeout(r, 150));
      const a = document.getElementById('rpTakePhoto').getBoundingClientRect(), b = document.getElementById('rpChooseGallery').getBoundingClientRect();
      const r = { quer: document.documentElement.scrollWidth, nebeneinander: Math.abs(a.top - b.top) < 2 && b.left > a.right - 1,
        breiteA: Math.round(a.width), breiteB: Math.round(b.width), hoehe: Math.round(a.height), rechts: Math.round(b.right) };
      st.remove(); return r;`);
    await c.send('Emulation.clearDeviceMetricsOverride');
    ok(knoepfe.quer <= 360 && knoepfe.nebeneinander && knoepfe.breiteA >= 120 && knoepfe.breiteB >= 120 && knoepfe.hoehe >= 60 && knoepfe.rechts <= 360,
      `§5 360 px: „Take photo" und „Choose from gallery" nebeneinander, gross genug, kein Querscrollen (${S(knoepfe)})`);

    // Bilder wie aus der Galerie: echte JPEG-Dateien, gesetzt ueber DataTransfer (so liefert der Browser die Wahl).
    const waehle = async (id, bilder) => c.ev(`
      const dt = new DataTransfer();
      for (const [farbe, w, h] of ${S(bilder)}) {
        const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
        const x = cv.getContext('2d'); x.fillStyle = farbe; x.fillRect(0, 0, w, h);
        const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9));
        dt.items.add(new File([blob], farbe.replace('#', '') + '.jpg', { type: 'image/jpeg' }));
      }
      const inp = document.getElementById(${S(id)});
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return 1;`);
    const daumen = () => c.ev("return document.querySelectorAll('#rpPhotoStrip .photo-thumb').length;");
    const warteAuf = async (n) => { for (let i = 0; i < 40; i++) { if (await daumen() === n) return; await sleep(150); } };

    // Ausweis aus der Galerie → Vorschau, dann reist er als Kennung mit dem neuen Kunden.
    await waehle('rpCustomerIdPhotoGallery', [['#123456', 60, 40]]);
    for (let i = 0; i < 30; i++) { if (await c.ev("return !document.getElementById('rpCustomerIdPreview').classList.contains('hidden');")) break; await sleep(150); }
    const ausweis = await c.ev("const p = document.getElementById('rpCustomerIdPreview'); return { sichtbar: !p.classList.contains('hidden'), jpeg: /^data:image\\/jpeg;base64,/.test(p.src), leer: document.getElementById('rpCustomerIdPhotoGallery').value === '' };");
    ok(ausweis.sichtbar && ausweis.jpeg && ausweis.leer, `§5 Ausweis aus der Galerie: Vorschau, Feld wieder leer (${S(ausweis)})`);
    await c.ev("document.getElementById('rpCustomerFirst').value='Gal'; document.getElementById('rpCustomerLast').value='Lerie'; document.getElementById('rpCustomerCreateBtn').click(); return 1;");
    for (let i = 0; i < 30; i++) { if (await c.ev("return !document.getElementById('rpCustomerPicked').classList.contains('hidden');")) break; await sleep(150); }
    const kunde = gesehen.filter((g) => g.body && g.body.op === 'customers.create')[0];
    ok(kunde && /^[0-9a-f]{64}$/.test(String(kunde.body.payload.idPhotoStagingId)) && !/data:/.test(S(kunde.body)),
      `§5 …der Kunde traegt die Ausweis-Kennung, keine Bytes (${S(kunde && kunde.body.payload.idPhotoStagingId)})`);

    // Galerie: drei Bilder, eines doppelt; eines ist gross (2400 × 1200) → dieselbe Groessenregel wie die Kamera.
    await waehle('rpGalleryInput', [['#cc3333', 2400, 1200], ['#33aa55', 50, 50], ['#cc3333', 2400, 1200]]);
    await warteAuf(2);
    await sleep(200);
    const nachGalerie = await c.ev(`const imgs = [...document.querySelectorAll('#rpPhotoStrip .photo-thumb img')];
      await Promise.all(imgs.map((i) => i.complete ? 0 : new Promise((r) => { i.onload = r; i.onerror = r; })));
      return { n: imgs.length, breite: imgs.map((i) => i.naturalWidth), fehler: document.getElementById('rpError').textContent,
        zaehler: document.getElementById('rpPhotoCount').textContent, leer: document.getElementById('rpGalleryInput').value === '' };`);
    ok(nachGalerie.n === 2 && /1 photo\(s\) already added/.test(nachGalerie.fehler) && nachGalerie.leer,
      `§5 Galerie: zwei Bilder dazu, das doppelte benannt statt doppelt hochgeladen (${S(nachGalerie)})`);
    ok(nachGalerie.breite[0] === 1600 && nachGalerie.breite[1] === 50,
      `§5 …grosses Galeriebild auf 1600 px verkleinert (dieselbe Regel wie Kamera und Einkauf), kleines unveraendert (${S(nachGalerie.breite)})`);

    // Kamera dazu — dieselbe Liste.
    await waehle('rpPhotoInput', [['#3355cc', 40, 30]]);
    await warteAuf(3);
    ok(await daumen() === 3 && /3 of 6 — 3 more possible/.test(await c.ev("return document.getElementById('rpPhotoCount').textContent;")),
      '§5 Kamera haengt an dieselbe Liste an: 3 von 6');

    // Das zweite (gruene) vor dem Speichern entfernen.
    await c.ev("document.querySelectorAll('#rpPhotoStrip .photo-thumb')[1].querySelector('.rm').click(); return 1;");
    await warteAuf(2);
    ok(await daumen() === 2, '§5 ein einzelnes Foto laesst sich vor dem Speichern entfernen');

    // Speichern — das erste Foto liegt schon in der Ablage, das zweite scheitert: nichts gespeichert, Fotos bleiben.
    const speichern = async () => {
      await c.ev("document.getElementById('rpSaveBtn').click(); return 1;");
      await sleep(150);
      for (let i = 0; i < 60; i++) { if (await c.ev("return !document.getElementById('rpSaveBtn').disabled;")) break; await sleep(200); }
      await sleep(300);
    };
    await c.ev("document.getElementById('rpIssue').value='Band gerissen'; return 1;");
    await speichern();
    const gestoert = await c.ev("return { fehler: document.getElementById('rpError').textContent, n: document.querySelectorAll('#rpPhotoStrip .photo-thumb').length, knopf: document.getElementById('rpSaveBtn').textContent };");
    const anlagen = () => gesehen.filter((g) => g.body && g.body.op === 'repairs.create');
    ok(anlagen().length === 0 && /could not be uploaded \(MEDIA_STORE_BUSY\) — nothing was saved/.test(gestoert.fehler) && gestoert.n === 2,
      `§5 Upload gestoert → keine Reparatur, Fotos bleiben, Grund in Worten (${S(gestoert)})`);

    // Erneut speichern (Verbindung wieder da): nur das fehlende Foto wird nachgeladen, genau EINE Reparatur entsteht.
    await speichern();
    const fertig = await c.ev("return { erfolg: document.getElementById('rpSuccess').textContent, n: document.querySelectorAll('#rpPhotoStrip .photo-thumb').length };");
    const anlage = anlagen()[0];
    const fotos = (anlage && anlage.body.payload.photos) || [];
    const uploads = gesehen.filter((g) => /staging/.test(g.url));
    ok(anlagen().length === 1 && /REP-2026-00077/.test(fertig.erfolg), `§5 Wiederholung → genau EINE Reparatur, bestaetigt (${S(fertig)})`);
    ok(fotos.length === 2 && fotos.every((p) => /^[0-9a-f]{64}$/.test(p.stagingId)) && fotos[0].stagingId !== fotos[1].stagingId && !/data:/.test(S(anlage.body)),
      `§5 …mit beiden Fotos als Ablagekennungen, keine Bytes im Befehl (${S(fotos)})`);
    const hash = (u) => createHash('sha256').update(String(u && u.body && u.body.dataBase64)).digest('hex');
    ok(uploads.length === 4 && uploads.every((u) => u.body && u.body.mime === 'image/jpeg')
      && hash(uploads[2]) === hash(uploads[3]) && hash(uploads[1]) !== hash(uploads[3]),
      `§5 …Ausweis + Foto 1 + Foto 2 (gescheitert) + Foto 2 erneut = 4 Uploads; Foto 1 wurde NICHT noch einmal gesendet (${uploads.length})`);
    ok(fotos[0] && fotos[0].stagingId === hash(uploads[1]) && fotos[1].stagingId === hash(uploads[3]),
      '§5 …Titelbild = das zuerst gewaehlte Galeriebild, dahinter das Kamerafoto (Reihenfolge der Maske)');
  }

  // ── §6 REPAIR-WORKFLOW (v0.8.94): tatsächlicher Abholtag, „Returned" mit zweitem Antippen, „Reopen as …" ──
  {
    const tag = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
    const rep = {
      id: 'rep-wf', repairNumber: 'REP-2026-00091', revision: 3, status: 'ready', issueDescription: 'Glas', notes: '',
      repairType: 'internal', actualCost: null, chargeToCustomer: 30, workshopSupplierId: '', images: [], lines: [],
      openLineTotal: 0, receivedAt: '2026-08-15T12:00:00.000Z', allowedStatusTargets: ['picked_up', 'returned'], invoiceId: '',
    };
    antwortGeber = (url, body) => {
      const op = body && body.op;
      if (op === 'repairs.get') return { status: 200, body: { ok: true, value: rep } };
      if (op === 'repairs.list') return { status: 200, body: { ok: true, value: { items: [{ id: rep.id, repairNumber: rep.repairNumber, status: rep.status }] } } };
      if (op === 'suppliers.list') return { status: 200, body: { ok: true, value: { items: [] } } };
      return { status: 200, body: { ok: true, value: {} } };
    };
    const oeffnen = async () => {
      await c.ev("window.__rpHomeOpen(); return 1;"); await sleep(500);
      await c.ev("document.getElementById('rpSearchBtn').click(); return 1;"); await sleep(600);
      await c.ev("const b=document.querySelectorAll('#rpList button')[0]; if (b) b.click(); return 1;"); await sleep(900);
    };
    const tippen = async (text, vorbereiten) => {
      gesehen.length = 0;
      if (vorbereiten) await c.ev(vorbereiten + ' return 1;');
      await c.ev(`const b=[...document.querySelectorAll('#rpStatusRow button')].find(x=>x.textContent.trim()===${S(text)}); if (b) b.click(); return 1;`);
      for (let i = 0; i < 20; i++) { if (gesehen.some((g) => g.body && g.body.op === 'repairs.update_status')) break; await sleep(150); }
      await sleep(300);
      return gesehen.filter((g) => g.body && g.body.op === 'repairs.update_status');
    };
    await oeffnen();
    const feld = await c.ev(`const d=document.getElementById('rpPickupDate'); const b=[...document.querySelectorAll('#rpStatusRow button')].map(x=>x.textContent.trim());
      return { da: !!d, value: d && d.value, min: d && d.min, max: d && d.max, knoepfe: b };`);
    ok(feld.da && feld.value === tag(0) && feld.min === '2026-08-15' && feld.max === tag(1) && S(feld.knoepfe) === S(['Mark as picked_up', 'Mark as returned']),
      `§6 „ready": Abholtag-Feld (heute, nicht vor der Annahme, nicht künftig) und die Schritte des Primary (${S(feld)})`);
    const zukunft = await tippen('Mark as picked_up', `document.getElementById('rpPickupDate').value='${tag(3)}';`);
    const fehler = await c.ev("return document.getElementById('rpError').textContent;");
    ok(zukunft.length === 0 && /cannot be in the future/.test(fehler), `§6 künftiger Abholtag: nichts geht hinaus, die Maske sagt es (${S(fehler)})`);
    const abholen = await tippen('Mark as picked_up', `document.getElementById('rpPickupDate').value='${tag(-2)}';`);
    ok(abholen.length === 1 && abholen[0].body.payload.status === 'picked_up' && abholen[0].body.payload.pickedUpDate === tag(-2)
      && abholen[0].body.payload.expectedRevision === 3,
      `§6 „picked_up" mit dem tatsächlichen Abholtag ${tag(-2)} und der Fassung (${S(abholen[0] && abholen[0].body.payload)})`);
    await oeffnen();
    const erst = await tippen('Mark as returned');
    const zweiterText = await c.ev("return [...document.querySelectorAll('#rpStatusRow button')].map(x=>x.textContent.trim()).join('|');");
    ok(erst.length === 0 && /Tap again: return without repair/.test(zweiterText), `§6 „returned": das erste Antippen schickt nichts (${zweiterText})`);
    rep.status = 'returned'; rep.revision = 4; rep.allowedStatusTargets = ['ready'];
    const zweit = await tippen('Tap again: return without repair');
    ok(zweit.length === 1 && zweit[0].body.payload.status === 'returned' && !('pickedUpDate' in zweit[0].body.payload),
      `§6 …das zweite gibt zurück (${S(zweit[0] && zweit[0].body.payload)})`);
    await oeffnen();
    const reopen = await c.ev("return { knoepfe: [...document.querySelectorAll('#rpStatusRow button')].map(x=>x.textContent.trim()), datum: !!document.getElementById('rpPickupDate') };");
    ok(S(reopen.knoepfe) === S(['Reopen as ready']) && !reopen.datum, `§6 zurückgegeben: „Reopen as ready", kein Abholtag (${S(reopen)})`);
    const wieder = await tippen('Reopen as ready');
    ok(wieder.length === 1 && wieder[0].body.payload.status === 'ready' && wieder[0].body.payload.expectedRevision === 4,
      `§6 „Reopen" sendet denselben Statusbefehl mit der Fassung (${S(wieder[0] && wieder[0].body.payload)})`);
    // Rechnung mit ausdrücklich gewähltem Tag (z. B. wenn das Quartal des Abholtags schon zu ist); leer = Abholtag/heute.
    await oeffnen();
    const leer = await c.ev("const d=document.getElementById('rpInvoiceDate'); return { value: d.value, max: d.max };");
    gesehen.length = 0;
    await c.ev(`document.getElementById('rpInvoiceDate').value='${tag(-1)}'; document.getElementById('rpInvoiceBtn').click(); return 1;`);
    for (let i = 0; i < 20; i++) { if (gesehen.some((g) => g.body && g.body.op === 'repairs.create_invoice')) break; await sleep(150); }
    const rechnung = gesehen.filter((g) => g.body && g.body.op === 'repairs.create_invoice');
    ok(leer.value === '' && leer.max === tag(1) && rechnung.length === 1 && rechnung[0].body.payload.invoiceDate === tag(-1),
      `§6 Rechnungsdatum: beim Öffnen leer, gewählter Tag reist im Auftrag (${S(leer)} ${S(rechnung[0] && rechnung[0].body.payload)})`);
  }

  // ── §F3 HOTFIX — Kategorie: Auswahl aus dem Feldschema, die AI wählt nur eine eindeutige ─────────
  {
    let aiAntwort = { itemBrand: 'Rolex', itemModel: 'Datejust', itemCategory: 'Watch' };
    antwortGeber = (u, body) => {
      if (String(u).includes('/api/ai/identify')) return { status: 200, body: { result: { fields: aiAntwort } } };
      if (/staging/.test(u)) return { status: 201, body: { stagingId: 'b'.repeat(64) } };
      const op = body && body.op;
      if (op === 'customers.create') return { status: 200, body: { ok: true, value: { customerId: 'c-f3', name: 'F3 Kunde' } } };
      if (op === 'repairs.create') return { status: 200, body: { ok: true, value: { repairId: 'rep-f3', repairNumber: 'REP-2026-00093' } } };
      if (op === 'repairs.get') {
        return { status: 200, body: { ok: true, value: { id: 'rep-f3', repairNumber: 'REP-2026-00093', revision: 1, status: 'received', issueDescription: 'Krone lose',
          itemCategoryId: 'cat-accessory', notes: '', repairType: 'internal', actualCost: null, chargeToCustomer: null, receivedAt: '2026-08-15T12:00:00.000Z',
          images: [], lines: [], openLineTotal: 0, allowedStatusTargets: ['diagnosed'] } } };
      }
      return { status: 200, body: { ok: true, value: { items: [] } } };
    };
    await c.ev("window.__rpHomeOpen(); return 1;"); await sleep(400);
    await c.ev("document.getElementById('rpNewBtn').click(); return 1;"); await sleep(400);
    const opts = await c.ev("return Array.from(document.getElementById('rpCategory').options).map((o) => o.value);");
    ok(opts[0] === '' && opts.slice(1).join(',') === 'cat-watch,cat-gold-jewelry,cat-branded-gold-jewelry,cat-original-gold-jewelry,cat-accessory,cat-spare-part',
      `§F3 Kategorie-Auswahl: leer + die sechs Kategorien des Feldschemas (${S(opts)})`);
    const foto = async () => c.ev(`
      const c2 = document.createElement('canvas'); c2.width = 40; c2.height = 30;
      const x = c2.getContext('2d'); x.fillStyle = '#3a6'; x.fillRect(0, 0, 40, 30);
      const blob = await (await fetch(c2.toDataURL('image/jpeg', 0.9))).blob();
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'ai.jpg', { type: 'image/jpeg' }));
      const inp = document.getElementById('rpPhotoInput'); inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }));
      return 1;`);
    await foto();
    for (let i = 0; i < 30; i++) { if (!(await c.ev("return document.getElementById('rpAiBtn').classList.contains('hidden');"))) break; await sleep(200); }
    gesehen.length = 0;
    await c.ev("document.getElementById('rpAiBtn').click(); return 1;");
    for (let i = 0; i < 30; i++) { if (await c.ev("return document.getElementById('rpCategory').value === 'cat-watch' && document.getElementById('rpBrand').value === 'Rolex';")) break; await sleep(200); }
    const nachAi = await c.ev("return { cat: document.getElementById('rpCategory').value, brand: document.getElementById('rpBrand').value, msg: document.getElementById('rpAiMsg').textContent };");
    const aiRumpf = (gesehen.find((g) => String(g.url).includes('/api/ai/identify')) || {}).body || {};
    ok(nachAi.cat === 'cat-watch' && nachAi.brand === 'Rolex', `§F3 AI erkennt „Watch" eindeutig → Kategorie Watch gewählt (${S(nachAi)})`);
    ok(/Categories: Watch \| Gold-Diamond Jewellery \| Branded Gold Jewelry/.test(String(aiRumpf.hints || '')),
      `§F3 die AI bekommt die erlaubten Kategorienamen als Hinweis (${S(aiRumpf.hints)})`);
    // Eine manuelle Wahl bleibt; eine unklare Antwort setzt nichts.
    await c.ev("document.getElementById('rpCategory').value = 'cat-accessory'; return 1;");
    aiAntwort = { itemCategory: 'Watch' };
    await c.ev("document.getElementById('rpAiBtn').click(); return 1;"); await sleep(900);
    ok(await c.ev("return document.getElementById('rpCategory').value;") === 'cat-accessory', '§F3 eine gewählte Kategorie überschreibt die AI nicht');
    // Speichern: die MANUELL gewählte Kategorie reist mit dem Anlagebefehl; die gespeicherte steht danach in der Maske.
    await c.ev("document.getElementById('rpCustomerFirst').value='F3'; document.getElementById('rpCustomerLast').value='Kunde'; document.getElementById('rpCustomerCreateBtn').click(); return 1;");
    await sleep(800);
    gesehen.length = 0;
    await c.ev("document.getElementById('rpIssue').value='Krone lose'; document.getElementById('rpSaveBtn').click(); return 1;");
    for (let i = 0; i < 40; i++) { if (gesehen.some((g) => g.body && g.body.op === 'repairs.create')) break; await sleep(250); }
    await sleep(800);
    const anlageF3 = gesehen.filter((g) => g.body && g.body.op === 'repairs.create');
    ok(anlageF3.length === 1 && anlageF3[0].body.payload.itemCategoryId === 'cat-accessory',
      `§F3 Speichern: die manuell gewählte Kategorie reist mit (nicht die der AI) (${S(anlageF3[0] && anlageF3[0].body.payload.itemCategoryId)})`);
    ok(await c.ev("return document.getElementById('rpCategory').value;") === 'cat-accessory', '§F3 nach dem Speichern zeigt die Maske die gespeicherte Kategorie');
    // Neue Erfassung: eine unklare Antwort setzt nichts.
    await c.ev("window.__rpHomeOpen(); return 1;"); await sleep(400);
    await c.ev("document.getElementById('rpNewBtn').click(); return 1;"); await sleep(400);
    await foto();
    for (let i = 0; i < 30; i++) { if (!(await c.ev("return document.getElementById('rpAiBtn').classList.contains('hidden');"))) break; await sleep(200); }
    aiAntwort = { itemCategory: 'Gold' };
    await c.ev("document.getElementById('rpAiBtn').click(); return 1;"); await sleep(900);
    // REPAIR-MOBILE-PARITY (Owner 17.12.) — eine neue Reparatur beginnt mit Watch; die unklare Antwort ändert daran nichts.
    ok(await c.ev("return document.getElementById('rpCategory').value;") === 'cat-watch', '§F3 unklare Antwort („Gold" passt auf keine Kategorie genau): keine erzwungene Kategorie — die Vorwahl Watch bleibt');
    // REPAIR-MOBILE-PARITY — die Artikelfelder der Kategorie (aus REPAIR_FIELDS), Abhängigkeit und Kategorie-Wechsel.
    const felder = await c.ev(`const ids = () => [...document.querySelectorAll('#rpAttrs [data-rp-attr]')].map((e) => e.dataset.rpAttr);
      const vorher = ids();
      const karatVorher = document.getElementById('rparow_karat_color').classList.contains('hidden');
      const m = document.getElementById('rpa_material'); m.value = 'Solid Gold'; m.dispatchEvent(new Event('change'));
      const karatNachher = document.getElementById('rparow_karat_color').classList.contains('hidden');
      const k = document.getElementById('rpCategory'); k.value = 'cat-gold-jewelry'; k.dispatchEvent(new Event('change'));
      return { vorher, karatVorher, karatNachher, gold: ids(), beschreibung: !!document.getElementById('rpItemDescription') };`);
    ok(['dial', 'bezel', 'material'].every((x) => felder.vorher.includes(x)) && felder.karatVorher && !felder.karatNachher
      && felder.gold.includes('item_type') && !felder.gold.includes('dial') && !felder.beschreibung,
      `§RMP Watch: Dial/Bezel/Material; Karat erst bei Gold; Wechsel → Felder der neuen Kategorie; keine Item Description (${S(felder)})`);
    const protokollF3 = await c.ev('return (window.__PROTOKOLL || []).filter((x) => !/^fetch /.test(x));');
    ok(protokollF3.length === 0, `§F3 kein Seitenfehler (${S(protokollF3.slice(0, 2))})`);
  }
} catch (e) {
  FAIL++; fails.push('ABBRUCH: ' + String(e && e.stack ? e.stack : e));
  console.log('  x ABBRUCH: ' + String(e && e.stack ? e.stack : e));
  if (c) console.log('      Konsole: ' + c.konsole.slice(-10).join(' ~ '));
} finally {
  try { c?.close(); } catch { /* zu */ }
  try { await closeEdge(edgeWs, CDP_PORT); } catch { /* egal */ }
  try { edge?.kill(); } catch { /* zu */ }
  edgeRest = await waitEdgeProfileGone(PROFILE);
  try { server.close(); } catch { /* zu */ }
  try { rmSync(RUN, { recursive: true, force: true }); } catch { /* egal */ }
}
ok(edgeRest === 0, `AUFRAEUMEN kein Prozess des Test-Browsers laeuft noch (${edgeRest})`);

console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — preg5 mobile repair page: ${PASS} passed, ${FAIL} failed`);
if (FAIL > 0) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('PRE_G5_MOBILE_REPAIR_PAGE_PROVED');
