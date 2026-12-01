# Schutz gegen Doppelstart

Stand: nach v0.8.80, Vorfall vom 12.10.2026 (zwei LATAIF-Prozesse auf derselben `lataif.db`).

## Zwei Stufen

1. **tauri-plugin-single-instance** (seit `0e5e852`): Ein zweiter Start holt das offene Fenster nach vorn und beendet sich. Lücke: Findet die zweite Kopie das Nachrichtenfenster der ersten nicht (Start- oder Beendephase), läuft sie weiter.
2. **Instanz-Sperre** (`src-tauri/src/instance_lock.rs`): Eine Datei `%LOCALAPPDATA%\com.lataif.app\.lataif-instance.lock`, die der laufende Prozess exklusiv offen hält.
   - Wird im `setup` als Erstes genommen, vor Datenort, Datenbank, Server und Handy-Verarbeitung.
   - Bleibt bis zum Ende des Prozesses gehalten (Tauri-Zustand). Windows gibt sie beim Prozessende frei, auch nach einem Absturz. Eine liegengebliebene Datei sperrt nichts.

## Verhalten beim Start

| Lage | Verhalten |
|---|---|
| Sperre frei | Start wie bisher |
| Ein anderer Prozess hält die Sperre | Bis zu 10 s warten (Neustart nach Update), dann Meldung „already running" und Ende, ohne etwas zu öffnen |
| Sperre technisch nicht einrichtbar (Ordner, Rechte, Datenträger) | Fail-closed: Sicherheitsmeldung und Ende. Kein Start ohne Sperre |

## Umfang

- **Geschützt:** mehrere LATAIF-Prozesse **desselben Windows-Benutzers**.
- **Nicht geschützt:** zwei **verschiedene Windows-Benutzer**, die denselben Datenordner öffnen (z. B. `E:\LATAIF\Data`). Jeder hat ein eigenes lokales AppData und damit eine eigene Sperre.

Die Instanz-Sperre ist also keine Sperre des Datenordners und darf nicht als solche gelten. Eine benutzerübergreifende Sperre am Datenordner ist ein eigener, späterer Schritt.

## Stufe 3 — Datenordner-Sperre und Wartungssperre (P1-Wartung, 01.12.2026, lokal, nicht released)

Schließt die oben genannte Lücke und sichert alle datenbankverändernden Wartungswerkzeuge gegen gleichzeitigen App-Betrieb ab.

| Datei im Datenordner | Wer hält sie | Wirkung |
|---|---|---|
| `LATAIF-AKTIV.lock` | die **App**, exklusiv offen (Freigabemodus 0) vom Start bis zum Prozessende | Jedes Werkzeug erkennt eine laufende App daran (EBUSY). Gilt auch für einen zweiten Windows-Benutzer und unabhängig vom Prozessnamen. Absturz → Windows gibt den Griff frei, keine verwaiste Sperre. |
| `WARTUNG-LAEUFT.lock` | das **Werkzeug**, exklusiv angelegt (O_EXCL) vor jedem Prüfen/Schreiben | Die App startet nicht (`maintenance_lock.rs`, seit A2). Ein Absturz des Werkzeugs lässt sie liegen. |

- **Reihenfolge:** App = erst `LATAIF-AKTIV.lock` belegen (`maintenance_lock::hold_active`, wartet bis 10 s), dann die Wartungssperre prüfen. Werkzeug = erst die Wartungssperre anlegen, dann `LATAIF-AKTIV.lock` und die Prozessliste prüfen. Bei jedem gleichzeitigen Start sieht mindestens eine Seite die andere.
- **Gemeinsames Modul:** `scripts/maint/datenordner-sperre.mjs`. Es wird genutzt von:
  - `manuelle-sicherung.mjs` (`sichern`, `zurueckspielen`);
  - `embedding-f16.mjs` (`umstellen`, `zurueck`);
  - `changelog-schlankung.mjs` (App-Prüfung; die eigene Sperrlogik und `freigeben` bleiben).
- **Verwaiste Wartungssperre:** Die Sperre enthält pid, Startzeit und Rechner. Sie gilt als verwaist, wenn der Prozess auf diesem Rechner nicht mehr lebt (pid neu vergeben → Startzeit weicht ab). Übernehmen darf sie nur:
  - `embedding-f16`, eigene Sperre: Die Datei ist dank atomarem Tausch immer alt oder neu vollständig.
  - `zurueckspielen`, jede verwaiste Sperre, auch ältere ohne pid: Danach ist der Datenordner exakt die bestätigte Sicherung. Das ist der bisherige Rückweg.
  - Eine Sperre eines **lebenden** Laufs ist nie übernehmbar.
