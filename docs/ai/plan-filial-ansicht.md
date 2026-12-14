# Plan: Filialen ansehen (nur lesen) — Version 4 „Ein Programm, zweiter Startmodus“ — Stand 12.12.2026

**Status 12.12.: fachlich und architektonisch AKZEPTIERT (Owner). Implementierung NICHT freigegeben. Reihenfolge: erst v0.8.134-Abschluss, dann nur Stufe 0 (Nachweis der Trennung), danach Aufwand neu bewerten, dann Entscheidung über die Umsetzung.**
Weitere Architekturvarianten werden nicht untersucht (Owner, 12.12.).

## 1. Ziel

- **Ein** Programm, **eine** Installation, **ein** Update — und trotzdem getrennte Filialdatenbanken.
- In der **vorhandenen Filialauswahl** erscheinen die externen Filialen. Ein Klick öffnet dieselbe LATAIF-Software
  in einem **eigenen Nur-Lesen-Fenster** (eigener Prozess) mit der vollständigen Oberfläche.
- Die eigene Filiale bleibt offen und arbeitet uneingeschränkt weiter.
- **Eigene Geschäftsdaten werden nie durch fremde Filialdaten überschrieben.**

```
BRANCHES
  Gold City   Eigene Filiale · Normalbetrieb
  Filiale 2   Read Only · Stand vor 4 Minuten
  Filiale 3   Read Only · Stand vor 2 Minuten
```

## 2. Verbindliche Entscheidungen (Owner, 12.12.)

| Thema | Entscheidung |
|---|---|
| Architektur | **Version 4:** dieselbe `lataif.exe`, Startmodus `--filialansicht`, eigener Prozess. Ein Installer, ein Update-Kanal. |
| Transport | Google Drive „Meine Ablage“, „Dateien spiegeln“, **einmalig** einrichten; technisch anbieterunabhängig. Geprüft wird die tatsächliche lokale Lesbarkeit. |
| Takt | Alle **3 Minuten**, nur bei Änderung; dazu der Knopf „Jetzt aktualisieren“. |
| Sicherheit | Datenbank und Fotos verschlüsselt (AES-GCM, Schlüssel per argon2); das Manifest liegt im authentifizierten Paket; Schlüssel per Windows-DPAPI. |
| Aufbewahrung | Die letzten **drei** gültigen Abzüge, **automatisch bereinigt**. Beim Owner offline verfügbar, auf der Platte nur verschlüsselt. |
| Wartung | **Keine regelmäßige manuelle Wartung.** |
| Oberfläche | Vollständige bestehende Oberfläche, nur lesen. |
| Berechtigung | Nur ausdrücklich berechtigte Owner. |
| Später | Filialbericht Phase 2. Native SQLite zurückgestellt. |

## 3. Technische Grundlage (Code gelesen, 12.12.)

| Befund | Folge |
|---|---|
| `switchBranch` (`auth.ts:230`) wechselt nur die Filial-Kennung in der Sitzung, **in derselben Datenbank**. Getrennte Datenbanken verwaltet LATAIF heute nicht. | Die Filialauswahl wird nur als **Bedienung** erweitert. Technisch läuft jede externe Filiale in einem eigenen Prozess. Keine Zusammenführung. |
| 507 Zugriffe auf die eine globale DB-Instanz; Abgleich, Bridge, Mobile-Übernahme, Automatik und Daueraufträge greifen alle darauf zu. | Ein DB-Wechsel im eigenen Prozess würde diese Hintergrundprozesse auf fremde Daten lenken. Deshalb **eigener Prozess**; die 507 Stellen bleiben unverändert. |
| `localStorage` hält Sitzung, Abgleich-Adresse und -Token, LAN-Modus. | Der Nur-Lesen-Prozess braucht ein **eigenes Browser-Profil**. |
| Instanz-Sperre und Single-Instance-Plugin hängen an der App-Kennung. | Mit eigener Kennung ist ein zweiter Prozess möglich, ohne die Sperren des Hauptprogramms anzutasten. |
| Tauri 2.10.3: `Context::config_mut()` erlaubt, die Kennung **vor** dem Start zu ändern; Fenster können ein eigenes WebView-Datenverzeichnis bekommen (`data_directory`). | **Ein** Programm mit zwei Startmodi ist möglich. Vorbild sind die E2E-Builds (eigene Kennung, eigene Konfiguration). |
| Die Schreibsperre `installWriteGuard(db, check)` nimmt eine eigene Prüffunktion. | Wird vollständig wiederverwendet: Im Nur-Lesen-Modus wirft sie immer. |
| `MediaGateway` hat einen austauschbaren `invoker`. | Die Fotos im Nur-Lesen-Modus kommen ohne Eingriff in den Medienpfad aus dem entschlüsselten Filialpaket. |
| `aes-gcm` und `argon2` sind schon in Rust. | Keine neue Krypto-Abhängigkeit. |

## 4. Umsetzung in Stufen

**Stufe 0 – Nachweis der Trennung (Go/No-Go, vor allem anderen)**
- Ein minimaler Startmodus `--filialansicht`, der noch nichts anzeigt außer einer Leerseite.
- Nachgewiesen wird (isoliert, nie mit Produktionsdaten):
  - AppData, LocalAppData, WebView-Profil (`localStorage`, IndexedDB, Cache), Instanz-Sperre und
    Single-Instance-Kennung liegen **getrennt** vom Hauptprogramm;
  - der Datenort-Zeiger `data-location.json` des Hauptprogramms wird **nicht** gelesen;
  - Hauptprogramm und Nur-Lesen-Prozess laufen gleichzeitig, und keiner sperrt oder verändert den anderen;
  - das Hauptprogramm verhält sich ohne Argument exakt wie vorher.
