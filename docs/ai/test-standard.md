# LATAIF — Verbindlicher Teststandard

Stand 14.12.2026 · Owner-Entscheidung nach dem Release v0.8.136 · gilt für alle Claude-Sitzungen und anderen Coding-Agenten.
Diese Datei ist die kanonische Quelle. Arbeitsnotizen verweisen nur hierher.

Ziel: Ein roter Test soll auf ein echtes Problem hinweisen, nicht auf eine veraltete Erwartung.
Das heißt bessere und zuverlässigere Tests, nicht mehr Tests.

## Grundsatz

- Während der Entwicklung laufen gezielte Tests.
- Der vollständige Lauf kommt bei größeren Änderungen oder gesammelt über Nacht, in einer isolierten Umgebung.
- Keine unnötigen Releases, keine ständig wiederholten Prüfungen.

## Was bleibt streng, was wird ersetzt

| Testart | Entscheidung |
|---|---|
| Anzahl erlaubter Schreibbefehle, Registry (TS `STORE_READ_OPS`/Schreibbefehle, Rust `REMOTE_OPS`) | **behalten** |
| Berechtigungen und Schreibsperren | **behalten** |
| Buchhaltung, Hauptbuch, Transaktionssicherheit | **behalten** |
| Lagerbuchungen, Bestandsschutz | **behalten** |
| VAT/NBR | **behalten** |
| Sync und Recovery | **behalten** |
| Exakte Quelltextzeilen ohne Sicherheitsnutzen | durch Verhaltenstests ersetzen |
| CSS-Farben, Inline-Styles | durch Zustandsprüfungen ersetzen (z. B. `aria-pressed`, `data-*`, berechneter Zustand) |
| Feste Wartezeiten | durch Prüfung des Ladezustands ersetzen |

Sicherheitsrelevante Pins, Registry-Prüfungen und Berechtigungsprüfungen werden **nie abgeschwächt**.
Ändert sich die Zahl der Befehle, wird die neue Zahl im Test festgeschrieben und jeder Zugang beim Namen genannt.

## Regeln

1. **Tests im selben Commit.**
   - Jede Änderung an einer Geschäftsregel, einem Befehl oder einem Ablauf aktualisiert die betroffenen Tests im selben Commit.
   - Die Commit-Nachricht nennt die zugrunde liegende Owner-Regel (Datum oder Version).
2. **Ladezustand statt Wartezeit.**
   - E2E-Tests warten auf einen fertigen Zustand der Seite, nicht auf eine feste Zeit.
   - Seiten zeigen während des Ladens einen eindeutigen Ladezustand („Loading…“ beziehungsweise ein `data-*`-Merkmal), nicht „Not found“.
3. **Reproduzierbare Testdaten.**
   - Testdaten kommen nur aus Fixtures oder aus isolierten Kopien mit Prüfsumme gegen das Manifest der Sicherung.
   - Nie aus der Produktion (`E:\LATAIF\Data`).
   - Aus einer Sicherung nie `data-location.json`, `_locator` oder `lataif_sync_server.db` in einen Testordner kopieren.
   - Vor jedem Start prüfen, dass das Testprofil nicht auf die Produktion zeigt.
4. **Gezielt tagsüber, vollständig nachts.**
   - Während der Entwicklung laufen die gezielten Suiten.
   - Der Volllauf läuft nur über Nacht, isoliert.
5. **Jeder rote Befund erhält genau eine Klasse:** *veralteter Test*, *Timing*, *Produktfehler* oder *Testumgebung*.
   - Eingestuft wird erst nach der Untersuchung.
   - Bis dahin heißt der Befund „**offen**“.
6. **Nicht geprüfte Teständerungen kennzeichnen.**
   - Teständerungen, die nicht einzeln verifiziert sind, werden in Commit und Dokumentation als solche gekennzeichnet.
   - Sie gelten bis zum Nachweis nicht als Beleg.
7. **Keine neuen Altfehler.**
   - Betrifft eine Änderung bestehende Tests, werden diese im selben Entwicklungsauftrag aktualisiert und grün geprüft.
   - Ein Auftrag ist erst dann fertig.
8. **Release-Kriterien.**
   - Kritische Produktfehler blockieren ein Release.
   - Ebenso blockieren **ungeklärte** Befunde in Geld, Lager, VAT/NBR, Sync, Berechtigungen und Datenintegrität.
   - Ein solcher Befund blockiert nicht mehr, sobald er **belegt** als veralteter Test, Timing oder Testumgebung eingestuft ist.
   - Unkritische, nachvollziehbar dokumentierte Testprobleme können zurückgestellt werden. Dann stehen sie mit Klasse und Beleg in der Release-Dokumentation.
