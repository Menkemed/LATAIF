// P1-WARTUNG — gemeinsame Datenordner-Sperre (scripts/maint/datenordner-sperre.mjs) in beide Richtungen.
// Nur Sandbox unter %TEMP%. Die „laufende App" ist ein PowerShell-Prozess, der `LATAIF-AKTIV.lock` genau wie die
// App hält (FileShare None = Freigabemodus 0, siehe src-tauri/src/maintenance_lock.rs `hold_active`).
// Richtung App → Werkzeug: Werkzeug bricht ab, hinterlässt keine Sperre, ändert nichts.
// Richtung Werkzeug → App: die App liest `WARTUNG-LAEUFT.lock` (Rust-Tests in maintenance_lock.rs); hier: Sperre liegt
// während des Laufs, gleichzeitige Starts → genau einer gewinnt, Absturz → Sperre bleibt, verwaist erkannt/übernommen.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const MOD = join(here, '..', '..', 'scripts', 'maint', 'datenordner-sperre.mjs');
const MS = join(here, '..', '..', 'scripts', 'maint', 'manuelle-sicherung.mjs');
const F16 = join(here, '..', '..', 'scripts', 'maint', 'embedding-f16.mjs');
const S = await import(pathToFileURL(MOD).href);

let PASS = 0, FAIL = 0;
const failures: string[] = [];
function ok(cond: unknown, msg: string): void { if (cond) PASS++; else { FAIL++; failures.push(msg); console.log(`  ✗ ${msg}`); } }
const box = mkdtempSync(join(tmpdir(), 'lataif-sperre-test-'));
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function warte(f: () => boolean, ms = 15000): Promise<boolean> { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await sleep(50); } return f(); }
function run(script: string, args: string[]): { code: number; out: any } {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  let out: any = null; try { out = JSON.parse(r.stdout || r.stderr); } catch { out = { raw: (r.stdout || '') + (r.stderr || '') }; }
  return { code: r.status ?? 1, out };
}
function totePid(): number { const c = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }); return Number(c.stdout.trim()); }

/** „App": hält LATAIF-AKTIV.lock exklusiv, bis `release` existiert. */
async function appHaelt(daten: string): Promise<{ stop: () => Promise<void> }> {
  const ready = join(box, `ready-${Date.now()}`), release = join(box, `release-${Date.now()}`);
  const ps = `$f=[System.IO.File]::Open('${join(daten, 'LATAIF-AKTIV.lock')}','OpenOrCreate','ReadWrite','None'); Set-Content -LiteralPath '${ready}' 'ok'; while(-not (Test-Path -LiteralPath '${release}')){Start-Sleep -Milliseconds 50}; $f.Close()`;
  const p: ChildProcess = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true });
  if (!(await warte(() => existsSync(ready)))) throw new Error('App-Attrappe nicht bereit');
  return { stop: async () => { writeFileSync(release, '1'); await new Promise((r) => p.once('exit', r)); } };
}

function datenordner(name: string): string {
  const d = join(box, name);
  mkdirSync(join(d, 'media'), { recursive: true });
  const a = new DatabaseSync(join(d, 'lataif.db'));
  a.exec(`CREATE TABLE products (id TEXT PRIMARY KEY, image_embedding); INSERT INTO products VALUES ('p1', '[0.5,0.25,-1]'), ('p2', NULL);`);
  a.close();
  const s = new DatabaseSync(join(d, 'lataif_sync_server.db')); s.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1);'); s.close();
  writeFileSync(join(d, 'media', 'a.jpg'), Buffer.alloc(100, 1));
  return d;
}

