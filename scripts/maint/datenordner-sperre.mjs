// ════════════════════════════════════════════════════════════════════════════
// P1-WARTUNG (01.12.2026) — gemeinsame, prozessübergreifende Sperre zwischen Wartungswerkzeug und LATAIF-App.
//
// Zwei Dateien im Datenordner, zwei Richtungen:
//   • `WARTUNG-LAEUFT.lock` — legt das WERKZEUG exklusiv an (O_EXCL), bevor es irgendetwas prüft oder schreibt.
//     Solange sie liegt, startet die App nicht (src-tauri/src/maintenance_lock.rs `state`). Ein Absturz des
//     Werkzeugs entfernt sie nie: ein halb gewarteter Stand bleibt gesperrt, bis er geprüft freigegeben ist.
//   • `LATAIF-AKTIV.lock`  — hält die APP exklusiv offen (Windows-Freigabemodus 0), solange sie läuft. Das
//     Werkzeug erkennt eine laufende App daran, dass sich die Datei nicht öffnen lässt (EBUSY). Mit dem Ende des
//     App-Prozesses (auch Absturz) gibt Windows sie frei — dort gibt es keine verwaisten Sperren.
//
// Reihenfolge: Werkzeug = erst sperren, dann prüfen; App = erst belegen, dann prüfen. Starten beide gleichzeitig,
// sieht mindestens eine Seite die andere. Zusätzlich bleibt die Prozessprüfung (`lataif.exe`) — ältere App-
// Versionen (≤ 0.8.118) halten `LATAIF-AKTIV.lock` noch nicht.
//
// Verwaiste Wartungssperre: enthält pid, Startzeit und Rechner. Lebt der Prozess nicht mehr (auf diesem Rechner),
// gilt sie als verwaist. Übernehmen darf sie nur ein Werkzeug, das ihren Stand selbst sicher beurteilen kann
// (`uebernehmen(inhalt)`), oder `freigebenWennUnveraendert` (Lauf endete vor dem ersten Schreiben).
// ════════════════════════════════════════════════════════════════════════════
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

export const SPERRE = 'WARTUNG-LAEUFT.lock';
export const AKTIV = 'LATAIF-AKTIV.lock';
/** Steuerdateien, die nie zum Inhalt einer Sicherung gehören. */
export const STEUERDATEIEN = new Set([SPERRE, `${SPERRE}.tmp`, AKTIV]);

export class SperrFehler extends Error {}
const fehler = (m) => { throw new SperrFehler(m); };

/** Steuerordner, in denen die App eine Umzugsabsicht (`data-move-intent.json`) ablegt — Produktion, E2E, Test-Override. */
function steuerordner() {
  const ad = process.env.APPDATA;
  const out = ad ? ['com.lataif.app', 'com.lataif.app.e2e', 'com.lataif.app.e2e.client'].map((n) => join(ad, n)) : [];
  for (const d of String(process.env.LATAIF_UMZUG_STEUERORDNER || '').split(';').filter(Boolean)) out.push(d);
  return out;
}
const norm = (p) => resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
/**
 * P1 (v0.8.119) — Steht ein Datenordner-Umzug an, der diesen Ordner als Quelle, Ziel oder Zwischenablage nennt?
 * Das Ziel trägt während des Umzugs keine Sperrdatei (der Umzug verlangt ein leeres Ziel). Geschützt wird es über die
 * Absicht: vom Planen bis zum Abschluss verweigert jedes Werkzeug diese Ordner. Unlesbare Absicht → Fehler (fail-closed).
 */
export function umzugAnstehend(daten) {
  const ich = norm(daten);
  for (const d of steuerordner()) {
    const f = join(d, 'data-move-intent.json');
    if (!existsSync(f)) continue;
    let i;
    try { i = JSON.parse(readFileSync(f, 'utf8')); } catch { fehler(`Umzugsabsicht nicht lesbar (${f}) — aus Sicherheit Abbruch`); }
    for (const k of ['sourceRoot', 'targetRoot', 'stagingRoot']) if (i?.[k] && norm(i[k]) === ich) return `${k} (${i.phase ?? '?'})`;
  }
  return null;
}