- **Schlägt ein Punkt fehl**, werden die Pfade ausdrücklich gesetzt (eigenes WebView-Datenverzeichnis, eigene
  Sperrpfade), statt sich nur auf die Kennung zu verlassen. Geht auch das nicht: Stopp und Rücksprache.

**Stufe 1 – Paketformat (Rust, rein, testbar)**
- Paket = AES-GCM über `[Manifest | gepackte DB]`; Schlüssel per argon2 aus dem Filial-Passwort.
- Eindeutige Dateinamen `abzug-<filialId>-<zeit>-<folge>.lataif`; nie umbenennen, nie überschreiben.
- Fotos einzeln verschlüsselt, nur fehlende kommen dazu.
- **Automatische Bereinigung:** nur eigene Abzüge, die drei neuesten gültigen bleiben.

**Stufe 2 – Abzug in der Filiale (Hauptprogramm)**
- Einstellungen (ADMIN, einmalig): Drive-Ordner per Dialog, Filialname, Passwort (DPAPI), Ein/Aus, Drive-Prüfung.
- Nach einem **erfolgreichen** Speichern geht nur ein Hinweis an Rust. Rust liest die gerade geschriebene
  `lataif.db` selbst im Hintergrund: höchstens alle 3 Minuten, nur bei Änderung, dazu beim Schließen.
  Kein zusätzliches `export()`, kein Eingriff in den Speicherablauf.
- Fehler blockieren nie die Arbeit; es gibt nur die Anzeige „Letzter Abzug: vor X Min.“. Nur auf dem Primary.

**Stufe 3 – Nur-Lesen-Startmodus (Rust)**
- Früher Startzweig in `run()`, nur bei `--filialansicht <filialId>`:
  - eigene Kennung, kein Single-Instance-Plugin des Hauptprogramms;
  - kein Datenort-Zeiger, keine Server (3001/3443), kein Abgleich, keine Wartung, keine Sicherung, kein Updater;
  - eigener Befehlssatz: Abzüge auflisten, prüfen und **in den Speicher** entschlüsseln, Fotos entschlüsseln.
- Offline-Ablage der letzten drei Pakete verschlüsselt im eigenen AppData.

**Stufe 4 – Nur-Lesen-Startpfad (Frontend, gleiche Oberfläche)**
- Vorbild ist der Client-Modus-Zweig in `App.tsx`.
- DB aus den Bytes im Speicher; Migrationen nur im Speicher; nie speichern; Schreibsperre immer an.
- Nicht gestartet werden: Medien-Wiederherstellung, C1, Automatik, Bridge, Abgleich, Close-Flush.
- Synthetische Nur-Lesen-Sitzung, Foto-Umleitung über den `invoker`.
- Banner „Filiale X — nur lesen — Stand 14:05“; Aktualisieren alle 3 Minuten und per Knopf, die Seite bleibt erhalten.
- Ein nicht vorhandener Befehl zeigt „im Nur-Lesen-Modus nicht verfügbar“, kein Absturz.

**Stufe 5 – Filialauswahl und Nur-Lesen-Bedienung**
- Die vorhandene Auswahl in der Seitenleiste zeigt die externen Filialen mit „Read Only · Stand vor X Minuten“.
- Ein Klick startet bzw. holt den Nur-Lesen-Prozess dieser Filiale nach vorn.
- Filialen eintragen (Name, Ordner, Passwort) und berechtigte Owner festlegen, einmalig in den Einstellungen.
- Auf den Hauptseiten werden Bearbeiten-, Neu- und Löschknöpfe ausgeblendet; die Schreibsperre greift überall.
- Update: Das Hauptprogramm schließt vor der Installation auch die Nur-Lesen-Prozesse.

## 5. Nicht-Ziele

- Bearbeiten, Umbuchungen, gemeinsame Kunden.
- Filialbericht (Phase 2).
- Native SQLite.
- Änderungen an Buchungen, Abgleich, Sicherung oder Datenbankformat.

## 6. Nachweise (Abnahme)

- Stufe 0 komplett grün, sonst kein Weiterbau.
- Eigene `lataif.db` und Medien vor und nach der Nur-Lesen-Nutzung **byte-gleich**.
- Während die Fremdansicht offen ist: Das Hauptprogramm speichert, gleicht ab und nimmt Mobile-Fotos an.
- Die Filiale arbeitet normal, auch wenn Drive fehlt, voll ist oder offline geht.
- Halbe oder manipulierte Pakete und ein falsches Passwort werden abgelehnt.
- Ein neuerer Schema-Stand der Filiale wird verständlich abgelehnt.
- Die bestehenden Kern-E2E des Hauptprogramms sind unverändert grün (wegen des Startzweigs in `run()`).
- Preview-Abnahme durch den Owner mit echter Maus und Tastatur; danach ein Release nur auf Freigabe.

## 7. Aufwand (Claudes Schätzung nach Code-Lesen, nicht bestätigt)

| Stufe | Arbeitstage |
|---|---|
| 0 – Nachweis der Trennung | 1–2 |
| 1 – Paketformat, Verschlüsselung, Fotos, Bereinigung | 2–3 |
| 2 – Abzug in der Filiale | 2–3 |
| 3 – Nur-Lesen-Startmodus Rust | 1,5–2 |
| 4 – Nur-Lesen-Startpfad Frontend | 3–4 |
| 5 – Filialauswahl, Nur-Lesen-Bedienung, Update-Schließen | 1,5–2 |
| Tests, Regression, Preview-Abnahme, Doku | 2–3 |
| **Gesamt** | **13–18 Arbeitstage** |

Nach Stufe 0 wird die Schätzung überprüft und bestätigt oder angepasst.

## 8. Entscheidungen zu den offenen Punkten (Owner, 12.12.)

