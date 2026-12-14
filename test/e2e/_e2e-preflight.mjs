// SINGLE-PC-STORAGE-I2A §4/§5 — the ONE runtime guard every E2E suite passes through before it
// starts an app.
//
// ## The hazard this exists for
//
// `target/debug/lataif.exe` is only an E2E artefact because of HOW it was built:
//
//     npx tauri build --debug --no-bundle --features e2e --config src-tauri/tauri.e2e.conf.json
//
// A plain `cargo build` writes to the SAME path and produces a PRODUCTION-identity binary. Every
// suite would then launch an app that resolves `com.lataif.app` — the real AppData, the real
// database, the real media root. The suite source would still look perfect: the ports are right,
// the env is right, the paths are right. Only the artefact is wrong.
//
// Reading the source cannot catch that, so this reads the ARTEFACT. Three strings exist in a
// correctly built E2E binary and in no production build:
//
//   • `com.lataif.app.e2e`            — the isolated identifier from tauri.e2e.conf.json
//   • `LATAIF-E2E`                    — its productName
//   • `--remote-debugging-port=9223`  — its additionalBrowserArgs
//   • `LATAIF_E2E_BUILD_MARKER_V1`    — a static compiled in only under `--features e2e`
//
// The check is a HARD STOP. Not a warning, not a skip: a suite that cannot prove what it is about
// to launch must not launch it. Until now the only thing standing between a mis-built binary and a
// customer's database was the single-instance plugin noticing that production happened to be
// running — which is luck, not a guarantee.

