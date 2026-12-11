// B2 FINAL CONTRACT CLOSEOUT (§15.5 Punkt 6) — der ECHTE Push-/Pull-Pfad zwischen Primary und Server mit mehrteiligen
// Vorgangsgruppen: echte App (isoliertes e2e-Profil), eingebauter Rust-Sync-Server, echtes HTTP, echte Dateien.
//
//   G  Eine Gruppe mit 250 Einträgen (größer als ein Transportteil von 100) liegt im Ausgang des Primary. Die App wird
//      HART beendet, während Teile im Staging des Servers stehen → im Log nichts davon. Neustart → Rest, Wiederholung
//      ohne Doppel, Gruppe zusammenhängend im Log, Prüfsumme gespeichert, Staging leer.
//   V  Eine nachträglich veränderte Gruppe im Ausgang → verlässt den Primary nicht (synced = 2).
//   F  Eine fremde Gruppe (120) im Server-Log → Pull wendet sie ganz an; eine fremde Gruppe mit falscher Prüfsumme →
//      ganz in die Quarantäne, nichts angewandt. Stand (Cursor) auf der Platte = Server-Ende.
//   W  Neustart ohne neue Änderungen → nichts doppelt, Stand unverändert.
//
// Isolierte e2e-Kennung + AppData + Sync-Port (3011); die Produktion (3001) wird nie angefasst.
// Run: node test/e2e/b2-group-sync.e2e.mjs   (vorher die e2e-Binaries bauen, wie die übrigen Sync-E2E)
import { spawn, execFileSync } from 'node:child_process';
import { e2ePreflight } from './_e2e-preflight.mjs';
import { killTestImage } from './_e2e-process.mjs';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const REPO = process.cwd();
const APP = join(REPO, 'src-tauri/target/debug/lataif.exe');
const IDENT = 'com.lataif.app.e2e';
const APP_CDP = 9223, PORT = 3011;
const OWNER_EMAIL = 'admin@lataif.com';
const ONBOARD_PW = 'e2epass123';
const OWNER_PW = 'e2e-owner-password-2026';

const RUN = join(os.tmpdir(), 'lataif-b2-group-e2e', 'run-' + Date.now());
const REAL_APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const APP_DATA_DIR = join(REAL_APPDATA, IDENT);
const WV2_DIR = join(REAL_LOCALAPPDATA, IDENT);
const BIZ_DB = join(APP_DATA_DIR, 'lataif.db');
const SRV_DB = join(APP_DATA_DIR, 'lataif_sync_server.db');
const gc = await import(pathToFileURL(join(REPO, 'src/core/sync/group-checksum.ts')).href);