1. **Filialen:** „Yateem Center“ und „Babul Bahrain“; eigene Filiale „Gold City“. Namen bleiben frei änderbar.
2. **Filial-Passwörter verwahrt der Owner.**
   - Das Passwort wird je Filiale einmal in der Filiale und einmal beim Owner eingegeben; danach schützt Windows es auf beiden PCs (DPAPI).
   - Geht es verloren, ist das unkritisch: In der Filiale ein neues setzen und beim Owner neu eintragen. Nur die höchstens drei alten Abzüge werden unlesbar, ab dem nächsten Abzug gilt das neue Passwort.
3. **Fotos:** Die Größe ist noch unbekannt. Sie wird bei der Einrichtung gemessen und angezeigt; die App meldet, wenn Drive knapp wird. Zur Einordnung: die eigenen Fotos haben etwa 33 MB.
4. **Berechtigung:** Windows-Konto des Owners und Filial-Passwort reichen. **Kein** eigenes Anmeldepasswort für die Fremdansicht.

## 9. Absicherungen (Owner-Ergänzung, 12.12.) — Teil der geplanten Stufen, keine neuen Funktionen

1. **Passwortwechsel ohne Fotoverlust:** Umschlag-Verschlüsselung.
   - Abzüge und Fotos werden mit einem zufälligen Filial-Datenschlüssel verschlüsselt. Das Passwort verschlüsselt nur diesen Datenschlüssel, in einer kleinen Schlüsseldatei im Drive-Ordner.
   - Passwortwechsel: Nur die Schlüsseldatei wird neu geschrieben; alle Fotos und Abzüge bleiben sofort lesbar. Beim Owner das neue Passwort einmal eintragen.
   - Bei einem tatsächlich verratenen Passwort **muss** ein neuer Datenschlüssel erzeugt werden. Von Dritten bereits kopierte alte Abzüge lassen sich nachträglich nicht schützen.
   - Datenschlüssel erneuern: Fotos und Abzüge werden dann automatisch im Hintergrund neu verschlüsselt. (Stufe 1)
2. **Direktstart `--filialansicht` gibt keinen Zugriff:**
   - Ohne das Filial-Passwort ist nichts lesbar. Es liegt nur per DPAPI an das **Windows-Konto des Owners** gebunden.
   - Anderes Windows-Konto oder anderer PC: kein Zugriff, die Ansicht fragt nach dem Passwort.
   - Die Einträge in der Filialauswahl sieht nur ein berechtigter Owner. (Stufen 3 und 5; Berechtigungsmodell gemäß Entscheidung 8.4)
3. **Letzte Änderung kommt sicher an:** Der Takt ist **nachlaufend**. Eine Änderung, die in die 3-Minuten-Sperre fällt, wird vorgemerkt und spätestens zum nächsten Abzugszeitpunkt bereitgestellt, auch wenn danach stundenlang nichts mehr passiert. Dazu ein Abzug beim Schließen. (Stufe 2)
4. **Dauerhafte Filialkennung und Reihenfolge:**
   - Jede Filiale erhält bei der Einrichtung eine zufällige, dauerhafte Kennung (UUID), unabhängig vom Namen. Sie steht im Paket und im Dateinamen.
   - Der Owner ordnet Pakete nur über diese Kennung zu.
   - Jede Filiale zählt ihre Abzüge fortlaufend. Ein verspätet eintreffender älterer Abzug ersetzt **nie** einen neueren.
   - Ein Paket mit fremder Kennung im Ordner wird ignoriert und gemeldet. (Stufen 1 und 3)

## 10. Ergebnis Stufe 0 (13.12.2026) — Trennung nachgewiesen

- Umsetzung: `src-tauri/src/filialansicht.rs` (früher Startzweig in `run()`, eigene Kennung `<Kennung>.filialansicht`, eigenes WebView-Profil, eigene Instanzsperre, genau ein Befehl), Einstieg `filialansicht.html` / `src/filialansicht/main.ts` (importiert nichts aus der Hauptanwendung), Vite-Mehrseiten-Build.
- Nachweis `test/e2e/filialansicht-stufe0.e2e.mjs` **34/0**:
  - getrennte Kennung, AppData, LocalAppData, WebView-Profil, Sperre und Prozess;
  - localStorage, IndexedDB und Cache Storage in beiden Richtungen getrennt;
  - kein Zeiger, keine DB, keine Medien;
  - keine Ports;
  - Befehle des Hauptprogramms nicht vorhanden; fs und Updater "not allowed" (die Nur-Lesen-Fenster haben keine Capability);
  - das Hauptprogramm speichert gleichzeitig dauerhaft;
  - ein zweiter Nur-Lesen-Start endet still; ein zweiter Hauptstart wird weiter abgewiesen;
  - Schließen per Fenster-X;
  - ein alleiniger Start berührt das Hauptprogramm nicht;
  - Produktion unberührt.
- Rust-Tests 3/0. Regression des Normalstarts: first-run-gate 36/0, native-confirm 3/0.
- **Erkenntnis für Stufe 3:** Ein Rechte-Umbau ist nicht nötig. Die Capability-Bindung an das Fenster `main` sperrt alle Plugin-Befehle im Nur-Lesen-Fenster bereits, und App-Befehle existieren dort nur, wenn sie im eigenen `generate_handler!` stehen.
- **Neue Schätzung für die Stufen 1–5:** **11–16 Arbeitstage**.

### 10.1 Regressionsabschluss Stufe 0 (13.12.2026)

- **desktop-contract 112/4 — vorbestehend, nicht durch Stufe 0.**
  - Der unveränderte Ausgangsstand 572528cd (eigener e2e-Build, Detached-Checkout im eigenen Worktree) zeigt dieselben 4 Fehler: 112/4, `cat-gold-jewelry field drift — missing ["diamond_weight","stones"]`, „product was not created“, 6/6-Sammelprüfungen.
  - Ursache liegt in der Gold-Schmuck-Feldliste gegenüber dem Test-Vertrag. Nicht behoben (Auftrag: nur nachweisen).