- **Sicherung und Umzug** tragen die beiden Steuerdateien nicht mit. `zurueckspielen` löscht sie beim Leeren nicht und spielt eine mitgesicherte alte Sperre nie ein.
- **Übergang:** Die installierte App v0.8.118 hält `LATAIF-AKTIV.lock` noch nicht. Bis zum nächsten Release bleibt die Prozessprüfung (`lataif.exe`) die zweite Schutzschicht. Sie ist in allen Werkzeugen erhalten.
- **Offen:** Ein in der App geplanter Datenordner-Umzug läuft beim nächsten Start vor der Wartungsprüfung. Das ist nur relevant, wenn gleichzeitig ein Umzug ansteht und eine Wartung läuft.
- **Tests:**
  - `test/maint/datenordner-sperre.test.ts` 38/0 (App-Attrappe hält die Datei per PowerShell mit FileShare None; 6 gleichzeitige Starts; Absturz; pid-Wiederverwendung; Zurückspielen);
  - `manuelle-sicherung` 36/0, `changelog-schlankung` 63/0, `a2-stufen` 43/0, `embedding-codec` 28/0;
  - cargo `maintenance_lock`, `instance_lock`, `data_root_move` 56/0.

### Nachtrag P1-Abschluss (01.12.2026)

- **Restlücke Umzug geschlossen:** Steht ein Datenordner-Umzug an, nimmt der Start vor `resolve_with_pending_move` den Wächter `maintenance_lock::guard_pending_move`.
  - Er belegt die **Quelle** als „App aktiv“, für die Dauer des Umzugs.
  - Er prüft die Wartungssperre in **Quelle und Ziel**. Bei einer Sperre gibt es keinen Umzug und keinen Start.
  - Der Wächter wird vor der normalen Datenordner-Sperre freigegeben.
  - Rust-Test `pending_move_is_guarded_in_source_and_target_and_before_the_move_runs`.
- **Alle schreibenden Werkzeuge nutzen die gemeinsame Sperre:**
  - in `scripts/maint/`: `manuelle-sicherung`, `embedding-f16`, `changelog-schlankung`;
  - `scripts/d4/d4d_changelog_migrate.mjs` (`--execute`);
  - `scripts/data-fix-v0897.mts` und `scripts/k5-ord2-fix.mts` (`--apply`).
  - Nur lesend und daher ohne Sperre: `bildmigration-vergleich`, `galerie-wartung-vergleich`, `d4c_changelog_dry_run`.
  - Ein Quelltext-Pin in `test/maint/datenordner-sperre.test.ts` (48/0) schlägt an, sobald ein neues schreibendes DB-Skript ohne Sperre dazukommt.
- **Echte App (E2E `ai-opt-ui`, Block P1):**
  - laufende App hält die Datei;
  - Sicherung und embedding-f16 werden verweigert;
  - liegt eine Wartungssperre, beendet sich die App sofort und die DB bleibt byte-gleich;
  - vier gleichzeitige Starts von App und Werkzeug: es läuft jeweils genau einer weiter;
  - Recovery: verwaiste Sperre → App startet nicht → das Werkzeug übernimmt und gibt frei → die App startet normal.

### Nachtrag v0.8.119 (01.12.2026): Ziel während des gesamten Umzugs geschützt

- **Bisher:** Die Quelle war während des Umzugs belegt (`guard_pending_move`). Das Ziel wurde nur einmal beim Start auf eine Wartungssperre geprüft.
  - Eine Sperrdatei kann im Ziel nicht liegen, weil der Umzug ein leeres Ziel verlangt.
- **Jetzt:** Jedes Werkzeug prüft nach dem Anlegen seiner Sperre die Umzugsabsicht (`data-move-intent.json` in `%APPDATA%\com.lataif.app*`, `umzugAnstehend`).
  - Nennt sie den Ordner als **Quelle, Ziel oder Zwischenablage**, bricht das Werkzeug ab und nimmt seine Sperre wieder weg.
  - Das gilt vom Planen des Umzugs bis zu seinem Abschluss.
  - Eine unlesbare Absicht führt zum Abbruch (fail-closed).
- **Gegenrichtung:** Eine Werkzeugsperre im Ziel blockiert den Umzug beim Start, wie bisher.
- **Konkurrenztest** (`datenordner-sperre` Fall 8, 20 Durchläufe): Werkzeug 9×, Umzug 11×, **nie beide**. Gesamt 55/0.