let PASS = 0, FAIL = 0; const fails = [];
const ok = (c, m) => { if (c) PASS++; else { FAIL++; fails.push(m); console.log('  x ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (v) => JSON.stringify(v);
const appEnv = () => ({ ...process.env, LATAIF_E2E_SYNC_PORT: String(PORT), TEMP: join(RUN, 'tmp'), TMP: join(RUN, 'tmp') });

function dbQ(file, sql, params = []) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); return db.prepare(sql).all(...params); }
  catch { return []; }
  finally { try { db?.close(); } catch {} }
}
const num = (file, sql, p = []) => Number(Object.values(dbQ(file, sql, p)[0] ?? { n: -1 })[0]);
const cursorOnDisk = () => num(BIZ_DB, 'SELECT last_sync_id FROM sync_cursor');
const serverHead = () => num(SRV_DB, 'SELECT COALESCE(MAX(id),0) FROM sync_changelog');

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map(); this.logs = [];
    this.ready = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.consoleAPICalled') this.logs.push((m.params.args || []).map((a) => String(a.value ?? a.description ?? '')).join(' '));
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
async function attach(timeoutMs = 60000) {
  const end = Date.now() + timeoutMs; let page = null;
  while (Date.now() < end) {
    try { const l = await (await fetch(`http://127.0.0.1:${APP_CDP}/json/list`)).json(); page = l.find(t => t.type === 'page' && /tauri\.localhost/.test(t.url) && t.webSocketDebuggerUrl); if (page) break; } catch {}
    await sleep(400);
  }
  if (!page) throw new Error('app CDP page did not come up');
  const c = new CDP(page.webSocketDebuggerUrl);
  await c.send('Runtime.enable');
  return c;
}
let appProc;
async function startApp() {
  e2ePreflight({ appPath: APP, appDataDir: APP_DATA_DIR, port: PORT, env: appEnv() });
  appProc = spawn(APP, [], { env: appEnv(), stdio: 'ignore' });
  return attach();
}
function killAllApp() { try { killTestImage('lataif.exe'); } catch {} }
async function waitProcessGone(ms = 25000) {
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
/** Ein sauberes Ende: erst das kontrollierte Schliessen der App, dann der Prozess. */
async function stopApp(c) {
  try { await c.ev('window.close(); return 1;'); } catch {}
  await sleep(2500);
  try { c.close(); } catch {}
  killAllApp(); await waitProcessGone(); await waitPortFree(PORT);
}

const exists = (c, sel) => c.ev(`return !!document.querySelector(${S(sel)});`);
const setVal = (c, sel, v) => c.ev(`const e=document.querySelector(${S(sel)}); if(!e) return 'NO'; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, ${S(v)}); e.dispatchEvent(new Event('input',{bubbles:true})); return 'OK';`);
const clickText = (c, t) => c.ev(`const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${S(t)}); if(!b) return 'NO'; b.click(); return 'OK';`);
const invoke = (c, cmd, args) => c.ev(`return await window.__TAURI_INTERNALS__.invoke(${S(cmd)}, ${S(args)});`);
const invokeErr = (c, cmd, args) => c.ev(`try { await window.__TAURI_INTERNALS__.invoke(${S(cmd)}, ${S(args)}); return 'NO-ERROR'; } catch (e) { return String(e && e.message ? e.message : e); }`);
async function waitFor(c, sel, t = 45000) {
  const end = Date.now() + t;
  while (Date.now() < end) { if (await exists(c, sel)) return true; await sleep(300); }
  throw new Error('waitFor ' + sel);
}
async function ensureSignedIn(c) {
  const end = Date.now() + 150000;
  while (Date.now() < end) {
    if (await exists(c, 'a[href="/settings"], nav a, [data-testid]')) return true;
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
    await sleep(600);
  }
  throw new Error('app shell never appeared');
}
/** Diesen Rechner zum Primary machen und den Sync auf den eigenen Server richten. */
async function configureSync(c) {
  const role = await invokeErr(c, 'primary_configure', { mode: 'primary', email: OWNER_EMAIL, password: OWNER_PW });
  if (role !== 'NO-ERROR') throw new Error('primary_configure: ' + role);
  const started = await invokeErr(c, 'sync_server_start', {});
  if (started !== 'NO-ERROR') throw new Error('sync_server_start: ' + started);
  const st = await invoke(c, 'sync_server_status', {});
  if (!st?.selfToken) throw new Error('no self token');
  await c.ev(`localStorage.setItem('lataif_sync_url', ${S(`http://127.0.0.1:${PORT}`)}); localStorage.setItem('lataif_sync_token', ${S(st.selfToken)}); return 1;`);
}


// ══════════════════════════════════════════════════════════════════════════════
console.log('B2 group sync e2e — real Primary ↔ Server push/pull with multi-part groups');
killAllApp(); await waitProcessGone(); await waitPortFree(PORT);
rmSync(APP_DATA_DIR, { recursive: true, force: true });
rmSync(WV2_DIR, { recursive: true, force: true });
mkdirSync(join(RUN, 'tmp'), { recursive: true });

// ── Aufbau wie sync-cursor-durability: Eigentümer, Server, Abgleich auf den eigenen Server, erster Lauf ──
let c = await startApp();
await ensureSignedIn(c);
await stopApp(c);
{
  const seeder = join(REPO, 'src-tauri/target/debug/examples/e2e_scope_seed.exe');
  if (!existsSync(seeder)) throw new Error('e2e_scope_seed helper missing');
  execFileSync(seeder, ['seed', SRV_DB], { encoding: 'utf8', env: { ...process.env, E2E_OWNER_PW: OWNER_PW } });
}
c = await startApp();
await ensureSignedIn(c);
await configureSync(c);
await c.ev('location.reload(); return 1;');
await sleep(2500);
c.close();
c = await attach();
await ensureSignedIn(c);
{
  const end = Date.now() + 90000;
  while (Date.now() < end && dbQ(BIZ_DB, 'SELECT 1 FROM sync_cursor').length === 0) await sleep(1500);
}
await stopApp(c);
ok(dbQ(BIZ_DB, 'SELECT 1 FROM sync_cursor').length === 1, 'setup: sync configured against the own server, first run on disk');
ok(num(BIZ_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE synced = 0') === 0, 'setup: outbox empty');

// ── Vorbereitung bei STEHENDER App: Ausgang des Primary (G, V) und fremde Gruppen im Server-Log (F, T) ──
const NOW = new Date().toISOString();
const BRANCH = String(dbQ(BIZ_DB, 'SELECT id FROM branches LIMIT 1')[0]?.id ?? 'branch-main');
const G1 = randomUUID(), V1 = randomUUID(), F1 = randomUUID(), T1 = randomUUID();
const N = 250, NF = 120;
function kunde(db, id, name) {
  db.prepare(`INSERT INTO customers (id, branch_id, first_name, last_name, phone, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
              VALUES (?,?,?,'Gruppe','1','BH','en',0,'[]','collector','active',?,?)`).run(id, BRANCH, name, NOW, NOW);
  return JSON.stringify(db.prepare('SELECT * FROM customers WHERE id = ?').get(id));
}
function ausgang(db, gid, ids, verfaelschen) {
  const rows = ids.map((id, k) => ({ group_seq: k + 1, change_id: randomUUID(), table_name: 'customers', record_id: id, action: 'insert', data: kunde(db, id, 'G' + k) }));
  const sum = gc.groupChecksum(gid, rows.length, rows);
  if (verfaelschen) rows[1].data = rows[1].data.replace('"G1"', '"XX"');
  const ins = db.prepare(`INSERT INTO sync_changelog (table_name, record_id, branch_id, action, data, synced, created_at, change_id, group_id, group_seq, group_size, group_checksum)
                          VALUES (?,?,?,?,?,0,?,?,?,?,?,?)`);
  for (const r of rows) ins.run(r.table_name, r.record_id, BRANCH, r.action, r.data, NOW, r.change_id, gid, r.group_seq, rows.length, sum);
  return sum;
}
let SUM_G1 = '';
{
  const db = new DatabaseSync(BIZ_DB);
  try {
    db.exec('BEGIN');
    SUM_G1 = ausgang(db, G1, Array.from({ length: N }, (_, k) => `e2eg-${k}`), false);
    ausgang(db, V1, ['e2ev-0', 'e2ev-1'], true);
    db.exec('COMMIT');
  } finally { db.close(); }
}
{
  const db = new DatabaseSync(SRV_DB);
  try {
    const row = db.prepare('SELECT tenant_id, branch_id FROM sync_changelog ORDER BY id DESC LIMIT 1').get();
    const tenant = row?.tenant_id ?? 'tenant-1';
    const fremd = (gid, n, prefix, falsch) => {
      const rows = Array.from({ length: n }, (_, k) => {
        const id = `${prefix}-${k}`;
        return { group_seq: k + 1, change_id: randomUUID(), table_name: 'customers', record_id: id, action: 'insert',
          data: JSON.stringify({ id, branch_id: BRANCH, first_name: 'F' + k, last_name: 'Fremd', phone: '1', country: 'BH', language: 'en', vip_level: 0,
            preferences: '[]', customer_type: 'collector', sales_stage: 'active', created_at: NOW, updated_at: NOW }) };
      });
      const sum = falsch ? '0'.repeat(64) : gc.groupChecksum(gid, n, rows);
      const ins = db.prepare(`INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at,
                                operation_id, protocol_version, group_id, group_seq, group_size, group_checksum)
                              VALUES (?,?,?,?,?,?,'other-desktop',?,?,3,?,?,?,?)`);
      for (const r of rows) ins.run(tenant, BRANCH, r.table_name, r.record_id, r.action, r.data, NOW, r.change_id, gid, r.group_seq, n, sum);
    };
    db.exec('BEGIN');
    fremd(F1, NF, 'e2ef', false);
    fremd(T1, 2, 'e2et', true);
    db.exec('COMMIT');
  } finally { db.close(); }
}
ok(num(BIZ_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE synced = 0') === N + 2, `prepared: ${N}+2 entries waiting on the Primary`);

// ── G1: Start → erster Teil im Staging → HART beenden ──
c = await startApp();
await ensureSignedIn(c);
let stagedAtKill = -1, logAtKill = -1;
{
  const end = Date.now() + 120000;
  while (Date.now() < end) {
    const st = num(SRV_DB, 'SELECT COUNT(*) FROM sync_group_staging WHERE group_id = ?', [G1]);
    if (st > 0) { killAllApp(); stagedAtKill = st; break; }
    await sleep(200);
  }
  try { c.close(); } catch {}
  await waitProcessGone(); await waitPortFree(PORT);
  stagedAtKill = num(SRV_DB, 'SELECT COUNT(*) FROM sync_group_staging WHERE group_id = ?', [G1]);
  logAtKill = num(SRV_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE group_id = ?', [G1]);
}
ok(stagedAtKill > 0 && stagedAtKill < N && stagedAtKill % 100 === 0, `G interrupted mid-group: ${stagedAtKill} of ${N} parts staged on the server`);
ok(logAtKill === 0, `G nothing of the incomplete group is in the server log (${logAtKill})`);
ok(num(SRV_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE group_id = ?', [V1]) === 0 && num(SRV_DB, 'SELECT COUNT(*) FROM sync_group_staging WHERE group_id = ?', [V1]) === 0,
  'V the altered group never reached the server');

// ── G2: Neustart → Rest, Wiederholung idempotent ──
c = await startApp();
await ensureSignedIn(c);
{
  const end = Date.now() + 240000;
  while (Date.now() < end) {
    if (num(SRV_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE group_id = ?', [G1]) === N && cursorOnDisk() >= serverHead()) break;
    await sleep(1500);
  }
  await sleep(2000);
}
await stopApp(c);
{
  const g = dbQ(SRV_DB, 'SELECT id, group_seq, group_size, group_checksum, operation_id FROM sync_changelog WHERE group_id = ? ORDER BY id', [G1]);
  ok(g.length === N, `G after restart the whole group is in the server log exactly once (${g.length})`);
  ok(g.length === N && Number(g[N - 1].id) - Number(g[0].id) + 1 === N && g.every((r, k) => Number(r.group_seq) === k + 1),
    'G contiguous in the log, in group order');
  ok(new Set(g.map((r) => r.operation_id)).size === N && g.every((r) => r.group_checksum === SUM_G1 && Number(r.group_size) === N),
    'G no duplicates (one id per change), checksum stored with every member');
  ok(num(SRV_DB, 'SELECT COUNT(*) FROM sync_group_staging') === 0, 'G staging empty after completion');
  ok(num(BIZ_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE group_id = ? AND synced = 1', [G1]) === N, 'G Primary marks the whole group sent');
  ok(num(BIZ_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE group_id = ? AND synced = 2', [V1]) === 2
     && num(SRV_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE group_id = ?', [V1]) === 0, 'V altered group held on the Primary (synced = 2), never on the server');
  ok(num(BIZ_DB, "SELECT COUNT(*) FROM customers WHERE id LIKE 'e2eg-%'") === N, 'G own echo did not duplicate anything');
  ok(num(BIZ_DB, "SELECT COUNT(*) FROM customers WHERE id LIKE 'e2ef-%'") === NF, `F foreign group (${NF}) applied as a whole`);
  ok(num(BIZ_DB, "SELECT COUNT(*) FROM customers WHERE id LIKE 'e2et-%'") === 0
     && num(BIZ_DB, "SELECT COUNT(*) FROM sync_change_quarantine WHERE reason_code = 'SYNC_GROUP_CHECKSUM_MISMATCH'") === 2,
    'F foreign group with a wrong checksum: nothing applied, both members quarantined');
  ok(cursorOnDisk() === serverHead(), `cursor on disk = server head (${cursorOnDisk()}/${serverHead()})`);
}

// ── W: Neustart ohne Neues → nichts doppelt, Stand unverändert ──
const headBefore = serverHead(), curBefore = cursorOnDisk();
c = await startApp();
await ensureSignedIn(c);
await sleep(10000);
await stopApp(c);
ok(serverHead() === headBefore && cursorOnDisk() === curBefore, `W restart: no new server entries, cursor unchanged (${serverHead()}/${cursorOnDisk()})`);
ok(num(BIZ_DB, "SELECT COUNT(*) FROM customers WHERE id LIKE 'e2ef-%'") === NF && num(BIZ_DB, "SELECT COUNT(*) FROM sync_change_quarantine WHERE reason_code = 'SYNC_GROUP_CHECKSUM_MISMATCH'") === 2,
  'W nothing applied twice, quarantine unchanged');

// ── R7 (§15.7): die 6 übrigen Primary-only-Tabellen über den ECHTEN Server — Schlüsselspalten, keine Bilddaten, kein Doppel ──
{
  const db = new DatabaseSync(BIZ_DB);
  try {
    db.exec('BEGIN');
    const ST = 'e2e-st-1';
    db.prepare(`INSERT INTO scrap_trades (id, branch_id, trade_number, seller_name, buyer_name, weight_grams, karat, purchase_price, sale_price, profit,
                trade_date, images_purchase, images_sale, status, created_at, updated_at, version, sync_status)
                VALUES (?,?,?,?,?,15,'21K',140,170,30,'2026-12-09','["legacy-kopf"]','[]','completed',?,?,1,'pending')`).run(ST, BRANCH, 'SCR-E2E-1', 'S', 'B', NOW, NOW);
    for (const [k, w] of [[1, 10], [2, 5]]) {
      db.prepare(`INSERT INTO scrap_trade_lines (id, scrap_trade_id, position, weight_grams, karat, purchase_price, sale_price, profit, images_purchase, images_sale, created_at, branch_id)
                  VALUES (?,?,?,?,'21K',70,85,15,'["legacy-zeile"]','[]',?,?)`).run(`e2e-stl-${k}`, ST, k, w, NOW, BRANCH);
    }
    for (const [k, d, a] of [[1, 'OUT', 140], [2, 'IN', 170]]) {
      db.prepare(`INSERT INTO scrap_trade_payments (id, scrap_trade_id, direction, method, amount, position, created_at) VALUES (?,?,?,'cash',?,1,?)`).run(`e2e-stp-${k}`, ST, d, a, NOW);
    }
    db.prepare(`INSERT INTO tax_payments (id, branch_id, year, quarter, amount, source, paid_at, created_at) VALUES ('e2e-tp-1',?,2026,3,12,'bank',?,?)`).run(BRANCH, NOW, NOW);
    // Modell = mindestens 2 echte Artikel (ein Modell mit einem Artikel / ohne Artikel räumt die App beim Start auf).
    const CAT = String(db.prepare('SELECT id FROM categories LIMIT 1').get()?.id ?? 'cat-w');
    for (const p of ['e2e-pm-1', 'e2e-pm-2']) {
      db.prepare(`INSERT INTO products (id, branch_id, category_id, brand, name, sku, quantity, condition, scope_of_delivery, purchase_price, purchase_currency,
                  planned_sale_price, stock_status, tax_scheme, days_in_stock, images, attributes, source_type, created_at, updated_at)
                  VALUES (?,?,?,'E2E',?,?,1,'New','[]',100,'BHD',150,'in_stock','VAT_10',0,'[]','{}','OWN',?,?)`).run(p, BRANCH, CAT, 'M ' + p, 'SKU-' + p, NOW, NOW);
      db.prepare(`INSERT INTO product_models (product_id, model_key) VALUES (?, 'e2e-mk')`).run(p);
    }
    db.prepare(`INSERT INTO agent_transfer_collection (transfer_id, branch_id, mode, updated_at) VALUES ('e2e-atc-1',?,'CUSTOMER',?)`).run(BRANCH, NOW);
    db.exec('COMMIT');
  } finally { db.close(); }
}
ok(num(BIZ_DB, "SELECT COUNT(*) FROM sync_mirror_dirty WHERE table_name IN ('scrap_trades','scrap_trade_lines','scrap_trade_payments','tax_payments','product_models','agent_transfer_collection')") === 9,
  'R7 the triggers of the real database marked all 9 rows (writer-agnostic)');
const head7 = serverHead();
c = await startApp();
await ensureSignedIn(c);
{
  const end = Date.now() + 120000;
  while (Date.now() < end && !(num(BIZ_DB, 'SELECT COUNT(*) FROM sync_mirror_dirty') === 0 && num(BIZ_DB, 'SELECT COUNT(*) FROM sync_changelog WHERE synced = 0') === 0 && cursorOnDisk() >= serverHead() && serverHead() > head7)) await sleep(1500);
  await sleep(2000);
}
await stopApp(c);
{
  const keys = [['scrap_trades', 'e2e-st-1'], ['scrap_trade_lines', 'e2e-stl-1'], ['scrap_trade_lines', 'e2e-stl-2'], ['scrap_trade_payments', 'e2e-stp-1'], ['scrap_trade_payments', 'e2e-stp-2'],
                ['tax_payments', 'e2e-tp-1'], ['product_models', 'e2e-pm-1'], ['agent_transfer_collection', 'e2e-atc-1'], ['product_models', 'e2e-pm-2']];
  const rows = keys.map(([t, id]) => dbQ(SRV_DB, 'SELECT action, data FROM sync_changelog WHERE table_name = ? AND record_id = ?', [t, id]));
  ok(rows.every((r) => r.length === 1 && r[0].action === 'insert'), `R7 the real server accepted every row exactly once under its own key (${rows.map((r) => r.length).join('')})`);
  ok(JSON.parse(rows[6][0]?.data ?? '{}').model_key === 'e2e-mk' && JSON.parse(rows[7][0]?.data ?? '{}').mode === 'CUSTOMER', 'R7 product_id / transfer_id rows carry their data');
  ok(num(SRV_DB, "SELECT COUNT(*) FROM sync_changelog WHERE data LIKE '%legacy-%' OR data LIKE '%images_purchase%' OR data LIKE '%images_sale%'") === 0, 'R7 no image column / image data in the server log');
  ok(dbQ(BIZ_DB, "SELECT images_purchase FROM scrap_trade_lines WHERE id = 'e2e-stl-1'")[0]?.images_purchase === '["legacy-zeile"]', 'R7 the local image value stays untouched (own echo)');
  ok(num(BIZ_DB, 'SELECT COUNT(*) FROM sync_change_quarantine') === 2 && cursorOnDisk() === serverHead(), 'R7 no new quarantine, cursor = head');
}
const head7b = serverHead();
c = await startApp();
await ensureSignedIn(c);
await sleep(10000);
await stopApp(c);
ok(serverHead() === head7b && num(BIZ_DB, 'SELECT COUNT(*) FROM scrap_trade_lines WHERE scrap_trade_id = ?', ['e2e-st-1']) === 2, 'R7 restart: nothing sent twice, nothing duplicated');

console.log(`\n${FAIL === 0 ? 'PASS' : 'FAIL'} — B2 group sync e2e (real Primary ↔ Server): ${PASS} passed, ${FAIL} failed`);
if (FAIL) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
console.log('B2_REAL_PUSH_PULL_MULTIPART_GROUPS_PROVED');