- **data-root — Testkonflikt, kein Produktfehler.**
  - Fall §5.3 schreibt absichtlich einen unlesbaren Zeiger (`{ this is not json`). Die seit dem Vorfall 07.11. vorgeschaltete Isolations-Vorprüfung (`assertIsolatedLocator`) lehnt einen unlesbaren Zeiger zu Recht ab und brach den Lauf vor dem App-Start ab; das ist unabhängig vom Build.
  - Korrektur nur im Test: Die Vorprüfung läuft für §5.3 vorher auf dem gültigen Zeiger (Test-exe, Testordner, Port), dann wird der kaputte Zeiger geschrieben. Die Vorprüfung selbst ist unverändert.
  - Ergebnis auf dem Stufe-0-Build: **44/0**, darunter „corrupt locator refuses to start, touches nothing“.
- Stand Stufe 0 gesamt: filialansicht-stufe0 34/0, first-run-gate 36/0, native-confirm 3/0, data-root 44/0, desktop-contract 112/4 (vorbestehend), Rust 3/0.

## 11. Ergebnis Stufen 1–5 (13.12.2026) — lokal umgesetzt, bereit für das Preview

Branch `feature/filialansicht-stufe0`, Basis be65b5b6 (main 572528cd, v0.8.134). Keine Versionserhöhung, kein Release-Build, kein Push. Buchhaltungslogik, Sync, Mobile und Hintergrundprozesse der eigenen Filiale sind unverändert.

### 11.1 Commits (je Stufe getrennt geprüft)
| Stufe | Commit | Inhalt | Gezielte Prüfung |
|---|---|---|---|
| 1 | 48f3317f | `filialabzug.rs`: Paketformat `LATAIF-FILIALABZUG/1` (Kopf = AAD, AES-256-GCM, Manifest mit sha256), Umschlag-Verschlüsselung (zufälliger 256-bit-Datenschlüssel, mit argon2id aus dem Passwort verpackt in `schluessel.json`), DPAPI lokal, Fotos verschlüsselt mit Pfad+Filial-ID als AAD, Bereinigung auf 3 gültige Abzüge | `cargo test --lib filialabzug` 4/0 |
| 2 | 5e0c59bc + 2d43b29b | `filialabzug_dienst.rs`: Hinweis nach erfolgreichem `persistDb`, nachlaufender 3-Minuten-Takt nur bei Änderung, Speicherplatzprüfung, Fotos abgleichen, letzter Abzug beim Schließen (max. 20 s), Befehle einrichten/Passwort/erneuern/aktiv/jetzt. Fix: abgelehntes Passwort legt keinen leeren Ordner an | cargo check, tsc |
| 3 | 7845e636 | `filialansicht.rs`: `--filialansicht <id> <ordner> <name>`, eigene Kennung je Filiale, Entsperren (Passwort einmal, danach DPAPI), neuester gültiger Abzug aus Drive+Offline (nie älter als der geladene), 3 Offline-Kopien, Foto-Cache, Signale „vorn“/„ende“; Capability nur `core:default` | `cargo test --lib filial` 8/0 |
| 4 | 07c4a993 | Gesamte ERP-Oberfläche: Abzug nur im Speicher (`initDatabaseFromSnapshot`), Schreibsperre an `run`/`exec`/`prepare`/`persistDb`, Nur-Lesen-Sitzung (`core/filialansicht/sitzung.ts`), Passwort-Tor, Leiste „READ ONLY · as of … · Refresh“, Seiten wie auf PC2 mit Hinweis | tsc |
| 5 | 2cd69116 | Filialauswahl mit externen Filialen, Settings → „Branch Views“, Knöpfe für Neu/Bearbeiten/Löschen ausgeblendet und Rechte verweigert, Nur-Lesen-Fenster vor dem Update geschlossen (gemeinsamer Update-Ablauf) | tsc, cargo check |
| Tests/Doku | (dieser Commit) | `filialansicht-stufen1-5.e2e.mjs`, Preview-Skript, Stufe-0-Test ohne Produktionspfad, §11 | siehe 11.2 |

### 11.2 Testergebnisse
- Integrierter E2E `filialansicht-stufen1-5.e2e.mjs` (isolierte Filialen, Test-exe, Test-Drive unter %TEMP%, echter 3-Minuten-Takt): **56/0** — nachlaufender Abzug nach 181 s.
- Regression E2E: filialansicht-stufe0 **34/0**, first-run-gate **36/0**, native-confirm **3/0**, data-root **44/0**, desktop-contract **112/4** (die vier vorbestehenden Gold-Schmuck-Fehler `diamond_weight`/`stones`, unverändert wie in §10.1).
- Node-Sweep: 19 Tests rot; 14 davon schon auf be65b5b6 rot und mit identischen Fehlzeilen. Die 5 durch die Umsetzung zunächst gebrochenen Quelltext-Pins (write-foundation, b1-foundation, r6b, r7b, r2c) sind grün, weil der Code die festgeschriebenen Stellen wörtlich beibehält: Routenweichen `clientMode ? (` unverändert, Nur-Lesen-Routen stehen davor; `return installWriteGuard(db);` unverändert, die Nur-Lesen-Sperre wird beim Öffnen des Abzugs zuerst angelegt; Sitzungsaufbau liegt im Kern statt in `components/`. `process-isolation` meldet für die Filialtests nichts mehr (Stufe-0-Test liest den Produktionsdatenort jetzt nur aus dem Zeiger statt ihn als Pfad zu nennen); die übrigen Meldungen sind vorbestehend.

