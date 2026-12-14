// ════════════════════════════════════════════════════════════════════════════
// E2E-DIAGNOSE-RUNNER — eine Reihe E2E-Läufe nacheinander, mit Nachweisen statt Vermutungen.
//
// Je Lauf: voller Windows-Exit-Code (hex, nicht die 8-Bit-Kürzung von bash/timeout) und Signal, Node-Diagnosebericht bei
// fatalem Fehler/Signal, Dauer, Plattenplatz und NUR LESEND die Reste davor/danach (Test-Edge unter Temp\lataif-*, Testports,
// Test-Apps unter target\debug).
//
// Schutz der Produktion: jede lataif.exe AUSSERHALB von target\debug wird vor und nach jedem Lauf nur gelesen. Ist eine
// verschwunden, bricht die Reihe sofort ab (04.11.2026: die Produktions-App verschwand während eines Laufs).
//
// Absturz des Testtreibers: Exit 0xC0000409 (STATUS_STACK_BUFFER_OVERRUN / Fast-Fail) ist ein harter Abbruch von node.exe
// selbst — ohne Ausgabe, ohne Node-Bericht, ohne Windows-Ereignis. Bisher 3 von ~95 Läufen (Node v24.15.0), immer beim
// Anbinden an die gerade startende App (CDP), die Wiederholung jedes Mal grün. Ursache ungeklärt (ausgeschlossen: ERP-Code im
// Prozess, CET/Shadow-Stack, fetch gegen flatternden Port). Der Runner kennzeichnet ihn als TREIBER_ABSTURZ und räumt die
// zurückgebliebenen Test-Apps (exakter Test-Pfad) ab. Freigabekriterien: docs/ai/acceptance-rules.md.
//
// Testbericht (docs/ai/test-standard.md Regel 9): zusätzlich `bericht.md` und `bericht.json` im Ausgabeordner — Commit,
// Build (Zeitstempel + SHA-256 der Test-Apps), Laufzeit, je Suite Ergebnis/Dauer, nicht ausgeführte Suiten und eine Spalte
// „Klasse", die IMMER „offen" ist. Eingestuft wird erst nach Untersuchung, nie durch dieses Skript.
//
// Aufruf (im Prüfbaum): node scripts/e2e-diag-runner.mjs <ausgabe-ordner> <test1.e2e.mjs> [test2 ...]
// ════════════════════════════════════════════════════════════════════════════
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, openSync, closeSync, appendFileSync, readdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const [OUT, ...TESTS] = process.argv.slice(2);
if (!OUT || TESTS.length === 0) { console.error('Aufruf: node scripts/e2e-diag-runner.mjs <ausgabe-ordner> <test1.e2e.mjs> [...]'); process.exit(2); }
mkdirSync(OUT, { recursive: true });
const SUM = join(OUT, 'summary.txt');
const TREIBER_ABSTURZ = 0xC0000409;
// Zeitgrenze je Lauf (Minuten). Standard 50; lange Läufe (z. B. die vollständige Bildmigration) setzen E2E_DIAG_MINUTEN.
const ZEITGRENZE_MIN = Math.max(1, Number(process.env.E2E_DIAG_MINUTEN) || 50);
const helper = await import(pathToFileURL(join(process.cwd(), 'test', 'e2e', '_e2e-process.mjs')).href);
const ps = (cmd) => { try { return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', windowsHide: true }).trim(); } catch (e) { return 'ERR ' + String(e.message).slice(0, 80); } };
const reste = () => ps(`$e=@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*\\Temp\\lataif-*' }).Count; $p=@(Get-NetTCPConnection -State Listen -LocalPort 9223,9224,3011 -ErrorAction SilentlyContinue).Count; $a=@(Get-CimInstance Win32_Process -Filter "Name='lataif.exe' OR Name='lataif-e2e-client.exe'" | Where-Object { $_.ExecutablePath -like '*\\target\\debug\\*' }).Count; "edge=$e ports=$p testapps=$a"`);
const frei = () => ps(`'{0:N1}GB' -f ((Get-PSDrive C).Free / 1GB)`);
const log = (s) => { appendFileSync(SUM, s + '\n'); console.log(s); };
const fremde = () => ps(`@(Get-CimInstance Win32_Process -Filter "Name='lataif.exe'" | Where-Object { $_.ExecutablePath -notlike '*\\target\\debug\\*' } | ForEach-Object { $_.ProcessId }) -join ','`);
const testAppsAbraeumen = () => { try { helper.killTestImage('lataif.exe'); helper.killTestImage('lataif-e2e-client.exe'); } catch { /* weg */ } };

const git = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8' }).trim(); } catch { return '?'; } };
const build = ['src-tauri/target/debug/lataif.exe', 'src-tauri/target/debug/lataif-e2e-client.exe'].map((f) => existsSync(f)
  ? { datei: f, geaendert: statSync(f).mtime.toISOString(), sha256: createHash('sha256').update(readFileSync(f)).digest('hex') } : { datei: f, fehlt: true });
const BERICHT = { start: new Date().toISOString(), commit: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
  arbeitsbaum_sauber: git('status', '--porcelain') === '', build, zeitgrenze_min: ZEITGRENZE_MIN, suiten: [] };
const berichtSchreiben = (abgebrochen) => {
  const ausgefuehrt = new Set(BERICHT.suiten.map((s) => s.datei));
  BERICHT.nicht_ausgefuehrt = TESTS.filter((x) => !ausgefuehrt.has(x));
  BERICHT.ende = new Date().toISOString(); BERICHT.abgebrochen = abgebrochen || null;
  BERICHT.laufzeit_min = Math.round((Date.parse(BERICHT.ende) - Date.parse(BERICHT.start)) / 6000) / 10;
  const z = (a) => BERICHT.suiten.filter((s) => a.includes(s.ergebnis)).length;
  BERICHT.summe = { gesamt: TESTS.length, gruen: z(['GRUEN']), rot: z(['ROT', 'ROT+TREIBER_ABSTURZ']), treiber_absturz: z(['TREIBER_ABSTURZ']), nicht_ausgefuehrt: BERICHT.nicht_ausgefuehrt.length };
  writeFileSync(join(OUT, 'bericht.json'), JSON.stringify(BERICHT, null, 1));
  const md = [`# E2E-Testbericht`, '', `- Commit \`${BERICHT.commit}\` (${BERICHT.branch})${BERICHT.arbeitsbaum_sauber ? '' : ' — Arbeitsbaum NICHT sauber'}`,
    ...build.map((b) => `- Build \`${b.datei}\`: ${b.fehlt ? 'fehlt' : b.geaendert + ', SHA-256 ' + b.sha256.slice(0, 16)}`),
    `- Start ${BERICHT.start}, Ende ${BERICHT.ende}, Laufzeit ${BERICHT.laufzeit_min} min${abgebrochen ? ', ABGEBROCHEN: ' + abgebrochen : ''}`,
    `- Gesamt ${BERICHT.summe.gesamt}: grün ${BERICHT.summe.gruen}, rot ${BERICHT.summe.rot}, Treiberabsturz ${BERICHT.summe.treiber_absturz}, nicht ausgeführt ${BERICHT.summe.nicht_ausgefuehrt}`, '',
    '| Nr. | Suite | Ergebnis | Dauer s | Klasse |', '|---|---|---|---|---|',
    ...BERICHT.suiten.map((s) => `| ${s.nr} | ${s.name} | ${s.ergebnis} | ${s.dauer_s} | ${s.ergebnis === 'GRUEN' ? '—' : 'offen'} |`),
    ...BERICHT.nicht_ausgefuehrt.map((x) => `| — | ${basename(x, '.mjs')} | NICHT AUSGEFÜHRT | — | offen |`)];
  writeFileSync(join(OUT, 'bericht.md'), md.join('\n') + '\n');
};
log(`START fremde lataif.exe: [${fremde()}] commit ${BERICHT.commit.slice(0, 8)}`);
let i = 0, rot = 0, treiber = 0, abbruch = null;
for (const t of TESTS) {
  const vorFremd = fremde();
  i++;
  const name = `${String(i).padStart(2, '0')}-${basename(t, '.mjs')}`;
  const reportDir = join(OUT, name + '-report');
  mkdirSync(reportDir, { recursive: true });
  const logFile = join(OUT, name + '.log');
  const fd = openSync(logFile, 'w');
  const vor = reste();
  const t0 = Date.now();
  const r = await new Promise((res) => {
    const c = spawn(process.execPath, [
      '--report-on-fatalerror', '--report-on-signal', '--report-uncaught-exception', `--report-directory=${reportDir}`, t,
    ], { stdio: ['ignore', fd, fd], windowsHide: true });
    // Zeitgrenze: den EIGENEN Kindprozess beenden und warten, bis er weg ist — nie den nächsten Lauf daneben starten.
    // Das reguläre 'exit' (signal SIGTERM) kommt VOR einem nachträglich angehängten Hörer — die Zeitgrenze wird deshalb als
    // Merker festgehalten, sonst bliebe sie unerkannt und die Test-Apps des Laufs blieben stehen (sperrten den nächsten Build).
    let abgelaufen = false;
    const zeit = setTimeout(() => { abgelaufen = true; try { c.kill(); } catch { /* weg */ } }, ZEITGRENZE_MIN * 60 * 1000);
    c.on('exit', (code, signal) => { clearTimeout(zeit); res({ code: abgelaufen ? 'TIMEOUT' : code, signal, pid: c.pid }); });
    c.on('error', (e) => { clearTimeout(zeit); res({ code: 'SPAWN_ERROR ' + e.message, signal: null, pid: c.pid }); });
  });
  closeSync(fd);
  const nummer = typeof r.code === 'number' ? (r.code >>> 0) : null;
  const absturz = nummer === TREIBER_ABSTURZ;
  // Nach Zeitgrenze oder Treiberabsturz bleiben (abgekoppelt gestartete) Test-Apps stehen: nur über den Helfer (exakter Pfad).
  if (r.code === 'TIMEOUT' || absturz) testAppsAbraeumen();
  await new Promise((x) => setTimeout(x, 3000));
  const berichte = readdirSync(reportDir).length;
  const hex = nummer !== null ? '0x' + nummer.toString(16).toUpperCase() : '';
  let art = r.code === 0 ? 'GRUEN' : 'ROT';
  if (absturz) {
    // Ein Treiberabsturz zählt nur als solcher, wenn der Lauf bis dahin keinen eigenen Fehlschlag gemeldet hat.
    const text = readFileSync(logFile, 'utf8');
    art = /^\s+(x|✗) /m.test(text) ? 'ROT+TREIBER_ABSTURZ' : 'TREIBER_ABSTURZ';
    treiber++;
  } else if (r.code !== 0) rot++;
  BERICHT.suiten.push({ nr: i, name: basename(t, '.mjs'), datei: t, ergebnis: art, code: r.code, dauer_s: Math.round((Date.now() - t0) / 1000), log: name + '.log' });
  berichtSchreiben(null);
  log(`${name} ${art} code=${r.code} ${hex} signal=${r.signal} pid=${r.pid} ${Math.round((Date.now() - t0) / 1000)}s berichte=${berichte} | vorher ${vor} | nachher ${reste()} | C: ${frei()}`);
  const nachFremd = fremde();
  const weg = vorFremd.split(',').filter(Boolean).filter((p) => !nachFremd.split(',').includes(p));
  if (weg.length) { abbruch = `fremde lataif.exe verschwunden während ${name}: ${weg.join(',')}`; log('ABBRUCH: ' + abbruch); break; }
}
berichtSchreiben(abbruch);
log(`DIAG_DONE gruen=${TESTS.length - rot - treiber} rot=${rot} treiber_absturz=${treiber}`);