/** Hält eine laufende App den Datenordner? 'frei' | 'belegt'. Unklarer Zustand → Fehler (fail-closed). */
export function appHaeltDatenordner(daten) {
  let fd;
  try { fd = openSync(join(daten, AKTIV), 'r+'); } catch (e) {
    if (e.code === 'ENOENT') return 'frei';
    if (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') return 'belegt';
    fehler(`Datenordner-Sperre nicht prüfbar (${e.code}) — aus Sicherheit Abbruch`);
  }
  closeSync(fd);
  return 'frei';
}

/** Startzeit eines Prozesses (ISO) oder null, wenn er nicht läuft. Unklar → 'unbekannt' (zählt als lebend). */
function prozessStart(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return null; }
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`],
    { encoding: 'utf8', windowsHide: true }).trim();
    return out || null;
  } catch { return 'unbekannt'; }
}
const eigenerStart = () => new Date(Date.now() - process.uptime() * 1000).toISOString();
/** pid, Startzeit, Rechner dieses Prozesses — macht eine Sperre als „verwaist" beurteilbar. */
export const prozessFelder = () => ({ pid: process.pid, pidStart: eigenerStart(), rechner: hostname() });

export function sperreLesen(daten) {
  const p = join(daten, SPERRE);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return { stand: 'unlesbar' }; }
}

/** Verwaist = auf diesem Rechner angelegt, und der anlegende Prozess (pid + Startzeit ±5 s) lebt nicht mehr. */
export function istVerwaist(inhalt) {
  if (!inhalt || !Number.isInteger(inhalt.pid) || inhalt.rechner !== hostname()) return false;
  const start = prozessStart(inhalt.pid);
  if (start === null) return true;
  if (start === 'unbekannt' || !inhalt.pidStart) return false;
  return Math.abs(Date.parse(start) - Date.parse(inhalt.pidStart)) > 5000;   // pid neu vergeben
}

function anlegen(daten, inhalt) {
  let fd;
  try { fd = openSync(join(daten, SPERRE), 'wx'); } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  try { writeSync(fd, JSON.stringify(inhalt)); fsyncSync(fd); } finally { closeSync(fd); }
  return true;
}

/** Inhalt ersetzen — die Sperrdatei existiert dabei in jedem Augenblick (Umbenennen über die alte). */
export function sperreSetzen(daten, inhalt) {
  const p = join(daten, SPERRE);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(inhalt));
  const fd = openSync(tmp, 'r+'); fsyncSync(fd); closeSync(fd);
  renameSync(tmp, p);
}

/**
 * Wartung beginnen: Sperre exklusiv anlegen, DANN prüfen, dass keine App läuft. Läuft eine, wird die eigene
 * Sperre wieder entfernt und abgebrochen.
 *   inhalt:      { werkzeug, stand, … } (pid/Rechner/Zeit ergänzt das Modul)
 *   laufendeApp: () => string[]  — zusätzliche Prozessprüfung (leer = keine App)
 *   uebernehmen: (alterInhalt) => boolean — darf dieses Werkzeug eine VERWAISTE Sperre übernehmen?
 *   auchOhnePid: true → eine Sperre ohne pid (ältere Werkzeugstände) gilt für `uebernehmen` ebenfalls als verwaist
 *                (nur für das Zurückspielen eines geprüften Sicherungssatzes, der den Datenordner ohnehin ersetzt)
 * Rückgabe: { inhalt, uebernommen, setzen(stand, extra), beenden() }
 */
export function wartungBeginnen(daten, inhalt, { laufendeApp = () => [], uebernehmen = () => false, auchOhnePid = false } = {}) {
  if (!existsSync(daten)) fehler(`Datenordner fehlt: ${daten}`);
  const meins = { ...inhalt, ...prozessFelder(), angelegt: new Date().toISOString() };
  let uebernommen = null;
  if (!anlegen(daten, meins)) {
    const alt = sperreLesen(daten);
    const ohnePid = auchOhnePid && alt && !Number.isInteger(alt.pid);
    if (!ohnePid && !istVerwaist(alt)) fehler(`Wartungssperre liegt schon (${alt?.werkzeug ?? 'unbekannt'}, Stand ${alt?.stand ?? '?'}) — anderer Lauf aktiv oder abgebrochen`);
    if (!uebernehmen(alt)) fehler(`verwaiste Wartungssperre (${alt?.werkzeug ?? 'unbekannt'}, Stand ${alt?.stand ?? '?'}) — mit dem Werkzeug, das sie angelegt hat, prüfen und freigeben`);
    // Übernehmen: die alte Datei zu einem eindeutigen Namen umbenennen (nur EIN Bewerber gewinnt), Inhalt
    // vergleichen, dann neu exklusiv anlegen. Die Lücke dazwischen deckt die App-Prüfung unten ab.
    const beiseite = join(daten, `${SPERRE}.verwaist-${process.pid}-${Date.now()}`);
    try { renameSync(join(daten, SPERRE), beiseite); } catch { fehler('Wartungssperre wurde gleichzeitig übernommen — Abbruch'); }
    const genommen = (() => { try { return JSON.parse(readFileSync(beiseite, 'utf8')); } catch { return null; } })();
    if (JSON.stringify(genommen) !== JSON.stringify(alt)) {
      try { renameSync(beiseite, join(daten, SPERRE)); } catch { /* */ }
      fehler('Wartungssperre hat sich beim Übernehmen geändert — Abbruch');
    }
    if (!anlegen(daten, { ...meins, uebernommenVon: alt })) fehler('Wartungssperre wurde gleichzeitig neu angelegt — Abbruch');
    rmSync(beiseite, { force: true });
    uebernommen = alt;
  }
  try {
    const umzug = umzugAnstehend(daten);
    if (umzug) fehler(`Datenordner-Umzug steht an (${umzug}) — erst den Umzug abschließen (App starten)`);
    if (appHaeltDatenordner(daten) === 'belegt') fehler('LATAIF läuft mit diesem Datenordner (LATAIF-AKTIV.lock belegt) — erst schließen');
    const app = laufendeApp();
    if (app.length) fehler(`App läuft (${app.join(', ')}) — erst schließen`);
  } catch (e) {
    try { rmSync(join(daten, SPERRE)); } catch { /* */ }
    if (uebernommen) { try { anlegen(daten, uebernommen); } catch { /* */ } }   // alte Sperre bleibt bestehen
    throw e;
  }
  let akt = { ...meins, ...(uebernommen ? { uebernommenVon: uebernommen } : {}) };
  return {
    inhalt: akt,
    uebernommen,
    setzen(stand, extra = {}) { akt = { ...akt, ...extra, stand }; sperreSetzen(daten, akt); },
    beenden() { rmSync(join(daten, SPERRE)); },
  };
}

/** Prüfen ohne Sperre (z. B. vor einem lesenden Schritt): weder Wartung noch App. */
export function nichtsAktiv(daten, laufendeApp = () => []) {
  const s = sperreLesen(daten);
  if (s) fehler(`Wartungssperre liegt (${s.werkzeug ?? 'unbekannt'}, Stand ${s.stand ?? '?'})`);
  const umzug = umzugAnstehend(daten);
  if (umzug) fehler(`Datenordner-Umzug steht an (${umzug})`);
  if (appHaeltDatenordner(daten) === 'belegt') fehler('LATAIF läuft mit diesem Datenordner (LATAIF-AKTIV.lock belegt) — erst schließen');
  const app = laufendeApp();
  if (app.length) fehler(`App läuft (${app.join(', ')}) — erst schließen`);
}