### 11.3 Bewusste Abweichungen / Präzisierungen
- Das Passwort einer fremden Filiale wird beim ersten Öffnen im Nur-Lesen-Fenster eingegeben (danach DPAPI), nicht in den Einstellungen des Owners.
- Oberflächentexte englisch wie der Rest der App.
- Das Ausblenden der Schreibknöpfe ist musterbasiert (Beschriftung); die eigentliche Sicherheit liegt in der Schreibsperre der Datenbank und in den fehlenden Rust-Rechten (fs/dialog/updater/shell/process).
- Versionsprüfung über `appVersion` im Manifest: ein Abzug einer neueren App-Version wird mit Hinweis abgelehnt.

### 11.4 Offen
- Owner-Abnahme im Preview: **erteilt 13.12.2026** („scheint ok“), mit Kopien der Sicherungen 09.12. (Yateem Center) und 17.11. (Babul Bahrain) über `--quelle`. Release, Push und Version weiter nur auf Ansage.
- Vorbestehend und nicht Teil dieses Auftrags: 14 Node-Tests und desktop-contract 112/4.

## 12. Final Acceptance (13.12.2026) — Versionen, Sicherheit, Datentrennung

Owner-Auftrag „MULTI-BRANCH — FINAL ACCEPTANCE“: nur die drei Punkte bestätigen; vorhandene Nachweise wiederverwenden, fehlende ergänzen, echte Fehler beheben.

### 12.1 Versionskompatibilität — Korrektur
- **Vorher:** Das Tor lehnte jeden Abzug einer neueren App-Version ab (Versionsnummernvergleich), das hätte ein Update der lesenden Filiale erzwungen.
- **Jetzt:** Die Versionsnummer allein sperrt nicht. Maßgeblich ist, ob diese App das Schema lesen kann: Öffnen + Migrationen im Speicher (`initDatabaseFromSnapshot`). Erst wenn das scheitert **und** die Versionen abweichen, erscheint der Hinweis, LATAIF hier zu aktualisieren. Paketformat (`LATAIF-FILIALABZUG/1`) bleibt die harte Grenze (`FILIALABZUG_NEUERES_FORMAT`). `versionNeuer` entfernt.
- Nachweis: E2E `filialansicht-final` öffnet Abzüge mit Manifest-Version **9.9.9** (Babul Bahrain) und **0.8.100** (Yateem Center) in der aktuellen App — beide laden vollständig. Die Version im Manifest ist nur im E2E-Build per `LATAIF_E2E_ABZUG_APPVERSION` vorgebbar (`#[cfg(feature = "e2e")]`).

### 12.2 Sicherheit
| Punkt | Nachweis |
|---|---|
| Passwortwechsel ohne Fotoverlust | `stufen1-5`: nach Passwortwechsel gleicher Datenschlüssel, bestehendes Foto im Fenster **entschlüsselt** (vorher nur Dateiexistenz geprüft); nach Schlüsselerneuerung Fotos neu verschlüsselt und mit neuem Schlüssel **gelesen** |
| Verschlüsselte Offline-Verfügbarkeit | `stufen1-5`: ohne Drive Start aus Offline-Kopie (DPAPI), Foto aus dem Offline-Cache entschlüsselt; alle Dateien in `offline/` ohne SQLite-Kopf/Kundenname, alle in `fotos-cache/` nur `.enc` ohne Klartext |
| Unberechtigter Direktstart | **Neu:** `lataif.exe --filialansicht <id> <ordner> <name>` ist nur berechtigt, wenn das Hauptprogramm dieser Installation (gleiche Basiskennung, `filialen-extern.json`) genau diese Filiale mit genau diesem Ordner eingetragen hat (nur ADMIN). Sonst lehnt jeder Befehl mit `FILIALANSICHT_NICHT_BERECHTIGT` ab — Info, Entsperren (auch mit richtigem Passwort), Abzug, Datenbank, Fotos; das Fenster nennt den Grund, nichts wird entschlüsselt oder offline abgelegt. Rust-Test (fehlende/kaputte Liste, andere ID, anderer Ordner, Schreibweise) + E2E. `--filialansicht` ohne Filiale öffnet weiter nur die leere Stufe-0-Prüfseite ohne Daten und ohne Datenbefehle. |

### 12.3 Datentrennung — neuer E2E `filialansicht-final.e2e.mjs`
Drei isolierte Filialen mit eindeutig verschiedenen Daten: Gold City (eigen, `GoldCityKundeHassan`), Yateem Center (`YateemKundeOmar`, `YateemKundeLina`), Babul Bahrain (`BabulKundeAli`, `BabulKundeSara`), je eigenes Foto, je eigene Filial-ID/Ordner/Passwort.
- Beide Nur-Lesen-Fenster gleichzeitig, zwei Prozesse, je eigene Kennung; Passwort von Babul öffnet Yateem nicht.
- Jede Ansicht zeigt nur ihre Kunden (keine der anderen beiden Filialen), liest nur ihr Foto; fremde Fotos `MEDIA_NOT_FOUND`.
- Gold City: Datenbank und Medien während der Ansichten byte-gleich, nur eigene Kunden, Oberfläche ohne fremde Namen, arbeitet normal weiter (nur eigene Änderung). Filialdatenbanken der beiden anderen unverändert.

### 12.4 Ergebnisse
- E2E `filialansicht-final` **41/0**, `filialansicht-stufen1-5` **60/0** (echter 3-Minuten-Takt), `filialansicht-stufe0` **34/0**.
- Rust `cargo test --lib filial` **9/0**; TS-Gate 0; r2c grün; process-isolation ohne Filialansicht-Befund (übrige Meldungen vorbestehend).
- Keine Produktionsänderung, keine Versionserhöhung, kein Release-Build, kein Push.

## 13. Schema-Kompatibilität (13.12.2026) — Öffnen allein ist kein Nachweis

Owner-Auftrag „Abschließender Multi-Branch-Kompatibilitätsnachweis“: abweichende App-Versionen mit kompatiblem Schema annehmen, tatsächlich inkompatible Schemata zuverlässig ablehnen.