import { existsSync, readFileSync, statSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

/** The isolated identity every E2E app must run under. */
export const E2E_IDENT = 'com.lataif.app.e2e';
export const PROD_IDENT = 'com.lataif.app';
/** The production sync port. No E2E process may ever bind it. */
export const PROD_PORT = 3001;
export const E2E_PORT = 3011;

/** Markers that exist in a correctly built E2E binary and in no production build. */
const REQUIRED_MARKERS = [
  { name: 'isolated identifier', bytes: E2E_IDENT },
  { name: 'e2e productName', bytes: 'LATAIF-E2E' },
  { name: 'CDP browser args', bytes: '--remote-debugging-port=9223' },
  { name: 'e2e feature build marker', bytes: 'LATAIF_E2E_BUILD_MARKER_V1' },
];

export class E2eIdentityError extends Error {
  constructor(message) {
    super(`[E2E PREFLIGHT] ${message}`);
    this.name = 'E2eIdentityError';
  }
}

/**
 * Does this binary contain the marker? Searched as raw bytes, so it is independent of how the
 * linker laid the string out and needs no external tooling.
 */
function hasMarker(buf, s) {
  return buf.includes(Buffer.from(s, 'utf8'));
}

/**
 * Prove that `appPath` is the isolated E2E artefact. Throws — hard — otherwise.
 *
 * Returns the markers it found, so a suite can log what it verified rather than assert blindly.
 */
export function assertE2eBinary(appPath) {
  if (!existsSync(appPath)) {
    throw new E2eIdentityError(
      `${basename(appPath)} does not exist. Build it with:\n` +
        '  npx tauri build --debug --no-bundle --features e2e --config src-tauri/tauri.e2e.conf.json',
    );
  }
  const buf = readFileSync(appPath);
  const missing = REQUIRED_MARKERS.filter((m) => !hasMarker(buf, m.bytes)).map((m) => m.name);
  if (missing.length > 0) {
    throw new E2eIdentityError(
      `${basename(appPath)} is NOT an isolated E2E build — missing: ${missing.join(', ')}.\n` +
        'A plain `cargo build` overwrites this path with a PRODUCTION-identity binary, which would ' +
        'open the real AppData, the real database and the real media root.\n' +
        'Rebuild with:\n' +
        '  npx tauri build --debug --no-bundle --features e2e --config src-tauri/tauri.e2e.conf.json',
    );
  }
  return { verified: REQUIRED_MARKERS.map((m) => m.name), sizeBytes: statSync(appPath).size };
}

/**
 * Prove the suite's own isolation contract before anything is spawned: the AppData root it will
 * read and assert against must belong to the E2E identifier, and the sync port it exports must not
 * be production's.
 *
 * Both are cheap and both have been wrong in this repo before — `runtime-scope-provisioning` shipped
 * without `LATAIF_E2E_SYNC_PORT` at all, so its app bound 3001.
 */
/**
 * TEST-ISOLATION (Vorfall 07.11.2026) — ein Datenort-Zeiger (`data-location.json`) im Testordner darf nur in diesen
 * Testordner selbst oder ins Temp-Verzeichnis zeigen. Am 07.11. lag dort ein aus einer Produktionssicherung kopierter
 * Zeiger auf den Produktions-Datenordner; `preseedInstallation` übernahm ihn ungeprüft, und die Test-App migrierte die
 * Produktionsdatenbank. Jetzt bricht der Lauf ab, bevor eine App startet. (Die Test-App prüft denselben Ort zur
 * Laufzeit noch einmal, siehe `e2e_assert_isolated_data_root` in `src-tauri/src/lib.rs`.)
 */
export function assertIsolatedLocator(appDataDir) {
  const locator = join(appDataDir, 'data-location.json');
  if (!existsSync(locator)) return true;
  let dataRoot = '';
  try { dataRoot = String(JSON.parse(readFileSync(locator, 'utf8')).dataRoot ?? ''); } catch {
    throw new E2eIdentityError(`the data locator in ${appDataDir} is unreadable — isolation cannot be proven`);
  }
  // Rust schreibt den Datenort kanonisch mit Langpfad-Präfix (\\?\C:\…) — derselbe Ort wie C:\…; nur dieser Präfix vor einem
  // Laufwerksbuchstaben wird entfernt (UNC-Formen bleiben fremd).
  const norm = (p) => resolvePath(String(p).replace(/^\\\\\?\\(?=[A-Za-z]:)/, '')).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const innen = (p, basis) => { const a = norm(p), b = norm(basis); return a === b || a.startsWith(b + '\\'); };
  if (!dataRoot || !(innen(dataRoot, appDataDir) || innen(dataRoot, os.tmpdir()))) {
    throw new E2eIdentityError(
      `the data locator in ${appDataDir} points to "${dataRoot}" — outside the test folder and the temp directory. `
      + 'Never copy data-location.json / .lataif-data-root.json from a production backup into a test folder.',
    );
  }
  return true;
}

export function assertE2eScope({ appDataDir, port, env }) {
  if (typeof appDataDir === 'string' && appDataDir.length > 0) {
    const tail = appDataDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    if (tail !== E2E_IDENT) {
      throw new E2eIdentityError(`AppData root "${appDataDir}" is not the isolated ${E2E_IDENT} directory`);
    }
  }
  if (typeof appDataDir === 'string' && appDataDir.length > 0) assertIsolatedLocator(appDataDir);
  if (port !== undefined && Number(port) === PROD_PORT) {
    throw new E2eIdentityError(`port ${PROD_PORT} is the PRODUCTION sync port and may never be bound by a test`);
  }
  if (env) {
    const declared = env.LATAIF_E2E_SYNC_PORT;
    if (declared === undefined) {
      throw new E2eIdentityError(
        'the app environment does not export LATAIF_E2E_SYNC_PORT — the app would fall back to the production port',
      );
    }
    if (Number(declared) === PROD_PORT) {
      throw new E2eIdentityError(`LATAIF_E2E_SYNC_PORT is set to the production port ${PROD_PORT}`);
    }
    if (port !== undefined && Number(declared) !== Number(port)) {
      throw new E2eIdentityError(`LATAIF_E2E_SYNC_PORT (${declared}) disagrees with the suite's port (${port})`);
    }
  }
  return true;
}

/**
 * The single call a suite makes immediately before its first spawn. Verifies the artefact AND the
 * scope, and returns a one-line summary the suite can print.
 */
export function e2ePreflight({ appPath, appDataDir, port, env, firstRun = false }) {
  const bin = assertE2eBinary(appPath);
  assertE2eScope({ appDataDir, port, env });
  // DATA-ROOT-B1a — ein leeres Kontrollverzeichnis richtet sich nicht mehr von selbst ein: die App
  // fragt. Fuer eine Suite, deren Thema das nicht ist, wird die Installation vorher angelegt — mit
  // GENAU der Primitive, die auch der Knopf in der Oberflaeche aufruft. Eine Suite, die die Weiche
  // selbst pruefen will, setzt `firstRun: true` und bekommt ein wirklich leeres Verzeichnis.
  const seeded = firstRun ? null : preseedInstallation(appDataDir);
  const tail = firstRun ? ', first-run (no preseed)' : `, preseeded root ${seeded}`;
  return `e2e preflight ok — isolated binary (${bin.verified.length} markers), ${E2E_IDENT}, port ${port}${tail}`;
}

/**
 * Richte eine isolierte Installation ein, falls dort noch keine steht.
 *
 * Ruft das `examples/`-Werkzeug auf, das seinerseits `data_root::setup_new_installation` aufruft —
 * dieselbe Funktion wie die Oberflaeche. Kein von Hand geschriebener Locator, kein nachgebauter
 * Bootstrap, kein Schalter am ausgelieferten Programm.
 */
export function preseedInstallation(appDataDir) {
  assertE2eScope({ appDataDir });
  const existing = join(appDataDir, 'data-location.json');
  if (existsSync(existing)) {
    try { return JSON.parse(readFileSync(existing, 'utf8')).rootId; } catch { return 'unreadable'; }
  }
  // Ein Verzeichnis, in dem schon eine Kennung steht, gehoert nicht uns: dort eine zweite
  // Installation einrichten zu wollen ist genau der Fall, den  ablehnt.
  // Suiten, die einen widerspruechlichen Zustand ABSICHTLICH herstellen (Locator geloescht,
  // Kennung veraendert), pruefen die Verweigerung der App — das Vorbereiten haelt sich da heraus,
  // statt den Lauf mit demselben Fehler abzubrechen, den die Suite gerade beweisen will.
  if (existsSync(join(appDataDir, '.lataif-data-root.json'))) return 'already registered';
  // Und ein Verzeichnis mit einer Alt-Datenbank ist ebenfalls keine leere Maschine: dort ist der
  // Aufstiegsweg der App zustaendig (`resolve_or_first_run` fragt dort gar nicht erst). Wer hier
  // vorbereitet, ersetzt genau den Vorgang, den solche Suiten pruefen wollen.
  if (existsSync(join(appDataDir, 'lataif.db'))) return 'legacy data present';
  const helper = join(process.cwd(), 'src-tauri/target/debug/examples/e2e_first_run_preseed.exe');
  if (!existsSync(helper)) {
    throw new E2eIdentityError(
      'the first-run preseed helper is missing — build it with:\n'
      + '  cargo build --manifest-path src-tauri/Cargo.toml --example e2e_first_run_preseed --features e2e'
    );
  }
  mkdirSync(appDataDir, { recursive: true });
  const out = execFileSync(helper, [appDataDir], { encoding: 'utf8' }).trim();
  if (!existsSync(existing)) throw new E2eIdentityError('the preseed helper produced no locator');
  return out;
}

// ── CENTRAL-C3B — die ZWEITE isolierte Identitaet: der Client ──────────────
//
// Fuer den echten Client-UI-Beweis muessen zwei Anwendungen gleichzeitig laufen. Der
// Single-Instance-Riegel der Produktion bleibt dabei unangetastet — er wird nicht umgangen,
// sondern gar nicht erst getroffen: der Client ist ein EIGENES Testartefakt mit eigener
// Kennung (`com.lataif.app.e2e.client`), eigenem AppData, eigenem WebView2-Profil und eigenem
// CDP-Port. Zwei Instanzen DERSELBEN Kennung sind damit weiterhin unmoeglich, in der Produktion
// wie im Test.
export const E2E_CLIENT_IDENT = 'com.lataif.app.e2e.client';

const REQUIRED_CLIENT_MARKERS = [
  { name: 'isolated client identifier', bytes: E2E_CLIENT_IDENT },
  { name: 'e2e client productName', bytes: 'LATAIF-E2E-CLIENT' },
  { name: 'client CDP browser args', bytes: '--remote-debugging-port=9224' },
  { name: 'e2e feature build marker', bytes: 'LATAIF_E2E_BUILD_MARKER_V1' },
];

/** Die Namen der eingebetteten Frontend-Dateien eines Baus (`assets/<name>-<hash>.js|css`), sortiert. */
function frontendAssets(buf) {
  const s = buf.toString('latin1');
  return [...new Set([...s.matchAll(/assets\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css)/g)].map((m) => m[0]))].sort();
}