async function main(): Promise<void> {
  // ── 1 Richtung App → Werkzeug ─────────────────────────────────────────────
  console.log('1 laufende App sperrt jedes Wartungswerkzeug');
  const D1 = datenordner('D1');
  const vor = sha(join(D1, 'lataif.db'));
  ok(S.appHaeltDatenordner(D1) === 'frei', 'ohne Datei frei');
  writeFileSync(join(D1, 'LATAIF-AKTIV.lock'), '');
  ok(S.appHaeltDatenordner(D1) === 'frei', 'liegengebliebene Datei ohne Prozess (Absturz der App) sperrt nicht');
  const app = await appHaelt(D1);
  ok(S.appHaeltDatenordner(D1) === 'belegt', 'gehaltene Datei → belegt');
  let msg = '';
  try { S.wartungBeginnen(D1, { werkzeug: 'probe', stand: 'x' }); } catch (e: any) { msg = e.message; }
  ok(/LATAIF läuft/.test(msg), `wartungBeginnen verweigert (${msg})`);
  ok(!existsSync(join(D1, 'WARTUNG-LAEUFT.lock')), 'keine eigene Sperre zurückgelassen');
  const E = join(box, 'E'); mkdirSync(E);
  const rs = run(MS, ['sichern', '--quelle', D1, '--ziel', E, '--name', '2026-12-01_sperre-test', '--ruhe-sekunden', '0', '--nur-pfad', join(box, 'x', 'lataif.exe')]);
  ok(rs.code !== 0 && /LATAIF läuft/.test(rs.out?.abbruch ?? ''), `manuelle-sicherung sichern verweigert (${rs.out?.abbruch})`);
  ok(!existsSync(join(E, '2026-12-01_sperre-test')) && !existsSync(join(E, '2026-12-01_sperre-test.unfertig')), 'keine Sicherung angelegt');
  const rf = run(F16, ['umstellen', '--db', join(D1, 'lataif.db'), '--bestaetigen', 'lataif.db']);
  ok(rf.code !== 0 && /LATAIF läuft/.test(rf.out?.abbruch ?? ''), `embedding-f16 verweigert (${rf.out?.abbruch})`);
  ok(sha(join(D1, 'lataif.db')) === vor && !existsSync(join(D1, 'lataif.db.f16-arbeit')), 'Datenbank unverändert, keine Arbeitskopie');
  ok(!existsSync(join(D1, 'WARTUNG-LAEUFT.lock')), 'nach allen Versuchen keine Wartungssperre');
  await app.stop();
  ok(S.appHaeltDatenordner(D1) === 'frei', 'nach App-Ende (Griff zu) wieder frei');

  // ── 2 Werkzeug läuft normal: Sperre liegt nur während des Laufs; Steuerdateien nie in der Sicherung ──
  console.log('2 normaler Lauf');
  const rs2 = run(MS, ['sichern', '--quelle', D1, '--ziel', E, '--name', '2026-12-01_sperre-test', '--ruhe-sekunden', '0', '--nur-pfad', join(box, 'x', 'lataif.exe')]);
  ok(rs2.code === 0 && rs2.out.ok, 'sichern ohne App ok');
  ok(!existsSync(join(D1, 'WARTUNG-LAEUFT.lock')), 'Sperre danach entfernt');
  const mf = JSON.parse(readFileSync(join(E, '2026-12-01_sperre-test', 'MANIFEST-sha256.json'), 'utf8'));
  ok(!mf.dateien.some((e: any) => /\.lock/.test(e.file)), 'weder LATAIF-AKTIV.lock noch Wartungssperre in der Sicherung');
  const rf2 = run(F16, ['umstellen', '--db', join(D1, 'lataif.db'), '--bestaetigen', 'lataif.db']);
  ok(rf2.code === 0 && rf2.out.ok && rf2.out.geaendert === 1, 'embedding-f16 ohne App ok');
  ok(!existsSync(join(D1, 'WARTUNG-LAEUFT.lock')), 'f16: Sperre danach entfernt');

  // ── 3 Gleichzeitige Startversuche: genau einer gewinnt; die App sieht die Sperre ──
  console.log('3 gleichzeitige Starts');
  const D3 = datenordner('D3');
  const rel = join(box, 'rel3');
  const kind = `const S = await import(${JSON.stringify(pathToFileURL(MOD).href)}); const fs = await import('node:fs');
    try { const h = S.wartungBeginnen(${JSON.stringify(D3)}, { werkzeug: 'probe', stand: 'laeuft' }); console.log('GEWONNEN');
      while (!fs.existsSync(${JSON.stringify(rel)})) await new Promise((r) => setTimeout(r, 30)); h.beenden(); }
    catch (e) { console.log('VERWEIGERT ' + e.message); }`;
  const kinder = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', kind], { stdio: ['ignore', 'pipe', 'pipe'] }));
  const ausgaben = kinder.map((k) => { let s = ''; k.stdout!.on('data', (d) => { s += d; }); return () => s; });
  await warte(() => ausgaben.filter((f) => /GEWONNEN|VERWEIGERT/.test(f())).length === 6);
  const gew = ausgaben.filter((f) => f().includes('GEWONNEN')).length;
  ok(gew === 1, `genau ein Gewinner (${gew})`);
  const inhalt = JSON.parse(readFileSync(join(D3, 'WARTUNG-LAEUFT.lock'), 'utf8'));
  ok(inhalt.stand === 'laeuft' && /^[A-Za-z0-9-]+$/.test(inhalt.stand), 'App-lesbarer Stand (Rust `state` → stand=laeuft)');
  ok(S.istVerwaist(inhalt) === false, 'lebender Halter → nicht verwaist');
  let m3 = ''; try { S.wartungBeginnen(D3, { werkzeug: 'probe', stand: 'x' }, { uebernehmen: () => true }); } catch (e: any) { m3 = e.message; }
  ok(/liegt schon/.test(m3), 'lebende Sperre ist nie übernehmbar');
  writeFileSync(rel, '1');
  await Promise.all(kinder.map((k) => new Promise((r) => (k.exitCode !== null ? r(0) : k.once('exit', r)))));
  ok(!existsSync(join(D3, 'WARTUNG-LAEUFT.lock')), 'Gewinner gibt frei');

  // ── 4 Absturz → Sperre bleibt; verwaist erkannt; nur berechtigt übernehmbar ──
  console.log('4 Absturz / verwaiste Sperre');
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const S = await import(${JSON.stringify(pathToFileURL(MOD).href)}); S.wartungBeginnen(${JSON.stringify(D3)}, { werkzeug: 'embedding-f16', stand: 'umstellen' }); process.kill(process.pid, 'SIGKILL');`]);
  ok(crash.status !== 0, 'Kind hart beendet');
  const verw = S.sperreLesen(D3);
  ok(verw?.werkzeug === 'embedding-f16', 'Sperre nach Absturz liegt (App startet nicht)');
  ok(S.istVerwaist(verw) === true, 'als verwaist erkannt');
  let m4 = ''; try { S.wartungBeginnen(D3, { werkzeug: 'probe', stand: 'x' }); } catch (e: any) { m4 = e.message; }
  ok(/verwaiste/.test(m4) && S.sperreLesen(D3)?.werkzeug === 'embedding-f16', 'fremdes Werkzeug übernimmt nicht, Sperre unverändert');
  const appB = await appHaelt(D3);
  let m4b = ''; try { S.wartungBeginnen(D3, { werkzeug: 'embedding-f16', stand: 'umstellen' }, { uebernehmen: (a: any) => a.werkzeug === 'embedding-f16' }); } catch (e: any) { m4b = e.message; }
  ok(/LATAIF läuft/.test(m4b) && S.sperreLesen(D3)?.pid === verw.pid, 'Übernahme bei laufender App: Abbruch, alte Sperre wiederhergestellt');
  await appB.stop();
  const f16 = run(F16, ['umstellen', '--db', join(D3, 'lataif.db'), '--bestaetigen', 'lataif.db']);
  ok(f16.code === 0 && f16.out.ok, `embedding-f16 übernimmt eigene verwaiste Sperre (${f16.out?.abbruch ?? 'ok'})`);
  ok(!existsSync(join(D3, 'WARTUNG-LAEUFT.lock')) && !readdirSync(D3).some((n) => n.includes('verwaist')), 'danach keine Sperre, kein Rest');

  // ── 5 pid neu vergeben / anderer Rechner ──
  console.log('5 pid-Wiederverwendung, fremder Rechner');
  ok(S.istVerwaist({ pid: process.pid, pidStart: '2000-01-01T00:00:00.000Z', rechner: hostname() }) === true, 'lebende pid mit anderer Startzeit → verwaist');
  ok(S.istVerwaist({ pid: totePid(), rechner: 'ANDERER-PC' }) === false, 'fremder Rechner → nie verwaist (nicht beurteilbar)');
  ok(S.istVerwaist({ stand: 'laeuft' }) === false, 'Sperre ohne pid (z. B. changelog-schlankung) → nie automatisch verwaist');

  // ── 6 zurueckspielen = Rückweg jeder abgebrochenen Wartung: verwaiste Sperren übernehmbar, lebende nie ──
  console.log('6 zurueckspielen');
  const D6 = datenordner('D6');
  const name = '2026-12-01_sperre-test';
  writeFileSync(join(D6, 'WARTUNG-LAEUFT.lock'), JSON.stringify({ werkzeug: 'changelog-schlankung/2', stand: 'laeuft', ...S.prozessFelder() }));
  const z1 = run(MS, ['zurueckspielen', '--sicherung', join(E, name), '--ziel', D6, '--beiseite', join(box, 'bs1'), '--bestaetigen', name, '--nur-pfad', join(box, 'x', 'lataif.exe')]);
  ok(z1.code !== 0 && /liegt schon/.test(z1.out?.abbruch ?? '') && !existsSync(join(box, 'bs1')), 'Sperre eines LEBENDEN Laufs: verweigert, nichts angefasst');
  writeFileSync(join(D6, 'WARTUNG-LAEUFT.lock'), JSON.stringify({ werkzeug: 'manuelle-sicherung/zurueckspielen', stand: 'einspielen', sicherung: name, pid: totePid(), rechner: hostname() }));
  const z2 = run(MS, ['zurueckspielen', '--sicherung', join(E, name), '--ziel', D6, '--beiseite', join(box, 'bs2'), '--bestaetigen', name, '--nur-pfad', join(box, 'x', 'lataif.exe')]);
  ok(z2.code === 0 && z2.out.ok, `verwaiste Sperre (abgebrochenes Zurückspielen) übernommen, zu Ende geführt (${z2.out?.abbruch ?? 'ok'})`);
  ok(!existsSync(join(D6, 'WARTUNG-LAEUFT.lock')), 'danach Sperre entfernt');
  ok(sha(join(D6, 'lataif.db')) === mf.dateien.find((e: any) => e.file === 'lataif.db').sha256, 'Datenordner = Sicherung');
  writeFileSync(join(D6, 'WARTUNG-LAEUFT.lock'), JSON.stringify({ werkzeug: 'changelog-schlankung/1', stand: 'laeuft', journal: 'x.json' }));
  const z4 = run(MS, ['zurueckspielen', '--sicherung', join(E, name), '--ziel', D6, '--beiseite', join(box, 'bs4'), '--bestaetigen', name, '--nur-pfad', join(box, 'x', 'lataif.exe')]);
  ok(z4.code === 0 && !existsSync(join(D6, 'WARTUNG-LAEUFT.lock')), 'ältere Sperre ohne pid: Zurückspielen ersetzt sie (bisheriger Rückweg)');
  let m6 = ''; try { S.wartungBeginnen(D6, { werkzeug: 'probe', stand: 'x' }); } catch (e: any) { m6 = e.message; }
  writeFileSync(join(D6, 'WARTUNG-LAEUFT.lock'), JSON.stringify({ werkzeug: 'changelog-schlankung/1', stand: 'laeuft' }));
  try { S.wartungBeginnen(D6, { werkzeug: 'probe', stand: 'x' }, { uebernehmen: () => true }); } catch (e: any) { m6 = e.message; }
  ok(/liegt schon/.test(m6), 'ohne auchOhnePid ist eine pid-lose Sperre nie übernehmbar');
  rmSync(join(D6, 'WARTUNG-LAEUFT.lock'));
  const app6 = await appHaelt(D6);
  const z3 = run(MS, ['zurueckspielen', '--sicherung', join(E, name), '--ziel', D6, '--beiseite', join(box, 'bs3'), '--bestaetigen', name, '--nur-pfad', join(box, 'x', 'lataif.exe')]);
  ok(z3.code !== 0 && /LATAIF läuft/.test(z3.out?.abbruch ?? '') && !existsSync(join(box, 'bs3')), 'zurueckspielen bei laufender App: nichts angefasst');
  await app6.stop();

  // ── 7 alle schreibenden Werkzeuge: Quelltext-Pin + Verweigerung bei laufender App ──
  console.log('7 alle schreibenden Werkzeuge');
  const repo = join(here, '..', '..');
  const schreibend = ['scripts/maint/manuelle-sicherung.mjs', 'scripts/maint/embedding-f16.mjs', 'scripts/maint/changelog-schlankung.mjs',
    'scripts/d4/d4d_changelog_migrate.mjs', 'scripts/data-fix-v0897.mts', 'scripts/k5-ord2-fix.mts'];
  for (const f of schreibend) ok(/datenordner-sperre\.mjs/.test(readFileSync(join(repo, f), 'utf8')), `${f} nutzt die gemeinsame Sperre`);
  // jedes Skript, das eine Datenbank schreibend öffnet, steht in der Liste (lesende Vergleichswerkzeuge ausgenommen)
  const alle = (d: string): string[] => readdirSync(join(repo, d), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? alle(`${d}/${e.name}`) : [`${d}/${e.name}`]);
  const kandidaten = alle('scripts').filter((f) => /\.(mjs|mts|js|cjs|ts)$/.test(f) && f !== 'scripts/maint/datenordner-sperre.mjs')
    .filter((f) => { const s = readFileSync(join(repo, f), 'utf8'); return /(UPDATE|INSERT INTO|DELETE FROM)\s/.test(s) && /DatabaseSync|sql\.js/.test(s); });
  const ohne = kandidaten.filter((f) => !schreibend.includes(f));
  ok(ohne.length === 0, `kein weiteres schreibendes DB-Werkzeug ohne Sperre (${ohne.join(', ') || 'keins'})`);
  const D7 = datenordner('D7');
  const app7 = await appHaelt(D7);
  for (const [f, a] of [['scripts/data-fix-v0897.mts', [join(D7, 'lataif.db'), '--apply']], ['scripts/k5-ord2-fix.mts', [join(D7, 'lataif.db'), '--apply']]] as const) {
    const r = spawnSync(process.execPath, [join(repo, f), ...a], { encoding: 'utf8' });
    ok(r.status !== 0 && /LATAIF läuft/.test((r.stderr || '') + (r.stdout || '')) && !existsSync(join(D7, 'WARTUNG-LAEUFT.lock')), `${f} --apply bei laufender App verweigert, keine Sperre zurückgelassen`);
  }
  const D4D = await import(pathToFileURL(join(repo, 'scripts/d4/d4d_changelog_migrate.mjs')).href);
  ok(typeof D4D.runMigration === 'function' || typeof D4D.parseArgs === 'function', 'd4d lädt');
  await app7.stop();

  // ── 8 Datenordner-Umzug: Quelle, Ziel und Zwischenablage gesperrt, solange die Absicht besteht (v0.8.119) ──
  console.log('8 Umzug: Ziel dauerhaft geschützt, Konkurrenz Werkzeug ↔ Umzugsplanung');
  const STEUER = join(box, 'steuer'); mkdirSync(STEUER);
  process.env.LATAIF_UMZUG_STEUERORDNER = STEUER;
  const Q8 = datenordner('Q8'); const Z8 = join(box, 'Z8'); mkdirSync(Z8); const ST8 = join(box, 'Z8.lataif-staging-x'); mkdirSync(ST8);
  const absicht = join(STEUER, 'data-move-intent.json');
  writeFileSync(absicht, JSON.stringify({ schemaVersion: 1, sourceRoot: Q8, targetRoot: Z8 + '\\', stagingRoot: ST8, phase: 'prepared' }));
  for (const [ordner, name] of [[Q8, 'Quelle'], [Z8, 'Ziel'], [ST8, 'Zwischenablage']] as const) {
    let m = ''; try { S.wartungBeginnen(ordner, { werkzeug: 'probe', stand: 'x' }); } catch (e: any) { m = e.message; }
    ok(/Umzug steht an/.test(m) && !existsSync(join(ordner, 'WARTUNG-LAEUFT.lock')), `${name} eines anstehenden Umzugs: verweigert, keine Sperre (${m.slice(0, 60)})`);
  }
  const unbeteiligt = datenordner('U8');
  const hu = S.wartungBeginnen(unbeteiligt, { werkzeug: 'probe', stand: 'x' }); hu.beenden();
  ok(true, 'unbeteiligter Ordner: Wartung möglich');
  writeFileSync(absicht, '{kaputt');
  let mk = ''; try { S.wartungBeginnen(unbeteiligt, { werkzeug: 'probe', stand: 'x' }); } catch (e: any) { mk = e.message; }
  ok(/nicht lesbar/.test(mk) && !existsSync(join(unbeteiligt, 'WARTUNG-LAEUFT.lock')), 'unlesbare Umzugsabsicht: fail-closed');
  const rz = spawnSync(process.execPath, [MS, 'zurueckspielen', '--sicherung', join(E, name), '--ziel', Z8, '--beiseite', join(box, 'bs8'), '--bestaetigen', name, '--nur-pfad', join(box, 'x', 'lataif.exe')], { encoding: 'utf8', env: { ...process.env } });
  ok(rz.status !== 0 && !existsSync(join(box, 'bs8')), 'zurueckspielen in ein Umzugsziel: verweigert, nichts angefasst');
  rmSync(absicht);
  // Konkurrenz: Werkzeug legt die Sperre im Ziel an, während die App den Umzug plant und das Ziel prüft (Rust-Wächter
  // = `state(Ziel)` nach dem Schreiben der Absicht). Nie dürfen Werkzeug UND Umzug weiterlaufen.
  let beide = 0, werkzeugGewann = 0, umzugGewann = 0;
  for (let i = 0; i < 20; i++) {
    const tor = join(box, `tor-${i}`);
    const kind = spawn(process.execPath, ['--input-type=module', '-e', `const S = await import(${JSON.stringify(pathToFileURL(MOD).href)}); const fs = await import('node:fs');
      while (!fs.existsSync(${JSON.stringify(tor)})) {}
      try { const h = S.wartungBeginnen(${JSON.stringify(Z8)}, { werkzeug: 'probe', stand: 'laeuft' }); console.log('WEITER'); await new Promise((r) => setTimeout(r, 400)); h.beenden(); }
      catch (e) { console.log('VERWEIGERT'); }`], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
    let out = ''; kind.stdout!.on('data', (d) => { out += d; });
    await sleep(150);
    writeFileSync(tor, '1');
    if (i % 2) await sleep(i % 4 === 1 ? 0 : 2);
    writeFileSync(absicht, JSON.stringify({ sourceRoot: Q8, targetRoot: Z8, stagingRoot: ST8, phase: 'prepared' }));
    const umzugWeiter = !existsSync(join(Z8, 'WARTUNG-LAEUFT.lock'));   // Wächter: Ziel ohne Sperre → Umzug läuft
    await new Promise((r) => kind.once('exit', r));
    const werkzeugWeiter = out.includes('WEITER');
    if (werkzeugWeiter && umzugWeiter) beide++; else if (werkzeugWeiter) werkzeugGewann++; else umzugGewann++;
    rmSync(absicht, { force: true });
  }
  console.log(`  Konkurrenz Umzug: Werkzeug ${werkzeugGewann}, Umzug ${umzugGewann}, beide ${beide}`);
  ok(beide === 0, `20 gleichzeitige Versuche: nie Werkzeug und Umzug zugleich (Werkzeug ${werkzeugGewann}, Umzug ${umzugGewann}, beide ${beide})`);
  delete process.env.LATAIF_UMZUG_STEUERORDNER;

  console.log(`\nDatenordner-Sperre: ${PASS} bestanden, ${FAIL} fehlgeschlagen`);
  if (FAIL) { for (const f of failures) console.log('  - ' + f); }
}

try { await main(); } finally { try { rmSync(box, { recursive: true, force: true }); } catch { /* */ } }
process.exitCode = FAIL ? 1 : 0;