### 13.1 Befund
- §12.1 prüfte „öffnen + Migrationen laufen durch“. Das reicht nicht: Der Ladeweg führt zuerst `SCHEMA` aus (`CREATE TABLE IF NOT EXISTS`). Eine fremde oder leere SQLite-Datei, eine Datei ohne Kerntabelle oder ein Abzug mit umbenannter Grundspalte hätte danach vollständig ausgesehen und wäre leer bzw. falsch angezeigt worden.

### 13.2 Korrektur (`src/core/filialansicht/schema-kompat.ts`, Einbau in `initDatabaseFromSnapshot`)
- Referenz = das Schema, das **diese App** selbst anlegt: frische In-Memory-Datenbank mit derselben Folge `SCHEMA` + Migrationen (`schemaUndMigrationen`) wie der Abzug.
- Das Schema der Datei wird **vor** `SCHEMA` erfasst. Drei Prüfungen, vor jeder Nutzung der Daten:
  1. **Herkunft:** Die Kerntabellen (`branches`, `users`, `categories`, `products`, `customers`, `invoices`, `invoice_lines`) stehen schon in der Originaldatei, sonst `KEINE_LATAIF_DATENBANK`.
  2. **Abzug einer neueren App** (Richtung aus den Manifest-Versionen, nur dafür): Alles, was diese App kennt, steht schon im Original. Neuere Versionen fügen nur hinzu; fehlt etwas (umbenannt/entfernt), würde es hier nur leer nachgezogen, daher `NEUERE_VERSION_ENTFERNT`.
  3. **Gleiche oder ältere App:** Nach den Migrationen (im Speicher) ist jede Tabelle und Spalte der Referenz da, sonst `NICHT_MIGRIERBAR`.
- Zusätzliche Tabellen/Spalten (neuere App) sind kompatibel. Bei Ablehnung wird die Datei geschlossen, nichts geladen; Fehlercode `FILIALANSICHT_SCHEMA_INKOMPATIBEL` mit den fehlenden Namen; das Tor zeigt eine verständliche Meldung.

### 13.3 Nachweis — `test/filialansicht/schema-kompat.test.ts` **16/0** (`MULTI_BRANCH_SCHEMA_COMPAT_PROVED`)
Echtes `schema.sql` + die Migrationsliste aus `database.ts`, sql.js, künstliche Daten:
- **Angenommen:** gleiche Version; ältere Version (nur Grundschema, 68 Tabellen fehlen noch); ältere Version ohne nachträgliche Spalte (`final_issued_at`); neuere Version mit zusätzlicher Tabelle/Spalte.
- **Abgelehnt:** fremde SQLite-Datei; leere SQLite-Datei; Kerntabelle fehlt; neuere Version mit umbenannter Spalte (`invoices.gross_amount`); neuere Version ohne bekannte Spalte; gleiche/ältere Version mit nicht migrierbarer Abweichung (`products.purchase_price`).
- Pins: Erfassung vor `SCHEMA`, Prüfung vor jeder Nutzung, Tor übergibt die Richtung und zeigt die Meldung.
- Die bestandenen E2E (§12.4) wurden bewusst nicht wiederholt (kein Build). Ihre Abzüge stammen aus demselben Build und tragen damit das vollständige Referenzschema; Manifest 9.9.9 (neuer) und 0.8.100 (älter) bestehen beide Prüfungen. TS-Gate 0.

## 14. Release-Vorbereitung v0.8.135 (13.12.2026) — RELEASE-READY, nicht veröffentlicht

Owner-Freigabe „V0.8.135 — RELEASE PREPARATION“. Umfang: Filialansicht nach Plan V4 (Stufen 0–5, §12, §13), Net Revenue ohne jede VAT, Gewinn ohne Margin VAT, VAT-Aufschlüsselung in Business Reports (`docs/mixed-invoice-contract.md` §2). Kein Push, kein Tag, keine Veröffentlichung, keine Installation.

### 14.1 Commits (Branch `feature/filialansicht-stufe0`, über origin/main 572528cd)
- **18cc3055**:
  - Das Tor zeigt den Update-Hinweis nur noch, wenn der Abzug von einer **neueren** App stammt. Vorher erschien er bei jeder Versionsabweichung, also auch bei älteren Abzügen, wo ein Update hier nicht hilft.
  - Neuer E2E `filialansicht-schema.e2e.mjs`.
  - item-costs §6b (Owner-Beispiel).
- **3bba0ed4**: Version 0.8.135 (package.json/-lock, tauri.conf.json, Cargo.toml/.lock), `RELEASE_NOTES_v0.8.135.md` — **Build-Quelle**.
- Danach nur Test und Doku (dieser Abschnitt); das gebaute Programm ist davon nicht betroffen.

### 14.2 Gezielte Nachweise
| Punkt | Ergebnis |
|---|---|
| Schema-Kompatibilität im **gebauten** Nur-Lesen-Fenster (E2E-Build von 3bba0ed4) | `filialansicht-schema` **23/0**. Grundlage ist eine echte Filiale; daraus mit dem echten Filialschlüssel erzeugte Abzüge. **Angenommen und angezeigt:** gleiche Version; 0.8.100 mit fehlender späterer Spalte; 9.9.9 mit zusätzlicher Tabelle/Spalte. **Abgelehnt, nichts geladen:** 9.9.9 mit umbenannter `invoices.gross_amount` (mit Update-Hinweis); 0.8.100 mit nicht migrierbarer `products.purchase_price` (ohne Update-Hinweis); fremde SQLite-Datei; fehlende Kerntabelle. Eigene Filiale byte-gleich, Produktion unberührt. |
| Actual Profit / Additional Costs | `item-costs` **64/0**, neu §6b mit dem Owner-Beispiel. **Business Reports:** Gross 1 550 − Margin VAT 50 = Net 1 500; − Einstand 1 000 = Gross Profit 500. **Artikel:** Actual Profit = 1 500 − 1 000 − 100 = **400**. Die Zusatzkosten stehen genau einmal im Betriebsaufwand und nicht im Einstand oder Gross Profit der Reports, also kein zweiter Abzug. Rechnung unverändert. |
| Report-Regressionen | `sales-metrics-vat-net` 29/0, `purchase-edit` 183/0, `schema-kompat` 16/0, TS-Gate 0. Wiederverwendet: E2E `filialansicht-final` 41/0, `stufen1-5` 60/0, `stufe0` 34/0 (§12.4). |