9. **Testbericht je Volllauf.** Jeder vollständige Lauf erzeugt eine Ergebnisdatei mit:
   - bestandenen, fehlgeschlagenen sowie nicht ausgeführten oder blockierten Suiten;
   - Laufzeit;
   - Git-Commit und Build (exe-Zeitstempel bzw. Hash);
   - einer Spalte **Klasse**.
   Die Klasse vergibt kein Skript: Sie steht auf „offen“, bis der Befund untersucht ist.

## Ergänzende Pflichten

- **Nachweis für jede Einstufung.**
  - Eine Einstufung als Timing-, Test- oder Umgebungsfehler braucht einen belastbaren Nachweis. Das kann sein:
    - eine Wiederholung allein und grün;
    - eine Owner-Regel mit Datum oder Version, die das neue Verhalten festlegt;
    - eine Codestelle, die das Verhalten erklärt;
    - der Nachweis, dass der Fehler ohne die Änderung genauso auftritt.
  - Die Vermutung „läuft in Produktion“ allein genügt nicht.
- **Keine automatische Klassifizierung.** Neue Befunde bleiben „offen“, bis sie untersucht sind.
- **Keine gegenseitige Beeinträchtigung.**
  - Isolationstests, E2E-Läufe und Builds laufen nie parallel zueinander, wenn sie sich beeinträchtigen können.
  - Das betrifft gemeinsame Ports (3011, CDP 9223/9224), das Testprofil `com.lataif.app.e2e`, `target/` und Testprozesse namens `lataif.exe`.
  - Beenden nur über die eigene PID mit Prüfung der Identität, nie über `taskkill /IM lataif.exe`.
- **Produktion ist tabu.**
  - `E:\LATAIF\App\lataif.exe` wird nie gestartet.
  - Die Ports 3001 und 3443 sind tabu.
  - `E:\LATAIF\Data` wird nie beschrieben.

## Ablauf bei einem roten Test

1. Allein wiederholen, ohne parallele Last.
2. Ursache an Code, Owner-Regel oder Protokoll belegen.
3. Einstufen und den Beleg notieren.
4. Ein Produktfehler wird behoben: Fix, gezielte Suite und Nachbartests.
5. Ein veralteter Test wird fachlich korrekt angepasst, mit Owner-Regel in der Commit-Nachricht.
6. Bei Timing wird auf den Zustand gewartet, nicht die Wartezeit verlängert. Zeigt die Seite keinen Ladezustand, ist das ein Produktmangel.
7. Bei Testumgebung wird die Umgebung bereinigt und der Test wiederholt.

## Umfang nach Art der Änderung (Owner 16.12.2026)

Ein vollständiger Lauf ist die dokumentierte Ausgangsbasis. Danach wird nach Art der Änderung gezielt geprüft — nicht nach
jeder Korrektur automatisch ein neuer Volllauf.

| Art der Änderung | Erforderliche Tests |
|---|---|
| Veralteter Test korrigiert | nur die betroffenen Tests |
| Testumgebung / Harness korrigiert | nur die betroffenen Tests |
| Kleiner Darstellungsfehler | betroffene Tests und Nachbartests |
| Geschäftslogik geändert | die betroffenen Funktionsbereiche |
| Sync, Datenintegrität oder Buchhaltung geändert | umfangreiche gezielte Regression (alle berührten Pfade: PC2, Sync, Recovery, Mobile, Buchungen) |
| Größere Architekturänderung | vollständiger Lauf |

- Bereits bestandene Ergebnisse bleiben gültig, wenn eine **dokumentierte Abhängigkeitsprüfung** zeigt, dass ihr Code und
  ihre Daten seit dem Lauf nicht berührt wurden (geänderte Dateien gegen die Pfade der Suite).
- Vollständige Läufe regelmäßig und bei größeren Änderungen. Sicherheitsrelevante oder nicht eindeutig abgrenzbare
  Änderungen erfordern weiterhin einen vollständigen Lauf.
- Die Produktions-App ist während der Tests geschlossen (Isolationsprüfungen messen die Produktions-DB).

### Zwei Nachweise, zwei Marker — nie gleichsetzen

- **`CLEAN_TEST_BASELINE_READY`** — alle Suiten (E2E, Rust, Node) grün auf EINEM Git-Stand, ein vollständiger Lauf.
- **`TARGETED_REGRESSION_GREEN`** — letzter Volllauf auf einem genannten Stand + seitdem gezielte Regression grün auf dem
  aktuellen Stand; der Bericht nennt Basislauf, Änderungen seitdem, die gelaufenen Suiten und die übernommenen Ergebnisse
  mit Begründung.