/** Dasselbe Versprechen wie `assertE2eBinary`, fuer das Client-Artefakt — und vom selben Bau wie der Primary daneben. */
export function assertE2eClientBinary(appPath) {
  if (!existsSync(appPath)) {
    throw new E2eIdentityError(
      `${basename(appPath)} does not exist. Build it with:\n`
        + '  npx tauri build --debug --no-bundle --features e2e --config src-tauri/tauri.e2e-client.conf.json\n'
        + '  cp src-tauri/target/debug/lataif.exe src-tauri/target/debug/lataif-e2e-client.exe',
    );
  }
  const buf = readFileSync(appPath);
  const missing = REQUIRED_CLIENT_MARKERS.filter((m) => !hasMarker(buf, m.bytes)).map((m) => m.name);
  if (missing.length > 0) {
    throw new E2eIdentityError(
      `${basename(appPath)} is NOT the isolated E2E CLIENT build — missing: ${missing.join(', ')}.`,
    );
  }
  // Und es ist NICHT dasselbe Artefakt wie der Primary: haette es dessen Kennung, liefen beide
  // auf demselben AppData und derselben Single-Instance-Sperre.
  if (hasMarker(buf, E2E_IDENT) && !hasMarker(buf, E2E_CLIENT_IDENT)) {
    throw new E2eIdentityError(`${basename(appPath)} carries the primary identity — it is not a separate client artefact.`);
  }
  // Und es ist DERSELBE STAND wie der Primary daneben: ein Client aus einem älteren Bau fuhr sonst still gegen den neuen
  // Primary (veraltete Client-Läufe). Verglichen werden die Namen der eingebetteten Frontend-Dateien — Vite hasht sie
  // nach Inhalt, gleiche Namen heißen dasselbe Frontend.
  // Mischbetrieb (ausdrücklich): ein ÄLTERER Client gegen den neuen Primary — dann gerade NICHT derselbe Bau.
  // Die Isolationsmarker oben gelten weiter; nur der Bau-Vergleich entfällt.
  if (process.env.LATAIF_E2E_MIXED_VERSION === '1') return { verified: REQUIRED_CLIENT_MARKERS.map((m) => m.name), sizeBytes: statSync(appPath).size, mixedVersion: true };
  const primary = join(dirname(appPath), 'lataif.exe');
  if (existsSync(primary)) {
    const p = frontendAssets(readFileSync(primary)), c = frontendAssets(buf);
    const nurP = p.filter((x) => !c.includes(x)), nurC = c.filter((x) => !p.includes(x));
    if (p.length === 0 || nurP.length > 0 || nurC.length > 0) {
      throw new E2eIdentityError(
        `${basename(appPath)} is NOT from the same build as ${basename(primary)} (frontend files: ${p.length} vs ${c.length}, `
          + `only primary ${nurP.slice(0, 3).join(', ') || '-'}, only client ${nurC.slice(0, 3).join(', ') || '-'}). Rebuild the client from this tree:\n`
          + '  npx tauri build --debug --no-bundle --features e2e --config src-tauri/tauri.e2e-client.conf.json\n'
          + '  cp src-tauri/target/debug/lataif.exe src-tauri/target/debug/lataif-e2e-client.exe   (then rebuild the primary)',
      );
    }
  }
  return { verified: REQUIRED_CLIENT_MARKERS.map((m) => m.name), sizeBytes: statSync(appPath).size };
}