### 14.3 Migrationsprobe v0.8.134 → v0.8.135
Isolierte Kopie der Sicherung `2026-12-13_nach-v0.8.134` (lataif.db = Manifest 3856c176…), nur diese Datei im Test-Datenordner (E2E-Build, eigene Kennung). Erst- und Zweitstart, Ergebnis **36/38**:
- **Datenbank und Bestand:** heil. Kein neues Schema, keine neue Tabelle oder Spalte. Hauptbuch-Salden, Kategorien, Modellgruppen, `final_issued_at` (49/111), Approval-Transfers (32), `sync_changelog`/`audit_log` byte-gleich. Keine Wartung, keine Bildmigration. Zweitstart ohne jede fachliche Änderung. Quelle byte-gleich.
- **Die 2 nicht bestandenen Punkte = vorhandenes Verhalten aus v0.8.134 (C1), kein Fehler:**
  - 112 Einträge in `media_ingest_jobs` entfernt, alle `ready` und älter als 30 Tage (jüngster 12.11.).
  - `ingest-job-retention.ts` ist seit 572528cd unverändert. Alle anderen Medientabellen sind unverändert.
- **Ohne Filialeinrichtung:** keine `filialabzug.json`, kein Schlüssel, keine `filialen-extern.json`, kein Abzug. Status `konfig: null`, 0 externe Filialen.
- **Report-Werte auf der migrierten Kopie** (Skript `report-werte-0135.ts`) **8/0**:
  - 103 FINAL-Rechnungen zählen (6 PARTIAL nicht). Gross 85 976.
  - Standard VAT 6,091, Margin VAT 431,82, Total Sales VAT 437,911.
  - Net Revenue **85 538,089** (vorher 85 969,909).
  - Gewinn **15 270,589** (vorher 15 702,409; Differenz = Margin VAT) = Net − Einstand 70 267,5.
  - Analytics = Business Reports; Rechnungen unverändert.
- **Unverändert seit 572528cd** (Quellvergleich leer): Rechnungen, Zahlungen, Hauptbuch, Steuer/VAT-Perioden, NBR-Export, Sync (Rust und TS), Mobile-Seite, Server. Die Probe startet ohne Server-DB, deshalb dort kein Sync-Server; Sync und Mobile sind über den unveränderten Quellcode belegt.

### 14.4 Release-Build (Staging `E:\software\lataif\release-staging\v0.8.135`)
- Setup `LATAIF_0.8.135_x64-setup.exe` 18 256 465 Byte, SHA-256 `daa0bd09965ae124…`; `.sig` `ae9cc279…`; `latest.json` `445911e7…` (ohne BOM, Signatur = .sig, URL → v0.8.135); `SHA256SUMS.txt`, `BUILD-INFO.txt`.
- Updater-Signatur gültig (Schlüssel 6C3EE2144C0C6F91), Gegenprobe abgelehnt.
- `lataif.exe` 0.8.135, SHA-256 `7ceb449b…`. Keine E2E-Werkzeuge im Programm.
- Frontend 311/311 dist-Dateien eingebettet, dist unmittelbar vor dem Programm gebaut (HEAD 3bba0ed4, sauber).
- **Startmodi derselben Release-exe:**
  - **Nur-Lesen-Modus gestartet:** `release-viewer-0135.mjs` **9/0**, mit nicht eingetragener Test-Filiale. Fenster „LATAIF - Probe (nur lesen)“, kein Port. Nur eigene Ordner `com.lataif.app.filialansicht.<id>` (danach entfernt). Produktions-DB, Konfiguration und laufende App (PID 8328) unberührt.
  - **Normalmodus nicht gestartet:** Er öffnete die Produktionsdaten (Regel). Belegt durch denselben Quellstand im E2E-Build (Migrationsprobe, Hauptprogramm in `filialansicht-schema`) und durch die Version/dist-Prüfung der Release-exe. Den ersten echten Normalstart macht der Owner bei der Installation.

### 14.5 Bekannte Altfehler (unverändert)
- `test/r6e/credit-note-reversal.test.ts`: Leser-Liste kennt `vat-correction.ts` nicht (schon auf main).
- `desktop-contract` 112/4 (gold-jewelry `diamond_weight`/`stones`, an 572528cd).
- 14 vorbestehende Node-Fehler und die vorbestehenden process-isolation-Meldungen (§12.4).
- ~~Offen aus v0.8.134: Recovery nur über den Sync-Server ohne Primary-only-Zuordnungen~~ — **veraltet, korrigiert 13.12.:** seit v0.8.134 behoben.
  - `item_cost_entries` gehört zu den gespiegelten Primary-only-Tabellen (`src/core/sync/primary-mirror.ts`, Trigger für insert/update/delete).
  - `test/b2-sync/r1-primary-mirror-recovery.test.ts` **16/0** (13.12. erneut ausgeführt): R6 baut eine leere Datenbank nur aus dem Server-Log wieder auf. `item_cost_entries`, `expenses`, `ledger_entries`, Einkauf und Lose sind danach zeilen- und spaltengleich (`SELECT *`). Zuordnungen zu Artikel und Ausgabe, Anteile und Arbeiten ohne Kosten kommen zurück; keine Doppelbuchung, kein Echo, keine Quarantäne.
  - Produktion: nach-install v0.8.134 hat den Bestand dieser Tabellen einmal an den Server gesendet (91 Zeilen, je genau einmal).
  - Die Aussage stammte aus einer veralteten Arbeitsnotiz, nicht aus Code oder Test.
