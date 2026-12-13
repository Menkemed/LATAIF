// MULTI-BRANCH READ-ONLY — Schema-Kompatibilität im GEBAUTEN Nur-Lesen-Fenster (Plan V4 §13, Release v0.8.135).
// Eine echte Filiale (Yateem Center) richtet ihre Abzüge ein; daraus erzeugt der Test mit dem echten Datenschlüssel
// (Passwort → argon2id → AES-256-GCM, Format wie filialabzug.rs) verschlüsselte Abzüge mit veränderter Datenbank und
// öffnet jeden im gebauten Nur-Lesen-Fenster: kompatible werden angezeigt, inkompatible abgelehnt (nichts geladen).
// Nur Test-exe (e2e-Build), Test-Kennung, Test-Datenordner, Test-„Drive“ unter %TEMP%.
// Run: node test/e2e/filialansicht-schema.e2e.mjs
import { spawn, execFileSync } from 'node:child_process';
import { e2ePreflight, PROD_IDENT } from './_e2e-preflight.mjs';
import { killTestImage } from './_e2e-process.mjs';
import { mkdirSync, rmSync, existsSync, readdirSync, statSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, argon2Sync, createDecipheriv, createCipheriv, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const REPO = process.cwd();
const APP = join(REPO, 'src-tauri/target/debug/lataif.exe');
const IDENT = 'com.lataif.app.e2e';
const V_IDENT = IDENT + '.filialansicht';
const MAIN_CDP = 9223, V_CDP = 9233, PORT = 3011;
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const PW = 'yateem-geheim-2026';

const RUN = join(os.tmpdir(), 'lataif-filialansicht-schema', 'run-' + Date.now());
const APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const MAIN_DATA = join(APPDATA, IDENT), MAIN_LOCAL = join(LOCALAPPDATA, IDENT);
const BIZ_DB = join(MAIN_DATA, 'lataif.db');
const PROD_ZEIGER = join(APPDATA, PROD_IDENT, 'data-location.json');
const PROD_ROOT = (() => { try { return String(JSON.parse(readFileSync(PROD_ZEIGER, 'utf8')).dataRoot || ''); } catch { return ''; } })();
const PROD = [PROD_ZEIGER, ...(PROD_ROOT ? [join(PROD_ROOT, 'lataif.db'), join(PROD_ROOT, 'lataif_sync_server.db')] : [])];
const DRIVE = join(RUN, 'drive'), PARK = join(RUN, 'park'), WORK = join(RUN, 'work');

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  x ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const env = (extra = {}) => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp'), ...extra });
const sig = (f) => { try { const s = statSync(f); return `${s.size}:${s.mtimeMs}:${createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 16)}`; } catch { return 'fehlt'; } };
const ls = (d) => { try { return readdirSync(d).sort(); } catch { return []; } };
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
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
function testProzesse() {
  const out = ps(`Get-CimInstance Win32_Process -Filter "Name='lataif.exe'" | Where-Object { $_.ExecutablePath -eq '${APP.replace(/'/g, "''")}' } | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }`);
  return out ? out.split(/\r?\n/).map((l) => { const [pid, ...r] = l.split('|'); return { pid: Number(pid), cmd: r.join('|') }; }) : [];
}
const viewerPids = () => testProzesse().filter((p) => p.cmd.includes('--filialansicht')).map((p) => p.pid);
const mainPids = () => testProzesse().filter((p) => !p.cmd.includes('--filialansicht')).map((p) => p.pid);
async function waitFor(fn, ms = 30000, step = 400) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(step); } return null; }
function killAll() { try { killTestImage('lataif.exe'); } catch {} }
async function allesWeg() { await waitFor(() => testProzesse().length === 0, 30000); }
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)}); if(!b) return 'NO'; b.click(); return 'OK';`);
const inv = (c, cmd, args = {}) => c.ev(`return await window.__TAURI_INTERNALS__.invoke(${S(cmd)}, ${S(args)});`);
const gehe = (c, pfad) => c.ev(`history.pushState({}, '', ${S(pfad)}); dispatchEvent(new PopStateEvent('popstate')); return 1;`);
const fensterSchliessen = (pid) => { try { ps('(Get-Process -Id ' + pid + ').CloseMainWindow() | Out-Null'); } catch {} };
const viewerDirs = () => [APPDATA, LOCALAPPDATA].flatMap((b) => ls(b).filter((n) => n.startsWith(V_IDENT)).map((n) => join(b, n)));
const kundenName = (n) => { let db; try { db = new DatabaseSync(BIZ_DB, { readOnly: true }); return db.prepare('SELECT COUNT(*) AS n FROM customers WHERE first_name = ?').get(n).n; } catch { return -1; } finally { try { db?.close(); } catch {} } };
async function anmeldenAls(c, firma, filiale) {
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    if (await exists(c, 'a[href="/settings"]')) return true;
    if (await exists(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
      await setVal(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]', firma);
      await setVal(c, 'input[placeholder="e.g. Main Store"]', filiale);
      await clickText(c, 'Next'); await waitFor(() => exists(c, 'input[placeholder="Full name"]'));
      await setVal(c, 'input[placeholder="Full name"]', 'Owner ' + filiale);
      await setVal(c, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
      await setVal(c, 'input[placeholder="Choose a password"]', ONBOARD_PW);
      await clickText(c, 'Next'); await waitFor(() => exists(c, 'input[placeholder="10"]'));
      await setVal(c, 'input[placeholder="10"]', '10');
      await c.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;`);
    }
    await sleep(700);
  }
  throw new Error('Oberfläche kam nicht (' + filiale + ')');
}
function startMain() {
  e2ePreflight({ appPath: APP, appDataDir: MAIN_DATA, port: PORT, env: env() });
  spawn(APP, [], { env: env(), stdio: 'ignore' });
  return attach(MAIN_CDP, /tauri\.localhost\/(?!filialansicht)/);
}
async function neuerKunde(m, name) {
  const vor = kundenName(name), dbVor = sig(BIZ_DB);
  await gehe(m, '/clients');
  await waitFor(() => clickText(m, 'New Client').then((r) => r === 'OK'), 20000, 600);
  await waitFor(() => exists(m, 'input[placeholder="Ahmed"]'), 20000);
  await setVal(m, 'input[placeholder="Ahmed"]', name);
  await m.ev(`document.querySelector('[data-create-client]').click(); return 1;`);
  return !!(await waitFor(() => kundenName(name) === vor + 1 && sig(BIZ_DB) !== dbVor, 30000, 400));
}
const torPhase = (c) => c.ev(`return document.querySelector('[data-filialansicht-tor]')?.getAttribute('data-filialansicht-tor') ?? (document.querySelector('[data-filialansicht-leiste]') ? 'app' : 'nichts');`);