/**
 * TEST-QUELLE (Release-Gate v0.8.104) — eine Sicherungskopie als Testdatenquelle kommt NUR ausdrücklich aus der
 * Umgebung, nie aus einem fest eingetragenen Pfad: ohne Angabe bricht die Suite ab, bevor irgendetwas startet.
 * Ein lebender Datenordner (mit Datenort-Kennung oder Zeiger) ist nie eine Testquelle — er wird abgewiesen, statt
 * gelesen. Die Quelle wird ausschließlich gelesen.
 */
export function testSourceFromEnv(varName, requiredEntries, env = process.env) {
  const raw = String(env[varName] ?? '').trim();
  if (!raw) {
    throw new E2eIdentityError(`${varName} fehlt — die Testkopie muss ausdrücklich angegeben werden (kein Standardpfad, kein Rückfall).`);
  }
  const dir = resolvePath(raw);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new E2eIdentityError(`${varName} zeigt auf keinen Ordner: ${dir}`);
  for (const marker of ['.lataif-data-root.json', 'data-location.json']) {
    if (existsSync(join(dir, marker))) {
      throw new E2eIdentityError(`${varName} ist ein LEBENDER Datenordner (${marker}) — keine Testquelle. Nur eine Sicherungskopie angeben.`);
    }
  }
  const missing = requiredEntries.filter((e) => !existsSync(join(dir, e)));
  if (missing.length > 0) throw new E2eIdentityError(`${varName} ist keine vollständige Sicherungskopie — fehlt: ${missing.join(', ')}`);
  return dir;
}