- Item-Panel „Actual Profit“ zählt PARTIAL-Verkäufe mit (seit v0.8.134, nicht Teil der Report-Regel); nicht geändert.
- PC2 bleibt aus und muss auf 0.8.135.

## 15. Veröffentlichung und Produktionsabschluss v0.8.135 (13.12.2026) — KANONISCH ABGESCHLOSSEN

Owner-Freigabe „V0.8.135 — PUBLISH & PRODUCTION CLOSEOUT“.

### 15.1 Veröffentlichung
- origin/main per Fast-Forward 572528cd..1359992f (ohne Force).
- Annotierter Tag `v0.8.135` (eb9644d4) → **3bba0ed4** (Build-Quelle).
- GitHub-Release v0.8.135 = **Public Latest** (kein Entwurf, keine Vorabversion). Drei Assets (Setup, .sig, latest.json), unverändert aus dem Staging (§14.4).
- Prüfung nach Download: alle drei Assets und der Updater-Endpunkt `releases/latest/download/latest.json` (HTTP 200, ohne BOM) **byte-gleich mit dem Staging**. Setup SHA-256 `daa0bd09965ae124…`; die Signatur ist damit die im Staging geprüfte (Schlüssel 6C3EE2144C0C6F91).

### 15.2 Installation am Primary
- Owner hat die App geschlossen.
- Sicherung **2026-12-13_vor-v0.8.135** auf E: und F: (je 2707 Dateien, `pruefen` ok, 0 Abweichungen, Manifest E: = F:).
- Installation: öffentliches Setup (SHA = Download); Trockenlauf, dann `/S /UPDATE`.
  - ExitCode 0, VersionInfo 0.8.135, Registrierung LATAIF 0.8.135.
  - Daten nach der Installation byte-gleich mit der Sicherung (lataif.db `d9b69834…`, Server `491b15a4…`).
- Erststart durch den Owner. Business Reports → Sales „All“ vom Owner bestätigt:
  - 104 FINAL-Rechnungen, Gross 86 006.
  - Standard VAT 6,091, Margin VAT 431,82, Total Sales VAT 437,911.
  - Net Revenue 85 568,089, Gewinn 15 300,589.
  - Mobile-Seite ok.

### 15.3 Nachprüfung (laufende App, stabile Kopie, Vergleich mit vor-v0.8.135)
**Ergebnis 24/29.** Alle 5 nicht bestandenen Punkte gehen auf einen **echten Einkauf des Owners** nach dem Erststart zurück, vom Owner bestätigt. Er ist kein Update-Effekt:
- Der Einkauf: PUR-2026-000067, 19:14, Rolex RLX-WCH-025, 2 070 BHD bar, mit Foto, Befehl `purchases.create`, abgeschlossen.
- Ausschließlich neue Zeilen dieses Vorgangs: Einkauf, Zeile, Zahlung, Artikel, Los, 4 Buchungen, Aufgabe, 1 Foto (2 Blobs) und Nummernfolgen.
- Keine bestehende Zeile geändert. Hauptbuch: Kasse −2 070, Lager +2 070, ausgeglichen.
- Der fünfte Punkt: C1 hat diesmal 0 Foto-Aufträge bereinigt, weil keine abgeschlossenen älter als 30 Tage mehr anstanden. Er gehört nicht zum Einkauf und ist kein Fehler.

Sonst grün:
- Beide Datenbanken heil; kein neues Schema; Kategorien, Modellgruppen, CON-6 und `final_issued_at` (50/112) unverändert.
- Margin-Zeilen unverändert; die 5 Altartikel unverändert; keine Wartung, keine historische Bereinigung.
- Recovery-Basis wie Sicherung (16 Tabellen, 91 Zeilen, kein erneuter Schnappschuss). Vorgangsgruppen vollständig (160), Staging leer.
- **Sync:** Ausgangskorb leer, Cursor 8445 = Server-Ende. Die 13 neuen Einträge (der Einkauf) liegen im Server-Log.
- Additional Costs unverändert; App hält `LATAIF-AKTIV.lock`.
- **Filialabzüge nicht aktiviert:** keine `filialabzug.json`, kein Schlüssel, keine `filialen-extern.json`, kein Nur-Lesen-Ordner.
- Report-Werte auf der Live-Kopie (`report-werte-0135.ts`) **8/0**, gleich der Anzeige.

### 15.4 Abschluss
- Owner hat die App geschlossen. Sicherung **2026-12-13_nach-v0.8.135** auf E: und F: (je 2710 Dateien, `pruefen` ok, 0 Abweichungen, Manifest E: = F:).
- PC2 bleibt aus und muss vor dem nächsten Einsatz auf 0.8.135 (vorher Ausgangskorb prüfen).
- Externe Filialen und Google Drive noch nicht eingerichtet (separat).
- Bekannte Altfehler und Testabdeckungsgrenzen: §14.5 (unverändert), §13.3, §14.4 (Normalmodus der Release-exe erst bei der Installation gestartet, jetzt erfolgt).

## 16. Fortsetzung der Altfehler-Liste (v0.8.136)
Die Liste aus §14.5 wird für v0.8.136 in `docs/ux-improvements-0136.md` („Testbereinigung 14.12." und „Offene Testbefunde")
geführt. Behoben seit §14.5: `r6e/credit-note-reversal` (`ada5f71b`), die 14 Node-Fehler (Registry-Pins, Medien-Testgerüste,
confirm-await, c6-Grenze, process-isolation, e2e-isolation-sweep; changelog-schlankung/a2-stufen waren Testumgebung).
Weiter offen: `desktop-contract` Gold-Schmuck „product was not created".