// ── Abzugsformat (wie src-tauri/src/filialabzug.rs) ──────────────────────────
const MAGIC = Buffer.from('LATAIF-FILIALABZUG/1\n');
function datenschluessel(ordner) {
  const d = JSON.parse(readFileSync(join(ordner, 'schluessel.json'), 'utf8'));
  const kek = argon2Sync('argon2id', { message: Buffer.from(PW), nonce: Buffer.from(d.kdf.salt, 'base64'), parallelism: d.kdf.p, tagLength: 32, memory: d.kdf.mKib, passes: d.kdf.t });
  const ct = Buffer.from(d.verpackt, 'base64');
  const dc = createDecipheriv('aes-256-gcm', kek, Buffer.from(d.nonce, 'base64'));
  dc.setAAD(Buffer.from(`lataif-filialschluessel|${d.filialId}|${d.keyId}`)); dc.setAuthTag(ct.subarray(ct.length - 16));
  return { filialId: d.filialId, keyId: d.keyId, key: Buffer.concat([dc.update(ct.subarray(0, ct.length - 16)), dc.final()]) };
}
function abzugOeffnen(bytes, ds) {
  const rest = bytes.subarray(MAGIC.length); const nl = rest.indexOf(0x0a);
  const kj = rest.subarray(0, nl), ct = rest.subarray(nl + 1); const kopf = JSON.parse(kj);
  const dc = createDecipheriv('aes-256-gcm', ds.key, Buffer.from(kopf.nonce, 'base64'));
  dc.setAAD(Buffer.concat([MAGIC, kj])); dc.setAuthTag(ct.subarray(ct.length - 16));
  const klar = Buffer.concat([dc.update(ct.subarray(0, ct.length - 16)), dc.final()]);
  const ml = klar.readUInt32BE(0);
  return { manifest: JSON.parse(klar.subarray(4, 4 + ml)), db: gunzipSync(klar.subarray(4 + ml)) };
}
function abzugErstellen(ds, name, seq, appVersion, db) {
  const erstellt = new Date().toISOString();
  const mj = Buffer.from(JSON.stringify({ format: 1, filialId: ds.filialId, filialName: name, seq, erstellt, appVersion, dbSha256: createHash('sha256').update(db).digest('hex'), dbGroesse: db.length }));
  const laenge = Buffer.alloc(4); laenge.writeUInt32BE(mj.length);
  const klar = Buffer.concat([laenge, mj, gzipSync(db)]);
  const nonce = randomBytes(12);
  const kj = Buffer.from(JSON.stringify({ format: 1, filialId: ds.filialId, keyId: ds.keyId, seq, erstellt, nonce: nonce.toString('base64') }));
  const aad = Buffer.concat([MAGIC, kj]);
  const c = createCipheriv('aes-256-gcm', ds.key, nonce); c.setAAD(aad);
  const ct = Buffer.concat([c.update(klar), c.final(), c.getAuthTag()]);
  return Buffer.concat([aad, Buffer.from('\n'), ct]);
}
/** Datenbank verändern: Kopie als Datei, SQL anwenden, Bytes zurück. */
function veraendert(dbBytes, sqls, datei) {
  const p = join(WORK, datei); writeFileSync(p, dbBytes);
  const d = new DatabaseSync(p); try { for (const s of sqls) d.exec(s); } finally { d.close(); }
  return readFileSync(p);
}
function fremdeDb(datei) {
  const p = join(WORK, datei); const d = new DatabaseSync(p);
  try { d.exec("CREATE TABLE notizen (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO notizen VALUES (1, 'YateemKundeOmar');"); } finally { d.close(); }
  return readFileSync(p);
}

