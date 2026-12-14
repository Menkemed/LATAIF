// v0.8.134 — Migrationsprobe 0.8.133 → 0.8.134 auf einer KOPIE der Produktionssicherung (isolierte E2E-App).
// Run: MIG_SNAP=<Sicherung>\Data node test/e2e/release-0134-migration.e2e.mjs   (nach dem e2e-Build)
//
//   A  Kopie (lataif.db, lataif_sync_server.db, media/) in den isolierten Testordner; NIE der Datenort-Zeiger, NIE der
//      KI-Schlüssel. Nur das Test-Owner-Passwort wird in der KOPIE gesetzt. Vorher-Stand gemessen.
//   B  Erster Start mit 0.8.134: Schema-Migrationen (item_cost_entries, Gruppen-Spalten, Staging, Spiegel-Tabellen,
//      Server-Migration 22), Abgleich auf den eigenen Server, Recovery-Schnappschuss der 16 Primary-only-Tabellen
//      einmal eingereiht und zugestellt; C1 höchstens 500 Aufträge.
//   C  Integrität beider Datenbanken; Hauptbuch und alle Geschäftstabellen inhaltsgleich; Medien (Zeilen + Dateien)
//      byte-gleich.
//   D  Zweiter Start: nichts doppelt eingereiht/zugestellt, Daten unverändert.
// Produktion (E:\LATAIF\Data, com.lataif.app, 3001/3443) wird nie berührt; die Sicherung wird nur GELESEN.
import { spawn, execFileSync } from 'node:child_process';
import { e2ePreflight, testSourceFromEnv } from './_e2e-preflight.mjs';
import { killTestImage } from './_e2e-process.mjs';
import { mkdirSync, rmSync, existsSync, copyFileSync, cpSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const REPO = process.cwd();
const APP = join(REPO, 'src-tauri/target/debug/lataif.exe');
const IDENT = 'com.lataif.app.e2e';
const APP_CDP = 9223, PORT = 3011;
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const SNAP = testSourceFromEnv('MIG_SNAP', ['lataif.db', 'lataif_sync_server.db', 'media']);   // nur eine angegebene Sicherungskopie, kein Standardpfad

const RUN = join(os.tmpdir(), 'lataif-mig-0134', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const WV2_DIR = join(REAL_LOCALAPPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SRV_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const MEDIA = join(APP_DATA_DIR, 'media');

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) { PASS++; console.log('  ✓ ' + m); } else { FAIL++; fails.push(m); console.log('  x ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });
const mtime = (f) => { try { return statSync(f).mtimeMs; } catch { return null; } };

function dbQ(file, sql, params = []) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); return db.prepare(sql).all(...params); }
  catch (e) { return [{ __err: String(e) }]; }
  finally { try { db?.close(); } catch {} }
}
const num = (file, sql, p = []) => Number(Object.values(dbQ(file, sql, p)[0] ?? { n: -1 })[0]);
const tabellen = (file) => dbQ(file, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
/** Inhalts-Fingerabdruck einer Tabelle: alle Zeilen, alle Spalten, sortiert nach rowid (stabil). */
function fp(file, t) {
  // WITHOUT-ROWID-Tabellen (z. B. product_models) haben keine rowid: dort nach der ersten Spalte (Primärschlüssel).
  const ohneRowid = /WITHOUT\s+ROWID/i.test(String(dbQ(file, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [t])[0]?.sql || ''));
  const rows = dbQ(file, `SELECT * FROM "${t}" ORDER BY ${ohneRowid ? 1 : 'rowid'}`);
  const h = createHash('sha256');
  for (const r of rows) h.update(S(r, (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('base64') : (typeof v === 'bigint' ? String(v) : v))) + '\n');
  return `${rows.length}:${h.digest('hex').slice(0, 16)}`;
}
function ordnerFp(dir) {
  const h = createHash('sha256'); let n = 0, b = 0;
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p); else { const buf = readFileSync(p); h.update(relative(dir, p) + ':' + createHash('sha256').update(buf).digest('hex') + '\n'); n++; b += buf.length; }
  } };
  if (existsSync(dir)) walk(dir);
  return `${n} Dateien/${b} B/${h.digest('hex').slice(0, 16)}`;
}
const LEDGER = () => dbQ(BIZ_DB, "SELECT COUNT(*) AS n, ROUND(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE 0 END),3) AS soll, ROUND(SUM(CASE WHEN direction='CREDIT' THEN amount ELSE 0 END),3) AS haben FROM ledger_entries")[0];

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map(); this.logs = [];
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.consoleAPICalled') this.logs.push(m.params.type + ' ' + (m.params.args || []).map((a) => String(a.value ?? a.description ?? '')).join(' '));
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
async function attach(timeoutMs = 90000) {
  const end = Date.now() + timeoutMs; let page = null;
  while (Date.now() < end) {
    try { const l = await (await fetch(`http://127.0.0.1:${APP_CDP}/json/list`)).json(); page = l.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl); if (page) break; } catch {}
    await sleep(400);
  }
  if (!page) throw new Error('app CDP page did not come up');
  const c = new CDP(page.webSocketDebuggerUrl);
  await c.send('Runtime.enable'); await c.send('Page.enable');
  return c;
}
async function startApp() {
  e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() });
  spawn(APP, [], { env: appEnv(), stdio: 'ignore' });
  return attach();
}
function killAllApp() { try { killTestImage('lataif.exe'); } catch {} }
async function waitProcessGone(ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    let n = 1;
    try { n = parseInt(execFileSync('powershell', ['-NoProfile', '-Command', "(Get-Process lataif -EA SilentlyContinue | Where-Object { $_.Path -like '*target\\debug\\lataif.exe' }).Count"], { encoding: 'utf8' }).trim() || '0', 10); } catch { n = 0; }
    if (!n) return true;
    await sleep(400);
  }
  return false;
}
async function waitPortFree(port, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    let n = 1;
    try { n = parseInt(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -State Listen -LocalPort ${port} -EA SilentlyContinue).Count`], { encoding: 'utf8' }).trim() || '0', 10); } catch { n = 0; }
    if (!n) return true;
    await sleep(500);
  }
  return false;
}
async function stopApp(c) {
  try { await c.ev('window.close(); return 1;'); } catch {}
  await sleep(4000);
  try { c.close(); } catch {}
  killAllApp(); await waitProcessGone(); await waitPortFree(PORT);
}
const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)}); if(!b) return 'NO'; b.click(); return 'OK';`);
const invoke = (c, cmd, args) => c.ev(`return await window.__TAURI_INTERNALS__.invoke(${S(cmd)}, ${S(args)});`);
const invokeErr = (c, cmd, args) => c.ev(`try { await window.__TAURI_INTERNALS__.invoke(${S(cmd)}, ${S(args)}); return 'NO-ERROR'; } catch (e) { return String(e && e.message ? e.message : e); }`);
async function waitFor(c, sel, t = 60000) {
  const end = Date.now() + t;
  while (Date.now() < end) { if (await exists(c, sel)) return true; await sleep(300); }
  throw new Error('waitFor ' + sel);
}
async function ensureSignedIn(c) {
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    if (await exists(c, 'a[href="/settings"]')) return true;
    if (await exists(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]')) {
      await setVal(c, 'input[placeholder="e.g. Al-Khalifa Luxury"]', 'E2E Co');
      await setVal(c, 'input[placeholder="e.g. Main Store"]', 'E2E Branch');
      await clickText(c, 'Next'); await waitFor(c, 'input[placeholder="Full name"]');
      await setVal(c, 'input[placeholder="Full name"]', 'E2E Admin');
      await setVal(c, 'input[placeholder="you@company.com"]', OWNER_EMAIL);
      await setVal(c, 'input[placeholder="Choose a password"]', ONBOARD_PW);
      await clickText(c, 'Next'); await waitFor(c, 'input[placeholder="10"]');
      await setVal(c, 'input[placeholder="10"]', '10');
      await c.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Using LATAIF'))?.click(); return 1;`);
    } else if (await exists(c, 'input[type="email"]')) {
      await setVal(c, 'input[type="email"]', OWNER_EMAIL);
      await setVal(c, 'input[type="password"]', ONBOARD_PW);
      await c.ev(`[...document.querySelectorAll('button')].find(b=>/sign in/i.test(b.textContent))?.click(); return 1;`);
    }
    await sleep(700);
  }
  throw new Error('app shell never appeared');
}
/** Abgleich wie am echten Primary: eigener Server, Selbst-Token (die Rolle steht schon in der Server-Datenbank der Kopie). */
async function abgleichEinrichten(c) {
  const st0 = await invokeErr(c, 'sync_server_start', {});
  const st = await invoke(c, 'sync_server_status', {});
  if (!st?.selfToken) throw new Error('kein Selbst-Token (' + st0 + ')');
  await c.ev(`localStorage.setItem('lataif_sync_url', ${S(`http://127.0.0.1:${PORT}`)}); localStorage.setItem('lataif_sync_token', ${S(st.selfToken)}); return 1;`);
}
const spuelen = (c) => c.ev(`try { const m = await import('/src/core/sync/sync-service.ts').catch(() => null); return 'x'; } catch { return 'x'; }`).catch(() => null);
const MIRROR = ['vat_filings', 'item_participations', 'item_partner_movements', 'purchase_edits', 'cost_corrections', 'supplier_credit_refunds',
  'customer_credit_refunds', 'customer_credit_offsets', 'agent_share_movements', 'item_cost_entries', 'tax_payments', 'product_models',
  'agent_transfer_collection', 'scrap_trades', 'scrap_trade_lines', 'scrap_trade_payments'];
const KEY = { product_models: 'product_id', agent_transfer_collection: 'transfer_id' };

// ════════════════════════════════════════════════════════════════════════════
console.log('v0.8.134 Migrationsprobe auf einer Kopie der Produktionssicherung: ' + SNAP);
const QUELLE_VOR = mtime(join(SNAP, 'lataif.db'));   // die Sicherungskopie wird nur gelesen
killAllApp(); await waitProcessGone(); await waitPortFree(PORT);
rmSync(APP_DATA_DIR, { recursive: true, force: true });
rmSync(WV2_DIR, { recursive: true, force: true });
mkdirSync(join(RUN, 'tmp'), { recursive: true });
let c;
try {
  // ── A: frisches Testprofil (Onboarding → Test-Passwort-Hash), dann die Kopie einsetzen ──
  c = await startApp(); await ensureSignedIn(c); await stopApp(c);
  const testHash = dbQ(BIZ_DB, 'SELECT password_hash AS h FROM users WHERE lower(email) = lower(?)', [OWNER_EMAIL])[0]?.h;
  for (const f of ['lataif.db', 'lataif.db-wal', 'lataif.db-shm', 'lataif_sync_server.db', 'lataif_sync_server.db-wal', 'lataif_sync_server.db-shm']) rmSync(join(APP_DATA_DIR, f), { force: true });
  rmSync(MEDIA, { recursive: true, force: true });
  copyFileSync(join(SNAP, 'lataif.db'), BIZ_DB);
  copyFileSync(join(SNAP, 'lataif_sync_server.db'), SRV_DB);
  cpSync(join(SNAP, 'media'), MEDIA, { recursive: true });
  for (const k of ['sync_install_id.key', 'sync_jwt_secret.key']) if (existsSync(join(SNAP, k))) copyFileSync(join(SNAP, k), join(APP_DATA_DIR, k));
  { const db = new DatabaseSync(BIZ_DB); db.prepare('UPDATE users SET password_hash = ? WHERE lower(email) = lower(?)').run(testHash, OWNER_EMAIL); db.close(); }
  const zeiger = join(APP_DATA_DIR, 'data-location.json');
  ok(!!testHash && (!existsSync(zeiger) || readFileSync(zeiger, 'utf8').includes(IDENT)) && !existsSync(join(APP_DATA_DIR, 'openai.key')), 'A Kopie eingesetzt: ohne Datenort-Zeiger, ohne KI-Schlüssel; nur das Test-Passwort in der Kopie');

  const TAB0 = tabellen(BIZ_DB);
  const SKIP = new Set(['users', 'media_ingest_jobs', 'sync_changelog', 'sync_cursor', 'sync_outbox', 'settings', 'sync_mirror_dirty', 'sync_mirror_baseline', 'sync_change_quarantine']);
  const vor = {}; for (const t of TAB0) if (!SKIP.has(t) && !t.startsWith('sync_')) vor[t] = fp(BIZ_DB, t);
  // Spaltengenaue Vorher-Zeilen der Tabellen, die der Start selbst fortschreibt (Ursache sichtbar machen).
  const zeilenVor = {}; for (const t of ['categories', 'products']) zeilenVor[t] = new Map(dbQ(BIZ_DB, `SELECT rowid AS __r, * FROM ${t}`).map((x) => [x.__r, x]));
  const spaltenDiff = (t) => { const d = {}; for (const x of dbQ(BIZ_DB, `SELECT rowid AS __r, * FROM ${t}`)) { const a = zeilenVor[t].get(x.__r); if (!a) { d['(neu)'] = (d['(neu)'] || 0) + 1; continue; } for (const k of Object.keys(x)) if (S(a[k]) !== S(x[k])) d[k] = (d[k] || 0) + 1; } return d; };
  const ledger0 = LEDGER();
  const medienDateien0 = ordnerFp(MEDIA);
  const jobs0 = num(BIZ_DB, 'SELECT COUNT(*) FROM media_ingest_jobs');
  const offeneJobs0 = num(BIZ_DB, "SELECT COUNT(*) FROM media_ingest_jobs WHERE state <> 'ready'");
  const srvKopf0 = num(SRV_DB, 'SELECT COALESCE(MAX(id),0) FROM sync_changelog');
  const ohneLog = {};
  for (const t of MIRROR) ohneLog[t] = TAB0.includes(t) ? num(BIZ_DB, `SELECT COUNT(*) FROM ${t} WHERE ${KEY[t] ?? 'id'} NOT IN (SELECT record_id FROM sync_changelog WHERE table_name = ?)`, [t]) : 0;
  const erwartet = Object.values(ohneLog).reduce((a, b) => a + b, 0);
  console.log(`      VORHER: ${TAB0.length} Tabellen, Hauptbuch ${S(ledger0)}, Medien ${medienDateien0}, Aufträge ${jobs0} (${offeneJobs0} nicht ready), Server-Kopf ${srvKopf0}, Schnappschuss erwartet ${erwartet} ${S(ohneLog)}`);
  ok(num(BIZ_DB, 'SELECT COUNT(*) FROM pragma_table_info(\'sync_changelog\') WHERE name = \'group_id\'') === 0 && !TAB0.includes('item_cost_entries'), 'A Ausgangsstand ist 0.8.133 (ohne Gruppen-Spalten, ohne item_cost_entries)');

  // ── B: erster Start mit 0.8.134 ──
  c = await startApp(); await ensureSignedIn(c);
  // C1 — EIN Programmstart: messen, bevor die Oberfläche für den Abgleich neu lädt (das Neuladen ist ein weiterer Start).
  await sleep(10000);
  const jobsStart1 = num(BIZ_DB, 'SELECT COUNT(*) FROM media_ingest_jobs');
  await abgleichEinrichten(c);
  await c.ev('location.reload(); return 1;').catch(() => null); await sleep(4000);
  c.close(); c = await attach(); await ensureSignedIn(c);
  const zugestellt = async () => { const end = Date.now() + 120000; while (Date.now() < end) {
    if (num(BIZ_DB, 'SELECT COUNT(*) FROM sync_mirror_baseline') === 16 && num(BIZ_DB, 'SELECT COUNT(*) FROM sync_mirror_dirty') === 0 && num(BIZ_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE synced = 0') === 0) return true;
    await sleep(1500); } return false; };
  const fertig = await zugestellt();
  const TAB1 = tabellen(BIZ_DB);
  ok(['item_cost_entries', 'sync_mirror_dirty', 'sync_mirror_baseline'].every((t) => TAB1.includes(t))
    && num(BIZ_DB, "SELECT COUNT(*) FROM pragma_table_info('sync_changelog') WHERE name IN ('group_id','group_seq','group_size','group_checksum')") === 4,
    'B Schema migriert: item_cost_entries, Gruppen-Spalten, Spiegel-Tabellen');
  ok(num(SRV_DB, 'SELECT MAX(version) FROM schema_migrations') >= 22 && tabellen(SRV_DB).includes('sync_group_staging')
    && num(SRV_DB, "SELECT COUNT(*) FROM pragma_table_info('sync_changelog') WHERE name = 'group_checksum'") === 1, 'B Server-Migration 22 (Gruppen, Staging) angewandt');
  const basis = dbQ(BIZ_DB, 'SELECT table_name AS t, rows AS n FROM sync_mirror_baseline');
  const eingereiht = basis.reduce((a, r) => a + Number(r.n), 0);
  ok(fertig && basis.length === 16 && eingereiht === erwartet, `B Recovery-Schnappschuss einmal eingereiht: 16 Tabellen, ${eingereiht} Zeilen (erwartet ${erwartet}), Ausgang leer` + (fertig ? '' : ` (fertig ${fertig}; dirty ${num(BIZ_DB, 'SELECT COUNT(*) FROM sync_mirror_dirty')}, unsynced ${num(BIZ_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE synced = 0')}; Konsole ${String(await c.ev("return JSON.stringify((window.__e2eLog || []).slice(-5));").catch(() => '-'))}; Text ${String(await c.ev("return document.body.innerText.replace(/\\s+/g, ' ').slice(0, 200);").catch(() => '-'))})`));
  let fehlend = 0;
  for (const t of MIRROR) if (TAB1.includes(t)) fehlend += num(BIZ_DB, `SELECT COUNT(*) FROM ${t}`) - num(SRV_DB, `SELECT COUNT(DISTINCT record_id) FROM sync_changelog WHERE table_name = ?`, [t]) > 0 ? 1 : 0;
  const srvKopf1 = num(SRV_DB, 'SELECT COALESCE(MAX(id),0) FROM sync_changelog');
  ok(fehlend === 0 && srvKopf1 - srvKopf0 >= eingereiht, `B jede Zeile der 16 Tabellen steht im Server-Log (+${srvKopf1 - srvKopf0} Einträge)`);
  ok(num(SRV_DB, "SELECT COUNT(*) FROM sync_changelog WHERE id > ? AND (data LIKE '%images_purchase%' OR data LIKE '%images_sale%')", [srvKopf0]) === 0, 'B keine Bildspalten im Server-Log');
  const neuNach = dbQ(SRV_DB, 'SELECT table_name AS t, COUNT(*) AS n, COUNT(DISTINCT record_id) AS d FROM sync_changelog WHERE id > ? GROUP BY table_name ORDER BY n DESC', [srvKopf0]);
  console.log('      neue Server-Einträge je Tabelle: ' + neuNach.map((r) => `${r.t} ${r.n}/${r.d}`).join(', '));
  const doppelt = neuNach.filter((r) => MIRROR.includes(r.t) && r.n !== r.d);
  ok(doppelt.length === 0, `B Schnappschuss: jede Zeile genau einmal im Server-Log (${doppelt.map((r) => r.t).join(',') || 'kein Doppel'})`);
  const jobs1 = jobsStart1;
  ok(jobs0 - jobs1 > 0 && jobs0 - jobs1 <= 500 && num(BIZ_DB, "SELECT COUNT(*) FROM media_ingest_jobs WHERE state <> 'ready'") === offeneJobs0,
    `B C1 beim ersten Start ${jobs0 - jobs1} erledigte Foto-Aufträge bereinigt (≤ 500), nicht erledigte unverändert (${offeneJobs0})`);

  // ── C: Integrität, Hauptbuch, Geschäftsdaten, Medien ──
  await stopApp(c);
  ok(dbQ(BIZ_DB, 'PRAGMA integrity_check')[0]?.integrity_check === 'ok' && dbQ(SRV_DB, 'PRAGMA integrity_check')[0]?.integrity_check === 'ok'
    && dbQ(BIZ_DB, 'PRAGMA foreign_key_check').length === 0, 'C Integrität beider Datenbanken ok, keine Fremdschlüssel-Verletzung');
  ok(S(LEDGER()) === S(ledger0) && fp(BIZ_DB, 'ledger_entries') === vor.ledger_entries, `C Hauptbuch zeilen- und inhaltsgleich (${S(LEDGER())})`);
  const anders = Object.keys(vor).filter((t) => fp(BIZ_DB, t) !== vor[t]);
  console.log('      Tabellen mit Änderung nach dem Start: ' + (anders.length ? anders.map((t) => `${t} ${vor[t]} → ${fp(BIZ_DB, t)}`).join('; ') : 'keine'));
  const sd = { categories: spaltenDiff('categories'), products: spaltenDiff('products') };
  for (const t of Object.keys(sd)) console.log(`      Spalten geändert in ${t}: ${S(sd[t])}`);
  // Unverändertes Startverhalten aus 0.8.133 (Code zwischen 6366ddf3 und HEAD gleich): Lagertage-Automatik, Kategorien-Abgleich; dazu die Anmeldung der Probe.
  const nurErlaubt = Object.keys(sd.products).every((k) => k === 'days_in_stock') && Object.keys(sd.categories).every((k) => k === 'updated_at');
  const erlaubt = new Set(['sessions', 'products', 'categories']);
  ok(nurErlaubt && anders.filter((t) => !erlaubt.has(t)).length === 0, `C alle Geschäftstabellen inhaltsgleich (${Object.keys(vor).length} geprüft${anders.length ? '; erwartet geändert: ' + anders.join(',') : ''})`);
  ok(ordnerFp(MEDIA) === medienDateien0 && ['media_objects', 'media_blobs', 'media_links', 'media_variants', 'media_blob_generations'].every((t) => fp(BIZ_DB, t) === vor[t]),
    `C Medien byte-gleich (${ordnerFp(MEDIA)}), Medien-Tabellen inhaltsgleich`);

  // ── D: zweiter Start — nichts doppelt ──
  const kopfVorD = num(SRV_DB, 'SELECT COALESCE(MAX(id),0) FROM sync_changelog');
  const basisVorD = S(dbQ(BIZ_DB, 'SELECT * FROM sync_mirror_baseline ORDER BY table_name'));
  const ledgerVorD = fp(BIZ_DB, 'ledger_entries');
  const jobsVorD = num(BIZ_DB, 'SELECT COUNT(*) FROM media_ingest_jobs');
  c = await startApp(); await ensureSignedIn(c); await sleep(15000);
  await stopApp(c);
  ok(S(dbQ(BIZ_DB, 'SELECT * FROM sync_mirror_baseline ORDER BY table_name')) === basisVorD && num(BIZ_DB, 'SELECT COUNT(*) FROM sync_mirror_dirty') === 0
    && num(SRV_DB, 'SELECT COALESCE(MAX(id),0) FROM sync_changelog') - kopfVorD <= 2, `D zweiter Start: Schnappschuss nicht erneut eingereiht, Server-Log +${num(SRV_DB, 'SELECT COALESCE(MAX(id),0) FROM sync_changelog') - kopfVorD}`);
  ok(fp(BIZ_DB, 'ledger_entries') === ledgerVorD && dbQ(BIZ_DB, 'PRAGMA integrity_check')[0]?.integrity_check === 'ok', 'D Hauptbuch unverändert, Integrität ok');
  ok(jobsVorD - num(BIZ_DB, 'SELECT COUNT(*) FROM media_ingest_jobs') <= 500 && ordnerFp(MEDIA) === medienDateien0, 'D C1 wieder ≤ 500, Medien weiter byte-gleich');
  const fehler = c.logs.filter((l) => /^error/.test(l));
  console.log('      Konsolen-Fehler (letzter Start): ' + (fehler.length ? fehler.slice(0, 5).join(' | ') : 'keine'));
} catch (e) {
  FAIL++; fails.push('suite error: ' + (e && e.message ? e.message : String(e)));
  console.log('E2E ERROR:', e && e.stack ? e.stack : e);
} finally {
  try { c?.close(); } catch {}
  killAllApp(); await waitProcessGone(); await waitPortFree(PORT);
  rmSync(MEDIA, { recursive: true, force: true });
  for (const f of ['lataif.db', 'lataif.db-wal', 'lataif.db-shm', 'lataif_sync_server.db', 'lataif_sync_server.db-wal', 'lataif_sync_server.db-shm', 'sync_jwt_secret.key', 'sync_install_id.key']) rmSync(join(APP_DATA_DIR, f), { force: true });
}
ok(mtime(join(SNAP, 'lataif.db')) === QUELLE_VOR, 'ISOLATION Quelle (Sicherungskopie) unberührt (Änderungszeit); Produktion: production-isolation-control.mjs');
console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — v0.8.134 Migrationsprobe: ${PASS} passed, ${FAIL} failed`);
if (FAIL) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