console.log('MULTI-BRANCH — Schema-Kompatibilität im gebauten Nur-Lesen-Fenster');
const PROD_VOR = PROD.map(sig);
killAll(); await allesWeg();
for (const d of [MAIN_DATA, MAIN_LOCAL, ...viewerDirs()]) rmSync(d, { recursive: true, force: true });
for (const d of [join(RUN, 'tmp'), DRIVE, PARK, WORK]) mkdirSync(d, { recursive: true });
let m, v;
try {
  console.log('S1 Filiale Yateem Center richtet ihre Abzüge ein');
  m = await startMain(); await anmeldenAls(m, 'Yateem Center Jewellery', 'Yateem Center');
  ok(await neuerKunde(m, 'YateemKundeOmar'), 'Yateem Center: Kunde gespeichert');
  const st = await inv(m, 'filialabzug_einrichten', { ordner: DRIVE, filialName: 'Yateem Center', passwort: PW });
  const id = st.konfig.filialId, ordner = join(DRIVE, 'lataif-filiale-' + id);
  ok(!!(await waitFor(() => ls(ordner).some((n) => n.endsWith('.lataif')), 60000, 500)), 'echter Abzug verschlüsselt im Filialordner');
  { const p = mainPids()[0]; if (p) fensterSchliessen(p); m.close(); m = null; await waitFor(() => mainPids().length === 0, 60000); }
  renameSync(MAIN_DATA, join(PARK, 'yateem-data')); renameSync(MAIN_LOCAL, join(PARK, 'yateem-local'));
  // Den Ordner gegen Nachschreiben sichern: ab hier legt nur der Test Abzüge hinein.
  const echt = ls(ordner).filter((n) => n.endsWith('.lataif'));
  const ds = datenschluessel(ordner);
  const original = abzugOeffnen(readFileSync(join(ordner, echt[echt.length - 1])), ds);
  ok(original.db.subarray(0, 16).toString('latin1') === 'SQLite format 3\0' && /^\d+\.\d+\.\d+$/.test(original.manifest.appVersion),
    `echten Abzug mit dem Filial-Passwort entschlüsselt (App ${original.manifest.appVersion}, ${original.db.length} Byte)`);
  const DIESE = original.manifest.appVersion;

  console.log('S2 eigene Filiale; Yateem Center eintragen');
  m = await startMain(); await anmeldenAls(m, 'Gold City Jewellery', 'Gold City');
  await inv(m, 'filialen_extern_hinzufuegen', { ordner, name: 'Yateem Center' });
  const goldVor = sig(BIZ_DB);

  const FAELLE = [
    { name: 'gleiche Version, unverändert', version: DIESE, db: original.db, erwartet: 'app' },
    { name: 'ältere Version 0.8.100 (fehlende nachträgliche Spalte, Migration ergänzt)', version: '0.8.100', db: veraendert(original.db, ['ALTER TABLE invoices DROP COLUMN final_issued_at'], 'aelter.db'), erwartet: 'app' },
    { name: 'neuere Version 9.9.9 mit zusätzlicher Tabelle und Spalte', version: '9.9.9', db: veraendert(original.db, ['CREATE TABLE zukunft_tabelle (id TEXT PRIMARY KEY, x TEXT)', 'ALTER TABLE invoices ADD COLUMN zukunft_spalte TEXT'], 'neuer.db'), erwartet: 'app' },
    { name: 'neuere Version 9.9.9 mit umbenannter Grundspalte invoices.gross_amount', version: '9.9.9', db: veraendert(original.db, ['ALTER TABLE invoices RENAME COLUMN gross_amount TO gross_total'], 'umbenannt.db'), erwartet: /database structure this LATAIF cannot read \(NEUERE_VERSION_ENTFERNT — invoices\.gross_amount\)/, update: true },
    { name: 'ältere Version 0.8.100 mit nicht migrierbarer Abweichung products.purchase_price', version: '0.8.100', db: veraendert(original.db, ['ALTER TABLE products RENAME COLUMN purchase_price TO einkauf'], 'nicht-migrierbar.db'), erwartet: /database structure this LATAIF cannot read \(NICHT_MIGRIERBAR — products\.purchase_price/, update: false },
    { name: 'fremde SQLite-Datei (öffnet sich, ist aber keine LATAIF-Datenbank)', version: DIESE, db: fremdeDb('fremd.db'), erwartet: /does not contain a LATAIF database/, update: false },
    { name: 'Kerntabelle invoice_lines fehlt', version: DIESE, db: veraendert(original.db, ['DROP TABLE invoice_lines'], 'ohne-kern.db'), erwartet: /does not contain a LATAIF database/, update: false },
  ];
  let seq = 1000;
  for (const f of FAELLE) {
    console.log('S3 ' + f.name);
    for (const n of ls(ordner).filter((x) => x.endsWith('.lataif'))) unlinkSync(join(ordner, n));
    for (const d of viewerDirs()) rmSync(d, { recursive: true, force: true });
    seq += 1;
    writeFileSync(join(ordner, `abzug-${id}-${String(seq).padStart(12, '0')}.lataif`), abzugErstellen(ds, 'Yateem Center', seq, f.version, f.db));
    const kind = spawn(APP, ['--filialansicht', id, ordner, 'Yateem Center'], { env: env({ LATAIF_E2E_FILIALANSICHT_CDP: String(V_CDP) }), stdio: 'ignore' });
    v = await attach(V_CDP, /tauri\.localhost\//, 60000);
    await waitFor(() => torPhase(v).then((p) => p === 'passwort'), 30000, 400);
    await setVal(v, '[data-filialansicht-passwort]', PW);
    await v.ev(`document.querySelector('[data-filialansicht-entsperren]').click(); return 1;`);
    const ende = await waitFor(async () => { const p = await torPhase(v); return p === 'app' || p === 'fehler' ? p : null; }, 90000, 500);
    const g = await inv(v, 'filialansicht_laden').catch((e) => ({ fehler: String(e) }));
    if (f.erwartet === 'app') {
      ok(ende === 'app' && g.appVersion === f.version, `${f.name}: angenommen und angezeigt (Manifest ${g.appVersion})`);
      await gehe(v, '/clients');
      ok(!!(await waitFor(() => v.ev(`return document.body.innerText.includes('YateemKundeOmar');`), 20000, 400)), `${f.name}: Filialdaten sichtbar`);
    } else {
      const text = await v.ev(`return document.querySelector('[data-filialansicht-fehler]')?.textContent || document.body.innerText;`);
      ok(ende === 'fehler' && f.erwartet.test(text), `${f.name}: abgelehnt (${text.slice(0, 150)})`);
      ok(/Please update LATAIF here/.test(text) === f.update, `${f.name}: Update-Hinweis ${f.update ? 'nur weil der Abzug neuer ist' : 'nicht angezeigt (Update hilft nicht)'}`);
      ok(!(await exists(v, '[data-filialansicht-leiste]')) && !(await v.ev(`return document.body.innerText.includes('YateemKundeOmar');`)), `${f.name}: nichts geladen, keine Daten sichtbar`);
    }
    try { v.close(); } catch {} v = null;
    fensterSchliessen(kind.pid); if (!(await waitFor(() => viewerPids().length === 0, 20000))) { try { process.kill(kind.pid); } catch {} await waitFor(() => viewerPids().length === 0, 20000); }
  }
  ok(sig(BIZ_DB) === goldVor, 'eigene Filiale Gold City: Datenbank byte-gleich');
} catch (e) {
  FAIL++; fails.push('Abbruch: ' + (e?.stack || e)); console.log('  x Abbruch: ' + (e?.stack || e));
} finally {
  try { m?.close(); } catch {} try { v?.close(); } catch {}
  killAll(); await allesWeg();
  ok(S(PROD.map(sig)) === S(PROD_VOR), 'Produktion (Datenbanken am Datenort des Hauptprogramms, dessen Zeiger) unberührt');
  for (const d of [MAIN_DATA, MAIN_LOCAL, ...viewerDirs()]) rmSync(d, { recursive: true, force: true });
  rmSync(RUN, { recursive: true, force: true });
}
console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — Filialansicht Schema-Kompatibilität (gebaut): ${PASS} passed, ${FAIL} failed`);
if (FAIL) console.log(fails.map((f) => ' - ' + f).join('\n'));
process.exit(FAIL ? 1 : 0);
